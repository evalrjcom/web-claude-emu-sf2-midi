// chord_v2.0.0.js - chord naming (root, quality, inversion, degree) and the chord track. Pure.
import { toNotes } from './edit_v2.0.0.js';

const MIXED = ['C', 'C♯', 'D', 'E♭', 'E', 'F', 'F♯', 'G', 'A♭', 'A', 'B♭', 'B'];
const SHARPS = ['C', 'C♯', 'D', 'D♯', 'E', 'F', 'F♯', 'G', 'G♯', 'A', 'A♯', 'B'];
const FLATS = ['C', 'D♭', 'D', 'E♭', 'E', 'F', 'G♭', 'G', 'A♭', 'A', 'B♭', 'B'];
export const pitchNames = (spelling) => (spelling === 'flats' ? FLATS : spelling === 'sharps' ? SHARPS : MIXED);

// [suffix, semitones above the root]. Earlier entries win when one root fits two shapes.
const SHAPES = [
  ['', '0 4 7'], ['m', '0 3 7'], ['7', '0 4 7 10'], ['maj7', '0 4 7 11'], ['m7', '0 3 7 10'],
  ['sus4', '0 5 7'], ['sus2', '0 2 7'], ['dim', '0 3 6'], ['aug', '0 4 8'],
  ['6', '0 4 7 9'], ['m6', '0 3 7 9'], ['m7♭5', '0 3 6 10'], ['dim7', '0 3 6 9'], ['m(maj7)', '0 3 7 11'],
  ['7♯5', '0 4 8 10'], ['7♭5', '0 4 6 10'], ['maj7♯5', '0 4 8 11'],
  ['7sus4', '0 5 7 10'], ['add9', '0 2 4 7'], ['m(add9)', '0 2 3 7'], ['add11', '0 4 5 7'],
  ['9', '0 2 4 7 10'], ['maj9', '0 2 4 7 11'], ['m9', '0 2 3 7 10'], ['6/9', '0 2 4 7 9'], ['m6/9', '0 2 3 7 9'],
  ['7♭9', '0 1 4 7 10'], ['7♯9', '0 3 4 7 10'], ['9sus4', '0 2 5 7 10'], ['maj7♯11', '0 4 6 7 11'],
  ['11', '0 2 4 5 7 10'], ['m11', '0 2 3 5 7 10'], ['13', '0 2 4 7 9 10'], ['maj13', '0 2 4 7 9 11'],
  // The fifth is often left out of larger chords.
  ['7', '0 4 10'], ['maj7', '0 4 11'], ['m7', '0 3 10'], ['9', '0 2 4 10'], ['maj9', '0 2 4 11'], ['m9', '0 2 3 10'], ['13', '0 4 9 10'], ['13', '0 2 4 9 10'],
].map(([suffix, list]) => ({ suffix, tones: list.split(' ').map(Number) }));
const INTERVALS = ['unison', 'minor 2nd', 'major 2nd', 'minor 3rd', 'major 3rd', '4th', 'tritone', '5th', 'minor 6th', 'major 6th', 'minor 7th', 'major 7th'];
const NUMERALS = ['I', '♭II', 'II', '♭III', 'III', 'IV', '♯IV', 'V', '♭VI', 'VI', '♭VII', 'VII'];

/** Which chord member is in the bass. */
function inversionName({ suffix, tones }, step) {
  if (step === 0) return 'root position';
  const first = (suffix === 'sus2' && step === 2) || (suffix.includes('sus4') && step === 5 && !suffix.startsWith('9'))
    || step === 4 || (step === 3 && !tones.includes(4));
  if (first) return '1st inversion';
  if (step === 6 && suffix === 'maj7♯11') return '♯11 in bass';
  if (step >= 6 && step <= 8) return '2nd inversion';
  if (step >= 10 || (step === 9 && /^(m?6|dim7)/.test(suffix))) return '3rd inversion';
  return `${{ 1: '♭9', 2: '9th', 3: '♯9', 5: '11th', 9: '13th' }[step]} in bass`;
}

/** Roman numeral of a chord in a key: lower case for minor and diminished. */
export function romanNumeral(root, suffix, key) {
  const numeral = NUMERALS[(root - key + 12) % 12];
  const minor = (suffix.startsWith('m') && !suffix.startsWith('maj')) || suffix.startsWith('dim');
  const tail = suffix === 'm7♭5' ? 'ø7' : suffix.startsWith('dim') ? suffix.replace('dim', '°') : minor ? suffix.slice(1) : suffix;
  return `${minor ? numeral.toLowerCase() : numeral}${tail}`;
}

/**
 * Name a set of MIDI notes. Returns null for silence, else
 * { kind: 'chord'|'note'|'interval'|'cluster', label, info, root, suffix }.
 */
export function analyzeChord(notes, spelling) {
  if (!notes.length) return null;
  const names = pitchNames(spelling);
  const bass = Math.min(...notes) % 12;
  const classes = [...new Set([...notes].sort((a, b) => a - b).map((n) => n % 12))];
  if (classes.length === 1) return { kind: 'note', label: names[bass], info: '' };
  if (classes.length === 2) {
    const other = classes.find((c) => c !== bass);
    const up = (other - bass + 12) % 12;
    if (up === 7) return { kind: 'interval', label: `${names[bass]}5`, info: 'power chord', root: bass, suffix: '5' };
    if (up === 5) return { kind: 'interval', label: `${names[other]}5/${names[bass]}`, info: 'inverted power chord', root: other, suffix: '5' };
    return { kind: 'interval', label: `${names[bass]} + ${INTERVALS[up]}`, info: '' };
  }
  // Try the bass note as root first, then the others, shape by shape.
  for (const root of [bass, ...classes.filter((c) => c !== bass)]) {
    const shape = SHAPES.find((s) => s.tones.length === classes.length && s.tones.every((i) => classes.includes((root + i) % 12)));
    if (!shape) continue;
    return {
      kind: 'chord', root, suffix: shape.suffix,
      label: `${names[root]}${shape.suffix}${root === bass ? '' : `/${names[bass]}`}`,
      info: inversionName(shape, (bass - root + 12) % 12),
    };
  }
  return { kind: 'cluster', label: classes.map((c) => names[c]).join(' '), info: '' };
}

export const detectChord = (notes, spelling) => analyzeChord(notes, spelling)?.label ?? '';

/** Notes of one track, with releases delayed while the sustain pedal is down. */
export function soundingNotes(events) {
  const { notes, others } = toNotes(events);
  const spans = []; // [down, up]
  let down = null;
  for (const e of others) {
    if ((e.d[0] & 0xf0) !== 0xb0 || e.d[1] !== 64) continue;
    if (e.d[2] >= 64) down ??= e.t;
    else if (down !== null) { spans.push([down, e.t]); down = null; }
  }
  if (down !== null) spans.push([down, Infinity]);
  const end = events.length ? events[events.length - 1].t : 0;
  return notes.map((n) => {
    // FIX 1.8.1: a linear search per note was slow on long pedalled takes. Spans are
    // in time order, so find the last one that starts before the release.
    let lo = 0, hi = spans.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (spans[mid][0] < n.off) lo = mid + 1; else hi = mid; }
    const span = lo && n.off < spans[lo - 1][1] ? spans[lo - 1] : null;
    return span ? { ...n, off: Math.min(span[1], Math.max(end, n.off)) } : n;
  });
}

/**
 * Chords along the bars, two per bar at most. Drums and muted tracks are ignored.
 * Passing notes are dropped, weakest first, until a chord is recognised.
 * Returns [{ bar, half, t, label, root, suffix }].
 */
export function chordTimeline(tracks, bpm, spelling) {
  const notes = tracks.filter((t) => !t.muted && t.channel !== 9).flatMap((t) => soundingNotes(t.events)).sort((a, b) => a.on - b.on);
  if (!notes.length) return [];
  const half = 120 / bpm; // two beats
  const end = notes.reduce((m, n) => Math.max(m, n.off), 0);
  const out = [];
  let next = 0, active = [];
  for (let i = 0; i * half < end - 0.05; i++) {
    const from = i * half, to = from + half;
    while (next < notes.length && notes[next].on < to) active.push(notes[next++]);
    active = active.filter((n) => n.off > from);
    let heard = active.map((n) => ({ note: n.note, weight: Math.min(n.off, to) - Math.max(n.on, from) }))
      .filter((n) => n.weight >= Math.min(0.12, half / 8));
    for (;;) {
      const chord = analyzeChord(heard.map((n) => n.note), spelling);
      if (chord?.kind === 'chord') { out.push({ bar: i >> 1, half: i & 1, t: from, label: chord.label, root: chord.root, suffix: chord.suffix }); break; }
      const weights = new Map();
      for (const n of heard) weights.set(n.note % 12, (weights.get(n.note % 12) ?? 0) + n.weight);
      if (weights.size <= 3) break;
      const weakest = [...weights].reduce((a, b) => (b[1] < a[1] ? b : a))[0];
      heard = heard.filter((n) => n.note % 12 !== weakest);
    }
  }
  return out;
}

/** The chord names to write in one bar.
 *  FIX 2.0.0: a bass moving to the fifth showed "C C/G"; only a new root or quality is a new chord. */
export function barChords(timeline, bar) {
  const out = [];
  let last = '';
  for (const c of timeline) {
    if (c.bar !== bar) continue;
    const chord = `${c.root}|${c.suffix}`;
    if (chord !== last) out.push(c.label);
    last = chord;
  }
  return out;
}

/** Plain-text chart, four bars to a line. A repeated chord within a bar is written once. */
export function chordChart(timeline, bars) {
  const cells = Array.from({ length: bars }, (_, i) => barChords(timeline, i));
  const lines = [];
  for (let i = 0; i < bars; i += 4) lines.push(`| ${cells.slice(i, i + 4).map((c) => c.join(' ') || '%').join(' | ')} |`);
  return lines.join('\n');
}
