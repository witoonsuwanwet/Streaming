'use strict';

const os = require('os');

/**
 * Detect local LAN IPv4 addresses (Ethernet, Wi-Fi, Phone Hotspot, USB Tethering),
 * filtering out WSL/Hyper-V/Docker/Loopback/APIPA so WebRTC ICE connects instantaneously.
 */
function getLanAddresses() {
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
      lower.includes('loopback');

    for (const addr of addrs) {
      if (addr.family !== 'IPv4' || addr.internal) continue;
      if (addr.address.startsWith('169.254.')) continue; // APIPA
      const isVpnAddr = isVirtual || addr.address.startsWith('26.') || addr.address.startsWith('25.');

      let priority = 60;
      if (isVpnAddr) priority = 10;
      else if (lower.includes('local area connection*')) priority = 95; // Windows Mobile Hotspot
      else if (lower.includes('ethernet') || lower.includes('lan')) priority = 100;
      else if (lower.includes('wi-fi') || lower.includes('wifi') || lower.includes('wlan')) priority = 90;

      candidates.push({
        interface: name,
        address: addr.address,
        netmask: addr.netmask,
        isVirtual: isVpnAddr,
        priority,
      });
    }
  }

  candidates.sort((a, b) => b.priority - a.priority);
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
