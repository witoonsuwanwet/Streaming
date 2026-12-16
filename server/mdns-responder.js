'use strict';

const dgram = require('dgram');
const http = require('http');
const { getLanAddresses } = require('./network');

const MDNS_ADDR = '224.0.0.251';
const MDNS_PORT = 5353;

function ipToInt(ip) {
  const parts = String(ip).split('.').map((n) => Number(n) & 255);
  if (parts.length !== 4) return 0;
  return (((parts[0] << 24) >>> 0) + (parts[1] << 16) + (parts[2] << 8) + parts[3]) >>> 0;
}

function ipToBuf(ip) {
  const parts = String(ip).split('.').map((n) => Number(n) & 255);
  return Buffer.from(parts.length === 4 ? parts : [127, 0, 0, 1]);
}

function encodeDnsName(name) {
  const labels = String(name).replace(/\.$/, '').split('.').filter(Boolean);
  const parts = [];
  for (const lbl of labels) {
    const b = Buffer.from(lbl, 'ascii');
    parts.push(Buffer.from([b.length]), b);
  }
  parts.push(Buffer.from([0x00]));
  return Buffer.concat(parts);
}

function parseDnsName(buf, offset, depth = 0) {
  if (depth > 8 || offset >= buf.length) return null;
  const labels = [];
  let pos = offset;
  let jumped = false;
  let endOffset = offset;

  while (pos < buf.length) {
    const len = buf[pos];
    if (len === 0) {
      if (!jumped) endOffset = pos + 1;
      break;
    }
    if ((len & 0xc0) === 0xc0) {
      if (pos + 1 >= buf.length) return null;
      const ptr = ((len & 0x3f) << 8) | buf[pos + 1];
      if (!jumped) endOffset = pos + 2;
      jumped = true;
      const sub = parseDnsName(buf, ptr, depth + 1);
      if (!sub) return null;
      if (sub.name) labels.push(sub.name);
      break;
    }
    pos++;
    if (pos + len > buf.length) return null;
    labels.push(buf.subarray(pos, pos + len).toString('ascii'));
    pos += len;
    if (!jumped) endOffset = pos;
  }

  return { name: labels.join('.').toLowerCase(), nextOffset: endOffset };
}

function parseMdnsQuestions(msg) {
  if (msg.length < 12) return null;
  const id = msg.readUInt16BE(0);
  const flags = msg.readUInt16BE(2);
  // Ignore responses (QR bit 0x8000 set)
  if ((flags & 0x8000) !== 0) return null;
  const qdcount = msg.readUInt16BE(4);
  if (qdcount === 0 || qdcount > 32) return null;

  let pos = 12;
  const questions = [];
  for (let i = 0; i < qdcount; i++) {
    const parsed = parseDnsName(msg, pos);
    if (!parsed || parsed.nextOffset + 4 > msg.length) break;
    const qtype = msg.readUInt16BE(parsed.nextOffset);
    const rawClass = msg.readUInt16BE(parsed.nextOffset + 2);
    const unicastPreferred = (rawClass & 0x8000) !== 0;
    const qclass = rawClass & 0x7fff;
    questions.push({
      name: parsed.name,
      qtype,
      qclass,
      unicastPreferred,
    });
    pos = parsed.nextOffset + 4;
  }
  return { id, questions };
}

/**
 * Builds an RFC 6762 authoritative mDNS A-record response packet.
 * - For standard multicast (legacyUnicast=false): ID=0, QDCOUNT=0, cache-flush bit (0x8001), TTL=120s.
 * - For legacy unicast (rinfo.port !== 5353): preserves query ID, includes Question, class IN (0x0001), TTL=10s.
 */
function buildMdnsAResponse({ hostname, ip, queryId = 0, legacyUnicast = false }) {
  const nameBuf = encodeDnsName(hostname);
  const header = Buffer.alloc(12);
  header.writeUInt16BE(legacyUnicast ? queryId : 0, 0);
  header.writeUInt16BE(0x8400, 2); // QR=1, AA=1 (Authoritative Answer)
  header.writeUInt16BE(legacyUnicast ? 1 : 0, 4); // QDCOUNT
  header.writeUInt16BE(1, 6); // ANCOUNT = 1
  header.writeUInt16BE(0, 8);
  header.writeUInt16BE(0, 10);

  const parts = [header];
  if (legacyUnicast) {
    const qTail = Buffer.alloc(4);
    qTail.writeUInt16BE(1, 0); // QTYPE = A
    qTail.writeUInt16BE(1, 2); // QCLASS = IN
    parts.push(nameBuf, qTail);
  }

  const rrMeta = Buffer.alloc(10);
  rrMeta.writeUInt16BE(1, 0); // TYPE = A
  rrMeta.writeUInt16BE(legacyUnicast ? 0x0001 : 0x8001, 2); // CLASS IN (+ cache flush on multicast)
  rrMeta.writeUInt32BE(legacyUnicast ? 10 : 120, 4); // TTL seconds
  rrMeta.writeUInt16BE(4, 8); // RDLENGTH = 4
  parts.push(nameBuf, rrMeta, ipToBuf(ip));

  return Buffer.concat(parts);
}

/**
 * RFC 6762 mDNS Responder + Optional LAN Port 80 -> :8090 Redirector.
 * Resolves `tv.local` (and `lanextend.local`) across Router, Mobile Hotspot, PC Offline Hotspot,
 * Windows 10/11, macOS, iPhone/iPad, Android 12+, and Google TV — WITHOUT using Port 53!
 */
class MdnsResponder {
  constructor({
    hostnames = ['tv.local', 'lanextend.local'],
    appPort = 8090,
    mdnsPort = MDNS_PORT,
    enablePort80Redirect = true,
    port80 = 80,
    softApIp = '192.168.137.1',
  } = {}) {
    this.hostnames = hostnames.map((h) => h.toLowerCase().replace(/\.$/, ''));
    this.appPort = appPort;
    this.mdnsPort = mdnsPort;
    this.enablePort80Redirect = enablePort80Redirect;
    this.port80 = port80;
    this.softApIp = softApIp;

    this.sock = null;
    this.active = false;
    this.error = null;
    this.joinedIfaces = new Set(); // IPv4 addresses joined to 224.0.0.251
    this.port80Servers = new Map(); // ip -> { srv, listening }
    this.refreshTimer = null;
    this.running = false;
  }

  _getRealAddrs() {
    const all = getLanAddresses().filter((a) => !a.isVirtual);
    return all;
  }

  _pickIpForPeer(remoteIp) {
    const addrs = this._getRealAddrs();
    if (addrs.length === 0) return '127.0.0.1';
    if (remoteIp && remoteIp !== '127.0.0.1') {
      // Exact match (e.g. host PC querying itself over its own NIC)
      const exact = addrs.find((a) => a.address === remoteIp);
      if (exact) return exact.address;
      // Same subnet match (e.g. SoftAP client 192.168.137.25 -> 192.168.137.1, LAN client 192.168.1.40 -> 192.168.1.110)
      const rInt = ipToInt(remoteIp);
      for (const a of addrs) {
        const maskInt = ipToInt(a.netmask || '255.255.255.0');
        if (maskInt && (ipToInt(a.address) & maskInt) === (rInt & maskInt)) {
          return a.address;
        }
      }
    }
    return addrs[0].address;
  }

  _syncInterfaces() {
    if (!this.running || !this.sock || !this.active) return;
    const addrs = this._getRealAddrs();
    const currentIps = new Set(addrs.map((a) => a.address));

    // Join multicast group 224.0.0.251 on any newly appeared physical/SoftAP interface
    for (const a of addrs) {
      if (!this.joinedIfaces.has(a.address)) {
        try {
          this.sock.addMembership(MDNS_ADDR, a.address);
          this.joinedIfaces.add(a.address);
          this._announceOnInterface(a.address);
        } catch {}
      }
    }
    // Prune gone interfaces
    for (const oldIp of Array.from(this.joinedIfaces)) {
      if (!currentIps.has(oldIp)) {
        try { this.sock.dropMembership(MDNS_ADDR, oldIp); } catch {}
        this.joinedIfaces.delete(oldIp);
      }
    }

    // Bind lightweight HTTP Port 80 -> :8090 redirector on non-SoftAP LAN IPs
    // (SoftAP 192.168.137.1:80 is owned by HotspotKeepAlive which already redirects tv.local -> :8090)
    if (this.enablePort80Redirect) {
      for (const a of addrs) {
        if (a.address === this.softApIp) continue;
        if (!this.port80Servers.has(a.address)) {
          this._startPort80Redirect(a.address);
        }
      }
      for (const [ip, entry] of Array.from(this.port80Servers.entries())) {
        if (!currentIps.has(ip) || ip === this.softApIp) {
          try { entry.srv.close(); } catch {}
          this.port80Servers.delete(ip);
        }
      }
    }
  }

  _startPort80Redirect(bindIp) {
    try {
      const srv = http.createServer((req, res) => {
        // Redirect directly to numeric IPv4:8090 so WebRTC/WebSocket upgrades never stall on .local lookups
        res.writeHead(302, {
          'Cache-Control': 'no-store',
          Location: `http://${bindIp}:${this.appPort}${req.url || '/'}`,
        });
        res.end();
      });
      const entry = { srv, listening: false };
      this.port80Servers.set(bindIp, entry);
      srv.on('error', () => {
        if (this.port80Servers.get(bindIp) === entry) {
          this.port80Servers.delete(bindIp);
        }
      });
      srv.listen(this.port80, bindIp, () => {
        if (this.port80Servers.get(bindIp) === entry) {
          entry.listening = true;
        }
      });
    } catch {}
  }

  _announceOnInterface(ifaceIp) {
    if (!this.sock || !this.active) return;
    const sendOnce = () => {
      if (!this.sock || !this.active) return;
      for (const host of this.hostnames) {
        const pkt = buildMdnsAResponse({ hostname: host, ip: ifaceIp, legacyUnicast: false });
        try {
          this.sock.setMulticastInterface(ifaceIp);
          this.sock.send(pkt, this.mdnsPort, MDNS_ADDR, () => {});
        } catch {}
      }
    };
    sendOnce();
    setTimeout(sendOnce, 1000);
  }

  start() {
    this.stop();
    this.running = true;
    this.error = null;

    try {
      const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
      this.sock = sock;

      sock.on('error', (err) => {
        this.active = false;
        this.error = err ? `${err.code || 'ERR'}: ${err.message}` : 'mDNS error';
        try { sock.close(); } catch {}
        if (this.sock === sock) this.sock = null;
      });

      sock.on('message', (msg, rinfo) => {
        const parsed = parseMdnsQuestions(msg);
        if (!parsed) return;

        for (const q of parsed.questions) {
          // Match A (1) or ANY (255) for tv.local / lanextend.local
          if ((q.qtype !== 1 && q.qtype !== 255) || q.qclass !== 1) continue;
          if (!this.hostnames.includes(q.name)) continue;

          const answerIp = this._pickIpForPeer(rinfo.address);
          const isLegacy = rinfo.port !== this.mdnsPort;

          if (isLegacy || q.unicastPreferred) {
            const uPkt = buildMdnsAResponse({
              hostname: q.name,
              ip: answerIp,
              queryId: parsed.id,
              legacyUnicast: isLegacy,
            });
            sock.send(uPkt, rinfo.port, rinfo.address, () => {});
          }

          if (!isLegacy) {
            const mPkt = buildMdnsAResponse({
              hostname: q.name,
              ip: answerIp,
              queryId: 0,
              legacyUnicast: false,
            });
            try {
              if (this.joinedIfaces.has(answerIp)) {
                sock.setMulticastInterface(answerIp);
              }
            } catch {}
            sock.send(mPkt, this.mdnsPort, MDNS_ADDR, () => {});
          }
        }
      });

      sock.bind(this.mdnsPort, () => {
        if (this.sock !== sock) return;
        this.active = true;
        this.error = null;
        try {
          sock.setMulticastTTL(255);
          sock.setMulticastLoopback(true);
        } catch {}
        try {
          sock.addMembership(MDNS_ADDR);
        } catch {}
        this._syncInterfaces();
        this.refreshTimer = setInterval(() => this._syncInterfaces(), 5000);
      });
    } catch (e) {
      this.active = false;
      this.error = e.message;
    }
  }

  stop() {
    this.running = false;
    clearInterval(this.refreshTimer);
    this.refreshTimer = null;
    this.active = false;
    this.joinedIfaces.clear();

    if (this.sock) {
      try { this.sock.close(); } catch {}
      this.sock = null;
    }
    for (const entry of this.port80Servers.values()) {
      try { entry.srv.close(); } catch {}
    }
    this.port80Servers.clear();
  }

  getStatus() {
    const primaryHost = this.hostnames[0] || 'tv.local';
    let port80Active = false;
    for (const entry of this.port80Servers.values()) {
      if (entry.listening) { port80Active = true; break; }
    }
    return {
      active: this.active,
      hostnames: this.hostnames,
      url: `http://${primaryHost}:${this.appPort}`,
      shortUrl: port80Active ? `http://${primaryHost}` : null,
      port80Active,
      interfaces: Array.from(this.joinedIfaces),
      error: this.error,
    };
  }
}

module.exports = MdnsResponder;
