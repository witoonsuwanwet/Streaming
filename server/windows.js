'use strict';

const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

const VDD_HELPER_PATH = path.resolve(__dirname, '..', 'bin', 'vdd-helper.exe');

const IGNORED_CLASSES = new Set([
  'Progman',
  'WorkerW',
  'Shell_TrayWnd',
  'Shell_SecondaryTrayWnd',
  'TaskListThumbnailWnd',
  'NotifyIconOverflowWindow',
  'ApplicationManager_ImmersiveShellWindow',
  'EdgeUiInputTopWndClass',
  'ThumbnailDeviceHelperWnd',
  'CEF-OSC-WIDGET',
]);

const IGNORED_PROCESSES = new Set([
  'ffmpeg',
  'webrtc-engine',
  'audio-capture',
  'wgc-capture',
  'input-agent',
  'vdd-helper',
  'textinputhost',
  'shellexperiencehost',
  'startmenuexperiencehost',
  'searchhost',
  'lockapp',
  'shellhost',
  'nvidia share',
  'applicationframehost',
]);

const PS_ENUM_WINDOWS_SCRIPT = `
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -TypeDefinition @"
using System;
using System.Text;
using System.Collections.Generic;
using System.Runtime.InteropServices;

public class WinEnumHelper {
    public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

    [StructLayout(LayoutKind.Sequential)]
    public struct RECT {
        public int Left;
        public int Top;
        public int Right;
        public int Bottom;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct POINT {
        public int X;
        public int Y;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct WINDOWPLACEMENT {
        public int length;
        public int flags;
        public int showCmd;
        public POINT ptMinPosition;
        public POINT ptMaxPosition;
        public RECT rcNormalPosition;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    public struct MONITORINFO {
        public int cbSize;
        public RECT rcMonitor;
        public RECT rcWork;
        public uint dwFlags;
    }

    [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr value);
    [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);
    [DllImport("user32.dll")] public static extern bool EnumChildWindows(IntPtr hWndParent, EnumWindowsProc lpEnumFunc, IntPtr lParam);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr FindWindowExW(IntPtr hwndParent, IntPtr hwndChildAfter, string lpszClass, string lpszWindow);
    [DllImport("user32.dll")] public static extern IntPtr GetDesktopWindow();
    [DllImport("user32.dll")] public static extern IntPtr GetAncestor(IntPtr hwnd, uint gaFlags);
    [DllImport("user32.dll")] public static extern IntPtr MonitorFromWindow(IntPtr hwnd, uint dwFlags);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern bool GetMonitorInfoW(IntPtr hMonitor, ref MONITORINFO lpmi);
    [DllImport("user32.dll")] public static extern bool GetWindowBand(IntPtr hWnd, out uint pdwBand);
    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool GetWindowPlacement(IntPtr hWnd, ref WINDOWPLACEMENT lpwndpl);
    [DllImport("user32.dll")] public static extern IntPtr GetWindow(IntPtr hWnd, uint uCmd);
    [DllImport("user32.dll", EntryPoint = "GetWindowLongPtrW")] public static extern IntPtr GetWindowLongPtr64(IntPtr hWnd, int nIndex);
    [DllImport("user32.dll", EntryPoint = "GetWindowLongW")] public static extern int GetWindowLong32(IntPtr hWnd, int nIndex);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowTextLengthW(IntPtr hWnd);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowTextW(IntPtr hWnd, StringBuilder lpString, int nMaxCount);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassNameW(IntPtr hWnd, StringBuilder lpClassName, int nMaxCount);
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);
    [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);
    [DllImport("dwmapi.dll")] public static extern int DwmGetWindowAttribute(IntPtr hwnd, int dwAttribute, out int pvAttribute, int cbAttribute);
    [DllImport("dwmapi.dll")] public static extern int DwmGetWindowAttribute(IntPtr hwnd, int dwAttribute, out RECT pvAttribute, int cbAttribute);

    public const uint GW_OWNER = 4;
    public const uint GA_ROOT = 2;
    public const uint MONITOR_DEFAULTTONULL = 0;
    public const int GWL_EXSTYLE = -20;
    public const long WS_EX_TRANSPARENT = 0x00000020L;
    public const long WS_EX_TOOLWINDOW = 0x00000080L;
    public const long WS_EX_APPWINDOW = 0x00040000L;
    public const long WS_EX_NOACTIVATE = 0x08000000L;
    public const int DWMWA_EXTENDED_FRAME_BOUNDS = 9;
    public const int DWMWA_CLOAKED = 14;

    public static long GetExStyle(IntPtr hWnd) {
        if (IntPtr.Size == 8) return GetWindowLongPtr64(hWnd, GWL_EXSTYLE).ToInt64();
        return (long)GetWindowLong32(hWnd, GWL_EXSTYLE);
    }

    public static void EnableDpi() {
        try { SetProcessDpiAwarenessContext(new IntPtr(-4)); } catch {}
    }

    public static uint FindUwpChildPid(IntPtr hWnd, uint hostPid) {
        // 1. FindWindowExW works even when ApplicationFrameWindow is in Z-order band 8 (fullscreen UWP Media Player!),
        //    whereas EnumChildWindows(hWnd) returns 0 children on band 8 windows in Windows 11.
        IntPtr core = FindWindowExW(hWnd, IntPtr.Zero, "Windows.UI.Core.CoreWindow", null);
        if (core != IntPtr.Zero) {
            uint cp = 0;
            GetWindowThreadProcessId(core, out cp);
            if (cp != 0 && cp != hostPid) return cp;
        }
        IntPtr cur = IntPtr.Zero;
        int guard = 0;
        while ((cur = FindWindowExW(hWnd, cur, null, null)) != IntPtr.Zero && guard++ < 64) {
            uint cp = 0;
            GetWindowThreadProcessId(cur, out cp);
            if (cp != 0 && cp != hostPid) return cp;
        }
        uint found = 0;
        EnumChildWindows(hWnd, (ch, l) => {
            uint cp = 0;
            GetWindowThreadProcessId(ch, out cp);
            if (cp != 0 && cp != hostPid) {
                found = cp;
                return false;
            }
            return true;
        }, IntPtr.Zero);
        return found;
    }

    private class DetachedCoreInfo {
        public IntPtr Hwnd;
        public uint Pid;
        public uint Band;
        public string Title;
        public IntPtr Monitor;
    }

    private static string GetTitle(IntPtr hWnd) {
        int len = GetWindowTextLengthW(hWnd);
        if (len <= 0) return "";
        var sb = new StringBuilder(len + 1);
        GetWindowTextW(hWnd, sb, sb.Capacity);
        return sb.ToString().Trim();
    }

    private static List<DetachedCoreInfo> CollectDetachedCores() {
        var list = new List<DetachedCoreInfo>();
        IntPtr cur = IntPtr.Zero;
        int guard = 0;
        while ((cur = FindWindowExW(IntPtr.Zero, cur, "Windows.UI.Core.CoreWindow", null)) != IntPtr.Zero && guard++ < 128) {
            if (!IsWindowVisible(cur)) continue;
            uint band = 0;
            try { GetWindowBand(cur, out band); } catch {}
            uint pid = 0;
            GetWindowThreadProcessId(cur, out pid);
            if (pid == 0) continue;
            string title = GetTitle(cur);
            if (band != 8 && string.IsNullOrEmpty(title)) continue;
            var info = new DetachedCoreInfo();
            info.Hwnd = cur;
            info.Pid = pid;
            info.Band = band;
            info.Title = title;
            info.Monitor = MonitorFromWindow(cur, MONITOR_DEFAULTTONULL);
            list.Add(info);
        }
        return list;
    }

    private static uint FindDetachedCorePid(IntPtr hWnd, uint hostPid, uint band, string title, List<DetachedCoreInfo> detachedCores) {
        if (detachedCores == null || detachedCores.Count == 0) return 0;
        IntPtr mon = MonitorFromWindow(hWnd, MONITOR_DEFAULTTONULL);
        // 1. Exact title + same band + same monitor
        if (!string.IsNullOrEmpty(title)) {
            for (int i = 0; i < detachedCores.Count; i++) {
                var dc = detachedCores[i];
                if (dc.Pid != hostPid && dc.Band == band && dc.Title == title && (mon == IntPtr.Zero || dc.Monitor == mon)) {
                    return dc.Pid;
                }
            }
            // 2. Exact title + same band (any monitor)
            for (int i = 0; i < detachedCores.Count; i++) {
                var dc = detachedCores[i];
                if (dc.Pid != hostPid && dc.Band == band && dc.Title == title) {
                    return dc.Pid;
                }
            }
        }
        // 3. Fallback for band=8: unique detached CoreWindow on the same monitor
        if (band == 8 && mon != IntPtr.Zero) {
            uint matched = 0;
            int count = 0;
            for (int i = 0; i < detachedCores.Count; i++) {
                var dc = detachedCores[i];
                if (dc.Pid != hostPid && dc.Band == 8 && dc.Monitor == mon) {
                    matched = dc.Pid;
                    count++;
                }
            }
            if (count == 1) return matched;
        }
        return 0;
    }

    private static void InspectTopWindow(IntPtr hWnd, HashSet<long> seen, List<Dictionary<string, object>> results, List<DetachedCoreInfo> detachedCores) {
        if (hWnd == IntPtr.Zero) return;
        if (!seen.Add(hWnd.ToInt64())) return;
        if (!IsWindowVisible(hWnd)) return;

        var sbClass = new StringBuilder(256);
        GetClassNameW(hWnd, sbClass, sbClass.Capacity);
        string className = sbClass.ToString();

        bool minimized = IsIconic(hWnd);
        uint band = 0;
        try { GetWindowBand(hWnd, out band); } catch {}

        string title = GetTitle(hWnd);
        uint pid = 0;
        GetWindowThreadProcessId(hWnd, out pid);
        uint realPid = pid;
        bool isUwpFrame = (className == "ApplicationFrameWindow");
        bool isCoreWin = (className == "Windows.UI.Core.CoreWindow");
        if (isUwpFrame) {
            uint childPid = FindUwpChildPid(hWnd, pid);
            if (childPid != 0) {
                realPid = childPid;
            } else if (band == 8 || minimized) {
                // When a fullscreen UWP app (e.g. Media Player on Display 0) loses focus to another window
                // on the same monitor, Windows 11 moves it to band=8, sets DWMWA_CLOAKED=2, and detaches its
                // CoreWindow to top-level band=8. Match it back to recover the real app PID!
                uint detachedPid = FindDetachedCorePid(hWnd, pid, band, title, detachedCores);
                if (detachedPid != 0) realPid = detachedPid;
            }
        }

        int cloaked = 0;
        if (DwmGetWindowAttribute(hWnd, DWMWA_CLOAKED, out cloaked, Marshal.SizeOf(typeof(int))) == 0 && cloaked != 0) {
            // 1. Minimized UWP apps (shell-cloaked while minimized, still running with a valid child app PID)
            // 2. Background fullscreen UWP apps in band=8 (ZBID_IMMERSIVE_INACTIVEMOBODY):
            //    shell-cloaked (clk=2) with IsIconic=false when another window takes focus on the same monitor!
            //    (Suspended Desktop-band apps like Settings have band=1 and stay filtered out.)
            bool isActiveMinimizedUwp = isUwpFrame && minimized && realPid != pid;
            bool isBgFullscreenUwp = (band == 8) && ((isUwpFrame && realPid != pid) || (isCoreWin && !string.IsNullOrEmpty(title)));
            if (!isActiveMinimizedUwp && !isBgFullscreenUwp) return;
        }

        // Skip empty/suspended UWP ApplicationFrameHost or Explorer shell frames with no hosted app child process
        if (isUwpFrame && realPid == pid) return;

        RECT rc = new RECT();
        if (minimized) {
            WINDOWPLACEMENT wp = new WINDOWPLACEMENT();
            wp.length = Marshal.SizeOf(typeof(WINDOWPLACEMENT));
            if (GetWindowPlacement(hWnd, ref wp)) {
                rc = wp.rcNormalPosition;
            } else if (!GetWindowRect(hWnd, out rc)) {
                return;
            }
        } else {
            bool hasDwmRect = (DwmGetWindowAttribute(hWnd, DWMWA_EXTENDED_FRAME_BOUNDS, out rc, Marshal.SizeOf(typeof(RECT))) == 0)
                && (rc.Right - rc.Left) >= 80 && (rc.Bottom - rc.Top) >= 60;
            if (!hasDwmRect) {
                if (!GetWindowRect(hWnd, out rc)) return;
            }
        }
        int w = rc.Right - rc.Left;
        int h = rc.Bottom - rc.Top;
        if (!minimized && (w < 80 || h < 60)) return;

        bool isFullscreen = false;
        if (!minimized) {
            IntPtr hMon = MonitorFromWindow(hWnd, MONITOR_DEFAULTTONULL);
            if (hMon != IntPtr.Zero) {
                MONITORINFO mi = new MONITORINFO();
                mi.cbSize = Marshal.SizeOf(typeof(MONITORINFO));
                if (GetMonitorInfoW(hMon, ref mi)) {
                    int mw = mi.rcMonitor.Right - mi.rcMonitor.Left;
                    int mh = mi.rcMonitor.Bottom - mi.rcMonitor.Top;
                    if (mw >= 640 && mh >= 360 && w >= mw - 12 && h >= mh - 12) {
                        isFullscreen = true;
                    }
                }
            }
            if (band > 1 && (isUwpFrame || isCoreWin) && w >= 640 && h >= 360) {
                isFullscreen = true;
            }
        }

        long exStyle = GetExStyle(hWnd);
        bool isTool = (exStyle & WS_EX_TOOLWINDOW) != 0;
        bool isApp = (exStyle & WS_EX_APPWINDOW) != 0;
        bool isOverlay = ((exStyle & WS_EX_NOACTIVATE) != 0) || ((exStyle & WS_EX_TRANSPARENT) != 0);
        if (isTool && !isApp && !(isFullscreen && !isOverlay)) return;

        // Only skip owned popups whose owner is a visible top-level window (keep fullscreen video windows & media players)
        IntPtr owner = GetWindow(hWnd, GW_OWNER);
        if (owner != IntPtr.Zero && !isApp && !isFullscreen && IsWindowVisible(owner)) {
            RECT orc;
            if (GetWindowRect(owner, out orc) && (orc.Right - orc.Left) >= 80 && (orc.Bottom - orc.Top) >= 60) {
                return;
            }
        }

        if (string.IsNullOrEmpty(title) && isFullscreen && !isUwpFrame && owner != IntPtr.Zero) {
            title = GetTitle(owner);
        }
        if (string.IsNullOrEmpty(title) && (!isFullscreen || isUwpFrame)) return;

        var item = new Dictionary<string, object>();
        item["hwnd"] = "0x" + hWnd.ToInt64().ToString("X");
        item["hwndDec"] = hWnd.ToInt64();
        item["title"] = title;
        item["className"] = className;
        item["pid"] = (int)realPid;
        item["x"] = rc.Left;
        item["y"] = rc.Top;
        item["width"] = w;
        item["height"] = h;
        item["minimized"] = minimized;
        item["fullscreen"] = isFullscreen;
        item["band"] = (int)band;
        results.Add(item);
    }

    public static List<Dictionary<string, object>> ListAll() {
        EnableDpi();
        var results = new List<Dictionary<string, object>>();
        var seen = new HashSet<long>();
        var detachedCores = CollectDetachedCores();

        // 1. Standard desktop band (ZBID_DESKTOP) top-level windows
        EnumWindows((hWnd, lParam) => {
            InspectTopWindow(hWnd, seen, results, detachedCores);
            return true;
        }, IntPtr.Zero);

        // 2. Immersive Z-order band windows (e.g. band=8 fullscreen Windows 11 Media Player / Movies & TV!)
        //    Windows 11 EnumWindows() silently hides band>1 windows, while FindWindowExW enumerates top-level desktop children across all bands
        //    WITHOUT recursively walking thousands of nested child controls via EnumChildWindows(GetDesktopWindow()).
        IntPtr cur = IntPtr.Zero;
        int guard = 0;
        while ((cur = FindWindowExW(IntPtr.Zero, cur, "ApplicationFrameWindow", null)) != IntPtr.Zero && guard++ < 64) {
            InspectTopWindow(cur, seen, results, detachedCores);
        }
        cur = IntPtr.Zero;
        guard = 0;
        while ((cur = FindWindowExW(IntPtr.Zero, cur, "Windows.UI.Core.CoreWindow", null)) != IntPtr.Zero && guard++ < 64) {
            InspectTopWindow(cur, seen, results, detachedCores);
        }
        return results;
    }
}
"@

$procNames = @{}
Get-Process -ErrorAction SilentlyContinue | ForEach-Object { $procNames[[int]$_.Id] = $_.ProcessName }

$raw = [WinEnumHelper]::ListAll()
$out = New-Object System.Collections.Generic.List[object]
foreach ($w in $raw) {
    $pidVal = [int]$w["pid"]
    $pname = if ($procNames.ContainsKey($pidVal)) { $procNames[$pidVal] } else { "" }
    $out.Add([PSCustomObject]@{
        hwnd = $w["hwnd"]
        hwndDec = $w["hwndDec"]
        title = $w["title"]
        className = $w["className"]
        pid = $pidVal
        processName = $pname
        x = $w["x"]
        y = $w["y"]
        width = $w["width"]
        height = $w["height"]
        minimized = $w["minimized"]
        fullscreen = $w["fullscreen"]
        band = $w["band"]
    })
}
if ($out.Count -eq 0) {
    Write-Output "[]"
} else {
    $out | ConvertTo-Json -Compress
}
`;

function normalizeHwnd(hwnd) {
  if (!hwnd) return '';
  const s = String(hwnd).trim();
  try {
    if (/^0x[0-9a-f]+$/i.test(s)) {
      return '0x' + BigInt(s).toString(16).toUpperCase();
    }
    if (/^\d+$/.test(s)) {
      return '0x' + BigInt(s).toString(16).toUpperCase();
    }
  } catch {}
  return s.toUpperCase();
}

function findDisplayForRect(rect, displays = []) {
  if (!Array.isArray(displays) || displays.length === 0) {
    return {
      displayIndex: 0,
      displayInfo: { index: 0, x: 0, y: 0, width: 1920, height: 1080, primary: true },
    };
  }

  const rLeft = rect.x;
  const rTop = rect.y;
  const rRight = rect.x + Math.max(1, rect.width);
  const rBottom = rect.y + Math.max(1, rect.height);
  const cx = (rLeft + rRight) / 2;
  const cy = (rTop + rBottom) / 2;

  // 1. Prefer monitor with largest intersection area with the window
  let best = null;
  let bestArea = -1;
  for (const d of displays) {
    const ix1 = Math.max(rLeft, d.x);
    const iy1 = Math.max(rTop, d.y);
    const ix2 = Math.min(rRight, d.x + d.width);
    const iy2 = Math.min(rBottom, d.y + d.height);
    const area = Math.max(0, ix2 - ix1) * Math.max(0, iy2 - iy1);
    if (area > bestArea) {
      bestArea = area;
      best = d;
    }
  }
  if (best && bestArea > 0) {
    return { displayIndex: best.index, displayInfo: best };
  }

  // 2. Fallback: monitor containing center point
  const byCenter = displays.find(
    (d) => cx >= d.x && cx < d.x + d.width && cy >= d.y && cy < d.y + d.height
  );
  if (byCenter) {
    return { displayIndex: byCenter.index, displayInfo: byCenter };
  }

  return { displayIndex: displays[0].index || 0, displayInfo: displays[0] };
}

function formatWindowLabel(w) {
  const proc = w.processName ? `[${w.processName}] ` : '';
  const cleanTitle = (w.title || 'Untitled').replace(/\s+/g, ' ').trim();
  const shortTitle = cleanTitle.length > 56 ? cleanTitle.slice(0, 55) + '…' : cleanTitle;
  const suffix = w.minimized
    ? ' (ย่ออยู่)'
    : w.fullscreen
    ? ` (เต็มจอ ${w.width}×${w.height})`
    : ` (${w.width}×${w.height})`;
  return `${proc}${shortTitle}${suffix}`;
}

function processRawWindowList(parsed, displays = []) {
  const rawList = Array.isArray(parsed) ? parsed : parsed ? [parsed] : [];
  const filtered = [];
  const seenHwnd = new Set();
  const uwpFramePids = new Set();

  for (const item of rawList) {
    if (item && item.className === 'ApplicationFrameWindow' && Number(item.pid) > 0) {
      uwpFramePids.add(Number(item.pid));
    }
  }

  for (const item of rawList) {
    if (!item || !item.hwnd) continue;
    const hwnd = normalizeHwnd(item.hwnd);
    if (seenHwnd.has(hwnd)) continue;
    seenHwnd.add(hwnd);

    const cls = String(item.className || '');
    if (IGNORED_CLASSES.has(cls)) continue;

    const pname = String(item.processName || '');
    const pnameLow = pname.toLowerCase();
    if (IGNORED_PROCESSES.has(pnameLow)) continue;

    const pid = Number(item.pid) || 0;
    const fullscreen = Boolean(item.fullscreen);
    if (cls === 'Windows.UI.Core.CoreWindow') {
      if (uwpFramePids.has(pid) || pnameLow === 'explorer' || (!fullscreen && Number(item.width) < 320)) {
        continue;
      }
    }

    let title = String(item.title || '').trim();
    if (!title) {
      if (fullscreen && pname && pnameLow !== 'explorer') {
        title = `${pname} (เต็มจอ)`;
      } else {
        continue;
      }
    }

    const minimized = Boolean(item.minimized);
    const x = Number(item.x) || 0;
    const y = Number(item.y) || 0;
    const width = Math.max(0, Number(item.width) || 0);
    const height = Math.max(0, Number(item.height) || 0);

    const { displayIndex } = findDisplayForRect({ x, y, width, height }, displays);
    const entry = {
      hwnd,
      title,
      processName: pname,
      pid,
      className: cls,
      x,
      y,
      width,
      height,
      minimized,
      fullscreen,
      displayIndex,
    };
    entry.label = formatWindowLabel(entry);
    filtered.push(entry);
  }

  filtered.sort((a, b) => Number(a.minimized) - Number(b.minimized));
  return filtered;
}

/**
 * Enumerates visible top-level Windows application windows with true physical pixel bounds.
 * Uses native Go vdd-helper.exe (<25ms, eliminates 900ms PowerShell+csc.exe spike, R3-14) with PowerShell fallback.
 */
function listWindowsSafe(displays = []) {
  return new Promise((resolve) => {
    const runPsFallback = () => {
      const child = execFile(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', PS_ENUM_WINDOWS_SCRIPT],
        { timeout: 6000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 },
        (err, stdout) => {
          if (err) {
            if (err.killed && child && child.pid && process.platform === 'win32') {
              execFile('taskkill', ['/T', '/F', '/PID', String(child.pid)], { timeout: 2000, windowsHide: true }, () => {});
            }
            return resolve({ ok: false, windows: [], error: err.message });
          }
          if (!stdout || !stdout.trim()) {
            return resolve({ ok: false, windows: [], error: 'empty output' });
          }
          try {
            const filtered = processRawWindowList(JSON.parse(stdout.trim()), displays);
            resolve({ ok: true, windows: filtered, error: null });
          } catch (e) {
            resolve({ ok: false, windows: [], error: e.message });
          }
        }
      );
    };

    if (process.platform === 'win32' && fs.existsSync(VDD_HELPER_PATH)) {
      execFile(
        VDD_HELPER_PATH,
        ['list-windows'],
        { timeout: 3000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 },
        (err, stdout) => {
          if (!err && stdout && stdout.trim()) {
            try {
              const filtered = processRawWindowList(JSON.parse(stdout.trim()), displays);
              return resolve({ ok: true, windows: filtered, error: null });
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

async function listWindows(displays = []) {
  const res = await listWindowsSafe(displays);
  return res.windows;
}

/**
 * Restores a minimized window and raises it to the top of the Z-order so DXGI/GDI capture sees live frames.
 */
function restoreWindow(hwndHex) {
  return new Promise((resolve) => {
    const norm = normalizeHwnd(hwndHex);
    if (!norm || !/^0x[0-9A-F]+$/i.test(norm)) return resolve({ ok: false });
    const decVal = parseInt(norm, 16);
    if (!Number.isFinite(decVal) || decVal <= 0) return resolve({ ok: false });

    const ps = `
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public class WinRestoreHelper {
    [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
    [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);
    public const int SW_RESTORE = 9;
    public const uint SWP_NOMOVE = 0x0002;
    public const uint SWP_NOSIZE = 0x0001;
    public const uint SWP_NOACTIVATE = 0x0010;
    public const uint SWP_SHOWWINDOW = 0x0040;
}
"@
$h = [IntPtr]${decVal}
if (-not [WinRestoreHelper]::IsWindow($h)) { Write-Output "MISSING"; exit 0 }
if ([WinRestoreHelper]::IsIconic($h)) {
    [void][WinRestoreHelper]::ShowWindow($h, [WinRestoreHelper]::SW_RESTORE)
}
[void][WinRestoreHelper]::SetWindowPos($h, [IntPtr]::Zero, 0, 0, 0, 0, [WinRestoreHelper]::SWP_NOMOVE -bor [WinRestoreHelper]::SWP_NOSIZE -bor [WinRestoreHelper]::SWP_NOACTIVATE -bor [WinRestoreHelper]::SWP_SHOWWINDOW)
Write-Output "OK"
`;
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', ps],
      { timeout: 4000, windowsHide: true },
      (err, stdout) => {
        const out = (stdout || '').trim();
        resolve({ ok: !err && out === 'OK', missing: out === 'MISSING' });
      }
    );
  });
}

/**
 * Matches a configured window target ({ hwnd, title, processName }) against the live window list.
 */
function matchWindowTarget(windows, target) {
  if (!Array.isArray(windows) || !target) return null;
  const targetHwnd = normalizeHwnd(target.hwnd || target.windowHwnd || '');
  const targetTitle = String(target.title || target.windowTitle || '').trim();
  const targetProc = String(target.processName || target.windowProcess || '').trim().toLowerCase();

  if (targetHwnd) {
    const byHwnd = windows.find((w) => normalizeHwnd(w.hwnd) === targetHwnd);
    if (byHwnd) return byHwnd;
  }
  if (targetTitle) {
    const exact = windows.find(
      (w) => w.title === targetTitle && (!targetProc || w.processName.toLowerCase() === targetProc)
    );
    if (exact) return exact;

    const lowerTitle = targetTitle.toLowerCase();
    if (lowerTitle.length >= 4) {
      const partial = windows.find((w) => {
        const wt = String(w.title || '').toLowerCase();
        if (wt.length < 4) return false;
        return (!targetProc || w.processName.toLowerCase() === targetProc) &&
          (wt.includes(lowerTitle) || lowerTitle.includes(wt));
      });
      if (partial) return partial;
    }
  }
  // Only fall back to arbitrary window of same process if no specific title was configured
  if (!targetTitle && targetProc) {
    const byProc = windows.find((w) => w.processName.toLowerCase() === targetProc && !w.minimized);
    if (byProc) return byProc;
  }
  return null;
}

/**
 * Computes an FFmpeg-safe clamped capture region (even dimensions, inside host monitor bounds)
 * for a given window object and list of displays.
 */
function computeWindowCaptureRegion(winInfo, displays = []) {
  if (!winInfo) return null;
  const { displayIndex, displayInfo } = findDisplayForRect(winInfo, displays);

  const monLeft = Number(displayInfo.x) || 0;
  const monTop = Number(displayInfo.y) || 0;
  const monWidth = Math.max(64, Number(displayInfo.width) || 1920);
  const monHeight = Math.max(64, Number(displayInfo.height) || 1080);
  const monRight = monLeft + monWidth;
  const monBottom = monTop + monHeight;

  const wLeft = Number(winInfo.x) || 0;
  const wTop = Number(winInfo.y) || 0;
  const wRight = wLeft + Math.max(64, Number(winInfo.width) || 640);
  const wBottom = wTop + Math.max(64, Number(winInfo.height) || 480);

  let clampLeft = Math.max(monLeft, Math.min(monRight - 64, wLeft));
  let clampTop = Math.max(monTop, Math.min(monBottom - 64, wTop));
  let clampRight = Math.max(clampLeft + 64, Math.min(monRight, wRight));
  let clampBottom = Math.max(clampTop + 64, Math.min(monBottom, wBottom));

  // Round width and height down to even numbers for H.264 / ddagrab / scale stability
  let width = (clampRight - clampLeft) & ~1;
  let height = (clampBottom - clampTop) & ~1;
  if (width < 64) width = Math.min(monWidth & ~1, 64);
  if (height < 64) height = Math.min(monHeight & ~1, 64);

  const relX = Math.max(0, Math.min(monWidth - width, clampLeft - monLeft));
  const relY = Math.max(0, Math.min(monHeight - height, clampTop - monTop));
  const absX = monLeft + relX;
  const absY = monTop + relY;

  return {
    hwnd: normalizeHwnd(winInfo.hwnd),
    title: winInfo.title || '',
    processName: winInfo.processName || '',
    pid: Number(winInfo.pid) || 0,
    minimized: Boolean(winInfo.minimized),
    displayIndex,
    displayInfo,
    absX,
    absY,
    relX,
    relY,
    width,
    height,
  };
}

/**
 * Moves a window onto the specified Windows monitor (handling minimized/maximized states and
 * cross-monitor Per-Monitor DPI scaling), preserving its natural size/maximized state
 * just like dragging the window by hand to that monitor.
 *
 * maximize: 'preserve' (default) | true | false
 */
function moveWindowToDisplay(hwndHex, targetDisplay, { maximize = 'preserve' } = {}) {
  return new Promise((resolve) => {
    const norm = normalizeHwnd(hwndHex);
    if (!norm || !/^0x[0-9A-F]+$/i.test(norm) || !targetDisplay) {
      return resolve({ ok: false, error: 'invalid arguments' });
    }
    const decVal = parseInt(norm, 16);
    if (!Number.isFinite(decVal) || decVal <= 0) {
      return resolve({ ok: false, error: 'invalid hwnd' });
    }

    const tx = Math.round(Number(targetDisplay.x) || 0);
    const ty = Math.round(Number(targetDisplay.y) || 0);
    const tw = Math.max(320, Math.round(Number(targetDisplay.width) || 1920));
    const th = Math.max(240, Math.round(Number(targetDisplay.height) || 1080));
    const maxMode = maximize === true ? 'always' : maximize === false ? 'never' : 'preserve';
    const isPrimaryTarget = targetDisplay.primary ? 'true' : 'false';

    const ps = `
Add-Type -TypeDefinition @"
using System;
using System.Threading;
using System.Runtime.InteropServices;

public class WinMoveHelper {
    [StructLayout(LayoutKind.Sequential)]
    public struct RECT {
        public int Left;
        public int Top;
        public int Right;
        public int Bottom;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct POINT {
        public int X;
        public int Y;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    public struct MONITORINFO {
        public int cbSize;
        public RECT rcMonitor;
        public RECT rcWork;
        public uint dwFlags;
    }

    [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr value);
    [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool IsZoomed(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
    [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);
    [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);
    [DllImport("user32.dll")] public static extern IntPtr MonitorFromPoint(POINT pt, uint dwFlags);
    [DllImport("user32.dll")] public static extern IntPtr MonitorFromWindow(IntPtr hWnd, uint dwFlags);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern bool GetMonitorInfoW(IntPtr hMonitor, ref MONITORINFO lpmi);
    [DllImport("user32.dll")] public static extern bool GetWindowBand(IntPtr hWnd, out uint pdwBand);
    [DllImport("user32.dll")] public static extern bool PostMessageW(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam);
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);
    [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
    [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);
    [DllImport("user32.dll")] public static extern bool AllowSetForegroundWindow(int dwProcessId);
    [DllImport("user32.dll")] public static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, UIntPtr dwExtraInfo);
    [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern void SwitchToThisWindow(IntPtr hWnd, bool fAltTab);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassNameW(IntPtr hWnd, System.Text.StringBuilder lpClassName, int nMaxCount);
    [DllImport("dwmapi.dll")] public static extern int DwmGetWindowAttribute(IntPtr hwnd, int dwAttribute, out int pvAttribute, int cbAttribute);
    [DllImport("user32.dll", EntryPoint = "GetWindowLongPtrW")] public static extern IntPtr GetWindowLongPtr64(IntPtr hWnd, int nIndex);
    [DllImport("user32.dll", EntryPoint = "GetWindowLongW")] public static extern int GetWindowLong32(IntPtr hWnd, int nIndex);

    public const int SW_SHOW = 5;
    public const int SW_MINIMIZE = 6;
    public const int SW_RESTORE = 9;
    public const int SW_MAXIMIZE = 3;
    public const int GWL_STYLE = -16;
    public const int DWMWA_CLOAKED = 14;
    public const byte VK_ESCAPE = 0x1B;
    public const byte VK_F11 = 0x7A;
    public const uint KEYEVENTF_KEYUP = 0x0002;
    public const long WS_MAXIMIZEBOX = 0x00010000L;
    public const uint SWP_NOSIZE = 0x0001;
    public const uint SWP_NOMOVE = 0x0002;
    public const uint SWP_NOZORDER = 0x0004;
    public const uint SWP_NOACTIVATE = 0x0010;
    public const uint SWP_SHOWWINDOW = 0x0040;
    public const uint MONITOR_DEFAULTTONEAREST = 2;
    public const uint WM_SYSCOMMAND = 0x0112;
    public const int SC_RESTORE = 0xF120;

    public static long GetStyle(IntPtr hWnd) {
        if (IntPtr.Size == 8) return GetWindowLongPtr64(hWnd, GWL_STYLE).ToInt64();
        return (long)GetWindowLong32(hWnd, GWL_STYLE);
    }

    public static string GetClassNameStr(IntPtr hWnd) {
        var sb = new System.Text.StringBuilder(128);
        GetClassNameW(hWnd, sb, sb.Capacity);
        return sb.ToString();
    }

    public static void SendTapKey(byte vk) {
        keybd_event(vk, 0, 0, UIntPtr.Zero);
        Thread.Sleep(35);
        keybd_event(vk, 0, KEYEVENTF_KEYUP, UIntPtr.Zero);
    }

    public static bool WaitForDesktopBand(IntPtr h, int maxMs) {
        int waited = 0;
        while (waited < maxMs) {
            uint b = 0;
            try { GetWindowBand(h, out b); } catch {}
            if (b <= 1) return true;
            Thread.Sleep(50);
            waited += 50;
        }
        uint finalBand = 0;
        try { GetWindowBand(h, out finalBand); } catch {}
        return finalBand <= 1;
    }

    // Windows 11 UWP apps in Immersive Fullscreen (band=8, e.g. Media Player / Movies & TV)
    // stay bound inside twinui.pcshell to their original monitor if moved with SetWindowPos directly:
    // the moment any other window takes focus, Windows teleports them back to Display 0 and cloaks (clk=2).
    // Exiting immersive fullscreen (band 8 -> 1) BEFORE moving lets Windows genuinely re-bind the target monitor.
    public static bool ExitUwpFullscreen(IntPtr h) {
        ForceForeground(h);
        Thread.Sleep(180);
        SendTapKey(VK_F11);
        if (WaitForDesktopBand(h, 550)) return true;

        ForceForeground(h);
        Thread.Sleep(120);
        SendTapKey(VK_ESCAPE);
        return WaitForDesktopBand(h, 550);
    }

    public static bool IsCenterOnMonitor(IntPtr h, int tx, int ty, int tw, int th) {
        RECT r;
        if (!GetWindowRect(h, out r)) return false;
        int cx = (r.Left + r.Right) / 2;
        int cy = (r.Top + r.Bottom) / 2;
        return cx >= tx && cx < tx + tw && cy >= ty && cy < ty + th;
    }

    // Bypass Windows background foreground lock so shell-cloaked (DWMWA_CLOAKED=2) band=8 UWP apps
    // genuinely uncloak and re-attach their CoreWindow before moving onto the TV display.
    public static void ForceForeground(IntPtr h) {
        IntPtr fg = GetForegroundWindow();
        uint curTid = GetCurrentThreadId();
        uint tmp = 0;
        uint fgTid = fg != IntPtr.Zero ? GetWindowThreadProcessId(fg, out tmp) : 0;
        uint targetTid = GetWindowThreadProcessId(h, out tmp);

        AllowSetForegroundWindow(-1);

        bool attachedFg = fgTid != 0 && fgTid != curTid && AttachThreadInput(curTid, fgTid, true);
        bool attachedTarget = targetTid != 0 && targetTid != curTid && targetTid != fgTid && AttachThreadInput(curTid, targetTid, true);
        try {
            BringWindowToTop(h);
            ShowWindow(h, SW_SHOW);
            SetForegroundWindow(h);
            SwitchToThisWindow(h, true);
        } finally {
            if (attachedTarget) AttachThreadInput(curTid, targetTid, false);
            if (attachedFg) AttachThreadInput(curTid, fgTid, false);
        }
    }

    public static string MoveToDisplay(IntPtr h, int tx, int ty, int tw, int th, string maxMode, bool isPrimaryTarget) {
        try { SetProcessDpiAwarenessContext(new IntPtr(-4)); } catch {}
        if (!IsWindow(h)) return "MISSING";

        // Resolve true monitor work area (excludes taskbar)
        int wx = tx, wy = ty, ww = tw, wh = th;
        POINT pt = new POINT { X = tx + tw / 2, Y = ty + th / 2 };
        IntPtr hMon = MonitorFromPoint(pt, MONITOR_DEFAULTTONEAREST);
        if (hMon != IntPtr.Zero) {
            MONITORINFO mi = new MONITORINFO();
            mi.cbSize = Marshal.SizeOf(typeof(MONITORINFO));
            if (GetMonitorInfoW(hMon, ref mi)) {
                int mw = mi.rcWork.Right - mi.rcWork.Left;
                int mh = mi.rcWork.Bottom - mi.rcWork.Top;
                if (mw >= 320 && mh >= 240) {
                    wx = mi.rcWork.Left;
                    wy = mi.rcWork.Top;
                    ww = mw;
                    wh = mh;
                }
            }
        }

        bool wasIconic = IsIconic(h);
        bool wasZoomed = IsZoomed(h);
        string clsName = GetClassNameStr(h);
        bool isUwpApp = (clsName == "ApplicationFrameWindow" || clsName == "Windows.UI.Core.CoreWindow");

        RECT cur;
        GetWindowRect(h, out cur);
        int curW = Math.Max(200, cur.Right - cur.Left);
        int curH = Math.Max(150, cur.Bottom - cur.Top);
        int curCx = (cur.Left + cur.Right) / 2;
        int curCy = (cur.Top + cur.Bottom) / 2;
        bool alreadyOnTarget = !wasIconic && curCx >= tx && curCx < tx + tw && curCy >= ty && curCy < ty + th;

        long style = GetStyle(h);
        bool canMaximize = (style & WS_MAXIMIZEBOX) != 0;

        uint band = 0;
        try { GetWindowBand(h, out band); } catch {}
        bool isFullscreenBand = band > 1;
        int wasCloaked = 0;
        DwmGetWindowAttribute(h, DWMWA_CLOAKED, out wasCloaked, Marshal.SizeOf(typeof(int)));
        IntPtr prevFg = GetForegroundWindow();

        bool srcFullscreen = isFullscreenBand;
        if (!srcFullscreen && !wasIconic && !wasZoomed) {
            IntPtr srcMon = MonitorFromWindow(h, MONITOR_DEFAULTTONEAREST);
            if (srcMon != IntPtr.Zero) {
                MONITORINFO smi = new MONITORINFO();
                smi.cbSize = Marshal.SizeOf(typeof(MONITORINFO));
                if (GetMonitorInfoW(srcMon, ref smi)) {
                    int smw = smi.rcMonitor.Right - smi.rcMonitor.Left;
                    int smh = smi.rcMonitor.Bottom - smi.rcMonitor.Top;
                    if (smw >= 640 && smh >= 360 && curW >= smw - 8 && curH >= smh - 8) {
                        srcFullscreen = true;
                    }
                }
            }
        }

        // Special safe path for Windows 11 UWP Immersive Fullscreen (band=8, e.g. Media Player / Movies & TV):
        // Exit band=8 -> move in band=1 so Windows Shell truly binds the window to the target monitor ->
        // optionally re-enter fullscreen ON the target monitor and verify it survives focus return without cloaking!
        if (isUwpApp && isFullscreenBand) {
            bool needCrossMonitorRebind = !alreadyOnTarget || wasCloaked != 0;
            if (!needCrossMonitorRebind) {
                uint raiseFlags = SWP_NOMOVE | SWP_NOSIZE | SWP_SHOWWINDOW | (isPrimaryTarget ? 0u : SWP_NOACTIVATE) | SWP_NOZORDER;
                SetWindowPos(h, IntPtr.Zero, 0, 0, 0, 0, raiseFlags);
                return "OK";
            }

            if (wasIconic) {
                ShowWindow(h, SW_RESTORE);
                Thread.Sleep(150);
            }

            bool exitedToDesktopBand = ExitUwpFullscreen(h);
            if (exitedToDesktopBand) {
                if (IsZoomed(h)) {
                    ShowWindow(h, SW_RESTORE);
                    Thread.Sleep(100);
                }
                int normW = Math.Min(1280, Math.Max(320, ww - 160));
                int normH = Math.Min(720, Math.Max(240, wh - 120));
                int normX = wx + Math.Max(0, (ww - normW) / 2);
                int normY = wy + Math.Max(0, (wh - normH) / 2);

                // Move twice in band=1 so Per-Monitor DPI scaling (e.g. 125% -> 100% or 100% -> 125%) and Shell monitor binding settle
                SetWindowPos(h, IntPtr.Zero, normX, normY, normW, normH, SWP_SHOWWINDOW);
                Thread.Sleep(140);
                SetWindowPos(h, IntPtr.Zero, normX, normY, normW, normH, SWP_SHOWWINDOW);
                Thread.Sleep(180);

                if (!isPrimaryTarget && maxMode == "preserve") {
                    // Re-enter UWP fullscreen ON the target TV monitor so twinui.pcshell binds fullscreen to THIS TV!
                    ForceForeground(h);
                    Thread.Sleep(150);
                    SendTapKey(VK_F11);
                    Thread.Sleep(450);

                    // Restore caller's foreground window (Admin UI on Display 0) and verify UWP stayed uncloaked on target TV
                    if (prevFg != IntPtr.Zero && prevFg != h && IsWindow(prevFg)) {
                        ForceForeground(prevFg);
                        Thread.Sleep(320);
                    }

                    int postCloak = 0;
                    DwmGetWindowAttribute(h, DWMWA_CLOAKED, out postCloak, Marshal.SizeOf(typeof(int)));
                    bool stillOnTarget = IsCenterOnMonitor(h, tx, ty, tw, th);

                    if (postCloak != 0 || !stillOnTarget) {
                        // Self-heal: if Windows 11 still cloaked or snapped band=8 UWP off the TV on focus loss,
                        // keep it in band=1 Maximized on the TV monitor (100% immune to cloaking & teleporting!).
                        ExitUwpFullscreen(h);
                        if (IsZoomed(h)) {
                            ShowWindow(h, SW_RESTORE);
                            Thread.Sleep(80);
                        }
                        SetWindowPos(h, IntPtr.Zero, normX, normY, normW, normH, SWP_SHOWWINDOW | SWP_NOACTIVATE);
                        Thread.Sleep(60);
                        SetWindowPos(h, IntPtr.Zero, normX, normY, normW, normH, SWP_SHOWWINDOW | SWP_NOACTIVATE);
                        Thread.Sleep(60);
                        ShowWindow(h, SW_MAXIMIZE);
                        SetWindowPos(h, IntPtr.Zero, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_SHOWWINDOW | SWP_NOACTIVATE);
                        if (prevFg != IntPtr.Zero && prevFg != h && IsWindow(prevFg)) {
                            Thread.Sleep(60);
                            ForceForeground(prevFg);
                        }
                    }
                } else {
                    // Pulled back to Primary or non-fullscreen mode: stay safely in band=1
                    if (!isPrimaryTarget && canMaximize) {
                        ShowWindow(h, SW_MAXIMIZE);
                    }
                    SetWindowPos(h, IntPtr.Zero, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_SHOWWINDOW | (isPrimaryTarget ? 0u : SWP_NOACTIVATE));
                }
                return "OK";
            }
        }

        if (alreadyOnTarget) {
            if (wasCloaked != 0) {
                ForceForeground(h);
                Thread.Sleep(200);
                RECT afterUncloak;
                GetWindowRect(h, out afterUncloak);
                int ucx = (afterUncloak.Left + afterUncloak.Right) / 2;
                int ucy = (afterUncloak.Top + afterUncloak.Bottom) / 2;
                if (ucx < tx || ucx >= tx + tw || ucy < ty || ucy >= ty + th) {
                    uint fixFlags = SWP_SHOWWINDOW | (isFullscreenBand ? SWP_NOZORDER : 0u);
                    SetWindowPos(h, IntPtr.Zero, tx, ty, tw, th, fixFlags);
                    Thread.Sleep(60);
                    SetWindowPos(h, IntPtr.Zero, tx, ty, tw, th, fixFlags);
                }
            }
            // Already on the target monitor: just raise it to top without stealing focus on non-primary displays
            uint raiseFlags = SWP_NOMOVE | SWP_NOSIZE | SWP_SHOWWINDOW | (isPrimaryTarget ? 0u : SWP_NOACTIVATE) | (isFullscreenBand ? SWP_NOZORDER : 0u);
            SetWindowPos(h, IntPtr.Zero, 0, 0, 0, 0, raiseFlags);
            return "OK";
        }

        // If the window is a shell-cloaked UWP app (e.g. fullscreen Media Player behind Opera on Display 0),
        // uncloak it FIRST so Windows re-attaches its CoreWindow before moving it onto the TV display!
        if (wasCloaked != 0 && !wasIconic) {
            ForceForeground(h);
            Thread.Sleep(200);
        }

        if (wasIconic) {
            ShowWindow(h, SW_RESTORE);
            Thread.Sleep(150);
        }

        // Re-check IsZoomed AFTER un-minimizing (restoring a minimized-maximized window makes it zoomed again!)
        bool isNowZoomed = IsZoomed(h);
        bool shouldMaximize = (maxMode == "always") || (maxMode == "preserve" && (wasZoomed || isNowZoomed));
        if (isNowZoomed) {
            ShowWindow(h, SW_RESTORE);
            Thread.Sleep(80);
        }

        GetWindowRect(h, out cur);
        curW = Math.Max(200, cur.Right - cur.Left);
        curH = Math.Max(150, cur.Bottom - cur.Top);

        // Preserve natural window dimensions (only clamp if larger than target monitor work area)
        int fitW = Math.Min(curW, Math.Max(200, ww - 32));
        int fitH = Math.Min(curH, Math.Max(150, wh - 32));
        int posX = wx + Math.Max(0, (ww - fitW) / 2);
        int posY = wy + Math.Max(0, (wh - fitH) / 2);

        // Use SWP_NOZORDER for band>1 fullscreen UWP windows so Windows does not reject cross-band Z-order changes.
        // Keep fullscreen bounds when sending to a TV/secondary display, but fit inside work area when pulling back to Primary.
        uint moveFlags = SWP_SHOWWINDOW | SWP_NOACTIVATE | (srcFullscreen ? SWP_NOZORDER : 0u);
        bool keepFullscreenBounds = srcFullscreen && maxMode == "preserve" && !isPrimaryTarget;
        int moveX = keepFullscreenBounds ? tx : posX;
        int moveY = keepFullscreenBounds ? ty : posY;
        int moveW = keepFullscreenBounds ? tw : fitW;
        int moveH = keepFullscreenBounds ? th : fitH;

        // Move twice so Windows Per-Monitor DPI scaling settles cleanly on the target display
        SetWindowPos(h, IntPtr.Zero, moveX, moveY, moveW, moveH, moveFlags);
        Thread.Sleep(50);
        SetWindowPos(h, IntPtr.Zero, moveX, moveY, moveW, moveH, moveFlags);

        // If a fullscreen or shell-cloaked UWP/DirectX window stayed cloaked or resisted moving,
        // uncloak it via ForceForeground so Windows re-attaches its CoreWindow, then ensure it lands on target!
        if (srcFullscreen || wasCloaked != 0) {
            RECT after;
            GetWindowRect(h, out after);
            int acx = (after.Left + after.Right) / 2;
            int acy = (after.Top + after.Bottom) / 2;
            bool landed = acx >= tx && acx < tx + tw && acy >= ty && acy < ty + th;
            int nowCloaked = 0;
            DwmGetWindowAttribute(h, DWMWA_CLOAKED, out nowCloaked, Marshal.SizeOf(typeof(int)));

            if (nowCloaked != 0 || !landed) {
                ForceForeground(h);
                Thread.Sleep(200);
                GetWindowRect(h, out after);
                acx = (after.Left + after.Right) / 2;
                acy = (after.Top + after.Bottom) / 2;
                landed = acx >= tx && acx < tx + tw && acy >= ty && acy < ty + th;
                if (!landed) {
                    SetWindowPos(h, IntPtr.Zero, moveX, moveY, moveW, moveH, SWP_SHOWWINDOW | SWP_NOZORDER);
                    Thread.Sleep(60);
                    SetWindowPos(h, IntPtr.Zero, moveX, moveY, moveW, moveH, SWP_SHOWWINDOW | SWP_NOZORDER);
                    GetWindowRect(h, out after);
                    acx = (after.Left + after.Right) / 2;
                    acy = (after.Top + after.Bottom) / 2;
                    landed = acx >= tx && acx < tx + tw && acy >= ty && acy < ty + th;
                }
                if (!landed) {
                    PostMessageW(h, WM_SYSCOMMAND, new IntPtr(SC_RESTORE), IntPtr.Zero);
                    ShowWindow(h, SW_RESTORE);
                    Thread.Sleep(150);
                    SetWindowPos(h, IntPtr.Zero, posX, posY, fitW, fitH, SWP_SHOWWINDOW | SWP_NOACTIVATE | SWP_NOZORDER);
                    Thread.Sleep(50);
                    SetWindowPos(h, IntPtr.Zero, posX, posY, fitW, fitH, SWP_SHOWWINDOW | SWP_NOACTIVATE | SWP_NOZORDER);
                }
            }
            if (wasCloaked != 0 && !isPrimaryTarget && prevFg != IntPtr.Zero && prevFg != h) {
                Thread.Sleep(60);
                SetForegroundWindow(prevFg);
            }
        }

        if (shouldMaximize && canMaximize) {
            Thread.Sleep(30);
            ShowWindow(h, SW_MAXIMIZE);
        }

        if (!isFullscreenBand) {
            SetWindowPos(h, IntPtr.Zero, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_SHOWWINDOW | (isPrimaryTarget ? 0u : SWP_NOACTIVATE));
        }
        return "OK";
    }
}
"@
[WinMoveHelper]::MoveToDisplay([IntPtr]${decVal}, ${tx}, ${ty}, ${tw}, ${th}, "${maxMode}", $${isPrimaryTarget})
`;
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', ps],
      { timeout: 12000, windowsHide: true },
      (err, stdout) => {
        const lines = (stdout || '').trim().split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
        const out = lines.length > 0 ? lines[lines.length - 1] : '';
        resolve({
          ok: !err && out === 'OK',
          missing: out === 'MISSING',
          error: err ? err.message : (out !== 'OK' ? out : null),
        });
      }
    );
  });
}

module.exports = {
  normalizeHwnd,
  listWindows,
  listWindowsSafe,
  restoreWindow,
  moveWindowToDisplay,
  matchWindowTarget,
  computeWindowCaptureRegion,
  findDisplayForRect,
};
