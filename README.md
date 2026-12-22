# web-claude-emu-sf2-midi v2.0.0

A SoundFont (SF2) instrument that runs in your browser. Play it from a MIDI controller,
computer keyboard or touch piano, record tracks, and save them as MIDI or WAV.

Static files only: no dependencies, no build step, no server code. Your own fonts and
recordings are never uploaded.

## Features
- **FluidR3 GM by default**: the full General MIDI set, downloaded once and cached on your device
- **Load your own `.sf2`**: open or drop a file, pick a hosted one, or load from an https URL
- **Single, Layer or Split**: two parts, each with volume, pan, reverb, chorus and octave
- **Multitrack recording**: overdub, metronome, count-in, mute, delete and undo
- **Loop station**: a 1 to 8 bar loop you overdub continuously
- **Chords and arpeggiator** for each part
- **Chord display** above the keys, with inversions and the degree in the key
- **Chord track**: chords bar by bar, with a copyable chart
- **Scale lock**: every key lands in the chosen key and scale
- **Backing band**: a ranked library of chord progressions, bass lines and drum grooves by genre
- **Effects** for the mix, each part and each track: drive, lo-fi, 3-band EQ, compressor, stereo width and tempo delay, with presets
- **Playback head** with bar lines; tap a track to play from there
- **Mix sources**: each layer or split part can use its own SoundFont or chip, picked from its LCD
- **Sound chips**: full General MIDI set and drum kit on 18 emulated chips (FM, console, home computer and arcade), with no download
- **MIDI import**: play any `.mid` file with your SoundFont
- **Piano-roll editor** with quantize, undo and redo
- **Remembers your work**: tracks, settings and your last SoundFont come back after a reload
- **Installs and works offline** (PWA)
- **Export**: Standard MIDI File (format 1), or WAV at 16-bit, 24-bit or 32-bit float, as a mix or single tracks

## Quick start
1. Open the site and tap **Tap to start audio**.
2. Play straight away on the small demo font. FluidR3 GM takes over once it has downloaded and you stop playing.
3. Press **Rec**, play, press **Stop**, then save from the **Tracks** tab.

The first visit downloads about **148 MB**, so use Wi-Fi. With data saver on (in browsers that report it),
FluidR3 waits until you pick it in **Setup**.

| Keys | Action |
|---|---|
| `Z`-`M` | lower octave |
| `Q`-`P` | upper octave |
| `←` `→` | change octave |
| `Space` | sustain |

## Browser support
MIDI controllers need Web MIDI: Chrome, Edge and Firefox work; Safari and iOS do not.
The touch piano and computer keys do not need it.

## Publish on GitHub Pages
**Settings → Pages → Source:** *Deploy from a branch*, then pick the branch holding these files and `/ (root)`.
Merge into `main` first if you want to publish from `main`.

## Run locally
```sh
python3 -m http.server 8000
```
Open http://localhost:8000. Opening `index.html` directly from disk will not work.

## Add a hosted SoundFont
Copy it into `soundfonts/` and add `{ "name": "My Piano", "file": "my-piano.sf2" }` to
`soundfonts/index.json`. GitHub rejects files over 100 MB; see the developer guide for splitting larger fonts.
Only publish fonts whose licence allows it.

## Test
```sh
npm test                                # unit tests, Node 20+
pip install playwright && playwright install chromium
npm run test:browser                    # end-to-end checks in Chromium
```
GitHub Actions runs both on every push.

## Project layout
| Path | Contents |
|---|---|
| `index.html`, `css/` | page and styles |
| `js/` | app, SF2 parser, synth engine, audio worklet, WAV renderer, MIDI reader, editor, storage |
| `sw_v2.0.0.js`, `manifest.webmanifest`, `icons/` | offline install |
| `soundfonts/` | font list, demo font, FluidR3 GM in three parts |
| `docs/` | user and developer guides |
| `tests/`, `tools/` | automated tests and demo font generator |

## Limits
SF3 (compressed) fonts are not supported, 24-bit samples play at 16-bit, and large fonts
may exceed a phone's memory, especially during WAV export.

## Documentation
- [User guide](docs/USER_GUIDE_v2.0.0.md)
- [Developer guide](docs/DEVELOPER_GUIDE_v2.0.0.md)

## Credits and licences
- **FluidR3 GM** by Frank Wen, MIT: [licence](soundfonts/FluidR3_GM/LICENSE.txt)
- **Chakra Petch** and **Share Tech Mono** fonts, SIL Open Font License: [licences](fonts/)
