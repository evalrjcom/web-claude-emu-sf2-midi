// arp_v1.9.0.js - chord shapes and arpeggio order. Pure functions.
export const CHORDS = Object.freeze({
  off: [0], octave: [0, 12], fifth: [0, 7], major: [0, 4, 7], minor: [0, 3, 7], sus4: [0, 5, 7],
  dom7: [0, 4, 7, 10], maj7: [0, 4, 7, 11], min7: [0, 3, 7, 10],
});
export const CHORD_NAMES = Object.freeze({
  off: 'Off', octave: 'Octave', fifth: 'Fifth', major: 'Major', minor: 'Minor', sus4: 'Sus4', dom7: '7th', maj7: 'Maj7', min7: 'Min7',
});
export const ARPS = Object.freeze({ off: 'Off', up: 'Up', down: 'Down', updown: 'Up/down', played: 'As played', random: 'Random' });
export const RATES = Object.freeze({ '1/4': 1, '1/8': 2, '1/8T': 3, '1/16': 4, '1/32': 8 }); // steps per beat

export const chordNotes = (note, chord) => (CHORDS[chord] ?? CHORDS.off).map((i) => note + i).filter((n) => n >= 0 && n <= 127);

/** The note to play at `step`, given held [{note, vel}] in the order pressed. */
export function arpNote(held, mode, span, step, random = Math.random) {
  if (!held.length) return null;
  const base = mode === 'played' ? [...held] : [...held].sort((a, b) => a.note - b.note);
  let seq = [];
  for (let o = 0; o < span; o++) for (const h of base) if (h.note + 12 * o <= 127) seq.push({ note: h.note + 12 * o, vel: h.vel });
  if (mode === 'down') seq.reverse();
  else if (mode === 'updown' && seq.length > 2) seq = seq.concat(seq.slice(1, -1).reverse());
  return seq[mode === 'random' ? Math.floor(random() * seq.length) : step % seq.length];
}
