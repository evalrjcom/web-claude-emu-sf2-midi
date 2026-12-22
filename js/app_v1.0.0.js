// app_v1.0.0.js - UI, input (Web MIDI / computer keyboard / touch), recording and export.
import { parseSF2, findPreset } from './sf2_v1.0.0.js';
import { allocChannel, toEngineEvents, trackDuration, sanitizeTracks, buildMidi, MAX_EVENTS, MAX_SECONDS } from './song_v1.0.0.js';

const VERSION = '1.0.0';
const MAX_FONT_BYTES = 1024 ** 3;
const IDLE_TIMEOUT_MS = 30000;
const STORE_KEY = 'web-emu-sf2-midi:tracks';
const $ = (id) => document.getElementById(id);

const state = {
  ctx: null, node: null, ready: null,
  font: null, fontBlob: null, presets: [], preset: null,
  tracks: [], take: null, playing: false, startAt: 0, latency: 0,
  octave: 3, sustain: false, liveChannel: 0, loadId: 0, abort: null, rendering: false,
};
// Mirror of live controller state, written into the start of every take.
const controllers = new Map();

function status(message, isError = false) {
  const el = $('status');
  el.textContent = message;
  el.classList.toggle('error', isError);
}

// ---- Audio engine -----------------------------------------------------------
function initAudio() {
  state.ready ??= (async () => {
    if (!window.AudioWorkletNode) throw new Error('This browser has no AudioWorklet (HTTPS or localhost is required)');
    const ctx = new AudioContext({ latencyHint: 'interactive' });
    await ctx.audioWorklet.addModule(new URL('./worklet_v1.0.0.js', import.meta.url));
    const node = new AudioWorkletNode(ctx, 'sf2-synth', { numberOfInputs: 0, outputChannelCount: [2] });
    node.connect(ctx.destination);
    node.port.onmessage = ({ data }) => {
      if (data.type === 'voices') $('voices').textContent = `${data.count} voices`;
      else if (data.type === 'ended' && state.playing && !state.take) stopTransport();
      else if (data.type === 'error') status(data.message, true);
    };
    node.onprocessorerror = () => status('The audio engine crashed. Reload the page.', true);
    ctx.onstatechange = () => { $('enable').hidden = ctx.state === 'running'; };
    state.ctx = ctx;
    state.node = node;
    sendConfig();
    $('enable').hidden = ctx.state === 'running';
  })().catch((err) => { state.ready = null; status(err.message, true); throw err; });
  return state.ready;
}

const post = (msg, transfer) => state.node?.port.postMessage(msg, transfer ?? []);
const resume = () => { if (state.ctx && state.ctx.state !== 'running') state.ctx.resume().catch(() => {}); };
const sendConfig = () => post({ type: 'config', gain: Number($('gain').value), reverb: Number($('reverb').value) });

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
  state.fontBlob = blob; // re-read on demand for WAV export, so no second copy stays in memory
  state.font = font;
  state.presets = font.presets.map(({ name, bank, program }) => ({ name, bank, program }));
  font.smpl = null;
  post({ type: 'font', buffer, id }, [buffer]);
  fillPresets();
  renderTracks();
  status(`${font.name}: ${state.presets.length} presets ready`);
}

async function loadFile(file) {
  const id = ++state.loadId;
  state.abort?.abort();
  try { await useFont(file, file.name, id); } catch (err) { status(err.message, true); }
}

/** Streamed download with an idle timeout and size cap. */
async function loadUrl(input, label) {
  const id = ++state.loadId;
  state.abort?.abort();
  const abort = new AbortController();
  state.abort = abort;
  let timer;
  const arm = () => { clearTimeout(timer); timer = setTimeout(() => abort.abort(new Error('Download timed out')), IDLE_TIMEOUT_MS); };
  try {
    const url = new URL(input, location.href);
    if (url.protocol !== 'https:' && url.origin !== location.origin) throw new Error('Only https:// URLs are allowed');
    status(`Downloading ${label}…`);
    arm();
    const res = await fetch(url, { signal: abort.signal, credentials: url.origin === location.origin ? 'same-origin' : 'omit' });
    if (res.status === 429) throw new Error('The server is rate limiting requests; try again later');
    if (!res.ok || !res.body) throw new Error(`Download failed (HTTP ${res.status})`);
    const total = Number(res.headers.get('content-length')) || 0;
    if (total > MAX_FONT_BYTES) throw new Error('SoundFont is larger than 1 GB');
    const reader = res.body.getReader();
    const parts = [];
    let size = 0;
    let shown = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      arm();
      size += value.length;
      if (size > MAX_FONT_BYTES) { abort.abort(); throw new Error('SoundFont is larger than 1 GB'); }
      parts.push(value);
      if (size - shown > 1 << 20) { shown = size; status(`Downloading ${label}: ${(size / 1048576).toFixed(0)} MB`); }
    }
    await useFont(new Blob(parts), label, id);
  } catch (err) {
    if (id !== state.loadId) return;
    const why = abort.signal.reason?.message || (err instanceof TypeError ? 'Network error, or that server does not allow cross-origin downloads' : err.message);
    status(why, true);
  } finally {
    clearTimeout(timer);
  }
}

/** soundfonts/index.json lists the fonts published with the site. */
async function loadManifest() {
  const select = $('hosted');
  select.replaceChildren(new Option('Hosted fonts…', ''));
  try {
    const res = await fetch('soundfonts/index.json', { cache: 'no-cache', signal: AbortSignal.timeout(IDLE_TIMEOUT_MS) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const list = await res.json();
    for (const item of Array.isArray(list) ? list : []) {
      if (typeof item?.file !== 'string' || !/^[\w .()-]+\.sf2$/i.test(item.file)) continue;
      select.add(new Option(String(item.name || item.file).slice(0, 80), `soundfonts/${encodeURIComponent(item.file)}`));
    }
  } catch {
    select.add(new Option('(no manifest)', ''));
  }
  return select.options.length > 1 ? select.options[1].value : '';
}

// ---- Presets ----------------------------------------------------------------
function fillPresets() {
  const select = $('preset');
  select.replaceChildren(...state.presets.map((p, i) => new Option(`${String(p.bank).padStart(3, '0')}:${String(p.program).padStart(3, '0')}  ${p.name}`, i)));
  select.disabled = false;
  choosePreset(0);
}

function choosePreset(index) {
  const preset = state.presets[index];
  if (!preset || state.take) return;
  releaseAll();
  state.preset = preset;
  $('preset').value = String(index);
  updateLiveChannel();
}

/** Live playing uses the channel the next take will get, so it sounds identical on playback. */
function updateLiveChannel() {
  if (!state.preset || state.take) return;
  let channel = allocChannel(state.tracks, state.preset.bank);
  if (channel < 0) channel = 15;
  if (channel !== state.liveChannel) { releaseAll(); state.liveChannel = channel; }
  post({ type: 'preset', channel, bank: state.preset.bank, program: state.preset.program });
  for (const [, d] of controllers) post({ type: 'midi', data: [d[0] | channel, d[1], d[2]] });
}

// ---- Live input -------------------------------------------------------------
/** All input funnels through here: remap to the live channel, play, and record. */
function emit(type, d1, d2, timeStamp = performance.now()) {
  if (type === 0xb0 || type === 0xd0 || type === 0xe0) controllers.set(type === 0xb0 ? `cc${d1}` : type, [type, d1, d2]);
  post({ type: 'midi', data: [type | state.liveChannel, d1, d2] });
  record([type, d1, d2], timeStamp);
}

function record(data, timeStamp) {
  const take = state.take;
  if (!take || take.events.length >= MAX_EVENTS) return;
  // Map the input timestamp onto the audio clock, then remove output latency.
  const when = state.ctx.currentTime + (timeStamp - performance.now()) / 1000;
  const t = Math.min(MAX_SECONDS, Math.max(0, when - state.startAt - state.latency));
  const prev = take.events.length ? take.events[take.events.length - 1].t : 0;
  take.events.push({ t: Math.max(t, prev), d: data });
}

const held = new Map(); // note -> Set of sources, so two inputs can share a key
function noteOn(note, velocity, source, timeStamp) {
  if (note < 0 || note > 127) return;
  resume();
  let sources = held.get(note);
  if (!sources) held.set(note, (sources = new Set()));
  sources.add(source);
  emit(0x90, note, velocity, timeStamp);
  paintKey(note, true);
}

function noteOff(note, source, timeStamp) {
  const sources = held.get(note);
  if (!sources?.delete(source) || sources.size) return;
  held.delete(note);
  emit(0x80, note, 0, timeStamp);
  paintKey(note, false);
}

function releaseSource(prefix) {
  for (const [note, sources] of [...held]) for (const s of [...sources]) if (s.startsWith(prefix)) noteOff(note, s);
}

function releaseAll() {
  releaseSource('');
  if (state.sustain) setSustain(false);
}

function setSustain(on) {
  if (state.sustain === on) return;
  state.sustain = on;
  $('sustain').setAttribute('aria-pressed', String(on));
  emit(0xb0, 64, on ? 127 : 0);
}

// ---- Web MIDI ---------------------------------------------------------------
async function connectMidi() {
  if (!navigator.requestMIDIAccess) return status('Web MIDI is not available in this browser (try Chrome, Edge or Firefox)', true);
  initAudio().then(resume).catch(() => {});
  try {
    const access = await navigator.requestMIDIAccess({ sysex: false });
    const bind = () => {
      const inputs = [...access.inputs.values()].filter((i) => i.state === 'connected');
      for (const input of inputs) input.onmidimessage = onMidi;
      $('midiInfo').textContent = inputs.length ? inputs.map((i) => i.name).join(', ') : 'No MIDI device';
    };
    access.onstatechange = (e) => {
      if (e.port.type === 'input' && e.port.state === 'disconnected') releaseSource(`midi:${e.port.id}:`);
      bind();
    };
    bind();
  } catch {
    status('MIDI access was denied', true);
  }
}

function onMidi(e) {
  const [st, d1 = 0, d2 = 0] = e.data;
  if (st >= 0xf0) return; // system messages
  const type = st & 0xf0;
  const source = `midi:${e.target.id}:${st & 15}`;
  if (type === 0x90 && d2 > 0) noteOn(d1, d2, source, e.timeStamp);
  else if (type === 0x80 || type === 0x90) noteOff(d1, source, e.timeStamp);
  else if (type === 0xc0) {
    const i = state.presets.indexOf(findPreset({ presets: state.presets }, state.preset?.bank ?? 0, d1));
    if (!state.take) choosePreset(i);
  } else if (type === 0xb0 && d1 === 64) {
    state.sustain = d2 >= 64;
    $('sustain').setAttribute('aria-pressed', String(state.sustain));
    emit(type, d1, d2, e.timeStamp);
  } else if (type === 0xb0 && (d1 === 0 || d1 === 32)) {
    return; // bank select would desync the preset menu and the saved track
  } else emit(type, d1, d2, e.timeStamp);
}

// ---- Computer keyboard ------------------------------------------------------
const KEYMAP = new Map();
['KeyZ', 'KeyS', 'KeyX', 'KeyD', 'KeyC', 'KeyV', 'KeyG', 'KeyB', 'KeyH', 'KeyN', 'KeyJ', 'KeyM'].forEach((c, i) => KEYMAP.set(c, i));
['KeyQ', 'Digit2', 'KeyW', 'Digit3', 'KeyE', 'KeyR', 'Digit5', 'KeyT', 'Digit6', 'KeyY', 'Digit7', 'KeyU', 'KeyI', 'Digit9', 'KeyO', 'Digit0', 'KeyP'].forEach((c, i) => KEYMAP.set(c, 12 + i));
const codeNotes = new Map();
const baseNote = () => (state.octave + 1) * 12;

function onKey(e, down) {
  if (e.ctrlKey || e.metaKey || e.altKey || e.target.closest?.('input:not([type=range]):not([type=checkbox]), select, textarea')) return;
  if (e.code === 'Space') { e.preventDefault(); if (!e.repeat) setSustain(down); return; }
  if (down && (e.code === 'ArrowLeft' || e.code === 'ArrowRight') && e.target.type !== 'range') {
    e.preventDefault(); shiftOctave(e.code === 'ArrowLeft' ? -1 : 1); return;
  }
  const offset = KEYMAP.get(e.code);
  if (offset === undefined) return;
  e.preventDefault();
  if (down) {
    if (e.repeat || codeNotes.has(e.code)) return;
    const note = baseNote() + offset;
    codeNotes.set(e.code, note);
    noteOn(note, Number($('velocity').value), `key:${e.code}`);
  } else if (codeNotes.has(e.code)) {
    noteOff(codeNotes.get(e.code), `key:${e.code}`);
    codeNotes.delete(e.code);
  }
}

// ---- On-screen piano --------------------------------------------------------
const keys = new Map();
const BLACK = new Set([1, 3, 6, 8, 10]);
function buildPiano() {
  releaseSource('ptr:');
  keys.clear();
  const piano = $('piano');
  const span = piano.clientWidth < 600 ? 13 : 25;
  const notes = Array.from({ length: span }, (_, i) => baseNote() + i).filter((n) => n <= 127);
  const width = 100 / notes.filter((n) => !BLACK.has(n % 12)).length;
  let white = 0;
  piano.replaceChildren(...notes.map((note) => {
    const el = document.createElement('div');
    const black = BLACK.has(note % 12);
    el.className = `key ${black ? 'black' : 'white'}`;
    el.dataset.note = note;
    // CSSOM assignment is allowed by the style-src CSP (unlike style attributes).
    el.style.left = `${black ? white * width - width * 0.3 : white++ * width}%`;
    el.style.width = `${black ? width * 0.6 : width}%`;
    if (held.has(note)) el.classList.add('down');
    keys.set(note, el);
    return el;
  }));
  const name = (n) => `${['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'][n % 12]}${Math.floor(n / 12) - 1}`;
  $('octave').textContent = `${name(notes[0])}–${name(notes[notes.length - 1])}`;
}
const paintKey = (note, on) => keys.get(note)?.classList.toggle('down', on);

function shiftOctave(by) {
  const next = Math.min(7, Math.max(0, state.octave + by));
  if (next === state.octave) return;
  state.octave = next;
  buildPiano();
}

function wirePiano() {
  const piano = $('piano');
  const pointers = new Map();
  const move = (e) => {
    const el = document.elementFromPoint(e.clientX, e.clientY);
    const note = el?.parentElement === piano ? Number(el.dataset.note) : null;
    if (pointers.get(e.pointerId) === note) return;
    const old = pointers.get(e.pointerId);
    if (old != null) noteOff(old, `ptr:${e.pointerId}`);
    pointers.set(e.pointerId, note);
    if (note != null) {
      const box = el.getBoundingClientRect(); // lower on the key = louder
      const depth = Math.min(1, Math.max(0, (e.clientY - box.top) / box.height));
      noteOn(note, Math.round(Number($('velocity').value) * (0.55 + 0.45 * depth)), `ptr:${e.pointerId}`);
    }
  };
  const up = (e) => {
    const note = pointers.get(e.pointerId);
    if (note != null) noteOff(note, `ptr:${e.pointerId}`);
    pointers.delete(e.pointerId);
  };
  piano.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    piano.setPointerCapture(e.pointerId);
    pointers.set(e.pointerId, null);
    move(e);
  });
  piano.addEventListener('pointermove', (e) => { if (pointers.has(e.pointerId)) move(e); });
  for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) piano.addEventListener(type, up);
  piano.addEventListener('contextmenu', (e) => e.preventDefault());
}

// ---- Transport --------------------------------------------------------------
let clock = 0;
let nextBeat = 0;
let beat = 0;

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

function tick() {
  const now = state.ctx.currentTime;
  const t = Math.max(0, now - state.startAt);
  $('time').textContent = `${Math.floor(t / 60)}:${(t % 60).toFixed(1).padStart(4, '0')}`;
  if ($('metronome').checked) {
    const spb = 60 / Math.min(300, Math.max(20, Number($('bpm').value) || 120));
    if (nextBeat < now - spb) { beat = Math.ceil((now - state.startAt) / spb); nextBeat = state.startAt + beat * spb; }
    while (nextBeat < now + 0.15) { click(Math.max(nextBeat, now), beat % 4 === 0); beat++; nextBeat += spb; }
  }
  if (state.take && t >= MAX_SECONDS) stopTransport();
}

async function startTransport(recording) {
  if (state.playing || state.take) stopTransport();
  if (!state.font) return status('Load a SoundFont first', true);
  if (recording && allocChannel(state.tracks, state.preset.bank) < 0) return status('All 15 melodic channels are used; delete a track first', true);
  // All drum takes share MIDI channel 10, which can only hold one kit at a time.
  if (recording && state.preset.bank === 128 && state.tracks.some((t) => t.channel === 9 && t.program !== state.preset.program)) {
    return status('Drum tracks share channel 10: use the same kit, or delete the other drum track', true);
  }
  await initAudio();
  await state.ctx.resume();
  const audible = state.tracks.filter((t) => !t.muted);
  if (!recording && !audible.length) return status('Nothing to play yet');
  state.startAt = state.ctx.currentTime + 0.1;
  state.latency = audible.length || $('metronome').checked ? (state.ctx.outputLatency || state.ctx.baseLatency || 0) : 0;
  nextBeat = state.startAt; beat = 0;
  if (recording) {
    updateLiveChannel();
    const { bank, program, name } = state.preset;
    state.take = { name: `${state.tracks.length + 1}. ${name}`, channel: state.liveChannel, bank, program, muted: false, events: [] };
    for (const [, d] of controllers) state.take.events.push({ t: 0, d: [...d] });
  }
  const channels = audible.map((t) => t.channel).filter((c) => !recording || c !== state.liveChannel);
  // An overdub on the shared drum channel must not reset the controllers you are playing with.
  const events = toEngineEvents(audible, state.ctx.sampleRate)
    .filter((e) => !(recording && e.frame === 0
      && (e.preset?.[0] === state.liveChannel || (e.data?.[1] === 121 && (e.data[0] & 15) === state.liveChannel))));
  if (events.length) post({ type: 'play', events, channels, startAt: state.startAt });
  state.playing = true;
  clock = setInterval(tick, 50);
  $('record').classList.toggle('on', recording);
  $('preset').disabled = recording;
  status(recording ? 'Recording… press Stop when done' : 'Playing');
}

function stopTransport() {
  clearInterval(clock);
  const take = state.take;
  if (take) {
    // Close notes and the pedal that are still down, so the saved track never hangs.
    const now = performance.now();
    for (const note of held.keys()) record([0x80, note, 0], now);
    if (state.sustain) record([0xb0, 64, 0], now);
    state.take = null;
    if (take.events.some((e) => (e.d[0] & 0xf0) === 0x90)) state.tracks.push(take);
  }
  post({ type: 'stop' });
  if (state.playing) status('Stopped');
  state.playing = false;
  $('record').classList.remove('on');
  $('preset').disabled = !state.font;
  if (take) { tracksChanged(); status('Take saved'); }
}

// ---- Track list and persistence ---------------------------------------------
function tracksChanged() {
  try { localStorage.setItem(STORE_KEY, JSON.stringify(state.tracks)); }
  catch { status('Browser storage is full or blocked; save a MIDI file to keep your work', true); }
  renderTracks();
  updateLiveChannel();
}

function button(label, onClick) {
  const b = document.createElement('button');
  b.type = 'button';
  b.textContent = label;
  b.addEventListener('click', onClick);
  return b;
}

function renderTracks() {
  $('tracks').replaceChildren(...state.tracks.map((track, i) => {
    const li = document.createElement('li');
    const row = document.createElement('div');
    row.className = 'row';
    const name = document.createElement('span');
    name.className = 'name';
    const notes = track.events.filter((e) => (e.d[0] & 0xf0) === 0x90).length;
    name.textContent = `${track.name} · ch ${track.channel + 1} · ${notes} notes · ${trackDuration(track).toFixed(1)} s`;
    const mute = button('Mute', () => { stopTransport(); track.muted = !track.muted; tracksChanged(); });
    mute.setAttribute('aria-pressed', String(track.muted));
    row.append(name, mute,
      button('MIDI', () => saveMidi([track], fileStem(track.name))),
      button('WAV', () => saveWav([track], fileStem(track.name))),
      button('Delete', () => { if (confirm(`Delete "${track.name}"?`)) { stopTransport(); state.tracks.splice(i, 1); tracksChanged(); } }));
    li.append(row);
    return li;
  }));
  $('empty').hidden = state.tracks.length > 0;
  for (const id of ['saveMidi', 'saveWav', 'clear']) $(id).disabled = !state.tracks.length;
}

// ---- Export -----------------------------------------------------------------
const fileStem = (s) => s.replace(/[^\p{L}\p{N} ._-]+/gu, '').trim().slice(0, 60) || 'track';
const stamp = () => new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');

function download(blob, filename) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 60000);
}

function saveMidi(tracks, stem) {
  download(new Blob([buildMidi(tracks, Number($('bpm').value))], { type: 'audio/midi' }), `${stem}_${stamp()}.mid`);
  status('MIDI file saved');
}

function saveWav(tracks, stem) {
  if (!state.fontBlob) return status('Load a SoundFont first', true);
  if (!tracks.length) return status('Every track is muted', true);
  if (state.rendering) return status('A WAV render is already running');
  state.rendering = true;
  const worker = new Worker(new URL('./render-worker_v1.0.0.js', import.meta.url), { type: 'module' });
  const bar = $('progress');
  bar.hidden = false; bar.value = 0;
  const finish = (message, isError) => { worker.terminate(); state.rendering = false; bar.hidden = true; status(message, isError); };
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
function wire() {
  $('file').addEventListener('change', (e) => { const f = e.target.files[0]; if (f) { initAudio().then(resume).catch(() => {}); loadFile(f); } e.target.value = ''; });
  addEventListener('dragover', (e) => e.preventDefault());
  addEventListener('drop', (e) => { e.preventDefault(); const f = e.dataTransfer?.files[0]; if (f) loadFile(f); });
  $('hosted').addEventListener('change', (e) => { const o = e.target.selectedOptions[0]; if (o.value) loadUrl(o.value, o.text); });
  $('urlForm').addEventListener('submit', (e) => { e.preventDefault(); const v = $('url').value.trim(); if (v) loadUrl(v, 'SoundFont'); });
  $('preset').addEventListener('change', (e) => { choosePreset(Number(e.target.value)); e.target.blur(); });
  $('enable').addEventListener('click', () => initAudio().then(resume).catch(() => {}));
  $('midi').addEventListener('click', connectMidi);
  $('gain').addEventListener('input', sendConfig);
  $('reverb').addEventListener('input', sendConfig);
  $('octDown').addEventListener('click', () => shiftOctave(-1));
  $('octUp').addEventListener('click', () => shiftOctave(1));
  $('sustain').addEventListener('click', () => setSustain(!state.sustain));
  $('panic').addEventListener('click', () => { stopTransport(); releaseAll(); controllers.clear(); post({ type: 'panic' }); updateLiveChannel(); });
  $('record').addEventListener('click', () => startTransport(true).catch((err) => status(err.message, true)));
  $('play').addEventListener('click', () => startTransport(false).catch((err) => status(err.message, true)));
  $('stop').addEventListener('click', stopTransport);
  $('saveMidi').addEventListener('click', () => saveMidi(state.tracks, 'song'));
  $('saveWav').addEventListener('click', () => saveWav(state.tracks.filter((t) => !t.muted), 'mix'));
  $('clear').addEventListener('click', () => { if (confirm('Delete all tracks?')) { stopTransport(); state.tracks = []; tracksChanged(); } });
  addEventListener('keydown', (e) => onKey(e, true));
  addEventListener('keyup', (e) => onKey(e, false));
  addEventListener('blur', () => { codeNotes.clear(); releaseSource('key:'); releaseSource('ptr:'); setSustain(false); });
  addEventListener('pointerdown', resume, { capture: true });
  addEventListener('keydown', resume, { capture: true });
  let narrow;
  new ResizeObserver(() => {
    const next = $('piano').clientWidth < 600;
    if (next !== narrow) { narrow = next; buildPiano(); }
  }).observe($('piano'));
  wirePiano();
}

async function main() {
  console.info(`Web EMU SF2 MIDI v${VERSION}`);
  wire();
  try { state.tracks = sanitizeTracks(JSON.parse(localStorage.getItem(STORE_KEY) ?? '[]')); } catch { state.tracks = []; }
  renderTracks();
  const first = await loadManifest();
  if (state.loadId) return; // the user already picked a font
  const wanted = new URLSearchParams(location.search).get('sf2') || first;
  if (wanted) await loadUrl(wanted, wanted === first ? $('hosted').options[1].text : 'SoundFont');
  else status('Open a .sf2 file to start');
}

main();
