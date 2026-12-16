(() => {
  if (window.__linguaMateYoutube) return;
  window.__linguaMateYoutube = true;

  const state = {
    settings: lmMergeSettings(),
    videoId: "",
    title: "",
    tracks: [],
    cues: [],
    nativeCues: [],
    index: -1,
    activeIndex: -1,
    lastTickMs: null,
    vocab: [],
    vocabReady: false,
    known: {},
    tab: "subs",
    followTranscript: true,
    peeking: false,
    holdTimer: null,
    lastAutoPause: -1,
    playerReady: false,
    status: "loading",
    statusText: "",
    loadGen: 0,
    dictToken: 0
  };
  let hoverWord = null;
  let hoverTimer = 0;
  let pendingHoverWord = null;
  let dictionarySession;
  let hideTimer = 0;
  let captionRetry = 0;
  let captionLoad = null;
  let captionRetryRequested = false;
  let hasBooted = false;
  const captionCache = new Map();
  let learnGeneration = 0;
  let translationQueue = [];
  let translationWorkers = 0;
  const translationJobs = new Map();
  let translationObserver;
  let audioReview = null;

  const ui = {};
  const playbackProgress = typeof lmYoutubeProgress !== "undefined" ? lmYoutubeProgress : null;

  function $(sel, root = document) {
    return root.querySelector(sel);
  }

  function send(type, payload = {}) {
    return lmSendMessage(type, payload);
  }

  function toast(text) {
    lmNotify(text);
  }

  function videoEl() {
    return (location.pathname.startsWith("/shorts/") && document.querySelector("ytd-reel-video-renderer[is-active] video")) ||
      document.querySelector("#movie_player video.html5-main-video") ||
      document.querySelector("video.html5-main-video, ytd-player video") || document.querySelector("video");
  }

  function playerBox() {
    const video = videoEl();
    return video?.closest(".html5-video-player") || document.querySelector(".html5-video-player") || video?.parentElement;
  }

  function playingAd(video) {
    return !!video?.closest(".ad-showing, .ad-interrupting");
  }

  function currentVideoId() {
    const url = new URL(location.href);
    if (url.pathname.startsWith("/shorts/")) return url.pathname.split("/")[2] || "";
    return url.searchParams.get("v") || "";
  }

  function formatTime(ms) {
    const total = Math.max(0, Math.floor(ms / 1000));
    const m = Math.floor(total / 60);
    const s = String(total % 60).padStart(2, "0");
    return `${m}:${s}`;
  }

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function requestPage(type, data = {}, timeout = 8000) {
    const requestId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        window.removeEventListener("message", onMessage);
        resolve(null);
      }, timeout);
      function onMessage(event) {
        if (event.source !== window) return;
        const msg = event.data;
        if (!msg || msg.source !== "linguamate-page" || msg.requestId !== requestId) return;
        clearTimeout(timer);
        window.removeEventListener("message", onMessage);
        resolve(msg.data);
      }
      window.addEventListener("message", onMessage);
      window.postMessage({ source: "linguamate-content", type, requestId, data }, "*");
    });
  }

  function tokenize(text, lang) {
    const value = String(text || "");
    if (!value) return [];
    try {
      const segmenter = new Intl.Segmenter(lang || "en", { granularity: "word" });
      return Array.from(segmenter.segment(value)).map((part) => ({
        text: part.segment,
        word: part.isWordLike
      }));
    } catch (err) {
      return value.split(/(\s+)/).map((part) => ({
        text: part,
        word: /\p{L}|\p{N}/u.test(part)
      }));
    }
  }

  function renderWords(target, text, lang, interactive = true, audioTokens = null, ruby = null) {
    if (lang === "ja" && interactive && typeof lmJapaneseClient !== "undefined") {
      target.dataset.lmJapaneseLine = "1";
      const rendering = lmJapaneseClient.render(target, text || "", {
        lang, audioTokens, ruby, to: state.settings.nativeLang, furigana: state.settings.japaneseFurigana,
        known: japaneseKnown, saved: japaneseSaved,
        onAnalyzed: (_, words) => { syncWordMarkers(words); if (hoverWord && !hoverWord.isConnected) hideDict(); }
      });
      if (hoverWord && !hoverWord.isConnected) hideDict();
      return rendering;
    }
    if (typeof lmJapaneseClient !== "undefined") lmJapaneseClient.invalidate?.(target);
    delete target.dataset.lmJapaneseLine;
    target.innerHTML = "";
    if (!interactive) {
      target.textContent = text || "";
      return;
    }
    const saved = new Set(state.vocab.filter((item) => item.lang === lang).map((item) => item.word.trim().toLowerCase()));
    for (const token of tokenize(text, lang)) {
      if (!token.word) {
        target.appendChild(document.createTextNode(token.text));
        continue;
      }
      const span = document.createElement("span");
      span.className = "lm-word";
      span.textContent = token.text;
      span.dataset.word = token.text;
      span.dataset.lang = lang || state.settings.learningLang;
      const key = `${lang}:${lmNormalizeWord(token.text)}`;
      if (state.known[key]) span.classList.add("lm-known");
      if (saved.has(token.text.toLowerCase())) span.classList.add("lm-saved");
      else if (state.settings.highlightRare && !lmIsCommonWord(token.text, lang)) {
        span.classList.add("lm-rare");
      }
      target.appendChild(span);
    }
    if (typeof lmSubtitlePhrases !== "undefined") lmSubtitlePhrases.link(target, lang);
  }

  function japaneseIdentity(analysis) {
    return typeof lmJapaneseUi !== "undefined" && lmJapaneseUi.identity
      ? lmJapaneseUi.identity(analysis)
      : `ja:${analysis?.lemma || analysis?.surface || ""}`;
  }

  function japaneseKnown(analysis) {
    return typeof lmJapaneseUi !== "undefined" ? lmJapaneseUi.isKnown(analysis, state.known) : !!state.known[japaneseIdentity(analysis)];
  }

  let japaneseSavedSource = null;
  let japaneseSavedSize = -1;
  let japaneseSavedKeys = new Set();
  function japaneseSaved(analysis) {
    if (japaneseSavedSource !== state.vocab || japaneseSavedSize !== state.vocab.length) {
      japaneseSavedSource = state.vocab;
      japaneseSavedSize = state.vocab.length;
      japaneseSavedKeys = new Set();
      for (const item of state.vocab) {
        if (item.lang !== "ja") continue;
        const key = japaneseIdentity({ ...item.japanese, lemma: item.japanese?.lemma || item.word, surface: item.word });
        japaneseSavedKeys.add(key);
        if (key.includes("|entry=")) japaneseSavedKeys.add(key.slice(0, key.lastIndexOf("|entry=")) + "|entry=");
      }
    }
    return typeof lmJapaneseUi !== "undefined" ? lmJapaneseUi.isKnown(analysis, japaneseSavedKeys) : japaneseSavedKeys.has(japaneseIdentity(analysis));
  }

  function analysisForWord(element) {
    return element?.dataset.lang === "ja" && typeof lmJapaneseUi !== "undefined" ? lmJapaneseUi.tokenFrom(element) : null;
  }

  function invalidateJapaneseLines(root) {
    if (!root || typeof lmJapaneseClient === "undefined") return;
    root.querySelectorAll(".lm-cue-learning, .lm-cue-native, .lm-line-learning, .lm-line-native").forEach((line) => lmJapaneseClient.invalidate(line));
  }

  function ensureUi() {
    if (ui.root) return;
    const root = document.createElement("div");
    root.id = "lm-root";
    root.innerHTML = `
      <div class="lm-toolbar" id="lm-toolbar">
        <button data-act="toggle" title="启用/关闭">语伴</button>
        <select id="lm-learning"></select>
        <select id="lm-native"></select>
        <button data-act="autoPause" title="逐句暂停">逐句</button>
        <button data-act="listen" title="听写模式">听写</button>
        <button data-act="native" title="母语字幕">译文</button>
        <button data-act="nativeWords" title="译文里的词能否查词">译词</button>
        <button data-act="panel" title="侧栏">侧栏</button>
      </div>
      <div class="lm-subs" id="lm-subs">
        <div class="lm-line lm-line-learning" id="lm-learning-line"></div>
        <div class="lm-line lm-line-native" id="lm-native-line"></div>
      </div>
      <div class="lm-dict lm-hidden" id="lm-dict"></div>
    `;
    ui.root = root;
    ui.toolbar = $("#lm-toolbar", root);
    ui.subs = $("#lm-subs", root);
    ui.learningLine = $("#lm-learning-line", root);
    ui.nativeLine = $("#lm-native-line", root);
    ui.dict = $("#lm-dict", root);
    ui.bridge = document.createElement("div");
    ui.bridge.id = "lm-dict-bridge";
    ui.bridge.className = "lm-hidden";
    ui.learningSelect = $("#lm-learning", root);
    ui.nativeSelect = $("#lm-native", root);

    LM_LANGUAGES.forEach((lang) => {
      const opt1 = new Option(lang.native, lang.code);
      const opt2 = new Option(lang.native, lang.code);
      ui.learningSelect.add(opt1);
      ui.nativeSelect.add(opt2);
    });

    ui.toolbar.addEventListener("click", onToolbarClick);
    ui.learningSelect.addEventListener("change", async () => {
      if (await persist({ learningLang: ui.learningSelect.value })) loadCaptions(true);
    });
    ui.nativeSelect.addEventListener("change", async () => {
      if (await persist({ nativeLang: ui.nativeSelect.value })) loadCaptions(true);
    });

    ui.subs.addEventListener("contextmenu", (ev) => {
      const word = ev.target.closest(".lm-word");
      if (!word) return;
      ev.preventDefault();
      saveWord(word.dataset.word, cueForWord(word)?.text, null, word.dataset.lang, analysisForWord(word));
    });

    const panel = document.createElement("section");
    panel.className = "lm-panel";
    panel.id = "lm-panel";
    panel.innerHTML = `
      <div class="lm-panel-tabs">
        <button data-tab="subs" class="active">字幕</button>
        <button data-tab="words">生词</button>
        <button data-tab="learn">学习</button>
        ${typeof lmShadowing !== "undefined" ? '<button type="button" data-tab="shadow" data-shadow-tab>跟读</button>' : ""}
      </div>
      <div class="lm-panel-body" id="lm-panel-body" tabindex="0" aria-label="侧栏列表"></div>
      <section class="lm-shadowing" hidden></section>
      <div class="lm-transcript-tools" hidden>
        <button type="button" id="lm-return-current">回到当前字幕</button>
      </div>
      <div class="lm-mini-help">悬停查词 · 右键收藏 · A 上一句 · S 重播 · D 下一句</div>
    `;
    ui.panel = panel;
    ui.panelBody = $("#lm-panel-body", panel);
    if (typeof lmShadowing !== "undefined") ui.shadow = lmShadowing.create($(".lm-shadowing", panel), {
      read() {
        const video = videoEl();
        const id = currentVideoId();
        return {
          key: id, lang: captionLanguage(),
          cues: state.videoId && state.videoId !== id ? [] : state.cues, translation: index => state.nativeCues[index]?.text || "",
          time: (video?.currentTime || 0) * 1000, video,
          blocked: playingAd(video),
          enabled: state.settings.enabled && state.settings.panelOpen
        };
      },
      mediaTime: ms => ms,
      blind: hidden => document.documentElement.classList.toggle("lm-shadow-blind", hidden),
      send
    });
    ui.transcriptTools = $(".lm-transcript-tools", panel);
    $("#lm-return-current", panel).addEventListener("click", returnToCurrentCue);
    ui.panelBody.addEventListener("scroll", onTranscriptScroll);
    ui.panelBody.addEventListener("wheel", (event) => {
      if (event.deltaY && !event.ctrlKey && state.tab === "subs" && ui.panelBody.scrollHeight > ui.panelBody.clientHeight) {
        state.followTranscript = false;
      }
    }, { passive: true });
    for (const surface of [ui.subs, panel, ui.dict, ui.bridge]) {
      surface.addEventListener("mouseover", onWordHover);
      surface.addEventListener("mouseout", onWordLeave);
    }
    panel.addEventListener("click", (ev) => {
      const practice = ev.target.closest("[data-shadow-cue]");
      if (practice) {
        state.tab = "shadow";
        renderPanel(Number(practice.dataset.shadowCue));
        hideDict();
        return;
      }
      const action = ev.target.closest("[data-caption-action]");
      if (action) {
        ev.stopPropagation();
        if (action.dataset.captionAction === "show-native") { persist({ showNative: true }); return; }
        if (action.dataset.captionAction === "capture") { toggleAudioCapture(); return; }
        const index = Number(action.closest("[data-index]")?.dataset.index);
        if (action.dataset.captionAction === "undo-reading" && state.cues[index]) {
          clearAudioReview();
          delete state.cues[index].audioTokens;
          hideDict(); renderTranscript(); renderCurrent();
          toast("已恢复本句的词典注音");
          return;
        }
        if (action.dataset.captionAction === "audio") reviewAudio(index);
        if (action.dataset.captionAction === "edit") editCaption(index);
        if (action.dataset.captionAction === "translate") queueTranslation(index, true);
        return;
      }
      if (ev.target.closest(".lm-caption-editor, .lm-caption-original, .lm-audio-review")) return;
      if (ev.target.closest(".lm-word")) return;
      const tab = ev.target.closest("[data-tab]");
      if (tab) {
        state.tab = tab.dataset.tab;
        renderPanel();
        return;
      }
      const cue = ev.target.closest("[data-seek]");
      if (cue) seekTo(Number(cue.dataset.seek), true);
    });
    panel.addEventListener("contextmenu", (ev) => {
      const word = ev.target.closest(".lm-word");
      if (!word) return;
      ev.preventDefault();
      const cue = cueForWord(word);
      saveWord(word.dataset.word, cue?.text, null, word.dataset.lang, analysisForWord(word), cue?.start);
    });
    ui.phraseQuery = document.createElement("button");
    ui.phraseQuery.type = "button";
    ui.phraseQuery.className = "lm-phrase-query";
    ui.phraseQuery.hidden = true;
    ui.phraseQuery.addEventListener("mousedown", (event) => event.preventDefault());
    ui.phraseQuery.addEventListener("click", () => {
      const selection = ui.phraseSelection;
      if (selection) showDict(selection.anchor, selection);
      ui.phraseQuery.hidden = true;
    });
    document.documentElement.appendChild(ui.phraseQuery);
  }

  function cueIndexForWord(wordEl) {
    const index = wordEl.closest("[data-index]")?.dataset.index;
    if (index != null && state.cues[index]) return Number(index);
    return state.activeIndex >= 0 ? state.activeIndex : state.index;
  }

  function cueForWord(wordEl) {
    return state.cues[cueIndexForWord(wordEl)];
  }

  function mountUi() {
    if (!currentVideoId()) {
      applyCaptionVisibility();
      clearAudioReview();
      ui.shadow?.reset();
      if (typeof lmYoutubeAudio !== "undefined") lmYoutubeAudio.stop();
      invalidateJapaneseLines(ui.root);
      placePanel();
      ui.root?.remove();
      if (ui.phraseQuery) ui.phraseQuery.hidden = true;
      return;
    }
    ensureUi();
    const box = playerBox();
    if (box && ui.root.parentElement !== box) {
      box.style.position = box.style.position || "relative";
      box.appendChild(ui.root);
    }
    placePanel(box);
    syncToolbar();
    applyCaptionVisibility();
    watchCaptionButton();
  }

  function retryCaptions() {
    if (state.cues.length) return;
    if (captionLoad?.gen === state.loadGen) {
      captionRetryRequested = true;
      return;
    }
    clearTimeout(captionRetry);
    captionRetry = setTimeout(() => loadCaptions(true), 350);
  }

  function watchCaptionButton() {
    const button = document.querySelector(".ytp-subtitles-button");
    if (!button || button.dataset.lmWatch === "1") return;
    button.dataset.lmWatch = "1";
    new MutationObserver(() => retryCaptions()).observe(button, {
      attributes: true,
      attributeFilter: ["aria-pressed"]
    });
  }

  function recommendationColumn() {
    if (document.fullscreenElement) return null;
    const flexy = document.querySelector("ytd-watch-flexy:not([hidden])");
    const secondary = flexy?.querySelector("#secondary") || null;
    if (!secondary || !secondary.isConnected) return null;
    const style = getComputedStyle(secondary);
    if (style.display === "none" || style.visibility === "hidden") return null;
    const box = secondary.getBoundingClientRect();
    if (box.width < 180 || box.height < 80) return null;
    return secondary;
  }

  function embedInColumn(secondary) {
    ui.panel.classList.remove("lm-docked");
    ui.panel.classList.add("lm-in-column");
    ui.panel.style.top = "";
    ui.panel.style.right = "";
    ui.panel.style.left = "";
    ui.panel.style.width = "";
    if (!secondary.contains(ui.panel)) secondary.prepend(ui.panel);
  }

  function coversRecommendations() {
    const secondary = document.getElementById("secondary");
    if (!secondary || !ui.panel.classList.contains("lm-docked")) return false;
    const column = secondary.getBoundingClientRect();
    const panel = ui.panel.getBoundingClientRect();
    if (column.width < 40 || column.height < 40) return false;
    const overlapX = Math.min(panel.right, column.right) - Math.max(panel.left, column.left);
    const overlapY = Math.min(panel.bottom, column.bottom) - Math.max(panel.top, column.top);
    return overlapX > 24 && overlapY > 24;
  }

  function placePanel(box) {
    if (!ui.panel) return;
    const watchPage = currentVideoId();
    const open = watchPage && state.settings.enabled && state.settings.panelOpen;
    const fullscreen = document.fullscreenElement;
    const player = open && fullscreen ? box || playerBox() : null;
    const host = player && fullscreen.contains(player) ? fullscreen : null;
    const layoutChanged = ui.fullscreenHost !== host || ui.fullscreenPlayer !== (host ? player : null);

    const mounted = watchPage && state.settings.panelOpen;
    const secondary = mounted && !fullscreen
      ? recommendationColumn() || (coversRecommendations() ? document.querySelector("ytd-watch-flexy:not([hidden]) #secondary") : null)
      : null;
    const parent = mounted ? host || secondary || fullscreen || document.documentElement : null;
    const moved = layoutChanged || ui.panel.parentElement !== parent;
    const position = moved ? ui.transcriptPosition || transcriptPosition() : null;

    if (layoutChanged) {
      ui.fullscreenHost?.classList.remove("lm-youtube-fullscreen");
      ui.fullscreenPlayer?.classList.remove("lm-youtube-fullscreen-player");
      host?.classList.add("lm-youtube-fullscreen");
      if (host) player.classList.add("lm-youtube-fullscreen-player");
      ui.fullscreenHost = host;
      ui.fullscreenPlayer = host ? player : null;
    }

    if (!parent) {
      if (ui.panel.isConnected) invalidateJapaneseLines(ui.panel);
      ui.panel.remove();
    } else if (secondary) {
      embedInColumn(secondary);
    } else {
      ui.panel.classList.remove("lm-in-column");
      ui.panel.classList.toggle("lm-docked", !host);
      if (ui.panel.parentElement !== parent) parent.appendChild(ui.panel);
    }

    ui.panelFullscreen = fullscreen;
    if (moved && parent && position) {
      restoreTranscriptPosition(position);
      if (state.followTranscript) revealTranscriptCue(state.activeIndex);
    }
    if (layoutChanged && fullscreen) {
      // YouTube also caches the dimensions it writes to the video and controls.
      window.dispatchEvent(new Event("resize"));
    }
    if (dictOpen() && (layoutChanged || ui.dict.parentElement !== (fullscreen || document.documentElement))) {
      if (hoverWord?.isConnected) placeDict(hoverWord);
      else hideDict();
    }
  }

  function syncToolbar() {
    if (!ui.toolbar) return;
    const map = {
      toggle: state.settings.enabled,
      autoPause: state.settings.autoPause,
      listen: state.settings.listenMode,
      native: state.settings.showNative,
      nativeWords: state.settings.nativeInteractive,
      panel: state.settings.panelOpen
    };
    ui.toolbar.querySelectorAll("button[data-act]").forEach((btn) => {
      btn.classList.toggle("active", !!map[btn.dataset.act]);
      if (btn.dataset.act === "native") {
        btn.textContent = state.settings.showNative ? "译文：开" : "译文：关";
        btn.title = state.settings.showNative ? "隐藏全部译文" : "显示全部译文";
        btn.setAttribute("aria-pressed", String(state.settings.showNative));
      }
    });
    ui.learningSelect.value = state.settings.learningLang;
    ui.nativeSelect.value = state.settings.nativeLang;
    ui.subs.classList.toggle("lm-listen", state.settings.listenMode);
    ui.learningLine.style.fontSize = `${state.settings.fontSize}px`;
    ui.nativeLine.style.fontSize = `${Math.max(14, state.settings.fontSize - 4)}px`;
    ui.root.classList.toggle("lm-hidden", !state.settings.enabled);
    if (!state.settings.enabled || !state.settings.panelOpen) ui.shadow?.hide();
    if (!state.settings.enabled && ui.phraseQuery) ui.phraseQuery.hidden = true;
    if (ui.panel) ui.panel.classList.toggle("lm-hidden", !state.settings.enabled || !state.settings.panelOpen);
    const video = videoEl();
    if (video && ui.clockVideo !== video) {
      ui.clockVideo?.removeEventListener("seeking", resetPlaybackClock);
      ui.clockVideo?.removeEventListener("seeked", resetPlaybackClock);
      ui.clockVideo?.removeEventListener("timeupdate", onTick);
      ui.clockVideo?.removeEventListener("seeked", onTick);
      video.addEventListener("seeking", resetPlaybackClock);
      video.addEventListener("seeked", resetPlaybackClock);
      video.addEventListener("timeupdate", onTick);
      video.addEventListener("seeked", onTick);
      ui.clockVideo = video;
    }
    if (video && state.settings.enabled && (ui.rateVideo !== video || ui.appliedRate !== state.settings.playbackRate)) {
      video.playbackRate = Number(state.settings.playbackRate) || 1;
      ui.rateVideo = video;
      ui.appliedRate = state.settings.playbackRate;
    }
  }

  function applyCaptionVisibility() {
    document.documentElement.classList.toggle(
      "lm-hide-yt-captions",
      !!(state.settings.enabled && state.settings.hideYoutubeCaptions &&
        state.cues.length && state.captionKey === cacheKey(currentVideoId()))
    );
  }

  async function persist(patch) {
    if (ui.settingsBusy) return false;
    ui.settingsBusy = true;
    ui.toolbar.querySelectorAll("button, select").forEach((control) => { control.disabled = true; });
    lmNotify("正在保存设置…", "pending");
    const result = await send("LM_SET_SETTINGS", { settings: patch });
    ui.settingsBusy = false;
    ui.toolbar.querySelectorAll("button, select").forEach((control) => { control.disabled = false; });
    if (!result.ok) {
      syncToolbar();
      lmNotify(result.error || "设置保存失败，请重试", "error");
      return false;
    }
    state.settings = lmMergeSettings(result.settings || { ...state.settings, ...patch });
    if (patch.showNative === false) state.cues.forEach((cue) => { cue.translationRevealed = false; });
    syncToolbar();
    placePanel();
    applyCaptionVisibility();
    renderCurrent();
    if (state.tab === "subs" || state.tab === "shadow") renderPanel();
    lmNotify("设置已保存");
    return true;
  }

  async function onToolbarClick(ev) {
    const btn = ev.target.closest("button[data-act]");
    if (!btn) return;
    const act = btn.dataset.act;
    if (act === "toggle") await persist({ enabled: !state.settings.enabled });
    if (act === "autoPause") await persist({ autoPause: !state.settings.autoPause });
    if (act === "listen") await persist({ listenMode: !state.settings.listenMode });
    if (act === "native") await persist({ showNative: !state.settings.showNative });
    if (act === "nativeWords") await persist({ nativeInteractive: !state.settings.nativeInteractive });
    if (act === "panel") await persist({ panelOpen: !state.settings.panelOpen });
  }

  function parseEvents(data, options = {}) {
    const events = (data && data.events) || [];
    const rubyPens = data?.pens?.some(pen => Number(pen?.rbRuby) === 1);
    const rows = [];
    for (const event of events) {
      if (!event.segs) continue;
      let content;
      if (rubyPens) {
        content = lmCaptionContent.youtube(event.segs, seg => Number(data.pens[seg.pPenId ?? event.pPenId]?.rbRuby));
      } else {
        const raw = event.segs.map(seg => seg.utf8 || "").join("");
        content = /<ruby\b/i.test(raw) ? lmCaptionContent.markup(raw) : { text: raw.replace(/\s+/g, " ").trim() };
      }
      if (!content.text) continue;
      const start = Number(event.tStartMs ?? 0);
      const duration = Number(event.dDurationMs ?? 1500);
      if (Number.isFinite(start) && start >= 0 && Number.isFinite(duration) && duration > 0) rows.push({ start, end: start + duration, ...content });
    }
    return mergeCues(rows, options);
  }

  function japaneseCaptionText(text) {
    // ASR word separators are not Japanese word boundaries. Keep Latin word
    // spaces (New York), but join 気 象, 見て いきます and 31 号 before analysis.
    return String(text).replace(/(?<=[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}々。、！？])\s+|\s+(?=[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}々。、！？])/gu, "");
  }

  function joinsJapaneseEnding(previous, next) {
    // Two consecutive speech cues only. A pause, simultaneous captions or a
    // change of speaker should not extend the earlier subtitle's time window.
    const gap = next.start - previous.end;
    if (gap < -100 || gap > 400 || previous.start >= next.start ||
        next.start - previous.start > 6500 || previous.joinedEnding) return false;
    // Permit a trailing sound cue, but never swallow the next spoken sentence.
    const tail = next.text.match(/^([ぁ-ゖ]+)[。！？!?]*(?:[」』])?(?:\s*(?:\[[^\]]{1,20}\]|［[^］]{1,20}］|【[^】]{1,20}】))?$/u)?.[1];
    if (!tail) return false;
    const before = previous.text.trimEnd();
    if (/^た(?:よね|よ|ね)?$/.test(tail)) return /(?:まし|でし|だっ|かっ|なっ|っ|い)$/.test(before);
    if (/^(?:ます|ました|ません(?:でした)?)(?:よね|よ|ね|か)?$/.test(tail)) {
      return /[いきぎしじちぢにびひみりえけげせぜてでねべへめれ]$/.test(before);
    }
    if (/^なり(?:ます|ました|ません)(?:よね|よ|ね|か)?$/.test(tail)) return /[くに]$/.test(before);
    return false;
  }

  function mergeCues(rows, options = {}) {
    const out = rows.map((original) => {
      const row = { ...original };
      if (options.japanese && options.asr) {
        const text = japaneseCaptionText(row.text);
        if (row.ruby) row.ruby = lmCaptionContent.rebase(row, text).ruby;
        row.text = text;
      }
      return row;
    }).sort((a, b) => a.start - b.start);
    // ASR durations include the rolling display window. A new cue replaces
    // that window; otherwise an older cue masks the current speech.
    if (options.asr) {
      for (let i = 0; i < out.length - 1; i += 1) {
        if (out[i + 1].start > out[i].start) out[i].end = Math.min(out[i].end, out[i + 1].start);
      }
    }
    if (!options.japanese) return out;
    const repaired = [];
    for (const row of out) {
      const previous = repaired[repaired.length - 1];
      if (previous && joinsJapaneseEnding(previous, row)) {
        if (row.ruby) Object.assign(previous, lmCaptionContent.join([previous, row], ""));
        else previous.text += row.text;
        previous.end = Math.max(previous.end, row.end);
        previous.joinedEnding = true;
      } else repaired.push(row);
    }
    return repaired;
  }

  function parseXml(xml, options = {}) {
    const doc = new DOMParser().parseFromString(xml, "text/xml");
    if (doc.getElementsByTagName("parsererror").length) return [];
    if (doc.documentElement.localName === "tt") return mergeCues(lmParseCaptionTrack(xml).cues, options);
    const rows = [];
    const rubyPens = new Map(Array.from(doc.querySelectorAll("pen[rb]"), node => [node.getAttribute("id"), Number(node.getAttribute("rb"))]));
    function read(node, start, dur) {
      if (!Number.isFinite(start) || start < 0 || !Number.isFinite(dur) || dur <= 0) return;
      let content;
      if (rubyPens.size && node.querySelector("s")) {
        const segments = Array.from(node.childNodes, child => ({
          utf8: child.localName === "br" ? " " : child.textContent,
          pen: child.getAttribute?.("p") ?? node.getAttribute("p")
        })).filter(segment => !/^\s*[\r\n]\s*$/.test(segment.utf8));
        content = lmCaptionContent.youtube(segments, seg => rubyPens.get(seg.pen));
      } else {
        content = lmCaptionContent.dom(node);
        // Legacy timedtext can contain escaped inline markup.
        if (!content.ruby && /<[^>]+>/.test(content.text)) content = lmCaptionContent.markup(content.text);
      }
      if (content.text) rows.push({ start, end: start + dur, ...content });
    }
    Array.from(doc.getElementsByTagName("text")).forEach((node) => {
      const start = parseFloat(node.getAttribute("start") || "0") * 1000;
      const dur = parseFloat(node.getAttribute("dur") || "1.5") * 1000;
      read(node, start, dur);
    });
    Array.from(doc.getElementsByTagName("p")).forEach((node) => {
      const start = parseFloat(node.getAttribute("t") || "0");
      const dur = parseFloat(node.getAttribute("d") || "1500");
      read(node, start, dur);
    });
    return mergeCues(rows, options);
  }

  function parseCaptions(text, options = {}) {
    const trimmed = String(text || "").trim();
    if (!trimmed) return [];
    if (trimmed.startsWith("WEBVTT")) return mergeCues(lmParseCaptionTrack(trimmed).cues, options);
    if (trimmed[0] === "<") return parseXml(trimmed, options);
    try {
      if (trimmed[0] === "{" || trimmed[0] === "[") return parseEvents(JSON.parse(trimmed), options);
    } catch (err) {
      return [];
    }
    return [];
  }

  async function fetchTrack(track, videoId, tlang) {
    if (!track || !track.baseUrl) return [];
    const result = await requestPage(
      "LM_FETCH_TRACK",
      {
        videoId,
        baseUrl: track.baseUrl,
        languageCode: track.languageCode,
        kind: track.kind || "",
        tlang: tlang || ""
      },
      14000
    );
    return parseCaptions(result && result.text, {
      japanese: /^ja(?:-|$)/i.test(tlang || track.languageCode), asr: track.kind === "asr"
    });
  }

  function pickTrack(tracks, lang, allowFallback) {
    const yt = lmYtCode(lang);
    const prefix = String(lang).split("-")[0];
    const ytPrefix = yt.split("-")[0];
    const matches = tracks.filter((track) => {
      const code = String(track.languageCode || "");
      const base = code.split("-")[0];
      return base === prefix || base === ytPrefix;
    });
    const pool = matches.length ? matches : allowFallback ? tracks : [];
    const exact = track => track.languageCode === yt || track.languageCode === lang;
    const manual = pool.filter(track => track.kind !== "asr");
    return manual.find(exact) || manual[0] || pool.find(exact) || pool[0] || null;
  }

  // A video may only offer a different language from the toolbar preference.
  // Use the actual track for tokenization, lookup and vocabulary identities.
  function captionLanguage() {
    const code = state.learningTrack?.languageCode;
    if (!code || code === state.settings.learningLang) return state.settings.learningLang;
    const language = LM_LANGUAGES.find(item => item.code === code || item.yt === code);
    return language?.code || code.split("-")[0];
  }

  function cacheKey(videoId) {
    return `${videoId}|${state.settings.learningLang}|${state.settings.nativeLang}`;
  }

  function showReady() {
    state.status = "ready";
    state.statusText = "";
    renderPanel();
    renderCurrent();
    applyCaptionVisibility();
  }

  function loadCaptions(force = false) {
    const videoId = currentVideoId();
    if (!state.settings.enabled || !videoId) {
      state.loadGen += 1;
      captionLoad = null;
      captionRetryRequested = false;
      clearTimeout(captionRetry);
      if (!videoId && state.videoId) {
        hideDict();
        translationObserver?.disconnect();
        ui.transcriptWindow?.destroy();
        ui.transcriptWindow = null;
        ui.panelBody?.replaceChildren();
        ui.transcriptRows = null;
        ui.activeTranscriptRow = null;
        state.videoId = "";
        state.captionKey = "";
        state.learningTrack = null;
        state.tracks = [];
        state.cues = [];
        state.nativeCues = [];
        state.index = state.activeIndex = -1;
      }
      applyCaptionVisibility();
      return Promise.resolve();
    }
    const key = cacheKey(videoId);
    // YouTube emits several ready/navigation/CC signals for one load. Sharing
    // that work avoids cancel/restart loops while the player obtains a track.
    if (captionLoad?.key === key && captionLoad.gen === state.loadGen) return captionLoad.promise;
    if (!force && state.captionKey === key && state.cues.length && !state.nativeTrackLoading) return Promise.resolve();
    clearTimeout(captionRetry);
    captionRetryRequested = false;
    const job = { key, gen: 0, promise: null };
    job.promise = performCaptionLoad(force, videoId, key).finally(() => {
      if (captionLoad !== job) return;
      captionLoad = null;
      if (captionRetryRequested && job.gen === state.loadGen && !state.cues.length) {
        captionRetryRequested = false;
        retryCaptions();
      }
    });
    job.gen = state.loadGen;
    captionLoad = job;
    return job.promise;
  }

  function cacheCurrentCaptions(key, nativeComplete) {
    captionCache.delete(key);
    captionCache.set(key, {
      cues: state.cues, nativeCues: state.nativeCues, tracks: state.tracks,
      learningTrack: state.learningTrack, directTranslation: state.directTranslation, nativeComplete
    });
    if (captionCache.size > 6) captionCache.delete(captionCache.keys().next().value);
  }

  async function performCaptionLoad(force, videoId, key) {
    if (state.videoId !== videoId) {
      state.followTranscript = true;
      ui.transcriptPosition = null;
    }
    if (state.captionKey !== key) {
      resetPlaybackClock();
      clearAudioReview();
      if (typeof lmYoutubeAudio !== "undefined") lmYoutubeAudio.stop();
      invalidateJapaneseLines(ui.panel);
      invalidateJapaneseLines(ui.root);
      hideDict();
    }
    const gen = ++state.loadGen;
    const isCurrent = () => gen === state.loadGen && currentVideoId() === videoId && cacheKey(videoId) === key && state.settings.enabled;
    for (const job of translationQueue) translationJobs.delete(job.key);
    translationQueue = [];
    state.cues.forEach((cue) => { cue.translationPending = false; });
    const cached = captionCache.get(key);
    if (cached && state.captionKey !== key) {
      state.videoId = videoId;
      state.captionKey = key;
      state.title = document.title.replace(/ - YouTube$/, "");
      state.cues = cached.cues;
      state.cues.forEach((cue) => { cue.translationPending = false; });
      state.nativeCues = cached.nativeCues;
      state.tracks = cached.tracks || [];
      state.learningTrack = cached.learningTrack;
      state.directTranslation = cached.directTranslation;
      state.nativeTrackLoading = false;
      showReady();
      if (!force && cached.nativeComplete) return;
    }
    state.videoId = videoId;
    state.title = document.title.replace(/ - YouTube$/, "");
    const preserve = state.captionKey === key && state.cues.length > 0;
    if (!preserve) {
      translationObserver?.disconnect();
      state.captionKey = "";
      state.cues = [];
      state.nativeCues = [];
      state.learningTrack = null;
      state.tracks = [];
      state.index = -1;
      state.activeIndex = -1;
      state.nativeTrackLoading = false;
      state.status = "loading";
      state.statusText = "";
      applyCaptionVisibility();
      renderPanel();
      renderCurrent();
    }
    const fail = (status, message) => {
      state.nativeTrackLoading = false;
      state.status = preserve ? "ready" : status;
      state.statusText = message;
      if (!preserve) { renderPanel(); renderCurrent(); }
    };

    const ping = await requestPage("LM_PING", {}, 700);
    if (!isCurrent()) return;
    if (!ping) {
      fail("error", "字幕组件还没挂上。请在扩展管理页重新加载语伴，然后刷新这个 YouTube 页面。");
      return;
    }

    let info = null;
    let nudged = false;
    for (let i = 0; i < 30; i += 1) {
      info = await requestPage("LM_GET_TRACKS", {}, 700);
      if (!isCurrent()) return;
      if (info && info.videoId === videoId && info.tracks && info.tracks.length) break;
      if (i === 4 && !nudged) {
        nudged = true;
        requestPage("LM_NUDGE_CC", { videoId }, 1800);
      }
      await sleep(80);
    }

    if (!isCurrent()) return;
    const tracks = info?.videoId === videoId ? info.tracks || [] : [];
    if (!tracks.length) {
      fail("empty", info?.videoId && info.videoId !== videoId
        ? "播放器仍在切换视频，暂时没有读到当前视频的字幕。请稍后重试。"
        : "这个视频没有字幕轨道。请换一个带 CC 字幕的视频。");
      return;
    }

    const learning = pickTrack(tracks, state.settings.learningLang, true) || tracks[0];
    const nativeExact = pickTrack(tracks, state.settings.nativeLang, false);
    const learningCues = await fetchTrack(learning, videoId);
    if (!isCurrent()) return;
    if (!learningCues.length) {
      fail("error", "已经找到字幕轨道，但还没有字幕正文。打开或关闭一次播放器的 CC，语伴会自动再读一次。");
      return;
    }
    const unchanged = preserve && state.cues.length === learningCues.length && learningCues.every((cue, index) => {
      const previous = state.cues[index];
      return previous.start === cue.start && previous.end === cue.end && (previous.originalText ?? previous.text) === cue.text;
    });
    state.tracks = tracks;
    state.learningTrack = learning;
    state.directTranslation = learning.languageCode !== state.settings.nativeLang &&
      learning.languageCode !== lmYtCode(state.settings.nativeLang);
    state.nativeTrackLoading = true;
    state.captionKey = key;
    if (!unchanged) {
      state.cues = learningCues;
      state.nativeCues = [];
      showReady();
    } else {
      // A later track can supply ruby without changing text or timing.
      // Preserve corrected lines, existing translations and unrelated anchors.
      learningCues.forEach((incoming, index) => {
        if (!incoming.ruby) return;
        const cue = state.cues[index];
        if (cue.originalText !== undefined) { cue.originalRuby = incoming.ruby; return; }
        if (!lmCaptionContent.applyRuby(cue, incoming)) return;
        const line = ui.panelBody?.querySelector('.lm-cue[data-index="' + index + '"] .lm-cue-learning');
        if (line) renderWords(line, cue.text, captionLanguage(), true, cue.audioTokens, cue.ruby);
        if (state.activeIndex === index) renderCurrent();
      });
      state.status = "ready";
      state.statusText = "";
    }
    cacheCurrentCaptions(key, false);

    // One timed track provides translations for the whole video. Keep direct
    // translation for missing rows and explicit retries, rather than making
    // every short caption wait on a separate network request.
    const translated = nativeExact && nativeExact.baseUrl !== learning.baseUrl
      ? await fetchTrack(nativeExact, videoId)
      : await fetchTrack(learning, videoId, lmYtCode(state.settings.nativeLang));
    if (!isCurrent()) return;
    state.nativeTrackLoading = false;
    installNativeTranslations(translated);
    cacheCurrentCaptions(key, true);
    // Translation completion must not detach source words, an open dictionary
    // or an inline correction editor. Only native text/status lines change.
    state.cues.forEach((_cue, index) => { if (!state.nativeCues[index]?.text) updateTranslationLine(index); });
    observeVisibleTranslations();
    if (state.activeIndex >= 0) queueUpcomingTranslations(state.activeIndex);
  }

  function latestEndTimes(cues) {
    const ends = [];
    let lastEnd = -Infinity;
    for (const row of cues) { lastEnd = Math.max(lastEnd, row.end); ends.push(lastEnd); }
    return ends;
  }

  function alignCues(source, target) {
    if (!target.length) return [];
    const sorted = [...target].sort((a, b) => a.start - b.start);
    const ends = latestEndTimes(sorted);
    return source.map((cue) => {
      // Skip every interval known to have ended. Prefix maximums preserve
      // overlapping/long translation cues while avoiding a full-track scan
      // and sort for each source line in long videos.
      let low = 0, high = ends.length;
      while (low < high) {
        const middle = (low + high) >>> 1;
        if (ends[middle] <= cue.start) low = middle + 1;
        else high = middle;
      }
      const rows = [];
      for (let index = low; index < sorted.length && sorted[index].start < cue.end; index += 1) {
        if (sorted[index].end > cue.start) rows.push(sorted[index]);
      }
      // Keep every overlapping translation. Do not invent a match across a
      // silent gap or assign the first subtitle in the video to missing rows.
      const texts = rows.map((row) => row.text).filter((text, index, all) => index === 0 || text !== all[index - 1]);
      return { start: cue.start, end: cue.end, text: texts.join(" ") };
    });
  }

  function installNativeTranslations(translated) {
    const aligned = alignCues(state.cues, translated);
    aligned.forEach((native, index) => {
      const cue = state.cues[index];
      // A late track must not undo a user's edited source or manual retranslation.
      if (native.text && !cue.joinedEnding && !cue.translationRevealed && cue.originalText === undefined) {
        state.nativeCues[index] = { ...native, source: "视频字幕轨道" };
        cue.translationPending = false;
        cue.translationError = false;
        updateTranslationLine(index);
      }
    });
  }

  function translationVisible(cue) {
    return state.settings.showNative || cue?.translationRevealed === true;
  }

  function queueUpcomingTranslations(index) {
    if (!state.settings.enabled || !state.settings.showNative || !state.directTranslation) return;
    // Refill the window in chunks, not one new trailing request per tick.
    const soon = state.cues.slice(index, index + 4);
    if (!soon.some((cue, offset) => !state.nativeCues[index + offset]?.text && !cue.translationPending &&
        !cue.translationError && (!state.nativeTrackLoading || cue.joinedEnding))) return;
    for (let i = index; i < Math.min(state.cues.length, index + 12); i++) queueTranslation(i, false, true);
    drainTranslations();
  }

  function queueTranslation(index, force = false, collect = false) {
    const cue = state.cues[index];
    if (!cue || !state.settings.enabled || (!force && (!state.settings.showNative || !state.directTranslation))) return;
    if (force) {
      if (typeof lmWordCard !== "undefined") lmWordCard.invalidateContext(captionLanguage(), state.settings.nativeLang, cue.text);
      // A direct request to translate must reveal its result even while the
      // user's global subtitle-translation preference is off.
      cue.translationRevealed = true;
      updateTranslationLine(index);
    }
    if (!force && state.nativeTrackLoading && !cue.joinedEnding) return;
    if (!force && (state.nativeCues[index]?.text || cue.translationError)) return;
    const key = `${state.loadGen}|${index}|${cue.text}|${state.settings.nativeLang}`;
    const existing = translationJobs.get(key);
    if (existing && (!force || existing.refresh)) return;
    const job = { key, index, cue, text: cue.text, gen: state.loadGen, refresh: force,
      from: captionLanguage(), to: state.settings.nativeLang };
    translationJobs.set(key, job);
    cue.translationPending = true;
    cue.translationError = false;
    if (force || index === state.activeIndex) translationQueue.unshift(job);
    else translationQueue.push(job);
    updateTranslationLine(index);
    if (!collect) drainTranslations();
  }

  function currentTranslation(job) {
    return translationJobs.get(job.key) === job && state.settings.enabled && job.gen === state.loadGen &&
      state.cues[job.index] === job.cue && job.text === job.cue.text && state.settings.nativeLang === job.to;
  }

  function drainTranslations() {
    if (translationWorkers >= 2 || !translationQueue.length) return;
    translationQueue = translationQueue.filter(job => {
      if (currentTranslation(job)) {
        if (job.refresh || (state.settings.showNative && !state.nativeCues[job.index]?.text)) return true;
        job.cue.translationPending = false;
        updateTranslationLine(job.index);
      }
      if (translationJobs.get(job.key) === job) translationJobs.delete(job.key);
      return false;
    });
    translationQueue.sort((a, b) => Number(b.refresh) - Number(a.refresh) ||
      Math.abs(a.index - state.activeIndex) - Math.abs(b.index - state.activeIndex));
    while (translationQueue.length && translationWorkers < 2) {
      const first = translationQueue.shift();
      const group = [first];
      if (!first.refresh && !first.retrySingle) {
        translationQueue = translationQueue.filter(job => {
          if (group.length >= 12 || job.refresh || job.retrySingle || job.from !== first.from ||
              Math.abs(job.index - first.index) >= 12) return true;
          group.push(job);
          return false;
        });
        group.sort((a, b) => a.index - b.index);
      }
      translationWorkers++;
      translateGroup(group).finally(() => { translationWorkers--; drainTranslations(); });
    }
  }

  async function translateGroup(group) {
    const { from, to, text, refresh } = group[0];
    const batch = group.length > 1;
    const response = batch
      ? await send("LM_TRANSLATE_CUES", { lines: group.map(job => job.text), from, to })
      : await send("LM_TRANSLATE", { text, from, to, refresh });
    const translations = batch ? response.translations : [response.result?.text];
    for (const [i, job] of group.entries()) {
      if (!currentTranslation(job)) {
        if (translationJobs.get(job.key) === job) translationJobs.delete(job.key);
        continue;
      }
      const value = response.ok && translations?.length === group.length && translations[i];
      const needed = job.refresh || (state.settings.showNative && !state.nativeCues[job.index]?.text);
      if (needed && !value && batch) {
        // Publish the good lines immediately. Retry only the gaps, through
        // the same two workers so a malformed batch cannot flood the network.
        job.retrySingle = true;
        translationQueue.push(job);
        continue;
      }
      translationJobs.delete(job.key);
      job.cue.translationPending = false;
      job.cue.translationError = needed && !value;
      if (needed && value) state.nativeCues[job.index] = {
        start: job.cue.start, end: job.cue.end, text: value, source: "整句机器翻译"
      };
      updateTranslationLine(job.index);
    }
  }

  function syncTranslationAction(row, cue, japanese) {
    let retry = row.querySelector('[data-caption-action="translate"]');
    // Other languages don't have a permanent editing toolbar. Offer a
    // transient retry only after a failure, including on remounted pages.
    if (!japanese) {
      if (!translationVisible(cue) || (!cue.translationError && !cue.translationPending)) {
        retry?.parentElement.remove();
        return;
      }
      if (!retry && cue.translationError) {
        const actions = document.createElement("div");
        actions.className = "lm-caption-actions";
        retry = document.createElement("button");
        retry.type = "button";
        retry.dataset.captionAction = "translate";
        actions.append(retry);
        row.append(actions);
      }
    }
    if (!retry) return;
    retry.disabled = cue.translationPending === true;
    retry.textContent = cue.translationPending ? "翻译中…" : cue.translationError ? "重试翻译" : "整句重译";
    retry.title = cue.translationError ? "上次翻译失败，点击重试" : "翻译当前显示的完整原文";
  }

  function updateTranslationLine(index) {
    const cue = state.cues[index];
    if (!cue) return;
    const native = state.nativeCues[index]?.text;
    const label = cue.translationPending ? "整句翻译中…" : cue.translationError ? "翻译失败，请点击重译" : state.nativeTrackLoading ? "正在读取译文…" : "";
    const row = ui.transcriptRows?.[index];
    if (row) syncTranslationAction(row, cue, captionLanguage() === "ja");
    const line = row?.querySelector(".lm-cue-native");
    if (line) {
      renderWords(line, native || label, state.settings.nativeLang, !!native && state.settings.nativeInteractive);
      line.hidden = !translationVisible(cue);
      line.setAttribute("aria-live", "polite");
    }
    if (state.activeIndex === index && ui.nativeLine) {
      renderWords(ui.nativeLine, native || label, state.settings.nativeLang, !!native && state.settings.nativeInteractive);
      ui.nativeLine.classList.toggle("lm-hidden", !translationVisible(cue) || !(native || label));
    }
  }

  function clearAudioReview() {
    audioReview?.controller.abort();
    audioReview?.panel.remove();
    audioReview = null;
  }

  async function toggleAudioCapture() {
    clearAudioReview();
    if (lmYoutubeAudio.active) { lmYoutubeAudio.stop(); renderTranscript(); return; }
    const id = currentVideoId(), video = videoEl();
    if (!id || !video || video.closest(".ad-showing, .ad-interrupting")) return toast("请在正片播放时开启原声校对");
    try {
      await lmYoutubeAudio.start(video, () => currentVideoId() === id && videoEl() === video && state.settings.enabled &&
        /^ja(?:-|$)/i.test(state.learningTrack?.languageCode || state.settings.learningLang),
        () => { clearAudioReview(); if (ui.panelBody && state.tab === "subs") renderTranscript(); });
      renderTranscript();
    } catch (error) { lmNotify(error.message, "error"); }
  }

  async function reviewAudio(index, replay = false) {
    const cue = state.cues[index], video = videoEl(), id = currentVideoId();
    if (!cue || !video || !id || !lmYoutubeAudio.active) return;
    clearAudioReview();
    const controller = new AbortController();
    const panel = document.createElement("div");
    panel.className = "lm-audio-review";
    const status = document.createElement("p");
    status.setAttribute("role","status");
    panel.append(status);
    ui.panelBody.querySelector(`.lm-cue[data-index="${index}"]`)?.append(panel);
    const source = cue.text;
    const current = () => !controller.signal.aborted && lmYoutubeAudio.active && id === currentVideoId() &&
      state.cues[index] === cue && cue.text === source && video === videoEl() && state.settings.enabled;
    const button = (label, fn) => {
      const el = document.createElement("button");
      el.type = "button"; el.textContent = label;
      el.onclick = e => { e.stopPropagation(); if (current()) fn(); };
      panel.append(el);
    };
    const review = audioReview = { panel, cue, controller, replaying: false };
    button("关闭", clearAudioReview);
    try {
      const start = cue.start/1000, end = cue.end/1000;
      if (video.closest(".ad-showing, .ad-interrupting")) throw new Error("广告结束后可校对本句");
      if (end-start > 18 || source.length > 500) throw new Error("本句过长，原声校对支持 18 秒以内的字幕");
      let clip = lmYoutubeAudio.slice(start,end);
      if (!clip && !replay) {
        status.textContent = "暂存中还没有这句的完整原声。";
        button("重播本句并校对", () => reviewAudio(index, true));
        return;
      }
      if (!clip) {
        review.replaying = true;
        status.textContent = "正在回放并取得本句原声…";
        video.currentTime = Math.max(0,start-.35);
        await video.play();
        const deadline = Date.now() + 45000;
        while (current() && Date.now() < deadline && !clip) {
          await sleep(70);
          if (!current() || video.closest(".ad-showing, .ad-interrupting") || video.currentTime > end+.75) break;
          clip = lmYoutubeAudio.slice(start,end);
          if (video.paused) break;
        }
        if (!current()) return;
        if (!clip) throw new Error("未取得完整原声，请保持正常播放后重试");
        review.replaying = false;
        if (state.settings.autoPause) video.pause();
      }
      button("回听本句", () => lmYoutubeAudio.replay(clip));
      status.textContent = "正在准备原声校对…";
      const result = await lmYoutubeAudio.recognize(clip, controller.signal, msg => { if (current()) status.textContent = msg; });
      if (!current()) return;
      const line = (label, value) => { const p = document.createElement("p"); p.textContent = label + "　" + value; panel.append(p); };
      line("原字幕", source);
      line("原声听写", result.text || "未识别出日语");
      line("原声假名", result.kana || result.kanaError || "未识别出假名");
      const normalize = str => str.normalize("NFKC").replace(/[\p{P}\p{Z}\s]/gu, "");
      const same = normalize(result.text) === normalize(source);
      status.textContent = same ? "听写与原文一致" : "请回听并核对差异";
      if (result.text && !same) button("采用听写并重译", async () => {
        const checked = await send("LM_JA_AUDIO_READINGS", { text: result.text, kana: result.kana });
        if (!current()) return;
        clearAudioReview(); applyCaption(index, result.text, checked.tokens);
      });
      if (!result.kana) return;
      const checked = await send("LM_JA_AUDIO_READINGS", { text: source, kana: result.kana });
      if (!current()) return;
      if (checked.tokens) {
        const apply = () => {
          cue.audioTokens = checked.tokens;
          renderTranscript(); renderCurrent(); hideDict();
          status.textContent = "本句注音已按原声更新";
        };
        if (same && result.confidentKana) apply();
        else button("采用原声注音", apply);
      } else {
        status.textContent += "。保留现有注音，可对照原声假名回听。";
      }
    } catch (error) {
      if (current()) status.textContent = error.message || "原声校对失败，请重试";
    } finally {
      review.replaying = false;
    }
  }

  function applyCaption(index, text, audioTokens = null) {
    const cue = state.cues[index];
    cue.originalText ??= cue.text;
    if (cue.ruby && cue.text === cue.originalText) cue.originalRuby = cue.ruby;
    cue.ruby = text === cue.originalText ? cue.originalRuby : undefined;
    cue.text = text;
    cue.audioTokens = audioTokens;
    cue.translationPending = false;
    cue.translationError = false;
    state.nativeCues[index] = null;
    hideDict(); renderTranscript(); renderCurrent(); queueTranslation(index, true);
    toast("原文已更新，正在重新翻译");
  }

  function editCaption(index) {
    const cue = state.cues[index];
    const row = ui.panelBody?.querySelector(`.lm-cue[data-index="${index}"]`);
    if (!cue || !row || row.querySelector(".lm-caption-editor")) return;
    const form = document.createElement("form");
    form.className = "lm-caption-editor";
    form.innerHTML = '<label>校正日语原文<textarea maxlength="2000" aria-label="校正日语原文"></textarea></label><p>按听到的内容修改；保存后重新分词、注音和翻译。本页保留原字幕，可撤销。</p><button type="submit">应用并重译</button><button type="button" data-cancel>取消</button>';
    const input = form.querySelector("textarea");
    input.value = cue.text;
    form.querySelector("[data-cancel]").addEventListener("click", () => form.remove());
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      const text = input.value.trim();
      if (!text) { input.setCustomValidity("请输入字幕原文"); input.reportValidity(); return; }
      if (state.cues[index] !== cue) { form.remove(); return; }
      clearAudioReview(); applyCaption(index, text);
    });
    input.addEventListener("input", () => input.setCustomValidity(""));
    row.append(form);
    input.focus();
  }

  function navigationIndex(ms) {
    let low = 0, high = state.cues.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (state.cues[mid].start <= ms) low = mid + 1;
      else high = mid;
    }
    return low - 1;
  }

  // Track timing is immutable. Text edits and cached track restores can reuse
  // the same index, including gaps inside a longer, overlapping manual cue.
  const timelineEnds = new WeakMap();
  function currentIndex(ms, nearest = navigationIndex(ms)) {
    let ends = timelineEnds.get(state.cues);
    if (!ends) {
      ends = latestEndTimes(state.cues);
      timelineEnds.set(state.cues, ends);
    }
    for (let i = nearest; i >= 0 && ends[i] > ms; i -= 1) {
      if (ms < state.cues[i].end) return i;
    }
    return -1;
  }

  function renderCurrent() {
    if (!ui.learningLine) return;
    const video = videoEl();
    const ad = playingAd(video);
    const idx = video && !ad ? currentIndex(video.currentTime * 1000) : -1;
    state.activeIndex = idx;
    if (!ad) state.index = idx >= 0 ? idx : video ? navigationIndex(video.currentTime * 1000) : -1;
    const cue = state.cues[idx];
    const native = state.nativeCues[idx];
    ui.learningLine.classList.toggle("lm-hidden", !state.settings.showLearning || !cue);
    ui.nativeLine.classList.toggle("lm-hidden", !translationVisible(cue) || !native);
    const from = captionLanguage();
    if (cue) renderWords(ui.learningLine, cue.text, from, true, cue.audioTokens, cue.ruby);
    const to = state.settings.nativeLang;
    if (cue && /^(ja|en)(?:-|$)/i.test(from) && typeof lmCreateDictSession === "function") {
      dictionarySession ||= lmCreateDictSession(send);
      const windowKey = JSON.stringify([idx, cue.text, state.cues[idx + 1]?.text, from, to]);
      dictionarySession.preload(windowKey, () => [ui.learningLine, ui.panelBody?.querySelector('[data-index="' + (idx + 1) + '"] .lm-cue-learning')],
        el => dictionaryQuery(el).query,
        () => state.settings.enabled && !document.hidden && state.activeIndex === idx && state.cues[idx] === cue &&
          state.settings.nativeLang === to && captionLanguage() === from);
    }
    if (native) renderWords(ui.nativeLine, native.text, state.settings.nativeLang, state.settings.nativeInteractive);
    if (idx >= 0) {
      queueUpcomingTranslations(idx);
      updateTranslationLine(idx);
    }
    if (state.tab === "subs") highlightTranscript(idx);
  }

  function transcriptPosition() {
    const body = ui.panelBody;
    if (!body?.clientHeight || state.tab !== "subs") return null;
    const rows = body.getElementsByClassName("lm-cue");
    const top = body.getBoundingClientRect().top;
    let low = 0, high = rows.length;
    // Rows are stacked vertically. Find the first visible one without measuring
    // every intervening row when a long transcript scrolls.
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (rows[mid].getBoundingClientRect().bottom <= top) low = mid + 1;
      else high = mid;
    }
    const row = rows[low];
    return { scrollTop: body.scrollTop, index: row?.dataset.index, offset: row ? row.getBoundingClientRect().top - top : 0 };
  }

  function restoreTranscriptPosition(position) {
    const body = ui.panelBody;
    if (!body?.clientHeight || state.tab !== "subs") return;
    if (position?.scrollTop > 0) ui.transcriptWindow?.ensure(Number(position.index));
    const row = position?.scrollTop > 0 ? body.querySelector('.lm-cue[data-index="' + position.index + '"]') : null;
    if (row) body.scrollTop += row.getBoundingClientRect().top - body.getBoundingClientRect().top - position.offset;
    else body.scrollTop = position?.scrollTop || 0;
    ui.transcriptWindow?.scroll();
    ui.transcriptPosition = transcriptPosition();
  }

  function onTranscriptScroll() {
    // Fullscreen can clamp the scroller before fullscreenchange moves the panel.
    if (document.fullscreenElement !== (ui.panelFullscreen ?? null)) return;
    const previous = ui.transcriptPosition;
    ui.transcriptWindow?.scroll();
    const position = transcriptPosition();
    if (!position) return;
    if (previous && Math.abs(position.scrollTop - previous.scrollTop) > 1 &&
        (previous.index !== position.index || Math.abs(position.offset - previous.offset) > 2)) {
      state.followTranscript = false;
    }
    ui.transcriptPosition = position;
  }

  function revealTranscriptCue(index, center = false) {
    const body = ui.panelBody;
    if (!body?.clientHeight || state.tab !== "subs" || index < 0) return;
    ui.transcriptWindow?.ensure(index);
    const cue = ui.transcriptRows?.[index];
    if (!cue) return;
    const bounds = body.getBoundingClientRect();
    const row = cue.getBoundingClientRect();
    if (center || row.top < bounds.top || row.bottom > bounds.bottom) {
      body.scrollTop += row.top - bounds.top - Math.max(0, (body.clientHeight - row.height) / 2);
      ui.transcriptWindow?.scroll();
      ui.transcriptPosition = transcriptPosition();
    }
  }

  function returnToCurrentCue() {
    const video = videoEl();
    if (!video || !state.cues.length || playingAd(video)) return;
    state.followTranscript = true;
    const time = video.currentTime * 1000;
    const index = currentIndex(time);
    revealTranscriptCue(index >= 0 ? index : Math.max(0, navigationIndex(time)), true);
  }

  function highlightTranscript(idx) {
    if (!ui.panelBody) return;
    const active = ui.activeTranscriptRow;
    const current = ui.transcriptRows?.[idx];
    if (active !== current) {
      active?.classList.remove("active");
      current?.classList.add("active");
      ui.activeTranscriptRow = current;
    }
    if (state.followTranscript && state.cues.length) revealTranscriptCue(Math.max(0, state.index));
  }

  function renderPanel(shadowIndex) {
    if (!ui.panel) return;
    if (state.tab !== "subs") {
      translationObserver?.disconnect();
      ui.transcriptWindow?.destroy();
      ui.transcriptWindow = null;
      ui.transcriptRows = null;
      ui.activeTranscriptRow = null;
      ui.transcriptTools.hidden = true;
    }
    ui.panel.querySelectorAll("[data-tab]").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.tab === state.tab);
    });
    ui.panel.classList.toggle("lm-shadow-open", state.tab === "shadow");
    if (state.tab === "shadow" && state.settings.enabled && state.settings.panelOpen) {
      clearAudioReview();
      ui.shadow?.show(shadowIndex);
    } else ui.shadow?.hide();
    if (state.tab === "subs") renderTranscript();
    if (state.tab === "words") renderWordsTab();
    if (state.tab === "learn") renderLearnTab();
  }

  function renderTranscript() {
    if (ui.transcriptWindow) {
      ui.transcriptWindow.destroy();
      ui.transcriptWindow = null;
    } else invalidateJapaneseLines(ui.panelBody);
    translationObserver?.disconnect();
    translationObserver = null;
    ui.transcriptRows = [];
    ui.activeTranscriptRow = null;
    ui.transcriptTools.hidden = !state.cues.length || state.status === "loading" || state.status === "fetching";
    if (state.status === "loading" || state.status === "fetching") {
      ui.panelBody.innerHTML = `<div class="lm-empty">正在读取字幕…</div>`;
      return;
    }
    if (!state.cues.length) {
      ui.panelBody.innerHTML = `<div class="lm-empty">${escapeHtml(state.statusText || "当前视频没有可用字幕。")}</div><button class="lm-chip" id="lm-retry">重新读取字幕</button>`;
      ui.panelBody.querySelector("#lm-retry").addEventListener("click", () => loadCaptions(true));
      return;
    }
    const position = ui.transcriptPosition;
    const fragment = document.createDocumentFragment();
    const lang = captionLanguage();
    const japanese = lang === "ja";
    if (lang !== state.settings.learningLang) {
      const notice = document.createElement("div");
      notice.className = "lm-caption-notice";
      notice.textContent = `未找到${langLabel(state.settings.learningLang)}字幕，当前使用${langLabel(lang)}字幕。`;
      fragment.append(notice);
    }
    if (japanese) {
      const notice = document.createElement("div");
      notice.className = "lm-caption-notice";
      notice.textContent = state.learningTrack?.kind === "asr"
        ? "日语自动字幕：可能有同音字、漏词和专名错误。查词异常时可校正原文，再整句重译。"
        : "日语字幕 · 可校正原文、查询词组或整句重译。";
      if (!state.settings.showNative) {
        const show = document.createElement("button");
        show.type = "button";
        show.dataset.captionAction = "show-native";
        show.textContent = "显示全部译文";
        notice.append(document.createTextNode(" 当前译文已关闭。"), show);
      }
      if (typeof lmYoutubeAudio !== "undefined") {
        const button = document.createElement("button");
        button.type = "button";
        button.dataset.captionAction = "capture";
        button.textContent = lmYoutubeAudio.active ? "关闭原声校对" : "开启原声校对";
        notice.append(document.createTextNode(" "), button);
        if (lmYoutubeAudio.active) notice.append(document.createTextNode(" 请播放日语音轨。暂存最近 30 秒的声音，首次校对下载约 440 MB 模型。"));
      }
      fragment.append(notice);
    }
    function renderRow(i) {
      const cue = state.cues[i];
      const row = document.createElement("div");
      if (i === state.activeIndex) ui.activeTranscriptRow = row;
      row.className = `lm-cue${i === state.activeIndex ? " active" : ""}`;
      row.dataset.seek = String(cue.start);
      row.dataset.index = String(i);
      const time = document.createElement("div");
      time.className = "lm-cue-time";
      time.textContent = formatTime(cue.start);
      if (ui.shadow && lmShadowing.supported(lang)) {
        const practice = document.createElement("button");
        practice.type = "button";
        practice.dataset.shadowCue = String(i);
        practice.textContent = "跟读";
        practice.setAttribute("aria-label", "跟读 " + time.textContent + " 这句");
        row.classList.add("lm-shadow-cue-row");
        row.append(practice);
      }
      const learning = document.createElement("div");
      learning.className = "lm-cue-learning";
      renderWords(learning, cue.text, lang, true, cue.audioTokens, cue.ruby);
      row.append(time, learning);
      const native = state.nativeCues[i]?.text || "";
      // Keep a stable target for the translated track arriving after source.
      // Adding translations never needs to rebuild the source word anchors.
      {
        const nativeLine = document.createElement("div");
        nativeLine.className = "lm-cue-native";
        renderWords(nativeLine, native || (cue.translationPending ? "整句翻译中…" : cue.translationError ? "翻译失败，请点击重译" : state.nativeTrackLoading ? "正在读取译文…" : ""), state.settings.nativeLang, !!native && state.settings.nativeInteractive);
        nativeLine.hidden = !translationVisible(cue);
        nativeLine.setAttribute("aria-live", "polite");
        row.append(nativeLine);
      }
      if (japanese) {
        const actions = document.createElement("div");
        actions.className = "lm-caption-actions";
        actions.innerHTML = '<button type="button" data-caption-action="edit">校正原文</button><button type="button" data-caption-action="translate">整句重译</button>';
        if (typeof lmYoutubeAudio !== "undefined" && lmYoutubeAudio.active) {
          const audio = document.createElement("button");
          audio.type = "button"; audio.dataset.captionAction = "audio"; audio.textContent = "原声校对本句";
          actions.append(audio);
        }
        if (cue.audioTokens) {
          const undo = document.createElement("button");
          undo.type = "button"; undo.dataset.captionAction = "undo-reading"; undo.textContent = "恢复词典注音";
          actions.append(undo);
        }
        row.append(actions);
        if (audioReview?.cue === cue) row.append(audioReview.panel);
        if (cue.originalText !== undefined && cue.originalText !== cue.text) {
          const original = document.createElement("details");
          original.className = "lm-caption-original";
          const summary = document.createElement("summary");
          summary.textContent = "已校正 · 查看原字幕";
          const text = document.createElement("p");
          text.textContent = cue.originalText;
          const undo = document.createElement("button");
          undo.textContent = "恢复原字幕";
          undo.addEventListener("click", () => {
            clearAudioReview(); delete cue.audioTokens;
            cue.text = cue.originalText;
            cue.ruby = cue.originalRuby;
            delete cue.originalRuby;
            delete cue.originalText;
            cue.translationError = false;
            cue.translationPending = false;
            state.nativeCues[i] = null;
            hideDict(); renderTranscript(); renderCurrent(); queueTranslation(i, true);
          });
          original.append(summary, text, undo);
          row.append(original);
        }
      }
      if (japanese || cue.translationError) syncTranslationAction(row, cue, japanese);
      if (typeof lmSentenceButton === "function") row.append(lmSentenceButton(() => {
        const selected = state.cues[i];
        if (!selected) return null;
        return { text: selected.text, translation: state.nativeCues[i]?.text || "", start: selected.start,
          video: state.videoId || location.pathname, title: state.title || document.title, lang, nativeLang: state.settings.nativeLang };
      }));
      translationObserver?.observe(row);
      return row;
    }
    if (typeof lmCreateTranscriptWindow === "function" && lmCreateTranscriptWindow.needed(state.cues.length)) {
      ui.panelBody.replaceChildren(fragment);
      ui.transcriptWindow = lmCreateTranscriptWindow({
        body: ui.panelBody, cues: state.cues, rows: ui.transcriptRows, render: renderRow,
        estimate: japanese ? 150 : 106,
        release(row) {
          translationObserver?.unobserve(row);
          invalidateJapaneseLines(row);
          if (row === ui.activeTranscriptRow) ui.activeTranscriptRow = null;
        },
        keep: page => page.contains(hoverWord) || !!page.querySelector(".lm-caption-editor, .lm-audio-review"),
        shifted() { ui.transcriptPosition = transcriptPosition(); },
        resized() {
          if (state.followTranscript && !playingAd(videoEl())) revealTranscriptCue(state.activeIndex);
        }
      });
      ui.transcriptWindow.update();
    } else {
      state.cues.forEach((cue, i) => {
        const row = renderRow(i);
        ui.transcriptRows.push(row);
        fragment.append(row);
      });
      ui.panelBody.replaceChildren(fragment);
    }
    if (hoverWord && !hoverWord.isConnected) hideDict();
    restoreTranscriptPosition(position);
    if (state.followTranscript) revealTranscriptCue(state.activeIndex);
    observeVisibleTranslations();
  }

  function observeVisibleTranslations() {
    translationObserver?.disconnect();
    translationObserver = null;
    if (state.tab !== "subs" || !ui.panelBody || state.nativeTrackLoading) return;
    if (state.directTranslation && state.settings.showNative) {
      translationObserver = new IntersectionObserver((entries, observer) => {
        if (translationObserver !== observer) return;
        for (const entry of entries) if (entry.isIntersecting && ui.panelBody.contains(entry.target)) {
          queueTranslation(Number(entry.target.dataset.index), false, true);
          observer.unobserve(entry.target);
        }
        drainTranslations();
      }, { root: ui.panelBody, rootMargin: "150px" });
      ui.panelBody.querySelectorAll(".lm-cue").forEach((row) => translationObserver.observe(row));
    }
  }

  function langLabel(code) {
    const found = LM_LANGUAGES.find((item) => item.code === code);
    return found ? found.native : code || "其他";
  }

  function renderWordsTab() {
    invalidateJapaneseLines(ui.panelBody);
    const mine = state.vocab;
    if (!mine.length) {
      ui.panelBody.innerHTML = `<div class="lm-empty">还没有生词。点击字幕中的单词查阅，或右键直接收藏。</div>`;
      return;
    }
    const groups = new Map();
    mine.forEach((item) => {
      const key = item.lang || "und";
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(item);
    });
    ui.panelBody.innerHTML = Array.from(groups.entries())
      .map(([lang, items]) => {
        const rows = items
          .slice(0, 40)
          .map(
            (item) => `<div class="lm-vocab-item" data-id="${item.id}">
          <div><strong>${escapeHtml(item.word)}</strong><span>${escapeHtml(item.translation || "")}</span></div>
          <div><span>${escapeHtml(item.context || "")}</span></div>
        </div>`
          )
          .join("");
        return `<div class="lm-pos">${escapeHtml(langLabel(lang))} · ${items.length}</div>${rows}`;
      })
      .join("");
    ui.panelBody.querySelectorAll(".lm-vocab-item").forEach((el) => {
      el.addEventListener("click", () => {
        const item = state.vocab.find((row) => row.id === el.dataset.id);
        if (item) playPronunciation(item.lang === "ja" ? item.japanese?.baseReading || item.word : item.word, item.lang, state.settings.accent, "");
      });
      el.addEventListener("contextmenu", (ev) => {
        ev.preventDefault();
        const item = state.vocab.find((row) => row.id === el.dataset.id);
        if (item && item.videoUrl) {
          if (item.videoUrl.includes(state.videoId)) seekTo((item.time || 0) * 1000, true);
          else location.href = item.videoUrl;
        }
      });
    });
  }

  async function uniqueWords() {
    const map = new Map();
    const lang = captionLanguage();
    if (lang === "ja" && typeof lmJapaneseClient !== "undefined") {
      const cues = state.cues;
      for (let offset = 0; offset < cues.length; offset += 4) {
        const batch = cues.slice(offset, offset + 4);
        const analyses = await Promise.all(batch.map((cue) => lmJapaneseClient.analyze(cue.text, false, cue.ruby)));
        if (state.cues !== cues || captionLanguage() !== "ja" || state.tab !== "learn") return [];
        analyses.forEach((tokens, index) => {
          const cue = batch[index];
          for (const token of tokens) {
            if (token.isWordLike === false || token.isWord === false || !/[\p{L}\p{N}]/u.test(token.surface || token.text || "")) continue;
            const word = token.lemma || token.surface || token.text;
            const key = japaneseIdentity(token);
            if (!map.has(key)) map.set(key, { key, word, count: 0, context: cue.text, time: cue.start, japanese: token });
            map.get(key).count += 1;
          }
        });
      }
      return Array.from(map.values()).sort((a, b) => b.count - a.count);
    }
    for (const cue of state.cues) {
      for (const token of tokenize(cue.text, lang)) {
        if (!token.word) continue;
        const word = lmNormalizeWord(token.text);
        if (!word || word.length < 2) continue;
        if (!map.has(word)) map.set(word, { word, count: 0, context: cue.text, time: cue.start });
        map.get(word).count += 1;
      }
    }
    return Array.from(map.values()).sort((a, b) => b.count - a.count);
  }

  async function renderLearnTab() {
    invalidateJapaneseLines(ui.panelBody);
    const generation = ++learnGeneration;
    const lang = captionLanguage();
    if (lang === "ja") ui.panelBody.innerHTML = '<div class="lm-empty" role="status">正在分析日语词形…</div>';
    let words;
    try { words = await uniqueWords(); }
    catch (_) {
      if (generation === learnGeneration && state.tab === "learn") {
        ui.panelBody.innerHTML = '<div class="lm-empty" role="alert">日语词形分析暂不可用，请重试。</div><button class="lm-chip" data-retry-analysis>重新分析</button>';
        ui.panelBody.querySelector("[data-retry-analysis]").addEventListener("click", renderLearnTab);
      }
      return;
    }
    if (generation !== learnGeneration || state.tab !== "learn" || captionLanguage() !== lang) return;
    const saved = new Set(state.vocab.map((item) => item.word.toLowerCase()));
    const knownCount = words.filter((item) => {
      if (lang === "ja") return japaneseKnown(item.japanese || { lemma: item.word });
      const key = `${lang}:${item.word}`;
      return state.known[key] || lmIsCommonWord(item.word, lang);
    }).length;
    const coverage = words.length ? Math.round((knownCount / words.length) * 100) : 0;
    const suggestions = words
      .filter((item) => lang === "ja"
        ? !japaneseSaved(item.japanese) && !japaneseKnown(item.japanese) && !item.japanese.grammar
        : !saved.has(item.word) && !state.known[`${lang}:${item.word}`] && !lmIsCommonWord(item.word, lang))
      .slice(0, 20);
    ui.panelBody.innerHTML = `
      <div class="lm-stat">
        <div><b>${coverage}%</b><span>词汇覆盖</span></div>
        <div><b>${words.length}</b><span>本集词种</span></div>
      </div>
      ${
        suggestions.length
          ? suggestions
              .map(
                (item, index) => `<div class="lm-learn-item">
                  <div><strong>${escapeHtml(item.word)}</strong><span>出现 ${item.count} 次</span></div>
                  <button class="lm-chip" data-save="${escapeHtml(item.word)}" data-suggestion="${index}" data-context="${escapeHtml(item.context)}">收藏</button>
                </div>`
              )
              .join("")
          : `<div class="lm-empty">没有明显的生词建议，或字幕尚未加载。</div>`
      }
    `;
    ui.panelBody.querySelectorAll("[data-save]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const item = suggestions[Number(btn.dataset.suggestion)];
        saveWord(btn.dataset.save, btn.dataset.context, null, lang, item?.japanese || null, item?.time);
      });
    });
  }

  function escapeHtml(value) {
    return String(value || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function seekTo(ms, play) {
    const video = videoEl();
    if (!video || playingAd(video)) return;
    ui.shadow?.interrupt();
    playbackProgress?.skip();
    video.currentTime = Math.max(0, ms / 1000 + 0.01);
    state.lastTickMs = null;
    if (play) video.play().catch(() => {});
    else video.pause();
    renderCurrent();
  }

  function replayCurrent() {
    const cue = state.cues[state.index] || state.cues[currentIndex((videoEl()?.currentTime || 0) * 1000)];
    if (cue) seekTo(cue.start, true);
  }

  function jump(delta, pause) {
    const idx = Math.min(state.cues.length - 1, Math.max(0, state.index + delta));
    const cue = state.cues[idx];
    if (!cue) return;
    seekTo(cue.start, !pause);
    if (pause) videoEl()?.pause();
  }

  let currentAudio = null;

  function stopSpeech() {
    if (currentAudio) {
      currentAudio.pause();
      currentAudio = null;
    }
    if (window.speechSynthesis) window.speechSynthesis.cancel();
  }

  function bytesFromBase64(value) {
    const binary = atob(value);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return bytes;
  }

  function voiceScore(voice) {
    const name = voice.name.toLowerCase();
    let score = 0;
    if (name.includes("google")) score += 6;
    if (name.includes("natural") || name.includes("neural") || name.includes("premium")) score += 8;
    if (name.includes("aria") || name.includes("jenny") || name.includes("libby") || name.includes("sonia")) score += 3;
    if (!voice.localService) score += 2;
    return score;
  }

  function speakNatural(text, lang) {
    if (!window.speechSynthesis) return;
    const utter = new SpeechSynthesisUtterance(text);
    const wanted = String(lang || "en-US").toLowerCase();
    const voices = window.speechSynthesis.getVoices().filter((voice) => voice.lang.toLowerCase().startsWith(wanted.slice(0, 5)));
    voices.sort((a, b) => voiceScore(b) - voiceScore(a));
    if (voices[0]) utter.voice = voices[0];
    utter.lang = lang || "en-US";
    utter.rate = 0.92;
    window.speechSynthesis.speak(utter);
  }

  function accentLang(lang, accent) {
    if (String(lang || "").toLowerCase().startsWith("en")) return accent === "uk" ? "en-GB" : "en-US";
    return lang || "en-US";
  }

  async function playPronunciation(word, lang, accent, audioUrl) {
    stopSpeech();
    const res = await send("LM_PRONOUNCE", {
      text: word,
      tl: accentLang(lang, accent),
      audioUrl: audioUrl || ""
    });
    if (res && res.audio) {
      const url = URL.createObjectURL(new Blob([bytesFromBase64(res.audio)], { type: res.mime || "audio/mpeg" }));
      currentAudio = new Audio(url);
      currentAudio.onended = () => URL.revokeObjectURL(url);
      try {
        await currentAudio.play();
        return;
      } catch (err) {
        URL.revokeObjectURL(url);
      }
    }
    speakNatural(word, accentLang(lang, accent));
  }

  function posLabel(pos) {
    const labels = {
      noun: "名词",
      verb: "动词",
      adjective: "形容词",
      adverb: "副词",
      pronoun: "代词",
      preposition: "介词",
      conjunction: "连词",
      interjection: "感叹词",
      determiner: "限定词",
      article: "冠词",
      numeral: "数词",
      "phrasal verb": "短语动词",
      idiom: "习语"
    };
    return labels[String(pos || "").toLowerCase()] || pos || "释义";
  }

  function renderDict(data, cue, from, sourceAnalysis = null, selected = null, contextTranslation = "", brief = false) {
    const english = String(from || "").toLowerCase().startsWith("en");
    const japanese = /^ja(?:-|$)/i.test(from) ? data.japanese || sourceAnalysis : null;
    const japaneseAudio = japanese && typeof lmJapaneseUi !== "undefined";
    const hasOriginal = Number.isFinite(cue?.start);
    const audioToken = state.dictToken;
    const savedWord = japanese?.lemma || data.word;
    const detailed = (english || japanese) && typeof lmWordCard !== "undefined";
    const accent = state.settings.accent === "uk" ? "uk" : "us";
    const entries = data.entries || [];
    const entryHtml = detailed ? "" : entries.length
      ? entries
          .map((entry) => {
            const items = (entry.items || [])
              .map((item, index) => {
                const synonyms = (item.synonyms || []).filter(Boolean);
                return `<div class="lm-entry">
                  <div class="lm-gloss">${index + 1}. ${escapeHtml(item.gloss || item.definition || "暂无释义")}</div>
                  ${item.definition && item.gloss ? `<div class="lm-def">${escapeHtml(item.definition)}</div>` : ""}
                  ${item.example ? `<div class="lm-ex">例：${escapeHtml(item.example)}</div>` : ""}
                  ${synonyms.length ? `<div class="lm-syn">近义：${escapeHtml(synonyms.join("、"))}</div>` : ""}
                </div>`;
              })
              .join("");
            return `<div class="lm-pos">${escapeHtml(posLabel(entry.pos))} · ${escapeHtml(entry.pos || "")}</div>${items}`;
          })
          .join("")
      : `<div class="lm-dict-senses">${(data.senses || [])
          .map((sense) => `${escapeHtml(sense.pos)}：${escapeHtml((sense.words || []).join("、"))}`)
          .join("<br>") || escapeHtml(data.translation || "暂无释义")}</div>`;
    const accents = brief ? "" : japaneseAudio ? lmJapaneseUi.pronunciationHtml(japanese, data.pronunciation, hasOriginal) : english
      ? `<div class="lm-accents">
          <button data-accent="us" class="${accent === "us" ? "active" : ""}">美式 US<span class="lm-ipa">${escapeHtml(data.phoneticUs || data.phonetic || "")}</span></button>
          <button data-accent="uk" class="${accent === "uk" ? "active" : ""}">英式 UK<span class="lm-ipa">${escapeHtml(data.phoneticUk || data.phonetic || "")}</span></button>
        </div>`
      : `<div class="lm-accents"><button data-accent="read">朗读<span class="lm-ipa">${escapeHtml(data.phonetic || "")}</span></button></div>`;
    ui.dict.innerHTML = brief ? lmWordCard.mini(data, japanese, state.settings.accent) : `
      <div class="lm-dict-head">
        <div>
          <div class="lm-dict-word">${escapeHtml(data.word)}</div>
          ${detailed && (data.summaryLabel || entries.length) ? `<div class="lm-card-muted">${escapeHtml(data.summaryLabel || "词典首义 · 更多含义见下方")}</div>` : ""}
          <div class="lm-dict-trans">${escapeHtml(data.translation || "")}</div>
        </div>
        <div class="lm-dict-actions"><button data-known="1">${japanese && japaneseKnown(japanese) ? "已认识 · 点击取消" : "认识"}</button></div>
      </div>
      ${accents}
      ${japanese && typeof lmJapaneseUi !== "undefined" ? `<details class="lm-card-morphology"><summary>词形与语法 · ${escapeHtml(japanese.lemma || data.word)}</summary>${lmJapaneseUi.cardHtml(japanese)}</details>` : ""}
      ${detailed ? lmWordCard.html(data, cue?.text || "", from) : `${entryHtml}<div class="lm-dict-context">${escapeHtml(cue?.text || "")}</div>`}
      <button class="lm-dict-save">加入生词本</button>
    `;
    const anchorWord = hoverWord;
    ui.dict.querySelector(".lm-open-full")?.addEventListener("click", () => showDict(anchorWord));
    ui.dict.querySelector(".lm-related")?.addEventListener("click", () =>
      showDict(anchorWord, { surface: data.related.form, lang: from, context: cue?.text, lookupForm: true }));
    const group = selected?.group || japanese;
    if (!brief && group && typeof lmJapaneseUi !== "undefined") lmJapaneseUi.bindGroup?.(ui.dict, group, selected?.hint?.partIndex ?? -1, index => {
      const hint = index < 0 ? null : { partIndex: index, groupStart: group.start, groupSurface: group.surface, ruby: group.ruby, groupAudioReading: group.audioReading ? group.reading : undefined };
      showDict(hoverWord, hint ? { surface: group.parts[index].surface, context: cue?.text, group, hint } : null);
    });
    if (japaneseAudio) lmJapaneseUi.bindPronunciation(ui.dict, {
      analysis: japanese, data: data.pronunciation, word: data.word, send,
      isCurrent: () => audioToken === state.dictToken,
      replay: hasOriginal ? () => seekTo(cue.start, true) : null
    });
    else ui.dict.querySelectorAll("[data-accent]").forEach((button) => {
      button.addEventListener("click", async () => {
        const chosen = button.dataset.accent === "uk" ? "uk" : "us";
        if (!brief && button.dataset.accent !== "read") {
          const response = await send("LM_SET_SETTINGS", { settings: { accent: chosen } });
          if (!response.ok) { lmNotify(response.error || "口音设置保存失败，请重试", "error"); return; }
          state.settings.accent = chosen;
          ui.dict.querySelectorAll("[data-accent]").forEach((item) => item.classList.toggle("active", item === button));
        }
        const audioUrl = chosen === "uk" ? data.audioUk : data.audioUs;
        playPronunciation(japanese?.baseReading || data.word, from, chosen, audioUrl);
      });
    });
    ui.dict.querySelector("[data-known]")?.addEventListener("click", async (event) => {
      const button = event.currentTarget;
      if (button.disabled) return;
      button.disabled = true;
      const markKnown = japanese ? !japaneseKnown(japanese) : true;
      const result = await send("LM_MARK_KNOWN", { word: savedWord, lang: from, known: markKnown, ...(japanese ? { japanese: lmJapaneseClient.persistent(japanese) } : {}) });
      button.disabled = false;
      if (!result.ok) { lmNotify(result.error || "标记失败，请重试", "error"); return; }
      state.known = result.known;
      toast(markKnown ? "已标记为认识" : "已取消认识标记");
      if (japanese) button.textContent = markKnown ? "已认识 · 点击取消" : "认识";
      syncWordMarkers();
    });
    ui.vocabButton = lmBindVocabButton(ui.dict.querySelector(".lm-dict-save"), {
      word: savedWord,
      lang: from,
      initialVocab: state.vocabReady ? state.vocab : undefined,
      japanese: japanese ? () => lmJapaneseClient.persistent(japanese) : null,
      send,
      createItem: async () => ({
        word: savedWord,
        translation: data.translation || await data.wordTranslation || "",
        phonetic: data.phonetic || "",
        lang: from,
        nativeLang: state.settings.nativeLang,
        context: cue?.text || "",
        videoTitle: state.title,
        videoUrl: location.href,
        time: cue?.start != null ? cue.start / 1000 : videoEl()?.currentTime || 0,
        ...(japanese ? { japanese: lmJapaneseClient.persistent(japanese) } : {})
      }),
      onChange: ({ saved, item }) => {
        state.vocab = state.vocab.filter((row) => item?.id ? row.id !== item.id : row.lang !== from || row.word.trim().toLowerCase() !== savedWord.trim().toLowerCase());
        if (saved) state.vocab.unshift(item);
        syncWordMarkers();
        if (state.tab !== "subs") renderPanel();
        if (hoverWord?.isConnected) placeDict(hoverWord);
      }
    });
    if (detailed && (!brief || data.directWord)) {
      const anchor = hoverWord, cardToken = state.dictToken, vocabButton = ui.vocabButton;
      lmWordCard.bind(ui.dict, {
        data, brief, context: cue?.text || "", contextTranslation, from, to: state.settings.nativeLang, send,
        isCurrent: () => cardToken === state.dictToken,
        onSaveMeaning: (meaning) => vocabButton.saveMeaning(meaning),
        onQuery: (surface) => showDict(anchor, { surface, lang: from, context: cue?.text || "" }),
        onResize: () => { if (anchor?.isConnected && dictOpen()) placeDict(anchor); }
      });
    }
    if (hoverWord && hoverWord.isConnected) placeDict(hoverWord);
  }

  function placeDict(anchor) {
    if (!anchor || !ui.dict) return;
    const parent = document.fullscreenElement || document.documentElement;
    if (ui.dict.parentElement !== parent) parent.appendChild(ui.dict);
    if (typeof lmPlaceDictionary === "function") {
      lmPlaceDictionary(ui.dict, anchor, { width: document.documentElement.clientWidth, height: window.innerHeight });
      placeBridge(anchor);
      return;
    }
    const margin = 8;
    const gap = 6;
    const word = anchor.getBoundingClientRect();
    const card = ui.dict.getBoundingClientRect();
    const vw = document.documentElement.clientWidth;
    const vh = window.innerHeight;
    let left = word.left;
    if (left + card.width > vw - margin) left = word.right - card.width;
    if (left + card.width > vw - margin) left = vw - card.width - margin;
    if (left < margin) left = margin;
    let top = word.bottom + gap;
    if (top + card.height > vh - margin) top = word.top - card.height - gap;
    if (top < margin) top = Math.max(margin, vh - card.height - margin);
    ui.dict.style.left = `${Math.round(left)}px`;
    ui.dict.style.top = `${Math.round(top)}px`;
    placeBridge(anchor);
  }

  function placeBridge(anchor) {
    if (!ui.bridge || !ui.dict || !anchor) return;
    const parent = ui.dict.parentElement;
    if (parent && ui.bridge.parentElement !== parent) parent.appendChild(ui.bridge);
    const word = anchor.getBoundingClientRect();
    const card = ui.dict.getBoundingClientRect();
    const pad = 16;
    const left = Math.min(word.left, card.left) - pad;
    const top = Math.min(word.top, card.top) - pad;
    const right = Math.max(word.right, card.right) + pad;
    const bottom = Math.max(word.bottom, card.bottom) + pad;
    ui.bridge.style.left = `${Math.round(left)}px`;
    ui.bridge.style.top = `${Math.round(top)}px`;
    ui.bridge.style.width = `${Math.round(Math.max(0, right - left))}px`;
    ui.bridge.style.height = `${Math.round(Math.max(0, bottom - top))}px`;
    ui.bridge.classList.remove("lm-hidden");
  }

  function dictOpen() {
    return !!(ui.dict && !ui.dict.classList.contains("lm-hidden") && hoverWord);
  }

  function inDictZone(node) {
    if (!node) return false;
    if (ui.dict && (node === ui.dict || ui.dict.contains(node))) return true;
    if (ui.bridge && (node === ui.bridge || ui.bridge.contains(node))) return true;
    if (hoverWord && (node === hoverWord || hoverWord.contains(node))) return true;
    return false;
  }

  function pointerInDictZone() {
    if (ui.dict?.contains(document.activeElement) && document.activeElement.matches("input, textarea")) return true;
    if (hoverWord && hoverWord.matches(":hover")) return true;
    if (ui.bridge && ui.bridge.matches(":hover")) return true;
    if (ui.dict && ui.dict.matches(":hover")) return true;
    return false;
  }

  function hideDict() {
    clearTimeout(hoverTimer);
    clearTimeout(hideTimer);
    pendingHoverWord = null;
    hoverWord?.classList.remove("lm-word-active");
    hoverWord = null;
    state.dictToken += 1;
    stopSpeech();
    if (typeof lmJapaneseUi !== "undefined") lmJapaneseUi.stopPronunciation();
    if (ui.dict) ui.dict.classList.add("lm-hidden");
    if (ui.bridge) ui.bridge.classList.add("lm-hidden");
  }

  function scheduleHide() {
    clearTimeout(hideTimer);
    hideTimer = setTimeout(() => {
      if (pointerInDictZone()) return;
      if (ui.subs?.querySelector(".lm-word:hover") || ui.panel?.querySelector(".lm-word:hover")) return;
      hideDict();
    }, 260);
  }

  function scheduleShow(wordEl) {
    if (!wordEl) return;
    if (hoverWord === wordEl && dictOpen()) {
      clearTimeout(hoverTimer);
      pendingHoverWord = null;
      clearTimeout(hideTimer);
      return;
    }
    if (pendingHoverWord === wordEl) return;
    clearTimeout(hoverTimer);
    clearTimeout(hideTimer);
    pendingHoverWord = wordEl;
    let delay = dictionarySession?.hoverDelay(dictionaryQuery(wordEl).query) ?? 200;
    if (delay && ui.panel?.contains(wordEl)) delay = 70;
    if (!delay) {
      showDict(wordEl, null, true);
      return;
    }
    hoverTimer = setTimeout(() => {
      pendingHoverWord = null;
      if (!wordEl.isConnected || !wordEl.matches(":hover") || wordEl.closest(".lm-hidden") || window.getSelection?.()?.isCollapsed === false) return;
      clearTimeout(hideTimer);
      showDict(wordEl, null, true);
    }, delay);
  }

  function dictionaryQuery(wordEl, selected = null) {
    const word = selected?.surface || wordEl.dataset.word;
    const from = selected?.lang || wordEl.dataset.lang || state.settings.learningLang;
    const cueIndex = cueIndexForWord(wordEl);
    const cue = selected?.context ? { ...(state.cues[cueIndex] || {}), text: selected.context } : state.cues[cueIndex];
    const analysis = from === "ja" && !selected?.isPhrase ? selected?.hint || selected || analysisForWord(wordEl) : null;
    const query = {
      word, from, staged: true, to: state.settings.nativeLang, context: cue?.text || "",
      ...(analysis ? { japanese: analysis } : {}), ...(selected?.isPhrase ? { isPhrase: true } : {})
    };
    return { query, cue, cueIndex, analysis };
  }

  async function showDict(wordEl, selected = null, brief = false) {
    if (!wordEl || !wordEl.isConnected) return;
    if (typeof lmJapaneseUi !== "undefined") lmJapaneseUi.stopPronunciation();
    clearTimeout(hoverTimer); clearTimeout(hideTimer); pendingHoverWord = null;
    hoverWord?.classList.remove("lm-word-active");
    hoverWord = wordEl;
    hoverWord.classList.add("lm-word-active");
    const token = ++state.dictToken;
    const { query, cue, cueIndex, analysis } = dictionaryQuery(wordEl, selected);
    const { word, from } = query;
    if (!dictionarySession && typeof lmCreateDictSession === "function") dictionarySession = lmCreateDictSession(send);
    brief = brief && /^(ja|en)(?:-|$)/i.test(from) && typeof lmWordCard !== "undefined";
    if (brief) query.brief = true;
    ui.dict.classList.toggle("lm-mini", brief);
    const cached = dictionarySession?.peek(query);
    const oldHeight = !brief && !cached && dictOpen() ? ui.dict.getBoundingClientRect().height : 0;
    delete ui.dict.dataset.anchorSide;
    ui.dict.classList.remove("lm-hidden");
    ui.dict.scrollTop = 0;
    if (!cached) {
      const preview = dictionarySession?.preview(query);
      ui.dict.innerHTML = `<div class="lm-dict-word">${escapeHtml(word)}</div>${preview ? `<div class="lm-dict-trans">速译 · ${escapeHtml(preview)}</div>` : ""}<div class="lm-empty" role="status">正在查询…</div>`;
      placeDict(wordEl);
      ui.dict.style.minHeight = `${Math.min(oldHeight || (brief ? 80 : 140), parseFloat(ui.dict.style.maxHeight) || 560)}px`;
    }
    const res = cached || await (dictionarySession ? dictionarySession.lookup(query) : send("LM_LOOKUP", query));
    if (token !== state.dictToken || hoverWord !== wordEl) return;
    ui.dict.style.minHeight = "";
    if (!wordEl.isConnected) { hideDict(); return; }
    if (!res.ok) {
      ui.dict.innerHTML = `<div class="lm-dict-word">${escapeHtml(word)}</div><div class="lm-vocab-status" role="alert" data-error="true">${escapeHtml(res.error || "查询失败，请重试")}</div><button type="button" class="lm-chip" data-retry>重新查询</button>`;
      ui.dict.querySelector("[data-retry]").addEventListener("click", () => showDict(wordEl, selected));
      placeDict(wordEl);
      return;
    }
    const data = res.result || { word, translation: "" };
    if (!selected && typeof lmSubtitlePhrases !== "undefined") data.related = lmSubtitlePhrases.get(wordEl, query);
    const contextTranslation = !selected && cue && cue === state.cues[cueIndex] && cue.text === query.context &&
      from === captionLanguage() && query.to === state.settings.nativeLang
      ? state.nativeCues[cueIndex]?.text || "" : "";
    renderDict(data, cue, from, analysis, selected, contextTranslation, brief);
  }

  function onWordHover(ev) {
    if (ev.currentTarget === ui.dict || ev.currentTarget === ui.bridge) {
      clearTimeout(hideTimer);
      if (ev.currentTarget === ui.dict) {
        clearTimeout(hoverTimer);
        pendingHoverWord = null;
      }
      return;
    }
    const word = ev.target.closest?.(".lm-word");
    if (!word || !ev.currentTarget.contains(word) || word.contains(ev.relatedTarget)) return;
    if (window.getSelection?.()?.isCollapsed === false) return;
    scheduleShow(word);
  }

  function onWordLeave(ev) {
    const target = ev.target;
    const next = ev.relatedTarget;
    const leftWord = target.closest && target.closest(".lm-word");
    const leftCard = ui.dict && ui.dict.contains(target);
    const leftBridge = ui.bridge && (target === ui.bridge || ui.bridge.contains(target));
    if (!leftWord && !leftCard && !leftBridge) return;
    if (leftWord?.contains(next)) return;
    clearTimeout(hoverTimer); pendingHoverWord = null;
    if (inDictZone(next)) return;
    scheduleHide();
  }

  function syncWordMarkers(words) {
    if (!words) japaneseSavedSource = null;
    let saved;
    const targets = words || [ui.subs, ui.panel].flatMap(root => Array.from(root?.querySelectorAll(".lm-word") || []));
    targets.forEach((word) => {
      const lang = word.dataset.lang;
      if (lang === "ja" && typeof lmJapaneseUi !== "undefined") {
        const analysis = lmJapaneseUi.tokenFrom(word);
        const isSaved = japaneseSaved(analysis);
        word.classList.toggle("lm-saved", isSaved);
        word.classList.toggle("lm-known", japaneseKnown(analysis));
        word.classList.toggle("lm-rare", !isSaved && state.settings.highlightRare && analysis.common === false && !analysis.grammar);
        return;
      }
      saved ||= new Set(state.vocab.map((item) => `${item.lang}:${item.word.trim().toLowerCase()}`));
      const isSaved = saved.has(`${lang}:${word.dataset.word.trim().toLowerCase()}`);
      word.classList.toggle("lm-saved", isSaved);
      word.classList.toggle("lm-rare", !isSaved && state.settings.highlightRare && !lmIsCommonWord(word.dataset.word, lang));
      word.classList.toggle("lm-known", !!state.known[`${lang}:${lmNormalizeWord(word.dataset.word)}`]);
    });
  }

  async function saveWord(word, context, lookup, lang = state.settings.learningLang, analysis = null, sourceTime = null) {
    lmNotify("正在加入生词本…", "pending");
    const cue = state.cues[state.index];
    const occurrence = { context: context || cue?.text || "", videoTitle: state.title, videoUrl: location.href, time: Number.isFinite(sourceTime) && sourceTime >= 0 ? sourceTime / 1000 : cue?.start != null ? cue.start / 1000 : videoEl()?.currentTime || 0 };
    let data = lookup;
    if (!data) {
      const res = await send("LM_LOOKUP", {
        word,
        from: lang,
        to: state.settings.nativeLang,
        context: occurrence.context,
        ...(analysis ? { japanese: analysis } : {})
      });
      data = res.result || { word, translation: "" };
    }
    const japanese = lang === "ja" ? data.japanese || analysis : null;
    const saved = await send("LM_VOCAB_ADD", {
      item: {
        word: japanese?.lemma || word,
        translation: data.translation,
        phonetic: data.phonetic,
        lang,
        nativeLang: state.settings.nativeLang,
        ...occurrence,
        ...(japanese ? { japanese: lmJapaneseClient.persistent(japanese) } : {})
      }
    });
    if (saved.ok && saved.item) {
      const idx = state.vocab.findIndex((row) => row.id === saved.item.id);
      if (idx >= 0) state.vocab[idx] = saved.item;
      else state.vocab.unshift(saved.item);
      toast(`已收藏 ${word}`);
      syncWordMarkers();
      ui.vocabButton?.refresh();
      if (state.tab !== "subs") renderPanel();
    } else {
      lmNotify(saved.error || "加入生词本失败，请重试", "error");
    }
  }

  function resetPlaybackClock() { state.lastTickMs = null; }

  function onTick() {
    if (!state.settings.enabled) return;
    const id = currentVideoId();
    if (hasBooted && id !== state.videoId) {
      // SPA navigation can finish before the page hook reports its new ID.
      mountUi();
      loadCaptions();
      return;
    }
    if (!id) return;
    const video = videoEl();
    if (!video) return;
    if (hasBooted && playbackProgress) playbackProgress.observe(video, id);
    ui.shadow?.refresh();
    if (playingAd(video)) {
      resetPlaybackClock();
      if (state.activeIndex >= 0) renderCurrent();
      return;
    }
    const ms = video.currentTime * 1000;
    const previous = state.cues[state.activeIndex];
    const elapsed = state.lastTickMs === null ? Infinity : ms - state.lastTickMs;
    if (state.settings.autoPause && !ui.shadow?.active() && !audioReview?.replaying && !video.seeking && !state.peeking && !video.paused && previous && elapsed >= 0 && elapsed <= 1000 && state.lastTickMs < previous.end && ms >= previous.end) video.pause();
    state.lastTickMs = ms;
    const nearest = navigationIndex(ms);
    if (currentIndex(ms, nearest) !== state.activeIndex || (state.activeIndex < 0 && nearest !== state.index)) renderCurrent();
  }

  function isTyping(target) {
    const tag = (target && target.tagName) || "";
    return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || (target && target.isContentEditable);
  }

  function onKeyDown(ev) {
    if (ev.key === "Escape") { ui.shadow?.interrupt(); hideDict(); if (ui.phraseQuery) ui.phraseQuery.hidden = true; return; }
    if (!state.settings.enabled || !currentVideoId() || playingAd(videoEl()) || ev.ctrlKey || ev.altKey || ev.metaKey || isTyping(ev.target)) return;
    const key = ev.key.toLowerCase();
    if (/^(?:[0-9]|arrowleft|arrowright|j|l|home|end)$/.test(key)) playbackProgress?.skip();
    if (!["a", "s", "d"].includes(key)) return;
    ev.preventDefault();
    ev.stopPropagation();
    state.peeking = ev.repeat;
    ui.subs.classList.add("lm-peek");
    if (key === "a") jump(-1, ev.repeat);
    if (key === "s") {
      replayCurrent();
      if (ev.repeat) videoEl()?.pause();
    }
    if (key === "d") jump(1, ev.repeat);
  }

  function onKeyUp(ev) {
    if (!state.settings.enabled || ev.ctrlKey || ev.altKey || ev.metaKey || isTyping(ev.target)) return;
    const key = ev.key.toLowerCase();
    if (!["a", "s", "d"].includes(key)) return;
    ui.subs.classList.remove("lm-peek");
    if (state.peeking) {
      state.peeking = false;
      videoEl()?.play().catch(() => {});
    }
  }

  function onDocClick(ev) {
    const word = ev.target.closest?.(".lm-word");
    if (state.settings.enabled && word && (ui.subs?.contains(word) || ui.panel?.contains(word)) && (!window.getSelection?.() || window.getSelection().isCollapsed)) {
      ev.preventDefault(); ev.stopPropagation();
      if (hoverWord !== word || !dictOpen() || ui.dict.classList.contains("lm-mini")) showDict(word);
      return;
    }
    if (!ui.dict || ui.dict.classList.contains("lm-hidden")) return;
    if (ui.dict.contains(ev.target) || (ev.target.closest && ev.target.closest(".lm-word"))) return;
    hideDict();
  }

  function updatePhraseQuery() {
    if (!ui.phraseQuery) return;
    ui.phraseSelection = null;
    ui.phraseQuery.hidden = true;
    if (!state.settings.enabled || typeof lmJapaneseUi === "undefined") return;
    const selection = document.getSelection?.();
    if (!selection || selection.isCollapsed) return;
    for (const root of [ui.subs, ui.panel]) {
      const selected = lmJapaneseUi.selectionFrom(root, selection);
      if (!selected || selected.lang !== "ja") continue;
      const range = selection.getRangeAt(0);
      const first = range.startContainer.nodeType === 1 ? range.startContainer : range.startContainer.parentElement;
      const anchor = first?.closest(".lm-word") || first;
      if (!anchor) continue;
      const line = anchor.closest(".lm-line, .lm-cue-learning, .lm-cue-native") || root;
      ui.phraseSelection = { ...selected, anchor, context: lmJapaneseUi.textWithoutReading(line) };
      ui.phraseQuery.textContent = `${selected.isPhrase ? "查询短语" : "查询单词"}：${selected.surface.length > 22 ? selected.surface.slice(0, 22) + "…" : selected.surface}`;
      const rect = range.getBoundingClientRect();
      ui.phraseQuery.style.left = `${Math.max(8, Math.min(rect.left, window.innerWidth - 300))}px`;
      ui.phraseQuery.style.top = `${Math.max(8, Math.min(rect.bottom + 8, window.innerHeight - 56))}px`;
      const parent = document.fullscreenElement || document.documentElement;
      if (ui.phraseQuery.parentElement !== parent) parent.appendChild(ui.phraseQuery);
      ui.phraseQuery.hidden = false;
      break;
    }
  }

  let storeGeneration = 0;
  async function refreshStore() {
    const generation = ++storeGeneration;
    const previous = state.settings;
    const [settingsRes, vocabRes] = await Promise.all([
      send("LM_GET_SETTINGS"),
      send("LM_VOCAB_LIST")
    ]);
    if (generation !== storeGeneration) return null;
    if (settingsRes.ok) state.settings = lmMergeSettings(settingsRes.settings);
    else lmNotify(settingsRes.error || "设置读取失败，请重试", "error");
    state.vocabReady = vocabRes.ok && Array.isArray(vocabRes.vocab);
    if (state.vocabReady) {
      state.vocab = vocabRes.vocab;
      state.known = vocabRes.known;
    }
    return {
      reloadCaptions: previous.learningLang !== state.settings.learningLang || previous.nativeLang !== state.settings.nativeLang || (!previous.enabled && state.settings.enabled),
      hideNative: previous.showNative && !state.settings.showNative,
      settingsChanged: JSON.stringify(previous) !== JSON.stringify(state.settings)
    };
  }

  function applyStoredState(result) {
    if (!result) return;
    if (result.hideNative) state.cues.forEach((cue) => { cue.translationRevealed = false; });
    if (result.settingsChanged) {
      if (!state.settings.enabled || result.reloadCaptions) { clearAudioReview(); if (typeof lmYoutubeAudio !== "undefined") lmYoutubeAudio.stop(); }
      syncToolbar();
      placePanel();
      applyCaptionVisibility();
      state.lastTickMs = null;
      if (!state.settings.enabled) {
        playbackProgress?.skip();
        state.loadGen += 1;
        hideDict();
      }
      else {
        renderCurrent();
        if (state.tab === "subs" && !result.reloadCaptions) renderTranscript();
        if (result.reloadCaptions) loadCaptions(true);
      }
    }
    syncWordMarkers();
    if (state.tab !== "subs") renderPanel();
  }

  async function boot() {
    await refreshStore();
    hasBooted = true;
    mountUi();
    loadCaptions();
  }

  window.addEventListener("message", (event) => {
    if (event.source !== window) return;
    const msg = event.data;
    if (!msg || msg.source !== "linguamate-page" || msg.requestId) return;
    if (msg.type === "LM_READY" || msg.type === "LM_NAVIGATE") {
      if (!hasBooted) return;
      if (msg.type === "LM_READY" && captionLoad?.gen === state.loadGen && !state.cues.length) captionRetryRequested = true;
      mountUi();
      loadCaptions();
    }
    if (msg.type === "LM_CAPTIONS" && (!msg.videoId || msg.videoId === currentVideoId())) retryCaptions();
  });

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === "sync" && changes) refreshStore().then(applyStoredState);
    if (area === "local" && changes.vocab) state.vocabReady = false;
    if (area === "local" && (changes.vocab || changes.known)) refreshStore().then((result) => {
      // Applied through the same path as sync changes so a newer vocabulary
      // refresh cannot swallow an in-flight language or enable/disable update.
      applyStoredState(result);
      if (changes.vocab) ui.vocabButton?.refresh();
    });
  });

  window.addEventListener("pagehide", () => ui.shadow?.reset());
  document.addEventListener("visibilitychange", () => { if (document.hidden) ui.shadow?.interrupt(); });
  document.addEventListener("yt-navigate-start", () => {
    ui.shadow?.reset();
    clearAudioReview();
    if (typeof lmYoutubeAudio !== "undefined") lmYoutubeAudio.stop();
  });
  if (playbackProgress) {
    window.addEventListener("pagehide", () => {
      playbackProgress.save(hasBooted && state.settings.enabled ? currentVideoId() : "");
    });
    document.addEventListener("pointerdown", event => {
      if (event.target.closest?.(".ytp-progress-bar-container, .ytp-progress-bar")) playbackProgress.skip();
    }, true);
  }
  document.addEventListener("fullscreenchange", () => {
    placePanel();
    updatePhraseQuery();
  });
  document.addEventListener("yt-navigate-finish", () => { mountUi(); if (hasBooted) loadCaptions(); });
  document.addEventListener("yt-page-data-updated", () => mountUi());
  document.addEventListener("keydown", onKeyDown, true);
  document.addEventListener("keyup", onKeyUp, true);
  document.addEventListener("click", onDocClick, true);
  document.addEventListener("mouseup", updatePhraseQuery);
  document.addEventListener("keyup", updatePhraseQuery);
  document.addEventListener("selectionchange", updatePhraseQuery);
  document.addEventListener("scroll", () => {
    if (!hoverWord || !ui.dict || ui.dict.classList.contains("lm-hidden")) return;
    if (!hoverWord.isConnected) {
      hideDict();
      return;
    }
    placeDict(hoverWord);
  }, true);
  setInterval(() => {
    mountUi();
    onTick();
  }, 250);

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot);
  else boot();
})();
