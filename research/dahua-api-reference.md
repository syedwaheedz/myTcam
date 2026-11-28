# Dahua / CP Plus DVR HTTP & RTSP API Reference

## Quick Reference

```
# LIVE STREAM
rtsp://user:pass@HOST:554/cam/realmonitor?channel=1&subtype=0   # Main stream
rtsp://user:pass@HOST:554/cam/realmonitor?channel=1&subtype=1   # Sub stream

# PLAYBACK
rtsp://user:pass@HOST:554/cam/playback?channel=1&starttime=2024_01_15_10_00_00&endtime=2024_01_15_10_30_00

# SNAPSHOT (channel 0-based for CGI)
GET /cgi-bin/snapshot.cgi?channel=0

# DEVICE INFO
GET /cgi-bin/magicBox.cgi?action=getSystemInfo

# CONFIG
GET /cgi-bin/configManager.cgi?action=getConfig&name=Encode

# PTZ
GET /cgi-bin/ptz.cgi?action=start&channel=1&code=Left&arg1=0&arg2=4&arg3=0
GET /cgi-bin/ptz.cgi?action=stop&channel=1&code=Left&arg1=0&arg2=4&arg3=0

# MJPEG STREAM (direct HTTP)
GET /cgi-bin/mjpg/video.cgi?channel=1&subtype=1

# EVENTS (long-poll multipart)
GET /cgi-bin/eventManager.cgi?action=attach&codes=[All]&heartbeat=5

# Auth: HTTP Digest (MD5) on all /cgi-bin/ endpoints
# Auth: user:pass in RTSP URLs
```

## Ports

| Port  | Protocol | Usage |
|-------|----------|-------|
| 554   | RTSP     | Live view and playback streaming |
| 37777 | TCP      | Dahua binary protocol (not usable from webOS) |
| 80    | HTTP     | Web interface, CGI API, JSON-RPC |
| 443   | HTTPS    | Secure web interface and API |

## Authentication

HTTP Digest (RFC 2617, MD5). Device must be in "Compatibility Mode" (not "Safety"). 

## PTZ Direction Codes

Up, Down, Left, Right, LeftUp, RightUp, LeftDown, RightDown, ZoomTele, ZoomWide, FocusNear, FocusFar, GotoPreset

Speed: 1-8 in arg2.

## Recording Search Flow

1. `GET /cgi-bin/mediaFileFind.cgi?action=factory.create` → get object ID
2. `GET /cgi-bin/mediaFileFind.cgi?action=findFile&object=ID&condition.Channel=0&condition.StartTime=...&condition.EndTime=...`
3. `GET /cgi-bin/mediaFileFind.cgi?action=findNextFile&object=ID&count=100`
4. `GET /cgi-bin/mediaFileFind.cgi?action=close&object=ID`
5. `GET /cgi-bin/mediaFileFind.cgi?action=destroy&object=ID`
