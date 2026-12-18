# Completely remove Virtual Display Driver (MttVDD / IddSampleDriver) devices & driver packages
$ErrorActionPreference = "Continue"

$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $isAdmin) {
    Write-Host "Requesting Administrator privileges..."
    Start-Process powershell.exe -Verb RunAs -ArgumentList "-NoProfile -ExecutionPolicy Bypass -File `"$PSCommandPath`""
    exit
}

Write-Host "============================================================"
Write-Host "  ลบจอเสมือน (Uninstall Virtual Display Driver - MttVDD)"
Write-Host "============================================================"

# 1. Remove PnP devices matching MttVDD / Virtual Display Driver (NEVER touches Intel/NVIDIA/AMD GPU)
Write-Host "`n[1/3] Removing Virtual Display PnP devices..."
$devs = Get-PnpDevice -ErrorAction SilentlyContinue | Where-Object {
    ($_.InstanceId -match "MTTVDD|IDDSAMPLE") -or
    ($_.FriendlyName -match "^Virtual Display Driver|MttVDD|IddSample")
}

if ($devs) {
    foreach ($d in $devs) {
        Write-Host "  Removing device: $($d.FriendlyName) ($($d.InstanceId))"
        & pnputil.exe /remove-device "$($d.InstanceId)" /subtree
        if ($LASTEXITCODE -ne 0) {
            & pnputil.exe /remove-device "$($d.InstanceId)"
        }
    }
} else {
    Write-Host "  No Virtual Display PnP devices found."
}

# 2. Remove OEM driver packages from Windows Driver Store (locale-independent!)
Write-Host "`n[2/3] Removing Virtual Display Driver packages from Driver Store..."
$enumOut = (& pnputil.exe /enum-drivers) -join "`n"
$blocks = $enumOut -split "\r?\n\s*\r?\n"
$removedAny = $false
$seenOem = @{}

foreach ($block in $blocks) {
    if ($block -match "mttvdd\.inf|iddsampledriver\.inf|virtualdisplaydriver|mikethetech") {
        if ($block -match "\b(oem\d+\.inf)\b") {
            $oem = $Matches[1].ToLower()
            if (-not $seenOem.ContainsKey($oem)) {
                $seenOem[$oem] = $true
                Write-Host "  Deleting driver package: $oem"
                & pnputil.exe /delete-driver $oem /uninstall /force
                if ($LASTEXITCODE -eq 0) {
                    $removedAny = $true
                } else {
                    Write-Warning "  pnputil /delete-driver $oem returned exit code $LASTEXITCODE"
                }
            }
        }
    }
}

if (-not $removedAny) {
    Write-Host "  No MttVDD/IddSample driver packages found in Driver Store."
}

# 3. Clean up config folder (optional)
Write-Host "`n[3/3] Checking C:\VirtualDisplayDriver folder..."
if (Test-Path "C:\VirtualDisplayDriver") {
    $ans = Read-Host "ลบโฟลเดอร์ตั้งค่า C:\VirtualDisplayDriver ด้วยไหม? (y/N)"
    if ($ans -match "^[yY]") {
        Remove-Item -Path "C:\VirtualDisplayDriver" -Recurse -Force -ErrorAction SilentlyContinue
        if (-not (Test-Path "C:\VirtualDisplayDriver")) {
            Write-Host "  Deleted C:\VirtualDisplayDriver"
        } else {
            Write-Warning "  Could not delete C:\VirtualDisplayDriver (files may be in use until reboot)."
        }
    } else {
        Write-Host "  Kept C:\VirtualDisplayDriver"
    }
} else {
    Write-Host "  C:\VirtualDisplayDriver not found."
}

Write-Host "`nเสร็จเรียบร้อย! แนะนำให้รีสตาร์ทเครื่อง 1 ครั้งก่อนติดตั้งใหม่ (หากต้องการลงใหม่)"
Pause
