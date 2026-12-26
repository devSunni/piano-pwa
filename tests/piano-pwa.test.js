'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const indexHtml = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
const swJs = fs.readFileSync(path.join(ROOT, 'sw.js'), 'utf8');
const manifestRaw = fs.readFileSync(path.join(ROOT, 'manifest.webmanifest'), 'utf8');

const { PIANOMONICA_CATEGORIES, PIANOMONICA_SONGS } = require('../data/pianomonica-songs.js');
const engine = require('../practice-engine.js');
const audioDsp = require('../audio-engine.js');

test('JS syntax validity across index.html inline scripts, audio-engine.js, practice-engine.js, dataset, and sw.js', () => {
  const scriptRe = /<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi;
  let match;
  let inlineCount = 0;
  while ((match = scriptRe.exec(indexHtml)) !== null) {
    inlineCount++;
    assert.doesNotThrow(() => new Function(match[1]), `Inline script #${inlineCount} has syntax error`);
  }
  assert.ok(inlineCount >= 2, 'Expected at least 2 inline scripts in index.html');

  for (const rel of ['audio-engine.js', 'practice-engine.js', 'data/pianomonica-songs.js', 'sw.js']) {
    const code = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    assert.doesNotThrow(() => new Function(code), `${rel} has syntax error`);
  }
});

test('PWA manifest, icons, single manifest link, and native touch guards', () => {
  const manifestLinks = indexHtml.match(/<link[^>]+rel=["']manifest["'][^>]*>/gi) || [];
  assert.equal(manifestLinks.length, 1, 'Must have exactly one <link rel="manifest">');
  assert.ok(!indexHtml.includes('data:application/manifest+json'), 'Must never inject data: URI manifest');

  const manifest = JSON.parse(manifestRaw);
  assert.equal(manifest.orientation, 'any', 'manifest orientation must be "any"');
  assert.equal(manifest.display, 'standalone');
  assert.ok(Array.isArray(manifest.icons) && manifest.icons.length >= 3);

  const purposes = manifest.icons.map((i) => i.purpose);
  assert.ok(purposes.includes('any'), 'Must include separate "any" icon');
  assert.ok(purposes.includes('maskable'), 'Must include separate "maskable" icon');
  assert.ok(!purposes.some((p) => String(p).includes('any maskable')), 'Never combine "any maskable"');

  for (const icon of manifest.icons) {
    const full = path.join(ROOT, icon.src);
    assert.ok(fs.existsSync(full), `Missing manifest icon on disk: ${icon.src}`);
  }

  // Native long-press blocking guards
  assert.ok(indexHtml.includes('-webkit-touch-callout: none'), 'Missing -webkit-touch-callout guard');
  assert.ok(indexHtml.includes("addEventListener('contextmenu'"), 'Missing contextmenu guard');
  assert.ok(indexHtml.includes("addEventListener('dragstart'"), 'Missing dragstart guard');
});

test('Service Worker precache assets exist and include audio-engine and PIANOMONICA practice modules', () => {
  const verMatch = swJs.match(/const\s+VERSION\s*=\s*["']piano-pwa-v(\d+)["']/);
  assert.ok(verMatch && Number(verMatch[1]) >= 6, 'SW VERSION must be bumped to piano-pwa-v6 or higher');

  const assetsMatch = swJs.match(/const\s+ASSETS\s*=\s*\[([\s\S]*?)\]/);
  assert.ok(assetsMatch, 'ASSETS array missing in sw.js');
  const assets = [...assetsMatch[1].matchAll(/["']([^"']+)["']/g)].map((m) => m[1]);

  assert.ok(assets.includes('./audio-engine.js'), 'SW must cache audio-engine.js');
  assert.ok(assets.includes('./data/pianomonica-songs.js'), 'SW must cache data/pianomonica-songs.js');
  assert.ok(assets.includes('./practice-engine.js'), 'SW must cache practice-engine.js');
  assert.ok(assets.includes('./index.html'), 'SW must cache index.html');

  for (const a of assets) {
    if (a === './') continue;
    const p = path.join(ROOT, a.replace(/^\.\//, ''));
    assert.ok(fs.existsSync(p), `SW cached asset missing on disk: ${a}`);
  }
});

test('Kids mode is completely removed and app defaults to Studio Piano mode', () => {
  const forbiddenTokens = [
    'modeKidsBtn',
    'kidsPanel',
    'kidsSongSelect',
    'KIDS_SONGS',
    'kids-active',
    'kids-panel',
    '어린이 배우기',
    '무지개 도레미',
    'handleKidsNoteInput'
  ];
  for (const token of forbiddenTokens) {
    assert.ok(!indexHtml.includes(token), `Kids mode artifact still present in index.html: ${token}`);
  }

  assert.match(indexHtml, /mode:\s*'auto'/, 'App must default to Studio Piano auto mode');
  assert.match(indexHtml, /ALLOWED_MODES\s*=\s*\['auto',\s*'dual',\s*'flex',\s*'single',\s*'practice'\]/, 'ALLOWED_MODES must exclude kids');
  assert.ok(indexHtml.includes('<script src="./audio-engine.js"></script>'), 'index.html must load audio-engine.js');
});

test('Audio DSP curves, damped reverb IR, Nyquist safety, click-free envelopes, and polyphony stealing', () => {
  // 1. Soft-clip curve math invariants
  const curve = audioDsp.createSoftClipCurve(4097);
  assert.equal(curve.length, 4097);
  assert.equal(curve[2048], 0, 'Soft-clip curve must map 0 -> 0 exactly (no DC offset)');
  for (let i = 0; i < curve.length; i++) {
    assert.ok(Number.isFinite(curve[i]), `Non-finite soft-clip sample at ${i}`);
    assert.ok(Math.abs(curve[i]) <= 0.96001, `Soft-clip ceiling exceeded at ${i}: ${curve[i]}`);
    if (i > 0) {
      assert.ok(curve[i] >= curve[i - 1] - 1e-6, `Soft-clip curve must be monotonic at ${i}`);
    }
  }
  // Linear region check: u = 0.5 -> x = 0.5 * 0.25 = 0.125
  const idxLinear = Math.round(((0.125 + 1) / 2) * (curve.length - 1));
  assert.ok(Math.abs(curve[idxLinear] - 0.5) < 0.002, 'Soft-clipper must be linear inside |u| <= 0.80');

  // 2. Mock AudioContext for deterministic graph & DSP scheduling verification
  function createMockParam(initial = 0) {
    const events = [];
    return {
      value: initial,
      events,
      setValueAtTime(v, t) { this.value = v; events.push({ op: 'set', v, t }); },
      linearRampToValueAtTime(v, t) { this.value = v; events.push({ op: 'lin', v, t }); },
      exponentialRampToValueAtTime(v, t) {
        assert.ok(v > 0, `exponentialRampToValueAtTime requires positive target, got ${v}`);
        this.value = v;
        events.push({ op: 'exp', v, t });
      },
      setTargetAtTime(v, t, tc) { this.value = v; events.push({ op: 'target', v, t, tc }); },
      cancelScheduledValues(t) { events.push({ op: 'cancel', t }); },
      cancelAndHoldAtTime(t) { events.push({ op: 'hold', t }); }
    };
  }

  function createMockContext(sampleRate = 48000) {
    const createdOscs = [];
    const disconnected = new Set();
    const makeNode = (kind, extra = {}) => Object.assign({
      kind,
      connectedTo: [],
      connect(dest) { this.connectedTo.push(dest); return dest; },
      disconnect() { disconnected.add(this); }
    }, extra);

    return {
      sampleRate,
      currentTime: 0,
      state: 'running',
      destination: makeNode('destination'),
      createdOscs,
      disconnected,
      resume() { return Promise.resolve(); },
      createGain() { return makeNode('gain', { gain: createMockParam(1) }); },
      createBiquadFilter() {
        return makeNode('filter', {
          type: 'lowpass',
          frequency: createMockParam(350),
          Q: createMockParam(1)
        });
      },
      createDynamicsCompressor() {
        return makeNode('compressor', {
          threshold: createMockParam(-24),
          knee: createMockParam(30),
          ratio: createMockParam(12),
          attack: createMockParam(0.003),
          release: createMockParam(0.25)
        });
      },
      createConvolver() { return makeNode('convolver', { normalize: true, buffer: null }); },
      createWaveShaper() { return makeNode('shaper', { curve: null, oversample: 'none' }); },
      createAnalyser() { return makeNode('analyser', { fftSize: 2048, smoothingTimeConstant: 0.8 }); },
      createBuffer(channels, length, rate) {
        const chData = Array.from({ length: channels }, () => new Float32Array(length));
        return {
          numberOfChannels: channels,
          length,
          sampleRate: rate,
          getChannelData(c) { return chData[c]; }
        };
      },
      createOscillator() {
        const osc = makeNode('osc', {
          type: 'sine',
          frequency: createMockParam(440),
          detune: createMockParam(0),
          startedAt: null,
          stoppedAt: null,
          onended: null,
          start(t) { this.startedAt = t; },
          stop(t) { this.stoppedAt = t; }
        });
        createdOscs.push(osc);
        return osc;
      }
    };
  }

  const ctx = createMockContext(48000);
  const dsp = new audioDsp.StudioAudioEngine({ context: ctx, isOffline: true, reverbMix: 0.35, masterVolume: 0.85 });

  // Verify impulse response smoothness (zero onset pop, bounded, decaying tail)
  const ir = dsp.convolver.buffer;
  assert.equal(ir.numberOfChannels, 2);
  for (let ch = 0; ch < 2; ch++) {
    const data = ir.getChannelData(ch);
    assert.equal(data[0], 0, 'Reverb IR must start at 0 (fade-in, no white-noise onset click)');
    let peak = 0;
    for (let i = 0; i < data.length; i++) {
      assert.ok(Number.isFinite(data[i]), 'Reverb IR sample must be finite');
      if (Math.abs(data[i]) > peak) peak = Math.abs(data[i]);
    }
    assert.ok(peak > 0.02 && peak <= 0.5, `Reverb IR peak out of expected range: ${peak}`);
  }

  // Verify all 5 voices across low, mid, and very high (C8 = MIDI 108) registers
  const voices = ['grand', 'epiano', 'bright', 'pad', 'musicbox'];
  const nyquistLimit = ctx.sampleRate * 0.43;
  for (const voiceType of voices) {
    for (const midi of [36, 60, 84, 108]) {
      const prevOscCount = ctx.createdOscs.length;
      const v = dsp.noteOn(midi, 1.0, voiceType, 0.1);
      const addedOscs = ctx.createdOscs.slice(prevOscCount);
      assert.ok(addedOscs.length >= 1, `${voiceType} MIDI ${midi} created no oscillators`);

      // Check Nyquist safety on every created oscillator
      for (const osc of addedOscs) {
        const f = osc.frequency.value;
        assert.ok(f > 0 && f < nyquistLimit, `Aliasing risk in ${voiceType} MIDI ${midi}: osc freq ${f} >= ${nyquistLimit}`);
        assert.ok(osc.stoppedAt !== null && osc.stoppedAt > osc.startedAt, `Oscillator missing finite auto-stop in ${voiceType}`);
      }

      // Envelope must start at 0 with smooth attack ramp
      assert.equal(v.env.gain.events[0].op, 'set');
      assert.equal(v.env.gain.events[0].v, 0, `${voiceType} env must start at 0`);
      assert.equal(v.env.gain.events[1].op, 'lin', `${voiceType} env must ramp linearly on attack`);

      // Release uses independent releaseGain (never cancels env!)
      const envEventsBeforeRelease = v.env.gain.events.length;
      dsp.stopMidi(midi, 0.24, 0.4);
      assert.equal(v.env.gain.events.length, envEventsBeforeRelease, 'Release must not cancel/mutate env.gain');
      assert.equal(v.releaseGain.gain.events.at(-1).v, 0, 'releaseGain must finish at exact 0');

      // Trigger onended cleanup
      v.oscs[0].onended();
      assert.ok(v.cleanedUp, 'Voice should clean up on osc onended');
      assert.ok(ctx.disconnected.has(v.releaseGain), 'releaseGain should be disconnected on cleanup');
    }
  }

  // Verify polyphony voice stealing cap (40 simultaneous sustained notes -> capped <= MAX_POLYPHONY)
  for (let i = 0; i < 40; i++) {
    dsp.noteOn(36 + i, 0.9, 'grand', 1.0 + i * 0.01);
  }
  assert.ok(dsp.getActiveVoiceCount() <= audioDsp.MAX_POLYPHONY, `Polyphony exceeded cap: ${dsp.getActiveVoiceCount()}`);

  // Metronome click has smooth fade-in and routes through masterSumGain
  const prevOscCount = ctx.createdOscs.length;
  dsp.playMetronomeClick(true, 2.0);
  const metroOsc = ctx.createdOscs[prevOscCount];
  assert.ok(metroOsc && metroOsc.stoppedAt > metroOsc.startedAt, 'Metronome oscillator must auto-stop');
});

test('PIANOMONICA song dataset completeness, schema, and title conventions', () => {
  assert.ok(Array.isArray(PIANOMONICA_CATEGORIES) && PIANOMONICA_CATEGORIES.length === 4);
  assert.ok(Array.isArray(PIANOMONICA_SONGS) && PIANOMONICA_SONGS.length === 22);
  assert.ok(!PIANOMONICA_CATEGORIES.some((c) => c.id === 'ballad'), 'Empty ballad category should not appear in public dataset');

  const ids = new Set();
  const byCat = {};
  for (const song of PIANOMONICA_SONGS) {
    assert.ok(!ids.has(song.id), `Duplicate song id: ${song.id}`);
    ids.add(song.id);
    byCat[song.category] = (byCat[song.category] || 0) + 1;

    // English title + Korean explanation in parentheses: "English Title (한국어 설명)"
    assert.match(song.title, /[A-Za-z].*\([가-힣0-9A-Za-z\s·/.,#-]+\)$/, `Title must follow 'English (한국어 설명)': ${song.title}`);
    assert.ok(!song.title.includes('파라랄라라'), `Forbidden transliteration found in title: ${song.title}`);
    assert.ok(song.bpm >= 40 && song.bpm <= 220, `Out-of-range BPM in ${song.id}`);
    assert.ok(song.totalBeats > 0, `Invalid totalBeats in ${song.id}`);
    assert.ok(Array.isArray(song.rh) && song.rh.length > 0, `Empty RH in ${song.id}`);
    assert.ok(Array.isArray(song.lh) && song.lh.length > 0, `Empty LH in ${song.id}`);
    assert.ok(Array.isArray(song.sections) && song.sections.length >= 1, `Missing sections in ${song.id}`);
    assert.ok(Array.isArray(song.tips) && song.tips.length >= 1, `Missing tips in ${song.id}`);

    for (const hand of ['rh', 'lh']) {
      let prev = -1;
      for (const ev of song[hand]) {
        const [beat, dur, midiVal] = ev;
        assert.ok(beat >= prev - 1e-6, `Unsorted beats in ${song.id}.${hand}`);
        prev = beat;
        assert.ok(dur > 0, `Non-positive dur in ${song.id}.${hand}`);
        for (const m of engine.normalizeMidis(midiVal)) {
          assert.ok(m >= 21 && m <= 108, `Out-of-range MIDI ${m} in ${song.id}.${hand}`);
        }
      }
    }
  }

  assert.equal(byCat.carol, 10, 'Expected 10 Christmas carols (XM_01..XM_10)');
  assert.equal(byCat.classic, 2, 'Expected 2 Adult Classics (AC_01..AC_02)');
  assert.equal(byCat.elementary, 10, 'Expected 10 Elementary Concours pieces');
  assert.ok(!ids.has('KB_01'), 'KB_01 must be excluded from public GitHub Pages release');

  const xm05 = PIANOMONICA_SONGS.find((s) => s.id === 'XM_05');
  assert.equal(xm05.title, 'Deck the Halls (크리스마스 캐롤)');
});

test('Keyboard auto-fit covers 100% of required notes for every song in all hand modes', () => {
  for (const song of PIANOMONICA_SONGS) {
    const rhFit = engine.computeKeyboardRange(song.rhRange[0], song.rhRange[1], 10, 22);
    const lhFit = engine.computeKeyboardRange(song.lhRange[0], song.lhRange[1], 10, 22);
    const rhSet = engine.getRenderedMidiSet(rhFit.startOctave, rhFit.whiteKeyCount);
    const lhSet = engine.getRenderedMidiSet(lhFit.startOctave, lhFit.whiteKeyCount);

    for (const ev of song.rh) {
      for (const m of engine.normalizeMidis(ev[2])) {
        assert.ok(rhSet.has(m), `${song.id} RH note MIDI ${m} missing from fitted keyboard C${rhFit.startOctave}/${rhFit.whiteKeyCount}w`);
      }
    }
    for (const ev of song.lh) {
      for (const m of engine.normalizeMidis(ev[2])) {
        assert.ok(lhSet.has(m), `${song.id} LH note MIDI ${m} missing from fitted keyboard C${lhFit.startOctave}/${lhFit.whiteKeyCount}w`);
      }
    }

    for (const sec of song.sections) {
      for (const hand of ['both', 'rh', 'lh']) {
        const built = engine.buildPracticeSteps(song, hand, sec.id);
        assert.ok(built.steps.length > 0, `${song.id} section ${sec.id} (${hand}) produced 0 steps`);
      }
    }
  }
});

test('Wait-for-note chord evaluation, playback tempo scaling, and search/filter logic', () => {
  const s = PIANOMONICA_SONGS.find((x) => x.id === 'AC_01');
  assert.ok(s, 'AC_01 must exist');

  // Test multi-note chord step evaluation
  const { steps } = engine.buildPracticeSteps(s, 'both', 'full');
  const chordStep = steps.find((st) => st.requiredMidis.length >= 3);
  assert.ok(chordStep, 'Expected a multi-note chord step in AC_01');

  const sat = new Set();
  // Wrong note should not satisfy or complete
  const wrong = engine.evaluatePracticeInput(chordStep, sat, 21);
  assert.equal(wrong.matched, false);
  assert.equal(wrong.stepCompleted, false);

  // Press notes one by one; only final required note completes step
  chordStep.requiredMidis.forEach((m, idx) => {
    const res = engine.evaluatePracticeInput(chordStep, sat, m);
    assert.equal(res.matched, true);
    assert.equal(res.stepCompleted, idx === chordStep.requiredMidis.length - 1);
  });

  // Tempo scaling check
  const slow = engine.buildPlaybackEvents(s, 'both', 'killer', 50);
  const normal = engine.buildPlaybackEvents(s, 'both', 'killer', 100);
  assert.equal(slow.effectiveBpm, Math.round(s.bpm * 0.5));
  assert.ok(slow.totalMs > normal.totalMs * 1.9, '50% tempo should roughly double playback duration');

  // Category & search filter
  assert.equal(engine.filterSongs(PIANOMONICA_SONGS, 'carol', '').length, 10);
  assert.ok(engine.filterSongs(PIANOMONICA_SONGS, 'all', '엘리제').some((x) => x.id === 'EL_01'));
  assert.ok(engine.filterSongs(PIANOMONICA_SONGS, 'classic', 'canon').some((x) => x.id === 'AC_02'));
});
