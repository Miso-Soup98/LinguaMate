const assert = require("node:assert/strict");
const test = require("node:test");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { execFileSync } = require("node:child_process");

const root = path.resolve(__dirname, "..");
const source = (name) => fs.readFileSync(path.join(root, name), "utf8").replace(/\r\n/g, "\n");
const chrome = [process.env.CHROME_PATH, "C:/Program Files/Google/Chrome/Application/chrome.exe", "/usr/bin/google-chrome", "/usr/bin/chromium"].find((name) => name && fs.existsSync(name));

// Run the real background storage handler and content scripts together, using
// isolated in-memory Chrome storage and deterministic dictionary responses.
const bridge = `
window.setInterval = () => 0;
window.fixtureData = {sync:{},local:{vocab:[],known:{}}};
window.fixtureListeners = [];
window.fixtureLookups = [];
window.fixtureDeferredLookup = false;
window.fixtureTranslations = [];
window.fixtureTranslationFails = false;
function area(name) {
  return {
    async get(defaults) { return structuredClone({...defaults,...fixtureData[name]}); },
    async set(patch) {
      const changes = {};
      for (const [key,value] of Object.entries(patch)) {
        changes[key] = {oldValue:fixtureData[name][key],newValue:structuredClone(value)};
        fixtureData[name][key] = structuredClone(value);
      }
      queueMicrotask(() => fixtureListeners.forEach(fn => fn(changes,name)));
    }
  };
}
window.chrome = {
 runtime:{id:'browser-regression',onInstalled:{addListener(){}},onMessage:{addListener(){}},
  sendMessage(message,callback){
    if(message.type==='LM_LOOKUP') {
      fixtureLookups.push({message,callback});
      if(!fixtureDeferredLookup) callback({ok:true,result:{word:message.word,translation:'fixture meaning'}});
      return;
    }
    if(message.type==='LM_TRANSLATE_CUES') {
      fixtureTranslations.push(message);
      return callback({ok:true,translations:message.lines});
    }
    if(message.type==='LM_TRANSLATE') {
      fixtureTranslations.push(message);
      if(fixtureTranslationFails) return callback({ok:false,error:'temporary outage'});
      return callback({ok:true,result:{text:message.text}});
    }
    if(message.type==='LM_JA_ANALYZE') return callback({ok:true,tokens:Array.from(new Intl.Segmenter('ja',{granularity:'word'}).segment(message.text),part=>({text:part.segment,surface:part.segment,lemma:part.segment,isWordLike:part.isWordLike,reading:part.segment==='字幕'?'じまく':'',baseReading:'',pos:'',conjugation:{labels:[]}}))});
    handleMessage(message).then(callback,error=>callback({ok:false,error:String(error.message)}));
  }},
 storage:{sync:area('sync'),local:area('local'),onChanged:{addListener(fn){fixtureListeners.push(fn)}}},
 contextMenus:{onClicked:{addListener(){}}}
};
window.fixtureResults = [];
window.fixtureCheck = (label,passed) => { if(!passed) throw new Error(label); fixtureResults.push(label); document.title='LM_BROWSER_RESULT:'+btoa(unescape(encodeURIComponent(JSON.stringify({passed:'running',checks:fixtureResults})))); };
window.addEventListener('error',event=>{document.title='LM_BROWSER_RESULT:'+btoa(unescape(encodeURIComponent(JSON.stringify({passed:false,error:event.message,checks:fixtureResults}))));});
window.settleFixture = async () => { for(let i=0;i<100;i++) await Promise.resolve(); };
window.checkWordInteraction = async (platform, label) => {
  const sentence = platform.ui.panelBody.querySelector(".lm-sentence-save");
  sentence.click(); await settleFixture();
  sentence.click(); await settleFixture();
  fixtureCheck(label+' saves the clicked sentence once with its timestamp',fixtureData.local.sentences.length===1 && fixtureData.local.sentences[0].text===platform.state.cues[0].text && fixtureData.local.sentences[0].start===platform.state.cues[0].start);
  const words = platform.ui.learningLine.querySelectorAll('.lm-word');
  const first = words[0], second = words[1];
  fixtureDeferredLookup = true;
  let playbackClicks = 0;
  platform.ui.learningLine.addEventListener('click', () => playbackClicks++);
  second.click(); await settleFixture();
  fixtureCheck(label+' clicking a word immediately opens its loading card', fixtureLookups.at(-1).message.word===second.dataset.word && platform.ui.dict.textContent.includes('正在查询'));
  fixtureCheck(label+' word clicks do not bubble into seek/play controls',playbackClicks===0);
  const side = platform.ui.dict.dataset.anchorSide;
  const loading = platform.ui.dict.getBoundingClientRect();
  const nearby = first.getBoundingClientRect();
  fixtureCheck(label+' the neighbouring word remains reachable with a card open',first.contains(document.elementFromPoint(nearby.left+nearby.width/2,nearby.top+nearby.height/2)));
  fixtureLookups.at(-1).callback({ok:true,result:{word:second.dataset.word,translation:'second meaning',entries:[{pos:'noun',items:Array.from({length:6},(_,i)=>({definition:'A long dictionary meaning '+i+' with enough detail to expand the card vertically.',gloss:'已经翻译的详细义项 '+i}))}]}});
  await settleFixture();
  const expanded = platform.ui.dict.getBoundingClientRect();
  fixtureCheck(label+' loaded definitions preserve the edge next to the word',platform.ui.dict.dataset.anchorSide===side&&Math.abs(loading[side==='below'?'top':'bottom']-expanded[side==='below'?'top':'bottom'])<1);
  fixtureCheck(label+' expanded definitions stay within the viewport',expanded.top>=7&&expanded.bottom<=innerHeight-7);
  const count = fixtureLookups.length;
  first.click();
  fixtureCheck(label+' a previously viewed word returns synchronously without a loading flash',fixtureLookups.length===count&&!platform.ui.dict.textContent.includes('正在查询')&&platform.ui.dict.querySelector('.lm-dict-word').textContent===first.dataset.word);
  fixtureCheck(label+' selection highlight follows the current word',first.classList.contains('lm-word-active')&&!second.classList.contains('lm-word-active'));
  const range = document.createRange(); range.selectNodeContents(second);
  getSelection().removeAllRanges();getSelection().addRange(range);
  second.click();
  fixtureCheck(label+' selecting text does not start an incidental lookup',fixtureLookups.length===count);
  getSelection().removeAllRanges();fixtureDeferredLookup=false;platform.hideDict();
  // Keep real DOM event propagation and hit testing, but advance hover timers
  // deterministically. Native :hover is supplied explicitly in headless mode.
  const originalSet = window.setTimeout, originalClear = window.clearTimeout;
  const timers = new Map(); let clock = 0, serial = 0;
  window.setTimeout = (fn,delay=0) => {const id=++serial;timers.set(id,{fn,at:clock+delay});return id;};
  window.clearTimeout = id => timers.delete(id);
  const advance = ms => {const until=clock+ms;for(;;){const next=[...timers].filter(([,t])=>t.at<=until).sort((a,b)=>a[1].at-b[1].at)[0];if(!next)break;timers.delete(next[0]);clock=next[1].at;next[1].fn();}clock=until;};
  for(const word of words){const matches=word.matches.bind(word);word.matches=selector=>selector===':hover'?word.fixtureHover===true:matches(selector);}
  const enter = (word,from=null) => {
    if(from){from.fixtureHover=false;from.dispatchEvent(new MouseEvent('mouseout',{bubbles:true,relatedTarget:word}));}
    word.fixtureHover=true;word.dispatchEvent(new MouseEvent('mouseover',{bubbles:true,relatedTarget:from}));
  };
  try {
    enter(first);
    fixtureCheck(label+' reopening a cached word on hover is immediate',first.classList.contains('lm-word-active')&&!platform.ui.dict.classList.contains('lm-hidden'));
    const ruby=document.createElement('ruby'),rt=document.createElement('rt');rt.textContent='reading';ruby.append(rt);first.append(ruby);
    first.dispatchEvent(new MouseEvent('mouseout',{bubbles:true,relatedTarget:rt}));
    rt.dispatchEvent(new MouseEvent('mouseover',{bubbles:true,relatedTarget:first}));
    enter(second,first);
    fixtureCheck(label+' hovering the cached neighbour switches synchronously',second.classList.contains('lm-word-active')&&!first.classList.contains('lm-word-active'));
    advance(500);
    fixtureCheck(label+' cached hover does not request either word again',fixtureLookups.length===count);
    fixtureCheck(label+' hover presents the short card without full definitions',
      platform.ui.dict.classList.contains('lm-mini')&&platform.ui.dict.querySelector('.lm-open-full')&&!platform.ui.dict.querySelector('.lm-word-card'));
    platform.ui.dict.querySelector('.lm-open-full').click();
    fixtureCheck(label+' opening the full card reuses cached definitions',
      !platform.ui.dict.classList.contains('lm-mini')&&platform.ui.dict.querySelector('.lm-word-card')&&fixtureLookups.length===count);
    ruby.remove();platform.hideDict();
  } finally {
    window.setTimeout=originalSet;window.clearTimeout=originalClear;
    for(const word of words){delete word.matches;delete word.fixtureHover;}
  }
};
`;

const shadowFixture = `
window.shadowClock = function(video) {
  let clock = performance.now();
  let tick;
  Object.defineProperty(performance, "now", { configurable: true, value: () => clock });
  window.setInterval = (callback, ms) => { if (ms === 70) tick = callback; return 101; };
  window.clearInterval = id => { if (id === 101) tick = null; };
  Object.defineProperty(video, "duration", {value: 130});
  Object.defineProperty(video, "readyState", {value: 4});
  return async (elapsed, time = video.currentTime) => {
    clock += elapsed;
    video.currentTime = time;
    tick?.();
    await settleFixture();
  };
};
`;

const youtubeCheck = `
const y = fixture;
y.ensureUi();
document.querySelector('.html5-video-player').append(y.ui.root);
document.body.append(y.ui.panel);
const v = document.querySelector('video');
Object.defineProperty(v,'currentTime',{value:0.5,writable:true});
Object.defineProperty(v,'paused',{get(){return this.fixturePaused ?? false;}});
v.pause=()=>{v.fixturePaused=true;}; v.play=()=>{v.fixturePaused=false;return Promise.resolve();};
y.replacePageRequest(async(type,data)=>{
 if(type==='LM_PING') return {};
 if(type==='LM_GET_TRACKS')return {videoId:'fixture',tracks:[{baseUrl:'fixture',languageCode:y.state.settings.learningLang}]};
 if(type==='LM_FETCH_TRACK')return {text:JSON.stringify({events:[{tStartMs:0,dDurationMs:1800,segs:[{utf8:y.state.settings.learningLang==='ja'?'日本語の字幕です。':'English caption.'}]}]})};
});
y.state.cues=[{start:0,end:1800,text:'hello world'}];
y.state.nativeCues=[{start:0,end:1800,text:'平台字幕译文'}];
y.renderTranscript();y.renderCurrent();
const beforeCard=fixtureTranslations.length;
await y.showDict(y.ui.learningLine.querySelector('.lm-word'));await y.ui.vocabButton.ready;
fixtureCheck('YouTube reuses aligned subtitles in the card without sending the sentence again',
  y.ui.dict.querySelector('.lm-context-translation').textContent==='平台字幕译文'&&fixtureTranslations.length===beforeCard);
let button=y.ui.dict.querySelector('.lm-dict-save');button.click();await y.ui.vocabButton.pending;
fixtureCheck('YouTube persists a confirmed save',fixtureData.local.vocab.length===1&&button.getAttribute('aria-pressed')==='true');
button.click();await y.ui.vocabButton.pending;
fixtureCheck('YouTube second click removes the saved record',fixtureData.local.vocab.length===0&&button.getAttribute('aria-pressed')==='false');
y.state.status='ready';y.renderTranscript();
await checkWordInteraction(y,'YouTube');
const foreignControl=document.createElement('button');
foreignControl.className='lm-word';document.body.append(foreignControl);
const originalSelection=window.getSelection;
let selectionReads=0, foreignTraversals=0;
const foreignClosest=foreignControl.closest.bind(foreignControl);
foreignControl.closest=(selector)=>{foreignTraversals++;return foreignClosest(selector);};
window.getSelection=()=>{selectionReads++;return originalSelection.call(window);};
try {
  for(const type of ['mouseover','mouseout']) foreignControl.dispatchEvent(new MouseEvent(type,{bubbles:true}));
  fixtureCheck('Foreign controls never enter YouTube dictionary hover handling',selectionReads===0&&foreignTraversals===0);
  y.ui.panel.querySelector('.lm-word').dispatchEvent(new MouseEvent('mouseover',{bubbles:true}));
  fixtureCheck('Transcript words still receive delegated hover handling',selectionReads>0);
} finally {
  window.getSelection=originalSelection;foreignControl.remove();y.hideDict();
}
v.currentTime=10;y.renderCurrent();
fixtureCheck('YouTube hides expired captions but keeps replay navigation',y.ui.learningLine.classList.contains('lm-hidden')&&y.state.index===0&&y.state.activeIndex===-1);
await Promise.all([chrome.storage.sync.set({enabled:false}),chrome.storage.local.set({vocab:[]})]);await settleFixture();
fixtureCheck('Simultaneous setting and vocabulary events disable the UI',!y.state.settings.enabled&&y.ui.root.classList.contains('lm-hidden')&&!document.documentElement.classList.contains('lm-hide-yt-captions'));
await Promise.all([chrome.storage.sync.set({enabled:true,learningLang:'ja',listenMode:true,fontSize:30}),chrome.storage.local.set({vocab:[]})]);await settleFixture();
fixtureCheck('Simultaneous changes reload the selected subtitle language',y.state.settings.learningLang==='ja'&&y.state.cues[0].text==='日本語の字幕です。');
fixtureCheck('YouTube applies font size and listening mode',y.ui.learningLine.style.fontSize==='30px'&&y.ui.subs.classList.contains('lm-listen'));
fixtureCheck('Listening subtitles are hidden until hover',getComputedStyle(y.ui.learningLine).opacity==='0');
await y.persist({listenMode:false,autoPause:true});await settleFixture();
y.state.cues=[{start:0,end:1800,text:'Current sentence'},{start:3000,end:4500,text:'Next sentence'}];
v.currentTime=1.6;y.renderCurrent();y.onTick();v.currentTime=1.9;y.onTick();
fixtureCheck('YouTube auto-pause stops at the actual subtitle end',v.fixturePaused===true);
fixtureCheck('YouTube expired subtitle stays hidden after auto-pause',y.ui.learningLine.classList.contains('lm-hidden'));
const player=document.querySelector('.html5-video-player'), fsWrap=player.parentElement;
const fsChange=host=>{
  player.style.width=host===player?'100vw':'';
  player.style.height=host===player?'100vh':'';
  Object.defineProperty(document,'fullscreenElement',{configurable:true,value:host});
  document.dispatchEvent(new Event('fullscreenchange'));
};
const right=element=>element.getBoundingClientRect().right;
const panelLeft=()=>y.ui.panel.getBoundingClientRect().left;
y.state.settings.panelOpen=true;v.currentTime=.5;
y.renderTranscript();y.renderCurrent();
for (const host of [fsWrap, player]) {
  fsChange(host);
  fixtureCheck('Fullscreen sidebar reserves a separate column',y.ui.panel.parentElement===host&&Math.abs(right(v)-panelLeft())<1&&Math.abs(right(y.ui.panel)-innerWidth)<1);
  fixtureCheck('Fullscreen video fits its column without cropping',getComputedStyle(v).objectFit==='contain');
  fixtureCheck('Fullscreen subtitles and native controls stay in the video column',right(y.ui.learningLine)<=panelLeft()+1&&right(player.querySelector('.ytp-chrome-bottom'))<panelLeft());
  await y.showDict(y.ui.panel.querySelector('.lm-word'));
  fixtureCheck('Dictionary stays visible in the fullscreen layer',y.ui.dict.parentElement===host&&y.ui.bridge.parentElement===host);
}
y.state.settings.panelOpen=false;fsChange(player);
fixtureCheck('Closing the sidebar releases the reserved width',!y.ui.panel.isConnected&&!player.classList.contains('lm-youtube-fullscreen-player'));
y.state.settings.panelOpen=true;fsChange(fsWrap);
y.state.settings.enabled=false;fsChange(fsWrap);
fixtureCheck('Disabling the extension releases the reserved width',!fsWrap.classList.contains('lm-youtube-fullscreen')&&!player.classList.contains('lm-youtube-fullscreen-player'));
y.state.settings.enabled=true;fsChange(fsWrap);
fsChange(null);
fixtureCheck('Exiting fullscreen restores the windowed layout',!fsWrap.classList.contains('lm-youtube-fullscreen')&&!player.classList.contains('lm-youtube-fullscreen-player')&&y.ui.panel.classList.contains('lm-docked')&&y.ui.panel.parentElement===document.documentElement);
const transcript=y.ui.panelBody;
const returnButton=y.ui.panel.querySelector('#lm-return-current');
const cueRow=index=>transcript.querySelector('[data-index="'+index+'"]');
function readingPosition() {
  const top=transcript.getBoundingClientRect().top;
  const first=[...transcript.querySelectorAll('.lm-cue')].find(row=>row.getBoundingClientRect().bottom>top);
  return [first.dataset.index,Math.round(first.getBoundingClientRect().top-top)];
}
const cueVisible=index=>{
  const row=cueRow(index).getBoundingClientRect(), box=transcript.getBoundingClientRect();
  return row.top>=box.top-1&&row.bottom<=box.bottom+1;
};
y.state.cues=Array.from({length:160},(_,i)=>({start:i*2000,end:i*2000+1750,text:'Caption '+i+' with enough words to wrap differently when the sidebar changes width.'}));
y.state.nativeCues=[];v.currentTime=201;y.renderTranscript();y.renderCurrent();
fixtureCheck('Transcript follows the cue well beyond the opening rows',cueVisible(100)&&transcript.scrollTop>0);
fsChange(player);
fixtureCheck('Entering fullscreen keeps the playing cue visible',cueVisible(100));
transcript.scrollTop=cueRow(42).getBoundingClientRect().top-transcript.getBoundingClientRect().top+transcript.scrollTop+8;
transcript.dispatchEvent(new Event('scroll'));
const reading=readingPosition();
v.currentTime=221;y.onTick();
fixtureCheck('Playback highlights newer captions without moving a manually scrolled list',!y.state.followTranscript&&cueRow(110).classList.contains('active')&&String(readingPosition())===String(reading));
fsChange(null);
const restored=readingPosition();
fixtureCheck('Exiting fullscreen preserves the visible row and its offset',restored[0]===reading[0]&&Math.abs(restored[1]-reading[1])<=1);
returnButton.click();
fixtureCheck('Return to current scrolls without seeking and restores follow',cueVisible(110)&&v.currentTime===221&&y.state.followTranscript);
v.currentTime=281;y.onTick();
fixtureCheck('Returning to current keeps following subsequent cues',cueVisible(140));
v.currentTime=281.9;returnButton.click();
fixtureCheck('Return to current during a subtitle gap reveals the last cue without seeking',cueVisible(140)&&v.currentTime===281.9);
y.state.cues=Array.from({length:1800},(_,i)=>({start:i*2000,end:i*2000+1750,text:'字幕 '+i+' '+('reactor '.repeat(i%7+1))}));
y.state.directTranslation=false;
y.state.nativeCues=[];v.currentTime=1801;y.renderTranscript();y.renderCurrent();
fixtureCheck('A long YouTube track mounts only a few pages around a distant playing cue',
  cueVisible(900)&&!cueRow(0)&&!cueRow(1799)&&transcript.querySelectorAll('.lm-cue').length<70);
const focusedPage=cueRow(900).parentElement;
const placeholder=transcript.querySelector('.lm-transcript-page[hidden="until-found"]');
fixtureCheck('Host hidden styles cannot collapse searchable YouTube transcript pages',
  placeholder.offsetHeight>0&&getComputedStyle(placeholder).contentVisibility==='hidden');
const editorButton=cueRow(900).querySelector('[data-caption-action="edit"]');
editorButton.click();
const editor=cueRow(900).querySelector('textarea');
editor.value='Edited draft';
transcript.scrollTop=transcript.scrollHeight;
transcript.dispatchEvent(new Event('scroll'));
fixtureCheck('Dragging to the end mounts the last page and preserves an offscreen caption editor',
  !!cueRow(1799)&&!y.state.followTranscript&&editor.isConnected&&editor.value==='Edited draft');
focusedPage.querySelector('[data-cancel]').click();
transcript.scrollTop=transcript.scrollHeight/3;
transcript.dispatchEvent(new Event('scroll'));
const manualPosition=readingPosition();
fixtureCheck('Returning from an editor releases its page and keeps the browser-find source text',
  !cueRow(900)&&focusedPage.getAttribute('hidden')==='until-found'&&focusedPage.textContent.includes('字幕 900'));
fsChange(player);fsChange(null);
const longRestored=readingPosition();
fixtureCheck('Windowed YouTube captions preserve the same row through fullscreen changes',
  longRestored[0]===manualPosition[0]&&Math.abs(longRestored[1]-manualPosition[1])<=2);
y.state.nativeCues[900]={text:'译文在阅读历史时到达'};
returnButton.click();
fixtureCheck('Return to current mounts an absent row with the latest translation and lookup controls',
  cueVisible(900)&&cueRow(900).querySelector('.lm-cue-native').textContent.includes('阅读历史')&&!!cueRow(900).querySelector('.lm-word'));
y.ui.panel.querySelector('[data-tab="words"]').click();
fixtureCheck('Return to current is specific to the transcript tab',returnButton.parentElement.hidden);
delete document.fullscreenElement;
const shadowStep=shadowClock(v);
y.state.settings.learningLang='en';y.state.learningTrack={languageCode:'en'};y.state.cues=[
  {start:40000,end:41700,text:'First English sentence.'},
  {start:42100,end:43500,text:'Next English sentence.'}];
y.state.tab='subs';y.renderPanel();
y.ui.panel.querySelector('[data-shadow-cue="0"]').click();
const lab=name=>y.ui.panel.querySelector('[data-shadow="'+name+'"]');
fixtureCheck('A transcript row opens the correct shadowing segment',y.state.tab==='shadow'&&lab('cue').textContent==='First English sentence.');
lab('count').value='2';lab('count').dispatchEvent(new Event('change',{bubbles:true}));
fixtureCheck('English practice can include adjoining cues',lab('cue').textContent.includes('Next English sentence.'));
lab('count').value='1';lab('count').dispatchEvent(new Event('change',{bubbles:true}));
lab('rounds').value='1';lab('captions').value='hidden';
v.playbackRate=1.25;
lab('start').click();
fixtureCheck('Shadowing countdown hides the overlay and uses the chosen practice speed',lab('cue').hidden&&document.documentElement.classList.contains('lm-shadow-blind')&&v.playbackRate===.8);
await shadowStep(1800);await shadowStep(75);
fixtureCheck('Simultaneous shadowing starts at the selected cue and asks the learner to speak',!v.paused&&Math.abs(v.currentTime-39.82)<.01&&lab('status').textContent.includes('开口'));
await shadowStep(1800,41.7);
fixtureCheck('Shadowing stops at the segment boundary and restores the previous playback speed',v.paused&&v.playbackRate===1.25&&!lab('cue').hidden&&lab('status').textContent.includes('已完成 1 轮'));
y.ui.panel.querySelector('[data-tab="subs"]').click();
fixtureCheck('Switching back preserves the subtitle tab and removes the training view',!y.ui.panel.classList.contains('lm-shadow-open')&&y.ui.panel.querySelector('.lm-shadowing').hidden);
y.state.directTranslation=true;y.state.settings.showNative=true;v.currentTime=40.5;
y.state.nativeCues=[null,{text:'下一句'}];
fixtureTranslationFails=true;
y.renderTranscript();y.renderCurrent();await settleFixture();
const englishRetry=()=>cueRow(0).querySelector('[data-caption-action="translate"]');
fixtureCheck('English translation failure offers a retry only for the failed caption',
  englishRetry()?.textContent==='重试翻译'&&!cueRow(1).querySelector('[data-caption-action="translate"]'));
fixtureTranslationFails=false;
y.renderTranscript();
const englishRetryButton=englishRetry();
englishRetryButton.click();
fixtureCheck('A remounted English retry button disables during the request',englishRetryButton.disabled);
await settleFixture();
fixtureCheck('Retry updates the English overlay and row without seeking or leaving stale actions',
  fixtureTranslations.at(-1).refresh&&y.ui.nativeLine.textContent===y.state.cues[0].text&&
  cueRow(0).querySelector('.lm-cue-native').textContent===y.ui.nativeLine.textContent&&!englishRetry()&&v.currentTime===40.5);

`;

const primeCheck = String.raw`
const p=fixture,v=document.querySelector('video');
Object.defineProperty(v,'currentTime',{value:0.5,writable:true});
Object.defineProperty(v,'paused',{get(){return this.fixturePaused ?? false;}});
v.pause=()=>{v.fixturePaused=true;};v.play=()=>{v.fixturePaused=false;return Promise.resolve();};
p.mount();
fixtureCheck('Prime waits for subtitles before offering a download',p.ui.archiveButton.disabled);
p.applyTrack('<tt xml:lang="en"><body><div><p begin="0s" end="1.8s">hello world</p><p begin="3s" end="4.5s">another sentence</p></div></body></tt>');
await settleFixture();
fixtureCheck('Prime parses full XML subtitles with the real DOM',p.state.cues.length===2&&p.state.fullTrack);
p.state.native[0]='本句已译';
const beforeCard=fixtureTranslations.length;
await p.showDict(p.ui.learningLine.querySelector('.lm-word'));await p.ui.vocabButton.ready;
fixtureCheck('Prime reuses the translation for this cue without sending it again',
  p.ui.dict.querySelector('.lm-context-translation').textContent==='本句已译'&&fixtureTranslations.length===beforeCard);
let button=p.ui.dict.querySelector('.lm-dict-save');button.click();await p.ui.vocabButton.pending;
fixtureCheck('Prime dictionary saves through the real storage queue',fixtureData.local.vocab.length===1&&button.getAttribute('aria-pressed')==='true');
button.click();await p.ui.vocabButton.pending;
fixtureCheck('Prime dictionary removes through the real storage queue',fixtureData.local.vocab.length===0&&button.getAttribute('aria-pressed')==='false');
await checkWordInteraction(p,'Prime');
v.currentTime=2;p.renderCurrent();fixtureCheck('Prime clears subtitle gaps',p.ui.learningLine.classList.contains('lm-hidden')&&p.state.index===0);
await chrome.storage.sync.set({enabled:false});await settleFixture();
fixtureCheck('Prime disable restores the native caption layer',p.ui.root.classList.contains('lm-hidden')&&!document.documentElement.classList.contains('lm-prime-captions'));
await chrome.storage.sync.set({enabled:true,fontSize:30,playbackRate:0.75,showNative:false,listenMode:true,panelOpen:false});await settleFixture();
fixtureCheck('Prime synchronizes saved settings live',p.ui.learningLine.style.fontSize==='30px'&&v.playbackRate===0.75&&p.ui.panel.classList.contains('lm-collapsed')&&p.ui.subs.classList.contains('lm-listen'));
await p.togglePanel();fixtureCheck('Prime panel preference persists successfully',fixtureData.sync.panelOpen===true&&!p.ui.panel.classList.contains('lm-collapsed'));
await chrome.storage.sync.set({learningLang:'ja',listenMode:false});await settleFixture();
p.applyTrack('WEBVTT\nLanguage: ja\n\n00:00.000 --> 00:03.000\n日本語の字幕です。');v.currentTime=0.5;p.renderCurrent();
await p.showDict(p.ui.learningLine.querySelector('.lm-word'));await p.ui.vocabButton.ready;
fixtureCheck('Prime non-English cards use the selected-language pronunciation control',!!p.ui.dict.querySelector('[data-accent="read"]')&&!p.ui.dict.querySelector('[data-accent="us"]'));
fixtureCheck('Prime panel remains inside the viewport',p.ui.panel.getBoundingClientRect().bottom<=innerHeight+1);
const shadowStep=shadowClock(v);
p.hideDict();
p.applyTrack('WEBVTT\nLanguage: ja\n\n00:00.000 --> 00:00.900\n先に聞いてください。\n\n00:03.000 --> 00:04.600\n声に出して練習します。');
p.playback.timeline.setBreaks([{start:1000,end:2000}]);
p.ui.panel.querySelector('[data-shadow-cue="1"]').click();
const lab=name=>p.ui.panel.querySelector('[data-shadow="'+name+'"]');
fixtureCheck('Prime offers Japanese text and optional furigana in the practice panel',lab('cue').lang==='ja'&&lab('cue').textContent==='声に出して練習します。'&&!lab('reading').hidden);
lab('mode').value='repeat';lab('rounds').value='1';lab('start').click();
await shadowStep(1800);await shadowStep(75);
fixtureCheck('Prime maps the selected programme segment across a known ad break',!v.paused&&Math.abs(v.currentTime-3.82)<.01);
const ad=document.createElement('span');ad.className='atvwebplayersdk-adtimeindicator-text';ad.textContent='広告 0:11';document.body.append(ad);
await shadowStep(320);
fixtureCheck('An ad interrupts Prime practice without stopping the ad player',!v.paused&&lab('start').disabled&&!!lab('status').textContent.includes('广告'));
ad.remove();
p.onTick();
await shadowStep(450,4.5);p.onTick();
fixtureCheck('Prime offers to retry the interrupted round after the ad',!lab('start').disabled&&lab('start').textContent.includes('重练'));
lab('start').click();
await shadowStep(1800);await shadowStep(75);await shadowStep(1850,5.6);
fixtureCheck('Listen-and-repeat pauses the video for speaking',v.paused);
await shadowStep(1800);
fixtureCheck('Listen-and-repeat opens a separate speaking window with the video paused',v.paused&&lab('status').textContent.includes('现在复述'));
await shadowStep(3700);
fixtureCheck('Prime completes the listen-and-repeat round',v.paused&&lab('status').textContent.includes('已完成 1 轮'));
function clickPrimeControl(button) {
  const bounds=button.getBoundingClientRect();
  const hit=document.elementFromPoint(bounds.x+bounds.width/2,bounds.y+bounds.height/2);
  fixtureCheck(button.textContent+' is reachable without the other Prime controls covering it',hit===button||button.contains(hit));
  const pressed=new PointerEvent('pointerdown',{bubbles:true,cancelable:true,button:0,pointerId:51});
  button.dispatchEvent(pressed);
  fixtureCheck(button.textContent+' keeps its click instead of starting a drag',!pressed.defaultPrevented);
  button.click();
}
const transcript=p.ui.panel.querySelector('[data-act="transcript"]');
const shadow=p.ui.panel.querySelector('[data-act="shadow"]');
clickPrimeControl(transcript);
fixtureCheck('Prime switches back from shadowing to the loaded transcript',transcript.getAttribute('aria-pressed')==='true'&&!p.ui.panel.classList.contains('lm-shadow-open')&&getComputedStyle(p.ui.panelBody).display!=='none'&&p.ui.panelBody.querySelectorAll('.lm-cue').length===2);
clickPrimeControl(transcript);
fixtureCheck('Pressing the active transcript tab keeps the sidebar expanded',!p.ui.panel.classList.contains('lm-collapsed'));
clickPrimeControl(shadow);
lab('start').click();
fixtureCheck('Prime starts a practice session before testing the return button',p.ui.shadow.active());
clickPrimeControl(transcript);
fixtureCheck('Returning to the transcript stops an active practice session and clears blind captions',!p.ui.shadow.active()&&!document.documentElement.classList.contains('lm-shadow-blind'));
clickPrimeControl(p.ui.toolbar.querySelector('button'));await settleFixture();
fixtureCheck('The separate Prime toolbar button can collapse the panel',p.ui.panel.classList.contains('lm-collapsed'));
clickPrimeControl(transcript);await settleFixture();
fixtureCheck('The transcript tab expands a collapsed panel',!p.ui.panel.classList.contains('lm-collapsed')&&p.ui.panelBody.querySelectorAll('.lm-cue').length===2);

const host=document.getElementById('prime-player');
const nativeButton=host.querySelector('button');
Object.defineProperties(v,{videoWidth:{value:1920},videoHeight:{value:1080}});
p.ui.panel.style.left='344px';
p.ui.panel.style.top='142px';
p.ui.panel.style.right='auto';
host.classList.add('fixture-fullscreen');
Object.defineProperty(document,'fullscreenElement',{configurable:true,value:host});
document.dispatchEvent(new Event('fullscreenchange'));
const rect=node=>node.getBoundingClientRect();
const sidebar=p.ui.panel;
const split=()=>Math.abs(rect(v).right-rect(sidebar).left)<1&&Math.abs(rect(sidebar).right-innerWidth)<1;
fixtureCheck('Prime reserves a full-height sidebar outside the video',split()&&rect(sidebar).top===0&&Math.abs(rect(sidebar).bottom-innerHeight)<1);
fixtureCheck('Prime preserves aspect ratio and centers the subtitles on the letterboxed picture',getComputedStyle(v).objectFit==='contain'&&Math.abs(rect(p.ui.root).height-rect(v).width*9/16)<1&&rect(p.ui.root).top>0);
fixtureCheck('Prime native controls stay visible on the video side',rect(nativeButton).right<=rect(sidebar).left&&document.elementFromPoint(rect(nativeButton).left+4,rect(nativeButton).top+4)===nativeButton);
clickPrimeControl(shadow);
fixtureCheck('Shadowing uses the same reserved space in fullscreen',p.ui.panel.classList.contains('lm-shadow-open')&&split());
clickPrimeControl(transcript);
await p.showDict(sidebar.querySelector('.lm-word'));
fixtureCheck('Fullscreen word cards remain visible inside the subtitle column',p.ui.dict.parentElement===host&&rect(p.ui.dict).left>=rect(sidebar).left&&rect(p.ui.dict).right<=innerWidth);
p.hideDict();
clickPrimeControl(p.ui.collapseButton);await settleFixture();
fixtureCheck('Collapsing Prime restores full-width video and native controls',Math.abs(rect(v).width-innerWidth)<1&&rect(nativeButton).right>innerWidth-25&&getComputedStyle(sidebar).display==='none');
clickPrimeControl(p.ui.toolbar.querySelector('button'));await settleFixture();
fixtureCheck('Reopening the sidebar reserves room without reloading subtitle cues',split()&&p.ui.panelBody.querySelectorAll('.lm-cue').length===2);
await chrome.storage.sync.set({enabled:false});await settleFixture();
fixtureCheck('Disabling LinguaMate releases the space while remaining fullscreen',Math.abs(rect(v).width-innerWidth)<1&&p.ui.panel.classList.contains('lm-hidden'));
await chrome.storage.sync.set({enabled:true});await settleFixture();
fixtureCheck('Reenabling LinguaMate restores the fullscreen layout',split());
host.classList.remove('fixture-fullscreen');
delete document.fullscreenElement;
document.dispatchEvent(new Event('fullscreenchange'));
fixtureCheck('Exiting Prime fullscreen restores the video and the saved sidebar position',rect(v).width===800&&rect(sidebar).left===344&&rect(sidebar).top===142&&sidebar.parentElement===document.documentElement);
host.classList.add('dv-player-fullscreen','fixture-fullscreen');
p.mount();
fixtureCheck('Prime also reserves space when its player supplies a page fullscreen class',split());
host.classList.remove('dv-player-fullscreen','fixture-fullscreen');
p.mount();
fixtureCheck('Leaving page fullscreen releases the reserved space',!host.classList.contains('lm-prime-split')&&rect(v).width===800);

// On Amazon Japan the surface and controls fit beside the sidebar while
// the fixed video can still use the entire viewport, even outside fullscreen.
host.id='dv-web-player';
const primeStyles=document.createElement('style');
primeStyles.textContent=[
  '#dv-web-player.fixture-window {position:fixed; left:38px; top:64px; width:960px; height:540px}',
  '#dv-web-player .atvwebplayersdk-video-surface {position:relative;width:100%;height:100%}',
  '#dv-web-player .webPlayerUIContainer {display:block}',
  '#dv-web-player .atvwebplayersdk-video-surface video {',
  '  position:fixed!important; inset:0!important; width:100vw!important; height:100vh!important;',
  '  object-fit:cover!important; max-width:none!important;',
  '}'
].join('\n');
document.head.append(primeStyles);
const surface=host.querySelector('.scalingVideoContainer');
surface.classList.add('atvwebplayersdk-video-surface');
host.classList.add('dv-player-fullscreen','fixture-fullscreen');
p.mount();
const sharesPlayer=()=>Math.abs(rect(v).left-rect(host).left)<1&&Math.abs(rect(v).top-rect(host).top)<1&&
  Math.abs(rect(v).right-rect(sidebar).left)<1&&Math.abs(rect(sidebar).right-rect(host).right)<1&&
  Math.abs(rect(v).bottom-rect(host).bottom)<1&&Math.abs(rect(sidebar).bottom-rect(host).bottom)<1&&
  Math.abs(rect(sidebar).top-rect(host).top)<1&&rect(nativeButton).right<=rect(sidebar).left&&
  getComputedStyle(v).objectFit==='contain'&&rect(p.ui.root).right<=rect(sidebar).left+1;
fixtureCheck('Amazon Japan windowed playback constrains the actual fixed video as well as its surface',sharesPlayer());
Object.defineProperty(document,'fullscreenElement',{configurable:true,value:host});
document.dispatchEvent(new Event('fullscreenchange'));
fixtureCheck('A Prime video with viewport overrides stays clear of subtitles in browser fullscreen',sharesPlayer());
delete document.fullscreenElement;
host.classList.remove('dv-player-fullscreen','fixture-fullscreen');
host.classList.add('fixture-window');
document.dispatchEvent(new Event('fullscreenchange'));
fixtureCheck('Exiting to an inset player keeps video, native controls and subtitles inside the player',sharesPlayer());
const originalWidth=rect(v).width;
p.mount();p.mount();
fixtureCheck('Repeated layout passes do not shrink the picture again',rect(v).width===originalWidth);
host.style.width='730px';
p.mount();
fixtureCheck('The sidebar follows a narrower player and centers captions over the scaled picture',
  sharesPlayer()&&rect(v).width<originalWidth&&Math.abs(rect(p.ui.root).height-rect(v).width*9/16)<1&&
  Math.abs(rect(p.ui.root).top+rect(p.ui.root).height/2-rect(host).top-rect(host).height/2)<1);
clickPrimeControl(p.ui.collapseButton);await settleFixture();
fixtureCheck('Collapsing the inset panel releases Prime sizing rules',rect(v).width===innerWidth&&!host.classList.contains('lm-prime-split'));
clickPrimeControl(p.ui.toolbar.querySelector('button'));await settleFixture();
fixtureCheck('The inset sidebar reopens without losing the transcript',sharesPlayer()&&p.ui.panelBody.querySelectorAll('.lm-cue').length===2);
host.style.removeProperty('width');
host.classList.remove('fixture-window');
surface.classList.remove('atvwebplayersdk-video-surface');
primeStyles.remove();
host.id='prime-player';
p.mount();

const heading=document.createElement('div');
heading.className='atvwebplayersdk-title-text';
heading.textContent='字幕 <検証>';
host.append(heading);
await chrome.storage.sync.set({japaneseFurigana:'off'});await settleFixture();
const archiveTrack='WEBVTT\nLanguage: ja\n\n00:57.000 --> 00:59.000\n字幕 & とても難しい\n\n00:01.000 --> 00:02.000\nかなだけ';
p.applyTrack(archiveTrack);
fixtureCheck('Unconfirmed Prime coverage is labeled as already loaded subtitles',p.ui.archiveButton.textContent==='保存已读取字幕'&&p.ui.archiveStatus.textContent.includes('可能不完整'));
const existingRows=p.ui.cueRows.slice();
window.dispatchEvent(new MessageEvent('message',{source:window,data:{source:'linguamate-prime',type:'LM_TRACK',role:'content',lang:'ja',text:archiveTrack}}));
fixtureCheck('An episode track upgrades export coverage without replacing subtitle rows',p.ui.archiveButton.textContent==='保存整集字幕'&&existingRows.every((row,index)=>row===p.ui.cueRows[index]));
const captureArchive=()=>new Promise((resolve,reject)=>{
  const capture=event=>{
    if(event.target.tagName!=='A'||!event.target.download)return;
    document.removeEventListener('click',capture,true);
    event.preventDefault();
    fetch(event.target.href).then(response=>response.text()).then(html=>resolve({html,filename:event.target.download}),reject);
  };
  document.addEventListener('click',capture,true);
});
let saved=captureArchive();
p.ui.archiveButton.click();
fixtureCheck('Generating an archive prevents duplicate downloads',p.ui.archiveButton.disabled);
const completeArchive=await saved;
const doc=new DOMParser().parseFromString(completeArchive.html,'text/html');
fixtureCheck('Prime archives original subtitles and timestamps including lines after the playhead',doc.querySelectorAll('li').length===2&&doc.querySelector('li').textContent==='00:00:01かなだけ'&&doc.querySelectorAll('li')[1].textContent.includes('00:00:57'));
fixtureCheck('Japanese exports include furigana even when the on-screen setting is off',doc.querySelector('ruby').textContent==='字幕じまく'&&doc.querySelector('rt').textContent==='じまく');
fixtureCheck('Prime writes the episode name safely and preserves characters and missing readings',doc.querySelector('h1').textContent==='字幕 <検証>'&&completeArchive.filename.endsWith(' - ja.html')&&doc.querySelectorAll('li')[1].textContent.includes('& とても難しい')&&doc.body.textContent.includes('未能注音'));
await chrome.storage.sync.set({learningLang:'en'});await settleFixture();
fixtureCheck('Changing the language does not offer an archive of the previous track',p.ui.archiveButton.disabled);
const nativeCaption=document.createElement('span');
nativeCaption.className='atvwebplayersdk-captions-text';
nativeCaption.textContent='A later English subtitle';
host.append(nativeCaption);
v.currentTime=10;p.scrapeLiveCaption();
nativeCaption.textContent='An earlier English subtitle';
v.currentTime=4;p.scrapeLiveCaption();
saved=captureArchive();
p.ui.archiveButton.click();
const partialArchive=await saved;
fixtureCheck('A live archive labels partial coverage and keeps both captions in time order after a backward seek',partialArchive.filename.endsWith(' - en - 已读取.html')&&partialArchive.html.includes('可能缺少未播放')&&partialArchive.html.includes('An earlier English subtitle')&&partialArchive.html.indexOf('An earlier English subtitle')<partialArchive.html.indexOf('A later English subtitle')&&!partialArchive.html.includes('<rt>'));

// This fixture disables interval timers. Only native DOM changes can switch the overlay.
host.id='dv-web-player';
const captionHost=document.createElement('div');
captionHost.className='atvwebplayersdk-player-container';
host.append(captionHost);
captionHost.append(nativeCaption);
p.mount();
v.currentTime=5;
nativeCaption.firstChild.data='A short line';
await settleFixture();
fixtureCheck('A native text mutation switches the Prime overlay and sidebar immediately',
  p.ui.learningLine.textContent==='A short line'&&p.ui.activeRow.querySelector('.lm-cue-learning').textContent==='A short line');
v.currentTime=5.15;
const nextCaption=nativeCaption.cloneNode(false);
nextCaption.textContent='Another short line';
nativeCaption.replaceWith(nextCaption);
await settleFixture();
fixtureCheck('An entire replacement subtitle can appear between polling ticks',p.ui.learningLine.textContent==='Another short line');
v.currentTime=5.2;
nextCaption.remove();
await settleFixture();
fixtureCheck('Removing the native subtitle clears the Prime overlay and sidebar highlight',p.ui.learningLine.classList.contains('lm-hidden')&&!p.ui.activeRow);

p.playback.timeline.reset();
v.currentTime=0.5;
const wordsPerLine='This is a complete sentence with many interactive words in the subtitle.';
const longTrack=Array.from({length:1200},(_,i)=>({
  start:i*2000,end:i*2000+1800,text:wordsPerLine+' '+i
}));
p.applyTrack(JSON.stringify(longTrack),'en','content');
fixtureCheck('A prefetched track from a different scene cannot displace the current live transcript',
  !p.state.fullTrack&&p.ui.panelBody.textContent.includes('A short line'));
heading.textContent='Next episode';
p.onTick();
fixtureCheck('A same-page episode change releases the old transcript and overlay before the new subtitles arrive',
  !p.state.cues.length&&!p.ui.cueRows.length&&!p.ui.learningLine.textContent&&p.ui.archiveButton.disabled);
p.applyTrack(JSON.stringify(longTrack),'en','content');
if (!p.state.followTranscript) p.ui.followButton.click();
await settleFixture();
const longPanel=p.ui.panelBody;
const firstLine=p.ui.cueRows[0].querySelector('.lm-cue-learning');
fixtureCheck('A long Prime track keeps all transcript text and only creates word nodes near the viewport',
  p.ui.cueRows.length===1200&&firstLine.querySelector('.lm-word')&&!p.ui.cueRows.at(-1)&&
  longPanel.textContent.includes('subtitle. 1199')&&longPanel.querySelectorAll('.lm-cue').length<70&&longPanel.querySelectorAll('.lm-word').length<700);
v.currentTime=2398.5;
p.renderCurrent();
const lastLine=p.ui.cueRows.at(-1).querySelector('.lm-cue-learning');
fixtureCheck('Seeking near the end enables lookup there and releases offscreen word nodes',
  p.ui.activeRow===p.ui.cueRows.at(-1)&&lastLine.querySelector('.lm-word')&&!firstLine.isConnected&&
  !p.ui.cueRows[0]&&longPanel.textContent.includes('subtitle. 0')&&longPanel.querySelectorAll('.lm-word').length<700);
longPanel.scrollTop=longPanel.scrollHeight/2;
longPanel.dispatchEvent(new Event('scroll'));
const manualTop=longPanel.scrollTop;
v.currentTime=41;p.renderCurrent();
fixtureCheck('Prime manual reading does not mount a faraway current cue or steal the scroll position',
  !p.state.followTranscript&&!p.ui.cueRows[20]&&longPanel.scrollTop===manualTop);
p.ui.followButton.click();
const activeBounds=p.ui.activeRow.getBoundingClientRect(),listBounds=longPanel.getBoundingClientRect();
fixtureCheck('Prime resumes following at the right historical timestamp',
  p.ui.activeRow===p.ui.cueRows[20]&&activeBounds.top>=listBounds.top-1&&activeBounds.bottom<=listBounds.bottom+1&&
  longPanel.querySelectorAll('.lm-cue').length<70);
longPanel.dispatchEvent(new Event('scroll'));
fixtureCheck('Prime ignores its own return-to-current scroll event',p.state.followTranscript);
longPanel.scrollTop=longPanel.scrollHeight/2;
longPanel.dispatchEvent(new Event('scroll'));
const aheadTop=longPanel.scrollTop;
v.currentTime=43;p.renderCurrent();
fixtureCheck('Reading ahead on a complete Prime track survives the next playing cue',
  !p.state.followTranscript&&longPanel.scrollTop===aheadTop&&!p.ui.cueRows[21]);
longPanel.scrollTop=longPanel.scrollHeight;
longPanel.dispatchEvent(new Event('scroll'));
longPanel.dispatchEvent(new Event('scroll'));
fixtureCheck('The end of a complete Prime track stays readable without resuming playback follow',
  !p.state.followTranscript&&p.ui.cueRows.at(-1)?.isConnected);
p.ui.followButton.click();
fixtureCheck('Prime can resume following from the end of a complete transcript without seeking',
  p.state.followTranscript&&p.ui.cueRows[21]?.isConnected&&p.ui.activeRow===p.ui.cueRows[21]&&v.currentTime===43);

const flowHeight=rect(host).height;
p.mount();p.mount();
fixtureCheck('Measuring an in-flow video with a title below does not grow the player',rect(host).height===flowHeight&&rect(v).height===450);
const replacement=document.createElement('video');
v.replaceWith(replacement);
host.className='dv-player-fullscreen fixture-fullscreen';
host.removeAttribute('style');
p.mount();
fixtureCheck('Replacing the player video between episodes restores the split and releases the old video',
  !v.classList.contains('lm-prime-video')&&Math.abs(rect(replacement).right-rect(sidebar).left)<1&&
  Math.abs(rect(sidebar).right-innerWidth)<1&&rect(replacement).height===innerHeight);
replacement.remove();
p.mount();
fixtureCheck('Closing a Prime episode releases both the reserved column and the video styles',
  !host.classList.contains('lm-prime-split')&&!host.style.getPropertyValue('--lm-prime-width')&&
  !replacement.classList.contains('lm-prime-video'));

`;

for (const platform of ["youtube", "prime"]) {
  test(`${platform} UI uses real Chrome DOM and the background storage handler`, { timeout: 45000 }, (t) => {
    if (!chrome) return t.skip("Set CHROME_PATH to enable browser integration tests");
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "linguamate-browser-ui-"));
    try {
      let content = source(`src/content/${platform}.js`);
      const expose = platform === "prime"
        ? "window.fixture={state,ui,mount,applyTrack,renderCurrent,showDict,hideDict,togglePanel,onTick,playback,scrapeLiveCaption};"
        : "window.fixture={state,ui,ensureUi,renderPanel,renderTranscript,renderCurrent,showDict,hideDict,persist,onTick,replacePageRequest(fn){requestPage=fn;}};";
      content = platform === "prime" ? content.replace("  boot();", expose)
        : content.replace('  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot);\n  else boot();', expose);
      const checks = platform === "prime" ? primeCheck : youtubeCheck;
      const finish = `
      (async()=>{try{${checks}\n document.title='LM_BROWSER_RESULT:'+btoa(unescape(encodeURIComponent(JSON.stringify({passed:true,checks:fixtureResults}))));}
      catch(error){document.title='LM_BROWSER_RESULT:'+btoa(unescape(encodeURIComponent(JSON.stringify({passed:false,error:error.stack,checks:fixtureResults}))));}})();`;
      const scripts = [bridge, shadowFixture, source("src/background/service-worker.js"), ...["languages", "defaults", "frequency", "captions", "feedback", "japanese", "japanese-ui", "japanese-client", "vocab-button", "word-card", "dict-session", "transcript-window", "shadowing", "prime-manifest", "prime-timeline"].map((name) => source(`src/shared/${name}.js`)), ...(platform === "prime" ? [source("src/content/prime-archive.js")] : []), content, finish];
      const player = platform === "youtube"
        ? '<div id="video-stage" style="position:relative;width:100vw;height:100vh"><div class="html5-video-player" style="position:relative"><div class="html5-video-container"><video style="width:800px;height:450px;left:50px"></video></div><div class="ytp-chrome-bottom" style="position:absolute;width:calc(100vw - 24px);left:12px;bottom:0"></div></div></div>'
        : '<style>.fixture-fullscreen{position:fixed;inset:0}.fixture-fullscreen .scalingVideoContainer{transform:translateX(12px)}.fixture-fullscreen video{position:absolute;inset:0;width:100vw;height:100vh;object-fit:cover}.fixture-fullscreen .webPlayerUIContainer{display:block}.webPlayerUIContainer{display:none;position:absolute;inset:0;width:100vw;pointer-events:none}.webPlayerUIContainer button{position:absolute;pointer-events:auto;right:10px;top:10px}</style><div id="prime-player"><div class="fixture-media" style="width:100vw"><div class="scalingVideoContainer"><video></video></div></div><div class="webPlayerUIContainer"><button type="button">Fullscreen</button></div></div>';
      const html = `<!doctype html><meta charset="utf-8"><title>pending</title><style>body{margin:0;background:#111}video{display:block;width:800px;height:450px}${source("src/content/youtube.css")}${source("src/content/prime.css")}${source("src/shared/shadowing.css")}[hidden]{display:none!important}</style>${player}${scripts.map((script) => `<script>${script.replace(/<\/script/gi, "<\\/script")}</script>`).join("")}`;
      const file = path.join(directory, `${platform}.html`);
      fs.writeFileSync(file, html, "utf8");
      const output = execFileSync(chrome, ["--headless", "--disable-gpu", "--no-first-run", "--disable-extensions", `--user-data-dir=${path.join(directory, "profile")}`, "--window-size=1280,900", "--virtual-time-budget=5000", "--dump-dom", pathToFileURL(file).href + "?v=fixture"], { encoding: "utf8", timeout: 35000, maxBuffer: 4 * 1024 * 1024, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
      const encoded = output.match(/<title>LM_BROWSER_RESULT:([^<]+)<\/title>/)?.[1];
      assert.ok(encoded, `Browser did not complete: ${output.slice(0, 300)}`);
      const result = JSON.parse(Buffer.from(encoded, "base64").toString("utf8"));
      assert.equal(result.passed, true, JSON.stringify(result, null, 2));
      assert.ok(result.checks.length >= 9);
    } finally {
      fs.rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
}
