// app_v1.2.0.js - controller: audio engine, SoundFont loading, input routing
// (Web MIDI / computer keys / touch), recording, export and UI wiring.
import { parseSF2, findPreset } from './sf2_v1.2.0.js';
import { allocChannel, toEngineEvents, trackDuration, sanitizeTracks, buildMidi, MAX_EVENTS, MAX_SECONDS, MAX_TRACKS } from './song_v1.2.0.js';
import { defaultSetup, sanitizeSetup, activeParts, routeKey, drumClash, liveChannels, PART_CC, bendRangeMessages, trackRpn } from './parts_v1.2.0.js';
import { Piano, noteName } from './keyboard_v1.2.0.js';
import { fetchBlob, fetchParts, parseManifest, MAX_FONT_BYTES } from './download_v1.2.0.js';
import { PresetBrowser, drawRoll, toast, el, button, familyOf, presetCode } from './views_v1.2.0.js';

const VERSION = '1.2.0';
const MANIFEST_TIMEOUT_MS = 30000;
const TRACKS_KEY = 'web-emu-sf2-midi:tracks';
const SETUP_KEY = 'web-emu-sf2-midi:setup';
const PREF_IDS = ['gain', 'reverb', 'velocity', 'curve', 'rate', 'bits', 'bpm'];
const $ = (id) => document.getElementById(id);

const state = {
  ctx: null, node: null, ready: null,
  hasFont: false, fontBlob: null, presets: [],
  setup: defaultSetup(), channels: [0, null],
  tracks: [], takes: null, playing: false, startAt: 0, latency: 0, songLength: 1,
  octave: 3, sustain: false, learning: false, editingPart: 0,
  loadId: 0, abort: null, rendering: false,
  transport: 0, pedalled: [], bendRange: null,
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
    await ctx.audioWorklet.addModule(new URL('./worklet_v1.2.0.js', import.meta.url))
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
const sendConfig = () => post({ type: 'config', gain: Number($('gain').value), reverb: Number($('reverb').value) });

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
const presetOf = (i) => findPreset({ presets: state.presets }, state.setup.parts[i].bank, state.setup.parts[i].program);

function save(key, value) {
  try { localStorage.setItem(key, JSON.stringify(value)); return true; } catch { return false; }
}
const load = (key) => { try { return JSON.parse(localStorage.getItem(key)); } catch { return null; } };
// `wanted` keeps the chosen sounds even while a smaller font (the demo) lacks them.
const savePrefs = () => save(SETUP_KEY, { setup: { ...state.setup, parts: state.setup.parts.map((p, i) => ({ ...p, ...state.wanted[i] })) }, prefs: Object.fromEntries(PREF_IDS.map((id) => [id, $(id).value])) });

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
  for (const c of state.pedalled) if (!pedalled.includes(c)) send(c, [0xb0, 64, 0]);
  state.pedalled = pedalled;
  for (const i of activeParts(state.setup)) {
    const preset = presetOf(i);
    post({ type: 'preset', channel: channels[i], bank: preset.bank, program: preset.program });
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
}

function setSplit(note) {
  state.setup.split = Math.min(127, Math.max(1, note));
  releaseKeys();
  renderParts();
  syncKeyboard();
  savePrefs();
}

function stepPreset(i, by) {
  const at = state.presets.indexOf(presetOf(i));
  choosePreset(i, state.presets[(at + by + state.presets.length) % state.presets.length]);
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

function buildPart(i) {
  const { mode, split, parts } = state.setup;
  const part = parts[i];
  const preset = presetOf(i);
  const card = el('article', `part ${i ? 'lower' : 'upper'}`);
  const zone = mode === 'split' ? (i ? `below ${noteName(split)}` : `${noteName(split)} and up`) : mode === 'layer' ? 'all keys' : '';
  const title = el('h2');
  title.append(el('span', '', mode === 'single' ? 'Sound' : PART_NAMES[i]), el('span', '', zone));

  const lcd = button('', 'lcd', () => { state.editingPart = i; browser.open(`${mode === 'single' ? 'Choose a' : PART_NAMES[i]} sound`, state.presets, preset); });
  const code = el('span', 'code');
  code.append(el('span', '', presetCode(preset)), el('span', '', familyOf(preset)));
  lcd.append(code, el('span', 'name', preset.name));
  lcd.disabled = recording();
  lcd.setAttribute('aria-label', `${PART_NAMES[i]} sound: ${preset.name}. Change`);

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
  card.append(title, lcd, row, sliders);
  return card;
}

function renderParts() {
  const { mode, split } = state.setup;
  for (const b of document.querySelectorAll('[data-mode]')) b.setAttribute('aria-pressed', String(b.dataset.mode === mode));
  $('splitCtl').hidden = mode !== 'split';
  $('swap').hidden = mode === 'single';
  $('splitName').textContent = noteName(split);
  $('splitLearn').setAttribute('aria-pressed', String(state.learning));
  $('parts').replaceChildren(...(state.hasFont ? activeParts(state.setup).map(buildPart) : [el('p', 'hint', 'Load a SoundFont in Setup to choose sounds.')]));
}

// ---- SoundFont loading ------------------------------------------------------
async function useFont(blob, label, id) {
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
  state.presets = font.presets.map(({ name, bank, program }) => ({ name, bank, program }));
  state.hasFont = true;
  font.smpl = null;
  post({ type: 'font', buffer, id }, [buffer]);
  // Use the chosen sounds where this font has them, else its nearest preset.
  for (let i = 0; i < 2; i++) {
    Object.assign(state.setup.parts[i], state.wanted[i]);
    const { bank, program } = presetOf(i);
    Object.assign(state.setup.parts[i], { bank, program });
  }
  if (drumClash(state.setup)) state.setup.mode = 'single';
  $('fontBtn').textContent = `${font.name} · ${state.presets.length}`;
  applyParts();
  renderParts();
  syncKeyboard();
  status(`${font.name}: ${state.presets.length} presets ready`);
}

async function loadFile(file) {
  const id = ++state.loadId;
  state.abort?.abort(new Error('Cancelled'));
  try { await useFont(file, file.name, id); } catch (err) { if (id === state.loadId) fail(err); }
}

const busy = () => recording() || state.playing || held.size > 0 || $('browser').open;

/**
 * Load a hosted entry or a URL. With `whenIdle`, the swap waits until nothing is
 * playing, so a background download never cuts you off. Resolves true on success.
 */
async function loadRemote(source, label, { whenIdle = false } = {}) {
  const id = ++state.loadId;
  state.abort?.abort(new Error('Cancelled'));
  const abort = new AbortController();
  state.abort = abort;
  let shown = -1;
  const progress = (text) => { $('fontBtn').textContent = text; };
  const previous = $('fontBtn').textContent;
  try {
    let blob;
    status(`Loading ${label}…`, { quiet: whenIdle });
    if (source.parts) {
      blob = await fetchParts(source.parts, new URL('soundfonts/', location.href), {
        signal: abort.signal,
        onProgress: (f) => { const pc = Math.floor(f * 100); if (pc !== shown) progress(`${label.split(' (')[0]} ${shown = pc}%`); },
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
    await useFont(blob, label, id);
    return id === state.loadId;
  } catch (err) {
    if (id !== state.loadId) return false;
    progress(previous);
    fail(err instanceof TypeError ? 'Network error, or that server does not allow cross-origin downloads' : err);
    return false;
  }
}

const hostedSource = (entry) => (entry.parts ? { parts: entry.parts } : { url: `soundfonts/${entry.file.split('/').map(encodeURIComponent).join('/')}` });
const loadHosted = (entry, options) => loadRemote(hostedSource(entry), entry.name, options);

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
 * Start-up order: a small local font first so you can play at once, then the
 * default (large) one in the background.
 */
async function loadInitial() {
  const main = state.hosted.find((e) => e.default) ?? state.hosted[0];
  const starter = state.hosted.find((e) => e !== main && !e.parts);
  const linked = new URLSearchParams(location.search).get('sf2');
  if (linked) {
    const entry = state.hosted.find((e) => `soundfonts/${e.file}` === linked);
    const mine = state.loadId + 1;
    if (await (entry ? loadHosted(entry) : loadRemote({ url: linked }, 'SoundFont'))) return;
    if (state.loadId !== mine) return; // the user picked something else meanwhile
  }
  if (starter) {
    const mine = state.loadId + 1;
    await loadHosted(starter);
    if (state.loadId !== mine) return;
  }
  if (main && navigator.connection?.saveData) status('Data saver is on: pick FluidR3 in Setup when you want the full sound set');
  else if (main) await loadHosted(main, { whenIdle: Boolean(starter) });
  if (linked) fail('Could not load the linked SoundFont');
  if (!state.hasFont) { $('fontBtn').textContent = 'No SoundFont'; showTab($('tab-setup')); }
}

// ---- Playing ----------------------------------------------------------------
function record(channel, data, timeStamp) {
  const take = state.takes?.find((t) => t.channel === channel);
  if (!take || take.events.length >= MAX_EVENTS) return;
  // Map the input timestamp onto the audio clock, then remove output latency.
  const when = state.ctx.currentTime + (timeStamp - performance.now()) / 1000;
  const raw = when - state.startAt - state.latency;
  // Count-in practice is not part of the take; slightly early downbeats are.
  if (raw < -0.15 && (data[0] & 0xf0) === 0x90) return;
  const t = Math.min(MAX_SECONDS, Math.max(0, raw));
  const prev = take.events.length ? take.events[take.events.length - 1].t : 0;
  take.events.push({ t: Math.max(t, prev), d: [data[0], data[1], data[2]] });
}

const held = new Map(); // physical key -> { sources, sounding: [{channel, note}] }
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
  if (state.hasFont) {
    for (const { part, note } of routeKey(state.setup, key)) {
      const channel = state.channels[part];
      const data = [0x90, note, velocity];
      send(channel, data);
      record(channel, data, timeStamp);
      sounding.push({ channel, note });
    }
  }
  held.set(key, { sources: new Set([source]), sounding });
  piano.paint(key, true);
}

function noteOff(key, source, timeStamp = performance.now()) {
  const entry = held.get(key);
  if (!entry?.sources.delete(source) || entry.sources.size) return;
  held.delete(key);
  for (const { channel, note } of entry.sounding) {
    const data = [0x80, note, 0];
    send(channel, data);
    record(channel, data, timeStamp);
  }
  piano.paint(key, false);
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
    choosePreset(0, state.presets.find((p) => p.bank === state.setup.parts[0].bank && p.program === d1));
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
  for (const key of held.keys()) piano.paint(key, true);
  $('range').textContent = `${noteName(first)}–${noteName(last)}`;
}

function shiftOctave(by) {
  const next = Math.min(7, Math.max(0, state.octave + by));
  if (next === state.octave) return;
  state.octave = next;
  syncKeyboard();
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
  if (recording() && now - state.startAt >= MAX_SECONDS) stopTransport();
}

function animate() {
  const t = state.ctx.currentTime - state.startAt;
  const shown = t < 0 ? `-${Math.ceil(-t / (60 / bpm()))}` : `${Math.floor(t / 60)}:${(t % 60).toFixed(1).padStart(4, '0')}`;
  $('time').textContent = shown;
  if (recording() && t > state.songLength) { state.songLength = Math.ceil(t / 8 + 0.5) * 8; drawTracks(); }
  const left = `${Math.min(100, Math.max(0, (t / state.songLength) * 100))}%`;
  for (const head of document.querySelectorAll('.head')) head.style.left = left;
  frame = requestAnimationFrame(animate);
}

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
      && state.tracks.some((t) => t.channel === 9 && t.program !== state.setup.parts[i].program));
    if (clash) return fail('Drum tracks share channel 10: use the same kit, or delete the other drum track');
  }
  await initAudio();
  await state.ctx.resume();
  if (token !== state.transport) return; // superseded by another press or by Stop
  const countIn = withRecord && $('countIn').getAttribute('aria-pressed') === 'true' ? 4 * (60 / bpm()) : 0;
  const lead = state.ctx.currentTime + 0.1;
  state.startAt = lead + countIn;
  state.latency = audible.length || countIn || $('metronome').getAttribute('aria-pressed') === 'true'
    ? (state.ctx.outputLatency || state.ctx.baseLatency || 0) : 0;
  nextBeat = lead;
  beat = countIn ? -4 : 0;

  if (withRecord) {
    releaseKeys();
    applyParts();
    state.takes = activeParts(state.setup).map((i) => {
      const preset = presetOf(i);
      return {
        name: preset.name, channel: state.channels[i], bank: preset.bank, program: preset.program, muted: false,
        events: partState(i).map((d) => ({ t: 0, d })),
      };
    });
  }
  const live = new Set(withRecord ? state.takes.map((t) => t.channel) : []);
  // Never reset a channel you are playing on (drum overdubs share channel 10).
  const events = toEngineEvents(audible, state.ctx.sampleRate)
    .filter((e) => !(e.setup && live.has(e.preset ? e.preset[0] : e.data[0] & 15)));
  if (events.length) {
    post({ type: 'play', id: token, events, channels: audible.map((t) => t.channel).filter((c) => !live.has(c)), startAt: state.startAt });
  }
  state.playing = true;
  state.songLength = Math.max(8, ...state.tracks.map(trackDuration));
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
  let saved = [];
  if (takes) {
    // Close notes and the pedal that are still down, so a saved track never hangs.
    releaseKeys();
    codeNotes.clear();
    setSustain(false);
    state.takes = null;
    saved = takes.filter((t) => t.events.some((e) => (e.d[0] & 0xf0) === 0x90));
    state.tracks.push(...saved);
  }
  if (!state.playing && !takes) return;
  post({ type: 'stop' });
  state.playing = false;
  $('record').setAttribute('aria-pressed', 'false');
  for (const head of document.querySelectorAll('.head')) head.style.left = '0';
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
    action: () => { stopTransport(); state.tracks = state.tracks.filter((t) => !saved.includes(t)); tracksChanged(); },
  });
}

// ---- Track list -------------------------------------------------------------
function tracksChanged() {
  if (!save(TRACKS_KEY, state.tracks)) fail('Browser storage is full or blocked; save a MIDI file to keep your work');
  renderTracks();
  applyParts();
}

function drawTracks() {
  if ($('view-tracks').hidden) return;
  const css = getComputedStyle(document.documentElement);
  [...$('tracks').children].forEach((li, i) => {
    drawRoll(li.querySelector('canvas'), state.tracks[i].events, state.songLength, css.getPropertyValue(i % 2 ? '--lower' : '--upper'));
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
  state.songLength = Math.max(8, ...state.tracks.map(trackDuration));
  $('tracks').replaceChildren(...state.tracks.map((track) => {
    const li = el('li', `track${track.muted ? ' muted' : ''}`);
    const info = el('div');
    const notes = track.events.filter((e) => (e.d[0] & 0xf0) === 0x90).length;
    info.append(el('div', 'title', track.name), el('div', 'meta', `CH ${track.channel + 1} · ${notes} ${notes === 1 ? 'NOTE' : 'NOTES'} · ${trackDuration(track).toFixed(1)}S`));
    const lane = el('div', 'lane');
    const canvas = el('canvas');
    canvas.setAttribute('aria-hidden', 'true');
    lane.append(canvas, el('div', 'head'));
    const tools = el('div', 'tools');
    const mute = button('Mute', 'btn small led', () => { stopTransport(); track.muted = !track.muted; tracksChanged(); });
    mute.setAttribute('aria-pressed', String(track.muted));
    tools.append(mute,
      button('MIDI', 'btn small', () => saveMidi([track], fileStem(track.name))),
      button('WAV', 'btn small', () => saveWav([track], fileStem(track.name))),
      button('Delete', 'btn small', () => removeTracks([track])));
    li.append(info, lane, tools);
    return li;
  }));
  $('trackCount').textContent = state.tracks.length;
  $('empty').hidden = state.tracks.length > 0;
  for (const id of ['saveMidi', 'saveWav', 'clear']) $(id).disabled = !state.tracks.length;
  drawTracks();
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

function saveWav(tracks, stem) {
  if (!state.fontBlob) return fail('Load a SoundFont first');
  if (!tracks.length) return fail('Every track is muted');
  if (state.rendering) return status('A WAV render is already running');
  state.rendering = true;
  const worker = new Worker(new URL('./render-worker_v1.2.0.js', import.meta.url), { type: 'module' });
  const bar = $('progress');
  bar.hidden = false; bar.value = 0;
  const finish = (message, error) => { worker.terminate(); state.rendering = false; bar.hidden = true; status(message, { error }); };
  worker.onmessage = ({ data }) => {
    if (data.progress !== undefined) bar.value = data.progress;
    else if (data.blob) { download(data.blob, `${stem}_${stamp()}.wav`); finish('WAV file saved'); }
    else finish(data.error, true);
  };
  worker.onerror = () => finish('WAV render failed (the SoundFont may be too large for this device)', true);
  status('Rendering WAV…');
  worker.postMessage({
    font: state.fontBlob, tracks,
    options: { sampleRate: Number($('rate').value), bits: Number($('bits').value), gain: Number($('gain').value), reverb: Number($('reverb').value) },
  });
}

// ---- Wiring -----------------------------------------------------------------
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

function showTab(tab) {
  for (const t of document.querySelectorAll('[role=tab]')) {
    t.setAttribute('aria-selected', String(t === tab));
    $(t.getAttribute('aria-controls')).hidden = t !== tab;
  }
  drawTracks();
}

function toggle(id, onChange) {
  $(id).addEventListener('click', () => {
    const on = $(id).getAttribute('aria-pressed') !== 'true';
    $(id).setAttribute('aria-pressed', String(on));
    onChange?.(on);
  });
}

function wire() {
  $('file').addEventListener('change', (e) => { const f = e.target.files[0]; if (f) { startAudio(); loadFile(f); } e.target.value = ''; });
  const isFile = (e) => e.dataTransfer?.types.includes('Files');
  addEventListener('dragover', (e) => { if (isFile(e)) { e.preventDefault(); document.body.classList.add('dragging'); } });
  addEventListener('dragleave', (e) => { if (!e.relatedTarget) document.body.classList.remove('dragging'); });
  addEventListener('drop', (e) => { document.body.classList.remove('dragging'); if (isFile(e)) { e.preventDefault(); const f = e.dataTransfer.files[0]; if (f) loadFile(f); } });
  $('hosted').addEventListener('change', (e) => { const entry = state.hosted[e.target.value]; if (e.target.value && entry) { startAudio(); loadHosted(entry); } e.target.value = ''; });
  $('urlForm').addEventListener('submit', (e) => { e.preventDefault(); const v = $('url').value.trim(); if (v) loadRemote({ url: v }, 'SoundFont'); });
  for (const tab of document.querySelectorAll('[role=tab]')) tab.addEventListener('click', () => showTab(tab));
  $('fontBtn').addEventListener('click', () => showTab($('tab-setup')));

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
  toggle('metronome');
  toggle('countIn');
  $('panic').addEventListener('click', () => { stopTransport(); releaseAll(); controllers.clear(); state.bendRange = null; state.learning = false; post({ type: 'panic' }); applyParts(); });
  $('record').addEventListener('click', () => (recording() ? stopTransport() : startTransport(true).catch(fail)));
  $('play').addEventListener('click', () => startTransport(false).catch(fail));
  $('stop').addEventListener('click', stopTransport);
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
  state.tracks = sanitizeTracks(load(TRACKS_KEY) ?? []);
  wire();
  renderParts();
  renderTracks();
  state.wanted = state.setup.parts.map(({ bank, program }) => ({ bank, program }));
  await loadManifest();
  if (!state.loadId) await loadInitial(); // unless the user already picked a font
}

main();
