$ErrorActionPreference = "Stop"
$RootDir = Split-Path -Parent $PSScriptRoot
$VddExe = Get-ChildItem -Path (Join-Path $RootDir "bin\vdd") -Filter "*.exe" | Select-Object -First 1

if (-not $VddExe) {
    Write-Error "Virtual Driver Control executable not found in bin\vdd\. Run scripts\download-deps.ps1 first."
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
