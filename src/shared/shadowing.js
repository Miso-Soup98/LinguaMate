var lmShadowing = (() => {
  const maxDuration = 18000;
  const storageKey = "lmShadowingPreferences";
  const supported = lang => /^(en|ja)(?:[-_]|$)/i.test(lang || "");
  const usable = cue => cue && Number.isFinite(cue.start) && Number.isFinite(cue.end) &&
    cue.end > cue.start && cue.start >= 0 && cue.end - cue.start <= maxDuration &&
    /[\p{L}\p{N}]/u.test(String(cue.text || "").replace(/^(?:\[[^\]]*\]|【[^】]*】|（[^）]*）|\([^)]*\))$/u, ""));
  const format = ms => Math.floor(ms / 60000) + ":" + String(Math.floor(ms / 1000) % 60).padStart(2, "0");

  function segment(cues, index, count) {
    if (!usable(cues[index])) return null;
    const rows = [cues[index]];
    const start = rows[0].start;
    let end = rows[0].end;
    for (let i = 1; i < count; i++) {
      const next = cues[index + i];
      if (!usable(next) || next.start < start || next.start - end > 2000 || Math.max(end, next.end) - start > maxDuration) break;
      rows.push(next);
      end = Math.max(end, next.end);
    }
    const previousEnd = cues[index - 1]?.end;
    const lead = Number.isFinite(previousEnd) ? Math.min(start, Math.max(start - 180, previousEnd)) : start - 180;
    return { rows, start, end, lead, key: start + "/" + end + "/" + rows.map(row => row.text).join("\n") };
  }

  function nearby(cues, time) {
    const active = cues.findLastIndex(cue => usable(cue) && cue.start <= time && time < cue.end);
    if (active >= 0) return active;
    const next = cues.findIndex(cue => usable(cue) && cue.start >= time);
    return next >= 0 ? next : cues.findLastIndex(usable);
  }

  function create(panel, adapter) {
    panel.innerHTML = [
      '<div class="lm-shadow-heading"><strong>影子跟读</strong><span data-shadow="time"></span></div>',
      '<div class="lm-shadow-picker"><button type="button" data-shadow="previous">上一句</button><button type="button" data-shadow="current">用播放位置选句</button><button type="button" data-shadow="next">下一句</button></div>',
      '<div class="lm-shadow-cue" data-shadow="cue" lang="en"></div><div class="lm-shadow-blind-note" data-shadow="blind" hidden>先用耳朵听，练完显示字幕</div>',
      '<details data-shadow="translation" hidden><summary>查看译文</summary><div></div></details>',
      '<fieldset data-shadow="options"><legend>练习设置</legend><div class="lm-shadow-fields">',
      '<label>练法<select data-shadow="mode"><option value="shadow">同步跟读</option><option value="repeat">听后复述</option></select></label>',
      '<label>练习速度<select data-shadow="rate"><option value="0.65">0.65×</option><option value="0.8" selected>0.8×</option><option value="0.9">0.9×</option><option value="1">1×</option></select></label>',
      '<label>练习轮数<select data-shadow="rounds"><option>1</option><option selected>2</option><option>3</option><option>5</option></select></label>',
      '<label>练习范围<select data-shadow="count"><option value="1">这一句</option><option value="2">连续 2 句</option><option value="3">连续 3 句</option></select></label>',
      '<label>字幕提示<select data-shadow="captions"><option value="always">一直显示</option><option value="prepare">开口时隐藏</option><option value="hidden">练完再看</option></select></label>',
      '<label data-shadow="reading">假名注音<select data-shadow="furigana"><option value="off">关闭</option><option value="all">显示</option></select></label>',
      '</div><p data-shadow="tip"></p><label class="lm-shadow-record"><input type="checkbox" data-shadow="record">录制我的声音</label></fieldset>',
      '<div class="lm-shadow-transport"><button type="button" data-shadow="listen">听原声 · 1×</button><button type="button" data-shadow="start">开始练习</button><button type="button" data-shadow="finish" hidden>说完了</button><button type="button" data-shadow="stop" hidden>停止</button></div>',
      '<div class="lm-shadow-feedback"><div data-shadow="status" role="status"></div><progress data-shadow="progress" max="1" value="0" aria-label="本阶段进度" hidden></progress><small data-shadow="countdown"></small></div>',
      '<button type="button" data-shadow="authorize" hidden>打开麦克风授权</button>',
      '<section class="lm-shadow-attempts" data-shadow="attempts" hidden aria-label="本段录音"><strong>我的录音</strong><div></div></section>'
    ].join("");
    const controls = Object.fromEntries(Array.from(panel.querySelectorAll("[data-shadow]"), el => [el.dataset.shadow, el]));
    let scope = "", index = -1, selectedStart, clip, visible = false, job, resumeRound = 0;
    let renderedText = "", renderedKey = "", message = "", recordings = [], preferencesTouched = false;
    let lastContext, timer, rateAfterAd;
    const setText = (el, text) => { if (el.textContent !== text) el.textContent = text; };
    const settingNames = ["mode", "rate", "rounds", "count", "captions", "furigana"];
    const prefs = () => Object.fromEntries(settingNames.map(name => [name, controls[name].value]));

    if (typeof chrome !== "undefined" && chrome.storage?.local) {
      chrome.storage.local.get(storageKey, result => {
        if (chrome.runtime.lastError || preferencesTouched || job) return;
        const saved = result?.[storageKey] || {};
        for (const name of settingNames) {
          if (Array.from(controls[name].options).some(option => option.value === saved[name])) controls[name].value = saved[name];
        }
        if (visible) refresh();
      });
    }
    function announce(text) { message = text; setText(controls.status, text); }
    function pauseRecordings() { panel.querySelectorAll("audio").forEach(audio => { if (!audio.paused) audio.pause(); }); }
    function removeRecording(item) {
      URL.revokeObjectURL(item.url);
      recordings = recordings.filter(recording => recording !== item);
    }
    function attempts() {
      const list = controls.attempts.lastElementChild;
      list.replaceChildren();
      const selected = recordings.filter(entry => entry.key === clip?.key);
      controls.attempts.hidden = selected.length === 0;
      for (const item of selected) {
        const row = document.createElement("div");
        row.className = "lm-shadow-attempt";
        const label = document.createElement("span");
        label.textContent = "第 " + item.round + " 轮 · " + item.mode + " · " + item.rate + "×";
        const player = document.createElement("audio");
        player.controls = true;
        player.preload = "none";
        player.src = item.url;
        player.setAttribute("aria-label", label.textContent);
        player.addEventListener("play", () => {
          if (job) { player.pause(); return; }
          for (const other of list.querySelectorAll("audio")) if (other !== player && !other.paused) other.pause();
          const context = adapter.read();
          if (context.video && !context.blocked) context.video.pause();
        });
        const compare = document.createElement("button");
        compare.type = "button";
        compare.textContent = "原声 → 我的录音";
        compare.onclick = () => begin(true, player);
        const download = document.createElement("a");
        download.href = item.url;
        download.download = "linguamate-shadowing-" + item.round + "." + item.extension;
        download.textContent = "下载";
        const remove = document.createElement("button");
        remove.type = "button";
        remove.textContent = "删除";
        remove.onclick = () => { removeRecording(item); attempts(); };
        row.append(label, player, compare, download, remove);
        list.appendChild(row);
      }
    }

    function updateBlind() {
      const hide = Boolean(job && !job.preview && (job.captions === "hidden" ||
        job.captions === "prepare" && ["shadow", "repeat"].includes(job.kind) && job.phase !== "countdown"));
      controls.cue.hidden = hide;
      controls.blind.hidden = !hide;
      controls.translation.hidden = hide || !controls.translation.lastElementChild.textContent;
      if (hide) controls.translation.open = false;
      adapter.blind(hide);
    }

    function update(context) {
      const canStart = Boolean(clip && context.enabled && context.video && !context.blocked);
      controls.options.disabled = !!job;
      controls.previous.disabled = !!job || index <= 0;
      controls.next.disabled = !!job || index < 0 || index >= context.cues.length - 1;
      controls.current.disabled = !!job || !context.cues.length || !supported(context.lang);
      controls.listen.disabled = !canStart || !!job;
      controls.start.disabled = !canStart || !!job;
      controls.start.hidden = !!job;
      controls.stop.hidden = !job;
      controls.finish.hidden = job?.phase !== "repeat";
      controls.start.textContent = resumeRound ? "重练中断的一轮" : "开始练习";
      controls.progress.hidden = !job || !["clip", "repeat"].includes(job.phase);
      controls.countdown.hidden = !job;
      controls.authorize.disabled = !!job;
      controls.reading.hidden = !/^ja(?:[-_]|$)/i.test(context.lang || "");
      setText(controls.tip, controls.mode.value === "repeat"
        ? "先听原声，画面暂停后再复述。"
        : "原声一开始就跟着说，尽量只落后几个音。录音时建议戴耳机。");
      updateBlind();
    }

    function renderSelection(context) {
      const before = clip?.key;
      clip = supported(context.lang) ? segment(context.cues, index, Number(controls.count.value)) : null;
      const { text: original, ruby } = lmCaptionContent.join(clip?.rows || [], "\n");
      controls.cue.lang = context.lang || "en";
      const furigana = /^ja(?:[-_]|$)/i.test(context.lang) && controls.furigana.value === "all";
      const readingKey = scope + "/" + furigana + (ruby ? JSON.stringify(ruby) : "");
      if (renderedText !== original || renderedKey !== readingKey) {
        renderedText = original;
        renderedKey = readingKey;
        controls.cue.textContent = original;
        if (original && furigana && typeof lmJapaneseClient !== "undefined") {
          lmJapaneseClient.analyze(original, true, ruby).catch(() => []).then(tokens => {
            if (!visible || renderedKey !== readingKey || renderedText !== original) return;
            const parts = lmCaptionContent.readingParts({ text: original, ruby }, tokens);
            if (!parts.length) return;
            const fragment = document.createDocumentFragment();
            for (const token of parts) {
              const word = token.surface || token.text || "";
              if (token.reading && /\p{Script=Han}/u.test(word)) {
                const ruby = document.createElement("ruby");
                const reading = document.createElement("rt");
                reading.textContent = token.reading;
                ruby.append(word, reading);
                fragment.append(ruby);
              } else fragment.append(word);
            }
            controls.cue.replaceChildren(fragment);
          }).catch(() => {});
        }
      }
      const translated = clip?.rows.map((_, offset) => context.translation(index + offset)).filter(Boolean).join("\n") || "";
      setText(controls.translation.lastElementChild, translated);
      let timing = "";
      if (clip) {
        timing = format(clip.start) + " – " + format(clip.end) + " · " + ((clip.end - clip.start) / 1000).toFixed(1) + " 秒";
        if (Number(controls.count.value) > 1) timing += " · " + clip.rows.length + " 句";
      }
      setText(controls.time, timing);
      if (before !== clip?.key) attempts();
      if (!job) {
        let idle = message;
        if (!supported(context.lang)) idle = "在语伴设置中选择英语或日语字幕，然后用同语言音轨练习。";
        else if (!context.cues.length) idle = "正在等待字幕。可先打开视频的 CC。";
        else if (!clip) idle = "这一句不适合单独练习。请选择不超过 18 秒的对白。";
        else if (context.blocked) idle = "广告播放中，正片练习已暂停。";
        setText(controls.status, idle);
      }
      update(context);
    }

    function restoreRateAfterAd(context) {
      if (!rateAfterAd || context.blocked) return;
      if (context.key === rateAfterAd.key && context.video === rateAfterAd.video &&
          context.video.playbackRate === rateAfterAd.rate) context.video.playbackRate = rateAfterAd.originalRate;
      rateAfterAd = null;
    }

    function refresh(context = adapter.read()) {
      if (!visible) return;
      lastContext = context;
      restoreRateAfterAd(context);
      const nextScope = context.key + "\n" + context.lang;
      if (scope !== nextScope) {
        end("", { pause: false });
        scope = nextScope;
        index = -1;
        selectedStart = undefined;
        for (const entry of [...recordings]) removeRecording(entry);
        attempts();
        controls.authorize.hidden = true;
      }
      if (job) return;
      if (index < 0 || context.cues[index]?.start !== selectedStart) {
        const same = selectedStart === undefined ? -1 : context.cues.findIndex(cue => cue.start === selectedStart);
        index = same >= 0 ? same : nearby(context.cues, context.time);
        selectedStart = context.cues[index]?.start;
      }
      renderSelection(context);
    }

    function choose(next) {
      const context = adapter.read();
      index = next;
      selectedStart = context.cues[next]?.start;
      resumeRound = 0;
      announce("");
      renderSelection(context);
    }
    function adjacent(direction) {
      const { cues } = adapter.read();
      for (let next = index + direction; next >= 0 && next < cues.length; next += direction) {
        if (usable(cues[next])) { choose(next); return; }
      }
    }

    function end(status, { pause = true, resume = false } = {}) {
      const current = job;
      job = null;
      clearInterval(timer);
      if (current) {
        current.mic?.close();
        if (pause) current.video.pause();
        if (lastContext?.blocked) rateAfterAd = current;
        else if (current.video.playbackRate === current.rate) current.video.playbackRate = current.originalRate;
        resumeRound = resume && !current.preview ? current.round : 0;
      } else if (!resume) resumeRound = 0;
      setText(controls.countdown, "");
      announce(status);
      if (lastContext) update(lastContext);
      if (visible && document.activeElement === controls.stop) controls.start.focus({ preventScroll: true });
    }

    function valid(current) {
      if (job !== current) return false;
      const context = adapter.read();
      lastContext = context;
      if (context.key !== current.key || context.lang !== current.lang || !context.enabled) {
        end("视频或字幕已切换，练习已停止。", { pause: false });
        return false;
      }
      // During an advertisement the platform owns the player, including its
      // pause/seek state. The user can repeat the interrupted round afterward.
      if (context.blocked) {
        end("广告结束后，可重练中断的一轮。", { pause: false, resume: true });
        return false;
      }
      if (context.video !== current.video) {
        end("播放器已切换，请重新开始。", { pause: false, resume: true });
        return false;
      }
      return true;
    }

    function stage(current, phase, text) {
      current.phase = phase;
      announce(text);
      update(lastContext);
    }
    function label(current, text) {
      return current.preview ? text : "第 " + current.round + " / " + current.total + " 轮 · " + text;
    }
    function failed(current, error) {
      if (job !== current) return;
      if (error.code === "permission") controls.authorize.hidden = false;
      lastContext = adapter.read();
      end(error.message || "练习中断，请重试。", { pause: !lastContext.blocked, resume: true });
    }

    async function countdown(current, kind) {
      current.kind = kind;
      stage(current, "arming", label(current, current.record && kind !== "listen" ? "正在准备麦克风…" : "准备"));
      current.until = performance.now() + 12000;
      try {
        if (current.record) {
          if (!current.mic) {
            const mic = await lmShadowingMic.open(adapter.send);
            if (!valid(current)) { mic.close(); return; }
            current.mic = mic;
          }
          await current.mic.command(kind === "listen" ? "check" : "arm");
        }
        if (!valid(current)) return;
        current.until = performance.now() + 1700;
        stage(current, "countdown", label(current, kind === "listen" ? "先听原声" : "准备开口"));
      } catch (error) { failed(current, error); }
    }

    function cueStart(current) {
      if (!valid(current)) return;
      const video = current.video;
      const before = adapter.mediaTime(Math.max(0, current.clip.lead));
      const start = adapter.mediaTime(current.clip.start);
      const target = (start - before > 450 ? start : before) / 1000;
      if (!Number.isFinite(target) || !Number.isFinite(video.duration) || target >= video.duration) {
        failed(current, new Error("当前视频无法按字幕定位，请稍后再试。"));
        return;
      }
      current.target = target;
      current.until = performance.now() + 12000;
      stage(current, "seek", label(current, "正在定位原声…"));
      try { video.currentTime = target; }
      catch (_) { failed(current, new Error("播放器暂时无法跳到这句。")); }
    }

    async function play(current) {
      stage(current, "starting", label(current, "正在启动原声…"));
      try {
        if (current.kind === "shadow" && current.mic) await current.mic.command("start");
        if (!valid(current)) return;
        await current.video.play();
        if (!valid(current)) return;
        current.until = performance.now() + 45000;
        stage(current, "clip", label(current, current.kind === "shadow" ? "跟着原声开口" : "听原声"));
      } catch (error) {
        failed(current, error.name === "NotAllowedError" ? new Error("Chrome 阻止了播放，请允许此网站播放后重试。") : error);
      }
    }

    async function speak(current) {
      stage(current, "starting", label(current, "准备复述"));
      current.until = performance.now() + 10000;
      try {
        if (current.mic) await current.mic.command("start");
        if (!valid(current)) return;
        current.started = performance.now();
        current.until = current.started + Math.max(2500, (current.clip.end - current.clip.start) / current.rate + 1200);
        stage(current, "repeat", label(current, "现在复述"));
      } catch (error) { failed(current, error); }
    }

    async function finishRound(current) {
      stage(current, "saving", label(current, "本轮结束"));
      current.until = performance.now() + 10000;
      try {
        if (current.mic) {
          const data = await current.mic.command("stop");
          if (!valid(current)) return;
          const bytes = Uint8Array.from(atob(data.audio), char => char.charCodeAt(0));
          const url = URL.createObjectURL(new Blob([bytes], { type: data.mime }));
          recordings.unshift({ url, key: current.clip.key, round: current.round, mode: current.mode === "repeat" ? "复述" : "跟读",
            rate: current.rate, extension: data.mime.includes("mp4") ? "m4a" : data.mime.includes("ogg") ? "ogg" : "webm" });
          if (recordings.length > 8) removeRecording(recordings.at(-1));
          attempts();
        }
        if (current.round >= current.total) {
          end("已完成 " + current.total + " 轮。" + (current.record ? " 可以回听下方录音，再点「听原声」对照。" : " 可以重练这一段或选下一句。"));
        } else {
          current.round++;
          countdown(current, current.mode === "repeat" ? "listen" : "shadow");
        }
      } catch (error) { failed(current, error); }
    }

    function tick() {
      const current = job;
      if (!current || !valid(current)) return;
      const now = performance.now();
      const video = current.video;
      if (!video.paused && ["arming", "countdown", "repeat", "saving"].includes(current.phase)) {
        end("已切回视频播放，练习已停止。", { pause: false });
        return;
      }
      if (current.phase === "countdown") {
        setText(controls.countdown, String(Math.max(1, Math.ceil((current.until - now) / 1000))));
        if (now < current.until) return;
        setText(controls.countdown, "");
        if (current.kind === "repeat") speak(current);
        else cueStart(current);
      } else if (current.phase === "seek" && !video.seeking && video.readyState >= 2 && Math.abs(video.currentTime - current.target) < 0.45) {
        play(current);
      } else if (current.phase === "clip") {
        const elapsed = lastContext.time;
        if (video.seeking || elapsed < current.clip.start - 850 || elapsed > current.clip.end + 1200) {
          end("检测到手动跳转，练习已停止。", { pause: false });
        } else if (elapsed >= current.clip.end - 25 || video.ended) {
          video.pause();
          if (current.preview) {
            end(current.comparison ? "现在播放你的录音。" : "原声播放完毕。");
            current.comparison?.play().catch(() => announce("原声播放完毕，请点击下方录音的播放按钮。"));
          }
          else if (current.kind === "listen") countdown(current, "repeat");
          else finishRound(current);
        } else if (video.paused) {
          end("播放已暂停，可重练本轮。", { resume: true });
        } else {
          controls.progress.value = Math.max(0, Math.min(1, (elapsed - current.clip.start) / (current.clip.end - current.clip.start)));
        }
      } else if (current.phase === "repeat") {
        setText(controls.countdown, "剩余 " + Math.max(0, Math.ceil((current.until - now) / 1000)) + " 秒");
        controls.progress.value = Math.min(1, (now - current.started) / (current.until - current.started));
        if (now >= current.until) finishRound(current);
      } else if (now >= current.until) {
        failed(current, new Error("播放器或麦克风响应太慢，请重试。"));
      }
      if (job === current && current.phase === "clip" && now >= current.until) failed(current, new Error("原声播放超时，请检查视频是否已缓冲。"));
    }

    function begin(preview, comparison = null) {
      const context = adapter.read();
      refresh(context);
      if (job || !clip || !context.video || !context.enabled || context.blocked) return;
      pauseRecordings();
      const video = context.video;
      if (video.readyState < 1 || !Number.isFinite(video.duration)) {
        announce("请等待正片加载完成后再试。");
        return;
      }
      controls.authorize.hidden = true;
      const rate = preview ? 1 : Number(controls.rate.value);
      const mode = controls.mode.value;
      job = { key: context.key, lang: context.lang, clip, video, originalRate: video.playbackRate, rate, mode,
        total: Number(controls.rounds.value), round: preview ? 1 : Math.min(resumeRound || 1, Number(controls.rounds.value)), preview,
        comparison, record: !preview && controls.record.checked, captions: controls.captions.value };
      if (!preview) resumeRound = 0;
      video.pause();
      video.playbackRate = rate;
      controls.progress.value = 0;
      timer = setInterval(tick, 70);
      if (preview) { job.kind = "listen"; cueStart(job); }
      else countdown(job, mode === "repeat" ? "listen" : "shadow");
      if (job) controls.stop.focus({ preventScroll: true });
    }

    controls.previous.onclick = () => adjacent(-1);
    controls.next.onclick = () => adjacent(1);
    controls.current.onclick = () => { const context = adapter.read(); choose(nearby(context.cues, context.time)); };
    controls.listen.onclick = () => begin(true);
    controls.start.onclick = () => begin(false);
    function stop() {
      if (!job) return;
      lastContext = adapter.read();
      end("已停止练习。", { pause: !lastContext.blocked });
    }
    controls.stop.onclick = stop;
    controls.finish.onclick = () => { if (job?.phase === "repeat") finishRound(job); };
    controls.authorize.onclick = async () => {
      controls.authorize.disabled = true;
      const response = await adapter.send("LM_SHADOW_PERMISSION");
      controls.authorize.disabled = false;
      announce(response?.ok ? "授权后回到视频，再点「开始练习」。" : response?.error || "无法打开麦克风授权页。");
    };
    controls.options.addEventListener("change", event => {
      if (event.target === controls.record && !controls.record.checked) controls.authorize.hidden = true;
      resumeRound = 0;
      announce("");
      preferencesTouched = true;
      if (typeof chrome !== "undefined" && chrome.storage?.local) chrome.storage.local.set({ [storageKey]: prefs() }, () => { void chrome.runtime.lastError; });
      refresh();
    });
    return {
      show(next) {
        visible = true;
        panel.hidden = false;
        refresh();
        if (Number.isInteger(next) && !job) choose(next);
      },
      hide() {
        visible = false;
        panel.hidden = true;
        stop();
        pauseRecordings();
      },
      refresh() {
        if (visible && !job) refresh();
        else if (rateAfterAd) restoreRateAfterAd(adapter.read());
      },
      active: () => !!job,
      interrupt: stop,
      reset() {
        end("", { pause: false });
        rateAfterAd = null;
        scope = "";
        for (const item of [...recordings]) removeRecording(item);
        attempts();
      }
    };
  }
  return { create, supported, segment, nearby };
})();
