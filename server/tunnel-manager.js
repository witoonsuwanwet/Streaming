'use strict';

const crypto = require('crypto');
const fs = require('fs');
const https = require('https');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

class TunnelManager {
  constructor({ rootDir, httpPort, onStatusChange = null, tunnelToken = '', tunnelCustomUrl = '' }) {
    this.binPath = path.join(rootDir, 'bin', 'cloudflared.exe');
    this.httpPort = httpPort;
    this.onStatusChange = onStatusChange;
    this.proc = null;
    this.status = 'stopped'; // 'stopped' | 'starting' | 'running' | 'reconnecting' | 'error'
    this.provider = null;    // 'cloudflare' | 'localhost.run'
    this.protocol = null;    // 'quic' | 'http2' | 'ssh'
    this.url = null;
    this.shortUrl = null;
    this.shortProvider = null;
    this.shortening = false;
    this.error = null;
    this.requirePin = true;
    this.pin = this._genPin();
    this.authToken = crypto.randomBytes(18).toString('hex');
    this.stopping = false;
    this._gen = 0;
    this._startPromise = null;
    this._availableCache = null;
    this._pinFailures = new Map(); // key -> { count, lockedUntil }
    this.autoReconnect = true;
    this.reconnecting = false;
    this.reconnectAttempt = 0;
    this.reconnectTimer = null;
    this.tunnelToken = String(tunnelToken || '').trim();
    this.tunnelCustomUrl = String(tunnelCustomUrl || '').trim().replace(/\/+$/, '');
  }

  _genPin() {
    return String(crypto.randomInt(1000, 10000));
  }

  _emitStatusChange() {
    if (typeof this.onStatusChange === 'function') {
      try { this.onStatusChange(this.status === 'running', this.getStatus()); } catch {}
    }
  }

  hasCloudflared() {
    return fs.existsSync(this.binPath);
  }

  isAvailable(forceRefresh = false) {
    if (!forceRefresh && this._availableCache !== null) {
      return this._availableCache;
    }
    this._availableCache =
      fs.existsSync(this.binPath) || fs.existsSync('C:\\Windows\\System32\\OpenSSH\\ssh.exe');
    return this._availableCache;
  }

  isExternalRequest(req) {
    const h = req.headers || {};
    if (h['cf-connecting-ip'] || h['cf-ray'] || h['cf-visitor'] || h['x-forwarded-for'] || h['x-forwarded-host']) return true;
    const host = String(h.host || '').toLowerCase().split(':')[0];
    if (host.endsWith('.trycloudflare.com') || host.endsWith('.lhr.life') || host.endsWith('.localhost.run')) return true;
    if (this.tunnelCustomUrl) {
      try {
        const customHost = new URL(this.tunnelCustomUrl).hostname.toLowerCase();
        if (customHost && host === customHost) return true;
      } catch {}
    }
    return false;
  }

  getRealClientIp(req) {
    const h = (req && req.headers) || {};
    if (this.isExternalRequest(req)) {
      const cfIp = h['cf-connecting-ip'];
      if (cfIp && String(cfIp).trim()) return String(cfIp).trim().slice(0, 64);
      const xff = h['x-forwarded-for'];
      if (xff && String(xff).trim()) return String(xff).split(',')[0].trim().slice(0, 64);
    }
    const raw = (req && req.socket && req.socket.remoteAddress) || 'unknown';
    return String(raw).replace(/^::ffff:/, '').slice(0, 64);
  }

  _parseCookies(req) {
    const out = {};
    const raw = (req.headers && req.headers.cookie) || '';
    raw.split(';').forEach((part) => {
      const idx = part.indexOf('=');
      if (idx > 0) {
        const k = part.slice(0, idx).trim();
        const v = part.slice(idx + 1).trim();
        try {
          out[k] = decodeURIComponent(v);
        } catch {
          out[k] = v;
        }
      }
    });
    return out;
  }

  _clientKey(req) {
    const h = (req && req.headers) || {};
    const cfIp = h['cf-connecting-ip'];
    const xff = h['x-forwarded-for'];
    const ip = cfIp || (xff ? String(xff).split(',')[0].trim() : '') || (req && req.socket && req.socket.remoteAddress) || 'unknown';
    return String(ip).slice(0, 64);
  }

  checkPinRateLimit(req) {
    const key = this._clientKey(req);
    const rec = this._pinFailures.get(key);
    if (!rec) return { allowed: true, retryAfterSec: 0 };
    const now = Date.now();
    if (rec.lockedUntil && now < rec.lockedUntil) {
      return { allowed: false, retryAfterSec: Math.ceil((rec.lockedUntil - now) / 1000) };
    }
    return { allowed: true, retryAfterSec: 0 };
  }

  recordPinResult(req, ok) {
    const key = this._clientKey(req);
    if (ok) {
      this._pinFailures.delete(key);
      return;
    }
    // Bound map size to prevent memory abuse
    if (this._pinFailures.size > 500) {
      const oldestKey = this._pinFailures.keys().next().value;
      if (oldestKey) this._pinFailures.delete(oldestKey);
    }
    const prev = this._pinFailures.get(key) || { count: 0, lockedUntil: 0 };
    const count = prev.count + 1;
    let lockedUntil = 0;
    if (count >= 5) {
      const exponent = Math.min(4, Math.floor((count - 5) / 2));
      const lockMs = 60 * 1000 * Math.pow(2, exponent); // 60s -> 120s -> 240s -> 480s -> 960s
      lockedUntil = Date.now() + lockMs;
    }
    this._pinFailures.set(key, { count, lockedUntil });
  }

  _timingSafeEquals(a, b) {
    const sa = String(a || '');
    const sb = String(b || '');
    if (sa.length !== sb.length || sa.length === 0) return false;
    try {
      return crypto.timingSafeEqual(Buffer.from(sa), Buffer.from(sb));
    } catch {
      return false;
    }
  }

  verifyPin(inputPin) {
    const clean = String(inputPin || '').trim();
    return this._timingSafeEquals(clean, this.pin);
  }

  isAuthenticated(req, parsedUrl = null) {
    if (!this.requirePin) return true;
    const cookies = this._parseCookies(req);
    if (cookies.lan_extend_pin && this._timingSafeEquals(cookies.lan_extend_pin, this.authToken)) {
      return true;
    }
    if (parsedUrl && parsedUrl.searchParams) {
      const qPin = parsedUrl.searchParams.get('pin');
      if (qPin) {
        const limit = this.checkPinRateLimit(req);
        if (!limit.allowed) return false;
        const ok = this.verifyPin(qPin);
        this.recordPinResult(req, ok);
        if (ok) return true;
      }
    }
    return false;
  }

  getAuthCookieHeader(req = null) {
    const isHttps =
      req &&
      (this.isExternalRequest(req) ||
        String((req.headers && req.headers['x-forwarded-proto']) || '').toLowerCase() === 'https');
    return `lan_extend_pin=${encodeURIComponent(this.authToken)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=43200${isHttps ? '; Secure' : ''}`;
  }

  regeneratePin() {
    this.pin = this._genPin();
    this.authToken = crypto.randomBytes(18).toString('hex');
    this._pinFailures.clear();
    return this.pin;
  }

  setRequirePin(flag) {
    this.requirePin = Boolean(flag);
  }

  _fetchShortEndpoint(endpointUrl, timeoutMs = 4500) {
    return new Promise((resolve) => {
      let settled = false;
      const done = (val) => {
        if (!settled) {
          settled = true;
          resolve(val);
        }
      };
      try {
        const req = https.get(
          endpointUrl,
          {
            timeout: timeoutMs,
            headers: { 'User-Agent': 'LanExtendTV/1.0' },
          },
          (res) => {
            if (res.statusCode !== 200) {
              res.resume();
              return done(null);
            }
            const chunks = [];
            let total = 0;
            res.on('data', (c) => {
              total += c.length;
              if (total <= 512) chunks.push(c);
            });
            res.on('end', () => {
              const text = Buffer.concat(chunks).toString('utf8').trim();
              if (/^https:\/\/[^\s<>"]{4,64}$/i.test(text)) {
                done(text);
              } else {
                done(null);
              }
            });
            res.on('error', () => done(null));
          }
        );
        req.on('timeout', () => { req.destroy(); done(null); });
        req.on('error', () => done(null));
      } catch {
        done(null);
      }
    });
  }

  async createShortUrl(targetUrl = this.url, { gen = this._gen } = {}) {
    const clean = String(targetUrl || '').trim();
    if (!/^https:\/\/[^\s]+$/i.test(clean)) return null;
    if (this.shortening) return this.shortUrl;
    this.shortening = true;
    try {
      const encoded = encodeURIComponent(clean);
      const providers = [
        { name: 'is.gd', url: `https://is.gd/create.php?format=simple&url=${encoded}` },
        { name: 'v.gd', url: `https://v.gd/create.php?format=simple&url=${encoded}` },
        { name: 'tinyurl', url: `https://tinyurl.com/api-create.php?url=${encoded}` },
      ];
      for (const p of providers) {
        if (this.stopping || this._gen !== gen || this.url !== clean) return null;
        const short = await this._fetchShortEndpoint(p.url, 4500);
        if (short && !this.stopping && this._gen === gen && this.url === clean) {
          this.shortUrl = short;
          this.shortProvider = p.name;
          this._emitStatusChange();
          return short;
        }
      }
      return null;
    } finally {
      this.shortening = false;
    }
  }

  _scheduleReconnect(prevGen, reason) {
    if (!this.autoReconnect || this.stopping || this._gen !== prevGen) return;
    clearTimeout(this.reconnectTimer);
    this.reconnecting = true;
    this.reconnectAttempt = Math.min(this.reconnectAttempt + 1, 10);
    const delayMs = Math.min(30000, 3000 * Math.pow(1.6, this.reconnectAttempt - 1));
    this.status = 'reconnecting';
    this.url = null;
    this.shortUrl = null;
    this.shortProvider = null;
    this.error = `${reason} — กำลังเชื่อมต่อใหม่อัตโนมัติใน ${Math.round(delayMs / 1000)} วิ (ครั้งที่ ${this.reconnectAttempt})`;
    this._emitStatusChange();
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.stopping || this._gen !== prevGen) return;
      this.start({ isReconnect: true }).catch(() => {});
    }, delayMs);
  }

  _startCloudflare(gen, protocol = 'quic') {
    return new Promise((resolve) => {
      if (!fs.existsSync(this.binPath)) {
        return resolve({ ok: false, rateLimited: false, quicBlocked: false, error: 'missing cloudflared.exe' });
      }
      let settled = false;
      let tail = '';
      let timer = null;
      const done = (res) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve(res);
        }
      };

      const useNamed = Boolean(this.tunnelToken);
      const args = useNamed
        ? ['tunnel', 'run', '--no-autoupdate', '--protocol', protocol, '--token', this.tunnelToken]
        : ['tunnel', '--url', `http://127.0.0.1:${this.httpPort}`, '--no-autoupdate', '--protocol', protocol];

      const proc = spawn(
        this.binPath,
        args,
        { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }
      );
      this.proc = proc;

      const onOut = (chunk) => {
        if (this._gen !== gen || this.proc !== proc) return;
        const text = chunk.toString('utf8');
        tail = (tail + text).slice(-3000);
        if (useNamed) {
          if (/Registered tunnel connection/i.test(tail) && this.status !== 'running') {
            this.url = this.tunnelCustomUrl || null;
            this.provider = 'cloudflare-named';
            this.protocol = protocol;
            this.status = 'running';
            this.reconnecting = false;
            this.reconnectAttempt = 0;
            this.error = this.url ? null : 'Named Tunnel ทำงานแล้ว (ระบุ customUrl ใน settings.json เพื่อให้แสดงลิงก์/QR)';
            this._emitStatusChange();
            done({ ok: true });
          }
        } else {
          const m = tail.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/i);
          if (m && !this.url) {
            this.url = m[0];
            this.shortUrl = null;
            this.shortProvider = null;
            this.provider = 'cloudflare';
            this.protocol = protocol;
            this.status = 'running';
            this.reconnecting = false;
            this.reconnectAttempt = 0;
            this.error = null;
            this._emitStatusChange();
            // Auto-generate easy-to-type shortlink in background (without PIN for safety!)
            this.createShortUrl(this.url, { gen }).catch(() => {});
            done({ ok: true });
          }
        }
        // Fail fast on QUIC UDP 7844 firewall blocks so we immediately retry with --protocol http2 (TCP 443)
        if (!settled && protocol === 'quic' && /failed to dial to edge with quic|no recent network activity|failed to accept quic/i.test(tail)) {
          if (this.proc === proc) this.proc = null;
          try { proc.kill('SIGKILL'); } catch {}
          done({ ok: false, rateLimited: false, quicBlocked: true, error: 'QUIC/UDP 7844 blocked' });
        }
      };

      proc.stdout.on('data', onOut);
      proc.stderr.on('data', onOut);

      proc.on('error', (err) => {
        if (this.proc === proc) this.proc = null;
        if (this._gen !== gen) return done({ ok: false, stopped: true });
        done({ ok: false, rateLimited: false, quicBlocked: false, error: err.message });
      });

      proc.on('exit', (code) => {
        const wasCurrent = this.proc === proc && this._gen === gen;
        if (this.proc === proc) this.proc = null;
        if (!wasCurrent || this.stopping) {
          return done({ ok: false, stopped: true });
        }
        const rateLimited = /429|too many requests|tunnelstore/i.test(tail);
        const quicBlocked = protocol === 'quic' && /quic|udp|timeout|no recent network/i.test(tail);
        if (!settled) {
          done({
            ok: false,
            rateLimited,
            quicBlocked,
            error: tail.split(/\r?\n/).filter(Boolean).slice(-2).join(' | ') || `exit ${code}`,
          });
        } else {
          const msg = `Cloudflare Tunnel (${protocol.toUpperCase()}) หลุดการเชื่อมต่อ (code ${code})`;
          if (this.autoReconnect) {
            this._scheduleReconnect(gen, msg);
          } else {
            this.status = 'error';
            this.url = null;
            this.error = msg;
            this._emitStatusChange();
          }
        }
      });

      const timeoutMs = protocol === 'quic' ? 12000 : 16000;
      timer = setTimeout(() => {
        if (!settled) {
          if (this.proc === proc) this.proc = null;
          try { proc.kill('SIGKILL'); } catch {}
          done({
            ok: false,
            rateLimited: /429/i.test(tail),
            quicBlocked: protocol === 'quic',
            error: `Cloudflare Tunnel (${protocol}) timeout`,
          });
        }
      }, timeoutMs);
    });
  }

  _startLocalhostRunFallback(gen) {
    return new Promise((resolve) => {
      const sshBin = fs.existsSync('C:\\Windows\\System32\\OpenSSH\\ssh.exe')
        ? 'C:\\Windows\\System32\\OpenSSH\\ssh.exe'
        : 'ssh.exe';
      let settled = false;
      let tail = '';
      let timer = null;
      const done = (res) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve(res);
        }
      };

      const proc = spawn(
        sshBin,
        [
          '-o', 'StrictHostKeyChecking=no',
          '-o', `UserKnownHostsFile=${os.devNull}`,
          '-o', 'ServerAliveInterval=20',
          '-o', 'ServerAliveCountMax=3',
          '-o', 'ExitOnForwardFailure=yes',
          '-T',
          '-R', `80:127.0.0.1:${this.httpPort}`,
          'nokey@localhost.run',
        ],
        { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }
      );
      this.proc = proc;

      const onOut = (chunk) => {
        if (this._gen !== gen || this.proc !== proc) return;
        const text = chunk.toString('utf8');
        tail = (tail + text).slice(-2000);
        const m = tail.match(/https:\/\/[a-z0-9-]+\.lhr\.life/i);
        if (m && !this.url) {
          this.url = m[0];
          this.shortUrl = null;
          this.shortProvider = null;
          this.provider = 'localhost.run';
          this.protocol = 'ssh';
          this.status = 'running';
          this.reconnecting = false;
          this.reconnectAttempt = 0;
          this.error = null;
          this._emitStatusChange();
          this.createShortUrl(this.url, { gen }).catch(() => {});
          done({ ok: true });
        }
      };

      proc.stdout.on('data', onOut);
      proc.stderr.on('data', onOut);

      proc.on('error', (err) => {
        if (this.proc === proc) this.proc = null;
        if (this._gen !== gen) return done({ ok: false, stopped: true });
        done({ ok: false, error: err.message });
      });

      proc.on('exit', (code) => {
        const wasCurrent = this.proc === proc && this._gen === gen;
        if (this.proc === proc) this.proc = null;
        if (!wasCurrent || this.stopping) {
          return done({ ok: false, stopped: true });
        }
        if (!settled) {
          done({ ok: false, error: tail.split(/\r?\n/).filter(Boolean).slice(-2).join(' | ') || `ssh exit ${code}` });
        } else {
          const msg = `Fallback Tunnel (localhost.run) หลุดการเชื่อมต่อ (code ${code})`;
          if (this.autoReconnect) {
            this._scheduleReconnect(gen, msg);
          } else {
            this.status = 'error';
            this.url = null;
            this.error = msg;
            this._emitStatusChange();
          }
        }
      });

      timer = setTimeout(() => {
        if (!settled) {
          if (this.proc === proc) this.proc = null;
          try { proc.kill('SIGKILL'); } catch {}
          done({ ok: false, error: 'localhost.run timeout' });
        }
      }, 12000);
    });
  }

  async start({ isReconnect = false } = {}) {
    if (this._startPromise) return this._startPromise;
    if (this.proc && this.status === 'running') return this.getStatus();
    if (!this.isAvailable(true)) {
      this.status = 'error';
      this.error = 'ไม่พบ bin/cloudflared.exe หรือ ssh.exe';
      return this.getStatus();
    }

    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    const gen = ++this._gen;
    this.stopping = false;
    this.status = isReconnect ? 'reconnecting' : 'starting';
    this.provider = null;
    this.protocol = null;
    this.url = null;
    this.shortUrl = null;
    this.shortProvider = null;
    if (!isReconnect) {
      this.reconnectAttempt = 0;
      this.reconnecting = false;
      this.error = null;
    }

    this._startPromise = (async () => {
      try {
        // 1. Try Cloudflare Quick/Named Tunnel over QUIC first (lowest latency)
        const cfQuic = await this._startCloudflare(gen, 'quic');
        if (cfQuic.ok || this.stopping || this._gen !== gen) return this.getStatus();

        // 2. If UDP 7844 / QUIC is blocked by institutional/venue firewall (and not 429 rate-limited), auto-retry over HTTP/2 (TCP 443)!
        let lastCfErr = cfQuic;
        if (!cfQuic.rateLimited && this.hasCloudflared()) {
          const cfH2 = await this._startCloudflare(gen, 'http2');
          if (cfH2.ok || this.stopping || this._gen !== gen) return this.getStatus();
          lastCfErr = cfH2;
        }

        // 3. Only if Cloudflare failed (e.g. HTTP 429 on shared CG-NAT or missing cloudflared.exe), fallback to localhost.run SSH
        if (!this.tunnelToken) {
          const fbRes = await this._startLocalhostRunFallback(gen);
          if (fbRes.ok || this.stopping || this._gen !== gen) return this.getStatus();

          const errMsg = lastCfErr.rateLimited
            ? `Cloudflare ติด Rate Limit ชั่วคราว (429) และ Fallback ไม่สำเร็จ: ${fbRes.error}`
            : `เปิด Tunnel ไม่สำเร็จ: ${lastCfErr.error}`;
          if (isReconnect && this.autoReconnect) {
            this._scheduleReconnect(gen, errMsg);
          } else {
            this.status = 'error';
            this.url = null;
            this.error = errMsg;
            this._emitStatusChange();
          }
          return this.getStatus();
        }

        const errMsg = `เปิด Named Cloudflare Tunnel ไม่สำเร็จ: ${lastCfErr.error}`;
        if (isReconnect && this.autoReconnect) {
          this._scheduleReconnect(gen, errMsg);
        } else {
          this.status = 'error';
          this.url = null;
          this.error = errMsg;
          this._emitStatusChange();
        }
        return this.getStatus();
      } finally {
        this._startPromise = null;
      }
    })();

    return this._startPromise;
  }

  stop() {
    this._gen++;
    this.stopping = true;
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this.reconnecting = false;
    this.reconnectAttempt = 0;
    const oldProc = this.proc;
    this.proc = null;
    if (oldProc) {
      try {
        oldProc.kill('SIGKILL');
      } catch {}
    }
    const wasActive = this.status === 'running' || this.status === 'reconnecting';
    this.status = 'stopped';
    this.provider = null;
    this.protocol = null;
    this.url = null;
    this.shortUrl = null;
    this.shortProvider = null;
    this.shortening = false;
    this.error = null;
    if (wasActive) this._emitStatusChange();
  }

  getStatus() {
    return {
      available: this.isAvailable(),
      hasCloudflared: this.hasCloudflared(),
      status: this.status,
      provider: this.provider,
      protocol: this.protocol,
      url: this.url,
      shortUrl: this.shortUrl,
      shortProvider: this.shortProvider,
      shortening: this.shortening,
      mirrorUrl: this.url ? `${this.url}/mirror` : null,
      pin: this.pin,
      requirePin: this.requirePin,
      reconnecting: this.reconnecting,
      reconnectAttempt: this.reconnectAttempt,
      error: this.error,
    };
  }

  renderPinGateHtml(nextPath = '/') {
    let safeNext = String(nextPath || '/').replace(/[^a-zA-Z0-9/_?=&-]/g, '');
    if (!/^\/(?!\/)/.test(safeNext)) safeNext = '/';
    return `<!DOCTYPE html>
<html lang="th">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>LAN Extend Online — ใส่รหัส PIN</title>
  <style>
    *{box-sizing:border-box;margin:0;padding:0}
    body{min-height:100vh;display:flex;align-items:center;justify-content:center;background:#09090b;color:#fafafa;font-family:system-ui,-apple-system,'Segoe UI',sans-serif;padding:20px}
    .box{width:100%;max-width:360px;background:#111114;border:1px solid #27272a;border-radius:14px;padding:28px 24px;text-align:center}
    h1{font-size:18px;font-weight:600;margin-bottom:6px}
    p{font-size:13px;color:#a1a1aa;margin-bottom:20px;line-height:1.5}
    input{width:100%;height:52px;background:#09090b;border:1.5px solid #3f3f46;border-radius:10px;color:#fafafa;font-size:26px;letter-spacing:10px;text-align:center;font-family:ui-monospace,Consolas,monospace;margin-bottom:14px}
    input:focus{outline:none;border-color:#fafafa}
    button{width:100%;height:44px;background:#fafafa;color:#09090b;border:none;border-radius:10px;font-size:14px;font-weight:600;cursor:pointer}
    button:hover{background:#e4e4e7}
    .err{color:#fca5a5;font-size:12.5px;min-height:18px;margin-top:10px}
  </style>
</head>
<body>
  <form class="box" id="f">
    <h1>LAN Extend Online</h1>
    <p>กรอกรหัส PIN 4 หลักที่แสดงบนหน้า Admin เครื่องหลักเพื่อเข้าดูหน้าจอ</p>
    <input id="pin" type="tel" inputmode="numeric" maxlength="6" autocomplete="one-time-code" placeholder="••••" autofocus required>
    <button type="submit">เข้าสู่ระบบ</button>
    <div class="err" id="err"></div>
  </form>
  <script>
    const f=document.getElementById('f'),p=document.getElementById('pin'),err=document.getElementById('err');
    f.addEventListener('submit',async(e)=>{
      e.preventDefault();
      err.textContent='';
      const r=await fetch('/api/tunnel/auth',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({pin:p.value.trim()})});
      const d=await r.json().catch(()=>({}));
      if(r.ok&&d.ok){location.replace(${JSON.stringify(safeNext)});}
      else{err.textContent=d.error||'รหัส PIN ไม่ถูกต้อง';p.select();}
    });
  </script>
</body>
</html>`;
  }
}

module.exports = TunnelManager;
