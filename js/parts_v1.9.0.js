// parts_v1.9.0.js - keyboard setup (single / layer / split). Pure functions.
// Part 0 is "Upper" (the only part in single mode), part 1 is "Lower".
import { sanitizeInsert } from './fx_v1.9.0.js';
import { SCALES } from './scale_v1.9.0.js';
import { validSource } from './chips_v1.9.0.js';
import { allocChannel } from './song_v1.9.0.js';
import { CHORDS, ARPS, RATES } from './arp_v1.9.0.js';

export const MODES = Object.freeze(['single', 'layer', 'split']);

export const defaultPart = () => ({
  bank: 0, program: 0, volume: 100, pan: 64, reverb: 40, chorus: 0, octave: 0, pedal: true, wheels: true,
  chord: 'off', arp: 'off', rate: '1/8', span: 1, source: null, fx: null,
});

export const defaultSetup = () => ({ mode: 'single', split: 60, loop: false, bars: 2, key: 0, scale: 'off', parts: [defaultPart(), defaultPart()] });

/** Mixer field -> MIDI controller, so the mix is recorded and exported with each take. */
export const PART_CC = Object.freeze({ volume: 7, pan: 10, reverb: 91, chorus: 93 });

export const activeParts = (setup) => (setup.mode === 'single' ? [0] : [0, 1]);

/** Which parts a physical key drives, and the note each one sounds. */
export function routeKey(setup, key) {
  const parts = setup.mode === 'layer' ? [0, 1] : setup.mode === 'split' && key < setup.split ? [1] : [0];
  return parts
    .map((part) => ({ part, note: key + 12 * setup.parts[part].octave }))
    .filter((r) => r.note >= 0 && r.note <= 127);
}

/** True when two active parts would both need the single drum channel. */
export const drumClash = (setup) => setup.mode !== 'single' && setup.parts[0].bank === 128 && setup.parts[1].bank === 128;

/**
 * MIDI channel for each part, avoiding recorded tracks. With `strict` (recording)
 * returns null when channels run out; otherwise falls back so you can still play.
 */
export function liveChannels(tracks, setup, strict = false) {
  const out = [null, null];
  for (const i of activeParts(setup)) {
    const taken = out.filter((c) => c !== null);
    let channel = allocChannel(tracks, setup.parts[i].bank, taken);
    if (channel < 0) {
      if (strict) return null;
      channel = taken.includes(15) ? 14 : 15;
    }
    out[i] = channel;
  }
  return out;
}

/** RPN 0 sequence that sets the pitch-bend range, ending with "RPN null". */
export const bendRangeMessages = (semitones) => [[101, 0], [100, 0], [6, semitones], [101, 127], [100, 127]]
  .map(([cc, value]) => [0xb0, cc, value]);

/** Follows the controller stream; returns the new bend range when data entry targets RPN 0. */
export function trackRpn(rpn, cc, value) {
  if (cc === 101) rpn.msb = value;
  else if (cc === 100) rpn.lsb = value;
  else if (cc === 98 || cc === 99) rpn.msb = rpn.lsb = 127;
  else if (cc === 6 && rpn.msb === 0 && rpn.lsb === 0) return value;
  return null;
}

/** Validate a setup read from browser storage. */
export function sanitizeSetup(raw) {
  const setup = defaultSetup();
  if (!raw || typeof raw !== 'object') return setup;
  const int = (v, lo, hi, fallback) => (Number.isInteger(v) && v >= lo && v <= hi ? v : fallback);
  if (MODES.includes(raw.mode)) setup.mode = raw.mode;
  setup.split = int(raw.split, 1, 127, 60);
  setup.loop = raw.loop === true;
  setup.bars = int(raw.bars, 1, 8, 2);
  setup.key = int(raw.key, 0, 11, 0);
  if (typeof raw.scale === 'string' && Object.hasOwn(SCALES, raw.scale)) setup.scale = raw.scale;
  const pick = (table, v, fallback) => (typeof v === 'string' && Object.hasOwn(table, v) ? v : fallback);
  setup.parts = setup.parts.map((d, i) => {
    const p = raw.parts?.[i] ?? {};
    return {
      bank: int(p.bank, 0, 128, d.bank), program: int(p.program, 0, 127, d.program),
      volume: int(p.volume, 0, 127, d.volume), pan: int(p.pan, 0, 127, d.pan),
      reverb: int(p.reverb, 0, 127, d.reverb), chorus: int(p.chorus, 0, 127, d.chorus),
      octave: int(p.octave, -3, 3, 0),
      pedal: p.pedal !== false, wheels: p.wheels !== false,
      chord: pick(CHORDS, p.chord, 'off'), arp: pick(ARPS, p.arp, 'off'), rate: pick(RATES, p.rate, '1/8'), span: int(p.span, 1, 3, 1),
      source: validSource(p.source) ? p.source : null,
      fx: sanitizeInsert(p.fx),
    };
  });
  return setup;
}
