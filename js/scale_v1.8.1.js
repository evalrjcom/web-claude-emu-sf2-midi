// scale_v1.8.1.js - scale lock: fold every played note into the chosen key. Pure.
import { chordNotes } from './arp_v1.8.1.js';

export const SCALES = Object.freeze({
  off: null,
  major: [0, 2, 4, 5, 7, 9, 11], minor: [0, 2, 3, 5, 7, 8, 10], harmonic: [0, 2, 3, 5, 7, 8, 11],
  dorian: [0, 2, 3, 5, 7, 9, 10], mixolydian: [0, 2, 4, 5, 7, 9, 10],
  majorPent: [0, 2, 4, 7, 9], minorPent: [0, 3, 5, 7, 10], blues: [0, 3, 5, 6, 7, 10],
});
export const SCALE_NAMES = Object.freeze({
  off: 'Off', major: 'Major', minor: 'Minor', harmonic: 'Harmonic minor', dorian: 'Dorian', mixolydian: 'Mixolydian',
  majorPent: 'Major pentatonic', minorPent: 'Minor pentatonic', blues: 'Blues',
});
// Chord-mode shapes as scale steps, so that chords stay in the key (seven-note scales).
const STEPS = { fifth: [0, 4], major: [0, 2, 4], minor: [0, 2, 4], sus4: [0, 3, 4], dom7: [0, 2, 4, 6], maj7: [0, 2, 4, 6], min7: [0, 2, 4, 6] };

export const inScale = (note, key, scale) => !SCALES[scale] || SCALES[scale].includes((note - key + 120) % 12);

/** Nearest note of the scale; a tie goes down. */
export function snapNote(note, key, scale) {
  for (let d = 0; d < 12; d++) {
    if (note - d >= 0 && inScale(note - d, key, scale)) return note - d;
    if (note + d <= 127 && inScale(note + d, key, scale)) return note + d;
  }
  return note;
}

/** The notes one key plays with chord mode and scale lock combined. */
export function lockedNotes(note, chord, key, scale) {
  const tones = SCALES[scale];
  if (!tones) return chordNotes(note, chord);
  const root = snapNote(note, key, scale);
  if (tones.length === 7 && STEPS[chord]) {
    const degree = tones.indexOf((root - key + 120) % 12);
    return STEPS[chord]
      .map((s) => root + tones[(degree + s) % 7] - tones[degree] + (degree + s >= 7 ? 12 : 0))
      .filter((n) => n <= 127);
  }
  return [...new Set(chordNotes(root, chord).map((n) => snapNote(n, key, scale)))];
}

/** Flats for the flat keys (F, B♭, E♭, A♭, D♭ major and their relatives), else sharps. */
export function spellingFor(key, scale) {
  if (!SCALES[scale]) return undefined;
  const minorish = ['minor', 'harmonic', 'minorPent', 'blues'].includes(scale);
  const major = (key + (minorish ? 3 : scale === 'dorian' ? 10 : scale === 'mixolydian' ? 5 : 0)) % 12;
  return [5, 10, 3, 8, 1].includes(major) ? 'flats' : 'sharps';
}
