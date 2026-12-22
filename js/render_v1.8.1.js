// render_v1.8.1.js - offline bounce of tracks to WAV chunks (used by the worker and tests).
import { Synth, Sequencer } from './synth_v1.8.1.js';
import { MAX_SECONDS, toEngineEvents, trackDuration, wavHeader, encodeBlock } from './song_v1.8.1.js';

const SIZE = 4096;
const MAX_TAIL = 30; // seconds of release/reverb after the last event

/** Render block by block so the caller can write each one away. Returns the frame count. */
export function* renderBlocks(font, tracks, { sampleRate = 44100, bits = 16, gain = 0.5, reverb = 1, onProgress, fonts = [], fx, bpm = 120 } = {}) {
  if (![16, 24, 32].includes(bits)) throw new RangeError('Unsupported bit depth');
  const synth = new Synth(sampleRate, 256);
  synth.setFont(font);
  for (const [key, extra] of fonts) synth.fonts.set(key, extra);
  synth.gain = gain;
  synth.reverbLevel = reverb;
  synth.fx.set(fx);
  const seq = new Sequencer(synth);
  seq.load(toEngineEvents(tracks, sampleRate, bpm));

  const songEnd = Math.min(MAX_SECONDS, Math.max(0, ...tracks.map(trackDuration)));
  const endFrame = Math.ceil(songEnd * sampleRate);
  const hardStop = endFrame + MAX_TAIL * sampleRate;
  const L = new Float32Array(SIZE), R = new Float32Array(SIZE);
  let frames = 0;
  let released = false;
  let reported = 0;
  let silent = 0;
  while (frames < hardStop) {
    seq.render(L, R);
    frames += SIZE;
    yield encodeBlock(L, R, SIZE, bits);
    if (onProgress && frames - reported >= sampleRate) {
      reported = frames;
      onProgress(Math.min(0.99, frames / (endFrame + 2 * sampleRate)));
    }
    if (!seq.pending && frames >= endFrame) {
      if (!released) { // let go of anything a track left hanging
        for (let c = 0; c < 16; c++) { synth.send([0xb0 | c, 64, 0]); synth.send([0xb0 | c, 123, 0]); }
        released = true;
      }
      // Wait longer than one delay time, or the file could end between two echoes.
      silent = synth.activeVoices === 0 && isQuiet(L) && isQuiet(R) ? silent + SIZE : 0;
      if (silent > synth.fxGap * sampleRate) break;
    }
  }
  return frames;
}

/** Whole file in memory: [header, ...PCM]. */
export function renderWav(font, tracks, options = {}) {
  const blocks = renderBlocks(font, tracks, options);
  const parts = [];
  let next = blocks.next();
  for (; !next.done; next = blocks.next()) parts.push(next.value);
  return [wavHeader(next.value, options.sampleRate ?? 44100, options.bits ?? 16), ...parts];
}

const isQuiet = (buf) => buf.every((x) => Math.abs(x) < 1e-4);
