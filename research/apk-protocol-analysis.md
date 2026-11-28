# gCMOB APK Protocol Analysis

**APK**: gCMOB.apk  
**SHA-256**: `40e379e5cb31beeff6468da3ad4199f475f3f5094960a2438c2303c0ded9c512`  
**Package**: `com.mm.android.direct.g_CMOB_XU`  
**Namespace**: `com.mm.android.*` (Dahua / Lechange lineage)  
**DEX files**: 9 (classes.dex through classes9.dex)  
**Native libs**: None bundled directly (likely delivered via split APKs or downloaded at runtime)  
**Analysis method**: String extraction from DEX files and binary AndroidManifest; no decompilation, no credential/crypto analysis.

---

## Protocols

### 1. RTSP (Real-Time Streaming Protocol)
- **Port**: 554 (confirmed: `"Type":1,"Port":554`)
- **Live view URL pattern**: `/cam/realmonitor?channel=1&subtype=0`
  - `channel` = camera/channel number (1-based)
  - `subtype` = stream type: `0` = main stream, `1` = extra/sub stream
- **Playback URL pattern**: RTSP-based playback via `playRtspPlaybackByUtcTime` and `RTSPPBCamera`
- **Download**: `RTSPDownload` with `rtspUrl` field
- **Config command**: `CFG_CMD_RTSP` for RTSP server configuration

### 2. Dahua Proprietary Binary Protocol (NetSDK / DHIP)
- **Port**: 37777 (Dahua's standard binary protocol port — referenced via `com.company.NetSDK`)
- **SDK namespace**: `com.company.NetSDK.*` (the Dahua NetSDK Java wrapper)
- **Key classes found**:
  - `SDK_RealPlayType` — real-time video streaming types
  - `NET_LOGIN_PARAM` — login parameters
  - `NET_CLIENT_STATE` / `NET_CLIENT_STATE_EX` — connection state
  - `NET_CLIENT_SNAP_INFO` — snapshot info
  - `NET_IN_QUERY_RECORD_FILE_EX` — record file query
  - `ControlPTZ`, `ControlMovePTZ`, `ControlLocationPTZ` — PTZ control

### 3. Dahua RPC over HTTP (JSON-RPC)
The app uses Dahua's HTTP JSON-RPC interface (port 80/443). Key API methods found:
- **Config management**: `ConfigManager.getDevConfig`, `ConfigManager.getNewDevConfig`
- **Device manager**: `DeviceManager.changeDeviceModel`, `dclouduser.devicemanager.BindDevice`, `dclouduser.devicemanager.UnBindDevice`
- **Stream config**: `dclouduser.devicemanager.GetStreamConfig`, `dclouduser.devicemanager.SetStreamConfig`
- **PTZ operations** (via `deviceuseroperate.ptz.*`):
  - `ptz.DirectionControl`
  - `ptz.FocusControl`
  - `ptz.IrisControl`
  - `ptz.GetPresets`
  - `ptz.GotoPreset`
  - `ptz.GotoNvrPreset`
  - `ptz.RemovePreset`
  - `ptz.StopControl`
  - `ptz.RainBrushMoveOnce`
  - `ptz.RainBrushStopMove`
  - `ptz.RainBrushMoveContinue`
- **User management**: `userManager.getActiveUserInfoAll`
- **HTTP media delivery**: `/media/delivery/v2/playback/channels/`

### 4. P2P / Cloud Connectivity
- **TUTK P2P**: `initTUTKP2P maxConnectionAllowed:` — uses ThroughTek TUTK for NAT traversal
- **Easy4IP**: Dahua's cloud platform (`com.mm.easy4IpApi.*`, `Easy4ipSDK_Login`, `ddns_easy4ip`)
  - `things.easy4ipdevice.AlarmEnableGet/Set`
  - `things.easy4ipdevice.GetAlarmEnableList`
- **Lechange/IMOU cloud**: `com.lechange.opensdk.*` (LCOpenSDK)
  - `LCOpenSDK_Api` — main API class
  - `LCOpenSDK_PlayWindow` — video playback
  - `LCOpenSDK_Talk` — two-way audio
  - `LCOpenSDK_Download` — recording download
  - `LCOpenSDK_ConfigWifi` — WiFi configuration
  - `LCOpenSDK_DeviceInit` — device initialization
- **P2P server types**: `getP2PServer`, `setP2PServer`, `p2pServerType`

### 5. ONVIF (Limited)
- `AddOnvifUser`, `NET_OUT_ADD_ONVIF_USER_INFO`, `NET_IN_MODIFYONVIF_PASSWORD_INFO`
- Device discovery: `NET_IN_START_DEVICE_DISCOVERY`, `NET_IN_ATTACH_DEVICE_DISCOVERY`
- ONVIF support appears limited to user management and device discovery; primary operation uses Dahua's proprietary protocols

---

## API Patterns

### Dahua HTTP JSON-RPC Endpoint
Standard Dahua devices expose `/RPC2` on port 80/443:
```
POST /RPC2 HTTP/1.1
Content-Type: application/json

{"method": "configManager.getConfig", "params": {"name": "..."}, "id": 1}
```

### RTSP URLs
```
rtsp://<ip>:554/cam/realmonitor?channel=<n>&subtype=<0|1>
```
- subtype=0: main stream (high quality)
- subtype=1: extra/sub stream (lower quality)

### HTTP Media Delivery
```
/media/delivery/v2/playback/channels/<channel_id>
```

### Configuration Commands (CFG_CMD_*)
Found config command constants:
- `CFG_CMD_RTSP` — RTSP server config
- `CFG_CMD_SNAP` — Snapshot config
- `CFG_CMD_COMM` — Communication config
- `CFG_CMD_WLAN` — WiFi config
- `CFG_CMD_UPNP` — UPnP config
- `CFG_CMD_LDAP` — LDAP config
- `CFG_CMD_RAID` — RAID config
- `CFG_CMD_CLIENT_CUSTOM_DATA`

---

## Ports

| Port  | Protocol | Usage |
|-------|----------|-------|
| 554   | RTSP     | Live view and playback streaming |
| 37777 | TCP      | Dahua binary protocol (NetSDK/DHIP) |
| 80    | HTTP     | Web interface, JSON-RPC API, CGI |
| 443   | HTTPS    | Secure web interface and API |
| 8080  | HTTP     | Alternate web port (some models) |

---

## Libraries & SDKs

### Dahua NetSDK (`com.company.NetSDK`)
Full Dahua device SDK with Java bindings. Key type families:
- `NET_*` — Network protocol structures
- `SDK_*` — SDK configuration/control types
- `CFG_*` — Device configuration types
- `EM_*` — Enumeration types
- `AV_CFG_*` — Audio/video configuration

### LCOpenSDK (`com.lechange.opensdk`)
Lechange/IMOU Open SDK for cloud-connected devices:
- `LCOpenSDK_Api` — Core API (with `setHost()`)
- `LCOpenSDK_PlayWindow` — Video rendering
- `LCOpenSDK_Talk` — Two-way audio
- `LCOpenSDK_Download` — Recording download
- `LCOpenSDK_DeviceInit` — Device provisioning
- `LCOpenSDK_ConfigWifi` — WiFi setup
- `LCOpenSDK_Convert` — Format conversion
- `LCOpenSDK_Version` — Version info

### Easy4IP SDK (`com.mm.easy4IpApi`)
Dahua's Easy4IP cloud platform SDK:
- `Easy4IpComponentApi`
- `IAppListener`, `ISdkListener`
- IoT device operations (`things.easy4ipdevice.*`)

### TUTK (ThroughTek)
P2P NAT traversal library for remote access without port forwarding.

---

## Media Formats

### Video
- **H.264** (primary, confirmed via `CFG_SMART_ENCODE_INFO{bSmartH264=`)
- **JPEG** / **MJPEG** (snapshots: `EM_SNAP_ENCODE_TYPE_JPEG`, `jpegSnapshot`, `JPEG_QUALITY`)
- **MPEG4-I** (snapshots: `EM_SNAP_ENCODE_TYPE_MPEG4_I`)

### Audio
- **AAC** (`AACEncEncode`, `AACEncDeInit`, `SDK_TALK_AAC`)
- **PCM** (`SDK_TALK_PCM`)
- **G.711** (implied by talk/intercom support — standard Dahua audio codec)

### Stream Types
- **Main stream** (subtype=0): Full resolution, higher bitrate
- **Extra/sub stream** (subtype=1): Lower resolution, suitable for remote viewing

---

## Key Activities (from AndroidManifest)

| Activity | Purpose |
|----------|---------|
| `CCTVMainActivity` | Main CCTV interface |
| `PlayActivity` | Live video playback |
| `FilePlayActivity` | File/recording playback |
| `PlaybackDateActivity` | Date-based playback |
| `PlayBackRecordInfoActivity` | Record info display |
| `ConfigPreviewActivity` | Preview configuration |
| `ChannelChooseActivity` | Channel selection |
| `DetectAreaActivity` | Motion detection area setup |
| `VTHHomeActivity` | Video intercom home |
| `DoorCallingActivity` | Door station calling |
| `SplashActivity` | App startup |
| `LoginActivity` | Device login |
| `AddDeviceActivity` | Device addition |
| `DeviceListPlaybackActivity` | Device list with playback |
| `RecordPlanConfigActivity` | Recording schedule config |

---

## Summary for myTcam Implementation

### Recommended Primary Integration Path
1. **RTSP** for live view and playback — universally supported on Dahua/CP Plus, works with standard players
2. **Dahua HTTP JSON-RPC** (`/RPC2`) for device configuration, PTZ control, and record queries
3. **CGI/HTTP** for snapshots and simple operations

### Secondary / Optional
4. **ONVIF** for device discovery and basic interoperability
5. **Dahua NetSDK binary protocol** (port 37777) — most capable but requires the proprietary SDK library (not available for webOS)

### Not Recommended for webOS
- **TUTK P2P** — requires ThroughTek SDK license and native library
- **Easy4IP / Lechange cloud** — requires Dahua cloud API keys and account
- **LCOpenSDK** — Android/iOS only, no webOS support
