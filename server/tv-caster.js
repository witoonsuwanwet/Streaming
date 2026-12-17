'use strict';

const dgram = require('dgram');
const http = require('http');
const crypto = require('crypto');
const { URL } = require('url');
const { spawn } = require('child_process');
const { getPrimaryLanIp } = require('./network');

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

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

function fetchXml(urlStr, timeoutMs = 2000) {
  return new Promise((resolve) => {
    try {
      const req = http.get(urlStr, { timeout: timeoutMs }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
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

function escapeXml(str) {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function sendSoapAction(controlUrl, serviceType, action, bodyXml) {
  return new Promise((resolve, reject) => {
    const u = new URL(controlUrl);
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
        res.on('data', (c) => (out += c));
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
    this.browserTvs = new Map();    // sessionId -> { socket, sessionId, ip, deviceLabel, currentScreen, connectedAt }
    this.lastScanAt = 0;
  }

  // ===== 1. Browser Presence WebSocket (/ws/presence) =====
  handlePresenceUpgrade(req, socket, { sessionId, deviceLabel, clientIp }) {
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

    const entry = {
      socket,
      sessionId,
      ip: clientIp,
      deviceLabel: deviceLabel || 'TV Browser',
      currentScreen: null,
      connectedAt: Date.now(),
    };
    this.browserTvs.set(sessionId, entry);

    let buffer = Buffer.alloc(0);
    socket.on('data', (chunk) => {
      buffer = buffer.length ? Buffer.concat([buffer, chunk]) : chunk;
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
          payloadLen = Number(buffer.readBigUInt64BE(2));
          offset = 10;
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
        } else if (opcode === 0x1) {
          try {
            const msg = JSON.parse(payload.toString('utf8'));
            if (msg.type === 'state') {
              entry.currentScreen = msg.screenId || null;
              if (msg.deviceLabel) entry.deviceLabel = msg.deviceLabel;
            } else if (msg.type === 'ping') {
              // Bidirectional Wi-Fi keepalive echo so Android TV / SoftAP never sleeps on idle
              if (!socket.destroyed && socket.writable) {
                socket.write(encodeWsText(JSON.stringify({ type: 'pong', ts: msg.ts || Date.now() })));
              }
            }
          } catch {}
        }
      }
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
    const payload = screenId
      ? JSON.stringify({ type: 'cast', screenId })
      : JSON.stringify({ type: 'stop-cast' });
    entry.socket.write(encodeWsText(payload));
    return { ok: true };
  }

  broadcastJson(obj) {
    const frame = encodeWsText(JSON.stringify(obj));
    for (const entry of this.browserTvs.values()) {
      if (entry && entry.socket && !entry.socket.destroyed && entry.socket.writable) {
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
      uptimeSec: Math.floor((Date.now() - e.connectedAt) / 1000),
    }));
  }

  // ===== 2. LAN TV Discovery (mDNS + SSDP/UPnP — 100% Offline) =====
  async scanLanTvs(durationMs = 2200) {
    const found = new Map();
    const pendingFetches = [];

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
          fetchXml(locUrl).then((xml) => {
            if (!xml) return;
            const fn = xmlTag(xml, 'friendlyName');
            const model = xmlTag(xml, 'modelName') || xmlTag(xml, 'manufacturer');
            if (fn) tv.name = fn;
            if (model) tv.model = model;

            // Locate AVTransport controlURL for 100% offline DLNA casting
            const svcRegex = /<service>[\s\S]*?<serviceType>([^<]*AVTransport[^<]*)<\/serviceType>[\s\S]*?<controlURL>([^<]+)<\/controlURL>[\s\S]*?<\/service>/i;
            const m = xml.match(svcRegex);
            if (m) {
              tv.avServiceType = m[1].trim();
              const base = new URL(locUrl);
              tv.avTransportUrl = new URL(m[2].trim(), `${base.protocol}//${base.host}`).toString();
              if (!tv.protocols.includes('dlna')) tv.protocols.push('dlna');
            } else if (!tv.protocols.includes('dial')) {
              tv.protocols.push('dial');
            }
          })
        );
      }
    });

    try {
      ssdpSock.bind(0, () => {
        for (const st of ssdpTargets) {
          const pkt = Buffer.from(
            'M-SEARCH * HTTP/1.1\r\n' +
              'HOST: 239.255.255.250:1900\r\n' +
              'MAN: "ssdp:discover"\r\n' +
              'MX: 2\r\n' +
              `ST: ${st}\r\n\r\n`
          );
          ssdpSock.send(pkt, 1900, '239.255.255.250', () => {});
        }
      });
    } catch {}

    // B. mDNS Query (_googlecast._tcp.local — Android TV / Google TV)
    const mdnsSock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    mdnsSock.on('error', () => {});
    mdnsSock.on('message', (msg, rinfo) => {
      const parsed = parseMdnsResponse(msg, rinfo.address);
      if (!parsed) return;
      const existing = found.get(parsed.ip);
      if (existing) {
        if (parsed.name && !parsed.name.startsWith('Android TV (')) existing.name = parsed.name;
        if (parsed.model) existing.model = parsed.model;
        if (!existing.protocols.includes('googlecast')) existing.protocols.push('googlecast');
      } else {
        found.set(parsed.ip, {
          ...parsed,
          avTransportUrl: null,
          avServiceType: null,
        });
      }
    });

    try {
      mdnsSock.bind(0, () => {
        const q = buildMdnsPtrQuery('_googlecast._tcp.local');
        mdnsSock.send(q, 5353, '224.0.0.251', () => {});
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

    const hostIp = getPrimaryLanIp();
    const streamUrl = `http://${hostIp}:${this.httpPort}/cast/${screenId}.ts`;
    const didl = escapeXml(
      `<DIDL-Lite xmlns="urn:schemas-upnp-org:metadata-1-0/DIDL-Lite/" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:upnp="urn:schemas-upnp-org:metadata-1-0/upnp/">` +
        `<item id="0" parentID="-1" restricted="1">` +
        `<dc:title>LAN Extend ${screenId.toUpperCase()}</dc:title>` +
        `<upnp:class>object.item.videoItem.videoBroadcast</upnp:class>` +
        `<res protocolInfo="http-get:*:video/mp2t:DLNA.ORG_OP=00;DLNA.ORG_CI=0;DLNA.ORG_FLAGS=01700000000000000000000000000000">${streamUrl}</res>` +
        `</item></DIDL-Lite>`
    );

    await sendSoapAction(
      tv.avTransportUrl,
      tv.avServiceType,
      'SetAVTransportURI',
      `<InstanceID>0</InstanceID><CurrentURI>${escapeXml(streamUrl)}</CurrentURI><CurrentURIMetaData>${didl}</CurrentURIMetaData>`
    );

    await sendSoapAction(
      tv.avTransportUrl,
      tv.avServiceType,
      'Play',
      `<InstanceID>0</InstanceID><Speed>1</Speed>`
    );

    return { ok: true, streamUrl };
  }

  async stopDlnaCast(tvIp) {
    const tv = this.discoveredTvs.get(tvIp);
    if (!tv || !tv.avTransportUrl) return { ok: false };
    await sendSoapAction(tv.avTransportUrl, tv.avServiceType, 'Stop', '<InstanceID>0</InstanceID>');
    return { ok: true };
  }

  // ===== 4. Zero-Reencode HTTP MPEG-TS Stream (/cast/tv1.ts) for DLNA / TV Players =====
  serveHttpTsStream(req, res, screenId) {
    const tapUrl = `http://127.0.0.1:${this.webrtcHttpPort}/tap/${screenId}`;
    res.writeHead(200, {
      'Content-Type': 'video/mp2t',
      'Cache-Control': 'no-cache, no-store',
      Connection: 'keep-alive',
      'transferMode.dlna.org': 'Streaming',
      'contentFeatures.dlna.org': 'DLNA.ORG_OP=00;DLNA.ORG_CI=0;DLNA.ORG_FLAGS=01700000000000000000000000000000',
    });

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
      { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true }
    );

    proc.stdout.pipe(res);

    const cleanup = () => {
      try { proc.kill('SIGKILL'); } catch {}
    };
    req.on('close', cleanup);
    res.on('close', cleanup);
    proc.on('exit', () => {
      if (!res.writableEnded) res.end();
    });
  }

  stopAll() {
    for (const e of this.browserTvs.values()) {
      try { e.socket.destroy(); } catch {}
    }
    this.browserTvs.clear();
  }
}

module.exports = TvCaster;
