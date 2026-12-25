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

test('JS syntax validity across index.html inline scripts, practice-engine.js, dataset, and sw.js', () => {
  const scriptRe = /<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi;
  let match;
  let inlineCount = 0;
  while ((match = scriptRe.exec(indexHtml)) !== null) {
    inlineCount++;
    assert.doesNotThrow(() => new Function(match[1]), `Inline script #${inlineCount} has syntax error`);
  }
  assert.ok(inlineCount >= 2, 'Expected at least 2 inline scripts in index.html');

  for (const rel of ['practice-engine.js', 'data/pianomonica-songs.js', 'sw.js']) {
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

test('Service Worker precache assets exist and include PIANOMONICA practice modules', () => {
  const verMatch = swJs.match(/const\s+VERSION\s*=\s*["']([^"']+)["']/);
  assert.ok(verMatch && verMatch[1] !== 'piano-pwa-v4', 'SW VERSION must be bumped beyond v4');

  const assetsMatch = swJs.match(/const\s+ASSETS\s*=\s*\[([\s\S]*?)\]/);
  assert.ok(assetsMatch, 'ASSETS array missing in sw.js');
  const assets = [...assetsMatch[1].matchAll(/["']([^"']+)["']/g)].map((m) => m[1]);

  assert.ok(assets.includes('./data/pianomonica-songs.js'), 'SW must cache data/pianomonica-songs.js');
  assert.ok(assets.includes('./practice-engine.js'), 'SW must cache practice-engine.js');
  assert.ok(assets.includes('./index.html'), 'SW must cache index.html');

  for (const a of assets) {
    if (a === './') continue;
    const p = path.join(ROOT, a.replace(/^\.\//, ''));
    assert.ok(fs.existsSync(p), `SW cached asset missing on disk: ${a}`);
  }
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
