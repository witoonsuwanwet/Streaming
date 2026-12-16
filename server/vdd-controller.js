'use strict';

const fs = require('fs');
const path = require('path');
const { execFile, execFileSync } = require('child_process');

class VddController {
  constructor({ rootDir }) {
    this.helperPath = path.join(rootDir, 'bin', 'vdd-helper.exe');
    this.thumbDir = path.join(rootDir, 'config', '_thumbs');
    this.thumbCache = new Map(); // key -> { buf, ts, pending }
    this.busy = false;
  }

  async captureThumbnailBuffer(displayInfo, maxAgeMs = 1000) {
    const key = `${displayInfo.x}_${displayInfo.y}_${displayInfo.width}_${displayInfo.height}`;
    const cached = this.thumbCache.get(key);
    const now = Date.now();
    if (cached && cached.buf && now - cached.ts < maxAgeMs) {
      return cached.buf;
    }
    if (cached && cached.pending) {
      return cached.pending;
    }

    const outPath = path.join(this.thumbDir, `thumb_${key}.jpg`);
    const pending = this._runHelper(
      [
        'thumb',
        String(displayInfo.x || 0),
        String(displayInfo.y || 0),
        String(displayInfo.width || 1920),
        String(displayInfo.height || 1080),
        '480',
        '270',
        outPath,
      ],
      3000
    ).then((res) => {
      if (res && res.ok && fs.existsSync(outPath)) {
        const buf = fs.readFileSync(outPath);
        this.thumbCache.set(key, { buf, ts: Date.now(), pending: null });
        return buf;
      }
      if (cached && cached.buf) {
        this.thumbCache.set(key, { buf: cached.buf, ts: cached.ts, pending: null });
        return cached.buf;
      }
      this.thumbCache.delete(key);
      return null;
    });

    this.thumbCache.set(key, { buf: cached ? cached.buf : null, ts: cached ? cached.ts : 0, pending });
    return pending;
  }

  _runHelper(args, timeoutMs = 6000) {
    return new Promise((resolve) => {
      if (!fs.existsSync(this.helperPath)) {
        return resolve({ ok: false, error: 'vdd-helper.exe not found' });
      }
      execFile(this.helperPath, args, { timeout: timeoutMs, windowsHide: true }, (err, stdout, stderr) => {
        const text = (stdout || '').trim();
        try {
          const parsed = JSON.parse(text);
          resolve(parsed);
        } catch {
          resolve({
            ok: !err,
            error: err ? (stderr || err.message || text).trim() : null,
          });
        }
      });
    });
  }

  async getStatus() {
    const res = await this._runHelper(['status']);
    return {
      deviceFound: Boolean(res.deviceFound),
      instanceId: res.instanceId || null,
      deviceStatus: res.deviceStatus || 'Not installed',
      problem: res.problem || null,
      pipeAvailable: Boolean(res.pipeAvailable),
      xmlExists: Boolean(res.xmlExists),
      configuredCount: typeof res.configuredCount === 'number' ? res.configuredCount : 0,
    };
  }

  async rescueWindows() {
    const res = await this._runHelper(['rescue']);
    return {
      ok: true,
      rescued: Number(res.rescued) || 0,
      windows: Array.isArray(res.windows) ? res.windows : [],
    };
  }

  async setVirtualCount(count) {
    const n = Math.max(0, Math.min(10, Number(count) || 0));
    if (this.busy) {
      return { ok: false, error: 'กำลังปรับจำนวนจอเสมือนอยู่ กรุณารอสักครู่' };
    }
    this.busy = true;
    try {
      const statusBefore = await this.getStatus();
      let rescueInfo = { rescued: 0, windows: [] };
      if (n === 0 || n < statusBefore.configuredCount) {
        rescueInfo = await this.rescueWindows();
      }

      const res = await this._runHelper(['set-count', String(n)], 18000);
      // Wait briefly for Windows DWM to settle display coordinates after Extend topology applies
      await new Promise((r) => setTimeout(r, 900));

      return {
        ok: Boolean(res.ok),
        count: n,
        deviceStatus: res.deviceStatus || null,
        rescued: Math.max(rescueInfo.rescued, Number(res.rescued) || 0),
        windows: rescueInfo.windows.length ? rescueInfo.windows : (res.windows || []),
        error: res.error || null,
      };
    } finally {
      this.busy = false;
    }
  }

  /**
   * Synchronous cleanup used during SIGINT / SIGHUP / SIGBREAK / Console Close
   * so all open windows are rescued back to primary and all virtual displays are cleared before process exit.
   */
  cleanupOnExitSync() {
    if (!fs.existsSync(this.helperPath)) return { rescued: 0, ok: false };
    let rescued = 0;
    try {
      const rOut = execFileSync(this.helperPath, ['rescue'], { timeout: 3000, windowsHide: true }).toString('utf8');
      const parsed = JSON.parse(rOut.trim());
      rescued = parsed.rescued || 0;
    } catch {}
    try {
      execFileSync(this.helperPath, ['set-count', '0'], { timeout: 3500, windowsHide: true });
      return { rescued, ok: true };
    } catch (e) {
      return { rescued, ok: false, error: e.message };
    }
  }
}

module.exports = VddController;
