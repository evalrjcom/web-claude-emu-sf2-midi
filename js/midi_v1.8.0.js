// midi_v1.8.0.js - Standard MIDI File reader. The file is untrusted: every length is
// bounds-checked and the event count and song length are capped.
import { MAX_EVENTS, MAX_SECONDS } from './song_v1.8.0.js';

export const MAX_MIDI_BYTES = 16 * 1024 * 1024;
const bad = (why) => new Error(`Not a usable MIDI file: ${why}`);

/** Parse into one app track per MIDI channel used. Returns { bpm, tracks, truncated }. */
export function parseMidi(buffer) {
  const data = new Uint8Array(buffer);
  if (data.length > MAX_MIDI_BYTES) throw bad('it is larger than 16 MB');
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const tag = (o) => String.fromCharCode(...data.subarray(o, o + 4));
  if (data.length < 14 || tag(0) !== 'MThd' || view.getUint32(4) < 6) throw bad('missing header');
  const format = view.getUint16(8);
  if (format > 1) throw bad('format 2 is not supported');
  const division = view.getUint16(12);
  const smpte = division & 0x8000;
  const perSecond = smpte ? (256 - (division >> 8)) * (division & 0xff) : 0;
  if (smpte ? !perSecond : !division) throw bad('zero time division');

  const events = []; // {tick, order, status, d1, d2, source}
  const tempos = []; // {tick, usPerBeat}
  const names = [];
  let truncated = false;
  let source = 0;
  for (let o = 8 + view.getUint32(4); o + 8 <= data.length; ) {
    const id = tag(o);
    const end = Math.min(data.length, o + 8 + view.getUint32(o + 4));
    let p = o + 8;
    o = end;
    if (id !== 'MTrk') continue;
    let tick = 0;
    let running = 0;
    const byte = () => { if (p >= end) throw bad('a track ends early'); return data[p++]; };
    const varLen = () => {
      let v = 0;
      for (let i = 0; i < 4; i++) { const b = byte(); v = v * 128 + (b & 0x7f); if (!(b & 0x80)) return v; }
      throw bad('bad length field');
    };
    while (p < end) {
      tick += varLen();
      let status = byte();
      if (status === 0xff) {
        const type = byte();
        const length = varLen();
        if (p + length > end) throw bad('a track ends early');
        if (type === 0x51 && length === 3) tempos.push({ tick, usPerBeat: (data[p] << 16) | (data[p + 1] << 8) | data[p + 2] });
        if (type === 0x03 && !names[source]) names[source] = new TextDecoder().decode(data.subarray(p, p + Math.min(length, 64))).trim();
        p += length;
        running = 0;
        if (type === 0x2f) break;
      } else if (status === 0xf0 || status === 0xf7) {
        const length = varLen();
        p += length;
        running = 0;
      } else {
        if (status < 0x80) { if (!running) throw bad('data without a status byte'); p--; status = running; }
        else if (status >= 0xf0) throw bad('unexpected system message');
        running = status;
        const type = status & 0xf0;
        const d1 = byte() & 0x7f;
        const d2 = type === 0xc0 || type === 0xd0 ? 0 : byte() & 0x7f;
        if (events.length >= MAX_EVENTS) { truncated = true; break; }
        events.push({ tick, order: events.length, status, d1, d2, source });
      }
    }
    source++;
    if (source > 256) break;
  }
  events.sort((a, b) => a.tick - b.tick || a.order - b.order);
  tempos.sort((a, b) => a.tick - b.tick);

  // Tick -> seconds, walking the tempo map once.
  let tempoAt = 0, baseTick = 0, baseTime = 0, usPerBeat = 500000;
  const seconds = (tick) => {
    if (smpte) return tick / perSecond;
    while (tempoAt < tempos.length && tempos[tempoAt].tick <= tick) {
      const t = tempos[tempoAt++];
      baseTime += ((t.tick - baseTick) * usPerBeat) / 1e6 / division;
      baseTick = t.tick;
      usPerBeat = t.usPerBeat || usPerBeat;
    }
    return baseTime + ((tick - baseTick) * usPerBeat) / 1e6 / division;
  };

  const channels = new Map();
  for (const e of events) {
    const t = seconds(e.tick);
    if (t > MAX_SECONDS) { truncated = true; break; }
    const channel = e.status & 15;
    let track = channels.get(channel);
    if (!track) {
      track = { channel, bank: channel === 9 ? 128 : 0, program: 0, muted: false, name: '', events: [], source: e.source, hasNote: false, hasProgram: false };
      channels.set(channel, track);
    }
    const type = e.status & 0xf0;
    if (type === 0x90 && e.d2 > 0 && !track.hasNote) { track.hasNote = true; track.source = e.source; }
    if (type === 0xc0 && !track.hasProgram) { track.program = e.d1; track.hasProgram = true; }
    if (type === 0xb0 && e.d1 === 0 && channel !== 9 && !track.hasNote) track.bank = e.d2;
    track.events.push({ t, d: [e.status, e.d1, e.d2] });
  }

  const tracks = [...channels.values()].filter((t) => t.hasNote).sort((a, b) => a.channel - b.channel)
    .map(({ source: from, hasNote, hasProgram, ...t }) => ({ ...t, name: (names[from] || `Channel ${t.channel + 1}`).slice(0, 64) }));
  if (!tracks.length) throw bad('it has no notes');
  const first = tempos.find((t) => t.usPerBeat)?.usPerBeat ?? 500000;
  return { bpm: Math.min(300, Math.max(20, Math.round(60e6 / first))), tracks, truncated };
}
