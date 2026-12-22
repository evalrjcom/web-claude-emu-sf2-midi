# Web EMU SF2 MIDI - User Guide v1.0.0

## Load a SoundFont
| Source | How |
|---|---|
| Your device | **Open .sf2 file**, or drag and drop |
| This site | **Hosted fonts** menu (the built-in demo loads at start) |
| Web address | **Load URL** (https; the server must allow cross-origin downloads) |
| Shared link | add `?sf2=soundfonts/name.sf2` to the page address |

To host your own font, copy it into `soundfonts/` and add it to `soundfonts/index.json`:

```json
[ { "name": "My Piano", "file": "my-piano.sf2" } ]
```

File names may use letters A-Z, digits, spaces and `_ . - ( )`. GitHub rejects files over
100 MB, and only publish fonts whose licence allows it. Loading from your device keeps the font private.

## Play
- **Enable audio**: browsers need one tap or click before sound starts.
- **Connect MIDI**: allow access. Works in Chrome, Edge and Firefox; Safari and iOS have no Web MIDI.
  Velocity, sustain, mod wheel, volume, expression, pan, pitch bend, aftertouch and program change are followed.
- **Computer keys**: `Z`-`M` lower octave, `Q`-`P` upper, `←` `→` change octave, `Space` sustain.
- **Touch piano**: multi-touch and glide; lower on a key is louder.
- **Panic** silences everything and resets controllers.

## Record tracks
1. Pick a preset, press **Record**, play, press **Stop**. The take becomes a track.
2. Pick another preset and record again; earlier tracks play while you overdub.
3. **Mute** or **Delete** tracks as needed. Up to 15 melodic tracks.

Drum presets (bank 128) record on channel 10; all drum tracks must use the same kit.
The metronome is heard only, never recorded. BPM sets the MIDI file tempo, so set it before
saving if you want the notes to line up with bars in a DAW. There is no quantize.

Tracks are remembered in this browser. The SoundFont is not: load it again after a reload.

## Save
- **Save MIDI**: one Standard MIDI File (format 1), one track per take.
- **Save WAV mix**: all unmuted tracks rendered offline (44.1/48 kHz; 16, 24 or 32-bit float).
- Per-track **MIDI** / **WAV** buttons export a single track (stems).

A WAV render uses the loaded font and the current Volume and Reverb settings.

## Limits
SF3 (compressed) fonts are not supported; 24-bit sample extensions play at 16-bit.
Very large fonts may exceed a phone's memory.
