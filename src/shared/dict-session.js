// Small, page-local lookup cache. Context and morphology are part of identity;
// a different sentence must never inherit the previous sentence's analysis.
function lmCreateDictSession(send) {
  const values = new Map(), pending = new Map();
  const keyOf = (query) => JSON.stringify([query.word, query.from, query.to, query.context || "", query.isPhrase === true, query.japanese || null]);
  const clone = (value) => JSON.parse(JSON.stringify(value));
  function cached(key) {
    const item = values.get(key);
    if (!item) return null;
    if (Date.now() - item.at > 300000) { values.delete(key); return null; }
    return item;
  }
  function peek(query) {
    const key = keyOf(query), item = cached(key);
    if (!item) return null;
    values.delete(key); values.set(key, item);
    return clone(item.response);
  }
  async function lookup(query) {
    const cached = peek(query);
    if (cached) return cached;
    const key = keyOf(query);
    if (!pending.has(key)) {
      const work = Promise.resolve(send("LM_LOOKUP", query)).then((response) => {
        if (response?.ok && response.result && (response.result.entries?.length || response.result.translation || response.result.directWord)) {
          values.set(key, { response, at: Date.now() });
          if (values.size > 80) values.delete(values.keys().next().value);
        }
        return response;
      }).finally(() => pending.delete(key));
      pending.set(key, work);
    }
    return clone(await pending.get(key));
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
    if (cached(key)) return 0;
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
            if (cached(fullKey) || pending.has(fullKey)) continue;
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
