// store_v1.5.0.js - tiny IndexedDB key/value store for takes and the last SoundFont.
// Every call settles: a blocked or broken database must not stall the app.
const DB = 'web-emu-sf2-midi';
const STORE = 'kv';
const TIMEOUT_MS = 5000;
let opening = null;

function open() {
  opening ??= new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => {
      req.result.onversionchange = () => { req.result.close(); opening = null; };
      resolve(req.result);
    };
    req.onerror = () => reject(req.error);
    req.onblocked = () => reject(new Error('Storage is blocked by another tab'));
  }).catch((err) => { opening = null; throw err; });
  return opening;
}

function run(mode, action, timeout) {
  let timer;
  const work = open().then((db) => new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, mode);
    const req = action(tx.objectStore(STORE));
    tx.oncomplete = () => resolve(req.result);
    tx.onabort = tx.onerror = () => reject(tx.error ?? new Error('Storage write failed'));
  }));
  if (!timeout) return work;
  const late = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Storage timed out')), timeout); });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

export const dbGet = (key) => run('readonly', (s) => s.get(key), TIMEOUT_MS);
export const dbSet = (key, value) => run('readwrite', (s) => s.put(value, key)); // large fonts may take a while
export const dbDelete = (key) => run('readwrite', (s) => s.delete(key), TIMEOUT_MS);
