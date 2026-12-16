const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
function harness(fetch) {
  const context = vm.createContext({fetch, URLSearchParams, AbortSignal, console:{warn(){}},
    chrome:{runtime:{onInstalled:{addListener(){}},onMessage:{addListener(){}}},contextMenus:{onClicked:{addListener(){}}}}});
  vm.runInContext(fs.readFileSync(path.resolve(__dirname,'../src/background/service-worker.js'),'utf8'),context);
  return context;
}
const response = value => ({ok:true,status:200,json:async()=>value});
const cues = (service, lines) => service.handleMessage({
  type: 'LM_TRANSLATE_CUES', from: 'ja', to: 'zh-CN', lines
});

test('cue batches share individual lines and in-flight work with word cards and other tracks', async () => {
  const held = [];
  const h = harness(url => new Promise(resolve => held.push({ query: new URL(url).searchParams.get('q'), resolve })));
  const first = cues(h, ['おはよう。', 'またね。', 'おはよう。']);
  const second = cues(h, ['またね。', '雨だ。']);
  const card = h.translateText('おはよう。', 'ja', 'zh-CN');
  assert.deepEqual(held.map(r => r.query), ['[0] おはよう。\n[1] またね。', '[1] 雨だ。']);
  held[0].resolve(response([[['［０］ 早上好。\n[1] 再见。']]]));
  held[1].resolve(response([[['[1] 下雨了。']]]));
  assert.deepEqual(Array.from((await first).translations), ['早上好。', '再见。', '早上好。']);
  assert.deepEqual(Array.from((await second).translations), ['再见。', '下雨了。']);
  assert.equal((await card).text, '早上好。');
  assert.deepEqual(Array.from((await cues(h, ['雨だ。', 'おはよう。'])).translations), ['下雨了。', '早上好。']);
  assert.equal(held.length, 2);
});

test('missing, out-of-order, duplicate or unknown markers cannot poison the sentence cache', async () => {
  for (const [reply, expected] of [
    ['[0] 甲乙 [2] 丙', ['', '', '丙']],
    ['[0] 甲 [2] 丙 [1] 乙', ['', '', '']],
    ['[0] 甲 [1] 乙 [1] 多余 [2] 丙', ['', '', '']],
    ['[0] 甲 [1] 乙 [99] 串行 [2] 丙', ['', '', '']],
    ['[0] 甲 [1] [2] 丙', ['甲', '', '丙']]
  ]) {
    const queries = [];
    const h = harness(async url => {
      const query = new URL(url).searchParams.get('q');
      queries.push(query);
      return response([[[query.startsWith('[0]') ? reply : '独立译文']]]);
    });
    const first = cues(h, ['一', '二', '三']);
    const card = h.translateText('二', 'ja', 'zh-CN');
    assert.deepEqual(Array.from((await first).translations), expected, reply);
    assert.equal((await card).text, '独立译文');
    assert.equal((await h.translateText('二', 'ja', 'zh-CN')).text, '独立译文');
    assert.deepEqual(queries, ['[0] 一\n[1] 二\n[2] 三', '二']);
  }
});

test('caption provider requests respect encoded URL size, embedded numbers and message limits', async () => {
  const queries = [];
  const h = harness(async url => {
    const query = new URL(url).searchParams.get('q');
    assert.ok(url.length < 6400);
    queries.push(query);
    return response([[[query]]]);
  });
  await assert.rejects(cues(h, Array(31).fill('字幕')), /invalid_cue_batch/);
  await assert.rejects(cues(h, ['字幕', {}]), /invalid_cue/);
  await assert.rejects(cues(h, []), /invalid_cue_batch/);
  assert.equal(queries.length, 0);
  const lines = Array.from({ length: 30 }, (_, i) => String(i) + '猫'.repeat(60));
  lines[14] = '[12] 既存の字幕番号';
  const expected = [...lines];
  expected[14] = '';
  assert.deepEqual(Array.from((await cues(h, lines)).translations), expected);
  assert.ok(queries.length > 1 && queries.length < 5);
  assert.ok(queries.every(q => !q.includes('字幕番号')));
});

test('a manual refresh supersedes an in-flight automatic caption batch for the same line', async () => {
  const held = [];
  const h = harness(() => new Promise(resolve => held.push(resolve)));
  const old = cues(h, ['雨', '雪']);
  const manual = h.translateText('雨', 'ja', 'zh-CN', true);
  held[1](response([[['手动译文']]]));
  await manual;
  held[0](response([[['[0] 旧译文\n[1] 雪']]]));
  await old;
  assert.deepEqual(Array.from((await cues(h, ['雨', '雪'])).translations), ['手动译文', '雪']);
  assert.equal(held.length, 2);
});

test('dictionary glosses recover missing or fullwidth batch markers and cache by definition', async()=>{
  const queries=[];
  const h=harness(async url=>{
    const query=new URL(url).searchParams.get('q');queries.push(query);
    if(query.startsWith('[0]'))return response([[['［0］ 气象卫星',null,null,null]]]);
    return response([[['风速',null,null,null]]]);
  });
  const first=await h.translateLines(['weather satellite','wind speed'],'en','zh-CN');
  assert.deepEqual(Array.from(first),['气象卫星','风速']);
  assert.equal(queries.length,2);
  assert.equal(queries[1],'wind speed');
  assert.deepEqual(Array.from(await h.translateLines(['weather satellite','wind speed'],'en','zh-CN')),['气象卫星','风速']);
  assert.equal(queries.length,2,'hovering a previously looked-up word reuses the translated definition');
});
test('rate limits use fallback without repeatedly hitting the limited provider', async()=>{
  let google=0,fallback=0;
  const h=harness(async url=>{
    if(String(url).includes('googleapis')){google++;return {ok:false,status:429};}
    fallback++;return response({responseStatus:200,responseData:{translatedText:'完整译文'}});
  });
  assert.equal((await h.translateText('気象衛星から見ていきます。','ja','zh-CN')).text,'完整译文');
  await h.translateText('次の字幕。','ja','zh-CN');
  assert.equal(google,1);assert.equal(fallback,2);
});
test('provider quota errors never become subtitle translations or cache entries', async()=>{
  let count=0;
  const h=harness(async url=>{
    if(String(url).includes('googleapis'))return {ok:false,status:429};
    count++;return response({responseStatus:403,responseData:{translatedText:'MYMEMORY WARNING: YOU USED ALL AVAILABLE FREE TRANSLATIONS'}});
  });
  await assert.rejects(h.translateText('雨です。','ja','zh-CN'),/translation_unavailable/);
  await assert.rejects(h.translateText('雨です。','ja','zh-CN'),/translation_unavailable/);
  assert.equal(count,2,'failed requests can be retried and are never cached as successful translations');
});

test('explicit retranslation bypasses a cached translation', async()=>{
  let count=0;
  const h=harness(async()=>response([[[`译文${++count}`,null,null,null]]]));
  assert.equal((await h.translateText('雨です。','ja','zh-CN')).text,'译文1');
  assert.equal((await h.translateText('雨です。','ja','zh-CN')).text,'译文1');
  assert.equal((await h.translateText('雨です。','ja','zh-CN',true)).text,'译文2');
});
