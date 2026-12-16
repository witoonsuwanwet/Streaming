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
$gpus = @()
Get-ItemProperty -Path "HKLM:\\SYSTEM\\CurrentControlSet\\Control\\Class\\{4d36e968-e325-11ce-bfc1-08002be10318}\\0*" -ErrorAction SilentlyContinue | ForEach-Object {
  if ($_.DriverDesc) {
    $gpus += [PSCustomObject]@{ name = $_.DriverDesc; driver = $_.DriverVersion }
  }
}
$gpus | ConvertTo-Json -Compress
`;
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { timeout: 5000, windowsHide: true }, (err, stdout) => {
      if (err || !stdout || !stdout.trim()) return resolve([]);
      try {
        const parsed = JSON.parse(stdout.trim());
        const list = Array.isArray(parsed) ? parsed : [parsed];
        // Filter out virtual / software display adapters
        const real = list.filter((g) => {
          const n = (g.name || '').toLowerCase();
          return (
            n &&
            !n.includes('spacedesk') &&
            !n.includes('virtual display') &&
            !n.includes('mttvdd') &&
            !n.includes('iddsample') &&
            !n.includes('microsoft basic')
          );
        });
        resolve(real);
      } catch {
        resolve([]);
      }
    });
  });
}

function classifyHardware(gpus, availableEncoders) {
  const names = gpus.map((g) => g.name || '');
  const joined = names.join(' | ').toLowerCase();
  const encIds = availableEncoders.map((e) => e.id);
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
    if (/rtx\s*(30|40|50)|quadro\s*rtx|a[456]000|l40/i.test(nvName)) {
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
    } else if (/rx\s*(5|6)/i.test(amdName)) {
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
 * given the host hardware tier, network type ('ethernet' | 'wifi' | 'hotspot'),
 * native display size, and number of currently active viewing streams.
 */
function computeAutoStreamProfile({ hardware, networkType = 'wifi', nativeWidth = 1920, nativeHeight = 1080, activeViewers = 1 }) {
  const n = Math.max(1, activeViewers);
  const tier = hardware ? hardware.tier : 'standard';

  // Cap resolution by native display size so we never waste bandwidth upscaling
  const capRes = (w, h) => {
    if (nativeWidth < w || nativeHeight < h) {
      return { width: nativeWidth || 1920, height: nativeHeight || 1080 };
    }
    return { width: w, height: h };
  };

  // Hotspot / Mobile Wi-Fi mode: prioritize ultra-low latency & prevent Wi-Fi bufferbloat
  if (networkType === 'hotspot') {
    if (n >= 3) {
      return { ...capRes(1280, 720), fps: 60, bitrateKbps: 2800 };
    }
    if (n === 2) {
      return { ...capRes(1600, 900), fps: 60, bitrateKbps: 3500 };
    }
    return { ...capRes(1920, 1080), fps: 60, bitrateKbps: 4500 };
  }

  // Tier-based profiles for Wi-Fi 5GHz / Gigabit LAN
  const isLan = networkType === 'ethernet';

  if (tier === 'ultra') {
    if (n === 1) {
      return { ...capRes(3840, 2160), fps: 60, bitrateKbps: isLan ? 24000 : 18000 };
    }
    if (n === 2) {
      return { ...capRes(2560, 1440), fps: 60, bitrateKbps: isLan ? 14000 : 10000 };
    }
    return { ...capRes(2560, 1440), fps: 60, bitrateKbps: isLan ? 10000 : 7500 };
  }

  if (tier === 'high') {
    if (n === 1) {
      return { ...capRes(2560, 1440), fps: 60, bitrateKbps: isLan ? 12000 : 9000 };
    }
    if (n === 2) {
      return { ...capRes(1920, 1080), fps: 60, bitrateKbps: isLan ? 8000 : 6000 };
    }
    return { ...capRes(1920, 1080), fps: 60, bitrateKbps: isLan ? 6000 : 4500 };
  }

  if (tier === 'standard') {
    if (n === 1) {
      // Single active viewer on Intel UHD 730 can smoothly push up to 2K60 or crisp 1080p60
      return { ...capRes(2560, 1440), fps: 60, bitrateKbps: isLan ? 10000 : 6500 };
    }
    if (n === 2) {
      return { ...capRes(1920, 1080), fps: 60, bitrateKbps: isLan ? 6000 : 4500 };
    }
    return { ...capRes(1920, 1080), fps: 60, bitrateKbps: isLan ? 4500 : 3500 };
  }

  // Eco (CPU software only)
  if (n >= 2) {
    return { ...capRes(1280, 720), fps: 30, bitrateKbps: 2500 };
  }
  return { ...capRes(1280, 720), fps: 60, bitrateKbps: 3500 };
}

module.exports = {
  detectGpus,
  classifyHardware,
  computeAutoStreamProfile,
};
