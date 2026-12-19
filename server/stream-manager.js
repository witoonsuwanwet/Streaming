'use strict';

const fs = require('fs');
const http = require('http');
const net = require('net');
const os = require('os');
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
    this.wgcCapturePath = path.join(this.binDir, 'wgc-capture.exe');
    this.vddHelperPath = path.join(this.binDir, 'vdd-helper.exe');

    this.settings = settings;
    this.detectedEncoder = null;
    this.availableEncoders = [];
    this.cudaScaleSupported = false;
    this.d3d11DirectFailed = false;
    this.hardware = null;
    this.displays = [];
    this.windows = [];
    this.windowChannels = new Map();   // 'win_<hex>' -> dynamic Windows Mode channel config
    this._windowMissingStrikes = new Map(); // id -> consecutive missing enumeration count (prevents false close on alt-tab/focus switch)
    this._windowsModeSyncTimer = null;
    this._windowsModeSyncBusy = false;
    this._lastWindowSyncAt = 0;
    this._winBrowserSeq = 0;
    this.onWindowChannelClosed = null; // Optional callback(screenId, closedChan) to return TV viewers to menu immediately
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
    this.ddagrabFailures = new Map(); // screenId -> timestamps[] for >6s repeated crash fallback (R3-13)
    this.viewerCounts = new Map();  // screenId -> number of active viewers
    this.externalMseViewers = new Map();    // screenId -> number of external Tunnel MSE viewers (Phase 3)
    this.externalWebRtcViewers = new Map(); // screenId -> number of external STUN WebRTC viewers (Phase 3)
    this.externalHevcCompat = new Map();    // screenId -> boolean (false if any external MSE viewer lacks HEVC support)
    this.lastViewerSeq = new Map(); // screenId -> monotonic notification seq from webrtc-engine (R3-03)
    this.rtcpState = new Map();     // screenId -> { lossPct, pli, nack, highLossSince, lowLossSince, bitrateScale, congested }
    this.idleTimers = new Map();    // screenId -> timeout to sleep when 0 viewers
    this.runtimeMode = 'extend';    // 'extend' (Extend + Duplicate), 'duplicate' (Duplicate only, 0 VDD), or 'windows' (Open App Windows via WGC, 0 VDD)
    this.tunnelActive = false;      // Cloudflare Tunnel process state (does NOT throttle LAN screens with 0 external viewers!)
    this.hotspotActive = false;     // When PC Offline Wi-Fi Direct SoftAP is active, cap UDP burst rate so SoftAP stays rock-solid
    this._wifiHotspotHint = false;  // Detected Android 11+/iOS phone hotspot or metered Wi-Fi (R3-11)
    this._wifiHintTimer = null;
    this._wlanScanDisabled = false;
    this.networkSyncDebounceMs = 3000;
    this._networkSyncTimer = null;
    this.onScreenCodecChanged = null; // Optional callback(screenId, codec) to hot-restart MseBridge when codec flips
    this.stopping = false;
  }

  _boostChildPriority(proc) {
    if (!proc || !proc.pid || process.platform !== 'win32') return;
    try {
      os.setPriority(proc.pid, os.constants.priority.PRIORITY_ABOVE_NORMAL);
    } catch {}
  }

  _removeWindowChannel(id, reason = 'window-closed') {
    const closedChan = this.windowChannels.get(id) || null;
    this.windowChannels.delete(id);
    this._windowMissingStrikes.delete(id);
    this.stopScreen(id);
    this.deleteEngineChannel(id);
    this.workers.delete(id);
    this.viewerCounts.delete(id);
    this.externalMseViewers.delete(id);
    this.externalWebRtcViewers.delete(id);
    this.externalHevcCompat.delete(id);
    this.rtcpState.delete(id);
    this.lastViewerSeq.delete(id);
    if (closedChan && typeof this.onWindowChannelClosed === 'function') {
      try {
        this.onWindowChannelClosed(id, { ...closedChan, reason });
      } catch {}
    }
  }

  getExternalViewerCount(screenId) {
    return (this.externalMseViewers.get(screenId) || 0) + (this.externalWebRtcViewers.get(screenId) || 0);
  }

  hasExternalViewersFor(screenId) {
    return this.getExternalViewerCount(screenId) > 0;
  }

  hasAnyExternalViewers() {
    for (const c of this.externalMseViewers.values()) {
      if (c > 0) return true;
    }
    for (const c of this.externalWebRtcViewers.values()) {
      if (c > 0) return true;
    }
    return false;
  }

  _hasSustainedCongestion() {
    for (const st of this.rtcpState.values()) {
      if (st && st.congested) return true;
    }
    return false;
  }

  resolveMaxPlayoutMs() {
    const extra = this._hasSustainedCongestion() ? 40 : 0;
    if (this.hasAnyExternalViewers()) return 220 + extra;
    const netType = this.detectNetworkType();
    if (netType === 'event' || netType === 'hotspot' || this.hotspotActive) return 100 + extra;
    if (netType === 'ethernet') return 50 + extra;
    return 80 + extra; // Wi-Fi / default
  }

  _resolveVideoCodec(screenId = null) {
    if (screenId && this.hasExternalViewersFor(screenId) && this.externalHevcCompat.get(screenId) === false) {
      return 'h264';
    }
    const cfgEnc = String(this.settings.encoder || '').toLowerCase();
    if (cfgEnc.startsWith('hevc_')) return 'hevc';
    if (this.settings.videoCodec === 'hevc') return 'hevc';
    return 'h264';
  }

  _resolveH264Profile() {
    const p = this.settings.h264Profile;
    if (p === 'baseline' || p === 'main' || p === 'high') return p;
    return 'high';
  }

  _resolveKeyframeSec(screenId = null) {
    if (screenId && this.hasExternalViewersFor(screenId)) return 2.0; // 60-frame GOP @ 30fps minimizes giant IDR spikes over TCP Tunnel
    return 2.0; // 2.0s GOP cuts packet-loss recovery time by 33% vs 3.0s while keeping IDR burst overhead low
  }

  _isLowBandwidthMode(screenId = null) {
    if (screenId ? this.hasExternalViewersFor(screenId) : this.hasAnyExternalViewers()) return true;
    if (this.hotspotActive) return true;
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
    const kfSec = this._resolveKeyframeSec(screen.id);
    const gop = Math.max(24, Math.round(params.fps * kfSec));
    const profile = this._resolveH264Profile();
    const codec = this._resolveVideoCodec(screen.id);
    const lowBw = this._isLowBandwidthMode(screen.id);
    const rtcpScale = (this.rtcpState.get(screen.id) && this.rtcpState.get(screen.id).bitrateScale) || 1.0;
    return JSON.stringify({
      encoder,
      codec,
      width: params.width,
      height: params.height,
      fps: params.fps,
      bitrateKbps: params.bitrateKbps,
      rtcpScale,
      kfSec,
      gop,
      profile,
      lowBw,
      displayIndex: screen.sourceType === 'wgc_window' ? 0 : (Number(screen.displayIndex) || 0),
      sourceType: screen.sourceType || 'display',
      captureMode: screen.captureMode || 'auto',
      hwnd: screen.sourceType === 'wgc_window' ? (screen.hwnd || '') : '',
    });
  }

  _reconcileScreenEncoder(screenId) {
    if (this.stopping) return false;
    const w = this.workers.get(screenId);
    if (!w || (w.status !== 'running' && w.status !== 'starting')) return false;
    if (this.settings.onDemandEncoding !== false && (this.viewerCounts.get(screenId) || 0) === 0 && !this.hasExternalViewersFor(screenId)) {
      return false;
    }
    const screen = this._getScreenConfig(screenId);
    if (!screen) return false;
    const prevCodec = w.encoder && w.encoder.startsWith('hevc_') ? 'hevc' : 'h264';
    const nextParams = this.resolveEffectiveParams(screen);
    const nextEncoder = this.getActiveEncoder(screenId);
    const nextCodec = nextEncoder.startsWith('hevc_') ? 'hevc' : 'h264';
    const nextSig = this._computeEncodeSignature(screen, nextParams, nextEncoder);
    if (w.encodeSignature && w.encodeSignature === nextSig) {
      return false;
    }
    this._spawnEncoder(screenId);
    if (prevCodec !== nextCodec && typeof this.onScreenCodecChanged === 'function') {
      try { this.onScreenCodecChanged(screenId, nextCodec); } catch {}
    }
    return true;
  }

  _reconcileRunningEncoders() {
    if (this.stopping) return [];
    const restarted = [];
    for (const id of Array.from(this.workers.keys())) {
      if (this._reconcileScreenEncoder(id)) {
        restarted.push(id);
      }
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
    // Phase 3: Do NOT globally throttle or respawn LAN encoders when 0 external viewers are watching!
    if (!next) {
      this.externalMseViewers.clear();
      this.externalWebRtcViewers.clear();
      this.externalHevcCompat.clear();
      this._scheduleNetworkEncoderSync();
    }
    this.syncPlayoutDelay();
  }

  setExternalMseViewers(screenId, { extCount = 0, allHevc = true } = {}) {
    const prevCount = this.externalMseViewers.get(screenId) || 0;
    const prevHevc = this.externalHevcCompat.get(screenId);
    const nextCount = Math.max(0, Number(extCount) || 0);
    if (nextCount > 0) {
      this.externalMseViewers.set(screenId, nextCount);
      this.externalHevcCompat.set(screenId, Boolean(allHevc));
    } else {
      this.externalMseViewers.delete(screenId);
      this.externalHevcCompat.delete(screenId);
    }
    if (prevCount !== nextCount || prevHevc !== this.externalHevcCompat.get(screenId)) {
      this.syncPlayoutDelay();
      // Only reconcile THIS screen when external presence flips (0 <-> >0) or HEVC compatibility changes — never disturb other LAN screens!
      if ((prevCount === 0) !== (nextCount === 0) || prevHevc !== this.externalHevcCompat.get(screenId)) {
        this._reconcileScreenEncoder(screenId);
      }
    }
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
        audioMode: 'display',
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
    if (!d.audioMode) d.audioMode = 'display';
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

  winIdFromHwnd(hwnd) {
    const norm = normalizeHwnd(hwnd);
    if (!norm) return '';
    return `win_${norm.replace(/^0x/i, '').toLowerCase()}`;
  }

  isWindowChannelId(screenId) {
    return typeof screenId === 'string' && /^win_[0-9a-f]+$/i.test(screenId);
  }

  _normalizeScreenSource(screen) {
    if (!screen) return null;
    if (typeof screen.audioVolume !== 'number' || !Number.isFinite(screen.audioVolume)) screen.audioVolume = 100;
    screen.audioVolume = Math.max(0, Math.min(100, Math.round(screen.audioVolume)));
    if (typeof screen.audioMuted !== 'boolean') screen.audioMuted = false;
    if (typeof screen.standby !== 'boolean') screen.standby = false;

    // Windows Mode dynamic WGC channels preserve their HWND & sourceType untouched
    if (this.isWindowChannelId(screen.id) || screen.sourceType === 'wgc_window') {
      screen.sourceType = 'wgc_window';
      if (typeof screen.allowControl !== 'boolean') screen.allowControl = false;
      return screen;
    }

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
    if (this.isWindowChannelId(screenId)) {
      const wc = this.windowChannels.get(screenId.toLowerCase()) || null;
      return this._normalizeScreenSource(wc);
    }
    const s = this.settings.screens.find((item) => item.id === screenId) || null;
    return this._normalizeScreenSource(s);
  }

  _isIgnoredWindowsModeWindow(win) {
    if (!win || !win.hwnd) return true;
    const title = String(win.title || '').trim();
    // Skip LAN Extend TV Admin / Server console windows so TVs only see actual user apps
    if (/^LAN Extend TV(\s|$|—|-)/i.test(title)) return true;
    return false;
  }

  async syncWindowChannels({ force = false, windowsList = null } = {}) {
    if (this.stopping) return Array.from(this.windowChannels.values());
    const now = Date.now();
    if (!force && !windowsList && now - this._lastWindowSyncAt < 2000 && this.windowChannels.size > 0) {
      return Array.from(this.windowChannels.values());
    }
    if (this._windowsModeSyncBusy && !windowsList) {
      return Array.from(this.windowChannels.values());
    }
    this._windowsModeSyncBusy = true;
    try {
      let fresh = windowsList;
      if (!Array.isArray(fresh)) {
        const res = typeof listWindowsSafe === 'function'
          ? await listWindowsSafe(this.displays)
          : { ok: true, windows: await listWindows(this.displays) };
        if (!res || !res.ok || !Array.isArray(res.windows)) {
          return Array.from(this.windowChannels.values());
        }
        fresh = res.windows;
        this.windows = fresh;
      }
      this._lastWindowSyncAt = Date.now();

      const seenIds = new Set();
      for (const win of fresh) {
        if (this._isIgnoredWindowsModeWindow(win)) continue;
        const normHwnd = normalizeHwnd(win.hwnd);
        if (!normHwnd) continue;
        const id = this.winIdFromHwnd(normHwnd);
        if (!id) continue;
        seenIds.add(id);

        const prev = this.windowChannels.get(id);
        const title = String(win.title || '').trim();
        const procName = String(win.processName || '').trim();
        const shortName = (title || procName || id).slice(0, 80);

        const nextChan = {
          id,
          hwnd: normHwnd,
          windowHwnd: normHwnd,
          name: shortName,
          windowTitle: title || procName || id,
          windowProcess: procName || 'app',
          pid: Number(win.pid) || 0,
          minimized: Boolean(win.minimized),
          winX: Number(win.x) || 0,
          winY: Number(win.y) || 0,
          winWidth: Math.max(64, Number(win.width) || 1280),
          winHeight: Math.max(64, Number(win.height) || 720),
          displayIndex: Number(win.displayIndex) || 0,
          sourceType: 'wgc_window',
          captureMode: 'wgc',
          enabled: true,
          width: prev && prev.manualQuality ? prev.width : 1920,
          height: prev && prev.manualQuality ? prev.height : 1080,
          fps: prev && prev.manualQuality ? prev.fps : 60,
          bitrateKbps: prev && prev.manualQuality ? prev.bitrateKbps : 5000,
          manualQuality: prev ? Boolean(prev.manualQuality) : false,
          audioVolume: prev && Number.isFinite(prev.audioVolume) ? prev.audioVolume : 100,
          audioMuted: prev ? Boolean(prev.audioMuted) : false,
          standby: prev ? Boolean(prev.standby) : false,
          allowControl: prev ? Boolean(prev.allowControl) : false,
        };
        this.windowChannels.set(id, nextChan);
      }

      // Clean up windows that were genuinely closed (never kill an active window on a single alt-tab / cloak / enumeration blip!)
      for (const id of Array.from(this.windowChannels.keys())) {
        if (seenIds.has(id)) {
          this._windowMissingStrikes.delete(id);
          continue;
        }
        const worker = this.workers.get(id);
        // If wgc-capture.exe is actively running for this HWND, it checks Win32 IsWindow(hwnd) every 250ms:
        // trust its live liveness check over a transient desktop window enumeration omission!
        if (worker && worker.wgcProc && worker.wgcProc.exitCode === null && !worker.windowClosed) {
          this._windowMissingStrikes.delete(id);
          continue;
        }
        if (worker && worker.windowClosed) {
          this._removeWindowChannel(id, 'window-closed');
          continue;
        }
        const strikes = (this._windowMissingStrikes.get(id) || 0) + 1;
        this._windowMissingStrikes.set(id, strikes);
        if (strikes >= 2) {
          this._removeWindowChannel(id, 'window-closed');
        }
      }
      return Array.from(this.windowChannels.values());
    } finally {
      this._windowsModeSyncBusy = false;
    }
  }

  startWindowsModeWatcher() {
    if (this._windowsModeSyncTimer || this.stopping) return;
    this._windowsModeSyncTimer = setInterval(() => {
      if (this.stopping || this.runtimeMode !== 'windows') {
        this.stopWindowsModeWatcher();
        return;
      }
      this.syncWindowChannels().catch(() => {});
    }, 3000);
    if (this._windowsModeSyncTimer.unref) this._windowsModeSyncTimer.unref();
  }

  stopWindowsModeWatcher() {
    if (this._windowsModeSyncTimer) {
      clearInterval(this._windowsModeSyncTimer);
      this._windowsModeSyncTimer = null;
    }
  }

  stopAllWindowChannels() {
    this.stopWindowsModeWatcher();
    for (const id of Array.from(this.windowChannels.keys())) {
      this._removeWindowChannel(id, 'mode-changed');
    }
    this._windowMissingStrikes.clear();
  }

  async init() {
    const [displays, , gpus] = await Promise.all([
      listWindowsDisplays(),
      this.refreshAudioDevices(),
      detectGpus(),
      this.detectEncoders(),
      this._refreshWifiHotspotHint(),
    ]);
    this.displays = displays;
    this.windows = await listWindows(this.displays);
    this.hardware = classifyHardware(gpus, this.availableEncoders);

    // Suppress Windows 60s WLAN background scan stalls in Mode [1] & Mode [2] whenever on Wi-Fi/Hotspot (R3-11)
    const netType = this.detectNetworkType();
    if (netType === 'wifi' || netType === 'hotspot' || netType === 'event') {
      this.setWlanBackgroundScan(false);
    }
    this._wifiHintTimer = setInterval(() => {
      if (!this.stopping) this._refreshWifiHotspotHint();
    }, 20000);
    if (this._wifiHintTimer.unref) this._wifiHintTimer.unref();
  }

  setWlanBackgroundScan(enabled, { sync = false } = {}) {
    if (process.platform !== 'win32' || !fs.existsSync(this.vddHelperPath)) return;
    const arg = enabled ? 'on' : 'off';
    if (sync) {
      try {
        execFileSync(this.vddHelperPath, ['wlan-scan', arg], { timeout: 1500, windowsHide: true });
        this._wlanScanDisabled = !enabled;
      } catch {}
      return;
    }
    execFile(this.vddHelperPath, ['wlan-scan', arg], { timeout: 3000, windowsHide: true }, (err) => {
      if (!err) {
        this._wlanScanDisabled = !enabled;
      }
    });
  }

  // Detect Android 11+/iOS random-subnet phone hotspots via current Wi-Fi SSID & Windows metered cost (R3-11)
  _refreshWifiHotspotHint() {
    return new Promise((resolve) => {
      if (process.platform !== 'win32') return resolve(false);
      execFile('netsh', ['wlan', 'show', 'interfaces'], { timeout: 2500, windowsHide: true }, (err, stdout) => {
        if (err || !stdout) {
          this._wifiHotspotHint = false;
          return resolve(false);
        }
        const ssidMatch = stdout.match(/^\s*SSID\s*:\s*(.+)$/mi);
        const ssid = ssidMatch ? ssidMatch[1].trim().toLowerCase() : '';
        const hotspotRe = /\b(iphone|ipad|galaxy|pixel|xiaomi|redmi|poco|oppo|vivo|realme|oneplus|huawei|honor|nothing|hotspot|androidap|mobile\s*ap)\b/i;
        const matched = Boolean(ssid && hotspotRe.test(ssid));
        this._wifiHotspotHint = matched;
        resolve(matched);
      });
    });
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
          const strikes = (this._windowMissingStrikes.get(id) || 0) + 1;
          this._windowMissingStrikes.set(id, strikes);
          if (strikes < 2) continue;
          this._windowMissingStrikes.delete(id);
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
        this._windowMissingStrikes.delete(id);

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
    // USB-C Phone Tethering (RNDIS / Apple Mobile Device Ethernet) eliminates 1 Wi-Fi hop -> treat as wired ethernet (R3-11)
    if (primary.isUsbTether) {
      return 'ethernet';
    }
    if (
      iface.includes('local area connection*') ||
      ip.startsWith('192.168.43.') ||
      ip.startsWith('172.20.10.') ||
      ip.startsWith('192.168.137.')
    ) {
      return 'hotspot';
    }
    if (iface.includes('ethernet') || /\blan\b/.test(iface)) {
      return 'ethernet';
    }
    if (this._wifiHotspotHint) {
      return 'hotspot';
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
        id: 'hevc_nvenc',
        label: 'NVIDIA NVENC HEVC (hevc_nvenc)',
        probeArgs: [
          '-hide_banner', '-loglevel', 'error',
          '-f', 'lavfi', '-i', 'color=c=black:s=256x256:r=30:d=0.1',
          '-vf', 'format=nv12',
          '-c:v', 'hevc_nvenc', '-preset', 'p1', '-bf', '0', '-f', 'null', '-',
        ],
      },
      {
        id: 'hevc_qsv',
        label: 'Intel Quick Sync HEVC (hevc_qsv)',
        probeArgs: [
          '-hide_banner', '-loglevel', 'error',
          '-f', 'lavfi', '-i', 'color=c=black:s=256x256:r=30:d=0.1',
          '-vf', 'format=nv12',
          '-c:v', 'hevc_qsv', '-low_power', '1', '-bf', '0', '-f', 'null', '-',
        ],
      },
      {
        id: 'hevc_amf',
        label: 'AMD AMF HEVC (hevc_amf)',
        probeArgs: [
          '-hide_banner', '-loglevel', 'error',
          '-f', 'lavfi', '-i', 'color=c=black:s=256x256:r=30:d=0.1',
          '-vf', 'format=nv12',
          '-c:v', 'hevc_amf', '-usage', 'ultralowlatency', '-quality', 'speed', '-bf', '0', '-f', 'null', '-',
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

    // Probe H.264 wave and HEVC wave separately so consumer GeForce GPUs (concurrent NVENC session cap) never contend!
    const h264Candidates = candidates.filter((c) => !c.id.startsWith('hevc_'));
    const hevcCandidates = candidates.filter((c) => c.id.startsWith('hevc_'));

    const h264Results = await Promise.all(
      h264Candidates.map(async (enc) => ({ enc, ok: await this._probeFfmpeg(enc.probeArgs) }))
    );
    const hevcResults = await Promise.all(
      hevcCandidates.map(async (enc) => ({ enc, ok: await this._probeFfmpeg(enc.probeArgs) }))
    );
    const results = [...h264Results, ...hevcResults];
    const hasNvenc = results.some((r) => r.ok && (r.enc.id === 'h264_nvenc' || r.enc.id === 'hevc_nvenc'));
    this.cudaScaleSupported = hasNvenc
      ? await this._probeFfmpeg([
          '-hide_banner', '-loglevel', 'error',
          '-init_hw_device', 'cuda=cu', '-filter_hw_device', 'cu',
          '-f', 'lavfi', '-i', 'color=c=black:s=256x256:r=30:d=0.1',
          '-vf', 'format=bgra,hwupload_cuda,scale_cuda=w=256:h=256:format=nv12',
          '-c:v', 'h264_nvenc', '-preset', 'p1', '-bf', '0', '-f', 'null', '-',
        ], 15000)
      : false;
    const available = results
      .filter((r) => r.ok)
      .map((r) => ({ id: r.enc.id, label: r.enc.label }));
    this.availableEncoders = available;
    const firstH264 = available.find((e) => e.id.startsWith('h264_') || e.id === 'libx264');
    this.detectedEncoder = firstH264 ? firstH264.id : (available.length > 0 ? available[0].id : 'libx264');
    return { detected: this.detectedEncoder, available: this.availableEncoders };
  }

  _probeFfmpeg(args, timeoutMs = 6000) {
    return new Promise((resolve) => {
      execFile(this.ffmpegPath, args, { timeout: timeoutMs, windowsHide: true }, (err) => resolve(!err));
    });
  }

  getActiveEncoder(screenId = null) {
    const wantHevc = this._resolveVideoCodec(screenId) === 'hevc';
    const hasEnc = (id) => this.availableEncoders.some((e) => e.id === id);

    let chosen;
    if (this.settings.encoder && this.settings.encoder !== 'auto') {
      chosen = this.settings.encoder;
    } else if (this.hardware && this.hardware.recommendedEncoder) {
      chosen = this.hardware.recommendedEncoder;
    } else {
      chosen = this.detectedEncoder || 'libx264';
    }

    if (wantHevc && !chosen.startsWith('hevc_')) {
      const mapped = chosen.replace(/^h264_/, 'hevc_');
      if (mapped.startsWith('hevc_') && hasEnc(mapped)) return mapped;
      const anyHevc = this.availableEncoders.find((e) => e.id.startsWith('hevc_'));
      if (anyHevc) return anyHevc.id;
    }
    if (!wantHevc && chosen.startsWith('hevc_')) {
      const mapped = chosen.replace(/^hevc_/, 'h264_');
      if (mapped.startsWith('h264_') && hasEnc(mapped)) return mapped;
      const anyH264 = this.availableEncoders.find((e) => e.id.startsWith('h264_'));
      if (anyH264) return anyH264.id;
      return 'libx264';
    }
    return chosen;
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
      this._boostChildPriority(proc);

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

  // ===== Per-Screen Isolated Audio Capture (Windows 11 Process Loopback by Monitor Rect or Direct HWND) =====
  _resolveScreenAudioTarget(screenId) {
    const screen = this._getScreenConfig(screenId);
    if (!screen) return null;
    if (screen.sourceType === 'wgc_window' && screen.hwnd) {
      return {
        rectArg: '',
        capArgs: ['--hwnd', screen.hwnd],
        targetKey: `hwnd:${screen.hwnd}`,
      };
    }
    const displayIdx = Number(screen.displayIndex) || 0;
    const displayInfo = this.displays[displayIdx] || this.displays[0] || {
      x: 0, y: 0, width: 1920, height: 1080,
    };
    const winRegion = screen.sourceType === 'window' ? this.windowBounds.get(screenId) : null;
    const rectArg = winRegion
      ? `${winRegion.absX},${winRegion.absY},${winRegion.width},${winRegion.height}`
      : `${displayInfo.x},${displayInfo.y},${displayInfo.width},${displayInfo.height}`;
    const useSystemAudio = screenId === 'mirror' && screen.audioMode === 'system';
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
    this._boostChildPriority(cap);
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
        '-dtx', '0',
        '-fec', '1',
        '-packet_loss', '10',
        '-application', 'lowdelay',
        '-frame_duration', '20',
        '-f', 'ogg',
        '-page_duration', '20000',
        '-flush_packets', '1',
        'pipe:1',
      ],
      { stdio: [cap.stdout, 'pipe', 'pipe'], windowsHide: true }
    );
    this._boostChildPriority(ff);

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

  // On-demand system loopback audio for /wall (/whep/audio/whep -> /ingest/audio, R3-02)
  startWallAudio() {
    if (this.stopping || this.settings.audioEnabled === false || !fs.existsSync(this.audioCapturePath)) {
      return;
    }
    if (
      this.audioCaptureProc && this.audioCaptureProc.exitCode === null && !this.audioCaptureProc.killed &&
      this.audioFfmpegProc && this.audioFfmpegProc.exitCode === null && !this.audioFfmpegProc.killed
    ) {
      return;
    }
    this.stopWallAudio();
    const deviceArg = this.settings.audioDevice || 'default';
    const cap = spawn(this.audioCapturePath, ['--device', deviceArg], {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this._boostChildPriority(cap);
    const audioBitrate = this._isLowBandwidthMode() ? '64k' : '96k';
    const ff = spawn(
      this.ffmpegPath,
      [
        '-hide_banner', '-loglevel', 'warning',
        '-fflags', 'nobuffer+flush_packets', '-flags', 'low_delay',
        '-f', 's16le', '-ar', '48000', '-ac', '2', '-i', 'pipe:0',
        '-vn', '-c:a', 'libopus', '-b:a', audioBitrate,
        '-vbr', 'on', '-dtx', '0', '-fec', '1', '-packet_loss', '10',
        '-application', 'lowdelay', '-frame_duration', '20',
        '-f', 'ogg', '-page_duration', '20000', '-flush_packets', '1', 'pipe:1',
      ],
      { stdio: [cap.stdout, 'pipe', 'pipe'], windowsHide: true }
    );
    this._boostChildPriority(ff);
    const ingReq = http.request({
      hostname: '127.0.0.1',
      port: this.getWebRtcHttpPort(),
      path: '/ingest/audio',
      method: 'POST',
      headers: { 'Transfer-Encoding': 'chunked' },
    });
    ingReq.on('socket', (s) => s.setNoDelay(true));
    ingReq.on('response', (res) => res.resume());

    this.audioCaptureProc = cap;
    this.audioFfmpegProc = ff;
    this.audioIngestReq = ingReq;

    const cleanupWall = () => {
      if (this.audioCaptureProc === cap) this.audioCaptureProc = null;
      if (this.audioFfmpegProc === ff) this.audioFfmpegProc = null;
      if (this.audioIngestReq === ingReq) this.audioIngestReq = null;
      try { ingReq.destroy(); } catch {}
      try { cap.kill('SIGKILL'); } catch {}
      try { ff.kill('SIGKILL'); } catch {}
    };
    ingReq.on('error', cleanupWall);
    ingReq.on('close', cleanupWall);
    cap.on('error', cleanupWall);
    cap.on('exit', cleanupWall);
    ff.on('error', cleanupWall);
    ff.on('exit', cleanupWall);

    cap.stdout.on('error', () => {});
    ff.stdout.on('error', () => {});
    ff.stdout.pipe(ingReq);
  }

  stopWallAudio() {
    if (this.audioIngestReq) { try { this.audioIngestReq.destroy(); } catch {} this.audioIngestReq = null; }
    if (this.audioCaptureProc) { try { this.audioCaptureProc.kill('SIGKILL'); } catch {} this.audioCaptureProc = null; }
    if (this.audioFfmpegProc) { try { this.audioFfmpegProc.kill('SIGKILL'); } catch {} this.audioFfmpegProc = null; }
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
    if ((this.viewerCounts.get('audio') || 0) > 0) {
      this.startWallAudio();
    }
  }

  stopAudioStream() {
    clearTimeout(this.audioRestartTimer);
    for (const timer of this.audioRestartTimers.values()) clearTimeout(timer);
    this.audioRestartTimers.clear();
    for (const screenId of Array.from(this.screenAudio.keys())) {
      this.stopScreenAudio(screenId);
    }
    this.stopWallAudio();
    this.audioStatus = 'stopped';
  }

  // ===== Effective Quality Resolver (Auto-Adaptive OR Manual Override) =====
  resolveEffectiveParams(screen) {
    const winRegion = screen.sourceType === 'window' ? this.windowBounds.get(screen.id) : null;
    const displayIdx = winRegion ? winRegion.displayIndex : (Number(screen.displayIndex) || 0);
    const displayInfo = (winRegion && winRegion.displayInfo) || this.displays[displayIdx] || this.displays[0] || {
      x: 0, y: 0, width: 1920, height: 1080,
    };

    const hasExt = this.hasExternalViewersFor(screen.id);
    const useAuto = this.settings.autoQuality !== false && screen.manualQuality !== true;
    if (useAuto) {
      const dup = this.getDuplicateConfig();
      const allScreens = this.runtimeMode === 'windows'
        ? Array.from(this.windowChannels.values())
        : (dup && dup.enabled !== false ? [...this.settings.screens, dup] : this.settings.screens);
      const activeScreensCount = Math.max(
        1,
        allScreens.filter((s) => {
          if (!s.enabled) return false;
          if (this.runtimeMode === 'windows' || this.settings.onDemandEncoding !== false) {
            return (this.viewerCounts.get(s.id) || 0) > 0 || this.hasExternalViewersFor(s.id) || s.id === screen.id;
          }
          return true;
        }).length
      );
      const detectedNet = this.detectNetworkType();
      // Phase 3: Only switch THIS screen into Internet/Tunnel budgeting when external viewers are ACTUALLY watching it!
      // Turning Tunnel ON with 0 external viewers NEVER degrades local LAN/Wi-Fi TVs.
      const effectiveNet = detectedNet === 'event'
        ? 'event'
        : hasExt
        ? 'hotspot'
        : detectedNet;
      // On constrained Mobile Hotspot / Event Wi-Fi with multiple enabled Extend screens, budget fairly across
      // all enabled screens from the start so the 1st TV does not hog 4.5 Mbps and starve TV2/TV3 into latency/disconnect!
      const enabledExtendCount = this.runtimeMode === 'duplicate'
        ? 1
        : this.runtimeMode === 'windows'
        ? activeScreensCount
        : Math.max(1, this.settings.screens.filter((s) => s.enabled).length);
      const isSharedHotspot = !hasExt && (effectiveNet === 'hotspot' || effectiveNet === 'event' || this.hotspotActive);
      const budgetViewers = isSharedHotspot && enabledExtendCount >= 2
        ? Math.max(activeScreensCount, enabledExtendCount)
        : activeScreensCount;
      const prof = computeAutoStreamProfile({
        hardware: this.hardware,
        networkType: effectiveNet,
        nativeWidth: displayInfo.width,
        nativeHeight: displayInfo.height,
        activeViewers: budgetViewers,
        videoCodec: this._resolveVideoCodec(screen.id),
      });
      if (hasExt) {
        // Internet-safe 30fps profile: halves packet/fragment rate & DOUBLES bits-per-frame vs 60fps over Cloudflare Tunnel!
        const cfgCap = Math.max(800, Math.min(8000, Number(this.settings.tunnelMaxBitrateKbps) || 2400));
        const multiCap = activeScreensCount >= 3 ? Math.min(cfgCap, 1500) : activeScreensCount === 2 ? Math.min(cfgCap, 1900) : cfgCap;
        prof.fps = Math.min(prof.fps, 30);
        prof.bitrateKbps = Math.min(prof.bitrateKbps, multiCap);
        if (activeScreensCount >= 3 && prof.width > 1280) {
          prof.width = 1280;
          prof.height = 720;
        }
      } else if (this.hotspotActive && effectiveNet !== 'event') {
        // Prevent UDP flood from choking Windows Wi-Fi Direct SoftAP virtual adapter while preserving 60fps smoothness
        const cap = activeScreensCount <= 1 ? 4200 : activeScreensCount === 2 ? 3200 : 2400;
        prof.bitrateKbps = Math.min(prof.bitrateKbps, cap);
      }
      if (screen.sourceType === 'wgc_window' && (isSharedHotspot || activeScreensCount >= 3)) {
        // In Windows Mode over Mobile Hotspot / Event Wi-Fi or 3+ concurrent windows, 30fps NV12 halves pipe + Wi-Fi packet load
        // and doubles bits-per-frame so multi-TV playback stays rock-solid with zero latency accumulation!
        prof.fps = Math.min(prof.fps, 30);
      }
      const rtcpEntry = this.rtcpState.get(screen.id);
      if (rtcpEntry && rtcpEntry.bitrateScale && rtcpEntry.bitrateScale < 1.0) {
        prof.bitrateKbps = Math.max(600, Math.round(prof.bitrateKbps * rtcpEntry.bitrateScale));
        // Under sustained internet congestion (scale <= 0.55), step 1080p -> 720p for crisp readability instead of blocky macroblocks
        if (hasExt && rtcpEntry.bitrateScale <= 0.55 && prof.width > 1280) {
          prof.width = 1280;
          prof.height = 720;
        }
      }
      prof.width = Math.max(64, Number(prof.width) & ~1);
      prof.height = Math.max(64, Number(prof.height) & ~1);
      return { ...prof, isAuto: true, activeScreensCount, hasExternalViewers: hasExt };
    }

    const rtcpEntry = this.rtcpState.get(screen.id);
    let manualW = Math.max(64, (Number(screen.width) || 1920) & ~1);
    let manualH = Math.max(64, (Number(screen.height) || 1080) & ~1);
    let manualFps = Number(screen.fps) || 60;
    let manualBr = Number(screen.bitrateKbps) || 5000;
    // Phase 3 Safety Guard: even on manualQuality LAN presets (e.g. 12 Mbps 60fps), cap internet-watched screens safely
    if (hasExt && this.settings.tunnelBitrateGuard !== false) {
      const guardCap = Math.max(800, Math.min(8000, Number(this.settings.tunnelMaxBitrateKbps) || 2600));
      manualBr = Math.min(manualBr, guardCap);
      manualFps = Math.min(manualFps, 30);
    }
    const scaledBr = rtcpEntry && rtcpEntry.bitrateScale && rtcpEntry.bitrateScale < 1.0
      ? Math.max(600, Math.round(manualBr * rtcpEntry.bitrateScale))
      : manualBr;
    return {
      width: manualW,
      height: manualH,
      fps: manualFps,
      bitrateKbps: scaledBr,
      isAuto: false,
      activeScreensCount: Math.max(1, this.workers.size),
      hasExternalViewers: hasExt,
    };
  }

  _buildEncoderArgs(params, encoder, screenId = null) {
    const width = params.width;
    const height = params.height;
    const fps = params.fps;
    const pixels = width * height;
    const lowBw = this._isLowBandwidthMode(screenId);
    const isEvent = this.detectNetworkType() === 'event';
    const fastMulti = (params.activeScreensCount || 1) >= 3;
    const maxrate = Math.max(600, Math.round(params.bitrateKbps));
    // Capped-CQ VBR target average stays lower than peak maxrate on static slides while giving full motion crisp video!
    const targetAvg = Math.max(500, Math.round(maxrate * (isEvent ? 0.70 : 0.78)));
    // Balanced VBV avoids both Wi-Fi AP burst drops and harsh I-frame crushing (R3-34: 400k floor supports low-bitrate modes)
    const bufsize = Math.max(400, Math.round(maxrate * (lowBw ? 0.55 : 0.75)));
    const cq = isEvent ? '25' : lowBw ? '23' : '21';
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

    const kfSec = this._resolveKeyframeSec(screenId);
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

    if (encoder === 'hevc_qsv') {
      return [
        '-c:v', 'hevc_qsv',
        '-profile:v', 'main',
        '-preset', 'faster',
        '-low_power', '1',
        '-look_ahead', '0',
        '-async_depth', '1',
        '-bf', '0',
        '-refs', '1',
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

    if (encoder === 'hevc_nvenc') {
      return [
        '-c:v', 'hevc_nvenc',
        '-profile:v', 'main',
        '-preset', 'p3',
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

    if (encoder === 'hevc_amf') {
      return [
        '-c:v', 'hevc_amf',
        '-profile:v', 'main',
        '-usage', 'ultralowlatency',
        '-latency', 'true',
        '-quality', 'speed',
        '-async_depth', '1',
        '-rc', 'vbr_latency',
        '-frame_skipping', 'false',
        '-enforce_hrd', 'false',
        '-bf', '0',
        '-g', String(gop),
        ...forceKfArgs,
        ...colorArgs,
        '-b:v', `${targetAvg}k`,
        '-maxrate', `${maxrate}k`,
        '-bufsize', `${bufsize}k`,
      ];
    }

    if (encoder === 'h264_nvenc') {
      return [
        '-c:v', 'h264_nvenc',
        '-profile:v', profile,
        '-level:v', level,
        '-preset', 'p3',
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
        '-quality', 'speed',
        '-async_depth', '1',
        '-rc', 'vbr_latency',
        '-frame_skipping', 'false',
        '-enforce_hrd', 'false',
        '-vbaq', 'false',
        '-qmin', '16',
        '-qmax', lowBw ? '36' : '32',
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

  _buildFfmpegArgs(screen, params, captureBackend, encoder, winRegion = null, rtpOutUrl = null) {
    const { width, height, fps } = params;
    const displayIdx = Number(screen.displayIndex) || 0;
    const displayInfo = this.displays[displayIdx] || this.displays[0] || {
      x: 0, y: 0, width: 1920, height: 1080,
    };

    const isNvenc = encoder === 'h264_nvenc' || encoder === 'hevc_nvenc';
    const isAmf = encoder === 'h264_amf' || encoder === 'hevc_amf';
    const isQsv = encoder === 'h264_qsv' || encoder === 'hevc_qsv';
    const isHevc = encoder.startsWith('hevc_');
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
      ? `scale=flags=bilinear:out_color_matrix=bt709:out_range=tv,format=${pixFmt}`
      : `scale=${width}:${height}:flags=bicubic:out_color_matrix=bt709:out_range=tv,format=${pixFmt}`;

    if (captureBackend === 'test') {
      inputArgs.push('-re', '-f', 'lavfi', '-i', `testsrc2=size=${width}x${height}:rate=${fps}`);
      vf = `scale=${width}:${height}:out_color_matrix=bt709:out_range=tv,format=${pixFmt}`;
    } else if (captureBackend === 'wgc') {
      // Windows.Graphics.Capture raw BT.709 NV12 frames piped from bin/wgc-capture.exe (2.67x smaller than BGRA, native HW GPU format!)
      inputArgs.push(
        '-f', 'rawvideo',
        '-pix_fmt', 'nv12',
        '-video_size', `${width}x${height}`,
        '-framerate', String(fps),
        '-i', 'pipe:0'
      );
      // NVENC, AMF, and QSV ingest NV12 natively with 0% CPU swscale; only libx264 converts NV12 -> yuv420p
      vf = encoder === 'libx264' ? 'format=yuv420p' : '';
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
    } else if (captureBackend === 'ddagrab_d3d11' && isNvenc && sameDisplaySize) {
      // True GPU zero-copy D3D11 BGRA -> NVENC (0% CPU RAM frame copy when display & NVENC share GPU, R3-09)
      inputArgs.push('-f', 'lavfi', '-i', `ddagrab=output_idx=${displayIdx}:framerate=${fps}:draw_mouse=1`);
      vf = '';
    } else if (captureBackend === 'ddagrab_qsv' && isQsv) {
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
      if (sameDisplaySize && (isNvenc || isAmf)) {
        // Direct BGRA into NVENC/AMF hardware CSC: eliminates 100% of CPU swscale + NV12 RAM copy on hybrid laptops (R3-09)
        vf = 'hwdownload,format=bgra';
      } else if (!sameDisplaySize && isNvenc && this.cudaScaleSupported) {
        // GPU-side CUDA scaling & BGRA->NV12 on NVIDIA GPU (eliminates CPU swscale on hybrid laptops, R3-09)
        preInputArgs.push('-init_hw_device', 'cuda=cu', '-filter_hw_device', 'cu');
        vf = `hwdownload,format=bgra,hwupload_cuda,scale_cuda=w=${width}:h=${height}:format=nv12`;
      } else {
        vf = `hwdownload,format=bgra,${displayScaleFilter}`;
      }
    }

    const encoderArgs = this._buildEncoderArgs(params, encoder, screen && screen.id);
    const vfArgs = vf ? ['-vf', vf] : [];
    const outArgs = rtpOutUrl
      ? ['-f', 'rtp', '-flush_packets', '1', rtpOutUrl]
      : ['-f', isHevc ? 'hevc' : 'h264', '-flush_packets', '1', 'pipe:1'];

    // Zero-buffer RTP/UDP direct ingest (M=1 immediate AU flush, -16.67ms, R3-22) or fallback raw pipe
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
      ...vfArgs,
      '-an',
      ...encoderArgs,
      ...outArgs,
    ];
  }

  _allocateRtpIngest(screenId, fps, codec) {
    return new Promise((resolve) => {
      const port = this.getWebRtcHttpPort();
      if (!port) return resolve(null);
      let settled = false;
      const done = (val) => {
        if (!settled) {
          settled = true;
          resolve(val);
        }
      };
      const req = http.request(
        {
          hostname: '127.0.0.1',
          port,
          path: `/internal/ingest-rtp/${encodeURIComponent(screenId)}?fps=${encodeURIComponent(fps || 60)}&codec=${encodeURIComponent(codec || 'h264')}`,
          method: 'POST',
          timeout: 1500,
        },
        (res) => {
          if (res.statusCode !== 200) {
            res.resume();
            return done(null);
          }
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => {
            try {
              const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
              if (parsed && parsed.ok && Number.isInteger(parsed.port) && parsed.port > 0) {
                return done(parsed);
              }
              return done(null);
            } catch {
              return done(null);
            }
          });
          res.on('error', () => done(null));
        }
      );
      req.on('timeout', () => { req.destroy(); done(null); });
      req.on('error', () => done(null));
      req.end();
    });
  }

  _releaseRtpIngest(screenId) {
    const port = this.getWebRtcHttpPort();
    if (!port || !this.engineProc) return;
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: `/internal/ingest-rtp/${encodeURIComponent(screenId)}`,
      method: 'DELETE',
      timeout: 800,
    });
    req.on('error', () => {});
    req.end();
  }

  deleteEngineChannel(screenId) {
    const port = this.getWebRtcHttpPort();
    if (!port || !this.engineProc) return;
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: `/internal/channel/${encodeURIComponent(screenId)}`,
      method: 'DELETE',
      timeout: 1000,
    });
    req.on('error', () => {});
    req.end();
  }

  // Handle RTCP packet-loss / PLI / NACK telemetry from webrtc-engine (R3-20)
  onRtcpFeedback(screenId, { lossPct = 0, pli = 0, nack = 0 } = {}) {
    const now = Date.now();
    let st = this.rtcpState.get(screenId);
    if (!st) {
      st = { lossPct: 0, pli: 0, nack: 0, highLossSince: 0, lowLossSince: now, lastStepAt: 0, bitrateScale: 1.0, congested: false };
      this.rtcpState.set(screenId, st);
    }
    st.lossPct = Number(lossPct) || 0;
    st.pli = Number(pli) || 0;
    st.nack = Number(nack) || 0;

    const prevCongested = st.congested;
    const prevScale = st.bitrateScale;

    if (st.lossPct >= 5.0) {
      if (!st.highLossSince) st.highLossSince = now;
      st.lowLossSince = 0;
      if (now - st.highLossSince >= 5000) {
        st.congested = true;
      }
      // Only respawn encoder to step down bitrate on sustained severe packet loss (>=15% for 15s, 60s cooldown)
      // so transient Wi-Fi/Hotspot loss bursts never trigger a periodic kill/restart disconnect loop!
      if (st.lossPct >= 15.0 && now - st.highLossSince >= 15000 && now - (st.lastStepAt || 0) >= 60000) {
        if (st.bitrateScale > 0.75) {
          st.bitrateScale = 0.75;
          st.lastStepAt = now;
        } else if (st.bitrateScale > 0.60) {
          st.bitrateScale = 0.60;
          st.lastStepAt = now;
        }
        st.highLossSince = now;
      }
    } else if (st.lossPct < 1.0) {
      st.highLossSince = 0;
      if (!st.lowLossSince) st.lowLossSince = now;
      if (now - st.lowLossSince >= 30000) {
        st.congested = false;
      }
    }

    if (st.congested !== prevCongested) {
      this.syncPlayoutDelay();
    }
    // Only restart on step-DOWN (never kill a live stream mid-watch just to step bitrate back up; scale resets cleanly on standby!)
    if (st.bitrateScale < prevScale) {
      const w = this.workers.get(screenId);
      if (w && w.status === 'running' && !w.manualStop) {
        this._spawnEncoder(screenId);
      }
    }
  }

  // Handle closed-loop MSE-over-Tunnel telemetry & backpressure drops (Phase 3 ABR over Cloudflare Tunnel)
  onMseFeedback(screenId, { extClients = 0, maxBufferedMs = 0, stalls = 0, serverDrops = 0 } = {}) {
    if (extClients <= 0) return;
    const now = Date.now();
    let st = this.rtcpState.get(screenId);
    if (!st) {
      st = { lossPct: 0, pli: 0, nack: 0, highLossSince: 0, lowLossSince: now, bitrateScale: 1.0, congested: false };
      this.rtcpState.set(screenId, st);
    }

    const prevCongested = st.congested;
    const prevScale = st.bitrateScale;
    const severe = serverDrops >= 2 || stalls >= 2 || maxBufferedMs >= 1600;
    const clean = serverDrops === 0 && stalls === 0 && maxBufferedMs < 550;

    if (severe) {
      if (!st.highLossSince) st.highLossSince = now;
      st.lowLossSince = 0;
      if (now - st.highLossSince >= 4000) {
        st.congested = true;
      }
      if (now - st.highLossSince >= 7500) {
        if (st.bitrateScale > 0.75) st.bitrateScale = 0.75;
        else if (st.bitrateScale > 0.55) st.bitrateScale = 0.55;
        else if (st.bitrateScale > 0.40) st.bitrateScale = 0.40;
        st.highLossSince = now;
      }
    } else if (clean) {
      st.highLossSince = 0;
      if (!st.lowLossSince) st.lowLossSince = now;
      if (now - st.lowLossSince >= 20000) {
        st.congested = false;
        if (st.bitrateScale < 1.0) {
          if (st.bitrateScale < 0.55) st.bitrateScale = 0.55;
          else if (st.bitrateScale < 0.75) st.bitrateScale = 0.75;
          else st.bitrateScale = 1.0;
          st.lowLossSince = now;
        }
      }
    }

    if (st.congested !== prevCongested) {
      this.syncPlayoutDelay();
    }
    if (st.bitrateScale !== prevScale) {
      const w = this.workers.get(screenId);
      if (w && w.status === 'running' && !w.manualStop) {
        this._spawnEncoder(screenId);
      }
    }
  }

  // Query webrtc-engine /internal/stats to check if live audio headers are active for a screen (T-03 audio hot-upgrade)
  isEngineAudioActive(screenId) {
    return new Promise((resolve) => {
      const port = this.getWebRtcHttpPort();
      if (!port) return resolve(false);
      let settled = false;
      const done = (val) => {
        if (!settled) {
          settled = true;
          resolve(Boolean(val));
        }
      };
      const req = http.get(
        { hostname: '127.0.0.1', port, path: '/internal/stats', timeout: 1000 },
        (res) => {
          if (res.statusCode !== 200) {
            res.resume();
            return done(false);
          }
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => {
            try {
              const data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
              const entry = data && data[screenId];
              return done(Boolean(entry && entry.audioActive));
            } catch {
              return done(false);
            }
          });
          res.on('error', () => done(false));
        }
      );
      req.on('timeout', () => { req.destroy(); done(false); });
      req.on('error', () => done(false));
    });
  }

  // Query webrtc-engine /internal/stats for authoritative live viewer count before idling (R3-03 defense)
  _fetchEngineViewerCount(screenId) {
    return new Promise((resolve) => {
      const port = this.getWebRtcHttpPort();
      if (!port) return resolve(null);
      let settled = false;
      const done = (val) => {
        if (!settled) {
          settled = true;
          resolve(val);
        }
      };
      const req = http.get(
        {
          hostname: '127.0.0.1',
          port,
          path: '/internal/stats',
          timeout: 1000,
        },
        (res) => {
          if (res.statusCode !== 200) {
            res.resume();
            return done(null);
          }
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => {
            try {
              const data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
              const entry = data && data[screenId];
              if (entry && Number.isInteger(entry.viewers) && entry.viewers >= 0) {
                return done(entry.viewers);
              }
              return done(0);
            } catch {
              return done(null);
            }
          });
          res.on('error', () => done(null));
        }
      );
      req.on('timeout', () => {
        req.destroy();
        done(null);
      });
      req.on('error', () => done(null));
    });
  }

  // ===== On-Demand Viewer Lifecycle Hooks =====
  onViewerJoin(screenId, authoritativeCount = null, seq = null, extCount = null) {
    if (Number.isInteger(seq) && seq > 0) {
      const lastSeq = this.lastViewerSeq.get(screenId) || 0;
      if (seq < lastSeq) return;
      this.lastViewerSeq.set(screenId, seq);
    }

    clearTimeout(this.idleTimers.get(screenId));
    this.idleTimers.delete(screenId);

    const prev = this.viewerCounts.get(screenId) || 0;
    const next = Number.isInteger(authoritativeCount) && authoritativeCount >= 0
      ? Math.max(1, authoritativeCount)
      : prev + 1;
    this.viewerCounts.set(screenId, next);

    let extFlipped = false;
    if (Number.isInteger(extCount) && extCount >= 0) {
      const prevExt = this.externalWebRtcViewers.get(screenId) || 0;
      if (extCount > 0) this.externalWebRtcViewers.set(screenId, extCount);
      else this.externalWebRtcViewers.delete(screenId);
      extFlipped = (prevExt === 0) !== (extCount === 0);
      if (extFlipped) this.syncPlayoutDelay();
    }

    // On-demand system loopback audio for /wall (/whep/audio/whep, R3-02)
    if (screenId === 'audio') {
      this.startWallAudio();
      return;
    }

    const screen = this._getScreenConfig(screenId);
    if (!screen || !screen.enabled) return;

    const w = this.workers.get(screenId);
    if (!w || w.status === 'standby' || w.status === 'stopped' || (w.status === 'error' && !w.manualStop)) {
      this._spawnEncoder(screenId);
    } else if (extFlipped) {
      this._reconcileScreenEncoder(screenId);
    }
    // Do NOT call _scheduleNetworkEncoderSync() here (R3-10): joining TV2/TV3 must NEVER kill & restart a healthy TV1 encoder!
  }

  onViewerLeave(screenId, authoritativeCount = null, seq = null, extCount = null) {
    if (Number.isInteger(seq) && seq > 0) {
      const lastSeq = this.lastViewerSeq.get(screenId) || 0;
      if (seq < lastSeq) return;
      this.lastViewerSeq.set(screenId, seq);
    }

    const prev = this.viewerCounts.get(screenId) || 0;
    const next = Number.isInteger(authoritativeCount) && authoritativeCount >= 0
      ? authoritativeCount
      : Math.max(0, prev - 1);
    this.viewerCounts.set(screenId, next);
    // Do NOT kill/restart other running screens when a viewer leaves (R3-10)!

    if (Number.isInteger(extCount) && extCount >= 0) {
      const prevExt = this.externalWebRtcViewers.get(screenId) || 0;
      if (extCount > 0) this.externalWebRtcViewers.set(screenId, extCount);
      else this.externalWebRtcViewers.delete(screenId);
      if ((prevExt === 0) !== (extCount === 0)) {
        this.syncPlayoutDelay();
        if (next > 0) this._reconcileScreenEncoder(screenId);
      }
    }

    if (screenId === 'audio') {
      if (next === 0) {
        clearTimeout(this.idleTimers.get('audio'));
        const timer = setTimeout(() => {
          this.idleTimers.delete('audio');
          if ((this.viewerCounts.get('audio') || 0) === 0) {
            this.stopWallAudio();
          }
        }, 5000);
        this.idleTimers.set('audio', timer);
      }
      return;
    }

    const shouldOnDemand = this.isWindowChannelId(screenId) || this.settings.onDemandEncoding !== false;
    if (next === 0 && shouldOnDemand) {
      clearTimeout(this.idleTimers.get(screenId));
      const timer = setTimeout(async () => {
        if (this.idleTimers.get(screenId) !== timer) return;
        this.idleTimers.delete(screenId);
        const stillOnDemand = this.isWindowChannelId(screenId) || this.settings.onDemandEncoding !== false;
        if ((this.viewerCounts.get(screenId) || 0) !== 0 || !stillOnDemand) return;
        // Authoritative verification against webrtc-engine before sleeping (guards against async join/leave race R3-03)
        const liveViewers = await this._fetchEngineViewerCount(screenId);
        if (liveViewers !== null && liveViewers > 0) {
          this.viewerCounts.set(screenId, liveViewers);
          return;
        }
        if ((this.viewerCounts.get(screenId) || 0) === 0 && (this.isWindowChannelId(screenId) || this.settings.onDemandEncoding !== false)) {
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
    // Bump spawnGenerations so any in-flight async resolveWindowForScreen/_allocateRtpIngest aborts cleanly (R3-31)
    this.spawnGenerations.set(screenId, (this.spawnGenerations.get(screenId) || 0) + 1);
    this.rtcpState.delete(screenId);
    this.stopScreenAudio(screenId);
    this._releaseRtpIngest(screenId);
    const existing = this.workers.get(screenId);
    if (existing) {
      existing.manualStop = true;
      clearTimeout(existing.restartTimer);
      if (existing.ingestReq) { try { existing.ingestReq.destroy(); } catch {} existing.ingestReq = null; }
      if (existing.wgcProc) { try { existing.wgcProc.kill('SIGKILL'); } catch {} existing.wgcProc = null; }
      if (existing.proc) { try { existing.proc.kill('SIGKILL'); } catch {} existing.proc = null; }
    }
    const screen = this._getScreenConfig(screenId);
    const params = screen ? this.resolveEffectiveParams(screen) : null;
    this.workers.set(screenId, {
      id: screenId,
      proc: null,
      wgcProc: null,
      ingestReq: null,
      status: 'standby',
      encoder: this.getActiveEncoder(),
      captureBackend: null,
      wgcBackend: null,
      effectiveParams: params,
      fallbackStep: 0,
      startedAt: Date.now(),
      fps: 0,
      bitrate: '',
      minimized: screen ? Boolean(screen.minimized) : false,
      lastError: null,
      restartTimer: null,
      manualStop: false,
    });
  }

  startScreen(screenId, overrideBackend = null) {
    const screen = this._getScreenConfig(screenId);
    if (!screen) throw new Error(`Unknown screen: ${screenId}`);

    const desiredMode = overrideBackend || screen.captureMode || 'auto';
    if (screen.sourceType === 'wgc_window') {
      if (desiredMode !== 'test' && !screen.hwnd) {
        this.stopScreen(screenId);
        return;
      }
    } else if (screen.sourceType === 'window') {
      if (desiredMode !== 'test' && !screen.windowHwnd && !screen.windowTitle) {
        this.stopScreen(screenId);
        this.workers.set(screenId, {
          id: screenId,
          proc: null,
          wgcProc: null,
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
        wgcProc: null,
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

    // In On-Demand mode (and always in Windows Mode), if no viewer is currently connected, stay in 0%-GPU Standby!
    const viewers = this.viewerCounts.get(screenId) || 0;
    const extViewers = this.getExternalViewerCount(screenId);
    if (!overrideBackend && (screen.sourceType === 'wgc_window' || this.settings.onDemandEncoding !== false) && viewers === 0 && extViewers === 0) {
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

    const encoder = this.getActiveEncoder(screenId);
    const desiredMode = overrideBackend || screen.captureMode || 'auto';

    let winRegion = null;
    if (screen.sourceType === 'wgc_window' && desiredMode !== 'test') {
      if (!fs.existsSync(this.wgcCapturePath)) {
        this.stopScreenAudio(screenId);
        this.workers.set(screenId, {
          id: screenId,
          proc: null,
          wgcProc: null,
          ingestReq: null,
          status: 'error',
          encoder,
          captureBackend: 'wgc',
          effectiveParams: this.resolveEffectiveParams(screen),
          fallbackStep: 0,
          startedAt: Date.now(),
          fps: 0,
          bitrate: '',
          lastError: `ไม่พบ ${this.wgcCapturePath} — กรุณารัน scripts\\build-tools.ps1 เพื่อคอมไพล์ wgc-capture.exe`,
          restartTimer: null,
          manualStop: true,
        });
        return;
      }
      // If the window was minimized to the taskbar when a TV selects it, restore it so WGC receives live frames
      if (screen.minimized && screen.hwnd) {
        try {
          await restoreWindow(screen.hwnd);
          screen.minimized = false;
          await new Promise((r) => setTimeout(r, 180));
        } catch {}
        if (this.stopping || this.spawnGenerations.get(screenId) !== gen) return;
      }
    } else if (screen.sourceType === 'window' && desiredMode !== 'test') {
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
          wgcProc: null,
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

    const params = this.resolveEffectiveParams(screen);
    const displayIdx = Number(screen.displayIndex) || 0;
    const displayInfo = this.displays[displayIdx] || this.displays[0] || { width: 1920, height: 1080 };
    const sameDisplaySize = Number(displayInfo.width) === params.width && Number(displayInfo.height) === params.height;
    const isNvenc = encoder === 'h264_nvenc' || encoder === 'hevc_nvenc';
    const isQsv = encoder === 'h264_qsv' || encoder === 'hevc_qsv';

    let captureBackend = desiredMode;
    if (screen.sourceType === 'wgc_window') {
      captureBackend = desiredMode === 'test' ? 'test' : 'wgc';
    } else {
      if (screen.sourceType !== 'window' && captureBackend === 'gdigrab_window') {
        captureBackend = 'auto';
      }
      if (captureBackend === 'auto') {
        if (screen.sourceType === 'window') {
          captureBackend = 'ddagrab';
        } else if (isQsv) {
          captureBackend = 'ddagrab_qsv';
        } else if (isNvenc && sameDisplaySize && !this.d3d11DirectFailed) {
          captureBackend = 'ddagrab_d3d11';
        } else {
          captureBackend = 'ddagrab';
        }
      }
    }

    const codecName = encoder.startsWith('hevc_') ? 'h265' : 'h264';
    const rtpAlloc = await this._allocateRtpIngest(screenId, params.fps || 60, codecName);
    if (this.stopping || this.spawnGenerations.get(screenId) !== gen) return;
    const rtpOutUrl = rtpAlloc ? `rtp://127.0.0.1:${rtpAlloc.port}?pkt_size=1400` : null;

    const encodeSignature = this._computeEncodeSignature(screen, params, encoder);
    const args = this._buildFfmpegArgs(screen, params, captureBackend, encoder, winRegion, rtpOutUrl);

    const worker = {
      id: screenId,
      proc: null,
      wgcProc: null,
      ingestReq: null,
      ingestMode: rtpOutUrl ? 'rtp' : 'http',
      rtpPort: rtpAlloc ? rtpAlloc.port : 0,
      status: 'starting',
      encoder,
      codec: codecName,
      captureBackend,
      wgcBackend: null,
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
      minimized: Boolean(screen.minimized),
      windowClosed: false,
      lastError: null,
      restartTimer: null,
      manualStop: false,
    };
    this.workers.set(screenId, worker);
    if (screen.sourceType === 'window') {
      this._ensureWindowTracker();
    }

    const isWgcPipe = captureBackend === 'wgc';
    let wgcProc = null;
    if (isWgcPipe) {
      const wgcArgs = [
        '--hwnd', screen.hwnd,
        '--width', String(params.width),
        '--height', String(params.height),
        '--fps', String(params.fps || 60),
        '--pixfmt', 'nv12',
        '--cursor=true',
        '--hide-border=true',
      ];
      wgcProc = spawn(this.wgcCapturePath, wgcArgs, {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
      worker.wgcProc = wgcProc;
      this._boostChildPriority(wgcProc);
      wgcProc.stdout.on('error', () => {});
    }

    // Direct OS kernel pipe (wgcProc.stdout -> ffmpeg stdin) bypasses Node.js V8/GC completely (0 MB/s through JS!)
    const proc = spawn(this.ffmpegPath, args, {
      stdio: [isWgcPipe && wgcProc ? wgcProc.stdout : 'ignore', rtpOutUrl ? 'ignore' : 'pipe', 'pipe'],
      windowsHide: true,
    });
    worker.proc = proc;
    this._boostChildPriority(proc);
    proc.on('error', (err) => {
      if (worker.proc === proc) worker.proc = null;
      worker.status = 'error';
      worker.lastError = `ไม่พบหรือเปิด FFmpeg ไม่ได้ (${this.ffmpegPath}): ${err.message}`;
    });

    if (isWgcPipe && wgcProc) {
      let wgcErrBuf = '';
      wgcProc.stderr.on('data', (chunk) => {
        wgcErrBuf += chunk.toString('utf8');
        const lines = wgcErrBuf.split(/\r?\n/);
        wgcErrBuf = lines.pop() || '';
        for (const rawLine of lines) {
          const line = rawLine.trim();
          if (!line) continue;
          if (line.startsWith('@WGC_STATE ')) {
            try {
              const st = JSON.parse(line.slice(11));
              worker.minimized = Boolean(st.minimized);
              const chan = this.windowChannels.get(screenId);
              if (chan) chan.minimized = worker.minimized;
            } catch {}
          } else if (line.startsWith('@WGC_READY ')) {
            try {
              const info = JSON.parse(line.slice(11));
              worker.wgcBackend = info.backend || 'wgc';
            } catch {}
          } else if (line.startsWith('@WGC_CLOSED')) {
            worker.windowClosed = true;
            worker.manualStop = true;
            if (!this.stopping && this.windowChannels.has(screenId)) {
              this._removeWindowChannel(screenId, 'window-closed');
            }
          }
        }
      });

      wgcProc.on('error', (err) => {
        if (worker.wgcProc === wgcProc) worker.wgcProc = null;
        worker.lastError = `wgc-capture error: ${err.message}`;
        if (worker.proc === proc && proc.exitCode === null && !proc.killed) {
          try { proc.kill('SIGKILL'); } catch {}
        }
      });

      wgcProc.on('exit', (wgcCode) => {
        if (worker.wgcProc === wgcProc) worker.wgcProc = null;
        if (wgcCode === 3) {
          worker.windowClosed = true;
          worker.manualStop = true;
        }
        if (worker.proc === proc && proc.exitCode === null && !proc.killed) {
          try { proc.kill('SIGKILL'); } catch {}
        }
        if (worker.windowClosed && !this.stopping) {
          if (this.windowChannels.has(screenId)) {
            this._removeWindowChannel(screenId, 'window-closed');
          }
          this.syncWindowChannels({ force: true }).catch(() => {});
        }
      });
    }

    let ingReq = null;
    if (!rtpOutUrl) {
      ingReq = http.request({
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
    }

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
      if (worker.wgcProc) {
        try { worker.wgcProc.kill('SIGKILL'); } catch {}
        worker.wgcProc = null;
      }
      if (ingReq && worker.ingestReq === ingReq) {
        try { ingReq.destroy(); } catch {}
        worker.ingestReq = null;
      }
      if (worker.windowClosed) {
        this.stopScreenAudio(screenId);
        this._releaseRtpIngest(screenId);
        worker.status = 'stopped';
        return;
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

      const isDdaBackend = captureBackend === 'ddagrab' || captureBackend === 'ddagrab_qsv' || captureBackend === 'ddagrab_d3d11';
      let repeatedDdaCrash = false;
      if (isDdaBackend && (screen.captureMode || 'auto') === 'auto') {
        const nowTs = Date.now();
        const prevList = (this.ddagrabFailures.get(screenId) || []).filter((t) => nowTs - t < 60000);
        prevList.push(nowTs);
        this.ddagrabFailures.set(screenId, prevList);
        repeatedDdaCrash = prevList.length >= 3;
      }

      if ((screen.captureMode || 'auto') === 'auto' && (ranMs < 6000 || repeatedDdaCrash)) {
        if (worker.fallbackStep === 0 && captureBackend === 'ddagrab_d3d11') {
          // Hybrid laptop where displays live on iGPU while encoding on discrete NVENC: cache and step cleanly to ddagrab
          this.d3d11DirectFailed = true;
          this._spawnEncoder(screenId, 'ddagrab');
          return;
        }
        if (worker.fallbackStep === 0 && captureBackend === 'ddagrab_qsv') {
          this._spawnEncoder(screenId, 'ddagrab');
          return;
        }
        if (worker.fallbackStep <= 1 && isDdaBackend) {
          this.ddagrabFailures.delete(screenId);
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
          if (latest.sourceType === 'wgc_window') {
            await this.syncWindowChannels({ force: true });
            if (!this.windowChannels.has(screenId)) return;
          } else {
            await this.refreshDisplays();
          }
          if (this.stopping || worker.manualStop || this.workers.get(screenId) !== worker) return;
          this.startScreen(screenId);
        }
      }, 3000);
    });
  }

  stopScreen(screenId, { keepAudio = false } = {}) {
    this.spawnGenerations.set(screenId, (this.spawnGenerations.get(screenId) || 0) + 1);
    if (!keepAudio) {
      clearTimeout(this.idleTimers.get(screenId));
      this.idleTimers.delete(screenId);
      this.stopScreenAudio(screenId);
      this._releaseRtpIngest(screenId);
    }
    const worker = this.workers.get(screenId);
    if (!worker) return;
    worker.manualStop = true;
    clearTimeout(worker.restartTimer);
    if (worker.ingestReq) { try { worker.ingestReq.destroy(); } catch {} worker.ingestReq = null; }
    if (worker.wgcProc) { try { worker.wgcProc.kill('SIGKILL'); } catch {} worker.wgcProc = null; }
    if (worker.proc) { try { worker.proc.kill('SIGKILL'); } catch {} worker.proc = null; }
    worker.status = keepAudio ? 'restarting' : 'stopped';
    worker.fps = 0;
    worker.bitrate = '';
    if (!keepAudio) {
      this._stopWindowTrackerIfIdle();
    }
  }

  async startEnabledScreens(runtimeMode = 'extend') {
    this.runtimeMode = (runtimeMode === 'duplicate' || runtimeMode === 'windows') ? runtimeMode : 'extend';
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
    if (this.runtimeMode === 'windows') {
      await this.syncWindowChannels({ force: true });
      this.startWindowsModeWatcher();
      return;
    }
    this.stopAllWindowChannels();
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

  _findBrowserBinary() {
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
    return candidates.find((c) => c.path && fs.existsSync(c.path)) || null;
  }

  openIsolatedBrowserForWindowMode() {
    const found = this._findBrowserBinary();
    if (!found) {
      return { ok: false, error: 'ไม่พบ Brave / Chrome / Edge บนเครื่องนี้' };
    }
    this._winBrowserSeq = (this._winBrowserSeq || 0) + 1;
    const slotId = `win_browser_${this._winBrowserSeq}`;
    const d = this.displays.find((disp) => disp.primary) || this.displays[0] || { x: 0, y: 0, width: 1920, height: 1080 };
    const profileDir = path.join(this.rootDir, 'data', 'profiles', slotId);
    fs.mkdirSync(profileDir, { recursive: true });

    const offset = ((this._winBrowserSeq - 1) % 5) * 32;
    const proc = spawn(
      found.path,
      [
        `--user-data-dir=${profileDir}`,
        '--new-window',
        '--no-first-run',
        '--no-default-browser-check',
        '--disk-cache-size=33554432',
        '--media-cache-size=16777216',
        '--disable-background-networking',
        '--disable-sync',
        `--window-position=${d.x + 40 + offset},${d.y + 40 + offset}`,
        `--window-size=${Math.min(1280, Math.max(800, d.width - 120))},${Math.min(760, Math.max(600, d.height - 120))}`,
        'about:blank',
      ],
      { detached: true, stdio: 'ignore', windowsHide: false }
    );
    proc.on('error', () => {});
    proc.unref();
    const t = setTimeout(() => {
      if (!this.stopping && this.runtimeMode === 'windows') {
        this.syncWindowChannels({ force: true }).catch(() => {});
      }
    }, 1200);
    if (t.unref) t.unref();

    const totalRamGb = Math.round((os.totalmem() / (1024 ** 3)) * 10) / 10;
    const lowRamWarning = totalRamGb <= 16.5
      ? `เครื่องมี RAM ${totalRamGb} GB — เปิดเบราว์เซอร์แยกหลายโปรไฟล์อาจทำให้ RAM ใกล้เต็ม (จำกัดแคช 32 MB แล้ว)`
      : null;
    return { ok: true, browser: found.name, slotId, warning: lowRamWarning };
  }

  openIsolatedBrowserForScreen(screenId) {
    const screen = this.settings.screens.find((s) => s.id === screenId);
    if (!screen) return { ok: false, error: 'Screen not found' };

    const displayIdx = Number(screen.displayIndex) || 0;
    const d = this.displays[displayIdx] || this.displays[0] || { x: 0, y: 0, width: 1920, height: 1080 };

    const found = this._findBrowserBinary();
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
        '--disk-cache-size=33554432',
        '--media-cache-size=16777216',
        '--disable-background-networking',
        '--disable-sync',
        `--window-position=${d.x + 20},${d.y + 20}`,
        `--window-size=${Math.max(800, d.width - 40)},${Math.max(600, d.height - 60)}`,
        'about:blank',
      ],
      { detached: true, stdio: 'ignore', windowsHide: false }
    );
    proc.on('error', () => {});
    proc.unref();
    const totalRamGb = Math.round((os.totalmem() / (1024 ** 3)) * 10) / 10;
    const lowRamWarning = totalRamGb <= 16.5
      ? `เครื่องมี RAM ${totalRamGb} GB — เปิดเบราว์เซอร์แยกหลายโปรไฟล์อาจทำให้ RAM ใกล้เต็ม (จำกัดแคช 32 MB แล้ว)`
      : null;
    return { ok: true, browser: found.name, screenId, rect: `${d.x},${d.y},${d.width}x${d.height}`, warning: lowRamWarning };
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

    const windowChannels = Array.from(this.windowChannels.values()).map((wc) => {
      this._normalizeScreenSource(wc);
      const w = this.workers.get(wc.id);
      const eff = (w && w.effectiveParams) || this.resolveEffectiveParams(wc);
      const aEntry = this.screenAudio.get(wc.id);
      const audioApps = aEntry ? (aEntry.audioApps || []) : [];
      const audioPeak = aEntry ? (aEntry.audioPeak || 0) : 0;
      const sharedSet = new Set();
      const sharedExes = new Set();
      for (const app of audioApps) {
        const owners = pidScreens.get(app.pid);
        if (owners && owners.size > 1) {
          sharedExes.add(app.exe);
          for (const other of owners) {
            if (other !== wc.id) sharedSet.add(other);
          }
        }
      }
      return {
        ...wc,
        minimized: w ? Boolean(w.minimized) : Boolean(wc.minimized),
        effectiveWidth: eff.width,
        effectiveHeight: eff.height,
        effectiveFps: eff.fps,
        effectiveBitrateKbps: eff.bitrateKbps,
        usingAutoQuality: eff.isAuto,
        viewers: this.viewerCounts.get(wc.id) || 0,
        status: w ? w.status : 'standby',
        captureBackend: w ? w.captureBackend : 'wgc',
        wgcBackend: w ? w.wgcBackend : null,
        encoder: w ? w.encoder : this.getActiveEncoder(wc.id),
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
      videoCodec: this._resolveVideoCodec(),
      h264Profile: this.settings.h264Profile,
      wlanScanDisabled: this._wlanScanDisabled,
      rtcp: Object.fromEntries(this.rtcpState.entries()),
      displays: this.displays,
      windows: this.windows,
      windowChannels,
      standby: this.getStandbyConfig(),
      duplicate,
      screens,
    };
  }

  stopAll() {
    this.stopping = true;
    clearTimeout(this._networkSyncTimer);
    this._networkSyncTimer = null;
    clearInterval(this._wifiHintTimer);
    this._wifiHintTimer = null;
    clearInterval(this.windowTrackerTimer);
    this.windowTrackerTimer = null;
    this.stopWindowsModeWatcher();
    if (this._wlanScanDisabled) {
      this.setWlanBackgroundScan(true, { sync: true });
    }
    this.stopAudioStream();
    this.restoreHostSpeakerSync();
    for (const id of this.workers.keys()) {
      this.stopScreen(id);
    }
    this.stopWebRtcEngine();
  }
}

module.exports = StreamManager;
