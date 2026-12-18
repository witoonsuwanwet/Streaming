'use strict';

const fs = require('fs');
const http = require('http');
const net = require('net');
const dgram = require('dgram');
const path = require('path');
const { spawn, execFile, execFileSync } = require('child_process');

function isTcpPortFree(host, port) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.unref();
    srv.once('error', () => resolve(false));
    srv.once('listening', () => srv.close(() => resolve(true)));
    try {
      srv.listen(port, host);
    } catch {
      resolve(false);
    }
  });
}

function isUdpPortFree(host, port) {
  return new Promise((resolve) => {
    const sock = dgram.createSocket('udp4');
    sock.unref();
    sock.once('error', () => {
      try { sock.close(); } catch {}
      resolve(false);
    });
    sock.once('listening', () => sock.close(() => resolve(true)));
    try {
      sock.bind(port, host);
    } catch {
      try { sock.close(); } catch {}
      resolve(false);
    }
  });
}
const { getLanAddresses } = require('./network');
const { listWindowsDisplays } = require('./displays');
const {
  listWindows,
  listWindowsSafe,
  restoreWindow,
  moveWindowToDisplay,
  matchWindowTarget,
  computeWindowCaptureRegion,
  normalizeHwnd,
} = require('./windows');
const { detectGpus, classifyHardware, computeAutoStreamProfile } = require('./hardware-profile');

class StreamManager {
  constructor({ rootDir, settings }) {
    this.rootDir = rootDir;
    this.binDir = path.join(rootDir, 'bin');
    const localFfmpeg = path.join(this.binDir, 'ffmpeg.exe');
    this.ffmpegPath = fs.existsSync(localFfmpeg) ? localFfmpeg : 'ffmpeg';
    this.webrtcEnginePath = path.join(this.binDir, 'webrtc-engine.exe');
    this.audioCapturePath = path.join(this.binDir, 'audio-capture.exe');

    this.settings = settings;
    this.detectedEncoder = null;
    this.availableEncoders = [];
    this.hardware = null;
    this.displays = [];
    this.windows = [];
    this.windowBounds = new Map();     // screenId -> { hwnd, title, processName, pid, displayIndex, displayInfo, absX, absY, relX, relY, width, height, updatedAt }
    this.spawnGenerations = new Map(); // screenId -> generation counter to prevent async spawn races
    this.windowTrackerTimer = null;
    this.windowTrackerBusy = false;
    this.audioDevices = [];

    this.engineProc = null;
    this.engineStatus = 'stopped';
    this.engineError = null;
    this._engineStartPromise = null;
    this._engineRestartTimer = null;
    this.activeWebrtcHttpPort = Number(settings.webrtcHttpPort) || 8889;
    this.activeWebrtcMediaPort = Number(settings.webrtcMediaPort) || 8189;
    this.onWebRtcPortsChanged = null;

    this.audioCaptureProc = null;
    this.audioFfmpegProc = null;
    this.audioIngestReq = null;
    this.audioStatus = 'stopped';
    this.audioError = null;
    this.audioRestartTimer = null;
    this.audioRestartTimers = new Map(); // screenId -> restart timeout
    this.savedSpeakerId = null;
    this.screenAudio = new Map();   // screenId -> per-screen isolated audio worker

    this.workers = new Map();       // screenId -> worker state (tv1..N and 'mirror')
    this.viewerCounts = new Map();  // screenId -> number of active viewers
    this.idleTimers = new Map();    // screenId -> timeout to sleep when 0 viewers
    this.runtimeMode = 'extend';    // 'extend' (Extend + Duplicate) or 'duplicate' (Duplicate only, 0 VDD)
    this.tunnelActive = false;      // When Cloudflare Tunnel is active, optimize GOP=1s & internet-safe bitrate
    this.hotspotActive = false;     // When PC Offline Wi-Fi Direct SoftAP is active, cap UDP burst rate so SoftAP stays rock-solid
    this.networkSyncDebounceMs = 3000;
    this._networkSyncTimer = null;
    this.stopping = false;
  }

  resolveMaxPlayoutMs() {
    if (this.tunnelActive) return 220;
    const netType = this.detectNetworkType();
    if (netType === 'event' || netType === 'hotspot' || this.hotspotActive) return 100;
    if (netType === 'ethernet') return 50;
    return 80; // Wi-Fi / default
  }

  _resolveH264Profile() {
    const p = this.settings.h264Profile;
    if (p === 'baseline' || p === 'main' || p === 'high') return p;
    return 'high';
  }

  _resolveKeyframeSec() {
    if (this.tunnelActive) return 1.5; // Fast 1.5s recovery over Cloudflare Tunnel TCP without 1s I-frame flooding
    const netType = this.detectNetworkType();
    if (netType === 'ethernet') return 2.0;
    return 3.0; // 3.0s GOP on Event/Hotspot/Wi-Fi cuts I-frame Wi-Fi bursts by 67% (instant join via WebRTC IDR cache)
  }

  _isLowBandwidthMode() {
    if (this.tunnelActive || this.hotspotActive) return true;
    const netType = this.detectNetworkType();
    return netType === 'event' || netType === 'hotspot';
  }

  syncPlayoutDelay() {
    const maxMs = this.resolveMaxPlayoutMs();
    if (!this.engineProc || this.engineStatus !== 'running') return maxMs;
    const req = http.request({
      hostname: '127.0.0.1',
      port: this.getWebRtcHttpPort(),
      path: `/internal/playout-delay?maxMs=${maxMs}`,
      method: 'POST',
    });
    req.on('error', () => {});
    req.end();
    return maxMs;
  }

  _computeEncodeSignature(screen, params, encoder) {
    const kfSec = this._resolveKeyframeSec();
    const gop = Math.max(24, Math.round(params.fps * kfSec));
    const profile = this._resolveH264Profile();
    const lowBw = this._isLowBandwidthMode();
    return JSON.stringify({
      encoder,
      width: params.width,
      height: params.height,
      fps: params.fps,
      bitrateKbps: params.bitrateKbps,
      kfSec,
      gop,
      profile,
      lowBw,
      displayIndex: Number(screen.displayIndex) || 0,
      sourceType: screen.sourceType || 'display',
      captureMode: screen.captureMode || 'auto',
    });
  }

  _reconcileRunningEncoders() {
    if (this.stopping) return [];
    const restarted = [];
    for (const [id, w] of this.workers.entries()) {
      if (!w || (w.status !== 'running' && w.status !== 'starting')) continue;
      const screen = this._getScreenConfig(id);
      if (!screen) continue;
      const nextParams = this.resolveEffectiveParams(screen);
      const nextEncoder = this.getActiveEncoder();
      const nextSig = this._computeEncodeSignature(screen, nextParams, nextEncoder);
      if (w.encodeSignature && w.encodeSignature === nextSig) {
        continue;
      }
      restarted.push(id);
      this._spawnEncoder(id);
    }
    return restarted;
  }

  _scheduleNetworkEncoderSync() {
    clearTimeout(this._networkSyncTimer);
    this._networkSyncTimer = setTimeout(() => {
      this._networkSyncTimer = null;
      this._reconcileRunningEncoders();
    }, this.networkSyncDebounceMs);
  }

  setTunnelActive(active) {
    const next = Boolean(active);
    if (this.tunnelActive === next) return;
    this.tunnelActive = next;
    this.syncPlayoutDelay();
    // Debounce 3s & only respawn encoders if effective bitrate/fps/GOP actually changed
    this._scheduleNetworkEncoderSync();
  }

  setHotspotActive(active) {
    const next = Boolean(active);
    if (this.hotspotActive === next) return;
    this.hotspotActive = next;
    this.syncPlayoutDelay();
    this._scheduleNetworkEncoderSync();
  }

  getDuplicateConfig() {
    if (!this.settings.duplicate || typeof this.settings.duplicate !== 'object') {
      this.settings.duplicate = {
        enabled: true,
        name: 'Duplicate (แชร์จอเดียวกัน)',
        sourceType: 'display',
        displayIndex: 0,
        windowHwnd: '',
        windowTitle: '',
        windowProcess: '',
        captureMode: 'auto',
        width: 1920,
        height: 1080,
        fps: 60,
        bitrateKbps: 6000,
        allowControl: false,
        audioMode: 'system',
      };
    }
    const d = this.settings.duplicate;
    d.id = 'mirror';
    if (typeof d.enabled !== 'boolean') d.enabled = true;
    d.sourceType = d.sourceType === 'window' ? 'window' : 'display';
    if (typeof d.displayIndex !== 'number') d.displayIndex = 0;
    if (typeof d.windowHwnd !== 'string') d.windowHwnd = '';
    if (typeof d.windowTitle !== 'string') d.windowTitle = '';
    if (typeof d.windowProcess !== 'string') d.windowProcess = '';
    if (!d.audioMode) d.audioMode = 'system';
    if (typeof d.allowControl !== 'boolean') d.allowControl = false;
    if (typeof d.audioVolume !== 'number' || !Number.isFinite(d.audioVolume)) d.audioVolume = 100;
    d.audioVolume = Math.max(0, Math.min(100, Math.round(d.audioVolume)));
    if (typeof d.audioMuted !== 'boolean') d.audioMuted = false;
    if (typeof d.standby !== 'boolean') d.standby = false;
    return d;
  }

  getStandbyConfig() {
    if (!this.settings.standby || typeof this.settings.standby !== 'object') {
      this.settings.standby = {};
    }
    const st = this.settings.standby;
    if (typeof st.title !== 'string') st.title = 'RECRUIT TRAINING CENTER ACADEMIC SYSTEM';
    if (typeof st.subtitle !== 'string') st.subtitle = 'กรุณารอสักครู่ — กำลังเตรียมการนำเสนอ';
    if (typeof st.showClock !== 'boolean') st.showClock = true;
    if (!['executive', 'clean', 'dark'].includes(st.theme)) st.theme = 'executive';
    if (typeof st.logoUrl !== 'string' || !st.logoUrl.trim()) st.logoUrl = '/standby-logo.png';
    if (typeof st.logoUpdatedAt !== 'number') st.logoUpdatedAt = 0;
    return st;
  }

  _normalizeScreenSource(screen) {
    if (!screen) return null;
    if (typeof screen.audioVolume !== 'number' || !Number.isFinite(screen.audioVolume)) screen.audioVolume = 100;
    screen.audioVolume = Math.max(0, Math.min(100, Math.round(screen.audioVolume)));
    if (typeof screen.audioMuted !== 'boolean') screen.audioMuted = false;
    if (typeof screen.standby !== 'boolean') screen.standby = false;

    // Extend virtual displays (tv1..N) always stream their full display untouched;
    // selecting a program simply moves that window onto that virtual display.
    if (screen.id !== 'mirror') {
      screen.sourceType = 'display';
      screen.windowHwnd = '';
      screen.windowTitle = '';
      screen.windowProcess = '';
      return screen;
    }
    screen.sourceType = screen.sourceType === 'window' ? 'window' : 'display';
    if (typeof screen.windowHwnd !== 'string') screen.windowHwnd = '';
    if (typeof screen.windowTitle !== 'string') screen.windowTitle = '';
    if (typeof screen.windowProcess !== 'string') screen.windowProcess = '';
    return screen;
  }

  _getScreenConfig(screenId) {
    if (screenId === 'mirror') return this.getDuplicateConfig();
    const s = this.settings.screens.find((item) => item.id === screenId) || null;
    return this._normalizeScreenSource(s);
  }

  async init() {
    const [displays, , gpus] = await Promise.all([
      listWindowsDisplays(),
      this.refreshAudioDevices(),
      detectGpus(),
      this.detectEncoders(),
    ]);
    this.displays = displays;
    this.windows = await listWindows(this.displays);
    this.hardware = classifyHardware(gpus, this.availableEncoders);
  }

  async refreshDisplays() {
    this.displays = await listWindowsDisplays();
    return this.displays;
  }

  async refreshWindows() {
    this.windows = await listWindows(this.displays);
    return this.windows;
  }

  async resolveWindowForScreen(screenId, { restoreIfMinimized = false, moveToScreenDisplay = false } = {}) {
    const screen = this._getScreenConfig(screenId);
    if (!screen || screen.sourceType !== 'window') {
      this.windowBounds.delete(screenId);
      return null;
    }

    await this.refreshWindows();
    let win = matchWindowTarget(this.windows, screen);
    if (win && moveToScreenDisplay) {
      const targetIdx = Number(screen.displayIndex) || 0;
      const targetDisp = this.displays[targetIdx] || this.displays[0];
      if (targetDisp) {
        const wantMax = !targetDisp.primary;
        await moveWindowToDisplay(win.hwnd, targetDisp, { maximize: wantMax });
        await new Promise((r) => setTimeout(r, 220));
        await this.refreshWindows();
        win = matchWindowTarget(this.windows, screen) || win;
      }
    } else if (win && win.minimized && restoreIfMinimized) {
      await restoreWindow(win.hwnd);
      await new Promise((r) => setTimeout(r, 250));
      await this.refreshWindows();
      win = matchWindowTarget(this.windows, screen) || win;
    }
    if (!win) {
      this.windowBounds.delete(screenId);
      return null;
    }

    screen.windowHwnd = normalizeHwnd(win.hwnd);
    screen.windowTitle = win.title || screen.windowTitle;
    screen.windowProcess = win.processName || screen.windowProcess;

    const region = computeWindowCaptureRegion(win, this.displays);
    if (region) {
      region.updatedAt = Date.now();
      this.windowBounds.set(screenId, region);
    }
    return region;
  }

  async sendWindowToScreen(screenId, hwndHex) {
    if (!hwndHex) return { ok: false, error: 'กรุณาเลือกหน้าต่างโปรแกรม' };
    const screen = this._getScreenConfig(screenId);
    if (!screen) return { ok: false, error: `Screen not found: ${screenId}` };
    if (!this.displays.length) await this.refreshDisplays();
    const targetIdx = Number(screen.displayIndex) || 0;
    const targetDisp = this.displays[targetIdx] || this.displays[0];
    if (!targetDisp) return { ok: false, error: 'ไม่พบจอปลายทาง' };

    const res = await moveWindowToDisplay(hwndHex, targetDisp, { maximize: 'preserve' });
    if (res.ok) {
      await new Promise((r) => setTimeout(r, 120));
      await this.refreshWindows();
    }
    return {
      ...res,
      screenId,
      displayIndex: targetDisp.index,
      displayLabel: targetDisp.label,
      windows: this.windows,
    };
  }

  async returnWindowToPrimary(hwndHex) {
    if (!hwndHex) return { ok: false, error: 'missing hwnd' };
    if (!this.displays.length) await this.refreshDisplays();
    const primary = this.displays.find((d) => d.primary) || this.displays[0];
    if (!primary) return { ok: false, error: 'ไม่พบจอหลัก' };
    const res = await moveWindowToDisplay(hwndHex, primary, { maximize: 'preserve' });
    if (res.ok) {
      await new Promise((r) => setTimeout(r, 150));
      await this.refreshWindows();
    }
    return res;
  }

  _ensureWindowTracker() {
    if (this.windowTrackerTimer || this.stopping) return;
    this.windowTrackerTimer = setInterval(() => this._pollTrackedWindows(), 2000);
  }

  _stopWindowTrackerIfIdle() {
    if (!this.windowTrackerTimer) return;
    for (const [id, w] of this.workers.entries()) {
      const s = this._getScreenConfig(id);
      if (s && s.sourceType === 'window' && w && (w.status === 'running' || w.status === 'starting')) {
        return;
      }
    }
    clearInterval(this.windowTrackerTimer);
    this.windowTrackerTimer = null;
  }

  async _pollTrackedWindows() {
    if (this.stopping || this.windowTrackerBusy) return;

    const activeWinScreens = [];
    for (const [id, w] of this.workers.entries()) {
      const s = this._getScreenConfig(id);
      if (s && s.sourceType === 'window' && w && w.status === 'running' && w.captureBackend !== 'gdigrab_window') {
        activeWinScreens.push({ id, screen: s, worker: w });
      }
    }
    if (activeWinScreens.length === 0) {
      this._stopWindowTrackerIfIdle();
      return;
    }

    this.windowTrackerBusy = true;
    try {
      const res = typeof listWindowsSafe === 'function'
        ? await listWindowsSafe(this.displays)
        : { ok: true, windows: await listWindows(this.displays) };
      // Never kill active window streams on a transient PowerShell/Win32 enumeration timeout!
      if (!res || !res.ok || !Array.isArray(res.windows)) {
        return;
      }
      const fresh = res.windows;
      this.windows = fresh;

      for (const { id, screen, worker } of activeWinScreens) {
        if (this.stopping || worker.manualStop) continue;
        const win = matchWindowTarget(fresh, screen);
        if (!win) {
          this.windowBounds.delete(id);
          this.stopScreen(id);
          this.workers.set(id, {
            id,
            proc: null,
            ingestReq: null,
            status: 'error',
            encoder: this.getActiveEncoder(),
            captureBackend: null,
            effectiveParams: worker.effectiveParams,
            fallbackStep: 0,
            startedAt: Date.now(),
            fps: 0,
            bitrate: '',
            lastError: 'หน้าต่างโปรแกรมที่เลือกถูกปิดไปแล้ว — กรุณาเลือกหน้าต่างใหม่หรือสลับเป็นแชร์จอทั้งหมด',
            restartTimer: null,
            manualStop: true,
          });
          continue;
        }

        if (win.minimized) continue;

        screen.windowHwnd = normalizeHwnd(win.hwnd);
        screen.windowTitle = win.title || screen.windowTitle;
        screen.windowProcess = win.processName || screen.windowProcess;

        const nextRegion = computeWindowCaptureRegion(win, this.displays);
        if (!nextRegion) continue;
        const prev = this.windowBounds.get(id);
        const movedOrResized =
          !prev ||
          prev.displayIndex !== nextRegion.displayIndex ||
          Math.abs(prev.absX - nextRegion.absX) >= 8 ||
          Math.abs(prev.absY - nextRegion.absY) >= 8 ||
          Math.abs(prev.width - nextRegion.width) >= 8 ||
          Math.abs(prev.height - nextRegion.height) >= 8;

        nextRegion.updatedAt = Date.now();
        this.windowBounds.set(id, nextRegion);

        if (movedOrResized) {
          this._spawnEncoder(id);
        }
      }
    } finally {
      this.windowTrackerBusy = false;
    }
  }

  detectNetworkType() {
    if (this.settings.networkMode && this.settings.networkMode !== 'auto') {
      return this.settings.networkMode;
    }
    if (this.hotspotActive) return 'hotspot';
    const addrs = getLanAddresses().filter((a) => !a.isVirtual);
    if (addrs.length === 0) return 'wifi';
    const primary = addrs[0];
    const iface = (primary.interface || '').toLowerCase();
    const ip = primary.address || '';
    if (
      iface.includes('local area connection*') ||
      ip.startsWith('192.168.43.') ||
      ip.startsWith('172.20.10.') ||
      ip.startsWith('192.168.137.')
    ) {
      return 'hotspot';
    }
    if (iface.includes('ethernet') || iface.includes('lan')) {
      return 'ethernet';
    }
    return 'wifi';
  }

  refreshAudioDevices() {
    return new Promise((resolve) => {
      if (!fs.existsSync(this.audioCapturePath)) {
        this.audioDevices = [];
        return resolve([]);
      }
      execFile(this.audioCapturePath, ['--list'], { timeout: 5000, windowsHide: true }, (err, stdout) => {
        if (err || !stdout) {
          this.audioDevices = [];
          return resolve([]);
        }
        try {
          const parsed = JSON.parse(stdout.trim());
          this.audioDevices = Array.isArray(parsed) ? parsed : [];
        } catch {
          this.audioDevices = [];
        }
        resolve(this.audioDevices);
      });
    });
  }

  async detectEncoders() {
    const candidates = [
      {
        id: 'h264_nvenc',
        label: 'NVIDIA NVENC (h264_nvenc)',
        probeArgs: [
          '-hide_banner', '-loglevel', 'error',
          '-f', 'lavfi', '-i', 'color=c=black:s=256x256:r=30:d=0.1',
          '-vf', 'format=nv12',
          '-c:v', 'h264_nvenc', '-preset', 'p1', '-bf', '0', '-f', 'null', '-',
        ],
      },
      {
        id: 'h264_qsv',
        label: 'Intel Quick Sync (h264_qsv)',
        probeArgs: [
          '-hide_banner', '-loglevel', 'error',
          '-f', 'lavfi', '-i', 'color=c=black:s=256x256:r=30:d=0.1',
          '-vf', 'format=nv12',
          '-c:v', 'h264_qsv', '-low_power', '1', '-bf', '0', '-f', 'null', '-',
        ],
      },
      {
        id: 'h264_amf',
        label: 'AMD AMF (h264_amf)',
        probeArgs: [
          '-hide_banner', '-loglevel', 'error',
          '-f', 'lavfi', '-i', 'color=c=black:s=256x256:r=30:d=0.1',
          '-vf', 'format=nv12',
          '-c:v', 'h264_amf', '-profile:v', 'constrained_baseline', '-usage', 'ultralowlatency', '-quality', 'speed', '-bf', '0', '-f', 'null', '-',
        ],
      },
      {
        id: 'libx264',
        label: 'CPU Software (libx264)',
        probeArgs: [
          '-hide_banner', '-loglevel', 'error',
          '-f', 'lavfi', '-i', 'color=c=black:s=256x256:r=30:d=0.1',
          '-vf', 'format=yuv420p',
          '-c:v', 'libx264', '-preset', 'ultrafast', '-tune', 'zerolatency', '-f', 'null', '-',
        ],
      },
    ];

    const results = await Promise.all(
      candidates.map(async (enc) => ({ enc, ok: await this._probeFfmpeg(enc.probeArgs) }))
    );
    const available = results
      .filter((r) => r.ok)
      .map((r) => ({ id: r.enc.id, label: r.enc.label }));
    this.availableEncoders = available;
    this.detectedEncoder = available.length > 0 ? available[0].id : 'libx264';
    return { detected: this.detectedEncoder, available: this.availableEncoders };
  }

  _probeFfmpeg(args) {
    return new Promise((resolve) => {
      execFile(this.ffmpegPath, args, { timeout: 6000, windowsHide: true }, (err) => resolve(!err));
    });
  }

  getActiveEncoder() {
    if (this.settings.encoder && this.settings.encoder !== 'auto') {
      return this.settings.encoder;
    }
    if (this.hardware && this.hardware.recommendedEncoder) {
      return this.hardware.recommendedEncoder;
    }
    return this.detectedEncoder || 'libx264';
  }

  // ===== Direct Zero-Buffer Pion WebRTC Engine =====
  getWebRtcHttpPort() {
    return this.activeWebrtcHttpPort || Number(this.settings.webrtcHttpPort) || 8889;
  }

  getWebRtcMediaPort() {
    return this.activeWebrtcMediaPort || Number(this.settings.webrtcMediaPort) || 8189;
  }

  async _findFreeWebRtcPorts() {
    const baseHttp = Number(this.settings.webrtcHttpPort) || 8889;
    const baseMedia = Number(this.settings.webrtcMediaPort) || 8189;
    for (let offset = 0; offset <= 15; offset++) {
      const httpPort = baseHttp + offset;
      const mediaPort = baseMedia + offset;
      const [httpOk, tcpMediaOk, udpMediaOk] = await Promise.all([
        isTcpPortFree('127.0.0.1', httpPort),
        isTcpPortFree('0.0.0.0', mediaPort),
        isUdpPortFree('0.0.0.0', mediaPort),
      ]);
      if (httpOk && tcpMediaOk && udpMediaOk) {
        return { httpPort, mediaPort, shifted: offset > 0 };
      }
    }
    return { httpPort: baseHttp, mediaPort: baseMedia, shifted: false };
  }

  _waitForWebRtcEngineReady(port, proc, timeoutMs = 4000) {
    return new Promise((resolve) => {
      const deadline = Date.now() + timeoutMs;
      const probe = () => {
        if (this.stopping || this.engineProc !== proc || proc.exitCode !== null || proc.killed) {
          return resolve(false);
        }
        const req = http.get(
          { hostname: '127.0.0.1', port, path: '/internal/stats', timeout: 500 },
          (res) => {
            res.resume();
            resolve(res.statusCode === 200);
          }
        );
        req.on('error', () => {
          if (Date.now() >= deadline) return resolve(false);
          setTimeout(probe, 100);
        });
        req.on('timeout', () => {
          req.destroy();
        });
      };
      probe();
    });
  }

  _killOrphanWebRtcEngine() {
    return new Promise((resolve) => {
      execFile('taskkill', ['/F', '/IM', 'webrtc-engine.exe'], { timeout: 2500, windowsHide: true }, (err) => {
        resolve(!err);
      });
    });
  }

  async startWebRtcEngine({ reconnectWorkers = false } = {}) {
    if (this._engineStartPromise) return this._engineStartPromise;
    if (this.engineProc && this.engineProc.exitCode === null) return;
    if (!fs.existsSync(this.webrtcEnginePath)) {
      this.engineStatus = 'error';
      this.engineError = `ไม่พบ ${this.webrtcEnginePath} — กรุณารัน scripts\\build-tools.ps1 (ต้องติดตั้ง Go 1.22+) เพื่อคอมไพล์เครื่องมือลงโฟลเดอร์ bin\\`;
      console.warn(`[WebRTC Engine] ${this.engineError}`);
      return;
    }

    this._engineStartPromise = (async () => {
      this.engineStatus = 'starting';
      this.engineError = null;
      clearTimeout(this._engineRestartTimer);
      this._engineRestartTimer = null;

      // Clean up any orphaned webrtc-engine.exe asynchronously without blocking the Node event loop
      const killedOrphan = await this._killOrphanWebRtcEngine();
      if (this.stopping) return;
      if (killedOrphan) {
        await new Promise((r) => setTimeout(r, 250));
      }
      if (this.stopping) return;

      // If Windows kernel holds port 8889/8189 in an unkillable zombie socket, automatically shift to the next free port pair!
      const ports = await this._findFreeWebRtcPorts();
      if (this.stopping) return;
      this.activeWebrtcHttpPort = ports.httpPort;
      this.activeWebrtcMediaPort = ports.mediaPort;
      if (typeof this.onWebRtcPortsChanged === 'function') {
        try { this.onWebRtcPortsChanged(ports.httpPort, ports.mediaPort); } catch {}
      }
      if (ports.shifted) {
        console.warn(
          `[WebRTC Engine] Port ${this.settings.webrtcHttpPort}/${this.settings.webrtcMediaPort} locked by Windows zombie socket — auto-switched to ${ports.httpPort}/${ports.mediaPort}`
        );
      }

      const maxPlayoutMs = this.resolveMaxPlayoutMs();
      const proc = spawn(
        this.webrtcEnginePath,
        [
          '-http-port', String(ports.httpPort),
          '-media-port', String(ports.mediaPort),
          '-max-playout-ms', String(maxPlayoutMs),
          '-notify', `http://127.0.0.1:${this.settings.httpPort}`,
        ],
        { cwd: this.binDir, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }
      );
      this.engineProc = proc;

      let logTail = '';
      const onLog = (c) => {
        const s = c.toString('utf8');
        logTail = (logTail + s).slice(-1200);
      };
      proc.stdout.on('data', onLog);
      proc.stderr.on('data', onLog);

      proc.on('error', (err) => {
        if (this.engineProc === proc) this.engineProc = null;
        this.engineStatus = 'error';
        this.engineError = `ไม่สามารถเปิด webrtc-engine.exe ได้: ${err.message}`;
        console.warn(`[WebRTC Engine] ${this.engineError}`);
      });

      proc.on('exit', (code) => {
        if (this.engineProc === proc) this.engineProc = null;
        this.engineStatus = this.stopping ? 'stopped' : 'error';
        if (!this.stopping) {
          this.engineError = `webrtc-engine exited (code ${code}): ${logTail.trim()}`;
          clearTimeout(this._engineRestartTimer);
          this._engineRestartTimer = setTimeout(() => {
            this._engineRestartTimer = null;
            if (!this.stopping && !this.engineProc) {
              this.startWebRtcEngine({ reconnectWorkers: true });
            }
          }, 2000);
        }
      });

      const ready = await this._waitForWebRtcEngineReady(ports.httpPort, proc, 4000);
      if (this.engineProc === proc && !proc.killed && proc.exitCode === null) {
        this.engineStatus = 'running';
        if (ready && reconnectWorkers) {
          // Re-pipe all currently active video & audio encoders to the restarted WebRTC engine!
          for (const [id, w] of this.workers.entries()) {
            if (w && (w.status === 'running' || w.status === 'starting' || w.status === 'restarting')) {
              this._spawnEncoder(id);
            }
          }
          if (this.settings.audioEnabled !== false) {
            for (const id of Array.from(this.screenAudio.keys())) {
              this.startScreenAudio(id);
            }
          }
        }
      }
    })().finally(() => {
      this._engineStartPromise = null;
    });

    return this._engineStartPromise;
  }

  stopWebRtcEngine() {
    clearTimeout(this._engineRestartTimer);
    this._engineRestartTimer = null;
    if (this.engineProc) {
      try { this.engineProc.kill('SIGKILL'); } catch {}
      this.engineProc = null;
    }
    this.engineStatus = 'stopped';
  }

  // ===== Direct Zero-Buffer WASAPI Opus Audio Stream =====
  setDefaultAudioDevice(deviceId) {
    return new Promise((resolve) => {
      if (!deviceId || !fs.existsSync(this.audioCapturePath)) return resolve({ ok: false, error: 'missing deviceId' });
      execFile(this.audioCapturePath, ['--set-default', deviceId], { timeout: 4000, windowsHide: true }, (err, stdout) => {
        try {
          resolve(JSON.parse((stdout || '').trim()));
        } catch {
          resolve({ ok: !err, error: err ? err.message : null });
        }
      });
    });
  }

  restoreHostSpeakerSync() {
    if (!this.savedSpeakerId || !fs.existsSync(this.audioCapturePath)) return;
    try {
      execFileSync(this.audioCapturePath, ['--set-default', this.savedSpeakerId], { timeout: 3000, windowsHide: true });
      this.savedSpeakerId = null;
    } catch {}
  }

  async applyHostSpeakerMute(mute) {
    await this.refreshAudioDevices();
    if (!this.audioDevices.length) return { ok: false, error: 'ไม่พบอุปกรณ์เสียงบนเครื่อง' };

    if (mute) {
      const curDefault = this.audioDevices.find((d) => d.isDefault) || this.audioDevices[0];
      const realSpeaker = this.audioDevices.find((d) => /speaker|ลำโพง/i.test(d.name));

      // Prefer a virtual audio sink or silent non-speaker output (even if it is already default!)
      const preferredSilent =
        this.audioDevices.find((d) => /virtual|vb-audio|cable|vdd/i.test(d.name)) ||
        this.audioDevices.find((d) => d.id === this.settings.audioDevice && d.id !== 'default' && !/speaker|ลำโพง/i.test(d.name)) ||
        this.audioDevices.find((d) => /headphone|digital|spdif|hdmi|display/i.test(d.name)) ||
        this.audioDevices.find((d) => !/speaker|ลำโพง/i.test(d.name)) ||
        this.audioDevices.find((d) => d.id !== curDefault.id);

      if (!preferredSilent) {
        return {
          ok: false,
          error: 'เครื่องนี้มีอุปกรณ์เสียงแค่อันเดียว — กรุณาเปิด Virtual Audio ใน VirtualDriverControl → Audio ก่อน',
        };
      }

      if (!this.savedSpeakerId) {
        if (realSpeaker && realSpeaker.id !== preferredSilent.id) {
          this.savedSpeakerId = realSpeaker.id;
        } else if (curDefault && curDefault.id !== preferredSilent.id) {
          this.savedSpeakerId = curDefault.id;
        }
      }

      if (curDefault.id !== preferredSilent.id) {
        const sw = await this.setDefaultAudioDevice(preferredSilent.id);
        if (!sw.ok) return sw;
      }

      this.settings.muteHostSpeaker = true;
      this.settings.audioDevice = preferredSilent.id;
      this.settings.audioEnabled = true;
      await this.refreshAudioDevices();
      this.startAudioStream();
      return { ok: true, routedTo: preferredSilent.name };
    }

    // Unmute host speaker -> switch Windows default playback back to real Speakers
    const targetRestore =
      this.savedSpeakerId ||
      (this.audioDevices.find((d) => /speaker|ลำโพง/i.test(d.name)) || this.audioDevices[0]).id;

    if (targetRestore) {
      await this.setDefaultAudioDevice(targetRestore);
    }
    this.savedSpeakerId = null;
    this.settings.muteHostSpeaker = false;
    this.settings.audioDevice = 'default';
    await this.refreshAudioDevices();
    if (this.settings.audioEnabled !== false) this.startAudioStream();
    return { ok: true };
  }

  // ===== Per-Screen Isolated Audio Capture (Windows 11 Process Loopback by Monitor Rect) =====
  _resolveScreenAudioTarget(screenId) {
    const screen = this._getScreenConfig(screenId);
    if (!screen) return null;
    const displayIdx = Number(screen.displayIndex) || 0;
    const displayInfo = this.displays[displayIdx] || this.displays[0] || {
      x: 0, y: 0, width: 1920, height: 1080,
    };
    const winRegion = screen.sourceType === 'window' ? this.windowBounds.get(screenId) : null;
    const rectArg = winRegion
      ? `${winRegion.absX},${winRegion.absY},${winRegion.width},${winRegion.height}`
      : `${displayInfo.x},${displayInfo.y},${displayInfo.width},${displayInfo.height}`;
    const useSystemAudio = screenId === 'mirror' && screen.audioMode !== 'display';
    const deviceArg = this.settings.audioDevice || 'default';
    const capArgs = useSystemAudio
      ? ['--device', deviceArg]
      : ['--rect', rectArg];
    const targetKey = useSystemAudio ? `device:${deviceArg}` : `rect:${rectArg}`;
    return { rectArg, capArgs, targetKey };
  }

  ensureScreenAudio(screenId) {
    if (this.settings.audioEnabled === false || !fs.existsSync(this.audioCapturePath)) {
      return;
    }
    const target = this._resolveScreenAudioTarget(screenId);
    if (!target) return;
    const existing = this.screenAudio.get(screenId);
    if (
      existing &&
      !existing.manualStop &&
      existing.targetKey === target.targetKey &&
      existing.cap && existing.cap.exitCode === null && !existing.cap.killed &&
      existing.ff && existing.ff.exitCode === null && !existing.ff.killed
    ) {
      // Keep running audio capture/encoder uninterrupted during video encoder respawns!
      return;
    }
    this.startScreenAudio(screenId);
  }

  startScreenAudio(screenId) {
    this.stopScreenAudio(screenId);
    if (this.settings.audioEnabled === false || !fs.existsSync(this.audioCapturePath)) {
      return;
    }
    const target = this._resolveScreenAudioTarget(screenId);
    if (!target) return;
    const { rectArg, capArgs, targetKey } = target;

    const cap = spawn(this.audioCapturePath, capArgs, {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const audioBitrate = this._isLowBandwidthMode() ? '64k' : '96k';
    const ff = spawn(
      this.ffmpegPath,
      [
        '-hide_banner',
        '-loglevel', 'warning',
        '-fflags', 'nobuffer+flush_packets',
        '-flags', 'low_delay',
        '-f', 's16le',
        '-ar', '48000',
        '-ac', '2',
        '-i', 'pipe:0',
        '-vn',
        '-c:a', 'libopus',
        '-b:a', audioBitrate,
        '-vbr', 'on',
        '-dtx', '1',
        '-fec', '1',
        '-packet_loss', '10',
        '-application', 'lowdelay',
        '-frame_duration', '20',
        '-f', 'ogg',
        '-page_duration', '20000',
        '-flush_packets', '1',
        'pipe:1',
      ],
      { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true }
    );

    const ingReq = http.request({
      hostname: '127.0.0.1',
      port: this.getWebRtcHttpPort(),
      path: `/ingest/audio/${screenId}`,
      method: 'POST',
      headers: { 'Transfer-Encoding': 'chunked' },
    });
    const entry = {
      screenId,
      rect: rectArg,
      targetKey,
      cap,
      ff,
      ingReq,
      manualStop: false,
      audioApps: [],
      audioPeak: 0,
    };
    this.screenAudio.set(screenId, entry);

    const onExit = () => {
      if (this.screenAudio.get(screenId) !== entry) return;
      try { cap.kill('SIGKILL'); } catch {}
      try { ff.kill('SIGKILL'); } catch {}
      try { ingReq.destroy(); } catch {}
      this.screenAudio.delete(screenId);

      if (entry.manualStop || this.stopping || this.settings.audioEnabled === false) return;
      const w = this.workers.get(screenId);
      if (w && (w.status === 'running' || w.status === 'starting' || w.status === 'restarting')) {
        clearTimeout(this.audioRestartTimers.get(screenId));
        const timer = setTimeout(() => {
          this.audioRestartTimers.delete(screenId);
          const wNow = this.workers.get(screenId);
          if (!this.stopping && this.settings.audioEnabled !== false && !this.screenAudio.has(screenId) && wNow && (wNow.status === 'running' || wNow.status === 'starting' || wNow.status === 'restarting')) {
            this.startScreenAudio(screenId);
          }
        }, 2000);
        this.audioRestartTimers.set(screenId, timer);
      }
    };

    ingReq.on('socket', (s) => s.setNoDelay(true));
    ingReq.on('response', (res) => res.resume());
    ingReq.on('error', onExit);
    ingReq.on('close', () => {
      if (!entry.manualStop && this.screenAudio.get(screenId) === entry) onExit();
    });

    cap.stdout.on('error', () => {});
    ff.stdout.on('error', () => {});
    ff.stdin.on('error', () => {});
    cap.stdout.pipe(ff.stdin);
    ff.stdout.pipe(ingReq);

    let capStderrBuf = '';
    cap.stderr.on('data', (c) => {
      capStderrBuf += c.toString('utf8');
      const lines = capStderrBuf.split(/\r?\n/);
      capStderrBuf = lines.pop() || '';
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        if (trimmed.startsWith('@AUDIO_STATE ')) {
          try {
            const st = JSON.parse(trimmed.slice(13));
            entry.audioApps = Array.isArray(st.apps) ? st.apps : [];
            entry.audioPeak = entry.audioApps.reduce((mx, a) => Math.max(mx, Number(a.peak) || 0), 0);
          } catch {}
        } else {
          this.audioError = `${screenId}: ${trimmed}`;
        }
      }
    });
    ff.stderr.on('data', (c) => {
      const s = c.toString('utf8').trim();
      if (s && !s.includes('size=') && !s.includes('Guessed Channel Layout')) {
        this.audioError = `${screenId}: ${s}`;
      }
    });

    this.audioStatus = 'running';
    this.audioError = null;

    cap.on('error', onExit);
    ff.on('error', onExit);
    cap.on('exit', onExit);
    ff.on('exit', onExit);
  }

  stopScreenAudio(screenId) {
    clearTimeout(this.audioRestartTimers.get(screenId));
    this.audioRestartTimers.delete(screenId);
    const entry = this.screenAudio.get(screenId);
    if (!entry) return;
    entry.manualStop = true;
    if (entry.ingReq) { try { entry.ingReq.destroy(); } catch {} }
    if (entry.cap) { try { entry.cap.kill('SIGKILL'); } catch {} }
    if (entry.ff) { try { entry.ff.kill('SIGKILL'); } catch {} }
    this.screenAudio.delete(screenId);
  }

  startAudioStream() {
    this.stopAudioStream();
    if (this.settings.audioEnabled === false || !fs.existsSync(this.audioCapturePath)) {
      this.audioStatus = 'stopped';
      return;
    }
    this.audioStatus = 'running';
    this.audioError = null;
    for (const [screenId, w] of this.workers.entries()) {
      if (w && (w.status === 'running' || w.status === 'starting')) {
        this.startScreenAudio(screenId);
      }
    }
  }

  stopAudioStream() {
    clearTimeout(this.audioRestartTimer);
    for (const timer of this.audioRestartTimers.values()) clearTimeout(timer);
    this.audioRestartTimers.clear();
    for (const screenId of Array.from(this.screenAudio.keys())) {
      this.stopScreenAudio(screenId);
    }
    if (this.audioIngestReq) { try { this.audioIngestReq.destroy(); } catch {} this.audioIngestReq = null; }
    if (this.audioCaptureProc) { try { this.audioCaptureProc.kill('SIGKILL'); } catch {} this.audioCaptureProc = null; }
    if (this.audioFfmpegProc) { try { this.audioFfmpegProc.kill('SIGKILL'); } catch {} this.audioFfmpegProc = null; }
    this.audioStatus = 'stopped';
  }

  // ===== Effective Quality Resolver (Auto-Adaptive OR Manual Override) =====
  resolveEffectiveParams(screen) {
    const winRegion = screen.sourceType === 'window' ? this.windowBounds.get(screen.id) : null;
    const displayIdx = winRegion ? winRegion.displayIndex : (Number(screen.displayIndex) || 0);
    const displayInfo = (winRegion && winRegion.displayInfo) || this.displays[displayIdx] || this.displays[0] || {
      x: 0, y: 0, width: 1920, height: 1080,
    };

    const useAuto = this.settings.autoQuality !== false && screen.manualQuality !== true;
    if (useAuto) {
      const dup = this.getDuplicateConfig();
      const allScreens = dup && dup.enabled !== false
        ? [...this.settings.screens, dup]
        : this.settings.screens;
      const activeScreensCount = Math.max(
        1,
        allScreens.filter((s) => {
          if (!s.enabled) return false;
          if (this.settings.onDemandEncoding !== false) {
            return (this.viewerCounts.get(s.id) || 0) > 0 || s.id === screen.id;
          }
          return true;
        }).length
      );
      const detectedNet = this.detectNetworkType();
      const effectiveNet = detectedNet === 'event'
        ? 'event'
        : this.tunnelActive
        ? 'hotspot'
        : detectedNet;
      const prof = computeAutoStreamProfile({
        hardware: this.hardware,
        networkType: effectiveNet,
        nativeWidth: displayInfo.width,
        nativeHeight: displayInfo.height,
        activeViewers: activeScreensCount,
      });
      if (this.tunnelActive) {
        // Tight Capped-CQ VBR ceiling over Cloudflare Tunnel eliminates TCP edge congestion & keeps latency ultra-low!
        prof.bitrateKbps = Math.min(prof.bitrateKbps, activeScreensCount >= 3 ? 1400 : 1800);
        prof.fps = Math.min(prof.fps, 30);
      } else if (this.hotspotActive && effectiveNet !== 'event') {
        // Prevent UDP flood from choking Windows Wi-Fi Direct SoftAP virtual adapter
        const cap = activeScreensCount <= 1 ? 3800 : activeScreensCount === 2 ? 2600 : 2000;
        prof.bitrateKbps = Math.min(prof.bitrateKbps, cap);
        if (activeScreensCount >= 2) prof.fps = Math.min(prof.fps, 30);
      }
      prof.width = Math.max(64, Number(prof.width) & ~1);
      prof.height = Math.max(64, Number(prof.height) & ~1);
      return { ...prof, isAuto: true, activeScreensCount };
    }

    return {
      width: Math.max(64, (Number(screen.width) || 1920) & ~1),
      height: Math.max(64, (Number(screen.height) || 1080) & ~1),
      fps: Number(screen.fps) || 60,
      bitrateKbps: Number(screen.bitrateKbps) || 5000,
      isAuto: false,
      activeScreensCount: Math.max(1, this.workers.size),
    };
  }

  _buildEncoderArgs(params, encoder) {
    const width = params.width;
    const height = params.height;
    const fps = params.fps;
    const pixels = width * height;
    const lowBw = this._isLowBandwidthMode();
    const isEvent = this.detectNetworkType() === 'event';
    const maxrate = Math.max(600, Math.round(params.bitrateKbps));
    // Capped-CQ VBR target average stays lower than peak maxrate so static slides use ~150-400 kbps!
    const targetAvg = Math.max(500, Math.round(maxrate * (isEvent ? 0.65 : 0.72)));
    // Tight VBV prevents single-frame bursts from overflowing crowded Wi-Fi AP / SoftAP TX queues
    const bufsize = Math.max(800, Math.round(maxrate * (lowBw ? 0.35 : 0.45)));
    const cq = isEvent ? '25' : lowBw ? '24' : '22';
    let profile = this._resolveH264Profile();
    let level = '4.2';

    if (pixels > 1920 * 1080) {
      if (pixels >= 3840 * 2160 && fps > 30) {
        level = '5.2';
        profile = 'high';
      } else {
        level = '5.1';
        if (profile === 'baseline') profile = 'main';
      }
    }

    const kfSec = this._resolveKeyframeSec();
    const gop = Math.max(24, Math.round(fps * kfSec));
    const forceKfArgs = ['-force_key_frames', `expr:gte(t,n_forced*${kfSec.toFixed(1)})`];
    const colorArgs = [
      '-color_range', 'tv',
      '-colorspace', 'bt709',
      '-color_primaries', 'bt709',
      '-color_trc', 'bt709',
    ];

    if (encoder === 'h264_qsv') {
      return [
        '-c:v', 'h264_qsv',
        '-profile:v', profile,
        '-level:v', level,
        '-preset', 'faster',
        '-low_power', '1',
        '-look_ahead', '0',
        '-async_depth', '1',
        '-bf', '0',
        '-refs', '1',
        '-qmin', '18',
        '-qmax', lowBw ? '36' : '32',
        '-g', String(gop),
        '-idr_interval', '1',
        '-forced_idr', '1',
        ...forceKfArgs,
        ...colorArgs,
        '-b:v', `${targetAvg}k`,
        '-maxrate', `${maxrate}k`,
        '-bufsize', `${bufsize}k`,
      ];
    }

    if (encoder === 'h264_nvenc') {
      const nvPreset = (params.activeScreensCount || 1) >= 3 ? 'p3' : 'p4';
      return [
        '-c:v', 'h264_nvenc',
        '-profile:v', profile,
        '-level:v', level,
        '-preset', nvPreset,
        '-tune', 'ull',
        '-zerolatency', '1',
        '-rc', 'vbr',
        '-cq', cq,
        '-b:v', '0',
        '-spatial-aq', '1',
        '-aq-strength', '8',
        '-bf', '0',
        '-g', String(gop),
        '-forced-idr', '1',
        ...forceKfArgs,
        ...colorArgs,
        '-maxrate', `${maxrate}k`,
        '-bufsize', `${bufsize}k`,
      ];
    }

    if (encoder === 'h264_amf') {
      // AMD AMF requires 'constrained_baseline' (rejects 'baseline' with Invalid argument!)
      const amfProfile = profile === 'baseline' ? 'constrained_baseline' : profile;
      return [
        '-c:v', 'h264_amf',
        '-profile:v', amfProfile,
        '-level:v', level,
        '-usage', 'ultralowlatency',
        '-latency', 'true',
        '-quality', 'balanced',
        '-async_depth', '1',
        '-rc', 'vbr_latency',
        '-vbaq', 'true',
        '-min_qp_i', '18',
        '-max_qp_i', '36',
        '-min_qp_p', '18',
        '-max_qp_p', '36',
        '-bf', '0',
        '-g', String(gop),
        '-forced_idr', 'true',
        ...forceKfArgs,
        ...colorArgs,
        '-b:v', `${targetAvg}k`,
        '-maxrate', `${maxrate}k`,
        '-bufsize', `${bufsize}k`,
      ];
    }

    return [
      '-c:v', 'libx264',
      '-profile:v', profile,
      '-level:v', level,
      '-preset', 'superfast',
      '-tune', 'zerolatency',
      '-crf', cq,
      '-bf', '0',
      '-refs', '1',
      '-g', String(gop),
      ...forceKfArgs,
      ...colorArgs,
      '-maxrate', `${maxrate}k`,
      '-bufsize', `${bufsize}k`,
    ];
  }

  _buildFfmpegArgs(screen, params, captureBackend, encoder, winRegion = null) {
    const { width, height, fps } = params;
    const displayIdx = Number(screen.displayIndex) || 0;
    const displayInfo = this.displays[displayIdx] || this.displays[0] || {
      x: 0, y: 0, width: 1920, height: 1080,
    };

    const pixFmt = encoder === 'libx264' ? 'yuv420p' : 'nv12';
    const preInputArgs = [];
    const inputArgs = [];
    let vf = '';

    const isWindowMode = screen.sourceType === 'window' && winRegion && captureBackend !== 'test';
    const winScalePad =
      `scale=${width}:${height}:force_original_aspect_ratio=decrease:force_divisible_by=2:flags=bicubic:out_color_matrix=bt709:out_range=tv,` +
      `pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2:black,setsar=1,format=${pixFmt}`;
    const sameDisplaySize = Number(displayInfo.width) === width && Number(displayInfo.height) === height;
    const displayScaleFilter = sameDisplaySize
      ? `scale=out_color_matrix=bt709:out_range=tv,format=${pixFmt}`
      : `scale=${width}:${height}:flags=bicubic:out_color_matrix=bt709:out_range=tv,format=${pixFmt}`;

    if (captureBackend === 'test') {
      inputArgs.push('-re', '-f', 'lavfi', '-i', `testsrc2=size=${width}x${height}:rate=${fps}`);
      vf = `scale=${width}:${height}:out_color_matrix=bt709:out_range=tv,format=${pixFmt}`;
    } else if (isWindowMode && captureBackend === 'gdigrab_window' && winRegion.hwnd) {
      inputArgs.push(
        '-f', 'gdigrab',
        '-framerate', String(fps),
        '-draw_mouse', '1',
        '-i', `hwnd=${winRegion.hwnd}`
      );
      vf = winScalePad;
    } else if (isWindowMode && captureBackend === 'gdigrab') {
      inputArgs.push(
        '-f', 'gdigrab',
        '-framerate', String(fps),
        '-draw_mouse', '1',
        '-offset_x', String(winRegion.absX),
        '-offset_y', String(winRegion.absY),
        '-video_size', `${winRegion.width}x${winRegion.height}`,
        '-i', 'desktop'
      );
      vf = winScalePad;
    } else if (isWindowMode) {
      // DXGI Desktop Duplication cropped to the window's live physical bounds (zero black screen on Chrome/Games/Office!)
      inputArgs.push(
        '-f', 'lavfi',
        '-i', `ddagrab=output_idx=${winRegion.displayIndex}:offset_x=${winRegion.relX}:offset_y=${winRegion.relY}:video_size=${winRegion.width}x${winRegion.height}:framerate=${fps}:draw_mouse=1`
      );
      vf = `hwdownload,format=bgra,${winScalePad}`;
    } else if (captureBackend === 'gdigrab') {
      inputArgs.push(
        '-f', 'gdigrab',
        '-framerate', String(fps),
        '-draw_mouse', '1',
        '-offset_x', String(displayInfo.x),
        '-offset_y', String(displayInfo.y),
        '-video_size', `${displayInfo.width}x${displayInfo.height}`,
        '-i', 'desktop'
      );
      vf = displayScaleFilter;
    } else if (captureBackend === 'ddagrab_qsv' && encoder === 'h264_qsv') {
      preInputArgs.push(
        '-init_hw_device', 'd3d11va=d3d',
        '-init_hw_device', 'qsv=qsv@d3d',
        '-filter_hw_device', 'qsv'
      );
      inputArgs.push('-f', 'lavfi', '-i', `ddagrab=output_idx=${displayIdx}:framerate=${fps}:draw_mouse=1`);
      // GPU zero-copy with exact BT.709 TV-range color conversion (prevents washed/shifted colors)
      vf = `hwmap=derive_device=qsv,vpp_qsv=w=${width}:h=${height}:format=nv12:out_range=tv:out_color_matrix=bt709:out_color_primaries=bt709:out_color_transfer=bt709`;
    } else {
      inputArgs.push('-f', 'lavfi', '-i', `ddagrab=output_idx=${displayIdx}:framerate=${fps}:draw_mouse=1`);
      vf = `hwdownload,format=bgra,${displayScaleFilter}`;
    }

    const encoderArgs = this._buildEncoderArgs(params, encoder);

    // Zero-buffer raw Annex-B H.264 pipe directly into Pion WebRTC Engine!
    return [
      '-hide_banner',
      '-loglevel', 'warning',
      '-stats',
      '-stats_period', '1',
      ...preInputArgs,
      '-probesize', '32',
      '-analyzeduration', '0',
      '-fflags', 'nobuffer+flush_packets',
      '-flags', 'low_delay',
      ...inputArgs,
      '-vf', vf,
      '-an',
      ...encoderArgs,
      '-f', 'h264',
      '-flush_packets', '1',
      'pipe:1',
    ];
  }

  // ===== On-Demand Viewer Lifecycle Hooks =====
  onViewerJoin(screenId, authoritativeCount = null) {
    clearTimeout(this.idleTimers.get(screenId));
    this.idleTimers.delete(screenId);

    const prev = this.viewerCounts.get(screenId) || 0;
    const next = Number.isInteger(authoritativeCount) && authoritativeCount >= 0
      ? Math.max(1, authoritativeCount)
      : prev + 1;
    this.viewerCounts.set(screenId, next);

    const screen = this._getScreenConfig(screenId);
    if (!screen || !screen.enabled) return;

    const w = this.workers.get(screenId);
    if (!w || w.status === 'standby' || w.status === 'stopped' || (w.status === 'error' && !w.manualStop)) {
      this._spawnEncoder(screenId);
    }
    if (prev === 0 && next > 0 && this.settings.autoQuality !== false) {
      this._scheduleNetworkEncoderSync();
    }
  }

  onViewerLeave(screenId, authoritativeCount = null) {
    const prev = this.viewerCounts.get(screenId) || 0;
    const next = Number.isInteger(authoritativeCount) && authoritativeCount >= 0
      ? authoritativeCount
      : Math.max(0, prev - 1);
    this.viewerCounts.set(screenId, next);

    if (prev > 0 && next === 0 && this.settings.autoQuality !== false) {
      this._scheduleNetworkEncoderSync();
    }

    if (next === 0 && this.settings.onDemandEncoding !== false) {
      clearTimeout(this.idleTimers.get(screenId));
      const timer = setTimeout(() => {
        if ((this.viewerCounts.get(screenId) || 0) === 0 && this.settings.onDemandEncoding !== false) {
          const s = this._getScreenConfig(screenId);
          if (s && s.enabled) {
            this._putStandby(screenId);
          }
        }
      }, 15000);
      this.idleTimers.set(screenId, timer);
    }
  }

  _putStandby(screenId) {
    this.stopScreenAudio(screenId);
    const existing = this.workers.get(screenId);
    if (existing) {
      existing.manualStop = true;
      clearTimeout(existing.restartTimer);
      if (existing.ingestReq) { try { existing.ingestReq.destroy(); } catch {} existing.ingestReq = null; }
      if (existing.proc) { try { existing.proc.kill('SIGKILL'); } catch {} existing.proc = null; }
    }
    const screen = this._getScreenConfig(screenId);
    const params = screen ? this.resolveEffectiveParams(screen) : null;
    this.workers.set(screenId, {
      id: screenId,
      proc: null,
      ingestReq: null,
      status: 'standby',
      encoder: this.getActiveEncoder(),
      captureBackend: null,
      effectiveParams: params,
      fallbackStep: 0,
      startedAt: Date.now(),
      fps: 0,
      bitrate: '',
      lastError: null,
      restartTimer: null,
      manualStop: false,
    });
  }

  startScreen(screenId, overrideBackend = null) {
    const screen = this._getScreenConfig(screenId);
    if (!screen) throw new Error(`Unknown screen: ${screenId}`);

    const desiredMode = overrideBackend || screen.captureMode || 'auto';
    if (screen.sourceType === 'window') {
      if (desiredMode !== 'test' && !screen.windowHwnd && !screen.windowTitle) {
        this.stopScreen(screenId);
        this.workers.set(screenId, {
          id: screenId,
          proc: null,
          ingestReq: null,
          status: 'stopped',
          encoder: this.getActiveEncoder(),
          captureBackend: null,
          effectiveParams: null,
          fallbackStep: 0,
          startedAt: Date.now(),
          fps: 0,
          bitrate: '',
          lastError: 'ยังไม่ได้เลือกหน้าต่างโปรแกรม — กรุณาเลือกหน้าต่างในหน้า Admin หรือสลับเป็นแชร์จอทั้งหมด',
          restartTimer: null,
          manualStop: true,
        });
        return;
      }
    } else if (desiredMode !== 'test' && Number(screen.displayIndex) >= this.displays.length) {
      this.stopScreen(screenId);
      this.workers.set(screenId, {
        id: screenId,
        proc: null,
        ingestReq: null,
        status: 'stopped',
        encoder: this.getActiveEncoder(),
        captureBackend: null,
        effectiveParams: null,
        fallbackStep: 0,
        startedAt: Date.now(),
        fps: 0,
        bitrate: '',
        lastError: `ยังไม่พบจอที่เลือก (Display ${screen.displayIndex}) — เครื่องนี้มีทั้งหมด ${this.displays.length} จอ กรุณาเลือกจอใหม่ในหน้า Admin`,
        restartTimer: null,
        manualStop: true,
      });
      return;
    }

    // In On-Demand mode, if no viewer is currently connected, stay in 0%-GPU Standby until a TV joins!
    const viewers = this.viewerCounts.get(screenId) || 0;
    if (!overrideBackend && this.settings.onDemandEncoding !== false && viewers === 0) {
      this._putStandby(screenId);
      return;
    }

    this._spawnEncoder(screenId, overrideBackend);
  }

  async _spawnEncoder(screenId, overrideBackend = null) {
    const screen = this._getScreenConfig(screenId);
    if (!screen) return;

    // Keep audio running seamlessly when video encoder respawns!
    this.stopScreen(screenId, { keepAudio: true });
    const gen = (this.spawnGenerations.get(screenId) || 0) + 1;
    this.spawnGenerations.set(screenId, gen);

    const encoder = this.getActiveEncoder();
    const desiredMode = overrideBackend || screen.captureMode || 'auto';

    let winRegion = null;
    if (screen.sourceType === 'window' && desiredMode !== 'test') {
      const cached = this.windowBounds.get(screenId);
      const isFresh =
        cached &&
        Date.now() - (cached.updatedAt || 0) < 2500 &&
        (!screen.windowHwnd || normalizeHwnd(cached.hwnd) === normalizeHwnd(screen.windowHwnd));
      winRegion = isFresh ? cached : await this.resolveWindowForScreen(screenId, { restoreIfMinimized: true });
      if (this.stopping || this.spawnGenerations.get(screenId) !== gen) return;
      if (!winRegion) {
        this.stopScreenAudio(screenId);
        this.workers.set(screenId, {
          id: screenId,
          proc: null,
          ingestReq: null,
          status: 'error',
          encoder,
          captureBackend: null,
          effectiveParams: this.resolveEffectiveParams(screen),
          fallbackStep: 0,
          startedAt: Date.now(),
          fps: 0,
          bitrate: '',
          lastError: 'ไม่พบหน้าต่างโปรแกรมที่เลือก (อาจถูกปิดไปแล้ว) — กรุณาเลือกหน้าต่างใหม่หรือสลับเป็นแชร์จอทั้งหมด',
          restartTimer: null,
          manualStop: true,
        });
        return;
      }
    } else {
      this.windowBounds.delete(screenId);
    }

    let captureBackend = desiredMode;
    if (screen.sourceType !== 'window' && captureBackend === 'gdigrab_window') {
      captureBackend = 'auto';
    }
    if (captureBackend === 'auto') {
      if (screen.sourceType === 'window') {
        captureBackend = 'ddagrab';
      } else {
        captureBackend = encoder === 'h264_qsv' ? 'ddagrab_qsv' : 'ddagrab';
      }
    }

    const params = this.resolveEffectiveParams(screen);
    const encodeSignature = this._computeEncodeSignature(screen, params, encoder);
    const args = this._buildFfmpegArgs(screen, params, captureBackend, encoder, winRegion);

    const worker = {
      id: screenId,
      proc: null,
      ingestReq: null,
      status: 'starting',
      encoder,
      captureBackend,
      effectiveParams: params,
      encodeSignature,
      fallbackStep:
        overrideBackend === 'gdigrab_window'
          ? 3
          : overrideBackend === 'gdigrab'
          ? 2
          : overrideBackend === 'ddagrab'
          ? 1
          : 0,
      startedAt: Date.now(),
      fps: 0,
      bitrate: '',
      lastError: null,
      restartTimer: null,
      manualStop: false,
    };
    this.workers.set(screenId, worker);
    if (screen.sourceType === 'window') {
      this._ensureWindowTracker();
    }

    const proc = spawn(this.ffmpegPath, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    worker.proc = proc;
    proc.on('error', (err) => {
      if (worker.proc === proc) worker.proc = null;
      worker.status = 'error';
      worker.lastError = `ไม่พบหรือเปิด FFmpeg ไม่ได้ (${this.ffmpegPath}): ${err.message}`;
    });

    const ingReq = http.request({
      hostname: '127.0.0.1',
      port: this.getWebRtcHttpPort(),
      path: `/ingest/video/${screenId}?fps=${encodeURIComponent(params.fps || 60)}`,
      method: 'POST',
      headers: { 'Transfer-Encoding': 'chunked' },
    });
    const onIngestBroken = () => {
      if (worker.ingestReq === ingReq) worker.ingestReq = null;
      // If ingest pipe broke while FFmpeg is still alive (e.g. engine restart), kill FFmpeg so it restarts cleanly!
      if (!worker.manualStop && !this.stopping && worker.proc === proc && proc.exitCode === null && !proc.killed) {
        try { proc.kill('SIGKILL'); } catch {}
      }
    };
    ingReq.on('socket', (s) => s.setNoDelay(true));
    ingReq.on('response', (res) => res.resume());
    ingReq.on('error', onIngestBroken);
    ingReq.on('close', onIngestBroken);
    worker.ingestReq = ingReq;

    proc.stdout.on('error', () => {});
    proc.stdout.pipe(ingReq);

    // Ensure isolated per-screen audio is running without killing/restarting an already-healthy audio stream!
    if (this.settings.audioEnabled !== false) {
      this.ensureScreenAudio(screenId);
    }

    let stderrTail = '';
    proc.stderr.on('data', (chunk) => {
      const text = chunk.toString('utf8');
      stderrTail = (stderrTail + text).slice(-2000);
      const fpsMatch = text.match(/fps=\s*([\d.]+)/);
      const brMatch = text.match(/bitrate=\s*([^\s]+)/);
      if (fpsMatch) {
        worker.fps = parseFloat(fpsMatch[1]);
        if (worker.status === 'starting') {
          worker.status = 'running';
          worker.lastError = null;
        }
      }
      if (brMatch && brMatch[1] !== 'N/A') {
        worker.bitrate = brMatch[1];
      }
    });

    proc.on('exit', async (code) => {
      if (worker.proc === proc) worker.proc = null;
      if (worker.ingestReq === ingReq) {
        try { ingReq.destroy(); } catch {}
        worker.ingestReq = null;
      }
      if (worker.manualStop || this.stopping) {
        if (worker.status !== 'standby') worker.status = 'stopped';
        return;
      }

      const ranMs = Date.now() - worker.startedAt;
      const cleanErr = stderrTail
        .split(/\r?\n/)
        .filter((l) => l.trim() && !l.includes('frame='))
        .slice(-3)
        .join(' | ');

      if ((screen.captureMode || 'auto') === 'auto' && ranMs < 6000) {
        if (worker.fallbackStep === 0 && captureBackend === 'ddagrab_qsv') {
          this._spawnEncoder(screenId, 'ddagrab');
          return;
        }
        if (worker.fallbackStep <= 1 && (captureBackend === 'ddagrab' || captureBackend === 'ddagrab_qsv')) {
          await this.refreshDisplays();
          if (worker.manualStop || this.stopping || this.workers.get(screenId) !== worker) return;
          this._spawnEncoder(screenId, 'gdigrab');
          return;
        }
        if (screen.sourceType === 'window' && worker.fallbackStep === 2 && captureBackend === 'gdigrab') {
          this._spawnEncoder(screenId, 'gdigrab_window');
          return;
        }
      }

      worker.status = 'error';
      worker.lastError = cleanErr || `FFmpeg exited with code ${code}`;

      clearTimeout(worker.restartTimer);
      worker.restartTimer = setTimeout(async () => {
        const latest = this._getScreenConfig(screenId);
        if (!this.stopping && latest && latest.enabled && !worker.manualStop && this.workers.get(screenId) === worker) {
          await this.refreshDisplays();
          if (this.stopping || worker.manualStop || this.workers.get(screenId) !== worker) return;
          this.startScreen(screenId);
        }
      }, 3000);
    });
  }

  stopScreen(screenId, { keepAudio = false } = {}) {
    this.spawnGenerations.set(screenId, (this.spawnGenerations.get(screenId) || 0) + 1);
    clearTimeout(this.idleTimers.get(screenId));
    this.idleTimers.delete(screenId);
    if (!keepAudio) {
      this.stopScreenAudio(screenId);
    }
    const worker = this.workers.get(screenId);
    if (!worker) return;
    worker.manualStop = true;
    clearTimeout(worker.restartTimer);
    if (worker.ingestReq) { try { worker.ingestReq.destroy(); } catch {} worker.ingestReq = null; }
    if (worker.proc) { try { worker.proc.kill('SIGKILL'); } catch {} worker.proc = null; }
    worker.status = keepAudio ? 'restarting' : 'stopped';
    worker.fps = 0;
    worker.bitrate = '';
    if (!keepAudio) {
      this._stopWindowTrackerIfIdle();
    }
  }

  async startEnabledScreens(runtimeMode = 'extend') {
    this.runtimeMode = runtimeMode === 'duplicate' ? 'duplicate' : 'extend';
    await this.startWebRtcEngine();
    if (this.settings.audioEnabled !== false) {
      if (this.settings.muteHostSpeaker !== false) {
        const res = await this.applyHostSpeakerMute(true);
        if (!res.ok) {
          // Graceful fallback on single-output PCs: still capture default endpoint
          this.startAudioStream();
        }
      } else {
        this.startAudioStream();
      }
    }
    const dup = this.getDuplicateConfig();
    if (dup.enabled !== false) {
      this.startScreen('mirror');
    }
    if (this.runtimeMode !== 'duplicate') {
      for (const screen of this.settings.screens) {
        if (screen.enabled) {
          this.startScreen(screen.id);
        }
      }
    }
  }

  openIsolatedBrowserForScreen(screenId) {
    const screen = this.settings.screens.find((s) => s.id === screenId);
    if (!screen) return { ok: false, error: 'Screen not found' };

    const displayIdx = Number(screen.displayIndex) || 0;
    const d = this.displays[displayIdx] || this.displays[0] || { x: 0, y: 0, width: 1920, height: 1080 };

    const pf = process.env.ProgramFiles || 'C:\\Program Files';
    const pf86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
    const localApp = process.env.LOCALAPPDATA || '';
    const candidates = [
      { name: 'Brave', path: path.join(pf, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe') },
      { name: 'Brave', path: path.join(localApp, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe') },
      { name: 'Chrome', path: path.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe') },
      { name: 'Chrome', path: path.join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe') },
      { name: 'Chrome', path: path.join(localApp, 'Google', 'Chrome', 'Application', 'chrome.exe') },
      { name: 'Edge', path: path.join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe') },
      { name: 'Edge', path: path.join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe') },
    ];
    const found = candidates.find((c) => c.path && fs.existsSync(c.path));
    if (!found) {
      return { ok: false, error: 'ไม่พบ Brave / Chrome / Edge บนเครื่องนี้' };
    }

    const profileDir = path.join(this.rootDir, 'data', 'profiles', screenId);
    fs.mkdirSync(profileDir, { recursive: true });

    const proc = spawn(
      found.path,
      [
        `--user-data-dir=${profileDir}`,
        '--new-window',
        '--no-first-run',
        '--no-default-browser-check',
        `--window-position=${d.x + 20},${d.y + 20}`,
        `--window-size=${Math.max(800, d.width - 40)},${Math.max(600, d.height - 60)}`,
        'about:blank',
      ],
      { detached: true, stdio: 'ignore', windowsHide: false }
    );
    proc.on('error', () => {});
    proc.unref();
    return { ok: true, browser: found.name, screenId, rect: `${d.x},${d.y},${d.width}x${d.height}` };
  }

  getStatus() {
    // Detect if the exact same PID (e.g. shared Chrome/Brave process) is open across 2+ screens
    const pidScreens = new Map();
    for (const [sid, entry] of this.screenAudio.entries()) {
      for (const app of entry.audioApps || []) {
        if (!pidScreens.has(app.pid)) pidScreens.set(app.pid, new Set());
        pidScreens.get(app.pid).add(sid);
      }
    }

    const screens = this.settings.screens.map((s) => {
      this._normalizeScreenSource(s);
      const w = this.workers.get(s.id);
      const eff = (w && w.effectiveParams) || this.resolveEffectiveParams(s);
      const aEntry = this.screenAudio.get(s.id);
      const winRegion = s.sourceType === 'window' ? this.windowBounds.get(s.id) : null;
      const audioApps = aEntry ? (aEntry.audioApps || []) : [];
      const audioPeak = aEntry ? (aEntry.audioPeak || 0) : 0;
      const sharedSet = new Set();
      const sharedExes = new Set();
      for (const app of audioApps) {
        const owners = pidScreens.get(app.pid);
        if (owners && owners.size > 1) {
          sharedExes.add(app.exe);
          for (const other of owners) {
            if (other !== s.id) sharedSet.add(other);
          }
        }
      }
      return {
        ...s,
        windowBounds: winRegion
          ? { x: winRegion.absX, y: winRegion.absY, width: winRegion.width, height: winRegion.height, displayIndex: winRegion.displayIndex }
          : null,
        effectiveWidth: eff.width,
        effectiveHeight: eff.height,
        effectiveFps: eff.fps,
        effectiveBitrateKbps: eff.bitrateKbps,
        usingAutoQuality: eff.isAuto,
        viewers: this.viewerCounts.get(s.id) || 0,
        status: w ? w.status : 'stopped',
        captureBackend: w ? w.captureBackend : null,
        encoder: w ? w.encoder : this.getActiveEncoder(),
        liveFps: w ? w.fps : 0,
        liveBitrate: w ? w.bitrate : '',
        lastError: w ? w.lastError : null,
        uptimeSec: w && w.status === 'running' ? Math.floor((Date.now() - w.startedAt) / 1000) : 0,
        audioApps,
        audioPeak,
        audioSharedWith: Array.from(sharedSet),
        audioSharedExes: Array.from(sharedExes),
      };
    });

    const dupCfg = this.getDuplicateConfig();
    const dw = this.workers.get('mirror');
    const deff = (dw && dw.effectiveParams) || this.resolveEffectiveParams(dupCfg);
    const dAudio = this.screenAudio.get('mirror');
    const dWinRegion = dupCfg.sourceType === 'window' ? this.windowBounds.get('mirror') : null;
    const duplicate = {
      ...dupCfg,
      id: 'mirror',
      windowBounds: dWinRegion
        ? { x: dWinRegion.absX, y: dWinRegion.absY, width: dWinRegion.width, height: dWinRegion.height, displayIndex: dWinRegion.displayIndex }
        : null,
      effectiveWidth: deff.width,
      effectiveHeight: deff.height,
      effectiveFps: deff.fps,
      effectiveBitrateKbps: deff.bitrateKbps,
      usingAutoQuality: deff.isAuto,
      viewers: this.viewerCounts.get('mirror') || 0,
      status: dw ? dw.status : 'stopped',
      captureBackend: dw ? dw.captureBackend : null,
      encoder: dw ? dw.encoder : this.getActiveEncoder(),
      liveFps: dw ? dw.fps : 0,
      liveBitrate: dw ? dw.bitrate : '',
      lastError: dw ? dw.lastError : null,
      uptimeSec: dw && dw.status === 'running' ? Math.floor((Date.now() - dw.startedAt) / 1000) : 0,
      audioApps: dAudio ? (dAudio.audioApps || []) : [],
      audioPeak: dAudio ? (dAudio.audioPeak || 0) : 0,
    };

    const maxPlayoutMs = this.resolveMaxPlayoutMs();
    return {
      runtimeMode: this.runtimeMode,
      mediamtx: {
        engine: `Direct Zero-Buffer Pion WebRTC (playout-delay=0..${maxPlayoutMs}ms)`,
        status: this.engineStatus,
        error: this.engineError,
        httpPort: this.getWebRtcHttpPort(),
        mediaPort: this.getWebRtcMediaPort(),
        maxPlayoutMs,
      },
      hardware: this.hardware,
      autoQuality: this.settings.autoQuality !== false,
      onDemandEncoding: this.settings.onDemandEncoding !== false,
      networkMode: this.settings.networkMode || 'auto',
      detectedNetworkType: this.detectNetworkType(),
      audio: {
        enabled: this.settings.audioEnabled !== false,
        device: this.settings.audioDevice || 'default',
        muteHostSpeaker: Boolean(this.settings.muteHostSpeaker),
        status: this.audioStatus,
        error: this.audioError,
        devices: this.audioDevices,
      },
      encoder: {
        configured: this.settings.encoder,
        active: this.getActiveEncoder(),
        available: this.availableEncoders,
      },
      h264Profile: this.settings.h264Profile,
      displays: this.displays,
      windows: this.windows,
      standby: this.getStandbyConfig(),
      duplicate,
      screens,
    };
  }

  stopAll() {
    this.stopping = true;
    clearTimeout(this._networkSyncTimer);
    this._networkSyncTimer = null;
    clearInterval(this.windowTrackerTimer);
    this.windowTrackerTimer = null;
    this.stopAudioStream();
    this.restoreHostSpeakerSync();
    for (const id of this.workers.keys()) {
      this.stopScreen(id);
    }
    this.stopWebRtcEngine();
  }
}

module.exports = StreamManager;
