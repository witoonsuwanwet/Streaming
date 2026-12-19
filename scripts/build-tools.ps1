# Compile all 5 native Windows Go helpers into bin\
# Requires Go 1.22+ (https://go.dev/dl/)
$ErrorActionPreference = "Stop"

$RootDir = Split-Path -Parent $PSScriptRoot
$BinDir = Join-Path $RootDir "bin"
New-Item -ItemType Directory -Force -Path $BinDir | Out-Null

$env:GOOS = "windows"
$env:GOARCH = "amd64"

function Invoke-GoBuild {
    param([string]$WorkDir, [string]$OutFile, [string]$Target)
    Push-Location $WorkDir
    try {
        & go build -ldflags "-s -w" -o $OutFile $Target
        if ($LASTEXITCODE -ne 0) {
            throw "go build failed for $OutFile (exit code $LASTEXITCODE)"
        }
    } finally {
        Pop-Location
    }
}

Write-Host "======================================================"
Write-Host "  Building Native Go Helpers for LAN Extend TV..."
Write-Host "======================================================"

Write-Host "  [1/5] Building webrtc-engine.exe..."
Invoke-GoBuild (Join-Path $RootDir "tools\webrtc-engine") (Join-Path $BinDir "webrtc-engine.exe") "."

Write-Host "  [2/5] Building audio-capture.exe..."
Invoke-GoBuild (Join-Path $RootDir "tools\audio-capture") (Join-Path $BinDir "audio-capture.exe") "main.go"

Write-Host "  [3/5] Building input-agent.exe..."
Invoke-GoBuild (Join-Path $RootDir "tools\input-agent") (Join-Path $BinDir "input-agent.exe") "main.go"

Write-Host "  [4/5] Building vdd-helper.exe..."
Invoke-GoBuild (Join-Path $RootDir "tools\vdd-helper") (Join-Path $BinDir "vdd-helper.exe") "main.go"

Write-Host "  [5/5] Building wgc-capture.exe..."
Invoke-GoBuild (Join-Path $RootDir "tools\wgc-capture") (Join-Path $BinDir "wgc-capture.exe") "main.go"

Write-Host ""
Write-Host "Done! All native Go helpers compiled into $BinDir"
