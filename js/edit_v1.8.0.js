// edit_v1.8.0.js - note-level editing: quantize, piano-roll changes and loop folding.
// Pure functions; a track's events are [{t, d:[status, d1, d2]}].

export const MIN_NOTE = 0.02;
export const GRIDS = Object.freeze({ '1/4': 1, '1/8': 2, '1/8T': 3, '1/16': 4, '1/32': 8 }); // steps per beat
export const gridSeconds = (grid, bpm) => 60 / bpm / (GRIDS[grid] ?? 4);

/** Split events into notes {on, off, note, vel} and everything else. */
export function toNotes(events) {
  const open = new Map(); // note -> queue of unfinished notes (first on, first off)
  const notes = [];
  const others = [];
  let end = 0;
  for (const e of events) {
    const type = e.d[0] & 0xf0;
    end = Math.max(end, e.t);
    if (type === 0x90 && e.d[2] > 0) {
      const n = { on: e.t, off: null, note: e.d[1], vel: e.d[2] };
      notes.push(n);
      if (!open.has(n.note)) open.set(n.note, []);
      open.get(n.note).push(n);
    } else if (type === 0x80 || type === 0x90) {
      const n = open.get(e.d[1])?.shift();
      if (n) n.off = e.t;
    } else others.push(e);
  }
  for (const n of notes) n.off ??= Math.max(end, n.on + MIN_NOTE);
  return { notes, others };
}

/** Two notes of one pitch cannot overlap on a MIDI channel: trim the earlier one. */
export function tidyNotes(notes) {
  const last = new Map();
  const out = [];
  for (const n of [...notes].sort((a, b) => a.on - b.on || b.off - a.off)) {
    const prev = last.get(n.note);
    if (prev) {
      if (n.on - prev.on < MIN_NOTE / 2) continue; // exact duplicate
      prev.off = Math.min(prev.off, n.on);
    }
    const copy = { ...n, off: Math.max(n.off, n.on + MIN_NOTE) };
    last.set(n.note, copy);
    out.push(copy);
  }
  return out;
}

/** Back to sorted events; at equal times: note-offs, then controllers, then note-ons. */
export function fromNotes(notes, others, channel = 0) {
  const all = others.map((e) => ({ t: e.t, rank: 1, d: e.d }));
  for (const n of tidyNotes(notes)) {
    all.push({ t: n.on, rank: 2, d: [0x90 | channel, n.note, n.vel] });
    all.push({ t: n.off, rank: 0, d: [0x80 | channel, n.note, 0] });
  }
  return all.sort((a, b) => a.t - b.t || a.rank - b.rank).map(({ t, d }) => ({ t, d }));
}

/** Snap note starts to the grid, keeping their lengths. `strength` 1 = fully on the grid. */
export function quantizeNotes(notes, step, strength = 1) {
  return notes.map((n) => {
    const on = Math.max(0, n.on + (Math.round(n.on / step) * step - n.on) * strength);
    return { ...n, on, off: on + (n.off - n.on) };
  });
}

/**
 * Fold a continuous loop recording into one pass of `length` seconds. Only notes
 * that have ended by `upTo` are included, and none runs past the loop point.
 */
export function foldLoop(events, length, channel = 0, upTo = Infinity) {
  const due = events.filter((e) => e.t <= upTo).sort((a, b) => a.t - b.t);
  const open = new Map();
  const notes = [];
  const others = [];
  for (const e of due) {
    const type = e.d[0] & 0xf0;
    if (type === 0x90 && e.d[2] > 0) {
      if (!open.has(e.d[1])) open.set(e.d[1], []);
      open.get(e.d[1]).push(e);
    } else if (type === 0x80 || type === 0x90) {
      const start = open.get(e.d[1])?.shift();
      if (!start) continue;
      const on = start.t % length;
      const off = on + Math.min(e.t - start.t, length - on - 0.002);
      notes.push({ on, off, note: e.d[1], vel: start.d[2] });
    } else others.push({ t: e.t % length, d: e.d });
  }
  return fromNotes(notes, others, channel);
}

/** Cut tracks to the loop window, closing notes and the pedal at the loop point. */
export function clipToLoop(events, length) {
  const inside = events.filter((e) => e.t < length);
  const open = new Set();
  let pedal = 0, channel = 0;
  for (const { d } of inside) {
    const type = d[0] & 0xf0;
    channel = d[0] & 15;
    if (type === 0x90 && d[2] > 0) open.add(d[1]);
    else if (type === 0x80 || type === 0x90) open.delete(d[1]);
    else if (type === 0xb0 && d[1] === 64) pedal = d[2];
  }
  const t = length - 0.002;
  for (const note of open) inside.push({ t, d: [0x80 | channel, note, 0] });
  if (pedal >= 64) inside.push({ t, d: [0xb0 | channel, 64, 0] });
  return inside.sort((a, b) => a.t - b.t);
}
