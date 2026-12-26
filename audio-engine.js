/* Studio Piano Web Audio DSP Engine — shared by index.html, Node.js tests, and OfflineAudioContext DSP verification. */
(function (root) {
  'use strict';

  const MAX_POLYPHONY = 24;
  const LOOKAHEAD_SEC = 0.003;
  const SOFT_CLIP_PRE_GAIN = 0.25; // maps [-4.0, +4.0] bus amplitude into WaveShaper [-1, +1]
  const SOFT_CLIP_LINEAR_LIMIT = 0.80;
  const SOFT_CLIP_CEILING = 0.96;

  function midiToFreq(midi) {
    return 440 * Math.pow(2, (midi - 69) / 12);
  }

  function clamp(val, min, max) {
    return Math.min(max, Math.max(min, val));
  }

  /**
   * Soft-knee saturation curve for WaveShaperNode (input x in [-1, 1] represents u = x / SOFT_CLIP_PRE_GAIN).
   * - For |u| <= 0.80: exact identity (y = u), zero coloration/distortion.
   * - For |u| > 0.80: C1-continuous tanh knee asymptotically bounded at +/- 0.96 (< 1.0).
   */
  function createSoftClipCurve(samples) {
    const n = (samples && samples >= 257) ? (samples | 1) : 4097; // odd length -> exact zero at center
    const curve = new Float32Array(n);
    const kneeSpan = SOFT_CLIP_CEILING - SOFT_CLIP_LINEAR_LIMIT;
    const invPre = 1 / SOFT_CLIP_PRE_GAIN;

    for (let i = 0; i < n; i++) {
      const x = (i / (n - 1)) * 2 - 1;
      const u = x * invPre;
      const absU = Math.abs(u);
      if (absU <= SOFT_CLIP_LINEAR_LIMIT) {
        curve[i] = u;
      } else {
        const excess = (absU - SOFT_CLIP_LINEAR_LIMIT) / kneeSpan;
        const shaped = SOFT_CLIP_LINEAR_LIMIT + kneeSpan * Math.tanh(excess);
        curve[i] = u < 0 ? -shaped : shaped;
      }
    }
    return curve;
  }

  /**
   * Warm, progressively high-frequency damped stereo hall impulse response.
   * Includes an 18ms smooth fade-in to eliminate onset white-noise crackle/fizz.
   */
  function createImpulseResponse(ctx, duration = 1.9, decay = 2.8) {
    const rate = ctx.sampleRate || 44100;
    const length = Math.max(1, Math.floor(rate * duration));
    const impulse = ctx.createBuffer(2, length, rate);
    const fadeInSamples = Math.min(length, Math.max(1, Math.floor(rate * 0.018)));

    let seed = 0x51A0C0DE;
    const nextRand = () => {
      seed = (seed + 0x6D2B79F5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return (((t ^ (t >>> 14)) >>> 0) / 4294967296) * 2 - 1;
    };

    for (let ch = 0; ch < 2; ch++) {
      const data = impulse.getChannelData(ch);
      let lp = 0;
      for (let i = 0; i < length; i++) {
        const frac = i / length;
        const fadeIn = i < fadeInSamples ? (i / fadeInSamples) : 1;
        const env = Math.pow(1 - frac, decay) * fadeIn;
        // Progressive high-frequency damping across decay tail
        const alpha = 0.22 * (1 - frac * 0.72) + 0.03;
        lp += alpha * (nextRand() - lp);
        const sample = lp * env * 0.42;
        data[i] = sample === 0 ? 0 : sample;
      }
    }
    return impulse;
  }

  function safeDisconnect(node) {
    if (!node || typeof node.disconnect !== 'function') return;
    try {
      node.disconnect();
    } catch (e) {}
  }

  function safeStop(osc, when) {
    if (!osc || typeof osc.stop !== 'function') return;
    try {
      osc.stop(when);
    } catch (e) {}
  }

  class StudioAudioEngine {
    constructor(options = {}) {
      this.ctx = options.context || null;
      this.isOffline = Boolean(
        options.isOffline ||
        (this.ctx && typeof OfflineAudioContext !== 'undefined' && this.ctx instanceof OfflineAudioContext)
      );
      this.maxPolyphony = Math.max(4, options.maxPolyphony || MAX_POLYPHONY);
      this.reverbMix = clamp(typeof options.reverbMix === 'number' ? options.reverbMix : 0.32, 0, 1);
      this.masterVolume = clamp(typeof options.masterVolume === 'number' ? options.masterVolume : 0.80, 0, 1);

      this.graphReady = false;
      this.voiceBus = null;
      this.dryGain = null;
      this.wetGain = null;
      this.reverbHPF = null;
      this.reverbLPF = null;
      this.convolver = null;
      this.masterSumGain = null;
      this.dcBlocker = null;
      this.compressor = null;
      this.limiter = null;
      this.preClipGain = null;
      this.softClipper = null;
      this.masterGain = null;
      this.analyser = null;

      // Map<midi, Voice[]>
      this.activeVoices = new Map();
      // All live (including releasing) voices in chronological creation order
      this.allVoices = [];
      this._voiceSeq = 0;

      if (this.ctx) {
        this._initGraph();
      }
    }

    ensureContext() {
      if (!this.ctx) {
        const AudioContextClass =
          (typeof window !== 'undefined' && (window.AudioContext || window.webkitAudioContext)) ||
          (typeof globalThis !== 'undefined' && (globalThis.AudioContext || globalThis.webkitAudioContext));
        if (!AudioContextClass) {
          throw new Error('Web Audio API is not available in this environment');
        }
        this.ctx = new AudioContextClass({ latencyHint: 'interactive' });
        this.isOffline = typeof OfflineAudioContext !== 'undefined' && this.ctx instanceof OfflineAudioContext;
      }
      if (!this.graphReady) {
        this._initGraph();
      }
      if (!this.isOffline && this.ctx.state === 'suspended' && typeof this.ctx.resume === 'function') {
        try {
          const p = this.ctx.resume();
          if (p && typeof p.catch === 'function') p.catch(() => {});
        } catch (e) {}
      }
      return this.ctx;
    }

    _initGraph() {
      const ctx = this.ctx;
      if (!ctx || this.graphReady) return;

      this.voiceBus = ctx.createGain();
      this.voiceBus.gain.value = 1.0;

      this.dryGain = ctx.createGain();
      this.wetGain = ctx.createGain();

      // Warm reverb send conditioning (removes sub-bass mud and high-frequency fizz)
      this.reverbHPF = ctx.createBiquadFilter();
      this.reverbHPF.type = 'highpass';
      this.reverbHPF.frequency.value = 140;
      this.reverbHPF.Q.value = 0.7;

      this.reverbLPF = ctx.createBiquadFilter();
      this.reverbLPF.type = 'lowpass';
      this.reverbLPF.frequency.value = 5800;
      this.reverbLPF.Q.value = 0.7;

      this.convolver = ctx.createConvolver();
      this.convolver.normalize = true;
      this.convolver.buffer = createImpulseResponse(ctx, 1.9, 2.8);

      // Calibrated headroom stage before dynamics processing
      this.masterSumGain = ctx.createGain();
      this.masterSumGain.gain.value = 0.78;

      // Subsonic / DC offset blocker
      this.dcBlocker = ctx.createBiquadFilter();
      this.dcBlocker.type = 'highpass';
      this.dcBlocker.frequency.value = 26;
      this.dcBlocker.Q.value = 0.707;

      // Stage 1: Gentle musical bus compressor (smooth polyphonic leveling)
      this.compressor = ctx.createDynamicsCompressor();
      this.compressor.threshold.value = -16;
      this.compressor.knee.value = 14;
      this.compressor.ratio.value = 3.5;
      this.compressor.attack.value = 0.005;
      this.compressor.release.value = 0.16;

      // Stage 2: Fast safety limiter (catches chord spikes)
      this.limiter = ctx.createDynamicsCompressor();
      this.limiter.threshold.value = -2.5;
      this.limiter.knee.value = 0;
      this.limiter.ratio.value = 20;
      this.limiter.attack.value = 0.001;
      this.limiter.release.value = 0.06;

      // Stage 3: Transparent soft-clipper ceiling (<= 0.96, 100% linear below 0.80)
      this.preClipGain = ctx.createGain();
      this.preClipGain.gain.value = SOFT_CLIP_PRE_GAIN;

      this.softClipper = typeof ctx.createWaveShaper === 'function' ? ctx.createWaveShaper() : null;
      if (this.softClipper) {
        this.softClipper.curve = createSoftClipCurve(4097);
        this.softClipper.oversample = '2x';
      }

      this.masterGain = ctx.createGain();
      this.masterGain.gain.value = this.masterVolume;

      this.analyser = typeof ctx.createAnalyser === 'function' ? ctx.createAnalyser() : null;
      if (this.analyser) {
        this.analyser.fftSize = 1024;
        this.analyser.smoothingTimeConstant = 0.82;
      }

      // Wire graph
      this.voiceBus.connect(this.dryGain);
      this.dryGain.connect(this.masterSumGain);

      this.voiceBus.connect(this.reverbHPF);
      this.reverbHPF.connect(this.reverbLPF);
      this.reverbLPF.connect(this.convolver);
      this.convolver.connect(this.wetGain);
      this.wetGain.connect(this.masterSumGain);

      this.masterSumGain.connect(this.dcBlocker);
      this.dcBlocker.connect(this.compressor);
      this.compressor.connect(this.limiter);

      if (this.softClipper) {
        this.limiter.connect(this.preClipGain);
        this.preClipGain.connect(this.softClipper);
        this.softClipper.connect(this.masterGain);
      } else {
        this.limiter.connect(this.masterGain);
      }

      if (this.analyser) {
        this.masterGain.connect(this.analyser);
        this.analyser.connect(ctx.destination);
      } else {
        this.masterGain.connect(ctx.destination);
      }

      this.graphReady = true;
      this.setReverbMix(this.reverbMix);
      this.setMasterVolume(this.masterVolume);
    }

    _now(explicitTime) {
      if (typeof explicitTime === 'number' && Number.isFinite(explicitTime)) {
        return Math.max(0, explicitTime);
      }
      const base = this.ctx ? this.ctx.currentTime : 0;
      return this.isOffline ? base : base + LOOKAHEAD_SEC;
    }

    setReverbMix(mix, atTime) {
      this.reverbMix = clamp(Number(mix) || 0, 0, 1);
      if (!this.graphReady) return;
      const t = this._now(atTime);
      const dryVal = 1 - this.reverbMix * 0.30;
      const wetVal = this.reverbMix * 0.45;
      if (this.isOffline) {
        this.dryGain.gain.setValueAtTime(dryVal, t);
        this.wetGain.gain.setValueAtTime(wetVal, t);
      } else {
        this.dryGain.gain.setTargetAtTime(dryVal, t, 0.02);
        this.wetGain.gain.setTargetAtTime(wetVal, t, 0.02);
      }
    }

    setMasterVolume(volume, atTime) {
      this.masterVolume = clamp(Number(volume) || 0, 0, 1);
      if (!this.graphReady) return;
      const t = this._now(atTime);
      if (this.isOffline) {
        this.masterGain.gain.setValueAtTime(this.masterVolume, t);
      } else {
        this.masterGain.gain.setTargetAtTime(this.masterVolume, t, 0.02);
      }
    }

    getAnalyser() {
      return this.analyser;
    }

    getActiveVoiceCount() {
      return this.allVoices.length;
    }

    _removeVoice(voice) {
      if (voice.cleanedUp) return;
      voice.cleanedUp = true;

      const idx = this.allVoices.indexOf(voice);
      if (idx !== -1) this.allVoices.splice(idx, 1);

      const list = this.activeVoices.get(voice.midi);
      if (list) {
        const i = list.indexOf(voice);
        if (i !== -1) list.splice(i, 1);
        if (list.length === 0) this.activeVoices.delete(voice.midi);
      }

      voice.nodesToDisconnect.forEach(safeDisconnect);
      voice.nodesToDisconnect.length = 0;
    }

    _enforcePolyphony(now) {
      while (this.allVoices.length >= this.maxPolyphony) {
        // Prefer stealing the oldest already-releasing voice; otherwise steal the oldest active voice
        let victim = this.allVoices.find((v) => v.released && !v.stolen);
        if (!victim) victim = this.allVoices.find((v) => !v.stolen) || this.allVoices[0];
        if (!victim) break;
        victim.stolen = true;
        this._fadeOutVoice(victim, 0.032, now);
        // Remove from activeVoices map immediately so it won't be targeted again
        const list = this.activeVoices.get(victim.midi);
        if (list) {
          const i = list.indexOf(victim);
          if (i !== -1) list.splice(i, 1);
          if (list.length === 0) this.activeVoices.delete(victim.midi);
        }
        // Also detach from polyphony queue if it is already scheduled to stop quickly
        const idx = this.allVoices.indexOf(victim);
        if (idx !== -1) this.allVoices.splice(idx, 1);
      }
    }

    _fadeOutVoice(voice, fadeSec, atTime) {
      if (!voice || voice.cleanedUp || !this.ctx) return;
      const t = Math.max(voice.startTime + 0.001, this._now(atTime));
      const fade = clamp(Number(fadeSec) || 0.04, 0.015, 2.0);
      const rg = voice.releaseGain.gain;

      try {
        if (!voice.released) {
          // First release: releaseGain has been flat at 1.0 since creation -> zero discontinuity!
          voice.released = true;
          rg.setValueAtTime(1.0, t);
          if (fade <= 0.055) {
            rg.linearRampToValueAtTime(0, t + fade);
          } else {
            rg.exponentialRampToValueAtTime(0.001, t + fade * 0.88);
            rg.linearRampToValueAtTime(0, t + fade);
          }
          voice.stopTime = Math.min(voice.autoStopTime, t + fade + 0.018);
          voice.oscs.forEach((o) => safeStop(o, voice.stopTime));
        } else if (t + fade + 0.018 < voice.stopTime) {
          // Already releasing and needs a faster steal fade: hold safely without jumping upward
          if (typeof rg.cancelAndHoldAtTime === 'function') {
            rg.cancelAndHoldAtTime(t);
          } else {
            const cur = clamp(rg.value, 0, 1);
            rg.cancelScheduledValues(t);
            rg.setValueAtTime(cur, t);
          }
          rg.linearRampToValueAtTime(0, t + fade);
          voice.stopTime = t + fade + 0.018;
          voice.oscs.forEach((o) => safeStop(o, voice.stopTime));
        }
      } catch (e) {}
    }

    noteOn(midi, velocity = 0.82, voiceType = 'grand', atTime) {
      const ctx = this.ensureContext();
      const now = this._now(atTime);
      const freq = midiToFreq(midi);
      const vel = clamp(Number(velocity) || 0.82, 0.12, 1.0);

      // Re-striking same note: fade old voice smoothly over 35ms via independent releaseGain
      if (this.activeVoices.has(midi)) {
        this.stopMidi(midi, 0.035, now);
      }

      this._enforcePolyphony(now);

      const voice = this._createVoice(ctx, midi, freq, vel, now, voiceType);
      if (!this.activeVoices.has(midi)) this.activeVoices.set(midi, []);
      this.activeVoices.get(midi).push(voice);
      this.allVoices.push(voice);
      return voice;
    }

    stopMidi(midi, releaseTime = 0.24, atTime) {
      const list = this.activeVoices.get(midi);
      if (!list || !list.length) return;
      const now = this._now(atTime);
      const snapshot = list.slice();
      this.activeVoices.delete(midi);
      snapshot.forEach((voice) => this._fadeOutVoice(voice, releaseTime, now));
    }

    stopAll(releaseTime = 0.08, atTime) {
      const now = this._now(atTime);
      const snapshot = this.allVoices.slice();
      this.activeVoices.clear();
      snapshot.forEach((voice) => this._fadeOutVoice(voice, releaseTime, now));
    }

    playMetronomeClick(isAccent, atTime) {
      const ctx = this.ensureContext();
      const now = this._now(atTime);
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'triangle';
      osc.frequency.setValueAtTime(isAccent ? 1240 : 860, now);

      const peak = isAccent ? 0.24 : 0.14;
      gain.gain.setValueAtTime(0, now);
      gain.gain.linearRampToValueAtTime(peak, now + 0.002);
      gain.gain.exponentialRampToValueAtTime(0.0008, now + 0.036);
      gain.gain.linearRampToValueAtTime(0, now + 0.042);

      osc.connect(gain);
      gain.connect(this.masterSumGain);

      osc.onended = () => {
        safeDisconnect(osc);
        safeDisconnect(gain);
      };
      osc.start(now);
      osc.stop(now + 0.048);
    }

    _createVoice(ctx, midi, freq, vel, now, voiceType) {
      const nyquistLimit = (ctx.sampleRate || 44100) * 0.43;
      const env = ctx.createGain();
      const releaseGain = ctx.createGain();
      const filter = ctx.createBiquadFilter();
      const oscs = [];
      const nodesToDisconnect = [env, releaseGain, filter];

      releaseGain.gain.setValueAtTime(1.0, now);
      env.connect(releaseGain);
      releaseGain.connect(this.voiceBus);

      let autoStopTime = now + 5.05;

      const addPartial = (type, partialFreq, gainVal, detuneCents, targetNode) => {
        if (!Number.isFinite(partialFreq) || partialFreq <= 15 || partialFreq >= nyquistLimit) return null;
        const osc = ctx.createOscillator();
        const g = ctx.createGain();
        osc.type = type;
        osc.frequency.setValueAtTime(partialFreq, now);
        if (detuneCents && osc.detune) {
          osc.detune.setValueAtTime(detuneCents, now);
        }
        g.gain.setValueAtTime(gainVal, now);
        osc.connect(g);
        g.connect(targetNode);
        osc.start(now);
        oscs.push(osc);
        nodesToDisconnect.push(osc, g);
        return osc;
      };

      const addSoftHammer = (targetNode) => {
        const hammerFreq = Math.min(freq * 3.0, nyquistLimit * 0.85);
        if (hammerFreq <= 40 || hammerFreq >= nyquistLimit) return;
        const hOsc = ctx.createOscillator();
        const hGain = ctx.createGain();
        hOsc.type = 'sine';
        hOsc.frequency.setValueAtTime(hammerFreq, now);
        // Smooth 3ms attack + gentle decay routed through filter (no step click)
        hGain.gain.setValueAtTime(0, now);
        hGain.gain.linearRampToValueAtTime(0.08 * vel, now + 0.003);
        hGain.gain.exponentialRampToValueAtTime(0.0005, now + 0.036);
        hGain.gain.linearRampToValueAtTime(0, now + 0.044);
        hOsc.connect(hGain);
        hGain.connect(targetNode);
        hOsc.start(now);
        hOsc.stop(now + 0.052);
        nodesToDisconnect.push(hOsc, hGain);
      };

      if (voiceType === 'grand' || voiceType === 'bright') {
        const isBright = voiceType === 'bright';
        filter.type = 'lowpass';
        const startCutoff = clamp(freq * (isBright ? (5.5 + vel * 3.8) : (4.2 + vel * 3.2)), 420, Math.min(isBright ? 10500 : 8800, nyquistLimit));
        const endCutoff = clamp(freq * (isBright ? 2.5 : 1.85), 260, Math.min(isBright ? 4000 : 3000, nyquistLimit));
        filter.frequency.setValueAtTime(startCutoff, now);
        filter.frequency.exponentialRampToValueAtTime(endCutoff, now + 1.4);
        filter.Q.value = isBright ? 0.85 : 0.65;
        filter.connect(env);

        const partials = isBright
          ? [
              { mult: 1, type: 'triangle', gain: 0.46, detune: 0 },
              { mult: 2, type: 'triangle', gain: 0.24, detune: 1.5 },
              { mult: 3, type: 'sine', gain: 0.18, detune: -1.5 },
              { mult: 4, type: 'sine', gain: 0.12, detune: 2.0 }
            ]
          : [
              { mult: 1, type: 'triangle', gain: 0.48, detune: -1.2 },
              { mult: 1, type: 'sine', gain: 0.27, detune: 1.2 },
              { mult: 2, type: 'sine', gain: 0.17, detune: 0.6 },
              { mult: 3, type: 'sine', gain: 0.08, detune: -0.8 }
            ];

        partials.forEach((p) => addPartial(p.type, freq * p.mult, p.gain, p.detune, filter));
        addSoftHammer(filter);

        const peak = (isBright ? 0.28 : 0.30) * vel;
        const attack = isBright ? 0.007 : 0.008;
        const tailEnd = isBright ? 4.6 : 4.8;
        env.gain.setValueAtTime(0, now);
        env.gain.linearRampToValueAtTime(peak, now + attack);
        env.gain.exponentialRampToValueAtTime(peak * 0.46, now + 0.38);
        env.gain.exponentialRampToValueAtTime(0.0008, now + tailEnd);
        env.gain.linearRampToValueAtTime(0, now + tailEnd + 0.15);
        autoStopTime = now + tailEnd + 0.20;
      } else if (voiceType === 'epiano') {
        filter.type = 'lowpass';
        filter.frequency.setValueAtTime(clamp(freq * 5.0, 500, Math.min(6200, nyquistLimit)), now);
        filter.Q.value = 0.6;
        filter.connect(env);

        const carrier = ctx.createOscillator();
        const carrierGain = ctx.createGain();
        carrier.type = 'sine';
        carrier.frequency.setValueAtTime(freq, now);
        carrierGain.gain.setValueAtTime(0.72, now);
        carrier.connect(carrierGain);
        carrierGain.connect(filter);

        // Nyquist-safe FM tine (avoids the high-octave aliasing/crackle of freq * 14)
        const modRatio = (freq * 3 < nyquistLimit * 0.55) ? 3 : 2;
        const modFreq = freq * modRatio;
        if (modFreq < nyquistLimit * 0.72) {
          const mod = ctx.createOscillator();
          const modGain = ctx.createGain();
          mod.type = 'sine';
          mod.frequency.setValueAtTime(modFreq, now);
          const highRollOff = clamp(1 - (freq - 600) / 3600, 0.18, 1.0);
          const modDepth = Math.min(freq * 0.52, 620) * vel * highRollOff;
          modGain.gain.setValueAtTime(0, now);
          modGain.gain.linearRampToValueAtTime(modDepth, now + 0.003);
          modGain.gain.exponentialRampToValueAtTime(0.01, now + 0.16);
          modGain.gain.linearRampToValueAtTime(0, now + 0.18);
          mod.connect(modGain);
          modGain.connect(carrier.frequency);
          mod.start(now);
          oscs.push(mod);
          nodesToDisconnect.push(mod, modGain);
        }

        carrier.start(now);
        oscs.push(carrier);
        nodesToDisconnect.push(carrier, carrierGain);

        addPartial('triangle', freq, 0.26, 0.5, filter);

        const peak = 0.30 * vel;
        env.gain.setValueAtTime(0, now);
        env.gain.linearRampToValueAtTime(peak, now + 0.010);
        env.gain.exponentialRampToValueAtTime(peak * 0.54, now + 0.42);
        env.gain.exponentialRampToValueAtTime(0.0008, now + 4.2);
        env.gain.linearRampToValueAtTime(0, now + 4.35);
        autoStopTime = now + 4.40;
      } else if (voiceType === 'pad') {
        filter.type = 'lowpass';
        filter.frequency.setValueAtTime(clamp(freq * 3.4, 400, Math.min(3000, nyquistLimit)), now);
        filter.Q.value = 1.0;
        filter.connect(env);

        addPartial('triangle', freq, 0.46, 0, filter);
        addPartial('sawtooth', freq, 0.27, -7, filter);
        addPartial('sawtooth', freq, 0.27, 7, filter);

        const peak = 0.22 * vel;
        env.gain.setValueAtTime(0, now);
        env.gain.linearRampToValueAtTime(peak, now + 0.22);
        env.gain.exponentialRampToValueAtTime(peak * 0.72, now + 1.8);
        env.gain.exponentialRampToValueAtTime(0.0008, now + 12.0);
        env.gain.linearRampToValueAtTime(0, now + 12.25);
        autoStopTime = now + 12.30;
      } else {
        // Music Box (silky bell partials, Nyquist-safe)
        filter.type = 'lowpass';
        filter.frequency.setValueAtTime(Math.min(11500, nyquistLimit), now);
        filter.Q.value = 0.5;
        filter.connect(env);

        const baseFreq = freq * 2 < nyquistLimit ? freq * 2 : freq;
        addPartial('sine', baseFreq, 0.78, 0, filter);

        const bellFreq = freq * 5.4 < nyquistLimit ? freq * 5.4 : (freq * 3.0 < nyquistLimit ? freq * 3.0 : 0);
        if (bellFreq > 0) {
          const osc2 = ctx.createOscillator();
          const g2 = ctx.createGain();
          osc2.type = 'sine';
          osc2.frequency.setValueAtTime(bellFreq, now);
          g2.gain.setValueAtTime(0, now);
          g2.gain.linearRampToValueAtTime(0.20 * vel, now + 0.003);
          g2.gain.exponentialRampToValueAtTime(0.0005, now + 0.18);
          g2.gain.linearRampToValueAtTime(0, now + 0.20);
          osc2.connect(g2);
          g2.connect(filter);
          osc2.start(now);
          oscs.push(osc2);
          nodesToDisconnect.push(osc2, g2);
        }

        const peak = 0.26 * vel;
        env.gain.setValueAtTime(0, now);
        env.gain.linearRampToValueAtTime(peak, now + 0.006);
        env.gain.exponentialRampToValueAtTime(0.0008, now + 2.4);
        env.gain.linearRampToValueAtTime(0, now + 2.52);
        autoStopTime = now + 2.56;
      }

      // Guarantee finite stop time on every oscillator so voices never leak
      oscs.forEach((o) => safeStop(o, autoStopTime));

      const voice = {
        id: ++this._voiceSeq,
        midi,
        voiceType,
        startTime: now,
        autoStopTime,
        stopTime: autoStopTime,
        env,
        releaseGain,
        filter,
        oscs,
        nodesToDisconnect,
        released: false,
        stolen: false,
        cleanedUp: false
      };

      if (oscs[0]) {
        oscs[0].onended = () => this._removeVoice(voice);
      }

      return voice;
    }
  }

  const api = {
    MAX_POLYPHONY,
    SOFT_CLIP_PRE_GAIN,
    SOFT_CLIP_LINEAR_LIMIT,
    SOFT_CLIP_CEILING,
    midiToFreq,
    createSoftClipCurve,
    createImpulseResponse,
    StudioAudioEngine
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
  if (root) {
    root.StudioAudioEngine = StudioAudioEngine;
    root.StudioAudioDSP = api;
  }
})(typeof window !== 'undefined' ? window : globalThis);
