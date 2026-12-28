# myTcam

A CCTV viewer and alert system for **LG webOS monitors and TVs, Android TV boxes and Android phones**. It does what gCMOB does on a phone, for **CP Plus** and other Dahua-based DVRs, NVRs and IP cameras, and adds after-hours alerts with video clips.

gCMOB only exists for Android and iOS. myTcam is a webOS app built from scratch that talks to the recorder over its standard network interfaces.

| Feature | gCMOB (phone) | myTcam (webOS) |
|---|---|---|
| Live view, multi-camera grid | ✅ | ✅ 1 / 4 / 8 / 9 / 16 views (8 = 4×2, suits 21:9 ultrawide screens) |
| Full-screen live video | ✅ | ✅ main stream or sub stream |
| PTZ control | ✅ | ✅ remote arrow keys; Red/Green buttons zoom |
| Playback of recordings | ✅ | ✅ search by day, or play by hour |
| Remote control / Magic Remote | — | ✅ arrows + OK, or point and click |
| InstaOn: connect by serial number from anywhere | ✅ | 🧪 experimental, see [InstaOn](#instaon-experimental) |
| Alerts with a video clip (Telegram, WhatsApp, on-screen) | ✅ push only | ✅ with armed hours and camera rules, see [Alerts](#alerts) |
| Phone layout (upright and sideways) | ✅ | ✅ |
| Android TV boxes (remote control) | — | ✅ |
| Two-way audio | ✅ | ❌ |

---

## How it works

```
 LG monitor (webOS)
 ┌─────────────────────────────────────────────┐
 │  myTcam app (HTML/JS)                        │
 │    • UI, remote navigation                   │
 │    • <video> + Media Source Extensions       │
 │            ▲ fMP4 over WebSocket             │
 │  myTcam service (Node.js, inside the IPK)    │
 │    • RTSP client (RTP over TCP, digest auth) │
 │    • H.264/H.265 → fragmented MP4 remuxer    │
 │    • Dahua HTTP API: snapshots, PTZ, search  │
 └────────────────────┬────────────────────────┘
                      │ LAN: RTSP 554, HTTP 80
               CP Plus / Dahua recorder
```

The webOS browser engine cannot play RTSP, so the app ships a small background service. The service opens the recorder's RTSP stream, repackages the video **without re-encoding** (very low CPU use), and passes it to the app's `<video>` element. Snapshots, PTZ and recording search use the recorder's HTTP API (`/cgi-bin/snapshot.cgi`, `ptz.cgi`, `mediaFileFind.cgi`), which CP Plus and other Dahua OEM firmware support.

### InstaOn (experimental)

gCMOB is a rebranded Dahua DMSS app. Its "add by serial number / QR code" remote access (InstaOn) uses Dahua's P2P protocol through CP Plus's cloud (`instaonserverctc.com`), via closed native libraries that can't run on webOS.

myTcam 1.1 includes an **independent implementation** of that protocol, based on the community reverse engineering in [khoanguyen-3fc/dh-p2p](https://github.com/khoanguyen-3fc/dh-p2p) (MIT). It finds the recorder by serial number and opens a UDP tunnel to it, directly (hole punching) or through the cloud's relay. It then carries the normal RTSP and HTTP traffic through that tunnel. It adds acknowledgements, retransmission, reordering and several connections at once on top of the proof of concept.

**Status:** working end to end. The CP Plus cloud server (`instaonserver.com:8800`) and the InstaOn access key/secret were recovered from gCMOB's own encrypted config (`res/raw/test_encrypt.test`, decrypted via its `KeyDecryptHelper` routine), so the app uses the same credentials gCMOB does. Real-device traces confirmed the cloud handshake and the UDP tunnel (direct hole-punching, with relay fallback) succeed.

**Over P2P the DVR speaks RTSP, not HTTP.** gCMOB builds `rtsp://127.0.0.1:<p2pPort>/cam/realmonitor?channel=N&subtype=M&proto=Private3` over the tunnel — it does not use the HTTP CGI (port 80) that works on the LAN. So for InstaOn recorders myTcam streams live video over RTSP (port 554) through the tunnel and does not use HTTP. Consequences over InstaOn: the grid shows live video instead of snapshots; PTZ, snapshots and recording search (all HTTP/NetSDK features) are not available; live view and play-by-hour work. On the local network (IP mode) all features remain available.

**Test it from an Android phone first (Termux)**, before installing on the monitor:

```bash
pkg install nodejs git
git clone -b webos-app https://github.com/syedwaheedz/myTcam && cd myTcam
node tools/p2p-probe.js <SERIAL> --user admin --pass '<password>'
```

It prints each step: cloud lookup, tunnel, recorder info, a snapshot (saved to `p2p-snapshot.jpg`) and 8 seconds of live video. It also writes `p2p-probe.log`, which never contains the password; share it if a step fails. Options: `--cloud instaon|easy4ip`, `--relay` (skip hole punching), `-v` (show the whole exchange).

**On the monitor:** in *Add recorder → InstaOn*, **Diagnose** probes the CP Plus / Dahua cloud server names on common ports and lists which ones answer. After a **Test connection** in InstaOn mode, the box also shows a live **tunnel trace** (cloud handshake, direct/relay mode, and the per-channel realm: bind → CONN → bytes), so you can see exactly how far the connection gets.

**Local IP alternative:** if the monitor and recorder are on the same network, "Local IP address" mode is faster and doesn't depend on the cloud. Port forwarding or a VPN also work with that mode.

### Alerts

myTcam listens to the recorder's **own** alarms (motion, people and vehicles on SMD models, line crossing and intrusion on IVS models, video loss, tampering, disk errors), and can look for people and vehicles **itself** (below). Nothing is sent to an outside AI service.

* **Alerts tab:** every event with camera, time and, for alerts, a short video clip. A banner and a chime show new alerts on any screen.
* **Rules tab:** armed hours (for example 22:00 to 07:00, in the device's own time zone), which cameras, which kinds of event, one alert per camera every N minutes, clip length.
* **Telegram (free):** the alert and its clip go to a bot chat or group. Create a bot with @BotFather and paste its token and your chat ID.
* **WhatsApp (your own Meta app):** a message template with three values, `{{1}}` camera, `{{2}}` what happened, `{{3}}` time, sent to the numbers you list. The clip follows once the person has replied within the last 24 hours (WhatsApp's rule).
* **Send test alert** runs the whole path (clip, Telegram, WhatsApp) on the first camera, so you can check it right away.

The watcher runs in the myTcam bridge, so alerts work while myTcam is running: keep it open on a device that stays on, such as an Android TV box or an old phone on a charger. Recorders added in the app are handed to the watcher automatically. Switch on detection in the recorder: *Main Menu → Event → Video Detect* (and *IVS / SMD* where available).

Over **InstaOn** the alarm request uses Dahua JSON-RPC (`eventManager.attach`) over the same SDK login live view uses; it is not yet confirmed on a real CP Plus recorder. If the recorder doesn't accept it, the recorder's status in the Alerts tab says so. Clips over InstaOn come from the sub stream through the tunnel.

`tools/alarm-listen.js` prints the recorder's alarms from a terminal (for example Termux on a phone) without the app:

```bash
node tools/alarm-listen.js <SERIAL> --user admin --pass '<password>' --minutes 15      # InstaOn
node tools/alarm-listen.js --ip 192.168.1.108 --user admin --pass '<password>'         # same network
```

#### myTcam detection (on the device)

Switch on *Rules → myTcam detection*. During the alert hours the bridge takes a picture from each chosen camera in turn (every 2 to 15 s), compares it with that camera's last picture, and only when something changed runs a person and vehicle detector on it (also once a minute, for someone standing still). A person, car, motorcycle, bicycle, bus or truck makes an event like a recorder alarm, with the picture marked with boxes; it alerts like any other event, and the clip follows. *What counts → Only people and vehicles that myTcam itself sees* ignores the recorder's plain motion alarms, which cuts false alarms from shadows, rain, lights and animals. It works with recorders that have no person detection of their own.

The detector is SSDLite MobileNet v2 (COCO), run with TensorFlow.js on WebAssembly inside the bridge: about 0.2 to 0.6 s a picture on a PC, more on a phone or TV. Wide pictures are checked whole and in two overlapping halves, so people far from the camera are found too. Nothing leaves the device. The runtime is in `webos/service/lib/ai/` (rebuilt by `tools/bundle-ai.sh`); the 18 MB model is downloaded at build time by `tools/fetch-model.js` (checked by SHA-256) and ships in the app; a build without it downloads it once into the data folder the first time detection is switched on.

Alert history and clips are kept in the bridge's data folder (`~/.mytcam`, or `--data` / `MYTCAM_DATA` for `tools/bridge.js`): the last 500 events and 150 clips.

## Android phone and Android TV

Install `mytcam-android-<version>.apk` from the latest release. On a phone, allow installing from your browser or file manager when asked. On an Android TV box, copy the APK with a USB stick or an app such as *Send files to TV* and open it with a file manager; myTcam then appears in the TV's app row. The remote's arrows, OK and Back work everywhere. The APK includes 64-bit and 32-bit ARM builds, so it also installs on boxes that run 32-bit Android.

---

## Install on the monitor

The installable files are on the repository's **Releases** page. Every merge to main publishes them automatically once the build passes: a `v<version>` release when the version in `webos/appinfo.json` changes, and a **main-latest** pre-release that always holds the newest build of main.

Apps outside the LG Content Store are installed with LG's free **Developer Mode**.

1. **Create an LG developer account** at <https://webostv.developer.lge.com> (Sign in → Create account).
2. **On the monitor:** open **Apps** (LG Content Store), search **"Developer Mode"**, install it, open it, sign in, and turn **Dev Mode Status** on. The monitor restarts.
3. Open Developer Mode again and turn **Key Server** on. Note the IP address it shows.
4. **On your Mac/PC:** install **webOS Dev Manager** (<https://github.com/webosbrew/dev-manager-desktop/releases>). Add the device with the monitor's IP and the passphrase shown in the Developer Mode app.
5. In Dev Manager: **Apps → Install** → choose `dist/com.mytcam.app_1.6.8_all.ipk`.
6. myTcam appears in the monitor's app list.

> Developer Mode sessions expire after a while. Open the Developer Mode app every few weeks and press **Extend**, or the sideloaded apps are removed (reinstall the IPK if that happens).

Command-line alternative with LG's CLI (`npm i -g @webos-tools/cli`):

```bash
ares-setup-device            # add the monitor (IP + passphrase from Developer Mode)
ares-install -d <name> dist/com.mytcam.app_1.6.8_all.ipk
ares-launch  -d <name> com.mytcam.app
```

## First use

1. Open myTcam → **Add recorder**.
2. Choose how to connect:
   * **InstaOn (serial number)**: enter the **SN** from gCMOB (device details), plus the same **username** and **password** as in gCMOB. Works from anywhere (experimental).
   * **Local IP address**: enter the recorder's **IP address**, **HTTP port** (usually 80) and **RTSP port** (usually 554). On the DVR: *Main Menu → Network → TCP/IP* and *Network → Port*.
3. **Test connection** → **Save**. Camera names come from the recorder.

### Remote keys

| Where | Key | Action |
|---|---|---|
| Everywhere | Arrows / OK | move / select |
| Everywhere | Back | go back |
| Grid | 1 – 9 | open that camera full screen |
| Grid | CH ▲ / CH ▼ | next / previous page of cameras |
| Full screen | CH ▲ / CH ▼ | next / previous camera |
| Full screen → PTZ on | Arrows | pan / tilt (hold) |
| Full screen → PTZ on | Red / Green | zoom in / out (hold) |
| Full screen → PTZ on | OK or Back | leave PTZ mode |

## Recorder settings that matter

* **Video codec.** Every LG webOS monitor plays **H.264**. **H.265/H.265+** depends on the monitor's browser engine. If a stream is H.265 and the monitor can't decode it in apps, myTcam shows fast-refreshing snapshots and a message instead. For guaranteed live video, set the **sub stream** (or main stream) to **H.264** on the recorder: *Main Menu → Camera → Encode*.
* **Smart codec / H.264+** can be left on; it's still H.264.
* **Grid view** uses snapshots by default, because a monitor has a limited number of hardware video decoders. *Settings → Grid view → Live video* plays up to 4 sub streams at once, if your monitor can handle it.

## Settings

* **Grid view shows**: Snapshots (default) or live video (up to 4 cameras).
* **Snapshot refresh**: 1–10 seconds.
* **Full-screen stream**: main (best quality) or sub (lighter).
* **Bridge address**: leave empty. If the built-in service doesn't start on your webOS version, run the bridge on any always-on PC, Mac, Raspberry Pi or NAS on the same network (`node tools/bridge.js`) and enter `http://<that-machine>:8723` here.

---

## Development

Requirements: Node.js 12+ for the bridge and tests; ffmpeg + Python 3 + Playwright for the test suite.

```bash
# Run the bridge locally and open the app in a desktop browser (Chrome)
node tools/bridge.js            # then open http://localhost:8723/

# Fake CP Plus / Dahua recorder (RTSP 8554 + HTTP 8080, admin / admin123;
# channel 1 = H.264, channel 2 = H.265)
node tools/fake-dvr.js

# Tests (with fake-dvr running; test-ui also needs tools/bridge.js running)
node tools/test-pipeline.js     # RTSP → fMP4 for H.264 and H.265, decoded with ffmpeg; CGI APIs
python3 tools/test-ui.py /tmp/ui 2560x1080   # drives the app with remote keys at a given screen size
node tools/test-alarms.js       # alarms: parsing, HTTP event stream, InstaOn (starts its own fakes)
node tools/test-watch.js        # alert watcher: rules, clips, Telegram/WhatsApp, event API (starts its own fakes)
node tools/fetch-model.js && node tools/test-ai.js   # myTcam detection: change check, event flow, the real model

# InstaOn: simulated cloud + recorder (relays to fake-dvr), optional --loss 0.05 --auth --no-direct
node tools/fake-p2p.js
node tools/p2p-probe.js TESTINSTAON00001 --pass admin123 --server 127.0.0.1:18800
node tools/bridge.js --port 8724 --p2p-test-server 127.0.0.1:18800 && python3 tools/test-ui-p2p.py

# Build the installable package
python3 tools/build-ipk.py      # → dist/com.mytcam.app_<version>_all.ipk
# or, with LG's CLI: ares-package webos webos/service -o dist
```

### Layout

```
webos/                 the webOS app (packaged as com.mytcam.app)
  appinfo.json
  index.html, css/, js/
    luna.js            starts the service over the Luna bus, finds the bridge
    nav.js             spatial navigation for the remote
    player.js          MSE player (WebSocket → SourceBuffer, live-edge tracking, reconnect)
    app.js             screens: recorders, grid, full screen, playback, settings
  service/             JS service com.mytcam.app.service (no npm dependencies; third-party code is vendored)
    index.js           webOS service entry (luna method "start")
    lib/rtsp.js        RTSP/RTP client, H.264 + H.265 depacketizer
    lib/remuxer.js     access units → fMP4 segments
    lib/fmp4.js        MP4 box writer
    lib/codec.js       SPS parsing, avcC / hvcC, codec strings
    lib/dahua.js       Dahua HTTP API (info, snapshot, PTZ, recording search)
    lib/digest.js      HTTP/RTSP digest auth
    lib/ws.js          minimal WebSocket server
    lib/server.js      local HTTP + WebSocket bridge
    lib/alarms.js      recorder alarms: HTTP event stream (LAN) and SDK JSON-RPC (InstaOn)
    lib/watch.js       alert watcher: rules, event history, clips
    lib/notify.js      Telegram and WhatsApp Cloud API
    lib/ai/            myTcam detection: detect.js (model, change check, boxes), smart.js (camera loop),
                       model.js (files + checksums), vendored TensorFlow.js + jpeg-js (see LICENSES.md)
    models/            the detection model (downloaded by tools/fetch-model.js, not in git)
    lib/p2p/           InstaOn / Dahua P2P: cloud handshake, PTCP tunnel, reconnecting target
tools/                 bridge runner, fake DVR, tests, IPK builder
dist/                  prebuilt .ipk
```

### Known limits / next steps

* InstaOn alarms are not yet confirmed on a real CP Plus recorder (see [Alerts](#alerts)). No two-way audio yet.
* Alerts need myTcam running; on a phone that is closed, nothing is watched.
* myTcam detection has no zones yet: a camera that faces a road sees every passer-by, so pick the cameras that face your own space.
* Recorder passwords are stored in the app's local storage on the monitor.
* Playback plays a whole file or hour from its start; there's no seek bar yet.
* Tested against a simulated CP Plus/Dahua recorder and desktop Chrome at 16:9, 21:9 and QHD sizes. Real-device testing on the target monitor is the next step.
