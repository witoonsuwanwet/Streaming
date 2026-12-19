'use strict';

const fs = require('fs');
const path = require('path');
const { spawn, execFile, execFileSync } = require('child_process');

class VddController {
  constructor({ rootDir, statusCacheTtlMs = 2500 }) {
    this.helperPath = path.join(rootDir, 'bin', 'vdd-helper.exe');
    this.thumbDir = path.join(rootDir, 'config', '_thumbs');
    this.thumbCache = new Map(); // key -> { buf, ts, pending }
    this.winThumbCache = new Map(); // hwnd -> { buf, ts, pending }
    this.busy = false;
    this.statusCacheTtlMs = statusCacheTtlMs;
    this.statusCache = null;
    this.statusCacheTs = 0;
    this.statusInFlight = null;
    this._lastSetCountFailed = false;
    this._pnpQueue = Promise.resolve();
    // Sweep any leftover temp thumbnails in config/_thumbs/ on startup (R3-23)
    this.cleanupStaleThumbFiles();
  }

  cleanupStaleThumbFiles() {
    fs.promises.readdir(this.thumbDir)
      .then((files) => Promise.all(
        files
          .filter((f) => f.endsWith('.jpg') || f.endsWith('.tmp'))
          .map((f) => fs.promises.unlink(path.join(this.thumbDir, f)).catch(() => {}))
      ))
      .catch(() => {});
  }

  _enqueuePnp(fn) {
    const run = this._pnpQueue.then(fn, fn);
    this._pnpQueue = run.catch(() => {});
    return run;
  }

  _killProcessTree(pid) {
    return new Promise((resolve) => {
      if (!pid || !Number.isInteger(pid) || pid <= 0) return resolve();
      execFile(
        'taskkill',
        ['/T', '/F', '/PID', String(pid)],
        { timeout: 3000, windowsHide: true },
        () => resolve()
      );
    });
  }

  _cleanupOrphanedVddPnpUtil(instanceId = null) {
    // Only clean up stale pnputil.exe instances specifically targeting MttVDD / VirtualDisplayDriver
    // — NEVER blanket-kill unrelated pnputil.exe processes belonging to Windows Update or other installers.
    return new Promise((resolve) => {
      const safeInst = typeof instanceId === 'string' && /^[A-Za-z0-9_\\&.-]+$/.test(instanceId)
        ? instanceId
        : null;
      const extraMatch = safeInst ? ` -or $_.CommandLine -like '*${safeInst}*'` : '';
      const psCmd =
        "Get-CimInstance Win32_Process -Filter \"Name='pnputil.exe'\" -ErrorAction SilentlyContinue | " +
        "Where-Object { $_.CommandLine -like '*MTTVDD*' -or $_.CommandLine -like '*VirtualDisplay*' -or $_.CommandLine -like '*ROOT\\DISPLAY\\*' -or $_.CommandLine -like '*/class Display*'" + extraMatch + " } | " +
        "ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }";
      execFile(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', psCmd],
        { timeout: 3000, windowsHide: true },
        () => resolve()
      );
    });
  }

  async captureThumbnailBuffer(displayInfo, maxAgeMs = 3000) {
    const key = `${displayInfo.x}_${displayInfo.y}_${displayInfo.width}_${displayInfo.height}`;
    const cached = this.thumbCache.get(key);
    const now = Date.now();
    if (cached && cached.buf && now - cached.ts < maxAgeMs) {
      return cached.buf;
    }
    if (cached && cached.pending) {
      return cached.pending;
    }

    if (this.thumbCache.size > 32) {
      for (const [k, v] of this.thumbCache.entries()) {
        if (!v.pending && now - v.ts > 30000) this.thumbCache.delete(k);
      }
    }

    const outPath = path.join(this.thumbDir, `thumb_${key}.jpg`);
    const pending = (async () => {
      try {
        const res = await this._runHelper(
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
        );
        if (res && res.ok) {
          try {
            const buf = await fs.promises.readFile(outPath);
            this.thumbCache.set(key, { buf, ts: Date.now(), pending: null });
            return buf;
          } catch {}
          finally {
            fs.promises.unlink(outPath).catch(() => {});
          }
        }
        if (cached && cached.buf) {
          this.thumbCache.set(key, { buf: cached.buf, ts: cached.ts, pending: null });
          return cached.buf;
        }
        this.thumbCache.delete(key);
        return null;
      } catch {
        if (cached && cached.buf) {
          this.thumbCache.set(key, { buf: cached.buf, ts: cached.ts, pending: null });
          return cached.buf;
        }
        this.thumbCache.delete(key);
        return null;
      }
    })();

    this.thumbCache.set(key, { buf: cached ? cached.buf : null, ts: cached ? cached.ts : 0, pending });
    return pending;
  }

  async captureWindowThumbnailBuffer(hwndHex, maxAgeMs = 3000) {
    const clean = String(hwndHex || '').trim().toUpperCase();
    if (!/^0X[0-9A-F]+$/.test(clean)) return null;
    const key = clean.replace(/^0X/, '0x');

    const cached = this.winThumbCache.get(key);
    const now = Date.now();
    if (cached && cached.buf && maxAgeMs > 0 && now - cached.ts < maxAgeMs) {
      return cached.buf;
    }
    if (cached && cached.pending) {
      return cached.pending;
    }

    if (this.winThumbCache.size > 48) {
      for (const [k, v] of this.winThumbCache.entries()) {
        if (!v.pending && now - v.ts > 30000) this.winThumbCache.delete(k);
      }
    }

    const outPath = path.join(this.thumbDir, `win_${key}.jpg`);
    const pending = (async () => {
      try {
        const res = await this._runHelper(['win-thumb', key, '320', '180', outPath], 4000);
        if (res && res.ok) {
          try {
            const buf = await fs.promises.readFile(outPath);
            this.winThumbCache.set(key, { buf, ts: Date.now(), pending: null });
            return buf;
          } catch {}
          finally {
            fs.promises.unlink(outPath).catch(() => {});
          }
        }
        this.winThumbCache.delete(key);
        return null;
      } catch {
        this.winThumbCache.delete(key);
        return null;
      }
    })();

    this.winThumbCache.set(key, { buf: cached ? cached.buf : null, ts: cached ? cached.ts : 0, pending });
    return pending;
  }

  _runHelper(args, timeoutMs = 6000) {
    return new Promise((resolve) => {
      if (!fs.existsSync(this.helperPath)) {
        return resolve({ ok: false, error: 'vdd-helper.exe not found' });
      }
      const MAX_OUT = 2 * 1024 * 1024;
      let settled = false;
      let timedOut = false;
      let stdout = '';
      let stderr = '';
      const proc = spawn(this.helperPath, args, {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });

      const finish = (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const text = stdout.trim();
        if (!timedOut && text) {
          try {
            const parsed = JSON.parse(text);
            resolve(parsed);
            return;
          } catch {}
        }
        const reason = timedOut
          ? `vdd-helper timeout (${Math.round(timeoutMs / 1000)}s)`
          : (stderr || text || (err ? err.message : 'invalid helper output')).trim();
        resolve({
          ok: false,
          error: reason || 'vdd-helper failed',
        });
      };

      const timer = setTimeout(async () => {
        timedOut = true;
        // Wait for process tree kill to finish before resolving so the next PnP call never collides!
        try { proc.kill('SIGKILL'); } catch {}
        await this._killProcessTree(proc.pid);
        finish(new Error('timeout'));
      }, timeoutMs);

      proc.stdout.on('data', (c) => {
        if (stdout.length < MAX_OUT) stdout += c.toString('utf8');
      });
      proc.stderr.on('data', (c) => {
        if (stderr.length < MAX_OUT) stderr += c.toString('utf8');
      });
      proc.on('error', (err) => finish(err));
      proc.on('close', (code) => {
        finish(code === 0 ? null : new Error(`vdd-helper exited with code ${code}`));
      });
    });
  }

  async _getStatusUnlocked() {
    let res = await this._runHelper(['status'], 10000);
    // Only retry once on transient helper error/timeout (not when SetupAPI cleanly reports deviceFound: false)
    if (!res || (!res.deviceFound && res.error)) {
      await new Promise((r) => setTimeout(r, 800));
      res = await this._runHelper(['status'], 10000);
    }
    const normalized = {
      deviceFound: Boolean(res && res.deviceFound),
      instanceId: (res && res.instanceId) || null,
      deviceStatus: (res && res.deviceStatus) || 'Not installed',
      problem: (res && res.problem) || null,
      pipeAvailable: Boolean(res && res.pipeAvailable),
      xmlExists: Boolean(res && res.xmlExists),
      configuredCount: res && typeof res.configuredCount === 'number' ? res.configuredCount : 0,
      queryMethod: (res && res.queryMethod) || null,
    };
    this.statusCache = normalized;
    this.statusCacheTs = Date.now();
    return normalized;
  }

  async getStatus({ force = false } = {}) {
    const now = Date.now();
    // Use longer TTL (10s) when VDD is absent so Duplicate-only mode never wastes CPU re-querying
    const ttl = this.statusCache && !this.statusCache.deviceFound ? 10000 : this.statusCacheTtlMs;
    if (!force && this.statusCache && now - this.statusCacheTs < ttl) {
      return { ...this.statusCache };
    }
    if (!force && this.statusInFlight) {
      return this.statusInFlight.then((s) => ({ ...s }));
    }
    const p = this._enqueuePnp(() => this._getStatusUnlocked()).finally(() => {
      if (this.statusInFlight === p) this.statusInFlight = null;
    });
    this.statusInFlight = p;
    return p.then((s) => ({ ...s }));
  }

  async _rescueWindowsUnlocked() {
    const res = await this._runHelper(['rescue'], 6000);
    return {
      ok: Boolean(res && res.ok),
      rescued: Number(res && res.rescued) || 0,
      windows: Array.isArray(res && res.windows) ? res.windows : [],
      error: (res && res.error) || null,
    };
  }

  async rescueWindows() {
    return this._enqueuePnp(() => this._rescueWindowsUnlocked());
  }

  async setVirtualCount(count) {
    const n = Math.max(0, Math.min(10, Number(count) || 0));
    if (this.busy) {
      return { ok: false, error: 'กำลังปรับจำนวนจอเสมือนอยู่ กรุณารอสักครู่' };
    }
    this.busy = true;
    try {
      return await this._enqueuePnp(async () => {
        // Only spawn PowerShell orphan-pnputil cleanup if a prior setVirtualCount timed out/failed (R3-40)
        if (this._lastSetCountFailed) {
          const cachedInst = this.statusCache && this.statusCache.instanceId ? this.statusCache.instanceId : null;
          await this._cleanupOrphanedVddPnpUtil(cachedInst);
        }

        const statusBefore = await this._getStatusUnlocked();
        let rescueInfo = { rescued: 0, windows: [] };
        if (n === 0 || n < statusBefore.configuredCount) {
          rescueInfo = await this._rescueWindowsUnlocked();
        }

        // Timeout hierarchy: Node (45s) > helper disable+enable (~35s max) > single fallback pnputil (15s)
        const res = await this._runHelper(['set-count', String(n)], 45000);
        this._lastSetCountFailed = !Boolean(res && res.ok);
        // Invalidate status cache so the next getStatus() reads post-change state
        this.statusCache = null;
        this.statusCacheTs = 0;

        // Wait briefly for Windows DWM to settle display coordinates after Extend topology applies
        await new Promise((r) => setTimeout(r, 900));

        return {
          ok: Boolean(res.ok),
          count: n,
          deviceStatus: res.deviceStatus || null,
          method: res.method || null,
          rescued: Math.max(rescueInfo.rescued, Number(res.rescued) || 0),
          windows: rescueInfo.windows.length ? rescueInfo.windows : (res.windows || []),
          error: res.error || null,
        };
      });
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
      // Allow 25s (> single fallback pnputil 15s) so shutdown never slices pnputil mid-disable.
      // With direct Win32 SetupAPI this normally completes in <1.5s.
      execFileSync(this.helperPath, ['set-count', '0'], { timeout: 25000, windowsHide: true });
      return { rescued, ok: true };
    } catch (e) {
      return { rescued, ok: false, error: e.message };
    }
  }
}

module.exports = VddController;
