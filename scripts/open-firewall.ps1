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
        # Restrict LAN rules to Private & Domain profiles + LocalSubnet (never expose ports on Public Wi-Fi, R3-07)
        New-NetFirewallRule -DisplayName $r.Name -Direction Inbound -Action Allow -Protocol $r.Protocol -LocalPort $r.Port -Profile Private,Domain -RemoteAddress LocalSubnet | Out-Null
        Write-Host "  [OK] $($r.Name) (Private,Domain / LocalSubnet)"
    }

    # Narrowly scoped rules ONLY for Windows PC SoftAP subnet (192.168.137.0/24) which Windows may classify as Public
    $softApRules = @(
        @{ Name = "LAN Extend TV - SoftAP Web (TCP 8090)";             Protocol = "TCP"; Port = "8090"      },
        @{ Name = "LAN Extend TV - SoftAP WebRTC (UDP 8189-8199)";     Protocol = "UDP"; Port = "8189-8199" },
        @{ Name = "LAN Extend TV - SoftAP WebRTC (TCP 8189-8199)";     Protocol = "TCP"; Port = "8189-8199" },
        @{ Name = "LAN Extend TV - SoftAP DNS (UDP 53)";               Protocol = "UDP"; Port = "53"        },
        @{ Name = "LAN Extend TV - SoftAP Check (TCP 80)";             Protocol = "TCP"; Port = "80"        },
        @{ Name = "LAN Extend TV - SoftAP HTTPS (TCP 443)";            Protocol = "TCP"; Port = "443"       },
        @{ Name = "LAN Extend TV - SoftAP mDNS (UDP 5353)";            Protocol = "UDP"; Port = "5353"      }
    )
    foreach ($r in $softApRules) {
        Remove-NetFirewallRule -DisplayName $r.Name -ErrorAction SilentlyContinue
        New-NetFirewallRule -DisplayName $r.Name -Direction Inbound -Action Allow -Protocol $r.Protocol -LocalPort $r.Port -Profile Any -RemoteAddress 192.168.137.0/24 | Out-Null
        Write-Host "  [OK] $($r.Name) (192.168.137.0/24)"
    }

    Write-Host ""
    Write-Host "Done! Devices on Private LAN or PC SoftAP (192.168.137.0/24) can connect safely."
    Write-Host "Note: If using a Phone Mobile Hotspot, ensure its Windows network profile is set to 'Private'."
} catch {
    Write-Error $_
} finally {
    Pause
}
