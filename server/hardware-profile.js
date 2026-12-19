'use strict';

const os = require('os');
const { execFile } = require('child_process');

/**
 * Inspects host GPU(s) and CPU cores so the system automatically adapts default resolution,
 * FPS, and bitrate across different machines (NVIDIA RTX, AMD RX, Intel Arc, Intel UHD, or CPU-only).
 */
function detectGpus() {
  return new Promise((resolve) => {
    const ps = `
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$gpus = New-Object System.Collections.Generic.List[object]
try {
  Get-CimInstance Win32_VideoController -ErrorAction Stop | Where-Object { $_.Status -eq 'OK' -and $_.Name } | ForEach-Object {
    $gpus.Add([PSCustomObject]@{ name = $_.Name; driver = $_.DriverVersion })
  }
} catch {}
if ($gpus.Count -eq 0) {
  Get-ItemProperty -Path "HKLM:\\SYSTEM\\CurrentControlSet\\Control\\Class\\{4d36e968-e325-11ce-bfc1-08002be10318}\\0*" -ErrorAction SilentlyContinue | ForEach-Object {
    if ($_.DriverDesc) {
      $gpus.Add([PSCustomObject]@{ name = $_.DriverDesc; driver = $_.DriverVersion })
    }
  }
}
if ($gpus.Count -eq 0) { Write-Output "[]" } else { $gpus | ConvertTo-Json -Compress }
`;
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { timeout: 5000, windowsHide: true }, (err, stdout) => {
      if (err || !stdout || !stdout.trim()) return resolve([]);
      try {
        const parsed = JSON.parse(stdout.trim());
        const list = Array.isArray(parsed) ? parsed : parsed ? [parsed] : [];
        // Filter out virtual / software display adapters
        const real = list.filter((g) => {
          const n = (g.name || '').toLowerCase();
          return (
            n &&
            !n.includes('spacedesk') &&
            !n.includes('virtual display') &&
            !n.includes('mttvdd') &&
            !n.includes('iddsample') &&
            !n.includes('microsoft basic') &&
            !n.includes('parsec') &&
            !n.includes('vmware') &&
            !n.includes('citrix') &&
            !n.includes('remote desktop') &&
            !n.includes('amyuni')
          );
        });
        resolve(real);
      } catch {
        resolve([]);
      }
    });
  });
}

function classifyHardware(gpus = [], availableEncoders = []) {
  const safeGpus = Array.isArray(gpus) ? gpus : [];
  const safeEncs = Array.isArray(availableEncoders) ? availableEncoders : [];
  const names = safeGpus.map((g) => g.name || '');
  const joined = names.join(' | ').toLowerCase();
  const encIds = safeEncs.map((e) => e.id);
  const cpuCores = os.cpus().length;

  let tier = 'eco';
  let tierLabel = 'Eco (CPU Software)';
  let primaryGpu = names[0] || `CPU (${cpuCores} threads)`;
  let recommendedEncoder = encIds[0] || 'libx264';
  let maxRes = '1920x1080';
  let maxConcurrent4k = 0;

  if (encIds.includes('h264_nvenc')) {
    recommendedEncoder = 'h264_nvenc';
    const nvName = names.find((n) => /nvidia|geforce|rtx|gtx|quadro/i.test(n)) || primaryGpu;
    primaryGpu = nvName;
    if (/rtx\s*(20|30|40|50|[2-6]000)|quadro\s*rtx|a[2456]000|l40/i.test(nvName)) {
      tier = 'ultra';
      tierLabel = 'Ultra (NVIDIA RTX NVENC)';
      maxRes = '3840x2160';
      maxConcurrent4k = 3;
    } else {
      tier = 'high';
      tierLabel = 'High (NVIDIA NVENC)';
      maxRes = '2560x1440';
      maxConcurrent4k = 1;
    }
  } else if (encIds.includes('h264_qsv')) {
    recommendedEncoder = 'h264_qsv';
    const intelName = names.find((n) => /intel/i.test(n)) || primaryGpu;
    primaryGpu = intelName;
    if (/arc/i.test(intelName)) {
      tier = 'ultra';
      tierLabel = 'Ultra (Intel Arc QSV Dual-Engine)';
      maxRes = '3840x2160';
      maxConcurrent4k = 3;
    } else if (/iris|uhd\s*770|graphics\s*1[34]/i.test(intelName)) {
      tier = 'high';
      tierLabel = 'High (Intel Quick Sync)';
      maxRes = '2560x1440';
      maxConcurrent4k = 1;
    } else {
      tier = 'standard';
      tierLabel = 'Standard (Intel UHD Quick Sync)';
      maxRes = '2560x1440';
      maxConcurrent4k = 1;
    }
  } else if (encIds.includes('h264_amf')) {
    recommendedEncoder = 'h264_amf';
    const amdName = names.find((n) => /amd|radeon/i.test(n)) || primaryGpu;
    primaryGpu = amdName;
    if (/rx\s*(6[789]|7\d|9\d)/i.test(amdName)) {
      tier = 'ultra';
      tierLabel = 'Ultra (AMD Radeon AMF)';
      maxRes = '3840x2160';
      maxConcurrent4k = 2;
    } else if (/rx\s*(5|6)|780m|880m|890m/i.test(amdName)) {
      tier = 'high';
      tierLabel = 'High (AMD Radeon AMF)';
      maxRes = '2560x1440';
      maxConcurrent4k = 1;
    } else {
      tier = 'standard';
      tierLabel = 'Standard (AMD iGPU AMF)';
      maxRes = '1920x1080';
      maxConcurrent4k = 0;
    }
  } else if (cpuCores >= 12) {
    tier = 'standard';
    tierLabel = `Standard (CPU ${cpuCores} Threads)`;
    maxRes = '1920x1080';
  }

  return {
    tier,
    tierLabel,
    primaryGpu,
    gpus: names,
    cpuCores,
    recommendedEncoder,
    maxRes,
    maxConcurrent4k,
    joined,
  };
}

/**
 * Computes optimal auto-adaptive video parameters (width, height, fps, bitrateKbps)
 * given the host hardware tier, network type ('ethernet' | 'wifi' | 'hotspot' | 'event'),
 * native display size, and number of currently active viewing streams.
 *
 * Designed for Capped-CQ VBR encoding: static slides naturally drop to ~150-400 kbps
 * while keeping crisp 1080p text, and motion caps strictly under bitrateKbps so
 * 3-4 simultaneous Extend TVs never saturate crowded event Wi-Fi/Hotspot airspace.
 */
function computeAutoStreamProfile({ hardware, networkType = 'wifi', nativeWidth = 1920, nativeHeight = 1080, activeViewers = 1, videoCodec = 'h264' }) {
  const n = Math.max(1, activeViewers);
  const tier = hardware ? hardware.tier : 'standard';
  const nw = Math.max(64, Number(nativeWidth) || 1920);
  const nh = Math.max(64, Number(nativeHeight) || 1080);
  const isHevc = videoCodec === 'hevc' || videoCodec === 'h265';

  // Proportionally scale down to fit within maxW x maxH (or swapped for portrait displays) without upscaling or distorting aspect ratio
  const capRes = (maxW, maxH) => {
    const isPortrait = nh > nw;
    const boundW = isPortrait ? maxH : maxW;
    const boundH = isPortrait ? maxW : maxH;
    const scale = Math.min(1, boundW / nw, boundH / nh);
    return {
      width: Math.max(64, Math.floor(nw * scale) & ~1),
      height: Math.max(64, Math.floor(nh * scale) & ~1),
    };
  };

  // Compute hardware-tier ceiling FIRST so weak (eco/CPU) PCs are never overloaded even on Hotspot/Event!
  const isLan = networkType === 'ethernet';
  let prof;
  if (tier === 'ultra') {
    if (n === 1) prof = { ...capRes(3840, 2160), fps: 60, bitrateKbps: isLan ? 24000 : 14000 };
    else if (n === 2) prof = { ...capRes(2560, 1440), fps: 60, bitrateKbps: isLan ? 14000 : 8500 };
    else prof = { ...capRes(isLan ? 2560 : 1920, isLan ? 1440 : 1080), fps: 60, bitrateKbps: isLan ? 10000 : 5500 };
  } else if (tier === 'high') {
    if (n === 1) prof = { ...capRes(2560, 1440), fps: 60, bitrateKbps: isLan ? 12000 : 8500 };
    else if (n === 2) prof = { ...capRes(1920, 1080), fps: 60, bitrateKbps: isLan ? 8000 : 6000 };
    else prof = { ...capRes(1920, 1080), fps: 60, bitrateKbps: isLan ? 6500 : 5000 };
  } else if (tier === 'standard') {
    if (n === 1) prof = { ...capRes(2560, 1440), fps: 60, bitrateKbps: isLan ? 10000 : 7000 };
    else if (n === 2) prof = { ...capRes(1920, 1080), fps: 60, bitrateKbps: isLan ? 6500 : 5500 };
    else prof = { ...capRes(1920, 1080), fps: 60, bitrateKbps: isLan ? 5500 : 4500 };
  } else {
    // Eco (CPU software only)
    if (n >= 2) prof = { ...capRes(1280, 720), fps: 60, bitrateKbps: 2600 };
    else prof = { ...capRes(1280, 720), fps: 60, bitrateKbps: 3500 };
  }

  // Crowded Event mode: keep silky 1080p60 (or 1440p60 on single HEVC stream) with Capped-CQ VBR!
  if (networkType === 'event') {
    const evBudget = n >= 3
      ? { maxW: 1920, maxH: 1080, fps: 60, bitrateKbps: 2600 }
      : n === 2
      ? { maxW: 1920, maxH: 1080, fps: 60, bitrateKbps: 3200 }
      : { maxW: isHevc ? 2560 : 1920, maxH: isHevc ? 1440 : 1080, fps: 60, bitrateKbps: 4000 };
    const evRes = capRes(evBudget.maxW, evBudget.maxH);
    if (prof.width * prof.height > evRes.width * evRes.height) {
      prof.width = evRes.width;
      prof.height = evRes.height;
    }
    prof.fps = Math.min(prof.fps, evBudget.fps);
    prof.bitrateKbps = Math.min(prof.bitrateKbps, evBudget.bitrateKbps);
    return prof;
  }

  // Clamp against Hotspot / PC SoftAP budget: keep sharp 1080p60 (or 1440p60 on single HEVC stream) with Capped-CQ VBR!
  if (networkType === 'hotspot') {
    const hsBudget = n >= 3
      ? { maxW: 1920, maxH: 1080, fps: 60, bitrateKbps: 2800 }
      : n === 2
      ? { maxW: 1920, maxH: 1080, fps: 60, bitrateKbps: 3600 }
      : { maxW: isHevc ? 2560 : 1920, maxH: isHevc ? 1440 : 1080, fps: 60, bitrateKbps: 4500 };
    const hsRes = capRes(hsBudget.maxW, hsBudget.maxH);
    if (prof.width * prof.height > hsRes.width * hsRes.height) {
      prof.width = hsRes.width;
      prof.height = hsRes.height;
    }
    prof.fps = Math.min(prof.fps, hsBudget.fps);
    prof.bitrateKbps = Math.min(prof.bitrateKbps, hsBudget.bitrateKbps);
  }

  return prof;
}

module.exports = {
  detectGpus,
  classifyHardware,
  computeAutoStreamProfile,
};
