// Small, page-local lookup cache. Context and morphology are part of identity;
// a different sentence must never inherit the previous sentence's analysis.
function lmCreateDictSession(send) {
  const values = new Map(), pending = new Map();
  // A short gloss has no sentence-dependent data. Full English entries also
  // get their context in the view, while Japanese analyses depend on the line.
  const standalone = q => !q.isPhrase && !q.japanese?.isPhrase && q.japanese?.partIndex == null;
  function keyOf(q) {
    const base = [q.word, q.from, q.to];
    if (standalone(q) && /^en(?:-|$)/i.test(q.from) && q.staged) return JSON.stringify([...base, q.brief ? "mini" : "lexical"]);
    const ja = q.japanese;
    if (q.brief && standalone(q) && ja?.lemma && ja.baseReading) {
      return JSON.stringify([...base, "mini", ja.lemma, ja.baseReading, ja.reading, ja.pos, ja.entryId, ja.officialReading, ja.audioReading]);
    }
    return JSON.stringify([...base, q.context || "", !!q.isPhrase, ja || null, !!q.brief]);
  }
  const clone = (value) => JSON.parse(JSON.stringify(value));
  function forLine(response, query) {
    const copy = clone(response);
    if (copy?.result) {
      copy.result.context = query.context || "";
      if (query.brief && query.japanese?.lemma && copy.result.japanese) {
        const entryId = copy.result.japanese.entryId;
        copy.result.japanese = { ...query.japanese, ...(entryId ? { entryId } : {}) };
      }
    }
    return copy;
  }
  function cached(key) {
    const item = values.get(key);
    if (!item) return null;
    if (Date.now() - item.at > 300000) { values.delete(key); return null; }
    return item;
  }
  function peek(query) {
    const key = keyOf(query), item = cached(key);
    if (!item && query.brief) {
      const full = cached(keyOf({ ...query, brief: false }))?.response?.result;
      if (full?.translation || full?.directWord) {
        const { word, directWord, japanese, pronunciation, phonetic, phoneticUs, phoneticUk, audioUs, audioUk } = full;
        let translation = full.translation;
        // Full English cards translate definitions after they enter the
        // session cache. Reuse the finished gloss when returning on hover.
        if (/^en(?:-|$)/i.test(query.from)) {
          const first = full.entries?.[0]?.items?.[0];
          if (first?.definition && typeof lmWordCard !== "undefined") {
            translation = lmWordCard.cachedEnglishGloss?.(query.to, first.definition) || first.gloss || preview(query) || translation;
          }
        }
        return forLine({ ok: true, result: { word, translation, directWord, japanese, pronunciation, phonetic, phoneticUs, phoneticUk, audioUs, audioUk } }, query);
      }
      const gloss = /^en(?:-|$)/i.test(query.from) && preview(query);
      if (gloss) return { ok: true, result: { word: query.word, translation: gloss } };
    }
    if (!item) return null;
    values.delete(key); values.set(key, item);
    return forLine(item.response, query);
  }
  async function lookup(query) {
    const cached = peek(query);
    if (cached) return cached;
    const key = keyOf(query);
    if (!pending.has(key)) {
      const work = Promise.resolve(send("LM_LOOKUP", query)).then((response) => {
        if (response?.ok && response.result && (response.result.entries?.length || response.result.translation || response.result.directWord)) {
          const { context, ...base } = response.result;
          values.set(key, { response: { ...response, result: base }, at: Date.now() });
          if (values.size > 80) values.delete(values.keys().next().value);
        }
        return response;
      }).finally(() => pending.delete(key));
      pending.set(key, work);
    }
    return forLine(await pending.get(key), query);
  }
  // A preview only knows the form and reading sent to LM_WORD_PREVIEW.
  // Share it between sentences, but never reuse a full contextual card this way.
  const previews = new Map();
  const form = q => q.japanese?.lemma || q.word;
  const reading = q => q.japanese?.baseReading || "";
  const previewKey = q => JSON.stringify([q.from, q.to, form(q), reading(q)]);
  function previewEntry(key) {
    const item = previews.get(key);
    if (!item) return null;
    if (Date.now() >= item.expires) { previews.delete(key); return null; }
    return item;
  }
  function preview(query) {
    if (query.isPhrase || query.japanese?.isPhrase) return "";
    return previewEntry(previewKey(query))?.gloss || "";
  }
  function hoverDelay(query) {
    const key = keyOf(query);
    if (cached(key) || cached(keyOf({ ...query, brief: true }))) return 0;
    // A preview isn't a finished card. Ignore fly-bys before painting it,
    // then start the full lookup without a second hover timer.
    return pending.has(key) || preview(query) ? 100 : 200;
  }

  let warming = false, nextWindow = null, warmTimer, lastWindowKey;
  async function drainWindow() {
    if (warming) return;
    warming = true;
    try {
      while (nextWindow) {
        const { lines, makeQuery, current, windowKey, retry } = nextWindow;
        nextWindow = null;
        if (!current()) continue;
        const queries = new Map();
        const analyzing = [];
        for (const line of lines()) {
          if (!line) continue;
          if (line.dataset?.japaneseState === "pending") { analyzing.push(line); continue; }
          let count = 0;
          for (const el of line.querySelectorAll(".lm-word")) {
            if (el.dataset.grammar === "true" || !/\p{L}/u.test(el.dataset.word)) continue;
            const query = makeQuery(el);
            const key = previewKey(query);
            if (query.from === query.to || queries.has(key) || previewEntry(key) || form(query).length > 500) continue;
            const fullKey = keyOf(query);
            const briefKey = keyOf({ ...query, brief: true });
            if (cached(fullKey) || pending.has(fullKey) || cached(briefKey) || pending.has(briefKey)) continue;
            queries.set(key, query);
            if (++count === 3 || queries.size === 6) break;
          }
          if (queries.size >= 6) break;
        }
        // Cold startup can leave only temporary Japanese segmentation at
        // first. Give the actual dictionary forms one bounded second chance.
        if (analyzing.length && !retry && lastWindowKey === windowKey) {
          warmTimer = setTimeout(() => {
            if (lastWindowKey !== windowKey || !current()) return;
            nextWindow = { windowKey, lines: () => analyzing.filter(line => line.isConnected !== false), makeQuery, current, retry: true };
            drainWindow().catch(() => {});
          }, 500);
        }
        const batch = [...queries.values()];
        if (!batch.length) continue;
        const { from, to } = batch[0];
        let response;
        try {
          response = await send("LM_WORD_PREVIEW", {
            lines: batch.map(form), from, to,
            ...(/^ja(?:-|$)/i.test(from) ? { readings: batch.map(reading) } : {})
          });
        } catch (_) { continue; }
        if (!response?.ok || !current()) continue;
        batch.forEach((query, index) => {
          const gloss = response.glosses?.[index] || "";
          previews.set(previewKey(query), { gloss, expires: Date.now() + (gloss ? 300000 : 30000) });
          if (previews.size > 120) previews.delete(previews.keys().next().value);
        });
      }
    } finally { warming = false; }
  }

  function preload(windowKey, lines, makeQuery, current) {
    if (!current() || lastWindowKey === windowKey) return;
    lastWindowKey = windowKey;
    clearTimeout(warmTimer);
    nextWindow = null;
    warmTimer = setTimeout(() => {
      nextWindow = { windowKey, lines, makeQuery, current };
      drainWindow().catch(() => {});
    }, 350);
  }
  return { peek, preview, lookup, preload, hoverDelay };
}

// Link words without wrapping them in extra elements. Weak keys release each
// line's associations when the player recycles its DOM. Match whole words
// across whitespace only, longest expression first.
var lmSubtitlePhrases = (() => {
  const hints = new WeakMap();
  const expressions = new Map([
    ["look forward to","期待"], ["take care of","照顾；处理","照顧；處理"],
    ["get rid of","摆脱；除掉","擺脫；除掉"], ["pay attention to","注意；留心"],
    ["take part in","参加","參加"], ["make sure","确认；确保","確認；確保"],
    ["make sense","有道理；讲得通","有道理；講得通"], ["take place","发生；举行","發生；舉行"],
    ["make up for","弥补","彌補"], ["make use of","利用"], ["take advantage of","利用；占便宜","利用；佔便宜"],
    ["keep track of","跟踪；记录","追蹤；記錄"], ["lose track of","忘记；跟丢","忘記；跟丟"],
    ["come up with","想出；提出"], ["come across","偶遇；偶然发现","偶遇；偶然發現"],
    ["run out of","用完；耗尽","用完；耗盡"], ["put up with","忍受"], ["catch up with","赶上","趕上"],
    ["keep up with","跟上"], ["get along with","与…相处","與…相處"], ["get used to","习惯于","習慣於"],
    ["be used to","习惯于；被用来","習慣於；被用來"], ["be supposed to","应该；按理说","應該；按理說"],
    ["be about to","即将","即將"], ["be able to","能够","能夠"], ["be afraid of","害怕"],
    ["deal with","处理；应对","處理；應對"], ["depend on","取决于；依赖","取決於；依賴"],
    ["turn out","结果是；原来是","結果是；原來是"], ["turn down","拒绝；调低","拒絕；調低"],
    ["turn on","打开；启动","打開；啟動"], ["turn off","关掉","關掉"],
    ["look up","查阅；抬头看","查閱；抬頭看"], ["look after","照顾","照顧"],
    ["look for","寻找","尋找"], ["look into","调查；查看","調查；查看"],
    ["look out","当心；向外看","當心；向外看"], ["take off","起飞；脱下","起飛；脫下"],
    ["take over","接管；接替"], ["take out","拿出；带出去","拿出；帶出去"],
    ["give up","放弃","放棄"], ["pick up","捡起；接人；学会","撿起；接人；學會"],
    ["get up","起床；站起来","起床；站起來"], ["get back","回来；取回","回來；取回"],
    ["give back","归还","歸還"], ["go on","继续；发生","繼續；發生"],
    ["end up","最终；到头来","最終；到頭來"], ["grow up","长大","長大"],
    ["show up","出现；露面","出現；露面"], ["break down","出故障；崩溃；分解","出故障；崩潰；分解"],
    ["point out","指出"], ["bring up","提出；养育","提出；養育"], ["work out","锻炼；解决；有结果","鍛鍊；解決；有結果"],
    ["find out","查明；发现","查明；發現"], ["figure out","弄明白；想出"],
    ["hang out","一起消磨时间","一起消磨時間"], ["set up","建立；安排"], ["put off","推迟","推遲"],
    ["as soon as","一…就…"], ["as long as","只要；和…一样长","只要；和…一樣長"],
    ["as well as","以及；和…一样好","以及；和…一樣好"], ["as a result","因此；结果","因此；結果"],
    ["as a matter of fact","事实上","事實上"], ["in fact","事实上","事實上"],
    ["in order to","为了","為了"], ["in front of","在…前面"], ["in spite of","尽管","儘管"],
    ["instead of","代替；而非"], ["according to","根据","根據"], ["because of","因为；由于","因為；由於"],
    ["at least","至少"], ["at first","起初"], ["at the same time","同时","同時"],
    ["all of a sudden","突然"], ["by the way","顺便说一下","順便說一下"],
    ["on the other hand","另一方面"], ["for example","例如"], ["no matter","无论","無論"],
    ["a lot of","很多"], ["a little bit","一点点","一點點"], ["of course","当然","當然"]
  ].map(([key, cn, tw]) => [key, [cn, tw || cn]]));
  const verbs = new Map();
  for (const forms of [
    "be am is are was were been being", "take takes took taken taking", "get gets got gotten getting",
    "come comes came coming", "make makes made making", "find finds found finding", "pay pays paid paying",
    "keep keeps kept keeping", "lose loses lost losing", "run runs ran running", "put puts putting",
    "catch catches caught catching", "deal deals dealt dealing", "give gives gave given giving",
    "go goes went gone going", "grow grows grew grown growing", "break breaks broke broken breaking",
    "bring brings brought bringing", "figure figures figured figuring", "hang hangs hung hanging",
    "set sets setting", "show shows showed shown showing",
    ...["look","turn","pick","end","point","work","depend"].map(v => v + " " + v + "s " + v + "ed " + v + "ing")
  ]) {
    const [base, ...others] = forms.split(" ");
    for (const word of others) verbs.set(word, base);
  }
  function link(target, lang) {
    if (!/^en(?:-|$)/i.test(lang)) return;
    const words = Array.from(target.querySelectorAll(".lm-word"));
    const surface = words.map(w => w.dataset.word.toLowerCase());
    for (let start = 0; start < words.length; start++) {
      const first = surface[start], base = verbs.get(first) || first;
      let key = base, best;
      for (let end = start + 1; end < Math.min(start + 5, words.length); end++) {
        const gap = words[end - 1].nextSibling;
        if (gap?.nodeType !== 3 || !/^\s+$/.test(gap.textContent) || gap.nextSibling !== words[end]) break;
        key += " " + surface[end];
        if (expressions.has(key)) best = { form: key, end };
      }
      if (!best) continue;
      for (let i = start; i <= best.end; i++) {
        const old = hints.get(words[i]);
        if (!old || old.length < best.end - start + 1) hints.set(words[i], { form: best.form, length: best.end - start + 1 });
      }
    }
  }
  function get(element, query) {
    const tw = /^zh-(?:TW|HK|MO|Hant)(?:-|$)/i.test(query.to);
    const chinese = /^zh(?:-|$)/i.test(query.to);
    const ja = query.japanese?.expressionHint;
    if (ja) return chinese && ja.locale === (tw ? "zh-TW" : "zh-CN") ? ja : null;
    const hint = hints.get(element);
    if (!hint) return null;
    return { form: hint.form, text: chinese ? expressions.get(hint.form)[Number(tw)] : "" };
  }
  return { link, get };
})();

// Choose a side before the loading placeholder is painted. Keep the edge next
// to the word fixed as definitions grow, so the card never flips across a line.
function lmPlaceDictionary(card, anchor, viewport, reset = false) {
  if (!card || !anchor) return;
  const word = anchor.getBoundingClientRect();
  const gap = 6, margin = 8;
  const below = Math.max(0, viewport.height - word.bottom - gap - margin);
  const above = Math.max(0, word.top - gap - margin);
  const preferred = Math.min(560, viewport.height * .72);
  if (reset || card.dataset.anchorSide === undefined) card.dataset.anchorSide = below >= preferred || below >= above ? "below" : "above";
  let side = card.dataset.anchorSide;
  // If the page layout moved the anchor to an edge, recover usable space.
  if ((side === "below" ? below : above) < 100 && (side === "below" ? above : below) > 160) side = card.dataset.anchorSide = side === "below" ? "above" : "below";
  const available = side === "below" ? below : above;
  card.style.maxHeight = `${Math.max(0, Math.min(preferred, available))}px`;
  const width = card.getBoundingClientRect().width || Math.min(420, viewport.width - 16);
  card.style.left = `${Math.round(Math.max(margin, Math.min(word.left, viewport.width - width - margin)))}px`;
  card.style.top = side === "below" ? `${Math.round(word.bottom + gap)}px` : "auto";
  card.style.bottom = side === "above" ? `${Math.round(viewport.height - word.top + gap)}px` : "auto";
}
