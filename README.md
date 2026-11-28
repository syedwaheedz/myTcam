# myTcam

A CCTV viewer for **LG webOS smart monitors and TVs**. It does what gCMOB does on a phone, for **CP Plus** and other Dahua-based DVRs, NVRs and IP cameras.

gCMOB only exists for Android and iOS. myTcam is a webOS app built from scratch that talks to the recorder over its standard network interfaces.

| Feature | gCMOB (phone) | myTcam (webOS) |
|---|---|---|
| Live view, multi-camera grid | ✅ | ✅ 1 / 4 / 8 / 9 / 16 views (8 = 4×2, suits 21:9 ultrawide screens) |
| Full-screen live video | ✅ | ✅ main stream or sub stream |
| PTZ control | ✅ | ✅ remote arrow keys; Red/Green buttons zoom |
| Playback of recordings | ✅ | ✅ search by day, or play by hour |
| Remote control / Magic Remote | — | ✅ arrows + OK, or point and click |
| P2P / cloud access (serial number + QR) | ✅ | ❌ see [Why no P2P](#why-no-p2p) |
| Alarm push notifications | ✅ | ❌ not yet |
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

### Why no P2P

gCMOB is a rebranded Dahua DMSS app. Its "add by serial number / QR code" remote access goes through Dahua's closed P2P cloud (Easy4ip/Lechange) using native Android/iOS libraries. Those libraries cannot run on webOS, and the protocol is not public. So myTcam connects to the recorder by **IP address**:

* **Same network (normal case):** the monitor and the DVR are on the same router. Nothing extra to set up.
* **From another location:** forward the recorder's HTTP port and RTSP port on the router (or use a VPN such as Tailscale/WireGuard on a small PC/router at the DVR site), then enter the public IP or DDNS name. A VPN is the safer choice. Don't expose the DVR to the internet without a strong password.

---

## Install on the monitor

Apps outside the LG Content Store are installed with LG's free **Developer Mode**.

1. **Create an LG developer account** at <https://webostv.developer.lge.com> (Sign in → Create account).
2. **On the monitor:** open **Apps** (LG Content Store), search **"Developer Mode"**, install it, open it, sign in, and turn **Dev Mode Status** on. The monitor restarts.
3. Open Developer Mode again and turn **Key Server** on. Note the IP address it shows.
4. **On your Mac/PC:** install **webOS Dev Manager** (<https://github.com/webosbrew/dev-manager-desktop/releases>). Add the device with the monitor's IP and the passphrase shown in the Developer Mode app.
5. In Dev Manager: **Apps → Install** → choose `dist/com.mytcam.app_1.0.0_all.ipk`.
6. myTcam appears in the monitor's app list.

> Developer Mode sessions expire after a while. Open the Developer Mode app every few weeks and press **Extend**, or the sideloaded apps are removed (reinstall the IPK if that happens).

Command-line alternative with LG's CLI (`npm i -g @webos-tools/cli`):

```bash
ares-setup-device            # add the monitor (IP + passphrase from Developer Mode)
ares-install -d <name> dist/com.mytcam.app_1.0.0_all.ipk
ares-launch  -d <name> com.mytcam.app
```

## First use

1. Open myTcam → **Add recorder**.
2. Enter the recorder's **IP address**, **HTTP port** (usually 80), **RTSP port** (usually 554), **username** and **password**, the same ones you use in gCMOB.
   On the DVR you can find these under *Main Menu → Network → TCP/IP* and *Network → Port*.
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
  service/             JS service com.mytcam.app.service (no npm dependencies)
    index.js           webOS service entry (luna method "start")
    lib/rtsp.js        RTSP/RTP client, H.264 + H.265 depacketizer
    lib/remuxer.js     access units → fMP4 segments
    lib/fmp4.js        MP4 box writer
    lib/codec.js       SPS parsing, avcC / hvcC, codec strings
    lib/dahua.js       Dahua HTTP API (info, snapshot, PTZ, recording search)
    lib/digest.js      HTTP/RTSP digest auth
    lib/ws.js          minimal WebSocket server
    lib/server.js      local HTTP + WebSocket bridge
tools/                 bridge runner, fake DVR, tests, IPK builder
dist/                  prebuilt .ipk
```

### Known limits / next steps

* No P2P (see above). No alarm push or two-way audio yet.
* Recorder passwords are stored in the app's local storage on the monitor.
* Playback plays a whole file or hour from its start; there's no seek bar yet.
* Tested against a simulated CP Plus/Dahua recorder and desktop Chrome at 16:9, 21:9 and QHD sizes. Real-device testing on the target monitor is the next step.
