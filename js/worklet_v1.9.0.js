// worklet_v1.9.0.js - real-time audio thread. Live MIDI is applied immediately;
// track playback is sequenced sample-accurately by a second Sequencer pass.
import { createChipFont } from './chips_v1.9.0.js';
import { parseSF2 } from './sf2_v1.9.0.js';
import { Synth, Sequencer } from './synth_v1.9.0.js';

class SF2Processor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.synth = new Synth(sampleRate);
    this.seq = new Sequencer(this.synth);
    this.playing = false;
    this.channels = [];
    this.ticks = 0;
    this.peak = 0;
    this.timed = []; // arpeggiator messages, sorted by audio-clock time
    this.port.onmessage = ({ data }) => this.handle(data);
  }

  handle(m) {
    try {
      if (m.type === 'midi') this.synth.send(m.data);
      else if (m.type === 'chip') {
        this.stop();
        this.synth.setFont(createChipFont(m.chip));
      } else if (m.type === 'addFont') this.synth.fonts.set(m.key, parseSF2(m.buffer));
      else if (m.type === 'dropFont') this.synth.fonts.delete(m.key);
      else if (m.type === 'midiAt') {
        let i = this.timed.length;
        while (i > 0 && this.timed[i - 1].time > m.time) i--;
        this.timed.splice(i, 0, m);
      } else if (m.type === 'update') { if (this.playing) this.seq.update(m.events); }
      else if (m.type === 'preset') this.synth.setPreset(m.channel, m.bank, m.program, m.source, m.fx);
      else if (m.type === 'fx') this.synth.setFx(m.channel, m.fx);
      else if (m.type === 'font') {
        this.stop();
        this.synth.setFont(parseSF2(m.buffer));
        this.port.postMessage({ type: 'loaded', id: m.id });
      } else if (m.type === 'play') {
        this.stop();
        this.channels = m.channels;
        this.playId = m.id;
        const start = Math.max(0, Math.round((m.startAt - currentTime) * sampleRate));
        this.seq.load(m.events, start, m.loop);
        this.playing = true;
      } else if (m.type === 'stop') this.stop();
      else if (m.type === 'panic') { this.timed.length = 0; this.stop(); this.synth.panic(); }
      else if (m.type === 'config') {
        if (Number.isFinite(m.gain)) this.synth.gain = m.gain;
        if (Number.isFinite(m.reverb)) this.synth.reverbLevel = m.reverb;
        if (m.fx) this.synth.fx.set(m.fx);
      }
    } catch (err) {
      this.port.postMessage({ type: 'error', id: m.id, message: err?.message || String(err) });
    }
  }

  stop() {
    this.playing = false;
    for (const c of this.channels) {
      this.synth.send([0xb0 | c, 64, 0]);
      this.synth.send([0xb0 | c, 123, 0]);
    }
    this.channels = [];
    this.seq.load([]);
    // FIX: arpeggio notes already queued used to sound after Stop. Note-offs stay.
    this.timed = this.timed.filter((m) => (m.data[0] & 0xf0) === 0x80);
  }

  process(_inputs, outputs) {
    const out = outputs[0];
    const L = out[0];
    const R = out[1] || out[0];
    const due = currentTime + L.length / sampleRate;
    while (this.timed.length && this.timed[0].time < due) this.synth.send(this.timed.shift().data);
    this.seq.render(L, R);
    if (this.playing && !this.seq.pending) {
      this.playing = false;
      // FIX: tag with the play id so a late message cannot stop the next playback.
      this.port.postMessage({ type: 'ended', id: this.playId });
    }
    for (let i = 0; i < L.length; i++) {
      const a = Math.abs(L[i]), b = Math.abs(R[i]);
      if (a > this.peak) this.peak = a;
      if (b > this.peak) this.peak = b;
    }
    if (++this.ticks >= 16) { // ~21 updates a second for the level meter
      this.ticks = 0;
      this.port.postMessage({ type: 'meter', count: this.synth.activeVoices, peak: this.peak });
      this.peak = 0;
    }
    return true;
  }
}

registerProcessor('sf2-synth', SF2Processor);
