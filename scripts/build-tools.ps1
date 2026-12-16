# Compile all 4 native Windows Go helpers into bin\
# Requires Go 1.22+ (https://go.dev/dl/)
$ErrorActionPreference = "Stop"

$RootDir = Split-Path -Parent $PSScriptRoot
$BinDir = Join-Path $RootDir "bin"
New-Item -ItemType Directory -Force -Path $BinDir | Out-Null

Write-Host "======================================================"
Write-Host "  Building Native Go Helpers for LAN Extend TV..."
Write-Host "======================================================"

Write-Host "  [1/4] Building webrtc-engine.exe..."
Push-Location (Join-Path $RootDir "tools\webrtc-engine")
try {
    go build -ldflags "-s -w" -o (Join-Path $BinDir "webrtc-engine.exe") .
} finally {
    Pop-Location
}

Write-Host "  [2/4] Building audio-capture.exe..."
go build -ldflags "-s -w" -o (Join-Path $BinDir "audio-capture.exe") (Join-Path $RootDir "tools\audio-capture\main.go")

Write-Host "  [3/4] Building input-agent.exe..."
go build -ldflags "-s -w" -o (Join-Path $BinDir "input-agent.exe") (Join-Path $RootDir "tools\input-agent\main.go")

Write-Host "  [4/4] Building vdd-helper.exe..."
go build -ldflags "-s -w" -o (Join-Path $BinDir "vdd-helper.exe") (Join-Path $RootDir "tools\vdd-helper\main.go")

Write-Host ""
Write-Host "Done! All native Go helpers compiled into $BinDir"
