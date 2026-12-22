# Web EMU SF2 MIDI - User Guide v2.0.0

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

## Sound chips

In **Setup**, pick **Sound chip** to play without a SoundFont. Each chip has all 128 General MIDI instruments and the drum keys 35-81.

| Chip | Character |
| --- | --- |
| OPL3 | 2-operator FM with several waveforms (AdLib, Sound Blaster) |
| OPLL | Plainer, grittier 2-operator FM (MSX-MUSIC, Master System FM) |
| OPN2 | 4-operator FM with a 9-bit output (Mega Drive) |
| OPM | Clean 4-operator FM with inharmonic bells (arcade, X68000) |
| 2A03 | NES pulse, stepped triangle and noise |
| VRC6 | Extra Famicom pulses with many widths, and a staircase saw |
| Game Boy | Pulse, 4-bit wavetable and noise |
| S-DSP | Smooth, soft samples with more echo (Super Nintendo) |
| HuC6280 | 5-bit wavetables (PC Engine) |
| TIA | Square and buzzy polynomial tones (Atari 2600) |
| SID | Saw, triangle and pulse through a resonant filter (Commodore 64) |
| POKEY | Square and polynomial distortion (Atari 8-bit) |
| Paula | 8-bit samples, low-pass filter, wide stereo (Amiga) |
| SCC | 32-step wavetables (MSX) |
| PC speaker | One bit: on or off |
| AY-3-8910 | Square waves and noise |
| SN76489 | Squares, narrow buzz bass and 2 dB volume steps |
| Namco WSG | Bright 4-bit arcade wavetables |

TIA and POKEY are kept in tune: the real chips have coarse pitch dividers that miss many notes.

Layer, split, recording, MIDI import and WAV export work as with a SoundFont, and your chip is remembered after a reload. The sounds are original patches in each chip's style: they are not cycle-accurate, do not copy any game or card's instrument bank, and are not limited to the real chip's few voices.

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

### A different source for each part

Tap a part's LCD, then pick **Source** at the top of the list:

- **Same as Setup** follows whatever you load in Setup.
- **SoundFonts** lists the fonts on this site and any you have opened. **Open .sf2** adds one for this part only.
- The chip groups list all 18 sound chips.

In Layer or Split, each part can use its own source, for example a SoundFont piano over a SID bass. Recorded tracks remember their source for playback and WAV export. MIDI files do not store it. Every extra SoundFont uses more memory, so two large fonts may be too much for a phone.

## Play
- **Tap to start audio**: browsers need one tap or click before sound starts.
- **Connect MIDI**: allow access. Works in Chrome, Edge and Firefox; Safari and iOS have no Web MIDI.
  Velocity, sustain, mod wheel, expression, pitch bend and aftertouch go to the active parts.
  A hardware volume knob (CC7) moves Master volume; program change selects the Upper sound.
  Pan and effect sends are set on screen. **MIDI touch** (Setup) changes the velocity response.
- **Computer keys**: `Z`-`M` lower octave, `Q`-`P` upper, `←` `→` change octave, `Space` sustain.
- **Touch piano**: multi-touch and glide; lower on a key is louder.
- **Panic** silences everything and resets controllers.
- **Screens**: on a phone the controls take two rows; held sideways, they take one and the keys shrink, so the page stays visible.
- **Tabs**: with a keyboard, `←` `→` `Home` `End` move between tabs while one is focused.

## Chord display
The name of what you are playing shows above the keys, with its position: `C/E · 1st inversion` (the part after the slash is the lowest note). Notes held by the sustain pedal count, drum parts do not, and during playback it follows your tracks. It knows triads, sixths, sevenths, altered sevenths, ninths, elevenths and thirteenths. A set with no common name is listed note by note. With scale lock on, the degree in the key is added (`· vi7`) and notes are spelled with flats or sharps to suit the key.

## Chord track
The **Tracks** tab lists the chords of your recorded tracks bar by bar, up to two per bar. A bass note that only moves within the same chord is not listed again. It updates when notes, mutes, tempo or key change. Tap a bar to move the playback head there, and use **Copy chart** to copy it as text. Drum and muted tracks are ignored, and brief passing notes are left out. It is worked out from the notes, so treat busy passages as a best guess; it assumes 4/4.

## Backing: progressions, bass and drums
Open the **Backing** tab. Pick a key and a progression; filter by **Mode** or **Section** (verse, pre-chorus, chorus, bridge, full forms such as 12-bar blues). The list is ordered by how common each progression is, most common first, and **Order** reverses it. That ranking is an estimate, not chart data.

Under **Band**, choose the chord pattern and sound, bass on or off, a drum style and how many times to repeat. **Add and play** or **Add to tracks** creates ordinary tracks, one chord per bar in 4/4, which you can edit, mute, delete and export. Adding again replaces the earlier backing tracks (with Undo); your own takes stay. **Drums only** replaces just the drums and matches the length of your other tracks.

With **Style tempo** on, the drum style sets the tempo, unless you have takes of your own. Changing the tempo later does not stretch tracks that already exist: add the backing again instead.

## Scale lock
On the **Sounds** tab, pick a key and a scale. Every key you press, on screen, computer keyboard or MIDI controller, plays the nearest note of that scale (the lower one on a tie), and keys outside it are dimmed. With chord mode on, seven-note scales build chords from the scale itself, so **Major** on D in C major plays D minor. Drum parts and already recorded notes are not changed.

## Effects
Open the **Effects** tab and choose what to **Apply to**:

- **Master**: the whole mix.
- **Upper** or **Lower part** (also via the **Effects** button on each sound card): for example delay on the lead but not the drums. Takes you record keep the part's effects.
- **A track**: change the effects of something already recorded. Drum tracks share one set.

Pick a preset (Warm, Punch, Wide, Space echo, Lo-fi, Overdrive) or move the sliders:

- **Drive** and **Lo-fi crush** add grit.
- **Bass, Mid, Treble** are a three-band equalizer.
- **Compressor** evens out loud and quiet notes.
- **Stereo width** goes from mono (0%) to wide (200%).
- **Delay** is a left/right echo timed to the tempo (at very slow tempos the time is halved to stay on the beat); **Delay repeats** sets how long it lasts.

**Off** restores the unprocessed sound. Part and track effects run before the master effects; the shared reverb and chorus are not affected by them. All effects are saved on your device and included in WAV export. MIDI files cannot store them.

## Chords and arpeggiator
Each part has four menus. **Chord** turns one key into a chord (not for drum kits). **Arp** plays the
keys you hold one at a time: up, down, up/down, as played or random, at the chosen **Rate**, over
1 to 3 **Octaves**. While recording or playing, the arpeggio locks to the tempo grid.

## Loop station
Turn on **Loop**, choose 1 to 8 bars, then press **Rec**. Keep playing: each note is heard again on the
next pass, so you build up layers. Press **Stop** to keep the loop as one track per part. The time
display shows bar.beat. Tempo and loop length are locked while it runs.
**Play** with Loop on repeats the first bars of your tracks. Pedal and wheel moves are looped too.

## Import a MIDI file
In **Tracks**, press **Import MIDI** (or drop a `.mid` file on the page). Each MIDI channel becomes a
track, played with your SoundFont; channel 10 uses drum kits. It replaces your tracks; **Undo** brings
them back. Files up to 16 MB; MIDI format 2 is not supported.

## Edit notes
Press **Edit** on a track.
- Drag a note to move it; drag its right edge to change its length.
- Tap an empty spot to add a note; drag empty space to scroll.
- **Quantize** moves every note start onto the chosen grid, using the current BPM.
- Arrow buttons or keys nudge the selected note; **Delete** removes it. **Undo** and **Redo** work here.
- **Save** applies the changes (with one more Undo), **Cancel** discards them. After a change, Cancel or `Esc` asks first: **Discard changes?**
- An edited backing track counts as your own, so adding a new backing keeps it (and adds beside it; delete or mute it if you do not want both).

## Offline and installing
After one online visit the app opens without a connection. Use your browser's **Install** or
**Add to Home Screen** for an app icon. FluidR3 GM is available offline once it has finished downloading.

## Playback head
On the **Tracks** tab a red line shows the position, over numbered bar lines. Tap any track to move it: **Play** starts from there, and tapping during playback jumps. Press **Stop** while stopped to return to the start. Recording and loops always start at the beginning.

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

Tracks, settings and the last SoundFont you chose are remembered in this browser and come back after a
reload. A very large font may not fit; you are told if so. Clearing site data removes everything.

## Save
- **Save MIDI**: one Standard MIDI File (format 1), one track per take.
- **Save WAV mix**: all unmuted tracks rendered offline. Choose rate and bit depth in **Setup**.
- Per-track **MIDI** / **WAV** buttons export a single track (stems).

In desktop Chrome and Edge you choose where the WAV goes and it is written there as it renders.
Other browsers render to private storage and then download it.

A WAV render uses the loaded font and the current Master volume and Reverb amount.

## Limits
SF3 (compressed) fonts are not supported; 24-bit sample extensions play at 16-bit.
Very large fonts may exceed a phone's memory.
