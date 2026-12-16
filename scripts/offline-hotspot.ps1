param(
    [string]$Ssid = "LAN-Extend-TV",
    [string]$Password = "12345678"
)

$ErrorActionPreference = "Stop"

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
    $safeSsid = $Ssid.Replace('\', '\\').Replace('"', '\"')
    $safePass = $Password.Replace('\', '\\').Replace('"', '\"')
    $safeIp   = $Ip.Replace('\', '\\').Replace('"', '\"')
    $safeErr  = $Err.Replace('\', '\\').Replace('"', '\"').Replace("`r", " ").Replace("`n", " ")
    $line = "@HOTSPOT_STATE {""status"":""$Status"",""ssid"":""$safeSsid"",""password"":""$safePass"",""ip"":""$safeIp"",""error"":""$safeErr""}"
    [Console]::Out.WriteLine($line)
    [Console]::Out.Flush()
}

function Get-SoftApIp {
    try {
        $nics = [System.Net.NetworkInformation.NetworkInterface]::GetAllNetworkInterfaces()
        foreach ($nic in $nics) {
            if ($nic.OperationalStatus -ne [System.Net.NetworkInformation.OperationalStatus]::Up) { continue }
            $n = ($nic.Name + " " + $nic.Description).ToLower()
            if ($n -like "*wi-fi direct*" -or $n -like "*local area connection*" -or $n -like "*hosted network*") {
                foreach ($ua in $nic.GetIPProperties().UnicastAddresses) {
                    if ($ua.Address.AddressFamily -eq [System.Net.Sockets.AddressFamily]::InterNetwork) {
                        $ipStr = $ua.Address.IPAddressToString
                        if (-not $ipStr.StartsWith("169.254.") -and $ipStr -ne "127.0.0.1") {
                            return $ipStr
                        }
                    }
                }
            }
        }
    } catch {}
    return ""
}

if ([string]::IsNullOrWhiteSpace($Ssid)) { $Ssid = "LAN-Extend-TV" }
if ($Password.Length -lt 8) { $Password = "12345678" }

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
        if ($st -eq "Aborted") { return $false }
    }
    return ([string]$p.Status -eq "Started")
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

    $lastIp = ""
    $tick = 0
    while ($true) {
        $st = [string]$script:pub.Status
        if ($st -eq "Aborted" -or $st -eq "Stopped") {
            Start-Sleep -Milliseconds 1500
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
        Start-Sleep -Seconds 2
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
