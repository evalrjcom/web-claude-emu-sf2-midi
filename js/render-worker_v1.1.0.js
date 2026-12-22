// render-worker_v1.1.0.js - keeps WAV export off the UI and audio threads.
import { parseSF2 } from './sf2_v1.1.0.js';
import { renderWav } from './render_v1.1.0.js';

self.onmessage = async ({ data }) => {
  try {
    const font = parseSF2(await data.font.arrayBuffer());
    const parts = renderWav(font, data.tracks, { ...data.options, onProgress: (p) => self.postMessage({ progress: p }) });
    self.postMessage({ blob: new Blob(parts, { type: 'audio/wav' }) });
  } catch (err) {
    self.postMessage({ error: err?.message || 'Render failed' });
  }
};
