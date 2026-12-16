(() => {
  // All cue times returned by this parser are milliseconds, regardless of source.
  const cleanText = (value) => String(value ?? "").replace(/\s+/g, " ").trim();

  function number(value) {
    if (typeof value !== "number" && typeof value !== "string") return NaN;
    if (typeof value === "string" && !value.trim()) return NaN;
    const result = Number(value);
    return Number.isFinite(result) && result >= 0 ? result : NaN;
  }

  function clock(value, rates = {}) {
    if (typeof value !== "string") return NaN;
    const raw = value.trim();
    const offset = raw.match(/^(\d+(?:\.\d+)?)(h|m|s|ms|f|t)$/);
    if (offset) {
      const factors = { h: 3600000, m: 60000, s: 1000, ms: 1, f: 1000 / rates.frameRate, t: 1000 / rates.tickRate };
      const result = Number(offset[1]) * factors[offset[2]];
      return Number.isFinite(result) ? result : NaN;
    }
    const match = raw.match(/^(?:(\d+):)?(\d{2}):(\d{2})(?:[.,](\d+))?$/);
    if (match) {
      const hours = Number(match[1] || 0);
      const minutes = Number(match[2]);
      const seconds = Number(match[3]);
      if (minutes >= 60 || seconds >= 60) return NaN;
      return ((hours * 60 + minutes) * 60 + seconds) * 1000 + Number(`0.${match[4] || 0}`) * 1000;
    }
    const frames = raw.match(/^(\d+):(\d{2}):(\d{2}):(\d+)(?:\.(\d+))?$/);
    if (!frames || !Number.isFinite(rates.frameRate)) return NaN;
    const minutes = Number(frames[2]);
    const seconds = Number(frames[3]);
    const frame = Number(frames[4]);
    if (minutes >= 60 || seconds >= 60 || frame >= rates.frameRate) return NaN;
    const subframe = Number(frames[5] || 0);
    if (subframe >= rates.subFrameRate) return NaN;
    return ((Number(frames[1]) * 60 + minutes) * 60 + seconds + (frame + subframe / rates.subFrameRate) / rates.frameRate) * 1000;
  }

  function normalize(cues) {
    return cues.filter((cue) => cue.text && Number.isFinite(cue.start) && Number.isFinite(cue.end) && cue.start >= 0 && cue.end > cue.start)
      .sort((a, b) => a.start - b.start || a.end - b.end);
  }

  function elements(root, name) {
    const found = [];
    const walk = (node) => {
      if (!node) return;
      if (node.nodeType === 1 && (!name || node.localName === name)) found.push(node);
      Array.from(node.childNodes || []).forEach(walk);
    };
    walk(root);
    return found;
  }

  function attr(node, name) {
    return Array.from(node.attributes || []).find((item) => item.localName === name)?.value ?? null;
  }

  // Offsets refer to UTF-16 indices in the final dialogue, never to the
  // marked-up subtitle. Only whitespace edits can transfer existing ranges.
  function rebase({ text: before, ruby }, text) {
    if (!ruby?.length) return { text };
    if (before === text) return { text, ruby };
    if (before.replace(/\s/g, "") !== text.replace(/\s/g, "")) return { text };
    const positions = [];
    for (let i = 0, j = 0; i < before.length; i++) {
      if (/\s/.test(before[i])) continue;
      while (j < text.length && /\s/.test(text[j])) j++;
      positions[i] = j++;
    }
    const moved = [];
    for (const { start, end, reading } of ruby) {
      if (positions[start] != null && positions[end - 1] != null) moved.push({ start: positions[start], end: positions[end - 1] + 1, reading });
    }
    return moved.length ? { text, ruby: moved } : { text };
  }

  function join(parts, separator = " ") {
    const ruby = [];
    let text = "";
    for (const part of parts) {
      if (text) text += separator;
      for (const { start, end, reading } of part.ruby || []) ruby.push({ start: start + text.length, end: end + text.length, reading });
      text += part.text;
    }
    return ruby.length ? { text, ruby } : { text };
  }

  // The player sometimes exposes textContent first, including every rt.
  // Only the exact expansion of a second, structured source proves this.
  function isFlattenedRuby(cue, source) {
    if (!cue?.text || cue.originalText !== undefined || cue.ruby?.length || !source?.ruby?.length) return false;
    let expanded = "", cursor = 0;
    for (const { end, reading } of source.ruby) {
      expanded += source.text.slice(cursor, end) + reading;
      cursor = end;
    }
    return (expanded + source.text.slice(cursor)).replace(/\s/g, "") === cue.text.replace(/\s/g, "");
  }

  function applyRuby(cue, source, { restore = false, fillOnly = false } = {}) {
    if (!cue || !source?.ruby?.length) return false;
    if (restore && isFlattenedRuby(cue, source)) cue.text = source.text;
    let { ruby } = rebase(source, cue.text);
    if (!ruby) return false;
    // Separate DOM updates can annotate different words in the same cue.
    // A replacing track wins conflicts over readings inherited from old rows.
    if (cue.ruby?.length) {
      const preferred = fillOnly ? cue.ruby : ruby;
      const other = fillOnly ? ruby : cue.ruby;
      const extra = other.filter(span => !preferred.some(item => item.start < span.end && span.start < item.end));
      ruby = extra.length ? preferred.concat(extra).sort((a, b) => a.start - b.start) : preferred;
    }
    if (ruby.length === cue.ruby?.length && ruby.every(({ start, end, reading }, index) => {
      const previous = cue.ruby[index];
      return start === previous.start && end === previous.end && reading === previous.reading;
    })) return false;
    cue.ruby = ruby;
    return true;
  }

  // Archives and shadowing are read-only text. Split official annotations
  // precisely even if they cover part of a token or analysis is unavailable.
  function readingParts(content, tokens) {
    if (!content.ruby?.length) return tokens;
    const annotated = tokens.length ? tokens : [{ start: 0, surface: content.text, ruby: content.ruby }];
    return annotated.flatMap(token => {
      if (!token.ruby?.length) return [token];
      const parts = [];
      let cursor = token.start;
      for (const { start, end, reading } of token.ruby) {
        if (start > cursor) parts.push({ surface: content.text.slice(cursor, start) });
        parts.push({ surface: content.text.slice(start, end), reading });
        cursor = end;
      }
      const tail = token.start + token.surface.length;
      if (cursor < tail) parts.push({ surface: content.text.slice(cursor, tail) });
      return parts;
    });
  }

  // HTML, WebVTT, TTML and YouTube use different markup for the same
  // sequence of base, fallback delimiters and annotations. Don't infer ruby
  // from unmarked kana next to kanji: those can be ordinary dialogue.
  function contentBuilder() {
    let text = "", bases = [], readings = [];
    const ruby = [];
    const annotate = (start, end, value) => {
      const reading = value.normalize("NFKC").replace(/[\s\u200b]/g, "");
      if (/^[\p{Script=Hiragana}\p{Script=Katakana}ー]{1,100}$/u.test(reading) &&
          /\p{Script=Han}/u.test(text.slice(start, end))) ruby.push({ start, end, reading });
    };
    function flush() {
      if (bases.length && readings.length) {
        if (bases.length === readings.length) bases.forEach((base, index) => annotate(base.start, base.end, readings[index]));
        else annotate(bases[0].start, bases.at(-1).end, readings.join(""));
      }
      bases = [];
      readings = [];
    }
    function add(value, role) {
      if (!value || role === "delimiter") return;
      if (role === "text") { readings.push(value); return; }
      if (readings.length || (bases.length && role !== "base")) flush();
      if (role === "base" && value.trim()) {
        bases.push({ start: text.length + value.length - value.trimStart().length, end: text.length + value.trimEnd().length });
      }
      text += value;
    }
    return { add, flush, finish() { flush(); return rebase({ text, ruby }, cleanText(text)); } };
  }

  function markup(value) {
    const raw = String(value ?? "");
    if (!/<(?:ruby|rt|rp)\b/i.test(raw)) return { text: cleanText(decodeEntities(raw.replace(/<br\s*\/?\s*>/gi, " ").replace(/<[^>]*>/g, ""))) };
    const out = contentBuilder();
    let base = false, role = "", run = "";
    // Tokenize as data. Never insert received HTML into the player document.
    for (const token of raw.split(/(<[^>]*>)/g)) {
      const tag = token.match(/^<(\/?)(ruby|rt|rp|rb|br)\b/i);
      if (!tag) { if (!token.startsWith("<") || !token.endsWith(">")) run += token; continue; }
      if (tag[2].toLowerCase() === "br") { run += " "; continue; }
      if (!base || run.trim()) out.add(decodeEntities(run), role);
      run = "";
      const name = tag[2].toLowerCase();
      if (name === "ruby") { out.flush(); base = !tag[1]; }
      role = !tag[1] && name === "rt" ? "text" : !tag[1] && name === "rp" ? "delimiter" : base ? "base" : "";
    }
    out.add(decodeEntities(run), role);
    return out.finish();
  }

  // TTML2 tts:ruby may be set inline or indirectly via one or more styles.
  function rubyStyle(root) {
    const styles = new Map(elements(root, "style").map(style => [attr(style, "id"), style]));
    const roles = new Map();
    function role(node, depth = 0) {
      const explicit = attr(node, "ruby");
      if (explicit || depth > 16) return explicit;
      const refs = node.getAttribute("style");
      if (!refs) return "";
      for (const key of refs.trim().split(/\s+/).reverse()) {
        if (!styles.has(key)) continue;
        if (!roles.has(key)) {
          roles.set(key, "");
          roles.set(key, role(styles.get(key), depth + 1));
        }
        if (roles.get(key)) return roles.get(key);
      }
      return "";
    }
    return role;
  }

  const rubyTags = { ruby: "container", rb: "base", rbc: "baseContainer", rt: "text", rtc: "textContainer", rp: "delimiter" };
  const rubyDisplay = { ruby: "container", "ruby-base": "base", "ruby-base-container": "baseContainer", "ruby-text": "text", "ruby-text-container": "textContainer" };
  function dom(node, style = null) {
    const html = node.ownerDocument?.contentType === "text/html";
    if (html && !node.querySelector("ruby, rt, [style*='ruby'], [data-ruby]")) return { text: cleanText(node.innerText) };
    const out = contentBuilder();
    function visit(child, inherited = "") {
      if (child.nodeType === 3 || child.nodeType === 4) {
        const value = child.nodeValue || "";
        if (!inherited || value.trim()) out.add(value, inherited);
        return;
      }
      if (child.nodeType !== 1) return;
      if (child.localName === "br") { out.add(" "); return; }
      const role = rubyTags[child.localName] || (style ? style(child) : rubyDisplay[child.style?.display] || child.getAttribute("data-ruby"));
      if (role === "delimiter") return;
      if (role === "text" || role === "base") { out.add(child.textContent, role); return; }
      if (html && (child.hidden || child.style.display === "none" || child.style.visibility === "hidden")) return;
      const group = role === "container";
      if (group) out.flush();
      const next = group || role === "baseContainer" ? "base" : role === "textContainer" ? "text" : inherited;
      for (const part of child.childNodes) visit(part, next);
      if (group) out.flush();
    }
    visit(node);
    return out.finish();
  }

  // YouTube SRV3/JSON3 encodes ruby as four consecutive segments. A lone
  // nonzero ruby flag may be an emphasis mark, and must not discard speech.
  function youtube(segments, pen) {
    const out = contentBuilder();
    for (let i = 0; i < segments.length; i++) {
      const current = segments[i];
      if (i + 3 < segments.length && pen(current) === 1 && pen(segments[i + 1]) === 2 &&
          pen(segments[i + 2]) >= 3 && pen(segments[i + 2]) <= 8 && pen(segments[i + 3]) === 2) {
        out.add(current.utf8, "base");
        out.add(segments[i + 2].utf8, "text");
        i += 3;
      } else out.add(current.utf8);
    }
    return out.finish();
  }

  globalThis.lmCaptionContent = { dom, markup, rebase, join, youtube, isFlattenedRuby, applyRuby, readingParts };

  function parseXml(text) {
    if (typeof DOMParser === "undefined") return { lang: "", cues: [] };
    const doc = new DOMParser().parseFromString(text, "text/xml");
    const root = doc.documentElement;
    if (!root || elements(doc, "parsererror").length) return { lang: "", cues: [] };
    const language = (node) => node.getAttribute("xml:lang") || node.getAttribute("lang") || "";
    let lang = language(root);
    const style = /\bruby\b/i.test(text) ? rubyStyle(root) : null;
    const frameRate = number(attr(root, "frameRate") ?? 30);
    const multiplier = (attr(root, "frameRateMultiplier") || "1 1").trim().split(/\s+/).map(Number);
    const subFrameRate = number(attr(root, "subFrameRate") ?? 1);
    const effectiveFrameRate = multiplier.length === 2 && multiplier[0] > 0 && multiplier[1] > 0 ? frameRate * multiplier[0] / multiplier[1] : NaN;
    const tickRate = number(attr(root, "tickRate") ?? (attr(root, "frameRate") === null ? 1 : effectiveFrameRate * subFrameRate));
    const rates = { frameRate: effectiveFrameRate > 0 ? effectiveFrameRate : NaN, subFrameRate: subFrameRate > 0 ? subFrameRate : NaN, tickRate: tickRate > 0 ? tickRate : NaN };
    const cues = [];
    const walk = (node, parent) => {
      if (node.nodeType !== 1) return;
      let context = parent;
      if (["tt", "body", "div", "p"].includes(node.localName)) {
        const begin = node.getAttribute("begin");
        const end = node.getAttribute("end");
        const dur = node.getAttribute("dur");
        const start = parent.start + (begin === null ? 0 : clock(begin, rates));
        const explicitEnd = end === null ? Infinity : parent.start + clock(end, rates);
        const durationEnd = dur === null ? Infinity : start + clock(dur, rates);
        context = { start, end: Math.min(parent.end, explicitEnd, durationEnd) };
        if (!Number.isFinite(start) || Number.isNaN(context.end) || start < 0 || context.end <= start) return;
      }
      if (node.localName === "p") {
        if (!lang) {
          let ancestor = node;
          while (ancestor?.nodeType === 1 && !lang) { lang = language(ancestor); ancestor = ancestor.parentNode; }
        }
        cues.push({ start: context.start, end: context.end, ...dom(node, style) });
        return;
      }
      Array.from(node.childNodes || []).forEach((child) => walk(child, context));
    };
    walk(root, { start: 0, end: Infinity });
    return { lang, cues: normalize(cues) };
  }

  function decodeEntities(text) {
    const entities = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", lrm: "\u200e", rlm: "\u200f" };
    return text.replace(/&(#x[\da-f]+|#\d+|amp|lt|gt|quot|apos|nbsp|lrm|rlm);/gi, (whole, entity) => {
      if (entity[0] !== "#") return entities[entity.toLowerCase()] ?? whole;
      const value = entity[1].toLowerCase() === "x" ? parseInt(entity.slice(2), 16) : Number(entity.slice(1));
      return value > 0 && value <= 0x10ffff && !(value >= 0xd800 && value <= 0xdfff) ? String.fromCodePoint(value) : "\ufffd";
    });
  }

  function parseVtt(text) {
    const blocks = text.replace(/\r\n?/g, "\n").split(/\n[\t ]*\n/);
    const cues = [];
    let lang = "";
    for (const [index, block] of blocks.entries()) {
      const lines = block.split("\n");
      if (index === 0 && /^WEBVTT(?:[\t ]|$)/.test(lines[0])) {
        lang = lines.slice(1).map((line) => line.match(/^Language:\s*(\S+)\s*$/i)?.[1]).find(Boolean) || "";
        continue;
      }
      if (/^(NOTE|STYLE|REGION)(?:[\t ]|$)/.test(lines[0])) continue;
      const timingIndex = lines[0]?.includes("-->") ? 0 : 1;
      const match = lines[timingIndex]?.match(/^\s*((?:\d+:)?\d{2}:\d{2}\.\d{3})\s+-->\s+((?:\d+:)?\d{2}:\d{2}\.\d{3})(?:[\t ]+.*)?$/);
      if (!match) continue;
      const start = clock(match[1]);
      const end = clock(match[2]);
      // Remove VTT markup before decoding so escaped literal brackets stay text.
      cues.push({ start, end, ...markup(lines.slice(timingIndex + 1).join(" ")) });
    }
    return { lang, cues: normalize(cues) };
  }

  function parseJson(text) {
    const data = JSON.parse(text);
    const list = data?.timedtext?.text ?? data?.cues ?? data?.subtitles ?? (Array.isArray(data) ? data : []);
    const cues = (Array.isArray(list) ? list : []).filter((item) => item && typeof item === "object").map((item) => {
      const start = number(item.start ?? item.begin);
      const end = item.end != null ? number(item.end) : item.dur != null ? start + number(item.dur) : start + 1500;
      const raw = item.content ?? item.text;
      return { start, end, ...(/<ruby\b/i.test(raw) ? markup(raw) : { text: cleanText(raw) }) };
    });
    return { lang: typeof data?.lang === "string" ? data.lang : "", cues: normalize(cues) };
  }

  globalThis.lmParseCaptionTrack = (value) => {
    const text = String(value ?? "").replace(/^\uFEFF/, "").trim();
    try {
      if (text.startsWith("<")) return parseXml(text);
      if (/^WEBVTT(?:[\t \r\n]|$)/.test(text)) return parseVtt(text);
      if (/^(?:\{|\[)/.test(text)) return parseJson(text);
    } catch (_) {
      // Malformed network responses must not break subtitle capture.
    }
    return { lang: "", cues: [] };
  };
})();
