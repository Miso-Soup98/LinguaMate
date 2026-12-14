const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function harness() {
  let now = 0;
  const context = vm.createContext({ Date: { now: () => now } });
  vm.runInContext(fs.readFileSync(path.resolve(__dirname, '../src/shared/dict-session.js'), 'utf8'), context);
  return { ...context, advance(ms) { now += ms; } };
}
const query = { word: 'bank', from: 'en', to: 'zh-CN', context: 'They sat on the river bank.', staged: true };
const response = () => ({ ok: true, result: { word: 'bank', translation: '岸', entries: [{ items: [{ definition: 'edge of a river' }] }] } });

test('returning to a pending word shares work and cached cards have independent mutable data', async () => {
  const h = harness();
  let resolve, calls = 0;
  const session = h.lmCreateDictSession(() => { calls++; return new Promise(done => { resolve = done; }); });
  const first = session.lookup(query), second = session.lookup({ ...query });
  assert.equal(calls, 1);
  resolve(response());
  const [a, b] = await Promise.all([first, second]);
  a.result.entries[0].items[0].definition = 'edited in an obsolete card';
  assert.equal(b.result.entries[0].items[0].definition, 'edge of a river');
  assert.equal(session.peek(query).result.entries[0].items[0].definition, 'edge of a river');
  await session.lookup(query);
  assert.equal(calls, 1);
});

test('context, language, phrase selection and Japanese reading separate lookup identities', async () => {
  let calls = 0;
  const session = harness().lmCreateDictSession(async () => { calls++; return response(); });
  for (const q of [query, { ...query, context: 'Deposit money in a bank.' }, { ...query, from: 'de' },
    { ...query, to: 'en' }, { ...query, isPhrase: true },
    { ...query, word: '人気', from: 'ja', japanese: { reading: 'にんき' } },
    { ...query, word: '人気', from: 'ja', japanese: { reading: 'ひとけ' } }]) await session.lookup(q);
  assert.equal(calls, 7);
});

test('failed or empty lookups can retry, successful entries expire and the LRU is bounded', async () => {
  const h = harness();
  let calls = 0;
  const session = h.lmCreateDictSession(async () => ++calls === 1 ? { ok: false, error: 'timeout' } : calls === 2 ? { ok: true, result: {} } : response());
  await session.lookup(query); assert.equal(session.peek(query), null);
  await session.lookup(query); assert.equal(session.peek(query), null);
  await session.lookup(query); assert.ok(session.peek(query));
  h.advance(300001); assert.equal(session.peek(query), null);
  await session.lookup(query); assert.equal(calls, 4);
  for (let index = 0; index < 79; index++) await session.lookup({ ...query, word: `word${index}` });
  assert.ok(session.peek(query));
  await session.lookup({ ...query, word: 'newest' });
  assert.ok(session.peek(query), 'recently read cards survive eviction');
  assert.equal(session.peek({ ...query, word: 'word0' }), null);
});

test('card growth keeps its anchor edge stable, stays in the viewport and recovers after layout moves', () => {
  const { lmPlaceDictionary } = harness();
  const card = { dataset: {}, style: {}, getBoundingClientRect: () => ({ width: 420 }) };
  let bounds = { left: 1000, top: 600, bottom: 620 };
  const anchor = { getBoundingClientRect: () => bounds };
  lmPlaceDictionary(card, anchor, { width: 1280, height: 900 });
  assert.equal(card.style.left, '852px');
  assert.equal(card.style.top, 'auto');
  assert.equal(card.style.bottom, '306px');
  card.getBoundingClientRect = () => ({ width: 420, height: 560 });
  lmPlaceDictionary(card, anchor, { width: 1280, height: 900 });
  assert.equal(card.style.bottom, '306px', 'expanded card stays above its word');
  bounds = { left: 40, top: 20, bottom: 40 };
  lmPlaceDictionary(card, anchor, { width: 1280, height: 900 });
  assert.equal(card.style.top, '46px');
  assert.equal(card.style.bottom, 'auto');
  assert.equal(card.style.maxHeight, '560px');
});

test("preload batches only nearby short meanings and discards stale work on a seek", async () => {
  let timer, release;
  const calls = [];
  const scope = vm.createContext({ setTimeout: fn => { timer = fn; }, clearTimeout() {} });
  vm.runInContext(fs.readFileSync(path.resolve(__dirname, '../src/shared/dict-session.js'), 'utf8'), scope);
  const session = scope.lmCreateDictSession((type, payload) => {
    calls.push({ type, payload });
    return new Promise(resolve => { release = resolve; });
  });
  const line = prefix => ({ querySelectorAll: () => ['a','b','c','d'].map(x => ({ dataset: { word: prefix+x } })) });
  const makeQuery = el => ({ ...query, word: el.dataset.word });
  let current = true;
  session.preload('first', () => [line('one'), line('two')], makeQuery, () => current);
  timer();
  assert.deepEqual(Array.from(calls[0].payload.lines), ['onea','oneb','onec','twoa','twob','twoc']);
  current = false;
  session.preload('next', () => [line('new')], makeQuery, () => true);
  timer();
  assert.equal(calls.length, 1);
  release({ ok: true, glosses: ['过期'] });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(session.preview({ ...query, word: 'onea' }), '');
  assert.equal(calls.length, 2);
  release({ ok: true, glosses: ['新词'] });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(session.preview({ ...query, word: 'newa' }), '新词');
  assert.ok(calls.every(c => c.type === 'LM_WORD_PREVIEW'));
});

function previewHarness() {
  const calls = [], timers = new Map();
  let clock = 0, id = 0;
  const scope = vm.createContext({
    Date: { now: () => clock },
    setTimeout(fn) { timers.set(++id, fn); return id; },
    clearTimeout(index) { timers.delete(index); }
  });
  vm.runInContext(fs.readFileSync(path.resolve(__dirname, '../src/shared/dict-session.js'), 'utf8'), scope);
  const session = scope.lmCreateDictSession(async (type, payload) => {
    if (type === 'LM_LOOKUP') return response();
    calls.push(payload);
    return { ok: true, glosses: payload.lines.map((form, i) => form === '未收录' ? '' : payload.readings[i]) };
  });
  return {
    session, calls,
    advance(ms) { clock += ms; },
    async fire() {
      const work = [...timers.values()];
      timers.clear();
      work.forEach(fn => fn());
      await new Promise(resolve => setImmediate(resolve));
    }
  };
}

const jaQuery = (word, baseReading, lemma = word) => ({
  from: 'ja', to: 'zh-CN', word, japanese: { lemma, baseReading }, context: '原句'
});
const jaLine = (...queries) => ({
  dataset: { japaneseState: 'ready' },
  querySelectorAll: () => queries.map(q => ({ dataset: { word: q.word }, query: q }))
});

test('previews share matching forms across subtitles, separate readings and never act as cached full cards', async () => {
  const h = previewHarness(), { session } = h;
  const eat = jaQuery('食べた','たべる','食べる'), polite = jaQuery('食べます','たべる','食べる');
  const a = jaQuery('人気','にんき'), b = jaQuery('人気','ひとけ'), absent = jaQuery('未收录','');
  const lines = () => [jaLine(eat, polite, a, absent), jaLine(a, b, eat)];
  session.preload('first', lines, el => el.query, () => true);
  await h.fire();
  assert.equal(h.calls.length, 1);
  assert.deepEqual(Array.from(h.calls[0].lines), ['食べる','人気','未收录','人気']);
  assert.deepEqual(Array.from(h.calls[0].readings), ['たべる','にんき','','ひとけ']);
  assert.equal(session.preview({ ...polite, context:'另一句' }), 'たべる');
  assert.equal(session.preview(a), 'にんき');
  assert.equal(session.preview(b), 'ひとけ');
  assert.equal(session.preview({ ...a, isPhrase:true }), '');
  assert.equal(session.preview({ ...a, to:'de' }), '');
  assert.equal(session.hoverDelay(absent), 200);
  assert.equal(session.hoverDelay(a), 100);
  await session.lookup(a);
  assert.equal(session.hoverDelay(a), 0);
  assert.equal(session.hoverDelay({ ...a, context:'另一句' }), 100);
  session.preload('second', lines, el => el.query, () => true);
  await h.fire();
  assert.equal(h.calls.length, 1, 'repeated forms and unlisted entries do not immediately cause another batch');
  h.advance(30001);
  session.preload('third', lines, el => el.query, () => true);
  await h.fire();
  assert.deepEqual(Array.from(h.calls[1].lines), ['未收录']);
  h.advance(300001);
  assert.equal(session.hoverDelay(a), 200);
});

test('preview waits for Japanese analysis once and drops a pending retry on seek', async () => {
  const h = previewHarness(), { session } = h;
  const line = jaLine(jaQuery('岩石','がんせき'));
  line.dataset.japaneseState = 'pending';
  session.preload('first', () => [line], el => el.query, () => true);
  await h.fire();
  assert.equal(h.calls.length, 0);
  line.dataset.japaneseState = 'ready';
  await h.fire();
  assert.deepEqual(Array.from(h.calls[0].readings), ['がんせき']);
  const slow = jaLine(jaQuery('別','べつ'));
  slow.dataset.japaneseState = 'pending';
  session.preload('later', () => [slow], el => el.query, () => true);
  await h.fire();
  slow.dataset.japaneseState = 'ready';
  session.preload('seek', () => [line], el => el.query, () => true);
  await h.fire();
  assert.equal(h.calls.length, 1);
});

test('a late next-line analysis cannot pull more than three previews from the current line', async () => {
  const h = previewHarness(), { session } = h;
  const line = jaLine(...['一', '二', '三', '四'].map(word => jaQuery(word, '')));
  const next = jaLine(jaQuery('岩石','がんせき'));
  next.dataset.japaneseState = 'pending';
  session.preload('first', () => [line, next], el => el.query, () => true);
  await h.fire();
  next.dataset.japaneseState = 'ready';
  await h.fire();
  assert.deepEqual(h.calls.flatMap(call => Array.from(call.lines)), ['一', '二', '三', '岩石']);
});
