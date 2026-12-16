const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const path = require("node:path");
const root = path.resolve(__dirname, "..");

function harness({ offline = false } = {}) {
  const reads = [];
  const context = vm.createContext({
    setTimeout, clearTimeout, Response, DecompressionStream,
    chrome: { runtime: { getURL: (filename) => `chrome-extension://fixture/${filename}` } },
    fetch: async (url) => {
      reads.push(url);
      const filename = url.replace(/^chrome-extension:\/\/fixture\//, "").replace(/^\//, "");
      if (offline && filename.includes("jmdict")) throw new Error("offline fixture");
      return new Response(fs.readFileSync(path.join(root, filename)));
    },
    translateText: async (word) => ({ text: `译文:${word}` }),
    translateLines: async (lines) => lines.map((line) => `译义:${line}`)
  });
  for (const file of ["vendor/kuromoji/kuromoji", "shared/japanese", "background/japanese-service"]) {
    vm.runInContext(fs.readFileSync(path.join(root, `src/${file}.js`), "utf8"), context);
  }
  return { service: context.lmJapaneseService, reads, context };
}

test("local service lazily loads real bundled data once and analyzes complete Japanese captions", async () => {
  const { service, reads } = harness();
  assert.equal(reads.length, 0);
  const [first, second] = await Promise.all([service.analyze("猫が駅で食べませんでした。"), service.analyze("雨が降った。")]);
  assert.equal(first.map((token) => token.text).join(""), "猫が駅で食べませんでした。");
  const word = first.find((token) => token.lemma === "食べる");
  assert.equal(word.surface, "食べませんでした");
  assert.equal(word.baseReading, "たべる");
  assert.equal(word.common, true);
  assert.ok(first.some((token) => token.lemma === "猫" && token.isWordLike));
  assert.ok(second.some((token) => token.lemma === "雨" && token.isWordLike));
  assert.equal(reads.filter((url) => url.includes("base.dat.gz")).length, 1);
  const before = reads.length;
  await service.analyze("猫が駅で食べませんでした。");
  assert.equal(reads.length, before);
});

test("official ruby stays local to a caption and survives both lookup modes without changing irregular lemmas", async () => {
  const { service } = harness();
  const line = "この赤石はエイジャといって―";
  const unannotated = await service.analyze(line);
  const tokens = await service.analyze(line, [{ start: 2, end: 4, reading: "せきせき" }], "zh-CN");
  const stone = tokens.find(t => t.surface === "赤石");
  assert.equal(stone.baseReading, "せきせき");
  assert.equal(stone.officialReading, true);
  assert.equal(tokens.map(t => t.surface).join(""), line);
  for (const brief of [true, false]) {
    const card = await service.lookup("赤石", "zh-CN", line, stone, true, brief);
    assert.equal(card.japanese.baseReading, "せきせき");
    assert.equal(card.pronunciation.speechText, "せきせき");
    assert.equal(card.phonetic, "せきせき");
  }
  assert.deepEqual(await service.analyze(line), unannotated);
  assert.ok(!unannotated.some(t => t.officialReading));
  const irregular = (await service.analyze("来た。", [{ start: 0, end: 1, reading: "き" }]))[0];
  assert.equal(irregular.reading, "きた");
  assert.equal(irregular.baseReading, "くる");
});

test("noun context selects attested readings, compound readings are preserved and native hints take priority", async () => {
  const { service } = harness();
  for (const [line, reading] of [
    ["あの島 全体が わたくしの館です", "やかたです"], ["図書館に行く", "としょかん"],
    ["映画館", "えいがかん"], ["本館", "ほんかん"], ["鹿の角が生える", "つの"],
    ["この角を右に曲がる", "かど"], ["財布が空だ", "からだ"], ["空を飛ぶ", "そら"]
  ]) {
    const tokens = await service.analyze(line);
    assert.ok(tokens.some(t => t.reading === reading), line + " " + tokens.map(t => t.reading));
  }
  const source = "私の館です";
  const plain = (await service.analyze(source)).find(t => t.lemma === "館");
  const marked = (await service.analyze(source, [{ start: 2, end: 3, reading: "かん" }])).find(t => t.lemma === "館");
  assert.equal(plain.baseReading, "やかた");
  assert.equal(marked.reading, "かんです");
  assert.equal(marked.parts[0].reading, "かん");
  const part = await service.lookup("館", "zh-CN", source, {
    partIndex: 0, groupStart: marked.start, groupSurface: marked.surface, ruby: marked.ruby
  }, true);
  assert.equal(part.japanese.baseReading, "かん");
  assert.notEqual(plain.termKey, marked.termKey);
  assert.equal((await service.lookup(marked.surface, "zh-CN", source, marked, true)).japanese.baseReading, "かん");
  assert.equal((await service.analyze(source)).find(t => t.lemma === "館").baseReading, "やかた");
});

test("lookup uses the contextual dictionary form, real dictionary meanings and base reading", async () => {
  const { service } = harness();
  const card = await service.lookup("来なかった", "zh-CN", "彼は昨日来なかった。", {});
  assert.equal(card.word, "来なかった");
  assert.equal(card.japanese.lemma, "来る");
  assert.equal(card.japanese.baseReading, "くる");
  assert.match(card.translation, /^来/);
  assert.match(card.translationSource, /Tomoshi/);
  assert.ok(card.entries.some((entry) => /come/.test(entry.items[0].definition)));
  assert.ok(card.entries.slice(0, 6).every((entry) => /\p{Script=Han}/u.test(entry.items[0].gloss)));
  assert.match(card.dictionarySource, /JMdict/);
  assert.equal(card.dictionaryMatched, true);
});

test("Chinese cards match Japanese records locally, including English homonyms and rare senses", async () => {
  const { service, reads, context } = harness();
  const calls = [];
  context.translateText = context.translateLines = async (...args) => { calls.push(args); return []; };
  context.cacheGet = () => ({ text: "摇滚" });
  const sentence = "岩石になっているヤツらは無機質";
  const rock = await service.lookup("岩石", "zh-CN", sentence, {}, true);
  assert.equal(rock.entries[0].items[0].definition, "rock");
  assert.equal(rock.translation, "岩石；岩");
  assert.equal(rock.entries[0].items[0].gloss, rock.translation);
  assert.equal(reads.filter(url => /extended\/\d+/.test(url)).length, 0);
  const previews = await service.previewChinese(["岩石", "岩石", "銀行"], ["がんせき", "せき", "ぎんこう"], "zh-CN");
  assert.deepEqual(Array.from(previews), ["岩石；岩", "", "银行"]);
  for (const [surface, translation] of [["春", /春天/], ["手紙", /信件/], ["試合", /比赛/], ["秋", /秋天/],
    ["光", /光/], ["右", /右侧/], ["ぶっ殺してやる", /杀死/], ["勉強した", /学习/], ["気象衛星", /气象卫星/]]) {
    const result = await service.lookup(surface, "zh-CN", "");
    assert.match(result.translation, translation, surface);
  }
  const traditional = await service.lookup("銀行", "zh-TW", "", {}, true);
  assert.match(traditional.translation, /銀行/);
  assert.equal(reads.filter(url => url.endsWith("zh-CN-common.json.gz")).length, 1);
  assert.deepEqual(calls, []);
  const english = await service.lookup("岩石", "en", sentence);
  assert.equal(english.translation, "rock");
});

test("the selected inflection finds an adjacent Japanese expression without leaking to other occurrences", async () => {
  const { service } = harness();
  const line = "水を飲んだ。薬を飲んだ。";
  const tokens = await service.analyze(line, [], "zh-CN");
  const heads = tokens.filter(t => t.expressionHint?.head);
  assert.deepEqual(Array.from(heads, t => t.expressionHint.form), ["水を飲む", "薬を飲む"]);
  assert.equal(tokens.find(t => t.surface === "薬").expressionHint.form, "薬を飲む");
  assert.ok(!(await service.analyze(line, [], "en")).some(t => t.expressionHint));
  const water = await service.lookup("飲んだ", "zh-CN", line, { start: 2 }, true);
  const drug = await service.lookup("飲んだ", "zh-CN", line, { start: line.lastIndexOf("飲んだ") }, true);
  assert.equal(water.translation, "喝水");
  assert.equal(drug.expression, "薬を飲む");
  assert.match(drug.translation, /服药/);
  const complete = await service.lookup(drug.expression, "zh-CN", line, { isPhrase: true }, true);
  assert.equal(complete.translation, drug.translation);
  assert.equal(complete.directWord, "");
  assert.ok(drug.entries.length > 1);
  const last = await service.lookup("飲んだ", "zh-CN", "薬を買ってから飲んだ。", {}, true);
  assert.equal(last.expression, "");
  assert.match(last.translation, /^喝/);
  for (const [surface, sentence, meaning] of [["かけた", "電話をかけた。", /打电话/],
    ["引いてみた", "辞書を引いてみた。", /查字典/], ["引いた", "風邪を引いた。", /感冒/],
    ["貸してくれ", "手を貸してくれ。", /帮忙/], ["取った", "休暇を取った。", /休假/]]) {
    const card = await service.lookup(surface, "zh-CN", sentence, {}, true);
    assert.match(card.translation, meaning, sentence);
    assert.match(card.summaryLabel, /本句搭配/);
  }
});

test("a missing Chinese sense falls back to Japanese input, not the English definition", async () => {
  const { service, context } = harness();
  const load = context.fetch, calls = [];
  context.fetch = url => url.includes("/jmdict/zh/") ? Promise.reject(new Error("missing")) : load(url);
  context.translateLines = async () => { throw new Error("unexpected English pivot"); };
  context.translateText = async (...args) => { calls.push(args); return {text:"岩石"}; };
  const pending = await service.lookup("岩石", "zh-CN", "岩石だ。", {}, true);
  assert.equal(pending.directWord, "岩石");
  const mini = await service.lookup("岩石", "zh-CN", "岩石だ。", {}, true, true);
  assert.equal(mini.directWord, "岩石");
  assert.equal(mini.phonetic, "がんせき");
  assert.deepEqual(calls, [], "staged cards render local analysis without waiting on a network request");
  const result = await service.lookup("岩石", "zh-CN", "岩石だ。", {});
  assert.deepEqual(calls, [["岩石", "ja", "zh-CN"]]);
  assert.equal(result.translation, "岩石");
  assert.equal(result.entries[0].items[0].gloss, "");
  assert.equal(result.entries[0].items[0].definition, "rock");
  assert.equal(result.summaryLabel, "日语原词直译");
});

test("range lookup keeps a full phrase and never saves it as its first word", async () => {
  const { service } = harness();
  const card = await service.lookup("行かなければならない", "en", "明日行かなければならない。", { isPhrase: true });
  assert.equal(card.japanese.lemma, "行かなければならない");
  assert.equal(card.japanese.isPhrase, true);
  assert.ok(card.japanese.parts.length > 1);
  assert.equal(card.japanese.baseReading, "");
});

test("inflected homographs keep their contextual stem reading instead of a new isolated lemma reading", async () => {
  const { service } = harness();
  const units = await service.analyze("空いている席に座った。空いた時間。");
  const empty = units.filter((token) => token.lemma === "空く");
  assert.equal(empty.length, 2);
  assert.ok(empty.every((token) => token.baseReading === "あく"));
  const card = await service.lookup("空いた", "en", "空いた時間。", {});
  assert.equal(card.japanese.baseReading, "あく");
  assert.ok(card.entries.every((entry) => entry.reading === "あく"));
});

test("suru predicates use the noun's documented verbal senses without losing their learning lemma", async () => {
  const { service } = harness();
  for (const surface of ["勉強した", "運動した", "結婚した", "電話した"]) {
    const tokens = await service.analyze(surface);
    const card = await service.lookup(surface, "en", "", {});
    assert.equal(tokens[0].common, true, surface);
    assert.equal(card.dictionaryMatched, true, surface);
    assert.equal(card.japanese.lemma, surface.slice(0, -2) + "する");
    assert.equal(card.dictionaryHeadword, surface.slice(0, -2));
    assert.ok(card.entries.length);
    assert.ok(card.entries.every((entry) => /suru/.test(entry.pos)));
  }
});

test("known adjective morphology prioritizes adjective senses over unrelated homographs", async () => {
  const { service } = harness();
  const card = await service.lookup("よくなかった", "en", "結果はよくなかった。", {});
  assert.equal(card.japanese.lemma, "よい");
  assert.match(card.entries[0].pos, /adjective/);
  assert.match(card.entries[0].items[0].definition, /good|fine|nice/);
});

test("negative na-adjective and copula chains use the head's dictionary entry", async () => {
  const { service } = harness();
  for (const [surface, lemma] of [["きれいじゃなかった", "きれい"], ["好きじゃない", "好き"], ["元気じゃありません", "元気"], ["静かではない", "静か"]]) {
    const card = await service.lookup(surface, "en", "", {});
    assert.equal(card.japanese.lemma, lemma, surface);
    assert.ok(card.japanese.conjugation.labels.includes("否定"), surface);
    assert.equal(card.dictionaryMatched, true, surface);
    assert.ok(card.entries.length, surface);
  }
});

test("戦い in 戦い抜いた uses the fighting verb for both ruby and the contextual dictionary card", async () => {
  const { service } = harness();
  for (const sentence of ["で戦い抜いた会社", "戦い抜く", "最後まで戦い続けた。"]) {
    const token = (await service.analyze(sentence)).find(t => t.surface === "戦い");
    assert.equal(token.reading, "たたかい");
    const card = await service.lookup("戦い", "en", sentence, { start: token.start }, true);
    assert.equal(card.dictionaryHeadword, "戦う");
    assert.equal(card.japanese.baseReading, "たたかう");
    assert.equal(card.dictionaryMatched, true);
  }
  const grass = await service.analyze("草が風に戦いでいる。");
  assert.equal(grass.find(t => t.lemma === "戦ぐ").parts[0].reading, "そよい");
  const noun = (await service.analyze("戦いに勝つ。"))[0];
  assert.equal(noun.pos, "名詞");
  assert.equal(noun.lemma, "戦い");
});

test("written predicate evidence corrects corrupt IPADIC readings across inflections and word cards", async () => {
  const { service, reads } = harness();
  for (const [surface, lemma, reading, baseReading] of [
    ["ぶっ殺す", "ぶっ殺す", "ぶっころす", "ぶっころす"],
    ["ぶっ殺してやる", "ぶっ殺す", "ぶっころしてやる", "ぶっころす"],
    ["ぶっ殺さなかった", "ぶっ殺す", "ぶっころさなかった", "ぶっころす"],
    ["ぶっ殺された", "ぶっ殺す", "ぶっころされた", "ぶっころす"],
    ["ぶっ殺そう", "ぶっ殺す", "ぶっころそう", "ぶっころす"],
    ["聞き捨てた", "聞き捨てる", "ききすてた", "ききすてる"],
    ["預けました", "預ける", "あずけました", "あずける"],
    ["ぶっ飛ばしてやる", "ぶっ飛ばす", "ぶっとばしてやる", "ぶっとばす"],
    ["えり分けた", "えり分ける", "えりわけた", "えりわける"]
  ]) {
    const sentence = `「${surface}」。`;
    const units = await service.analyze(sentence);
    assert.equal(units.map(unit => unit.surface).join(""), sentence);
    const unit = units.find(unit => unit.surface === surface);
    assert.ok(unit, surface);
    assert.equal(unit.lemma, lemma, surface);
    assert.equal(unit.reading, reading, surface);
    assert.equal(unit.baseReading, baseReading, surface);
  }
  assert.equal(reads.filter(url => url.endsWith("predicate-readings.json.gz")).length, 1);
  assert.equal(reads.filter(url => /extended\/\d+/.test(url)).length, 0, "analysis does not fetch definition shards");

  const sentence = "台詞は「ぶっ殺してやる」だった。";
  const group = (await service.analyze(sentence)).find(unit => unit.lemma === "ぶっ殺す");
  const card = await service.lookup(group.surface, "en", sentence, { start: group.start }, true);
  assert.equal(card.dictionaryMatched, true);
  assert.equal(card.japanese.reading, "ぶっころしてやる");
  assert.equal(card.phonetic, "ぶっころす");
  assert.equal(card.pronunciation.speechText, "ぶっころす");
  const component = await service.lookup("ぶっ殺し", "en", sentence, {
    groupStart: group.start, groupSurface: group.surface, partIndex: 0
  }, true);
  assert.equal(component.japanese.reading, "ぶっころし");
});

test("raw IPADIC alternatives cannot reintroduce a rejected reading through audio or a stale hint", async () => {
  const { service } = harness();
  const sentence = "ぶっ殺してやる。";
  assert.equal(await service.audioReadings(sentence, "ぶっとばしてやる"), null);
  const card = await service.lookup("ぶっ殺してやる", "en", sentence, {
    start: 0, audioReading: true, reading: "ぶっとばしてやる"
  }, true);
  assert.equal(card.japanese.reading, "ぶっころしてやる");
  assert.equal(card.pronunciation.kana, "ぶっころす");
});

test("whole dictionary expressions select different readings of the same glyph in inflected sentences", async () => {
  const { service, reads } = harness();
  for (const [sentence, word, reading] of [
    ["赤い角が生えた。", "角", "つの"], ["失言で角が立った。", "角", "かど"],
    ["ついに音を上げた。", "音", "ね"], ["テレビの音を上げた。", "音", "おと"],
    ["この町で生を受けた。", "生", "せい"]
  ]) {
    const tokens = await service.analyze(sentence);
    assert.equal(tokens.map(t => t.surface).join(""), sentence);
    assert.equal(tokens.find(t => t.surface === word).reading, reading, sentence);
  }
  assert.equal(reads.filter(url => /extended\/\d+/.test(url)).length, 0);
});

test("particle and dictionary senses distinguish verb readings; unknown context retains alternatives", async () => {
  const { service } = harness();
  for (const [object, surfaceReading, lemmaReading] of [["ピアノ", "ひき", "ひく"], ["算盤", "はじき", "はじく"]]) {
    const sentence = object + "を弾き続けた。";
    const token = (await service.analyze(sentence)).find(t => t.surface === "弾き");
    assert.equal(token.reading, surfaceReading);
    const card = await service.lookup(token.surface, "en", sentence, { start: token.start }, true);
    assert.equal(card.japanese.baseReading, lemmaReading);
    assert.equal(card.dictionaryMatched, true);
  }
  const context = "彼が弾き続けた。";
  const unresolved = (await service.lookup("弾き", "en", context, {}, true)).japanese;
  assert.deepEqual([unresolved.reading, ...unresolved.parts[0].otherReadings].sort().join("/"), "はじき/ひき");
  const snow = (await service.analyze("雪が降り続けた。")).find(t => t.surface === "降り");
  assert.equal(snow.reading, "ふり");
  assert.ok(!snow.parts[0].otherReadings?.length);
});

test("dictionary matching respects headword-specific readings and sense restrictions", () => {
  const { service } = harness();
  const entry = { id: "fixture", k: ["甲", "乙"], r: [{ t: "こう", a: ["甲"] }, { t: "おつ", a: ["乙"] }],
    s: [{ k: ["甲"], r: ["こう"], g: ["first"] }, { k: ["乙"], r: ["おつ"], g: ["second"] }] };
  const dict = { index: new Map([["甲", [entry]], ["乙", [entry]], ["こう", [entry]]]) };
  assert.equal(service.matchingEntries(dict, "甲", "こう")[0].s.length, 1);
  assert.equal(service.matchingEntries(dict, "甲", "おつ").length, 0);
  assert.equal(service.matchingEntries(dict, "乙", "おつ")[0].s[0].sourceIndex, 1);
  assert.equal(service.matchingEntries(dict, "乙", "おつ")[0].s[0].g[0], "second");
  assert.equal(service.matchingEntries(dict, "こう", "")[0].s.length, 1, "kana lookup must not leak a sense restricted to another spelling/reading");
  assert.equal(service.matchingEntries(dict, "こう", "")[0].r.length, 1);
});

test("dictionary failure still permits local morphology and labels a translation-only lookup", async () => {
  const { service } = harness({ offline: true });
  const tokens = await service.analyze("食べた");
  assert.equal(tokens[0].lemma, "食べる");
  const card = await service.lookup("食べた", "zh-CN", "", {});
  assert.equal(card.dictionaryAvailable, false);
  assert.equal(card.entries.length, 0);
  assert.equal(card.translationSource, "在线翻译");
});

test("complete lookup failure reports unavailability without claiming a translation was returned", async () => {
  const { service, context } = harness({ offline: true });
  context.translateText = async () => { throw new Error("offline"); };
  const card = await service.lookup("食べた", "zh-CN", "", {});
  assert.equal(card.translation, "");
  assert.equal(card.translationSource, "");
  assert.equal(card.dictionarySource, "");
  assert.match(card.lookupNotice, /未返回结果/);
});

test("oversized messages are rejected before any dictionary allocation", async () => {
  const { service, reads } = harness();
  await assert.rejects(service.analyze("猫".repeat(12001)), /invalid_japanese_text/);
  await assert.rejects(service.lookup("猫".repeat(501), "en", "", {}), /invalid_word/);
  assert.equal(reads.length, 0);
});

test("exact compounds and expanded dictionary cover weather terms without correcting ASR guesses", async () => {
  const { service, reads } = harness();
  const text = "気象衛星から見ていきます。最大瞬間風速と海面水温。";
  const tokens = await service.analyze(text);
  assert.equal(tokens.map((token) => token.surface).join(""), text);
  const satellite = tokens.find((token) => token.surface === "気象衛星");
  assert.ok(satellite, JSON.stringify(tokens.map(t => [t.surface, t.lemma])));
  assert.equal(satellite.baseReading, "きしょうえいせい");
  assert.ok(tokens.some((token) => token.surface === "最大瞬間風速"));
  assert.equal(reads.filter((url) => /extended\/\d+/.test(url)).length, 0, "analysis does not decompress lookup shards");
  const card = await service.lookup("気象衛星", "en", text);
  assert.equal(card.dictionaryMatched, true);
  assert.match(card.translation, /weather satellite|meteorological satellite/);
  assert.equal(reads.filter((url) => /extended\/\d+/.test(url)).length, 1);
  await service.lookup("気象衛星", "en", text);
  assert.equal(reads.filter((url) => /extended\/\d+/.test(url)).length, 1, "same bucket is reused");
  const original = "気少衛生ひりから見ていきます。";
  assert.equal((await service.analyze(original)).map(t => t.surface).join(""), original, "never silently replaces source spelling");
  const wrong = await service.lookup("気少衛生ひり", "zh-CN", original, { isPhrase: true });
  assert.equal(wrong.dictionaryMatched, false);
  assert.match(wrong.lookupNotice, /不代表它是正确的日语词/);
});

test("compound merging respects particles, spaces, original offsets and copula suffixes", async () => {
  const { service } = harness();
  for (const text of ["気象の衛星", "気象 衛星", "気象衛星です。", "😀気象衛星を使う。", "生物学と生き物"]) {
    const tokens = await service.analyze(text);
    assert.equal(tokens.map(t => t.surface).join(""), text);
    for (const token of tokens) assert.equal(text.slice(token.start, token.end), token.surface);
    if (text.includes("の衛星") || text.includes(" 衛星")) assert.ok(!tokens.some(t => t.lemma === "気象衛星"));
  }
});

test("purpose and destination suffixes are selectable with their nominal or verb-stem base", async () => {
  const { service } = harness();
  for (const [sentence, surface, lemma, reading, parts] of [
    ["日本だと交換用は新車用のおよそ1.7倍。", "交換用", "交換用", "こうかんよう", ["交換", "用"]],
    ["日本だと交換用は新車用のおよそ1.7倍。", "新車用", "新車用", "しんしゃよう", ["新車", "用"]],
    ["タイヤの売り先は大きく2つに分かれます。", "売り先", "売り先", "うりさき", ["売り", "先"]],
    ["これは交換用です。", "交換用です", "交換用", "こうかんよう", ["交換", "用", "です"]]
  ]) {
    const tokens = await service.analyze(sentence);
    const unit = tokens.find(t => t.surface === surface);
    assert.ok(unit, tokens.map(t => t.surface).join(" / "));
    assert.equal(sentence.slice(unit.start, unit.end), surface);
    assert.equal(unit.baseReading, reading);
    assert.deepEqual(Array.from(unit.parts, p => p.surface), parts);
    const card = await service.lookup(surface, "en", sentence, { start: unit.start }, true);
    assert.equal(card.japanese.lemma, lemma);
    assert.equal(card.dictionaryHeadword, lemma);
    if (lemma === "売り先") {
      const component = await service.lookup("売り", "en", sentence, { groupStart: unit.start, groupSurface: surface, partIndex: 0 }, true);
      assert.equal(component.japanese.lemma, "売る");
    }
  }
  for (const sentence of ["交換の用", "交換、用がある", "売り 先", "売り、先に帰る"]) {
    assert.ok(!(await service.analyze(sentence)).some(t => t.nounSuffix), sentence);
  }
});

test("particles and auxiliary verbs explain their grammatical function", async () => {
  const { service } = harness();
  const particle = await service.lookup("から", "zh-CN", "気象衛星から見ていきます。");
  assert.ok(particle.japanese.grammarNotes.some(note => /起点/.test(note)));
  const verb = await service.lookup("見ていきます", "zh-CN", "これから見ていきます。");
  assert.equal(verb.japanese.lemma, "見る");
  assert.ok(verb.japanese.grammarNotes.some(note => /逐步来看/.test(note)));
  assert.ok(verb.japanese.conjugation.labels.some(note => /ていく/.test(note)));
});

test("Japanese polysemy retains late senses and usage notes instead of silently truncating them", async () => {
  const { service, context } = harness();
  context.translateLines = async () => { throw new Error("staged lookup must not wait for network glosses"); };
  const card = await service.lookup("取った", "zh-CN", "彼は休暇を取った。", {}, true);
  assert.equal(card.japanese.lemma, "取る");
  assert.ok(card.entries.length > 6);
  assert.ok(card.entries.some(entry => /vacation|holiday|time off/.test(entry.items[0].definition)));
  assert.ok(card.entries.every(entry => entry.items[0].definition && entry.senseId));
  const hang = await service.lookup("掛ける", "en", "", {}, true);
  assert.ok(hang.entries.length > 10);
  assert.ok(hang.entries.some(entry => entry.items[0].usage));
});

test("opening a component uses its position in the original compound", async () => {
  const { service } = harness();
  const context = "昨日勉強しました。";
  const group = (await service.analyze(context)).find(token => token.lemma === "勉強する");
  const partIndex = group.parts.findIndex(part => part.surface === "し");
  const card = await service.lookup("し", "en", context, { groupSurface: group.surface, groupStart: group.start, partIndex }, true);
  assert.equal(card.japanese.lemma, "する");
  assert.equal(card.japanese.pos, "動詞");
});

test("spoken kana selects a dictionary reading only for a unique whole caption match", async () => {
  const { service } = harness();
  const text = "弾いた。";
  const original = (await service.analyze(text))[0];
  assert.equal(original.reading, "ひいた");
  const corrected = await service.audioReadings(text, "はじいた");
  const token = corrected[0];
  assert.equal(token.reading, "はじいた");
  assert.equal(token.baseReading, "はじく");
  const card = await service.lookup(token.surface, "en", text, token, true);
  assert.equal(card.japanese.baseReading, "はじく");
  assert.equal((await service.analyze(text))[0].reading, original.reading);
  assert.equal(await service.audioReadings(text, "ひいた"), null);
  assert.equal(await service.audioReadings(text, "はじい"), null);
  assert.equal(await service.audioReadings(text, "はじいたよ"), null);
  assert.equal(await service.audioReadings(text, "noise はじいた"), null);
  const repeated = await service.audioReadings("弾いた。弾いた。", "ひいたはじいた");
  assert.deepEqual(Array.from(repeated.filter(t => t.surface === "弾いた"), t => t.reading), ["ひいた", "はじいた"]);
  const tomorrow = await service.audioReadings("明日はいい天気ですね。", "あすわいいてんきですね");
  assert.equal(tomorrow[0].reading, "あす");
});

test("Japanese pronunciation keys distinguish homophones, preserve variants and match recordings exactly", async () => {
  const { service } = harness();
  for (const [word, kana, expected] of [
    ["橋", "はし", [2]], ["箸", "はし", [1]], ["鼻", "はな", [0]], ["学校", "がっこう", [0]],
    ["食べました", "たべる", [2]], ["男", "おとこ", [3]]
  ]) {
    const card = await service.lookup(word, "en", "", {}, true);
    assert.equal(card.pronunciation.kana, kana, word);
    assert.deepEqual(Array.from(card.pronunciation.pitch), expected, word);
  }
  const variant = await service.lookup("映画", "en", "", {}, true);
  assert.equal(variant.pronunciation.kana, "えいが");
  assert.deepEqual(Array.from(variant.pronunciation.pitch), [1, 0]);
  const school = await service.lookup("学校", "en", "", {}, true);
  assert.equal(school.pronunciation.nativeRecording, true);
  assert.equal(school.pronunciation.speechText, "学校");
  const url = await service.recordingUrl("学校", "がっこう");
  assert.equal(new URL(url).hostname, "raw.githubusercontent.com");
  assert.match(decodeURIComponent(url), /lib\/mp3\/学校【がっこう】\.mp3$/);
  assert.equal(await service.recordingUrl("学校", "がこう"), "");
  assert.equal(await service.recordingUrl("https://example.com/audio", "がっこう"), "");
  const phrase = await service.lookup("学校に行く", "en", "", { isPhrase: true }, true);
  assert.equal(phrase.pronunciation, null);
});
