(() => {
  // Media timestamps include inserted ads; subtitle timestamps describe content.
  // All values are milliseconds. setBreaks replaces the complete interval list,
  // while addBreak adds an observed interval to the currently known timeline.
  const validTime = (value) => typeof value === "number" && Number.isFinite(value) && value >= 0;
  const validBreak = (interval) => interval && typeof interval === "object" && !Array.isArray(interval)
    && validTime(interval.start) && validTime(interval.end) && interval.end > interval.start;

  function merge(intervals) {
    const sorted = intervals.map(({ start, end }) => ({ start, end }))
      .sort((left, right) => left.start - right.start || left.end - right.end);
    const result = [];
    for (const interval of sorted) {
      const previous = result[result.length - 1];
      if (previous && interval.start <= previous.end) previous.end = Math.max(previous.end, interval.end);
      else result.push(interval);
    }
    return result;
  }

  function create() {
    let intervals = [];
    return {
      setBreaks(value) {
        // A malformed manifest must not erase a previously usable timeline.
        if (!Array.isArray(value) || !Array.from(value).every(validBreak)) return false;
        intervals = merge(value);
        return true;
      },
      addBreak(start, end) {
        if (!validBreak({ start, end })) return false;
        intervals = merge([...intervals, { start, end }]);
        return true;
      },
      toContent(mediaMs) {
        if (!validTime(mediaMs)) return NaN;
        let removed = 0;
        for (const interval of intervals) {
          if (mediaMs < interval.start) break;
          // The content clock stands still throughout an inserted ad.
          if (mediaMs < interval.end) return interval.start - removed;
          removed += interval.end - interval.start;
        }
        return Math.max(0, mediaMs - removed);
      },
      toMedia(contentMs) {
        if (!validTime(contentMs)) return NaN;
        let removed = 0;
        for (const interval of intervals) {
          if (contentMs < interval.start - removed) break;
          // At the shared content boundary, seek past the whole ad interval.
          removed += interval.end - interval.start;
        }
        const result = contentMs + removed;
        return Number.isFinite(result) ? result : NaN;
      },
      reset() { intervals = []; },
      breaks() { return intervals.map(({ start, end }) => ({ start, end })); }
    };
  }

  function navigationIndex(cues, ms) {
    let low = 0, high = cues.length;
    while (low < high) {
      const mid = Math.floor((low + high) / 2);
      if (cues[mid].start <= ms) low = mid + 1;
      else high = mid;
    }
    return low - 1;
  }

  // A poll estimates the end of a line. A transition (including silence)
  // confirms it. Replaying the line must not extend it into a known gap.
  const confirmedEnds = new WeakSet();

  // Prime can wrap Japanese dialogue at a different character in fullscreen.
  // Keep the original text for display and preserve word boundaries in English.
  const wrapSpace = /([\p{Script=Han}\u3001-\u30ff])\s+(?=[\p{Script=Han}\u3001-\u30ff])/gu;
  function sameCaptionText(a, b) {
    if (a === b) return true;
    if (!a || !b) return false;
    return a.replace(wrapSpace, "$1") === b.replace(wrapSpace, "$1");
  }

  function sameCaption(a, b) {
    return sameCaptionText(a?.text, b?.text) ||
      !!(a?.ruby && lmCaptionContent.isFlattenedRuby(b, a)) ||
      !!(b?.ruby && lmCaptionContent.isFlattenedRuby(a, b));
  }

  function recordLiveCaption(cues, translations, last, now, text, lookaheadMs, ruby) {
    const incoming = { text, ruby };
    function enrich(index) {
      if (!ruby) return false;
      const cue = cues[index], original = cue.text;
      const changed = lmCaptionContent.applyRuby(cue, incoming, { restore: true });
      if (original !== cue.text) translations[index] = "";
      return changed;
    }
    const continuous = last && now >= last.at && now - last.at <= 1500;
    const previous = continuous ? cues[last.index] : null;
    const continuing = sameCaption(previous, incoming);
    if (previous && !continuing && now > previous.start && !confirmedEnds.has(previous)) {
      previous.end = Math.min(now, cues[last.index + 1]?.start ?? Infinity);
      confirmedEnds.add(previous);
    }
    if (!text) return { at: now, index: -1, changed: false };

    let index = navigationIndex(cues, now);
    const left = cues[index];
    const right = cues[index + 1];
    // A seek near an estimated end can land just beyond the last poll.
    const nearTail = !continuous && left && !confirmedEnds.has(left) && now - left.end <= lookaheadMs;
    const matchesLeft = previous === left ? continuing : sameCaption(left, incoming);
    const reuse = matchesLeft && (now < left.end || nearTail);
    const nearNext = right && right.start - now <= lookaheadMs && sameCaption(right, incoming);
    const reachedRepeat = nearNext && confirmedEnds.has(previous) && now >= previous.end;
    // A short cue can arrive one poll late on replay. Only match the known
    // immediate successor in playback order, never a distant repeated phrase.
    if (!reuse && !continuing && !nearNext && previous && index > last.index + 1) {
      const next = cues[last.index + 1];
      if (now - next.start <= lookaheadMs && sameCaption(next, incoming)) {
        return { at: now, index: last.index + 1, changed: enrich(last.index + 1) };
      }
    }
    let changed = false;
    if (continuing && index === last.index + 1 && matchesLeft && !confirmedEnds.has(previous)) {
      // Playback bridged a hole in a partially watched line. Keep the original
      // later object so its outstanding translation can still find the row.
      left.start = previous.start;
      if (previous.ruby) {
        const original = left.text;
        lmCaptionContent.applyRuby(left, previous, { restore: true, fillOnly: true });
        if (original !== left.text) translations[index] = "";
      }
      index = last.index;
      cues.splice(index, 1);
      const [priorTranslation] = translations.splice(index, 1);
      if (!translations[index] && priorTranslation && sameCaptionText(previous.text, left.text)) translations[index] = priorTranslation;
      changed = true;
    } else if (!reuse && continuing && !reachedRepeat) {
      index = last.index;
    } else if (!reuse) {
      const replace = left?.start === now;
      if (!replace) index++;
      if (nearNext) {
        if (replace) {
          cues.splice(index, 1);
          translations.splice(index, 1);
        }
        right.start = now;
      } else {
        cues.splice(index, Number(replace), { start: now, end: now + lookaheadMs, text });
        translations.splice(index, Number(replace), "");
      }
      const prior = cues[index - 1];
      if (prior) prior.end = Math.min(prior.end, now);
      changed = true;
    }
    const cue = cues[index];
    if (enrich(index)) changed = true;
    if (!confirmedEnds.has(cue)) {
      cue.end = Math.min(Math.max(cue.end, now + lookaheadMs), cues[index + 1]?.start ?? Infinity);
    }
    return { at: now, index, changed };
  }

  globalThis.lmPrimeTimeline = { create, navigationIndex, recordLiveCaption, sameCaptionText, sameCaption };
})();
