// views_v1.8.1.js - preset browser, track timeline and toasts. Text is set with
// textContent only: preset and track names come from untrusted files.
const FAMILIES = ['Piano', 'Chromatic', 'Organ', 'Guitar', 'Bass', 'Strings', 'Ensemble', 'Brass',
  'Reed', 'Pipe', 'Synth lead', 'Synth pad', 'Synth FX', 'Ethnic', 'Percussive', 'Effects'];
export const familyOf = (p) => (p.bank === 128 ? 'Drums' : FAMILIES[p.program >> 3]);
export const presetCode = (p) => `${String(p.bank).padStart(3, '0')}:${String(p.program).padStart(3, '0')}`;

export function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

export function button(label, className, onClick) {
  const b = el('button', className, label);
  b.type = 'button';
  b.addEventListener('click', onClick);
  return b;
}

/** Searchable, family-filtered preset picker in a modal sheet. */
export class PresetBrowser {
  constructor(dialog, onPick) {
    this.dialog = dialog;
    this.onPick = onPick;
    this.search = dialog.querySelector('input[type=search]');
    this.chips = dialog.querySelector('.chips');
    this.list = dialog.querySelector('.preset-list');
    this.title = dialog.querySelector('h2');
    this.presets = [];
    this.family = 'All';
    this.search.addEventListener('input', () => this.render());
    dialog.addEventListener('click', (e) => { if (e.target === dialog) dialog.close(); });
  }

  open(title, presets, current) {
    this.title.textContent = title;
    this.fill(presets, current);
    this.dialog.showModal();
    this.list.querySelector('[aria-current=true]')?.scrollIntoView({ block: 'center' });
  }

  /** Replace the list, for instance after the sound source changed. */
  fill(presets, current) {
    this.presets = presets;
    this.current = current;
    this.family = 'All';
    this.search.value = '';
    const families = ['All', ...new Set(presets.map(familyOf))];
    this.chips.replaceChildren(...families.map((f) => button(f, 'chip', () => { this.family = f; this.render(); })));
    this.render();
  }

  render() {
    for (const chip of this.chips.children) chip.setAttribute('aria-pressed', String(chip.textContent === this.family));
    const q = this.search.value.trim().toLowerCase();
    const hits = this.presets.filter((p) => (this.family === 'All' || familyOf(p) === this.family)
      && (!q || `${p.name} ${presetCode(p)}`.toLowerCase().includes(q)));
    this.list.replaceChildren(...hits.map((p) => {
      const item = button('', 'preset-item', () => {
        this.current = p;
        this.onPick(p);
        for (const other of this.list.children) other.removeAttribute('aria-current');
        item.setAttribute('aria-current', 'true');
      });
      item.append(el('span', 'code', presetCode(p)), el('span', '', p.name));
      if (p === this.current) item.setAttribute('aria-current', 'true');
      return item;
    }));
    if (!hits.length) this.list.append(el('p', 'hint', 'No preset matches. Clear the search or choose All.'));
  }
}

/** Mini piano roll. `length` is the song length so all tracks share a time axis. */
export function drawRoll(canvas, events, length, color, bar = 0) {
  const ratio = Math.min(2, window.devicePixelRatio || 1);
  const w = Math.max(1, Math.round(canvas.clientWidth * ratio));
  const h = Math.max(1, Math.round(canvas.clientHeight * ratio));
  canvas.width = w; canvas.height = h;
  const g = canvas.getContext('2d');
  const open = new Map();
  const notes = [];
  let lo = 127, hi = 0, end = 0;
  for (const { t, d } of events) {
    const type = d[0] & 0xf0;
    end = Math.max(end, t);
    if (type === 0x90 && d[2] > 0) {
      open.set(d[1], t);
      lo = Math.min(lo, d[1]); hi = Math.max(hi, d[1]);
    } else if ((type === 0x80 || type === 0x90) && open.has(d[1])) {
      notes.push([open.get(d[1]), t, d[1]]);
      open.delete(d[1]);
    }
  }
  for (const [note, start] of open) notes.push([start, end, note]);
  const span = Math.max(12, hi - lo + 1);
  const nh = Math.max(ratio * 2, h / (span + 2));
  // Bar lines with numbers, thinned out on long songs.
  if (bar > 0) {
    const every = Math.max(1, Math.ceil((length / bar) / 16));
    g.font = `${9 * ratio}px LCD, monospace`;
    for (let i = 0; i * bar < length; i += every) {
      const x = Math.round((i * bar / length) * w);
      g.fillStyle = '#353a41';
      g.fillRect(x, 0, ratio, h);
      g.fillStyle = '#7b8087';
      g.fillText(String(i + 1), x + 3 * ratio, 9 * ratio);
    }
  }
  g.fillStyle = color;
  for (const [a, b, note] of notes) {
    const y = h - ((note - lo + 1.5) / (span + 2)) * h - nh / 2;
    g.fillRect((a / length) * w, y, Math.max(ratio * 2, ((b - a) / length) * w - ratio), nh);
  }
}

let toastTimer;
/** Short message with an optional action (used for Undo). */
export function toast(box, message, { error = false, action, label } = {}) {
  clearTimeout(toastTimer);
  box.classList.toggle('error', error);
  box.replaceChildren(el('span', '', message));
  if (action) box.append(button(label, 'btn small', () => { box.classList.remove('show'); action(); }));
  box.classList.add('show');
  toastTimer = setTimeout(() => box.classList.remove('show'), action ? 8000 : error ? 6000 : 3000);
}
