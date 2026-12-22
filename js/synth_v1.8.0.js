// synth_v1.8.0.js - SF2 synthesis engine. Pure computation: no DOM, no Web Audio,
// so the AudioWorklet (live), the render Worker (WAV export) and the Node tests
// all run exactly the same code.
import { Effects } from './fx_v1.8.0.js';
import { ChipVoice, createChipFont, validSource } from './chips_v1.8.0.js';
import { GEN, GEN_COUNT, findPreset, regionsFor, sameMod } from './sf2_v1.8.0.js';

export const BLOCK = 64;          // control-rate block (~1.45 ms at 44.1 kHz)
const SILENT_CB = 960;            // 96 dB down = voice finished
const DRUM_CH = 9;

const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
const tc2s = (tc) => (tc <= -12000 ? 0 : Math.pow(2, Math.min(tc, 8000) / 1200));
const cents2hz = (c) => 8.176 * Math.pow(2, c / 1200);
const cb2gain = (cb) => Math.pow(10, -cb / 200);

// ---- Modulators ------------------------------------------------------------
const mod = (src, dest, amount, amtSrc = 0) => ({ src, dest, amount, amtSrc, trans: 0 });
const PITCH_DEST = 59; // internal "initial pitch" destination used by the wheel
const DEFAULT_MODS = [
  mod(0x0502, GEN.attenuation, 960),       // velocity, concave, negative
  mod(0x0102, GEN.filterFc, -2400),        // velocity -> cutoff
  mod(0x000d, GEN.vibLfoToPitch, 50),      // channel pressure
  mod(0x0081, GEN.vibLfoToPitch, 50),      // CC1 mod wheel
  mod(0x0587, GEN.attenuation, 960),       // CC7 volume
  mod(0x028a, GEN.pan, 500),               // CC10 pan
  mod(0x058b, GEN.attenuation, 960),       // CC11 expression
  mod(0x00db, GEN.reverbSend, 200),        // CC91
  mod(0x00dd, GEN.chorusSend, 200),        // CC93
  mod(0x020e, PITCH_DEST, 12700, 0x0010),  // pitch wheel * bend range
];

const concave = (x) => (x >= 1 ? 1 : clamp(-(400 / 960) * Math.log10(1 - x), 0, 1));
const curve = (type, x) => (type === 1 ? concave(x) : type === 2 ? 1 - concave(1 - x) : type === 3 ? (x >= 0.5 ? 1 : 0) : x);

/** Value of a modulator source in [0,1] or [-1,1]; `none` yields `ifNone`. */
function sourceValue(src, v, ifNone) {
  const index = src & 0x7f;
  const isCC = (src & 0x80) !== 0;
  const negative = (src & 0x100) !== 0;
  const bipolar = (src & 0x200) !== 0;
  const type = src >> 10;
  let raw;
  let max = 127;
  if (isCC) raw = v.ch.cc[index];
  else if (index === 0) return ifNone;
  else if (index === 2) raw = v.vel;
  else if (index === 3) raw = v.key;
  else if (index === 10) raw = v.ch.polyPressure[v.note];
  else if (index === 13) raw = v.ch.pressure;
  else if (index === 14) { raw = v.ch.bend; max = 16383; }
  else if (index === 16) raw = v.ch.bendRange;
  else return 0;
  if (bipolar) {
    let x = clamp(raw / (max + 1), 0, 1) * 2 - 1;
    if (negative) x = -x;
    return Math.sign(x) * curve(type, Math.abs(x));
  }
  const x = clamp(raw / max, 0, 1);
  return curve(type, negative ? 1 - x : x);
}

// ---- Voice -----------------------------------------------------------------
class Envelope {
  /** DAHDSR. `level` is linear 0..1; decay/release are linear in dB for volume, linear for modulation. */
  constructor(sr, delay, attack, hold, decay, sustain, release, isVolume) {
    this.delay = delay * sr;
    this.attack = Math.max(attack * sr, 1);
    this.hold = hold * sr;
    this.decay = Math.max(decay * sr, 1);
    this.release = Math.max(release * sr, sr * 0.006); // short floor avoids clicks
    this.sustain = sustain;   // 0..1 "amount of full-scale travel" left after decay
    this.isVolume = isVolume;
    this.t = 0;
    this.stage = 0;           // 0 delay, 1 attack, 2 hold, 3 decay/sustain, 4 release
    this.drop = 0;            // 0 = full level, 1 = silent (dB-linear for volume)
    this.level = 0;
    this.done = false;
  }

  noteOff() {
    if (this.stage === 4) return;
    if (this.stage <= 1 && this.isVolume) {
      this.drop = this.level > 0 ? clamp((-200 * Math.log10(this.level)) / SILENT_CB, 0, 1) : 1;
    } else if (this.stage <= 1) {
      this.drop = 1 - this.level;
    }
    this.stage = 4;
  }

  advance(n) {
    this.t += n;
    if (this.stage === 0) {
      if (this.t < this.delay) { this.level = 0; return 0; }
      this.t -= this.delay; this.stage = 1;
    }
    if (this.stage === 1) {
      if (this.t < this.attack) { this.level = this.t / this.attack; return this.level; }
      this.t -= this.attack; this.stage = 2;
    }
    if (this.stage === 2) {
      if (this.t < this.hold) { this.level = 1; return 1; }
      this.t -= this.hold; this.stage = 3; n = this.t;
    }
    if (this.stage === 3) {
      if (this.drop < this.sustain) this.drop = Math.min(this.sustain, this.drop + n / this.decay);
      if (this.drop >= 1) this.done = true;
    } else {
      this.drop = Math.min(1, this.drop + n / this.release);
      if (this.drop >= 1) this.done = true;
    }
    this.level = this.drop >= 1 ? 0 : this.isVolume ? cb2gain(this.drop * SILENT_CB) : 1 - this.drop;
    return this.level;
  }
}

class Voice {
  constructor(synth, ch, note, vel, region, font) {
    this.data = font.smpl; // a voice keeps its own samples: channels can use different fonts
    const g = region.gens;
    const s = region.sample;
    this.ch = ch;
    this.channel = ch.index;
    this.note = note;
    this.key = g[GEN.keynum] >= 0 ? g[GEN.keynum] : note;
    this.vel = g[GEN.velocity] >= 0 ? g[GEN.velocity] : vel;
    this.base = g;
    this.gens = new Float64Array(GEN_COUNT);
    this.sample = s;
    this.order = synth.noteCounter;
    this.held = true;       // key still down
    this.sustained = false; // key up, pedal holding
    this.released = false;
    this.done = false;
    this.first = true;

    // Modulator list: instrument mods replace identical defaults, preset mods add.
    // Built once per region, then reused by every later note.
    this.mods = region.mods ??= DEFAULT_MODS.filter((d) => !region.instMods.some((m) => sameMod(d, m)))
      .concat(region.instMods, region.presetMods);

    const len = this.data.length;
    this.start = clamp(s.start + g[GEN.startOfs] + g[GEN.startCoarse] * 32768, 0, len - 1);
    this.end = clamp(s.end + g[GEN.endOfs] + g[GEN.endCoarse] * 32768, this.start + 1, len);
    this.loopStart = clamp(s.loopStart + g[GEN.loopStartOfs] + g[GEN.loopStartCoarse] * 32768, this.start, this.end);
    this.loopEnd = clamp(s.loopEnd + g[GEN.loopEndOfs] + g[GEN.loopEndCoarse] * 32768, this.loopStart, this.end);
    this.loopMode = g[GEN.sampleModes] & 3;
    if (this.loopEnd - this.loopStart < 2) this.loopMode = 0;
    this.pos = this.start;

    const root = g[GEN.rootKey] >= 0 ? g[GEN.rootKey] : s.pitch > 127 ? 60 : s.pitch;
    this.pitchBase = (this.key - root) * g[GEN.scaleTuning] + g[GEN.coarseTune] * 100 + g[GEN.fineTune] + s.correction;
    this.rateRatio = s.rate / synth.sr;

    const sr = synth.sr;
    const keyScale = 60 - this.key;
    this.volEnv = new Envelope(sr, tc2s(g[GEN.volDelay]), tc2s(g[GEN.volAttack]),
      tc2s(g[GEN.volHold] + keyScale * g[GEN.keyToVolHold]), tc2s(g[GEN.volDecay] + keyScale * g[GEN.keyToVolDecay]),
      clamp(g[GEN.volSustain] / SILENT_CB, 0, 1), tc2s(g[GEN.volRelease]), true);
    this.modEnv = new Envelope(sr, tc2s(g[GEN.modDelay]), tc2s(g[GEN.modAttack]),
      tc2s(g[GEN.modHold] + keyScale * g[GEN.keyToModHold]), tc2s(g[GEN.modDecay] + keyScale * g[GEN.keyToModDecay]),
      clamp(g[GEN.modSustain] / 1000, 0, 1), tc2s(g[GEN.modRelease]), false);

    this.modLfo = { wait: tc2s(g[GEN.modLfoDelay]) * sr, phase: 0, value: 0 };
    this.vibLfo = { wait: tc2s(g[GEN.vibLfoDelay]) * sr, phase: 0, value: 0 };
    this.gainL = 0; this.gainR = 0;
    this.z1 = 0; this.z2 = 0;
    this.filterFc = -1; this.filterQ = -1;
    this.b0 = 1; this.b1 = 0; this.b2 = 0; this.a1 = 0; this.a2 = 0; this.filtering = false;
    this.dirty = true; // modulators need re-evaluation
  }

  release() {
    if (this.released) return;
    this.released = true; this.held = false; this.sustained = false;
    this.volEnv.noteOff();
    this.modEnv.noteOff();
  }

  /** Fast fade used by exclusive classes, stealing and "all sound off". */
  kill(sr) {
    this.release();
    this.volEnv.release = sr * 0.006;
  }

  applyMods() {
    const gens = this.gens;
    for (let i = 0; i < GEN_COUNT; i++) gens[i] = this.base[i];
    // EMU8000 hardware scales the static attenuation generator; match it.
    gens[GEN.attenuation] *= 0.4;
    for (const m of this.mods) {
      if (m.dest >= GEN_COUNT || m.amount === 0) continue;
      let value = m.amount * sourceValue(m.src, this, 1) * sourceValue(m.amtSrc, this, 1);
      if (m.trans === 2) value = Math.abs(value);
      gens[m.dest] += value;
    }
    this.dirty = false;
  }

  updateFilter(sr, fcCents, qCb) {
    this.filtering = !(fcCents >= 13500 && qCb <= 0);
    if (!this.filtering) return;
    if (Math.abs(fcCents - this.filterFc) < 1 && qCb === this.filterQ) return;
    this.filterFc = fcCents; this.filterQ = qCb;
    const f = clamp(cents2hz(fcCents), 5, sr * 0.45);
    const q = Math.pow(10, (qCb / 10 - 3.01) / 20);
    const w = (2 * Math.PI * f) / sr;
    const cos = Math.cos(w);
    const alpha = Math.sin(w) / (2 * q);
    const a0 = 1 + alpha;
    const comp = q > 1 ? 1 / Math.sqrt(q) : 1;
    this.b1 = ((1 - cos) / a0) * comp;
    this.b0 = this.b1 * 0.5;
    this.b2 = this.b0;
    this.a1 = (-2 * cos) / a0;
    this.a2 = (1 - alpha) / a0;
  }

  advanceLfo(lfo, freqCents, n, sr) {
    if (lfo.wait > 0) { lfo.wait -= n; lfo.value = 0; return 0; }
    lfo.phase = (lfo.phase + (cents2hz(freqCents) * n) / sr) % 1;
    const p = lfo.phase;
    lfo.value = p < 0.25 ? 4 * p : p < 0.75 ? 2 - 4 * p : 4 * p - 4;
    return lfo.value;
  }

  /** Mix `n` (<= BLOCK) frames into the dry and effect-send buses. */
  render(synth, L, R, offset, n) {
    if (this.dirty) this.applyMods();
    const g = this.gens;
    const sr = synth.sr;
    const env = this.volEnv.advance(n);
    const menv = this.modEnv.advance(n);
    const mlfo = this.advanceLfo(this.modLfo, g[GEN.modLfoFreq], n, sr);
    const vlfo = this.advanceLfo(this.vibLfo, g[GEN.vibLfoFreq], n, sr);

    const cents = this.pitchBase + g[PITCH_DEST] + mlfo * g[GEN.modLfoToPitch] + vlfo * g[GEN.vibLfoToPitch] + menv * g[GEN.modEnvToPitch];
    const step = clamp(Math.pow(2, cents / 1200) * this.rateRatio, 1e-4, 256);
    this.updateFilter(sr, clamp(g[GEN.filterFc] + mlfo * g[GEN.modLfoToFc] + menv * g[GEN.modEnvToFc], 1500, 13500), clamp(g[GEN.filterQ], 0, 960));

    const amp = (env * cb2gain(clamp(g[GEN.attenuation] + mlfo * g[GEN.modLfoToVol], 0, 1440))) / 32768;
    const angle = ((clamp(g[GEN.pan], -500, 500) + 500) / 1000) * (Math.PI / 2);
    const targetL = amp * Math.cos(angle);
    const targetR = amp * Math.sin(angle);
    if (this.first) { // no fade-in for voices with instant attack: keeps drum transients
      this.first = false;
      this.gainL = targetL; this.gainR = targetR;
    }
    let gl = this.gainL, gr = this.gainR;
    const dl = (targetL - gl) / n, dr = (targetR - gr) / n;
    const rev = clamp(g[GEN.reverbSend] / 1000, 0, 1);
    const cho = clamp(g[GEN.chorusSend] / 1000, 0, 1);
    const revBus = synth.reverbBus, choBus = synth.chorusBus;

    const data = this.data;
    const looping = this.loopMode === 1 || (this.loopMode === 3 && !this.released);
    const ls = this.loopStart, le = this.loopEnd, loopLen = le - ls, end = this.end, start = this.start;
    let pos = this.pos, z1 = this.z1, z2 = this.z2;
    const { b0, b1, b2, a1, a2, filtering } = this;

    for (let i = 0; i < n; i++) {
      if (looping) {
        if (pos >= le) pos = ls + ((pos - ls) % loopLen);
      } else if (pos >= end) { this.done = true; break; }
      const i1 = pos | 0;
      const t = pos - i1;
      // 4-point Hermite interpolation, wrapping neighbours at the loop seam.
      let i0 = i1 - 1, i2 = i1 + 1, i3 = i1 + 2;
      if (looping) {
        if (i2 >= le) i2 -= loopLen;
        if (i3 >= le) i3 -= loopLen;
      } else {
        if (i2 >= end) i2 = end - 1;
        if (i3 >= end) i3 = end - 1;
      }
      if (i0 < start) i0 = start;
      const y0 = data[i0], y1 = data[i1], y2 = data[i2], y3 = data[i3];
      const c1 = 0.5 * (y2 - y0);
      const c2 = y0 - 2.5 * y1 + 2 * y2 - 0.5 * y3;
      const c3 = 0.5 * (y3 - y0) + 1.5 * (y1 - y2);
      let x = ((c3 * t + c2) * t + c1) * t + y1;
      if (filtering) {
        const y = b0 * x + z1;
        z1 = b1 * x - a1 * y + z2;
        z2 = b2 * x - a2 * y;
        x = y;
      }
      pos += step;
      gl += dl; gr += dr;
      const l = x * gl, r = x * gr;
      const k = offset + i;
      L[k] += l; R[k] += r;
      if (rev > 0) revBus[i] += (l + r) * rev;
      if (cho > 0) choBus[i] += (l + r) * cho;
    }
    this.pos = pos;
    this.z1 = Math.abs(z1) < 1e-15 ? 0 : z1; // flush denormals
    this.z2 = Math.abs(z2) < 1e-15 ? 0 : z2;
    this.gainL = targetL; this.gainR = targetR;
    if (this.volEnv.done) this.done = true;
  }
}

// ---- Effects ---------------------------------------------------------------
class Reverb {
  constructor(sr) {
    const k = sr / 44100;
    const line = (len) => ({ buf: new Float32Array(Math.max(1, Math.round(len * k))), i: 0, lp: 0 });
    const combs = [1116, 1188, 1277, 1356, 1422, 1491, 1557, 1617];
    const aps = [556, 441, 341, 225];
    this.combs = [combs.map((n) => line(n)), combs.map((n) => line(n + 23))];
    this.aps = [aps.map((n) => line(n)), aps.map((n) => line(n + 23))];
  }

  process(input, L, R, offset, n, level) {
    for (let c = 0; c < 2; c++) {
      const out = c ? R : L;
      const combs = this.combs[c], aps = this.aps[c];
      for (let s = 0; s < n; s++) {
        const x = input[s] * 0.015 + 1e-18;
        let y = 0;
        for (let j = 0; j < combs.length; j++) {
          const d = combs[j];
          const v = d.buf[d.i];
          d.lp = v * 0.8 + d.lp * 0.2;
          d.buf[d.i] = x + d.lp * 0.82;
          if (++d.i === d.buf.length) d.i = 0;
          y += v;
        }
        for (let j = 0; j < aps.length; j++) {
          const d = aps[j];
          const v = d.buf[d.i];
          d.buf[d.i] = y + v * 0.5;
          if (++d.i === d.buf.length) d.i = 0;
          y = v - y;
        }
        out[offset + s] += y * level;
      }
    }
  }
}

class Chorus {
  constructor(sr) {
    this.buf = new Float32Array(Math.ceil(sr * 0.05));
    this.i = 0;
    this.phase = 0;
    this.inc = (2 * Math.PI * 0.4) / sr;
    this.base = sr * 0.012;
    this.depth = sr * 0.004;
  }

  tap(delay) {
    const len = this.buf.length;
    let p = this.i - delay;
    if (p < 0) p += len;
    const i = p | 0;
    const a = this.buf[i];
    return a + (this.buf[i + 1 === len ? 0 : i + 1] - a) * (p - i);
  }

  process(input, L, R, offset, n, level) {
    for (let s = 0; s < n; s++) {
      this.buf[this.i] = input[s];
      this.phase += this.inc;
      L[offset + s] += this.tap(this.base + this.depth * Math.sin(this.phase)) * level;
      R[offset + s] += this.tap(this.base + this.depth * Math.cos(this.phase)) * level;
      if (++this.i === this.buf.length) this.i = 0;
    }
    this.phase %= 2 * Math.PI;
  }
}

// ---- Synth -----------------------------------------------------------------
class Channel {
  constructor(index) {
    this.index = index;
    this.bank = index === DRUM_CH ? 128 : 0;
    this.insert = null; // { fx, L, R }: this channel's own effects
    this.source = null; // key into Synth.fonts; null = the main font
    this.program = 0;
    this.cc = new Uint8Array(128);
    this.polyPressure = new Uint8Array(128);
    this.resetControllers();
    this.cc[7] = 100; this.cc[10] = 64; this.cc[91] = 40;
  }

  /** CC121: volume, pan, bank and effect sends are intentionally preserved. */
  resetControllers() {
    for (const n of [1, 2, 4, 64, 66, 67]) this.cc[n] = 0;
    this.cc[11] = 127;
    this.cc[100] = 127; this.cc[101] = 127;
    this.bend = 8192;
    this.bendRange = 2;
    this.pressure = 0;
    this.polyPressure.fill(0);
  }
}

export class Synth {
  constructor(sampleRate, maxVoices = 128) {
    this.sr = sampleRate;
    this.maxVoices = maxVoices;
    this.font = null;
    this.fonts = new Map(); // extra sources, per channel
    this.voices = [];
    this.channels = Array.from({ length: 16 }, (_, i) => new Channel(i));
    this.noteCounter = 0;
    this.gain = 0.5;
    this.reverbLevel = 1;
    this.chorusLevel = 0.6;
    this.reverbBus = new Float32Array(BLOCK);
    this.chorusBus = new Float32Array(BLOCK);
    this.reverb = new Reverb(sampleRate);
    this.chorus = new Chorus(sampleRate);
    this.fx = new Effects(sampleRate); // 1.8.0: master effects
  }

  setFont(font) {
    this.voices.length = 0;
    this.font = font;
  }

  /** The font for a source; an unknown or unloaded one falls back to the main font. */
  fontFor(source) {
    if (!source) return this.font;
    let font = this.fonts.get(source);
    if (!font && source.startsWith('chip:') && validSource(source)) this.fonts.set(source, font = createChipFont(source.slice(5)));
    return font ?? this.font;
  }

  /** Insert effects for one channel; null (or all neutral) removes them. */
  setFx(channel, params) {
    const ch = this.channels[channel & 15];
    const insert = params ? (ch.insert ?? { fx: new Effects(this.sr), L: new Float32Array(BLOCK), R: new Float32Array(BLOCK) }) : null;
    insert?.fx.set(params);
    ch.insert = insert?.fx.active ? insert : null;
  }

  /** Longest silence that can separate two echoes, over the master and all inserts. */
  get fxGap() { return this.channels.reduce((m, ch) => Math.max(m, ch.insert?.fx.gap ?? 0), this.fx.gap); }

  setPreset(channel, bank, program, source = null, fx) {
    if (fx !== undefined) this.setFx(channel, fx);
    const ch = this.channels[channel & 15];
    ch.source = source;
    ch.bank = bank;
    ch.program = program & 127;
  }

  /** Handle one MIDI channel message [status, data1, data2]. */
  send(data) {
    const type = data[0] & 0xf0;
    const ch = this.channels[data[0] & 0x0f];
    const a = data[1] & 127;
    const b = data[2] & 127;
    if (type === 0x90 && b > 0) this.noteOn(ch, a, b);
    else if (type === 0x80 || type === 0x90) this.noteOff(ch, a);
    else if (type === 0xa0) { ch.polyPressure[a] = b; this.touch(ch); }
    else if (type === 0xb0) this.control(ch, a, b);
    else if (type === 0xc0) ch.program = a;
    else if (type === 0xd0) { ch.pressure = a; this.touch(ch); }
    else if (type === 0xe0) { ch.bend = a | (b << 7); this.touch(ch); }
  }

  touch(ch) {
    for (const v of this.voices) if (v.ch === ch) v.dirty = true;
  }

  noteOn(ch, note, vel) {
    const font = this.fontFor(ch.source);
    if (!font) return;
    // A sound chip has no sample regions: one generated voice per note.
    const chip = font.chip;
    // FIX: cap layers per note; a crafted font could otherwise request thousands.
    const regions = chip ? [null] : regionsFor(font, findPreset(font, ch.bank, ch.program), note, vel).slice(0, 64);
    this.noteCounter++;
    for (const v of this.voices) {
      if (v.ch !== ch) continue;
      if (v.note === note && !v.released) v.release(); // retrigger
    }
    for (const region of regions) {
      const voice = chip ? new ChipVoice(this, ch, note, vel, chip) : null;
      const cls = voice ? voice.base[GEN.exclusiveClass] : region.gens[GEN.exclusiveClass];
      if (cls > 0) {
        for (const v of this.voices) {
          if (v.ch === ch && v.order !== this.noteCounter && v.base[GEN.exclusiveClass] === cls) v.kill(this.sr);
        }
      }
      if (this.voices.length >= this.maxVoices) this.steal();
      this.voices.push(voice ?? new Voice(this, ch, note, vel, region, font));
    }
  }

  /** Drop the least audible voice: released ones first, then the quietest/oldest. */
  // FIX: a voice not yet rendered has level 0 and was stolen first, so new chord
  // notes (and layered regions) cancelled each other at full polyphony.
  steal() {
    let victim = 0;
    let best = Infinity;
    for (let i = 0; i < this.voices.length; i++) {
      const v = this.voices[i];
      const level = v.first ? 1 : v.volEnv.level;
      const score = (v.order === this.noteCounter ? 10 : 0) + (v.released ? 0 : 2) + level + v.order * 1e-9;
      if (score < best) { best = score; victim = i; }
    }
    this.voices.splice(victim, 1);
  }

  noteOff(ch, note) {
    for (const v of this.voices) {
      if (v.ch !== ch || v.note !== note || !v.held) continue;
      v.held = false;
      if (ch.cc[64] >= 64) v.sustained = true;
      else v.release();
    }
  }

  control(ch, cc, value) {
    if (cc === 120) { for (const v of this.voices) if (v.ch === ch) v.kill(this.sr); return; }
    // FIX: CC124-127 (omni/mono/poly) must also release all notes.
    if (cc >= 123) { for (const v of this.voices) if (v.ch === ch) this.noteOff(ch, v.note); return; }
    if (cc === 121) {
      ch.resetControllers();
      for (const v of this.voices) if (v.ch === ch && v.sustained) v.release();
      this.touch(ch);
      return;
    }
    ch.cc[cc] = value;
    // FIX: selecting an NRPN deselects the RPN, or its data entry changed the bend range.
    if (cc === 98 || cc === 99) { ch.cc[100] = 127; ch.cc[101] = 127; }
    if (cc === 0 && ch.index !== DRUM_CH) ch.bank = value;
    else if (cc === 6 && ch.cc[101] === 0 && ch.cc[100] === 0) ch.bendRange = value; // RPN 0
    else if (cc === 64 && value < 64) for (const v of this.voices) if (v.ch === ch && v.sustained) v.release();
    this.touch(ch);
  }

  panic() {
    for (const ch of this.channels) { this.control(ch, 120, 0); ch.resetControllers(); }
    this.fx.reset(); // silence the echoes too
    for (const ch of this.channels) ch.insert?.fx.reset();
  }

  get activeVoices() { return this.voices.length; }

  /** Render `n` frames into L/R (overwritten), starting at `offset`. */
  render(L, R, offset = 0, n = L.length - offset) {
    L.fill(0, offset, offset + n);
    R.fill(0, offset, offset + n);
    for (let done = 0; done < n; done += BLOCK) {
      const len = Math.min(BLOCK, n - done);
      const at = offset + done;
      this.reverbBus.fill(0);
      this.chorusBus.fill(0);
      for (const { insert } of this.channels) if (insert) { insert.L.fill(0); insert.R.fill(0); }
      let alive = 0;
      for (let i = 0; i < this.voices.length; i++) {
        const v = this.voices[i];
        const insert = this.channels[v.channel].insert;
        if (insert) v.render(this, insert.L, insert.R, 0, len);
        else v.render(this, L, R, at, len);
        if (!v.done) this.voices[alive++] = v; // compact in place, no allocation
      }
      this.voices.length = alive;
      this.chorus.process(this.chorusBus, L, R, at, len, this.chorusLevel);
      this.reverb.process(this.reverbBus, L, R, at, len, this.reverbLevel);
      for (let i = at; i < at + len; i++) {
        L[i] *= this.gain;
        R[i] *= this.gain;
      }
      // Inserts run every block, so their echoes ring on after the notes end.
      // Reverb and chorus sends are shared and stay outside the inserts.
      for (const { insert } of this.channels) {
        if (!insert) continue;
        const a = insert.L, b = insert.R;
        for (let i = 0; i < len; i++) { a[i] *= this.gain; b[i] *= this.gain; }
        insert.fx.process(a, b, 0, len);
        for (let i = 0; i < len; i++) { L[at + i] += a[i]; R[at + i] += b[i]; }
      }
      if (this.fx.active) this.fx.process(L, R, at, len);
      for (let i = at; i < at + len; i++) {
        L[i] = softClip(L[i]);
        R[i] = softClip(R[i]);
      }
    }
  }
}

/** Transparent below -2 dBFS, smoothly saturating above; never exceeds 1. */
function softClip(x) {
  const a = Math.abs(x);
  if (a <= 0.8) return x;
  return Math.sign(x) * (0.8 + 0.2 * Math.tanh((a - 0.8) / 0.2));
}

/**
 * Frame-accurate event player on top of a Synth. Events: {frame, data} or
 * {frame, preset:[channel, bank, program, source]}, sorted by frame.
 */
export class Sequencer {
  constructor(synth) {
    this.synth = synth;
    this.events = [];
    this.index = 0;
    this.frame = 0;
    this.loop = 0;
  }

  /** `loopFrames` > 0 repeats the events forever; all must lie below it. */
  load(events, startFrame = 0, loopFrames = 0) {
    this.events = events;
    this.index = 0;
    this.frame = -startFrame;
    this.loop = loopFrames;
  }

  /** Swap the events without moving the play position (loop overdubs). */
  update(events) {
    let lo = 0, hi = events.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (events[mid].frame < this.frame) lo = mid + 1; else hi = mid; }
    this.events = events;
    this.index = lo;
  }

  get pending() { return this.loop > 0 || this.index < this.events.length; }

  render(L, R) {
    let offset = 0;
    const n = L.length;
    while (offset < n) {
      if (this.loop && this.frame >= this.loop) { this.frame -= this.loop; this.index = 0; }
      while (this.index < this.events.length && this.events[this.index].frame <= this.frame) {
        const e = this.events[this.index++];
        if (e.preset) this.synth.setPreset(...e.preset);
        else this.synth.send(e.data);
      }
      let len = n - offset;
      if (this.index < this.events.length) len = Math.min(len, this.events[this.index].frame - this.frame);
      if (this.loop) len = Math.min(len, this.loop - this.frame);
      this.synth.render(L, R, offset, len);
      offset += len;
      this.frame += len;
    }
  }
}
