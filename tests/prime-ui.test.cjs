const assert = require("node:assert/strict");
const test = require("node:test");
const { primeHarness } = require("./prime-harness.cjs");

test("playback follows the current cue without scrolling on unchanged 250ms ticks", () => {
  const h = primeHarness();
  h.cues();
  h.video.currentTime = 16.5;
  h.prime.renderCurrent();
  const { panelBody, learningLine } = h.prime.ui;
  assert.ok(panelBody.scrollTop > 0, "later playback cues must move the transcript viewport");
  assert.ok(panelBody.querySelectorAll(".lm-cue")[8].classList.contains("active"));
  const word = learningLine.querySelector(".lm-word");
  const writes = panelBody.scrollWrites;
  h.prime.renderCurrent();
  h.prime.renderCurrent();
  assert.equal(learningLine.querySelector(".lm-word"), word, "unchanged captions must preserve hovered DOM words");
  assert.equal(panelBody.scrollWrites, writes, "polling an unchanged cue must not repeatedly move the viewport");
});

test("manual upward scrolling suspends follow until the resume button is clicked", () => {
  const h = primeHarness();
  h.cues();
  h.video.currentTime = 16.5;
  h.prime.renderCurrent();
  const { panelBody, followButton } = h.prime.ui;
  assert.ok(followButton, "the transcript needs a visible resume control");
  panelBody.scrollTop = 20;
  panelBody.emit("scroll");
  assert.equal(h.prime.state.followTranscript, false);
  h.video.currentTime = 20.5;
  h.prime.renderCurrent();
  assert.equal(panelBody.scrollTop, 20, "new cues must preserve the user's history-reading position");
  followButton.click();
  assert.equal(h.prime.state.followTranscript, true);
  assert.ok(panelBody.scrollTop > 20, "resuming follows the current playback cue immediately");
});

test("scrolling back to the transcript bottom resumes automatic follow", () => {
  const h = primeHarness();
  h.cues();
  h.video.currentTime = 20.5;
  h.prime.renderCurrent();
  const { panelBody } = h.prime.ui;
  panelBody.scrollTop = 0;
  panelBody.emit("scroll");
  assert.equal(h.prime.state.followTranscript, false);
  panelBody.scrollTop = panelBody.scrollHeight - panelBody.clientHeight;
  panelBody.emit("scroll");
  assert.equal(h.prime.state.followTranscript, true);
});

test("appending live transcript cues and translations preserves existing word nodes", () => {
  const h = primeHarness();
  const rows = h.cues(8);
  const word = rows[0].querySelector(".lm-word");
  h.prime.state.cues.push({ start: 16000, end: 18000, text: "The newest live caption" });
  h.prime.renderPanel();
  assert.equal(h.prime.ui.panelBody.querySelectorAll(".lm-cue").length, 9);
  assert.equal(h.prime.ui.panelBody.querySelectorAll(".lm-cue")[0], rows[0]);
  assert.equal(rows[0].querySelector(".lm-word"), word);
  h.prime.state.native[0] = "第一句翻译";
  h.prime.renderPanel();
  assert.equal(rows[0].querySelector(".lm-cue-native").textContent, "第一句翻译");
  assert.equal(rows[0].querySelector(".lm-word"), word, "translation completion must preserve hover targets");
});

test("a fresh track replaces obsolete content and seeking follows earlier active cues", () => {
  const h = primeHarness();
  const rows = h.cues();
  const obsoleteWord = rows[0].querySelector(".lm-word");
  h.video.currentTime = 20.5;
  h.prime.renderCurrent();
  h.prime.ui.panelBody.scrollTop = 20;
  h.prime.ui.panelBody.emit("scroll");
  assert.equal(h.prime.state.followTranscript, false);
  h.prime.seekTo(2000, true);
  assert.equal(h.prime.state.followTranscript, true, "deliberate seeks must resume following playback");
  assert.ok(h.prime.ui.panelBody.scrollTop < 200, "backward seeks must reveal the earlier active cue");
  h.prime.state.cues = [{ start: 0, end: 5000, text: "A replacement track" }];
  h.prime.state.native = [];
  h.prime.renderPanel();
  h.prime.renderCurrent();
  assert.equal(h.prime.ui.panelBody.querySelectorAll(".lm-cue").length, 1);
  assert.equal(obsoleteWord.isConnected, false, "old track words must be removed even if their row container is reused");
  assert.match(h.prime.ui.panelBody.textContent, /replacement track/);
});

test("quick mouse passes cancel lookup; a deliberate hover performs one lookup", async () => {
  const h = primeHarness();
  h.cues();
  const words = h.prime.ui.learningLine.querySelectorAll(".lm-word");
  h.hover(words[0]);
  h.advance(100);
  h.leave(words[0], words[1]);
  h.hover(words[1], words[0]);
  h.advance(100);
  h.leave(words[1]);
  h.advance(1000);
  assert.equal(h.lookupRequests().length, 0, "sweeping past words must not query or flash cards");
  h.hover(words[2]);
  h.advance(199);
  assert.equal(h.lookupRequests().length, 0);
  h.advance(1);
  await h.flush();
  assert.equal(h.lookupRequests().length, 1);
  assert.equal(h.lookupRequests()[0].word, words[2].dataset.word);
  h.hover(words[2]);
  h.advance(1000);
  assert.equal(h.lookupRequests().length, 1, "remaining over one word must not refetch it");
});

test("a prefetched mini card needs no lookup, details load on demand and stay stable while crossing words", async () => {
  const h = primeHarness({ deferredLookup: true, wordPreview: word => "brief-" + word });
  h.cues();
  const [first, second] = h.prime.ui.learningLine.querySelectorAll(".lm-word");
  h.advance(350); await h.flush();
  h.hover(first); h.advance(99);
  assert.ok(h.prime.ui.dict.classList.contains("lm-hidden"));
  assert.equal(h.pendingLookups.length, 0);
  h.advance(1);
  assert.equal(h.pendingLookups.length, 0, "hover uses the local preview without a dictionary call");
  assert.ok(h.prime.ui.dict.classList.contains("lm-mini"));
  assert.equal(h.prime.ui.dict.querySelector(".lm-word-card"), null);
  assert.match(h.prime.ui.dict.textContent, /brief-Sentence/);
  h.prime.ui.dict.querySelector(".lm-open-full").click();
  assert.equal(h.pendingLookups.length, 1);
  assert.ok(!h.prime.ui.dict.classList.contains("lm-mini"));
  h.pendingLookups[0].callback({ ok: true, result: { word: first.dataset.word, translation: "complete" } });
  await h.flush();
  assert.ok(h.prime.ui.dict.querySelector(".lm-word-card"));
  h.leave(first, second); h.hover(second, first); h.advance(80);
  assert.match(h.prime.ui.dict.textContent, /complete/);
  h.leave(second, first); h.hover(first, second); h.advance(500); await h.flush();
  assert.equal(h.pendingLookups.length, 1);
  assert.ok(first.classList.contains("lm-word-active"));
  h.leave(first, second); h.hover(second, first); h.advance(20);
  h.document.emit("click", { target: second });
  h.advance(220);
  assert.equal(h.pendingLookups.length, 2, "an explicit click skips the hover timer without a duplicate request");
  assert.ok(second.classList.contains("lm-word-active"));
});

test("dragging a selection cancels a hover before it can open the card", () => {
  const h = primeHarness();
  h.cues();
  const [first, second] = h.prime.ui.learningLine.querySelectorAll(".lm-word");
  h.hover(first); h.advance(120);
  h.window.getSelection = () => ({ isCollapsed: false });
  h.advance(90);
  h.leave(first, second); h.hover(second, first); h.advance(250);
  assert.equal(h.lookupRequests().length, 0);
  assert.ok(h.prime.ui.dict.classList.contains("lm-hidden"));
});

test("an open dictionary remains stable while crossing another word briefly", async () => {
  const h = primeHarness();
  h.cues();
  const words = h.prime.ui.learningLine.querySelectorAll(".lm-word");
  h.hover(words[0]);
  h.advance(300);
  await h.flush();
  const firstCard = h.prime.ui.dict.textContent;
  h.leave(words[0], words[1]);
  h.hover(words[1], words[0]);
  h.advance(119);
  assert.equal(h.lookupRequests().length, 1);
  assert.equal(h.prime.ui.dict.textContent, firstCard);
  h.leave(words[1], h.prime.ui.dict);
  h.prime.onHover({ target: h.prime.ui.dict });
  h.advance(1000);
  assert.equal(h.lookupRequests().length, 1, "entering the card must cancel a pending word switch");
  assert.equal(h.prime.ui.dict.classList.contains("lm-hidden"), false);
});

test("late dictionary responses cannot replace a newer hovered word", async () => {
  const h = primeHarness({ deferredLookup: true });
  h.cues();
  const words = h.prime.ui.learningLine.querySelectorAll(".lm-word");
  h.hover(words[0]);
  h.advance(300);
  h.leave(words[0], words[1]);
  h.hover(words[1], words[0]);
  h.advance(480);
  assert.equal(h.pendingLookups.length, 2);
  h.pendingLookups[1].callback({ ok: true, result: { word: "new-result", translation: "new" } });
  await h.flush();
  h.pendingLookups[0].callback({ ok: true, result: { word: "obsolete-result", translation: "old" } });
  await h.flush();
  assert.match(h.prime.ui.dict.textContent, /new-result/);
  assert.doesNotMatch(h.prime.ui.dict.textContent, /obsolete-result/);
});

test("returning to the same word reuses its pending request and rejects the other word's late result", async () => {
  const h = primeHarness({ deferredLookup: true });
  h.cues();
  const words = h.prime.ui.learningLine.querySelectorAll(".lm-word");
  h.hover(words[0]);
  h.advance(300);
  h.leave(words[0], words[1]);
  h.hover(words[1], words[0]);
  h.advance(480);
  h.leave(words[1], words[0]);
  h.hover(words[0], words[1]);
  h.advance(480);
  assert.equal(h.pendingLookups.length, 2);
  h.pendingLookups[0].callback({ ok: true, result: { word: "current-response", translation: "new" } });
  await h.flush();
  h.pendingLookups[1].callback({ ok: true, result: { word: "stale-other-node", translation: "old" } });
  await h.flush();
  assert.match(h.prime.ui.dict.textContent, /current-response/);
  assert.doesNotMatch(h.prime.ui.dict.textContent, /stale-/);
});

test("continuous word selection switches after a short pause and cached returns never flash a loading card", async () => {
  const h = primeHarness();
  h.cues();
  const words = h.prime.ui.learningLine.querySelectorAll(".lm-word");
  h.hover(words[0]); h.advance(220); await h.flush();
  assert.ok(words[0].classList.contains("lm-word-active"));
  h.leave(words[0], words[1]); h.hover(words[1], words[0]);
  h.advance(199);
  assert.equal(h.lookupRequests().length, 1);
  h.advance(1); await h.flush();
  assert.equal(h.lookupRequests().length, 2);
  assert.ok(words[1].classList.contains("lm-word-active"));
  assert.equal(words[0].classList.contains("lm-word-active"), false);
  h.leave(words[1], words[0]); h.hover(words[0], words[1]);
  assert.equal(h.lookupRequests().length, 2);
  assert.doesNotMatch(h.prime.ui.dict.textContent, /正在查询/);
  assert.match(h.prime.ui.dict.textContent, /translation:Sentence/);
  h.prime.hideDict();
  assert.equal(words[0].classList.contains("lm-word-active"), false);
});

test("moving over ruby children does not restart the hover delay or open a departed word", async () => {
  const h = primeHarness();
  h.cues();
  const [word, next] = h.prime.ui.learningLine.querySelectorAll(".lm-word");
  const ruby = h.document.createElement("ruby"), reading = h.document.createElement("rt");
  ruby.append(reading); word.append(ruby);
  h.hover(word); h.advance(150);
  h.prime.onLeave({ target: word, relatedTarget: reading });
  h.prime.onHover({ target: reading, relatedTarget: word });
  h.advance(70); await h.flush();
  assert.equal(h.lookupRequests().length, 1);
  h.leave(word, next); h.hover(next, word); h.advance(60);
  h.leave(next, word); h.hover(word, next); h.advance(300); await h.flush();
  assert.equal(h.lookupRequests().length, 1, "returning to the current word cancels the intermediate switch");
});

test("clicking a word queries immediately and preserves playback; selecting a phrase does not query", async () => {
  const h = primeHarness();
  const [row] = h.cues();
  const [word, next] = row.querySelectorAll(".lm-word");
  h.prime.ui.phraseActive = true;
  h.document.emit("click", { target: word });
  await h.flush();
  assert.equal(h.lookupRequests().length, 1);
  assert.equal(h.video.currentTime, 0);
  assert.equal(h.prime.ui.phraseActive, false, "an explicit word click exits the previous phrase card");
  h.window.getSelection = () => ({ isCollapsed: false });
  h.document.emit("click", { target: next });
  await h.flush();
  assert.equal(h.lookupRequests().length, 1);
});

test("a pending hover is cancelled when its caption word disappears", () => {
  const h = primeHarness();
  h.cues();
  const word = h.prime.ui.learningLine.querySelector(".lm-word");
  h.hover(word);
  h.advance(199);
  h.video.currentTime = 2.5;
  h.prime.renderCurrent();
  assert.equal(word.isConnected, false);
  h.advance(1000);
  assert.equal(h.lookupRequests().length, 0, "a detached caption must not open a delayed dictionary");
  assert.equal(h.prime.ui.dict.classList.contains("lm-hidden"), true);
});

test("open cards follow their anchor after rendering and close if it is hidden or removed", async () => {
  const h = primeHarness();
  const rows = h.cues();
  const word = rows[0].querySelector(".lm-word");
  let position = { left: 480, top: 220, bottom: 240, right: 520, width: 40, height: 20 };
  word.getBoundingClientRect = () => position;
  h.hover(word);
  h.advance(300);
  await h.flush();
  assert.equal(h.prime.ui.dict.style.left, "480px");
  assert.equal(h.prime.ui.dict.style.top, "246px");

  position = { ...position, left: 520, top: 260, bottom: 280, right: 560 };
  h.prime.renderCurrent();
  assert.equal(h.prime.ui.dict.style.left, "520px");
  assert.equal(h.prime.ui.dict.style.top, "286px");

  h.prime.state.native[0] = "Translation changes the transcript's layout";
  position = { ...position, left: 560, top: 300, bottom: 320, right: 600 };
  h.prime.renderPanel();
  assert.equal(rows[0].querySelector(".lm-word"), word);
  assert.equal(h.prime.ui.dict.style.left, "560px");
  assert.equal(h.prime.ui.dict.style.top, "326px");

  word.classList.add("lm-hidden");
  h.prime.renderCurrent();
  assert.equal(h.prime.ui.dict.classList.contains("lm-hidden"), true);
  word.classList.remove("lm-hidden");
  h.hover(word);
  h.advance(300);
  await h.flush();
  assert.equal(h.prime.ui.dict.classList.contains("lm-hidden"), false);
  h.prime.state.cues[0].text = "Replacement caption removes the original anchor";
  h.prime.renderPanel();
  assert.equal(word.isConnected, false);
  assert.equal(h.prime.ui.dict.classList.contains("lm-hidden"), true);
});

test("scroll and resize close cards anchored to moving content", async () => {
  const h = primeHarness();
  h.cues();
  const word = h.prime.ui.learningLine.querySelector(".lm-word");
  h.hover(word);
  h.advance(300);
  await h.flush();
  h.window.emit("scroll", { target: h.prime.ui.dict });
  assert.equal(h.prime.ui.dict.classList.contains("lm-hidden"), false, "scrolling a dictionary's own content must keep it open");
  h.window.emit("scroll", { target: h.prime.ui.panelBody });
  assert.equal(h.prime.ui.dict.classList.contains("lm-hidden"), true);
  h.hover(word);
  h.advance(300);
  await h.flush();
  h.window.emit("resize");
  assert.equal(h.prime.ui.dict.classList.contains("lm-hidden"), true);
});

test("switching Prime cards reuses the loaded vocabulary snapshot without reading the entire list again", async () => {
  const h = primeHarness({ initialVocab: [{ word: "Sentence", lang: "en", id: "saved" }] });
  const [first, second] = h.cues()[0].querySelectorAll(".lm-word");
  await h.storageChange({ vocab: { newValue: h.vocab.slice() } });
  await h.prime.showDict(first);
  assert.equal(h.prime.ui.dict.querySelector(".lm-dict-save").dataset.vocabState, "saved");
  await h.prime.showDict(second);
  assert.equal(h.prime.ui.dict.querySelector(".lm-dict-save").dataset.vocabState, "unsaved");
  await h.prime.showDict(first);
  assert.equal(h.prime.ui.dict.querySelector(".lm-dict-save").dataset.vocabState, "saved");
  assert.equal(h.requests.filter(m => m.type === "LM_VOCAB_LIST").length, 0);
  h.prime.ui.dict.querySelector(".lm-dict-save").click();
  await h.flush();
  assert.equal(h.requests.filter(m => m.type === "LM_VOCAB_LIST").length, 1);
  assert.equal(h.vocab.length, 0);
});

test("the Prime dictionary button adds and removes its word with confirmed feedback", async () => {
  const h = primeHarness();
  h.cues();
  const word = h.prime.ui.learningLine.querySelector(".lm-word");
  h.hover(word);
  h.advance(300);
  await h.flush();
  const button = h.prime.ui.dict.querySelector(".lm-dict-save");
  assert.equal(button.dataset.vocabState, "unsaved");
  assert.equal(button.getAttribute("aria-pressed"), "false");
  assert.equal(button.textContent, "加入生词本");

  button.click();
  assert.equal(button.disabled, true, "the operation must prevent repeated clicks while awaiting storage");
  await h.flush();
  assert.equal(button.disabled, false);
  assert.equal(button.dataset.vocabState, "saved");
  assert.equal(button.getAttribute("aria-pressed"), "true");
  assert.match(button.textContent, /已加入生词本/);
  assert.equal(h.prime.ui.dict.querySelector(".lm-vocab-status").textContent, "已加入生词本");
  assert.equal(h.vocab.length, 1);
  assert.equal(h.vocab[0].word, word.dataset.word);
  assert.equal(h.vocab[0].lang, "en");
  assert.equal(h.vocab[0].context, "Sentence 0 with words");
  const savedId = h.vocab[0].id;

  button.click();
  assert.equal(button.disabled, true);
  await h.flush();
  assert.equal(button.dataset.vocabState, "unsaved");
  assert.equal(button.getAttribute("aria-pressed"), "false");
  assert.equal(button.textContent, "加入生词本");
  assert.equal(h.prime.ui.dict.querySelector(".lm-vocab-status").textContent, "已从生词本移除");
  assert.equal(h.vocab.length, 0);
  const deletion = h.requests.find((message) => message.type === "LM_VOCAB_DELETE");
  assert.equal(deletion.id, savedId);
});

test("opening an already saved Prime word shows the saved state and removes its existing id", async () => {
  const h = primeHarness({ initialVocab: [
    { id: "existing-en-word", word: "SENTENCE", lang: "en" },
    { id: "other-language-word", word: "Sentence", lang: "fr" }
  ] });
  h.cues();
  h.hover(h.prime.ui.learningLine.querySelector(".lm-word"));
  h.advance(300);
  await h.flush();
  const button = h.prime.ui.dict.querySelector(".lm-dict-save");
  assert.equal(button.dataset.vocabState, "saved");
  assert.equal(button.getAttribute("aria-pressed"), "true");
  assert.match(button.textContent, /已加入生词本/);
  assert.equal(h.requests.filter((message) => message.type === "LM_VOCAB_ADD").length, 0);
  button.click();
  await h.flush();
  assert.equal(button.dataset.vocabState, "unsaved");
  assert.equal(h.vocab.length, 1);
  assert.equal(h.vocab[0].id, "other-language-word");
  assert.equal(h.requests.find((message) => message.type === "LM_VOCAB_DELETE").id, "existing-en-word");
});

test("failed Prime vocabulary writes show an error without claiming success or changing the saved state", async () => {
  const h = primeHarness({ vocabErrors: { LM_VOCAB_ADD: "storage unavailable" } });
  h.cues();
  h.hover(h.prime.ui.learningLine.querySelector(".lm-word"));
  h.advance(300);
  await h.flush();
  const button = h.prime.ui.dict.querySelector(".lm-dict-save");
  button.click();
  await h.flush();
  assert.equal(button.disabled, false);
  assert.equal(button.getAttribute("aria-pressed"), "false");
  assert.equal(h.vocab.length, 0);
  assert.equal(h.prime.ui.dict.querySelector(".lm-vocab-status").textContent, "操作失败，请重试");
  assert.doesNotMatch(button.textContent, /已加入/);

  delete h.vocabErrors.LM_VOCAB_ADD;
  button.click();
  await h.flush();
  assert.equal(button.dataset.vocabState, "saved");
  assert.equal(h.vocab.length, 1);
  h.vocabErrors.LM_VOCAB_DELETE = "storage unavailable";
  button.click();
  await h.flush();
  assert.equal(button.disabled, false);
  assert.equal(button.getAttribute("aria-pressed"), "true");
  assert.equal(h.vocab.length, 1);
  assert.equal(h.prime.ui.dict.querySelector(".lm-vocab-status").textContent, "操作失败，请重试");
  assert.match(button.textContent, /已加入生词本/);
});

test("a failed vocabulary read requires a successful retry before Prime can change storage", async () => {
  const h = primeHarness({ vocabErrors: { LM_VOCAB_LIST: "storage unavailable" } });
  h.cues();
  h.hover(h.prime.ui.learningLine.querySelector(".lm-word"));
  h.advance(300);
  await h.flush();
  const button = h.prime.ui.dict.querySelector(".lm-dict-save");
  assert.equal(button.dataset.vocabState, "error");
  assert.equal(button.textContent, "重试读取生词本");
  button.click();
  await h.flush();
  assert.equal(button.dataset.vocabState, "error");
  assert.equal(h.requests.filter((message) => ["LM_VOCAB_ADD", "LM_VOCAB_DELETE"].includes(message.type)).length, 0);
  assert.equal(h.vocab.length, 0);
  delete h.vocabErrors.LM_VOCAB_LIST;
  button.click();
  await h.flush();
  assert.equal(button.dataset.vocabState, "unsaved");
  assert.equal(h.vocab.length, 0, "retrying the read must not accidentally add a word");
});

function updateSettings(h, changes) {
  h.prime.applySettings({ ...h.prime.state.settings, ...changes });
}

test("disabling Prime hides its UI, restores platform subtitles and disables study shortcuts", async () => {
  const h = primeHarness();
  h.cues();
  h.hover(h.prime.ui.learningLine.querySelector(".lm-word"));
  h.advance(300);
  await h.flush();
  assert.equal(h.prime.ui.dict.classList.contains("lm-hidden"), false);
  assert.equal(h.document.documentElement.classList.contains("lm-prime-captions"), true);

  updateSettings(h, { enabled: false });
  for (const name of ["root", "toolbar", "panel", "dict"]) assert.equal(h.prime.ui[name].classList.contains("lm-hidden"), true, `${name} should hide`);
  assert.equal(h.document.documentElement.classList.contains("lm-prime-captions"), false, "remove the CSS selector suppressing native subtitles");
  const previousTime = h.video.currentTime;
  const previousPlayCalls = h.video.playCalls;
  const event = h.key("keydown", "d");
  h.key("keyup", "d");
  assert.equal(event.defaultPrevented, false);
  assert.equal(h.video.currentTime, previousTime);
  assert.equal(h.video.playCalls, previousPlayCalls);

  updateSettings(h, { enabled: true });
  assert.equal(h.document.documentElement.classList.contains("lm-prime-captions"), true);
  for (const name of ["root", "toolbar", "panel"]) assert.equal(h.prime.ui[name].classList.contains("lm-hidden"), false);
});

test("caption visibility, listening mode, font size, rate and panel preference apply immediately", async () => {
  const h = primeHarness();
  h.cues(2);
  h.prime.state.native[0] = "第一句译文";
  h.prime.renderCurrent();
  updateSettings(h, { showLearning: false, showNative: false, listenMode: true, fontSize: 30, playbackRate: 0.75, panelOpen: false });
  assert.equal(h.prime.ui.learningLine.classList.contains("lm-hidden"), true);
  assert.equal(h.prime.ui.nativeLine.classList.contains("lm-hidden"), true);
  assert.equal(h.prime.ui.subs.classList.contains("lm-listen"), true);
  assert.equal(h.prime.ui.learningLine.style.fontSize, "30px");
  assert.equal(h.prime.ui.nativeLine.style.fontSize, "26px");
  assert.equal(h.video.playbackRate, 0.75);
  assert.equal(h.prime.ui.panel.classList.contains("lm-collapsed"), true);

  updateSettings(h, { showLearning: true, showNative: true, listenMode: false, panelOpen: true });
  assert.equal(h.prime.ui.learningLine.classList.contains("lm-hidden"), false);
  assert.equal(h.prime.ui.nativeLine.classList.contains("lm-hidden"), false);
  assert.equal(h.prime.ui.subs.classList.contains("lm-listen"), false);
  assert.equal(h.prime.ui.panel.classList.contains("lm-collapsed"), false);
  await h.prime.togglePanel();
  assert.equal(h.requests.at(-1).type, "LM_SET_SETTINGS");
  assert.equal(h.requests.at(-1).settings.panelOpen, false);
  assert.equal(h.prime.ui.panel.classList.contains("lm-collapsed"), true);
  assert.match(h.document.getElementById("lm-feedback-toast").textContent, /已收起/);
});

test("rare-word highlighting changes on existing word nodes and respects saved words", () => {
  const h = primeHarness();
  h.cues(2);
  const word = h.prime.ui.learningLine.querySelector(".lm-word");
  assert.equal(word.classList.contains("lm-rare"), true);
  updateSettings(h, { highlightRare: false });
  assert.equal(h.prime.ui.learningLine.querySelector(".lm-word"), word, "changing styles need not replace hover targets");
  assert.equal(word.classList.contains("lm-rare"), false);
  updateSettings(h, { highlightRare: true });
  assert.equal(word.classList.contains("lm-rare"), true);
  h.storageChange({ vocab: { newValue: [{ id: "saved", word: word.dataset.word, lang: "en" }] } });
  assert.equal(word.classList.contains("lm-saved"), true);
  assert.equal(word.classList.contains("lm-rare"), false);
});

test("switching learning language clears old captions and requests the selected track", () => {
  const h = primeHarness();
  h.cues(2);
  h.prime.state.native[0] = "old translation";
  h.prime.state.fullTrack = true;
  const token = h.prime.state.token;
  updateSettings(h, { learningLang: "ja" });
  assert.equal(h.prime.state.cues.length, 0);
  assert.equal(h.prime.state.native.length, 0);
  assert.equal(h.prime.state.index, -1);
  assert.equal(h.prime.state.activeIndex, -1);
  assert.equal(h.prime.state.fullTrack, false);
  assert.ok(h.prime.state.token > token);
  assert.deepEqual(JSON.parse(JSON.stringify(h.postedMessages.at(-1))), { message: { source: "linguamate-content", type: "LM_PRIME_PULL", lang: "ja" }, origin: "*" });
  assert.doesNotMatch(h.prime.ui.panelBody.textContent, /Sentence/);
});

test("sync storage updates re-read merged settings and apply the newest response", async () => {
  const h = primeHarness({ deferredSettings: true });
  h.cues(2);
  const older = h.storageChange({ fontSize: { newValue: 26 } }, "sync");
  const newer = h.storageChange({ fontSize: { newValue: 32 } }, "sync");
  assert.equal(h.pendingSettings.length, 2);
  h.pendingSettings[1].callback({ ok: true, settings: { fontSize: 32, showNative: false, playbackRate: 0.5 } });
  await h.flush();
  h.pendingSettings[0].callback({ ok: true, settings: { fontSize: 26, showNative: true, playbackRate: 1 } });
  await Promise.all([older, newer]);
  assert.equal(h.prime.state.settings.fontSize, 32);
  assert.equal(h.prime.state.settings.enabled, true, "real defaults remain in force for partial saved settings");
  assert.equal(h.prime.ui.learningLine.style.fontSize, "32px");
  assert.equal(h.video.playbackRate, 0.5);
  assert.equal(h.prime.state.settings.showNative, false);
});

test("caption gaps clear text and active rows while preserving the navigation anchor", () => {
  const h = primeHarness();
  h.cues(3);
  h.prime.state.native[0] = "translated";
  h.video.currentTime = 1.7;
  h.prime.renderCurrent();
  assert.equal(h.prime.state.activeIndex, 0);
  h.video.currentTime = 1.8;
  h.prime.renderCurrent();
  assert.equal(h.prime.currentIndex(1800), -1);
  assert.equal(h.prime.state.activeIndex, -1);
  assert.equal(h.prime.state.index, 0);
  assert.equal(h.prime.navigationIndex(1800), 0);
  assert.equal(h.prime.ui.learningLine.classList.contains("lm-hidden"), true);
  assert.equal(h.prime.ui.nativeLine.classList.contains("lm-hidden"), true);
  assert.equal(h.prime.ui.cueRows[0].classList.contains("active"), false);
  h.key("keydown", "d");
  assert.equal(h.video.currentTime, 2.01, "next-cue shortcut uses the last encountered cue in a gap");
});

function livePlayback(options) {
  const h = primeHarness(options);
  const caption = h.document.createElement("span");
  caption.className = "atvwebplayersdk-captions-text";
  h.document.documentElement.append(caption);
  return { ...h, sample(seconds, text) {
    h.video.currentTime = seconds;
    caption.textContent = text;
    h.prime.scrapeLiveCaption();
    h.prime.onTick();
    const line = h.prime.ui.learningLine;
    return line.classList.contains("lm-hidden") ? "" : line.textContent;
  } };
}

test("same-page autoplay starts a clean episode even with hidden controls and a reused player", async () => {
  const h = livePlayback({ deferredTranslation: true });
  const { state, ui, playback } = h.prime;
  h.sample(3512, "Old episode");
  h.advance(150);
  assert.equal(h.pendingTranslations.length, 1);
  h.prime.setTranscriptFollow(false);
  playback.timeline.addBreak(12000, 94000);
  h.video.currentSrc = "blob:episode-two";
  assert.equal(h.sample(0.5, "Old episode"), "");
  assert.equal(ui.learningLine.textContent, "");
  assert.equal(ui.cueRows.length, 0);
  assert.equal(ui.archiveButton.disabled, true);
  assert.equal(state.followTranscript, true);
  assert.equal(playback.timeline.breaks().length, 0);
  assert.ok(h.postedMessages.some(({message}) => message.type === "LM_PRIME_SESSION" && message.episode === 1));
  assert.equal(h.sample(1, "Next episode"), "Next episode");
  h.pendingTranslations[0].callback({ ok: true, result: { text: "旧译文" } });
  await h.flush();
  assert.equal(state.native[0], "");
  const post = data => h.window.emit("message", { source: h.window, data: {source: "linguamate-prime", scope: playback.scope, ...data} });
  const track = { type: "LM_TRACK", lang: "en", role: "content", text: "WEBVTT\n\n00:00.000 --> 00:05.000\nOld programme" };
  post(track);
  post({ type: "LM_PRIME_TIMELINE", breaks: [{start: 0, end: 5000}], episode: 0 });
  assert.equal(state.cues[0].text, "Next episode");
  assert.equal(playback.timeline.breaks().length, 0);
  post({ ...track, episode: 1, text: track.text.replace("Old programme", "New programme") });
  assert.equal(state.cues[0].text, "New programme");
  assert.equal(state.episodeTrack, true);
});

test("a new player heading resets reused media, but hiding controls, a seek and a stream refresh preserve the episode", () => {
  const h = livePlayback();
  const heading = h.document.createElement("div");
  heading.className = "atvwebplayersdk-subtitle-text";
  heading.textContent = "E11";
  h.document.documentElement.append(heading);
  h.sample(240, "Episode eleven");
  heading.remove();
  h.video.currentSrc = "blob:refreshed";
  h.sample(241, "Episode eleven");
  h.video.emit("seeking");
  h.video.currentTime = 0;
  h.video.emit("seeked");
  assert.equal(h.prime.state.cues.length, 1);
  h.document.documentElement.append(heading);
  h.prime.onTick();
  assert.equal(h.prime.state.cues[0].text, "Episode eleven");
  heading.textContent = "E12";
  h.prime.onTick();
  assert.equal(h.prime.state.cues.length, 0);
  assert.equal(h.prime.ui.panelBody.scrollTop, 0);
  assert.equal(h.sample(0.3, "Episode twelve"), "Episode twelve");
  assert.equal(h.prime.state.cues.length, 1);
});

test("autoplay after a long opening ad also drops the previous episode", () => {
  const h = livePlayback();
  h.sample(3500, "Old credits");
  h.video.currentSrc = "blob:episode-two";
  const marker = h.document.createElement("span");
  marker.className = "atvwebplayersdk-ad-timer";
  marker.textContent = "1:30";
  h.document.documentElement.append(marker);
  h.sample(0, "Advertisement");
  marker.remove();
  h.sample(90, "");
  h.advance(450);
  assert.equal(h.sample(90.45, "Next opening"), "Next opening");
  h.sample(91, "Next opening");
  assert.deepEqual(Array.from(h.prime.state.cues, c => c.text), ["Next opening"]);
});

test("late episode headings cannot clear the first line twice after autoplay", () => {
  const h = livePlayback();
  const heading = h.document.createElement("div");
  heading.className = "atvwebplayersdk-subtitle-text";
  heading.textContent = "E1";
  h.document.documentElement.append(heading);
  h.sample(3500, "Episode one");
  h.video.currentSrc = "blob:episode-two";
  h.sample(0.25, "Opening");
  h.sample(0.5, "Opening");
  heading.textContent = "E2";
  h.sample(0.75, "Next line");
  assert.equal(h.prime.playback.episode, 1);
  assert.deepEqual(Array.from(h.prime.state.cues, c => c.text), ["Opening", "Next line"]);
});

test("a new load on a reused media source clears history only when the playback position restarts", () => {
  const h = livePlayback();
  h.sample(1300, "Earlier episode");
  h.video.emit("loadstart");
  h.sample(1301, "Still playing");
  assert.equal(h.prime.state.cues.length, 2);
  h.video.emit("loadstart");
  h.video.readyState = 0;
  h.video.duration = NaN;
  h.video.currentTime = 0;
  h.prime.onTick();
  h.video.readyState = 4;
  h.video.duration = 1440;
  h.sample(1, "Next opening");
  assert.deepEqual(Array.from(h.prime.state.cues, c => c.text), ["Next opening"]);
});

test("a vocabulary lookup in an earlier transcript row saves the row timestamp, even after playback moves on", async () => {
  const h = primeHarness({ deferredLookup: true });
  const rows = h.cues(10);
  h.video.currentTime = 15;
  h.prime.onTick();
  const word = rows[1].querySelector(".lm-word");
  h.prime.ui.panel.emit("contextmenu", { target: word });
  h.video.currentTime = 17;
  h.pendingLookups[0].callback({ ok: true, result: { translation: "译文" } });
  await h.flush();
  assert.equal(h.vocab[0].time, 2);
  assert.equal(h.vocab[0].context, h.prime.state.cues[1].text);
});

test("Prime selects a single visible native layer and skips duplicates, previews and other languages", () => {
  const h = primeHarness();
  const make = (parent, name, text = "") => {
    const node = h.document.createElement("span");
    node.className = name;
    node.textContent = text;
    parent.append(node);
    return node;
  };
  const host = make(h.document.documentElement, "dv-player-fullscreen");
  host.append(h.video);
  const caption = "atvwebplayersdk-captions-text";
  const layer = make(host, "atvwebplayersdk-captions-overlay");
  make(layer, caption, "First");
  make(layer, caption, "First");
  make(layer, caption, "Second");
  make(layer, caption, "日本語").setAttribute("lang", "ja");
  make(layer, caption, "Hidden").style.visibility = "hidden";
  make(make(host, "atvwebplayersdk-captions-overlay"), caption, "Another track");
  make(h.document.documentElement, caption, "Preview");
  h.prime.scrapeLiveCaption();
  assert.equal(h.prime.state.cues[0].text, "First Second");
  layer.style.opacity = "0";
  h.video.currentTime = 0.2;
  h.prime.scrapeLiveCaption();
  assert.equal(h.prime.state.cues.length, 1, "our own CSS transparency must not suppress the selected layer");
});

test("an unconfirmed preview file cannot prevent subsequent native dialogue", () => {
  const h = livePlayback();
  h.prime.applyTrack("WEBVTT\nLanguage: en\n\n00:00.000 --> 00:03.000\nPreview", "en", "unknown");
  assert.equal(h.prime.state.episodeTrack, false);
  assert.equal(h.sample(10, "Real dialogue"), "Real dialogue");
  assert.deepEqual(Array.from(h.prime.state.cues, c => c.text), ["Real dialogue"]);
  assert.equal(h.prime.state.fullTrack, false);
});

test("a rewind uses cached timestamps while Prime is blank or still showing the outgoing frame", async () => {
  const h = livePlayback();
  h.sample(2, "First line");
  h.sample(2.4, "First line");
  h.sample(2.8, "");
  h.sample(6, "Later line");
  h.advance(150);
  await h.flush();
  const row = h.prime.ui.cueRows[0];
  const requests = h.requests.filter(m => m.type === "LM_TRANSLATE_CUES" || m.type === "LM_TRANSLATE").length;
  assert.equal(requests, 1);
  assert.equal(row.querySelector(".lm-cue-native").textContent, "translated:First line");
  h.video.emit("seeking");
  h.video.currentTime = 2.2;
  h.video.emit("seeked");
  assert.equal(h.prime.ui.activeRow, row);
  assert.equal(h.sample(2.2, ""), "First line");
  h.advance(800);
  assert.equal(h.sample(2.25, "Later line"), "First line");
  assert.equal(h.sample(2.3, "First line"), "First line");
  assert.deepEqual(Array.from(h.prime.state.cues, cue => cue.start), [2000, 6000]);
  h.advance(150);
  assert.equal(h.requests.filter(m => m.type === "LM_TRANSLATE_CUES" || m.type === "LM_TRANSLATE").length, requests);
  assert.equal(h.prime.ui.activeRow, row);
});

test("Prime live captions follow each native line and reuse chronological rows on repeated seeks", () => {
  const h = livePlayback({ settings: { learningLang: "ja", japaneseFurigana: "off" } });
  const lines = ["こいつ 両腕の骨を", "体に火が付いたのに", "よーし いいだろう", "共に猛火の中へ飛び込んでやろう！"];
  const times = [1282.6, 1286.3, 1289.6, 1291.6];
  // A partial first pass: the player was scrubbed past the middle lines.
  h.sample(1284.1, lines[0]);
  h.sample(1291.7, lines[3]);
  for (const jitter of [0, 0.12, -0.09]) {
    h.video.emit("seeking"); h.video.emit("seeked");
    for (let i = 0; i < lines.length; i++) {
      const stop = times[i + 1] ?? times[i] + 1;
      for (let time = times[i] + jitter; time < stop + jitter; time += 0.25) {
        assert.equal(h.sample(time, lines[i]), lines[i]);
        assert.equal(h.prime.ui.activeRow.querySelector(".lm-cue-learning").textContent, lines[i]);
      }
    }
  }
  const cues = Array.from(h.prime.state.cues);
  assert.deepEqual(cues.map(cue => cue.text), lines);
  assert.ok(cues.every((cue, index) => cue.end > cue.start && (!index || cues[index - 1].end <= cue.start)));
});

test("appending live captions leaves earlier transcript rows untouched", () => {
  const h = livePlayback();
  for (let i = 0; i < 60; i++) h.sample(i * 2, `Line ${i} with several interactive words`);
  const row = h.prime.ui.cueRows[3];
  const word = row.querySelector(".lm-word");
  const query = row.querySelector.bind(row);
  let reads = 0;
  row.querySelector = selector => { reads++; return query(selector); };
  for (let i = 60; i < 100; i++) h.sample(i * 2, `Line ${i} with several interactive words`);
  assert.equal(reads, 0);
  assert.equal(query(".lm-word"), word);
  assert.equal(h.prime.ui.activeRow.dataset.index, "99");
});

test("Prime live silence clears immediately and identical dialogue after a gap or a seek stays separate", () => {
  const h = livePlayback();
  h.sample(4, "Yes"); h.sample(4.25, "Yes");
  assert.equal(h.sample(4.5, ""), "");
  assert.equal(h.sample(4.65, "Yes"), "Yes");
  h.video.emit("seeking");
  h.video.seeking = true;
  h.sample(60, "Obsolete frame");
  h.video.seeking = false;
  h.video.emit("seeked");
  assert.equal(h.sample(60, "Yes"), "", "a stale frame at a new position is not archived");
  h.advance(550);
  assert.equal(h.sample(60, "Yes"), "Yes");
  assert.deepEqual(Array.from(h.prime.state.cues, cue => cue.start), [4000, 4650, 60000]);
  assert.equal(h.prime.currentIndex(30000), -1);
});

test("translations arriving after a live rewind stay with their original sentence", async () => {
  const h = livePlayback({ deferredTranslation: true });
  h.sample(10, "Later sentence");
  const pending = h.prime.translateCues(h.prime.state.cues, h.prime.state.token);
  h.video.emit("seeked");
  h.sample(3, "Earlier sentence");
  h.pendingTranslations[0].callback({ ok: true, result: { text: "后一句" } });
  await pending;
  assert.deepEqual(Array.from(h.prime.state.native), ["", "后一句"]);
  assert.equal(h.prime.ui.cueRows[0].querySelector(".lm-cue-native"), null);
  assert.equal(h.prime.ui.cueRows[1].querySelector(".lm-cue-native").textContent, "后一句");
});

test("Prime selects newly started embedded cues inside a longer timed subtitle", () => {
  const h = primeHarness();
  h.prime.applyTrack("WEBVTT\n\n00:01.000 --> 00:12.000\nLong line\n\n00:04.000 --> 00:06.000\nNew dialogue");
  for (const [time, expected] of [[1, 0], [4, 1], [5.9, 1], [6, 0], [12, -1], [4.5, 1]]) {
    h.video.currentTime = time;
    h.prime.onTick();
    assert.equal(h.prime.state.activeIndex, expected);
  }
});

test("auto-pause stops natural cue endings and avoids pauses caused by seeks", () => {
  const h = primeHarness({ settings: { autoPause: true } });
  h.cues(3);
  h.video.currentTime = 1.6;
  h.prime.onTick();
  h.video.currentTime = 1.9;
  h.prime.onTick();
  assert.equal(h.video.pauseCalls, 1);
  assert.equal(h.video.paused, true);
  h.prime.seekTo(2000, true);
  h.prime.onTick();
  assert.equal(h.video.pauseCalls, 1);
  assert.equal(h.video.paused, false);
  h.video.currentTime = 5;
  h.prime.onTick();
  assert.equal(h.video.pauseCalls, 1, "large time jumps are not natural sentence endings");
});

test("one-cue text tracks work and never fall back to a different learning language", async () => {
  const english = { language: "en", mode: "showing", cues: [{ startTime: 0, endTime: 2, text: "English" }, { startTime: 2, endTime: 3, text: "More English" }] };
  const japanese = { language: "ja-JP", mode: "hidden", cues: [{ startTime: 0, endTime: 2, text: "日本語" }] };
  const h = primeHarness({ settings: { learningLang: "ja" }, textTracks: [english, japanese] });
  h.prime.syncTextTracks();
  await h.flush();
  assert.equal(h.prime.state.cues.length, 1);
  assert.equal(h.prime.state.cues[0].text, "日本語");
  assert.equal(h.prime.state.trackLang, "ja-JP");
  assert.equal(h.prime.state.fullTrack, true);
  assert.equal(english.mode, "showing", "do not change the platform's track selection");

  const onlyWrongLanguage = primeHarness({ settings: { learningLang: "ja" }, textTracks: [english] });
  onlyWrongLanguage.prime.syncTextTracks();
  assert.equal(onlyWrongLanguage.prime.state.cues.length, 0);
  assert.equal(onlyWrongLanguage.prime.state.fullTrack, false);
});

test("a growing native track skips metadata, fills earlier gaps and retains translated rows as the window advances", async () => {
  const line = (startTime, text) => ({startTime, endTime: startTime + 1, text});
  const track = { language: "en", kind: "captions", mode: "showing", cues: [line(1, "One")] };
  const metadata = { language: "en", kind: "metadata", mode: "showing", cues: [line(0, "Unrelated")] };
  const h = primeHarness({ textTracks: [metadata, track] });
  const p = h.prime;
  p.syncTextTracks();
  await h.flush();
  const row = p.ui.cueRows[0];
  track.cues.push(line(4, "Four"));
  h.video.currentTime = 4.1;
  p.syncTextTracks();
  assert.equal(p.ui.learningLine.textContent, "Four");
  track.cues = [line(2, "Two"), line(4, "Four")];
  p.syncTextTracks();
  h.advance(120);
  await h.flush();
  assert.deepEqual(Array.from(p.state.cues, c => c.text), ["One", "Two", "Four"]);
  assert.equal(p.ui.cueRows[0], row);
  assert.equal(p.state.native[0], "translated:One");
  assert.equal(p.state.native[2], "translated:Four");
  assert.equal(p.ui.activeRow.dataset.seek, "4000");
});

test("a stale translation cannot overwrite subtitles after the native language changes", async () => {
  const h = primeHarness({ deferredTranslation: true });
  h.cues(2);
  const oldTask = h.prime.translateCues(h.prime.state.cues, h.prime.state.token);
  assert.equal(h.pendingTranslations.length, 1);
  updateSettings(h, { nativeLang: "de" });
  assert.equal(h.pendingTranslations.length, 2);
  assert.equal(h.pendingTranslations[1].message.to, "de");
  h.pendingTranslations[1].callback({ ok: true, translations: ["Neue Übersetzung", "Neuer Satz"] });
  await h.flush();
  h.pendingTranslations[0].callback({ ok: true, translations: ["obsolete translation", "obsolete"] });
  await oldTask;
  assert.equal(h.prime.state.native[0], "Neue Übersetzung");
  assert.equal(h.prime.ui.nativeLine.textContent, "Neue Übersetzung");
});

test("study shortcuts preserve Ctrl, Alt, Meta and editable controls", () => {
  const h = primeHarness();
  h.cues(3);
  const input = h.document.createElement("input");
  for (const options of [{ ctrlKey: true }, { altKey: true }, { metaKey: true }, { target: input }, { target: { tagName: "DIV", isContentEditable: true } }]) {
    const before = h.video.currentTime;
    const event = h.key("keydown", "d", options);
    h.key("keyup", "d", options);
    assert.equal(event.defaultPrevented, false);
    assert.equal(h.video.currentTime, before);
  }
  const ordinary = h.key("keydown", "d");
  assert.equal(ordinary.defaultPrevented, true);
  assert.equal(h.video.currentTime, 2.01);
});

test("native subtitle interactivity changes on both the overlay and transcript", () => {
  const h = primeHarness();
  h.cues(2);
  h.prime.state.native[0] = "日本語の字幕";
  h.prime.renderPanel();
  h.prime.renderCurrent();
  assert.equal(h.prime.ui.nativeLine.querySelectorAll(".lm-word").length, 0);
  assert.equal(h.prime.ui.cueRows[0].querySelector(".lm-cue-native").querySelectorAll(".lm-word").length, 0);
  updateSettings(h, { nativeInteractive: true });
  assert.ok(h.prime.ui.nativeLine.querySelectorAll(".lm-word").length > 0);
  assert.ok(h.prime.ui.cueRows[0].querySelector(".lm-cue-native").querySelectorAll(".lm-word").length > 0);
  updateSettings(h, { nativeInteractive: false });
  assert.equal(h.prime.ui.nativeLine.querySelectorAll(".lm-word").length, 0);
  assert.equal(h.prime.ui.nativeLine.textContent, "日本語の字幕");
});

test("failed panel preference writes preserve its state and display explicit error feedback", async () => {
  const h = primeHarness({ vocabErrors: { LM_SET_SETTINGS: "storage unavailable" } });
  h.cues(2);
  await h.prime.togglePanel();
  assert.equal(h.prime.state.settings.panelOpen, true);
  assert.equal(h.prime.ui.panel.classList.contains("lm-collapsed"), false);
  const toast = h.document.getElementById("lm-feedback-toast");
  assert.equal(toast.getAttribute("role"), "alert");
  assert.equal(toast.dataset.tone, "error");
  assert.match(toast.textContent, /保存失败/);
});

test("auto-pause ignores short native-player seeks across a cue boundary", () => {
  const h = primeHarness({ settings: { autoPause: true } });
  h.cues(3);
  h.video.currentTime = 1.6;
  h.prime.onTick();
  h.video.seeking = true;
  h.video.emit("seeking");
  h.video.currentTime = 2.1;
  h.prime.onTick();
  assert.equal(h.video.pauseCalls, 0, "native seeking is not natural playback even if the time jump is small");
  h.video.seeking = false;
  h.video.emit("seeked");
  h.prime.onTick();
  assert.equal(h.video.pauseCalls, 0);
});
