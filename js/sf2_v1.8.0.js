// sf2_v1.8.0.js - SoundFont 2.04 parser (no dependencies).
// Input is untrusted: every chunk size and table index is bounds-checked, and
// sample data is kept as a view over the input buffer (no float copy).

export const GEN = Object.freeze({
  startOfs: 0, endOfs: 1, loopStartOfs: 2, loopEndOfs: 3, startCoarse: 4,
  modLfoToPitch: 5, vibLfoToPitch: 6, modEnvToPitch: 7, filterFc: 8, filterQ: 9,
  modLfoToFc: 10, modEnvToFc: 11, endCoarse: 12, modLfoToVol: 13,
  chorusSend: 15, reverbSend: 16, pan: 17,
  modLfoDelay: 21, modLfoFreq: 22, vibLfoDelay: 23, vibLfoFreq: 24,
  modDelay: 25, modAttack: 26, modHold: 27, modDecay: 28, modSustain: 29, modRelease: 30,
  keyToModHold: 31, keyToModDecay: 32,
  volDelay: 33, volAttack: 34, volHold: 35, volDecay: 36, volSustain: 37, volRelease: 38,
  keyToVolHold: 39, keyToVolDecay: 40,
  instrument: 41, keyRange: 43, velRange: 44, loopStartCoarse: 45, keynum: 46, velocity: 47,
  attenuation: 48, loopEndCoarse: 50, coarseTune: 51, fineTune: 52, sampleID: 53,
  sampleModes: 54, scaleTuning: 56, exclusiveClass: 57, rootKey: 58,
});
export const GEN_COUNT = 61;
const MAX_KEY_REGIONS = 1024; // bounds the cache for crafted fonts

const DEFAULTS = new Int32Array(GEN_COUNT);
DEFAULTS[GEN.filterFc] = 13500;
for (const g of [21, 23, 25, 26, 27, 28, 30, 33, 34, 35, 36, 38]) DEFAULTS[g] = -12000;
DEFAULTS[GEN.keynum] = -1;
DEFAULTS[GEN.velocity] = -1;
DEFAULTS[GEN.scaleTuning] = 100;
DEFAULTS[GEN.rootKey] = -1;

// Generators that may not appear (are ignored) at preset level.
const INST_ONLY = new Set([0, 1, 2, 3, 4, 12, 45, 46, 47, 50, 54, 57, 58]);

const REC = { phdr: 38, pbag: 4, pmod: 10, pgen: 4, inst: 22, ibag: 4, imod: 10, igen: 4, shdr: 46 };

export class SF2Error extends Error {
  constructor(message) { super(message); this.name = 'SF2Error'; }
}

const fourCC = (dv, o) => String.fromCharCode(dv.getUint8(o), dv.getUint8(o + 1), dv.getUint8(o + 2), dv.getUint8(o + 3));

function readName(dv, o, max) {
  let s = '';
  for (let i = 0; i < max; i++) {
    const c = dv.getUint8(o + i);
    if (c === 0) break;
    s += c >= 32 ? String.fromCharCode(c) : ' ';
  }
  return s.trim();
}

/** Walk RIFF sub-chunks inside [start, end). */
function* chunks(dv, start, end) {
  let o = start;
  while (o + 8 <= end) {
    const id = fourCC(dv, o);
    const size = dv.getUint32(o + 4, true);
    const data = o + 8;
    if (size > end - data) throw new SF2Error(`Truncated or corrupt "${id}" chunk`);
    yield { id, data, size };
    o = data + size + (size & 1); // chunks are word aligned
  }
}

export function parseSF2(buffer) {
  if (!(buffer instanceof ArrayBuffer) || buffer.byteLength < 12) throw new SF2Error('Not a SoundFont file');
  const dv = new DataView(buffer);
  if (fourCC(dv, 0) !== 'RIFF' || fourCC(dv, 8) !== 'sfbk') throw new SF2Error('Not an SF2 file (missing RIFF/sfbk header)');
  const riffSize = dv.getUint32(4, true);
  if (riffSize > buffer.byteLength - 8) throw new SF2Error('File is truncated');
  const riffEnd = 8 + riffSize;

  let name = 'Untitled SoundFont';
  let version = 2;
  let smpl = null;
  const pdta = {};
  for (const list of chunks(dv, 12, riffEnd)) {
    if (list.id !== 'LIST' || list.size < 4) continue;
    const type = fourCC(dv, list.data);
    for (const c of chunks(dv, list.data + 4, list.data + list.size)) {
      if (type === 'INFO') {
        if (c.id === 'INAM') name = readName(dv, c.data, Math.min(c.size, 256)) || name;
        else if (c.id === 'ifil' && c.size >= 4) version = dv.getUint16(c.data, true);
      } else if (type === 'sdta' && c.id === 'smpl') {
        const len = c.size >> 1;
        smpl = (c.data & 1) ? new Int16Array(buffer.slice(c.data, c.data + len * 2)) : new Int16Array(buffer, c.data, len);
      } else if (type === 'pdta' && Object.hasOwn(REC, c.id)) {
        if (c.size % REC[c.id] !== 0) throw new SF2Error(`Bad "${c.id}" table size`);
        pdta[c.id] = { o: c.data, n: c.size / REC[c.id] };
      }
    }
  }
  if (version >= 3) throw new SF2Error('SF3 (compressed) SoundFonts are not supported; convert to .sf2');
  if (!smpl || smpl.length === 0) throw new SF2Error('SoundFont has no sample data');
  for (const id of Object.keys(REC)) {
    if (!pdta[id] || pdta[id].n < 1) throw new SF2Error(`Missing "${id}" table`);
  }

  const u16 = (o) => dv.getUint16(o, true);
  const s16 = (o) => dv.getInt16(o, true);
  const u32 = (o) => dv.getUint32(o, true);

  // Samples (last record is the terminator).
  const samples = [];
  for (let i = 0; i < pdta.shdr.n - 1; i++) {
    const o = pdta.shdr.o + i * 46;
    const type = u16(o + 44);
    if (type & 0x10) throw new SF2Error('Compressed (SF3/Vorbis) samples are not supported');
    const start = u32(o + 20);
    const end = u32(o + 24);
    samples.push({
      name: readName(dv, o, 20),
      start, end,
      loopStart: u32(o + 28), loopEnd: u32(o + 32),
      rate: u32(o + 36) || 44100,
      pitch: dv.getUint8(o + 40), correction: dv.getInt8(o + 41),
      valid: !(type & 0x8000) && end > start && end <= smpl.length, // ROM samples are unavailable
    });
  }

  const readGens = (table, from, to) => {
    const list = [];
    for (let i = from; i < to; i++) {
      const o = table.o + i * 4;
      list.push({ op: u16(o), amount: s16(o + 2), lo: dv.getUint8(o + 2), hi: dv.getUint8(o + 3), uamount: u16(o + 2) });
    }
    return list;
  };
  const readMods = (table, from, to) => {
    const list = [];
    for (let i = from; i < to; i++) {
      const o = table.o + i * 10;
      list.push({ src: u16(o), dest: u16(o + 2), amount: s16(o + 4), amtSrc: u16(o + 6), trans: u16(o + 8) });
    }
    return list;
  };

  /** Turn header records into zone lists. `terminal` is the generator that makes a zone non-global. */
  function readZones(hdr, hdrSize, bagOff, bag, gen, mod, i, terminal) {
    const first = u16(hdr.o + i * hdrSize + bagOff);
    const next = u16(hdr.o + (i + 1) * hdrSize + bagOff);
    if (next < first || next >= bag.n) throw new SF2Error('Corrupt zone index');
    let global = null;
    const zones = [];
    for (let z = first; z < next; z++) {
      const g0 = u16(bag.o + z * 4), m0 = u16(bag.o + z * 4 + 2);
      const g1 = u16(bag.o + (z + 1) * 4), m1 = u16(bag.o + (z + 1) * 4 + 2);
      if (g1 < g0 || g1 > gen.n || m1 < m0 || m1 > mod.n) throw new SF2Error('Corrupt generator/modulator index');
      const zone = { gens: new Map(), mods: readMods(mod, m0, m1), keyLo: 0, keyHi: 127, velLo: 0, velHi: 127, target: -1 };
      for (const g of readGens(gen, g0, g1)) {
        if (g.op === GEN.keyRange) { zone.keyLo = g.lo; zone.keyHi = g.hi; }
        else if (g.op === GEN.velRange) { zone.velLo = g.lo; zone.velHi = g.hi; }
        else if (g.op === terminal) { zone.target = g.uamount; break; }
        else if (g.op < GEN_COUNT) zone.gens.set(g.op, g.amount);
      }
      if (zone.target >= 0) zones.push(zone);
      else if (z === first) global = zone;
    }
    return { global, zones };
  }

  const instruments = [];
  for (let i = 0; i < pdta.inst.n - 1; i++) {
    instruments.push(readZones(pdta.inst, 22, 20, pdta.ibag, pdta.igen, pdta.imod, i, GEN.sampleID));
  }

  const presets = [];
  for (let i = 0; i < pdta.phdr.n - 1; i++) {
    const o = pdta.phdr.o + i * 38;
    const z = readZones(pdta.phdr, 38, 24, pdta.pbag, pdta.pgen, pdta.pmod, i, GEN.instrument);
    presets.push({ name: readName(dv, o, 20), program: u16(o + 20), bank: u16(o + 22), global: z.global, zones: z.zones });
  }
  // FIX: drop presets outside the MIDI range; tracks using them were lost on reload.
  const usable = presets.filter((p) => p.bank <= 128 && p.program <= 127);
  if (usable.length === 0) throw new SF2Error('SoundFont has no presets');
  usable.sort((a, b) => a.bank - b.bank || a.program - b.program);

  return { name, smpl, samples, instruments, presets: usable };
}

/** Exact bank/program, then GM-style fallbacks. */
export function findPreset(font, bank, program) {
  const p = font.presets;
  return p.find((x) => x.bank === bank && x.program === program)
    || (bank === 128 ? p.find((x) => x.bank === 128) : p.find((x) => x.bank === 0 && x.program === program))
    || p[0];
}

/**
 * Regions for one key, built on first use and cached on the preset.
 * Instrument generators are absolute; preset generators are offsets added on top.
 */
function keyRegions(font, preset, key) {
  const cache = (preset.cache ??= { keys: new Array(128), pairs: new Map() });
  if (cache.keys[key]) return cache.keys[key];
  const out = [];
  const pg = preset.global;
  for (let p = 0; p < preset.zones.length && out.length < MAX_KEY_REGIONS; p++) {
    const pz = preset.zones[p];
    if (key < pz.keyLo || key > pz.keyHi) continue;
    const inst = font.instruments[pz.target];
    if (!inst) continue;
    const ig = inst.global;
    for (let i = 0; i < inst.zones.length && out.length < MAX_KEY_REGIONS; i++) {
      const iz = inst.zones[i];
      if (key < iz.keyLo || key > iz.keyHi) continue;
      const sample = font.samples[iz.target];
      if (!sample || !sample.valid) continue;
      const velLo = Math.max(pz.velLo, iz.velLo), velHi = Math.min(pz.velHi, iz.velHi);
      if (velLo > velHi) continue;
      const id = p * 65536 + i; // keys share one resolved region per zone pair
      let region = cache.pairs.get(id);
      if (!region) {
        const gens = Int32Array.from(DEFAULTS);
        if (ig) for (const [op, v] of ig.gens) gens[op] = v;
        for (const [op, v] of iz.gens) gens[op] = v;
        const add = new Map(pg ? pg.gens : []);
        for (const [op, v] of pz.gens) add.set(op, v);
        for (const [op, v] of add) if (!INST_ONLY.has(op)) gens[op] += v;
        region = {
          sample, gens, velLo, velHi,
          instMods: mergeMods(ig ? ig.mods : [], iz.mods),
          presetMods: mergeMods(pg ? pg.mods : [], pz.mods),
        };
        cache.pairs.set(id, region);
      }
      out.push(region);
    }
  }
  return (cache.keys[key] = out);
}

/** Sample regions that sound for (key, velocity). The result is shared: read only. */
export function regionsFor(font, preset, key, vel) {
  return keyRegions(font, preset, key & 127).filter((r) => vel >= r.velLo && vel <= r.velHi);
}

export const sameMod = (a, b) => a.src === b.src && a.dest === b.dest && a.amtSrc === b.amtSrc && a.trans === b.trans;

/** Local modulators replace identical global ones. */
function mergeMods(global, local) {
  if (!global.length) return local;
  return global.filter((g) => !local.some((l) => sameMod(g, l))).concat(local);
}
