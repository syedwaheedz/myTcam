# myTcam

Local DVR camera viewer for LG webOS smart monitors. Connects to CP Plus / Dahua DVR systems through documented HTTP CGI and RTSP interfaces.

## Architecture

```
CP Plus DVR (RTSP + HTTP CGI)
        │
        ├── Direct Mode ──► MJPEG / Snapshots ──► webOS App
        │
        └── Proxy Mode ──► go2rtc (RTSP→HLS) ──► webOS App
                           (runs on LAN server)
```

webOS TV does not support RTSP natively. The app supports three stream modes:

| Mode | Quality | Latency | Requires |
|------|---------|---------|----------|
| **HLS** (via go2rtc) | Best | ~3-5s | go2rtc/MediaMTX on a LAN server |
| **MJPEG** (direct) | Good | ~1s | DVR HTTP port accessible |
| **Snapshot polling** | Basic | ~2s | DVR HTTP port accessible |

## Features

- Multi-channel grid view (2x2, 3x3, 4x4)
- Single-channel fullscreen with main stream
- PTZ controls (pan, tilt, zoom, presets)
- Snapshot capture
- Recording search and playback
- Full remote control navigation (5-way D-pad + color buttons)
- Settings persistence (localStorage)

## Remote Control Mapping

### Live Grid View
| Button | Action |
|--------|--------|
| D-pad | Navigate between cameras |
| OK/Enter | Open camera fullscreen |
| RED | Toggle toolbar |
| GREEN | Cycle grid layout |
| YELLOW | Capture snapshot |
| BLUE | Open playback view |
| BACK | Return to setup |

### Fullscreen View
| Button | Action |
|--------|--------|
| LEFT/RIGHT | Previous/next channel |
| RED | Toggle PTZ controls |
| GREEN | Capture snapshot |
| YELLOW | Zoom in (PTZ) |
| BLUE | Zoom out (PTZ) |
| BACK | Return to grid |

### PTZ Mode (when active)
| Button | Action |
|--------|--------|
| D-pad | Pan/tilt camera |
| OK/Enter | Stop movement |

## Setup

### 1. Install webOS CLI

Download from https://webostv.developer.lge.com/develop/tools/cli-installation

### 2. Package the app

```bash
cd myTcam
ares-package --no-minify .
```

### 3. Set up your TV

1. Install "Developer Mode" app from LG App Store
2. Enable Dev Mode Status and Key Server
3. Add your TV:
```bash
ares-setup-device --add myTV -i "host=YOUR_TV_IP" -i "port=9922" -i "username=prisoner"
ares-novacom --device myTV --getkey
```

### 4. Install and launch

```bash
ares-install --device myTV com.mytcam.app_0.1.0_all.ipk
ares-launch --device myTV com.mytcam.app
```

### 5. Quick dev mode (auto-reload)

```bash
ares-launch --device myTV --hosted .
```

## go2rtc Proxy Setup (for HLS mode)

For best quality streaming, run [go2rtc](https://github.com/AlexxIT/go2rtc) on a local server:

1. Edit `proxy/go2rtc.yaml` with your DVR IP and credentials
2. Run go2rtc with the config
3. In myTcam settings, set Stream Mode to "HLS" and enter the go2rtc URL

## DVR Configuration

Ensure on your CP Plus / Dahua DVR:
- **CGI service** is enabled (Network → Services or Network → CGI)
- **Authentication** is set to "Compatibility Mode" (System → Security)
- **Sub stream** is enabled and set to H.264 (not H.265)
- **RTSP port** is 554 (default)

## Project Structure

```
myTcam/
├── appinfo.json          # webOS app metadata
├── index.html            # Main page (all views)
├── css/
│   └── style.css         # UI styling
├── js/
│   ├── md5.js            # MD5 for HTTP Digest auth
│   ├── dahua-api.js      # Dahua CGI API client
│   ├── stream.js         # Stream manager (HLS/MJPEG/snapshot)
│   └── app.js            # Main app logic + remote control
├── proxy/
│   └── go2rtc.yaml       # Example go2rtc configuration
└── research/
    ├── apk-protocol-analysis.md   # gCMOB protocol analysis
    └── dahua-api-reference.md     # API quick reference
```

## Protocol Reference

See `research/dahua-api-reference.md` for the full Dahua HTTP CGI and RTSP API reference used by this app.
