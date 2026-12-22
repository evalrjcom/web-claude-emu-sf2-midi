// download_v1.8.1.js - SoundFont downloads: idle timeout, size cap, one polite retry
// on rate limiting, and an on-device cache for large split fonts.
export const MAX_FONT_BYTES = 1024 ** 3;
const IDLE_TIMEOUT_MS = 30000;
const CACHE = 'web-emu-sf2-midi:fonts';

/** Stream one URL into a Blob. `signal` cancels; `onBytes(n)` reports each chunk. */
export async function fetchBlob(url, { signal, onBytes, idleMs = IDLE_TIMEOUT_MS } = {}) {
  const abort = new AbortController();
  const cancel = () => abort.abort(signal.reason);
  signal?.addEventListener('abort', cancel, { once: true });
  let timer;
  const arm = () => { clearTimeout(timer); timer = setTimeout(() => abort.abort(new Error('Download timed out')), idleMs); };
  const get = () => { arm(); return fetch(url, { signal: abort.signal, credentials: url.origin === globalThis.location?.origin ? 'same-origin' : 'omit' }); };
  try {
    if (signal?.aborted) throw new Error('Cancelled');
    let res = await get();
    if (res.status === 429) { // honour a short Retry-After once
      const wait = Math.min(10, Number(res.headers.get('retry-after')) || 2);
      // FIX: Cancel used to be ignored while waiting out a rate limit.
      await new Promise((done, stop) => {
        const t = setTimeout(done, wait * 1000);
        abort.signal.addEventListener('abort', () => { clearTimeout(t); stop(abort.signal.reason); }, { once: true });
      });
      res = await get();
    }
    if (res.status === 429) throw new Error('The server is rate limiting requests; try again later');
    if (!res.ok || !res.body) throw new Error(`Download failed (HTTP ${res.status})`);
    if (Number(res.headers.get('content-length')) > MAX_FONT_BYTES) throw new Error('SoundFont is larger than 1 GB');
    const reader = res.body.getReader();
    const chunks = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      arm();
      size += value.length;
      if (size > MAX_FONT_BYTES) throw new Error('SoundFont is larger than 1 GB');
      chunks.push(value);
      onBytes?.(value.length);
    }
    return new Blob(chunks);
  } catch (err) {
    throw abort.signal.reason?.name === 'Error' ? abort.signal.reason : err;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', cancel);
    abort.abort(); // releases an unread body after a failure; harmless after success
  }
}

/** Cache access is best effort: private windows and full disks just download again. */
async function cached(key, size) {
  try {
    const hit = await (await caches.open(CACHE)).match(key);
    const blob = hit && await hit.blob();
    return blob?.size === size ? blob : null;
  } catch { return null; }
}
async function remember(key, blob) {
  try { await (await caches.open(CACHE)).put(key, new Response(blob)); } catch { /* quota or private mode */ }
}

/**
 * Join a font stored as several files (GitHub rejects files over 100 MB).
 * Each part is checked against its manifest size, cached, and fetched only once.
 */
export async function fetchParts(parts, base, { signal, onProgress } = {}) {
  const total = parts.reduce((n, p) => n + p.size, 0);
  if (total > MAX_FONT_BYTES) throw new Error('SoundFont is larger than 1 GB');
  const blobs = [];
  let loaded = 0;
  for (const part of parts) { // one at a time: kinder to phones and to the server
    const url = new URL(part.file, base);
    const key = `${url.href}?size=${part.size}`;
    let blob = await cached(key, part.size);
    if (signal?.aborted) throw new Error('Cancelled');
    if (blob) loaded += blob.size;
    else {
      blob = await fetchBlob(url, { signal, onBytes: (n) => { loaded += n; onProgress?.(loaded / total); } });
      if (blob.size !== part.size) throw new Error('A SoundFont part has the wrong size; reload to try again');
      await remember(key, blob);
    }
    onProgress?.(loaded / total);
    blobs.push(blob);
  }
  return new Blob(blobs);
}

/** Validate manifest entries; returns [{name, file, default, parts|null}]. */
export function parseManifest(list) {
  const SAFE = /^(?:[\w-]+\/)?[\w .()-]+\.(?:sf2|sf2\.part\d)$/i; // no "..", no absolute or remote paths
  const okPart = (p) => typeof p?.file === 'string' && SAFE.test(p.file) && Number.isInteger(p.size) && p.size > 0;
  return (Array.isArray(list) ? list : []).flatMap((item) => {
    if (typeof item?.file !== 'string' || !SAFE.test(item.file)) return [];
    const parts = item.parts === undefined ? null : item.parts;
    if (parts && !(Array.isArray(parts) && parts.length && parts.length <= 32 && parts.every(okPart))) return [];
    return [{ name: String(item.name || item.file).slice(0, 80), file: item.file, default: item.default === true, parts }];
  });
}
