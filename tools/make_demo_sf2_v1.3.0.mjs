// make_demo_sf2_v1.3.0.mjs - generates the bundled demo SoundFont from pure maths
// (original content, no third-party samples). Run: node tools/make_demo_sf2_v1.3.0.mjs
import { writeFileSync } from 'node:fs';

const SR = 44100;
const PERIOD = 100;            // 441 Hz single cycle
const ROOT = 69;               // A4
const CORRECTION = -4;         // 441 Hz -> 440 Hz
const PAD = 46;                // zero samples required after each sample

let seed = 0x2545f491;
const rand = () => { seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5; return (seed >>> 0) / 2 ** 31 - 1; };
const wave = (harmonics) => Float64Array.from({ length: PERIOD * 4 }, (_, i) =>
  harmonics.reduce((s, a, h) => s + a * Math.sin((2 * Math.PI * (h + 1) * i) / PERIOD), 0));
const drum = (seconds, fn) => Float64Array.from({ length: Math.round(SR * seconds) }, (_, i) => fn(i / SR));
let phase = 0;
let prev = 0;
const hiss = () => { const x = rand(); const y = (x - prev) / 2; prev = x; return y; };

const series = (n, f) => Array.from({ length: n }, (_, i) => f(i + 1));
const SAMPLES = [
  ['ep', wave([1, 0.45, 0.12, 0.2, 0.03, 0.05])],
  ['saw', wave(series(24, (h) => 1 / h))],
  ['square', wave(series(23, (h) => (h % 2 ? 1 / h : 0)))],
  ['organ', wave([1, 0.8, 0.6, 0.5, 0, 0.3, 0, 0.25])],
  ['bass', wave([1, 0.6, 0.35, 0.2, 0.1])],
  ['kick', drum(0.45, (t) => { phase += (2 * Math.PI * (45 + 110 * Math.exp(-t * 30))) / SR; return Math.sin(phase) * Math.exp(-t * 9); })],
  ['snare', drum(0.35, (t) => (rand() * 0.7 + Math.sin(2 * Math.PI * 185 * t) * 0.5) * Math.exp(-t * 16))],
  ['hat', drum(0.8, (t) => hiss() * Math.exp(-t * 4))],
];

// Generator numbers
const G = { pan: 17, reverb: 16, chorus: 15, fc: 8, q: 9, modEnvToFc: 11, modDecay: 28, modSustain: 29, attack: 34, decay: 36, sustain: 37, release: 38, instrument: 41, keyRange: 43, attenuation: 48, fineTune: 52, sampleID: 53, modes: 54, exclusive: 57, root: 58 };
const tc = (s) => Math.round(1200 * Math.log2(s));
const range = (lo, hi) => lo | (hi << 8);
const loop = (s, gens) => [...gens, [G.modes, 1], [G.sampleID, s]];

const INSTRUMENTS = [
  ['Soft EP', [loop(0, [[G.attack, tc(0.002)], [G.decay, tc(6)], [G.sustain, 960], [G.release, tc(0.5)], [G.fc, 9500]])]],
  ['Saw Strings', [-1, 1].map((side) => loop(1, [[G.pan, side * 300], [G.fineTune, side * 7], [G.attack, tc(0.25)], [G.release, tc(0.8)], [G.fc, 9000], [G.chorus, 300], [G.attenuation, 100]]))],
  ['Square Lead', [loop(2, [[G.release, tc(0.12)], [G.fc, 8500], [G.q, 60], [G.attenuation, 120]])]],
  ['Drawbar Organ', [loop(3, [[G.release, tc(0.05)], [G.chorus, 250]])]],
  ['Pluck Bass', [loop(4, [[G.decay, tc(3)], [G.sustain, 400], [G.release, tc(0.1)], [G.fc, 6000], [G.modEnvToFc, 4000], [G.modDecay, tc(0.4)], [G.modSustain, 1000]])]],
  ['Kit', [
    [[G.keyRange, range(35, 36)], 5, 36, 0],
    [[G.keyRange, range(38, 40)], 6, 38, 0],
    [[G.keyRange, range(42, 42)], 7, 42, 1, 0.09],
    [[G.keyRange, range(44, 44)], 7, 44, 1, 0.12],
    [[G.keyRange, range(46, 46)], 7, 46, 1, 0.7],
  ].map(([keys, s, root, cls, choke]) => [keys, [G.root, root], [G.exclusive, cls], [G.release, tc(choke ?? 0.6)], [G.sampleID, s]])],
];
const PRESETS = [['Soft EP', 0, 4, 0], ['Saw Strings', 0, 48, 1], ['Square Lead', 0, 80, 2], ['Drawbar Organ', 0, 16, 3], ['Pluck Bass', 0, 33, 4], ['Demo Kit', 128, 0, 5]];

// ---- RIFF writing ----------------------------------------------------------
const bytes = (n, fill) => { const b = Buffer.alloc(n); fill(b); return b; };
const name20 = (s) => bytes(20, (b) => b.write(s.slice(0, 19), 'latin1'));
const chunk = (id, body) => Buffer.concat([Buffer.from(id), bytes(4, (b) => b.writeUInt32LE(body.length)), body, Buffer.alloc(body.length & 1)]);
const list = (type, parts) => chunk('LIST', Buffer.concat([Buffer.from(type), ...parts]));
const gen = (op, v) => bytes(4, (b) => { b.writeUInt16LE(op, 0); b.writeUInt16LE(v & 0xffff, 2); });
const bag = (g) => bytes(4, (b) => b.writeUInt16LE(g, 0));

const pcm = [];
const shdr = [];
let offset = 0;
SAMPLES.forEach(([name, data], i) => {
  const peak = data.reduce((m, x) => Math.max(m, Math.abs(x)), 0);
  const looped = i < 5;
  // Loops carry 4 periods; loop the middle two so interpolation has valid neighbours.
  pcm.push(bytes((data.length + PAD) * 2, (b) => data.forEach((x, k) => b.writeInt16LE(Math.round((x / peak) * 26000), k * 2))));
  shdr.push(bytes(46, (b) => {
    name20(name).copy(b);
    b.writeUInt32LE(offset, 20); b.writeUInt32LE(offset + data.length, 24);
    b.writeUInt32LE(offset + (looped ? PERIOD : 0), 28); b.writeUInt32LE(offset + (looped ? PERIOD * 3 : data.length), 32);
    b.writeUInt32LE(SR, 36); b.writeUInt8(looped ? ROOT : 60, 40); b.writeInt8(looped ? CORRECTION : 0, 41);
    b.writeUInt16LE(1, 44);
  }));
  offset += data.length + PAD;
});
shdr.push(bytes(46, (b) => b.write('EOS')));

const inst = [], ibag = [], igen = [];
let zones = 0, gens = 0;
for (const [name, zoneList] of INSTRUMENTS) {
  inst.push(Buffer.concat([name20(name), bytes(2, (b) => b.writeUInt16LE(zones))]));
  for (const zone of zoneList) {
    ibag.push(bag(gens));
    for (const [op, v] of zone) igen.push(gen(op, v));
    gens += zone.length;
    zones++;
  }
}
inst.push(Buffer.concat([name20('EOI'), bytes(2, (b) => b.writeUInt16LE(zones))]));
ibag.push(bag(gens));
igen.push(gen(0, 0));

const phdr = [], pbag = [], pgen = [];
PRESETS.forEach(([name, bank, program, instrument], i) => {
  phdr.push(bytes(38, (b) => { name20(name).copy(b); b.writeUInt16LE(program, 20); b.writeUInt16LE(bank, 22); b.writeUInt16LE(i, 24); }));
  pbag.push(bag(i));
  pgen.push(gen(G.instrument, instrument));
});
phdr.push(bytes(38, (b) => { b.write('EOP'); b.writeUInt16LE(PRESETS.length, 24); }));
pbag.push(bag(PRESETS.length));
pgen.push(gen(0, 0));

const zstr = (s) => Buffer.from(s + (s.length % 2 ? '\0' : '\0\0'), 'latin1');
const body = Buffer.concat([
  Buffer.from('sfbk'),
  list('INFO', [chunk('ifil', bytes(4, (b) => { b.writeUInt16LE(2, 0); b.writeUInt16LE(4, 2); })), chunk('isng', zstr('EMU8000')), chunk('INAM', zstr('EMU Demo'))]),
  list('sdta', [chunk('smpl', Buffer.concat(pcm))]),
  list('pdta', [
    chunk('phdr', Buffer.concat(phdr)), chunk('pbag', Buffer.concat(pbag)), chunk('pmod', Buffer.alloc(10)), chunk('pgen', Buffer.concat(pgen)),
    chunk('inst', Buffer.concat(inst)), chunk('ibag', Buffer.concat(ibag)), chunk('imod', Buffer.alloc(10)), chunk('igen', Buffer.concat(igen)),
    chunk('shdr', Buffer.concat(shdr)),
  ]),
]);
const out = chunk('RIFF', body);
writeFileSync(new URL('../soundfonts/emu_demo_v1.3.0.sf2', import.meta.url), out);
console.log(`wrote emu_demo_v1.3.0.sf2 (${out.length} bytes)`);
