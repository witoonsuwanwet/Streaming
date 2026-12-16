$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"

$RootDir = Split-Path -Parent $PSScriptRoot
$BinDir = Join-Path $RootDir "bin"
$TempDir = Join-Path $BinDir "_tmp"
$VddDir = Join-Path $BinDir "vdd"

New-Item -ItemType Directory -Force -Path $BinDir, $TempDir, $VddDir | Out-Null

$Headers = @{ "User-Agent" = "LanExtendTV-Setup/1.0" }

# 1. MediaMTX
$MediaMtxExe = Join-Path $BinDir "mediamtx.exe"
if (-not (Test-Path $MediaMtxExe)) {
    Write-Host "[1/3] Fetching latest MediaMTX release..."
    $mtxRel = Invoke-RestMethod -Uri "https://api.github.com/repos/bluenviron/mediamtx/releases/latest" -Headers $Headers
    $mtxAsset = $mtxRel.assets | Where-Object { $_.name -match "windows_amd64\.zip$" } | Select-Object -First 1
    if (-not $mtxAsset) { throw "Could not find MediaMTX windows_amd64.zip asset" }
    $mtxZip = Join-Path $TempDir $mtxAsset.name
    Write-Host "      Downloading $($mtxAsset.name)..."
    Invoke-WebRequest -Uri $mtxAsset.browser_download_url -OutFile $mtxZip -Headers $Headers
    $mtxExtract = Join-Path $TempDir "mediamtx"
    Expand-Archive -Path $mtxZip -DestinationPath $mtxExtract -Force
    Copy-Item (Join-Path $mtxExtract "mediamtx.exe") $MediaMtxExe -Force
    Write-Host "      Installed: $MediaMtxExe ($($mtxRel.tag_name))"
} else {
    Write-Host "[1/3] MediaMTX already present: $MediaMtxExe"
}

# 2. FFmpeg (release essentials)
$FfmpegExe = Join-Path $BinDir "ffmpeg.exe"
if (-not (Test-Path $FfmpegExe)) {
    Write-Host "[2/3] Downloading FFmpeg release essentials..."
    $ffZip = Join-Path $TempDir "ffmpeg-release-essentials.zip"
    Invoke-WebRequest -Uri "https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip" -OutFile $ffZip -Headers $Headers
    Write-Host "      Extracting ffmpeg.exe..."
    $ffExtract = Join-Path $TempDir "ffmpeg"
    Expand-Archive -Path $ffZip -DestinationPath $ffExtract -Force
    $foundFfmpeg = Get-ChildItem -Path $ffExtract -Recurse -Filter "ffmpeg.exe" | Select-Object -First 1
    if (-not $foundFfmpeg) { throw "ffmpeg.exe not found inside archive" }
    Copy-Item $foundFfmpeg.FullName $FfmpegExe -Force
    Write-Host "      Installed: $FfmpegExe"
} else {
    Write-Host "[2/3] FFmpeg already present: $FfmpegExe"
}

# 3. Virtual Display Driver (VDD)
$existingVdd = Get-ChildItem -Path $VddDir -File -ErrorAction SilentlyContinue
if (-not $existingVdd) {
    Write-Host "[3/3] Fetching latest Virtual-Display-Driver release..."
    $vddRel = Invoke-RestMethod -Uri "https://api.github.com/repos/VirtualDrivers/Virtual-Display-Driver/releases/latest" -Headers $Headers
    $vddAsset = $vddRel.assets | Where-Object { $_.name -match "\.exe$" -and $_.name -notmatch "arm64" } | Select-Object -First 1
    if (-not $vddAsset) {
        $vddAsset = $vddRel.assets | Where-Object { $_.name -match "\.zip$" -and $_.name -notmatch "arm64" } | Select-Object -First 1
    }
    if ($vddAsset) {
        $vddOut = Join-Path $VddDir $vddAsset.name
        Write-Host "      Downloading $($vddAsset.name)..."
        Invoke-WebRequest -Uri $vddAsset.browser_download_url -OutFile $vddOut -Headers $Headers
        Write-Host "      Saved VDD ($($vddRel.tag_name)): $vddOut"
    } else {
        Write-Warning "No matching VDD asset found automatically; please download from https://github.com/VirtualDrivers/Virtual-Display-Driver/releases"
    }
} else {
    Write-Host "[3/3] Virtual-Display-Driver already present in $VddDir"
}

# 4. Cloudflare Tunnel (cloudflared.exe — Optional Online Backup)
$CloudflaredExe = Join-Path $BinDir "cloudflared.exe"
if (-not (Test-Path $CloudflaredExe)) {
    Write-Host "[4/4] Downloading portable cloudflared.exe (Online Tunnel Backup)..."
    Invoke-WebRequest -Uri "https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-windows-amd64.exe" -OutFile $CloudflaredExe -Headers $Headers
    Write-Host "      Installed: $CloudflaredExe"
} else {
    Write-Host "[4/4] cloudflared already present: $CloudflaredExe"
}

Remove-Item -Path $TempDir -Recurse -Force -ErrorAction SilentlyContinue
Write-Host "Done! All local binaries are ready in $BinDir"
