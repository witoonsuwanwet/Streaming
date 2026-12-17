'use strict';

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const HotspotKeepAlive = require('./hotspot-keepalive');

class HotspotManager {
  constructor({ rootDir, httpPort, settings }) {
    this.scriptPath = path.join(rootDir, 'scripts', 'offline-hotspot.ps1');
    this.httpPort = httpPort;
    this.settings = settings;
    this.proc = null;
    this.status = 'stopped'; // 'stopped' | 'starting' | 'running' | 'error'
    this.ssid = (settings.hotspot && settings.hotspot.ssid) || 'LAN-Extend-TV';
    this.password = (settings.hotspot && settings.hotspot.password) || '12345678';
    // Default FALSE (TV-Safe Silent 204 Mode) so Android TV / Google TV never gets kicked off offline Wi-Fi!
    this.captivePopup = Boolean(settings.hotspot && settings.hotspot.captivePopup === true);
    this.ip = null;
    this.error = null;
    this.stopping = false;
    this.keepAlive = new HotspotKeepAlive({
      appPort: httpPort,
      captivePopup: this.captivePopup,
    });
    // Clean any leftover ICS hosts entries from an earlier unexpected crash
    this.keepAlive.cleanupHostsFallback(false);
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
      const cleanPw = opts.password.trim().slice(0, 32);
      if (cleanPw.length >= 8) this.password = cleanPw;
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

    this.stopping = false;
    this.status = 'starting';
    this.ip = null;
    this.error = null;

    return new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (!settled) {
          settled = true;
          resolve(this.getStatus());
        }
      };

      const proc = spawn(
        'powershell.exe',
        [
          '-NoProfile',
          '-ExecutionPolicy', 'Bypass',
          '-File', this.scriptPath,
          '-Ssid', this.ssid,
          '-Password', this.password,
        ],
        { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }
      );
      this.proc = proc;

      let buf = '';
      let errTail = '';
      proc.stdout.on('data', (chunk) => {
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
                this.keepAlive.start(this.ip || '192.168.137.1');
                done();
              } else if (this.status === 'error') {
                this.keepAlive.stop();
                done();
              }
            } catch {}
          } else if (t) {
            errTail = (errTail + ' ' + t).slice(-600);
          }
        }
      });

      proc.stderr.on('data', (c) => {
        errTail = (errTail + ' ' + c.toString('utf8')).slice(-600);
      });

      proc.on('exit', (code) => {
        if (this.proc === proc) this.proc = null;
        if (this.stopping) {
          this.status = 'stopped';
          this.ip = null;
          this.error = null;
          done();
          return;
        }
        const wasRunning = this.status === 'running';
        if (this.status !== 'error') {
          this.status = 'error';
          this.error = errTail.trim() || `Hotspot process exited (code ${code})`;
        }
        done();
        // Auto-recover if SoftAP helper dropped after running successfully
        if (wasRunning && !this.stopping) {
          clearTimeout(this.restartTimer);
          this.restartTimer = setTimeout(() => {
            if (!this.stopping && !this.proc) {
              this.start();
            }
          }, 2500);
        }
      });

      setTimeout(() => {
        if (!settled) {
          if (!this.error && this.status !== 'running') {
            this.error = errTail.trim() || `Timed out waiting for Wi-Fi Direct SoftAP (status=${this.status})`;
          }
          done();
        }
      }, 20000);
    });
  }

  stop() {
    this.stopping = true;
    clearTimeout(this.restartTimer);
    this.keepAlive.stop();
    if (this.proc) {
      try {
        this.proc.kill('SIGKILL');
      } catch {}
      this.proc = null;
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
