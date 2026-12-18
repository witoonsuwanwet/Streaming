param(
    [string]$Ssid = "",
    [string]$Password = ""
)

$ErrorActionPreference = "Stop"
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

if ([string]::IsNullOrWhiteSpace($Ssid) -and -not [string]::IsNullOrWhiteSpace($env:LAN_HOTSPOT_SSID)) {
    $Ssid = $env:LAN_HOTSPOT_SSID
}
if ([string]::IsNullOrWhiteSpace($Password) -and -not [string]::IsNullOrWhiteSpace($env:LAN_HOTSPOT_PASS)) {
    $Password = $env:LAN_HOTSPOT_PASS
}
if ([string]::IsNullOrWhiteSpace($Ssid)) { $Ssid = "LAN-Extend-TV" }
if ($Password.Length -lt 8) { $Password = "12345678" }

# Prevent Windows Modern Standby & WLAN AutoConfig 60-second background scans from dropping SoftAP
$wlanHelperCode = @"
using System;
using System.Runtime.InteropServices;

namespace LanExtend {
    public static class WinRadio {
        [DllImport("kernel32.dll")]
        public static extern uint SetThreadExecutionState(uint esFlags);

        [DllImport("wlanapi.dll")]
        private static extern uint WlanOpenHandle(uint dwClientVersion, IntPtr pReserved, out uint pdwNegotiatedVersion, out IntPtr phClientHandle);

        [DllImport("wlanapi.dll")]
        private static extern uint WlanCloseHandle(IntPtr hClientHandle, IntPtr pReserved);

        [DllImport("wlanapi.dll")]
        private static extern uint WlanEnumInterfaces(IntPtr hClientHandle, IntPtr pReserved, out IntPtr ppInterfaceList);

        [DllImport("wlanapi.dll")]
        private static extern void WlanFreeMemory(IntPtr pMemory);

        [DllImport("wlanapi.dll")]
        private static extern uint WlanSetInterface(IntPtr hClientHandle, ref Guid pInterfaceGuid, uint opCode, uint dwDataSize, ref int pData, IntPtr pReserved);

        public static int SetBackgroundScan(bool enabled) {
            IntPtr hClient = IntPtr.Zero;
            IntPtr pList = IntPtr.Zero;
            int updated = 0;
            try {
                uint neg = 0;
                if (WlanOpenHandle(2, IntPtr.Zero, out neg, out hClient) != 0) return 0;
                if (WlanEnumInterfaces(hClient, IntPtr.Zero, out pList) != 0 || pList == IntPtr.Zero) return 0;
                int count = Marshal.ReadInt32(pList, 0);
                // WLAN_INTERFACE_INFO_LIST: 4 bytes dwNumberOfItems + 4 bytes dwIndex, then array of 532-byte WLAN_INTERFACE_INFO
                int val = enabled ? 1 : 0;
                for (int i = 0; i < count; i++) {
                    IntPtr itemPtr = IntPtr.Add(pList, 8 + i * 532);
                    byte[] gBytes = new byte[16];
                    Marshal.Copy(itemPtr, gBytes, 0, 16);
                    Guid g = new Guid(gBytes);
                    // OpCode 6 = wlan_intf_opcode_background_scan_enabled
                    if (WlanSetInterface(hClient, ref g, 6, 4, ref val, IntPtr.Zero) == 0) {
                        updated++;
                    }
                }
            } catch {
            } finally {
                if (pList != IntPtr.Zero) try { WlanFreeMemory(pList); } catch {}
                if (hClient != IntPtr.Zero) try { WlanCloseHandle(hClient, IntPtr.Zero); } catch {}
            }
            return updated;
        }
    }
}
"@

try {
    Add-Type -TypeDefinition $wlanHelperCode -ErrorAction SilentlyContinue | Out-Null
    [LanExtend.WinRadio]::SetThreadExecutionState(0x80000001) | Out-Null
    [LanExtend.WinRadio]::SetBackgroundScan($false) | Out-Null
} catch {}

function Emit-State {
    param([string]$Status, [string]$Ip = "", [string]$Err = "")
    $obj = [ordered]@{
        status   = $Status
        ssid     = $Ssid
        password = $Password
        ip       = $Ip
        error    = $Err
    }
    $json = $obj | ConvertTo-Json -Compress
    [Console]::Out.WriteLine("@HOTSPOT_STATE $json")
    [Console]::Out.Flush()
}

function Get-SoftApIp {
    try {
        $nics = [System.Net.NetworkInformation.NetworkInterface]::GetAllNetworkInterfaces()
        $fallbackIp = ""
        foreach ($nic in $nics) {
            if ($nic.OperationalStatus -ne [System.Net.NetworkInformation.OperationalStatus]::Up) { continue }
            $desc = ($nic.Description + "").ToLower()
            $name = ($nic.Name + "").ToLower()
            # Match ONLY Wi-Fi Direct / Hosted Network / SoftAP adapters (never match Ethernet/VPN/VMware "Local Area Connection"!)
            $isSoftAp = $desc -like "*wi-fi direct*" -or $desc -like "*hosted network*" -or $name -like "local area connection`**"
            if (-not $isSoftAp) { continue }
            foreach ($ua in $nic.GetIPProperties().UnicastAddresses) {
                if ($ua.Address.AddressFamily -eq [System.Net.Sockets.AddressFamily]::InterNetwork) {
                    $ipStr = $ua.Address.IPAddressToString
                    if ($ipStr.StartsWith("192.168.137.")) {
                        return $ipStr
                    }
                    if (-not $ipStr.StartsWith("169.254.") -and $ipStr -ne "127.0.0.1" -and -not $fallbackIp) {
                        $fallbackIp = $ipStr
                    }
                }
            }
        }
        return $fallbackIp
    } catch {}
    return ""
}

$pub = $null
$listener = $null

function Start-SoftApPublisher {
    if ($script:pub) {
        try { $script:pub.Stop() } catch {}
        $script:pub = $null
    }
    $p = New-Object Windows.Devices.WiFiDirect.WiFiDirectAdvertisementPublisher
    $p.Advertisement.IsAutonomousGroupOwnerEnabled = $true
    # Intensive discoverability keeps Windows SoftAP beacon active continuously
    $p.Advertisement.ListenStateDiscoverability = [Windows.Devices.WiFiDirect.WiFiDirectAdvertisementListenStateDiscoverability]::Intensive
    $p.Advertisement.LegacySettings.IsEnabled = $true
    $p.Advertisement.LegacySettings.Ssid = $Ssid

    $cred = New-Object Windows.Security.Credentials.PasswordCredential
    $cred.Password = $Password
    $p.Advertisement.LegacySettings.Passphrase = $cred

    $p.Start()
    $script:pub = $p

    for ($i = 0; $i -lt 50; $i++) {
        Start-Sleep -Milliseconds 200
        $st = [string]$p.Status
        if ($st -eq "Started") { return $true }
        if ($st -eq "Aborted") {
            try { $p.Stop() } catch {}
            $script:pub = $null
            return $false
        }
    }
    if ([string]$p.Status -ne "Started") {
        try { $p.Stop() } catch {}
        $script:pub = $null
        return $false
    }
    return $true
}

try {
    Add-Type -AssemblyName System.Runtime.WindowsRuntime
    $null = [Windows.Devices.WiFiDirect.WiFiDirectAdvertisementPublisher, Windows.Devices.WiFiDirect, ContentType=WindowsRuntime]
    $null = [Windows.Devices.WiFiDirect.WiFiDirectAdvertisementListenStateDiscoverability, Windows.Devices.WiFiDirect, ContentType=WindowsRuntime]
    $null = [Windows.Devices.WiFiDirect.WiFiDirectConnectionListener, Windows.Devices.WiFiDirect, ContentType=WindowsRuntime]
    $null = [Windows.Security.Credentials.PasswordCredential, Windows.Security.Credentials, ContentType=WindowsRuntime]

    # Holding a ConnectionListener keeps Windows Wi-Fi Direct group alive across idle periods
    try { $listener = New-Object Windows.Devices.WiFiDirect.WiFiDirectConnectionListener } catch {}

    Emit-State -Status "starting"
    $ok = Start-SoftApPublisher
    if (-not $ok) {
        Emit-State -Status "error" -Err "Wi-Fi Direct SoftAP aborted (make sure Wi-Fi radio is ON and WLAN AutoConfig service is running)"
        exit 1
    }

    # Non-blocking stdin reader so HotspotManager.stop() can trigger a clean exit and run finally{}!
    $stopTask = $null
    try {
        if ([Console]::IsInputRedirected) {
            $stopTask = [Console]::In.ReadLineAsync()
        }
    } catch {}

    $lastIp = ""
    $tick = 0
    while ($true) {
        if ($stopTask -and $stopTask.IsCompleted) {
            break
        }
        $st = [string]$script:pub.Status
        if ($st -eq "Aborted" -or $st -eq "Stopped") {
            Start-Sleep -Milliseconds 1500
            if ($stopTask -and $stopTask.IsCompleted) { break }
            $healed = Start-SoftApPublisher
            if (-not $healed) {
                Emit-State -Status "error" -Err "Wi-Fi Direct SoftAP interrupted ($st) and could not auto-restart"
                exit 1
            }
            $lastIp = ""
        }
        $ip = Get-SoftApIp
        if (-not $ip) { $ip = "192.168.137.1" }
        if ($ip -ne $lastIp) {
            $lastIp = $ip
            Emit-State -Status "running" -Ip $ip
        }
        $tick++
        if ($tick % 15 -eq 0) {
            try { [LanExtend.WinRadio]::SetBackgroundScan($false) | Out-Null } catch {}
        }
        if ($stopTask) {
            $null = $stopTask.Wait(2000)
        } else {
            Start-Sleep -Seconds 2
        }
    }
} catch {
    Emit-State -Status "error" -Err $_.Exception.Message
    exit 1
} finally {
    try { [LanExtend.WinRadio]::SetBackgroundScan($true) | Out-Null } catch {}
    try { [LanExtend.WinRadio]::SetThreadExecutionState(0x80000000) | Out-Null } catch {}
    if ($script:pub) {
        try { $script:pub.Stop() } catch {}
    }
}
