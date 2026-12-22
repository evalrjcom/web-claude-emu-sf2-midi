// worklet_v1.0.0.js - real-time audio thread. Live MIDI is applied immediately;
// track playback is sequenced sample-accurately by a second Sequencer pass.
import { parseSF2 } from './sf2_v1.0.0.js';
import { Synth, Sequencer } from './synth_v1.0.0.js';

class SF2Processor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.synth = new Synth(sampleRate);
    this.seq = new Sequencer(this.synth);
    this.playing = false;
    this.channels = [];
    this.ticks = 0;
    this.port.onmessage = ({ data }) => this.handle(data);
  }

  handle(m) {
    try {
      if (m.type === 'midi') this.synth.send(m.data);
      else if (m.type === 'preset') this.synth.setPreset(m.channel, m.bank, m.program);
      else if (m.type === 'font') {
        this.stop();
        this.synth.setFont(parseSF2(m.buffer));
        this.port.postMessage({ type: 'loaded', id: m.id });
      } else if (m.type === 'play') {
        this.stop();
        this.channels = m.channels;
        const start = Math.max(0, Math.round((m.startAt - currentTime) * sampleRate));
        this.seq.load(m.events, start);
        this.playing = true;
      } else if (m.type === 'stop') this.stop();
      else if (m.type === 'panic') { this.stop(); this.synth.panic(); }
      else if (m.type === 'config') {
        if (Number.isFinite(m.gain)) this.synth.gain = m.gain;
        if (Number.isFinite(m.reverb)) this.synth.reverbLevel = m.reverb;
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
  }

  process(_inputs, outputs) {
    const out = outputs[0];
    const L = out[0];
    const R = out[1] || out[0];
    this.seq.render(L, R);
    if (this.playing && !this.seq.pending) {
      this.playing = false;
      this.port.postMessage({ type: 'ended' });
    }
    if (++this.ticks >= 40) {
      this.ticks = 0;
      this.port.postMessage({ type: 'voices', count: this.synth.activeVoices });
    }
    return true;
  }
}

registerProcessor('sf2-synth', SF2Processor);
