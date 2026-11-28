#!/usr/bin/env python3
"""Drive the app in Chrome at 1920x1080 using only remote-style keys (arrows/Enter/Escape).
Needs: tools/fake-dvr.js on 8554/8080 and tools/bridge.js on 8723 running.
   python3 tools/test-ui.py [outdir]
"""
import sys, os, time
from playwright.sync_api import sync_playwright

OUT = sys.argv[1] if len(sys.argv) > 1 else '/tmp/mytcam-ui'
W, H = (int(x) for x in (sys.argv[2] if len(sys.argv) > 2 else '1920x1080').split('x'))
os.makedirs(OUT, exist_ok=True)
fails = []

def check(cond, msg):
    print(('PASS ' if cond else 'FAIL ') + msg)
    if not cond: fails.append(msg)

def focused(page):
    return page.evaluate("() => { const e = document.querySelector('.screen.active .focused'); return e ? (e.id || e.getAttribute('name') || e.getAttribute('data-ch') || e.textContent.trim().slice(0,30)) : null }")

def active(page):
    return page.evaluate("() => document.querySelector('.screen.active').id")

def video_state(page, sel='#video'):
    return page.evaluate(f"""() => {{ const v = document.querySelector('{sel}'); return v ? {{t: v.currentTime, w: v.videoWidth, h: v.videoHeight, buf: v.buffered.length ? v.buffered.end(v.buffered.length-1) : 0}} : null }}""")

with sync_playwright() as p:
    b = p.chromium.launch(channel='chrome', args=['--autoplay-policy=no-user-gesture-required'])
    page = b.new_page(viewport={'width': W, 'height': H})
    errors = []
    page.on('console', lambda m: errors.append(m.text) if m.type == 'error' else None)
    page.on('pageerror', lambda e: errors.append(str(e)))
    page.goto('http://127.0.0.1:8723/')
    page.evaluate('localStorage.clear()')
    page.reload()
    time.sleep(1)
    page.screenshot(path=f'{OUT}/01-home-empty.png')
    check(active(page) == 'screen-home', 'starts on home')
    check(focused(page) == 'card-add', 'Add card focused: %s' % focused(page))

    page.keyboard.press('Enter'); time.sleep(0.3)
    check(active(page) == 'screen-device', 'Enter opens add form')
    # switch to "Local IP address", then type into fields moving with DOWN like a remote
    check(focused(page) == 'InstaOn (serial number)', 'InstaOn option focused first: %s' % focused(page))
    page.keyboard.press('ArrowRight'); page.keyboard.press('Enter'); time.sleep(0.2)
    page.keyboard.press('ArrowDown')
    check(focused(page) == 'name', 'down reaches Name: %s' % focused(page))
    # Press OK to open the field (keyboard) before typing, like a real remote.
    def edit(text, clear=False):
        page.keyboard.press('Enter')  # focus the highlighted field
        if clear: page.keyboard.press('Control+A')
        page.keyboard.type(text)
    edit('Shop DVR')
    page.keyboard.press('ArrowDown'); edit('127.0.0.1')
    page.keyboard.press('ArrowDown'); edit('8080', clear=True)  # http port
    page.keyboard.press('ArrowRight'); edit('8554', clear=True)  # number field: right moves to RTSP
    page.keyboard.press('ArrowDown')  # password (nearest below RTSP)
    check(focused(page) == 'pass', 'down from RTSP port reaches password: %s' % focused(page))
    edit('admin123')
    page.keyboard.press('ArrowDown')
    f = focused(page)
    # move to Save
    for _ in range(4):
        if f == 'btn-save': break
        page.keyboard.press('ArrowLeft'); f = focused(page)
    check(f == 'btn-save', 'navigated to Save: %s' % f)
    page.screenshot(path=f'{OUT}/02-device-form.png')
    page.keyboard.press('Enter')
    page.wait_for_selector('#screen-home.active', timeout=10000)
    page.wait_for_selector('.badge.ok', timeout=10000)
    time.sleep(0.5)
    page.screenshot(path=f'{OUT}/03-home-device.png')
    check(page.inner_text('.card[data-dev] .sub:nth-of-type(3)').startswith('4 cameras') or '4 cameras' in page.inner_text('.card[data-dev]'), 'device shows 4 cameras')

    page.keyboard.press('Enter')
    page.wait_for_selector('#screen-grid.active')
    time.sleep(3)
    page.screenshot(path=f'{OUT}/04-grid-snapshots.png')
    loaded = page.evaluate("() => [...document.querySelectorAll('.tile img')].filter(i => i.naturalWidth > 0).length")
    check(loaded == 4, 'grid shows 4 snapshots (%d)' % loaded)
    check(focused(page) == '1', 'first tile focused: %s' % focused(page))
    page.keyboard.press('ArrowRight')
    check(focused(page) == '2', 'right moves to tile 2')
    page.keyboard.press('ArrowLeft')
    check(focused(page) == '1', 'left back to tile 1: %s' % focused(page))
    page.keyboard.press('Enter')
    time.sleep(0.5)
    check(active(page) == 'screen-player', 'Enter opens player (on %s)' % active(page))
    page.wait_for_selector('#screen-player.active')
    time.sleep(4)
    vs = video_state(page)
    check(vs and vs['w'] == 704 and vs['t'] > 1.0, 'H.264 live playing in <video>: %s' % vs)
    lag = vs['buf'] - vs['t'] if vs else 99
    check(lag < 1.6, 'live latency in buffer %.2fs' % lag)
    page.screenshot(path=f'{OUT}/05-player-h264.png')
    time.sleep(6)
    page.screenshot(path=f'{OUT}/05b-player-overlay-hidden.png')
    hidden = page.evaluate("() => document.querySelector('#player-overlay').classList.contains('hidden')")
    check(hidden, 'overlay auto-hides')

    # channel up -> ch2 (H.265)
    page.keyboard.press('PageUp')
    time.sleep(4)
    info = page.inner_text('#player-info')
    snapshot_on = page.evaluate("() => getComputedStyle(document.querySelector('#player-snap')).display")
    hevc = page.evaluate("() => MediaSource.isTypeSupported('video/mp4; codecs=\"hvc1.1.6.L90.90\"')")
    vs2 = video_state(page)
    print('   this Chrome supports HEVC MSE:', hevc, vs2)
    if hevc:
        check(vs2['w'] == 704 and vs2['t'] > 1, 'H.265 live playing')
    else:
        check(snapshot_on == 'block' and 'not supported' in info, 'H.265 falls back to snapshots with message')
    page.screenshot(path=f'{OUT}/06-player-h265.png')

    # PTZ mode: focus PTZ button
    page.keyboard.press('PageDown'); time.sleep(1)
    for _ in range(5):
        if focused(page) == 'btn-ptz': break
        page.keyboard.press('ArrowRight')
    page.keyboard.press('Enter'); time.sleep(0.3)
    ptz = page.evaluate("() => document.querySelector('#screen-player').classList.contains('ptz-on')")
    check(ptz, 'PTZ mode on')
    page.keyboard.down('ArrowUp'); time.sleep(0.3); page.keyboard.up('ArrowUp'); time.sleep(0.5)
    page.screenshot(path=f'{OUT}/07-ptz.png')
    page.keyboard.press('Escape'); time.sleep(0.2)
    check(active(page) == 'screen-player' and not page.evaluate("() => document.querySelector('#screen-player').classList.contains('ptz-on')"), 'Back leaves PTZ but stays in player')

    page.keyboard.press('Escape'); time.sleep(0.5)
    check(active(page) == 'screen-grid', 'Back returns to grid')
    v_after = page.evaluate("() => document.querySelector('#video').getAttribute('src')")
    check(not v_after, 'player released video decoder')

    # layout 9 via header
    page.keyboard.press('ArrowUp'); time.sleep(0.2)
    for _ in range(6):
        if focused(page) == '9': break
        page.keyboard.press('ArrowLeft' if focused(page) in ('16', '◀', '▶', 'Playback', 'Edit') else 'ArrowRight')
    page.keyboard.press('Enter'); time.sleep(2.5)
    tiles = page.evaluate("() => document.querySelectorAll('.tile').length")
    check(tiles == 9, '9-way layout (%d tiles)' % tiles)
    page.screenshot(path=f'{OUT}/08-grid-9.png')

    # playback
    page.click('#btn-playback')
    page.wait_for_selector('#screen-playback.active')
    page.wait_for_selector('[data-file]', timeout=8000)
    page.screenshot(path=f'{OUT}/09-playback-search.png')
    n = page.evaluate("() => document.querySelectorAll('[data-file]').length")
    check(n == 3, 'playback search lists 3 recordings')
    time.sleep(0.2)
    check((focused(page) or '').startswith('08:00'), 'first recording focused after search: %s' % focused(page))
    page.keyboard.press('Enter')
    page.wait_for_selector('#screen-player.active')
    time.sleep(4)
    vs = video_state(page)
    check(vs and vs['t'] > 1, 'playback video playing: %s' % vs)
    page.screenshot(path=f'{OUT}/10-playback-player.png')
    page.keyboard.press('Escape'); time.sleep(0.3)
    check(active(page) == 'screen-playback', 'back to playback list')
    page.keyboard.press('Escape'); page.keyboard.press('Escape'); time.sleep(0.3)
    check(active(page) == 'screen-home', 'back to home')

    # settings: live grid
    page.click('#btn-settings'); time.sleep(0.3)
    page.keyboard.press('ArrowRight')  # select next option
    page.screenshot(path=f'{OUT}/11-settings.png')
    page.click('#btn-settings-save'); time.sleep(0.5)
    page.keyboard.press('Enter')
    page.wait_for_selector('#screen-grid.active')
    page.evaluate("() => {}")
    # make sure layout 4
    page.click('[data-layout="4"]')
    time.sleep(5)
    playing = page.evaluate("() => [...document.querySelectorAll('.tile video')].filter(v => v.currentTime > 0.5).length")
    print('   live grid tiles playing:', playing)
    check(playing >= 3, 'live grid plays H.264 tiles (%d of 4, ch2 is H.265)' % playing)
    page.screenshot(path=f'{OUT}/12-grid-live.png')

    real_errors = [e for e in errors if 'favicon' not in e]
    check(not real_errors, 'no JS errors: %s' % real_errors[:5])
    b.close()

print('ALL PASSED' if not fails else '%d FAILURE(S)' % len(fails))
sys.exit(1 if fails else 0)
