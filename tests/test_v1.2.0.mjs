// test_v1.2.0.mjs - run: node --test tests/test_v1.2.0.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { parseSF2, SF2Error, regionsFor, findPreset } from '../js/sf2_v1.2.0.js';
import { Synth, Sequencer } from '../js/synth_v1.2.0.js';
import { allocChannel, buildMidi, sanitizeTracks, toEngineEvents, wavHeader } from '../js/song_v1.2.0.js';
import { createHash } from 'node:crypto';
import { parseManifest } from '../js/download_v1.2.0.js';
import { renderWav } from '../js/render_v1.2.0.js';
import { defaultSetup, routeKey, drumClash, liveChannels, sanitizeSetup, bendRangeMessages, trackRpn } from '../js/parts_v1.2.0.js';

const root = new URL('../', import.meta.url);
const file = readFileSync(new URL('soundfonts/emu_demo_v1.2.0.sf2', root));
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
  const dirs = ['.', 'js', 'css', 'docs', 'soundfonts', 'tools', 'tests'];
  for (const dir of dirs) {
    for (const name of readdirSync(new URL(`${dir}/`, root))) {
      if (!/\.(js|mjs|html|css|md|json)$/.test(name)) continue;
      const text = readFileSync(new URL(`${dir}/${name}`, root), 'utf8');
      for (const m of text.matchAll(/(?:_v|\bv|VERSION = '|"version": ")(\d+\.\d+\.\d+)/g)) assert.equal(m[1], '1.2.0', `${dir}/${name}: ${m[0]}`);
    }
  }
});
