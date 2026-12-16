# LAN Extend TV — Ultra-Low Latency Offline Multi-Screen Streamer

ระบบสตรีมขยายหน้าจอ (**Extend**) และแชร์หน้าจอเดียวกัน (**Duplicate**) จากเครื่อง Windows 10/11 ไปยัง **Android TV / Google TV / มือถือ / เบราว์เซอร์เครื่องอื่น** แบบ **Offline LAN 100%** โดยฝั่ง TV **ไม่ต้องติดตั้งแอปใดๆ เพิ่ม** เปิดดูผ่านเบราว์เซอร์ได้ทันที

---

## ความสามารถหลัก (Key Features)

### 1. โหมดแสดงผล 2 รูปแบบ (เลือกได้ตอนเปิด `start.bat` หรือสลับสดในหน้า Admin)
- **Extend + Duplicate Mode:** สร้างจอเสมือนแยกอิสระ (รองรับ 1–10 จอผ่าน **Virtual Display Driver / MttVDD**) ลากหน้าต่างโปรแกรมไปวางบน TV แต่ละเครื่องได้เหมือนต่อสาย HDMI พร้อมระบบล็อกจอเฉพาะแท็บ (Per-Tab Exclusive Session Lock) และ **Multi-Screen Wall (`/wall`)** สำหรับดูทุกจอพร้อมกันและซูมลากหน้าต่างข้ามจอ
- **Duplicate Only Mode (`/mirror`):** แชร์จอจริงจอใดก็ได้ออกไปพร้อมกัน **ไม่จำกัดจำนวนเครื่อง** โดยใช้ GPU Encode เพียงครั้งเดียว และ **ไม่ต้องสร้างจอเสมือน (0 VDD)**

### 2. Ultra-Low Latency & Hardware Encoding อัตโนมัติ
- **Zero-Buffer Direct Pion WebRTC Engine (`webrtc-engine.exe`):** เข้ารหัสภาพด้วย FFmpeg → ท่อ Annex-B H.264 ตรงเข้า Pion WebRTC (WHEP) พร้อม `playout-delay` แบบยืดหยุ่น (0–40ms) และ ICE Soft-Recovery ที่ทน Wi-Fi กระตุก
- **Auto-Fallback เป็น MSE fMP4 over WebSocket (TCP):** หากเบราว์เซอร์ไม่รองรับ WebRTC หรือ Wi-Fi มี UDP loss ซ้ำ ระบบจะสลับเป็น MSE (TCP) พร้อมเสียง AAC อัตโนมัติ
- **รองรับการ์ดจอทุกค่ายอัตโนมัติ:** ตรวจจับและปรับแต่งพารามิเตอร์ให้ตรงฮาร์ดแวร์อัตโนมัติ — **NVIDIA NVENC (`h264_nvenc`)**, **Intel Quick Sync (`h264_qsv`)**, **AMD AMF (`h264_amf`)**, และ **CPU (`libx264`)**
- **Auto-Quality & On-Demand Encoding:** ปรับความละเอียด (720p / 1080p / 2K / 4K) และ Bitrate ตามสเปกการ์ดจอ/เครือข่ายอัตโนมัติ และพักการเข้ารหัสไว้ที่ **0% GPU** เมื่อไม่มีผู้ชม

### 3. ระบบเสียงแยกอิสระรายจอ (Per-Screen Isolated Audio)
- ดักจับเสียงด้วย **Windows 11 WASAPI Process Loopback (`audio-capture.exe`)** ตามตำแหน่งจอที่หน้าต่างโปรแกรมเปิดอยู่ แล้วส่งเป็น **WebRTC Opus 48kHz** ออกลำโพง TV ปลายทางอัตโนมัติ
- ปุ่ม **"เบราว์เซอร์แยก"** ในหน้า Admin สำหรับเปิดหน้าต่างเบราว์เซอร์แยกโปรเซสให้แต่ละจอ เพื่อแยกเสียง YouTube/วิดีโอระหว่างหลาย TV ได้ขาด 100%
- โหมดตัดเสียงออกลำโพง PC อัตโนมัติ (Mute Host Speaker) และคืนค่าเสียงกลับลำโพงหลักเมื่อปิดระบบ

### 4. การควบคุมระยะไกล & รีโมต TV
- เปิดสตรีมเริ่มต้นเป็น **โหมดดูอย่างเดียว** (แถบควบคุมซ่อนไว้ กดแตะหน้าจอหรือปุ่มรีโมตเพื่อเรียกแถบ)
- กด **"ควบคุม"** เพื่อใช้เมาส์ คลิกขวา ลากวาง ล้อเลื่อน และคีย์บอร์ดไทย/อังกฤษผ่านหน้าจอ (กด `Esc` หรือปุ่มมุมขวาบนเพื่อออก)
- รองรับ **Special Control Mode (`?special=1`)** สำหรับควบคุมจอ TV จากเครื่องอื่นโดยไม่แย่งล็อกของ TV

### 5. ระบบจัดการจอเสมือน (VDD) และความปลอดภัยของหน้าต่าง
- เพิ่ม/ลบ/ซิงก์จำนวนจอเสมือนจากหน้า Admin ได้โดยตรงผ่าน `vdd-helper.exe` (ไม่ต้องเปิดแอปแยก)
- ตั้งจำนวนจอเสมือนเริ่มต้นตอนเปิดระบบได้ และเมื่อปิดโปรแกรม ระบบจะ **ดึงหน้าต่างที่ค้างอยู่ในจอเสมือนกลับจอหลักทั้งหมด** แล้วปิดจอเสมือนให้อัตโนมัติ

### 6. ระบบเครือข่ายครบทุกสถานการณ์
- **Offline LAN / Wi-Fi / Mobile Hotspot (แนะนำ):** วิ่งตรงในวงแลน 100% ไม่ใช้อินเทอร์เน็ต รองรับลิงก์สั้น **mDNS (`http://tv.local` / `http://tv.local:8090`)** และ **QR Code** ในหน้า Admin
- **PC Offline Wi-Fi Hotspot (SoftAP):** ปล่อย Wi-Fi จากโน้ตบุ๊กเองในกรณีไม่มี Router พร้อมระบบปิด WLAN Background Scan ชั่วคราว, Keep-Alive (`204`), และ Smart Captive Portal
- **Online Backup Tunnel (ทางเลือก):** เปิดลิงก์ออนไลน์ผ่าน `cloudflared` (พร้อม Fallback อัตโนมัติผ่าน SSH `localhost.run`) ล็อกสิทธิ์เข้าดูด้วย **PIN 4 หลัก** และ **บล็อกหน้า Admin จากภายนอก 100%**
- **LAN TV Casting (`/api/tvs/scan`):** สแกนหา TV ในวงแลน (mDNS / UPnP DLNA) และสั่ง Push-Cast ไปยังเบราว์เซอร์ที่เปิดรออยู่ได้ทันที

---

## สถาปัตยกรรมระบบ (Architecture)

```text
+-----------------------------------------------------------------------------+
|                        Windows 10/11 Host PC                                |
|                                                                             |
|  [Virtual Display (MttVDD)]  <-- vdd-helper.exe (SetupAPI / SetDisplayConfig)
|          |                                                                  |
|          v                                                                  |
|  [FFmpeg GPU Capture]  (ddagrab / gdigrab -> NVENC / QSV / AMF / libx264)   |
|          |  Raw Annex-B H.264 (zero-buffer pipe)                            |
|          v                                                                  |
|  [webrtc-engine.exe]  <-- [audio-capture.exe] (WASAPI Process Loopback Opus)|
|     |          |                                                            |
|     | WHEP     | H.264/Opus HTTP Tap                                        |
|     v          v                                                            |
|  [Node.js Control Server :8090]  (server/index.js)                          |
|     +-- Admin Studio UI (/admin) & TV Selector / Player (/, /tv1..N, /mirror)
|     +-- Multi-Screen Wall (/wall)                                           |
|     +-- Remote Input Bridge (WS -> input-agent.exe Win32 SendInput)         |
|     +-- MSE fMP4 Bridge (WS fallback + Online Tunnel video+audio)           |
|     +-- mDNS Responder (UDP 5353 -> tv.local) & Port 80 Redirect            |
|     +-- Offline Hotspot SoftAP + KeepAlive / Captive Portal                 |
+-----------------------------------------------------------------------------+
               |  Offline LAN / 5GHz Wi-Fi / Mobile Hotspot
               v
+-----------------------------------------------------------------------------+
|     Android TV / Google TV / Mobile / PC Browser (Zero App Install!)        |
|     Open http://tv.local  or  http://<Host-IP>:8090                         |
+-----------------------------------------------------------------------------+
```

---

## โครงสร้างโปรเจกต์ (Project Structure)

```text
├── start.bat                     # ตัวเปิดระบบหลัก (Auto-Admin, Auto-Firewall, เลือกโหมด)
├── config/
│   └── settings.json             # ค่าตั้งต้นจอภาพ, การ์ดจอ, เสียง, Duplicate, Hotspot
├── server/
│   ├── index.js                  # HTTP / WebSocket Server หลัก & Security Guard
│   ├── stream-manager.js         # จัดการ FFmpeg GPU Workers, On-Demand, Auto-Quality, เสียงรายจอ
│   ├── hardware-profile.js       # ตรวจสเปก GPU และคำนวณ Auto-Quality Profile
│   ├── displays.js               # อ่านพิกัดและความละเอียดจอภาพ Windows
│   ├── vdd-controller.js         # ควบคุมจอเสมือน MttVDD, ดึงหน้าต่างกลับ, แคป Thumbnail ไว
│   ├── session-lock.js           # ระบบล็อกจอเฉพาะแท็บ (TTL 30s + Auto-Reacquire)
│   ├── input-bridge.js           # ส่งเมาส์/คีย์บอร์ดจากเบราว์เซอร์เข้า input-agent.exe
│   ├── mse-bridge.js             # แปลง H.264 + Opus เป็น fMP4 (MSE) ผ่าน WebSocket
│   ├── mdns-responder.js         # RFC 6762 mDNS Responder (tv.local) + Port 80 Redirect
│   ├── hotspot-manager.js        # จัดการ PC Offline Wi-Fi Hotspot (SoftAP)
│   ├── hotspot-keepalive.js      # DNS/HTTP/443 Keep-Alive & Smart Captive Portal
│   ├── tunnel-manager.js         # Online Backup (Cloudflare Tunnel + localhost.run + PIN)
│   ├── tv-caster.js              # สแกน TV ในวงแลน & Push-Cast / DLNA
│   └── network.js                # ตรวจจับ IP วงแลนจริง (กรอง VPN/WSL/Virtual NIC ออก)
├── public/
│   ├── index.html, tv.js, tv.css # หน้าเลือกจอ & ตัวเล่นสตรีมฝั่ง TV/มือถือ
│   ├── admin.html, admin.js, admin.css # หน้าควบคุม Minimal Studio (Host PC)
│   ├── wall.html, wall.js, wall.css    # หน้าจอรวมทุกจอพร้อมระบบซูมและลากหน้าต่าง
│   └── qr.js                     # ตัวสร้าง QR Code แบบ Offline 100% (SVG)
├── tools/                        # ซอร์สโค้ดภาษา Go ของ Native Helpers ทั้ง 4 ตัว
│   ├── webrtc-engine/            # Direct Pion WebRTC Server + HTTP Tap
│   ├── audio-capture/            # Windows 11 WASAPI Process Loopback Audio Capture
│   ├── input-agent/              # Win32 SendInput Mouse/Keyboard/Unicode Injector
│   └── vdd-helper/               # MttVDD Control, SetDisplayConfig Extend & Window Rescue
└── scripts/
    ├── download-deps.ps1         # ดาวน์โหลด ffmpeg.exe, cloudflared.exe, VirtualDriverControl
    ├── build-tools.ps1           # คอมไพล์เครื่องมือ Go ทั้ง 4 ตัวลง bin/
    ├── build-portable.ps1        # แพ็กเกจเป็นชุด Portable ZIP (รวม node.exe ไปใช้เครื่องอื่น)
    ├── install-vdd.ps1           # ติดตั้งไดรเวอร์จอเสมือน MttVDD
    ├── remove-vdd.ps1            # ลบจอเสมือนทั้งหมด
    ├── restart-vdd.ps1           # รีสตาร์ตไดรเวอร์ VDD
    ├── open-firewall.ps1         # เปิดพอร์ต Windows Firewall (8090, 8189, 5353, 80, 443, 53)
    └── offline-hotspot.ps1       # Wi-Fi Direct SoftAP + ปิด WLAN Background Scan
```

---

## การติดตั้งและเริ่มต้นใช้งาน (Quick Start)

### ข้อกำหนดเบื้องต้น (สำหรับการ Build จากซอร์สโค้ด)
- **Windows 10 / 11 (64-bit)**
- **Node.js 20+** (สำหรับรันเซิร์ฟเวอร์)
- **Go 1.22+** (สำหรับคอมไพล์ `tools/*` ครั้งแรก)

### ขั้นตอนการติดตั้งครั้งแรก
1. โคลนโปรเจกต์:
   ```bash
   git clone https://github.com/witoonsuwanwet/Streaming.git
   cd Streaming
   ```
2. ดาวน์โหลดไบนารีพื้นฐาน (`ffmpeg.exe`, `cloudflared.exe`, `VirtualDriverControl`):
   ```powershell
   powershell -ExecutionPolicy Bypass -File .\scripts\download-deps.ps1
   ```
3. คอมไพล์ Native Go Helpers ทั้ง 4 ตัวลงโฟลเดอร์ `bin\`:
   ```powershell
   powershell -ExecutionPolicy Bypass -File .\scripts\build-tools.ps1
   ```
4. *(เฉพาะกรณีต้องการใช้โหมด Extend จอเสมือน)* ติดตั้งไดรเวอร์ Virtual Display Driver ครั้งเดียว:
   ```powershell
   powershell -ExecutionPolicy Bypass -File .\scripts\install-vdd.ps1
   ```
5. ดับเบิลคลิก **`start.bat`** (กด Yes เมื่อขอสิทธิ์ Admin เพื่อเปิด Firewall และควบคุม VDD อัตโนมัติ)
   - หน้าควบคุม Host PC: `http://localhost:8090/admin`
   - ลิงก์เปิดบน TV / มือถือ: **`http://tv.local`** หรือ **`http://<IP เครื่องหลัก>:8090`**

---

## การสร้างแพ็กเกจ Portable สำหรับย้ายไปใช้เครื่องอื่น (ไม่ต้องลง Node.js / Go)

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\build-portable.ps1
```
ระบบจะสร้างโฟลเดอร์และไฟล์ `dist\LAN-Extend-TV-Portable.zip` ที่มี `node.exe`, `ffmpeg.exe`, Native Helpers, `cloudflared.exe`, ตัวติดตั้ง VDD และค่าคอนฟิกสะอาดครบชุด สามารถแตกไฟล์แล้วดับเบิลคลิก `start.bat` ใช้งานบน Windows 10/11 เครื่องอื่นได้ทันที

---

## คำแนะนำเครือข่ายเพื่อความเสถียรสูงสุด (3 จอ @ 60fps)

| รูปแบบเครือข่าย | ความเสถียร | คำแนะนำ |
| :--- | :---: | :--- |
| **Mini Wi-Fi Router 5GHz** *(ไม่ต้องต่อสายเน็ต)* | ⭐⭐⭐⭐⭐ | **แนะนำที่สุดสำหรับงานจริง 3 จอ** — ต่อ Host PC ด้วยสาย LAN เข้า Router และให้ TV เกาะคลื่น 5GHz |
| **Hotspot มือถือ (คลื่น 5GHz)** + โหมด `[1] Offline LAN` | ⭐⭐⭐⭐ | ใช้งานสะดวกมาก ไม่ต้องพกอุปกรณ์เพิ่ม — ปิดโหมด "ปิด Hotspot อัตโนมัติ" บนมือถือ และถ้าปิดเน็ตมือถือให้กด **ลืมเครือข่าย (Forget)** Wi-Fi อื่นบน TV ชั่วคราว |
| **PC Offline Hotspot (`[2]`)** | ⭐⭐⭐ | ใช้ได้ทันทีเมื่อไม่มี Router/มือถือ แต่ความเสถียรขึ้นอยู่กับไดรเวอร์การ์ด Wi-Fi Direct ของโน้ตบุ๊กแต่ละรุ่น |
| **Online Backup (`[3]`)** | ⭐⭐⭐ | ใช้เป็นระบบสำรองเมื่ออยู่คนละวงเน็ตหรือผ่าน 4G/5G (เปิด PIN 4 หลักเสมอ) |
