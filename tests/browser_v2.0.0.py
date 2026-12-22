"""browser_v2.0.0.py - end-to-end checks in Chromium.  Run: python3 tests/browser_v2.0.0.py
Needs `pip install playwright` and `playwright install chromium` (or set CHROME=/path)."""
import os, subprocess, sys, tempfile, time
from pathlib import Path
from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parent.parent
PORT = int(os.environ.get('PORT', '8791'))
URL = f'http://127.0.0.1:{PORT}/'
failures = []


def check(ok, message):
    print(('ok   ' if ok else 'FAIL ') + message, flush=True)
    if not ok:
        failures.append(message)


def until(predicate, what, seconds=30):
    end = time.time() + seconds
    while time.time() < end:
        try:
            if predicate():
                return check(True, what)
        except Exception:  # the page may be mid-reload
            pass
        time.sleep(0.1)
    check(False, what)


FAKE_MIDI = """
window.fakeIn = {id: 'k1', name: 'Fake Keys', state: 'connected', type: 'input'};
navigator.requestMIDIAccess = async () => ({inputs: new Map([['k1', window.fakeIn]])});
window.midi = (...d) => window.fakeIn.onmidimessage({data: d, target: window.fakeIn, timeStamp: performance.now()});
delete window.showSaveFilePicker;  // headless Chrome cannot answer the dialog
"""
TRACKS = """() => new Promise((done) => { const open = indexedDB.open('web-emu-sf2-midi', 1);
  open.onupgradeneeded = () => open.result.createObjectStore('kv');
  open.onsuccess = () => { const get = open.result.transaction('kv').objectStore('kv').get('tracks');
    get.onsuccess = () => { done(get.result ?? []); open.result.close(); }; }; })"""


def run(p, profile):
    ctx = p.chromium.launch_persistent_context(
        profile, executable_path=os.environ.get('CHROME') or None, accept_downloads=True,
        args=['--autoplay-policy=no-user-gesture-required'], viewport={'width': 1200, 'height': 900})
    # Data saver keeps the 148 MB default font out of the general tests.
    ctx.add_init_script(FAKE_MIDI + "Object.defineProperty(navigator, 'connection', {get: () => ({saveData: true})});")
    page = ctx.new_page()
    errors = []
    page.on('pageerror', lambda e: errors.append(str(e)))
    page.on('console', lambda m: errors.append(m.text) if m.type == 'error' else None)
    text = page.text_content
    tracks = lambda: page.evaluate(TRACKS)
    notes = lambda t: [e['d'][1] for e in t['events'] if e['d'][0] & 0xF0 == 0x90]
    voices = lambda: int(text('#voices').split()[0])
    ready = lambda: until(lambda: '▾' in (text('#parts') or ''), 'font ready')
    lcd = lambda: text('.part.upper .lcd .src') or ''

    page.goto(URL)
    ready()
    page.click('#midi')

    # record, reload, restore
    page.click('#record'); time.sleep(0.3)
    page.evaluate('midi(0x90, 60, 100)'); time.sleep(0.3); page.evaluate('midi(0x80, 60, 0)')
    page.click('#stop')
    until(lambda: len(tracks()) == 1, 'take saved to IndexedDB')
    page.reload(); ready(); page.click('#midi')
    check(text('#trackCount') == '1', 'take restored after reload')

    # chord mode
    page.select_option('.part select[aria-label="Upper chord"]', 'major')
    page.click('#record'); time.sleep(0.2)
    page.evaluate('midi(0x90, 60, 100)'); time.sleep(0.3); page.evaluate('midi(0x80, 60, 0)')
    page.click('#stop')
    until(lambda: sorted(notes(tracks()[-1])) == [60, 64, 67], 'chord mode records three notes')
    page.select_option('.part select[aria-label="Upper chord"]', 'off')

    # arpeggiator
    page.select_option('.part select[aria-label="Upper arp"]', 'up')
    page.select_option('.part select[aria-label="Upper rate"]', '1/16')
    page.click('#record'); time.sleep(0.2)
    page.evaluate('midi(0x90, 64, 100); midi(0x90, 60, 100)'); time.sleep(1.0)
    page.evaluate('midi(0x80, 64, 0); midi(0x80, 60, 0)'); time.sleep(0.2)
    page.click('#stop')
    until(lambda: len(notes(tracks()[-1])) >= 6 and set(notes(tracks()[-1])) == {60, 64}, 'arpeggiator records a pattern')
    until(lambda: voices() == 0, 'no stuck arpeggio notes')
    page.select_option('.part select[aria-label="Upper arp"]', 'off')

    # loop station: one bar at 240 BPM is one second
    page.click('#tab-tracks'); page.click('#clear'); page.click('#tab-play')
    page.fill('#bpm', '240'); page.click('#loop'); page.select_option('#bars', '1'); page.click('#record')
    time.sleep(0.4); page.evaluate('midi(0x90, 72, 100)'); time.sleep(0.15); page.evaluate('midi(0x80, 72, 0)')
    time.sleep(0.75)  # into the second pass, before the note comes round
    heard = []
    for _ in range(25):
        heard.append(voices()); time.sleep(0.05)
    check(max(heard) > 0, 'overdubbed note plays back on the next pass')
    check(page.is_disabled('#bpm') and '.' in text('#time'), 'loop locks tempo and shows bar.beat')
    page.evaluate('midi(0x90, 76, 100)'); time.sleep(0.15); page.evaluate('midi(0x80, 76, 0)'); time.sleep(1.1)
    page.click('#stop')
    until(lambda: len(tracks()) == 1 and sorted(notes(tracks()[0])) == [72, 76], 'loop takes merge into one track, once each')
    check(max(e['t'] for e in tracks()[0]['events']) < 1.0, 'loop track is one bar long')
    until(lambda: voices() == 0, 'loop stops cleanly')
    page.click('#loop'); page.fill('#bpm', '120')

    # piano roll: add, quantize, undo, save
    page.click('#tab-tracks'); page.click('.track button:text-is("Edit")')
    before = len(notes(tracks()[0]))
    box = page.locator('#editor canvas').bounding_box()
    page.mouse.click(box['x'] + box['width'] - 60, box['y'] + 40)
    page.click('#edQuantize'); page.click('#edSave')
    until(lambda: len(notes(tracks()[0])) == before + 1, 'piano roll adds a note')
    starts = [e['t'] for e in tracks()[0]['events'] if e['d'][0] & 0xF0 == 0x90]
    check(all(abs(t / 0.125 - round(t / 0.125)) < 1e-6 for t in starts), 'quantized to 1/16')
    page.click('#toast button')
    until(lambda: len(notes(tracks()[0])) == before, 'edit can be undone')

    # export, then import the exported file
    with page.expect_download() as info:
        page.click('#saveMidi')
    mid = Path(profile) / 'song.mid'
    info.value.save_as(mid)
    with page.expect_download(timeout=60000) as info:
        page.click('#saveWav')
    wav = Path(profile) / 'mix.wav'
    info.value.save_as(wav)
    data = wav.read_bytes()
    check(data[:4] == b'RIFF' and int.from_bytes(data[4:8], 'little') == len(data) - 8 and any(data[44:]), f'WAV streamed via OPFS, {len(data)} bytes')
    page.evaluate("""() => { window.showSaveFilePicker = async () => {
        const root = await navigator.storage.getDirectory(); window.picked = await root.getFileHandle('chosen.wav', {create: true}); return window.picked; }; }""")
    page.click('#saveWav')
    until(lambda: page.evaluate("async () => window.picked ? (await window.picked.getFile()).size : 0") == len(data), 'WAV streamed into a chosen file', 60)
    page.set_input_files('#midiFile', mid)
    until(lambda: len(tracks()) == 1 and len(notes(tracks()[0])) == before, 'MIDI file imports')
    page.click('#play'); until(lambda: voices() > 0, 'imported file plays'); page.click('#stop')

    # last SoundFont comes back
    page.click('#tab-setup')
    font = Path(profile) / 'My Font.sf2'
    font.write_bytes(next((ROOT / 'soundfonts').glob('*.sf2')).read_bytes().replace(b'EMU Demo', b'My  Font'))
    page.set_input_files('#file', font)
    until(lambda: 'My  Font' in lcd(), 'own font loads')
    time.sleep(0.5); page.reload()
    until(lambda: 'My  Font' in lcd(), 'own font restored after reload')

    # sound chips: full GM set, export, and restore
    page.click('#tab-setup'); page.select_option('#chip', 'nes')
    until(lambda: '2A03' in lcd(), 'NES chip loads')
    page.click('#tab-play'); page.keyboard.down('KeyQ'); until(lambda: voices() > 0, 'chip plays live'); page.keyboard.up('KeyQ')
    page.click('#tab-tracks')
    with page.expect_download(timeout=60000) as info:
        page.click('#saveWav')
    chip_wav = Path(profile) / 'chip.wav'
    info.value.save_as(chip_wav)
    check(any(chip_wav.read_bytes()[44:]), 'chip WAV export has audio')
    page.reload()
    until(lambda: '2A03' in lcd(), 'chip restored after reload')
    check(page.locator('#chip option').count() == 19, 'all eighteen chips are listed')
    for chip in ['opl3', 'opll', 'opn2', 'opm', 'vrc6', 'gb', 'snes', 'huc', 'tia', 'sid', 'pokey', 'paula', 'scc', 'pcspk', 'psg', 'sn76489', 'wsg']:
        page.click('#tab-setup'); page.select_option('#chip', chip); page.click('#tab-tracks'); page.click('#play')
        until(lambda: voices() > 0, f'{chip} plays the recorded take'); page.click('#stop')
    page.click('#tab-setup'); page.set_input_files('#file', font)
    until(lambda: 'My  Font' in lcd(), 'back to a SoundFont')
    time.sleep(0.5)

    # a changing voice count leaves the transport where it is
    where = lambda: page.evaluate("['record','play','stop'].map((id) => JSON.stringify(document.getElementById(id).getBoundingClientRect()))")
    for size in [(1200, 900), (900, 800), (700, 800)]:
        page.set_viewport_size({'width': size[0], 'height': size[1]})
        seen = []
        for count in ['0 voices', '1 voices', '88 voices', '256 voices']:
            page.evaluate('(t) => { document.getElementById("voices").textContent = t; }', count)
            seen.append(where())
        check(all(s == seen[0] for s in seen), f'transport does not move at {size[0]}px')
    page.set_viewport_size({'width': 1200, 'height': 900})

    # layer two different sources, picked from each LCD
    page.click('#tab-tracks'); page.click('#clear'); page.click('#tab-play'); page.click('[data-mode="layer"]')
    page.click('.part.upper .lcd'); page.select_option('#srcSelect', 'chip:sid')
    until(lambda: 'SID' in text('.part.upper .lcd .src'), 'upper part takes a chip')
    page.click('#browser .sheet-head button')
    page.click('.part.lower .lcd'); page.set_input_files('#srcFile', {'name': 'Second.sf2', 'mimeType': 'application/octet-stream', 'buffer': font.read_bytes()})
    until(lambda: 'Second.sf2' in text('.part.lower .lcd .src'), 'lower part takes its own SoundFont')
    page.click('#browser .sheet-head button')
    page.click('#tab-setup'); page.select_option('#chip', 'nes')
    until(lambda: 'Second.sf2' in text('.part.lower .lcd .src') and 'SID' in text('.part.upper .lcd .src'), 'parts keep their source when Setup changes')
    page.click('#tab-play'); page.keyboard.down('KeyQ'); until(lambda: voices() >= 2, 'both sources play'); page.keyboard.up('KeyQ')
    page.click('#midi'); page.click('#record'); time.sleep(0.2); page.evaluate('midi(0x90, 60, 100)'); time.sleep(0.3); page.evaluate('midi(0x80, 60, 0)'); page.click('#stop')
    until(lambda: sorted(t['source'] for t in tracks()) == ['chip:sid', f'file:{font.stat().st_size}-Second.sf2'], 'takes remember their source')
    page.click('#tab-tracks')
    with page.expect_download(timeout=60000) as info:
        page.click('#saveWav')
    both = Path(profile) / 'both.wav'
    info.value.save_as(both)
    check(any(both.read_bytes()[44:]), 'WAV export of mixed sources has audio')
    page.reload()
    until(lambda: 'Second.sf2' in (text('#parts') or '') and 'SID' in text('#parts'), 'part sources restored after reload')
    page.click('#tab-tracks'); page.click('#play'); until(lambda: voices() >= 2, 'restored takes play'); page.click('#stop')
    if os.environ.get('SHOTS'):
        page.set_viewport_size({'width': 390, 'height': 844}); page.click('#tab-play'); time.sleep(0.3)
        page.screenshot(path=f"{os.environ['SHOTS']}/layer.png")
        page.click('.part.lower .lcd'); time.sleep(0.3); page.screenshot(path=f"{os.environ['SHOTS']}/picker.png")
        page.click('#browser .sheet-head button'); page.set_viewport_size({'width': 1200, 'height': 900})
    page.click('#tab-play'); page.click('[data-mode="single"]')
    page.click('.part.upper .lcd'); page.select_option('#srcSelect', ''); page.click('#browser .sheet-head button')
    page.click('#tab-setup'); page.set_input_files('#file', font)
    until(lambda: 'My  Font' in lcd(), 'back to one source')
    time.sleep(0.5)

    # chord name, with the pedal holding it
    page.click('#tab-play'); page.click('#midi')
    page.evaluate('midi(0x90, 57, 90); midi(0x90, 60, 90); midi(0x90, 64, 90); midi(0x90, 67, 90)')
    until(lambda: text('#chordName') == 'Am7', 'chord is named above the keys')
    page.evaluate('midi(0xb0, 64, 127); midi(0x80, 57, 0); midi(0x80, 60, 0); midi(0x80, 64, 0); midi(0x80, 67, 0)')
    check(text('#chordName') == 'Am7', 'pedal keeps the chord')
    page.evaluate('midi(0xb0, 64, 0)'); until(lambda: text('#chordName') == '', 'chord clears')

    # playback head: moves, can be moved, returns
    page.click('#tab-tracks'); page.click('#clear')
    page.fill('#bpm', '120'); page.press('#bpm', 'Tab'); page.click('#record'); time.sleep(0.2)
    page.evaluate('midi(0x90, 60, 90); midi(0x90, 64, 90); midi(0x90, 67, 90)'); time.sleep(2.5)
    page.evaluate('midi(0x80, 60, 0); midi(0x80, 64, 0); midi(0x80, 67, 0)'); page.click('#stop')
    head = lambda: page.evaluate("parseFloat(document.querySelector('.head').style.left) || 0")
    page.click('#play'); until(lambda: head() > 5, 'playback head moves'); until(lambda: text('#chordName') == 'C', 'chord shown during playback')
    page.click('#stop'); check(head() == 0, 'head returns to the start')
    box = page.locator('.lane').first.bounding_box()
    page.mouse.click(box['x'] + box['width'] * 0.2, box['y'] + box['height'] / 2)
    check(abs(head() - 20) < 2, 'tapping a track moves the head')
    page.click('#play'); time.sleep(0.5); check(head() > 22, 'play starts from the head'); until(lambda: voices() > 0 or head() > 30, 'seeked playback runs'); page.click('#stop')
    if os.environ.get('SHOTS'):
        page.click('#play'); time.sleep(0.6); page.set_viewport_size({'width': 390, 'height': 844}); time.sleep(0.3)
        page.screenshot(path=f"{os.environ['SHOTS']}/head.png"); page.click('#stop'); page.set_viewport_size({'width': 1200, 'height': 900})
    page.click('#stop'); check(head() == 0, 'second Stop rewinds')

    # effects: apply, persist, export
    page.click('#tab-fx'); page.select_option('#fxPreset', 'Space echo')
    check(page.input_value('#fx-delay') == '0.4', 'preset sets the sliders')
    page.click('#tab-tracks'); page.click('#play'); until(lambda: voices() > 0, 'plays with effects'); page.click('#stop')
    with page.expect_download(timeout=60000) as info:
        page.click('#saveWav')
    wet = Path(profile) / 'wet.wav'
    info.value.save_as(wet)
    check(any(wet.read_bytes()[44:]), 'WAV with effects has audio')
    page.reload(); ready()
    page.click('#tab-fx'); check(page.input_value('#fxPreset') == 'Space echo' and page.input_value('#fx-feedback') == '0.55', 'effects restored')
    if os.environ.get('SHOTS'):
        page.set_viewport_size({'width': 390, 'height': 844}); time.sleep(0.3); page.screenshot(path=f"{os.environ['SHOTS']}/fx.png"); page.set_viewport_size({'width': 1200, 'height': 900})
    page.select_option('#fxPreset', 'Off'); page.click('#tab-play')

    # chord details, scale lock, chord track, effects per part and track
    page.click('#tab-play'); page.click('#midi')
    page.evaluate('midi(0x90, 64, 90); midi(0x90, 67, 90); midi(0x90, 72, 90)')
    until(lambda: text('#chordName') == 'C/E' and '1st inversion' in text('#chordInfo'), 'inversion is named')
    page.evaluate('midi(0x80, 64, 0); midi(0x80, 67, 0); midi(0x80, 72, 0)')
    page.select_option('#scaleName', 'major')
    page.evaluate('midi(0x90, 61, 90); midi(0x90, 64, 90); midi(0x90, 67, 90)')
    until(lambda: text('#chordName') == 'C' and 'I' in text('#chordInfo'), 'scale lock moves C sharp down and shows the degree')
    page.evaluate('midi(0x80, 61, 0); midi(0x80, 64, 0); midi(0x80, 67, 0)')
    check(page.locator('#piano .key.outside').count() > 0, 'keys outside the scale are dimmed')
    page.select_option('#scaleName', 'off'); check(page.locator('#piano .key.outside').count() == 0, 'dimming clears')
    page.click('#tab-tracks'); page.click('#clear'); page.click('#record'); time.sleep(0.2)
    page.evaluate('midi(0x90, 57, 90); midi(0x90, 60, 90); midi(0x90, 64, 90)'); time.sleep(2.3)
    page.evaluate('midi(0x80, 57, 0); midi(0x80, 60, 0); midi(0x80, 64, 0)'); page.click('#stop')
    until(lambda: 'Am' in (text('#chordBars') or ''), 'chord track lists the recorded chord')
    page.locator('#chordBars button').nth(1).click(); check(page.locator('#chordBars button.now').count() == 1, 'tapping a bar moves the head')
    page.click('#stop')
    page.click('#tab-play'); page.locator('.part.upper button', has_text='Effects').click()
    check(page.input_value('#fxTarget') == 'part0', 'part button opens its effects')
    page.select_option('#fxPreset', 'Space echo'); check(page.input_value('#fx-delay') == '0.4', 'part preset applied')
    page.select_option('#fxTarget', 'master'); check(page.input_value('#fx-delay') == '0', 'master is untouched')
    page.select_option('#fxTarget', 'track0'); page.select_option('#fxPreset', 'Lo-fi')
    page.click('#tab-tracks'); check('FX Lo-fi' in text('#tracks'), 'track shows its effect')
    page.click('#play'); until(lambda: voices() > 0, 'plays with a track effect'); page.click('#stop')
    if os.environ.get('SHOTS'):
        page.set_viewport_size({'width': 390, 'height': 844}); time.sleep(0.3); page.screenshot(path=f"{os.environ['SHOTS']}/chords.png")
        page.click('#tab-play'); page.select_option('#scaleName', 'major'); page.evaluate('midi(0x90, 64, 90); midi(0x90, 67, 90); midi(0x90, 72, 90)'); time.sleep(0.4)
        page.screenshot(path=f"{os.environ['SHOTS']}/scale.png"); page.evaluate('midi(0x80, 64, 0); midi(0x80, 67, 0); midi(0x80, 72, 0)')
        page.select_option('#scaleName', 'off'); page.set_viewport_size({'width': 1200, 'height': 900})
    page.reload(); ready()
    page.click('#tab-fx'); page.select_option('#fxTarget', 'part0'); check(page.input_value('#fxPreset') == 'Space echo', 'part effect restored')
    page.select_option('#fxTarget', 'track0'); check(page.input_value('#fxPreset') == 'Lo-fi', 'track effect restored')
    page.select_option('#fxPreset', 'Off'); page.select_option('#fxTarget', 'part0'); page.select_option('#fxPreset', 'Off'); page.click('#tab-play')

    # 2.0.0 regressions
    def take(*ns, seconds=1.0):
        page.click('#record'); time.sleep(0.2)
        for n in ns: page.evaluate(f'midi(0x90, {n}, 90)')
        time.sleep(seconds)
        for n in ns: page.evaluate(f'midi(0x80, {n}, 0)')
        page.click('#stop'); time.sleep(0.4)
    page.click('#midi'); page.click('#tab-tracks'); page.click('#clear'); take(60); take(64); take(67)
    page.click('#loop'); page.click('#play'); time.sleep(0.3); page.click('#tab-play'); page.click('#tab-tracks'); time.sleep(2.0)
    seen = []
    for _ in range(25): seen.append(head()); time.sleep(0.1)
    check(max(seen) > 75, 'the head spans the loop after a tab switch')
    page.click('#stop'); page.click('#loop')
    page.click('#tab-fx'); page.select_option('#fxTarget', 'track1')
    page.click('#tab-tracks'); page.locator('#tracks li').nth(0).locator('button', has_text='Delete').click()
    page.click('#tab-fx')
    page.evaluate("""() => { window.writes = 0; const put = IDBObjectStore.prototype.put;
        IDBObjectStore.prototype.put = function (...a) { window.writes++; return put.apply(this, a); };
        const s = document.querySelector('#fx-crush'); for (let i = 1; i <= 20; i++) { s.value = i / 40; s.dispatchEvent(new Event('input')); } }""")
    time.sleep(1)
    check(page.evaluate('window.writes') == 1, 'a slider drag is written once')
    check([notes(t) for t in tracks() if t.get('fx')] == [[64]], 'effects stay on the chosen take after a delete')
    page.click('#tab-play'); page.locator('.part.upper button', has_text='Pedal').click()
    page.evaluate('midi(0xb0, 64, 127); midi(0x90, 60, 90); midi(0x90, 64, 90); midi(0x90, 67, 90)')
    page.evaluate('midi(0x80, 60, 0); midi(0x80, 64, 0); midi(0x80, 67, 0)')
    check(text('#chordName') == '', 'a part with Pedal off is not held by the pedal')
    page.evaluate('midi(0xb0, 64, 0)'); page.locator('.part.upper button', has_text='Pedal').click()

    # backing tracks and the cached chord track
    page.click('#tab-tracks'); page.click('#clear'); page.click('#tab-back')
    check(page.locator('#progList button').count() > 50, 'progressions are listed')
    page.select_option('#backSection', 'bridge'); check(page.locator('#progList button').count() > 5, 'bridge progressions are listed')
    page.select_option('#backSection', 'all'); page.select_option('#backOrder', 'rare')
    check(page.text_content('#progList .rank') != '#1', 'order can be reversed'); page.select_option('#backOrder', 'top')
    page.locator('#progList button').first.click(); page.select_option('#backKey', '0'); page.select_option('#backDrums', 'rock')
    if os.environ.get('SHOTS'):
        page.set_viewport_size({'width': 390, 'height': 844}); time.sleep(0.3); page.screenshot(path=f"{os.environ['SHOTS']}/backing.png"); page.set_viewport_size({'width': 1200, 'height': 900})
    page.click('#backPlay'); until(lambda: voices() > 0, 'backing plays'); page.click('#stop')
    check(page.input_value('#bpm') == '120' and [t.get('gen') for t in tracks()] == ['chords', 'bass', 'drums'], 'three backing tracks at the style tempo')
    check(all(c in text('#chordBars') for c in ['C', 'G', 'Am', 'F']), 'chord track shows the progression')
    page.evaluate("document.querySelector('#chordBars button').kept = true")
    page.click('#tab-play'); page.click('#tab-tracks')
    check(page.evaluate("document.querySelector('#chordBars button').kept === true"), 'a tab visit does not recalculate the chord track')
    page.fill('#bpm', '90'); page.press('#bpm', 'Tab')
    check(page.evaluate("document.querySelector('#chordBars button').kept !== true"), 'a tempo change recalculates it')
    page.fill('#bpm', '120'); page.press('#bpm', 'Tab')
    page.click('#tab-back'); page.select_option('#backDrums', 'jazz'); page.click('#backDrumsOnly')
    check([t['name'] for t in tracks()][-1] == 'Drums: Jazz swing' and len(tracks()) == 3, 'drums only replaces the drums')
    page.reload(); ready(); page.click('#tab-back'); check(page.input_value('#backDrums') == 'jazz', 'backing choices restored')

    # a failed read of saved takes must not overwrite them or delete their fonts
    stored = lambda: page.evaluate("""() => new Promise((ok) => { indexedDB.open('web-emu-sf2-midi').onsuccess = (e) => {
        const kv = e.target.result.transaction('kv').objectStore('kv'), tracks = kv.get(IDBKeyRange.only('tracks')), keys = kv.getAllKeys();
        keys.onsuccess = () => ok([JSON.stringify(tracks.result), keys.result.sort()]); }; })""")
    before = stored()
    page.add_init_script("""if (sessionStorage.getItem('failRead')) { const get = IDBObjectStore.prototype.get;
        IDBObjectStore.prototype.get = function (key) { if (key === 'tracks') throw new Error('broken'); return get.call(this, key); }; }""")
    page.evaluate("sessionStorage.setItem('failRead', '1')"); page.reload(); ready(); page.click('#midi')
    page.click('#record'); time.sleep(0.2); page.evaluate('midi(0x90, 62, 90)'); time.sleep(0.2); page.evaluate('midi(0x80, 62, 0)'); page.click('#stop'); time.sleep(0.5)
    check(stored() == before, 'a failed read leaves saved takes and fonts untouched')
    page.evaluate("sessionStorage.removeItem('failRead')"); page.reload(); ready()

    # phone layout
    for width, height in [(390, 844), (360, 780), (844, 390)]:
        page.set_viewport_size({'width': width, 'height': height}); time.sleep(0.4)
        check(page.evaluate('document.documentElement.scrollWidth <= innerWidth'), f'no sideways scroll at {width}x{height}')
        if os.environ.get('SHOTS'):
            page.screenshot(path=f"{os.environ['SHOTS']}/play{width}.png")
    page.set_viewport_size({'width': 390, 'height': 844})
    page.click('#tab-tracks')
    if os.environ.get('SHOTS'):
        page.screenshot(path=f"{os.environ['SHOTS']}/tracks.png")
    page.click('.track button:text-is("Edit")'); time.sleep(0.3)
    if os.environ.get('SHOTS'):
        page.screenshot(path=f"{os.environ['SHOTS']}/editor.png")
    page.click('#edCancel')

    # 2.0.0: unsaved edits need a second request; an edited backing track is no longer replaced
    page.click('.track button:text-is("Edit")'); time.sleep(0.3)
    page.click('#edZoomOut'); page.locator('#editor canvas').click(position={'x': 120, 'y': 40}); time.sleep(0.2)
    page.keyboard.press('Escape'); time.sleep(0.2)
    check(page.locator('#editor[open]').count() == 1 and 'Discard' in text('#edCancel'), 'Escape asks before discarding edits')
    page.click('#edCancel')
    check(page.locator('#editor[open]').count() == 0, 'a second request discards')
    page.click('#tab-play'); page.focus('#tab-play'); page.keyboard.press('ArrowRight')
    check(page.get_attribute('#tab-tracks', 'aria-selected') == 'true', 'arrow keys move between tabs')
    page.set_viewport_size({'width': 844, 'height': 390}); time.sleep(0.4)
    check(page.evaluate("document.querySelector('.dock').offsetTop - document.querySelector('.tabs').getBoundingClientRect().bottom") >= 80, 'a sideways phone still shows the page')
    check(page.locator('#panic').is_visible(), 'Panic is reachable on a sideways phone')
    page.set_viewport_size({'width': 390, 'height': 844}); time.sleep(0.3)

    # offline: everything needed must come from the caches
    page.evaluate('navigator.serviceWorker.ready.then(() => true)')
    ctx.set_offline(True)
    page.reload()
    until(lambda: 'My  Font' in lcd(), 'starts offline')
    page.click('#tab-tracks')
    with page.expect_download(timeout=60000):
        page.click('#saveWav')
    check(True, 'WAV export works offline')
    ctx.set_offline(False)
    check(not errors, f'no page errors {errors}')
    ctx.close()


def default_font(p):
    """The real start-up: demo first, then FluidR3 in the background."""
    browser = p.chromium.launch(executable_path=os.environ.get('CHROME') or None)
    page = browser.new_page()
    page.goto(URL)
    until(lambda: 'Fluid R3' in (page.text_content('.part.upper .lcd .src') or ''), 'FluidR3 GM loads by default', 90)
    browser.close()


server = subprocess.Popen([sys.executable, '-m', 'http.server', str(PORT), '--bind', '127.0.0.1', '--directory', str(ROOT)],
                          stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
try:
    time.sleep(1)
    with sync_playwright() as playwright, tempfile.TemporaryDirectory() as profile:
        run(playwright, profile)
        default_font(playwright)
finally:
    server.terminate()
print(f'{len(failures)} failure(s)')
sys.exit(1 if failures else 0)
