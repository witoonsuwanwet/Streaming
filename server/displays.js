'use strict';

const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

const VDD_HELPER_PATH = path.resolve(__dirname, '..', 'bin', 'vdd-helper.exe');
let lastGoodDisplays = null;

function normalizeDisplayList(rawList) {
  const list = Array.isArray(rawList) ? rawList : rawList ? [rawList] : [];
  if (list.length === 0) return null;
  // Sort so primary is index 0, then left-to-right, top-to-bottom
  list.sort((a, b) => {
    if (a.primary !== b.primary) return a.primary ? -1 : 1;
    if (a.x !== b.x) return a.x - b.x;
    return a.y - b.y;
  });
  list.forEach((item, idx) => {
    item.index = idx;
    item.label = item.primary
      ? `จอหลัก (${item.width}x${item.height})`
      : `จอเสริม ${idx} (${item.width}x${item.height} @ ${item.x},${item.y})`;
  });
  lastGoodDisplays = list.map((d) => ({ ...d }));
  return list;
}

function defaultFallbackDisplays() {
  if (Array.isArray(lastGoodDisplays) && lastGoodDisplays.length > 0) {
    return lastGoodDisplays.map((d) => ({ ...d }));
  }
  return [
    {
      index: 0,
      deviceName: '\\\\.\\DISPLAY1',
      primary: true,
      x: 0,
      y: 0,
      width: 1920,
      height: 1080,
      label: 'จอหลัก (1920x1080)',
    },
  ];
}

/**
 * Enumerates all active Windows monitors (physical + virtual) with TRUE physical pixel bounds
 * using Per-Monitor DPI Awareness V2 so Windows 11 scaling (125%/150%) never shifts or crops capture/clicks.
 */
function listWindowsDisplays() {
  return new Promise((resolve) => {
    const runPsFallback = () => {
      const psScript = `
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public class DpiAwareHelper {
    [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr value);
    public static void Enable() { try { SetProcessDpiAwarenessContext(new IntPtr(-4)); } catch {} }
}
"@
[DpiAwareHelper]::Enable()
Add-Type -AssemblyName System.Windows.Forms
$i = 0
$result = New-Object System.Collections.Generic.List[object]
foreach ($s in [System.Windows.Forms.Screen]::AllScreens) {
  $result.Add([PSCustomObject]@{
    index = $i
    deviceName = $s.DeviceName
    primary = [bool]$s.Primary
    x = [int]$s.Bounds.X
    y = [int]$s.Bounds.Y
    width = [int]$s.Bounds.Width
    height = [int]$s.Bounds.Height
  })
  $i++
}
if ($result.Count -eq 0) { Write-Output "[]" } else { $result | ConvertTo-Json -Compress }
`;
      execFile(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', psScript],
        { timeout: 6000, windowsHide: true },
        (err, stdout) => {
          if (err || !stdout || !stdout.trim()) {
            return resolve(defaultFallbackDisplays());
          }
          try {
            const normalized = normalizeDisplayList(JSON.parse(stdout.trim()));
            resolve(normalized || defaultFallbackDisplays());
          } catch {
            resolve(defaultFallbackDisplays());
          }
        }
      );
    };

    // Fast native Go Win32 EnumDisplayMonitors (<15ms, zero PowerShell/csc.exe spike, R3-14)
    if (process.platform === 'win32' && fs.existsSync(VDD_HELPER_PATH)) {
      execFile(
        VDD_HELPER_PATH,
        ['list-displays'],
        { timeout: 2500, windowsHide: true, maxBuffer: 1024 * 1024 },
        (err, stdout) => {
          if (!err && stdout && stdout.trim()) {
            try {
              const normalized = normalizeDisplayList(JSON.parse(stdout.trim()));
              if (normalized) return resolve(normalized);
            } catch {}
          }
          runPsFallback();
        }
      );
      return;
    }
    runPsFallback();
  });
}

module.exports = {
  listWindowsDisplays,
};
