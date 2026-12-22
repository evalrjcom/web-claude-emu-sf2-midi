// editor_v2.0.0.js - piano-roll editor in a dialog. Drag a note to move it, drag its
// right edge to resize, tap empty space to add, drag empty space to scroll.
import { toNotes, fromNotes, tidyNotes, quantizeNotes, gridSeconds, MIN_NOTE } from './edit_v2.0.0.js';
import { noteName } from './keyboard_v2.0.0.js';
import { MAX_SECONDS } from './song_v2.0.0.js';

const ROW = 16;     // px per semitone
const KEYS = 36;    // width of the note-name column
const EDGE = 14;    // resize handle
const HISTORY = 50;
const BLACK = new Set([1, 3, 6, 8, 10]);
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

export class RollEditor {
  constructor(dialog, { audition }) {
    this.dialog = dialog;
    this.audition = audition;
    this.q = (s) => dialog.querySelector(s);
    this.canvas = this.q('canvas');
    this.drag = null;
    const click = (id, fn) => this.q(id).addEventListener('click', fn);
    click('#edSave', () => this.close(true));
    click('#edCancel', () => { if (this.mayDiscard()) this.close(false); });
    // FIX 2.0.0: Escape (or the Android back gesture) threw away every edit without asking.
    dialog.addEventListener('cancel', (e) => { if (!this.mayDiscard()) e.preventDefault(); });
    click('#edQuantize', () => this.commit(tidyNotes(quantizeNotes(this.notes, this.step()))));
    click('#edUndo', () => this.travel(this.undo, this.redo));
    click('#edRedo', () => this.travel(this.redo, this.undo));
    click('#edDelete', () => this.remove());
    click('#edLeft', () => this.nudge(-1, 0));
    click('#edRight', () => this.nudge(1, 0));
    click('#edUp', () => this.nudge(0, 1));
    click('#edDown', () => this.nudge(0, -1));
    click('#edZoomIn', () => this.zoom(1.5));
    click('#edZoomOut', () => this.zoom(1 / 1.5));
    this.q('#edVel').addEventListener('change', (e) => this.replace({ vel: Number(e.target.value) }));
    this.q('#edScroll').addEventListener('input', (e) => { this.t0 = Number(e.target.value); this.draw(); });
    this.canvas.addEventListener('pointerdown', (e) => this.down(e));
    this.canvas.addEventListener('pointermove', (e) => this.move(e));
    this.canvas.addEventListener('pointerup', (e) => this.up(e));
    this.canvas.addEventListener('pointercancel', () => this.cancelDrag());
    this.canvas.addEventListener('wheel', (e) => {
      e.preventDefault();
      this.t0 += (e.shiftKey ? e.deltaY : e.deltaX) / this.scale;
      if (!e.shiftKey) this.top -= e.deltaY / ROW;
      this.draw();
    }, { passive: false });
    dialog.addEventListener('keydown', (e) => this.key(e));
    new ResizeObserver(() => { if (dialog.open) this.draw(); }).observe(this.canvas);
  }

  open(track, bpm, onSave) {
    const { notes, others } = toNotes(track.events);
    Object.assign(this, { track, bpm, onSave, notes, others, sel: null, drag: null, undo: [], redo: [], t0: 0, scale: 90, changed: false });
    const pitches = notes.map((n) => n.note);
    const mid = pitches.length ? (pitches.reduce((a, b) => Math.max(a, b)) + pitches.reduce((a, b) => Math.min(a, b))) / 2 : 60;
    this.q('h2').textContent = `Edit ${track.name}`;
    this.disarm();
    this.dialog.showModal();
    this.top = mid + this.canvas.clientHeight / ROW / 2;
    this.draw();
  }

  close(save) {
    if (save && this.changed) this.onSave(fromNotes(this.notes, this.others, this.track.channel));
    this.drag = null;
    this.dialog.close();
  }

  /** True when there is nothing to lose, or this is the second request. */
  mayDiscard() {
    if (!this.changed || this.armed) return true;
    this.armed = true;
    this.q('#edCancel').textContent = 'Discard changes?';
    return false;
  }

  disarm() {
    this.armed = false;
    this.q('#edCancel').textContent = 'Cancel';
  }

  step() { return gridSeconds(this.q('#edGrid').value, this.bpm); }

  commit(notes, sel = null) {
    this.undo.push(this.notes);
    if (this.undo.length > HISTORY) this.undo.shift();
    this.redo = [];
    this.notes = notes;
    this.sel = sel;
    this.changed = true;
    this.disarm();
    this.draw();
  }

  travel(from, to) {
    if (!from.length) return;
    to.push(this.notes);
    this.notes = from.pop();
    this.sel = null;
    this.changed = true;
    this.disarm();
    this.draw();
  }

  replace(patch) {
    if (!this.sel) return;
    const next = { ...this.sel, ...patch };
    this.commit(this.notes.map((n) => (n === this.sel ? next : n)), next);
    this.audition(this.track, next);
  }

  nudge(steps, semis) {
    if (!this.sel) return;
    const length = this.sel.off - this.sel.on;
    const on = clamp(this.sel.on + steps * this.step(), 0, MAX_SECONDS - length);
    this.replace({ on, off: on + length, note: clamp(this.sel.note + semis, 0, 127) });
  }

  remove() {
    if (this.sel) this.commit(this.notes.filter((n) => n !== this.sel));
  }

  zoom(by) {
    this.scale = clamp(this.scale * by, 8, 600);
    this.draw();
  }

  key(e) {
    if (e.target.closest('input, select')) return;
    const act = {
      Delete: () => this.remove(), Backspace: () => this.remove(),
      ArrowLeft: () => this.nudge(-1, 0), ArrowRight: () => this.nudge(1, 0),
      ArrowUp: () => this.nudge(0, 1), ArrowDown: () => this.nudge(0, -1),
      KeyZ: (e.ctrlKey || e.metaKey) && (() => (e.shiftKey ? this.travel(this.redo, this.undo) : this.travel(this.undo, this.redo))),
    }[e.code];
    if (!act) return;
    e.preventDefault();
    e.stopPropagation();
    act();
  }

  point(e) {
    const box = this.canvas.getBoundingClientRect();
    const x = e.clientX - box.left, y = e.clientY - box.top;
    return { x, y, t: this.t0 + (x - KEYS) / this.scale, note: Math.ceil(this.top - y / ROW) };
  }

  hit({ x, note }) {
    for (let i = this.notes.length - 1; i >= 0; i--) {
      const n = this.notes[i];
      if (n.note !== note) continue;
      const a = KEYS + (n.on - this.t0) * this.scale;
      const b = a + Math.max(6, (n.off - n.on) * this.scale);
      if (x >= a - 3 && x <= b + 3) return { n, resize: x > b - Math.min(EDGE, (b - a) / 2) };
    }
    return null;
  }

  down(e) {
    if (e.button !== 0 || this.drag) return;
    this.canvas.setPointerCapture(e.pointerId);
    const p = this.point(e);
    const found = this.hit(p);
    this.drag = { id: e.pointerId, from: p, note: found?.n, resize: found?.resize, before: this.notes, t0: this.t0, top: this.top, moved: false };
    if (found) { this.sel = found.n; this.audition(this.track, found.n); }
    this.draw();
  }

  move(e) {
    const d = this.drag;
    if (!d || e.pointerId !== d.id) return;
    const p = this.point(e);
    if (!d.moved && Math.hypot(p.x - d.from.x, p.y - d.from.y) < 6) return;
    d.moved = true;
    if (!d.note) { // scroll
      this.t0 = d.t0 - (p.x - d.from.x) / this.scale;
      this.top = d.top + (p.y - d.from.y) / ROW;
    } else {
      const step = this.step();
      const shift = Math.round((p.x - d.from.x) / this.scale / step) * step; // keeps the note's offset from the grid
      const n = d.note;
      const next = d.resize
        ? { ...n, off: clamp(n.off + shift, n.on + Math.max(MIN_NOTE, step / 4), MAX_SECONDS) }
        : { ...n, on: clamp(n.on + shift, 0, MAX_SECONDS), note: clamp(n.note + Math.round((d.from.y - p.y) / ROW), 0, 127) };
      if (!d.resize) next.off = next.on + (n.off - n.on);
      this.notes = d.before.map((x) => (x === n ? next : x));
      this.sel = next;
    }
    this.draw();
  }

  up(e) {
    const d = this.drag;
    if (!d || e.pointerId !== d.id) return;
    this.drag = null;
    if (d.note && d.moved) {
      const next = this.notes, sel = this.sel;
      this.notes = d.before;
      this.commit(next, sel);
      this.audition(this.track, sel);
    } else if (!d.note && !d.moved) {
      if (this.sel) { this.sel = null; this.draw(); return; } // first tap only deselects
      const { x, t, note } = d.from;
      if (x < KEYS || t < 0 || note < 0 || note > 127) return;
      const step = this.step();
      const on = Math.min(MAX_SECONDS - step, Math.floor(t / step) * step);
      const added = { on, off: on + step, note, vel: Number(this.q('#edVel').value) };
      this.commit([...this.notes, added], added);
      this.audition(this.track, added);
    }
  }

  cancelDrag() {
    if (this.drag) this.notes = this.drag.before;
    this.drag = null;
    this.draw();
  }

  draw() {
    const c = this.canvas;
    const w = c.clientWidth, h = c.clientHeight;
    if (!w || !h) return;
    const ratio = Math.min(2, window.devicePixelRatio || 1);
    if (c.width !== Math.round(w * ratio) || c.height !== Math.round(h * ratio)) { c.width = Math.round(w * ratio); c.height = Math.round(h * ratio); }
    const end = this.notes.reduce((m, n) => Math.max(m, n.off), 0) + 4;
    this.t0 = clamp(this.t0, 0, end);
    this.top = clamp(this.top, h / ROW - 1, 127);
    const scroll = this.q('#edScroll');
    scroll.max = end;
    scroll.value = this.t0;

    const g = c.getContext('2d');
    g.setTransform(ratio, 0, 0, ratio, 0, 0);
    g.fillStyle = '#0d0f11';
    g.fillRect(0, 0, w, h);
    const first = Math.ceil(this.top), rows = Math.ceil(h / ROW) + 1;
    for (let note = first; note > first - rows && note >= 0; note--) {
      const y = (this.top - note) * ROW;
      g.fillStyle = BLACK.has(note % 12) ? '#141619' : '#1b1e22';
      g.fillRect(KEYS, y, w - KEYS, ROW - 1);
    }
    const beat = 60 / this.bpm, step = this.step();
    const unit = step * this.scale >= 9 ? step : beat;
    for (let i = Math.ceil(this.t0 / unit); ; i++) {
      const t = i * unit, x = KEYS + (t - this.t0) * this.scale;
      if (x > w) break;
      const beats = t / beat;
      const onBeat = Math.abs(beats - Math.round(beats)) < 1e-6;
      g.fillStyle = onBeat && Math.round(beats) % 4 === 0 ? '#6b7077' : onBeat ? '#3b4047' : '#262a2f';
      g.fillRect(x, 0, 1, h);
    }
    for (const n of this.notes) {
      const x = KEYS + (n.on - this.t0) * this.scale, width = Math.max(3, (n.off - n.on) * this.scale - 1), y = (this.top - n.note) * ROW;
      if (x > w || x + width < KEYS || y > h || y < -ROW) continue;
      g.globalAlpha = 0.45 + (n.vel / 127) * 0.55;
      g.fillStyle = n === this.sel ? '#ffffff' : '#ffb52e';
      g.fillRect(Math.max(KEYS, x), y + 1, width - Math.max(0, KEYS - x), ROW - 3);
      g.globalAlpha = 1;
    }
    g.fillStyle = '#2c3036';
    g.fillRect(0, 0, KEYS, h);
    g.fillStyle = '#9a9d9f';
    g.font = '11px LCD, monospace';
    for (let note = first; note > first - rows && note >= 0; note--) {
      if (note % 12 === 0 || note === this.sel?.note) g.fillText(noteName(note), 4, (this.top - note) * ROW + 12);
    }
    this.q('#edDelete').disabled = !this.sel;
    this.q('#edUndo').disabled = !this.undo.length;
    this.q('#edRedo').disabled = !this.redo.length;
    for (const id of ['#edLeft', '#edRight', '#edUp', '#edDown']) this.q(id).disabled = !this.sel;
    if (this.sel) this.q('#edVel').value = this.sel.vel;
  }
}
