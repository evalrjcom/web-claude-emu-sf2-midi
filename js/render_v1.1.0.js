// render_v1.1.0.js - offline bounce of tracks to WAV chunks (used by the worker and tests).
import { Synth, Sequencer } from './synth_v1.1.0.js';
import { MAX_SECONDS, toEngineEvents, trackDuration, wavHeader, encodeBlock } from './song_v1.1.0.js';

const SIZE = 4096;
const MAX_TAIL = 30; // seconds of release/reverb after the last event

export function renderWav(font, tracks, { sampleRate = 44100, bits = 16, gain = 0.5, reverb = 1, onProgress } = {}) {
  if (![16, 24, 32].includes(bits)) throw new RangeError('Unsupported bit depth');
  const synth = new Synth(sampleRate, 256);
  synth.setFont(font);
  synth.gain = gain;
  synth.reverbLevel = reverb;
  const seq = new Sequencer(synth);
  seq.load(toEngineEvents(tracks, sampleRate));

  const songEnd = Math.min(MAX_SECONDS, Math.max(0, ...tracks.map(trackDuration)));
  const endFrame = Math.ceil(songEnd * sampleRate);
  const hardStop = endFrame + MAX_TAIL * sampleRate;
  const L = new Float32Array(SIZE), R = new Float32Array(SIZE);
  const parts = [];
  let frames = 0;
  let released = false;
  let reported = 0;
  while (frames < hardStop) {
    seq.render(L, R);
    parts.push(encodeBlock(L, R, SIZE, bits));
    frames += SIZE;
    if (onProgress && frames - reported >= sampleRate) {
      reported = frames;
      onProgress(Math.min(0.99, frames / (endFrame + 2 * sampleRate)));
    }
    if (!seq.pending && frames >= endFrame) {
      if (!released) { // let go of anything a track left hanging
        for (let c = 0; c < 16; c++) { synth.send([0xb0 | c, 64, 0]); synth.send([0xb0 | c, 123, 0]); }
        released = true;
      }
      if (synth.activeVoices === 0 && isQuiet(L) && isQuiet(R)) break;
    }
  }
  return [wavHeader(frames, sampleRate, bits), ...parts];
}

const isQuiet = (buf) => buf.every((x) => Math.abs(x) < 1e-4);
