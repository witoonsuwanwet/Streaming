# Streaming Project Guide

Streaming, called **LAN Extend TV** in the app, turns a Windows PC into a display-streaming host. A TV, phone, or computer on the same network opens a link in its browser to see the selected Windows display. For example, one Windows PC can show a dashboard on TV 1, a presentation on TV 2, and a video on TV 3. The host can also send the same display to multiple viewers.

## What you see when you use it

| Page | Purpose |
| --- | --- |
| `/admin` | Configure streams, assign Windows displays, manage virtual displays, adjust audio and quality, and see stream status. |
| `/` | Choose a screen from the viewer home page. |
| `/tv1`, `/tv2`, … | Open one of the Extend streams. Each stream has its own Windows display assignment. |
| `/mirror` | Watch a shared copy of one Windows display in Duplicate mode. |
| `/wall` | View multiple Extend streams together in a layout based on their Windows display positions. |

**Extend + Duplicate** supports separately assigned physical or virtual displays alongside the shared mirror stream. Use the Windows Virtual Display Driver (VDD) when you need to create additional displays. **Duplicate Only** shares one existing display and can be used before installing VDD.

The normal connection runs directly over the local network and can work without internet. The app can also start a Windows Wi-Fi hotspot or an optional online viewing tunnel. The online route uses the app's PIN flow, and the Admin page is restricted to the host and local network.

## How a stream gets to the TV

1. **The browser requests a stream.** The viewer in [`public/tv.js`](public/tv.js) sends a WebRTC offer to Node at `/whep/<screen>/whep`. WHEP is the HTTP exchange that starts the WebRTC connection. [`server/index.js`](server/index.js) forwards the request to the Go engine.
2. **The host starts capture.** The Go engine notifies Node of the viewer request. [`server/stream-manager.js`](server/stream-manager.js) starts FFmpeg for the selected display when on-demand encoding needs it. FFmpeg captures the Windows desktop and encodes it as H.264. Node pipes the output into the Go engine's local HTTP ingest endpoint.
3. **The Go engine sends the stream.** [`tools/webrtc-engine/main.go`](tools/webrtc-engine/main.go) uses Pion to serve H.264 video and Opus audio over WebRTC. Signaling goes through Node and the media travels directly between the Go engine and the browser on a LAN connection.
4. **The viewer can switch to a fallback.** [`server/mse-bridge.js`](server/mse-bridge.js) reads video and audio from the Go engine's HTTP taps. FFmpeg packages them as fragmented MP4 for the browser's Media Source Extensions (MSE) player over WebSocket. It copies the H.264 video stream and converts audio to AAC when audio is available.

Remote input travels back to Windows through a separate WebSocket. [`server/session-lock.js`](server/session-lock.js) manages exclusive control for regular Extend viewers. [`server/input-bridge.js`](server/input-bridge.js) sends mouse and keyboard events to the Windows input helper.

## Where to look when changing something

| Area | Files to start with |
| --- | --- |
| Admin layout, controls, or status cards | [`admin.html`](public/admin.html), [`admin.js`](public/admin.js), [`admin.css`](public/admin.css). The page polls `GET /api/status`. |
| Viewer layout, playback, or remote control UI | [`index.html`](public/index.html), [`tv.js`](public/tv.js), [`tv.css`](public/tv.css). The same page serves the selector, individual streams, and mirror. |
| Multi-screen wall or QR codes | [`wall.html`](public/wall.html), [`wall.js`](public/wall.js), [`wall.css`](public/wall.css), and [`qr.js`](public/qr.js) for local QR generation. |
| HTTP routes, WebSocket routing, startup, or shutdown | [`server/index.js`](server/index.js). It loads and saves [`config/settings.json`](config/settings.json) and wires the server modules together. |
| Capture, encoder selection, or picture quality | [`stream-manager.js`](server/stream-manager.js) builds FFmpeg arguments and manages workers. [`hardware-profile.js`](server/hardware-profile.js) derives quality settings from hardware and network conditions. |
| Windows display assignment or virtual displays | [`displays.js`](server/displays.js) reads Windows monitor geometry. [`vdd-controller.js`](server/vdd-controller.js) calls the Go helper for thumbnails, virtual monitor changes, and moving windows back to the primary display. |
| Remote mouse or keyboard | [`input-bridge.js`](server/input-bridge.js), [`session-lock.js`](server/session-lock.js), and [`input-agent/main.go`](tools/input-agent/main.go). |
| LAN addresses, short links, or TV discovery | [`network.js`](server/network.js) selects interfaces, [`mdns-responder.js`](server/mdns-responder.js) advertises `tv.local`, and [`tv-caster.js`](server/tv-caster.js) handles browser presence, LAN discovery, and casting. |
| Host hotspot or online viewing | [`hotspot-manager.js`](server/hotspot-manager.js), [`hotspot-keepalive.js`](server/hotspot-keepalive.js), and [`offline-hotspot.ps1`](scripts/offline-hotspot.ps1) handle Windows hotspot startup and connectivity checks. [`tunnel-manager.js`](server/tunnel-manager.js) handles the optional online viewing link and PIN. |

### The four Go programs

| Source | Build output on Windows | Responsibility |
| --- | --- | --- |
| [`tools/webrtc-engine/main.go`](tools/webrtc-engine/main.go) | `bin/webrtc-engine.exe` | Ingests media, negotiates WebRTC, and serves media tracks and HTTP taps. This is the standalone Go module with [`go.mod`](tools/webrtc-engine/go.mod) and [`go.sum`](tools/webrtc-engine/go.sum). |
| [`tools/audio-capture/main.go`](tools/audio-capture/main.go) | `bin/audio-capture.exe` | Uses Windows WASAPI to capture audio. Its per-display mode uses Windows 11 process loopback to identify and capture apps on a selected display. |
| [`tools/input-agent/main.go`](tools/input-agent/main.go) | `bin/input-agent.exe` | Reads JSON commands on standard input and applies mouse and keyboard events through Win32. |
| [`tools/vdd-helper/main.go`](tools/vdd-helper/main.go) | `bin/vdd-helper.exe` | Works with the Windows virtual display driver, adjusts display topology, captures thumbnails, and rescues windows when displays are removed. |

## Settings and runtime files

- [`config/settings.json`](config/settings.json) is the tracked settings file. It starts with three Extend slots and one mirror configuration. Changes saved in Admin can rewrite this file, so check its diff before committing.
- `8090/TCP` is the default browser and Admin port. The Go engine listens on `127.0.0.1:8889` for HTTP signaling, ingest, and taps. WebRTC media uses `8189/UDP`, with TCP support when the engine can open the TCP listener. The short `tv.local` name uses mDNS.
- `bin/` holds downloaded or built executables, `data/` holds local browser profiles, and `dist/` holds the portable package. Git ignores these directories.
- The active media engine is Pion. The `mediamtx` field in status responses, the `rtspPort` setting, and the MediaMTX download in the setup script are older references you may encounter while tracing the code.

## Develop on macOS and test on Windows

### macOS

Edit the frontend, Node modules, and Go source on your Mac. From the repository root, you can serve the static UI locally.

```bash
python3 -m http.server 8090 --bind 127.0.0.1 --directory public
```

Open [`http://127.0.0.1:8090/admin.html`](http://127.0.0.1:8090/admin.html). This preview serves static assets. Screen state, app routes such as `/tv1`, and playback depend on the running application.

For work on the Go media engine, run this from the repository root.

```bash
cd tools/webrtc-engine
mkdir -p ../../bin
go build -o ../../bin/webrtc-engine-local .
```

The module declares Go `1.24.0` as its minimum. The first build needs access to the Go dependencies. The Go engine can be developed independently on macOS, while desktop capture, remote input, audio capture, and virtual displays need Windows for runtime testing.

### Windows 10/11 x64

Use Node.js 20+ and Go 1.24 or later. The Node server uses built-in modules and the frontend uses plain HTML, CSS, and JavaScript, so there is no npm install or frontend build step. From the repository root in PowerShell, run the existing scripts.

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\download-deps.ps1
powershell -ExecutionPolicy Bypass -File .\scripts\build-tools.ps1
.\start.bat
```

The download script fetches binaries and the build script produces the four Go executables in `bin/`. [`start.bat`](start.bat) requests administrator access, configures the Windows Firewall, and prompts for display and network modes.

A first smoke test is to choose **Duplicate Only** and **Offline LAN**, open [Admin](http://localhost:8090/admin), and load `/mirror` on a second device using the Windows PC's LAN address. The **Test Pattern** capture option on an Extend slot can help verify video transport independently of desktop capture. To test separate virtual displays, follow [`install-vdd.ps1`](scripts/install-vdd.ps1) and switch to **Extend + Duplicate**.

The repo also includes [`open-firewall.ps1`](scripts/open-firewall.ps1) for firewall setup, [`restart-vdd.ps1`](scripts/restart-vdd.ps1) and [`remove-vdd.ps1`](scripts/remove-vdd.ps1) for driver maintenance, and [`build-portable.ps1`](scripts/build-portable.ps1) to package a Windows ZIP. See the [README](README.md) for Thai setup instructions and equipment guidance.
