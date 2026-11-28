#!/usr/bin/env python3
"""UI test for adding a recorder by InstaOn serial number (against tools/fake-p2p.js).
Needs: fake-dvr.js, fake-p2p.js, and  node tools/bridge.js --port 8724 --p2p-test-server 127.0.0.1:18800
   python3 tools/test-ui-p2p.py [outdir]
"""
import sys, os, time
from playwright.sync_api import sync_playwright

OUT = sys.argv[1] if len(sys.argv) > 1 else '/tmp/mytcam-ui-p2p'
os.makedirs(OUT, exist_ok=True)
fails = []
def check(c, m):
    print(('PASS ' if c else 'FAIL ') + m)
    if not c: fails.append(m)

with sync_playwright() as p:
    b = p.chromium.launch(channel='chrome', args=['--autoplay-policy=no-user-gesture-required'])
    page = b.new_page(viewport={'width': 2560, 'height': 1080})
    errors = []
    page.on('pageerror', lambda e: errors.append(str(e)))
    page.goto('http://127.0.0.1:8724/')
    page.evaluate('localStorage.clear()'); page.reload(); time.sleep(1)
    page.keyboard.press('Enter'); time.sleep(0.3)
    mode = page.evaluate("() => document.querySelector('#screen-device').getAttribute('data-mode')")
    check(mode == 'p2p', 'add form defaults to InstaOn (%s)' % mode)
    check(page.evaluate("() => getComputedStyle(document.querySelector('input[name=host]').parentElement).display") == 'none', 'IP fields hidden in InstaOn mode')
    page.fill('input[name=name]', 'ARComplex')
    page.fill('input[name=serial]', '2101011696002410')
    page.fill('input[name=pass]', 'admin123')
    page.screenshot(path=f'{OUT}/01-form-instaon.png')
    page.click('#btn-test')
    page.wait_for_function("() => /Connected|failed|refused|Wrong/.test(document.querySelector('#device-form-status').textContent)", timeout=40000)
    st = page.inner_text('#device-form-status')
    check('Connected' in st and 'InstaOn' in st and 'RTSP' in st, 'test connection: ' + st)
    page.screenshot(path=f'{OUT}/02-form-connected.png')
    page.click('#btn-save')
    page.wait_for_selector('#screen-home.active', timeout=40000)
    page.wait_for_selector('.badge.ok', timeout=20000)
    card = page.inner_text('.card[data-dev]')
    check('InstaOn' in card and 'cameras' in card, 'card shows InstaOn + cameras: ' + card.replace('\n', ' | '))
    page.screenshot(path=f'{OUT}/03-home.png')
    page.keyboard.press('Enter')
    page.wait_for_selector('#screen-grid.active')
    time.sleep(6)
    # P2P grid uses live RTSP video (no snapshots). Expect playing <video> tiles.
    playing = page.evaluate("() => [...document.querySelectorAll('.tile video')].filter(v => v.currentTime > 0.3).length")
    check(playing >= 1, 'grid plays live video over InstaOn: %d tiles' % playing)
    page.screenshot(path=f'{OUT}/04-grid.png')
    page.keyboard.press('Enter')
    page.wait_for_selector('#screen-player.active')
    time.sleep(5)
    vs = page.evaluate("() => { const v = document.querySelector('#video'); return {t: v.currentTime, w: v.videoWidth} }")
    check(vs['w'] == 704 and vs['t'] > 1, 'live video over InstaOn: %s' % vs)
    page.screenshot(path=f'{OUT}/05-player.png')
    check(not errors, 'no JS errors %s' % errors[:3])
    b.close()
print('ALL PASSED' if not fails else '%d FAILURE(S)' % len(fails))
sys.exit(1 if fails else 0)
