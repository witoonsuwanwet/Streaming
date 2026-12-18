$ErrorActionPreference = "Stop"
$RootDir = Split-Path -Parent $PSScriptRoot
$VddDir = Join-Path $RootDir "bin\vdd"

if (-not (Test-Path $VddDir)) {
    Write-Error "bin\vdd\ folder not found. Run scripts\download-deps.ps1 first."
    Pause
    exit 1
}

$VddExe = Get-ChildItem -Path $VddDir -Filter "*.exe" -ErrorAction SilentlyContinue | Select-Object -First 1
if (-not $VddExe) {
    $VddZip = Get-ChildItem -Path $VddDir -Filter "*.zip" -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($VddZip) {
        Write-Host "Found ZIP package: $($VddZip.Name) — extracting..."
        $extractDir = Join-Path $VddDir "extracted"
        Expand-Archive -Path $VddZip.FullName -DestinationPath $extractDir -Force
        $VddExe = Get-ChildItem -Path $extractDir -Recurse -Filter "*.exe" -ErrorAction SilentlyContinue | Select-Object -First 1
    }
}

if (-not $VddExe) {
    Write-Error "Virtual Driver Control executable not found in bin\vdd\. Run scripts\download-deps.ps1 first."
    Pause
    exit 1
}

Write-Host "============================================================"
Write-Host "  ติดตั้งจอเสมือน 3 จอ (Virtual Display Driver - VDD)"
Write-Host "============================================================"
Write-Host "1. เมื่อโปรแกรม VirtualDriverControl เปิดขึ้นมา ให้กด Install Driver"
Write-Host "2. ตั้งจำนวนจอเสมือน (Virtual Displays) เป็น 3 จอ (1920x1080 @ 60Hz)"
Write-Host "3. ไปที่ Windows Settings -> System -> Display -> เลือก Extend these displays"
Write-Host "4. กลับมาที่หน้า Admin Panel (http://localhost:8090/admin) แล้วกด 'จัดสรร 3 จอเสริมอัตโนมัติ'"
Write-Host ""

Start-Process -FilePath $VddExe.FullName -Verb RunAs
Pause
