// Local morphology and dictionary data are loaded once, only when Japanese is used.
(() => {
  let tokenizerPromise;
  let dictionaryPromise;
  let compoundsPromise;
  let predicateReadingsPromise;
  let pronunciationPromise;
  const shards = new Map();
  const chineseFiles = new Map();
  const sentences = new Map();
  const baseReadings = new Map();
  const lexicalResults = new Map();
  const normalized = (text) => String(text || "").normalize("NFC");
  const indexKey = (text) => lmJapanese.toHiragana(normalized(text).normalize("NFKC"));
  const put = (map, key, value, limit) => {
    if (map.size >= limit) map.delete(map.keys().next().value);
    map.set(key, value);
    return value;
  };

  function tokenizer() {
    if (!tokenizerPromise) {
      tokenizerPromise = new Promise((resolve, reject) => {
        // An absolute extension path avoids Browserify path.join corrupting a URL.
        kuromoji.builder({ dicPath: "/src/vendor/kuromoji/dict/" }).build((error, value) => error ? reject(error) : resolve(value));
      }).catch((error) => { tokenizerPromise = null; throw error; });
    }
    return tokenizerPromise;
  }

  function dictionary() {
    if (!dictionaryPromise) {
      dictionaryPromise = (async () => {
        const response = await fetch(chrome.runtime.getURL("src/vendor/jmdict/common.json.gz"));
        if (!response.ok) throw new Error("japanese_dictionary_unavailable");
        const data = await new Response(response.body.pipeThrough(new DecompressionStream("gzip"))).json();
        const index = new Map();
        for (const entry of data.words) {
          const keys = new Set([...entry.k, ...entry.r.map((reading) => reading.t)].map(indexKey));
          for (const key of keys) {
            if (!index.has(key)) index.set(key, []);
            index.get(key).push(entry);
          }
        }
        return { index, tags: data.tags, date: data.date };
      })().catch((error) => { dictionaryPromise = null; throw error; });
    }
    return dictionaryPromise;
  }

  async function readDictionaryFile(name) {
    const response = await fetch(chrome.runtime.getURL(`src/vendor/jmdict/extended/${name}.json.gz`));
    if (!response.ok) throw new Error("japanese_dictionary_unavailable");
    return new Response(response.body.pipeThrough(new DecompressionStream("gzip"))).json();
  }

  function chineseLocale(to) {
    if (!/^zh(?:-|$)/i.test(to)) return "";
    return /^zh-(?:TW|HK|MO|Hant)(?:-|$)/i.test(to) ? "zh-TW" : "zh-CN";
  }

  // Common glosses are shared by previews and full cards. Keep only a few
  // compressed-dictionary partitions resident for rarer words.
  function chineseFile(locale, bucket = "common") {
    const key = `${locale}-${bucket}`;
    let pending = chineseFiles.get(key);
    if (pending) {
      chineseFiles.delete(key);
      chineseFiles.set(key, pending);
      return pending;
    }
    pending = (async () => {
      const url = chrome.runtime.getURL(`src/vendor/jmdict/zh/${key}.json.gz`);
      const response = await fetch(url);
      if (!response.ok) throw new Error("chinese_dictionary_unavailable");
      const data = await new Response(response.body.pipeThrough(new DecompressionStream("gzip"))).json();
      if (bucket === "common") data.extra = new Set(data.extra);
      return data;
    })().catch(() => {
      if (chineseFiles.get(key) === pending) chineseFiles.delete(key);
      return null;
    });
    return put(chineseFiles, key, pending, 5);
  }

  const chineseGloss = row => Array.isArray(row) ? row[0] : row || "";

  async function previewChinese(words, readings, to) {
    const [dict, local] = await Promise.all([dictionary().catch(() => null), chineseFile(chineseLocale(to))]);
    if (!dict || !local) return words.map(() => "");
    return words.map((word, i) => {
      if (local.extra.has(indexKey(word))) return "";
      const entries = matchingEntries(dict, word, readings[i] || "");
      // Do not guess between homographs or decompress rare entries on hover preload.
      if (entries.length !== 1) return "";
      const entry = entries[0];
      return chineseGloss(local.entries[entry.id]?.[entry.s[0].sourceIndex]);
    });
  }

  async function chineseRows(records, locale, local) {
    const rows = new Map();
    await Promise.all(records.map(async (record) => {
      let row = local?.entries[record.id];
      if (!row) {
        const bucket = String(Math.floor(Number(record.id) / 10) % 16).padStart(2, "0");
        row = (await chineseFile(locale, bucket))?.[record.id];
      }
      if (row) rows.set(record.id, row);
    }));
    return rows;
  }

  function compounds() {
    if (!compoundsPromise) compoundsPromise = readDictionaryFile("compounds")
      .catch((error) => { compoundsPromise = null; throw error; });
    return compoundsPromise;
  }

  function predicateReadings() {
    if (!predicateReadingsPromise) predicateReadingsPromise = readDictionaryFile("predicate-readings")
      .catch(() => { predicateReadingsPromise = null; return null; });
    return predicateReadingsPromise;
  }

  function pronunciations() {
    if (!pronunciationPromise) {
      pronunciationPromise = (async () => {
        const url = chrome.runtime.getURL("src/vendor/japanese-pronunciation/index.json.gz");
        const response = await fetch(url);
        if (!response.ok) throw new Error("japanese_pronunciation_unavailable");
        return new Response(response.body.pipeThrough(new DecompressionStream("gzip"))).json();
      })().catch(() => {
        pronunciationPromise = null;
        return null;
      });
    }
    return pronunciationPromise;
  }

  async function pronunciationFor(analysis, entries) {
    if (analysis.isPhrase || analysis.grammar || !analysis.baseReading) return null;
    const word = analysis.lemma.normalize("NFKC");
    const kana = indexKey(analysis.baseReading);
    const beats = lmJapanese.moras(kana);
    if (!beats.length) return null;
    const data = await pronunciations();
    if (!data) return null;
    const accents = Object.hasOwn(data.pitch, word) ? data.pitch[word] : {};
    const recordings = Object.hasOwn(data.recordings, word) ? data.recordings[word] : {};
    const dictionaryReadings = entries.flatMap(entry => entry.r.map(reading => indexKey(reading.t)));
    const readings = new Set([...Object.keys(accents), ...Object.keys(recordings), ...dictionaryReadings]);
    return {
      word, kana,
      pitch: (accents[kana] || []).filter(number => number >= 0 && number <= beats.length),
      nativeRecording: Boolean(recordings[kana]),
      // Written forms preserve lexical prosody for the synthesizer when the
      // pronunciation index has one supported reading. Otherwise keep the kana.
      speechText: !analysis.officialReading && !analysis.parts?.[0]?.correctedReading && readings.size === 1 && readings.has(kana) ? word : kana
    };
  }

  async function recordingUrl(word, kana) {
    if (typeof word !== "string" || word.length > 100 || !/^[ぁ-ゖー]{1,100}$/u.test(kana || "")) return "";
    const data = await pronunciations();
    if (!data || !Object.hasOwn(data.recordings, word)) return "";
    const file = data.recordings[word][kana];
    return file ? `https://raw.githubusercontent.com/tofugu/japanese-vocabulary-pronunciation-audio/${data.audioRevision}/lib/mp3/${encodeURIComponent(file)}` : "";
  }

  function extendedDictionary(word) {
    let hash = 0;
    const key = indexKey(word);
    for (let i = 0; i < key.length; i += 1) hash = (Math.imul(hash, 31) + key.charCodeAt(i)) >>> 0;
    const bucket = String(hash % 32).padStart(2, "0");
    if (!shards.has(bucket)) {
      const pending = readDictionaryFile(bucket).then((data) => {
        const index = new Map();
        for (const entry of data.words) for (const form of new Set([...entry.k, ...entry.r.map((r) => r.t)].map(indexKey))) {
          if (!index.has(form)) index.set(form, []);
          index.get(form).push(entry);
        }
        return { index, tags: data.tags, date: data.date, extended: true };
      }).catch((error) => { shards.delete(bucket); throw error; });
      // Bound memory: the full dictionary stays compressed on disk. Only the
      // few lookup buckets used most recently are retained in the worker.
      put(shards, bucket, pending, 4);
    }
    return shards.get(bucket);
  }

  function attachNounSuffix(base, suffix) {
    if (!base || base.end !== suffix.start || suffix.pos !== "名詞" || suffix.posDetail[0] !== "接尾") return null;
    if (suffix.lemma !== "用" && suffix.lemma !== "先") return null;
    const noun = base.pos === "名詞" && base.surface === base.lemma && base.isWordLike;
    const verbStem = suffix.lemma === "先" && base.pos === "動詞" &&
      base.parts.length === 1 && base.parts[0].form === "連用形";
    if (!noun && !verbStem) return null;
    // A stem contributes its surface (売り), not its verb lemma (売る).
    // The suffix may carry a copula: 交換用です has the headword 交換用.
    const surface = base.surface + suffix.surface;
    const combined = { ...suffix, surface, text: surface, lemma: base.surface + suffix.lemma,
      reading: base.reading && suffix.reading ? base.reading + suffix.reading : "",
      baseReading: base.reading && suffix.baseReading ? base.reading + suffix.baseReading : "",
      start: base.start, posDetail: ["一般"], parts: [...base.parts, ...suffix.parts],
      known: base.known && suffix.known, compound: true, nounSuffix: suffix.lemma };
    combined.termKey = lmJapanese.termKey(combined);
    return combined;
  }

  function joinCompounds(tokens, lexicon) {
    const output = [];
    const noun = (token) => token?.pos === "名詞" && /^[\p{Script=Han}々ヶヵ]+$/u.test(token.lemma);
    for (let i = 0; i < tokens.length; i += 1) {
      const first = tokens[i];
      let best = null;
      let form = first.lemma;
      if (lexicon && noun(first) && first.surface === first.lemma) {
        for (let j = i + 1; j < Math.min(tokens.length, i + 6); j += 1) {
          const last = tokens[j];
          if (!noun(last) || tokens[j - 1].end !== last.start || form.length + last.lemma.length > 16) break;
          form += last.lemma;
          const readings = lexicon[form];
          if (readings?.length) {
            const parts = tokens.slice(i, j + 1);
            const inferred = parts.map((part) => part.baseReading).join("");
            const possible = readings.map(lmJapanese.toHiragana);
            const reading = possible.includes(inferred) ? inferred : possible.length === 1 ? possible[0] : "";
            const surface = parts.map((part) => part.surface).join("");
            const tail = last.reading.startsWith(last.baseReading) ? last.reading.slice(last.baseReading.length) : "";
            best = { end: j, token: { ...last, surface, text: surface, lemma: form,
              reading: reading ? reading + tail : "", baseReading: reading, start: first.start,
              parts: parts.flatMap((part) => part.parts), compound: true, common: false } };
            best.token.termKey = lmJapanese.termKey(best.token);
          }
          if (last.surface !== last.lemma) break;
        }
      }
      const unit = best ? best.token : first;
      const combined = !best && attachNounSuffix(output[output.length - 1], unit);
      if (combined) output[output.length - 1] = combined;
      else output.push(unit);
      if (best) i = best.end;
    }
    return output;
  }

  // The bundled IPADIC trie indexes all analyses of the exact spelling. Cache
  // immutable dictionary forms only; sentence-specific choices belong to tokens.
  const surfaceForms = new Map();
  function exactForms(analyzer, surface) {
    if (surfaceForms.has(surface)) return surfaceForms.get(surface);
    const dict = analyzer.token_info_dictionary;
    const id = analyzer.viterbi_builder.trie.lookup(surface);
    const forms = (dict.target_map[id] || []).map(wordId =>
      analyzer.formatter.formatEntry(wordId, 0, "KNOWN", dict.getFeatures(wordId).split(",")));
    return put(surfaceForms, surface, forms, 1500);
  }

  const stemFollowers = new Set(["抜く", "抜ける", "ぬく", "ぬける", "続ける", "つづける",
    "始める", "終える", "終わる", "直す", "切る", "きる", "尽くす", "出す", "合う"]);

  // Match a subject or object to explicitly marked arguments in JMdict,
  // not incidental words in examples or in an unrelated sense.
  function readingForArgument(dict, noun, particle, choices) {
    const keys = new Set();
    const sensesFor = token => matchingEntries(dict, token.basic_form, lmJapanese.baseReading(token)).flatMap(entry => entry.s);
    for (const sense of sensesFor(noun)) {
      if (!sense.p.includes("n")) continue;
      for (const gloss of sense.g) {
        const terms = [gloss.split(" (")[0], ...Array.from(gloss.matchAll(/\(([a-z -]+)\)/gi), m => m[1])];
        for (const term of terms) {
          const key = term.toLowerCase().trim();
          if (/^[a-z][a-z -]{2,30}$/.test(key) && !/^(something|anything|someone|person|thing|place|etc|abbr|esp)$/.test(key)) keys.add(key);
        }
      }
    }
    if (!keys.size) return null;
    const matches = [];
    for (const choice of choices) {
      if (!lmJapanese.baseReading(choice)) return null;
      const senses = sensesFor(choice);
      if (!senses.length) return null;
      const direct = particle === "を";
      const marker = direct ? /^to [a-z-]+ \((?:a |an |the )?([^()]+)\)$/i : /\(of ([^()]+)\)/i;
      const qualifiers = senses.filter(s => s.p.includes(direct ? "vt" : "vi")).flatMap(s => s.g)
        .map(gloss => marker.exec(gloss)?.[1]).filter(Boolean)
        .map(label => " " + label.toLowerCase().replace(/[^a-z]+/g, " ").trim() + " ");
      if (qualifiers.some(q => [...keys].some(k => q.includes(" " + k + " ")))) matches.push(choice);
    }
    return matches.length === 1 ? matches[0] : null;
  }

  // Use the reading of a whole attested expression to choose among readings
  // for one of its tokens. The last verb can be inflected in the subtitle.
  function readingsInExpression(lexicon, tokens, index, choices) {
    if (!lexicon || choices.length < 2) return [];
    for (let size = Math.min(5, tokens.length); size >= 2; size--) {
      const supported = new Set();
      for (let start = Math.max(0, index - size + 1); start <= Math.min(index, tokens.length - size); start++) {
        const span = tokens.slice(start, start + size);
        if (span.some(t => !t.reading || t.pos === "記号")) continue;
        // A modifier can make an idiom literal, e.g. テレビの音を上げる.
        if (start === index && span[0].pos === "名詞" && tokens[start - 1]?.surface_form === "の") continue;
        const prefix = span.slice(0, -1).map(t => t.surface_form).join("");
        const last = span[size - 1];
        for (const choice of choices) {
          const final = index === start + size - 1 ? choice : last;
          const readings = lexicon[prefix + final.basic_form];
          if (!readings) continue;
          const pieces = span.map((original, i) => {
            const t = start + i === index ? choice : original;
            return i === size - 1 ? lmJapanese.baseReading(t) : indexKey(t.reading);
          });
          if (pieces.every(Boolean) && readings.some(r => indexKey(r) === pieces.join(""))) supported.add(choice);
        }
      }
      if (supported.size) return [...supported];
    }
    return [];
  }

  function compoundStems(analyzer, lexicon, forms, token, next) {
    const auxiliary = next?.pos === "助動詞" && /^(ます|たい)$/.test(next.basic_form);
    if (!auxiliary && next?.pos !== "動詞") return [];
    const stems = forms.filter(f => f.pos === "動詞" && f.conjugated_form === "連用形" && f.pos_detail_1 === "自立");
    if (!stems.length || auxiliary) return stems;
    const compound = token.surface_form + next.basic_form;
    const ending = lmJapanese.baseReading(next);
    const readings = new Set(exactForms(analyzer, compound).filter(f => f.pos === "動詞").map(f => indexKey(f.reading)));
    for (const r of lexicon?.[compound] || []) readings.add(indexKey(r));
    const attested = ending ? stems.filter(f => readings.has(indexKey(f.reading) + ending)) : [];
    if (attested.length) return attested;
    return stemFollowers.has(next.basic_form) && (token.pos === "動詞" || next.pos_detail_1 === "非自立") ? stems : [];
  }

  function resolveTokenReading(analyzer, dict, lexicon, tokens, index) {
    const token = tokens[index], next = tokens[index + 1];
    if (token.word_type !== "KNOWN" || !/^(名詞|動詞|形容詞)$/.test(token.pos) ||
        token.pos_detail_1 === "固有名詞" || !/\p{Script=Han}/u.test(token.surface_form)) return;
    const forms = exactForms(analyzer, token.surface_form);
    if (forms.length < 2) return;
    const stems = compoundStems(analyzer, lexicon, forms, token, next);
    const compatible = stems.length ? stems : forms.filter(f => f.pos === token.pos &&
      f.pos_detail_1 === token.pos_detail_1 && f.conjugated_form === token.conjugated_form &&
      (token.conjugated_form !== "連用タ接続" || !/^[てたでだ]/.test(next?.surface_form || "") ||
       /五段・[ガナバマ]行/.test(f.conjugated_type) === /五段・[ガナバマ]行/.test(token.conjugated_type)));
    const distinct = list => [...new Map(list.map(f => [f.basic_form + "|" + f.reading, f])).values()];
    let choices = distinct(compatible);
    // An attested expression can also disambiguate nominal uses across IPADIC
    // noun subclasses (生 in 生を受ける). Never borrow name-only readings.
    const commonNoun = !stems.length && token.pos === "名詞";
    const phraseForms = commonNoun ? distinct(forms.filter(f => f.pos === "名詞" &&
      f.pos_detail_1 !== "固有名詞" && f.basic_form === token.basic_form)) : choices;
    const supported = readingsInExpression(lexicon, tokens, index, phraseForms);
    if (supported.length) choices = supported;
    if (choices.length > 1 && dict && choices[0].pos === "動詞" &&
        tokens[index - 1]?.pos === "助詞" && /^[をが]$/.test(tokens[index - 1].surface_form) && tokens[index - 2]?.pos === "名詞") {
      const match = readingForArgument(dict, tokens[index - 2], tokens[index - 1].surface_form, choices);
      if (match) choices = [match];
    }
    const same = f => f.basic_form === token.basic_form && f.reading === token.reading && f.pos === token.pos;
    let choice = token;
    if (choices.length && !choices.some(same) && (supported.length || stems.length)) {
      const costs = analyzer.token_info_dictionary.dictionary;
      choice = choices.reduce((a, b) => costs.getShort(a.word_id + 4) <= costs.getShort(b.word_id + 4) ? a : b);
    } else if (choices.length === 1) {
      if (!same(choices[0])) choice = choices[0];
    }
    const resolved = choice === token ? token : { ...choice, word_position: token.word_position };
    if (commonNoun && supported.length && resolved.pos_detail_1 !== token.pos_detail_1) {
      resolved.pos_detail_1 = "一般";
      resolved.pos_detail_2 = resolved.pos_detail_3 = "*";
    }
    if (choices.length > 1) {
      resolved.otherReadings = [...new Set(choices.map(f => lmJapanese.toHiragana(f.reading)))]
        .filter(reading => reading !== lmJapanese.toHiragana(resolved.reading));
    }
    return resolved;
  }

  // IPADIC often prefers the on-reading of an isolated kanji even when
  // the neighbouring nouns or predicate identify a different sense. Require
  // both a local grammatical cue and a matching non-name dictionary form.
  const nominalContexts = new Map([
    ["館", [
      ["かん", /(?:当|本|別|新|旧|号|図書|美術|映画|博物|資料|科学|記念|公民|会|水族|体育|大使|領事|旅|旅客|中央|文化)$/, /^(?:内|外|長|員|内放送|の開館|の閉館)/],
      ["やかた", /(?:の|我が|わが|この|あの|その|どの|古い|大きな|小さな|立派な|不気味な|怪しい|住む|住んでいる|建つ)$/, /^(?:に|へ|で)(?:住|暮|忍び込|たどり着)/]
    ]],
    ["角", [
      ["つの", /(?:鹿|シカ|牛|ウシ|山羊|ヤギ|サイ|鬼|おに|竜|龍|悪魔|トナカイ|カブトムシ)の$/, /^(?:が|を)(?:生え|生や|伸ば|突き立て)/],
      ["かど", /(?:道|通り|廊下|机|テーブル|部屋|箱|交差点|最初|次|二つ目|一つ目)の$/, /^(?:を|で)(?:右に|左に)?曲が/],
      ["かく", /(?:三角形|四角形|直線|直角|中心)の$/, /^の(?:二等分線|大きさ|度数|和)/]
    ]],
    ["空", [
      ["から", /(?:財布|箱|瓶|びん|ボトル|容器|部屋|グラス|コップ|冷蔵庫|ポケット)(?:が|は|の中は)$/, /^(?:にする|にし[てた]|っぽ|の(?:箱|瓶|ボトル|缶|容器))/],
      ["そら", /(?:青い|広い|暗い|夜の|夏の|冬の|秋の|朝の|夕方の|満天の)$/, /^(?:を(?:見上げ|飛|仰)|が(?:晴れ|青|曇)|に(?:浮か|輝))/]
    ]],
    ["市場", [
      ["いちば", /(?:魚|青果|朝の|町の|築地|豊洲)$/, /^(?:で|へ|に)(?:魚|野菜|買い物|仕入れ)/],
      ["しじょう", /(?:金融|株式|為替|労働|証券|不動産|国内|海外|世界|消費|経済|中国|日本の株式)$/, /^(?:規模|経済|価格|調査|シェア|が拡大)/]
    ]],
    ["金", [
      ["かね", /(?:お|手持ちの|有り|持ち|稼いだ|借りた|貯めた)$/, /^(?:を(?:払|貸|借|返|稼|貯め|使|くれ)|が(?:足り|かか|要る|欲し))/],
      ["きん", /(?:純|黄金の|純度|銀と)$/, /^(?:メダル|価格|の延べ棒|と銀|の指輪)/]
    ]],
    ["方", [
      ["かた", /(?:この|あの|その|どの|こちらの|そこにいる|お客様の)$/, /^(?:は|が)(?:先生|お客様|医師|医者|お医者|社長|いらっしゃ|どなた|誰|ご本人)/],
      ["ほう", /(?:右|左|北|南|西|東|こちら|そちら|あちら|前|後ろ)の$/, /^が(?:いい|良い|早い|好き|大きい|小さい|強い|安い)/]
    ]],
    ["主", [
      ["あるじ", /(?:屋敷|館|城|家|宿|店|邸宅)の$/, null],
      ["ぬし", /(?:持ち|飼い|雇い|送り|落とし|沼の|湖の|池の|噂の|声の)$/, null],
      ["おも", null, /^(?:な|に)/]
    ]]
  ]);

  function nominalReading(tokens, index, analyzer) {
    const token = tokens[index], rules = nominalContexts.get(token.surface_form);
    if (!rules || token.pos !== "名詞" || /^(固有名詞|接尾)$/.test(token.pos_detail_1)) return null;
    const text = span => span.map(t => t.surface_form).join("").replace(/\s+/g, "");
    const before = text(tokens.slice(Math.max(0, index - 7), index));
    const after = text(tokens.slice(index + 1, index + 8));
    const matches = rules.filter(([, left, right]) => left?.test(before) || right?.test(after));
    if (matches.length !== 1) return null;
    const reading = matches[0][0];
    const form = exactForms(analyzer, token.surface_form).find(f => f.pos === "名詞" &&
      !/^(固有名詞|接尾)$/.test(f.pos_detail_1) && indexKey(f.reading) === reading);
    return form ? { ...form, word_position: token.word_position, correctedReading: true } : null;
  }

  function applyContextualReadings(tokens, analyzer, dict, lexicon) {
    for (let index = 0; index < tokens.length; index += 1) {
      const token = tokens[index];
      const after = tokens[index + 1];
      if (token.surface_form !== "後") {
        tokens[index] = nominalReading(tokens, index, analyzer) || resolveTokenReading(analyzer, dict, lexicon, tokens, index) || token;
        continue;
      }
      const before = tokens[index - 1];
      // In a completed action followed by に／で, 「後」 means "afterward"
      // and is read あと. Limit this override to the explicit past auxiliary
      // pattern so other readings such as 後ほど／後ろ remain dictionary-led.
      const followsPastPredicate = before?.pos === "助動詞" && /^(?:た|だ)$/.test(before.basic_form || before.surface_form);
      const followedByPostposition = after?.pos === "助詞" && /^(?:に|で)$/.test(after.surface_form);
      if (followsPastPredicate && followedByPostposition) {
        token.reading = "アト";
        token.basic_reading = "アト";
      }
    }
    return tokens;
  }

  function verifyPredicateReading(token, evidence) {
    const forms = token.pos === "動詞" ? evidence?.verbs : token.pos === "形容詞" ? evidence?.adjectives : null;
    const lemma = token.basic_form;
    if (!forms || !Object.hasOwn(forms, lemma) || !/^[ぁ-ゖー]+$/u.test(forms[lemma])) return token;
    const attested = forms[lemma];
    const original = lmJapanese.baseReading(token);
    if (!original || original === attested) return token;
    // A single reading in one lexicon can still omit a legitimate variant.
    // Require standard kana spelling or independent agreement with the final
    // predicate of a compound. The unchanged prefix must retain its written kana.
    const modernized = original.replace(/[ぢづ]/g, kana => kana === "ぢ" ? "じ" : "ず");
    if (attested !== modernized) {
      const boundary = /([ぁ-ゖァ-ヶー]+)([\p{Script=Han}々].*)$/u.exec(lemma);
      const ending = boundary && forms[boundary[2]];
      if (!ending || !attested.endsWith(ending)) return token;
      const prefix = attested.slice(0, -ending.length);
      if (!prefix.endsWith(lmJapanese.toHiragana(boundary[1])) || !original.startsWith(prefix)) return token;
    }
    const reading = lmJapanese.inflectedReading(token, attested);
    if (!reading) return token;
    return { ...token, reading, basic_reading: attested, otherReadings: [], correctedReading: true };
  }

  async function analyze(text, ruby, to) {
    let tokens = await analyzePlain(text);
    if (ruby?.length) tokens = lmJapanese.withRuby(tokens, text, ruby);
    const locale = chineseLocale(to);
    if (!locale || !tokens.length) return tokens;
    const local = await chineseFile(locale);
    if (!local) return tokens;
    return attachExpressions(tokens, text, local, locale);
  }

  async function analyzePlain(text) {
    if (typeof text !== "string" || text.length > 12000) throw new Error("invalid_japanese_text");
    if (!text) return [];
    if (sentences.has(text)) return sentences.get(text);
    const pending = (async () => {
      const [analyzer, dict, lexicon, evidence] = await Promise.all([
        tokenizer(), dictionary().catch(() => null), compounds().catch(() => null), predicateReadings()
      ]);
      const raw = applyContextualReadings(analyzer.tokenize(text), analyzer, dict, lexicon)
        .map(token => verifyPredicateReading(token, evidence));
      for (const token of raw) {
        const lemma = token.basic_form;
        // Preserve the contextual reading of dictionary forms such as 生/なま.
        if (!lemma || lemma === "*" || lemma === token.surface_form) continue;
        const inferredReading = lmJapanese.baseReading(token);
        if (inferredReading) { token.basic_reading = inferredReading; continue; }
        if (!baseReadings.has(lemma)) {
          const base = analyzer.tokenize(lemma);
          const reading = base.map((part) => part.surface_form).join("") === lemma && base.every((part) => part.reading)
            ? base.map((part) => part.reading).join("") : "";
          put(baseReadings, lemma, reading, 3000);
        }
        token.basic_reading = baseReadings.get(lemma);
      }
      return joinCompounds(lmJapanese.analyzeTokens(raw, text), lexicon).map((token) => ({
        ...token,
        common: dict ? lexicalEntries(dict, token).entries.length > 0 : null
      }));
    })();
    put(sentences, text, pending, 400);
    try { return await pending; } catch (error) { sentences.delete(text); throw error; }
  }

  function matchingEntries(dict, word, reading) {
    const key = indexKey(word);
    const wantedReading = indexKey(reading);
    return (dict.index.get(key) || []).map((entry) => {
      const writtenForms = entry.k.filter((form) => indexKey(form) === key);
      const written = writtenForms.length > 0;
      const allowed = entry.r.filter((item) => (!wantedReading || indexKey(item.t) === wantedReading) &&
        (written ? item.a.includes("*") || writtenForms.some((form) => item.a.includes(form)) : indexKey(item.t) === key));
      if (!allowed.length) return null;
      const possibleForms = written ? writtenForms : entry.k;
      // This index must refer to JMdict's original sense, even after reading
      // restrictions, part-of-speech sorting and suru filtering below.
      const senses = [];
      entry.s.forEach((sense, sourceIndex) => {
        const valid = allowed.some((item) => {
          if (!sense.r.includes("*") && !sense.r.includes(item.t)) return false;
          if (!possibleForms.length) return sense.k.includes("*");
          return possibleForms.some((form) => (sense.k.includes("*") || sense.k.includes(form)) && (item.a.includes("*") || item.a.includes(form)));
        });
        if (valid) senses.push({ ...sense, sourceIndex });
      });
      return senses.length ? { ...entry, r: allowed, s: senses } : null;
    }).filter(Boolean);
  }

  function lexicalEntries(dict, analysis) {
    const direct = matchingEntries(dict, analysis.lemma, analysis.baseReading);
    if (direct.length) return { entries: prioritizePartsOfSpeech(direct, analysis), headword: analysis.lemma };
    const [noun, verb] = analysis.parts || [];
    // JMdict stores many suru predicates under the noun's vs sense. This is a
    // dictionary relation supported by the morphological parts, not a suffix
    // rule applied to arbitrary strings ending in する.
    if (noun?.pos === "名詞" && noun.posDetail?.[0] === "サ変接続" && verb?.pos === "動詞" && verb.lemma === "する" && analysis.lemma === noun.lemma + "する") {
      const entries = matchingEntries(dict, noun.lemma, noun.baseReading).map((entry) => ({
        ...entry, s: entry.s.filter((sense) => sense.p.some((tag) => /^vs(?:-|$)/.test(tag)))
      })).filter((entry) => entry.s.length);
      return { entries, headword: noun.lemma };
    }
    return { entries: [], headword: analysis.lemma };
  }

  function prioritizePartsOfSpeech(entries, analysis) {
    const wanted = analysis.pos === "形容詞" ? /^adj-i(?:x|$)/ : analysis.pos === "動詞" ? /^v/ :
      analysis.pos === "名詞" && analysis.posDetail?.[0] === "形容動詞語幹" ? /^adj-na$/ :
      analysis.pos === "名詞" ? /^(n(?:-|$)|pn$|num$)/ : analysis.pos === "副詞" ? /^adv/ :
      analysis.pos === "助詞" ? /^prt$/ : analysis.pos === "助動詞" ? /^aux/ : null;
    if (!wanted) return entries;
    const score = (sense) => Number(sense.p.some((tag) => wanted.test(tag)));
    // Morphology can prioritize homographs, but it cannot prove a single
    // meaning. Keep remaining dictionary alternatives visible after the match.
    return entries.map((entry) => ({ ...entry, s: [...entry.s].sort((left, right) => score(right) - score(left)) }))
      .sort((left, right) => score(right.s[0]) - score(left.s[0]));
  }

  function audioChoices(unit, analyzer, evidence) {
    const head = unit.parts?.[0];
    if (!head || unit.compound || unit.lemma !== head.lemma || !unit.reading?.startsWith(head.reading) ||
        !/\p{Script=Han}/u.test(head.surface)) return [unit];
    const choices = [unit];
    for (const form of exactForms(analyzer, head.surface)) {
      if (form.pos !== head.pos || form.basic_form !== head.lemma || form.conjugated_form !== (head.form || "*")) continue;
      if (form.pos_detail_1 === "固有名詞" && head.posDetail?.[0] !== "固有名詞") continue;
      const verified = verifyPredicateReading(form, evidence);
      const reading = lmJapanese.toHiragana(verified.reading);
      const baseReading = lmJapanese.baseReading(verified);
      if (!reading || !baseReading) continue;
      const whole = reading + unit.reading.slice(head.reading.length);
      if (choices.some(c => c.reading === whole)) continue;
      const changed = { ...unit, reading: whole, baseReading, audioReading: true,
        entryId: "", parts: [{ ...head, reading, baseReading }, ...unit.parts.slice(1)] };
      changed.termKey = lmJapanese.termKey(changed);
      choices.push(changed);
    }
    return choices;
  }

  async function chooseAudioReading(unit, reading) {
    const [analyzer, evidence] = await Promise.all([tokenizer(), predicateReadings()]);
    return audioChoices(unit, analyzer, evidence).find(choice => choice.reading === reading) || unit;
  }

  const spokenKana = value => lmJapanese.toHiragana(value).replace(/[^ぁ-ゖー]/g, "").replace(/を/g, "お")
    .replace(/([おこごそぞとどのほぼぽもよろょ])う/g, "$1ー").replace(/([えけげせぜてでねへべぺめれ])い/g, "$1ー");

  async function audioReadings(text, heard) {
    if (typeof heard !== "string" || heard.length > 500 || typeof text !== "string" || text.length > 500) return null;
    if (/[^ぁ-ゖァ-ヶー\s]/u.test(heard)) return null;
    const kana = spokenKana(heard);
    if (kana.length < 3) return null;
    const [units, analyzer, evidence] = await Promise.all([analyze(text), tokenizer(), predicateReadings()]);
    // Accept a unique full-sentence path through dictionary pronunciations.
    // Unknown words, partial matches and ambiguous boundaries yield no change.
    let paths = new Map([[0, []]]);
    for (const unit of units) {
      const next = new Map();
      for (const candidate of audioChoices(unit, analyzer, evidence)) {
        let sound = candidate.reading || candidate.surface;
        if (candidate.pos === "助詞") sound = ({ "は":"わ", "へ":"え", "を":"お" })[candidate.surface] || sound;
        if (candidate.isWordLike && !/^[ぁ-ゖァ-ヶー]+$/u.test(sound)) return null;
        sound = spokenKana(sound);
        for (const [at, path] of paths) {
          if (!kana.startsWith(sound, at)) continue;
          const end = at + sound.length;
          next.set(end, next.has(end) || !path ? null : [...path, candidate]);
        }
      }
      paths = next;
      if (!paths.size) return null;
    }
    const tokens = paths.get(kana.length);
    return tokens?.some(t => t.audioReading) ? tokens : null;
  }

  async function resolveAnalysis(surface, context, hint) {
    const hintPhrase = hint && hint.isPhrase === true;
    const contextTokens = context && context.length <= 12000 ? await analyze(context, hint?.ruby) : [];
    if (Number.isInteger(hint?.partIndex) && typeof hint.groupSurface === "string") {
      let group = contextTokens.find(token => token.start === hint.groupStart && token.surface === hint.groupSurface);
      if (!group) group = (await analyze(hint.groupSurface)).find(token => token.surface === hint.groupSurface);
      if (group && hint.groupAudioReading) group = await chooseAudioReading(group, hint.groupAudioReading);
      const part = group?.parts?.[hint.partIndex];
      if (part && part.surface === surface) {
        return { ...part, text: surface, isWordLike: true, parts: [part], candidates: [],
          grammar: /^(助詞|助動詞)$/.test(part.pos), conjugation: { type: part.type, form: part.form, labels: [] } };
      }
    }
    const matches = contextTokens.filter((token) => token.isWordLike && token.surface === surface);
    let analysis = matches.find((token) => Number.isInteger(hint && hint.start) && token.start === hint.start);
    if (!analysis && hint && hint.baseReading) analysis = matches.find((token) => token.baseReading === hint.baseReading);
    if (!analysis && matches.length === 1) analysis = matches[0];
    if (analysis && hint?.audioReading) analysis = await chooseAudioReading(analysis, hint.reading);
    const units = analysis ? [analysis] : await analyze(surface);
    if (!hintPhrase && units.length === 1 && units[0].isWordLike) return { ...units[0] };
    // A range lookup keeps the whole phrase. A partial word is never assigned a
    // neighbouring word's dictionary form or reading.
    return {
      surface, text: surface, lemma: surface, reading: "", baseReading: "", pos: "短语 / 选区",
      isPhrase: true, isWordLike: true, conjugation: { labels: [], ambiguous: false },
      parts: units, candidates: [], grammar: false,
      termKey: lmJapanese.termKey(surface)
    };
  }

  const bounded = (promise, fallback, delay = 7000) => new Promise((resolve) => {
    const timer = setTimeout(() => resolve(fallback), delay);
    Promise.resolve(promise).then((value) => { clearTimeout(timer); resolve(value); }, () => { clearTimeout(timer); resolve(fallback); });
  });

  function grammarNotes(analysis) {
    const notes = [];
    if (analysis.nounSuffix === "用") notes.push("接尾词「用（よう）」表示用途，如「交換用」指用来更换的。");
    if (analysis.nounSuffix === "先") notes.push("接尾词「先（さき）」可指动作涉及的对象或去处，如「売り先」指卖给谁。");
    if (analysis.pos === "助詞") {
      const particles = {
        "から": "から：可表示起点（从……）、来源，也可接在句子后说明原因（因为……）。名词＋から不应和前面的名词当作一个词。",
        "まで": "まで：表示时间、地点或范围的终点，常译为“到……为止”。",
        "を": "を：通常标记动作的对象，也可表示经过、离开的地点；读作「お」。",
        "に": "に：可标记时间、到达点、对象、存在地点或变化结果，需看前后谓语。",
        "で": "で：可表示动作发生地点、工具、方式、材料或原因。",
        "は": "は：提示话题或对比，作为助词读作「わ」。",
        "が": "が：可标记主语，也可连接句子表示转折或铺垫。",
        "の": "の：可连接名词表示所属、修饰，也可把前面的动作或句子名词化。",
        "と": "と：可表示并列、共同参与者、引用内容；接句子时也可表示条件。"
      };
      if (particles[analysis.lemma]) notes.push(particles[analysis.lemma]);
    }
    const surface = analysis.surface;
    if (/(?:て|で)(?:いき|行き|いく|行く|いっ|行っ)/.test(surface)) notes.push("～ていく：表示动作向前推进、离开当前地点，或变化从现在持续下去；具体解释取决于原句。見る＋ていく在讲解中常表示“接下来看看／逐步来看”。");
    if (/(?:て|で)(?:き|来|くる)/.test(surface)) notes.push("～てくる：表示朝当前地点移动，或变化持续到现在；不能只按独立动词“来”翻译。");
    if (analysis.conjugation?.labels?.includes("礼貌体")) notes.push("ます／です是礼貌表达；查词和复习使用辞书形，字幕保留实际活用。");
    return notes;
  }

  // Short combinations classified under a verb rather than a separate entry.
  const studyExpressions = {
    "薬を飲む": ["服药；吃药", "服藥；吃藥"],
    "薬をのむ": ["服药；吃药", "服藥；吃藥"],
    "水を飲む": ["喝水", "喝水"],
    "休暇を取る": ["休假", "休假"],
    "休みを取る": ["请假；休息", "請假；休息"],
    "休暇をとる": ["休假", "休假"]
  };

  function expressionAt(tokens, at, context, local, locale) {
    const analysis = tokens[at];
    if (!analysis || !/^(動詞|形容詞)$/.test(analysis.pos)) return null;
    let best = null;
    for (let i = at - 1; i >= 0 && i >= at - 6; i--) {
      if (/^\s+$/.test(tokens[i].surface)) continue;
      if (tokens[i].pos === "記号" || !tokens[i].isWordLike) break;
      const form = context.slice(tokens[i].start, analysis.start).replace(/\s/g, "") + analysis.lemma;
      const custom = studyExpressions[form]?.[locale === "zh-TW" ? 1 : 0];
      const text = custom || local.phrases[form];
      if (text) best = { form, text, custom: Boolean(custom), first: i };
    }
    return best;
  }

  function attachExpressions(tokens, context, local, locale) {
    const result = tokens.slice();
    for (let end = 1; end < tokens.length; end++) {
      const match = expressionAt(tokens, end, context, local, locale);
      if (!match) continue;
      const { form, text } = match;
      for (let i = match.first; i <= end; i++) {
        if (!tokens[i].isWordLike || (result[i].expressionHint?.form.length || 0) >= form.length) continue;
        result[i] = { ...tokens[i], expressionHint: { form, text, locale, head: i === end } };
      }
    }
    return result;
  }

  async function findExpression(analysis, context, local, locale) {
    if (!local || !context || context.length > 12000 || !analysis.start ||
        !/^(動詞|形容詞)$/.test(analysis.pos) || !context.startsWith(analysis.surface, analysis.start)) return null;
    const tokens = await analyze(context, analysis.ruby);
    const at = tokens.findIndex(t => t.start === analysis.start && t.surface === analysis.surface);
    return expressionAt(tokens, at, context, local, locale);
  }

  async function lookup(word, to, context, hint, staged = false, brief = false) {
    const surface = normalized(word).trim();
    if (!surface || surface.length > 500) throw new Error("invalid_word");
    context = String(context || "");
    const locale = chineseLocale(to);
    const [analysis, local] = await Promise.all([
      resolveAnalysis(surface, context, hint),
      locale ? chineseFile(locale) : null
    ]);
    const lexicalKey = JSON.stringify([analysis.lemma, analysis.baseReading, analysis.pos, analysis.posDetail]);
    const remembered = lexicalResults.get(lexicalKey);
    let dict = remembered?.dictionary || await dictionary().catch(() => null);
    let lexical = remembered?.lexical || (dict ? lexicalEntries(dict, analysis) : { entries: [], headword: analysis.lemma });
    const completeCommon = local && lexical.entries.length && lexical.headword === analysis.lemma &&
      !local.extra.has(indexKey(analysis.lemma));
    if (!remembered && !completeCommon) {
      // Commonness is a learning hint, not a filter on the meanings of a word.
      const [noun, verb] = analysis.parts || [];
      const extendedKey = noun?.pos === "名詞" && noun.posDetail?.[0] === "サ変接続" && verb?.lemma === "する" && analysis.lemma === noun.lemma + "する"
        ? noun.lemma : analysis.lemma;
      const extended = await extendedDictionary(extendedKey).catch(() => null);
      if (extended) {
        const complete = lexicalEntries(extended, analysis);
        if (complete.entries.length) { dict = extended; lexical = complete; }
      }
      // Retain only matched records, never an entire shard index. Returning to
      // a word after visiting other shards no longer decompresses it again.
      if (extended && dict && lexical.entries.length) put(lexicalResults, lexicalKey,
        { lexical, dictionary: { tags: dict.tags, date: dict.date } }, 300);
    }
    const records = lexical.entries;

    if (records.length === 1) analysis.entryId = String(records[0].id);
    if (!analysis.baseReading && records.length === 1 && records[0].r.length === 1) {
      analysis.baseReading = lmJapanese.toHiragana(records[0].r[0].t) + (lexical.headword !== analysis.lemma ? "する" : "");
    }
    analysis.termKey = lmJapanese.termKey(analysis);
    analysis.grammarNotes = grammarNotes(analysis);
    const [localized, expression, pronunciation] = await Promise.all([
      locale ? chineseRows(brief ? records.slice(0, 1) : records, locale, local) : null,
      locale && !brief ? findExpression(analysis, context, local, locale) : null,
      pronunciationFor(analysis, records)
    ]);
    if (brief) {
      const record = records[0], sense = record?.s[0];
      const translation = locale && record ? chineseGloss(localized.get(record.id)?.[sense.sourceIndex])
        : /^en(?:-|$)/i.test(to) ? sense?.g.join("; ") : "";
      // Return the local reading immediately. The card can request missing
      // translations independently and share that request with a click.
      const directWord = translation ? "" : surface;
      const { lemma, baseReading, reading, pos, entryId, conjugation } = analysis;
      return { word: surface, translation, directWord, phonetic: baseReading || reading, pronunciation,
        summaryLabel: directWord ? "原词直译" : "", japanese: { surface, lemma, baseReading, reading, pos, entryId, conjugation } };
    }
    const entries = records.flatMap((record) => record.s.map((sense) => {
      const row = localized?.get(record.id)?.[sense.sourceIndex];
      return {
        pos: sense.p.map((tag) => dict.tags[tag] || tag).join(" / "),
        posLabel: [...new Set(sense.p.map((tag) => /^v/.test(tag) ? (tag === "vi" ? "自动词" : tag === "vt" ? "他动词" : "动词") :
          /^adj/.test(tag) ? "形容词" : /^n(?:-|$)/.test(tag) ? "名词" : tag === "adv" ? "副词" : tag === "prt" ? "助词" : tag === "exp" ? "固定表达" : dict.tags[tag] || tag))].join(" / "),
        entryId: record.id,
        senseId: `${record.id}:${sense.sourceIndex}`,
        reading: record.r.map((reading) => lmJapanese.toHiragana(reading.t)).join(" / "),
        items: [{ definition: sense.g.join("; "), gloss: chineseGloss(row),
          usage: (Array.isArray(row) && row[1]) || (sense.i || []).join("; "), example: "", synonyms: [] }]
      };
    }));
    const english = /^en(?:-|$)/i.test(to);
    if (!locale && entries.length) {
      const definitions = entries.map((entry) => entry.items[0].definition);
      const glosses = english ? definitions : staged ? definitions.map((definition) =>
        typeof cacheGet === "function" ? cacheGet(`t:en:${to}:${definition.replace(/\s+/g, " ").trim()}`)?.text || "" : "") :
        await bounded(translateLines(definitions.slice(0, 6), "en", to), []);
      entries.forEach((entry, index) => { entry.items[0].gloss = glosses[index] || ""; });
    }
    const first = entries[0]?.items[0];
    const customPhrase = locale && Object.hasOwn(studyExpressions, surface)
      ? studyExpressions[surface][locale === "zh-TW" ? 1 : 0] : "";
    const dictionaryTranslation = expression?.text || customPhrase || first?.gloss || (!locale && first?.definition) || "";
    // A direct translation belongs to the original Japanese word, never to a
    // particular English definition. Keep unaligned senses in their source form.
    const directWord = locale && staged && !dictionaryTranslation ? analysis.surface : "";
    const translated = dictionaryTranslation || directWord ? "" :
      (await bounded(translateText(analysis.surface, "ja", to), { text: "" })).text;
    let translationSource = translated || directWord ? "在线翻译" : "";
    let summaryLabel = "";
    if (locale) {
      if (expression || customPhrase || first?.gloss) {
        const attribution = "Tomoshi (Y1Z) 中文释义 · CC BY-SA 4.0";
        translationSource = expression?.custom || customPhrase
          ? (entries.some(entry => entry.items[0].gloss) ? `语伴日语搭配 / ${attribution}` : "语伴日语搭配")
          : attribution;
        summaryLabel = expression ? `本句搭配 · ${expression.form}` : entries.length > 1 ? "中文首义 · 更多含义见下方" : "中文释义";
      } else if (translated || directWord) summaryLabel = "日语原词直译";
    } else if (first) {
      translationSource = english || !staged && !first.gloss ? "词典原始英文释义" : "词典释义的机器翻译";
    }
    return {
      word: surface, translation: dictionaryTranslation || translated || "", phonetic: analysis.baseReading || analysis.reading,
      translationSource, summaryLabel, expression: expression?.form || "", directWord,
      senses: [], entries, japanese: analysis, pronunciation, context,
      dictionarySource: dict ? "JMdict / EDRDG" : "", dictionaryUrl: "https://www.edrdg.org/jmdict/j_jmdict.html",
      dictionaryDate: dict ? dict.date : "", dictionaryAvailable: Boolean(dict),
      dictionaryHeadword: lexical.headword,
      dictionaryMatched: records.length > 0, dictionaryAlternatives: 0,
      lookupNotice: customPhrase || expression ? "" : directWord ? "此词暂无匹配的中文释义，原词直译仅供参考。" :
        !dict ? (translated ? "本地词典暂时无法载入；目前仅显示在线译文，可刷新页面后重试。" : "本地词典暂时无法载入，在线翻译也未返回结果，请刷新页面后重试。") : records.length ?
        (lexical.headword !== analysis.lemma ? `「${analysis.lemma}」参考「${lexical.headword}」的する用法。` : "") + "可对照原句译文，选择适合本句的义项收藏。" :
        analysis.nounSuffix ? "词典未单列这个复合词。可点选组成部分，或展开「词形与语法」查看接尾词的用法。" :
        translated ? "未找到匹配词条；当前仅有机器译文，不代表它是正确的日语词。自动字幕可能识别错字或漏词，请结合整句核对，必要时校正原文。" : "未找到匹配词条，在线翻译暂不可用。请核对原字幕是否识别有误，也可划选完整词组查询。"
    };
  }

  globalThis.lmJapaneseService = { analyze, lookup, matchingEntries, audioReadings, recordingUrl, previewChinese };
})();
