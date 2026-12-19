'use strict';

const dgram = require('dgram');
const http = require('http');
const crypto = require('crypto');
const { URL } = require('url');
const { spawn } = require('child_process');
const { getLanAddresses, getPrimaryLanIp } = require('./network');

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_WS_PAYLOAD_BYTES = 16 * 1024;
const MAX_XML_BYTES = 256 * 1024;
const MAX_CONCURRENT_TS_STREAMS = 8;

function isLoopbackOrInvalidHost(host) {
  const h = String(host || '').toLowerCase();
  return !h || h === 'localhost' || h === '::1' || h.startsWith('127.') || h === '0.0.0.0' || h.startsWith('169.254.');
}

function ipToUint32(ip) {
  const p = String(ip).split('.').map((n) => Number(n) & 255);
  if (p.length !== 4) return 0;
  return (((p[0] << 24) >>> 0) + (p[1] << 16) + (p[2] << 8) + p[3]) >>> 0;
}

function pickLocalIpForTarget(targetIp) {
  const addrs = getLanAddresses().filter((a) => !a.isVirtual);
  if (targetIp && addrs.length > 0) {
    const tInt = ipToUint32(targetIp);
    for (const a of addrs) {
      const mInt = ipToUint32(a.netmask || '255.255.255.0');
      if (mInt && (ipToUint32(a.address) & mInt) === (tInt & mInt)) {
        return a.address;
      }
    }
  }
  return getPrimaryLanIp();
}

function encodeWsText(text) {
  const buf = Buffer.from(text, 'utf8');
  const len = buf.length;
  let header;
  if (len < 126) {
    header = Buffer.allocUnsafe(2);
    header[0] = 0x81;
    header[1] = len;
  } else if (len <= 0xffff) {
    header = Buffer.allocUnsafe(4);
    header[0] = 0x81;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = 0x81;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, buf]);
}

// ===== Minimal DNS-SD / mDNS Query & Parser for _googlecast._tcp.local (Offline LAN) =====
function buildMdnsPtrQuery(serviceName) {
  const labels = serviceName.split('.').filter(Boolean);
  const qParts = [];
  for (const lbl of labels) {
    const b = Buffer.from(lbl, 'utf8');
    qParts.push(Buffer.from([b.length]), b);
  }
  qParts.push(Buffer.from([0x00])); // root
  const qname = Buffer.concat(qParts);

  const header = Buffer.alloc(12);
  header.writeUInt16BE(0, 0); // ID
  header.writeUInt16BE(0, 2); // Flags (standard query)
  header.writeUInt16BE(1, 4); // QDCOUNT = 1
  const tail = Buffer.alloc(4);
  tail.writeUInt16BE(12, 0); // QTYPE = PTR
  tail.writeUInt16BE(1, 2);  // QCLASS = IN
  return Buffer.concat([header, qname, tail]);
}

function readDnsName(buf, offset, depth = 0) {
  if (depth > 10 || offset >= buf.length) return { name: '', nextOffset: offset };
  const parts = [];
  let pos = offset;
  let jumped = false;
  let endPos = offset;

  while (pos < buf.length) {
    const len = buf[pos];
    if (len === 0) {
      if (!jumped) endPos = pos + 1;
      break;
    }
    if ((len & 0xc0) === 0xc0) {
      if (pos + 1 >= buf.length) break;
      const ptr = ((len & 0x3f) << 8) | buf[pos + 1];
      if (!jumped) endPos = pos + 2;
      jumped = true;
      const sub = readDnsName(buf, ptr, depth + 1);
      if (sub.name) parts.push(sub.name);
      break;
    } else {
      pos++;
      if (pos + len > buf.length) break;
      parts.push(buf.toString('utf8', pos, pos + len));
      pos += len;
      if (!jumped) endPos = pos;
    }
  }
  return { name: parts.join('.'), nextOffset: endPos };
}

function parseMdnsResponse(buf, remoteIp) {
  if (buf.length < 12) return null;
  const qdcount = buf.readUInt16BE(4);
  const ancount = buf.readUInt16BE(6);
  const nscount = buf.readUInt16BE(8);
  const arcount = buf.readUInt16BE(10);
  const totalRecords = ancount + nscount + arcount;
  if (totalRecords === 0) return null;

  let pos = 12;
  for (let i = 0; i < qdcount; i++) {
    const r = readDnsName(buf, pos);
    pos = r.nextOffset + 4;
    if (pos > buf.length) return null;
  }

  let friendlyName = null;
  let model = null;
  let ipv4 = remoteIp;
  let port = 8009;
  let isGoogleCast = false;

  for (let i = 0; i < totalRecords; i++) {
    if (pos + 10 > buf.length) break;
    const rn = readDnsName(buf, pos);
    pos = rn.nextOffset;
    if (pos + 10 > buf.length) break;
    const rtype = buf.readUInt16BE(pos);
    const rdlength = buf.readUInt16BE(pos + 8);
    pos += 10;
    if (pos + rdlength > buf.length) break;

    if (rn.name.toLowerCase().includes('_googlecast._tcp')) {
      isGoogleCast = true;
    }

    if (rtype === 16) {
      // TXT record: length-prefixed key=val entries
      let t = pos;
      const end = pos + rdlength;
      while (t < end) {
        const l = buf[t++];
        if (t + l > end) break;
        const kv = buf.toString('utf8', t, t + l);
        t += l;
        if (kv.startsWith('fn=')) friendlyName = kv.slice(3);
        else if (kv.startsWith('md=')) model = kv.slice(3);
      }
    } else if (rtype === 33 && rdlength >= 6) {
      // SRV record
      port = buf.readUInt16BE(pos + 4);
    } else if (rtype === 1 && rdlength === 4) {
      // A record
      ipv4 = `${buf[pos]}.${buf[pos + 1]}.${buf[pos + 2]}.${buf[pos + 3]}`;
    }

    pos += rdlength;
  }

  if (!isGoogleCast && !friendlyName) return null;
  return {
    id: `mdns-${ipv4}`,
    ip: ipv4,
    port,
    name: friendlyName || `Android TV (${ipv4})`,
    model: model || 'Google Cast / Android TV',
    protocols: ['googlecast'],
  };
}

function fetchXml(urlStr, expectedHost, timeoutMs = 2000) {
  return new Promise((resolve) => {
    try {
      const u = new URL(urlStr);
      if (u.protocol !== 'http:') return resolve('');
      if (isLoopbackOrInvalidHost(u.hostname)) return resolve('');
      if (expectedHost && u.hostname !== expectedHost) return resolve('');

      const req = http.get(urlStr, { timeout: timeoutMs }, (res) => {
        const chunks = [];
        let totalBytes = 0;
        res.on('data', (c) => {
          totalBytes += c.length;
          if (totalBytes > MAX_XML_BYTES) {
            req.destroy();
            resolve('');
            return;
          }
          chunks.push(c);
        });
        res.on('error', () => resolve(''));
        res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
      });
      req.on('error', () => resolve(''));
      req.on('timeout', () => {
        req.destroy();
        resolve('');
      });
    } catch {
      resolve('');
    }
  });
}

function xmlTag(xml, tag) {
  const m = xml.match(new RegExp(`<${tag}[^>]*>([^<]+)</${tag}>`, 'i'));
  return m ? m[1].trim() : '';
}

function extractAvTransportService(xml) {
  const svcBlocks = xml.match(/<service\b[^>]*>[\s\S]*?<\/service>/gi) || [];
  for (const block of svcBlocks) {
    const svcType = xmlTag(block, 'serviceType');
    if (svcType && /AVTransport/i.test(svcType)) {
      const ctrlUrl = xmlTag(block, 'controlURL');
      if (ctrlUrl) return { serviceType: svcType, controlURL: ctrlUrl };
    }
  }
  return null;
}

function escapeXml(str) {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function sendSoapAction(controlUrl, serviceType, action, bodyXml, expectedHost = null) {
  return new Promise((resolve, reject) => {
    let u;
    try {
      u = new URL(controlUrl);
    } catch {
      return reject(new Error('Invalid UPnP control URL'));
    }
    if (u.protocol !== 'http:' || isLoopbackOrInvalidHost(u.hostname) || (expectedHost && u.hostname !== expectedHost)) {
      return reject(new Error('Blocked unsafe UPnP control URL'));
    }
    const envelope = `<?xml version="1.0" encoding="utf-8"?>
<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/">
  <s:Body>
    <u:${action} xmlns:u="${serviceType}">
      ${bodyXml}
    </u:${action}>
  </s:Body>
</s:Envelope>`;

    const req = http.request(
      {
        hostname: u.hostname,
        port: u.port || 80,
        path: u.pathname + (u.search || ''),
        method: 'POST',
        timeout: 4000,
        headers: {
          'Content-Type': 'text/xml; charset="utf-8"',
          'Content-Length': Buffer.byteLength(envelope),
          SOAPACTION: `"${serviceType}#${action}"`,
        },
      },
      (res) => {
        let out = '';
        res.on('data', (c) => {
          if (out.length < 4096) out += c.toString('utf8').slice(0, 4096 - out.length);
        });
        res.on('error', reject);
        res.on('end', () => {
          if (res.statusCode >= 200 && res.statusCode < 300) {
            resolve({ ok: true, status: res.statusCode });
          } else {
            reject(new Error(`UPnP ${action} failed (HTTP ${res.statusCode}): ${out.slice(0, 200)}`));
          }
        });
      }
    );
    req.on('error', reject);
    req.on('timeout', () => {
      req.destroy();
      reject(new Error('TV UPnP timeout'));
    });
    req.write(envelope);
    req.end();
  });
}

/**
 * Manages:
 * 1. Offline LAN TV Discovery (mDNS _googlecast._tcp + SSDP/UPnP MediaRenderer/DIAL)
 * 2. Connected Browser TV Presence & Instant Push-Cast (100% Offline, Ultra-Low Latency WebRTC!)
 * 3. Direct DLNA/UPnP AVTransport Cast via zero-reencode HTTP MPEG-TS (/cast/:screenId.ts)
 */
class TvCaster {
  constructor({ ffmpegPath, webrtcHttpPort, httpPort }) {
    this.ffmpegPath = ffmpegPath;
    this.webrtcHttpPort = webrtcHttpPort;
    this.httpPort = httpPort;

    this.discoveredTvs = new Map(); // ip -> tv object
    this.browserTvs = new Map();    // sessionId -> { socket, sessionId, ip, deviceLabel, currentScreen, deviceStandby, connectedAt }
    this.tsProcs = new Set();       // active FFmpeg MPEG-TS processes (cleaned up on stopAll)
    this.scanPromise = null;
    this.lastScanAt = 0;
  }

  // ===== 1. Browser Presence WebSocket (/ws/presence) =====
  handlePresenceUpgrade(req, socket, { sessionId, deviceLabel, clientIp }, head = null) {
    const key = req.headers['sec-websocket-key'];
    if (!key || !sessionId) {
      socket.destroy();
      return;
    }
    const accept = crypto
      .createHash('sha1')
      .update(key + WS_GUID)
      .digest('base64');

    socket.setNoDelay(true);
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
    );

    // Destroy any stale socket previously registered under the same sessionId
    const prevEntry = this.browserTvs.get(sessionId);
    if (prevEntry && prevEntry.socket && prevEntry.socket !== socket) {
      try { prevEntry.socket.destroy(); } catch {}
    }

    const safeLabel = String(deviceLabel || 'TV Browser').trim().slice(0, 40) || 'TV Browser';
    const entry = {
      socket,
      sessionId,
      ip: clientIp,
      deviceLabel: safeLabel,
      currentScreen: null,
      deviceStandby: false,
      connectedAt: Date.now(),
    };
    this.browserTvs.set(sessionId, entry);

    const maxWsBufBytes = MAX_WS_PAYLOAD_BYTES * 2;
    let buffer = head && head.length ? Buffer.from(head) : Buffer.alloc(0);
    const killWsOversized = () => {
      buffer = Buffer.alloc(0);
      try {
        if (!socket.destroyed && socket.writable) {
          socket.write(Buffer.from([0x88, 0x02, 0x03, 0xf1])); // WS Close 1009 Too Big
        }
      } catch {}
      try { socket.destroy(); } catch {}
    };
    const processBuffer = () => {
      if (buffer.length > maxWsBufBytes) {
        killWsOversized();
        return;
      }
      while (buffer.length >= 2) {
        const opcode = buffer[0] & 0x0f;
        const masked = (buffer[1] & 0x80) !== 0;
        let payloadLen = buffer[1] & 0x7f;
        let offset = 2;
        if (payloadLen === 126) {
          if (buffer.length < 4) return;
          payloadLen = buffer.readUInt16BE(2);
          offset = 4;
        } else if (payloadLen === 127) {
          if (buffer.length < 10) return;
          const big = buffer.readBigUInt64BE(2);
          if (big > BigInt(MAX_WS_PAYLOAD_BYTES)) {
            killWsOversized();
            return;
          }
          payloadLen = Number(big);
          offset = 10;
        }
        if (payloadLen > MAX_WS_PAYLOAD_BYTES) {
          killWsOversized();
          return;
        }
        const maskSize = masked ? 4 : 0;
        const total = offset + maskSize + payloadLen;
        if (buffer.length < total) return;

        let payload = buffer.subarray(offset + maskSize, total);
        if (masked) {
          const mk = buffer.subarray(offset, offset + 4);
          const out = Buffer.allocUnsafe(payloadLen);
          for (let i = 0; i < payloadLen; i++) out[i] = payload[i] ^ mk[i & 3];
          payload = out;
        }
        buffer = buffer.subarray(total);

        if (opcode === 0x8) {
          socket.end();
          return;
        } else if (opcode === 0x9) {
          if (!socket.destroyed && socket.writable) {
            const pong = payload.subarray(0, 125);
            const hdr = Buffer.from([0x8A, pong.length]);
            try { socket.write(Buffer.concat([hdr, pong])); } catch {}
          }
        } else if (opcode === 0x1) {
          try {
            const msg = JSON.parse(payload.toString('utf8'));
            if (msg.type === 'state') {
              const sid = typeof msg.screenId === 'string' && /^(tv\d+|mirror|win_[0-9a-f]+)$/i.test(msg.screenId)
                ? msg.screenId.toLowerCase()
                : null;
              entry.currentScreen = sid;
              if (typeof msg.deviceLabel === 'string' && msg.deviceLabel.trim()) {
                entry.deviceLabel = msg.deviceLabel.trim().slice(0, 40);
              }
              if (typeof msg.deviceStandby === 'boolean') {
                entry.deviceStandby = msg.deviceStandby;
              }
            } else if (msg.type === 'ping') {
              // Bidirectional Wi-Fi keepalive echo so Android TV / SoftAP never sleeps on idle
              if (!socket.destroyed && socket.writable && socket.writableLength < 65536) {
                socket.write(encodeWsText(JSON.stringify({ type: 'pong', ts: Number(msg.ts) || Date.now() })));
              }
            }
          } catch {}
        }
      }
    };
    if (buffer.length > 0) processBuffer();
    socket.on('data', (chunk) => {
      if (buffer.length + chunk.length > maxWsBufBytes) {
        killWsOversized();
        return;
      }
      buffer = buffer.length ? Buffer.concat([buffer, chunk]) : chunk;
      processBuffer();
    });

    const cleanup = () => {
      const cur = this.browserTvs.get(sessionId);
      if (cur && cur.socket === socket) {
        this.browserTvs.delete(sessionId);
      }
    };
    socket.on('close', cleanup);
    socket.on('error', cleanup);
  }

  pushCastToBrowser(sessionId, screenId) {
    const entry = this.browserTvs.get(sessionId);
    if (!entry || entry.socket.destroyed || !entry.socket.writable) {
      return { ok: false, error: 'TV Browser offline' };
    }
    entry.deviceStandby = false;
    const payload = screenId
      ? JSON.stringify({ type: 'cast', screenId, clearStandby: true })
      : JSON.stringify({ type: 'stop-cast' });
    try {
      entry.socket.write(encodeWsText(payload));
      return { ok: true };
    } catch {
      return { ok: false, error: 'TV Browser write failed' };
    }
  }

  setBrowserStandby(sessionId, standby, standbyConfig = null) {
    const entry = this.browserTvs.get(sessionId);
    if (!entry || entry.socket.destroyed || !entry.socket.writable) {
      return { ok: false, error: 'TV Browser offline' };
    }
    const nextStandby = Boolean(standby);
    entry.deviceStandby = nextStandby;
    const msg = { type: 'device-standby', standby: nextStandby };
    if (standbyConfig && typeof standbyConfig === 'object') {
      msg.standbyConfig = standbyConfig;
    }
    try {
      entry.socket.write(encodeWsText(JSON.stringify(msg)));
      return { ok: true, standby: nextStandby, entry };
    } catch {
      return { ok: false, error: 'TV Browser write failed' };
    }
  }

  notifyChannelClosed(screenId, info = {}) {
    const lowId = typeof screenId === 'string' ? screenId.toLowerCase() : '';
    if (!lowId) return 0;
    const frame = encodeWsText(JSON.stringify({
      type: 'channel-closed',
      screenId: lowId,
      reason: info.reason || 'window-closed',
      title: info.windowTitle || info.name || '',
    }));
    let notified = 0;
    for (const entry of this.browserTvs.values()) {
      if (!entry) continue;
      const wasWatching = entry.currentScreen === lowId;
      if (wasWatching) {
        entry.currentScreen = null;
        entry.deviceStandby = false;
      }
      if (entry.socket && !entry.socket.destroyed && entry.socket.writable && entry.socket.writableLength < 65536) {
        try {
          entry.socket.write(frame);
          if (wasWatching) notified++;
        } catch {}
      }
    }
    return notified;
  }

  broadcastJson(obj) {
    const frame = encodeWsText(JSON.stringify(obj));
    for (const entry of this.browserTvs.values()) {
      if (entry && entry.socket && !entry.socket.destroyed && entry.socket.writable && entry.socket.writableLength < 65536) {
        try { entry.socket.write(frame); } catch {}
      }
    }
  }

  getBrowserTvs() {
    return Array.from(this.browserTvs.values()).map((e) => ({
      sessionId: e.sessionId,
      ip: e.ip,
      deviceLabel: e.deviceLabel,
      currentScreen: e.currentScreen,
      deviceStandby: Boolean(e.deviceStandby),
      uptimeSec: Math.floor((Date.now() - e.connectedAt) / 1000),
    }));
  }

  // ===== 2. LAN TV Discovery (mDNS + SSDP/UPnP — 100% Offline) =====
  async scanLanTvs(durationMs = 2200) {
    if (this.scanPromise) return this.scanPromise;
    this.scanPromise = this._scanLanTvsImpl(durationMs).finally(() => {
      this.scanPromise = null;
    });
    return this.scanPromise;
  }

  async _scanLanTvsImpl(durationMs = 2200) {
    const found = new Map();
    const pendingFetches = [];
    const realAddrs = getLanAddresses().filter((a) => !a.isVirtual);

    // A. SSDP M-SEARCH (UPnP MediaRenderer & DIAL Smart TVs)
    const ssdpSock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    const ssdpTargets = [
      'urn:schemas-upnp-org:device:MediaRenderer:1',
      'urn:dial-multiscreen-org:service:dial:1',
    ];

    ssdpSock.on('error', () => {});
    ssdpSock.on('message', (msg, rinfo) => {
      const text = msg.toString('utf8');
      const locMatch = text.match(/LOCATION:\s*(http:\/\/[^\r\n]+)/i);
      const ip = rinfo.address;
      if (isLoopbackOrInvalidHost(ip)) return;
      if (!found.has(ip)) {
        found.set(ip, {
          id: `lan-${ip}`,
          ip,
          name: `Smart TV (${ip})`,
          model: 'UPnP / Smart TV',
          protocols: [],
          avTransportUrl: null,
          avServiceType: 'urn:schemas-upnp-org:service:AVTransport:1',
        });
      }
      const tv = found.get(ip);
      if (locMatch) {
        const locUrl = locMatch[1].trim();
        pendingFetches.push(
          fetchXml(locUrl, ip).then((xml) => {
            if (!xml) return;
            const fn = xmlTag(xml, 'friendlyName');
            const model = xmlTag(xml, 'modelName') || xmlTag(xml, 'manufacturer');
            if (fn) tv.name = fn.slice(0, 80);
            if (model) tv.model = model.slice(0, 80);

            // Locate AVTransport controlURL safely inside its own <service> block
            const svc = extractAvTransportService(xml);
            if (svc) {
              try {
                const base = new URL(locUrl);
                const resolved = new URL(svc.controlURL, `${base.protocol}//${base.host}`);
                if (resolved.protocol === 'http:' && resolved.hostname === ip && !isLoopbackOrInvalidHost(resolved.hostname)) {
                  tv.avServiceType = svc.serviceType;
                  tv.avTransportUrl = resolved.toString();
                  if (!tv.protocols.includes('dlna')) tv.protocols.push('dlna');
                }
              } catch {}
            } else if (!tv.protocols.includes('dial')) {
              tv.protocols.push('dial');
            }
          })
        );
      }
    });

    try {
      ssdpSock.bind(0, () => {
        const sendTargets = () => {
          for (const st of ssdpTargets) {
            const pkt = Buffer.from(
              'M-SEARCH * HTTP/1.1\r\n' +
                'HOST: 239.255.255.250:1900\r\n' +
                'MAN: "ssdp:discover"\r\n' +
                'MX: 2\r\n' +
                `ST: ${st}\r\n\r\n`
            );
            try { ssdpSock.send(pkt, 1900, '239.255.255.250', () => {}); } catch {}
          }
        };
        if (realAddrs.length > 0) {
          for (const a of realAddrs) {
            try { ssdpSock.setMulticastInterface(a.address); } catch {}
            sendTargets();
          }
        } else {
          sendTargets();
        }
      });
    } catch {}

    // B. mDNS Query (_googlecast._tcp.local — Android TV / Google TV)
    const mdnsSock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    mdnsSock.on('error', () => {});
    mdnsSock.on('message', (msg, rinfo) => {
      const parsed = parseMdnsResponse(msg, rinfo.address);
      if (!parsed || isLoopbackOrInvalidHost(parsed.ip)) return;
      const existing = found.get(parsed.ip);
      if (existing) {
        if (parsed.name && !parsed.name.startsWith('Android TV (')) existing.name = parsed.name.slice(0, 80);
        if (parsed.model) existing.model = parsed.model.slice(0, 80);
        if (!existing.protocols.includes('googlecast')) existing.protocols.push('googlecast');
      } else {
        found.set(parsed.ip, {
          ...parsed,
          name: String(parsed.name || '').slice(0, 80),
          model: String(parsed.model || '').slice(0, 80),
          avTransportUrl: null,
          avServiceType: null,
        });
      }
    });

    try {
      mdnsSock.bind(0, () => {
        const q = buildMdnsPtrQuery('_googlecast._tcp.local');
        if (realAddrs.length > 0) {
          for (const a of realAddrs) {
            try {
              mdnsSock.setMulticastInterface(a.address);
              mdnsSock.send(q, 5353, '224.0.0.251', () => {});
            } catch {}
          }
        } else {
          try { mdnsSock.send(q, 5353, '224.0.0.251', () => {}); } catch {}
        }
      });
    } catch {}

    await new Promise((r) => setTimeout(r, durationMs));
    try { ssdpSock.close(); } catch {}
    try { mdnsSock.close(); } catch {}
    await Promise.allSettled(pendingFetches);

    this.discoveredTvs = found;
    this.lastScanAt = Date.now();
    return this.getDiscoveredTvs();
  }

  getDiscoveredTvs() {
    return Array.from(this.discoveredTvs.values()).map((tv) => ({
      id: tv.id,
      ip: tv.ip,
      name: tv.name,
      model: tv.model,
      protocols: tv.protocols,
      canDlnaCast: Boolean(tv.avTransportUrl),
    }));
  }

  // ===== 3. Direct DLNA / UPnP Cast (100% Offline LAN) =====
  async castViaDlna(tvIp, screenId) {
    const tv = this.discoveredTvs.get(tvIp);
    if (!tv || !tv.avTransportUrl) {
      throw new Error('TV นี้ไม่รองรับ UPnP/DLNA AVTransport — แนะนำให้เปิด Browser บน TV แล้วใช้ปุ่ม Push-Cast ด้านบนแทน (Offline 100%)');
    }

    const hostIp = pickLocalIpForTarget(tvIp);
    const streamUrl = `http://${hostIp}:${this.httpPort}/cast/${screenId}.ts`;
    const didl = escapeXml(
      `<DIDL-Lite xmlns="urn:schemas-upnp-org:metadata-1-0/DIDL-Lite/" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:upnp="urn:schemas-upnp-org:metadata-1-0/upnp/">` +
        `<item id="0" parentID="-1" restricted="1">` +
        `<dc:title>LAN Extend ${escapeXml(screenId.toUpperCase())}</dc:title>` +
        `<upnp:class>object.item.videoItem.videoBroadcast</upnp:class>` +
        `<res protocolInfo="http-get:*:video/mp2t:DLNA.ORG_OP=00;DLNA.ORG_CI=0;DLNA.ORG_FLAGS=01700000000000000000000000000000">${streamUrl}</res>` +
        `</item></DIDL-Lite>`
    );

    await sendSoapAction(
      tv.avTransportUrl,
      tv.avServiceType,
      'SetAVTransportURI',
      `<InstanceID>0</InstanceID><CurrentURI>${escapeXml(streamUrl)}</CurrentURI><CurrentURIMetaData>${didl}</CurrentURIMetaData>`,
      tv.ip
    );

    await sendSoapAction(
      tv.avTransportUrl,
      tv.avServiceType,
      'Play',
      `<InstanceID>0</InstanceID><Speed>1</Speed>`,
      tv.ip
    );

    return { ok: true, streamUrl };
  }

  async stopDlnaCast(tvIp) {
    const tv = this.discoveredTvs.get(tvIp);
    if (!tv || !tv.avTransportUrl) return { ok: false };
    await sendSoapAction(tv.avTransportUrl, tv.avServiceType, 'Stop', '<InstanceID>0</InstanceID>', tv.ip);
    return { ok: true };
  }

  // ===== 4. Zero-Reencode HTTP MPEG-TS Stream (/cast/tv1.ts) for DLNA / TV Players =====
  serveHttpTsStream(req, res, screenId) {
    const headers = {
      'Content-Type': 'video/mp2t',
      'Cache-Control': 'no-cache, no-store',
      Connection: 'keep-alive',
      'transferMode.dlna.org': 'Streaming',
      'contentFeatures.dlna.org': 'DLNA.ORG_OP=00;DLNA.ORG_CI=0;DLNA.ORG_FLAGS=01700000000000000000000000000000',
    };
    if (req.method === 'HEAD') {
      res.writeHead(200, headers);
      res.end();
      return;
    }
    if (this.tsProcs.size >= MAX_CONCURRENT_TS_STREAMS) {
      res.writeHead(503, { 'Content-Type': 'text/plain' });
      res.end('Too many concurrent DLNA streams');
      return;
    }

    const tapUrl = `http://127.0.0.1:${this.webrtcHttpPort}/tap/${screenId}`;
    res.writeHead(200, headers);

    const cleanEnv = { ...process.env };
    delete cleanEnv.HTTP_PROXY;
    delete cleanEnv.http_proxy;
    delete cleanEnv.HTTPS_PROXY;
    delete cleanEnv.https_proxy;
    cleanEnv.NO_PROXY = '127.0.0.1,localhost';

    const proc = spawn(
      this.ffmpegPath,
      [
        '-hide_banner',
        '-loglevel', 'error',
        '-probesize', '32768',
        '-analyzeduration', '100000',
        '-fflags', 'nobuffer+flush_packets',
        '-flags', 'low_delay',
        '-f', 'h264',
        '-i', tapUrl,
        '-c:v', 'copy',
        '-an',
        '-flush_packets', '1',
        '-f', 'mpegts',
        'pipe:1',
      ],
      { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, env: cleanEnv }
    );
    this.tsProcs.add(proc);

    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      this.tsProcs.delete(proc);
      try { proc.kill('SIGKILL'); } catch {}
      if (!res.writableEnded) {
        try { res.end(); } catch {}
      }
    };

    proc.on('error', cleanup);
    proc.stdout.on('error', cleanup);
    res.on('error', cleanup);
    req.on('close', cleanup);
    res.on('close', cleanup);
    proc.on('exit', cleanup);
    proc.stdout.pipe(res);
  }

  stopAll() {
    for (const proc of Array.from(this.tsProcs)) {
      try { proc.kill('SIGKILL'); } catch {}
    }
    this.tsProcs.clear();
    for (const e of this.browserTvs.values()) {
      try { e.socket.destroy(); } catch {}
    }
    this.browserTvs.clear();
  }
}

module.exports = TvCaster;
