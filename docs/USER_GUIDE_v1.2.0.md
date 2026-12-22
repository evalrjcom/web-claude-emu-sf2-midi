# Web EMU SF2 MIDI - User Guide v1.2.0

## Load a SoundFont
The app opens on a tiny demo font so you can play immediately, then downloads **FluidR3 GM**
(148 MB, the full General MIDI set) and switches to it when you stop playing. Progress shows next to
the title. It is cached on your device, so later visits do not download it again (unless the browser
clears storage). With data saver on, it waits until you pick it in Setup. Use Wi-Fi the first time.

| Source | How |
|---|---|
| Your device | **Open .sf2 file**, or drag and drop |
| This site | **Hosted fonts** menu (FluidR3 GM or the demo) |
| Web address | **Load URL** (https; the server must allow cross-origin downloads) |
| Shared link | add `?sf2=soundfonts/name.sf2` to the page address |

To host your own font, copy it into `soundfonts/` and add it to `soundfonts/index.json`:

```json
[ { "name": "My Piano", "file": "my-piano.sf2" } ]
```

File names may use letters A-Z, digits, spaces and `_ . - ( )`. GitHub rejects files over
100 MB, and only publish fonts whose licence allows it. Loading from your device keeps the font private.

## Choose sounds
Tap a part's amber or teal screen to browse presets by family or search. Tapping a sound plays it.
**Prev / Next** steps through presets; **− OCT +** transposes that part.

| Mode | What happens |
|---|---|
| **Single** | one sound across all keys |
| **Layer** (dual) | every key plays Upper and Lower together |
| **Split** | keys from the split point up play Upper, keys below play Lower |

In Split, move the point with **− / +**, or press **Set by key** and play the lowest Upper key.
Each part has Volume, Pan, Reverb and Chorus (double-click a slider to reset it).
**Pedal** and **Wheels** choose whether that part follows the sustain pedal and the bend/mod/aftertouch
controls, for example to keep a split bass dry. **Swap parts** exchanges Upper and Lower.
Only one part can be a drum kit.

## Play
- **Tap to start audio**: browsers need one tap or click before sound starts.
- **Connect MIDI**: allow access. Works in Chrome, Edge and Firefox; Safari and iOS have no Web MIDI.
  Velocity, sustain, mod wheel, expression, pitch bend and aftertouch go to the active parts.
  A hardware volume knob (CC7) moves Master volume; program change selects the Upper sound.
  Pan and effect sends are set on screen. **MIDI touch** (Setup) changes the velocity response.
- **Computer keys**: `Z`-`M` lower octave, `Q`-`P` upper, `←` `→` change octave, `Space` sustain.
- **Touch piano**: multi-touch and glide; lower on a key is louder.
- **Panic** silences everything and resets controllers.

## Record tracks
1. Set up your sounds, press **Rec**, play, press **Stop**. In Layer or Split, each part becomes
   its own track (only parts you actually played are kept).
2. Change sounds and record again; earlier tracks play while you overdub.
3. In the **Tracks** tab, **Mute** or **Delete** tracks. Deletes and new takes can be undone from the
   popup. Up to 15 melodic tracks and 64 tracks in total.

**Click** turns the metronome on; **Count-in** gives one bar (4 beats) before recording.
Sounds, mode and octave are locked while recording; the mixer sliders stay live and are recorded.

Drum presets (bank 128) record on channel 10; all drum tracks must use the same kit.
The click is heard only, never recorded. BPM sets the MIDI file tempo, so set it before
saving if you want the notes to line up with bars in a DAW. There is no quantize.

Tracks are remembered in this browser. The SoundFont is not: load it again after a reload.

## Save
- **Save MIDI**: one Standard MIDI File (format 1), one track per take.
- **Save WAV mix**: all unmuted tracks rendered offline. Choose rate and bit depth in **Setup**.
- Per-track **MIDI** / **WAV** buttons export a single track (stems).

A WAV render uses the loaded font and the current Master volume and Reverb amount.

## Limits
SF3 (compressed) fonts are not supported; 24-bit sample extensions play at 16-bit.
Very large fonts may exceed a phone's memory.
