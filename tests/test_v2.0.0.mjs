// test_v2.0.0.mjs - run: node --test tests/test_v2.0.0.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { parseSF2, SF2Error, regionsFor, findPreset } from '../js/sf2_v2.0.0.js';
import { Synth, Sequencer } from '../js/synth_v2.0.0.js';
import { allocChannel, buildMidi, sanitizeTracks, toEngineEvents, wavHeader } from '../js/song_v2.0.0.js';
import { createHash } from 'node:crypto';
import { parseManifest } from '../js/download_v2.0.0.js';
import { parseMidi } from '../js/midi_v2.0.0.js';
import { toNotes, fromNotes, tidyNotes, quantizeNotes, foldLoop, clipToLoop } from '../js/edit_v2.0.0.js';
import { chordNotes, arpNote } from '../js/arp_v2.0.0.js';
import { CHIPS, createChipFont } from '../js/chips_v2.0.0.js';
import { PROGRAMS, DRUMS } from '../js/gm_v2.0.0.js';
import { detectChord } from '../js/chord_v2.0.0.js';
import { Effects, FX_PRESETS, sanitizeFx } from '../js/fx_v2.0.0.js';
import { seekEvents } from '../js/song_v2.0.0.js';
import { analyzeChord, chordTimeline, barChords, chordChart, romanNumeral } from '../js/chord_v2.0.0.js';
import { lockedNotes, snapNote, spellingFor } from '../js/scale_v2.0.0.js';
import { PROGRESSIONS, listProgressions, progressionNames, parseNumeral, buildBacking, buildDrums, DRUMS as GROOVES, PATTERNS } from '../js/backing_v2.0.0.js';
import { delaySeconds } from '../js/fx_v2.0.0.js';
import { soundingNotes } from '../js/chord_v2.0.0.js';
import { sanitizeInsert } from '../js/fx_v2.0.0.js';
import { renderWav } from '../js/render_v2.0.0.js';
import { defaultSetup, routeKey, drumClash, liveChannels, sanitizeSetup, bendRangeMessages, trackRpn } from '../js/parts_v2.0.0.js';

const root = new URL('../', import.meta.url);
const file = readFileSync(new URL('soundfonts/emu_demo_v2.0.0.sf2', root));
const load = () => parseSF2(file.buffer.slice(file.byteOffset, file.byteOffset + file.byteLength));
const SR = 44100;

function synth() {
  const s = new Synth(SR);
  s.setFont(load());
  s.reverbLevel = 0; s.chorusLevel = 0;
  return s;
}
function run(s, seconds) {
  const L = new Float32Array(Math.round(SR * seconds)), R = new Float32Array(L.length);
  s.render(L, R);
  return { L, R, peak: L.reduce((m, x, i) => Math.max(m, Math.abs(x), Math.abs(R[i])), 0) };
}

test('parses the demo font', () => {
  const font = load();
  assert.equal(font.name, 'EMU Demo');
  assert.equal(font.presets.length, 6);
  assert.equal(findPreset(font, 128, 5).bank, 128);
  assert.equal(findPreset(font, 7, 48).name, 'Saw Strings');
  assert.equal(regionsFor(font, findPreset(font, 0, 48), 60, 100).length, 2);
});

test('A4 is in tune, stereo output is finite and bounded', () => {
  const s = synth();
  s.setPreset(0, 0, 80);
  s.send([0x90, 69, 100]);
  const { L, peak } = run(s, 1.1);
  assert.ok(peak > 0.02 && peak <= 1);
  assert.ok(L.every(Number.isFinite));
  let crossings = 0;
  for (let i = SR * 0.1; i < SR * 1.1; i++) if (L[i - 1] <= 0 && L[i] > 0) crossings++;
  assert.ok(Math.abs(crossings - 440) <= 2, `got ${crossings} Hz`);
});

test('note off frees voices; sustain pedal holds them', () => {
  const s = synth();
  s.setPreset(0, 0, 16);
  s.send([0xb0, 64, 127]);
  s.send([0x90, 60, 100]);
  s.send([0x80, 60, 0]);
  run(s, 0.5);
  assert.equal(s.activeVoices, 1);
  s.send([0xb0, 64, 0]);
  run(s, 0.5);
  assert.equal(s.activeVoices, 0);
});

test('velocity, volume and pitch bend respond', () => {
  const level = (setup, vel) => { const s = synth(); s.setPreset(0, 0, 16); setup(s); s.send([0x90, 60, vel]); return run(s, 0.2).peak; };
  const full = level(() => {}, 127);
  assert.ok(level(() => {}, 40) < full * 0.4);
  assert.equal(level((s) => s.send([0xb0, 7, 0]), 127) < full * 0.001, true);
  const s = synth();
  s.setPreset(0, 0, 80);
  s.send([0xe0, 127, 127]); // +2 semitones
  s.send([0x90, 69, 100]);
  const { L } = run(s, 1.1);
  let c = 0;
  for (let i = SR * 0.1; i < SR * 1.1; i++) if (L[i - 1] <= 0 && L[i] > 0) c++;
  assert.ok(Math.abs(c - 494) <= 3, `got ${c} Hz`);
});

test('exclusive class chokes the open hi-hat; polyphony is capped', () => {
  const s = synth();
  s.send([0x99, 46, 100]);
  run(s, 0.05);
  s.send([0x99, 42, 100]);
  run(s, 0.05);
  assert.equal(s.activeVoices, 1);
  s.maxVoices = 8;
  for (let n = 30; n < 90; n++) s.send([0x90, n, 80]);
  assert.ok(s.activeVoices <= 8);
});

test('sequencer is sample accurate', () => {
  const s = synth();
  const seq = new Sequencer(s);
  seq.load([{ frame: 1000, data: [0x99, 38, 120] }]);
  const L = new Float32Array(2048), R = new Float32Array(2048);
  seq.render(L, R);
  assert.equal(L.findIndex((x) => x !== 0) >= 1000, true);
  assert.ok(L.findIndex((x) => x !== 0) < 1070);
});

const takes = [
  { name: 'Keys', channel: 0, bank: 0, program: 4, muted: false, events: [{ t: 0, d: [0x90, 60, 100] }, { t: 0.5, d: [0x80, 60, 0] }] },
  { name: 'Drums', channel: 9, bank: 128, program: 0, muted: false, events: [{ t: 0.25, d: [0x90, 36, 110] }, { t: 0.3, d: [0x80, 36, 0] }] },
];

test('MIDI export is a valid format-1 file', () => {
  const m = buildMidi(takes, 120);
  const text = String.fromCharCode(...m);
  assert.equal(text.slice(0, 4), 'MThd');
  assert.equal(m[9], 1);
  assert.equal(m[11], 3);
  let o = 14, tracks = 0;
  while (o < m.length) {
    assert.equal(text.slice(o, o + 4), 'MTrk');
    const len = new DataView(m.buffer).getUint32(o + 4);
    assert.deepEqual([...m.slice(o + 8 + len - 3, o + 8 + len)], [0xff, 0x2f, 0]);
    o += 8 + len; tracks++;
  }
  assert.equal(tracks, 3);
});

test('WAV render: header sizes match and audio is present in every depth', () => {
  for (const bits of [16, 24, 32]) {
    const parts = renderWav(load(), takes, { sampleRate: SR, bits });
    const size = parts.reduce((n, p) => n + p.length, 0);
    const h = new DataView(parts[0].buffer);
    const head = parts[0].length;
    assert.equal(head, bits === 32 ? 58 : 44);
    assert.equal(h.getUint32(head - 4, true), size - head);
    assert.equal(h.getUint32(4, true), size - 8);
    assert.equal(h.getUint16(34, true), bits);
    assert.ok(parts[1].some((b) => b !== 0));
    assert.ok(size < 58 + SR * 2 * (bits / 8) * 20, 'tail terminates');
  }
  assert.throws(() => wavHeader(2 ** 31, SR, 16), RangeError);
});

test('track helpers validate and allocate', () => {
  assert.equal(allocChannel(takes, 0), 1);
  assert.equal(allocChannel(takes, 128), 9);
  assert.equal(allocChannel(Array.from({ length: 16 }, (_, channel) => ({ channel })), 0), -1);
  assert.deepEqual(sanitizeTracks('junk'), []);
  const [t] = sanitizeTracks([{ channel: 1, bank: 0, program: 0, events: [{ t: -1, d: [0x90, 1, 1] }, { t: 1, d: [0xf0, 1, 1] }, { t: 2, d: [0x90, 1, 1] }] }]);
  assert.equal(t.events.length, 1);
  assert.equal(toEngineEvents(takes, SR)[0].frame, 0);
});

test('single, layer and split route keys to the right parts', () => {
  const s = defaultSetup();
  assert.deepEqual(routeKey(s, 40), [{ part: 0, note: 40 }]);
  s.mode = 'layer';
  s.parts[1].octave = -1;
  assert.deepEqual(routeKey(s, 60), [{ part: 0, note: 60 }, { part: 1, note: 48 }]);
  assert.deepEqual(routeKey(s, 5), [{ part: 0, note: 5 }], 'out-of-range transposed note is dropped');
  s.mode = 'split';
  assert.deepEqual(routeKey(s, 59), [{ part: 1, note: 47 }]);
  assert.deepEqual(routeKey(s, 60), [{ part: 0, note: 60 }]);
});

test('live parts get distinct free channels', () => {
  const s = defaultSetup();
  assert.deepEqual(liveChannels([], s), [0, null]);
  s.mode = 'split';
  assert.deepEqual(liveChannels(takes, s), [1, 2]);
  s.parts[1].bank = 128;
  assert.deepEqual(liveChannels(takes, s), [1, 9]);
  assert.equal(drumClash(s), false);
  s.parts[0].bank = 128;
  assert.equal(drumClash(s), true);
  const full = Array.from({ length: 16 }, (_, channel) => ({ channel }));
  assert.equal(liveChannels(full, defaultSetup(), true), null);
  assert.deepEqual(liveChannels(full, { ...defaultSetup(), mode: 'layer' }), [15, 14]);
});

test('stored setup is validated', () => {
  assert.deepEqual(sanitizeSetup('junk'), defaultSetup());
  const s = sanitizeSetup({ mode: 'bogus', split: 999, parts: [{ volume: -5, octave: 2, pedal: false }] });
  assert.equal(s.mode, 'single');
  assert.equal(s.split, 60);
  assert.equal(s.parts[0].volume, 100);
  assert.equal(s.parts[0].octave, 2);
  assert.equal(s.parts[0].pedal, false);
});

test('each track starts from a clean mixer', () => {
  const setup = toEngineEvents([takes[0]], SR).filter((e) => e.setup);
  assert.deepEqual(setup.filter((e) => e.data).map((e) => e.data[1]), [121, 7, 10, 91, 93]);
});

test('voice stealing keeps every note of a new chord', () => {
  const s = synth();
  s.maxVoices = 4;
  s.setPreset(0, 0, 16);
  for (const n of [40, 41, 42, 43]) s.send([0x90, n, 100]);
  run(s, 0.02);
  s.send([0x90, 60, 100]);
  s.send([0x90, 64, 100]);
  const notes = s.voices.map((v) => v.note);
  assert.ok(notes.includes(60) && notes.includes(64), notes.join());
});

test('NRPN leaves bend range alone; mode messages release notes', () => {
  const s = synth();
  for (const [cc, v] of [[101, 0], [100, 0], [99, 1], [98, 8], [6, 24]]) s.send([0xb0, cc, v]);
  assert.equal(s.channels[0].bendRange, 2);
  s.setPreset(0, 0, 16);
  s.send([0x90, 60, 100]);
  s.send([0xb0, 124, 0]);
  run(s, 0.5);
  assert.equal(s.activeVoices, 0);
});

test('bend range survives a replay', () => {
  const rpn = { msb: 127, lsb: 127 };
  const seen = bendRangeMessages(12).map(([, cc, v]) => trackRpn(rpn, cc, v)).filter((x) => x !== null);
  assert.deepEqual(seen, [12]);
  const s = synth();
  for (const d of bendRangeMessages(12)) s.send(d);
  assert.equal(s.channels[0].bendRange, 12);
});

test('presets outside the MIDI range are dropped', () => {
  const copy = Uint8Array.from(file);
  new DataView(copy.buffer).setUint16(Buffer.from(copy).indexOf('phdr') + 8 + 22, 300, true);
  assert.ok(parseSF2(copy.buffer).presets.every((p) => p.bank <= 128));
});

const manifest = parseManifest(JSON.parse(readFileSync(new URL('soundfonts/index.json', root), 'utf8')));

test('manifest rejects unsafe paths', () => {
  assert.equal(manifest.length, 2);
  for (const bad of ['../x.sf2', '/etc/x.sf2', 'https://e.com/x.sf2', 'a/b/c.sf2']) assert.deepEqual(parseManifest([{ file: bad }]), []);
  assert.deepEqual(parseManifest([{ file: 'x.sf2', parts: [{ file: '../p.sf2', size: 1 }] }]), []);
});

test('FluidR3 parts rebuild the original file, and every preset sounds', () => {
  const fluid = manifest.find((e) => e.default);
  const whole = Buffer.concat(fluid.parts.map((p) => {
    const bytes = readFileSync(new URL(`soundfonts/${p.file}`, root));
    assert.equal(bytes.length, p.size, p.file);
    assert.ok(p.size < 50 * 1024 * 1024, 'under GitHub\'s warning size');
    return bytes;
  }));
  assert.equal(createHash('sha256').update(whole).digest('hex'), '74594e8f4250680adf590507a306655a299935343583256f3b722c48a1bc1cb0');
  const font = parseSF2(whole.buffer.slice(whole.byteOffset, whole.byteOffset + whole.length));
  assert.ok(font.presets.length > 128);
  for (let program = 0; program < 128; program++) assert.ok(findPreset(font, 0, program).program === program, `GM program ${program}`);
  const silent = [];
  for (const p of font.presets) {
    const s = new Synth(SR);
    s.setFont(font);
    s.setPreset(0, p.bank, p.program);
    for (const k of p.bank === 128 ? [36, 38, 42] : [48, 60, 72]) s.send([0x90, k, 100]);
    const { L, peak } = run(s, 0.6);
    assert.ok(L.every(Number.isFinite), p.name);
    if (peak < 0.001) silent.push(p.name);
  }
  assert.ok(silent.length <= 3, `silent presets: ${silent.join(', ')}`);
  console.log(`# FluidR3: ${font.presets.length} presets, silent: ${silent.join(', ') || 'none'}`);
});

test('hostile input is rejected without crashing', () => {
  assert.throws(() => parseSF2(new ArrayBuffer(4)), SF2Error);
  assert.throws(() => parseSF2(load().smpl.buffer.slice(0, 100)), SF2Error);
  let seed = 1;
  const rnd = (n) => (seed = (seed * 48271) % 2147483647) % n;
  for (let i = 0; i < 3000; i++) {
    const copy = Uint8Array.from(file);
    // Concentrate damage on the tables at the end of the file.
    for (let k = 0; k < 1 + rnd(6); k++) copy[rnd(2) ? copy.length - 1 - rnd(1500) : rnd(copy.length)] = rnd(256);
    const buffer = rnd(10) ? copy.buffer : copy.buffer.slice(0, rnd(copy.length));
    try {
      const font = parseSF2(buffer);
      const s = new Synth(SR);
      s.setFont(font);
      for (const p of font.presets.slice(0, 8)) {
        s.setPreset(0, p.bank, p.program);
        s.send([0x90, 36 + rnd(40), 100]);
      }
      const { L } = run(s, 0.01);
      assert.ok(L.every(Number.isFinite));
    } catch (err) {
      if (!(err instanceof SF2Error)) throw err;
    }
  }
});

test('every versioned reference matches', () => {
  const dirs = ['.', 'js', 'css', 'docs', 'soundfonts', 'tools', 'tests', '.github/workflows'];
  for (const dir of dirs) {
    for (const name of readdirSync(new URL(`${dir}/`, root))) {
      if (!/\.(js|mjs|py|yml|html|css|md|json|webmanifest)$/.test(name)) continue;
      const text = readFileSync(new URL(`${dir}/${name}`, root), 'utf8');
      for (const m of text.matchAll(/(?:_v|\bv|VERSION = '|"version": ")(\d+\.\d+\.\d+)/g)) assert.equal(m[1], '2.0.0', `${dir}/${name}: ${m[0]}`);
    }
  }
});

const on = (t, n, v = 100) => ({ t, d: [0x90, n, v] });
const off = (t, n) => ({ t, d: [0x80, n, 0] });

test('MIDI export and import round trip', () => {
  const tracks = [
    { name: 'Lead', channel: 0, bank: 0, program: 80, events: [on(0, 60), off(0.5, 60), on(0.5, 64), off(1, 64)] },
    { name: 'Kit', channel: 9, bank: 128, program: 0, events: [on(0.25, 36), off(0.3, 36)] },
  ];
  const song = parseMidi(buildMidi(tracks, 100).buffer);
  assert.equal(song.bpm, 100);
  assert.deepEqual(song.tracks.map((x) => [x.name, x.channel, x.bank, x.program]), [['Lead', 0, 0, 80], ['Kit', 9, 128, 0]]);
  const notes = toNotes(song.tracks[0].events).notes;
  assert.deepEqual(notes.map((n) => n.note), [60, 64]);
  assert.ok(Math.abs(notes[1].on - 0.5) < 0.01 && Math.abs(notes[1].off - 1) < 0.01);
});

test('MIDI import: running status, tempo changes, format 0', () => {
  const track = [0, 0x90, 60, 100, 96, 60, 0, 0, 0xff, 0x51, 3, 0x0f, 0x42, 0x40, 0, 0x90, 62, 100, 96, 62, 0, 0, 0xff, 0x2f, 0];
  const bytes = Uint8Array.from([...Buffer.from('MThd'), 0, 0, 0, 6, 0, 0, 0, 1, 0, 96, ...Buffer.from('MTrk'), 0, 0, 0, track.length, ...track]);
  const notes = toNotes(parseMidi(bytes.buffer).tracks[0].events).notes;
  assert.deepEqual(notes.map((n) => [n.on, n.off]), [[0, 0.5], [0.5, 1.5]]);
});

test('MIDI import survives damaged files', () => {
  const good = buildMidi([{ name: 'a', channel: 0, bank: 0, program: 0, events: [on(0, 60), off(1, 60)] }]);
  let seed = 7;
  const rnd = (n) => (seed = (seed * 48271) % 2147483647) % n;
  for (let i = 0; i < 5000; i++) {
    const copy = Uint8Array.from(good);
    for (let k = 0; k <= rnd(5); k++) copy[rnd(copy.length)] = rnd(256);
    try { parseMidi(copy.buffer.slice(0, rnd(4) ? copy.length : rnd(copy.length))); } catch (err) { assert.match(err.message, /usable MIDI/); }
  }
});

test('quantize snaps starts, keeps lengths, and never overlaps a pitch', () => {
  const q = tidyNotes(quantizeNotes([{ on: 0.13, off: 0.63, note: 60, vel: 90 }, { on: 0.52, off: 0.9, note: 60, vel: 90 }], 0.25));
  assert.deepEqual(q.map((n) => n.on), [0.25, 0.5]);
  assert.equal(q[0].off, 0.5);
  const events = fromNotes(q, [{ t: 0, d: [0xb0, 64, 127] }], 3);
  assert.deepEqual(events.map((e) => e.d[0]), [0xb3 & 0xf0, 0x93, 0x83, 0x93, 0x83]);
});

test('loop folding wraps passes and closes notes at the loop point', () => {
  const folded = foldLoop([on(0.5, 60), off(0.7, 60), on(2.25, 62), off(2.5, 62), on(3.8, 64), off(4.6, 64), on(5, 65)], 2);
  const notes = toNotes(folded).notes.map((n) => [n.note, +n.on.toFixed(3), +n.off.toFixed(3)]);
  assert.deepEqual(notes, [[62, 0.25, 0.5], [60, 0.5, 0.7], [64, 1.8, 1.998]]);
  assert.equal(foldLoop([on(0.5, 60), off(3, 60)], 2, 0, 1).length, 0, 'unfinished notes wait');
  const clipped = clipToLoop([{ t: 0, d: [0xb2, 64, 127] }, on(1, 60), off(5, 60)].map((e) => ({ ...e, d: [e.d[0] | 2, e.d[1], e.d[2]] })), 2);
  assert.ok(clipped.every((e) => e.t < 2));
  assert.equal(clipped.filter((e) => e.t > 1.99).length, 2);
});

test('looping sequencer repeats and accepts overdubs without moving', () => {
  const s = synth();
  const seq = new Sequencer(s);
  const hits = [];
  const send = s.send.bind(s);
  s.send = (d) => { hits.push([seq.frame, d[0], d[1]]); send(d); };
  seq.load([{ frame: 100, data: [0x90, 60, 90] }], 0, 1000);
  const L = new Float32Array(1500), R = new Float32Array(1500);
  seq.render(L, R);
  assert.deepEqual(hits.map((h) => h[0]), [100, 100]);
  seq.update([{ frame: 100, data: [0x90, 60, 90] }, { frame: 700, data: [0x90, 64, 90] }]);
  seq.render(L, R);
  assert.deepEqual(hits.slice(2).map((h) => [h[0], h[2]]), [[700, 64], [100, 60], [700, 64]]);
  assert.ok(seq.pending);
});

test('chords and arpeggio order', () => {
  assert.deepEqual(chordNotes(60, 'min7'), [60, 63, 67, 70]);
  assert.deepEqual(chordNotes(125, 'major'), [125]);
  const held = [{ note: 67, vel: 1 }, { note: 60, vel: 1 }, { note: 64, vel: 1 }];
  const run4 = (mode, span = 1) => Array.from({ length: 6 }, (_, i) => arpNote(held, mode, span, i).note);
  assert.deepEqual(run4('up'), [60, 64, 67, 60, 64, 67]);
  assert.deepEqual(run4('down'), [67, 64, 60, 67, 64, 60]);
  assert.deepEqual(run4('updown'), [60, 64, 67, 64, 60, 64]);
  assert.deepEqual(run4('played', 2), [67, 60, 64, 79, 72, 76]);
  assert.equal(arpNote([], 'up', 1, 0), null);
});

test('the region cache returns the same answer every time', () => {
  const font = load();
  const preset = findPreset(font, 0, 48);
  assert.deepEqual(regionsFor(font, preset, 60, 100), regionsFor(font, preset, 60, 100));
  assert.equal(regionsFor(font, preset, 60, 100)[0], regionsFor(font, preset, 60, 90)[0], 'resolved once');
});

test('the offline shell lists files that exist, and every script', () => {
  const sw = readFileSync(new URL('sw_v2.0.0.js', root), 'utf8');
  const listed = [...sw.match(/const SHELL = \[([^\]]*)\]/)[1].matchAll(/'([^']+)'/g)].map((m) => m[1]);
  for (const file of listed) if (file !== './') readFileSync(new URL(file, root));
  for (const name of readdirSync(new URL('js/', root))) assert.ok(listed.includes(`js/${name}`), name);
});

function chipSynth(chip) {
  const s = new Synth(SR);
  s.setFont(createChipFont(chip));
  s.reverbLevel = 0; s.chorusLevel = 0;
  return s;
}

test('the patch table covers General MIDI', () => {
  assert.equal(PROGRAMS.length, 128);
  assert.equal(new Set(PROGRAMS.map((p) => p[0])).size, 128);
  assert.deepEqual(Object.keys(DRUMS).map(Number), Array.from({ length: 47 }, (_, i) => 35 + i));
  assert.throws(() => createChipFont('__proto__'));
});

for (const chip of Object.keys(CHIPS)) {
  test(`${chip}: every program and drum sounds, stays in range and ends`, () => {
    const bad = [];
    const play = (bank, program, note, seconds) => {
      const s = chipSynth(chip);
      s.setPreset(0, bank, program);
      s.send([0x90, note, 100]);
      const { L, peak } = run(s, seconds);
      if (!(L.every(Number.isFinite) && peak > 0.005 && peak <= 1)) bad.push(`${bank}:${program}:${note} peak ${peak}`);
      s.send([0x80, note, 0]);
      run(s, 2.5);
      if (s.activeVoices) bad.push(`${bank}:${program}:${note} never ends`);
    };
    // Slow attacks (pads, sea shore) need longer than a moment to be heard.
    PROGRAMS.forEach((p, program) => play(0, program, 60, Math.min(0.6, p[2] + 0.1)));
    for (const key of Object.keys(DRUMS)) play(128, 0, Number(key), 0.1);
    assert.deepEqual(bad, []);
  });

  test(`${chip}: A4 is in tune and the pitch wheel bends it`, () => {
    const pitch = (bend) => {
      const s = chipSynth(chip);
      s.setPreset(0, 0, 80);
      s.send([0xe0, 0, bend]);
      s.send([0x90, 69, 100]);
      const { L } = run(s, 1.1);
      let n = 0;
      for (let i = SR * 0.1; i < SR * 1.1; i++) if (L[i - 1] <= 0 && L[i] > 0) n++;
      return n;
    };
    assert.ok(Math.abs(pitch(64) - 440) <= 3, `${pitch(64)} Hz`);
    assert.ok(Math.abs(pitch(127) - 494) <= 4, `${pitch(127)} Hz`);
  });
}

test('chips sound different from each other, and export to WAV', () => {
  const sounds = new Set(Object.keys(CHIPS).map((chip) => {
    const s = chipSynth(chip);
    s.send([0x90, 60, 100]);
    return run(s, 0.1).L.slice(2000, 2040).join();
  }));
  assert.equal(sounds.size, Object.keys(CHIPS).length);
  const tracks = [{ name: 'a', channel: 0, bank: 0, program: 0, muted: false, events: [{ t: 0, d: [0x90, 60, 100] }, { t: 0.3, d: [0x80, 60, 0] }] }];
  const [header, ...blocks] = renderWav(createChipFont('nes'), tracks, { sampleRate: SR });
  assert.equal(header.length, 44);
  assert.ok(blocks.some((b) => b.some((x) => x !== 0)));
});

test('each channel can play its own sound source, and takes keep it', () => {
  const sound = (source) => {
    const s = chipSynth('nes');
    s.setPreset(0, 0, 0, source);
    s.send([0x90, 60, 100]);
    return run(s, 0.1).L.slice(2000, 2040).join();
  };
  assert.equal(sound(null), sound('file:not-loaded.sf2')); // falls back to the main font
  assert.equal(sound(null), sound('chip:__proto__'));
  assert.notEqual(sound(null), sound('chip:opl3'));

  const take = (source) => ({ name: 'a', channel: 0, bank: 0, program: 0, muted: false, source, events: [{ t: 0, d: [0x90, 60, 100] }, { t: 0.2, d: [0x80, 60, 0] }] });
  const wav = (source) => Buffer.concat(renderWav(createChipFont('nes'), [take(source)], { sampleRate: SR, bits: 32 }).slice(1)).toString('base64');
  assert.equal(wav(null), wav(null));
  assert.notEqual(wav(null), wav('chip:sid'));
  assert.equal(sanitizeTracks([take('chip:sid')])[0].source, 'chip:sid');
  assert.equal(sanitizeTracks([take('javascript:1')])[0].source, null);
  assert.equal(sanitizeSetup({ parts: [{ source: 'chip:gb' }, { source: 'chip:nope' }] }).parts[0].source, 'chip:gb');
  assert.equal(sanitizeSetup({ parts: [{}, { source: 'chip:nope' }] }).parts[1].source, null);
});

test('chord names', () => {
  const cases = [[[], ''], [[60], 'C'], [[60, 67], 'C5'], [[60, 64, 67], 'C'], [[64, 67, 72], 'C/E'], [[57, 60, 64], 'Am'], [[60, 64, 67, 69], 'C6'],
    [[57, 60, 64, 67], 'Am7'], [[55, 59, 62, 65], 'G7'], [[60, 64, 70], 'C7'], [[59, 62, 65], 'Bdim'], [[60, 65, 67], 'Csus4'], [[60, 62, 64, 67, 71], 'Cmaj9'], [[60, 61, 62], 'C C♯ D']];
  for (const [notes, name] of cases) assert.equal(detectChord(notes), name, notes.join());
});

test('effects: neutral is bit-exact, every preset stays finite, delay echoes, hostile values are clamped', () => {
  const play = (fx, seconds = 1.6) => { // ping-pong: the left echoes are at 0.4 s and 1.2 s
    const s = chipSynth('opl3');
    s.fx.set(fx);
    s.send([0x90, 60, 127]);
    const { L } = run(s, 0.1);
    s.send([0x80, 60, 0]);
    return { s, L, tail: run(s, seconds).L };
  };
  const dry = play({});
  assert.equal(new Effects(SR).active, false);
  assert.deepEqual(play(FX_PRESETS.Off).L, dry.L);
  for (const [name, fx] of Object.entries(FX_PRESETS)) {
    const { L, tail } = play(fx);
    assert.ok([...L, ...tail].every((x) => Number.isFinite(x) && Math.abs(x) <= 1), name);
    if (name !== 'Off') assert.notDeepEqual(L, dry.L, name);
  }
  const loudness = (a) => a.slice(SR * 0.7).reduce((m, x) => Math.max(m, Math.abs(x)), 0);
  assert.ok(loudness(play({ delay: 0.8, feedback: 0.8, time: 0.4 }).tail) > 10 * loudness(dry.tail) + 0.001);
  const wild = sanitizeFx({ drive: 99, width: -1, feedback: 5, time: NaN, delay: 'x' });
  assert.deepEqual([wild.drive, wild.width, wild.feedback, wild.time, wild.delay], [1, 0, 0.85, 0.375, 0]);
  const tracks = [{ name: 'a', channel: 0, bank: 0, program: 12, muted: false, events: [{ t: 0, d: [0x90, 60, 127] }, { t: 0.05, d: [0x80, 60, 0] }] }];
  const length = (fx) => renderWav(createChipFont('nes'), tracks, { sampleRate: SR, bits: 16, reverb: 0, fx }).reduce((n, b) => n + b.length, 0);
  assert.ok(length({ delay: 1, feedback: 0.6, time: 1.5 }) > length({}) + SR * 4 * 2, 'echoes are not cut off');
});

test('seeking keeps settings and drops earlier notes', () => {
  const events = [{ frame: 0, preset: [0, 0, 5] }, { frame: 0, data: [0xb0, 7, 90] }, { frame: 10, data: [0x90, 60, 90] }, { frame: 50, data: [0x80, 60, 0] }, { frame: 200, data: [0x90, 62, 90] }];
  assert.deepEqual(seekEvents(events, 100), [{ frame: 0, preset: [0, 0, 5] }, { frame: 0, data: [0xb0, 7, 90] }, { frame: 100, data: [0x90, 62, 90] }]);
  assert.equal(seekEvents(events, 0), events);
});

test('chord analysis: inversions, extensions, spelling and degrees', () => {
  const info = (notes) => { const c = analyzeChord(notes); return `${c.label}|${c.info}`; };
  assert.equal(info([60, 64, 67]), 'C|root position');
  assert.equal(info([64, 67, 72]), 'C/E|1st inversion');
  assert.equal(info([67, 72, 76]), 'C/G|2nd inversion');
  assert.equal(info([70, 72, 76]), 'C7/B♭|3rd inversion');
  assert.equal(info([62, 67, 72]), 'Gsus4/D|2nd inversion');
  assert.equal(info([62, 72, 76, 79]), 'Cadd9/D|9th in bass');
  assert.equal(analyzeChord([61, 65, 68], 'sharps').label, 'C♯');
  assert.equal(analyzeChord([61, 65, 68], 'flats').label, 'D♭');
  assert.equal(romanNumeral(9, 'm7', 0), 'vi7');
  assert.equal(romanNumeral(11, 'm7♭5', 0), 'viiø7');
  assert.equal(romanNumeral(7, '7', 0), 'V7');
});

const take = (channel, notes, extra = []) => ({ name: 't', channel, bank: 0, program: 0, muted: false,
  events: [...notes.flatMap(([on, off, n]) => [{ t: on, d: [0x90, n, 90] }, { t: off, d: [0x80, n, 0] }]), ...extra].sort((a, b) => a.t - b.t) });

test('chord track: two per bar, arpeggios, passing notes, pedal and drums', () => {
  const arp = [[0, 0.2, 60], [0.25, 0.45, 64], [0.5, 0.7, 67], [0.75, 0.95, 72]];
  const block = [57, 60, 64].map((n) => [2, 3.9, n]);
  const passing = [[2.4, 2.55, 62]];
  const chords = chordTimeline([take(0, [...arp, ...block, ...passing]), take(9, [[0, 4, 37], [0, 4, 39]])], 120);
  assert.deepEqual(chords.map((c) => [c.bar, c.half, c.label]), [[0, 0, 'C'], [1, 0, 'Am'], [1, 1, 'Am']]);
  assert.equal(chordChart(chords, 2), '| C | Am |');
  const pedal = [{ t: 0, d: [0xb0, 64, 127] }, { t: 1.5, d: [0xb0, 64, 0] }];
  assert.equal(chordTimeline([take(0, [[0.01, 0.1, 55], [0.2, 0.3, 59], [0.4, 0.5, 62]], pedal)], 120)[0].label, 'G');
  assert.deepEqual(chordTimeline([], 120), []);
});

test('scale lock: snaps, builds diatonic chords and spells by key', () => {
  assert.equal(snapNote(61, 0, 'major'), 60);
  assert.equal(snapNote(0, 1, 'major'), 0);
  assert.deepEqual(lockedNotes(62, 'major', 0, 'major'), [62, 65, 69], 'the chord on D in C is minor');
  assert.deepEqual(lockedNotes(71, 'dom7', 0, 'major'), [71, 74, 77, 81]);
  assert.deepEqual(lockedNotes(61, 'off', 0, 'off'), [61]);
  for (let n = 0; n < 128; n++) for (const x of lockedNotes(n, 'maj7', 7, 'blues')) assert.ok(x >= 0 && x <= 127);
  assert.equal(spellingFor(5, 'major'), 'flats');
  assert.equal(spellingFor(2, 'minor'), 'flats');
  assert.equal(spellingFor(7, 'major'), 'sharps');
});

test('insert effects change only their own track', () => {
  const insert = sanitizeInsert({ preset: 'Space echo', division: '1/8', values: { delay: 0.8, feedback: 0.6 } });
  assert.equal(sanitizeInsert({ preset: 'Off', values: {} }), null);
  assert.equal(sanitizeInsert('x'), null);
  const lead = { ...take(0, [[0, 0.1, 72]]), program: 12 };
  const drums = { ...take(9, [[0, 0.1, 36]]), bank: 128 };
  const render = (tracks) => {
    const s = chipSynth('nes');
    const seq = new Sequencer(s);
    seq.load(toEngineEvents(tracks, SR, 120));
    const L = new Float32Array(SR), R = new Float32Array(SR);
    seq.render(L, R);
    return L;
  };
  const dry = render([drums]);
  assert.deepEqual(render([drums, { ...lead, muted: false, fx: null, events: [] }]), dry);
  const wetLead = render([{ ...lead, fx: insert }]), dryLead = render([lead]);
  assert.notDeepEqual(wetLead, dryLead);
  const both = render([drums, { ...lead, fx: insert }]);
  // Mixing is linear below the soft clip, so the drums are whatever is left after the lead.
  const drift = both.reduce((m, x, i) => Math.max(m, Math.abs(x - wetLead[i] - dry[i])), 0);
  assert.ok(drift < 0.05, `drums were affected: ${drift}`);
});

test('slow tempos keep the delay on the beat', () => {
  assert.equal(delaySeconds('1/8', 120), 0.25);
  assert.equal(delaySeconds('1/4', 20), 1.5);
});

test('pedal releases over many spans', () => {
  const events = [];
  for (let i = 0; i < 500; i++) events.push({ t: i, d: [0xb0, 64, 127] }, { t: i + 0.1, d: [0x90, 60, 90] }, { t: i + 0.2, d: [0x80, 60, 0] }, { t: i + 0.5, d: [0xb0, 64, 0] });
  const notes = soundingNotes(events);
  assert.equal(notes.length, 500);
  notes.forEach((n, i) => assert.equal(n.off, i + 0.5));
});

test('every progression parses, is unique and sorts both ways', () => {
  assert.equal(new Set(PROGRESSIONS.map((p) => p.chords.join(' '))).size, PROGRESSIONS.length);
  for (const p of PROGRESSIONS) p.chords.forEach(parseNumeral);
  assert.deepEqual(progressionNames(PROGRESSIONS[0], 0), ['C', 'G', 'Am', 'F']);
  assert.deepEqual(progressionNames(PROGRESSIONS.find((p) => p.minor), 9), ['Am', 'F', 'C', 'G']);
  assert.equal(listProgressions({ leastFirst: true })[0].rank, PROGRESSIONS.length);
  for (const section of ['verse', 'pre', 'chorus', 'bridge', 'form']) assert.ok(listProgressions({ section }).length, section);
  assert.throws(() => parseNumeral('H7'));
});

test('backing and drum tracks are well formed in every style', () => {
  const sound = (events, end) => {
    const open = new Set();
    let last = 0;
    for (const e of events) {
      assert.ok(e.t >= last && e.t <= end + 1e-9 && e.d[1] >= 0 && e.d[1] <= 127);
      last = e.t;
      const id = `${e.d[0] & 15}:${e.d[1]}`;
      if ((e.d[0] & 0xf0) === 0x90) { assert.ok(!open.has(id), `overlap ${id} at ${e.t}`); open.add(id); } else { assert.ok(open.delete(id)); }
    }
    assert.equal(open.size, 0);
  };
  for (const pattern of Object.keys(PATTERNS)) {
    for (const progression of PROGRESSIONS) {
      const { chords, bass } = buildBacking({ progression, key: 11, bpm: 100, pattern, bars: progression.chords.length });
      sound(chords, progression.chords.length * 2.4);
      sound(bass, progression.chords.length * 2.4);
    }
  }
  for (const [id, style] of Object.entries(GROOVES)) {
    for (const bar of style.bars) for (const row of Object.values(bar)) assert.ok([12, 16].includes(row.length) && /^[.oxX]+$/.test(row), id);
    sound(buildDrums(id, style.bpm, 4), 4 * 240 / style.bpm);
  }
});

test('2.0.0: a bass note moving to the fifth is still one chord in the chart', () => {
  const chords = [{ bar: 0, root: 0, suffix: '', label: 'C' }, { bar: 0, root: 0, suffix: '', label: 'C/G' }, { bar: 0, root: 7, suffix: '', label: 'G' }, { bar: 1, root: 7, suffix: '', label: 'G/D' }];
  assert.deepEqual(barChords(chords, 0), ['C', 'G']);
  assert.equal(chordChart(chords, 2), '| C G | G/D |');
});
