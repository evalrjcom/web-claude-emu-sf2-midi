// chord_v1.7.0.js - name the chord made by a set of MIDI notes. Pure function.
const PITCHES = ['C', 'C♯', 'D', 'E♭', 'E', 'F', 'F♯', 'G', 'A♭', 'A', 'B♭', 'B'];
// Intervals above the root. Earlier entries win when two readings fit (C6 = Am7/C).
const SHAPES = [
  ['', [0, 4, 7]], ['m', [0, 3, 7]], ['7', [0, 4, 7, 10]], ['maj7', [0, 4, 7, 11]], ['m7', [0, 3, 7, 10]],
  ['sus4', [0, 5, 7]], ['sus2', [0, 2, 7]], ['dim', [0, 3, 6]], ['aug', [0, 4, 8]],
  ['6', [0, 4, 7, 9]], ['m6', [0, 3, 7, 9]], ['m7♭5', [0, 3, 6, 10]], ['dim7', [0, 3, 6, 9]], ['m(maj7)', [0, 3, 7, 11]],
  ['7sus4', [0, 5, 7, 10]], ['add9', [0, 2, 4, 7]], ['m(add9)', [0, 2, 3, 7]],
  ['9', [0, 2, 4, 7, 10]], ['maj9', [0, 2, 4, 7, 11]], ['m9', [0, 2, 3, 7, 10]], ['6/9', [0, 2, 4, 7, 9]],
  ['7♭9', [0, 1, 4, 7, 10]], ['7♯9', [0, 3, 4, 7, 10]], ['11', [0, 2, 4, 5, 7, 10]], ['13', [0, 2, 4, 7, 9, 10]],
  // The fifth is often left out of seventh chords.
  ['7', [0, 4, 10]], ['maj7', [0, 4, 11]], ['m7', [0, 3, 10]],
];
const INTERVALS = ['unison', 'minor 2nd', 'major 2nd', 'minor 3rd', 'major 3rd', '4th', 'tritone', '5th', 'minor 6th', 'major 6th', 'minor 7th', 'major 7th'];

/** Returns '' for silence, a note or interval, a chord such as "Am7/C", or the note names. */
export function detectChord(notes) {
  if (!notes.length) return '';
  const sorted = [...notes].sort((a, b) => a - b);
  const bass = sorted[0] % 12;
  const classes = [...new Set(sorted.map((n) => n % 12))];
  if (classes.length === 1) return PITCHES[bass];
  if (classes.length === 2) {
    const other = classes.find((c) => c !== bass);
    const up = (other - bass + 12) % 12;
    return up === 7 ? `${PITCHES[bass]}5` : up === 5 ? `${PITCHES[other]}5/${PITCHES[bass]}` : `${PITCHES[bass]} + ${INTERVALS[up]}`;
  }
  // Try the bass note as root first, then the others, shape by shape.
  const roots = [bass, ...classes.filter((c) => c !== bass)];
  for (const root of roots) {
    const found = SHAPES.find(([, shape]) => shape.length === classes.length && shape.every((i) => classes.includes((root + i) % 12)));
    if (found) return `${PITCHES[root]}${found[0]}${root === bass ? '' : `/${PITCHES[bass]}`}`;
  }
  return classes.map((c) => PITCHES[c]).join(' ');
}
