'use strict';

const os = require('os');

let _lanCache = null;
let _lanCacheAt = 0;
const LAN_CACHE_TTL_MS = 2000;

/**
 * Detect local LAN IPv4 addresses (Ethernet, Wi-Fi, Phone Hotspot, USB Tethering),
 * filtering out WSL/Hyper-V/Docker/Loopback/APIPA so WebRTC ICE connects instantaneously.
 */
function getLanAddresses(opts = {}) {
  const now = Date.now();
  if (!opts.fresh && _lanCache && now - _lanCacheAt < LAN_CACHE_TTL_MS) {
    return _lanCache;
  }

  const ifaces = os.networkInterfaces();
  const candidates = [];

  for (const [name, addrs] of Object.entries(ifaces)) {
    if (!addrs) continue;
    const lower = name.toLowerCase();
    const isVirtual =
      lower.includes('wsl') ||
      lower.includes('vethernet') ||
      lower.includes('virtualbox') ||
      lower.includes('vmware') ||
      lower.includes('docker') ||
      lower.includes('tailscale') ||
      lower.includes('zerotier') ||
      lower.includes('radmin') ||
      lower.includes('hamachi') ||
      lower.includes('openvpn') ||
      lower.includes('wireguard') ||
      lower.includes('wintun') ||
      lower.includes('clash') ||
      lower.includes('loopback') ||
      lower.includes('bluetooth');

    for (const addr of addrs) {
      if ((addr.family !== 'IPv4' && addr.family !== 4) || addr.internal) continue;
      if (addr.address.startsWith('169.254.')) continue; // APIPA
      const isVpnAddr = isVirtual || addr.address.startsWith('26.') || addr.address.startsWith('25.');

      const isUsbTether =
        !isVpnAddr &&
        (lower.includes('rndis') ||
          lower.includes('usb') ||
          lower.includes('apple mobile device ethernet') ||
          lower.includes('android'));

      let priority = 60;
      if (isVpnAddr) priority = 10;
      else if (isUsbTether) priority = 98; // USB-C Phone Tether (wired host->phone hop, R3-11)
      else if (lower.includes('local area connection*')) priority = 95; // Windows Mobile Hotspot
      else if (lower.includes('wi-fi') || lower.includes('wifi') || lower.includes('wlan')) priority = 90;
      else if (lower.includes('ethernet') || /\blan\b/.test(lower)) priority = 100;

      candidates.push({
        interface: name,
        address: addr.address,
        netmask: addr.netmask,
        isVirtual: isVpnAddr,
        isUsbTether,
        priority,
      });
    }
  }

  candidates.sort((a, b) => b.priority - a.priority);
  _lanCache = candidates;
  _lanCacheAt = now;
  return candidates;
}

function getPrimaryLanIp() {
  const list = getLanAddresses();
  const real = list.find((item) => !item.isVirtual);
  if (real) return real.address;
  if (list.length > 0) return list[0].address;
  return '127.0.0.1';
}

function getRealInterfaceNames() {
  const names = new Set();
  for (const a of getLanAddresses()) {
    if (!a.isVirtual) names.add(a.interface);
  }
  return Array.from(names);
}

module.exports = {
  getLanAddresses,
  getPrimaryLanIp,
  getRealInterfaceNames,
};
