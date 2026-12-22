# web-claude-emu-sf2-midi v1.1.1

Browser SoundFont (SF2) instrument: load a `.sf2`, play it from a MIDI controller,
computer keyboard or touch piano, layer or split two sounds, record multitrack takes,
and export MIDI or WAV.
No dependencies, no build step, nothing uploaded anywhere.

- [User guide](docs/USER_GUIDE_v1.1.1.md)
- [Developer guide](docs/DEVELOPER_GUIDE_v1.1.1.md)

## Publish on GitHub Pages
Settings → Pages → Source: *Deploy from a branch* → `main`, `/ (root)`.

## Run locally
`python3 -m http.server 8000`, then open http://localhost:8000 (opening the file directly will not work).

## Test
`npm test` (Node 20+).
