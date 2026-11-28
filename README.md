# myTcam

Camera viewer for LG webOS smart monitors and TVs. Connects to a locally owned CP Plus / Dahua DVR through the vendor's documented HTTP CGI API (HTTP Digest login) and RTSP.

## Architecture

```
CP Plus DVR (HTTP CGI + RTSP)
   │
   ├── Snapshot / MJPEG ──────────────────────────► webOS app
   │     (fetched with Digest auth, drawn as images)
   │
   └── RTSP ──► go2rtc on your LAN (RTSP → HLS) ──► webOS app
```

webOS web apps cannot play RTSP, so there are three stream modes:

| Mode | Quality | Needs |
|------|---------|-------|
| **Snapshot polling** (default) | 1 frame every 1–4 s | DVR HTTP port reachable |
| **MJPEG** | Smooth, if the DVR's MJPEG sub stream is enabled. Falls back to snapshots | DVR HTTP port reachable |
| **HLS** | Best (H.264), ~3–5 s delay. Also enables recording playback | [go2rtc](https://github.com/AlexxIT/go2rtc) on a LAN machine |

## Features

- Setup screen with connection test
- Live grid 2×2 / 3×3 / 4×4 (sub stream), fullscreen single channel (main stream)
- PTZ: hold a direction key to move, release to stop; zoom; presets 1–9
- Snapshot preview overlay
- Recording search by channel, date and time range; playback via go2rtc
- Full 5-way remote navigation on every screen, plus Magic Remote pointer support

## Remote control

| Screen | Key | Action |
|--------|-----|--------|
| Setup | ▲ ▼ / ◀ ▶ / OK | Move between fields / change a selection / type or press |
| Grid | D-pad / OK | Pick a camera / open it fullscreen |
| | RED / GREEN / YELLOW / BLUE | Menu / layout / snapshot / playback |
| | BACK | Settings |
| Fullscreen | ◀ ▶ | Previous / next channel |
| | RED / GREEN / BACK | PTZ / snapshot / grid |
| PTZ | D-pad (hold) / YELLOW / BLUE | Pan-tilt / zoom in / zoom out |
| | 1–9 / OK / RED | Preset / stop / close PTZ |
| Playback | ▲ ▼ / OK / BACK | Move / search or play / live view |

When testing in a desktop browser: F1–F4 = RED/GREEN/YELLOW/BLUE, Esc = BACK.

## Try it without a DVR (mock)

```bash
python3 tools/make_mock_frames.py   # once, macOS: generates tools/mock-media/
node tools/dvr-dev-server.js        # http://127.0.0.1:8090
```

Open http://127.0.0.1:8090 and connect to host `127.0.0.1`, port `8090`, user `admin`. The mock password is the default in `tools/dvr-dev-server.js`, or whatever you set in `MOCK_DVR_PASS`. The mock implements Digest login, device info, snapshots, MJPEG, PTZ, presets and recording search. Use `--channel-base 0` to imitate firmware that numbers channels from 0.

## Use a real DVR from a desktop browser (proxy)

Browsers block cross-origin requests to the DVR. The dev server can forward them and add CORS headers:

```bash
node tools/dvr-dev-server.js --target http://192.168.1.108
```

Then connect to `127.0.0.1:8090` with your DVR's own username and password. Logins pass straight through; nothing is stored. Credentials in URLs are masked in the log.

The server only sends CORS headers to its own origin, so other websites open in your browser can't use it to reach the DVR. It also refuses requests addressed by hostname instead of IP. To let the TV use it, add `--host 0.0.0.0 --allow-origin null` (a packaged webOS app's origin is `null`), and only on a trusted LAN.

## DVR settings to check

- **CGI** enabled (Network → Advanced/Services). Test: `/cgi-bin/magicBox.cgi?action=getMachineName` should return 401, not 404
- **Authentication** in "Compatibility" mode with MD5 Digest allowed
- **Sub stream** enabled, H.264 (not H.265)
- A **local** DVR account (not the cloud/app account). Five failed logins lock the IP for a few minutes
- If channel 1 shows "No such channel", switch **CGI channel numbering** in setup

## Install on the TV

1. Install LG's CLI: `npm install -g @webos-tools/cli`
2. On the TV install **Developer Mode** from the LG Content Store, enable Dev Mode and Key Server
3. Register the TV and package:

```bash
ares-setup-device --add myTV -i "host=TV_IP" -i "port=9922" -i "username=prisoner"
ares-novacom --device myTV --getkey
ares-package --no-minify -e tools -e research -e proxy -e README.md .
ares-install --device myTV com.mytcam.app_0.1.0_all.ipk
ares-launch --device myTV com.mytcam.app
```

Live-reload while developing: `ares-launch --device myTV --hosted .`. Developer Mode sessions expire unless extended in the Developer Mode app.

## go2rtc (HLS mode)

Edit `proxy/go2rtc.yaml` with the DVR IP and password and run go2rtc with it. In setup choose **HLS** and enter `http://GO2RTC_IP:1984`. Live streams use the names `dvr_chN_sub` / `dvr_chN_main`. Playback asks go2rtc to add a temporary `dvr_playback` stream through its API (`PUT /api/streams`).

## Known limits / not yet verified

- Not yet run on a physical webOS TV. Whether a packaged app can reach the DVR directly (CORS) is unverified; if not, use HLS mode or the dev proxy
- HLS and playback have not been tested against a live go2rtc instance
- The DVR password is saved in the app's localStorage on the TV, and only after a successful login, so it can reconnect. **Forget DVR** removes it. Use a dedicated viewer account (live view, playback and PTZ only) with a password you don't use anywhere else: Dahua Digest over plain HTTP can be cracked offline by anyone on the LAN who captures it
- Playback sends the RTSP URL, which contains the login, to your go2rtc. The temporary stream is deleted when you leave playback, but go2rtc's API is open on the LAN while it exists. Keeping the password only in go2rtc's config is a planned improvement
- Event notifications (motion, alarms) and two-way audio are not implemented

## Project layout

```
appinfo.json, index.html, icon.png, largeIcon.png   webOS app entry and icons
css/style.css                                        UI (1920×1080)
js/md5.js                                            MD5 for Digest auth
js/dahua-api.js                                      Dahua CGI client (auth, snapshots, MJPEG, PTZ, search)
js/stream.js                                         Stream modes per channel
js/app.js                                            Screens and remote control
tools/dvr-dev-server.js                              Mock DVR / CORS proxy for development
tools/make_icons.py, tools/make_mock_frames.py       Asset generators
proxy/go2rtc.yaml                                    go2rtc example config
research/                                            Protocol notes
```
