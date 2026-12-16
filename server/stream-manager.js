'use strict';

const fs = require('fs');
const http = require('http');
const path = require('path');
const { spawn, execFile, execFileSync } = require('child_process');
const { getLanAddresses } = require('./network');
const { listWindowsDisplays } = require('./displays');
const { detectGpus, classifyHardware, computeAutoStreamProfile } = require('./hardware-profile');

class StreamManager {
  constructor({ rootDir, settings }) {
    this.rootDir = rootDir;
    this.binDir = path.join(rootDir, 'bin');
    this.ffmpegPath = path.join(this.binDir, 'ffmpeg.exe');
    this.webrtcEnginePath = path.join(this.binDir, 'webrtc-engine.exe');
    this.audioCapturePath = path.join(this.binDir, 'audio-capture.exe');

    this.settings = settings;
    this.detectedEncoder = null;
    this.availableEncoders = [];
    this.hardware = null;
    this.displays = [];
    this.audioDevices = [];

    this.engineProc = null;
    this.engineStatus = 'stopped';
    this.engineError = null;

    this.audioCaptureProc = null;
    this.audioFfmpegProc = null;
    this.audioIngestReq = null;
    this.audioStatus = 'stopped';
    this.audioError = null;
    this.audioRestartTimer = null;
    this.savedSpeakerId = null;
    this.screenAudio = new Map();   // screenId -> per-screen isolated audio worker

    this.workers = new Map();       // screenId -> worker state (tv1..N and 'mirror')
    this.viewerCounts = new Map();  // screenId -> number of active viewers
    this.idleTimers = new Map();    // screenId -> timeout to sleep when 0 viewers
    this.runtimeMode = 'extend';    // 'extend' (Extend + Duplicate) or 'duplicate' (Duplicate only, 0 VDD)
    this.tunnelActive = false;      // When Cloudflare Tunnel is active, optimize GOP=1s & internet-safe bitrate
    this.hotspotActive = false;     // When PC Offline Wi-Fi Direct SoftAP is active, cap UDP burst rate so SoftAP stays rock-solid
    this.stopping = false;
  }

  setTunnelActive(active) {
    const next = Boolean(active);
    if (this.tunnelActive === next) return;
    this.tunnelActive = next;
    // Live-apply tunnel-optimized GOP & bitrate to currently running streams
    for (const [id, w] of this.workers.entries()) {
      if (w && (w.status === 'running' || w.status === 'starting')) {
        this._spawnEncoder(id);
      }
    }
  }

  setHotspotActive(active) {
    const next = Boolean(active);
    if (this.hotspotActive === next) return;
    this.hotspotActive = next;
    for (const [id, w] of this.workers.entries()) {
      if (w && (w.status === 'running' || w.status === 'starting')) {
        this._spawnEncoder(id);
      }
    }
  }

  getDuplicateConfig() {
    if (!this.settings.duplicate || typeof this.settings.duplicate !== 'object') {
      this.settings.duplicate = {
        enabled: true,
        name: 'Duplicate (แชร์จอเดียวกัน)',
        displayIndex: 0,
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
    if (typeof d.displayIndex !== 'number') d.displayIndex = 0;
    if (!d.audioMode) d.audioMode = 'system';
    if (typeof d.allowControl !== 'boolean') d.allowControl = false;
    return d;
  }

  _getScreenConfig(screenId) {
    if (screenId === 'mirror') return this.getDuplicateConfig();
    return this.settings.screens.find((s) => s.id === screenId) || null;
  }

  async init() {
    this.displays = await listWindowsDisplays();
    await this.refreshAudioDevices();
    const gpus = await detectGpus();
    await this.detectEncoders();
    this.hardware = classifyHardware(gpus, this.availableEncoders);
  }

  async refreshDisplays() {
    this.displays = await listWindowsDisplays();
    return this.displays;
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

    const available = [];
    for (const enc of candidates) {
      const ok = await this._probeFfmpeg(enc.probeArgs);
      if (ok) available.push({ id: enc.id, label: enc.label });
    }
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
  async startWebRtcEngine() {
    if (this.engineProc) return;
    this.engineStatus = 'starting';
    this.engineError = null;

    const proc = spawn(
      this.webrtcEnginePath,
      [
        '-http-port', String(this.settings.webrtcHttpPort),
        '-media-port', String(this.settings.webrtcMediaPort),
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

    proc.on('exit', (code) => {
      if (this.engineProc === proc) this.engineProc = null;
      this.engineStatus = this.stopping ? 'stopped' : 'error';
      if (!this.stopping) {
        this.engineError = `webrtc-engine exited (code ${code}): ${logTail.trim()}`;
        setTimeout(() => {
          if (!this.stopping && !this.engineProc) this.startWebRtcEngine();
        }, 2000);
      }
    });

    await new Promise((r) => setTimeout(r, 600));
    if (this.engineProc && !this.engineProc.killed) {
      this.engineStatus = 'running';
    }
  }

  stopWebRtcEngine() {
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
      (this.audioDevices.find((d) => /speaker/i.test(d.name)) || this.audioDevices[0]).id;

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
  startScreenAudio(screenId) {
    this.stopScreenAudio(screenId);
    if (this.settings.audioEnabled === false || !fs.existsSync(this.audioCapturePath)) {
      return;
    }
    const screen = this._getScreenConfig(screenId);
    if (!screen) return;

    const displayIdx = Number(screen.displayIndex) || 0;
    const displayInfo = this.displays[displayIdx] || this.displays[0] || {
      x: 0, y: 0, width: 1920, height: 1080,
    };
    const rectArg = `${displayInfo.x},${displayInfo.y},${displayInfo.width},${displayInfo.height}`;
    const useSystemAudio = screenId === 'mirror' && screen.audioMode !== 'display';
    const capArgs = useSystemAudio
      ? ['--device', this.settings.audioDevice || 'default']
      : ['--rect', rectArg];

    const cap = spawn(this.audioCapturePath, capArgs, {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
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
        '-b:a', '128k',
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
      port: this.settings.webrtcHttpPort,
      path: `/ingest/audio/${screenId}`,
      method: 'POST',
      headers: { 'Transfer-Encoding': 'chunked' },
    });
    ingReq.on('socket', (s) => s.setNoDelay(true));
    ingReq.on('error', () => {});

    const entry = {
      screenId,
      rect: rectArg,
      cap,
      ff,
      ingReq,
      restartTimer: null,
      manualStop: false,
      audioApps: [],
      audioPeak: 0,
    };
    this.screenAudio.set(screenId, entry);

    cap.stdout.pipe(ff.stdin);
    ff.stdout.pipe(ingReq);

    ff.stdin.on('error', () => {});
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

    const onExit = () => {
      if (this.screenAudio.get(screenId) !== entry) return;
      try { cap.kill('SIGKILL'); } catch {}
      try { ff.kill('SIGKILL'); } catch {}
      try { ingReq.destroy(); } catch {}
      this.screenAudio.delete(screenId);

      if (entry.manualStop || this.stopping || this.settings.audioEnabled === false) return;
      const w = this.workers.get(screenId);
      if (w && (w.status === 'running' || w.status === 'starting')) {
        entry.restartTimer = setTimeout(() => {
          const wNow = this.workers.get(screenId);
          if (!this.stopping && this.settings.audioEnabled !== false && wNow && (wNow.status === 'running' || wNow.status === 'starting')) {
            this.startScreenAudio(screenId);
          }
        }, 2000);
      }
    };

    cap.on('exit', onExit);
    ff.on('exit', onExit);
  }

  stopScreenAudio(screenId) {
    const entry = this.screenAudio.get(screenId);
    if (!entry) return;
    entry.manualStop = true;
    clearTimeout(entry.restartTimer);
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
    const displayIdx = Number(screen.displayIndex) || 0;
    const displayInfo = this.displays[displayIdx] || this.displays[0] || {
      x: 0, y: 0, width: 1920, height: 1080,
    };

    const useAuto = this.settings.autoQuality !== false && screen.manualQuality !== true;
    if (useAuto) {
      const activeScreensCount = Math.max(
        1,
        this.settings.screens.filter((s) => {
          if (!s.enabled) return false;
          if (this.settings.onDemandEncoding !== false) {
            return (this.viewerCounts.get(s.id) || 0) > 0 || s.id === screen.id;
          }
          return true;
        }).length
      );
      const prof = computeAutoStreamProfile({
        hardware: this.hardware,
        networkType: this.tunnelActive ? 'hotspot' : this.detectNetworkType(),
        nativeWidth: displayInfo.width,
        nativeHeight: displayInfo.height,
        activeViewers: activeScreensCount,
      });
      if (this.tunnelActive) {
        // Cap bitrate for Cloudflare Tunnel public TCP edge to eliminate bufferbloat!
        prof.bitrateKbps = Math.min(prof.bitrateKbps, 2800);
        prof.fps = Math.min(prof.fps, 30);
      } else if (this.hotspotActive) {
        // Prevent UDP flood from choking Windows Wi-Fi Direct SoftAP virtual adapter
        const cap = activeScreensCount <= 1 ? 3800 : activeScreensCount === 2 ? 2600 : 2000;
        prof.bitrateKbps = Math.min(prof.bitrateKbps, cap);
        if (activeScreensCount >= 2) prof.fps = Math.min(prof.fps, 30);
      }
      return { ...prof, isAuto: true };
    }

    return {
      width: Number(screen.width) || 1920,
      height: Number(screen.height) || 1080,
      fps: Number(screen.fps) || 60,
      bitrateKbps: Number(screen.bitrateKbps) || 5000,
      isAuto: false,
    };
  }

  _buildEncoderArgs(params, encoder) {
    const width = params.width;
    const height = params.height;
    const fps = params.fps;
    const pixels = width * height;
    const bitrate = params.bitrateKbps;
    const maxrate = Math.round(bitrate * 1.2);
    // Healthy 0.5s VBV prevents keyframe QP pumping/flicker while async_depth=1 & bf=0 keep zero encode lag
    const bufsize = Math.max(1500, Math.round(bitrate * 0.5));
    let profile = this.settings.h264Profile === 'main' ? 'main' : 'baseline';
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

    // 1.0s IDR keyframe interval over Tunnel or Hotspot (fast recovery on Wi-Fi jitter); 2.0s on LAN (anti-flicker)
    const kfSec = (this.tunnelActive || this.hotspotActive) ? 1.0 : 2.0;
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
        '-preset', 'veryfast',
        '-low_power', '1',
        '-look_ahead', '0',
        '-async_depth', '1',
        '-bf', '0',
        '-refs', '1',
        '-qmin', '16',
        '-qmax', '32',
        '-g', String(gop),
        '-idr_interval', '1',
        '-forced_idr', '1',
        ...forceKfArgs,
        ...colorArgs,
        '-b:v', `${bitrate}k`,
        '-maxrate', `${maxrate}k`,
        '-bufsize', `${bufsize}k`,
      ];
    }

    if (encoder === 'h264_nvenc') {
      return [
        '-c:v', 'h264_nvenc',
        '-profile:v', profile,
        '-level:v', level,
        '-preset', 'p1',
        '-tune', 'ull',
        '-zerolatency', '1',
        '-rc', 'cbr',
        '-bf', '0',
        '-g', String(gop),
        '-forced-idr', '1',
        ...forceKfArgs,
        ...colorArgs,
        '-b:v', `${bitrate}k`,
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
        '-rc', 'cbr',
        '-bf', '0',
        '-g', String(gop),
        '-forced_idr', 'true',
        ...forceKfArgs,
        ...colorArgs,
        '-b:v', `${bitrate}k`,
        '-maxrate', `${maxrate}k`,
        '-bufsize', `${bufsize}k`,
      ];
    }

    return [
      '-c:v', 'libx264',
      '-profile:v', profile,
      '-level:v', level,
      '-preset', 'ultrafast',
      '-tune', 'zerolatency',
      '-bf', '0',
      '-refs', '1',
      '-g', String(gop),
      ...forceKfArgs,
      ...colorArgs,
      '-b:v', `${bitrate}k`,
      '-maxrate', `${maxrate}k`,
      '-bufsize', `${bufsize}k`,
    ];
  }

  _buildFfmpegArgs(screen, params, captureBackend, encoder) {
    const { width, height, fps } = params;
    const displayIdx = Number(screen.displayIndex) || 0;
    const displayInfo = this.displays[displayIdx] || this.displays[0] || {
      x: 0, y: 0, width: 1920, height: 1080,
    };

    const pixFmt = encoder === 'libx264' ? 'yuv420p' : 'nv12';
    const preInputArgs = [];
    const inputArgs = [];
    let vf = '';

    if (captureBackend === 'test') {
      inputArgs.push('-re', '-f', 'lavfi', '-i', `testsrc2=size=${width}x${height}:rate=${fps}`);
      vf = `scale=${width}:${height}:out_color_matrix=bt709:out_range=tv,format=${pixFmt}`;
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
      vf = `scale=${width}:${height}:flags=fast_bilinear:out_color_matrix=bt709:out_range=tv,format=${pixFmt}`;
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
      vf = `hwdownload,format=bgra,scale=${width}:${height}:flags=fast_bilinear:out_color_matrix=bt709:out_range=tv,format=${pixFmt}`;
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
  onViewerJoin(screenId) {
    clearTimeout(this.idleTimers.get(screenId));
    this.idleTimers.delete(screenId);

    const prev = this.viewerCounts.get(screenId) || 0;
    this.viewerCounts.set(screenId, prev + 1);

    const screen = this._getScreenConfig(screenId);
    if (!screen || !screen.enabled) return;

    const w = this.workers.get(screenId);
    if (!w || w.status === 'standby' || w.status === 'stopped') {
      this._spawnEncoder(screenId);
    }
  }

  onViewerLeave(screenId) {
    const prev = this.viewerCounts.get(screenId) || 0;
    const next = Math.max(0, prev - 1);
    this.viewerCounts.set(screenId, next);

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
    if (desiredMode !== 'test' && Number(screen.displayIndex) >= this.displays.length) {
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

  _spawnEncoder(screenId, overrideBackend = null) {
    const screen = this._getScreenConfig(screenId);
    if (!screen) return;

    this.stopScreen(screenId);

    const encoder = this.getActiveEncoder();
    const desiredMode = overrideBackend || screen.captureMode || 'auto';
    let captureBackend = desiredMode;
    if (desiredMode === 'auto') {
      captureBackend = encoder === 'h264_qsv' ? 'ddagrab_qsv' : 'ddagrab';
    }

    const params = this.resolveEffectiveParams(screen);
    const args = this._buildFfmpegArgs(screen, params, captureBackend, encoder);

    const worker = {
      id: screenId,
      proc: null,
      ingestReq: null,
      status: 'starting',
      encoder,
      captureBackend,
      effectiveParams: params,
      fallbackStep: overrideBackend === 'gdigrab' ? 2 : overrideBackend === 'ddagrab' ? 1 : 0,
      startedAt: Date.now(),
      fps: 0,
      bitrate: '',
      lastError: null,
      restartTimer: null,
      manualStop: false,
    };
    this.workers.set(screenId, worker);

    const proc = spawn(this.ffmpegPath, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    worker.proc = proc;

    const ingReq = http.request({
      hostname: '127.0.0.1',
      port: this.settings.webrtcHttpPort,
      path: `/ingest/video/${screenId}`,
      method: 'POST',
      headers: { 'Transfer-Encoding': 'chunked' },
    });
    ingReq.on('socket', (s) => s.setNoDelay(true));
    ingReq.on('error', () => {});
    worker.ingestReq = ingReq;

    proc.stdout.pipe(ingReq);

    // Start isolated per-screen audio capture for apps running on THIS monitor!
    if (this.settings.audioEnabled !== false) {
      this.startScreenAudio(screenId);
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
          this._spawnEncoder(screenId, 'gdigrab');
          return;
        }
      }

      worker.status = 'error';
      worker.lastError = cleanErr || `FFmpeg exited with code ${code}`;

      clearTimeout(worker.restartTimer);
      worker.restartTimer = setTimeout(async () => {
        const latest = this._getScreenConfig(screenId);
        if (!this.stopping && latest && latest.enabled && !worker.manualStop) {
          await this.refreshDisplays();
          this.startScreen(screenId);
        }
      }, 3000);
    });
  }

  stopScreen(screenId) {
    clearTimeout(this.idleTimers.get(screenId));
    this.idleTimers.delete(screenId);
    this.stopScreenAudio(screenId);
    const worker = this.workers.get(screenId);
    if (!worker) return;
    worker.manualStop = true;
    clearTimeout(worker.restartTimer);
    if (worker.ingestReq) { try { worker.ingestReq.destroy(); } catch {} worker.ingestReq = null; }
    if (worker.proc) { try { worker.proc.kill('SIGKILL'); } catch {} worker.proc = null; }
    worker.status = 'stopped';
    worker.fps = 0;
    worker.bitrate = '';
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
      const w = this.workers.get(s.id);
      const eff = (w && w.effectiveParams) || this.resolveEffectiveParams(s);
      const aEntry = this.screenAudio.get(s.id);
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
    const duplicate = {
      ...dupCfg,
      id: 'mirror',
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

    return {
      runtimeMode: this.runtimeMode,
      mediamtx: {
        engine: 'Direct Zero-Buffer Pion WebRTC (playout-delay=0)',
        status: this.engineStatus,
        error: this.engineError,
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
      duplicate,
      screens,
    };
  }

  stopAll() {
    this.stopping = true;
    this.stopAudioStream();
    this.restoreHostSpeakerSync();
    for (const id of this.workers.keys()) {
      this.stopScreen(id);
    }
    this.stopWebRtcEngine();
  }
}

module.exports = StreamManager;
