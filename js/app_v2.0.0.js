// app_v2.0.0.js - controller: audio engine, SoundFont loading, input routing
// (Web MIDI / computer keys / touch), recording, export and UI wiring.
import { CHIPS, CHIP_GROUPS, createChipFont } from './chips_v2.0.0.js';
import { analyzeChord, chordTimeline, barChords, chordChart, romanNumeral, pitchNames, soundingNotes } from './chord_v2.0.0.js';
import { SCALE_NAMES, inScale, lockedNotes, spellingFor } from './scale_v2.0.0.js';
import { FX_LIMITS, FX_PRESETS, DELAY_DIVISIONS, sanitizeFx, sanitizeInsert, insertParams, delaySeconds } from './fx_v2.0.0.js';
import { parseSF2, findPreset } from './sf2_v2.0.0.js';
import { SECTIONS, PATTERNS, DRUMS, listProgressions, progressionNames, PROGRESSIONS, buildBacking, buildDrums } from './backing_v2.0.0.js';
import { allocChannel, toEngineEvents, seekEvents, trackDuration, sanitizeTracks, buildMidi, MAX_EVENTS, MAX_SECONDS, MAX_TRACKS } from './song_v2.0.0.js';
import { defaultSetup, sanitizeSetup, activeParts, routeKey, drumClash, liveChannels, PART_CC, bendRangeMessages, trackRpn } from './parts_v2.0.0.js';
import { Piano, noteName } from './keyboard_v2.0.0.js';
import { fetchBlob, fetchParts, parseManifest, MAX_FONT_BYTES } from './download_v2.0.0.js';
import { dbGet, dbSet, dbDelete } from './store_v2.0.0.js';
import { parseMidi, MAX_MIDI_BYTES } from './midi_v2.0.0.js';
import { foldLoop, clipToLoop } from './edit_v2.0.0.js';
import { CHORD_NAMES, ARPS, RATES, chordNotes, arpNote } from './arp_v2.0.0.js';
import { RollEditor } from './editor_v2.0.0.js';
import { PresetBrowser, drawRoll, toast, el, button, familyOf, presetCode } from './views_v2.0.0.js';

const VERSION = '2.0.0';
const MANIFEST_TIMEOUT_MS = 30000;
const TRACKS_KEY = 'web-emu-sf2-midi:tracks';
const SETUP_KEY = 'web-emu-sf2-midi:setup';
const FONTS_KEY = 'web-emu-sf2-midi:fontkeys'; // SoundFonts kept for parts and takes
const PREF_IDS = ['gain', 'reverb', 'velocity', 'curve', 'rate', 'bits', 'bpm'];
const PREF_TOGGLES = ['metronome', 'countIn'];
const pressed = (id) => $(id).getAttribute('aria-pressed') === 'true';
const $ = (id) => document.getElementById(id);

const state = {
  ctx: null, node: null, ready: null,
  hasFont: false, fontBlob: null, chip: null, presets: [],
  mainKey: null, mainName: '', // the Setup choice
  setup: defaultSetup(), channels: [0, null],
  tracks: [], takes: null, playing: false, startAt: 0, latency: 0, songLength: 1,
  octave: 3, sustain: false, learning: false, editingPart: 0,
  loadId: 0, abort: null, rendering: false,
  transport: 0, pedalled: [], bendRange: null,
  loop: 0, loopDirty: false, // loop length in seconds while a loop is running
  cursor: 0, // where Play starts, set by tapping a track
  playNotes: [], noteAt: 0, sounding: [], lastT: 0, // chord display during playback
  restoreFailed: false,
  hosted: [], wanted: [{ bank: 0, program: 0 }, { bank: 0, program: 0 }],
};
const rpn = { msb: 127, lsb: 127 };
// Latest performance controllers (wheel, mod, pressure...), replayed onto new channels.
const controllers = new Map();
const recording = () => state.takes !== null;

// ---- Messages ---------------------------------------------------------------
/** `quiet` updates the live region without a popup. */
function status(message, { error = false, quiet = false, ...action } = {}) {
  $('status').textContent = message;
  if (!quiet) toast($('toast'), message, { error, ...action });
}
const fail = (err) => status(err?.message || String(err), { error: true });

// ---- Audio engine -----------------------------------------------------------
function initAudio() {
  state.ready ??= (async () => {
    if (!window.AudioWorkletNode) throw new Error('This browser has no AudioWorklet (HTTPS or localhost is required)');
    const ctx = new AudioContext({ latencyHint: 'interactive' });
    // FIX: close the context if the engine fails to load, so retries do not leak them.
    await ctx.audioWorklet.addModule(new URL('./worklet_v2.0.0.js', import.meta.url))
      .catch((err) => { ctx.close(); throw err; });
    const node = new AudioWorkletNode(ctx, 'sf2-synth', { numberOfInputs: 0, outputChannelCount: [2] });
    node.connect(ctx.destination);
    node.port.onmessage = ({ data }) => {
      if (data.type === 'meter') drawMeter(data);
      else if (data.type === 'ended' && data.id === state.transport && state.playing && !recording()) stopTransport();
      else if (data.type === 'error') fail(data);
    };
    node.onprocessorerror = () => fail('The audio engine crashed. Reload the page.');
    ctx.onstatechange = () => { $('enable').hidden = ctx.state === 'running'; };
    state.ctx = ctx;
    state.node = node;
    $('enable').hidden = ctx.state === 'running';
    sendConfig();
  })().catch((err) => { state.ready = null; fail(err); throw err; });
  return state.ready;
}

const post = (msg, transfer) => state.node?.port.postMessage(msg, transfer ?? []);
const resume = () => { if (state.ctx && state.ctx.state !== 'running') state.ctx.resume().catch(() => {}); };
const startAudio = () => initAudio().then(resume).catch(() => {});
const sendConfig = () => post({ type: 'config', gain: Number($('gain').value), reverb: Number($('reverb').value), fx: fxSettings() });

// ---- Master effects ---------------------------------------------------------
const FX_KEY = 'web-emu-sf2-midi:fx';
const masterFx = { values: sanitizeFx(null), division: '1/8.', preset: 'Off' };
const fxSettings = () => sanitizeFx({ ...masterFx.values, time: delaySeconds(masterFx.division, bpm()) });

/** 'master', 'part0', 'part1' or 'track<n>': what the sliders are editing. */
function targetSettings() {
  const id = $('fxTarget').value;
  if (id.startsWith('part')) return state.setup.parts[Number(id.slice(4))].fx;
  if (id.startsWith('track')) return state.tracks[Number(id.slice(5))]?.fx;
  return masterFx;
}

function showTarget() {
  const settings = targetSettings();
  const values = sanitizeFx(settings?.values);
  for (const key of Object.keys(FX_LIMITS)) {
    const input = $(`fx-${key}`);
    input.value = values[key];
    fxReadout(input);
  }
  $('fxDivision').value = settings?.division ?? '1/8.';
  $('fxPreset').value = settings ? settings.preset : 'Off';
}

let targetTracks = []; // the tracks behind the current 'track<n>' options

/** List the targets that exist now; keeps the selection when it still does. */
function refreshTargets() {
  const select = $('fxTarget');
  if (!select.options.length && !$('fxDivision').options.length) return; // not wired yet
  // FIX 1.8.1: after a delete, "Track 2" meant another take and was edited silently.
  const picked = select.value.startsWith('track') ? targetTracks[Number(select.value.slice(5))] : null;
  const wanted = picked ? `track${state.tracks.indexOf(picked)}` : select.value;
  targetTracks = [...state.tracks];
  const dual = state.setup.mode !== 'single';
  const options = [new Option('Master (everything)', 'master'), new Option(dual ? 'Upper part' : 'Keyboard part', 'part0')];
  if (dual) options.push(new Option('Lower part', 'part1'));
  state.tracks.forEach((t, i) => options.push(new Option(`Track ${i + 1}: ${t.name}`, `track${i}`)));
  select.replaceChildren(...options);
  select.value = options.some((o) => o.value === wanted) ? wanted : 'master';
  showTarget();
}

function fxReadout(input) {
  const v = Number(input.value), db = /bass|mid|treble/.test(input.id);
  input.nextElementSibling.textContent = db ? `${v > 0 ? '+' : ''}${v}dB` : `${Math.round(v * 100)}%`;
}

/** Store the sliders into the current target and make them audible. */
function saveFx() {
  const settings = {
    values: Object.fromEntries(Object.keys(FX_LIMITS).map((k) => [k, Number($(`fx-${k}`).value)])),
    division: $('fxDivision').value, preset: $('fxPreset').value,
  };
  const id = $('fxTarget').value;
  if (id === 'master') {
    Object.assign(masterFx, settings);
    save(FX_KEY, masterFx);
    sendConfig();
    return;
  }
  const insert = sanitizeInsert(settings);
  const params = insertParams(insert, bpm());
  if (id.startsWith('part')) {
    const i = Number(id.slice(4));
    state.setup.parts[i].fx = insert;
    savePrefs();
    if (!state.hasFont) return;
    const channel = state.channels[i];
    post({ type: 'fx', channel, fx: params });
    for (const take of state.takes ?? []) if (take.channel === channel) take.fx = insert;
    return;
  }
  const track = state.tracks[Number(id.slice(5))];
  if (!track) return;
  // Drum tracks share channel 10, so they share one set of effects.
  for (const other of state.tracks) if (other === track || (track.channel === 9 && other.channel === 9)) other.fx = insert;
  storeTracksSoon(); // FIX 1.8.1: dragging a slider rewrote every take on each step
  if (state.playing) post({ type: 'fx', channel: track.channel, fx: params });
}

function wireFx() {
  for (const name of Object.keys(FX_PRESETS)) $('fxPreset').add(new Option(name, name));
  for (const name of Object.keys(DELAY_DIVISIONS)) $('fxDivision').add(new Option(name, name));
  const stored = load(FX_KEY);
  if (stored) {
    masterFx.values = sanitizeFx(stored.values);
    if (Object.hasOwn(DELAY_DIVISIONS, stored.division)) masterFx.division = stored.division;
    masterFx.preset = Object.hasOwn(FX_PRESETS, stored.preset) ? stored.preset : '';
  }
  refreshTargets();
  $('fxTarget').addEventListener('change', showTarget);
  $('tab-fx').addEventListener('click', refreshTargets);
  $('fxPreset').addEventListener('change', (e) => {
    const preset = FX_PRESETS[e.target.value];
    if (preset) {
      const values = sanitizeFx(preset);
      for (const key of Object.keys(FX_LIMITS)) { $(`fx-${key}`).value = values[key]; fxReadout($(`fx-${key}`)); }
    }
    saveFx();
  });
  for (const key of Object.keys(FX_LIMITS)) {
    $(`fx-${key}`).addEventListener('input', (e) => { fxReadout(e.target); $('fxPreset').value = ''; saveFx(); });
  }
  $('fxDivision').addEventListener('change', saveFx);
}

// ---- Chord display ----------------------------------------------------------
const latched = new Map(); // 'channel:note' -> {channel, note} the sustain pedal still holds
function updateChord() {
  const notes = [...Array.from(latched.values(), (s) => s.note), ...state.sounding];
  for (const [key, entry] of held) {
    for (const s of entry.sounding) if (s.channel !== 9) notes.push(s.note);
    for (const part of entry.arps) if (state.setup.parts[part].bank !== 128) for (const n of arps[part].held.get(key) ?? []) notes.push(n.note);
  }
  const { key, scale } = state.setup;
  const chord = analyzeChord(notes, spellingFor(key, scale));
  const name = chord?.label ?? '';
  // Inversion, plus the degree in the key when scale lock names one.
  const info = chord ? [chord.info, scale !== 'off' && chord.kind === 'chord' ? romanNumeral(chord.root, chord.suffix, key) : ''].filter(Boolean).join(' · ') : '';
  if ($('chordName').textContent !== name) $('chordName').textContent = name;
  if ($('chordInfo').textContent !== info) $('chordInfo').textContent = info;
}

// ---- Chord track ------------------------------------------------------------
let timeline = [];
let barCount = 0;
let chordInputs = []; // what the chord track on screen was worked out from
function renderChordTrack() {
  const { key, scale } = state.setup;
  // 2.0.0: recalculate only when notes, tempo or key change. Every edit makes a new
  // events array, so comparing references is enough.
  const inputs = [bpm(), key, scale, ...state.tracks.flatMap((t) => [t.events, t.muted, t.channel])];
  if (inputs.length === chordInputs.length && inputs.every((v, i) => v === chordInputs[i])) return;
  chordInputs = inputs;
  timeline = chordTimeline(state.tracks, bpm(), spellingFor(key, scale));
  const bar = 240 / bpm();
  barCount = timeline.length ? Math.ceil(Math.max(...state.tracks.map(trackDuration)) / bar - 0.02) : 0;
  barCount = Math.max(barCount, (timeline.at(-1)?.bar ?? -1) + 1);
  $('chordTrack').hidden = !timeline.length;
  const cells = Array.from({ length: barCount }, (_, i) => {
    const names = barChords(timeline, i);
    const cell = el('button');
    cell.type = 'button';
    cell.dataset.bar = i + 1;
    cell.append(...(names.length ? names : ['·']).map((n) => el('span', '', n)));
    cell.addEventListener('click', () => moveHead(i * bar));
    const li = el('li');
    li.append(cell);
    return li;
  });
  $('chordBars').replaceChildren(...cells);
  markedBar = -1;
}

let markedBar = -1;

function markBar(t) {
  const now = state.playing || state.cursor > 0 ? Math.floor(t / (240 / bpm()) + 1e-6) : -1;
  if (now === markedBar) return; // FIX 1.8.1: every cell was updated on every frame
  const list = $('chordBars');
  list.children[markedBar]?.firstChild.classList.remove('now');
  markedBar = now;
  const cell = list.children[now]?.firstChild;
  if (!cell) return;
  cell.classList.add('now');
  // Scroll the chord list only (not the page) so that the current bar can be seen.
  const box = list.getBoundingClientRect(), at = cell.getBoundingClientRect();
  if (at.top < box.top) list.scrollTop -= box.top - at.top;
  else if (at.bottom > box.bottom) list.scrollTop += at.bottom - box.bottom;
}

async function copyChart() {
  const chart = chordChart(timeline, barCount);
  try {
    await navigator.clipboard.writeText(chart);
    status('Chord chart copied');
  } catch {
    status('The browser did not allow copying', { error: true });
  }
}

// ---- Scale lock -------------------------------------------------------------
function paintScale() {
  if (!$('keyRoot').options.length) return; // not wired yet
  const { key, scale } = state.setup;
  const spelling = spellingFor(key, scale);
  pitchNames(spelling).forEach((name, i) => { $('keyRoot').options[i].text = name; });
  $('keyRoot').disabled = scale === 'off';
  // Drum parts are never snapped.
  piano.dim((note) => routeKey(state.setup, note).some((r) => state.setup.parts[r.part].bank !== 128 && !inScale(r.note, key, scale)));
}

function wireScale() {
  pitchNames().forEach((name, i) => $('keyRoot').add(new Option(name, i)));
  for (const [value, label] of Object.entries(SCALE_NAMES)) $('scaleName').add(new Option(label, value));
  $('keyRoot').value = state.setup.key;
  $('scaleName').value = state.setup.scale;
  const change = () => {
    state.setup.key = Number($('keyRoot').value);
    state.setup.scale = $('scaleName').value;
    paintScale();
    updateChord();
    renderChordTrack();
    savePrefs();
  };
  $('keyRoot').addEventListener('change', change);
  $('scaleName').addEventListener('change', change);
}

/** Notes of the playing tracks at time `t`, advanced incrementally (no rescans). */
function followPlayback(t) {
  if (t < state.lastT) { state.noteAt = 0; state.sounding = []; state.active = []; } // loop wrapped
  state.lastT = t;
  const active = (state.active ??= []);
  while (state.noteAt < state.playNotes.length && state.playNotes[state.noteAt].on <= t) active.push(state.playNotes[state.noteAt++]);
  state.active = active.filter((n) => n.off > t);
  state.sounding = state.active.map((n) => n.note);
  updateChord();
}

let peakHold = 0;
function drawMeter({ count, peak }) {
  $('voices').textContent = `${count} voices`;
  peakHold = Math.max(peak, peakHold * 0.82);
  const canvas = $('meter');
  const g = canvas.getContext('2d');
  g.clearRect(0, 0, canvas.width, canvas.height);
  const lit = Math.round(Math.max(0, 1 + Math.log10(peakHold || 1e-6) / 2.4) * 20); // -48 dB..0 dB
  for (let i = 0; i < lit; i++) {
    g.fillStyle = i > 17 ? '#ff4d42' : i > 13 ? '#ffb52e' : '#7ddc5a';
    g.fillRect(i * 6, 1, 4, 8);
  }
}

// ---- Parts ------------------------------------------------------------------
const PART_NAMES = ['Upper', 'Lower'];
const presetOf = (i) => findPreset({ presets: sourcePresets(state.setup.parts[i].source) }, state.setup.parts[i].bank, state.setup.parts[i].program);

// ---- Sound sources ----------------------------------------------------------
// A part or take may use its own chip or SoundFont; null follows the Setup choice.
const library = new Map(); // key -> {name, blob, presets}: SoundFonts seen this session
const inEngine = new Set(); // extra SoundFonts the audio thread currently holds
const pending = new Map(); // key -> load in progress
const chipLists = new Map();
const stored = new Set(); // file: keys saved in IndexedDB
const sourceTokens = [0, 0];
/** The Setup font never needs a second copy. */
const own = (source) => (source && source !== state.mainKey ? source : null);
// FIX: two different files with one name used to replace each other; the size tells them apart.
const fileKey = (name, size) => `file:${size}-${name}`.slice(0, 260);
const hostedEntry = (key) => state.hosted.find((e) => `hosted:${e.file}` === key);

function sourcePresets(source) {
  const key = own(source);
  if (!key) return state.presets;
  if (!key.startsWith('chip:')) return library.get(key)?.presets ?? state.presets;
  if (!chipLists.has(key)) chipLists.set(key, createChipFont(key.slice(5)).presets);
  return chipLists.get(key);
}

function sourceName(source) {
  if (!own(source)) return state.mainName;
  if (source.startsWith('chip:')) return CHIPS[source.slice(5)];
  return library.get(source)?.name ?? hostedEntry(source)?.name ?? source.slice(source.indexOf(':') + 1).replace(/^\d+-/, '');
}

async function obtainFont(key) {
  if (key.startsWith('file:')) {
    const record = await dbGet(`font:${key}`);
    if (!(record?.blob instanceof Blob)) throw new Error('the file is no longer stored; open it again');
    return { name: String(record.name), blob: record.blob };
  }
  const entry = hostedEntry(key);
  if (!entry) throw new Error('it is no longer on this site');
  status(`Loading ${entry.name}…`);
  const { signal } = new AbortController();
  const blob = entry.parts
    ? await fetchParts(entry.parts, new URL('soundfonts/', location.href), { signal, onProgress: () => {} })
    : await fetchBlob(new URL(hostedSource(entry).url, location.href), { signal, onBytes: () => {} });
  return { name: entry.name, blob };
}

/** Make sure the audio thread has a source. Chips are built there on demand. */
function loadSource(key) {
  if (!key || key.startsWith('chip:') || inEngine.has(key)) return Promise.resolve();
  if (!pending.has(key)) {
    pending.set(key, (async () => {
      const item = library.get(key) ?? await obtainFont(key);
      if (item.blob.size > MAX_FONT_BYTES) throw new Error('it is larger than 1 GB');
      const buffer = await item.blob.arrayBuffer();
      const font = parseSF2(buffer);
      item.presets = font.presets.map(({ name, bank, program }) => ({ name, bank, program }));
      font.smpl = null;
      await initAudio();
      library.set(key, item);
      if (own(key)) { post({ type: 'addFont', key, buffer }, [buffer]); inEngine.add(key); }
    })().finally(() => pending.delete(key)));
  }
  return pending.get(key);
}

/** A newly opened file replaces any earlier one with the same name. */
function registerFile(key, name, blob, presets) {
  if (inEngine.delete(key)) post({ type: 'dropFont', key });
  stored.delete(key);
  library.set(key, { name, blob, presets });
}

const referenced = () => [...state.setup.parts, ...state.tracks].map((x) => x.source).filter(Boolean);
const needed = () => new Set([...activeParts(state.setup).map((i) => state.setup.parts[i]), ...state.tracks].map((x) => own(x.source)).filter(Boolean));

function persistFonts() {
  for (const key of new Set(referenced())) {
    const item = library.get(key);
    if (!key.startsWith('file:') || !item || stored.has(key)) continue;
    stored.add(key);
    dbSet(`font:${key}`, { name: item.name, blob: item.blob })
      .then(() => save(FONTS_KEY, [...stored]))
      .catch(() => { stored.delete(key); status(`${item.name} is too large to remember on this device`, { error: true }); });
  }
}

/** At start-up, delete stored SoundFonts that nothing refers to any more. */
function pruneFonts() {
  const used = new Set(referenced());
  for (const key of Array.isArray(load(FONTS_KEY)) ? load(FONTS_KEY) : []) {
    if (used.has(key)) stored.add(key);
    else dbDelete(`font:${key}`).catch(() => {});
  }
  save(FONTS_KEY, [...stored]);
}

/** Load what parts and takes need, and free what they no longer use. */
async function syncSources() {
  if (!state.hasFont) return;
  const keys = needed();
  for (const key of inEngine) if (!keys.has(key)) { post({ type: 'dropFont', key }); inEngine.delete(key); }
  await Promise.all([...keys].map((key) => loadSource(key).catch((err) => fail(`Could not load ${sourceName(key)}: ${err.message}. Using the Setup sound instead.`))));
  persistFonts();
  if (recording()) return;
  refit();
  applyParts();
  renderParts();
}

/** Download progress, shown above the parts (the LCDs name the sound once loaded). */
function loading(text) {
  $('loading').textContent = text;
  $('loading').hidden = !text;
}

/** Use each part's chosen sound where its source has it, else the nearest preset. */
function refit() {
  for (let i = 0; i < 2; i++) {
    Object.assign(state.setup.parts[i], state.wanted[i]);
    const { bank, program } = presetOf(i);
    Object.assign(state.setup.parts[i], { bank, program });
  }
  if (drumClash(state.setup)) state.setup.mode = 'single';
}

async function setSource(i, source) {
  if (recording()) return;
  const token = ++sourceTokens[i];
  try {
    await loadSource(own(source));
  } catch (err) {
    if (token === sourceTokens[i]) fail(`Could not load that sound source: ${err.message}`);
    return;
  }
  if (token !== sourceTokens[i] || recording()) return; // a newer choice won
  releaseKeys();
  state.setup.parts[i].source = source;
  await syncSources();
  savePrefs();
  if ($('browser').open && state.editingPart === i) browser.fill(sourcePresets(source), presetOf(i));
}

async function openSourceFile(i, file) {
  try {
    if (file.size > MAX_FONT_BYTES) throw new Error('SoundFont is larger than 1 GB');
    const font = parseSF2(await file.arrayBuffer()); // reject a bad file before using it
    const key = fileKey(file.name, file.size);
    registerFile(key, file.name, file, font.presets.map(({ name, bank, program }) => ({ name, bank, program })));
    await setSource(i, key);
    fillSources(i);
  } catch (err) {
    $('browser').close(); // so the message can be read
    fail(err);
  }
}

/** The source menu inside the sound browser. */
function fillSources(i) {
  const select = $('srcSelect');
  const current = state.setup.parts[i].source ?? '';
  const group = (label, entries) => {
    const g = el('optgroup');
    g.label = label;
    for (const [value, text] of entries) g.append(new Option(text, value));
    return g;
  };
  const fonts = new Map(state.hosted.map((e) => [`hosted:${e.file}`, e.name]));
  for (const [key, item] of library) if (!fonts.has(key)) fonts.set(key, item.name);
  if (current && !current.startsWith('chip:') && !fonts.has(current)) fonts.set(current, sourceName(current));
  select.replaceChildren(new Option(`Same as Setup: ${state.mainName}`, ''), group('SoundFonts', fonts),
    ...Object.entries(CHIP_GROUPS).map(([family, chips]) => group(family, Object.entries(chips).map(([id, label]) => [`chip:${id}`, label]))));
  select.value = current;
}

function save(key, value) {
  try { localStorage.setItem(key, JSON.stringify(value)); return true; } catch { return false; }
}
const load = (key) => { try { return JSON.parse(localStorage.getItem(key)); } catch { return null; } };
// `wanted` keeps the chosen sounds even while a smaller font (the demo) lacks them.
const savePrefs = () => save(SETUP_KEY, { setup: { ...state.setup, parts: state.setup.parts.map((p, i) => ({ ...p, ...state.wanted[i] })) }, prefs: { ...Object.fromEntries(PREF_IDS.map((id) => [id, $(id).value])), ...Object.fromEntries(PREF_TOGGLES.map((id) => [id, pressed(id)])), octave: state.octave } });

const send = (channel, data) => post({ type: 'midi', data: [(data[0] & 0xf0) | channel, data[1], data[2]] });

/** Controller and mixer messages that define how a part currently sounds. */
function partState(i) {
  const part = state.setup.parts[i];
  const messages = Object.entries(PART_CC).map(([field, cc]) => [0xb0, cc, part[field]]);
  // FIX: replay the bend range as a whole RPN sequence; raw CCs replayed out of order.
  if (part.wheels && state.bendRange !== null) messages.push(...bendRangeMessages(state.bendRange));
  if (part.wheels) for (const d of controllers.values()) messages.push([...d]);
  if (part.pedal) messages.push([0xb0, 64, state.sustain ? 127 : 0]);
  return messages;
}

/** Assign channels and push every active part to the engine. */
function applyParts() {
  if (!state.hasFont || recording()) return;
  const channels = liveChannels(state.tracks, state.setup);
  if (channels.some((c, i) => c !== state.channels[i])) releaseKeys();
  state.channels = channels;
  // FIX: a channel that stops following the pedal (mode change, swap) must be released,
  // or notes sustained on it ring forever.
  const pedalled = activeParts(state.setup).filter((i) => state.setup.parts[i].pedal).map((i) => channels[i]);
  for (const c of state.pedalled) if (!pedalled.includes(c)) {
    send(c, [0xb0, 64, 0]);
    for (const [id, s] of latched) if (s.channel === c) latched.delete(id);
  }
  state.pedalled = pedalled;
  updateChord();
  for (const i of activeParts(state.setup)) {
    const preset = presetOf(i);
    post({ type: 'preset', channel: channels[i], bank: preset.bank, program: preset.program, source: own(state.setup.parts[i].source), fx: insertParams(state.setup.parts[i].fx, bpm()) });
    for (const data of partState(i)) send(channels[i], data);
  }
}

function choosePreset(i, preset) {
  if (!preset || recording()) return false;
  const part = state.setup.parts[i];
  if (part.bank === preset.bank && part.program === preset.program) return true; // FIX: don't cut held notes for a no-op
  const previous = { bank: part.bank, program: part.program };
  Object.assign(part, { bank: preset.bank, program: preset.program });
  if (drumClash(state.setup)) {
    Object.assign(part, previous);
    status('Only one part can be a drum kit: drums share MIDI channel 10', { error: true });
    return false;
  }
  state.wanted[i] = { bank: preset.bank, program: preset.program };
  releaseKeys();
  applyParts();
  renderParts();
  savePrefs();
  return true;
}

function setMode(mode) {
  if (recording()) return status('Stop recording before changing the keyboard mode', { error: true });
  releaseKeys();
  state.learning = false; // FIX: a pending "Set by key" swallowed the next note after leaving Split
  state.setup.mode = mode;
  const lower = state.setup.parts[1];
  if (mode !== 'single' && drumClash(state.setup)) {
    Object.assign(lower, { bank: 0, program: 0 });
    state.wanted[1] = { bank: 0, program: 0 };
  }
  applyParts();
  renderParts();
  syncKeyboard();
  savePrefs();
  syncSources();
}

function setSplit(note) {
  state.setup.split = Math.min(127, Math.max(1, note));
  releaseKeys();
  renderParts();
  syncKeyboard();
  savePrefs();
}

function stepPreset(i, by) {
  const list = sourcePresets(state.setup.parts[i].source);
  const at = list.indexOf(presetOf(i));
  choosePreset(i, list[(at + by + list.length) % list.length]);
}

function setPartValue(i, field, value) {
  state.setup.parts[i][field] = value;
  const channel = state.channels[i];
  if (channel === null || !activeParts(state.setup).includes(i)) return;
  const data = [0xb0, PART_CC[field], value];
  send(channel, data);
  record(channel, data, performance.now());
}

const SLIDERS = [['volume', 'Volume'], ['pan', 'Pan'], ['reverb', 'Reverb'], ['chorus', 'Chorus']];
const panText = (v) => (v === 64 ? 'C' : v < 64 ? `L${64 - v}` : `R${v - 64}`);

function withFxButton(card, i) {
  const fx = state.setup.parts[i].fx;
  card.append(button(fx ? `Effects: ${fx.preset || 'custom'}` : 'Effects…', 'btn small', () => {
    showTab($('tab-fx'));
    refreshTargets();
    $('fxTarget').value = `part${i}`;
    showTarget();
  }));
  return card;
}

function buildPart(i) {
  const { mode, split, parts } = state.setup;
  const part = parts[i];
  const preset = presetOf(i);
  const card = el('article', `part ${i ? 'lower' : 'upper'}`);
  const zone = mode === 'split' ? (i ? `below ${noteName(split)}` : `${noteName(split)} and up`) : mode === 'layer' ? 'all keys' : '';
  const title = el('h2');
  title.append(el('span', '', mode === 'single' ? 'Sound' : PART_NAMES[i]), el('span', '', zone));

  const lcd = button('', 'lcd', () => {
    state.editingPart = i;
    fillSources(i);
    browser.open(`${mode === 'single' ? 'Choose a' : PART_NAMES[i]} sound`, sourcePresets(part.source), presetOf(i));
  });
  const code = el('span', 'code');
  code.append(el('span', '', presetCode(preset)), el('span', '', familyOf(preset)));
  lcd.append(code, el('span', 'name', preset.name), el('span', 'src', `${sourceName(part.source)} ▾`));
  lcd.disabled = recording();
  lcd.setAttribute('aria-label', `${PART_NAMES[i]} sound: ${preset.name}, ${sourceName(part.source)}. Change`);

  const row = el('div', 'stepper');
  const prev = button('◀ Prev', 'btn small', () => stepPreset(i, -1));
  const next = button('Next ▶', 'btn small', () => stepPreset(i, 1));
  const octave = el('output', 'lcd-small', `OCT ${part.octave > 0 ? '+' : ''}${part.octave}`);
  const shift = (by) => () => {
    releaseKeys();
    part.octave = Math.min(3, Math.max(-3, part.octave + by));
    renderParts(); savePrefs();
  };
  const down = button('−', 'btn small', shift(-1));
  const up = button('+', 'btn small', shift(1));
  down.setAttribute('aria-label', `${PART_NAMES[i]} octave down`);
  up.setAttribute('aria-label', `${PART_NAMES[i]} octave up`);
  for (const b of [prev, next, down, up]) b.disabled = recording();
  row.append(prev, next, down, octave, up);
  for (const [field, label] of [['pedal', 'Pedal'], ['wheels', 'Wheels']]) {
    const toggle = button(label, 'btn small led', () => {
      releaseKeys();
      part[field] = !part[field];
      // Clear what the part was holding before it stops listening.
      if (!part[field] && state.channels[i] !== null) send(state.channels[i], [0xb0, 121, 0]);
      applyParts(); renderParts(); savePrefs();
    });
    toggle.setAttribute('aria-pressed', String(part[field]));
    toggle.disabled = recording();
    toggle.title = field === 'pedal' ? 'Sustain pedal affects this part' : 'Pitch bend, mod wheel and aftertouch affect this part';
    row.append(toggle);
  }

  const sliders = el('div', 'sliders');
  for (const [field, label] of SLIDERS) {
    const wrap = el('label', '', label);
    const input = el('input');
    Object.assign(input, { type: 'range', min: 0, max: 127, value: part[field] });
    const show = () => { out.textContent = field === 'pan' ? panText(part.pan) : part[field]; };
    const out = el('output');
    show();
    input.addEventListener('input', () => { setPartValue(i, field, Number(input.value)); show(); });
    input.addEventListener('change', savePrefs);
    input.addEventListener('dblclick', () => { input.value = field === 'pan' ? 64 : field === 'volume' ? 100 : field === 'reverb' ? 40 : 0; input.dispatchEvent(new Event('input')); savePrefs(); });
    wrap.append(input, out);
    sliders.append(wrap);
  }
  const perform = el('div', 'perform');
  const choose = (field, label, options, disabled = false) => {
    const wrap = el('label', '', label);
    const select = el('select');
    for (const [value, text] of options) select.add(new Option(text, value));
    select.value = String(part[field]);
    select.disabled = disabled;
    select.setAttribute('aria-label', `${PART_NAMES[i]} ${label.toLowerCase()}`);
    select.addEventListener('change', () => {
      releaseKeys();
      part[field] = field === 'span' ? Number(select.value) : select.value;
      savePrefs(); renderParts();
    });
    wrap.append(select);
    perform.append(wrap);
  };
  choose('chord', 'Chord', Object.entries(CHORD_NAMES), preset.bank === 128);
  choose('arp', 'Arp', Object.entries(ARPS));
  choose('rate', 'Rate', Object.keys(RATES).map((r) => [r, r]), part.arp === 'off');
  choose('span', 'Octaves', [['1', '1'], ['2', '2'], ['3', '3']], part.arp === 'off');
  card.append(title, lcd, row, perform, sliders);
  return card;
}

function renderParts() {
  const { mode, split } = state.setup;
  for (const b of document.querySelectorAll('[data-mode]')) b.setAttribute('aria-pressed', String(b.dataset.mode === mode));
  $('splitCtl').hidden = mode !== 'split';
  $('swap').hidden = mode === 'single';
  $('splitName').textContent = noteName(split);
  $('splitLearn').setAttribute('aria-pressed', String(state.learning));
  paintScale(); // FIX 1.8.1: keys stayed dimmed after switching a part to a drum kit
  $('parts').replaceChildren(...(state.hasFont ? activeParts(state.setup).map((i) => withFxButton(buildPart(i), i)) : [el('p', 'hint', 'Load a SoundFont in Setup to choose sounds.')]));
}

// ---- SoundFont loading ------------------------------------------------------
/** Remember the user's own choice of SoundFont for the next visit. */
function rememberFont(record) {
  dbSet('font', record).catch(() => {
    dbDelete('font').catch(() => {});
    status(`${record.name} is too large to remember on this device`, { error: true });
  });
}

async function useFont(blob, label, id, keep, key = null) {
  if (blob.size > MAX_FONT_BYTES) throw new Error('SoundFont is larger than 1 GB');
  status(`Reading ${label}…`);
  const buffer = await blob.arrayBuffer();
  if (id !== state.loadId) return; // a newer load superseded this one
  const font = parseSF2(buffer);
  await initAudio();
  if (id !== state.loadId) return;
  stopTransport();
  releaseAll();
  $('browser').close();
  state.fontBlob = blob; // re-read on demand for WAV export, so no second copy stays in memory
  state.chip = null;
  font.smpl = null;
  post({ type: 'font', buffer, id }, [buffer]);
  state.mainKey = key;
  state.mainName = font.name;
  if (key) {
    const presets = font.presets.map(({ name, bank, program }) => ({ name, bank, program }));
    if (key.startsWith('file:')) registerFile(key, label, blob, presets);
    else library.set(key, { name: label, blob, presets });
  }
  adoptFont(font);
  if (keep) rememberFont(keep);
}

/** Point the parts and the screen at a newly loaded font (SoundFont or sound chip). */
function adoptFont(font) {
  state.presets = font.presets.map(({ name, bank, program }) => ({ name, bank, program }));
  state.hasFont = true;
  refit();
  loading('');
  applyParts();
  renderParts();
  syncKeyboard();
  status(`${font.name}: ${state.presets.length} presets ready`);
  syncSources();
}

/** Switch to an emulated sound chip: nothing to download. */
async function loadChip(chip, { keep = false } = {}) {
  const id = ++state.loadId;
  state.abort?.abort(new Error('Cancelled'));
  try {
    const font = createChipFont(chip);
    await initAudio();
    if (id !== state.loadId) return;
    stopTransport();
    releaseAll();
    $('browser').close();
    state.fontBlob = null;
    state.chip = chip;
    post({ type: 'chip', chip });
    state.mainKey = `chip:${chip}`;
    state.mainName = font.name;
    adoptFont(font);
    if (keep) rememberFont({ kind: 'chip', name: font.name, chip });
  } catch (err) {
    if (id === state.loadId) fail(err);
  }
}

async function loadFile(file) {
  const id = ++state.loadId;
  state.abort?.abort(new Error('Cancelled'));
  try { await useFont(file, file.name, id, { kind: 'file', name: file.name, blob: file }, fileKey(file.name, file.size)); } catch (err) { if (id === state.loadId) fail(err); }
}

const busy = () => recording() || state.playing || held.size > 0 || $('browser').open || $('editor').open;

/**
 * Load a hosted entry or a URL. With `whenIdle`, the swap waits until nothing is
 * playing, so a background download never cuts you off. Resolves true on success.
 */
async function loadRemote(source, label, { whenIdle = false, keep = null, key = null } = {}) {
  const id = ++state.loadId;
  state.abort?.abort(new Error('Cancelled'));
  const abort = new AbortController();
  state.abort = abort;
  let shown = -1;
  const progress = loading;
  try {
    let blob;
    status(`Loading ${label}…`, { quiet: whenIdle });
    if (source.parts) {
      blob = await fetchParts(source.parts, new URL('soundfonts/', location.href), {
        signal: abort.signal,
        onProgress: (f) => { const pc = Math.floor(f * 100); if (pc !== shown) progress(`Loading ${label.split(' (')[0]} ${shown = pc}%`); },
      });
    } else {
      const url = new URL(source.url, location.href);
      if (url.protocol !== 'https:' && url.origin !== location.origin) throw new Error('Only https:// URLs are allowed');
      let size = 0;
      blob = await fetchBlob(url, {
        signal: abort.signal,
        onBytes: (n) => { size += n; const mb = Math.floor(size / 1048576); if (mb !== shown) progress(`Loading ${shown = mb} MB`); },
      });
    }
    while (whenIdle && busy() && id === state.loadId) await new Promise((done) => setTimeout(done, 300));
    if (id !== state.loadId) return false;
    // A URL font is stored whole so it also works offline; hosted fonts keep their name only.
    await useFont(blob, label, id, keep && (keep.kind === 'url' ? { ...keep, blob } : keep), key);
    return id === state.loadId;
  } catch (err) {
    if (id !== state.loadId) return false;
    progress('');
    fail(err instanceof TypeError ? 'Network error, or that server does not allow cross-origin downloads' : err);
    return false;
  }
}

const hostedSource = (entry) => (entry.parts ? { parts: entry.parts } : { url: `soundfonts/${entry.file.split('/').map(encodeURIComponent).join('/')}` });
const loadHosted = (entry, options) => loadRemote(hostedSource(entry), entry.name, { ...options, key: `hosted:${entry.file}` });

/** soundfonts/index.json lists the fonts published with the site. */
async function loadManifest() {
  const select = $('hosted');
  select.replaceChildren(new Option('Choose…', ''));
  try {
    const res = await fetch('soundfonts/index.json', { cache: 'no-cache', signal: AbortSignal.timeout(MANIFEST_TIMEOUT_MS) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    state.hosted = parseManifest(await res.json());
    state.hosted.forEach((entry, i) => select.add(new Option(entry.name, String(i))));
  } catch {
    select.add(new Option('(no font list found)', ''));
  }
}

/**
 * Start-up order: a shared link, else the font you used last, else the default. A
 * small local font loads first so you can play while a large one is fetched.
 */
async function loadInitial() {
  const main = state.hosted.find((e) => e.default) ?? state.hosted[0];
  const starter = state.hosted.find((e) => e !== main && !e.parts);
  const linked = new URLSearchParams(location.search).get('sf2');
  const mine = () => state.loadId + 1; // id the next load will get
  if (linked) {
    const entry = state.hosted.find((e) => `soundfonts/${e.file}` === linked);
    const id = mine();
    if (await (entry ? loadHosted(entry) : loadRemote({ url: linked }, 'SoundFont'))) return;
    if (state.loadId !== id) return; // the user picked something else meanwhile
  }
  const last = await dbGet('font').catch(() => null);
  if (state.loadId && !linked) return;
  if (!linked && last?.kind === 'chip' && Object.hasOwn(CHIPS, last.chip)) return loadChip(last.chip);
  if (last?.blob instanceof Blob) {
    const id = ++state.loadId;
    const key = last.kind === 'file' ? fileKey(last.name, last.blob.size) : null;
    try { await useFont(last.blob, String(last.name), id, null, key); return; } catch (err) { if (id !== state.loadId) return; fail(err); }
  }
  const chosen = last?.kind === 'hosted' ? state.hosted.find((e) => e.file === last.file) : null;
  const target = chosen ?? main;
  if (starter && starter !== target) {
    const id = mine();
    await loadHosted(starter);
    if (state.loadId !== id) return;
  }
  if (target && !chosen && target.parts && navigator.connection?.saveData) status('Data saver is on: pick FluidR3 in Setup when you want the full sound set');
  else if (target) await loadHosted(target, { whenIdle: state.hasFont });
  if (linked) fail('Could not load the linked SoundFont');
  if (!state.hasFont) { loading('No SoundFont loaded'); showTab($('tab-setup')); }
}

// ---- Playing ----------------------------------------------------------------
/** `at` is an audio-clock time for scheduled notes; live input uses its event timestamp. */
function record(channel, data, timeStamp, at) {
  const take = state.takes?.find((t) => t.channel === channel);
  if (!take || take.events.length >= MAX_EVENTS) return;
  // Map the input timestamp onto the audio clock, then remove output latency.
  const raw = at === undefined
    ? state.ctx.currentTime + (timeStamp - performance.now()) / 1000 - state.startAt - state.latency
    : at - state.startAt;
  // Count-in practice is not part of the take; slightly early downbeats are.
  if (raw < -0.15 && (data[0] & 0xf0) === 0x90) return;
  take.events.push({ t: Math.min(MAX_SECONDS, Math.max(0, raw)), d: [data[0], data[1], data[2]] });
  state.loopDirty = true; // sorted when the take ends or the loop is refreshed
}

const held = new Map(); // physical key -> { sources, sounding: [{channel, note}], arps: [part] }
const counts = new Map(); // channel:note -> keys holding it (chords can share notes)
function noteOn(key, velocity, source, timeStamp = performance.now()) {
  if (key < 0 || key > 127) return;
  if (state.learning) { state.learning = false; setSplit(key); return status(`Split point set to ${noteName(state.setup.split)}`); }
  resume();
  const existing = held.get(key);
  // FIX: a repeated note-on from the same input (pads, some controllers) now retriggers.
  if (existing?.sources.has(source)) noteOff(key, source, timeStamp);
  else if (existing) { existing.sources.add(source); return; }
  // Remember where this key went, so its release goes to the same place.
  const sounding = [];
  const arpeggiated = [];
  if (state.hasFont) {
    for (const { part, note } of routeKey(state.setup, key)) {
      const settings = state.setup.parts[part];
      const notes = settings.bank === 128 ? [note] : lockedNotes(note, settings.chord, state.setup.key, state.setup.scale);
      if (settings.arp !== 'off' && state.ctx) {
        arps[part].held.set(key, notes.map((n) => ({ note: n, vel: velocity })));
        arpeggiated.push(part);
        startArp(part);
        continue;
      }
      const channel = state.channels[part];
      for (const n of notes) {
        const id = `${channel}:${n}`;
        const holders = counts.get(id) ?? 0;
        // Close a note that is already sounding, so every note-on has its own note-off.
        if (holders) play(channel, [0x80, n, 0], timeStamp);
        play(channel, [0x90, n, velocity], timeStamp);
        counts.set(id, holders + 1);
        sounding.push({ channel, note: n });
      }
    }
  }
  held.set(key, { sources: new Set([source]), sounding, arps: arpeggiated });
  piano.paint(key, true);
  updateChord();
}

function play(channel, data, timeStamp) {
  send(channel, data);
  record(channel, data, timeStamp);
}

function noteOff(key, source, timeStamp = performance.now()) {
  const entry = held.get(key);
  if (!entry?.sources.delete(source) || entry.sources.size) return;
  held.delete(key);
  // FIX 1.8.1: parts with Pedal off were still shown as held.
  if (state.sustain) for (const s of entry.sounding) if (s.channel !== 9 && state.pedalled.includes(s.channel)) latched.set(`${s.channel}:${s.note}`, s);
  for (const part of entry.arps) arps[part].held.delete(key);
  for (const { channel, note } of entry.sounding) {
    const id = `${channel}:${note}`;
    const holders = counts.get(id) - 1;
    if (holders > 0) { counts.set(id, holders); continue; }
    counts.delete(id);
    play(channel, [0x80, note, 0], timeStamp);
  }
  piano.paint(key, false);
  updateChord();
}

// ---- Arpeggiator ------------------------------------------------------------
const arps = [0, 1].map(() => ({ held: new Map(), running: false, next: 0, step: 0 }));
let arpTimer = 0;
const stepSeconds = (part) => 60 / bpm() / (RATES[state.setup.parts[part].rate] ?? 2);

function startArp(part) {
  const a = arps[part];
  if (a.running) return;
  const now = state.ctx.currentTime;
  const dur = stepSeconds(part);
  a.running = true;
  a.step = 0;
  // Lock to the song grid while the transport runs; else allow 30 ms to gather a chord.
  a.next = state.playing || recording() ? state.startAt + Math.ceil((now + 0.005 - state.startAt) / dur) * dur : now + 0.03;
  arpTimer ||= setInterval(tickArps, 25);
}

/** Schedule arpeggio notes slightly ahead on the audio clock (further in a hidden tab). */
function tickArps() {
  const now = state.ctx.currentTime;
  const horizon = now + (document.hidden ? 1.2 : 0.1);
  arps.forEach((a, part) => {
    if (!a.running) return;
    if (!a.held.size) { a.running = false; return; }
    const settings = state.setup.parts[part];
    const channel = state.channels[part];
    const dur = stepSeconds(part);
    if (a.next < now - dur) a.next = now; // never burst missed steps
    const notes = [...new Map([...a.held.values()].flat().map((h) => [h.note, h])).values()];
    for (; a.next < horizon; a.next += dur) {
      const pick = arpNote(notes, settings.arp, settings.span, a.step++);
      if (!pick) break;
      for (const [at, data] of [[a.next, [0x90, pick.note, pick.vel]], [a.next + dur * 0.8, [0x80, pick.note, 0]]]) {
        post({ type: 'midiAt', time: at, data: [data[0] | channel, data[1], data[2]] });
        record(channel, data, 0, at);
      }
    }
  });
  if (!arps.some((a) => a.running)) { clearInterval(arpTimer); arpTimer = 0; }
}

function releaseSource(prefix) {
  for (const [key, entry] of [...held]) for (const s of [...entry.sources]) if (s.startsWith(prefix)) noteOff(key, s);
}
const releaseKeys = () => releaseSource('');
function releaseAll() {
  releaseKeys();
  codeNotes.clear();
  setSustain(false);
}

/** Pedal, wheels and pressure go to every part that listens for them. */
function perform(type, d1, d2, timeStamp = performance.now()) {
  const pedal = type === 0xb0 && d1 === 64;
  // FIX: RPN/NRPN traffic is remembered as a bend range, not as loose controllers.
  const isRpn = type === 0xb0 && (d1 === 6 || d1 === 38 || (d1 >= 96 && d1 <= 101));
  if (isRpn) state.bendRange = trackRpn(rpn, d1, d2) ?? state.bendRange;
  // FIX: "reset all controllers" must also forget what would be replayed later.
  if (type === 0xb0 && d1 === 121) controllers.clear();
  if (!pedal && !isRpn && !(type === 0xb0 && d1 >= 120)) controllers.set(type === 0xb0 ? `cc${d1}` : type, [type, d1, d2]);
  for (const i of activeParts(state.setup)) {
    const channel = state.channels[i];
    if (channel === null || !state.setup.parts[i][pedal ? 'pedal' : 'wheels']) continue;
    send(channel, [type, d1, d2]);
    record(channel, [type, d1, d2], timeStamp);
  }
  if (type === 0xb0 && d1 === 121) setSustain(false, timeStamp);
}

function setSustain(on, timeStamp) {
  if (state.sustain === on) return;
  state.sustain = on;
  if (!on) { latched.clear(); updateChord(); }
  $('sustain').setAttribute('aria-pressed', String(on));
  perform(0xb0, 64, on ? 127 : 0, timeStamp);
}

// ---- Web MIDI ---------------------------------------------------------------
async function connectMidi() {
  if (!navigator.requestMIDIAccess) return fail('Web MIDI is not available in this browser (try Chrome, Edge or Firefox)');
  startAudio();
  try {
    const access = await navigator.requestMIDIAccess({ sysex: false });
    const bind = () => {
      const inputs = [...access.inputs.values()].filter((i) => i.state === 'connected');
      for (const input of inputs) input.onmidimessage = onMidi;
      $('midiInfo').textContent = inputs.length ? inputs.map((i) => i.name).join(', ') : 'No MIDI device';
      $('midi').hidden = inputs.length > 0;
    };
    access.onstatechange = (e) => {
      if (e.port.type === 'input' && e.port.state === 'disconnected') {
        releaseSource(`midi:${e.port.id}:`);
        setSustain(false); // FIX: unplugging with the pedal down left notes ringing
      }
      bind();
    };
    bind();
  } catch {
    fail('MIDI access was denied');
  }
}

function onMidi(e) {
  const [st, d1 = 0, d2 = 0] = e.data;
  if (st >= 0xf0) return; // system messages
  const type = st & 0xf0;
  const source = `midi:${e.target.id}:${st & 15}`;
  if (type === 0x90 && d2 > 0) {
    const velocity = Math.max(1, Math.round(127 * (d2 / 127) ** Number($('curve').value)));
    noteOn(d1, velocity, source, e.timeStamp);
  } else if (type === 0x80 || type === 0x90) noteOff(d1, source, e.timeStamp);
  else if (type === 0xc0) {
    // FIX: a program this font lacks used to jump to the first preset.
    choosePreset(0, sourcePresets(state.setup.parts[0].source).find((p) => p.bank === state.setup.parts[0].bank && p.program === d1));
  } else if (type === 0xa0) {
    // FIX: key pressure must follow the transposed, per-part note that is sounding.
    for (const { channel, note } of held.get(d1)?.sounding ?? []) {
      send(channel, [type, note, d2]);
      record(channel, [type, note, d2], e.timeStamp);
    }
  }
  else if (type === 0xb0 && d1 === 64) setSustain(d2 >= 64, e.timeStamp);
  else if (type === 0xb0 && d1 === 7) { // hardware volume knob drives the master, keeping the part balance
    $('gain').value = (d2 / 127) * 1.5;
    sendConfig();
  } else if (type === 0xb0 && (d1 === 0 || d1 === 32 || d1 === 10 || d1 === 91 || d1 === 93)) {
    // Bank select, pan and effect sends are set per part on screen.
  } else perform(type, d1, d2, e.timeStamp);
}

// ---- Computer keyboard ------------------------------------------------------
const KEY_ROWS = [
  ['KeyZ', 'KeyS', 'KeyX', 'KeyD', 'KeyC', 'KeyV', 'KeyG', 'KeyB', 'KeyH', 'KeyN', 'KeyJ', 'KeyM'],
  ['KeyQ', 'Digit2', 'KeyW', 'Digit3', 'KeyE', 'KeyR', 'Digit5', 'KeyT', 'Digit6', 'KeyY', 'Digit7', 'KeyU', 'KeyI', 'Digit9', 'KeyO', 'Digit0', 'KeyP'],
];
const KEYMAP = new Map(KEY_ROWS.flatMap((row, r) => row.map((code, i) => [code, r * 12 + i])));
const codeNotes = new Map();
const baseNote = () => (state.octave + 1) * 12;
let spaceHeld = false;

function onKey(e, down) {
  // FIX: releases are handled before any filter. A modifier or a focused text box
  // at key-up time used to leave the note (or the pedal) stuck.
  if (!down) {
    if (e.code === 'Space' && spaceHeld) { spaceHeld = false; setSustain(false); }
    if (codeNotes.has(e.code)) {
      noteOff(codeNotes.get(e.code), `key:${e.code}`);
      codeNotes.delete(e.code);
    }
    return;
  }
  if (e.ctrlKey || e.metaKey || e.altKey || e.target.closest?.('input:not([type=range]), select, textarea')) return;
  if (e.code === 'Space') {
    if (e.target.closest?.('button, dialog')) return; // keyboard users activate controls with Space
    e.preventDefault();
    if (!e.repeat) { spaceHeld = true; setSustain(true); }
    return;
  }
  if (e.code === 'ArrowLeft' || e.code === 'ArrowRight') {
    // FIX: leave arrows alone inside the preset browser so its list stays scrollable.
    if (e.target.type === 'range' || e.target.closest?.('dialog')) return;
    e.preventDefault(); shiftOctave(e.code === 'ArrowLeft' ? -1 : 1); return;
  }
  const offset = KEYMAP.get(e.code);
  if (offset === undefined) return;
  e.preventDefault();
  if (e.repeat || codeNotes.has(e.code)) return;
  const note = baseNote() + offset;
  codeNotes.set(e.code, note);
  noteOn(note, Number($('velocity').value), `key:${e.code}`);
}

// ---- On-screen piano --------------------------------------------------------
const piano = new Piano($('piano'), {
  onDown: (note, depth, source) => noteOn(note, Math.max(1, Math.round(Number($('velocity').value) * (0.55 + 0.45 * depth))), source),
  onUp: noteOff,
});
const whiteKeys = () => (innerWidth < 600 ? 10 : innerWidth < 960 ? 15 : innerWidth < 1300 ? 22 : 29);

function syncKeyboard() {
  const labels = new Map();
  if (matchMedia('(pointer: fine)').matches) {
    // Show the computer key that plays each note (the upper row wins on overlap).
    for (const [code, offset] of KEYMAP) labels.set(baseNote() + offset, code.replace(/^(Key|Digit)/, ''));
  }
  const [first, last] = piano.build(baseNote(), whiteKeys(), labels);
  $('piano').classList.toggle('split', state.setup.mode === 'split');
  piano.zones(state.setup.mode, state.setup.split);
  paintScale();
  for (const key of held.keys()) piano.paint(key, true);
  $('range').textContent = `${noteName(first)}–${noteName(last)}`;
}

function shiftOctave(by) {
  const next = Math.min(7, Math.max(0, state.octave + by));
  if (next === state.octave) return;
  state.octave = next;
  syncKeyboard();
  savePrefs();
}

// ---- Transport --------------------------------------------------------------
let frame = 0;
let timer = 0;
let nextBeat = 0;
let beat = 0;
const bpm = () => Math.min(300, Math.max(20, Number($('bpm').value) || 120));

function click(when, accent) {
  const osc = state.ctx.createOscillator();
  const env = state.ctx.createGain();
  osc.frequency.value = accent ? 1600 : 1000;
  env.gain.setValueAtTime(0.25, when);
  env.gain.exponentialRampToValueAtTime(0.001, when + 0.05);
  osc.connect(env).connect(state.ctx.destination);
  osc.onended = () => env.disconnect();
  osc.start(when);
  osc.stop(when + 0.06);
}

/** Lookahead scheduler on a timer, so the click keeps going in a background tab. */
function scheduleClicks() {
  const now = state.ctx.currentTime;
  const spb = 60 / bpm();
  // FIX: background tabs throttle timers to ~1 s; look further ahead and never burst missed beats.
  const horizon = document.hidden ? 1.5 : 0.15;
  while (nextBeat < now - 0.05) { beat++; nextBeat += spb; }
  const metronome = $('metronome').getAttribute('aria-pressed') === 'true';
  while (nextBeat < now + horizon) {
    // Before startAt these are count-in beats, which always sound.
    if (metronome || nextBeat < state.startAt - 0.01) click(Math.max(nextBeat, now), ((beat % 4) + 4) % 4 === 0);
    beat++;
    nextBeat += spb;
  }
  if (state.loop && recording() && state.loopDirty) refreshLoop();
  if (recording() && now - state.startAt >= MAX_SECONDS) stopTransport();
}

function animate() {
  const elapsed = state.ctx.currentTime - state.startAt;
  const beats = 60 / bpm();
  const t = state.loop && elapsed >= 0 ? elapsed % state.loop : elapsed;
  const shown = t < 0 ? `-${Math.ceil(-t / beats)}`
    : state.loop ? `${Math.floor(t / beats / 4) + 1}.${Math.floor(t / beats) % 4 + 1}` // bar.beat
      : `${Math.floor(t / 60)}:${(t % 60).toFixed(1).padStart(4, '0')}`;
  $('time').textContent = shown;
  if (!state.loop && recording() && t > state.songLength) { state.songLength = Math.ceil(t / 8 + 0.5) * 8; drawTracks(); }
  placeHeads(t);
  if (state.playNotes.length) followPlayback(t);
  frame = requestAnimationFrame(animate);
}

function placeHeads(t) {
  const left = `${Math.min(100, Math.max(0, (t / state.songLength) * 100))}%`;
  for (const head of document.querySelectorAll('.head')) head.style.left = left;
  markBar(t);
}

/** Tap a track to move the playback head; while playing, jump there. */
function seek(event) {
  if (recording()) return;
  if (state.playing && state.loop) return status('Stop the loop to move the playback head');
  const box = event.currentTarget.getBoundingClientRect();
  moveHead(Math.min(1, Math.max(0, (event.clientX - box.left) / box.width)) * state.songLength);
}

/** Put the head at `time` seconds; while playing, jump there. */
function moveHead(time) {
  if (recording()) return;
  if (state.playing && state.loop) return status('Stop the loop to move the playback head');
  state.cursor = time;
  if (state.playing) startTransport(false).catch(fail);
  else placeHeads(state.cursor);
}

/** Engine events for the given tracks, without resetting channels being played live. */
function engineEvents(tracks, live) {
  const clipped = tracks.map((t) => ({ ...t, source: own(t.source), events: state.loop ? clipToLoop(t.events, state.loop) : t.events }));
  return toEngineEvents(clipped, state.ctx.sampleRate, bpm())
    .filter((e) => !(e.setup && live.has(e.preset ? e.preset[0] : e.data[0] & 15)));
}

/** Loop overdub: play what has been recorded so far from the next pass on. */
function refreshLoop() {
  const upTo = state.ctx.currentTime - state.startAt - 0.03;
  // Scheduled arpeggio notes still in the future are picked up by a later refresh.
  state.loopDirty = state.takes.some((t) => t.events.some((e) => e.t > upTo));
  const layers = state.takes.map((t) => ({ ...t, events: foldLoop(t.events.slice(t.initial), state.loop, t.channel, upTo) }));
  const audible = state.tracks.filter((t) => !t.muted);
  post({ type: 'update', events: engineEvents([...audible, ...layers], new Set(state.takes.map((t) => t.channel))) });
}

const lockWhileRunning = (on) => { for (const id of ['bpm', 'loop', 'bars']) $(id).disabled = on; };

async function startTransport(withRecord) {
  if (state.playing || recording()) stopTransport();
  // FIX: a double press ran two starts at once and leaked a metronome timer.
  const token = ++state.transport;
  if (!state.hasFont) return fail('Load a SoundFont first');
  const audible = state.tracks.filter((t) => !t.muted);
  if (!withRecord && !audible.length) return status('Nothing to play yet. Record a take first.');
  if (withRecord) {
    if (state.tracks.length + activeParts(state.setup).length > MAX_TRACKS) return fail(`Track limit (${MAX_TRACKS}) reached; delete some first`);
    if (!liveChannels(state.tracks, state.setup, true)) return fail('All 15 melodic channels are used; delete a track first');
    // All drum takes share channel 10, which can only hold one kit at a time.
    const clash = activeParts(state.setup).some((i) => state.setup.parts[i].bank === 128
      && state.tracks.some((t) => t.channel === 9 && (t.program !== state.setup.parts[i].program || (t.source ?? null) !== state.setup.parts[i].source)));
    if (clash) return fail('Drum tracks share channel 10: use the same kit, or delete the other drum track');
  }
  await initAudio();
  await state.ctx.resume();
  await Promise.all([...needed()].map((key) => loadSource(key).catch(fail))); // a missing one plays with the Setup sound
  if (token !== state.transport) return; // superseded by another press or by Stop
  const countIn = withRecord && $('countIn').getAttribute('aria-pressed') === 'true' ? 4 * (60 / bpm()) : 0;
  const lead = state.ctx.currentTime + 0.1;
  state.loop = pressed('loop') ? Number($('bars').value) * 4 * (60 / bpm()) : 0;
  // Recording and loops always start at the top; playback starts at the head.
  if (withRecord || state.cursor >= Math.max(0, ...audible.map(trackDuration))) state.cursor = 0;
  const offset = withRecord || state.loop ? 0 : state.cursor;
  state.startAt = lead + countIn - offset;
  state.latency = audible.length || countIn || state.loop || pressed('metronome')
    ? (state.ctx.outputLatency || state.ctx.baseLatency || 0) : 0;
  beat = countIn ? -4 : Math.ceil(offset / (60 / bpm()) - 1e-6);
  nextBeat = countIn ? lead : state.startAt + beat * (60 / bpm());

  if (withRecord) {
    releaseKeys();
    applyParts();
    state.takes = activeParts(state.setup).map((i) => {
      const preset = presetOf(i);
      return {
        name: preset.name, channel: state.channels[i], bank: preset.bank, program: preset.program, muted: false,
        source: state.setup.parts[i].source,
        fx: state.setup.parts[i].fx,
        events: partState(i).map((d) => ({ t: 0, d })),
        initial: partState(i).length, // the opening mixer state is not replayed by overdubs
      };
    });
  }
  const live = new Set(withRecord ? state.takes.map((t) => t.channel) : []);
  // Never reset a channel you are playing on (drum overdubs share channel 10).
  const events = seekEvents(engineEvents(audible, live), Math.round(offset * state.ctx.sampleRate));
  if (events.length || state.loop) {
    const channels = audible.map((t) => t.channel).filter((c) => !live.has(c));
    // Loop layers play on the live channels too, so stopping must silence those as well.
    if (state.loop) channels.push(...live);
    post({ type: 'play', id: token, events, channels, startAt: state.startAt + offset, loop: Math.round(state.loop * state.ctx.sampleRate) });
  }
  state.playing = true;
  // Sorted melodic notes for the chord display.
  state.playNotes = audible.filter((t) => t.channel !== 9)
    .flatMap((t) => soundingNotes(t.events)) // FIX 1.8.1: include the recorded pedal
   .filter((n) => !state.loop || n.on < state.loop).sort((a, b) => a.on - b.on);
  state.noteAt = 0; state.lastT = 0; state.active = []; state.sounding = [];
  state.songLength = state.loop || Math.max(8, ...state.tracks.map(trackDuration));
  state.loopDirty = false;
  lockWhileRunning(true);
  drawTracks();
  timer = setInterval(scheduleClicks, 25);
  scheduleClicks();
  frame = requestAnimationFrame(animate);
  $('record').setAttribute('aria-pressed', String(withRecord));
  renderParts();
  status(withRecord ? (countIn ? 'Count-in…' : 'Recording. Press Stop when done.') : 'Playing', { quiet: true });
}

function stopTransport() {
  state.transport++; // cancels a start that is still waiting for audio
  clearInterval(timer);
  cancelAnimationFrame(frame);
  const takes = state.takes;
  const replacedFx = new Map(); // for Undo
  let saved = [];
  if (takes) {
    // Close notes and the pedal that are still down, so a saved track never hangs.
    releaseKeys();
    codeNotes.clear();
    setSustain(false);
    state.takes = null;
    saved = takes.filter((t) => t.events.some((e) => (e.d[0] & 0xf0) === 0x90)).map(({ initial, ...take }) => ({
      ...take,
      events: state.loop ? foldLoop(take.events, state.loop, take.channel) : take.events.sort((a, b) => a.t - b.t),
    }));
    // FIX 1.8.1: drum takes could end up with different effects on their one shared
    // channel, and the WAV export then used whichever came last.
    const drum = saved.find((t) => t.channel === 9);
    if (drum) {
      for (const t of state.tracks) if (t.channel === 9) { replacedFx.set(t, t.fx); t.fx = drum.fx; }
    }
    state.tracks.push(...saved);
  }
  if (!state.playing && !takes) return;
  post({ type: 'stop' });
  state.playing = false;
  state.loop = 0;
  lockWhileRunning(false);
  $('record').setAttribute('aria-pressed', 'false');
  state.playNotes = []; state.sounding = []; state.active = [];
  updateChord();
  placeHeads(state.cursor);
  if (!takes) {
    // FIX: playback can change the shared drum channel's kit and mix; restore the live setup.
    applyParts();
    return status('Stopped', { quiet: true });
  }
  tracksChanged();
  renderParts();
  if (!saved.length) return status('Nothing was played, so no track was saved');
  status(`Saved ${saved.length === 1 ? '1 track' : `${saved.length} tracks`}`, {
    label: 'Undo',
    action: () => {
      stopTransport();
      for (const [track, fx] of replacedFx) track.fx = fx;
      state.tracks = state.tracks.filter((t) => !saved.includes(t));
      tracksChanged();
    },
  });
}

// ---- Track list -------------------------------------------------------------
let storeTimer = 0;
function storeTracksSoon() {
  clearTimeout(storeTimer);
  storeTimer = setTimeout(storeTracks, 300);
}
/** Write a delayed change now, before the page goes away. */
const flushTracks = () => { if (storeTimer) storeTracks(); };

function storeTracks() {
  clearTimeout(storeTimer);
  storeTimer = 0;
  // FIX: after a failed read, writing would replace takes we never saw.
  if (state.restoreFailed) return status('New takes are not being saved. Save a MIDI file, then reload.', { error: true });
  dbSet('tracks', state.tracks)
    .then(() => { try { localStorage.removeItem(TRACKS_KEY); } catch { /* blocked */ } })
    .catch(() => {
      // The older database copy must not win over this newer one at the next start.
      dbDelete('tracks').catch(() => {});
      if (!save(TRACKS_KEY, state.tracks)) fail('Browser storage is full or blocked; save a MIDI file to keep your work');
    });
}

/** IndexedDB first; takes saved by earlier versions live in localStorage. */
async function restoreTracks() {
  const stored = await dbGet('tracks').catch(() => { state.restoreFailed = true; return undefined; });
  return sanitizeTracks(stored ?? load(TRACKS_KEY) ?? []);
}

function tracksChanged() {
  storeTracks();
  renderTracks();
  applyParts();
  syncSources();
}

function drawTracks() {
  if ($('view-tracks').hidden) return;
  const css = getComputedStyle(document.documentElement);
  [...$('tracks').children].forEach((li, i) => {
    drawRoll(li.querySelector('canvas'), state.tracks[i].events, state.songLength, css.getPropertyValue(i % 2 ? '--lower' : '--upper'), 240 / bpm());
  });
}

function removeTracks(removed) {
  stopTransport();
  const before = state.tracks;
  state.tracks = before.filter((t) => !removed.includes(t));
  tracksChanged();
  status(removed.length === 1 ? 'Track deleted' : 'All tracks deleted', {
    label: 'Undo',
    action: () => {
      stopTransport();
      // Keep anything recorded since the delete; skip restores whose channel was reused.
      const used = new Set(state.tracks.map((t) => t.channel));
      const back = removed.filter((t) => t.channel === 9 || !used.has(t.channel) || (t.channel = allocChannel(state.tracks, t.bank, removed.map((r) => r.channel))) >= 0);
      state.tracks = [...state.tracks, ...back].sort((a, b) => before.indexOf(a) - before.indexOf(b));
      tracksChanged();
    },
  });
}

function renderTracks() {
  // FIX 1.8.1: opening the Tracks tab during a loop or a take reset the timeline length,
  // so the playback head ran at the wrong speed.
  if (!state.playing && !recording()) state.songLength = Math.max(8, ...state.tracks.map(trackDuration));
  $('tracks').replaceChildren(...state.tracks.map((track) => {
    const li = el('li', `track${track.muted ? ' muted' : ''}`);
    const info = el('div');
    const notes = track.events.filter((e) => (e.d[0] & 0xf0) === 0x90).length;
    info.append(el('div', 'title', track.name), el('div', 'meta', `CH ${track.channel + 1} · ${notes} ${notes === 1 ? 'NOTE' : 'NOTES'} · ${trackDuration(track).toFixed(1)} SEC${own(track.source) ? ` · ${sourceName(track.source)}` : ''}${track.fx ? ` · FX ${track.fx.preset || 'custom'}` : ''}`));
    const lane = el('div', 'lane');
    const canvas = el('canvas');
    canvas.setAttribute('aria-hidden', 'true');
    lane.append(canvas, el('div', 'head'));
    lane.title = 'Tap to set where Play starts';
    lane.addEventListener('click', seek);
    const tools = el('div', 'tools');
    const mute = button('Mute', 'btn small led', () => { stopTransport(); track.muted = !track.muted; tracksChanged(); });
    mute.setAttribute('aria-pressed', String(track.muted));
    tools.append(mute,
      button('Edit', 'btn small', () => editTrack(track)),
      button('MIDI', 'btn small', () => saveMidi([track], fileStem(track.name))),
      button('WAV', 'btn small', () => saveWav([track], fileStem(track.name))),
      button('Delete', 'btn small', () => removeTracks([track])));
    li.append(info, lane, tools);
    return li;
  }));
  $('trackCount').textContent = state.tracks.length;
  renderChordTrack();
  refreshTargets();
  $('empty').hidden = state.tracks.length > 0;
  for (const id of ['saveMidi', 'saveWav', 'clear']) $(id).disabled = !state.tracks.length;
  drawTracks();
  if (!state.playing && !recording()) placeHeads(state.cursor);
}

function editTrack(track) {
  stopTransport();
  releaseKeys();
  editor.open(track, bpm(), (events) => {
    const before = track.events, gen = track.gen;
    // FIX 2.0.0: an edited backing track is now yours, so the next "Add" no longer replaces it.
    const apply = (next, kind) => { stopTransport(); track.events = next; track.gen = kind; tracksChanged(); };
    apply(events, undefined);
    status('Track updated', { label: 'Undo', action: () => apply(before, gen) });
  });
}

/** Short preview of one note while editing. */
function audition(track, { note, vel }) {
  if (!state.node) return;
  resume();
  post({ type: 'preset', channel: track.channel, bank: track.bank, program: track.program, source: own(track.source) });
  send(track.channel, [0x90, note, vel]);
  setTimeout(() => { send(track.channel, [0x80, note, 0]); applyParts(); }, 250);
}

async function importMidi(file) {
  try {
    if (file.size > MAX_MIDI_BYTES) throw new Error('MIDI file is larger than 16 MB');
    const song = parseMidi(await file.arrayBuffer());
    stopTransport();
    const before = state.tracks;
    const tempo = $('bpm').value;
    const apply = (tracks, bpmValue) => { stopTransport(); state.cursor = 0; state.tracks = tracks; $('bpm').value = bpmValue; savePrefs(); sendConfig(); tracksChanged(); };
    apply(sanitizeTracks(song.tracks), song.bpm);
    showTab($('tab-tracks'));
    status(`Imported ${file.name}${song.truncated ? ' (shortened: too long)' : ''}. It replaced your tracks.`, { label: 'Undo', action: () => apply(before, tempo) });
  } catch (err) {
    fail(err);
  }
}

// ---- Export -----------------------------------------------------------------
const fileStem = (s) => s.replace(/[^\p{L}\p{N} _-]+/gu, '').trim().slice(0, 60) || 'track';
const stamp = () => new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');

function download(blob, filename) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 60000);
}

function saveMidi(tracks, stem) {
  download(new Blob([buildMidi(tracks, bpm())], { type: 'audio/midi' }), `${stem}_${stamp()}.mid`);
  status('MIDI file saved');
}

async function saveWav(tracks, stem) {
  if (!state.fontBlob && !state.chip) return fail('Load a SoundFont first');
  if (!tracks.length) return fail('Every track is muted');
  if (state.rendering) return status('A WAV render is already running');
  state.rendering = true;
  const name = `${stem}_${stamp()}.wav`;
  let handle = null;
  if (window.showSaveFilePicker) { // must be asked for while the click is still fresh
    try {
      handle = await showSaveFilePicker({ suggestedName: name, types: [{ description: 'WAV audio', accept: { 'audio/wav': ['.wav'] } }] });
    } catch (err) {
      if (err.name === 'AbortError') { state.rendering = false; return; }
    }
  }
  // FIX 1.8.1: a failed export left an empty file behind. Only an empty file is removed.
  const discard = async () => {
    try { if (handle && (await handle.getFile()).size === 0) await handle.remove?.(); } catch { /* best effort */ }
  };
  const fonts = [];
  try {
    for (const key of new Set(tracks.map((t) => own(t.source)))) {
      if (!key || key.startsWith('chip:')) continue;
      await loadSource(key);
      fonts.push({ key, blob: library.get(key).blob });
    }
  } catch (err) {
    state.rendering = false;
    discard();
    return fail(`WAV not saved: a take's SoundFont could not be loaded (${err.message})`);
  }
  const worker = new Worker(new URL('./render-worker_v2.0.0.js', import.meta.url), { type: 'module' });
  const bar = $('progress');
  bar.hidden = false; bar.value = 0;
  const finish = (message, error) => { worker.terminate(); state.rendering = false; bar.hidden = true; if (error) discard(); status(message, { error }); };
  worker.onmessage = ({ data }) => {
    if (data.progress !== undefined) bar.value = data.progress;
    else if (data.done) {
      if (data.file) download(data.file, name);
      finish('WAV file saved');
    } else finish(data.error, true);
  };
  worker.onerror = () => finish('WAV render failed (the SoundFont may be too large for this device)', true);
  status('Rendering WAV…');
  worker.postMessage({
    font: state.fontBlob, chip: state.chip, fonts, tracks: tracks.map((t) => ({ ...t, source: own(t.source) })), handle,
    options: { bpm: bpm(), sampleRate: Number($('rate').value), bits: Number($('bits').value), gain: Number($('gain').value), reverb: Number($('reverb').value), fx: fxSettings() },
  });
}

// ---- Wiring -----------------------------------------------------------------
const editor = new RollEditor($('editor'), { audition });
const browser = new PresetBrowser($('browser'), (preset) => {
  const i = state.editingPart;
  // FIX: the refusal message was hidden behind the modal; close it so it can be read.
  if (!choosePreset(i, preset)) return $('browser').close();
  if (!state.ctx) return;
  // Short audition so you hear the sound while browsing.
  const channel = state.channels[i];
  const note = preset.bank === 128 ? 38 : 60;
  send(channel, [0x90, note, 90]);
  // FIX: holding any key used to leave the preview note on forever.
  setTimeout(() => {
    const playing = [...held.values()].some((h) => h.sounding.some((s) => s.channel === channel && s.note === note));
    if (!playing) send(channel, [0x80, note, 0]);
  }, 350);
});

// ---- Backing: progressions, bass and drum grooves ---------------------------
const BACKING_KEY = 'web-emu-sf2-midi:backing';
const BACKING_IDS = ['backKey', 'backMode', 'backSection', 'backOrder', 'backPattern', 'backSound', 'backBass', 'backDrums', 'backRepeats', 'backTempo'];
const SOUNDS = [['Piano', 0], ['Electric piano', 4], ['Organ', 16], ['Guitar', 25], ['Strings', 48], ['Synth pad', 89]];
let chosen = 0; // progression id

const saveBacking = () => save(BACKING_KEY, { chosen, ...Object.fromEntries(BACKING_IDS.map((id) => [id, $(id).value])) });

function renderProgressions() {
  const list = listProgressions({ section: $('backSection').value, mode: $('backMode').value, leastFirst: $('backOrder').value === 'rare' });
  const key = Number($('backKey').value);
  if (list.length && !list.some((p) => p.id === chosen)) chosen = list[0].id;
  $('progList').replaceChildren(...list.map((p) => {
    const pick = el('button');
    pick.type = 'button';
    pick.setAttribute('aria-pressed', String(p.id === chosen));
    pick.append(el('span', 'rank', `#${p.rank}`), el('span', 'chords', progressionNames(p, key).join(' – ')),
      el('span', '', p.chords.join(' – ').replaceAll('b', '♭').replaceAll('#', '♯')),
      el('small', '', p.sections.map((s) => SECTIONS[s]).join(' · ')));
    pick.addEventListener('click', () => {
      chosen = p.id;
      for (const b of $('progList').querySelectorAll('button')) b.setAttribute('aria-pressed', String(b === pick));
      saveBacking();
    });
    const li = el('li');
    li.append(pick);
    return li;
  }));
}

/** A style's tempo is only applied when no take of your own would fall out of time. */
function backingInfo() {
  const style = DRUMS[$('backDrums').value];
  const mine = state.tracks.some((t) => !t.gen);
  $('backInfo').textContent = !style ? ''
    : `${style.label}: ${style.bpm} BPM.${mine ? ' Your own takes are here, so the tempo stays as it is.' : ''}`;
  $('backDrumsOnly').disabled = !style;
}

/** Put removed tracks back, on a free channel if theirs has been taken since. */
function rejoin(current, removed) {
  const out = [...current];
  for (const t of removed) {
    if (t.channel !== 9 && out.some((o) => o.channel === t.channel)) t.channel = allocChannel(out, t.bank);
    if (t.channel >= 0 && out.length < MAX_TRACKS) out.push(t);
  }
  return out;
}

function addBacking({ drumsOnly = false, play = false } = {}) {
  if (recording()) return status('Stop recording first', { error: true });
  if (!state.hasFont) return fail('Load a SoundFont first');
  const style = DRUMS[$('backDrums').value];
  const progression = drumsOnly ? null : PROGRESSIONS[chosen];
  if (drumsOnly && !style) return;
  stopTransport();
  releaseKeys();

  const oldBpm = bpm();
  const tempo = style && $('backTempo').value === 'on' && !state.tracks.some((t) => !t.gen) ? style.bpm : oldBpm;
  // A new progression replaces the earlier backing; "Drums only" swaps just the drums.
  const removed = state.tracks.filter((t) => (drumsOnly ? t.gen === 'drums' : t.gen));
  const kept = state.tracks.filter((t) => !removed.includes(t));
  const repeats = Number($('backRepeats').value);
  const longest = Math.max(0, ...kept.map(trackDuration));
  const bars = progression ? progression.chords.length * repeats
    : longest ? Math.max(1, Math.ceil(longest / (240 / tempo) - 0.05)) : 4 * repeats;

  const added = [];
  const make = (gen, name, bank, program, events) => {
    const channel = allocChannel([...kept, ...added], bank);
    if (channel < 0) return false;
    added.push({ name, channel, bank, program, muted: false, source: null, fx: null, gen,
      events: events.map((e) => ({ t: e.t, d: [(e.d[0] & 0xf0) | channel, e.d[1], e.d[2]] })) });
    return true;
  };
  if (progression) {
    const names = progressionNames(progression, Number($('backKey').value)).join(' ');
    const parts = buildBacking({ progression, key: Number($('backKey').value), bpm: tempo, pattern: $('backPattern').value, bars });
    if (!make('chords', `Chords: ${names}`.slice(0, 64), 0, Number($('backSound').value), parts.chords)
      || ($('backBass').value === 'on' && !make('bass', 'Bass', 0, 33, parts.bass))) return fail('All melodic channels are used; delete a track first');
  }
  if (style) {
    make('drums', `Drums: ${style.label}`, 128, 0, buildDrums($('backDrums').value, tempo, bars));
    // Channel 10 holds one kit: join the drum takes that are already there.
    const other = kept.find((t) => t.channel === 9);
    if (other) Object.assign(added.at(-1), { program: other.program, source: other.source ?? null, fx: other.fx ?? null });
  }
  if (kept.length + added.length > MAX_TRACKS) return fail(`Track limit (${MAX_TRACKS}) reached; delete some first`);

  const setTempo = (value) => { $('bpm').value = value; savePrefs(); sendConfig(); };
  setTempo(tempo);
  state.tracks = [...kept, ...added];
  state.cursor = 0;
  tracksChanged();
  backingInfo();
  status(`Added ${added.length === 1 ? '1 track' : `${added.length} tracks`} (${bars} bars)`, {
    label: 'Undo',
    action: () => {
      stopTransport();
      state.tracks = rejoin(state.tracks.filter((t) => !added.includes(t)), removed);
      setTempo(oldBpm);
      tracksChanged();
      backingInfo();
    },
  });
  if (!play) return;
  // A loop would cut the backing to its own length.
  state.setup.loop = false;
  $('loop').setAttribute('aria-pressed', 'false');
  savePrefs();
  showTab($('tab-tracks'));
  startTransport(false).catch(fail);
}

function wireBacking() {
  pitchNames().forEach((name, i) => $('backKey').add(new Option(name, i)));
  for (const [value, label] of Object.entries(SECTIONS)) $('backSection').add(new Option(label, value));
  for (const [value, p] of Object.entries(PATTERNS)) $('backPattern').add(new Option(p.label, value));
  for (const [label, program] of SOUNDS) $('backSound').add(new Option(label, program));
  $('backDrums').add(new Option('None', ''));
  for (const [value, style] of Object.entries(DRUMS)) $('backDrums').add(new Option(`${style.label} · ${style.bpm}`, value));
  const stored = load(BACKING_KEY);
  $('backKey').value = state.setup.key;
  $('backDrums').value = 'pop';
  for (const id of BACKING_IDS) {
    const value = stored?.[id];
    if (typeof value === 'string' && [...$(id).options].some((o) => o.value === value)) $(id).value = value;
  }
  if (Number.isInteger(stored?.chosen) && PROGRESSIONS[stored.chosen]) chosen = stored.chosen;
  renderProgressions();
  for (const id of BACKING_IDS) $(id).addEventListener('change', () => { renderProgressions(); backingInfo(); saveBacking(); });
  $('tab-back').addEventListener('click', backingInfo);
  $('backPlay').addEventListener('click', () => addBacking({ play: true }));
  $('backAdd').addEventListener('click', () => addBacking());
  $('backDrumsOnly').addEventListener('click', () => addBacking({ drumsOnly: true }));
  backingInfo();
}

function showTab(tab) {
  for (const t of document.querySelectorAll('[role=tab]')) {
    t.setAttribute('aria-selected', String(t === tab));
    t.tabIndex = t === tab ? 0 : -1;
    $(t.getAttribute('aria-controls')).hidden = t !== tab;
  }
  drawTracks();
}

/** 2.0.0: arrows, Home and End move between tabs (and do not shift the keyboard octave). */
function wireTabs() {
  const tabs = [...document.querySelectorAll('[role=tab]')];
  for (const t of tabs) t.tabIndex = t.getAttribute('aria-selected') === 'true' ? 0 : -1;
  document.querySelector('[role=tablist]').addEventListener('keydown', (e) => {
    const at = tabs.indexOf(e.target);
    const to = { ArrowLeft: at - 1, ArrowRight: at + 1, Home: 0, End: tabs.length - 1 }[e.key];
    if (at < 0 || to === undefined) return;
    e.preventDefault();
    e.stopPropagation();
    const next = tabs[(to + tabs.length) % tabs.length];
    next.focus();
    next.click();
  });
  $('goRecord').addEventListener('click', () => $('record').click());
  $('goBacking').addEventListener('click', () => $('tab-back').click());
}

function toggle(id, onChange) {
  $(id).addEventListener('click', () => {
    const on = $(id).getAttribute('aria-pressed') !== 'true';
    $(id).setAttribute('aria-pressed', String(on));
    onChange?.(on);
  });
}

const openFile = (file) => (/\.(mid|midi|kar)$/i.test(file.name) ? importMidi(file) : loadFile(file));

function wire() {
  wireTabs();
  $('file').addEventListener('change', (e) => { const f = e.target.files[0]; if (f) { startAudio(); loadFile(f); } e.target.value = ''; });
  const isFile = (e) => e.dataTransfer?.types.includes('Files');
  addEventListener('dragover', (e) => { if (isFile(e)) { e.preventDefault(); document.body.classList.add('dragging'); } });
  addEventListener('dragleave', (e) => { if (!e.relatedTarget) document.body.classList.remove('dragging'); });
  addEventListener('drop', (e) => { document.body.classList.remove('dragging'); if (isFile(e)) { e.preventDefault(); const f = e.dataTransfer.files[0]; if (f) openFile(f); } });
  $('hosted').addEventListener('change', (e) => { const entry = state.hosted[e.target.value]; if (e.target.value && entry) { startAudio(); loadHosted(entry, { keep: { kind: 'hosted', name: entry.name, file: entry.file } }); } e.target.value = ''; });
  for (const [family, chips] of Object.entries(CHIP_GROUPS)) {
    const group = el('optgroup');
    group.label = family;
    for (const [chip, label] of Object.entries(chips)) group.append(new Option(label, chip));
    $('chip').append(group);
  }
  $('srcSelect').addEventListener('change', (e) => { startAudio(); setSource(state.editingPart, e.target.value || null); });
  $('srcFile').addEventListener('change', (e) => { const f = e.target.files[0]; if (f) { startAudio(); openSourceFile(state.editingPart, f); } e.target.value = ''; });
  $('chip').addEventListener('change', (e) => { if (e.target.value) { startAudio(); loadChip(e.target.value, { keep: true }); } e.target.value = ''; });
  $('urlForm').addEventListener('submit', (e) => { e.preventDefault(); const v = $('url').value.trim(); if (v) loadRemote({ url: v }, 'SoundFont', { keep: { kind: 'url', name: 'SoundFont' } }); });
  for (const tab of document.querySelectorAll('[role=tab]')) tab.addEventListener('click', () => showTab(tab));

  for (const b of document.querySelectorAll('[data-mode]')) b.addEventListener('click', () => setMode(b.dataset.mode));
  $('splitDown').addEventListener('click', () => setSplit(state.setup.split - 1));
  $('splitUp').addEventListener('click', () => setSplit(state.setup.split + 1));
  $('splitLearn').addEventListener('click', () => { releaseKeys(); state.learning = !state.learning; renderParts(); if (state.learning) status('Play the lowest key of the upper part'); });
  $('swap').addEventListener('click', () => {
    if (recording()) return;
    releaseKeys();
    state.setup.parts.reverse();
    state.wanted.reverse();
    applyParts(); renderParts(); savePrefs();
  });

  $('enable').addEventListener('click', startAudio);
  $('midi').addEventListener('click', connectMidi);
  $('gain').addEventListener('input', sendConfig);
  $('reverb').addEventListener('input', sendConfig);
  for (const id of PREF_IDS) $(id).addEventListener('change', savePrefs);
  $('octDown').addEventListener('click', () => shiftOctave(-1));
  $('octUp').addEventListener('click', () => shiftOctave(1));
  $('sustain').addEventListener('click', () => setSustain(!state.sustain));
  toggle('hide', (on) => { releaseSource('ptr:'); document.querySelector('.dock').classList.toggle('collapsed', on); $('hide').textContent = on ? 'Show keys' : 'Hide keys'; });
  toggle('metronome', savePrefs);
  toggle('countIn', savePrefs);
  toggle('loop', (on) => { state.setup.loop = on; savePrefs(); });
  $('bars').addEventListener('change', () => { state.setup.bars = Number($('bars').value); savePrefs(); });
  $('midiFile').addEventListener('change', (e) => { const f = e.target.files[0]; if (f) { startAudio(); importMidi(f); } e.target.value = ''; });
  $('panic').addEventListener('click', () => { stopTransport(); releaseAll(); controllers.clear(); latched.clear(); updateChord(); state.bendRange = null; state.learning = false; post({ type: 'panic' }); counts.clear(); applyParts(); });
  $('record').addEventListener('click', () => (recording() ? stopTransport() : startTransport(true).catch(fail)));
  $('play').addEventListener('click', () => startTransport(false).catch(fail));
  // Stop while already stopped returns the head to the start.
  $('stop').addEventListener('click', () => { if (!state.playing && !recording()) { state.cursor = 0; placeHeads(0); } stopTransport(); });
  $('bpm').addEventListener('change', () => { sendConfig(); applyParts(); drawTracks(); renderChordTrack(); }); // delay time and bar lines
  wireFx();
  wireScale();
  wireBacking();
  addEventListener('pagehide', flushTracks);
  document.addEventListener('visibilitychange', () => { if (document.hidden) flushTracks(); });
  // Effect labels on the cards and tracks are refreshed when their tab is opened.
  $('tab-tracks').addEventListener('click', renderTracks);
  $('tab-play').addEventListener('click', renderParts);
  $('copyChart').addEventListener('click', copyChart);
  $('saveMidi').addEventListener('click', () => saveMidi(state.tracks, 'song'));
  $('saveWav').addEventListener('click', () => saveWav(state.tracks.filter((t) => !t.muted), 'mix'));
  $('clear').addEventListener('click', () => removeTracks([...state.tracks]));

  // A mouse or touch click must not leave focus behind, or Space would press the button again.
  addEventListener('click', (e) => { if (e.detail > 0) e.target.closest('button')?.blur(); });
  addEventListener('keydown', (e) => onKey(e, true));
  addEventListener('keyup', (e) => onKey(e, false));
  addEventListener('blur', () => { codeNotes.clear(); releaseSource('key:'); releaseSource('ptr:'); setSustain(false); });
  addEventListener('pointerdown', resume, { capture: true });
  addEventListener('keydown', resume, { capture: true });
  // Keep toasts just above the keyboard dock, whatever its height.
  new ResizeObserver(([dock]) => document.documentElement.style.setProperty('--dock', `${dock.target.offsetHeight}px`)).observe(document.querySelector('.dock'));
  let width = 0;
  new ResizeObserver(() => {
    if (innerWidth === width) return; // ignore height-only changes (mobile URL bar)
    width = innerWidth;
    syncKeyboard();
    drawTracks();
  }).observe(document.body);
}

async function main() {
  console.info(`Web EMU SF2 MIDI v${VERSION}`);
  const stored = load(SETUP_KEY);
  state.setup = sanitizeSetup(stored?.setup);
  for (const id of PREF_IDS) if (typeof stored?.prefs?.[id] === 'string') $(id).value = stored.prefs[id];
  for (const id of ['curve', 'rate', 'bits']) if ($(id).selectedIndex < 0) $(id).selectedIndex = 0;
  for (const id of PREF_TOGGLES) $(id).setAttribute('aria-pressed', String(stored?.prefs?.[id] === true));
  const octave = stored?.prefs?.octave;
  if (Number.isInteger(octave) && octave >= 0 && octave <= 7) state.octave = octave;
  $('loop').setAttribute('aria-pressed', String(state.setup.loop));
  $('bars').value = String(state.setup.bars);
  state.tracks = await restoreTracks(); // before wiring, so a new take cannot be overwritten
  // FIX: pruning after a failed read deleted the SoundFonts that stored takes use.
  if (!state.restoreFailed) pruneFonts();
  wire();
  renderParts();
  renderTracks();
  if (state.restoreFailed) fail('Saved takes could not be read. Reload to try again.');
  state.wanted = state.setup.parts.map(({ bank, program }) => ({ bank, program }));
  await loadManifest();
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw_v2.0.0.js').catch(() => {}); // offline use is optional
  if (!state.loadId) await loadInitial(); // unless the user already picked a font
}

main();
