/* PIANOMONICA Practice Engine — shared by Studio Piano PWA and Node.js unit tests. */
(function (root) {
  'use strict';

  const NOTE_NAMES_EN = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
  const NOTE_NAMES_KO = ['도', '도#', '레', '레#', '미', '파', '파#', '솔', '솔#', '라', '라#', '시'];
  const WHITE_OFFSETS = [0, 2, 4, 5, 7, 9, 11];
  const BLACK_PCS = new Set([1, 3, 6, 8, 10]);

  function normalizeMidis(midiOrArr) {
    if (Array.isArray(midiOrArr)) {
      return [...new Set(midiOrArr.map((m) => Number(m)))].sort((a, b) => a - b);
    }
    return [Number(midiOrArr)];
  }

  function midiToKorean(midi, withOctave) {
    const pc = ((midi % 12) + 12) % 12;
    const oct = Math.floor(midi / 12) - 1;
    return withOctave ? `${NOTE_NAMES_KO[pc]}${oct}` : NOTE_NAMES_KO[pc];
  }

  function midiToEnglish(midi) {
    const pc = ((midi % 12) + 12) % 12;
    const oct = Math.floor(midi / 12) - 1;
    return `${NOTE_NAMES_EN[pc]}${oct}`;
  }

  function isFingerLabel(label) {
    return typeof label === 'string' && /^[1-5]$/.test(label.trim());
  }

  function formatKeyGuideBadge(midi, label, showFinger) {
    const sol = midiToKorean(midi, false);
    const clean = (label || '').trim();
    if (showFinger && isFingerLabel(clean)) {
      return `${clean}·${sol}`;
    }
    if (clean && clean !== sol && clean.length <= 4 && !/^[0-9]+$/.test(clean)) {
      return clean;
    }
    return sol;
  }

  function getSectionBounds(song, sectionId) {
    const sections = Array.isArray(song.sections) && song.sections.length
      ? song.sections
      : [{ id: 'full', label: '전곡', startBeat: 0, endBeat: song.totalBeats }];
    const found = sections.find((s) => s.id === sectionId) || sections[0];
    return {
      id: found.id,
      label: found.label,
      startBeat: Number(found.startBeat) || 0,
      endBeat: Number(found.endBeat) || Number(song.totalBeats) || 0
    };
  }

  /**
   * Build beat-grouped steps for wait-for-note and timeline display.
   * handMode: 'both' | 'rh' | 'lh'
   */
  function buildPracticeSteps(song, handMode, sectionId) {
    const hand = ['both', 'rh', 'lh'].includes(handMode) ? handMode : 'both';
    const bounds = getSectionBounds(song, sectionId);
    const EPS = 0.025;

    const collectEvents = (list, handKey) => {
      const out = [];
      (list || []).forEach((ev) => {
        const beat = Number(ev[0]);
        const dur = Number(ev[1]);
        if (beat + 1e-6 < bounds.startBeat || beat >= bounds.endBeat - 1e-6) return;
        const midis = normalizeMidis(ev[2]);
        const label = typeof ev[3] === 'string' ? ev[3].trim() : '';
        out.push({ beat, dur, midis, label, hand: handKey });
      });
      return out;
    };

    const rhAll = collectEvents(song.rh, 'rh');
    const lhAll = collectEvents(song.lh, 'lh');

    const activeRaw = hand === 'rh'
      ? rhAll
      : hand === 'lh'
        ? lhAll
        : rhAll.concat(lhAll);

    activeRaw.sort((a, b) => (a.beat - b.beat) || (a.hand === 'lh' ? -1 : 1));

    const steps = [];
    activeRaw.forEach((ev) => {
      const last = steps[steps.length - 1];
      if (last && Math.abs(last.beat - ev.beat) <= EPS) {
        if (ev.hand === 'rh') last.rh.push(ev);
        else last.lh.push(ev);
        last.dur = Math.max(last.dur, ev.dur);
      } else {
        steps.push({
          index: steps.length,
          beat: ev.beat,
          dur: ev.dur,
          rh: ev.hand === 'rh' ? [ev] : [],
          lh: ev.hand === 'lh' ? [ev] : [],
          accompany: []
        });
      }
    });

    // Attach optional gentle accompaniment notes from the non-practiced hand
    const otherRaw = hand === 'rh' ? lhAll : (hand === 'lh' ? rhAll : []);
    if (otherRaw.length && steps.length) {
      steps.forEach((step, idx) => {
        const nextBeat = idx + 1 < steps.length ? steps[idx + 1].beat : bounds.endBeat;
        step.accompany = otherRaw.filter(
          (ev) => ev.beat >= step.beat - EPS && ev.beat < nextBeat - EPS
        );
      });
    }

    // Finalize unique sorted required MIDI notes per step
    steps.forEach((step) => {
      const rhMidis = [];
      const lhMidis = [];
      const guideMap = {};

      step.rh.forEach((ev) => {
        ev.midis.forEach((m) => {
          if (!rhMidis.includes(m)) rhMidis.push(m);
          guideMap[`rh:${m}`] = ev.label;
        });
      });
      step.lh.forEach((ev) => {
        ev.midis.forEach((m) => {
          if (!lhMidis.includes(m)) lhMidis.push(m);
          guideMap[`lh:${m}`] = ev.label;
        });
      });

      rhMidis.sort((a, b) => a - b);
      lhMidis.sort((a, b) => a - b);
      step.rhMidis = rhMidis;
      step.lhMidis = lhMidis;
      step.requiredMidis = [...new Set(rhMidis.concat(lhMidis))].sort((a, b) => a - b);
      step.guideMap = guideMap;
    });

    return {
      bounds,
      steps
    };
  }

  /**
   * Compute optimal (startOctave, whiteKeyCount) for Piano PWA keyboard builder so
   * EVERY MIDI note in [minMidi, maxMidi] (including boundary black keys) is rendered.
   */
  function computeKeyboardRange(minMidi, maxMidi, minWhites, maxWhites) {
    const lo = Number.isFinite(minMidi) ? Math.max(24, Math.min(96, minMidi)) : 60;
    const hi = Number.isFinite(maxMidi) ? Math.max(lo, Math.min(108, maxMidi)) : 72;
    const minW = Math.max(8, minWhites || 10);
    const maxW = Math.min(24, maxWhites || 22);

    const startOctave = Math.max(1, Math.min(6, Math.floor(lo / 12) - 1));
    const startMidi = (startOctave + 1) * 12;

    // If highest note is a black key, we must include the next white key above it
    // because buildKeyboard only draws black keys strictly before the final white key.
    const requiredTopWhiteMidi = BLACK_PCS.has(((hi % 12) + 12) % 12) ? hi + 1 : hi;

    let whiteCount = 0;
    let octShift = 0;
    let step = 0;
    let lastWhiteMidi = startMidi;

    while (whiteCount < maxW) {
      const m = startMidi + octShift * 12 + WHITE_OFFSETS[step];
      if (m > 108) break;
      whiteCount++;
      lastWhiteMidi = m;
      step++;
      if (step >= WHITE_OFFSETS.length) {
        step = 0;
        octShift++;
      }
      if (lastWhiteMidi >= requiredTopWhiteMidi && whiteCount >= minW) {
        break;
      }
    }

    return {
      startOctave,
      whiteKeyCount: Math.max(minW, Math.min(maxW, whiteCount))
    };
  }

  /**
   * Return the exact Set of MIDI notes rendered by piano-pwa's buildKeyboard().
   */
  function getRenderedMidiSet(startOctave, whiteCount) {
    const BLACK_AFTER_WHITE = { 0: 1, 2: 3, 5: 6, 7: 8, 9: 10 };
    const startMidi = (startOctave + 1) * 12;
    const whiteNotes = [];
    let octShift = 0;
    let step = 0;
    while (whiteNotes.length < whiteCount) {
      const midi = startMidi + octShift * 12 + WHITE_OFFSETS[step];
      if (midi <= 108) whiteNotes.push({ midi, pc: WHITE_OFFSETS[step] });
      step++;
      if (step >= WHITE_OFFSETS.length) {
        step = 0;
        octShift++;
      }
      if (startMidi + octShift * 12 > 120) break;
    }
    const set = new Set();
    whiteNotes.forEach((wn, idx) => {
      set.add(wn.midi);
      if (BLACK_AFTER_WHITE[wn.pc] !== undefined && idx < whiteNotes.length - 1) {
        set.add(wn.midi + 1);
      }
    });
    return set;
  }

  /**
   * Evaluate a user's note-on input against the current wait-for-note step.
   */
  function evaluatePracticeInput(step, satisfiedSet, midi) {
    if (!step || !Array.isArray(step.requiredMidis) || !step.requiredMidis.length) {
      return { matched: false, stepCompleted: false, remaining: [] };
    }
    const matched = step.requiredMidis.includes(midi);
    if (matched) {
      satisfiedSet.add(midi);
    }
    const remaining = step.requiredMidis.filter((m) => !satisfiedSet.has(m));
    return {
      matched,
      stepCompleted: matched && remaining.length === 0,
      remaining
    };
  }

  function filterSongs(songs, category, query) {
    const cat = category || 'all';
    const q = (query || '').trim().toLowerCase();
    return (songs || []).filter((song) => {
      if (cat !== 'all' && song.category !== cat) return false;
      if (!q) return true;
      const hay = `${song.id} ${song.title} ${song.composer} ${song.categoryLabel} ${song.keySig} ${song.difficultyLabel}`.toLowerCase();
      return hay.includes(q);
    });
  }

  function buildPlaybackEvents(song, handMode, sectionId, tempoPct) {
    const hand = ['both', 'rh', 'lh'].includes(handMode) ? handMode : 'both';
    const bounds = getSectionBounds(song, sectionId);
    const scale = Math.max(0.4, Math.min(1.5, (Number(tempoPct) || 100) / 100));
    const effectiveBpm = Math.max(30, (Number(song.bpm) || 100) * scale);
    const msPerBeat = (60 / effectiveBpm) * 1000;

    const events = [];
    const pushList = (list, handKey, vel) => {
      (list || []).forEach((ev) => {
        const beat = Number(ev[0]);
        const dur = Number(ev[1]);
        if (beat + 1e-6 < bounds.startBeat || beat >= bounds.endBeat - 1e-6) return;
        const startMs = Math.round((beat - bounds.startBeat) * msPerBeat);
        const durMs = Math.max(90, Math.round(dur * msPerBeat * 0.92));
        normalizeMidis(ev[2]).forEach((midi) => {
          events.push({ startMs, durMs, midi, hand: handKey, vel, beat });
        });
      });
    };

    if (hand === 'both' || hand === 'rh') pushList(song.rh, 'rh', 0.84);
    if (hand === 'both' || hand === 'lh') pushList(song.lh, 'lh', 0.66);
    events.sort((a, b) => a.startMs - b.startMs || a.midi - b.midi);

    const totalMs = Math.max(400, Math.round((bounds.endBeat - bounds.startBeat) * msPerBeat));
    return {
      effectiveBpm: Math.round(effectiveBpm),
      msPerBeat,
      totalMs,
      events
    };
  }

  const api = {
    NOTE_NAMES_EN,
    NOTE_NAMES_KO,
    normalizeMidis,
    midiToKorean,
    midiToEnglish,
    isFingerLabel,
    formatKeyGuideBadge,
    getSectionBounds,
    buildPracticeSteps,
    computeKeyboardRange,
    getRenderedMidiSet,
    evaluatePracticeInput,
    filterSongs,
    buildPlaybackEvents
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
  if (root) {
    root.PianoPracticeEngine = api;
  }
})(typeof window !== 'undefined' ? window : globalThis);
