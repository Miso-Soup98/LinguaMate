// A sparse row array keeps cue numbers stable for playback and async updates.
// Offscreen pages keep their measured height and searchable source text only.
function lmCreateTranscriptWindow({ body, cues, rows, render, release, estimate, keep, shifted, resized }) {
  const size = 10;
  const pages = [];
  const mounted = new Set();
  const overflowAnchor = body.style.overflowAnchor;
  body.style.overflowAnchor = "none";
  let anchor, frame, closed = false;
  const observer = new ResizeObserver(() => {
    if (closed || frame || !body.clientHeight) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      if (closed || !body.clientHeight) return;
      // An incoming translation, furigana or an editor may have changed a
      // previous row's height. Don't undo scrolling the reader just initiated.
      if (anchor?.scroll > 0 && anchor.row.isConnected && Math.abs(anchor.scroll - body.scrollTop) < 1) {
        compensate(anchor.row.getBoundingClientRect().top - body.getBoundingClientRect().top - anchor.offset);
      }
      scroll();
      resized();
    });
  });
  observer.observe(body);

  function compensate(delta) {
    if (Math.abs(delta) < 1) return;
    body.scrollTop += delta;
    shifted();
  }

  function placeholder(n, height) {
    const page = pages[n];
    const items = cues.slice(n * size, (n + 1) * size);
    if (height || !page.style.height || page.dataset.size !== String(items.length)) {
      page.style.height = (height || items.length * estimate) + "px";
      page.dataset.size = String(items.length);
    }
    // Chrome can still find an offscreen line with Ctrl+F. A match mounts
    // its page before the browser scrolls it into view.
    if (!page.hidden) page.setAttribute("hidden", "until-found");
    const text = items.map(cue => cue.text).join("\n");
    if (height || page.textContent !== text) page.textContent = text;
  }

  function mount(n, from) {
    const page = pages[n];
    if (!page || (mounted.has(n) && from === undefined)) return;
    if (!mounted.has(n)) {
      page.replaceChildren();
      page.removeAttribute("hidden");
      page.style.height = "";
      mounted.add(n);
      observer.observe(page);
    }
    const end = Math.min(cues.length, (n + 1) * size);
    for (let i = Math.max(from || 0, n * size); i < end; i++) {
      const previous = rows[i];
      rows[i] = render(i, previous);
      if (!previous) page.append(rows[i]);
    }
  }

  function ensure(index) {
    if (index >= 0 && index < cues.length) mount(Math.floor(index / size));
  }

  function unmount(n) {
    observer.unobserve(pages[n]);
    mounted.delete(n);
    for (let i = n * size; i < (n + 1) * size; i++) {
      if (rows[i]) release(rows[i]);
      delete rows[i];
    }
  }

  function pageAt(y) {
    let low = 0, high = pages.length - 1;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (pages[mid].getBoundingClientRect().bottom <= y) low = mid + 1;
      else high = mid;
    }
    return low;
  }

  function scroll() {
    if (closed || !pages.length || !body.clientHeight) return;
    const { top, bottom } = body.getBoundingClientRect();
    const first = pageAt(top);
    const begin = Math.max(0, first - 1);
    const end = Math.min(pages.length - 1, pageAt(bottom) + 1);
    const before = pages[first].getBoundingClientRect();
    const atEnd = body.scrollTop + body.clientHeight >= body.scrollHeight - 1;
    const selection = document.getSelection();
    for (const n of mounted) {
      if (n >= begin && n <= end) continue;
      const page = pages[n];
      if (keep(page) || page.contains(document.activeElement) ||
          (selection && !selection.isCollapsed && (page.contains(selection.anchorNode) || page.contains(selection.focusNode)))) continue;
      const height = page.getBoundingClientRect().height;
      unmount(n);
      placeholder(n, height);
    }
    for (let n = begin; n <= end; n++) mount(n);
    // Keep the same point visible when a fast scrollbar drag lands in
    // estimated content, including when landing on the last page.
    const after = pages[first].getBoundingClientRect();
    const progress = Math.max(0, (top - before.top) / (before.height || 1));
    compensate(atEnd ? body.scrollHeight - body.clientHeight - body.scrollTop
      : after.top - before.top + progress * (after.height - before.height));
    anchor = null;
    for (const row of pages[first].children) {
      const rect = row.getBoundingClientRect();
      if (rect.bottom <= top) continue;
      anchor = { row, scroll: body.scrollTop, offset: rect.top - top };
      break;
    }
  }

  function update(from = 0) {
    // Prime's live collection can append a line or fill a gap after seeking.
    // Keep unaffected pages and all the current word anchors in place.
    const count = Math.ceil(cues.length / size);
    while (pages.length > count) {
      if (mounted.has(pages.length - 1)) unmount(pages.length - 1);
      pages.pop().remove();
    }
    for (let i = cues.length; i < rows.length; i++) {
      if (rows[i]) { release(rows[i]); rows[i].remove(); }
    }
    rows.length = cues.length;
    const fragment = document.createDocumentFragment();
    for (let n = Math.min(pages.length, Math.floor(from / size)); n < count; n++) {
      if (!pages[n]) {
        const page = document.createElement("div");
        page.className = "lm-transcript-page";
        page.addEventListener("beforematch", () => mount(n));
        pages.push(page);
        fragment.append(page);
      }
      if (mounted.has(n)) mount(n, from);
      else placeholder(n);
    }
    body.append(fragment);
  }

  function destroy() {
    closed = true;
    if (frame) cancelAnimationFrame(frame);
    for (const n of mounted) unmount(n);
    observer.disconnect();
    body.style.overflowAnchor = overflowAnchor;
  }
  return { cues, update, ensure, scroll, destroy };
}

lmCreateTranscriptWindow.needed = count => count > 180 && typeof ResizeObserver === "function";
