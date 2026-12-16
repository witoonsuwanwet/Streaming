# Restart Virtual Display Driver (MttVDD) when it shows "Not responding"
$ErrorActionPreference = "Continue"

$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $isAdmin) {
    Write-Host "Requesting Administrator privileges..."
    Start-Process powershell.exe -Verb RunAs -ArgumentList "-ExecutionPolicy Bypass -File `"$PSCommandPath`""
    exit
}

Write-Host "Searching for Virtual Display Driver (MttVDD)..."
$devs = Get-PnpDevice -Class Display -ErrorAction SilentlyContinue | Where-Object {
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
    Disable-PnpDevice -InstanceId $d.InstanceId -Confirm:$false -ErrorAction SilentlyContinue
    Start-Sleep -Seconds 2
    Write-Host "  Enabling..."
    Enable-PnpDevice -InstanceId $d.InstanceId -Confirm:$false -ErrorAction SilentlyContinue
    Start-Sleep -Seconds 2
    $after = Get-PnpDevice -InstanceId $d.InstanceId
    Write-Host "  New Status: $($after.Status)"
}

Write-Host ""
Write-Host "Done! Check Virtual Driver Control or Windows Display Settings."
Pause
