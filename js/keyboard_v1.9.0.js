// keyboard_v1.9.0.js - on-screen piano view: multi-touch, glide, split/layer zones.
const BLACK = new Set([1, 3, 6, 8, 10]);
const NAMES = ['C', 'C♯', 'D', 'D♯', 'E', 'F', 'F♯', 'G', 'G♯', 'A', 'A♯', 'B'];
export const noteName = (n) => `${NAMES[n % 12]}${Math.floor(n / 12) - 1}`;

export class Piano {
  constructor(el, { onDown, onUp }) {
    this.el = el;
    this.onDown = onDown; // (note, depth 0..1, source)
    this.onUp = onUp;     // (note, source)
    this.keys = new Map();
    this.pointers = new Map();
    el.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      // FIX: right/middle click opened no pointerup and left the note stuck.
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      el.setPointerCapture(e.pointerId);
      this.pointers.set(e.pointerId, null);
      this.move(e);
    });
    el.addEventListener('pointermove', (e) => { if (this.pointers.has(e.pointerId)) this.move(e); });
    for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) el.addEventListener(type, (e) => this.up(e));
    el.addEventListener('contextmenu', (e) => e.preventDefault());
  }

  move(e) {
    const hit = document.elementFromPoint(e.clientX, e.clientY)?.closest('.key');
    const note = hit && this.el.contains(hit) ? Number(hit.dataset.note) : null;
    const old = this.pointers.get(e.pointerId);
    if (old === note) return;
    if (old != null) this.onUp(old, `ptr:${e.pointerId}`);
    this.pointers.set(e.pointerId, note);
    if (note != null) {
      const box = hit.getBoundingClientRect(); // lower on the key = louder
      this.onDown(note, Math.min(1, Math.max(0, (e.clientY - box.top) / box.height)), `ptr:${e.pointerId}`);
    }
  }

  up(e) {
    const note = this.pointers.get(e.pointerId);
    if (note != null) this.onUp(note, `ptr:${e.pointerId}`);
    this.pointers.delete(e.pointerId);
  }

  /** Draw `whites` white keys starting at MIDI note `first` (a C). */
  build(first, whites, labels) {
    for (const [id, note] of this.pointers) if (note != null) this.onUp(note, `ptr:${id}`);
    this.pointers.clear();
    this.keys.clear();
    const notes = [];
    for (let n = first, w = 0; n <= 127 && (w < whites || BLACK.has(n % 12)); n++) {
      if (!BLACK.has(n % 12)) w++;
      notes.push(n);
    }
    while (BLACK.has(notes[notes.length - 1] % 12)) notes.pop();
    const width = 100 / notes.filter((n) => !BLACK.has(n % 12)).length;
    let white = 0;
    this.el.replaceChildren(...notes.map((note) => {
      const key = document.createElement('div');
      const black = BLACK.has(note % 12);
      key.className = `key ${black ? 'black' : 'white'}`;
      key.dataset.note = note;
      // CSSOM assignment is allowed by the style-src CSP (unlike style attributes).
      key.style.left = `${black ? white * width - width * 0.31 : white++ * width}%`;
      key.style.width = `${black ? width * 0.62 : width}%`;
      const hint = labels?.get(note) ?? (note % 12 === 0 ? noteName(note) : '');
      if (hint) {
        const span = document.createElement('span');
        span.textContent = hint;
        key.append(span);
      }
      this.keys.set(note, key);
      return key;
    }));
    return [notes[0], notes[notes.length - 1]];
  }

  zones(mode, split) {
    for (const [note, key] of this.keys) {
      key.dataset.zone = mode === 'layer' ? 'both' : mode === 'split' && note < split ? 'lower' : 'upper';
      key.classList.toggle('split-point', mode === 'split' && note === split);
    }
  }

  /** Dim the keys that scale lock would move. */
  dim(outside) {
    for (const [note, key] of this.keys) key.classList.toggle('outside', outside(note));
  }

  paint(note, on) { this.keys.get(note)?.classList.toggle('down', on); }
}
