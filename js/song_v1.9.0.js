// song_v1.9.0.js - track model helpers, Standard MIDI File writer, WAV encoder.
// Pure functions: shared by the app, the render Worker and the tests.

import { sanitizeInsert, insertParams } from './fx_v1.9.0.js';
import { validSource } from './chips_v1.9.0.js';

export const PPQ = 480;
export const MAX_EVENTS = 200000; // per track
export const MAX_SECONDS = 3600;
export const MAX_TRACKS = 64; // FIX: one limit for recording and reload; extra drum takes used to vanish

/** Free channel for a new take: drums on 10, melodic takes get their own. -1 if full. */
export function allocChannel(tracks, bank, reserved = []) {
  if (bank === 128) return 9;
  const used = new Set([...tracks.map((t) => t.channel), ...reserved]);
  for (let c = 0; c < 16; c++) if (c !== 9 && !used.has(c)) return c;
  return -1;
}

/** Merge tracks into the engine's event list (frames, sorted, setup first). */
export function toEngineEvents(tracks, sampleRate, bpm = 120) {
  const events = [];
  for (const t of tracks) {
    // Reset the channel, including the mixer values CC121 preserves. `setup` marks
    // these so an overdub can skip them on a channel that is being played live.
    for (const [cc, value] of [[121, 0], [7, 100], [10, 64], [91, 40], [93, 0]]) {
      events.push({ frame: 0, setup: true, data: [0xb0 | t.channel, cc, value] });
    }
    events.push({ frame: 0, setup: true, preset: [t.channel, t.bank, t.program, t.source ?? null, insertParams(t.fx, bpm)] });
  }
  for (const t of tracks) {
    for (const e of t.events) {
      events.push({ frame: Math.round(e.t * sampleRate), data: [(e.d[0] & 0xf0) | t.channel, e.d[1], e.d[2] ?? 0] });
    }
  }
  return events.sort((a, b) => a.frame - b.frame); // stable: recorded order is kept
}

/** Start playback `from` frames in: replay settings made before it, skip earlier notes. */
export function seekEvents(events, from) {
  if (!(from > 0)) return events;
  const out = [];
  for (const e of events) {
    if (e.frame >= from) out.push({ ...e, frame: e.frame - from });
    else if (!e.data || (e.data[0] & 0xf0) > 0x90) out.push({ ...e, frame: 0 });
  }
  return out;
}

export const trackDuration = (t) => (t.events.length ? t.events[t.events.length - 1].t : 0);

/** Validate data coming back from browser storage. */
export function sanitizeTracks(raw) {
  if (!Array.isArray(raw)) return [];
  const int = (v, lo, hi) => Number.isInteger(v) && v >= lo && v <= hi;
  return raw.slice(0, MAX_TRACKS).filter((t) => t && int(t.channel, 0, 15) && int(t.bank, 0, 128) && int(t.program, 0, 127) && Array.isArray(t.events))
    .map((t) => ({
      name: String(t.name ?? 'Track').slice(0, 64),
      channel: t.channel, bank: t.bank, program: t.program,
      muted: t.muted === true,
      source: validSource(t.source) ? t.source : null,
      fx: sanitizeInsert(t.fx),
      ...(['chords', 'bass', 'drums'].includes(t.gen) ? { gen: t.gen } : {}), // made by the Backing tab
      events: t.events.slice(0, MAX_EVENTS)
        .filter((e) => e && Number.isFinite(e.t) && e.t >= 0 && e.t <= MAX_SECONDS && Array.isArray(e.d)
          && int(e.d[0], 0x80, 0xef) && int(e.d[1], 0, 127) && int(e.d[2] ?? 0, 0, 127))
        .map((e) => ({ t: e.t, d: [e.d[0], e.d[1], e.d[2] ?? 0] }))
        .sort((a, b) => a.t - b.t),
    }));
}

function varLen(out, value) {
  const bytes = [value & 0x7f];
  while ((value >>>= 7)) bytes.unshift((value & 0x7f) | 0x80);
  out.push(...bytes);
}

function chunk(id, body) {
  const out = new Uint8Array(8 + body.length);
  for (let i = 0; i < 4; i++) out[i] = id.charCodeAt(i);
  new DataView(out.buffer).setUint32(4, body.length);
  out.set(body, 8);
  return out;
}

const textMeta = (out, type, text) => {
  const bytes = new TextEncoder().encode(text);
  out.push(0, 0xff, type);
  varLen(out, bytes.length);
  for (const b of bytes) out.push(b);
};

/** Format-1 SMF: a tempo track followed by one track per take. */
export function buildMidi(tracks, bpm = 120) {
  const tempo = Math.round(60e6 / Math.min(400, Math.max(20, bpm || 120)));
  const ticksPerSecond = (PPQ * 1e6) / tempo;
  const conductor = [0, 0xff, 0x51, 3, (tempo >> 16) & 255, (tempo >> 8) & 255, tempo & 255, 0, 0xff, 0x58, 4, 4, 2, 24, 8, 0, 0xff, 0x2f, 0];
  const parts = [chunk('MTrk', conductor)];
  for (const t of tracks) {
    const body = [];
    textMeta(body, 0x03, t.name);
    if (t.bank !== 128) body.push(0, 0xb0 | t.channel, 0, t.bank & 127);
    body.push(0, 0xc0 | t.channel, t.program & 127);
    let last = 0;
    for (const e of t.events) {
      const tick = Math.max(last, Math.round(e.t * ticksPerSecond));
      varLen(body, tick - last);
      last = tick;
      const type = e.d[0] & 0xf0;
      body.push(type | t.channel, e.d[1]);
      if (type !== 0xc0 && type !== 0xd0) body.push(e.d[2] ?? 0);
    }
    body.push(0, 0xff, 0x2f, 0);
    parts.push(chunk('MTrk', body));
  }
  const header = chunk('MThd', [0, 1, 0, parts.length, PPQ >> 8, PPQ & 255]);
  const out = new Uint8Array([header, ...parts].reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of [header, ...parts]) { out.set(p, o); o += p.length; }
  return out;
}

export function wavHeader(frames, sampleRate, bits) {
  const float = bits === 32;
  const dataSize = frames * 2 * (bits / 8);
  if (dataSize > 0xffffff00) throw new RangeError('Recording is too long for a WAV file');
  // FIX: non-PCM (float) WAV needs an extended fmt chunk and a fact chunk, or strict tools reject it.
  const size = float ? 58 : 44;
  const h = new DataView(new ArrayBuffer(size));
  const str = (o, s) => { for (let i = 0; i < s.length; i++) h.setUint8(o + i, s.charCodeAt(i)); };
  str(0, 'RIFF'); h.setUint32(4, size - 8 + dataSize, true); str(8, 'WAVE');
  str(12, 'fmt '); h.setUint32(16, float ? 18 : 16, true);
  h.setUint16(20, float ? 3 : 1, true); h.setUint16(22, 2, true);
  h.setUint32(24, sampleRate, true); h.setUint32(28, sampleRate * 2 * (bits / 8), true);
  h.setUint16(32, 2 * (bits / 8), true); h.setUint16(34, bits, true);
  if (float) { str(38, 'fact'); h.setUint32(42, 4, true); h.setUint32(46, frames, true); }
  str(size - 8, 'data'); h.setUint32(size - 4, dataSize, true);
  return new Uint8Array(h.buffer);
}

/** Interleave a stereo block into 16/24-bit PCM (TPDF dithered at 16) or 32-bit float. */
export function encodeBlock(L, R, n, bits, random = Math.random) {
  const bytes = bits / 8;
  const out = new Uint8Array(n * 2 * bytes);
  const dv = new DataView(out.buffer);
  let o = 0;
  for (let i = 0; i < n; i++) {
    for (let c = 0; c < 2; c++) {
      const x = Math.max(-1, Math.min(1, c ? R[i] : L[i]));
      if (bits === 32) dv.setFloat32(o, x, true);
      else if (bits === 24) {
        const v = Math.round(x * 8388607);
        out[o] = v & 255; out[o + 1] = (v >> 8) & 255; out[o + 2] = (v >> 16) & 255;
      } else {
        const dither = x === 0 ? 0 : random() - random();
        dv.setInt16(o, Math.max(-32768, Math.min(32767, Math.round(x * 32767 + dither))), true);
      }
      o += bytes;
    }
  }
  return out;
}
