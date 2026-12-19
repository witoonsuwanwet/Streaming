'use strict';

const fs = require('fs');
const path = require('path');
const { spawn, execFile } = require('child_process');
const HotspotKeepAlive = require('./hotspot-keepalive');

class HotspotManager {
  constructor({ rootDir, httpPort, settings, onStatusChange = null }) {
    this.scriptPath = path.join(rootDir, 'scripts', 'offline-hotspot.ps1');
    this.httpPort = httpPort;
    this.settings = settings;
    this.onStatusChange = typeof onStatusChange === 'function' ? onStatusChange : null;
    this.proc = null;
    this.status = 'stopped'; // 'stopped' | 'starting' | 'running' | 'error'
    this.ssid = (settings.hotspot && settings.hotspot.ssid) || 'LAN-Extend-TV';
    this.password = (settings.hotspot && settings.hotspot.password) || '12345678';
    // Default FALSE (TV-Safe Silent 204 Mode) so Android TV / Google TV never gets kicked off offline Wi-Fi!
    this.captivePopup = Boolean(settings.hotspot && settings.hotspot.captivePopup === true);
    this.ip = null;
    this.error = null;
    this.stopping = false;
    this._gen = 0;
    this._retryCount = 0;
    this._runningSince = 0;
    this.restartTimer = null;
    this.keepAlive = new HotspotKeepAlive({
      appPort: httpPort,
      captivePopup: this.captivePopup,
    });
    // Clean any leftover ICS hosts entries from an earlier unexpected crash
    this.keepAlive.cleanupHostsFallback(false);
  }

  _emitStatusChange() {
    if (!this.onStatusChange) return;
    try {
      this.onStatusChange(this.getStatus());
    } catch {}
  }

  isAvailable() {
    return fs.existsSync(this.scriptPath);
  }

  setCaptivePopup(enabled) {
    this.captivePopup = Boolean(enabled);
    this.keepAlive.setCaptivePopup(this.captivePopup);
  }

  markClientValidated(ip) {
    this.keepAlive.markClientValidated(ip);
  }

  start(opts = {}) {
    if (opts.ssid && typeof opts.ssid === 'string') {
      const cleanSsid = opts.ssid.trim().replace(/[^\w\-. ]/g, '').slice(0, 30);
      if (cleanSsid.length >= 2) this.ssid = cleanSsid;
    }
    if (opts.password && typeof opts.password === 'string') {
      const cleanPw = opts.password.trim().slice(0, 63);
      if (/^[\x20-\x7E]{8,63}$/.test(cleanPw)) this.password = cleanPw;
    }
    if (typeof opts.captivePopup === 'boolean') {
      this.setCaptivePopup(opts.captivePopup);
    }

    if (this.proc) {
      if (opts.restart) {
        this.stop();
      } else {
        return Promise.resolve(this.getStatus());
      }
    }

    if (!this.isAvailable()) {
      this.status = 'error';
      this.error = 'ไม่พบ scripts/offline-hotspot.ps1';
      return Promise.resolve(this.getStatus());
    }

    const gen = ++this._gen;
    this.stopping = false;
    this.status = 'starting';
    this.ip = null;
    this.error = null;

    return new Promise((resolve) => {
      let settled = false;
      let startTimer = null;
      const done = () => {
        if (!settled) {
          settled = true;
          clearTimeout(startTimer);
          resolve(this.getStatus());
        }
      };

      // Pass SSID/Password via environment variables instead of CLI args (avoids quoting/dash parsing bugs & hides password from process list)
      const proc = spawn(
        'powershell.exe',
        [
          '-NoProfile',
          '-ExecutionPolicy', 'Bypass',
          '-File', this.scriptPath,
        ],
        {
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
          env: {
            ...process.env,
            LAN_HOTSPOT_SSID: this.ssid,
            LAN_HOTSPOT_PASS: this.password,
          },
        }
      );
      this.proc = proc;
      if (proc.stdin) proc.stdin.on('error', () => {});

      let buf = '';
      let errTail = '';
      proc.stdout.on('data', (chunk) => {
        if (this._gen !== gen || this.proc !== proc) return;
        buf += chunk.toString('utf8');
        const lines = buf.split(/\r?\n/);
        buf = lines.pop() || '';
        for (const line of lines) {
          const t = line.trim();
          if (t.startsWith('@HOTSPOT_STATE ')) {
            try {
              const st = JSON.parse(t.slice(15));
              if (st.status) this.status = st.status;
              if (st.ip) this.ip = st.ip;
              if (st.error) this.error = st.error;
              if (this.status === 'running') {
                this._runningSince = Date.now();
                this.keepAlive.start(this.ip || '192.168.137.1');
                this._emitStatusChange();
                done();
              } else if (this.status === 'error') {
                this.keepAlive.stop();
                this._emitStatusChange();
                done();
              }
            } catch {}
          } else if (t) {
            errTail = (errTail + ' ' + t).slice(-600);
          }
        }
      });

      proc.stderr.on('data', (c) => {
        if (this._gen !== gen || this.proc !== proc) return;
        errTail = (errTail + ' ' + c.toString('utf8')).slice(-600);
      });

      proc.on('error', (err) => {
        if (this.proc === proc) this.proc = null;
        if (this._gen !== gen) return done();
        this.keepAlive.stop();
        this.status = 'error';
        this.error = `ไม่สามารถเริ่ม PowerShell Hotspot ได้: ${err.message}`;
        done();
      });

      proc.on('exit', (code) => {
        const isCurrent = this._gen === gen && this.proc === proc;
        if (this.proc === proc) this.proc = null;
        if (!isCurrent) return done();
        this.keepAlive.stop();
        if (this.stopping) {
          this.status = 'stopped';
          this.ip = null;
          this.error = null;
          this._emitStatusChange();
          done();
          return;
        }
        const wasRunning = this.status === 'running';
        const ranLong = wasRunning && (Date.now() - this._runningSince > 60000);
        if (ranLong) this._retryCount = 0;
        if (this.status !== 'error') {
          this.status = 'error';
          this.error = errTail.trim() || `Hotspot process exited (code ${code})`;
        }
        this._emitStatusChange();
        done();
        // Auto-recover with exponential backoff (capped at 5 retries) if SoftAP helper dropped after running
        if (wasRunning && !this.stopping && this._retryCount < 5) {
          this._retryCount++;
          const delayMs = Math.min(30000, 2500 * Math.pow(2, this._retryCount - 1));
          clearTimeout(this.restartTimer);
          this.restartTimer = setTimeout(() => {
            this.restartTimer = null;
            if (!this.stopping && !this.proc && this._gen === gen) {
              this.start();
            }
          }, delayMs);
        }
      });

      startTimer = setTimeout(() => {
        if (!settled && this._gen === gen) {
          if (this.proc === proc) {
            this._gracefulStopProc(proc);
            this.proc = null;
          }
          this.keepAlive.stop();
          this.status = 'error';
          if (!this.error) {
            this.error = errTail.trim() || `Timed out waiting for Wi-Fi Direct SoftAP`;
          }
          done();
        }
      }, 20000);
    });
  }

  _gracefulStopProc(proc) {
    if (!proc) return;
    // Signal offline-hotspot.ps1 via stdin EOF / STOP so its finally{} block re-enables Wi-Fi background scan!
    try {
      if (proc.stdin && proc.stdin.writable) {
        proc.stdin.write('STOP\n');
        proc.stdin.end();
      }
    } catch {}
    const pid = proc.pid;
    const killTimer = setTimeout(() => {
      if (proc.exitCode === null && !proc.killed) {
        if (pid && process.platform === 'win32') {
          execFile('taskkill', ['/T', '/F', '/PID', String(pid)], { timeout: 2500, windowsHide: true }, () => {});
        }
        try { proc.kill('SIGKILL'); } catch {}
      }
    }, 2500);
    if (killTimer.unref) killTimer.unref();
    proc.once('exit', () => clearTimeout(killTimer));
  }

  stop() {
    this._gen++;
    this.stopping = true;
    this._retryCount = 0;
    clearTimeout(this.restartTimer);
    this.restartTimer = null;
    this.keepAlive.stop();
    const oldProc = this.proc;
    this.proc = null;
    if (oldProc) {
      this._gracefulStopProc(oldProc);
    }
    this.status = 'stopped';
    this.ip = null;
    this.error = null;
  }

  getStatus() {
    const ip = this.ip || (this.status === 'running' ? '192.168.137.1' : null);
    const esc = (s) => String(s || '').replace(/([\\;,:"])/g, '\\$1');
    return {
      available: this.isAvailable(),
      status: this.status,
      ssid: this.ssid,
      password: this.password,
      captivePopup: this.captivePopup,
      ip,
      url: ip ? `http://${ip}:${this.httpPort}` : null,
      mirrorUrl: ip ? `http://${ip}:${this.httpPort}/mirror` : null,
      wifiQr: `WIFI:T:WPA;S:${esc(this.ssid)};P:${esc(this.password)};;`,
      keepAlive: this.keepAlive.getStatus(),
      error: this.error,
    };
  }
}

module.exports = HotspotManager;
