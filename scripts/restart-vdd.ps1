# Restart Virtual Display Driver (MttVDD) when it shows "Not responding"
$ErrorActionPreference = "Continue"

$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $isAdmin) {
    Write-Host "Requesting Administrator privileges..."
    Start-Process powershell.exe -Verb RunAs -ArgumentList "-NoProfile -ExecutionPolicy Bypass -File `"$PSCommandPath`""
    exit
}

Write-Host "Searching for Virtual Display Driver (MttVDD)..."
# Query across all PnP classes (broken/Unknown-class MttVDD devices may not appear under -Class Display)
$devs = Get-PnpDevice -ErrorAction SilentlyContinue | Where-Object {
    $_.FriendlyName -match "Virtual Display|MttVDD|IddSample" -or $_.InstanceId -match "MTTVDD|IDDSAMPLE"
}

if (-not $devs) {
    Write-Warning "Virtual Display Driver device not found in Device Manager."
    Write-Host "Please open VirtualDriverControl -> scroll to Display driver lifecycle -> click Install."
    Pause
    exit 1
}

foreach ($d in $devs) {
    Write-Host "Found: $($d.FriendlyName) [$($d.Status)] ($($d.InstanceId))"
    Write-Host "  Disabling..."
    try {
        Disable-PnpDevice -InstanceId $d.InstanceId -Confirm:$false -ErrorAction Stop
    } catch {
        Write-Warning "  Disable-PnpDevice failed ($($_.Exception.Message)); trying pnputil..."
        & pnputil.exe /disable-device "$($d.InstanceId)" | Out-Null
    }
    Start-Sleep -Seconds 2
    Write-Host "  Enabling..."
    try {
        Enable-PnpDevice -InstanceId $d.InstanceId -Confirm:$false -ErrorAction Stop
    } catch {
        Write-Warning "  Enable-PnpDevice failed ($($_.Exception.Message)); trying pnputil..."
        & pnputil.exe /enable-device "$($d.InstanceId)" | Out-Null
    }
    Start-Sleep -Seconds 2
    $after = Get-PnpDevice -InstanceId $d.InstanceId -ErrorAction SilentlyContinue
    if ($after) {
        Write-Host "  New Status: $($after.Status)"
        if ($after.Status -ne "OK") {
            Write-Warning "  Device status is $($after.Status); attempting pnputil /restart-device..."
            & pnputil.exe /restart-device "$($d.InstanceId)"
        }
    } else {
        Write-Warning "  Could not re-query device status."
    }
}

Write-Host ""
Write-Host "Done! Check Virtual Driver Control or Windows Display Settings."
Pause
