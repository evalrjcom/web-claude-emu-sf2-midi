// chips_v1.4.0.js - sound chip emulation. Each chip plays the full General MIDI set from
// the shared patch table, using only the waveforms, operators, volume steps and noise
// that the hardware style offers. Not cycle accurate, and polyphony is not limited
// to the original chip's few channels.
import { PROGRAMS, DRUMS } from './gm_v1.4.0.js';

export const CHIPS = Object.freeze({
  opl3: 'OPL3 FM (AdLib / Sound Blaster)',
  opn2: 'OPN2 FM (Mega Drive)',
  sid: 'SID (Commodore 64)',
  nes: '2A03 (NES)',
  gb: 'Game Boy',
  psg: 'PSG (AY-3-8910 / SN76489)',
  scc: 'SCC wavetable (MSX)',
});

/** A "font" the synth understands: GM programs on bank 0, percussion on bank 128. */
export function createChipFont(chip) {
  if (!Object.hasOwn(CHIPS, chip)) throw new Error('Unknown sound chip');
  const short = CHIPS[chip].split(' (')[0];
  const presets = PROGRAMS.map(([name], program) => ({ name, bank: 0, program }));
  presets.push({ name: `${short} drum kit`, bank: 128, program: 0 });
  return { chip, name: short, presets };
}

const SIZE = 4096;
const SINE = Float32Array.from({ length: SIZE }, (_, i) => Math.sin((2 * Math.PI * i) / SIZE));
const sine = (p) => SINE[((p - Math.floor(p)) * SIZE) | 0];
const frac = (p) => p - Math.floor(p);

/** The eight OPL3 operator waveforms. */
const OPL_WAVES = [
  sine,
  (p) => (frac(p) < 0.5 ? sine(p) : 0),
  (p) => Math.abs(sine(p)),
  (p) => (frac(p * 2) < 0.5 ? Math.abs(sine(p)) : 0),
  (p) => (frac(p) < 0.5 ? sine(p * 2) : 0),
  (p) => (frac(p) < 0.5 ? Math.abs(sine(p * 2)) : 0),
  (p) => (frac(p) < 0.5 ? 1 : -1),
  (p) => { const x = frac(p); return x < 0.5 ? Math.exp(-x * 14) : -Math.exp((x - 1) * 14); },
];
// Waves 2, 3 and 5 sound an octave up, so they are not used as carriers.
const OPL_CARRIER = { sin: 0, tri: 0, saw: 7, sq: 6, pul: 4, nar: 1, org: 0, bell: 0 };

/** PolyBLEP: rounds off a step so square and saw edges do not alias harshly. */
function blep(t, dt) {
  if (t < dt) { const x = t / dt; return x + x - x * x - 1; }
  if (t > 1 - dt) { const x = (t - 1) / dt; return x * x + x + x + 1; }
  return 0;
}
const pulse = (p, dt, duty) => (p < duty ? 1 : -1) + blep(p, dt) - blep(frac(p - duty + 1), dt) - (2 * duty - 1);
const saw = (p, dt) => 2 * p - 1 - blep(p, dt);
const triangle = (p) => 1 - 4 * Math.abs(p - 0.5);
const DUTY = { sq: 0.5, pul: 0.25, nar: 0.125 };

/** 32-step wavetables built from harmonics, quantised to the chip's sample depth. */
const TABLES = new Map();
function wavetable(tone, levels) {
  const key = `${tone}:${levels}`;
  let table = TABLES.get(key);
  if (!table) {
    const harmonics = {
      sin: [1], tri: [1, 0, -0.11, 0, 0.04], saw: [1, 0.5, 0.33, 0.25, 0.2, 0.17, 0.14], sq: [1, 0, 0.33, 0, 0.2, 0, 0.14],
      pul: [1, 0.7, 0.33, 0, 0.2, 0.23], nar: [0.6, 0.55, 0.5, 0.45, 0.35, 0.25, 0.15, 0.1], org: [1, 0.6, 0.5, 0.4, 0, 0.3, 0, 0.25], bell: [1, 0, 0, 0.6, 0, 0, 0.45, 0, 0, 0.25],
    }[tone];
    table = Float32Array.from({ length: 32 }, (_, i) => harmonics.reduce((sum, a, h) => sum + a * Math.sin((2 * Math.PI * (h + 1) * i) / 32), 0));
    const max = table.reduce((m, v) => Math.max(m, Math.abs(v)), 0);
    table = table.map((v) => (Math.round(((v / max + 1) / 2) * levels) / levels) * 2 - 1);
    TABLES.set(key, table);
  }
  return table;
}

/** Linear feedback shift register, as used by NES, Game Boy, PSG and SID noise. */
function noiseSource(sr, short) {
  let register = 0x7fff, acc = 0, out = 1;
  const tap = short ? 6 : 1;
  return (rate) => {
    acc += rate / sr;
    while (acc >= 1) {
      acc -= 1;
      register = (register >> 1) | (((register ^ (register >> tap)) & 1) << 14);
      out = register & 1 ? 1 : -1;
    }
    return out;
  };
}

/**
 * Oscillator for one note: returns sample(phaseIncrement, phase, modDepth, age).
 * `p` is the patch: {tone, ratio, index, fb, add, fifth, sub}.
 */
function oscillator(chip, p, sr) {
  const tone = p.tone;
  if (chip === 'opl3') {
    const carrier = OPL_WAVES[OPL_CARRIER[tone]];
    const modulator = OPL_WAVES[tone === 'saw' ? 1 : 0];
    let last = 0, older = 0;
    // Take out the half sine's DC offset, and tame the much louder square.
    const bias = tone === 'nar' ? 1 / Math.PI : 0, scale = tone === 'sq' ? 0.7 : 1;
    return (dt, ph, depth) => {
      const m = modulator(ph * p.ratio + p.fb * 0.25 * (last + older));
      older = last; last = m;
      return p.add ? 0.6 * (carrier(ph) + 0.6 * m) : (carrier(ph + m * depth) - bias) * scale;
    };
  }
  if (chip === 'opn2') {
    // Four sine operators. Algorithm: additive for organs, two pairs for bells and
    // keys, one modulator stack for brass, strings and basses.
    const algorithm = p.add || tone === 'org' ? 7 : tone === 'bell' || tone === 'sin' || tone === 'tri' ? 4 : 2;
    let last = 0, older = 0;
    return (dt, ph, depth) => {
      const m = sine(ph * p.ratio + p.fb * 0.25 * (last + older));
      older = last; last = m;
      let x;
      if (algorithm === 7) x = 0.4 * (sine(ph) + sine(ph * 2) * 0.7 + sine(ph * 3) * 0.5 + m * 0.5);
      else if (algorithm === 4) x = 0.62 * (sine(ph + m * depth) + sine(ph * 1.003 + sine(ph * p.ratio * 2) * depth * 0.4));
      else {
        const second = sine(ph * 2 + m * depth * 0.6);
        x = sine(ph + second * depth * 0.7 + sine(ph * p.ratio) * depth * 0.5);
      }
      return Math.round(x * 255) / 255; // the YM2612's 9-bit DAC
    };
  }
  if (chip === 'sid') {
    if (tone === 'saw' || tone === 'org') return (dt, ph) => saw(frac(ph), dt);
    if (tone === 'tri' || tone === 'sin' || tone === 'bell') {
      // Bells use the SID's ring modulation.
      return tone === 'bell' ? (dt, ph) => triangle(frac(ph)) * (sine(ph * p.ratio) >= 0 ? 1 : -1) : (dt, ph) => triangle(frac(ph));
    }
    const duty = DUTY[tone];
    return (dt, ph, depth, age) => pulse(frac(ph), dt, duty + 0.11 * Math.sin(age * 5.5)); // pulse-width modulation
  }
  if (chip === 'scc' || (chip === 'gb' && (tone === 'tri' || tone === 'sin' || tone === 'org' || tone === 'bell' || tone === 'saw'))) {
    const table = wavetable(tone, chip === 'gb' ? 15 : 255); // Game Boy wave RAM is 4-bit
    return (dt, ph) => table[(frac(ph) * 32) | 0];
  }
  if (chip === 'nes' && (tone === 'tri' || tone === 'sin')) {
    return (dt, ph) => Math.round((triangle(frac(ph)) + 1) * 7.5) / 7.5 - 1; // 32-step, 4-bit triangle
  }
  if (chip === 'psg') {
    // Square waves only; a second, softer square adds colour as trackers did.
    const second = tone === 'sin' || tone === 'tri' ? 0 : tone === 'org' || tone === 'bell' ? Math.max(2, Math.round(p.ratio)) : 1.004;
    return (dt, ph) => (second ? 0.65 * pulse(frac(ph), dt, 0.5) + 0.35 * pulse(frac(ph * second), Math.min(0.5, dt * second), 0.5) : pulse(frac(ph), dt, 0.5));
  }
  // NES and Game Boy pulse channels.
  const duty = DUTY[tone] ?? (tone === 'saw' ? 0.25 : tone === 'org' ? 0.5 : 0.125);
  return (dt, ph) => pulse(frac(ph), dt, duty);
}

const STEPPED = new Set(['nes', 'gb', 'psg']); // 4-bit volume envelopes
const LEVEL = { opl3: 0.3, opn2: 0.3, sid: 0.24, nes: 0.2, gb: 0.2, psg: 0.18, scc: 0.28 };
const SILENT = 0.001;

/** Same interface as the SoundFont voice, so the synth treats both alike. */
export class ChipVoice {
  constructor(synth, ch, note, vel) {
    const chip = synth.font.chip;
    const sr = synth.sr;
    this.ch = ch; this.channel = ch.index; this.note = note; this.vel = vel; this.chip = chip;
    this.order = synth.noteCounter;
    this.held = true; this.sustained = false; this.released = false; this.done = false; this.first = true;
    this.dirty = false;
    this.base = [];
    this.volEnv = { level: 0 }; // read by voice stealing
    this.age = 0; this.phase = 0; this.phase2 = 0; this.gainL = 0; this.gainR = 0;
    this.low = 0; this.band = 0;

    const drum = ch.bank === 128;
    if (drum) {
      const [, hz, drop, decay, noise, rate, metallic = 0, group = 0] = DRUMS[note] ?? [null, 200, 0.3, 0.15, 0.3, 8000];
      Object.assign(this, { drum: true, hz, drop, noise, rate });
      this.p = {
        tone: metallic ? 'sq' : 'sin', ratio: metallic ? 1.414 : 1, index: metallic ? 4 : 0.8, fb: metallic ? 0.6 : 0,
        a: 0.001, d: decay, s: 0, r: Math.min(decay, 0.3), md: decay, det: 0, vib: 0, trem: 0,
      };
      this.base[57] = group; // exclusive class: hi-hats choke each other
    } else {
      const [, tone, a, d, s, r, ratio, index, extra] = PROGRAMS[ch.program] ?? PROGRAMS[0];
      this.p = { fb: 0, md: 0, vib: 0, det: 0, oct: 0, noise: 0, slide: 0, st: 0, trem: 0, ...extra, tone, a, d: d * 2 ** ((60 - note) / 48), s, r, ratio, index };
      this.hz = 440 * 2 ** ((note + 12 * this.p.oct - 69) / 12);
      this.noise = this.p.noise;
      this.rate = Math.min(sr, Math.max(1500, this.hz * 16));
    }
    this.osc = oscillator(chip, this.p, sr);
    // A second voice for detune, fifths or a sub-octave, as tracker music did with a spare channel.
    const second = this.p.fifth ? 1.5 : this.p.sub ? 0.5 : this.p.det ? 2 ** (this.p.det / 1200) : 0;
    this.second = second ? { ratio: second, osc: oscillator(chip, this.p, sr) } : null;
    this.lfsr = this.noise ? noiseSource(sr, chip === 'nes' && this.drum && this.p.ratio > 1) : null;
  }

  release() {
    if (this.released) return;
    this.released = true; this.held = false; this.sustained = false;
    // Drums ring out whatever the key does.
    this.releaseTime = this.drum ? this.p.d : Math.max(this.p.r, 0.006);
  }

  /** Fast fade used by exclusive classes and "all sound off". */
  kill() {
    this.release();
    this.releaseTime = 0.006;
  }

  envelope(dt) {
    const { a, d, s } = this.p;
    if (this.released) this.level *= Math.exp((-6.9 * dt) / this.releaseTime);
    else if (this.age < a) this.level = this.age / a;
    else this.level = s + (1 - s) * Math.exp((-6.9 * (this.age - a)) / d);
    const finished = this.released || (s === 0 && this.age > a);
    if (finished && this.level < (STEPPED.has(this.chip) ? 1 / 30 : SILENT)) this.done = true;
    return this.done ? 0 : STEPPED.has(this.chip) ? Math.ceil(this.level * 15) / 15 : this.level;
  }

  render(synth, L, R, offset, n) {
    const sr = synth.sr, ch = this.ch, p = this.p;
    const step = n / sr;
    this.age += step;
    this.level ??= 0;
    const env = this.envelope(step);
    this.volEnv.level = this.level;

    const bend = ((ch.bend - 8192) / 8192) * ch.bendRange;
    const wheel = Math.max(ch.cc[1], ch.pressure, ch.polyPressure[this.note]) / 127;
    const vibrato = (p.vib * Math.min(1, Math.max(0, this.age - 0.25) * 3) + wheel * 50) * Math.sin(this.age * 36);
    let hz = this.hz;
    if (this.drum) hz *= 2 ** (this.drop * Math.exp(-this.age * 28));
    else {
      if (p.slide) hz *= 2 ** ((p.slide * Math.min(1, this.age / p.st)) / 12);
      hz *= 2 ** ((bend + vibrato / 100) / 12);
    }
    const dt = Math.min(0.45, hz / sr);
    // FM brightness decays towards 30 %, like a modulator envelope.
    const depth = (p.index / (2 * Math.PI)) * (p.md ? 0.3 + 0.7 * Math.exp((-3 * this.age) / p.md) : 1) * Math.min(1, 1500 / hz + 0.35);

    let amp = env * LEVEL[this.chip] * (this.vel / 127) ** 2 * (ch.cc[7] / 127) ** 2 * (ch.cc[11] / 127) ** 2 * (127 / 100) ** 2;
    if (p.trem) amp *= 0.6 + 0.4 * Math.sin(this.age * 2 * Math.PI * p.trem);
    const angle = (ch.cc[10] / 127) * (Math.PI / 2);
    const targetL = amp * Math.cos(angle), targetR = amp * Math.sin(angle);
    if (this.first) { this.first = false; this.gainL = targetL; this.gainR = targetR; }
    let gl = this.gainL, gr = this.gainR;
    const dl = (targetL - gl) / n, dr = (targetR - gr) / n;
    const rev = (ch.cc[91] / 127) * 0.2, cho = (ch.cc[93] / 127) * 0.2;

    // SID: resonant low-pass with a falling cutoff (topology-preserving state variable).
    let g = 0, a1 = 0;
    const filtered = this.chip === 'sid' && !this.drum;
    if (filtered) {
      const cutoff = Math.min(sr * 0.45, hz * 2 + 500 + 5000 * Math.min(1, p.index / 4) * Math.exp(-this.age * 3));
      g = Math.tan((Math.PI * cutoff) / sr);
      a1 = 1 / (1 + g * (g + 0.6));
    }

    const noise = this.noise;
    for (let i = 0; i < n; i++) {
      let x = 0;
      if (noise < 1) {
        x = this.osc(dt, this.phase, depth, this.age);
        if (this.second) x = 0.6 * (x + this.second.osc(Math.min(0.45, dt * this.second.ratio), this.phase2, depth, this.age));
        x *= 1 - noise;
      }
      if (noise) x += this.lfsr(this.rate) * noise;
      if (filtered) {
        const v1 = a1 * (this.band + g * (x - this.low));
        const v2 = this.low + g * v1;
        this.band = 2 * v1 - this.band;
        this.low = 2 * v2 - this.low;
        x = v2;
      }
      this.phase += dt;
      if (this.second) this.phase2 += dt * this.second.ratio;
      gl += dl; gr += dr;
      const l = x * gl, r = x * gr, k = offset + i;
      L[k] += l; R[k] += r;
      if (rev > 0) synth.reverbBus[i] += (l + r) * rev;
      if (cho > 0) synth.chorusBus[i] += (l + r) * cho;
    }
    // Keep phases small; 4096 keeps the common FM ratios continuous.
    if (this.phase > 4096) this.phase -= 4096;
    if (this.phase2 > 4096) this.phase2 -= 4096;
    this.gainL = targetL; this.gainR = targetR;
  }
}
