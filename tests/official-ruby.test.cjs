const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const test = require("node:test");
const { primeHarness } = require("./prime-harness.cjs");
const source = file => fs.readFileSync(path.resolve(__dirname, "..", file), "utf8");
const plain = value => JSON.parse(JSON.stringify(value));
const marked = "この<ruby>赤石<rt>せきせき</rt></ruby>はエイジャといって―";
const text = "この赤石はエイジャといって―";
const flat = "この赤石せきせきはエイジャといって―";
const ruby = [{ start: 2, end: 4, reading: "せきせき" }];
const settings = { learningLang: "ja", japaneseFurigana: "all" };
const track = sentence => "WEBVTT\nLanguage: ja\n\n00:00.000 --> 00:05.000\n" + sentence;

function live(h, html) {
  const node = h.document.createElement("div");
  node.className = "atvwebplayersdk-captions-text";
  node.innerHTML = html;
  h.document.documentElement.append(node);
  return node;
}

test("Prime live ruby reaches the caption and glossary without entering dialogue or translation", async () => {
  const h = primeHarness({ settings });
  const node = live(h, marked);
  h.prime.scrapeLiveCaption();
  assert.equal(h.prime.state.cues[0].text, text);
  assert.deepEqual(plain(h.prime.state.cues[0].ruby), ruby);
  assert.equal(h.prime.ui.learningLine.querySelector("rt").textContent, "せきせき");
  await h.flush();
  assert.deepEqual(plain(h.requests.find(r => r.type === "LM_JA_ANALYZE").ruby), ruby);
  h.advance(120);
  await h.flush();
  const translation = h.requests.find(r => r.type === "LM_TRANSLATE");
  assert.equal(translation.text, text);
  const first = h.prime.state.cues[0];
  node.innerHTML = "この 赤石はエイジャといって―";
  h.video.currentTime = .25;
  h.prime.scrapeLiveCaption();
  assert.equal(h.prime.state.cues.length, 1);
  assert.equal(h.prime.state.cues[0], first);
  assert.deepEqual(plain(first.ruby), ruby);
  h.prime.applyTrack(track(text), "ja", "content");
  assert.deepEqual(plain(h.prime.state.cues[0].ruby), ruby, "later plain tracks keep time-aligned native ruby");
});

test("a matching Prime overlay can add ruby to a plain track without replacing its timing or translation", () => {
  const h = primeHarness({ settings });
  h.prime.applyTrack(track(text), "ja", "content");
  h.video.currentTime = 1;
  const origin = h.prime.state.cues[0];
  h.prime.state.native[0] = "这块红石";
  const node = live(h, "<ruby>館<rt>やかた</rt></ruby>です");
  h.prime.scrapeLiveCaption();
  assert.equal(origin.ruby, undefined);
  node.innerHTML = marked.replace("この", "この ");
  h.prime.scrapeLiveCaption();
  assert.equal(h.prime.state.cues[0], origin);
  assert.equal(h.prime.state.native[0], "这块红石");
  assert.deepEqual(plain(origin), { start: 0, end: 5000, text, ruby });
  assert.equal(h.prime.ui.learningLine.querySelector("rt").textContent, "せきせき");
  h.prime.applyTrack(track("<ruby>館<rt>やかた</rt></ruby>です"), "ja", "content");
  assert.equal(h.prime.state.cues[0], origin, "a preloaded episode cannot replace this one");
});

test("Prime TextTrack and repeat downloads preserve official readings on the right occurrence", () => {
  const h = primeHarness({ settings, textTracks: [{ language: "ja", mode: "showing", cues: [{ startTime: 0, endTime: 5, text: marked }] }] });
  h.prime.syncTextTracks();
  assert.deepEqual(plain(h.prime.state.cues[0]), { start: 0, end: 5000, text, ruby });
  const downloaded = primeHarness({ settings });
  downloaded.prime.applyTrack(track(text), "ja", "content");
  const cue = downloaded.prime.state.cues[0];
  downloaded.prime.applyTrack(track(marked), "ja", "content");
  assert.equal(downloaded.prime.state.cues[0], cue);
  assert.deepEqual(plain(cue.ruby), ruby);
});

test("Prime removes leaked kana only with exact, timed native evidence and rejects stale translations", async () => {
  const h = primeHarness({ settings, deferredTranslation: true });
  h.prime.applyTrack(track(flat), "ja", "content");
  const cue = h.prime.state.cues[0];
  assert.equal(cue.text, flat);
  assert.equal(h.pendingTranslations[0].message.text, flat);
  h.prime.state.native[0] = "旧译文";
  h.prime.renderPanel();
  const node = live(h, marked.replace("せきせき", "あかし"));
  h.prime.scrapeLiveCaption();
  assert.equal(cue.text, flat, "an unrelated reading must not erase dialogue");
  node.innerHTML = marked;
  h.video.currentTime = 6;
  h.prime.scrapeLiveCaption();
  assert.equal(cue.text, flat, "outside the cue");
  h.video.currentTime = 1;
  h.prime.scrapeLiveCaption();
  assert.equal(h.prime.state.cues[0], cue);
  assert.deepEqual(plain(cue), { start: 0, end: 5000, text, ruby });
  assert.equal(h.prime.state.native[0], "");
  assert.equal(h.prime.ui.cueRows[0].querySelector(".lm-cue-native"), null);
  assert.equal(h.prime.ui.learningLine.querySelector("rt").textContent, "せきせき");
  h.advance(120);
  assert.equal(h.pendingTranslations[1].message.text, text);
  h.pendingTranslations[0].callback({ ok: true, result: { text: "过时译文" } });
  await h.flush();
  assert.equal(h.prime.state.native[0], "");
  h.pendingTranslations[1].callback({ ok: true, result: { text: "新译文" } });
  await h.flush();
  assert.equal(h.prime.state.native[0], "新译文");
});

test("live, repeated and provisional Prime sources restore only proven flattened ruby", () => {
  const h = primeHarness({ settings });
  const node = live(h, flat);
  h.prime.scrapeLiveCaption();
  h.prime.state.native[0] = "旧译文";
  for (const html of [marked, flat]) {
    h.video.currentTime += .2;
    node.innerHTML = html;
    h.prime.scrapeLiveCaption();
    assert.equal(h.prime.state.cues.length, 1);
    assert.equal(h.prime.state.cues[0].text, text);
    assert.deepEqual(plain(h.prime.state.cues[0].ruby), ruby);
    assert.equal(h.prime.state.native[0], "");
  }
  for (const role of ["content", "unknown"]) {
    const other = primeHarness({ settings });
    other.prime.applyTrack(track(flat), "ja", role);
    const cue = other.prime.state.cues[0];
    other.prime.applyTrack(track(marked), "ja", "content");
    assert.equal(other.prime.state.cues[0], cue);
    assert.deepEqual(plain(cue), { start: 0, end: 5000, text, ruby });
  }
  const edited = primeHarness({ settings });
  edited.prime.applyTrack(track(flat), "ja", "content");
  const cue = edited.prime.state.cues[0];
  cue.originalText = "校正前";
  live(edited, marked);
  edited.prime.scrapeLiveCaption();
  edited.prime.applyTrack(track(marked), "ja", "content");
  assert.equal(cue.text, flat);
  assert.equal(cue.ruby, undefined);
});

test("Prime carries ruby only to the overlapping occurrence across live, media and programme clocks", () => {
  const h = primeHarness({ settings });
  h.prime.playback.timeline.addBreak(0, 10000);
  h.video.currentTime = 11;
  live(h, marked);
  h.prime.scrapeLiveCaption();
  h.video.textTracks = [{ language: "ja-JP", mode: "showing", cues: [
    { startTime: 1, endTime: 2, text }, { startTime: 11.1, endTime: 12, text }
  ] }];
  h.prime.syncTextTracks();
  assert.equal(h.prime.state.cues[0].ruby, undefined);
  assert.deepEqual(plain(h.prime.state.cues[1].ruby), ruby);
  const wrapped = text.replace("この", "この ");
  h.prime.applyTrack(track(wrapped), "ja", "content");
  assert.deepEqual(plain(h.prime.state.cues[0].ruby), [{ start: 3, end: 5, reading: "せきせき" }]);
  h.prime.playback.scope = "previous-episode";
  h.prime.checkPlaybackSession();
  h.prime.applyTrack(track(wrapped), "ja", "content");
  assert.equal(h.prime.state.cues[0].ruby, undefined);
});

test("Prime keeps provisional ruby on a slightly shifted track but prefers reassigned readings", () => {
  for (const [incoming, reading] of [[text, "せきせき"], [marked.replace("せきせき", "あかいし"), "あかいし"]]) {
    const h = primeHarness({ settings });
    h.prime.applyTrack(track(marked), "ja", "unknown");
    h.prime.applyTrack(track(incoming).replace("00:00.000", "00:00.100"), "ja", "content");
    assert.equal(h.prime.state.cues[0].start, 100);
    assert.equal(h.prime.state.cues[0].ruby[0].reading, reading);
  }
});

test("separate native updates merge disjoint readings without deleting the previous word", () => {
  const h = primeHarness({ settings });
  const first = "<ruby>赤石<rt>せきせき</rt></ruby>の館";
  h.prime.applyTrack(track(first), "ja", "content");
  live(h, "赤石の<ruby>館<rt>やかた</rt></ruby>");
  h.prime.scrapeLiveCaption();
  h.prime.applyTrack(track(first), "ja", "content");
  assert.deepEqual(plain(h.prime.state.cues[0].ruby), [
    { start: 0, end: 2, reading: "せきせき" },
    { start: 3, end: 4, reading: "やかた" }
  ]);
  assert.equal(h.prime.ui.learningLine.querySelectorAll("rt").length, 2);
});

test("WebVTT ignores whitespace between grouped rt elements", () => {
  const h = primeHarness({ settings });
  h.prime.applyTrack(track("この<ruby><rb>赤</rb><rb>石</rb><rt>せき</rt> <rt>せき</rt></ruby>は"), "ja", "content");
  assert.deepEqual(plain(h.prime.state.cues[0]), { start: 0, end: 5000, text: "この赤石は", ruby: [
    { start: 2, end: 3, reading: "せき" }, { start: 3, end: 4, reading: "せき" }
  ] });
});

test("YouTube JSON3 distinguishes structured ruby from emphasis and rebases indices after ASR whitespace repair", () => {
  const context = vm.createContext({
    window: { addEventListener() {} }, document: { addEventListener() {}, readyState: "loading" },
    chrome: { storage: { onChanged: { addListener() {} } } }, setInterval() {},
    lmMergeSettings: () => settings
  });
  vm.runInContext(source("src/shared/captions.js"), context);
  vm.runInContext(source("src/content/youtube.js").replace("  else boot();", "  else boot(); globalThis.fixture = { parseEvents };"), context);
  const pens = [{}, { rbRuby: 1 }, { rbRuby: 2 }, { rbRuby: 3 }, { rbRuby: 5 }];
  const segs = [["この  ", 0], ["赤石", 1], ["（", 2], ["せきせき", 3], ["）", 2], [" はエイジャといって―", 4]]
    .map(([utf8, pPenId]) => ({ utf8, pPenId }));
  const { parseEvents } = context.fixture;
  const options = { japanese: true, asr: true };
  const events = [{ tStartMs: 0, dDurationMs: 1000, segs }];
  assert.deepEqual(plain(parseEvents({ pens, events }, options)), [{ start: 0, end: 1000, text, ruby }]);
  assert.equal(parseEvents({ events }, options)[0].text, "この赤石（せきせき）はエイジャといって―", "preserve unmarked plain content");
  const sourceCue = { tStartMs: 0, dDurationMs: 1000, segs: [{ utf8: marked }] };
  assert.deepEqual(plain(parseEvents({ events: [sourceCue] }, options))[0].ruby, ruby);
});
