'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

class TunnelManager {
  constructor({ rootDir, httpPort }) {
    this.binPath = path.join(rootDir, 'bin', 'cloudflared.exe');
    this.httpPort = httpPort;
    this.proc = null;
    this.status = 'stopped'; // 'stopped' | 'starting' | 'running' | 'error'
    this.provider = null;    // 'cloudflare' | 'localhost.run'
    this.url = null;
    this.error = null;
    this.requirePin = true;
    this.pin = this._genPin();
    this.authToken = crypto.randomBytes(18).toString('hex');
    this.stopping = false;
  }

  _genPin() {
    return String(crypto.randomInt(1000, 10000));
  }

  isAvailable() {
    return fs.existsSync(this.binPath) || fs.existsSync('C:\\Windows\\System32\\OpenSSH\\ssh.exe');
  }

  isExternalRequest(req) {
    const h = req.headers || {};
    if (h['cf-connecting-ip'] || h['cf-ray'] || h['cf-visitor'] || h['x-forwarded-for'] || h['x-forwarded-host']) return true;
    const host = String(h.host || '').toLowerCase();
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
        out[k] = decodeURIComponent(v);
      }
    });
    return out;
  }

  verifyPin(inputPin) {
    const clean = String(inputPin || '').trim();
    if (clean.length !== this.pin.length) return false;
    try {
      return crypto.timingSafeEqual(Buffer.from(clean), Buffer.from(this.pin));
    } catch {
      return false;
    }
  }

  isAuthenticated(req, parsedUrl = null) {
    if (!this.requirePin) return true;
    const cookies = this._parseCookies(req);
    if (cookies.lan_extend_pin && cookies.lan_extend_pin === this.authToken) {
      return true;
    }
    if (parsedUrl && parsedUrl.searchParams) {
      const qPin = parsedUrl.searchParams.get('pin');
      if (qPin && this.verifyPin(qPin)) return true;
    }
    return false;
  }

  getAuthCookieHeader() {
    return `lan_extend_pin=${encodeURIComponent(this.authToken)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=43200`;
  }

  regeneratePin() {
    this.pin = this._genPin();
    this.authToken = crypto.randomBytes(18).toString('hex');
    return this.pin;
  }

  setRequirePin(flag) {
    this.requirePin = Boolean(flag);
  }

  _startCloudflare() {
    return new Promise((resolve) => {
      if (!fs.existsSync(this.binPath)) {
        return resolve({ ok: false, rateLimited: false, error: 'missing cloudflared.exe' });
      }
      let settled = false;
      let tail = '';
      const done = (res) => {
        if (!settled) {
          settled = true;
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
        const text = chunk.toString('utf8');
        tail = (tail + text).slice(-1600);
        const m = text.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/i);
        if (m && !this.url) {
          this.url = m[0];
          this.provider = 'cloudflare';
          this.status = 'running';
          this.error = null;
          done({ ok: true });
        }
      };

      proc.stdout.on('data', onOut);
      proc.stderr.on('data', onOut);

      proc.on('exit', (code) => {
        if (this.proc === proc) this.proc = null;
        if (this.stopping) {
          this.status = 'stopped';
          this.url = null;
          return done({ ok: false, stopped: true });
        }
        const rateLimited = /429|too many requests|tunnelstore/i.test(tail);
        if (!settled) {
          done({ ok: false, rateLimited, error: tail.split(/\r?\n/).filter(Boolean).slice(-2).join(' | ') || `exit ${code}` });
        } else {
          this.status = 'error';
          this.url = null;
          this.error = `Cloudflare Tunnel หลุดการเชื่อมต่อ (code ${code})`;
        }
      });

      setTimeout(() => {
        if (!settled) {
          try { proc.kill('SIGKILL'); } catch {}
          done({ ok: false, rateLimited: /429/i.test(tail), error: 'Cloudflare Tunnel timeout' });
        }
      }, 9000);
    });
  }

  _startLocalhostRunFallback() {
    return new Promise((resolve) => {
      const sshBin = fs.existsSync('C:\\Windows\\System32\\OpenSSH\\ssh.exe')
        ? 'C:\\Windows\\System32\\OpenSSH\\ssh.exe'
        : 'ssh.exe';
      let settled = false;
      let tail = '';
      const done = (res) => {
        if (!settled) {
          settled = true;
          resolve(res);
        }
      };

      const proc = spawn(
        sshBin,
        [
          '-o', 'StrictHostKeyChecking=no',
          '-o', 'UserKnownHostsFile=NUL',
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
        const text = chunk.toString('utf8');
        tail = (tail + text).slice(-1600);
        const m = text.match(/https:\/\/[a-z0-9-]+\.lhr\.life/i);
        if (m && !this.url) {
          this.url = m[0];
          this.provider = 'localhost.run';
          this.status = 'running';
          this.error = null;
          done({ ok: true });
        }
      };

      proc.stdout.on('data', onOut);
      proc.stderr.on('data', onOut);

      proc.on('exit', (code) => {
        if (this.proc === proc) this.proc = null;
        if (this.stopping) {
          this.status = 'stopped';
          this.url = null;
          return done({ ok: false, stopped: true });
        }
        if (!settled) {
          done({ ok: false, error: tail.split(/\r?\n/).filter(Boolean).slice(-2).join(' | ') || `ssh exit ${code}` });
        } else {
          this.status = 'error';
          this.url = null;
          this.error = `Fallback Tunnel (localhost.run) หลุดการเชื่อมต่อ (code ${code})`;
        }
      });

      setTimeout(() => {
        if (!settled) {
          try { proc.kill('SIGKILL'); } catch {}
          done({ ok: false, error: 'localhost.run timeout' });
        }
      }, 10000);
    });
  }

  async start() {
    if (this.proc) return this.getStatus();
    if (!this.isAvailable()) {
      this.status = 'error';
      this.error = 'ไม่พบ bin/cloudflared.exe หรือ ssh.exe';
      return this.getStatus();
    }

    this.stopping = false;
    this.status = 'starting';
    this.provider = null;
    this.url = null;
    this.error = null;

    // 1. Try Cloudflare Quick Tunnel first
    const cfRes = await this._startCloudflare();
    if (cfRes.ok || this.stopping) return this.getStatus();

    // 2. If Cloudflare rate-limits (HTTP 429 on shared CG-NAT IPs) or fails, auto-fallback to localhost.run via built-in ssh.exe!
    const fbRes = await this._startLocalhostRunFallback();
    if (fbRes.ok || this.stopping) return this.getStatus();

    this.status = 'error';
    this.url = null;
    this.error = cfRes.rateLimited
      ? `Cloudflare ติด Rate Limit ชั่วคราว (429) และ Fallback ไม่สำเร็จ: ${fbRes.error} — ลองกดเปิดใหม่อีกครั้งใน 1-2 นาที`
      : `เปิด Tunnel ไม่สำเร็จ: ${cfRes.error}`;
    return this.getStatus();
  }

  stop() {
    this.stopping = true;
    if (this.proc) {
      try {
        this.proc.kill('SIGKILL');
      } catch {}
      this.proc = null;
    }
    this.status = 'stopped';
    this.provider = null;
    this.url = null;
    this.error = null;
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
    const safeNext = String(nextPath || '/').replace(/[^a-zA-Z0-9/_?=&-]/g, '');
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
      if(r.ok&&d.ok){location.replace(${JSON.stringify(safeNext || '/')});}
      else{err.textContent=d.error||'รหัส PIN ไม่ถูกต้อง';p.select();}
    });
  </script>
</body>
</html>`;
  }
}

module.exports = TunnelManager;
