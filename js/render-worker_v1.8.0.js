// render-worker_v1.8.0.js - WAV export off the UI and audio threads. Audio is written
// to disk as it renders: into the file the user chose, else into private browser
// storage (OPFS), and only as a last resort into memory.
import { createChipFont } from './chips_v1.8.0.js';
import { parseSF2 } from './sf2_v1.8.0.js';
import { renderBlocks } from './render_v1.8.0.js';
import { wavHeader } from './song_v1.8.0.js';

const FLUSH = 1 << 20; // write about 1 MB at a time
const PREFIX = 'render-';

/** A sink accepts chunks in order, then the header at position 0. */
async function fileSink(handle) {
  const stream = await handle.createWritable();
  return {
    write: (data) => stream.write(data),
    patch: (data) => stream.write({ type: 'write', position: 0, data }),
    close: async () => { await stream.close(); return null; },
    abort: () => stream.abort().catch(() => {}),
  };
}

async function opfsSink() {
  const root = await navigator.storage.getDirectory();
  // Earlier renders have been downloaded by now; a file still in use is simply kept.
  for await (const name of root.keys()) if (name.startsWith(PREFIX)) await root.removeEntry(name).catch(() => {});
  const handle = await root.getFileHandle(`${PREFIX}${Date.now()}.wav`, { create: true });
  const access = await handle.createSyncAccessHandle();
  let at = 0;
  return {
    write: (data) => { if (access.write(data, { at }) !== data.length) throw new Error('Not enough storage space'); at += data.length; },
    patch: (data) => access.write(data, { at: 0 }),
    close: async () => { access.flush(); access.close(); return handle.getFile(); },
    abort: () => { try { access.close(); } catch { /* already closed */ } },
  };
}

function memorySink() {
  const parts = [];
  return {
    write: (data) => parts.push(data),
    patch: (data) => { parts[0] = data; },
    close: async () => new Blob(parts, { type: 'audio/wav' }),
    abort: () => {},
  };
}

self.onmessage = async ({ data }) => {
  let sink;
  try {
    const font = data.chip ? createChipFont(data.chip) : parseSF2(await data.font.arrayBuffer());
    const fonts = [];
    for (const { key, blob } of data.fonts ?? []) fonts.push([key, parseSF2(await blob.arrayBuffer())]);
    sink = data.handle ? await fileSink(data.handle) : await opfsSink().catch(() => memorySink());
    const { sampleRate, bits } = data.options;
    await sink.write(wavHeader(0, sampleRate, bits)); // placeholder, same size as the final one
    const blocks = renderBlocks(font, data.tracks, { ...data.options, fonts, onProgress: (p) => self.postMessage({ progress: p }) });
    let batch = [], size = 0, next;
    const flush = async () => {
      if (!size) return;
      const joined = new Uint8Array(size);
      batch.reduce((o, part) => { joined.set(part, o); return o + part.length; }, 0);
      batch = []; size = 0;
      await sink.write(joined);
    };
    for (next = blocks.next(); !next.done; next = blocks.next()) {
      batch.push(next.value);
      size += next.value.length;
      if (size >= FLUSH) await flush();
    }
    await flush();
    await sink.patch(wavHeader(next.value, sampleRate, bits));
    self.postMessage({ done: true, file: await sink.close() });
  } catch (err) {
    await sink?.abort();
    self.postMessage({ error: err?.message || 'Render failed' });
  }
};
