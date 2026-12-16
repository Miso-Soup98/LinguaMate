(() => {
  if (window.__linguaMatePrimeUi) return;
  window.__linguaMatePrimeUi = true;

  const state = {
    settings: lmMergeSettings(),
    cues: [],
    native: [],
    index: -1,
    activeIndex: -1,
    trackLang: "",
    lastTickMs: null,
    peeking: false,
    vocab: [],
    vocabReady: false,
    known: {},
    token: 0,
    fullTrack: false,
    episodeTrack: false,
    provisionalTrack: false,
    trackClock: "content",
    adActive: false,
    followTranscript: true,
    statusText: "正在等待播放器提供字幕…"
  };

  const ui = {};
  let hideTimer = 0;
  let hoverWord = null;
  let hoverTimer = 0;
  let pendingHoverWord = null;
  let dictionarySession;
  let lookupToken = 0;
  let liveSample = null;
  const liveSelector = "[class*='captions-text'], [class*='CaptionsText']";
  const liveLookaheadMs = 500;
  const playback = {
    timeline: lmPrimeTimeline.create(), manifest: false, scope: "", episode: 0,
    programme: null, last: null, ad: null, pendingTrack: null, pendingTimeline: null
  };

  function elementVisible(element, nativeCaption = false) {
    if (!element?.isConnected) return false;
    for (let node = element; node?.nodeType === 1; node = node.parentElement) {
      // Prime marks its rendered video aria-hidden to keep it out of the
      // accessibility tree. That attribute does not change visual visibility.
      if (node.hidden || node.getAttribute("hidden") !== null) return false;
      const style = typeof getComputedStyle === "function" ? getComputedStyle(node) : node.style;
      if (style?.display === "none" || style?.visibility === "hidden" || style?.visibility === "collapse") return false;
      // The extension itself makes this layer transparent while learning.
      if (style?.opacity === "0" && !(nativeCaption && node.classList.contains("atvwebplayersdk-captions-overlay") &&
          document.documentElement.classList.contains("lm-prime-captions"))) return false;
    }
    const rect = element.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  function hasAdIndicator() {
    // Current Prime players render the countdown as a standalone span, with
    // no .atvwebplayersdk-ad-timer wrapper (including on Amazon Japan).
    return Array.from(document.querySelectorAll(".atvwebplayersdk-adtimeindicator-text, .atvwebplayersdk-ad-timer, .atvwebplayersdk-ad-timer-remaining-time"))
      .some((node) => elementVisible(node) && String(node.textContent || "").trim());
  }

  function playbackScope() {
    const url = new URL(location.href);
    return url.pathname + ["gti", "titleId", "asin"].map((key) => `|${key}=${url.searchParams.get(key) || ""}`).join("");
  }

  function clearSubtitles(status) {
    state.token += 1;
    liveQueue.clear();
    state.translationTask = null;
    state.cues = [];
    state.native = [];
    state.index = state.activeIndex = -1;
    state.trackLang = "";
    state.trackClock = "content";
    state.fullTrack = state.episodeTrack = state.provisionalTrack = false;
    state.textTrack = null;
    state.lastTickMs = null;
    state.statusText = status;
    liveSample = null;
    hideDict();
    ui.shadow?.reset();
    if (!ui.panelBody) return;
    if (ui.shadowOpen) showTranscript();
    ui.phraseSelection = null;
    ui.phraseButton.hidden = true;
    for (const line of [ui.learningLine, ui.nativeLine]) {
      lmJapaneseClient.invalidate(line);
      line.replaceChildren();
      delete line._lmWordsKey;
      line.classList.add("lm-hidden");
    }
    renderPanel();
    ui.panelBody.scrollTop = ui.panelScrollTop = 0;
    setTranscriptFollow(true);
    syncAdUi();
  }

  function resetEpisode(scope) {
    playback.episode = scope === playback.scope ? playback.episode + 1 : 0;
    playback.scope = scope;
    playback.staleCaption = state.cues[liveSample?.index]?.text || "";
    playback.staleUntil = performance.now() + 1500;
    playback.previousTrack = state.textTrack && { track: state.textTrack.track, first: state.textTrack.first };
    playback.programme = null;
    playback.timeline.reset();
    playback.manifest = false;
    playback.last = playback.ad = playback.pendingTrack = playback.pendingTimeline = null;
    state.adActive = state.peeking = false;
    ui.rateVideo = null;
    ui.subs?.classList.remove("lm-peek");
    clearSubtitles("已切换剧集，正在读取本集字幕…");
    if (playback.episode) {
      window.postMessage({ source: "linguamate-content", type: "LM_PRIME_SESSION", scope, episode: playback.episode }, "*");
    }
    requestTrack();
  }

  function checkPlaybackSession(video = videoEl(), adIndicator = hasAdIndicator()) {
    const scope = playbackScope();
    if (playback.scope && scope !== playback.scope) resetEpisode(scope);
    playback.scope = scope;
    if (!video || state.adActive || adIndicator) return;

    // Autoplay can keep the season URL and even reuse the <video>. Controls
    // disappear while watching, so a missing heading never clears an identity.
    const player = video.closest("#dv-web-player, .dv-player-fullscreen") || document;
    const heading = player.querySelector(".atvwebplayersdk-subtitle-text")?.textContent.trim();
    const title = player.querySelector(".atvwebplayersdk-title-text")?.textContent.trim();
    const source = video.currentSrc || video.src;
    const time = video.currentTime;
    const previous = playback.programme;
    const replaced = previous && (previous.video !== video || (previous.source && source && previous.source !== source));
    const nearCredits = previous && previous.time >= previous.duration * 0.8;
    const restarted = previous && ((previous.time > time + 30 && (time < 30 || nearCredits)) ||
      (previous.time > 5 && time < 2 && (previous.reloading || nearCredits)));
    const changedHeading = (heading && previous?.heading && heading !== previous.heading) ||
      (title && previous?.title && title !== previous.title);
    const programmeLength = video.duration > 90 || (previous?.duration <= 90 && video.duration > 0);
    const newMedia = restarted && (replaced || previous.reloading || previous.ended) && programmeLength;
    if (changedHeading || newMedia) resetEpisode(scope);
    // Ignore transient loadstart/emptied states, including a seek to zero
    // before the new source has become available.
    if (video.seeking || (previous?.source && video.readyState === 0 && !(video.duration > 0))) return;
    // Prime sometimes leaves the previous episode's heading mounted over
    // the new video. Ignore it until the actual new caption header arrives.
    const retiredHeading = newMedia ? previous.heading : playback.programme?.retiredHeading;
    const retiredTitle = newMedia ? previous.title : playback.programme?.retiredTitle;
    playback.programme = {
      video, time, source, ended: video.ended, duration: video.duration,
      retiredHeading: heading && heading !== retiredHeading ? "" : retiredHeading,
      retiredTitle: title && title !== retiredTitle ? "" : retiredTitle,
      title: retiredTitle && title === retiredTitle ? "" : title || playback.programme?.title,
      heading: retiredHeading && heading === retiredHeading ? "" : heading || playback.programme?.heading
    };
  }

  function onMediaBoundary(event) {
    const previous = playback.programme;
    if (!previous || previous.video !== event.target || state.adActive || hasAdIndicator()) return;
    // Some players reuse both the element and its source for autoplay.
    if (event.type === "ended") previous.ended = true;
    else previous.reloading = true;
  }

  function syncAdUi() {
    document.documentElement.classList.toggle("lm-prime-captions",
      state.settings.enabled && !state.adActive && !!ui.subs?.isConnected && state.cues.length > 0);
    if (!ui.subs) return;
    ui.subs.classList.toggle("lm-hidden", state.adActive);
    ui.panel?.classList.toggle("lm-prime-ad-playing", state.adActive);
    if (ui.adStatus) {
      ui.adStatus.hidden = !state.adActive;
      ui.adStatus.textContent = playback.ad?.exit ? "正在恢复正片字幕…" : "广告播放中，正片字幕已暂停";
    }
    if (state.adActive) {
      state.peeking = false;
      ui.subs.classList.remove("lm-peek");
      hideDict();
      if (ui.phraseButton) ui.phraseButton.hidden = true;
    }
  }

  function installTimeline(message, video = videoEl()) {
    if (message.scope && message.scope !== playback.scope) return false;
    if (!Array.isArray(message.breaks) || message.breaks.length > 2000) return false;
    const duration = message.duration;
    if (duration !== undefined && (typeof duration !== "number" || !Number.isFinite(duration) || duration <= 0)) return false;
    const expected = state.adActive ? playback.ad?.duration : Number(video?.duration) * 1000 || playback.last?.duration;
    if (typeof duration === "number" && Number.isFinite(expected) && expected > 0 && Math.abs(duration - expected) > 2000) {
      // An independent advertisement has its own short MPD. Never let that
      // replace a programme timeline; a programme manifest arriving before the
      // video source is ready can be retried once its duration becomes known.
      if (!playback.manifest || (message.breaks.length && duration >= expected)) playback.pendingTimeline = message;
      return false;
    }
    if (state.adActive && !message.breaks.length && playback.manifest) return false;
    const knownBreaks = playback.timeline.breaks();
    if (!playback.timeline.setBreaks(message.breaks)) return false;
    // The hook replays cached MPDs on subtitle pulls. An MPD without ad
    // periods must not erase ads already observed in this programme session.
    // For an overlapping interval, prefer the manifest's exact boundaries.
    for (const part of knownBreaks) {
      if (!message.breaks.some((current) => part.start < current.end && part.end > current.start)) {
        playback.timeline.addBreak(part.start, part.end);
      }
    }
    playback.manifest = true;
    playback.pendingTimeline = null;
    state.lastTickMs = null;
    return true;
  }

  function contentTimeMs(video = videoEl()) {
    const adIndicator = hasAdIndicator();
    checkPlaybackSession(video, adIndicator);
    if (!video) return playback.last?.content || 0;
    const raw = Math.max(0, Number(video.currentTime) * 1000 || 0);
    const source = String(video.currentSrc || video.src || "");
    const now = typeof performance !== "undefined" ? performance.now() : Date.now();
    const duration = Number.isFinite(video.duration) ? video.duration * 1000 : playback.last?.duration;
    if (!state.adActive && !adIndicator && playback.pendingTimeline) installTimeline(playback.pendingTimeline, video);
    const inTimelineAd = playback.timeline.breaks().some((part) => raw >= part.start && raw < part.end);
    const advertised = adIndicator || inTimelineAd;
    if (advertised && !state.adActive) {
      const previous = playback.last;
      playback.ad = {
        video: previous?.video || video, source: previous?.source ?? source,
        duration: previous?.duration ?? duration,
        start: previous && previous.video === video && source === previous.source && raw >= previous.raw && raw - previous.raw <= 1500 ? raw : previous?.raw ?? raw,
        content: previous?.content ?? playback.timeline.toContent(raw), lastRaw: raw, lastAt: now,
        continuous: !video.seeking && (!previous || (previous.video === video && previous.source === source && raw >= previous.raw && raw - previous.raw <= Math.max(0, now - previous.at) * Math.max(1, Number(video.playbackRate) || 1) + 1500)), exit: null
      };
      state.adActive = true;
      state.lastTickMs = null;
      liveSample = null;
    }
    if (state.adActive) {
      const ad = playback.ad;
      const allowedAdvance = Math.max(0, now - ad.lastAt) * Math.max(1, Number(video.playbackRate) || 1) + 1500;
      if (video.seeking || video !== ad.video || source !== ad.source || raw < ad.lastRaw - 50 || raw - ad.lastRaw > allowedAdvance) ad.continuous = false;
      ad.lastRaw = raw;
      ad.lastAt = now;
      if (advertised) ad.exit = null;
      else if (!ad.exit || ad.exit.video !== video || ad.exit.source !== source || raw < ad.exit.raw - 50) ad.exit = { at: now, raw, video, source };
      // Wait through the short gap between ad clips and source restoration.
      // Keep the first stable resume timestamp, rather than subtracting the
      // post-ad debounce time or the time a paused/buffering ad spent on screen.
      if (ad.exit && now - ad.exit.at >= 400) {
        const covered = playback.timeline.breaks().some((part) => ad.start <= part.end + 500 && ad.exit.raw >= part.start - 500);
        if (!covered && ad.continuous && ad.exit.raw > ad.start) playback.timeline.addBreak(ad.start, ad.exit.raw);
        state.adActive = false;
        state.lastTickMs = null;
        ui.rateVideo = null;
        playback.ad = null;
        // The next programme may have started with a pre-roll on the same
        // page. Retire the old clock before sampling the first resumed frame.
        checkPlaybackSession(video, false);
        if (playback.pendingTimeline) installTimeline(playback.pendingTimeline, video);
        const pending = playback.pendingTrack;
        playback.pendingTrack = null;
        const { scope, episode } = playback;
        if (pending) queueMicrotask(() => {
          if (playbackScope() === scope && playback.episode === episode) applyTrack(pending.text, pending.lang, pending.role);
        });
        queueMicrotask(() => { if (!state.fullTrack || state.provisionalTrack) requestTrack(); });
      } else {
        syncAdUi();
        return ad.content;
      }
    }
    const content = playback.timeline.toContent(raw);
    playback.last = { video, source, raw, content, duration, at: now };
    syncAdUi();
    return content;
  }

  function subtitleTimeMs(video = videoEl()) {
    const content = contentTimeMs(video);
    return state.trackClock === "media" && video && !state.adActive ? video.currentTime * 1000 : content;
  }

  function send(type, payload = {}) {
    return lmSendMessage(type, payload);
  }

  function videoEl() {
    const fullscreen = document.fullscreenElement;
    if (fullscreen?.localName === "video") return elementVisible(fullscreen) ? fullscreen : null;
    const root = fullscreen || document;
    const videos = Array.from(root.querySelectorAll("video")).filter(video => elementVisible(video));
    const playing = videos.filter(video => video.closest("#dv-web-player, .dv-player-fullscreen"));
    const candidates = playing.length ? playing : videos;
    return candidates.sort((a, b) => b.clientWidth * b.clientHeight - a.clientWidth * a.clientHeight)[0] || null;
  }

  function ensureUi() {
    if (ui.root) return;
    const root = document.createElement("div");
    root.id = "lm-root";
    root.className = "lm-prime-root";
    root.innerHTML = `
      <div class="lm-toolbar">
        <button type="button" class="active" data-act="panel">语伴</button>
        <span class="lm-mini-help">在播放器里打开要学习的字幕</span>
      </div>
      <div class="lm-subs" id="lm-subs">
        <div class="lm-line lm-line-learning lm-hidden" id="lm-learning-line"></div>
        <div class="lm-line lm-line-native lm-hidden" id="lm-native-line"></div>
      </div>
      <div class="lm-dict lm-hidden" id="lm-dict"></div>
    `;
    ui.root = root;
    ui.toolbar = root.querySelector(".lm-toolbar");
    ui.toolbar.classList.add("lm-prime-toolbar");
    ui.subs = root.querySelector("#lm-subs");
    ui.learningLine = root.querySelector("#lm-learning-line");
    ui.nativeLine = root.querySelector("#lm-native-line");
    ui.dict = root.querySelector("#lm-dict");
    ui.panel = document.createElement("section");
    ui.panel.className = "lm-panel lm-prime-panel";
    ui.panel.innerHTML = `
      <div class="lm-panel-tabs">
        <button type="button" class="active" data-act="transcript" aria-pressed="true">字幕</button>
        <button type="button" data-shadow-tab data-act="shadow" aria-pressed="false" hidden>跟读</button>
        <button type="button" class="lm-prime-follow active" data-act="follow" aria-pressed="true" title="自动跟随当前字幕；向上滚动可暂停">跟随中</button>
        <button type="button" class="lm-prime-collapse" data-act="collapse">收起</button>
      </div>
      <div class="lm-prime-ad-status" role="status" aria-live="polite" hidden></div>
      <div class="lm-prime-archive">
        <button type="button" data-act="archive" disabled aria-describedby="lm-prime-archive-status">保存字幕</button>
        <span id="lm-prime-archive-status" role="status" aria-live="off"></span>
      </div>
      <div class="lm-panel-body" tabindex="0" aria-label="字幕列表"></div>
      <section class="lm-shadowing" hidden></section>
      <div class="lm-mini-help">停留查词 · 向上滚动暂停跟随 · A / S / D 切换字幕</div>
    `;
    ui.adStatus = ui.panel.querySelector(".lm-prime-ad-status");
    ui.archiveButton = ui.panel.querySelector("[data-act='archive']");
    ui.archiveStatus = ui.panel.querySelector("#lm-prime-archive-status");
    ui.panelBody = ui.panel.querySelector(".lm-panel-body");
    ui.transcriptButton = ui.panel.querySelector("[data-act='transcript']");
    ui.shadowButton = ui.panel.querySelector("[data-act='shadow']");
    ui.followButton = ui.panel.querySelector("[data-act='follow']");
    ui.collapseButton = ui.panel.querySelector("[data-act='collapse']");
    ui.cueRows = [];
    if (typeof IntersectionObserver === "function") {
      ui.rowObserver = new IntersectionObserver(entries => {
        for (const { target, isIntersecting } of entries) {
          if (ui.panelBody.contains(target)) setRowInteractive(target, isIntersecting && state.settings.enabled);
        }
      }, { root: ui.panelBody, rootMargin: "160px 0px" });
      ui.panelBody.addEventListener("mouseover", event => {
        const row = event.target.closest?.(".lm-cue");
        if (row && state.settings.enabled) setRowInteractive(row, true);
      });
    }
    ui.panelBody.addEventListener("scroll", onTranscriptScroll);
    root.querySelector("[data-act='panel']").addEventListener("click", togglePanel);
    ui.transcriptButton.addEventListener("click", async () => {
      if (state.settings.panelOpen || await setPanelOpen(true)) showTranscript();
    });
    ui.shadowButton.addEventListener("click", async () => {
      if (state.settings.panelOpen || await setPanelOpen(true)) showShadowing();
    });
    ui.collapseButton.addEventListener("click", togglePanel);
    ui.followButton.addEventListener("click", () => setTranscriptFollow(!state.followTranscript));
    ui.archiveButton.addEventListener("click", exportArchive);
    ui.panel.addEventListener("click", (ev) => {
      const practice = ev.target.closest("[data-shadow-cue]");
      if (practice) {
        showShadowing(Number(practice.dataset.shadowCue));
        return;
      }
      if (ev.target.closest(".lm-word, button, a, input, select, textarea")) return;
      const row = ev.target.closest("[data-seek]");
      if (row) seekTo(Number(row.dataset.seek), true);
    });
    ui.panel.addEventListener("contextmenu", (ev) => {
      const word = ev.target.closest(".lm-word");
      if (!word) return;
      ev.preventDefault();
      const cue = state.cues[Number(word.closest("[data-index]")?.dataset.index ?? state.index)];
      saveWord(word.dataset.word, cue?.text, null, word.dataset.lang, japaneseForWord(word), cue);
    });
    root.addEventListener("contextmenu", (ev) => {
      const word = ev.target.closest(".lm-word");
      if (!word) return;
      ev.preventDefault();
      const cue = state.cues[state.activeIndex];
      saveWord(word.dataset.word, cue?.text, null, word.dataset.lang, japaneseForWord(word), cue);
    });
    ui.phraseButton = document.createElement("button");
    ui.phraseButton.type = "button";
    ui.phraseButton.className = "lm-phrase-query";
    ui.phraseButton.hidden = true;
    ui.phraseButton.addEventListener("mousedown", (ev) => ev.preventDefault());
    ui.phraseButton.addEventListener("click", () => {
      const selection = ui.phraseSelection;
      if (!selection?.anchor?.isConnected) return;
      ui.phraseButton.hidden = true;
      ui.phraseSelection = null;
      ui.phraseActive = true;
      showDict(selection.anchor, selection);
    });
    document.addEventListener("mouseup", onPhraseSelection);
    document.addEventListener("mousedown", (ev) => {
      if (ev.target === ui.phraseButton || ui.dict?.contains(ev.target)) return;
      ui.phraseButton.hidden = true;
      ui.phraseSelection = null;
    });
    document.addEventListener("mouseover", onHover);
    document.addEventListener("mouseout", onLeave);
    document.addEventListener("click", onWordClick, true);
    window.addEventListener("scroll", onDictViewportChange, true);
    window.addEventListener("resize", onDictViewportChange);
    makeDraggable(ui.toolbar, ui.toolbar, "lmPrimeToolbar");
    makeDraggable(ui.panel.querySelector(".lm-panel-tabs"), ui.panel, "lmPrimePanel");
    restoreDrag(ui.toolbar, "lmPrimeToolbar");
    restoreDrag(ui.panel, "lmPrimePanel");
    initShadowing();
  }

  function initShadowing() {
    if (typeof lmShadowing === "undefined") return;
    try {
      ui.shadow = lmShadowing.create(ui.panel.querySelector(".lm-shadowing"), {
        read() {
          const video = videoEl();
          const time = subtitleTimeMs(video);
          return {
            key: playback.scope + "|" + playback.episode, lang: state.trackLang || state.settings.learningLang,
            cues: state.cues, translation: index => state.native[index] || "",
            time, video, blocked: state.adActive,
            enabled: state.settings.enabled && state.settings.panelOpen
          };
        },
        mediaTime: subtitleToMedia,
        blind: hidden => document.documentElement.classList.toggle("lm-shadow-blind", hidden),
        send
      });
      ui.shadowButton.hidden = false;
    } catch (_) {
      // A failure to initialize optional practice must leave the transcript usable.
      ui.shadowButton.hidden = true;
    }
  }

  function syncPanelTabs() {
    const shadow = !!ui.shadowOpen;
    ui.panel.classList.toggle("lm-shadow-open", shadow);
    ui.transcriptButton.classList.toggle("active", !shadow);
    ui.transcriptButton.setAttribute("aria-pressed", String(!shadow));
    ui.shadowButton.classList.toggle("active", shadow);
    ui.shadowButton.setAttribute("aria-pressed", String(shadow));
    ui.followButton.hidden = shadow || !state.settings.panelOpen;
    ui.collapseButton.textContent = state.settings.panelOpen ? "收起" : "展开";
    ui.collapseButton.setAttribute("aria-expanded", String(state.settings.panelOpen));
  }

  function showShadowing(index) {
    if (!ui.shadow) return;
    hideDict();
    ui.shadow.show(index);
    ui.shadowOpen = true;
    syncPanelTabs();
  }

  function showTranscript() {
    ui.shadowOpen = false;
    syncPanelTabs();
    ui.shadow?.hide();
    followCurrentCue();
  }

  function syncArchiveButton() {
    const count = state.cues.length;
    ui.archiveButton.disabled = !!ui.archiveSaving || !count;
    ui.archiveButton.textContent = ui.archiveSaving ? "正在生成…" : !count ? "保存字幕"
      : state.episodeTrack ? "保存整集字幕" : "保存已读取字幕";
    if (!ui.archiveSaving) {
      ui.archiveStatus.textContent = !count ? "等待字幕" : state.episodeTrack ? `${count} 条` : `${count} 条 · 可能不完整`;
    }
  }

  async function exportArchive() {
    checkPlaybackSession();
    if (ui.archiveSaving || !state.settings.enabled || !state.cues.length) return;
    const snapshot = {
      ...lmPrimeArchive.episode(),
      lang: state.trackLang || state.settings.learningLang,
      complete: state.episodeTrack,
      cues: state.cues.map(({ start, text, ruby }) => ({ start, text, ruby }))
    };
    ui.archiveSaving = true;
    syncArchiveButton();
    ui.archiveStatus.setAttribute("aria-live", "polite");
    ui.archiveStatus.textContent = "正在整理字幕";
    try {
      const archive = await lmPrimeArchive.build(snapshot, (done, total) => {
        ui.archiveStatus.textContent = `正在添加假名 ${done}/${total}`;
      });
      lmPrimeArchive.download(archive, ui.panel);
      lmNotify(archive.incompleteReadings ? "已开始下载，部分汉字保留原文" : "已开始下载字幕文档");
    } catch (_) {
      lmNotify("字幕文档导出失败，请重试", "error");
    } finally {
      ui.archiveSaving = false;
      ui.archiveStatus.setAttribute("aria-live", "off");
      syncArchiveButton();
    }
  }

  function makeDraggable(handle, target, key) {
    handle.addEventListener("pointerdown", (ev) => {
      if (ui.playerHost || ev.button !== 0 || ev.target.closest("button, a, input, select, textarea")) return;
      ev.preventDefault();
      const rect = target.getBoundingClientRect();
      const startX = ev.clientX;
      const startY = ev.clientY;
      let moved = false;
      handle.setPointerCapture(ev.pointerId);

      const move = (event) => {
        if (event.pointerId !== ev.pointerId) return;
        const dx = event.clientX - startX;
        const dy = event.clientY - startY;
        if (!moved && Math.abs(dx) + Math.abs(dy) < 5) return;
        moved = true;
        target.classList.add("lm-dragging");
        const maxLeft = Math.max(0, window.innerWidth - rect.width);
        const maxTop = Math.max(0, window.innerHeight - rect.height);
        target.style.left = `${Math.round(Math.min(maxLeft, Math.max(0, rect.left + dx)))}px`;
        target.style.top = `${Math.round(Math.min(maxTop, Math.max(0, rect.top + dy)))}px`;
        target.style.right = "auto";
      };
      const finish = (event) => {
        if (event.pointerId !== ev.pointerId) return;
        handle.removeEventListener("pointermove", move);
        for (const type of ["pointerup", "pointercancel", "lostpointercapture"]) handle.removeEventListener(type, finish);
        target.classList.remove("lm-dragging");
        if (!moved) return;
        try { chrome.storage.local.set({ [key]: { left: target.style.left, top: target.style.top } }); }
        catch (_) { /* extension was reloaded */ }
      };
      handle.addEventListener("pointermove", move);
      for (const type of ["pointerup", "pointercancel", "lostpointercapture"]) handle.addEventListener(type, finish);
    });
  }

  function restoreDrag(target, key) {
    if (!chrome.storage?.local) return;
    chrome.storage.local.get(key, (stored) => {
      const pos = stored && stored[key];
      if (!pos || !pos.left || !pos.top) return;
      target.style.left = pos.left;
      target.style.top = pos.top;
      target.style.right = "auto";
      if (target === ui.panel) clampPanelPosition();
    });
  }

  function clampPanelPosition() {
    if (ui.playerHost || !ui.panel?.isConnected) return;
    const rect = ui.panel.getBoundingClientRect();
    const left = Math.min(Math.max(0, rect.left), Math.max(0, window.innerWidth - rect.width));
    const top = Math.min(Math.max(0, rect.top), Math.max(0, window.innerHeight - rect.height));
    if (left !== rect.left) {
      ui.panel.style.left = `${Math.round(left)}px`;
      ui.panel.style.right = "auto";
    }
    if (top !== rect.top) ui.panel.style.top = `${Math.round(top)}px`;
  }

  function togglePanel() {
    return setPanelOpen(!state.settings.panelOpen);
  }

  async function setPanelOpen(open) {
    if (ui.panelSaving) return false;
    ui.panelSaving = true;
    const result = await send("LM_SET_SETTINGS", { settings: { panelOpen: open } });
    ui.panelSaving = false;
    if (!result.ok) {
      lmNotify(result.error || "字幕栏设置保存失败，请重试", "error");
      return false;
    }
    applySettings(result.settings || { ...state.settings, panelOpen: open });
    lmNotify(open ? "字幕栏已展开" : "字幕栏已收起");
    clampPanelPosition();
    followCurrentCue();
    return true;
  }

  function syncSettings(video = videoEl()) {
    if (!ui.root) return;
    const enabled = state.settings.enabled;
    ui.root.classList.toggle("lm-hidden", !enabled);
    ui.toolbar.classList.toggle("lm-hidden", !enabled);
    ui.panel.classList.toggle("lm-hidden", !enabled);
    ui.panel.classList.toggle("lm-collapsed", !state.settings.panelOpen);
    if (ui.shadowOpen && (!enabled || !state.settings.panelOpen)) showTranscript();
    else syncPanelTabs();
    ui.subs.classList.toggle("lm-listen", !!state.settings.listenMode);
    ui.learningLine.style.fontSize = `${state.settings.fontSize}px`;
    ui.nativeLine.style.fontSize = `${Math.max(14, state.settings.fontSize - 4)}px`;
    contentTimeMs(video);
    if (!state.adActive && video && ui.clockVideo !== video) {
      for (const name of ["ended", "loadstart"]) {
        ui.clockVideo?.removeEventListener(name, onMediaBoundary);
        video.addEventListener(name, onMediaBoundary);
      }
      ui.clockVideo?.removeEventListener("seeking", resetPlaybackClock);
      ui.clockVideo?.removeEventListener("seeked", resetPlaybackClock);
      video.addEventListener("seeking", resetPlaybackClock);
      video.addEventListener("seeked", resetPlaybackClock);
      ui.clockVideo = video;
    }
    if (enabled && !state.adActive && video && (ui.rateVideo !== video || ui.appliedRate !== state.settings.playbackRate)) {
      video.playbackRate = Number(state.settings.playbackRate) || 1;
      ui.rateVideo = video;
      ui.appliedRate = state.settings.playbackRate;
    }
    if (!enabled) { hideDict(); if (ui.phraseButton) ui.phraseButton.hidden = true; }
  }

  function requestTrack() {
    if (!state.settings.enabled || state.adActive || hasAdIndicator()) return;
    window.postMessage({ source: "linguamate-content", type: "LM_PRIME_PULL", lang: state.settings.learningLang }, "*");
  }

  function applySettings(settings) {
    const previous = state.settings;
    state.settings = lmMergeSettings(settings);
    const languageChanged = previous.learningLang !== state.settings.learningLang;
    const translationChanged = previous.nativeLang !== state.settings.nativeLang;
    if (languageChanged) {
      clearSubtitles("语言已切换，正在读取对应字幕…");
      requestTrack();
    } else if (translationChanged) {
      state.token += 1;
      state.native = [];
      hideDict();
    }
    state.lastTickMs = null;
    mount();
    if (ui.panelBody) {
      renderPanel();
      renderCurrent();
      syncWordMarkers();
    }
    if (state.settings.enabled && state.settings.showNative && state.cues.length &&
        (translationChanged || !previous.enabled || !previous.showNative)) {
      state.token += 1;
      translateCues(state.cues, state.token);
    }
  }

  function setTranscriptFollow(enabled) {
    state.followTranscript = enabled;
    ui.followButton.classList.toggle("active", enabled);
    ui.followButton.setAttribute("aria-pressed", String(enabled));
    ui.followButton.textContent = enabled ? "跟随中" : "继续跟随";
    if (enabled) followCurrentCue();
  }

  function onTranscriptScroll() {
    const body = ui.panelBody;
    if (!body.clientHeight) return;
    // Measure before virtual pages adjust their height. Our own scrolls
    // already updated panelScrollTop, so their delayed events have no delta.
    const previous = ui.panelScrollTop ?? body.scrollTop;
    const delta = body.scrollTop - previous;
    ui.transcriptWindow?.scroll();
    ui.panelScrollTop = body.scrollTop;
    // A downloaded track can be read ahead, including its final page.
    // Live DOM captions and growing TextTracks still follow at the bottom.
    if (state.fullTrack && !state.textTrack) {
      if (state.followTranscript && Math.abs(delta) > 1) setTranscriptFollow(false);
    } else if (body.scrollTop < previous - 1) {
      setTranscriptFollow(false);
    } else if (!state.followTranscript && body.scrollHeight - body.clientHeight - body.scrollTop <= 24) {
      setTranscriptFollow(true);
    }
  }

  function followCurrentCue() {
    if (!state.followTranscript || state.adActive || ui.panel?.classList.contains("lm-collapsed") || !ui.panelBody?.clientHeight) return;
    ui.transcriptWindow?.ensure(state.index);
    const row = ui.cueRows?.[state.index];
    if (!row) return;
    if (state.activeIndex === state.index) {
      ui.activeRow = row;
      // A seek can materialize this row synchronously. Make its words usable
      // without waiting for the next IntersectionObserver delivery.
      if (ui.rowObserver && state.settings.enabled && state.settings.panelOpen && !ui.shadowOpen) setRowInteractive(row, true);
    }
    const body = ui.panelBody.getBoundingClientRect();
    const cue = row.getBoundingClientRect();
    let delta = 0;
    if (cue.height > body.height - 16) {
      if (cue.top < body.top + 8 || cue.top > body.bottom - 8) delta = cue.top - body.top - 8;
    } else if (cue.top < body.top + 8) delta = cue.top - body.top - 8;
    else if (cue.bottom > body.bottom - 8) delta = cue.bottom - body.bottom + 8;
    if (delta) {
      ui.panelBody.scrollTop += delta;
      ui.transcriptWindow?.scroll();
    }
    ui.panelScrollTop = ui.panelBody.scrollTop;
  }

  function placeOverlay(video = videoEl()) {
    if (!video || !ui.root) return;
    if (ui.splitVideo) sizePlayerColumns(ui.playerHost);
    let { left, top, width, height } = video.getBoundingClientRect();
    if (ui.splitVideo === video && video.videoWidth && video.videoHeight) {
      // Align the learning captions with the picture inside the letterboxed video.
      const scale = Math.min(width / video.videoWidth, height / video.videoHeight);
      left += (width - video.videoWidth * scale) / 2;
      top += (height - video.videoHeight * scale) / 2;
      width = video.videoWidth * scale;
      height = video.videoHeight * scale;
    }
    if (width < 120 || height < 80) {
      ui.root.classList.add("lm-hidden");
      return;
    }
    if (!state.settings.enabled) return;
    ui.root.classList.remove("lm-hidden");
    ui.root.style.left = `${Math.max(0, left)}px`;
    ui.root.style.top = `${Math.max(0, top)}px`;
    ui.root.style.width = `${Math.min(width, window.innerWidth - Math.max(0, left))}px`;
    ui.root.style.height = `${Math.min(height, window.innerHeight - Math.max(0, top))}px`;
  }

  function sizePlayerColumns(host) {
    // Measure the unmodified outer player, never the already narrowed video.
    const width = `${host.clientWidth || window.innerWidth}px`;
    const height = `${host.clientHeight || window.innerHeight}px`;
    if (host.style.getPropertyValue("--lm-prime-width") !== width) host.style.setProperty("--lm-prime-width", width);
    if (host.style.getPropertyValue("--lm-prime-height") !== height) host.style.setProperty("--lm-prime-height", height);
  }

  function syncPlayerLayout(host, video) {
    const splitVideo = host && state.settings.enabled && state.settings.panelOpen ? video : null;
    const oldHost = ui.playerHost;
    const changed = host !== oldHost || splitVideo !== ui.splitVideo;
    if (ui.splitVideo && changed) {
      ui.splitVideo.classList.remove("lm-prime-video", "lm-prime-flow");
      oldHost.classList.remove("lm-prime-split");
      oldHost.style.removeProperty("--lm-prime-width");
      oldHost.style.removeProperty("--lm-prime-height");
    }
    if (host !== oldHost) oldHost?.classList.remove("lm-prime-host", "lm-prime-anchor");
    if (host && !host.classList.contains("lm-prime-host")) {
      host.classList.toggle("lm-prime-anchor", getComputedStyle(host).position === "static");
      host.classList.add("lm-prime-host");
    }
    if (splitVideo) {
      if (!video.classList.contains("lm-prime-video")) {
        // An inline player's height can depend on the video staying in flow.
        const position = getComputedStyle(video).position;
        video.classList.toggle("lm-prime-flow", position === "static" || position === "relative");
        video.classList.add("lm-prime-video");
      }
      if (!host.classList.contains("lm-prime-split")) {
        sizePlayerColumns(host);
        host.classList.add("lm-prime-split");
      }
    }
    ui.playerHost = host;
    ui.splitVideo = splitVideo;
    return changed;
  }

  function mount() {
    const video = videoEl();
    watchLiveCaptions(video);
    if (!video) {
      syncPlayerLayout(null, null);
      ui.shadow?.interrupt();
      for (const target of [ui.root, ui.toolbar, ui.panel]) target?.classList.add("lm-hidden");
      document.documentElement.classList.remove("lm-prime-captions");
      hideDict();
      return;
    }
    ensureUi();
    const fullscreen = document.fullscreenElement;
    const host = fullscreen ? (fullscreen !== video ? fullscreen : null) : video.closest("#dv-web-player, .dv-player-fullscreen");
    const previousScroll = ui.panelScrollTop ?? ui.panelBody.scrollTop;
    const layoutChanged = syncPlayerLayout(host, video);
    const parent = host || document.documentElement;
    for (const element of [ui.root, ui.toolbar, ui.panel, ui.dict, ui.phraseButton]) {
      if (element.parentElement !== parent) parent.appendChild(element);
    }
    syncSettings(video);
    clampPanelPosition();
    placeOverlay(video);
    if (ui.panelBody && !ui.panelBody.childElementCount) {
      renderPanel();
      renderCurrent();
    }
    if (layoutChanged) {
      if (ui.panelBody.clientHeight) {
        ui.panelBody.scrollTop = previousScroll;
        ui.transcriptWindow?.scroll();
        ui.panelScrollTop = ui.panelBody.scrollTop;
      }
      followCurrentCue();
      if (dictOpen()) placeDict(hoverWord);
      ui.phraseButton.hidden = true;
      ui.phraseSelection = null;
    }
  }

  function escapeHtml(value) {
    return String(value || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  }

  function parseTrack(text) {
    return lmParseCaptionTrack(text);
  }

  function tokenize(text, lang) {
    try {
      return Array.from(new Intl.Segmenter(lang || "en", { granularity: "word" }).segment(text)).map((part) => ({
        text: part.segment,
        word: part.isWordLike
      }));
    } catch (err) {
      return String(text || "").split(/(\s+)/).map((part) => ({ text: part, word: /\p{L}|\p{N}/u.test(part) }));
    }
  }

  function renderWords(target, text, lang, interactive = true, ruby = null) {
    if (languageMatches(lang, "ja")) lang = "ja";
    const key = JSON.stringify([text, lang, interactive, state.settings.japaneseFurigana, ruby, state.settings.nativeLang]);
    if (target._lmWordsKey === key) return;
    target._lmWordsKey = key;
    lmJapaneseClient.invalidate(target);
    target.replaceChildren();
    if (!interactive) {
      delete target.dataset.japaneseState;
      target.removeAttribute("title");
      target.textContent = text || "";
      return;
    }
    if (languageMatches(lang, "ja")) {
      lmJapaneseClient.render(target, text, {
        lang, ruby, to: state.settings.nativeLang,
        furigana: state.settings.japaneseFurigana,
        known: (analysis) => lmJapaneseUi.isKnown(analysis, state.known),
        saved: isSavedJapanese,
        onAnalyzed: (_, words) => {
          syncWordMarkers(words);
          if (target.closest(".lm-cue.active")) followCurrentCue();
        }
      });
      return;
    }
    const saved = new Set(state.vocab.filter((item) => item.lang === lang).map((item) => item.word.trim().toLowerCase()));
    tokenize(text, lang).forEach((token) => {
      if (!token.word) {
        target.appendChild(document.createTextNode(token.text));
        return;
      }
      const span = document.createElement("span");
      span.className = "lm-word";
      span.textContent = token.text;
      span.dataset.word = token.text;
      span.dataset.lang = lang || state.settings.learningLang;
      const isSaved = saved.has(token.text.trim().toLowerCase());
      span.classList.toggle("lm-saved", isSaved);
      span.classList.toggle("lm-rare", !isSaved && !!state.settings.highlightRare && !lmIsCommonWord(token.text, span.dataset.lang));
      target.appendChild(span);
    });
    if (typeof lmSubtitlePhrases !== "undefined") lmSubtitlePhrases.link(target, lang);
  }

  function japaneseForWord(word) {
    return languageMatches(word?.dataset.lang, "ja") ? lmJapaneseUi.tokenFrom(word) : undefined;
  }

  function isSavedJapanese(analysis) {
    const normalize = (value) => String(value || "").normalize("NFKC").trim().toLowerCase();
    const kana = (value) => normalize(value).replace(/[ァ-ヶ]/g, (letter) => String.fromCharCode(letter.charCodeAt(0) - 0x60));
    return state.vocab.some((item) => {
      if (!languageMatches(item.lang, "ja")) return false;
      if (!item.japanese) return [analysis.lemma, analysis.surface].some((word) => word && normalize(item.word) === normalize(word));
      if (normalize(item.japanese.lemma || item.word) !== normalize(analysis.lemma || analysis.surface)) return false;
      const storedReading = kana(item.japanese.baseReading || item.japanese.reading);
      const currentReading = kana(analysis.baseReading || analysis.reading);
      if ((storedReading || currentReading) && storedReading !== currentReading) return false;
      return !item.japanese.entryId || !analysis.entryId || item.japanese.entryId === analysis.entryId;
    });
  }

  function onPhraseSelection(ev) {
    if (!state.settings.enabled || state.adActive || ev.target === ui.phraseButton || ui.dict?.contains(ev.target)) return;
    const selected = [ui.subs, ui.panel].map((root) => lmJapaneseUi.selectionFrom(root, document.getSelection?.())).find((item) => item && item.isPhrase && languageMatches(item.lang, "ja"));
    if (!selected) { ui.phraseButton.hidden = true; ui.phraseSelection = null; return; }
    const selection = document.getSelection();
    const node = selection.anchorNode?.nodeType === 1 ? selection.anchorNode : selection.anchorNode?.parentElement;
    const anchor = node?.closest(".lm-word") || node?.querySelector(".lm-word");
    if (!anchor || !isPrimeWord(anchor)) return;
    hideDict();
    const cue = state.cues[Number(anchor.closest("[data-index]")?.dataset.index ?? state.activeIndex)];
    ui.phraseSelection = { ...selected, anchor, context: cue?.text || "" };
    ui.phraseButton.classList.toggle("lm-prime-panel-popup", ui.panel.contains(anchor));
    ui.phraseButton.textContent = `查询词组：${selected.surface.length > 20 ? selected.surface.slice(0, 20) + "…" : selected.surface}`;
    ui.phraseButton.hidden = false;
    const rect = selection.getRangeAt(0).getBoundingClientRect();
    const button = ui.phraseButton.getBoundingClientRect();
    const right = ui.splitVideo && !ui.panel.contains(anchor) ? ui.panel.getBoundingClientRect().left : window.innerWidth;
    ui.phraseButton.style.left = `${Math.max(8, Math.min(rect.left, right - button.width - 8))}px`;
    ui.phraseButton.style.top = `${Math.max(8, Math.min(rect.bottom + 8, window.innerHeight - button.height - 8))}px`;
  }

  function syncWordMarkers(words) {
    const saved = new Set(state.vocab.map((item) => `${item.lang}:${item.word.trim().toLowerCase()}`));
    for (const word of words || [ui.subs, ui.panel].flatMap(root => Array.from(root?.querySelectorAll(".lm-word") || []))) {
      const japanese = japaneseForWord(word);
      const isSaved = japanese ? isSavedJapanese(japanese) : saved.has(`${word.dataset.lang}:${word.dataset.word.trim().toLowerCase()}`);
      word.classList.toggle("lm-saved", isSaved);
      word.classList.toggle("lm-known", japanese && lmJapaneseUi.isKnown(japanese, state.known));
      const rare = japanese ? japanese.common === false && !japanese.grammar : !lmIsCommonWord(word.dataset.word, word.dataset.lang);
      word.classList.toggle("lm-rare", !isSaved && !!state.settings.highlightRare && rare);
    }
  }

  function currentIndex(ms) {
    if (!state.fullTrack && liveSample && !liveSample.seekUntil && ms >= liveSample.at && ms < liveSample.at + liveLookaheadMs) {
      if (liveSample.index >= 0 || navigationIndex(ms) === navigationIndex(liveSample.at)) return liveSample.index;
    }
    for (let i = navigationIndex(ms); i >= 0; i--) {
      if (ms < state.cues[i].end) return i;
      if (!state.fullTrack) break; // Recorded live intervals do not overlap.
    }
    return -1;
  }

  function navigationIndex(ms) {
    return lmPrimeTimeline.navigationIndex(state.cues, ms);
  }

  function renderCurrent(video = videoEl(), ms) {
    if (!ui.learningLine) return;
    ms ??= subtitleTimeMs(video);
    if (state.adActive) return;
    const idx = video ? currentIndex(ms) : -1;
    state.activeIndex = idx;
    state.index = idx >= 0 ? idx : video ? navigationIndex(ms) : -1;
    const cue = state.cues[idx];
    const task = state.translationTask;
    if (cue && task?.token === state.token && task.retryAt && Date.now() >= task.retryAt &&
        state.settings.enabled && state.settings.showNative) {
      state.translationTask = null;
      translateCues(state.cues, state.token);
    }
    const native = state.native[idx] || "";
    ui.learningLine.classList.toggle("lm-hidden", !state.settings.showLearning || !cue);
    ui.nativeLine.classList.toggle("lm-hidden", !state.settings.showNative || !native);
    if (cue) renderWords(ui.learningLine, cue.text, state.trackLang || state.settings.learningLang, true, cue.ruby);
    const from = state.trackLang || state.settings.learningLang;
    const to = state.settings.nativeLang;
    if (cue && /^(ja|en)(?:-|$)/i.test(from) && typeof lmCreateDictSession === "function") {
      dictionarySession ||= lmCreateDictSession(send);
      const windowKey = JSON.stringify([idx, cue.text, state.cues[idx + 1]?.text, from, to]);
      dictionarySession.preload(windowKey, () => [ui.learningLine, ui.cueRows?.[idx + 1]?.querySelector(".lm-cue-learning")],
        el => dictionaryQuery(el).query,
        () => state.settings.enabled && !document.hidden && !state.adActive && state.activeIndex === idx && state.cues[idx] === cue &&
          state.settings.nativeLang === to && (state.trackLang || state.settings.learningLang) === from);
    }
    if (native) renderWords(ui.nativeLine, native, state.settings.nativeLang, state.settings.nativeInteractive);
    if (hoverWord && (!hoverWord.isConnected || hoverWord.closest(".lm-hidden"))) hideDict();
    else if (dictOpen()) placeDict(hoverWord);
    const active = ui.cueRows[idx];
    if (ui.activeRow !== active || (idx >= 0 && !active && state.followTranscript)) {
      ui.activeRow?.classList.remove("active");
      active?.classList.add("active");
      ui.activeRow = active;
      followCurrentCue();
    }
  }

  function renderPanel(from = 0) {
    // A programme track can arrive before the player adds a video element.
    // Keep its data until mount creates the UI instead of aborting startup.
    if (!ui.panelBody) return;
    syncArchiveButton();
    const windowed = typeof lmCreateTranscriptWindow === "function" && lmCreateTranscriptWindow.needed(state.cues.length);
    // A late cue can be inserted before the line being read. Also retain that
    // line when a growing live transcript first switches to windowed rows.
    const scroll = ui.panelBody.scrollTop;
    let anchor;
    if (windowed && !state.followTranscript && scroll > 0 && ui.panelBody.clientHeight) {
      const top = ui.panelBody.getBoundingClientRect().top;
      for (const row of ui.panelBody.querySelectorAll(".lm-cue")) {
        const rect = row.getBoundingClientRect();
        if (rect.bottom <= top) continue;
        const index = Number(row.dataset.index);
        if (!ui.transcriptWindow || from <= index) anchor = { cue: row._lmCue, offset: rect.top - top };
        break;
      }
    }
    if (ui.transcriptWindow && (!windowed || ui.transcriptWindow.cues !== state.cues)) {
      ui.transcriptWindow.destroy();
      ui.transcriptWindow = null;
      ui.cueRows = [];
    }
    if (!state.cues.length) {
      for (const row of ui.cueRows) releaseRow(row);
      ui.panelBody.innerHTML = `<div class="lm-empty">${escapeHtml(state.statusText)}</div>`;
      ui.cueRows = [];
      ui.activeRow = null;
      ui.panelScrollTop = ui.panelBody.scrollTop;
      if (hoverWord && !hoverWord.isConnected) hideDict();
      return;
    }
    if (!ui.cueRows.length) ui.panelBody.replaceChildren();
    function renderRow(i, row) {
      const lang = state.trackLang || state.settings.learningLang;
      const supported = ui.shadow && lmShadowing.supported(lang);
      const cue = state.cues[i];
      if (!row) {
        row = document.createElement("div");
        row.className = "lm-cue";
        const time = document.createElement("div");
        time.className = "lm-cue-time";
        const learning = document.createElement("div");
        learning.className = "lm-cue-learning";
        row.append(time, learning);
        if (typeof lmSentenceButton === "function") row.append(lmSentenceButton(() => {
          const selected = state.cues[i];
          if (!selected) return null;
          return { text: selected.text, translation: state.native[i] || "", start: selected.start,
            video: location.origin + location.pathname, title: document.title, lang: state.trackLang || state.settings.learningLang, nativeLang: state.settings.nativeLang };
        }));
        ui.cueRows[i] = row;
        ui.rowObserver?.observe(row);
      }
      row.classList.toggle("active", i === state.activeIndex);
      row.dataset.seek = String(cue.start);
      row.dataset.index = String(i);
      if (ui.shadow) {
        let practice = row.querySelector("[data-shadow-cue]");
        if (supported && !practice) {
          practice = document.createElement("button");
          practice.type = "button";
          practice.dataset.shadowCue = String(i);
          practice.textContent = "跟读";
          row.append(practice);
        }
        if (practice) {
          practice.hidden = !supported;
          practice.setAttribute("aria-label", "跟读 " + formatTime(cue.start) + " 这句");
        }
        row.classList.toggle("lm-shadow-cue-row", supported);
      }
      row.querySelector(".lm-cue-time").textContent = formatTime(cue.start);
      if (row._lmCue !== cue) {
        row._lmCue = cue;
        row.style.minHeight = "";
      }
      renderWords(row.querySelector(".lm-cue-learning"), cue.text, lang, !ui.rowObserver || !!row._lmInteractive, cue.ruby);
      renderNativeCue(i);
      if (i === state.activeIndex) ui.activeRow = row;
      return row;
    }
    if (windowed) {
      if (!ui.transcriptWindow) {
        ui.cueRows.forEach(releaseRow);
        ui.cueRows = [];
        ui.panelBody.replaceChildren();
        ui.transcriptWindow = lmCreateTranscriptWindow({
          body: ui.panelBody, cues: state.cues, rows: ui.cueRows, render: renderRow, release: releaseRow,
          estimate: 105,
          keep: page => page.contains(hoverWord),
          shifted() { ui.panelScrollTop = ui.panelBody.scrollTop; },
          resized: followCurrentCue
        });
      }
      ui.transcriptWindow.update(from);
    } else {
      for (let i = Math.min(from, ui.cueRows.length); i < state.cues.length; i++) {
        const row = ui.cueRows[i];
        const updated = renderRow(i, row);
        if (!row) ui.panelBody.appendChild(updated);
      }
      while (ui.cueRows.length > state.cues.length) {
        const row = ui.cueRows.pop();
        releaseRow(row);
        row.remove();
      }
    }
    ui.activeRow = ui.cueRows[state.activeIndex];
    const readIndex = anchor ? state.cues.indexOf(anchor.cue) : -1;
    if (readIndex >= 0) {
      ui.transcriptWindow.ensure(readIndex);
      ui.panelBody.scrollTop += ui.cueRows[readIndex].getBoundingClientRect().top -
        ui.panelBody.getBoundingClientRect().top - anchor.offset;
    } else if (ui.panelBody.scrollTop !== scroll) ui.panelBody.scrollTop = scroll;
    ui.transcriptWindow?.scroll();
    ui.panelScrollTop = ui.panelBody.scrollTop;
    if (hoverWord && (!hoverWord.isConnected || hoverWord.closest(".lm-hidden"))) hideDict();
    else if (dictOpen()) placeDict(hoverWord);
    followCurrentCue();
  }

  function setRowInteractive(row, interactive) {
    if (!!row._lmInteractive === interactive) return;
    if (!interactive) {
      const selection = document.getSelection?.();
      if (row.contains(hoverWord) || (selection && !selection.isCollapsed && (row.contains(selection.anchorNode) || row.contains(selection.focusNode)))) return;
      // Keep the row height when dropping its offscreen word and ruby nodes.
      if (row.offsetHeight) row.style.minHeight = `${row.offsetHeight}px`;
    }
    const index = Number(row.dataset.index);
    const cue = state.cues[index];
    if (!cue) return;
    row._lmInteractive = interactive;
    if (interactive) row.style.minHeight = "";
    renderWords(row.querySelector(".lm-cue-learning"), cue.text, state.trackLang || state.settings.learningLang, interactive, cue.ruby);
    renderNativeCue(index);
  }

  function releaseRow(row) {
    if (row === ui.activeRow) ui.activeRow = null;
    ui.rowObserver?.unobserve(row);
    lmJapaneseClient.invalidate(row.querySelector(".lm-cue-learning"));
    const translation = row.querySelector(".lm-cue-native");
    if (translation) lmJapaneseClient.invalidate(translation);
  }

  function renderNativeCue(index) {
    const row = ui.cueRows?.[index];
    if (!row) return;
    let native = row.querySelector(".lm-cue-native");
    if (!state.settings.showNative || !state.native[index]) {
      if (native) { lmJapaneseClient.invalidate(native); native.remove(); }
      return;
    }
    if (!native) {
      native = document.createElement("div");
      native.className = "lm-cue-native";
      row.appendChild(native);
    }
    renderWords(native, state.native[index], state.settings.nativeLang,
      state.settings.nativeInteractive && (!ui.rowObserver || !!row._lmInteractive));
  }

  function formatTime(ms) {
    const total = Math.max(0, Math.floor(ms / 1000));
    return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
  }

  function subtitleToMedia(ms) {
    return state.trackClock === "media" ? ms : playback.timeline.toMedia(Math.max(0, ms));
  }

  function seekTo(ms, play) {
    const video = videoEl();
    contentTimeMs(video);
    if (!video || state.adActive) return;
    ui.shadow?.interrupt();
    const target = subtitleToMedia(ms);
    if (!Number.isFinite(target)) return;
    video.currentTime = Math.max(0, target / 1000 + 0.01);
    resetPlaybackClock();
    if (play) video.play().catch(() => {});
    else video.pause();
    renderCurrent();
    setTranscriptFollow(true);
  }

  async function translateCues(cues, token) {
    if (!state.settings.showNative) return;
    const language = state.settings.nativeLang;
    if (state.translationTask?.token === token && state.translationTask.cues === cues && state.translationTask.language === language) return state.translationTask.promise;
    const job = { cues, token, language, promise: null, busy: 0, retryAt: 0 };
    liveQueue.clear();
    state.translationTask = job;
    // A temporary hide or a provider outage should not erase finished lines.
    state.native = cues.map((_, index) => state.native[index] || "");
    const size = 30;
    const original = cues.slice();
    const remaining = Array.from({ length: Math.ceil(original.length / size) }, (_, index) => index * size);
    const current = () => token === state.token && state.cues === cues && state.settings.enabled && state.settings.showNative && language === state.settings.nativeLang;
    const worker = async () => {
      while (remaining.length && current() && state.translationTask === job && !job.retryAt) {
        // Re-evaluate the playback position before every batch so a seek to a
        // later scene never waits behind the entire beginning of the film.
        const near = Math.floor(Math.max(0, state.activeIndex >= 0 ? state.activeIndex : state.index) / size) * size;
        remaining.sort((a, b) => Math.abs(a - near) - Math.abs(b - near) || b - a);
        const start = remaining.shift();
        const slice = original.slice(start, start + size).filter((cue, offset) =>
          !state.native[cues[start + offset] === cue ? start + offset : cues.indexOf(cue)]);
        if (!slice.length) continue;
        job.busy++;
        const failed = await translateBatch(slice, start, token);
        job.busy--;
        // Do not fan one outage out into retries for a whole movie. Resume
        // from the new playhead and skip successful rows after the cooldown.
        if (failed && current()) job.retryAt = Date.now() + 30000;
      }
      if (current() && !liveTimer) drainLiveTranslations();
    };
    job.promise = Promise.all([worker(), worker()]);
    return job.promise;
  }

  async function translateBatch(slice, start, token) {
    const from = state.trackLang || state.settings.learningLang, to = state.settings.nativeLang;
    const current = () => token === state.token && state.settings.enabled && state.settings.showNative && to === state.settings.nativeLang;
    const lines = slice.map(cue => cue.text);
    // Live replay can insert earlier lines while this request is pending.
    // A stale result may only follow the same, unedited cue to its new index.
    function rowOf(i) {
      if (slice[i].text !== lines[i]) return -1;
      return state.cues[start + i] === slice[i] ? start + i : state.cues.indexOf(slice[i]);
    }
    function publish(i, value) {
      const row = rowOf(i);
      if (row < 0 || state.native[row]) return;
      state.native[row] = value;
      renderNativeCue(row);
      if (row === state.activeIndex) renderCurrent();
    }
    const missing = [];
    if (lines.length > 1) {
      const response = await send("LM_TRANSLATE_CUES", { lines, from, to });
      if (!current()) return;
      const values = response.ok && response.translations?.length === lines.length ? response.translations : [];
      slice.forEach((_, i) => values[i] ? publish(i, values[i]) : missing.push(i));
      missing.sort((a, b) => Math.abs(rowOf(a) - state.activeIndex) - Math.abs(rowOf(b) - state.activeIndex));
    } else missing.push(0);
    // Single live captions need no markers. Repair any ambiguous batch rows
    // one by one in this worker, without delaying the valid translations.
    let failures = 0;
    for (const i of missing) {
      if (!current()) return;
      const row = rowOf(i);
      if (row < 0 || state.native[row]) continue;
      const response = await send("LM_TRANSLATE", { text: lines[i], from, to });
      if (!current()) return;
      if (response.ok && response.result?.text) {
        failures = 0;
        publish(i, response.result.text);
      } else if (++failures >= 2) break;
    }
    followCurrentCue();
    return failures >= 2 || (lines.length === 1 && failures > 0);
  }

  // DOM and growing TextTracks deliver new lines after the initial batch.
  // Only translate new objects and coalesce rapid subtitle edits.
  const liveQueue = new Set();
  let liveWorkers = 0;
  let liveTimer;
  function queueLiveTranslation(cue) {
    if (!state.settings.showNative || !cue || state.native[state.cues.indexOf(cue)]) return;
    liveQueue.add(cue);
    if (!liveTimer) liveTimer = setTimeout(() => {
      liveTimer = null;
      drainLiveTranslations();
    }, 100);
  }

  function drainLiveTranslations() {
    const busy = state.translationTask?.token === state.token ? state.translationTask.busy : 0;
    while (liveQueue.size && liveWorkers + busy < 2) {
      const slice = [...liveQueue].slice(0, 12);
      for (const cue of slice) liveQueue.delete(cue);
      if (!state.settings.enabled || !state.settings.showNative) continue;
      const pending = slice.filter(cue => {
        const row = state.cues.indexOf(cue);
        return row >= 0 && !state.native[row];
      });
      if (!pending.length) continue;
      liveWorkers++;
      translateBatch(pending, state.cues.indexOf(pending[0]), state.token).finally(() => {
        liveWorkers--;
        drainLiveTranslations();
      });
    }
  }

  function enrichCue(index, source) {
    const cue = state.cues[index];
    if (!cue || cue.originalText !== undefined || !source.ruby) return false;
    const before = cue.text;
    if (!lmCaptionContent.applyRuby(cue, source, { restore: true })) return false;
    if (before !== cue.text) {
      // translateBatch also checks the original text before publishing, so a
      // pending response for the flattened line cannot overwrite the repair.
      state.native[index] = "";
      queueLiveTranslation(cue);
    }
    return true;
  }

  function retainTrackRuby(incoming, lang, clock) {
    // resetEpisode/clearSubtitles discard the old rows. Only transfer within
    // this session and language, accounting for inserted ads on TextTracks.
    if (!languageMatches(lang, "ja") || !languageMatches(state.trackLang || state.settings.learningLang, "ja")) return;
    const convert = state.trackClock === clock ? value => value :
      clock === "media" ? playback.timeline.toMedia : playback.timeline.toContent;
    let first = 0;
    for (const sample of state.cues) {
      if (!sample.ruby || sample.originalText !== undefined) continue;
      const start = convert(sample.start), end = convert(sample.end);
      while (first < incoming.length && incoming[first].end <= start) first++;
      let best = null, overlap = 0;
      for (let i = first; i < incoming.length && incoming[i].start < end; i++) {
        const cue = incoming[i];
        const duration = Math.min(end, cue.end) - Math.max(start, cue.start);
        if (duration <= 0 || duration < overlap || !lmPrimeTimeline.sameCaption(cue, sample)) continue;
        best = duration === overlap ? null : cue;
        overlap = duration;
      }
      if (best) lmCaptionContent.applyRuby(best, sample, { restore: true, fillOnly: true });
    }
  }

  function syncTextTracks(video = videoEl()) {
    if (!state.settings.enabled || state.adActive || !video?.textTracks || (state.fullTrack && !state.textTrack && !state.provisionalTrack)) return;
    const candidates = Array.from(video.textTracks).filter(track =>
      (!track.kind || track.kind === "subtitles" || track.kind === "captions") &&
      languageMatches(track.language, state.settings.learningLang) && track.cues?.length &&
      !(track === playback.previousTrack?.track && track.cues[0] === playback.previousTrack.first));
    candidates.sort((a, b) => Number(b.mode === "showing") - Number(a.mode === "showing"));
    const track = candidates[0];
    if (!track) return;
    const list = track.cues;
    const first = list[0], last = list[list.length - 1];
    const previous = state.textTrack;
    const same = previous?.track === track;
    if (same && previous.size === list.length && previous.first === first && previous.last === last &&
        previous.text === last.text && previous.end === last.endTime) return;

    // Most additions append to a growing track. A sliding window or a seek
    // can also fill earlier holes, so merge those by timestamp instead.
    const appended = same && list.length > previous.size && first === previous.first && list[previous.size - 1] === previous.last;
    const incoming = [];
    for (let i = appended ? previous.size : 0; i < list.length; i++) {
      const cue = list[i];
      const start = cue.startTime * 1000, end = cue.endTime * 1000;
      const content = lmCaptionContent.markup(cue.text);
      if (content.text && Number.isFinite(start) && Number.isFinite(end) && end > start) incoming.push({ start, end, ...content });
    }
    if (!incoming.length) return;
    state.textTrack = { track, first, last, size: list.length, text: last.text, end: last.endTime };
    if (!same) {
      incoming.sort((a, b) => a.start - b.start);
      retainTrackRuby(incoming, track.language, "media");
      state.fullTrack = true;
      state.episodeTrack = state.provisionalTrack = false;
      state.trackClock = "media";
      state.token += 1;
      liveSample = null;
      state.cues = incoming;
      state.trackLang = track.language;
      state.native = [];
      renderPanel();
      renderCurrent();
      translateCues(state.cues, state.token);
      return;
    }
    let changedFrom = Infinity;
    for (const cue of incoming) {
      let index = navigationIndex(cue.start);
      const existing = state.cues[index];
      const replace = existing?.start === cue.start;
      if (replace && lmPrimeTimeline.sameCaption(existing, cue)) {
        existing.end = cue.end;
        if (enrichCue(index, cue)) changedFrom = Math.min(changedFrom, index);
        continue;
      }
      if (!replace) index++;
      state.cues.splice(index, Number(replace), cue);
      state.native.splice(index, Number(replace), "");
      changedFrom = Math.min(changedFrom, index);
      queueLiveTranslation(cue);
    }
    if (Number.isFinite(changedFrom)) {
      renderPanel(changedFrom);
      renderCurrent();
    }
  }

  function scrapeLiveCaption(video = videoEl(), now) {
    if (!video || video.seeking || !state.settings.enabled) return;
    now ??= contentTimeMs(video);
    if (state.adActive) return;
    // A plain track can arrive before the player lays out its native ruby.
    // Only enrich a matching line. Never replace confirmed timing.
    const enrich = state.fullTrack && !state.provisionalTrack;
    if (enrich && !languageMatches(state.trackLang, "ja")) return;
    if (!enrich) state.trackClock = "content";
    const index = state.fullTrack ? currentIndex(state.trackClock === "media" ? video.currentTime * 1000 : now) : -1;
    const active = state.cues[index];
    if (enrich) {
      // A confirmed track already drives playback. Check the overlay just
      // once per new line or native caption mutation, not on every poll.
      if (!active || (ui.liveRoot && ui.lastRubyCue === active)) return;
      ui.lastRubyCue = active;
    }
    const player = video.closest("#dv-web-player, .dv-player-fullscreen") || document;
    const container = video.closest(".atvwebplayersdk-player-container") || player;
    const parts = new Map();
    let layer;
    for (const node of container.querySelectorAll(liveSelector)) {
      if (node.closest("#lm-root, .lm-prime-panel, .lm-dict, .lm-toolbar") || node.parentElement?.closest(liveSelector)) continue;
      if (!elementVisible(node, true)) continue;
      const lang = node.getAttribute("lang") || node.closest(".atvwebplayersdk-captions-overlay")?.getAttribute("lang");
      if (lang && !languageMatches(lang, state.settings.learningLang)) continue;
      const part = lmCaptionContent.dom(node);
      if (!part.text) continue;
      const owner = node.closest(".atvwebplayersdk-captions-overlay, .atvwebplayersdk-player-container") || container;
      if (layer && layer !== owner) continue;
      layer = owner;
      if (!parts.has(part.text)) parts.set(part.text, part);
      else if (part.ruby) lmCaptionContent.applyRuby(parts.get(part.text), part);
    }
    const source = lmCaptionContent.join([...parts.values()]);
    const { text, ruby } = source;
    if (enrich || (state.provisionalTrack && lmPrimeTimeline.sameCaption(active, source))) {
      const before = active?.text;
      if (enrichCue(index, source)) {
        const row = ui.cueRows?.[index];
        if (row) renderWords(row.querySelector(".lm-cue-learning"), active.text, state.trackLang, !ui.rowObserver || !!row._lmInteractive, active.ruby);
        if (before !== active.text) renderNativeCue(index);
        renderCurrent(video);
      }
      return;
    }
    if (state.provisionalTrack) {
      // Standalone subtitle responses may belong to a trailer. A visible
      // native line has priority until playback resources confirm the track.
      if (!text) return;
      clearSubtitles("正在读取画面字幕…");
    }
    recordLiveCaption(video, now, text, ruby);
  }

  function watchLiveCaptions(video) {
    if (typeof MutationObserver !== "function") return;
    const player = video?.closest("#dv-web-player, .dv-player-fullscreen");
    const enrich = state.fullTrack && !state.provisionalTrack;
    let root = null;
    if (state.settings.enabled && player) {
      if (!enrich) root = player.querySelector(".atvwebplayersdk-player-container") || player.querySelector(".atvwebplayersdk-captions-overlay");
      else if (languageMatches(state.trackLang, "ja")) root = player.querySelector(".atvwebplayersdk-captions-overlay");
    }
    if (root === ui.liveRoot) return;
    ui.liveObserver?.disconnect();
    ui.liveRoot = root;
    ui.lastRubyCue = null;
    if (!root) return;
    // Prime both edits text in place and replaces the whole subtitle subtree.
    // Sample the settled DOM once per batch, even for lines shorter than a poll.
    const containsCaption = node => node.nodeType === 1 && (node.matches(liveSelector) || node.querySelector(liveSelector));
    ui.liveObserver = new MutationObserver(records => {
      const touched = records.some(record => {
        const target = record.target.nodeType === 1 ? record.target : record.target.parentElement;
        return target?.closest(liveSelector) || [...record.addedNodes, ...record.removedNodes].some(containsCaption);
      });
      if (touched) {
        ui.lastRubyCue = null;
        scrapeLiveCaption();
      }
    });
    ui.liveObserver.observe(root, { childList: true, characterData: true, subtree: true });
  }

  function recordLiveCaption(video, now, text, ruby) {
    if (playback.staleCaption) {
      if (performance.now() < playback.staleUntil && lmPrimeTimeline.sameCaptionText(text, playback.staleCaption)) return;
      playback.staleCaption = "";
    }
    const last = liveSample;
    if (last?.seekUntil) {
      // Prime can leave the previous frame on screen while a seek settles.
      // Keep the row already recorded here until the native line catches up.
      const cached = state.cues[navigationIndex(now)];
      const inside = cached && now < cached.end;
      const oldFrame = text && lmPrimeTimeline.sameCaptionText(state.cues[last.index]?.text, text);
      if ((oldFrame || !text) && (inside || performance.now() < last.seekUntil) &&
          !(inside && lmPrimeTimeline.sameCaptionText(cached.text, text))) return;
    }
    liveSample = lmPrimeTimeline.recordLiveCaption(state.cues, state.native,
      last?.seekUntil ? null : last, now, text, liveLookaheadMs, ruby);
    const { index, changed } = liveSample;
    if (changed) {
      renderPanel(index);
      queueLiveTranslation(state.cues[index]);
    }
    if (changed || index !== last?.index || last?.seekUntil) renderCurrent(video, now);
  }

  function languageMatches(actual, expected) {
    return !!actual && String(actual).toLowerCase().split(/[-_]/)[0] === String(expected).toLowerCase().split(/[-_]/)[0];
  }

  function applyTrack(text, language = "", role = "") {
    contentTimeMs();
    if (!state.settings.enabled || state.adActive) return;
    if (state.episodeTrack && role && (role !== "content" || !/\bruby\b/i.test(text))) return;
    if (role === "unknown" && state.cues.length) return;
    let parsed;
    try {
      parsed = parseTrack(text);
    } catch (err) {
      state.statusText = "字幕文件已下载，但格式无法解析。";
      renderPanel();
      return;
    }
    const lang = parsed.lang || language;
    if (role === "unknown" && !lang) return;
    if (lang && !languageMatches(lang, state.settings.learningLang)) return;
    if (!parsed.cues.length) {
      if (!state.cues.length) {
        state.statusText = "字幕文件未包含可用时间轴，正在尝试读取画面字幕。";
        renderPanel();
      }
      return;
    }
    // A preloaded next episode can arrive while watching the current one.
    // Check multiple live timestamps before replacing a running transcript.
    if (!state.fullTrack && state.cues.length >= 3 && role === "content") {
      const recent = state.cues.slice(-6);
      if (!recent.some(sample => parsed.cues.some(cue =>
        cue.start <= sample.end + 1000 && cue.end >= sample.start - 1000 &&
        lmPrimeTimeline.sameCaption(cue, sample)))) return;
    }
    // The player fetch observer and an explicit pull can deliver the same
    // track. Keep already translated text and hovered native-word anchors.
    if (state.fullTrack && state.trackClock === "content" && languageMatches(state.trackLang, lang || state.settings.learningLang) &&
        parsed.cues.length === state.cues.length && parsed.cues.every((cue, index) => {
          const previous = state.cues[index];
          return cue.start === previous.start && cue.end === previous.end && lmPrimeTimeline.sameCaption(cue, previous);
        })) {
      let changedFrom = Infinity;
      parsed.cues.forEach((cue, index) => {
        if (enrichCue(index, cue)) changedFrom = Math.min(changedFrom, index);
      });
      if (Number.isFinite(changedFrom)) {
        renderPanel(changedFrom);
        renderCurrent();
      }
      if (role === "content") {
        state.episodeTrack = true;
        state.provisionalTrack = false;
        if (ui.archiveButton) syncArchiveButton();
      }
      return;
    }
    if (state.episodeTrack && role) return;
    retainTrackRuby(parsed.cues, lang || state.settings.learningLang, "content");
    state.fullTrack = true;
    state.textTrack = null;
    liveSample = null;
    state.episodeTrack = role === "content";
    state.provisionalTrack = role === "unknown";
    state.trackClock = "content";
    state.token += 1;
    state.cues = parsed.cues;
    state.trackLang = lang || state.settings.learningLang;
    state.native = [];
    renderPanel();
    renderCurrent();
    translateCues(parsed.cues, state.token);
  }

  function placeDict(anchor) {
    const width = ui.splitVideo && !ui.panel.contains(anchor) ? ui.panel.getBoundingClientRect().left : window.innerWidth;
    if (typeof lmPlaceDictionary === "function") {
      lmPlaceDictionary(ui.dict, anchor, { width, height: window.innerHeight });
      return;
    }
    const word = anchor.getBoundingClientRect();
    const card = ui.dict.getBoundingClientRect();
    const margin = 8;
    let left = word.left;
    if (left + card.width > width - margin) left = width - card.width - margin;
    if (left < margin) left = margin;
    let top = word.bottom + 6;
    if (top + card.height > window.innerHeight - margin) top = Math.max(margin, word.top - card.height - 6);
    ui.dict.style.left = `${Math.round(left)}px`;
    ui.dict.style.top = `${Math.round(top)}px`;
  }

  function dictionaryQuery(wordEl, phrase = null) {
    const word = phrase?.surface || wordEl.dataset.word;
    const from = wordEl.dataset.lang || state.settings.learningLang;
    const japaneseHint = languageMatches(from, "ja") ? phrase ? phrase.hint || { surface: word, isPhrase: !phrase.lookupForm } : japaneseForWord(wordEl) : undefined;
    const cueIndex = Number(wordEl.closest("[data-index]")?.dataset.index ?? (state.activeIndex >= 0 ? state.activeIndex : state.index));
    const cue = state.cues[cueIndex];
    const context = phrase?.context || cue?.text || "";
    const query = { word, from, to: state.settings.nativeLang, context, staged: true, ...(japaneseHint ? { japanese: japaneseHint } : {}) };
    return { query, cue, cueIndex, japaneseHint };
  }

  async function showDict(wordEl, phrase = null, brief = false) {
    contentTimeMs();
    if (!state.settings.enabled || state.adActive || !wordEl?.isConnected) return;
    if (typeof lmJapaneseUi !== "undefined") lmJapaneseUi.stopPronunciation();
    ui.phraseActive = Boolean(phrase && !phrase.group);
    clearTimeout(hoverTimer); clearTimeout(hideTimer); pendingHoverWord = null;
    hoverWord?.classList.remove("lm-word-active");
    hoverWord = wordEl;
    hoverWord.classList.add("lm-word-active");
    const token = ++lookupToken;
    const { query, cue, cueIndex, japaneseHint } = dictionaryQuery(wordEl, phrase);
    const { word, from, context } = query;
    if (!dictionarySession && typeof lmCreateDictSession === "function") dictionarySession = lmCreateDictSession(send);
    brief = brief && /^(ja|en)(?:-|$)/i.test(from) && typeof lmWordCard !== "undefined";
    if (brief) query.brief = true;
    ui.dict.classList.toggle("lm-mini", brief);
    const cached = dictionarySession?.peek(query);
    const oldHeight = !brief && !cached && dictOpen() ? ui.dict.getBoundingClientRect().height : 0;
    delete ui.dict.dataset.anchorSide;
    ui.dict.classList.toggle("lm-prime-panel-popup", ui.panel.contains(wordEl));
    ui.dict.classList.remove("lm-hidden");
    const parent = ui.playerHost || document.documentElement;
    if (ui.dict.parentElement !== parent) parent.appendChild(ui.dict);
    ui.dict.scrollTop = 0;
    if (!cached) {
      const preview = dictionarySession?.preview(query);
      ui.dict.innerHTML = `<div class="lm-dict-word">${escapeHtml(word)}</div>${preview ? `<div class="lm-dict-trans">速译 · ${escapeHtml(preview)}</div>` : ""}<div class="lm-empty" role="status">正在查询…</div>`;
      placeDict(wordEl);
      ui.dict.style.minHeight = `${Math.min(oldHeight || (brief ? 80 : 140), parseFloat(ui.dict.style.maxHeight) || 560)}px`;
    }
    const res = cached || await (dictionarySession ? dictionarySession.lookup(query) : send("LM_LOOKUP", query));
    if (token !== lookupToken || hoverWord !== wordEl) return;
    ui.dict.style.minHeight = "";
    if (!wordEl.isConnected) {
      hideDict();
      return;
    }
    if (!res.ok) {
      ui.dict.innerHTML = `<div class="lm-dict-word">${escapeHtml(word)}</div><div class="lm-vocab-status" role="alert" data-error="true">${escapeHtml(res.error || "查询失败，请重试")}</div><button type="button" class="lm-chip" data-retry>重新查询</button>`;
      ui.dict.querySelector("[data-retry]").addEventListener("click", () => showDict(wordEl, phrase));
      placeDict(wordEl);
      return;
    }
    const data = res.result || { word, translation: "" };
    if (!phrase && typeof lmSubtitlePhrases !== "undefined") data.related = lmSubtitlePhrases.get(wordEl, query);
    const japanese = languageMatches(from, "ja") ? data.japanese || (phrase ? { surface: word, lemma: word, pos: "词组" } : japaneseHint) : undefined;
    const japaneseAudio = japanese && typeof lmJapaneseUi !== "undefined";
    const hasOriginal = Number.isFinite(cue?.start);
    const persistentJapanese = lmJapaneseClient.persistent(japanese);
    const saveForm = persistentJapanese?.lemma || word;
    const detailed = (/^en(?:-|$)/i.test(from) || japanese) && typeof lmWordCard !== "undefined";
    const entries = detailed ? "" : (data.entries || []).map((entry) => {
      const items = (entry.items || []).map((item, index) => `<div class="lm-entry"><div class="lm-gloss">${index + 1}. ${japanese && item.gloss ? "译文：" : ""}${escapeHtml(item.gloss || item.definition || "")}</div>${japanese && item.definition && item.gloss && item.definition !== item.gloss ? `<div class="lm-def">原文释义：${escapeHtml(item.definition)}</div>` : ""}${item.example ? `<div class="lm-ex">例：${escapeHtml(item.example)}</div>` : ""}</div>`).join("");
      return `<div class="lm-pos">${escapeHtml(entry.pos || "")}</div>${items}`;
    }).join("");
    ui.dict.innerHTML = brief ? lmWordCard.mini(data, japanese, state.settings.accent) : `
      <div class="lm-dict-head"><div><div class="lm-dict-word">${escapeHtml(data.word || word)}</div>${detailed && (data.summaryLabel || data.entries?.length) ? `<div class="lm-card-muted">${escapeHtml(data.summaryLabel || "词典首义 · 更多含义见下方")}</div>` : ""}<div class="lm-dict-trans">${escapeHtml(data.translation || "")}</div></div></div>
      ${japaneseAudio ? lmJapaneseUi.pronunciationHtml(japanese, data.pronunciation, hasOriginal) : String(from).toLowerCase().startsWith("en") ? `<div class="lm-accents">
        <button type="button" data-accent="us">美式<span class="lm-ipa">${escapeHtml(data.phoneticUs || data.phonetic || "")}</span></button>
        <button type="button" data-accent="uk">英式<span class="lm-ipa">${escapeHtml(data.phoneticUk || data.phonetic || "")}</span></button>
      </div>` : `<div class="lm-accents"><button type="button" data-accent="read">朗读<span class="lm-ipa">${escapeHtml(data.phonetic || "")}</span></button></div>`}
      ${japanese ? `<details class="lm-card-morphology"><summary>词形与语法 · ${escapeHtml(japanese.lemma || word)}</summary>${lmJapaneseUi.cardHtml(japanese)}</details>` : ""}
      ${detailed ? lmWordCard.html(data, context, from) : `${entries || `<div class="lm-dict-trans">${escapeHtml(data.translation || "暂无释义")}</div>`}<div class="lm-dict-context">${escapeHtml(context)}</div>`}
      <button type="button" class="lm-dict-save">加入生词本</button>
    `;
    const anchorWord = hoverWord;
    ui.dict.querySelector(".lm-open-full")?.addEventListener("click", () => showDict(anchorWord));
    ui.dict.querySelector(".lm-related")?.addEventListener("click", () =>
      showDict(anchorWord, { surface: data.related.form, lang: from, context: cue?.text, lookupForm: true }));
    const group = phrase?.group || japanese;
    if (!brief && group && typeof lmJapaneseUi !== "undefined") lmJapaneseUi.bindGroup?.(ui.dict, group, phrase?.hint?.partIndex ?? -1, index => {
      const hint = index < 0 ? null : { partIndex: index, groupStart: group.start, groupSurface: group.surface, ruby: group.ruby };
      showDict(wordEl, hint ? { surface: group.parts[index].surface, context: context, group, hint } : null);
    });
    if (japaneseAudio) lmJapaneseUi.bindPronunciation(ui.dict, {
      analysis: japanese, data: data.pronunciation, word, send,
      isCurrent: () => token === lookupToken,
      replay: hasOriginal ? () => seekTo(cue.start, true) : null
    });
    else ui.dict.querySelectorAll("[data-accent]").forEach((button) => {
      button.addEventListener("click", () => send("LM_PRONOUNCE", {
        text: word,
        tl: String(from).toLowerCase().startsWith("en") ? button.dataset.accent === "uk" ? "en-GB" : "en-US" : from,
        audioUrl: button.dataset.accent === "uk" ? data.audioUk : data.audioUs
      }).then((clip) => {
        if (!clip?.audio) { lmNotify(clip?.error || "未能播放读音，请重试", "error"); return; }
        const binary = atob(clip.audio);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
        const url = URL.createObjectURL(new Blob([bytes], { type: clip.mime || "audio/mpeg" }));
        const audio = new Audio(url);
        audio.onended = () => URL.revokeObjectURL(url);
        audio.play().catch(() => { URL.revokeObjectURL(url); lmNotify("未能播放读音，请重试", "error"); });
      }));
    });
    ui.vocabButton = lmBindVocabButton(ui.dict.querySelector(".lm-dict-save"), {
      word: saveForm,
      lang: from,
      initialVocab: state.vocabReady ? state.vocab : undefined,
      japanese: persistentJapanese,
      send,
      createItem: async () => ({
        word: saveForm,
        translation: data.translation || await data.wordTranslation || "",
        phonetic: data.phonetic || "",
        lang: from,
        nativeLang: state.settings.nativeLang,
        context,
        ...(persistentJapanese ? { japanese: persistentJapanese } : {}),
        videoTitle: document.title,
        videoUrl: location.href,
        time: cueTimeSeconds(cue)
      }),
      onChange: ({ saved, item }) => {
        state.vocab = state.vocab.filter((row) => row.id !== item?.id);
        if (saved) state.vocab.unshift(item);
        syncWordMarkers();
        if (hoverWord?.isConnected && dictOpen()) placeDict(hoverWord);
      }
    });
    if (detailed && (!brief || data.directWord)) {
      const vocabButton = ui.vocabButton;
      const contextTranslation = !phrase && cue && cue === state.cues[cueIndex] && cue.text === context &&
        languageMatches(from, state.trackLang || state.settings.learningLang) && query.to === state.settings.nativeLang
        ? state.native[cueIndex] || "" : "";
      lmWordCard.bind(ui.dict, {
        data, brief, context, contextTranslation, from, to: state.settings.nativeLang, send,
        isCurrent: () => token === lookupToken,
        onSaveMeaning: (meaning) => vocabButton.saveMeaning(meaning),
        onQuery: (surface) => showDict(wordEl, { surface, context, lookupForm: true }),
        onResize: () => { if (wordEl.isConnected && dictOpen()) placeDict(wordEl); }
      });
    }
    placeDict(wordEl);
  }

  function hideDict() {
    if (typeof lmJapaneseUi !== "undefined") lmJapaneseUi.stopPronunciation();
    clearTimeout(hoverTimer);
    clearTimeout(hideTimer);
    pendingHoverWord = null;
    hoverWord?.classList.remove("lm-word-active");
    hoverWord = null;
    ui.phraseActive = false;
    lookupToken += 1;
    ui.dict?.classList.add("lm-hidden");
  }

  function isPrimeWord(word) {
    return !!(state.settings.enabled && !state.adActive && word && (ui.subs?.contains(word) || ui.panel?.contains(word)));
  }

  function dictOpen() {
    return !!(hoverWord && ui.dict && !ui.dict.classList.contains("lm-hidden"));
  }

  function inDictZone(node) {
    return !!(node && (ui.dict?.contains(node) || hoverWord?.contains(node)));
  }

  function scheduleShow(wordEl) {
    clearTimeout(hideTimer);
    if (hoverWord === wordEl && dictOpen()) { clearTimeout(hoverTimer); pendingHoverWord = null; return; }
    if (pendingHoverWord === wordEl) return;
    clearTimeout(hoverTimer);
    pendingHoverWord = wordEl;
    // Require a deliberate pause, and keep the current card while crossing words.
    let delay = dictionarySession?.hoverDelay(dictionaryQuery(wordEl).query) ?? 200;
    if (delay && ui.panel?.contains(wordEl)) delay = 70;
    if (!delay) {
      showDict(wordEl, null, true);
      return;
    }
    hoverTimer = setTimeout(() => {
      pendingHoverWord = null;
      if (!wordEl.isConnected || !wordEl.matches(":hover") || wordEl.closest(".lm-hidden") || window.getSelection?.()?.isCollapsed === false) return;
      showDict(wordEl, null, true);
    }, delay);
  }

  function scheduleHide() {
    clearTimeout(hideTimer);
    hideTimer = setTimeout(() => {
      if (ui.dict?.contains(document.activeElement) && document.activeElement.matches("input, textarea")) return;
      if (ui.dict?.matches(":hover") || hoverWord?.matches(":hover")) return;
      if (isPrimeWord(document.querySelector(".lm-word:hover"))) return;
      hideDict();
    }, 260);
  }

  function onHover(ev) {
    if (ui.dict?.contains(ev.target)) {
      clearTimeout(hoverTimer);
      pendingHoverWord = null;
      clearTimeout(hideTimer);
      return;
    }
    if (ui.phraseActive || ui.phraseSelection || ui.phraseButton?.contains(ev.target)) return;
    const word = ev.target.closest?.(".lm-word");
    if (isPrimeWord(word) && !word.contains(ev.relatedTarget) && window.getSelection?.()?.isCollapsed !== false) scheduleShow(word);
  }

  function onLeave(ev) {
    const word = ev.target.closest?.(".lm-word");
    if (!isPrimeWord(word) && !ui.dict?.contains(ev.target)) return;
    const next = ev.relatedTarget;
    if (word && word.contains(next)) return;
    clearTimeout(hoverTimer);
    pendingHoverWord = null;
    if (inDictZone(next)) return;
    scheduleHide();
  }

  function onDictViewportChange(ev) {
    if (ev.type === "scroll" && ui.dict?.contains(ev.target)) return;
    hideDict();
    if (ui.phraseButton) ui.phraseButton.hidden = true;
    ui.phraseSelection = null;
  }

  function onWordClick(ev) {
    const word = ev.target.closest?.(".lm-word");
    if (isPrimeWord(word) && (!window.getSelection?.() || window.getSelection().isCollapsed)) {
      ev.preventDefault(); ev.stopPropagation();
      if (hoverWord !== word || !dictOpen() || ui.dict.classList.contains("lm-mini") || ui.phraseActive) showDict(word);
      return;
    }
    if (dictOpen() && !ui.dict.contains(ev.target) && !ui.phraseButton?.contains(ev.target)) hideDict();
  }

  function cueTimeSeconds(cue) {
    if (!cue) return contentTimeMs() / 1000;
    return (state.trackClock === "media" ? playback.timeline.toContent(cue.start) : cue.start) / 1000;
  }

  async function saveWord(word, context, lookup, lang = state.trackLang || state.settings.learningLang, japaneseHint, cue) {
    if (languageMatches(lang, "ja")) lang = "ja";
    const occurrence = { videoTitle: document.title, videoUrl: location.href, time: cueTimeSeconds(cue) };
    lmNotify("正在加入生词本…", "pending");
    const data = lookup || (await send("LM_LOOKUP", {
      word,
      from: lang,
      to: state.settings.nativeLang,
      context: context || "",
      ...(japaneseHint ? { japanese: japaneseHint } : {})
    })).result || {};
    const japanese = languageMatches(lang, "ja") ? lmJapaneseClient.persistent(data.japanese || japaneseHint) : undefined;
    const saveForm = japanese?.lemma || word;
    const saved = await send("LM_VOCAB_ADD", {
      item: {
        word: saveForm,
        translation: data.translation || "",
        phonetic: data.phonetic || "",
        lang,
        nativeLang: state.settings.nativeLang,
        context: context || "",
        ...(japanese ? { japanese } : {}),
        ...occurrence
      }
    });
    if (saved.ok && saved.item) {
      state.vocab = state.vocab.filter((item) => item.id !== saved.item.id);
      state.vocab.unshift(saved.item);
      syncWordMarkers();
      ui.vocabButton?.refresh();
      lmNotify(`已加入生词本：${saveForm}`);
    } else {
      lmNotify(saved.error || "加入生词本失败，请重试", "error");
    }
  }

  function isTyping(target) {
    const tag = target?.tagName || "";
    return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target?.isContentEditable;
  }

  function onKeyDown(ev) {
    if (ev.key === "Escape") ui.shadow?.interrupt();
    if (!state.settings.enabled || !ui.subs || ev.ctrlKey || ev.altKey || ev.metaKey || isTyping(ev.target) || !state.cues.length) return;
    contentTimeMs();
    if (state.adActive) return;
    const key = ev.key.toLowerCase();
    if (!["a", "s", "d"].includes(key)) return;
    ev.preventDefault();
    state.peeking = !!ev.repeat;
    ui.subs.classList.add("lm-peek");
    const idx = Math.min(state.cues.length - 1, Math.max(0, state.index + (key === "a" ? -1 : key === "d" ? 1 : 0)));
    const cue = key === "s" ? state.cues[Math.max(0, state.index)] : state.cues[idx];
    if (cue) seekTo(cue.start, !ev.repeat);
    if (ev.repeat) videoEl()?.pause();
  }

  function onKeyUp(ev) {
    if (ev.ctrlKey || ev.altKey || ev.metaKey || isTyping(ev.target) || !["a", "s", "d"].includes(ev.key.toLowerCase())) return;
    ui.subs?.classList.remove("lm-peek");
    contentTimeMs();
    if (state.peeking && state.settings.enabled && !state.adActive) videoEl()?.play().catch(() => {});
    state.peeking = false;
  }

  window.addEventListener("pagehide", () => ui.shadow?.reset());
  document.addEventListener("visibilitychange", () => { if (document.hidden) ui.shadow?.interrupt(); });
  document.addEventListener("fullscreenchange", mount);
  document.addEventListener("keydown", onKeyDown, true);
  document.addEventListener("keyup", onKeyUp, true);

  function resetPlaybackClock(event) {
    state.lastTickMs = null;
    if (liveSample) liveSample.seekUntil = performance.now() + liveLookaheadMs;
    if (playback.ad) playback.ad.continuous = false;
    if (event?.type === "seeked" && state.settings.enabled && !state.adActive) renderCurrent(event.target);
  }

  function onTick(video = videoEl(), ms, wasAd = state.adActive) {
    if (!video) return;
    ms ??= subtitleTimeMs(video);
    ui.shadow?.refresh();
    if (!state.settings.enabled || state.adActive) return;
    if (wasAd) syncSettings(video);
    const previous = state.cues[state.activeIndex];
    const elapsed = state.lastTickMs === null ? Infinity : ms - state.lastTickMs;
    if (state.settings.autoPause && !ui.shadow?.active() && !video.seeking && !state.peeking && !video.paused && previous && elapsed >= 0 && elapsed <= 1000 && state.lastTickMs < previous.end && ms >= previous.end) video.pause();
    state.lastTickMs = ms;
    const index = currentIndex(ms);
    if (wasAd || index !== state.activeIndex || (index < 0 && navigationIndex(ms) !== state.index)) renderCurrent(video, ms);
  }

  window.addEventListener("message", (event) => {
    if (event.source !== window) return;
    const msg = event.data;
    if (!msg || msg.source !== "linguamate-prime") return;
    checkPlaybackSession();
    if ((msg.scope && msg.scope !== playback.scope) || (msg.episode ?? 0) !== playback.episode) return;
    if (msg.type === "LM_PRIME_MPD" && msg.role === "content" && typeof msg.text === "string" && msg.text.length <= 5000000) {
      // Page Trusted Types may prohibit DOMParser in MAIN world. Parse the
      // observed XML in the extension's isolated world using the same parser.
      try {
        const manifest = lmPrimeManifest.parse(msg.text, { adActive: msg.adActive === true });
        if (manifest && installTimeline({ ...msg, ...manifest })) renderCurrent();
      } catch (_) { /* keep the observed ad clock if the manifest is unusable */ }
    }
    if (msg.type === "LM_PRIME_TIMELINE" && installTimeline(msg)) renderCurrent();
    if (msg.type === "LM_TRACK") {
      mount();
      contentTimeMs();
      if (state.adActive) {
        if (msg.role === "content" && (!state.fullTrack || state.provisionalTrack)) {
          playback.pendingTrack = { text: msg.text, lang: msg.lang, role: msg.role };
        }
        return;
      }
      applyTrack(msg.text, msg.lang, msg.role);
    }
  });

  let settingsGeneration = 0;
  chrome.storage.onChanged.addListener(async (changes, area) => {
    if (area === "sync") {
      const generation = ++settingsGeneration;
      const response = await send("LM_GET_SETTINGS");
      if (generation === settingsGeneration && response.ok) applySettings(response.settings);
      else if (!response.ok) lmNotify(response.error || "设置读取失败，请重试", "error");
    }
    if (area === "local" && (changes.vocab || changes.known)) {
      if (changes.vocab) {
        const latest = changes.vocab.newValue ?? [];
        state.vocabReady = Array.isArray(latest);
        if (state.vocabReady) state.vocab = latest;
      }
      if (changes.known) state.known = changes.known.newValue || {};
      syncWordMarkers();
      ui.vocabButton?.refresh();
    }
  });

  async function boot() {
    const [res, vocab] = await Promise.all([send("LM_GET_SETTINGS"), send("LM_VOCAB_LIST")]);
    if (res.settings) state.settings = lmMergeSettings(res.settings);
    if (vocab.ok) {
      // A storage event can beat the boot request back to the page.
      if (!state.vocabReady && Array.isArray(vocab.vocab)) {
        state.vocab = vocab.vocab;
        state.vocabReady = true;
      }
      state.known = vocab.known || {};
    }
    if (!res.ok) lmNotify(res.error || "设置读取失败，请刷新页面重试", "error");
    mount();
    requestTrack();
    setInterval(mount, 1000);
    setInterval(() => {
      if (!state.fullTrack || state.provisionalTrack) requestTrack();
    }, 3000);
    window.addEventListener("scroll", event => {
      if (!ui.panel?.contains(event.target) && !ui.dict?.contains(event.target)) placeOverlay();
    }, true);
    window.addEventListener("resize", () => {
      placeOverlay();
      clampPanelPosition();
      followCurrentCue();
    });
    setInterval(() => {
      if (!state.settings.enabled) return;
      const video = videoEl();
      if (!video) return;
      const wasAd = state.adActive;
      const content = contentTimeMs(video);
      if (!document.hidden) placeOverlay(video);
      syncTextTracks(video);
      scrapeLiveCaption(video, content);
      onTick(video, state.trackClock === "media" && !state.adActive ? video.currentTime * 1000 : content, wasAd);
    }, 250);
  }

  boot();
})();
