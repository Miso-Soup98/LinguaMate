var lmPrimeArchive = (() => {
  const escape = (value) => String(value).replace(/[&<>"']/g, (character) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character]);

  function timestamp(ms) {
    const seconds = Math.floor(ms / 1000);
    return [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60]
      .map((part) => String(part).padStart(2, "0")).join(":");
  }

  function episode() {
    const headings = [...new Set(["title", "subtitle"].map((part) =>
      document.querySelector(`.atvwebplayersdk-${part}-text`)?.textContent.trim()).filter(Boolean))];
    const title = (headings.join(" · ") || document.title || "Prime Video").replace(/\s+/g, " ").trim();
    const url = new URL(location.href);
    for (const key of [...url.searchParams.keys()]) {
      if (!["gti", "titleId", "asin"].includes(key)) url.searchParams.delete(key);
    }
    url.hash = "";
    return { title, url: url.href };
  }

  async function build({ cues, title, url, lang, complete }, progress) {
    const seen = new Set();
    const lines = cues.filter(({ start, text }) => {
      const key = `${start}\n${text}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    }).sort((first, second) => first.start - second.start);
    const rendered = lines.map(({ text }) => escape(text));
    let incompleteReadings = 0;
    if (/^ja(?:[-_]|$)/i.test(lang)) {
      const pending = lines.map((line, index) => lmJapaneseUi.hasKanji(line.text) ? index : -1).filter((index) => index >= 0);
      let next = 0;
      let done = 0;
      let failed = 0;
      if (pending.length) progress(0, pending.length);
      // Share the interactive reading cache and give on-screen analysis priority.
      const work = async () => {
        while (next < pending.length) {
          const index = pending[next++];
          const line = lines[index];
          let tokens = [];
          if (failed < 3) {
            try {
              tokens = await lmJapaneseClient.analyze(line.text, false, line.ruby);
              failed = 0;
            } catch (_) { failed++; }
          }
          const parts = lmCaptionContent.readingParts(line, tokens);
          let missing = !parts.length;
          if (parts.length) rendered[index] = parts.map((token) => {
            const surface = token.surface || token.text || "";
            const kana = lmJapaneseUi.furiganaFor(surface, token.reading);
            if (kana) return `<ruby>${escape(surface)}<rt>${escape(kana)}</rt></ruby>`;
            if (lmJapaneseUi.hasKanji(surface)) missing = true;
            return escape(surface);
          }).join("");
          if (missing) incompleteReadings++;
          done++;
          if (done % 20 === 0 || done === pending.length) progress(done, pending.length);
        }
      };
      await Promise.all([work(), work()]);
    }

    const coverage = complete ? "Prime Video 正片字幕轨" : "仅包含本次已读取的字幕，可能缺少未播放或未载入的片段";
    const rows = lines.map((cue, index) =>
      `<li><span class="time">${timestamp(cue.start)}</span><span lang="${escape(lang)}">${rendered[index]}</span></li>`).join("\n");
    const html = `<!doctype html>
<html lang="zh-CN">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escape(title)} · 语伴字幕</title>
<style>
  body { margin: 0; font: 17px/1.75 system-ui, sans-serif; color: #17202b; background: #fff; }
  main { max-width: 52rem; margin: 2rem auto; padding: 0 1rem; }
  h1 { line-height: 1.3; }
  p, .time { color: #526276; }
  ol { list-style: none; padding: 0; }
  li { display: grid; grid-template-columns: 5.5rem minmax(0, 1fr); gap: .7rem; padding: .6rem 0; border-bottom: 1px solid #e4eaf2; overflow-wrap: anywhere; break-inside: avoid; }
  .time { font-variant-numeric: tabular-nums; font-size: .9em; }
  ruby { ruby-position: over; }
  rt { font-size: .58em; color: #465875; }
</style>
<main>
<h1>${escape(title)}</h1>
<p>${coverage} · ${lines.length} 条 · <a href="${escape(url)}">在 Prime Video 打开</a></p>
${incompleteReadings ? `<p>${incompleteReadings} 条字幕含未能注音的汉字，已保留原文。</p>` : ""}
<ol>
${rows}
</ol>
</main>
</html>`;
    const safeTitle = Array.from(title.replace(/[<>:"/\\|?*\u0000-\u001f]/g, " ")).slice(0, 80).join("").trim();
    const suffix = complete ? "" : " - 已读取";
    const safeLanguage = lang.replace(/[^a-z0-9_-]/gi, "").slice(0, 24) || "字幕";
    return { html, filename: `语伴 - ${safeTitle || "Prime Video"} - ${safeLanguage}${suffix}.html`, incompleteReadings };
  }

  function download({ html, filename }, container) {
    const url = URL.createObjectURL(new Blob([html], { type: "text/html;charset=utf-8" }));
    const link = document.createElement("a");
    try {
      link.hidden = true;
      link.href = url;
      link.download = filename;
      container.appendChild(link);
      link.click();
    } finally {
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 30000);
    }
  }

  return { build, download, episode };
})();
