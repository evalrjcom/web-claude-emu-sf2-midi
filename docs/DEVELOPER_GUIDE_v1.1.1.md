# Web EMU SF2 MIDI - Developer Guide v1.1.1

## Layout
| File | Role |
|---|---|
| `js/sf2_v1.1.1.js` | SF2 parser and zone/region resolution |
| `js/synth_v1.1.1.js` | Voices, envelopes, LFOs, filter, modulators, effects, `Sequencer` |
| `js/worklet_v1.1.1.js` | Real-time AudioWorklet wrapper |
| `js/render_v1.1.1.js`, `render-worker_v1.1.1.js` | Offline WAV bounce in a Worker |
| `js/song_v1.1.1.js` | Track model, MIDI writer, WAV encoder |
| `js/app_v1.1.1.js` | Controller: audio, loading, input routing, recording, export |
| `js/parts_v1.1.1.js` | Single/layer/split routing and channel assignment (pure) |
| `js/keyboard_v1.1.1.js` | On-screen piano |
| `js/views_v1.1.1.js` | Preset browser, track piano roll, toasts |
| `fonts/` | Self-hosted Chakra Petch and Share Tech Mono (SIL OFL 1.1, licences alongside) |
| `tools/make_demo_sf2_v1.1.1.mjs` | Regenerates the demo SoundFont |
| `tests/test_v1.1.1.mjs` | Node tests |

Live playback and export share `Synth`, so they sound the same (apart from sample rate).

## Engine notes
- Control rate is 64 frames; gain is ramped per sample. Interpolation is 4-point Hermite.
- Static `initialAttenuation` is scaled by 0.4, as EMU8000 hardware and FluidSynth do.
- The default modulators of SF2 2.04 are applied; file modulators override (instrument) or add (preset).
  Linked modulators (a modulator as destination) are ignored.
- Polyphony: 128 live, 256 offline; released and quiet voices are stolen first.
- Reverb is Freeverb-style; chorus is a single modulated delay. Neither copies the EMU8000 DSP.

## Parts and channels
Part 0 is Upper, part 1 Lower. Each active part owns a MIDI channel not used by a track (drums: 10),
so takes, playback and MIDI export need no special cases. A held key remembers which channels and
notes it started, so split or mode changes cannot leave notes hanging.

## Security
Fonts and stored tracks are untrusted input: chunk sizes and table indices are bounds-checked,
`sanitizeTracks` validates storage, the UI writes text with `textContent` only, and a CSP limits
scripts to this origin. Downloads are https or same-origin, with a 1 GB cap and a 30 s idle timeout.
`?sf2=` makes the page fetch the given https address, without cookies for other origins.

## Releasing a new version
Rename every `_vX.Y.Z` file (code, demo font, docs), then update imports, `index.html`, both guide
titles, `README.md`, `package.json`, `soundfonts/index.json`, `VERSION` in the app and the expected
version in the test. `npm test` fails on a stale reference.
