// fx_v1.8.1.js - master effects, shared by live playback and WAV export. Pure DSP.
// Order: drive -> lo-fi -> 3-band EQ -> compressor -> stereo width -> ping-pong delay.

/** name -> [min, max, neutral] */
export const FX_LIMITS = Object.freeze({
  drive: [0, 1, 0], crush: [0, 1, 0], bass: [-12, 12, 0], mid: [-12, 12, 0], treble: [-12, 12, 0],
  comp: [0, 1, 0], width: [0, 2, 1], delay: [0, 1, 0], feedback: [0, 0.85, 0.35],
});
export const DELAY_DIVISIONS = Object.freeze({ '1/4': 1, '1/8.': 0.75, '1/8': 0.5, '1/8T': 1 / 3, '1/16': 0.25 }); // beats

export const FX_PRESETS = Object.freeze({
  Off: {},
  Warm: { drive: 0.2, bass: 3, treble: -2, comp: 0.25 },
  Punch: { comp: 0.6, bass: 4, mid: -2, treble: 2 },
  Wide: { width: 1.6, treble: 2, delay: 0.12, feedback: 0.2 },
  'Space echo': { delay: 0.4, feedback: 0.55, width: 1.3, treble: -2 },
  'Lo-fi': { crush: 0.45, drive: 0.25, treble: -6, bass: 2 },
  Overdrive: { drive: 0.75, mid: 3, comp: 0.3 },
});

/** Clamp untrusted settings; anything missing is neutral. `time` is the delay in seconds. */
export function sanitizeFx(raw) {
  const fx = {};
  for (const [key, [lo, hi, neutral]] of Object.entries(FX_LIMITS)) {
    const v = raw?.[key];
    fx[key] = Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : neutral;
  }
  fx.time = Number.isFinite(raw?.time) ? Math.min(1.9, Math.max(0.02, raw.time)) : 0.375;
  return fx;
}

/**
 * Validate an insert (per part or per track): { preset, division, values }.
 * Returns null when it would change nothing, so neutral inserts cost nothing.
 */
export function sanitizeInsert(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const fx = sanitizeFx(raw.values);
  if (!Object.entries(FX_LIMITS).some(([key, [, , neutral]]) => key !== 'feedback' && fx[key] !== neutral)) return null;
  const { time, ...values } = fx;
  return {
    preset: Object.hasOwn(FX_PRESETS, raw.preset) ? raw.preset : '',
    division: Object.hasOwn(DELAY_DIVISIONS, raw.division) ? raw.division : '1/8.',
    values,
  };
}

// FIX 1.8.1: at slow tempos the delay was clamped to 1.9 s, which is off the beat.
// Halving keeps it in time with the music.
export function delaySeconds(division, bpm) {
  let t = (60 / bpm) * (DELAY_DIVISIONS[division] ?? DELAY_DIVISIONS['1/8.']);
  while (t > 1.9) t /= 2;
  return t;
}

/** Engine settings for an insert; the delay time follows the tempo. */
export const insertParams = (insert, bpm = 120) => (insert
  ? sanitizeFx({ ...insert.values, time: delaySeconds(insert.division, bpm) })
  : null);

/** RBJ cookbook coefficients for a low shelf, peak or high shelf. */
function biquad(type, sr, hz, db) {
  const A = 10 ** (db / 40), w = (2 * Math.PI * hz) / sr, cos = Math.cos(w);
  const alpha = Math.sin(w) / (2 * (type === 'peak' ? 0.8 : Math.SQRT1_2));
  const s = 2 * Math.sqrt(A) * alpha;
  let b0, b1, b2, a0, a1, a2;
  if (type === 'peak') {
    [b0, b1, b2] = [1 + alpha * A, -2 * cos, 1 - alpha * A];
    [a0, a1, a2] = [1 + alpha / A, -2 * cos, 1 - alpha / A];
  } else {
    const k = type === 'low' ? 1 : -1;
    b0 = A * (A + 1 - k * (A - 1) * cos + s);
    b1 = 2 * k * A * (A - 1 - k * (A + 1) * cos);
    b2 = A * (A + 1 - k * (A - 1) * cos - s);
    a0 = A + 1 + k * (A - 1) * cos + s;
    a1 = -2 * k * (A - 1 + k * (A + 1) * cos);
    a2 = A + 1 + k * (A - 1) * cos - s;
  }
  return { b0: b0 / a0, b1: b1 / a0, b2: b2 / a0, a1: a1 / a0, a2: a2 / a0, z: [0, 0, 0, 0] };
}

function filter(f, buf, offset, n, c) {
  const { b0, b1, b2, a1, a2, z } = f;
  let z1 = z[c * 2], z2 = z[c * 2 + 1];
  for (let i = offset; i < offset + n; i++) {
    const x = buf[i], y = b0 * x + z1;
    z1 = b1 * x - a1 * y + z2;
    z2 = b2 * x - a2 * y;
    buf[i] = y;
  }
  z[c * 2] = Math.abs(z1) < 1e-15 ? 0 : z1; // flush denormals
  z[c * 2 + 1] = Math.abs(z2) < 1e-15 ? 0 : z2;
}

export class Effects {
  constructor(sampleRate) {
    this.sr = sampleRate;
    this.size = Math.ceil(sampleRate * 2);
    this.lineL = null; // delay memory is only allocated when the delay is used
    this.lineR = null;
    this.reset();
    this.set({});
  }

  set(raw) {
    const p = (this.p = sanitizeFx(raw));
    const sr = this.sr;
    // Keep filter memory across changes so that moving a slider does not click.
    const keep = (old, next) => { if (next && old) next.z = old.z; return next; };
    this.low = keep(this.low, p.bass ? biquad('low', sr, 200, p.bass) : null);
    this.peak = keep(this.peak, p.mid ? biquad('peak', sr, 1000, p.mid) : null);
    this.high = keep(this.high, p.treble ? biquad('high', sr, 5000, p.treble) : null);
    if (p.delay > 0 && !this.lineL) { this.lineL = new Float32Array(this.size); this.lineR = new Float32Array(this.size); }
    if (p.delay === 0 && this.lineL) { this.lineL.fill(0); this.lineR.fill(0); }
    this.active = Object.entries(FX_LIMITS).some(([key, [, , neutral]]) => key !== 'feedback' && p[key] !== neutral);
  }

  reset() {
    this.env = 0; this.at = 0; this.holdL = 0; this.holdR = 0; this.holdCount = 0; this.damp = 0;
    this.lineL?.fill(0); this.lineR?.fill(0);
    for (const f of [this.low, this.peak, this.high]) f?.z.fill(0);
  }

  /** Seconds of silence that can separate two echoes, so a render does not stop between them. */
  get gap() { return this.p.delay > 0 ? this.p.time : 0; }

  process(L, R, offset, n) {
    const p = this.p, end = offset + n;
    if (p.drive > 0) {
      const k = 1 + p.drive * 8, trim = k ** -0.6;
      for (let i = offset; i < end; i++) { L[i] = Math.tanh(L[i] * k) * trim; R[i] = Math.tanh(R[i] * k) * trim; }
    }
    if (p.crush > 0) {
      const levels = 2 ** (11 - Math.round(p.crush * 7)), every = 1 + Math.floor(p.crush * 7);
      for (let i = offset; i < end; i++) {
        if (this.holdCount-- <= 0) {
          this.holdCount = every - 1;
          this.holdL = Math.round(L[i] * levels) / levels;
          this.holdR = Math.round(R[i] * levels) / levels;
        }
        L[i] = this.holdL; R[i] = this.holdR;
      }
    }
    for (const f of [this.low, this.peak, this.high]) {
      if (!f) continue;
      filter(f, L, offset, n, 0);
      filter(f, R, offset, n, 1);
    }
    if (p.comp > 0) {
      const threshold = 10 ** ((-12 - 18 * p.comp) / 20), slope = 1 - 1 / (1 + 5 * p.comp);
      const makeup = threshold ** (-slope * 0.4);
      const attack = Math.exp(-1 / (0.005 * this.sr)), release = Math.exp(-1 / (0.12 * this.sr));
      let env = this.env;
      for (let i = offset; i < end; i++) {
        const x = Math.max(Math.abs(L[i]), Math.abs(R[i])); // stereo linked
        env = x + (env - x) * (x > env ? attack : release);
        const gain = (env > threshold ? (threshold / env) ** slope : 1) * makeup;
        L[i] *= gain; R[i] *= gain;
      }
      this.env = env < 1e-15 ? 0 : env;
    }
    if (p.width !== 1) {
      for (let i = offset; i < end; i++) {
        const mid = (L[i] + R[i]) / 2, side = ((L[i] - R[i]) / 2) * p.width;
        L[i] = mid + side; R[i] = mid - side;
      }
    }
    if (p.delay > 0) {
      const { lineL, lineR, size } = this;
      const delay = Math.min(size - 1, Math.max(1, Math.round(p.time * this.sr)));
      let at = this.at, damp = this.damp;
      for (let i = offset; i < end; i++) {
        let read = at - delay;
        if (read < 0) read += size;
        const a = lineL[read], b = lineR[read];
        damp = b * 0.65 + damp * 0.35; // each echo is a little darker
        lineL[at] = (L[i] + R[i]) / 2 + damp * p.feedback + 1e-18;
        lineR[at] = a * p.feedback + 1e-18;
        L[i] += a * p.delay; R[i] += b * p.delay;
        if (++at === size) at = 0;
      }
      this.at = at; this.damp = damp;
    }
  }
}
