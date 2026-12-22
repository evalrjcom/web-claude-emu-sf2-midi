# Web EMU SF2 MIDI - Developer Guide v2.0.0

## Layout
| File | Role |
|---|---|
| `js/sf2_v2.0.0.js` | SF2 parser and zone/region resolution |
| `js/synth_v2.0.0.js` | Voices, envelopes, LFOs, filter, modulators, effects, `Sequencer` |
| `js/worklet_v2.0.0.js` | Real-time AudioWorklet wrapper |
| `js/render_v2.0.0.js`, `render-worker_v2.0.0.js` | Offline WAV bounce in a Worker |
| `js/song_v2.0.0.js` | Track model, MIDI writer, WAV encoder |
| `js/app_v2.0.0.js` | Controller: audio, loading, input routing, recording, export |
| `js/store_v2.0.0.js` | IndexedDB: `tracks` and `font` records |
| `js/midi_v2.0.0.js` | Standard MIDI File reader (untrusted input) |
| `js/edit_v2.0.0.js` | Note pairing, quantize, loop folding and clipping |
| `js/editor_v2.0.0.js` | Piano-roll dialog |
| `js/arp_v2.0.0.js` | Chord shapes and arpeggio order |
| `js/chord_v2.0.0.js` | Chord analysis, chord track and text chart (pure) |
| `js/backing_v2.0.0.js` | Progression library, backing patterns, drum grooves (pure) |
| `js/scale_v2.0.0.js` | Scale lock, diatonic chords and key spelling (pure) |
| `js/fx_v2.0.0.js` | Master effects DSP, presets and limits (pure) |
| `sw_v2.0.0.js` | Offline cache; its `SHELL` list must name every app file |
| `js/download_v2.0.0.js` | Font downloads, split-part joining, cache, manifest validation |
| `soundfonts/FluidR3_GM/` | Default font in parts (from Ubuntu `fluid-soundfont-gm` 3.1) plus its licence |
| `js/parts_v2.0.0.js` | Single/layer/split routing and channel assignment (pure) |
| `js/keyboard_v2.0.0.js` | On-screen piano |
| `js/views_v2.0.0.js` | Preset browser, track piano roll, toasts |
| `fonts/` | Self-hosted Chakra Petch and Share Tech Mono (SIL OFL 1.1, licences alongside) |
| `tools/make_demo_sf2_v2.0.0.mjs` | Regenerates the demo SoundFont |
| `tests/test_v2.0.0.mjs` | Node tests |

Live playback and export share `Synth`, so they sound the same (apart from sample rate).

## Engine notes
- Control rate is 64 frames; gain is ramped per sample. Interpolation is 4-point Hermite.
- Static `initialAttenuation` is scaled by 0.4, as EMU8000 hardware and FluidSynth do.
- The default modulators of SF2 2.04 are applied; file modulators override (instrument) or add (preset).
  Linked modulators (a modulator as destination) are ignored.
- Polyphony: 128 live, 256 offline; released and quiet voices are stolen first.
- Reverb is Freeverb-style; chorus is a single modulated delay. Neither copies the EMU8000 DSP.

## Master effects
`Synth.render` applies the mix gain, then `Effects.process`, then the soft clip. With every setting neutral the stage is skipped, so output is bit-identical to having no effects. The worklet gets settings in the `config` message and the render Worker in its options. An export waits for silence longer than one delay time before it stops, so echoes are not cut off.

## Insert effects
`Channel.insert` holds its own `Effects` and a stereo block buffer. Voices on that channel render into the buffer, which is processed and added to the mix each block, so echoes outlast the notes. Reverb and chorus sends bypass inserts. Settings travel as the fifth element of a `preset` engine event (live: the `preset` and `fx` messages). Parts and tracks store `fx` as `{preset, division, values}` or `null`; `insertParams` turns it into engine settings for the current tempo.

## Chord track
`chordTimeline` is derived from the tracks on demand, so nothing extra is stored. It is recalculated only when tempo, key or a track's events array, mute or channel changes, so never mutate `track.events` in place. It reads half-bar windows, extends notes by the pedal, and drops the weakest pitch class until a chord matches.

## Layout sizes
Styles cover four cases: phones (up to 640px wide, header on a 12-column grid), short landscape screens (up to 520px high), wide screens (900px: two-column Effects and Backing) and 1100px (one-row header). Saving an edited generated track clears `track.gen`, and Undo restores it.

## Backing
`PROGRESSIONS` is ordered by estimated popularity, and the list position is the rank. To add one, append a `numerals|sections` line at the right place; the tests check that it parses and is unique. Drum grooves are one row per instrument and bar (16 steps, or 12 for triplet feels). Generated tracks carry `gen` (`chords`, `bass`, `drums`) so that adding again replaces them.

## Seeking
The head is `state.cursor` in seconds. `seekEvents` drops notes before it and replays presets and controllers at frame 0; `startAt` is moved back by the same offset so that positions stay in song time.

## Sound chips

`gm_v2.0.0.js` holds one patch row per GM program and per drum key. `chips_v2.0.0.js` turns a row into a `ChipVoice`, which has the same interface as the SoundFont voice, so the synth, worklet and WAV renderer need no special cases beyond creating the font (`createChipFont`). To add a chip: add it to `CHIPS` and `LEVEL`, and give `oscillator()` a branch. The tests then play every program and drum on it.

## Sound sources

A source key is `chip:<id>`, `hosted:<file>` or `file:<name>`; `null` means the Setup font. `Synth.fonts` maps keys to extra fonts and `Channel.source` selects one. Chip fonts are created on demand; SoundFonts are sent with `addFont` and freed with `dropFont` (`syncSources()` in the app). Takes store `source`, and the render worker receives the SoundFont blobs it needs. Opened `.sf2` files used by a part or take are kept in IndexedDB as `font:<key>` and pruned at start-up.

## Parts and channels
Part 0 is Upper, part 1 Lower. Each active part owns a MIDI channel not used by a track (drums: 10),
so takes, playback and MIDI export need no special cases. A held key remembers which channels and
notes it started, so split or mode changes cannot leave notes hanging.

## Hosted fonts
`soundfonts/index.json` entries are `{ name, file, default?, parts? }`; `parts` is a list of
`{ file, size }`. Make parts with `split -n 3 --numeric-suffixes=1 -a 1 font.sf2 font.sf2.part`.
`default` marks the font loaded in the background at start.

## Loop and arpeggiator timing
The sequencer in the worklet wraps at the loop length; overdubs arrive as an `update` message that
replaces the events without moving the play position. Arpeggio notes are scheduled about 100 ms ahead
on the audio clock with `midiAt` messages (1.2 s in a hidden tab).

## Tests
`npm test` covers the pure modules. `npm run test:browser` drives Chromium (set `CHROME` to use a
system browser, `SHOTS=dir` to keep screenshots). `.github/workflows/test.yml` runs both.

## Security
Fonts and stored tracks are untrusted input: chunk sizes and table indices are bounds-checked,
`sanitizeTracks` validates storage, the UI writes text with `textContent` only, and a CSP limits
scripts to this origin. Downloads are https or same-origin, with a 1 GB cap and a 30 s idle timeout.
`?sf2=` makes the page fetch the given https address, without cookies for other origins.

## Releasing a new version
Rename every `_vX.Y.Z` file (code, demo font, docs), then update imports, `index.html`, both guide
titles, `README.md`, `package.json`, `soundfonts/index.json`, `VERSION` in the app and the expected
version in the tests, the service worker's `SHELL` list and cache name, and the workflow. `npm test` fails on a stale reference.
