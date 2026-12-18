'use strict';

const dgram = require('dgram');
const fs = require('fs');
const http = require('http');
const net = require('net');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');

/**
 * Offline Wi-Fi Smart Captive Portal + Connectivity Responder (bound ONLY to SoftAP IP e.g. 192.168.137.1).
 *
 * Key engineering fixes:
 * 1. Auto-Bind Retry Loop: Windows Wi-Fi Direct SoftAP does NOT assign 192.168.137.1 to the virtual adapter
 *    until AFTER the first client connects (or a few seconds after Start). Instead of failing permanently
 *    with EADDRNOTAVAIL, we watch os.networkInterfaces() every 1.5s and bind DNS:53, HTTP:80, and HTTPS:443
 *    the instant 192.168.137.1 appears!
 * 2. Windows ICS (SharedAccess) Port 53 Fallback: If Windows ICS DNS Proxy already owns 192.168.137.1:53
 *    (EADDRINUSE), we inject ONLY 6 tagged captive/short domains (# LAN-Extend-TV-Hotspot) into Windows hosts
 *    so Windows ICS DNS Proxy resolves them directly to 192.168.137.1 -> our Port 80 responder, and cleanly
 *    remove those exact lines on stop() / exit!
 * 3. Fast TCP:443 Reject: Android 10+ sends an HTTPS probe alongside HTTP /generate_204. Closing TCP:443 in
 *    <1ms prevents Android from hanging 20s waiting on TLS timeout before popping up Captive Portal.
 * 4. Smart 2-Probe + 8s Safety Net: When captivePopup is ON, phones pop up the LAN Extend Portal on probe #1;
 *    devices that ignore Captive Portals (like Android TV) auto-validate after 2 probes or 8s (or the instant
 *    they open :8090 / tv.lan) and receive 204 No Content forever so Android NEVER disconnects them!
 */
const CONNECTIVITY_DOMAINS = [
  // Google / Android / Android TV / Google TV
  'connectivitycheck.gstatic.com',
  'connectivitycheck.android.com',
  'connectivitycheck.gvt1.com',
  'clients3.google.com',
  'clients1.google.com',
  'clients2.google.com',
  'clients4.google.com',
  'www.gstatic.com',
  'gvt1.com',
  // Xiaomi / Mi TV / Redmi / MIUI
  'connect.rom.miui.com',
  'connectivitycheck.miui.com',
  // Samsung Tizen TV
  'connectivity.samsung.com',
  'cdn.samsungcloudsolution.com',
  'osb-apps.samsungqbe.com',
  'time.samsungcloudsolution.com',
  // LG webOS TV
  'lgtvonline.lge.com',
  'ngfts.lge.com',
  'snu.lge.com',
  // TCL / Hisense / Huawei / Amazon Fire TV / Roku
  'check.tclking.com',
  'd3nos8xcj2r5gj.cloudfront.net',
  'spectrum.s3.amazonaws.com',
  'captive.roku.com',
  'connectivitycheck.platform.hicloud.com',
  'connectivitycheck.cbg-app.huawei.com',
  // Apple / Windows / Firefox / Linux / Cloudflare
  'captive.apple.com',
  'www.apple.com',
  'www.msftconnecttest.com',
  'www.msftncsi.com',
  'detectportal.firefox.com',
  'nmcheck.gnome.org',
  'networkcheck.kde.org',
  'cp.cloudflare.com',
  // Short LAN aliases
  'tv.lan',
  'stream.lan',
  'lan.tv',
];

// Minimal, browser-safe connectivity domains for Windows ICS hosts fallback
// (NEVER hijacks www.google.com, www.apple.com, www.gstatic.com, or cloudfront.net on host PC!)
const ICS_HOSTS_DOMAINS = [
  'connectivitycheck.gstatic.com',
  'connectivitycheck.android.com',
  'connectivitycheck.gvt1.com',
  'clients3.google.com',
  'clients1.google.com',
  'clients4.google.com',
  'connect.rom.miui.com',
  'connectivity.samsung.com',
  'lgtvonline.lge.com',
  'snu.lge.com',
  'check.tclking.com',
  'connectivitycheck.platform.hicloud.com',
  'captive.apple.com',
  'cp.cloudflare.com',
  'tv.lan',
  'lan.tv',
];
const HOSTS_TAG = '# LAN-Extend-TV-Hotspot';

function getDefaultHostsPath() {
  const sysRoot = process.env.SystemRoot || 'C:\\Windows';
  return path.join(sysRoot, 'System32', 'drivers', 'etc', 'hosts');
}

function hasLocalIpv4(targetIp) {
  if (!targetIp) return false;
  if (targetIp === '127.0.0.1') return true;
  const ifaces = os.networkInterfaces();
  for (const addrs of Object.values(ifaces)) {
    if (!addrs) continue;
    for (const a of addrs) {
      if (a.family === 'IPv4' && a.address === targetIp) return true;
    }
  }
  return false;
}

function parseDnsQuestion(msg) {
  if (msg.length < 12) return null;
  // Reject DNS responses (QR bit 0x80 set) and packets with 0 questions
  if ((msg[2] & 0x80) !== 0) return null;
  if (msg.readUInt16BE(4) < 1) return null;
  let off = 12;
  const labels = [];
  while (off < msg.length) {
    const len = msg[off++];
    if (len === 0) break;
    if ((len & 0xc0) !== 0 || off + len > msg.length) return null;
    labels.push(msg.subarray(off, off + len).toString('ascii'));
    off += len;
  }
  if (off + 4 > msg.length) return null;
  const qtype = msg.readUInt16BE(off);
  const qclass = msg.readUInt16BE(off + 2);
  const qEnd = off + 4;
  return { name: labels.join('.').toLowerCase(), qtype, qclass, qEnd };
}

function ipToBuf(ip) {
  const parts = String(ip).split('.').map((n) => Number(n) & 255);
  return Buffer.from(parts.length === 4 ? parts : [192, 168, 137, 1]);
}

function buildDnsResponse(reqMsg, q, answerIp) {
  const question = reqMsg.subarray(12, q.qEnd);
  const id = reqMsg.subarray(0, 2);

  const isA = q.qtype === 1 && q.qclass === 1;
  const header = Buffer.alloc(12);
  id.copy(header, 0);
  header.writeUInt16BE(0x8180, 2); // QR=1, RD=1, RA=1, NOERROR
  header.writeUInt16BE(1, 4);      // QDCOUNT = 1
  header.writeUInt16BE(isA ? 1 : 0, 6);
  header.writeUInt16BE(0, 8);
  header.writeUInt16BE(0, 10);

  if (!isA) {
    return Buffer.concat([header, question]);
  }

  const answer = Buffer.alloc(16);
  answer.writeUInt16BE(0xc00c, 0);
  answer.writeUInt16BE(1, 2);
  answer.writeUInt16BE(1, 4);
  answer.writeUInt32BE(20, 6);
  answer.writeUInt16BE(4, 10);
  ipToBuf(answerIp).copy(answer, 12);
  return Buffer.concat([header, question, answer]);
}

function getReqIp(req) {
  const raw = (req.socket && req.socket.remoteAddress) || '';
  return raw.replace(/^::ffff:/, '');
}

class HotspotKeepAlive {
  constructor({
    appPort = 8090,
    dnsPort = 53,
    httpPort = 80,
    httpsPort = 443,
    captivePopup = false,
    popupWindowMs = 6000,
    maxPopupProbes = 1,
    hostsFilePath = null,
    bindPollMs = 500,
  } = {}) {
    this.appPort = appPort;
    this.dnsPort = dnsPort;
    this.httpPort = httpPort;
    this.httpsPort = httpsPort;
    this.captivePopup = Boolean(captivePopup);
    this.popupWindowMs = popupWindowMs;
    this.maxPopupProbes = maxPopupProbes;
    this.hostsFilePath = hostsFilePath || getDefaultHostsPath();
    this.bindPollMs = bindPollMs;

    this.bindIp = null;
    this.running = false;
    this.bindTimer = null;

    this.dnsSock = null;
    this.httpSrv = null;
    this.httpsSrv = null;
    this._dnsRetryAt = 0;
    this._httpRetryAt = 0;
    this._httpsRetryAt = 0;
    this._hadIp = false;
    this._lastPollMs = bindPollMs;

    this.dnsActive = false;
    this.dnsMode = 'stopped'; // 'stopped' | 'waiting' | 'udp53' | 'ics-hosts' | 'error'
    this.dnsError = null;
    this.httpActive = false;
    this.httpError = null;
    this.httpsRejectActive = false;
    this.hostsInjected = false;
    this.waitingForIp = false;
    this.probesServed = 0;

    this.clients = new Map(); // ip -> { firstSeenAt, lastSeenAt, probes, validated }
  }

  setCaptivePopup(enabled) {
    this.captivePopup = Boolean(enabled);
    if (!this.captivePopup) {
      // Immediately validate all tracked clients when switching to silent 204 mode
      for (const st of this.clients.values()) {
        st.validated = true;
      }
    }
  }

  _pruneClientsIfNeeded() {
    if (this.clients.size <= 500) return;
    const now = Date.now();
    for (const [k, v] of this.clients.entries()) {
      if (now - (v.lastSeenAt || v.firstSeenAt) > 15 * 60 * 1000) {
        this.clients.delete(k);
      }
    }
    while (this.clients.size > 500) {
      const oldest = this.clients.keys().next().value;
      if (!oldest) break;
      this.clients.delete(oldest);
    }
  }

  markClientValidated(ip) {
    if (!ip) return;
    const clean = String(ip).replace(/^::ffff:/, '');
    const cur = this.clients.get(clean) || {
      firstSeenAt: Date.now(),
      lastSeenAt: Date.now(),
      probes: this.maxPopupProbes,
      validated: true,
    };
    cur.validated = true;
    cur.lastSeenAt = Date.now();
    this.clients.set(clean, cur);
    this._pruneClientsIfNeeded();
  }

  _isTvProbeRequest(req, host) {
    const ua = String((req.headers && req.headers['user-agent']) || '');
    // Android TV / Google TV / Smart TV OS probes NEVER support captive portal popups;
    // always return instant 204/200 so the TV never disconnects from offline Wi-Fi!
    if (/Android.*TV|GoogleTV|BRAVIA|AFT|MIBOX|SHIELD|Tizen|Web0S|WebOS|MiTV|TCL|Hisense|SmartTV|Dalvik/i.test(ua)) {
      return true;
    }
    if (
      host.includes('miui.com') ||
      host.includes('samsung') ||
      host.includes('lge.com') ||
      host.includes('tclking') ||
      host.includes('cloudfront.net') ||
      host.includes('roku.com') ||
      host.includes('hicloud.com')
    ) {
      return true;
    }
    return false;
  }

  _shouldTriggerPortal(ip, req = null, host = '') {
    if (!this.captivePopup || !ip) return false;
    if (req && this._isTvProbeRequest(req, host)) return false;
    const now = Date.now();
    let st = this.clients.get(ip);
    // Reset stale entry after 15 minutes so a reconnecting device can see the popup again
    if (st && now - (st.lastSeenAt || st.firstSeenAt) > 15 * 60 * 1000) {
      st = null;
    }
    if (!st) {
      st = { firstSeenAt: now, lastSeenAt: now, probes: 0, validated: false };
      this.clients.set(ip, st);
    } else {
      st.lastSeenAt = now;
    }
    if (st.validated) return false;

    // Safety net: serve 302 on at most maxPopupProbes (default 2) within popupWindowMs (default 8s).
    // Phones open Captive Portal immediately on probe #1; Android TVs that ignore portals auto-validate!
    if (st.probes >= this.maxPopupProbes || now - st.firstSeenAt > this.popupWindowMs) {
      st.validated = true;
      return false;
    }
    st.probes++;
    return true;
  }

  applyHostsFallback(targetIp, flushDns = true) {
    try {
      let existing = '';
      if (fs.existsSync(this.hostsFilePath)) {
        existing = fs.readFileSync(this.hostsFilePath, 'utf8');
      }
      const keptLines = existing
        .split(/\r?\n/)
        .filter((line) => !line.includes(HOSTS_TAG));
      while (keptLines.length > 0 && keptLines[keptLines.length - 1] === '') {
        keptLines.pop();
      }
      const added = ICS_HOSTS_DOMAINS.map((d) => `${targetIp} ${d} ${HOSTS_TAG}`);
      const next = [...keptLines, '', ...added, ''].join('\r\n');
      fs.writeFileSync(this.hostsFilePath, next, 'utf8');
      this.hostsInjected = true;
      if (flushDns && process.platform === 'win32') {
        execFile('ipconfig.exe', ['/flushdns'], { windowsHide: true, timeout: 4000 }, () => {});
      }
      return true;
    } catch (e) {
      this.dnsError = `hosts fallback failed: ${e.message}`;
      return false;
    }
  }

  cleanupHostsFallback(flushDns = true) {
    try {
      if (!fs.existsSync(this.hostsFilePath)) {
        this.hostsInjected = false;
        return;
      }
      const existing = fs.readFileSync(this.hostsFilePath, 'utf8');
      if (!existing.includes(HOSTS_TAG)) {
        this.hostsInjected = false;
        return;
      }
      const cleaned = existing
        .split(/\r?\n/)
        .filter((line) => !line.includes(HOSTS_TAG));
      while (cleaned.length > 0 && cleaned[cleaned.length - 1] === '') {
        cleaned.pop();
      }
      fs.writeFileSync(this.hostsFilePath, cleaned.join('\r\n') + '\r\n', 'utf8');
      this.hostsInjected = false;
      if (flushDns && process.platform === 'win32') {
        execFile('ipconfig.exe', ['/flushdns'], { windowsHide: true, timeout: 4000 }, () => {});
      }
    } catch {}
  }

  _renderPortalHtml(ip = null) {
    const hostIp = ip || this.bindIp || '192.168.137.1';
    const baseUrl = `http://${hostIp}:${this.appPort}`;
    return `<!DOCTYPE html>
<html lang="th">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>LAN Extend TV — เชื่อมต่อแล้ว</title>
  <style>
    *{box-sizing:border-box;margin:0;padding:0}
    body{min-height:100vh;display:flex;align-items:center;justify-content:center;background:#09090b;color:#fafafa;font-family:system-ui,-apple-system,'Segoe UI',sans-serif;padding:20px}
    .card{width:100%;max-width:400px;background:#111114;border:1px solid #27272a;border-radius:14px;padding:26px 22px;text-align:center}
    .badge{display:inline-block;padding:4px 10px;border-radius:999px;font-size:11.5px;background:rgba(34,197,94,.14);border:1px solid rgba(34,197,94,.4);color:#86efac;margin-bottom:12px}
    h1{font-size:19px;font-weight:600;margin-bottom:6px}
    p{font-size:13px;color:#a1a1aa;line-height:1.5;margin-bottom:18px}
    .btn{display:block;width:100%;padding:12px 14px;border-radius:10px;font-size:14px;font-weight:600;text-decoration:none;border:1px solid #3f3f46;color:#fafafa;background:#18181b;margin-bottom:10px;cursor:pointer}
    .btn.primary{background:#fafafa;color:#09090b;border-color:#fafafa}
    .btn:hover{opacity:.92}
    .url-box{margin-top:14px;padding:10px;background:#09090b;border:1px solid #27272a;border-radius:8px;font-family:ui-monospace,Consolas,monospace;font-size:13px;color:#d4d4d8;user-select:all}
    .note{margin-top:10px;font-size:11.5px;color:#71717a;line-height:1.45}
  </style>
</head>
<body>
  <div class="card">
    <div class="badge">เชื่อมต่อ Wi-Fi LAN-Extend-TV แล้ว</div>
    <h1>LAN Extend TV</h1>
    <p>เลือกเปิดหน้าจอสตรีมได้ทันทีโดยไม่ต้องพิมพ์ IP</p>
    <a class="btn primary" href="/portal/confirm?next=/">เปิดหน้าเลือกจอ (TV 1–3 / Duplicate)</a>
    <a class="btn" href="/portal/confirm?next=/mirror">เปิดโหมด Duplicate ทันที</a>
    <div class="url-box">${baseUrl}</div>
    <div class="note">หากหน้าต่างนี้ไม่รองรับภาพเต็มจอ กดปุ่มด้านบนเพื่อยืนยัน Wi-Fi แล้วเปิด <strong>http://tv.local</strong> หรือ <strong>${baseUrl}</strong> ใน Chrome / Safari / TV Bro ได้เลย</div>
  </div>
</body>
</html>`;
  }

  _bindDns(bindIp) {
    if (this.dnsSock || this.dnsActive) return;
    if (Date.now() < this._dnsRetryAt) return;
    try {
      const targetIp = bindIp;
      const sock = dgram.createSocket('udp4');
      this.dnsSock = sock;
      sock.on('error', (err) => {
        try { sock.close(); } catch {}
        if (this.dnsSock === sock) this.dnsSock = null;
        this.dnsActive = false;

        // If Windows ICS (SharedAccess) already holds UDP 53 on 192.168.137.1, automatically activate ICS hosts fallback!
        if (
          err &&
          err.code === 'EADDRINUSE' &&
          this.dnsPort === 53 &&
          targetIp !== '127.0.0.1' &&
          process.platform === 'win32'
        ) {
          if (this.applyHostsFallback(targetIp, true)) {
            this.dnsActive = true;
            this.dnsMode = 'ics-hosts';
            this.dnsError = null;
            return;
          }
          // Back off 30s if hosts fallback also failed (e.g., EACCES / AV lock)
          this._dnsRetryAt = Date.now() + 30000;
        } else if (!err || err.code !== 'EADDRNOTAVAIL') {
          this._dnsRetryAt = Date.now() + 15000;
        }
        this.dnsMode = err && err.code === 'EADDRNOTAVAIL' ? 'waiting' : 'error';
        this.dnsError = err ? `${err.code || 'ERR'}: ${err.message}` : 'DNS bind failed';
      });
      sock.on('message', (msg, rinfo) => {
        if (!this.running || this.dnsSock !== sock) return;
        const q = parseDnsQuestion(msg);
        if (!q) return;
        // Pure-offline hotspot: resolve locally immediately so Android/TVs never stall waiting for DNS timeout
        const resp = buildDnsResponse(msg, q, targetIp);
        try {
          sock.send(resp, rinfo.port, rinfo.address, () => {});
        } catch {}
      });
      sock.bind(this.dnsPort, targetIp, () => {
        if (this.dnsSock !== sock) return;
        this.dnsActive = true;
        this.dnsMode = 'udp53';
        this.dnsError = null;
        this._dnsRetryAt = 0;
      });
    } catch (e) {
      this.dnsActive = false;
      this.dnsMode = 'error';
      this.dnsError = e.message;
      this._dnsRetryAt = Date.now() + 15000;
    }
  }

  _bindHttp(bindIp) {
    if (this.httpSrv || this.httpActive) return;
    if (Date.now() < this._httpRetryAt) return;
    try {
      const targetIp = bindIp;
      const srv = http.createServer((req, res) => {
        let parsed;
        try {
          parsed = new URL(req.url || '/', `http://${targetIp}`);
        } catch {
          res.writeHead(400, { 'Content-Type': 'text/plain' });
          res.end('Bad Request');
          return;
        }
        const urlPath = parsed.pathname.toLowerCase();
        const host = String((req.headers && req.headers.host) || '').toLowerCase();
        const clientIp = getReqIp(req);

        // Portal confirmation endpoint: immediately validates Wi-Fi for this device and jumps to :8090
        if (urlPath === '/portal/confirm') {
          this.markClientValidated(clientIp);
          const next = parsed.searchParams.get('next') || '/';
          const safeNext = /^\/(?!\/)/.test(next) ? next : '/';
          res.writeHead(302, {
            'Cache-Control': 'no-store',
            Location: `http://${targetIp}:${this.appPort}${safeNext}`,
          });
          res.end();
          return;
        }

        // Captive Portal landing page
        if (urlPath === '/portal') {
          const html = this._renderPortalHtml(targetIp);
          res.writeHead(200, {
            'Content-Type': 'text/html; charset=utf-8',
            'Cache-Control': 'no-store',
            'Content-Length': Buffer.byteLength(html),
          });
          res.end(html);
          return;
        }

        // Android / Android TV / Google TV / Xiaomi / Fire TV / Huawei / Cloudflare 204 probes
        const is204Check =
          urlPath === '/generate_204' ||
          urlPath === '/gen_204' ||
          urlPath === '/204' ||
          urlPath === '/generate204' ||
          urlPath === '/blank.html' ||
          urlPath === '/check_network_status.txt' ||
          urlPath === '/mobile/status.php' ||
          host.includes('connectivitycheck') ||
          host.includes('www.gstatic.com') ||
          host.includes('clients1.google') ||
          host.includes('clients2.google') ||
          host.includes('clients3.google') ||
          host.includes('clients4.google') ||
          host.includes('gvt1.com') ||
          host.includes('miui.com') ||
          host.includes('tclking.com') ||
          host.includes('cloudfront.net') ||
          host.includes('cp.cloudflare.com');

        if (is204Check) {
          this.probesServed++;
          if (this._shouldTriggerPortal(clientIp, req, host)) {
            res.writeHead(302, {
              'Cache-Control': 'no-store, no-cache',
              Connection: 'close',
              Location: `http://${targetIp}/portal`,
            });
            res.end();
            return;
          }
          res.writeHead(204, {
            'Cache-Control': 'no-store, no-cache',
            Connection: 'close',
            'X-Android-Captive-Portal': 'pass',
          });
          res.end();
          return;
        }

        // Samsung Tizen TV / LG webOS TV / Roku HTTP 200 connectivity checks
        const isSmartTv200Check =
          host.includes('samsung.com') ||
          host.includes('samsungcloudsolution') ||
          host.includes('samsungqbe') ||
          host.includes('lge.com') ||
          host.includes('roku.com');

        if (isSmartTv200Check) {
          this.probesServed++;
          const body = 'OK';
          res.writeHead(200, {
            'Content-Type': 'text/plain',
            'Cache-Control': 'no-store, no-cache',
            Connection: 'close',
            'Content-Length': Buffer.byteLength(body),
          });
          res.end(body);
          return;
        }

        // Apple iOS / macOS connectivity check
        const isAppleCheck =
          urlPath === '/hotspot-detect.html' ||
          urlPath === '/library/test/success.html' ||
          host.includes('captive.apple.com');

        if (isAppleCheck) {
          this.probesServed++;
          if (this._shouldTriggerPortal(clientIp, req, host)) {
            const html = this._renderPortalHtml(targetIp);
            res.writeHead(200, {
              'Content-Type': 'text/html; charset=utf-8',
              'Cache-Control': 'no-store',
              'Content-Length': Buffer.byteLength(html),
            });
            res.end(html);
            return;
          }
          const body = '<HTML><HEAD><TITLE>Success</TITLE></HEAD><BODY>Success</BODY></HTML>';
          res.writeHead(200, { 'Content-Type': 'text/html', 'Content-Length': Buffer.byteLength(body) });
          res.end(body);
          return;
        }

        // Windows NCSI & Firefox checks -> always pass cleanly
        if (urlPath === '/connecttest.txt' || host.includes('msftconnecttest')) {
          const body = 'Microsoft Connect Test';
          res.writeHead(200, { 'Content-Type': 'text/plain', 'Content-Length': Buffer.byteLength(body) });
          res.end(body);
          return;
        }
        if (urlPath === '/ncsi.txt' || host.includes('msftncsi')) {
          const body = 'Microsoft NCSI';
          res.writeHead(200, { 'Content-Type': 'text/plain', 'Content-Length': Buffer.byteLength(body) });
          res.end(body);
          return;
        }
        if (urlPath === '/canonical.html' || urlPath === '/success.txt' || host.includes('detectportal.firefox')) {
          const body = 'success\n';
          res.writeHead(200, { 'Content-Type': 'text/plain', 'Content-Length': Buffer.byteLength(body) });
          res.end(body);
          return;
        }

        // Direct browser visit to http://192.168.137.1 or http://tv.lan -> validate & redirect to :8090!
        this.markClientValidated(clientIp);
        const safePath = (parsed.pathname || '/').replace(/^\/+/, '/') + (parsed.search || '');
        res.writeHead(302, { Location: `http://${targetIp}:${this.appPort}${safePath}` });
        res.end();
      });

      this.httpSrv = srv;
      srv.on('error', (err) => {
        this.httpActive = false;
        this.httpError = err ? `${err.code || 'ERR'}: ${err.message}` : 'HTTP bind failed';
        if (this.httpSrv === srv) this.httpSrv = null;
        if (!err || err.code !== 'EADDRNOTAVAIL') {
          this._httpRetryAt = Date.now() + 15000;
        }
      });
      srv.listen(this.httpPort, targetIp, () => {
        if (this.httpSrv !== srv) return;
        this.httpActive = true;
        this.httpError = null;
        this._httpRetryAt = 0;
      });
    } catch (e) {
      this.httpActive = false;
      this.httpError = e.message;
      this._httpRetryAt = Date.now() + 15000;
    }
  }

  _bindHttpsFastReject(bindIp) {
    if (!this.httpsPort || this.httpsSrv || this.httpsRejectActive) return;
    if (Date.now() < this._httpsRetryAt) return;
    try {
      const srv = net.createServer((socket) => {
        // Send immediate TCP RST so Android 10–14 / Google TV parallel HTTPS probes settle in <1ms
        // while HTTP /generate_204 returns 204 No Content (prevents 20s TLS stall & Wi-Fi kick!)
        try {
          socket.setNoDelay(true);
          if (typeof socket.resetAndDestroy === 'function') {
            socket.resetAndDestroy();
          } else {
            socket.destroy();
          }
        } catch {}
      });
      this.httpsSrv = srv;
      srv.on('error', (err) => {
        this.httpsRejectActive = false;
        if (this.httpsSrv === srv) this.httpsSrv = null;
        if (!err || err.code !== 'EADDRNOTAVAIL') {
          this._httpsRetryAt = Date.now() + 15000;
        }
      });
      srv.listen(this.httpsPort, bindIp, () => {
        if (this.httpsSrv !== srv) return;
        this.httpsRejectActive = true;
        this._httpsRetryAt = 0;
      });
    } catch {
      this.httpsRejectActive = false;
      this._httpsRetryAt = Date.now() + 15000;
    }
  }

  _teardownBoundSockets() {
    this.dnsActive = false;
    this.httpActive = false;
    this.httpsRejectActive = false;
    if (this.dnsSock) {
      try { this.dnsSock.close(); } catch {}
      this.dnsSock = null;
    }
    if (this.httpSrv) {
      try { this.httpSrv.closeAllConnections?.(); } catch {}
      try { this.httpSrv.close(); } catch {}
      this.httpSrv = null;
    }
    if (this.httpsSrv) {
      try { this.httpsSrv.close(); } catch {}
      this.httpsSrv = null;
    }
  }

  _reschedulePoll(nextMs) {
    if (!this.running || this._lastPollMs === nextMs) return;
    this._lastPollMs = nextMs;
    clearInterval(this.bindTimer);
    this.bindTimer = setInterval(() => this._ensureServersBound(), nextMs);
    if (this.bindTimer.unref) this.bindTimer.unref();
  }

  _ensureServersBound() {
    if (!this.running || !this.bindIp) return;
    const ipReady = hasLocalIpv4(this.bindIp);
    if (!ipReady) {
      // If SoftAP IP vanished mid-session (adapter reset), tear down stale deaf sockets so we rebind cleanly!
      if (this._hadIp) {
        this._hadIp = false;
        this._teardownBoundSockets();
        this._dnsRetryAt = 0;
        this._httpRetryAt = 0;
        this._httpsRetryAt = 0;
      }
      this.waitingForIp = true;
      if (!this.dnsActive) this.dnsMode = 'waiting';
      this._reschedulePoll(this.bindPollMs);
      return;
    }
    this._hadIp = true;
    this.waitingForIp = false;
    this._bindDns(this.bindIp);
    this._bindHttp(this.bindIp);
    this._bindHttpsFastReject(this.bindIp);

    // Once bound, back off poll interval from 500ms to 5s to avoid unnecessary networkInterfaces() syscalls
    if (this.dnsActive && this.httpActive && (!this.httpsPort || this.httpsRejectActive)) {
      this._reschedulePoll(5000);
    }
  }

  start(bindIp) {
    this.stop();
    if (!bindIp) return;
    this.bindIp = bindIp;
    this.running = true;
    this.clients.clear();
    this.dnsError = null;
    this.httpError = null;
    this._dnsRetryAt = 0;
    this._httpRetryAt = 0;
    this._httpsRetryAt = 0;
    this._hadIp = false;
    this._lastPollMs = this.bindPollMs;

    this._ensureServersBound();
    this.bindTimer = setInterval(() => this._ensureServersBound(), this.bindPollMs);
    if (this.bindTimer.unref) this.bindTimer.unref();
  }

  stop() {
    this.running = false;
    clearInterval(this.bindTimer);
    this.bindTimer = null;

    this.dnsMode = 'stopped';
    this.dnsError = null;
    this.httpError = null;
    this.waitingForIp = false;
    this._hadIp = false;
    this.clients.clear();
    this._teardownBoundSockets();
    if (this.hostsInjected) {
      this.cleanupHostsFallback(true);
    }
    this.bindIp = null;
  }

  getStatus() {
    return {
      bindIp: this.bindIp,
      waitingForIp: this.waitingForIp,
      dnsActive: this.dnsActive,
      dnsMode: this.dnsMode,
      dnsError: this.dnsError,
      httpActive: this.httpActive,
      httpError: this.httpError,
      httpsRejectActive: this.httpsRejectActive,
      captivePopup: this.captivePopup,
      tvSafeMode: !this.captivePopup,
      probesServed: this.probesServed,
    };
  }
}

module.exports = HotspotKeepAlive;
