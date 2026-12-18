'use strict';

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

class TunnelManager {
  constructor({ rootDir, httpPort, onStatusChange = null }) {
    this.binPath = path.join(rootDir, 'bin', 'cloudflared.exe');
    this.httpPort = httpPort;
    this.onStatusChange = onStatusChange;
    this.proc = null;
    this.status = 'stopped'; // 'stopped' | 'starting' | 'running' | 'error'
    this.provider = null;    // 'cloudflare' | 'localhost.run'
    this.url = null;
    this.error = null;
    this.requirePin = true;
    this.pin = this._genPin();
    this.authToken = crypto.randomBytes(18).toString('hex');
    this.stopping = false;
    this._gen = 0;
    this._startPromise = null;
    this._availableCache = null;
    this._pinFailures = new Map(); // key -> { count, lockedUntil }
  }

  _genPin() {
    return String(crypto.randomInt(1000, 10000));
  }

  _emitStatusChange() {
    if (typeof this.onStatusChange === 'function') {
      try { this.onStatusChange(this.status === 'running', this.getStatus()); } catch {}
    }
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
    return false;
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

  _startCloudflare(gen) {
    return new Promise((resolve) => {
      if (!fs.existsSync(this.binPath)) {
        return resolve({ ok: false, rateLimited: false, error: 'missing cloudflared.exe' });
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

      const proc = spawn(
        this.binPath,
        ['tunnel', '--url', `http://127.0.0.1:${this.httpPort}`, '--no-autoupdate'],
        { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }
      );
      this.proc = proc;

      const onOut = (chunk) => {
        if (this._gen !== gen || this.proc !== proc) return;
        const text = chunk.toString('utf8');
        tail = (tail + text).slice(-2000);
        const m = tail.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/i);
        if (m && !this.url) {
          this.url = m[0];
          this.provider = 'cloudflare';
          this.status = 'running';
          this.error = null;
          this._emitStatusChange();
          done({ ok: true });
        }
      };

      proc.stdout.on('data', onOut);
      proc.stderr.on('data', onOut);

      proc.on('error', (err) => {
        if (this.proc === proc) this.proc = null;
        if (this._gen !== gen) return done({ ok: false, stopped: true });
        done({ ok: false, rateLimited: false, error: err.message });
      });

      proc.on('exit', (code) => {
        const wasCurrent = this.proc === proc && this._gen === gen;
        if (this.proc === proc) this.proc = null;
        if (!wasCurrent || this.stopping) {
          return done({ ok: false, stopped: true });
        }
        const rateLimited = /429|too many requests|tunnelstore/i.test(tail);
        if (!settled) {
          done({ ok: false, rateLimited, error: tail.split(/\r?\n/).filter(Boolean).slice(-2).join(' | ') || `exit ${code}` });
        } else {
          this.status = 'error';
          this.url = null;
          this.error = `Cloudflare Tunnel หลุดการเชื่อมต่อ (code ${code})`;
          this._emitStatusChange();
        }
      });

      timer = setTimeout(() => {
        if (!settled) {
          if (this.proc === proc) this.proc = null;
          try { proc.kill('SIGKILL'); } catch {}
          done({ ok: false, rateLimited: /429/i.test(tail), error: 'Cloudflare Tunnel timeout' });
        }
      }, 9000);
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
          '-o', 'ServerAliveInterval=30',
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
          this.provider = 'localhost.run';
          this.status = 'running';
          this.error = null;
          this._emitStatusChange();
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
          this.status = 'error';
          this.url = null;
          this.error = `Fallback Tunnel (localhost.run) หลุดการเชื่อมต่อ (code ${code})`;
          this._emitStatusChange();
        }
      });

      timer = setTimeout(() => {
        if (!settled) {
          if (this.proc === proc) this.proc = null;
          try { proc.kill('SIGKILL'); } catch {}
          done({ ok: false, error: 'localhost.run timeout' });
        }
      }, 10000);
    });
  }

  async start() {
    if (this._startPromise) return this._startPromise;
    if (this.proc && this.status === 'running') return this.getStatus();
    if (!this.isAvailable(true)) {
      this.status = 'error';
      this.error = 'ไม่พบ bin/cloudflared.exe หรือ ssh.exe';
      return this.getStatus();
    }

    const gen = ++this._gen;
    this.stopping = false;
    this.status = 'starting';
    this.provider = null;
    this.url = null;
    this.error = null;

    this._startPromise = (async () => {
      try {
        // 1. Try Cloudflare Quick Tunnel first
        const cfRes = await this._startCloudflare(gen);
        if (cfRes.ok || this.stopping || this._gen !== gen) return this.getStatus();

        // 2. If Cloudflare rate-limits (HTTP 429 on shared CG-NAT IPs) or fails, auto-fallback to localhost.run via built-in ssh.exe!
        const fbRes = await this._startLocalhostRunFallback(gen);
        if (fbRes.ok || this.stopping || this._gen !== gen) return this.getStatus();

        this.status = 'error';
        this.url = null;
        this.error = cfRes.rateLimited
          ? `Cloudflare ติด Rate Limit ชั่วคราว (429) และ Fallback ไม่สำเร็จ: ${fbRes.error} — ลองกดเปิดใหม่อีกครั้งใน 1-2 นาที`
          : `เปิด Tunnel ไม่สำเร็จ: ${cfRes.error}`;
        this._emitStatusChange();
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
    const oldProc = this.proc;
    this.proc = null;
    if (oldProc) {
      try {
        oldProc.kill('SIGKILL');
      } catch {}
    }
    const wasRunning = this.status === 'running';
    this.status = 'stopped';
    this.provider = null;
    this.url = null;
    this.error = null;
    if (wasRunning) this._emitStatusChange();
  }

  getStatus() {
    return {
      available: this.isAvailable(),
      status: this.status,
      provider: this.provider,
      url: this.url,
      mirrorUrl: this.url ? `${this.url}/mirror` : null,
      pin: this.pin,
      requirePin: this.requirePin,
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
