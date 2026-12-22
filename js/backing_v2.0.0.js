// backing_v2.0.0.js - chord progression library, backing patterns and drum grooves.
// Pure functions; they produce ordinary track events [{t, d:[status, d1, d2]}].
import { pitchNames } from './chord_v2.0.0.js';
import { spellingFor } from './scale_v2.0.0.js';

export const SECTIONS = Object.freeze({ all: 'All sections', verse: 'Verse', pre: 'Pre-chorus', chorus: 'Chorus', bridge: 'Bridge', form: 'Full forms' });

// Most common first. The order is an editorial estimate, not measured chart data.
// Roman numerals are relative to the key; 'b' and '#' lower or raise the root.
const LIBRARY = `
I V vi IV|chorus verse
I IV V IV|verse chorus
vi IV I V|chorus verse
I vi IV V|verse chorus
I IV V I|verse
ii7 V7 Imaj7|verse bridge
I IV vi V|chorus verse
IV V iii vi|chorus pre
i bVI bIII bVII|chorus verse
I V IV|verse
IV I V vi|chorus bridge
vi V IV V|verse bridge
I bVII IV I|chorus verse
i bVII bVI bVII|verse chorus
IV V vi|pre
ii IV V|pre
I iii IV V|verse
i iv v|verse
i bVII bVI V|verse bridge
I ii IV V|verse pre
vi ii V I|verse bridge
IV iv I|bridge
ii V I vi|verse
I vi ii V|verse chorus
IV I IV V|bridge
vi IV ii V|pre bridge
iii vi ii V|bridge
IV V IV V|pre
ii iii IV V|pre
vi V IV III|bridge
I I I I IV IV I I V IV I V|form
i iv bVII bIII|verse chorus
i bIII bVII iv|verse
i bVI iv V|bridge verse
I V vi iii IV I IV V|form verse
IV V I vi|chorus
I IV I V|verse
I III IV iv|verse bridge
I bIII IV I|verse chorus
i IV i IV|verse bridge
III7 III7 VI7 VI7 II7 II7 V7 V7|bridge form
bVI bVII I|bridge chorus
IV iii ii I|bridge
ii V iii vi|bridge
Imaj7 IVmaj7|verse bridge
ii7 V7 Imaj7 VI7|bridge verse
iv I iv V|bridge
bVI iv I V|bridge
i i bVI V|verse chorus
I II IV I|chorus bridge
I IV bVII IV|chorus bridge
i bII bVII i|verse
IV ii vi V|bridge pre
vi I V ii|bridge
i iiø7 V7 i|verse bridge
Imaj7 bVII7 VImaj7 bVImaj7|bridge
`.trim().split('\n').map((line, i) => {
  const [chords, sections] = line.split('|');
  return Object.freeze({ id: i, rank: i + 1, chords: chords.split(' '), sections: sections.split(' '), minor: /^i(?![iv])/.test(chords) });
});
export const PROGRESSIONS = Object.freeze(LIBRARY);

const DEGREES = { i: 0, ii: 2, iii: 4, iv: 5, v: 7, vi: 9, vii: 11 };
const QUALITIES = {
  '': [0, 4, 7], m: [0, 3, 7], 7: [0, 4, 7, 10], m7: [0, 3, 7, 10], maj7: [0, 4, 7, 11], '°': [0, 3, 6], 'ø7': [0, 3, 6, 10],
};

/** 'bVII', 'ii7', 'iiø7' -> { root (semitones above the tonic), quality, tones }. */
export function parseNumeral(text) {
  const match = /^([b#]?)([ivIV]+)(maj7|ø7|°|7)?$/.exec(text);
  const degree = match && DEGREES[match[2].toLowerCase()];
  if (degree === undefined || degree === null) throw new RangeError(`Bad chord numeral: ${text}`);
  const [, accidental, numeral, suffix = ''] = match;
  const minor = numeral === numeral.toLowerCase();
  const quality = suffix === '7' && minor ? 'm7' : suffix || (minor ? 'm' : '');
  return { root: (degree + (accidental === 'b' ? 11 : accidental === '#' ? 1 : 0)) % 12, quality, tones: QUALITIES[quality] };
}

export function progressionNames(progression, key) {
  const names = pitchNames(spellingFor(key, progression.minor ? 'minor' : 'major'));
  return progression.chords.map((c) => { const { root, quality } = parseNumeral(c); return `${names[(root + key) % 12]}${quality}`; });
}

export function listProgressions({ section = 'all', mode = 'all', leastFirst = false } = {}) {
  const found = PROGRESSIONS.filter((p) => (section === 'all' || p.sections.includes(section))
    && (mode === 'all' || p.minor === (mode === 'minor')));
  return leastFirst ? found.reverse() : found;
}

// ---- Chord and bass patterns ------------------------------------------------
// Each hit is [beat, length in beats, voices]; 'all' or indexes into the voicing.
export const PATTERNS = Object.freeze({
  sustain: { label: 'Sustained', hits: [[0, 4, 'all']] },
  pulse: { label: 'Pulse (quarters)', hits: [0, 1, 2, 3].map((b) => [b, 0.85, 'all']) },
  offbeat: { label: 'Off-beat', hits: [0, 1, 2, 3].map((b) => [b + 0.5, 0.35, 'all']) },
  arpeggio: { label: 'Arpeggio (eighths)', hits: [0, 1, 2, 3, 2, 1, 2, 1].map((v, i) => [i / 2, 0.48, [v]]) },
  alberti: { label: 'Alberti', hits: [0, 2, 1, 2, 0, 2, 1, 2].map((v, i) => [i / 2, 0.48, [v]]) },
  syncopated: { label: 'Syncopated', hits: [[0, 1.4, 'all'], [1.5, 0.9, 'all'], [2.5, 0.4, 'all'], [3, 0.9, 'all']] },
});

const note = (events, on, off, n, vel, channel) => {
  events.push({ t: on, d: [0x90 | channel, n, vel] }, { t: off, d: [0x80 | channel, n, 0] });
};
const inOrder = (events) => events.sort((a, b) => a.t - b.t || (a.d[0] & 0xf0) - (b.d[0] & 0xf0)); // offs first

/** Chord notes folded into one octave from G3, so that changes move smoothly. */
export function voicing(root, tones) {
  const notes = tones.map((i) => 55 + ((root + i - 55 + 120) % 12)).sort((a, b) => a - b);
  while (notes.length < 4) notes.push(notes[notes.length - 3] + 12);
  return notes;
}

/** Returns { chords, bass } event lists covering `bars` bars of 4/4. */
export function buildBacking({ progression, key, bpm, pattern = 'sustain', bars }) {
  const beat = 60 / bpm;
  const hits = (PATTERNS[pattern] ?? PATTERNS.sustain).hits;
  const chords = [], bass = [];
  for (let bar = 0; bar < bars; bar++) {
    const chord = parseNumeral(progression.chords[bar % progression.chords.length]);
    const root = (chord.root + key) % 12;
    const notes = voicing(root, chord.tones);
    const start = bar * 4 * beat;
    for (const [at, length, voices] of hits) {
      const on = start + at * beat, off = on + length * beat - 0.01;
      for (const n of voices === 'all' ? notes.slice(0, chord.tones.length) : voices.map((v) => notes[v])) {
        note(chords, on, off, n, at % 2 === 0 ? 82 : 70, 0);
      }
    }
    const low = 36 + root;
    note(bass, start, start + 1.9 * beat, low, 92, 0);
    note(bass, start + 2 * beat, start + 3.9 * beat, chord.tones.includes(7) ? low + 7 : low, 80, 0);
  }
  return { chords: inOrder(chords), bass: inOrder(bass) };
}

// ---- Drum grooves -----------------------------------------------------------
// General MIDI drum notes. A row is one bar: X accent, x normal, o soft, . rest.
const KIT = { kick: 36, rim: 37, snare: 38, clap: 39, hat: 42, pedal: 44, open: 46, crash: 49, ride: 51, tamb: 54, cowbell: 56, conga: 63, low: 64, shaker: 70, clave: 75 };
const VEL = { X: 118, x: 92, o: 55 };
const groove = (label, bpm, ...bars) => Object.freeze({ label, bpm, bars });

export const DRUMS = Object.freeze({
  pop: groove('Pop', 100, { kick: 'X.......x.x.....', snare: '....X.......X...', hat: 'x.o.x.o.x.o.x.o.' }),
  rock: groove('Rock', 120, { kick: 'X.......X.x.....', snare: '....X.......X...', hat: 'X.x.X.x.X.x.X.x.' }),
  punk: groove('Punk', 180, { kick: 'X.....x.X.....x.', snare: '....X.......X...', open: 'x.x.x.x.x.x.x.x.' }),
  metal: groove('Metal', 150, { kick: 'XxxxXxxxXxxxXxxx', snare: '....X.......X...', ride: 'X...X...X...X...' }),
  funk: groove('Funk', 100, { kick: 'X..x......x..x..', snare: '....X..o.o..X..o', hat: 'xoxoxoxoxoxoxoxo' }),
  disco: groove('Disco', 118, { kick: 'X...X...X...X...', clap: '....X.......X...', hat: 'x...x...x...x...', open: '..x...x...x...x.' }),
  house: groove('House', 124, { kick: 'X...X...X...X...', clap: '....x.......x...', open: '..x...x...x...x.', shaker: 'o.o.o.o.o.o.o.o.' }),
  techno: groove('Techno', 132, { kick: 'X...X...X...X...', hat: '..x...x...x...x.', rim: '....o..o....o.o.' }),
  hiphop: groove('Hip-hop (boom bap)', 90, { kick: 'X......x..x.....', snare: '....X.......X...', hat: 'x.x.x.x.x.x.x.x.' }),
  trap: groove('Trap', 140, { kick: 'X......x..x.....', clap: '........X.......', hat: 'x.x.x.xxx.x.xxxx' }),
  rnb: groove('R&B', 75, { kick: 'X.....x...x.....', snare: '....X.......X..o', hat: 'x.o.x.o.x.o.x.oo' }),
  lofi: groove('Lo-fi', 80, { kick: 'x.........x..o..', rim: '....x.......x...', hat: 'o.x.o.x.o.x.o.x.' }),
  dnb: groove('Drum & bass', 172, { kick: 'X.........x.....', snare: '....X.......X...', hat: 'x.x.x.x.x.x.x.x.' }),
  reggae: groove('Reggae (one drop)', 76, { kick: '........X.......', rim: '........X.......', hat: 'o.x.o.x.o.x.o.x.' }),
  reggaeton: groove('Reggaeton', 95, { kick: 'X...X...X...X...', snare: '...x..x....x..x.', hat: 'x.x.x.x.x.x.x.x.' }),
  afrobeat: groove('Afrobeat', 108, { kick: 'X..x..x...x.....', rim: '....x.......x...', hat: 'x.xxx.xxx.xxx.xx', conga: '..o...o..o..o...' }),
  bossa: groove('Bossa nova', 130, { kick: 'x..xx..xx..xx..x', rim: 'x..x..x...x..x..', hat: 'x.x.x.x.x.x.x.x.' },
    { kick: 'x..xx..xx..xx..x', rim: '....x..x....x...', hat: 'x.x.x.x.x.x.x.x.' }),
  salsa: groove('Salsa', 180, { clave: '..x...x.........', cowbell: 'X...X...X...X...', conga: '......x.......xx', kick: '......x.......x.' },
    { clave: 'x.....x.....x...', cowbell: 'X...X...X...X...', conga: '......x.......xx', kick: '......x.......x.' }),
  // Twelve steps to the bar: triplets, for swing and shuffle feels.
  jazz: groove('Jazz swing', 130, { ride: 'X..x.xX..x.x', pedal: '...x.....x..', kick: 'o..o..o..o..' }),
  blues: groove('Blues shuffle', 110, { kick: 'X.....X.....', snare: '...X.....X..', hat: 'x.xx.xx.xx.x' }),
  country: groove('Country train', 110, { kick: 'X...X...X...X...', snare: 'ooXoooXoooXoooXo', pedal: '..x...x...x...x.' }),
  ballad: groove('Ballad', 68, { kick: 'X.....x.X.......', rim: '....x.......x...', hat: 'x.o.x.o.x.o.x.o.' }),
});

/** `bars` bars of a groove at `bpm`, with a crash on the first downbeat. */
export function buildDrums(id, bpm, bars) {
  const style = DRUMS[id];
  if (!style) throw new RangeError('Unknown drum style');
  const length = 240 / bpm;
  const events = [];
  note(events, 0, 0.1, KIT.crash, 80, 9);
  for (let bar = 0; bar < bars; bar++) {
    for (const [name, row] of Object.entries(style.bars[bar % style.bars.length])) {
      const step = length / row.length;
      for (let i = 0; i < row.length; i++) {
        if (row[i] !== '.') note(events, bar * length + i * step, bar * length + i * step + Math.min(0.1, step * 0.8), KIT[name], VEL[row[i]], 9);
      }
    }
  }
  return inOrder(events);
}
