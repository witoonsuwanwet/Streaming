@echo off
title LAN Extend TV Server (Offline LAN + PC Hotspot + Online Backup)
pushd "%~dp0"

:: Request Administrator privileges safely (env var avoids quote/apostrophe injection in paths)
net session >nul 2>&1
if %errorlevel% neq 0 (
    echo Requesting Administrator privileges...
    set "_LAN_EXT_SELF=%~f0"
    set "_LAN_EXT_DIR=%~dp0"
    powershell -NoProfile -Command "try { Start-Process -FilePath $env:_LAN_EXT_SELF -WorkingDirectory $env:_LAN_EXT_DIR -Verb RunAs } catch { exit 1 }"
    exit /b
)

:: Disable CMD QuickEdit Mode so clicking inside this console window never freezes the server ("Select ...")
powershell -NoProfile -Command "Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public class C { [DllImport(\"kernel32.dll\")] public static extern IntPtr GetStdHandle(int n); [DllImport(\"kernel32.dll\")] public static extern bool GetConsoleMode(IntPtr h, out uint m); [DllImport(\"kernel32.dll\")] public static extern bool SetConsoleMode(IntPtr h, uint m); }'; $h = [C]::GetStdHandle(-10); [uint32]$m = 0; if ([C]::GetConsoleMode($h, [ref]$m)) { [void][C]::SetConsoleMode($h, ($m -band (-bnot 0x40)) -bor 0x80) }" >nul 2>&1

:: Prefer bundled portable bin\node.exe so target PCs do NOT need Node.js installed
if exist "%~dp0bin\node.exe" (
    set "NODE_BIN=%~dp0bin\node.exe"
) else (
    where node >nul 2>&1
    if errorlevel 1 (
        echo [ERROR] Node.js not found! Install Node.js 18+ or place portable node.exe in bin\node.exe
        pause
        exit /b 1
    )
    set "NODE_BIN=node"
)

:: Auto-configure Windows Firewall ports safely (Private/Domain LocalSubnet + SoftAP 192.168.137.0/24 only, R3-07)
netsh advfirewall firewall show rule name="LAN Extend TV - SoftAP Web (TCP 8090)" >nul 2>&1
if %errorlevel% neq 0 (
    netsh advfirewall firewall delete rule name="LAN Extend TV - Web (TCP 8090)" >nul 2>&1
    netsh advfirewall firewall delete rule name="LAN Extend TV - WebRTC (UDP 8189)" >nul 2>&1
    netsh advfirewall firewall delete rule name="LAN Extend TV - WebRTC (TCP 8189)" >nul 2>&1
    netsh advfirewall firewall delete rule name="LAN Extend TV - WebRTC Fallback (UDP 8189-8199)" >nul 2>&1
    netsh advfirewall firewall delete rule name="LAN Extend TV - WebRTC Fallback (TCP 8189-8199)" >nul 2>&1
    netsh advfirewall firewall delete rule name="LAN Extend TV - Hotspot DNS (UDP 53)" >nul 2>&1
    netsh advfirewall firewall delete rule name="LAN Extend TV - Hotspot Check (TCP 80)" >nul 2>&1
    netsh advfirewall firewall delete rule name="LAN Extend TV - Hotspot HTTPS (TCP 443)" >nul 2>&1
    netsh advfirewall firewall delete rule name="LAN Extend TV - mDNS (UDP 5353)" >nul 2>&1
    netsh advfirewall firewall add rule name="LAN Extend TV - Web (TCP 8090)" dir=in action=allow protocol=TCP localport=8090 profile=private,domain remoteip=localsubnet >nul 2>&1
    netsh advfirewall firewall add rule name="LAN Extend TV - WebRTC (UDP 8189)" dir=in action=allow protocol=UDP localport=8189 profile=private,domain remoteip=localsubnet >nul 2>&1
    netsh advfirewall firewall add rule name="LAN Extend TV - WebRTC (TCP 8189)" dir=in action=allow protocol=TCP localport=8189 profile=private,domain remoteip=localsubnet >nul 2>&1
    netsh advfirewall firewall add rule name="LAN Extend TV - WebRTC Fallback (UDP 8189-8199)" dir=in action=allow protocol=UDP localport=8189-8199 profile=private,domain remoteip=localsubnet >nul 2>&1
    netsh advfirewall firewall add rule name="LAN Extend TV - WebRTC Fallback (TCP 8189-8199)" dir=in action=allow protocol=TCP localport=8189-8199 profile=private,domain remoteip=localsubnet >nul 2>&1
    netsh advfirewall firewall add rule name="LAN Extend TV - Hotspot DNS (UDP 53)" dir=in action=allow protocol=UDP localport=53 profile=private,domain remoteip=localsubnet >nul 2>&1
    netsh advfirewall firewall add rule name="LAN Extend TV - Hotspot Check (TCP 80)" dir=in action=allow protocol=TCP localport=80 profile=private,domain remoteip=localsubnet >nul 2>&1
    netsh advfirewall firewall add rule name="LAN Extend TV - Hotspot HTTPS (TCP 443)" dir=in action=allow protocol=TCP localport=443 profile=private,domain remoteip=localsubnet >nul 2>&1
    netsh advfirewall firewall add rule name="LAN Extend TV - mDNS (UDP 5353)" dir=in action=allow protocol=UDP localport=5353 profile=private,domain remoteip=localsubnet >nul 2>&1
    netsh advfirewall firewall add rule name="LAN Extend TV - SoftAP Web (TCP 8090)" dir=in action=allow protocol=TCP localport=8090 profile=any remoteip=192.168.137.0/24 >nul 2>&1
    netsh advfirewall firewall add rule name="LAN Extend TV - SoftAP WebRTC (UDP 8189-8199)" dir=in action=allow protocol=UDP localport=8189-8199 profile=any remoteip=192.168.137.0/24 >nul 2>&1
    netsh advfirewall firewall add rule name="LAN Extend TV - SoftAP WebRTC (TCP 8189-8199)" dir=in action=allow protocol=TCP localport=8189-8199 profile=any remoteip=192.168.137.0/24 >nul 2>&1
    netsh advfirewall firewall add rule name="LAN Extend TV - SoftAP DNS (UDP 53)" dir=in action=allow protocol=UDP localport=53 profile=any remoteip=192.168.137.0/24 >nul 2>&1
    netsh advfirewall firewall add rule name="LAN Extend TV - SoftAP Check (TCP 80)" dir=in action=allow protocol=TCP localport=80 profile=any remoteip=192.168.137.0/24 >nul 2>&1
    netsh advfirewall firewall add rule name="LAN Extend TV - SoftAP HTTPS (TCP 443)" dir=in action=allow protocol=TCP localport=443 profile=any remoteip=192.168.137.0/24 >nul 2>&1
    netsh advfirewall firewall add rule name="LAN Extend TV - SoftAP mDNS (UDP 5353)" dir=in action=allow protocol=UDP localport=5353 profile=any remoteip=192.168.137.0/24 >nul 2>&1
)

echo ======================================================
echo   LAN Extend TV - Step 1/2: Select Display Mode
echo ======================================================
echo.
echo   [1] Extend + Duplicate Mode
echo       Creates Virtual Displays (VDD) + allows Duplicate
echo.
echo   [2] Duplicate Only Mode (0 Virtual Displays)
echo       Mirror any real display to unlimited devices (no VDD)
echo.
echo   [3] Windows Mode (Stream Open App Windows - No VDD needed)
echo       Each open app window appears on TV web page as its own screen!
echo.
echo ======================================================
choice /c 123 /n /m "Press 1, 2, or 3: "
if errorlevel 3 goto MODE_WIN
if errorlevel 2 goto MODE_DUP
if errorlevel 1 goto MODE_EXT
exit /b 0

:MODE_EXT
set "RUN_MODE=extend"
goto PICK_NET

:MODE_DUP
set "RUN_MODE=duplicate"
goto PICK_NET

:MODE_WIN
set "RUN_MODE=windows"
goto PICK_NET

:PICK_NET
echo.
echo ======================================================
echo   LAN Extend TV - Step 2/2: Select Network Mode
echo ======================================================
echo.
echo   [1] Offline LAN / Existing Wi-Fi (Fastest, No Internet)
echo.
echo   [2] PC Offline Wi-Fi Hotspot (Notebook broadcasts Wi-Fi!)
echo       ZERO Internet/Router/Phone needed - TVs join PC Wi-Fi directly
echo.
echo   [3] LAN + Online Backup (Cloudflare / Fallback Tunnel)
echo       Access from any internet/4G/5G network with 4-digit PIN
echo.
echo ======================================================
choice /c 123 /n /m "Press 1, 2, or 3: "
if errorlevel 3 goto NET_TUNNEL
if errorlevel 2 goto NET_HOTSPOT
if errorlevel 1 goto NET_LAN
exit /b 0

:NET_LAN
set "USE_TUNNEL=0"
set "USE_HOTSPOT=0"
goto START_SERVER

:NET_HOTSPOT
set "USE_TUNNEL=0"
set "USE_HOTSPOT=1"
goto START_SERVER

:NET_TUNNEL
set "USE_TUNNEL=1"
set "USE_HOTSPOT=0"
goto START_SERVER

:START_SERVER
echo.
echo ======================================================
echo   Stopping any previous LAN Extend TV instance...
echo ======================================================
set "_LAN_EXT_BIN=%~dp0bin\"
:: Request graceful shutdown first so previous instance restores speaker, hosts file, WLAN scan, and VDD cleanly (R3-25)
powershell -NoProfile -Command "try { Invoke-RestMethod -Uri 'http://127.0.0.1:8090/api/system/shutdown' -Method Post -TimeoutSec 2 | Out-Null; Start-Sleep -Seconds 3 } catch {}" >nul 2>&1
powershell -NoProfile -Command "Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object { $_.ProcessId -ne $PID -and (($_.Name -eq 'node.exe' -and ($_.CommandLine -like '*server\index.js*' -or $_.CommandLine -like '*server/index.js*')) -or ($_.Name -eq 'powershell.exe' -and $_.CommandLine -like '*offline-hotspot.ps1*') -or ($_.Name -eq 'cloudflared.exe' -and $_.ExecutablePath -like ($env:_LAN_EXT_BIN + '*')) -or ($_.Name -eq 'ffmpeg.exe' -and ($_.CommandLine -like '*127.0.0.1:88*' -or $_.CommandLine -like '*127.0.0.1:8090*' -or $_.CommandLine -like '*rtp://127.0.0.1:*')) -or ($_.Name -eq 'pnputil.exe' -and ($_.CommandLine -like '*MTTVDD*' -or $_.CommandLine -like '*VirtualDisplay*' -or $_.CommandLine -like '*ROOT\DISPLAY\*' -or $_.CommandLine -like '*/class Display*'))) } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }" >nul 2>&1
taskkill /F /T /IM webrtc-engine.exe /IM webrtc-engine.prev.exe /IM mediamtx.exe /IM audio-capture.exe /IM audio-capture.prev.exe /IM wgc-capture.exe /IM wgc-capture.prev.exe /IM input-agent.exe /IM vdd-helper.exe >nul 2>&1
del /q "%~dp0bin\*.prev.exe" >nul 2>&1
timeout /t 1 /nobreak >nul

echo ======================================================
echo   Starting LAN Extend TV [Mode: %RUN_MODE%, Hotspot: %USE_HOTSPOT%, Tunnel: %USE_TUNNEL%]
echo ======================================================
"%NODE_BIN%" server\index.js --mode=%RUN_MODE% --hotspot=%USE_HOTSPOT% --tunnel=%USE_TUNNEL% --open-admin
popd
pause
