$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

$RootDir = Split-Path -Parent $PSScriptRoot
$BinDir = Join-Path $RootDir "bin"
$TempDir = Join-Path $BinDir "_tmp"
$VddDir = Join-Path $BinDir "vdd"

New-Item -ItemType Directory -Force -Path $BinDir, $TempDir, $VddDir | Out-Null

$Headers = @{ "User-Agent" = "LanExtendTV-Setup/1.0" }

try {
    # 1. FFmpeg (release essentials)
    $FfmpegExe = Join-Path $BinDir "ffmpeg.exe"
    if (-not (Test-Path $FfmpegExe)) {
        Write-Host "[1/3] Downloading FFmpeg release essentials..."
        $ffZip = Join-Path $TempDir "ffmpeg-release-essentials.zip"
        Invoke-WebRequest -UseBasicParsing -TimeoutSec 180 -Uri "https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip" -OutFile $ffZip -Headers $Headers
        Write-Host "      Extracting ffmpeg.exe..."
        $ffExtract = Join-Path $TempDir "ffmpeg"
        Expand-Archive -Path $ffZip -DestinationPath $ffExtract -Force
        $foundFfmpeg = Get-ChildItem -Path $ffExtract -Recurse -Filter "ffmpeg.exe" | Select-Object -First 1
        if (-not $foundFfmpeg) { throw "ffmpeg.exe not found inside archive" }
        Move-Item -Path $foundFfmpeg.FullName -Destination $FfmpegExe -Force
        Write-Host "      Installed: $FfmpegExe"
    } else {
        Write-Host "[1/3] FFmpeg already present: $FfmpegExe"
    }

    # 2. Virtual Display Driver (VDD)
    $existingVdd = Get-ChildItem -Path $VddDir -File -ErrorAction SilentlyContinue
    if (-not $existingVdd) {
        Write-Host "[2/3] Fetching latest Virtual-Display-Driver release..."
        $vddRel = Invoke-RestMethod -UseBasicParsing -TimeoutSec 60 -Uri "https://api.github.com/repos/VirtualDrivers/Virtual-Display-Driver/releases/latest" -Headers $Headers
        $vddAsset = $vddRel.assets | Where-Object { $_.name -match "\.exe$" -and $_.name -match "x64|amd64" -and $_.name -notmatch "arm64|x86|win32" } | Select-Object -First 1
        if (-not $vddAsset) {
            $vddAsset = $vddRel.assets | Where-Object { $_.name -match "\.exe$" -and $_.name -notmatch "arm64|x86|win32" } | Select-Object -First 1
        }
        if (-not $vddAsset) {
            $vddAsset = $vddRel.assets | Where-Object { $_.name -match "\.zip$" -and $_.name -notmatch "arm64|x86|win32" } | Select-Object -First 1
        }
        if ($vddAsset) {
            $vddTmp = Join-Path $TempDir $vddAsset.name
            $vddOut = Join-Path $VddDir $vddAsset.name
            Write-Host "      Downloading $($vddAsset.name)..."
            Invoke-WebRequest -UseBasicParsing -TimeoutSec 180 -Uri $vddAsset.browser_download_url -OutFile $vddTmp -Headers $Headers
            Move-Item -Path $vddTmp -Destination $vddOut -Force
            Write-Host "      Saved VDD ($($vddRel.tag_name)): $vddOut"
        } else {
            Write-Warning "No matching VDD asset found automatically; please download from https://github.com/VirtualDrivers/Virtual-Display-Driver/releases"
        }
    } else {
        Write-Host "[2/3] Virtual-Display-Driver already present in $VddDir"
    }

    # 3. Cloudflare Tunnel (cloudflared.exe — Optional Online Backup)
    $CloudflaredExe = Join-Path $BinDir "cloudflared.exe"
    if (-not (Test-Path $CloudflaredExe)) {
        Write-Host "[3/3] Downloading portable cloudflared.exe (Online Tunnel Backup)..."
        $cfTmp = Join-Path $TempDir "cloudflared.exe"
        Invoke-WebRequest -UseBasicParsing -TimeoutSec 180 -Uri "https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-windows-amd64.exe" -OutFile $cfTmp -Headers $Headers
        Move-Item -Path $cfTmp -Destination $CloudflaredExe -Force
        Write-Host "      Installed: $CloudflaredExe"
    } else {
        Write-Host "[3/3] cloudflared already present: $CloudflaredExe"
    }

    Write-Host "Done! All local binaries are ready in $BinDir"
} finally {
    Remove-Item -Path $TempDir -Recurse -Force -ErrorAction SilentlyContinue
}
