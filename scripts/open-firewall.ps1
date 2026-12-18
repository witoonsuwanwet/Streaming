# Run as Administrator to allow Android TVs on LAN to connect to LAN Extend TV
$ErrorActionPreference = "Stop"

$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $isAdmin) {
    Write-Host "Requesting Administrator privileges to configure Windows Firewall..."
    Start-Process powershell.exe -Verb RunAs -ArgumentList "-NoProfile -ExecutionPolicy Bypass -File `"$PSCommandPath`""
    exit
}

try {
    Write-Host "Adding Windows Firewall rules for LAN Extend TV..."

    $rules = @(
        @{ Name = "LAN Extend TV - Web (TCP 8090)";                      Protocol = "TCP"; Port = "8090"      },
        @{ Name = "LAN Extend TV - WebRTC (UDP 8189)";                   Protocol = "UDP"; Port = "8189"      },
        @{ Name = "LAN Extend TV - WebRTC (TCP 8189)";                   Protocol = "TCP"; Port = "8189"      },
        @{ Name = "LAN Extend TV - WebRTC Fallback (UDP 8189-8199)";     Protocol = "UDP"; Port = "8189-8199" },
        @{ Name = "LAN Extend TV - WebRTC Fallback (TCP 8189-8199)";     Protocol = "TCP"; Port = "8189-8199" },
        @{ Name = "LAN Extend TV - Hotspot DNS (UDP 53)";                Protocol = "UDP"; Port = "53"        },
        @{ Name = "LAN Extend TV - Hotspot Check (TCP 80)";              Protocol = "TCP"; Port = "80"        },
        @{ Name = "LAN Extend TV - Hotspot HTTPS (TCP 443)";             Protocol = "TCP"; Port = "443"       },
        @{ Name = "LAN Extend TV - mDNS (UDP 5353)";                     Protocol = "UDP"; Port = "5353"      }
    )

    foreach ($r in $rules) {
        Remove-NetFirewallRule -DisplayName $r.Name -ErrorAction SilentlyContinue
        New-NetFirewallRule -DisplayName $r.Name -Direction Inbound -Action Allow -Protocol $r.Protocol -LocalPort $r.Port -Profile Private,Domain,Public | Out-Null
        Write-Host "  [OK] $($r.Name)"
    }

    Write-Host ""
    Write-Host "Done! Android TVs on your local Wi-Fi LAN can now connect."
} catch {
    Write-Error $_
} finally {
    Pause
}
