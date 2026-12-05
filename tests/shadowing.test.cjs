const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

function script(name) {
  return fs.readFileSync(path.join(__dirname, "..", name), "utf8");
}

test("shadowing selects timed English and Japanese speech with bounded adjacent segments", () => {
  const context = vm.createContext({});
  vm.runInContext(script("src/shared/shadowing.js"), context);
  const engine = context.lmShadowing;
  const cues = [
    { start: 0, end: 500, text: "[ Music ]" },
    { start: 1000, end: 2300, text: "First line." },
    { start: 2700, end: 4100, text: "次の文です。" },
    { start: 9000, end: 10100, text: "Too far away." },
    { start: 11000, end: 30001, text: "Too long." }
  ];
  assert.equal(engine.supported("ja-JP"), true);
  assert.equal(engine.supported("en-US"), true);
  assert.equal(engine.supported("de"), false);
  assert.equal(engine.segment(cues, 0, 3), null);
  assert.equal(engine.segment(cues, 4, 1), null);
  const chosen = engine.segment(cues, 1, 3);
  assert.equal(chosen.rows.length, 2);
  assert.equal(chosen.end, 4100);
  assert.equal(engine.nearby(cues, 400), 1);
  assert.equal(engine.nearby(cues, 2400), 2);
});

test("microphone messages are restricted to top-level supported video pages", () => {
  const context = vm.createContext({ URL });
  vm.runInContext(script("src/shared/shadowing-origin.js"), context);
  const allowed = url => context.lmShadowSender({ url, frameId: 0, tab: { id: 1 } });
  assert.equal(allowed("https://www.youtube.com/watch?v=abc"), true);
  assert.equal(allowed("https://www.primevideo.com/detail/123"), true);
  assert.equal(allowed("https://www.amazon.co.jp/gp/video/detail/B000"), true);
  assert.equal(allowed("https://www.amazon.co.jp/dp/B000"), false);
  assert.equal(allowed("https://www.youtube.com.evil.invalid/watch"), false);
  assert.equal(context.lmShadowSender({ url: "https://www.youtube.com/watch?v=abc", frameId: 1, tab: { id: 1 } }), false);
  assert.equal(context.lmShadowSender(null), false);
});

test("closing a microphone client during device acquisition still releases every acquired track", async () => {
  const events = name => {
    const listeners = [];
    return { addListener: fn => listeners.push(fn), fire(...args) { return listeners.map(fn => fn(...args)); }, name };
  };
  const connectors = events("connect");
  let acquire;
  let stops = 0;
  const context = vm.createContext({
    URL, chrome: { runtime: { onConnect: connectors } }, setTimeout, clearTimeout,
    navigator: {
      permissions: { query: async () => ({ state: "granted" }) },
      mediaDevices: { getUserMedia: () => new Promise(resolve => { acquire = resolve; }) }
    }
  });
  vm.runInContext(script("src/shared/shadowing-origin.js") + "\n" + script("src/audio/shadowing-record.js"), context);
  const port = {
    name: "lm-shadow-mic", sender: { tab: { id: 5 }, frameId: 0, url: "https://www.youtube.com/watch?v=abc" },
    onMessage: events("message"), onDisconnect: events("disconnect"),
    postMessage() { assert.fail("a closed port must not receive recording data"); }
  };
  connectors.fire(port);
  const [pending] = port.onMessage.fire({ action: "arm" });
  await new Promise(setImmediate);
  assert.equal(typeof acquire, "function");
  port.onDisconnect.fire();
  acquire({ getTracks: () => [{ stop() { stops++; } }] });
  await pending;
  assert.equal(stops, 1);
});
