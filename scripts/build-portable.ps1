# Build self-contained Portable Release of LAN Extend TV for deploying to other Windows 10/11 PCs
# Includes bundled portable node.exe + ffmpeg.exe + all native Go binaries + cloudflared.exe + VDD installer
$ErrorActionPreference = "Stop"

$RootDir = Split-Path -Parent $PSScriptRoot
$DistDir = Join-Path $RootDir "dist"
$OutName = "LAN-Extend-TV-Portable"
$StageDir = Join-Path $DistDir $OutName
$ZipPath = Join-Path $DistDir "$OutName.zip"

Write-Host "======================================================"
Write-Host "  Building LAN Extend TV Portable Package..."
Write-Host "======================================================"

# 1. Clean previous output
if (Test-Path $StageDir) { Remove-Item -Recurse -Force $StageDir }
if (Test-Path $ZipPath) { Remove-Item -Force $ZipPath }
New-Item -ItemType Directory -Force -Path $StageDir, "$StageDir\bin", "$StageDir\bin\vdd", "$StageDir\config", "$StageDir\public", "$StageDir\server", "$StageDir\scripts" | Out-Null

# 2. Validate pure ASCII + CRLF on start.bat and write to StageDir only (never mutate repo working tree!)
$batRaw = [System.IO.File]::ReadAllText((Join-Path $RootDir "start.bat"), [System.Text.Encoding]::UTF8)
if ($batRaw -match '[^\x00-\x7F]') {
    throw "start.bat contains non-ASCII characters! Keep start.bat pure ASCII for Windows cmd.exe compatibility."
}
$batCrlf = $batRaw -replace "`r?`n", "`r`n"
[System.IO.File]::WriteAllText((Join-Path $StageDir "start.bat"), $batCrlf, [System.Text.Encoding]::ASCII)

# 3. Copy server/ and public/
Copy-Item -Path (Join-Path $RootDir "server\*.js") -Destination "$StageDir\server\" -Force
Copy-Item -Path (Join-Path $RootDir "public\*") -Destination "$StageDir\public\" -Recurse -Force

# 4. Copy required portable binaries (exclude legacy mediamtx.exe and *.exe~)
$reqBins = @(
    "ffmpeg.exe",
    "webrtc-engine.exe",
    "audio-capture.exe",
    "wgc-capture.exe",
    "input-agent.exe",
    "vdd-helper.exe"
)
foreach ($b in $reqBins) {
    $src = Join-Path $RootDir "bin\$b"
    if (-not (Test-Path $src)) { throw "Missing required binary: $src" }
    Copy-Item -Path $src -Destination "$StageDir\bin\$b" -Force
    Write-Host "  [BIN] $b"
}
# Optional binaries (e.g. cloudflared.exe for online backup tunnel, R3-35)
$optBins = @("cloudflared.exe")
foreach ($b in $optBins) {
    $src = Join-Path $RootDir "bin\$b"
    if (Test-Path $src) {
        Copy-Item -Path $src -Destination "$StageDir\bin\$b" -Force
        Write-Host "  [OPT] $b"
    } else {
        Write-Warning "Optional binary missing (skipped): $src"
    }
}

# 5. Bundle standalone node.exe (resolve real process.execPath so Volta/fnm/Chocolatey shims are never packaged!)
$nodeSrc = (& node -p "process.execPath").Trim()
if (-not $nodeSrc -or -not (Test-Path $nodeSrc)) { throw "Could not resolve standalone node.exe via process.execPath" }
if ((Get-Item $nodeSrc).Length -lt 20MB) { throw "Resolved node.exe ($nodeSrc) is too small — looks like a shim, not standalone node.exe!" }
Copy-Item -Path $nodeSrc -Destination "$StageDir\bin\node.exe" -Force
Write-Host "  [BIN] node.exe (bundled from $nodeSrc)"

# 6. Copy Virtual Display Driver installer (optional, needed only for Extend virtual screens)
$vddFiles = Get-ChildItem -Path (Join-Path $RootDir "bin\vdd") -File -ErrorAction SilentlyContinue
foreach ($f in $vddFiles) {
    Copy-Item -Path $f.FullName -Destination "$StageDir\bin\vdd\$($f.Name)" -Force
    Write-Host "  [VDD] $($f.Name)"
}

# 7. Copy helper scripts (fail if any required script is missing)
$keepScripts = @("install-vdd.ps1", "remove-vdd.ps1", "restart-vdd.ps1", "open-firewall.ps1", "offline-hotspot.ps1")
foreach ($sc in $keepScripts) {
    $src = Join-Path $RootDir "scripts\$sc"
    if (-not (Test-Path $src)) { throw "Missing required script: $src" }
    Copy-Item -Path $src -Destination "$StageDir\scripts\$sc" -Force
}

# 8. Write clean, machine-agnostic default config/settings.json (no host-specific GUIDs!)
$cleanConfig = @'
{
  "httpPort": 8090,
  "rtspPort": 8554,
  "webrtcHttpPort": 8889,
  "webrtcMediaPort": 8189,
  "encoder": "auto",
  "h264Profile": "high",
  "autoQuality": true,
  "onDemandEncoding": true,
  "networkMode": "auto",
  "audioEnabled": true,
  "audioDevice": "default",
  "muteHostSpeaker": true,
  "autoSyncVdd": true,
  "autoCleanupVddOnExit": true,
  "startupVirtualCount": 3,
  "screens": [
    {
      "id": "tv1",
      "name": "TV 1",
      "enabled": true,
      "displayIndex": 1,
      "captureMode": "auto",
      "width": 1920,
      "height": 1080,
      "fps": 60,
      "bitrateKbps": 5000
    },
    {
      "id": "tv2",
      "name": "TV 2",
      "enabled": true,
      "displayIndex": 2,
      "captureMode": "auto",
      "width": 1920,
      "height": 1080,
      "fps": 60,
      "bitrateKbps": 5000
    },
    {
      "id": "tv3",
      "name": "TV 3",
      "enabled": true,
      "displayIndex": 3,
      "captureMode": "auto",
      "width": 1920,
      "height": 1080,
      "fps": 60,
      "bitrateKbps": 5000
    }
  ],
  "duplicate": {
    "enabled": true,
    "name": "Duplicate (แชร์จอเดียวกัน)",
    "displayIndex": 0,
    "captureMode": "auto",
    "width": 1920,
    "height": 1080,
    "fps": 60,
    "bitrateKbps": 6000,
    "allowControl": false,
    "audioMode": "display"
  },
  "hotspot": {
    "ssid": "LAN-Extend-TV",
    "password": "12345678",
    "captivePopup": false
  }
}
'@
$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
[System.IO.File]::WriteAllText((Join-Path $StageDir "config\settings.json"), $cleanConfig, $utf8NoBom)

# 9. Write UTF-8 BOM Thai README.txt (opens cleanly in Windows Notepad)
$readme = @"
====================================================================
  LAN Extend TV — Portable Edition (Windows 10/11 64-bit)
  พร้อมใช้งานทันที ไม่ต้องติดตั้ง Node.js / Go / FFmpeg ใดๆ เพิ่ม
====================================================================

วิธีเริ่มต้นใช้งาน (3 ขั้นตอน):
1. แตกไฟล์ ZIP ทั้งโฟลเดอร์ไปวางไว้ที่ใดก็ได้ (เช่น D:\LAN-Extend-TV)
2. ดับเบิลคลิกไฟล์ start.bat แล้วกด Yes เมื่อ Windows ถามสิทธิ์ Admin
   (ระบบจะเปิด Firewall อัตโนมัติและปรับการ์ดจอ NVENC / QSV / AMF / CPU ให้เอง)
3. เลือกโหมดที่ต้องการในหน้าต่างคำสั่ง:
   - ขั้นที่ 1:
     [1] Extend + Duplicate  = สร้างจอเสมือนแยกอิสระ (ต้องลง VDD ครั้งแรก) + แชร์ Duplicate ได้ด้วย
     [2] Duplicate Only      = แชร์จอจริงจอไหนก็ได้ไปกี่เครื่องก็ได้ทันที (ไม่ต้องลง VDD!)
     [3] Windows Mode        = ส่งหน้าต่างโปรแกรมที่เปิดอยู่ขึ้นหน้าเว็บ TV โดยตรง (1 หน้าต่าง = 1 จอแยก ไม่ต้องลง VDD!)
   - ขั้นที่ 2:
     [1] Offline LAN / Wi-Fi  = ใช้ Wi-Fi / Router วงเดียวกัน (เร็วสุด 100% ไม่ง้อเน็ต)
     [2] PC Offline Hotspot   = ให้โน้ตบุ๊กปล่อย Wi-Fi เองแบบ Offline 100% (ไม่ต้องมีเน็ต ไม่ต้องใช้มือถือ/Router!)
                                ชื่อ Wi-Fi: LAN-Extend-TV | รหัส: 12345678 | ลิงก์: http://192.168.137.1:8090 หรือ http://tv.local
                                (รองรับ Captive Portal เด้งเปิดหน้าเว็บอัตโนมัติ + ปิด WLAN Background Scan กันหลุด)
     [3] LAN + Online Backup  = เปิดลิงก์ออนไลน์ผ่าน Tunnel พร้อมรหัส PIN 4 หลัก และ QR Code

วิธีเปิดดูบน TV / มือถือ (ไม่ต้องลงแอปใดๆ บน TV):
- เปิด Browser บน Android TV / Google TV / มือถือ แล้วพิมพ์ลิงก์สั้น mDNS:
  http://tv.local  หรือ  http://tv.local:8090
- หรือพิมพ์เลข IP ที่โชว์บนหน้าจอ (รองรับทุกอุปกรณ์ 100%):
  http://192.168.x.x:8090
- หรือเข้าลิงก์ตรงสำหรับ Duplicate:
  http://192.168.x.x:8090/mirror
- หน้าควบคุมบน PC เครื่องหลัก:
  http://localhost:8090/admin

กรณีต้องการใช้โหมด Extend (สร้างจอเสมือนหลายจอ) บนเครื่องใหม่ครั้งแรก:
- คลิกขวาที่ scripts\install-vdd.ps1 แล้วเลือก "Run with PowerShell" (ทำครั้งเดียวต่อเครื่อง)
  หรือดับเบิลคลิกไฟล์ติดตั้งใน bin\vdd\ (*.exe) แล้วกดติดตั้งไดรเวอร์
- หลังจากนั้นทุกครั้งที่เปิด start.bat โหมด [1] ระบบจะสร้างจอเสมือนให้เอง และลบคืนจอหลักให้เองเมื่อปิดระบบ

การควบคุมหน้าจอสตรีมฝั่ง TV:
- เปิดมาเป็นโหมดดูอย่างเดียว แถบควบคุมจะซ่อนไว้
- คลิก/แตะหน้าจอ (หรือกดปุ่มรีโมต OK/ลูกศร/Back) เพื่อเรียกแถบควบคุม
- กดปุ่ม "ควบคุม" เพื่อใช้เมาส์และคีย์บอร์ด (กด Esc หรือปุ่มมุมขวาบนเพื่อออก)
- กรณีเปิดวิดีโอหลายจอบนโหมด Extend และอยากให้เสียงแยกขาด 100%: กดปุ่ม "เบราว์เซอร์แยก" ในหน้า Admin ของแต่ละจอ

====================================================================
"@
$utf8Bom = New-Object System.Text.UTF8Encoding($true)
[System.IO.File]::WriteAllText((Join-Path $StageDir "README.txt"), $readme, $utf8Bom)

# 10. Create ready-to-share ZIP archive
Write-Host ""
Write-Host "Creating ZIP archive: $ZipPath ..."
Add-Type -AssemblyName System.IO.Compression.FileSystem
[System.IO.Compression.ZipFile]::CreateFromDirectory($StageDir, $ZipPath, [System.IO.Compression.CompressionLevel]::Optimal, $true)

$zipSizeMb = [math]::Round((Get-Item $ZipPath).Length / 1MB, 1)
$dirSizeMb = [math]::Round(((Get-ChildItem $StageDir -Recurse -File | Measure-Object Length -Sum).Sum) / 1MB, 1)

Write-Host ""
Write-Host "======================================================"
Write-Host "  BUILD COMPLETE!"
Write-Host "  Folder : $StageDir ($dirSizeMb MB)"
Write-Host "  ZIP    : $ZipPath ($zipSizeMb MB)"
Write-Host "======================================================"
