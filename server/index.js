'use strict';

const fs = require('fs');
const http = require('http');
const path = require('path');
const { spawn } = require('child_process');
const { URL } = require('url');
const { getLanAddresses, getPrimaryLanIp } = require('./network');
const StreamManager = require('./stream-manager');
const MseBridge = require('./mse-bridge');
const InputBridge = require('./input-bridge');
const SessionLockManager = require('./session-lock');
const TvCaster = require('./tv-caster');
const VddController = require('./vdd-controller');
const TunnelManager = require('./tunnel-manager');
const HotspotManager = require('./hotspot-manager');
const MdnsResponder = require('./mdns-responder');
const { restoreWindow } = require('./windows');

const ROOT_DIR = path.resolve(__dirname, '..');
const SETTINGS_PATH = path.join(ROOT_DIR, 'config', 'settings.json');
const PUBLIC_DIR = path.join(ROOT_DIR, 'public');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
};

function loadSettings() {
  const raw = fs.readFileSync(SETTINGS_PATH, 'utf8');
  return JSON.parse(raw);
}

function saveSettings(settings) {
  const payload = JSON.stringify(settings, null, 2);
  const tmpPath = `${SETTINGS_PATH}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tmpPath, payload, 'utf8');
    let renamed = false;
    let lastErr = null;
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        fs.renameSync(tmpPath, SETTINGS_PATH);
        renamed = true;
        break;
      } catch (err) {
        lastErr = err;
        if (err && (err.code === 'EPERM' || err.code === 'EBUSY' || err.code === 'EACCES')) {
          // Brief synchronous yield for transient Windows Defender / AV file lock (R3-24)
          const until = Date.now() + 25 * (attempt + 1);
          while (Date.now() < until) { /* busy wait < 125ms */ }
          continue;
        }
        break;
      }
    }
    if (!renamed) {
      try {
        fs.writeFileSync(SETTINGS_PATH, payload, 'utf8');
      } catch (fallbackErr) {
        throw lastErr || fallbackErr;
      }
    }
  } finally {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {}
  }
}

function checkStaleGoBinaries(rootDir) {
  const toolsDir = path.join(rootDir, 'tools');
  const binDir = path.join(rootDir, 'bin');
  if (!fs.existsSync(toolsDir)) return [];
  const targets = ['webrtc-engine', 'audio-capture', 'input-agent', 'vdd-helper', 'wgc-capture'];
  const stale = [];
  for (const name of targets) {
    const srcDir = path.join(toolsDir, name);
    const binPath = path.join(binDir, `${name}.exe`);
    if (!fs.existsSync(srcDir)) continue;
    let latestSrcMs = 0;
    try {
      const entries = fs.readdirSync(srcDir);
      for (const f of entries) {
        if (!f.endsWith('.go') && f !== 'go.mod') continue;
        const st = fs.statSync(path.join(srcDir, f));
        if (st.mtimeMs > latestSrcMs) latestSrcMs = st.mtimeMs;
      }
    } catch {
      continue;
    }
    if (latestSrcMs === 0) continue;
    if (!fs.existsSync(binPath)) {
      stale.push({ tool: name, missing: true, binaryMtime: null, sourceMtime: new Date(latestSrcMs).toISOString() });
      continue;
    }
    try {
      const binStat = fs.statSync(binPath);
      if (binStat.mtimeMs + 2000 < latestSrcMs) {
        stale.push({
          tool: name,
          missing: false,
          binaryMtime: new Date(binStat.mtimeMs).toISOString(),
          sourceMtime: new Date(latestSrcMs).toISOString(),
        });
      }
    } catch {}
  }
  return stale;
}

function readJsonBody(req, maxBytes = 64 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    req.on('data', (c) => {
      if (settled) return;
      total += c.length;
      if (total > maxBytes) {
        settled = true;
        const err = new Error('Request payload too large');
        err.statusCode = 413;
        req.resume();
        reject(err);
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      try {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve(text ? JSON.parse(text) : {});
      } catch (e) {
        reject(e);
      }
    });
    req.on('error', (e) => {
      if (settled) return;
      settled = true;
      reject(e);
    });
  });
}

function sendJson(res, status, data) {
  if (res.writableEnded || res.headersSent) return;
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

async function serveStaticFile(req, res, filePath) {
  const resolved = path.resolve(filePath);
  const publicPrefix = PUBLIC_DIR.endsWith(path.sep) ? PUBLIC_DIR : PUBLIC_DIR + path.sep;
  if (resolved !== PUBLIC_DIR && !resolved.startsWith(publicPrefix)) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Forbidden');
    return;
  }
  let st;
  try {
    st = await fs.promises.stat(resolved);
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not found');
    return;
  }
  if (!st.isFile()) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not found');
    return;
  }
  const ext = path.extname(resolved).toLowerCase();
  const headers = {
    'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
    'Content-Length': st.size,
    'Cache-Control': 'no-store, no-cache, must-revalidate',
    Pragma: 'no-cache',
  };
  if (ext === '.svg') {
    headers['Content-Security-Policy'] = "default-src 'none'; sandbox";
  }
  res.writeHead(200, headers);
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  const stream = fs.createReadStream(resolved);
  stream.on('error', () => {
    if (!res.writableEnded) {
      try { res.end(); } catch {}
    }
  });
  res.on('close', () => {
    if (!stream.destroyed) stream.destroy();
  });
  stream.pipe(res);
}

const WHEP_PATH_RE = /^\/(tv\d+|mirror|audio|win_[0-9a-f]+)\/whep(?:\/[A-Za-z0-9._-]+)?$/i;
const MAX_WHEP_BODY_BYTES = 256 * 1024;

function proxyWhep(req, res, targetPath, webrtcHttpPort) {
  const cleanTarget = targetPath.split('?')[0];
  if (!WHEP_PATH_RE.test(cleanTarget)) {
    sendJson(res, 403, { error: 'Forbidden WHEP path' });
    return;
  }
  const chunks = [];
  let total = 0;
  let aborted = false;

  req.on('error', () => {
    aborted = true;
    if (!res.writableEnded) { try { res.end(); } catch {} }
  });
  req.on('data', (c) => {
    if (aborted) return;
    total += c.length;
    if (total > MAX_WHEP_BODY_BYTES) {
      aborted = true;
      sendJson(res, 413, { error: 'SDP offer too large' });
      req.resume();
      return;
    }
    chunks.push(c);
  });
  req.on('end', () => {
    if (aborted) return;
    const body = Buffer.concat(chunks);
    const headers = {};
    if (req.headers['content-type']) headers['content-type'] = req.headers['content-type'];
    if (body.length > 0) headers['content-length'] = body.length;

    const proxyReq = http.request(
      {
        hostname: '127.0.0.1',
        port: webrtcHttpPort,
        path: targetPath,
        method: req.method,
        timeout: 10000,
        headers,
      },
      (proxyRes) => {
        const outHeaders = { ...proxyRes.headers };
        if (outHeaders.location && outHeaders.location.startsWith('/')) {
          outHeaders.location = `/whep${outHeaders.location}`;
        }
        if (!res.headersSent) {
          res.writeHead(proxyRes.statusCode || 502, outHeaders);
        }
        proxyRes.on('error', () => {
          if (!res.writableEnded) { try { res.end(); } catch {} }
        });
        proxyRes.pipe(res);
      }
    );

    res.on('close', () => {
      if (!proxyReq.destroyed) proxyReq.destroy();
    });
    proxyReq.on('timeout', () => {
      proxyReq.destroy(new Error('WHEP backend timeout'));
    });
    proxyReq.on('error', (err) => {
      if (!res.headersSent) {
        sendJson(res, 502, { error: `WebRTC Engine WHEP proxy error: ${err.message}` });
      } else if (!res.writableEnded) {
        try { res.end(); } catch {}
      }
    });

    if (body.length > 0) proxyReq.write(body);
    proxyReq.end();
  });
}

function getClientIp(req) {
  const raw = (req.socket && req.socket.remoteAddress) || 'unknown';
  return raw.replace(/^::ffff:/, '');
}

function isLoopbackClient(req) {
  const ip = getClientIp(req);
  return ip === '127.0.0.1' || ip === '::1';
}

const VALID_ENCODERS = new Set(['auto', 'h264_nvenc', 'h264_qsv', 'h264_amf', 'hevc_nvenc', 'hevc_qsv', 'hevc_amf', 'libx264']);
const VALID_VIDEO_CODECS = new Set(['h264', 'hevc']);
const VALID_PROFILES = new Set(['baseline', 'main', 'high']);
const VALID_CAPTURE_MODES = new Set(['auto', 'ddagrab', 'ddagrab_d3d11', 'ddagrab_qsv', 'gdigrab', 'gdigrab_window', 'wgc', 'test']);
const VALID_NETWORK_MODES = new Set(['auto', 'ethernet', 'wifi', 'hotspot', 'event']);

function clampInt(val, min, max) {
  const n = Number(val);
  if (!Number.isFinite(n)) return null;
  return Math.max(min, Math.min(max, Math.round(n)));
}

const PUBLIC_EXTERNAL_STATIC = new Set([
  '/tv.js',
  '/tv.css',
  '/qr.js',
  '/standby-logo.png',
  '/standby-logo-custom.png',
  '/standby-logo-custom.jpg',
  '/standby-logo-custom.webp',
  '/favicon.ico',
]);

function isExternalAllowedPath(normPath) {
  if (normPath === '/' || normPath === '/mirror' || /^\/tv\d+$/.test(normPath) || /^\/win_[0-9a-f]+$/.test(normPath)) return true;
  if (PUBLIC_EXTERNAL_STATIC.has(normPath)) return true;
  if (normPath === '/api/status' || normPath === '/api/tunnel/auth') return true;
  if (normPath === '/api/locks/release') return true;
  if (/^\/api\/locks\/tv\d+\/(acquire|heartbeat)$/.test(normPath)) return true;
  if (/^\/api\/thumb\/(tv\d+|mirror|win_[0-9a-f]+)$/.test(normPath)) return true;
  if (/^\/whep\/(tv\d+|mirror|audio|win_[0-9a-f]+)\/whep(?:\/[a-z0-9._-]+)?$/.test(normPath)) return true;
  return false;
}

// Strict loopback-only guard for Host PC Admin UI & mutating control APIs (R3-07)
function isAdminOnlyRoute(normLower) {
  if (normLower === '/admin' || normLower === '/admin.html' || normLower === '/admin.js' || normLower === '/admin.css') {
    return true;
  }
  if (/^\/api\/locks\/tv\d+\/force-unlock$/.test(normLower)) return true;
  if (
    normLower === '/api/windows' ||
    normLower === '/api/screens' ||
    normLower === '/api/mode' ||
    normLower === '/api/duplicate'
  ) {
    return true;
  }
  if (
    normLower.startsWith('/api/vdd/') ||
    normLower.startsWith('/api/system/') ||
    normLower.startsWith('/api/displays/') ||
    normLower.startsWith('/api/windows/') ||
    normLower.startsWith('/api/settings/') ||
    normLower.startsWith('/api/audio/') ||
    normLower.startsWith('/api/mixer/') ||
    normLower.startsWith('/api/standby/') ||
    normLower.startsWith('/api/screens/') ||
    normLower.startsWith('/api/hotspot/') ||
    normLower.startsWith('/api/tvs/') ||
    normLower.startsWith('/api/duplicate/')
  ) {
    return true;
  }
  if (normLower.startsWith('/api/tunnel/') && normLower !== '/api/tunnel/auth') {
    return true;
  }
  return false;
}

async function main() {
  const settings = loadSettings();
  const manager = new StreamManager({ rootDir: ROOT_DIR, settings });
  const lockManager = new SessionLockManager({ ttlMs: 30000 });
  const mseBridge = new MseBridge({
    ffmpegPath: manager.ffmpegPath,
    webrtcHttpPort: settings.webrtcHttpPort,
    isAudioEnabled: () => settings.audioEnabled !== false,
    getVideoCodec: (streamId) => manager._resolveVideoCodec(streamId),
    hasLiveAudio: (streamId) => manager.isEngineAudioActive(streamId),
    onExternalViewerChange: (streamId, info) => manager.setExternalMseViewers(streamId, info),
    onMseFeedback: (streamId, stats) => manager.onMseFeedback(streamId, stats),
    maxExternalClients: Number(settings.maxExternalViewers) || 6,
  });
  manager.onScreenCodecChanged = (streamId) => mseBridge.restartChannel(streamId);
  const inputBridge = new InputBridge({ rootDir: ROOT_DIR, manager, lockManager });
  const tvCaster = new TvCaster({
    ffmpegPath: manager.ffmpegPath,
    webrtcHttpPort: settings.webrtcHttpPort,
    httpPort: settings.httpPort,
  });
  manager.onWebRtcPortsChanged = (httpPort) => {
    mseBridge.webrtcHttpPort = httpPort;
    tvCaster.webrtcHttpPort = httpPort;
  };
  manager.onWindowChannelClosed = (screenId, info) => {
    tvCaster.notifyChannelClosed(screenId, info);
    mseBridge.closeChannel(screenId);
    inputBridge.disconnectScreen(screenId);
  };
  const vdd = new VddController({ rootDir: ROOT_DIR });
  const tunnel = new TunnelManager({
    rootDir: ROOT_DIR,
    httpPort: settings.httpPort,
    tunnelToken: settings.tunnelToken || '',
    tunnelCustomUrl: settings.tunnelCustomUrl || '',
    onStatusChange: (active) => manager.setTunnelActive(active),
  });
  const mdns = new MdnsResponder({ appPort: settings.httpPort });
  const hotspot = new HotspotManager({
    rootDir: ROOT_DIR,
    httpPort: settings.httpPort,
    settings,
    onStatusChange: (hst) => {
      manager.setHotspotActive(hst.status === 'running');
      if (hst.ip) mdns.setSoftApIp(hst.ip);
    },
  });
  // Serialize display/VDD/screen-list mutating operations so concurrent admin clicks never corrupt settings
  let mutationChain = Promise.resolve();
  const runSerialized = (fn) => {
    const p = mutationChain.then(fn, fn);
    mutationChain = p.catch(() => {});
    return p;
  };

  const modeArg = process.argv.find((a) => a.startsWith('--mode='));
  const rawModeVal = modeArg ? modeArg.split('=')[1] : '';
  let runtimeMode = rawModeVal === 'duplicate' ? 'duplicate' : rawModeVal === 'windows' ? 'windows' : 'extend';
  const tunnelArg = process.argv.find((a) => a.startsWith('--tunnel='));
  const startTunnelOnBoot = Boolean(tunnelArg && (tunnelArg.split('=')[1] === '1' || tunnelArg.split('=')[1] === 'true'));
  const hotspotArg = process.argv.find((a) => a.startsWith('--hotspot='));
  const startHotspotOnBoot = Boolean(hotspotArg && (hotspotArg.split('=')[1] === '1' || hotspotArg.split('=')[1] === 'true'));
  const openAdminOnBoot = process.argv.includes('--open-admin');

  let cachedVddStatus = {
    deviceFound: false,
    instanceId: null,
    deviceStatus: 'Not queried',
    problem: null,
    pipeAvailable: false,
    xmlExists: false,
    configuredCount: 0,
    queryMethod: null,
  };

  console.log('======================================================');
  console.log('  LAN Extend TV — Ultra-Low Latency Offline Streamer');
  const modeLabel = runtimeMode === 'duplicate'
    ? 'DUPLICATE ONLY (0 Virtual Displays)'
    : runtimeMode === 'windows'
    ? 'WINDOWS MODE (Open App Windows — Independent of VDD)'
    : 'EXTEND + DUPLICATE';
  console.log(`  Mode: ${modeLabel}`);
  console.log('======================================================');

  const staleBinaries = checkStaleGoBinaries(ROOT_DIR);
  if (staleBinaries.length > 0) {
    console.warn('[WARN] Stale or missing native Go binaries detected (R3-21):');
    staleBinaries.forEach((b) => {
      console.warn(
        b.missing
          ? `  - bin\\${b.tool}.exe is MISSING (source updated ${b.sourceMtime})`
          : `  - bin\\${b.tool}.exe (${b.binaryMtime}) is older than tools\\${b.tool}\\*.go (${b.sourceMtime})`
      );
    });
    console.warn('  Run scripts\\build-tools.ps1 with Go 1.24+ to rebuild bin\\*.exe.');
  }

  console.log('Detecting displays and GPU hardware encoders...');

  await manager.init();
  inputBridge.start();

  if (runtimeMode === 'windows') {
    // Windows Mode is 100% independent of MttVDD/PnP — skip all virtual display probing/toggling for instant startup!
  } else {
    cachedVddStatus = await vdd.getStatus();
    if (!cachedVddStatus.deviceFound) {
      cachedVddStatus = await vdd.getStatus({ force: true });
    }
    if (runtimeMode === 'duplicate') {
      // Duplicate-only mode: 0 virtual displays! Clean up any leftover VDD if currently active.
      if (cachedVddStatus.deviceFound && cachedVddStatus.deviceStatus === 'Started') {
        console.log('Duplicate-only mode: Disabling leftover virtual displays (0 VDD)...');
        await vdd.setVirtualCount(0);
        cachedVddStatus = await vdd.getStatus();
        await manager.refreshDisplays();
      }
      const dup = manager.getDuplicateConfig();
      dup.enabled = true;
      if (dup.displayIndex >= manager.displays.length) dup.displayIndex = 0;
      saveSettings(settings);
    } else {
    // Auto-create configured initial virtual displays on startup (safely skipped if VDD is not installed!)
    const startupVddCount = Math.max(0, Math.min(10, Number(settings.startupVirtualCount) || 0));
    if (startupVddCount > 0 && cachedVddStatus.deviceFound) {
      const currentExt = manager.displays.filter((d) => !d.primary).length;
      let vddRes = null;
      if (cachedVddStatus.deviceStatus !== 'Started' || currentExt !== startupVddCount) {
        console.log(`Startup VDD: Enabling ${startupVddCount} virtual display(s)...`);
        vddRes = await vdd.setVirtualCount(startupVddCount);
        cachedVddStatus = await vdd.getStatus();
        if (!vddRes.ok) {
          console.warn(`Startup VDD warning: ${vddRes.error || 'failed'}`);
        }
      }
      let freshDisplays = await manager.refreshDisplays();
      if (freshDisplays.length <= 1 && vddRes && vddRes.ok) {
        // First-ever virtual display install on a fresh PC can take an extra moment for Windows DWM
        await new Promise((r) => setTimeout(r, 2000));
        freshDisplays = await manager.refreshDisplays();
      }
      const extended = freshDisplays.filter((d) => !d.primary);
      if (extended.length > 0) {
        while (settings.screens.length < startupVddCount) {
          const num = settings.screens.length + 1;
          settings.screens.push({
            id: `tv${num}`,
            name: `TV ${num}`,
            enabled: true,
            displayIndex: num,
            captureMode: 'auto',
            width: 1920,
            height: 1080,
            fps: 60,
            bitrateKbps: 5000,
          });
        }
        settings.screens.forEach((s, i) => {
          if (extended[i]) {
            s.displayIndex = extended[i].index;
            s.width = extended[i].width;
            s.height = extended[i].height;
            if (typeof s.enabled !== 'boolean') {
              s.enabled = true;
            }
          }
        });
        saveSettings(settings);
      }
    }
    }
  }

  console.log(`Active Encoder : ${manager.getActiveEncoder()} (Available: ${manager.availableEncoders.map((e) => e.id).join(', ')})`);
  console.log(`Displays Found : ${manager.displays.length}`);
  manager.displays.forEach((d) => {
    console.log(`  [${d.index}] ${d.label} (${d.deviceName})`);
  });

  await manager.startEnabledScreens(runtimeMode);

  const buildControlSnapshot = () => {
    const map = {};
    const dup = manager.getDuplicateConfig();
    map.mirror = {
      audioVolume: dup.audioVolume,
      audioMuted: Boolean(dup.audioMuted),
      standby: Boolean(dup.standby),
    };
    for (const s of settings.screens) {
      manager._normalizeScreenSource(s);
      map[s.id] = {
        audioVolume: s.audioVolume,
        audioMuted: Boolean(s.audioMuted),
        standby: Boolean(s.standby),
      };
    }
    for (const wc of manager.windowChannels.values()) {
      manager._normalizeScreenSource(wc);
      map[wc.id] = {
        audioVolume: wc.audioVolume,
        audioMuted: Boolean(wc.audioMuted),
        standby: Boolean(wc.standby),
      };
    }
    return map;
  };

  const setScreenStandby = (targetId, nextStandby, { preserveDeviceStandby = false } = {}) => {
    const lowId = typeof targetId === 'string' ? targetId.toLowerCase() : '';
    const isWinTarget = manager.isWindowChannelId(lowId);
    const targets = targetId === 'all'
      ? [manager.getDuplicateConfig(), ...settings.screens, ...Array.from(manager.windowChannels.values())]
      : targetId === 'mirror'
      ? [manager.getDuplicateConfig()]
      : isWinTarget
      ? [manager.windowChannels.get(lowId)].filter(Boolean)
      : [settings.screens.find((s) => s.id === targetId)].filter(Boolean);
    if (targets.length === 0) return null;
    for (const t of targets) {
      manager._normalizeScreenSource(t);
      t.standby = Boolean(nextStandby);
    }
    if (!isWinTarget) saveSettings(settings);
    const standbyConfig = manager.getStandbyConfig();
    if (!nextStandby && !preserveDeviceStandby) {
      for (const entry of tvCaster.browserTvs.values()) {
        if (!entry.deviceStandby) continue;
        if (targetId === 'all' || entry.currentScreen === lowId) {
          tvCaster.setBrowserStandby(entry.sessionId, false, standbyConfig);
        }
      }
    }
    const controlMap = buildControlSnapshot();
    tvCaster.broadcastJson({
      type: 'screen-controls',
      screens: controlMap,
      standbyConfig,
    });
    return controlMap;
  };

  const server = http.createServer(async (req, res) => {
    try {
    if (req.socket && typeof req.socket.setNoDelay === 'function') {
      req.socket.setNoDelay(true);
    }
    let parsedUrl;
    try {
      parsedUrl = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    } catch {
      sendJson(res, 400, { error: 'Invalid request URL' });
      return;
    }
    const pathname = path.posix.normalize(parsedUrl.pathname || '/');
    const normLower = pathname.toLowerCase();
    const isExternal = tunnel.isExternalRequest(req);

    // If a LAN/Hotspot client reaches the app directly on :8090, immediately mark it validated
    // on the Captive Portal responder so Android/iOS always receives 204 / Success and stays connected.
    if (!isExternal && hotspot.status === 'running') {
      hotspot.markClientValidated(getClientIp(req));
    }

    // ===== Cloudflare Tunnel Security Guard (Strict Allowlist!) =====
    if (isExternal) {
      res.setHeader('X-Robots-Tag', 'noindex, nofollow');
      if (!isExternalAllowedPath(normLower)) {
        sendJson(res, 403, { error: 'Admin panel is restricted to local LAN / Host PC only' });
        return;
      }

      // 2. PIN login endpoint for external viewers (with brute-force rate limiting)
      if (normLower === '/api/tunnel/auth' && req.method === 'POST') {
        try {
          const limit = tunnel.checkPinRateLimit(req);
          if (!limit.allowed) {
            sendJson(res, 429, { ok: false, error: `ลองใส่รหัสผิดเกินกำหนด กรุณารออีก ${limit.retryAfterSec} วินาที` });
            return;
          }
          const body = await readJsonBody(req, 4096);
          if (tunnel.verifyPin(body.pin)) {
            tunnel.recordPinResult(req, true);
            res.writeHead(200, {
              'Content-Type': 'application/json; charset=utf-8',
              'Set-Cookie': tunnel.getAuthCookieHeader(req),
            });
            res.end(JSON.stringify({ ok: true }));
          } else {
            tunnel.recordPinResult(req, false);
            sendJson(res, 401, { ok: false, error: 'รหัส PIN ไม่ถูกต้อง' });
          }
        } catch {
          sendJson(res, 400, { ok: false, error: 'Invalid request' });
        }
        return;
      }

      // 3. Require PIN cookie (or ?pin=XXXX on URL) for external tunnel access
      const isPublicStatic = PUBLIC_EXTERNAL_STATIC.has(normLower);
      if (!isPublicStatic && !tunnel.isAuthenticated(req, parsedUrl)) {
        if (normLower.startsWith('/api/') || normLower.startsWith('/whep/')) {
          sendJson(res, 401, { error: 'PIN required' });
        } else {
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
          res.end(tunnel.renderPinGateHtml(pathname));
        }
        return;
      }
      // If authenticated via ?pin=XXXX query param, set cookie and redirect cleanly without ?pin in URL
      if (parsedUrl.searchParams.has('pin') && tunnel.verifyPin(parsedUrl.searchParams.get('pin'))) {
        const safeRedirect = /^\/(?!\/)/.test(pathname) ? pathname : '/';
        res.writeHead(302, {
          'Set-Cookie': tunnel.getAuthCookieHeader(req),
          Location: safeRedirect,
        });
        res.end();
        return;
      }
    }

    // ===== Host PC Localhost-Only Admin & Control Guard (R3-07) =====
    if (isAdminOnlyRoute(normLower) && (!isLoopbackClient(req) || isExternal)) {
      sendJson(res, 403, { error: 'Admin panel and control APIs are restricted to Host PC (localhost) only' });
      return;
    }

    // Internal RTCP congestion/PLI telemetry callback from WebRTC Engine (loopback only, R3-20)
    const rtcpEvtMatch = pathname.match(/^\/internal\/rtcp-feedback\/(tv\d+|mirror|win_[0-9a-f]+)$/i);
    if (rtcpEvtMatch && req.method === 'POST') {
      if (!isLoopbackClient(req) || isExternal) {
        sendJson(res, 403, { error: 'Forbidden' });
        return;
      }
      const screenId = rtcpEvtMatch[1].toLowerCase();
      const lossPct = Number(parsedUrl.searchParams.get('lossPct')) || 0;
      const pli = Number(parsedUrl.searchParams.get('pli')) || 0;
      const nack = Number(parsedUrl.searchParams.get('nack')) || 0;
      manager.onRtcpFeedback(screenId, { lossPct, pli, nack });
      sendJson(res, 200, { ok: true });
      return;
    }

    // Internal callbacks from Direct Pion WebRTC Engine (loopback only! Includes 'audio' for /wall on-demand audio R3-02)
    const viewerEvtMatch = pathname.match(/^\/internal\/(viewer-join|viewer-leave)\/(tv\d+|mirror|audio|win_[0-9a-f]+)$/i);
    if (viewerEvtMatch && req.method === 'POST') {
      if (!isLoopbackClient(req) || isExternal) {
        sendJson(res, 403, { error: 'Forbidden' });
        return;
      }
      const evt = viewerEvtMatch[1];
      const screenId = viewerEvtMatch[2].toLowerCase();
      const rawCount = parsedUrl.searchParams.get('count');
      const authCount = rawCount !== null && /^\d+$/.test(rawCount) ? Number(rawCount) : null;
      const rawSeq = parsedUrl.searchParams.get('seq');
      const seq = rawSeq !== null && /^\d+$/.test(rawSeq) ? Number(rawSeq) : null;
      const rawExt = parsedUrl.searchParams.get('ext');
      const extCount = rawExt !== null && /^\d+$/.test(rawExt) ? Number(rawExt) : null;
      if (evt === 'viewer-join') manager.onViewerJoin(screenId, authCount, seq, extCount);
      else manager.onViewerLeave(screenId, authCount, seq, extCount);
      sendJson(res, 200, { ok: true });
      return;
    }

    // 1. WHEP WebRTC Proxy (tags external requests with ?external=1 so webrtc-engine uses Free Public STUN!)
    if (pathname.startsWith('/whep/')) {
      const whepWinMatch = req.method === 'POST' ? pathname.match(/^\/whep\/(win_[0-9a-f]+)\/whep$/i) : null;
      if (whepWinMatch) {
        const winId = whepWinMatch[1].toLowerCase();
        if (runtimeMode !== 'windows' || !manager.windowChannels.has(winId)) {
          sendJson(res, 410, { ok: false, error: 'window_closed' });
          return;
        }
      }
      let targetPath = pathname.slice('/whep'.length) + (parsedUrl.search || '');
      if (isExternal && req.method === 'POST') {
        const sep = targetPath.includes('?') ? '&' : '?';
        const stunParam = settings.tunnelWebRtcStun === false ? '&stun=0' : '';
        targetPath = `${targetPath}${sep}external=1${stunParam}`;
      }
      proxyWhep(req, res, targetPath, manager.getWebRtcHttpPort());
      return;
    }

    // 2. REST API
    if (pathname === '/api/status' && req.method === 'GET') {
      if (runtimeMode === 'windows') {
        await manager.syncWindowChannels();
      }
      const status = manager.getStatus();
      const rawBrowserTvs = tvCaster.getBrowserTvs();
      const reqSessionId = String(req.headers['x-tab-session-id'] || parsedUrl.searchParams.get('sid') || '').trim().slice(0, 80);
      const redactLock = (lk) => {
        if (!lk) return null;
        if (!isExternal) return lk;
        return {
          screenId: lk.screenId,
          deviceLabel: lk.deviceLabel,
          uptimeSec: lk.uptimeSec,
          isMine: Boolean(reqSessionId && lk.sessionId === reqSessionId),
        };
      };
      status.screens.forEach((s) => {
        s.mseViewers = mseBridge.getViewerCount(s.id);
        s.externalViewers = manager.getExternalViewerCount(s.id);
        s.lock = redactLock(lockManager.getLock(s.id));
      });
      if (Array.isArray(status.windowChannels)) {
        status.windowChannels.forEach((wc) => {
          wc.mseViewers = mseBridge.getViewerCount(wc.id);
          wc.externalViewers = manager.getExternalViewerCount(wc.id);
          const presenceWinCount = rawBrowserTvs.filter((t) => t.currentScreen === wc.id).length;
          wc.connectedDevices = Math.max(presenceWinCount, wc.viewers || 0, wc.mseViewers || 0);
        });
      }
      if (status.duplicate) {
        status.duplicate.mseViewers = mseBridge.getViewerCount('mirror');
        status.duplicate.externalViewers = manager.getExternalViewerCount('mirror');
        const presenceMirrorCount = rawBrowserTvs.filter((t) => t.currentScreen === 'mirror').length;
        status.duplicate.connectedDevices = Math.max(
          presenceMirrorCount,
          status.duplicate.viewers || 0,
          status.duplicate.mseViewers || 0
        );
      }
      const allLocks = lockManager.getAllLocks();
      const exposedLocks = isExternal
        ? Object.fromEntries(Object.entries(allLocks).map(([k, v]) => [k, redactLock(v)]))
        : allLocks;
      const exposedBrowserTvs = isExternal
        ? rawBrowserTvs.map((t) => ({ deviceLabel: t.deviceLabel, currentScreen: t.currentScreen, uptimeSec: t.uptimeSec }))
        : rawBrowserTvs;

      const isLocalAdmin = isLoopbackClient(req) && !isExternal;
      const hotspotState = hotspot.getStatus();
      const lanAddrs = getLanAddresses();
      const mdnsStatus = mdns.getStatus();
      const primaryIp = (hotspotState.status === 'running' && hotspotState.ip) ? hotspotState.ip : getPrimaryLanIp();
      const totalExtMse = mseBridge.getTotalExternalViewers();
      let totalExtWebRtc = 0;
      for (const c of manager.externalWebRtcViewers.values()) totalExtWebRtc += c;
      const totalExternalViewers = totalExtMse + totalExtWebRtc;
      const tunnelStatusFull = {
        ...tunnel.getStatus(),
        externalViewers: totalExternalViewers,
        externalMseViewers: totalExtMse,
        externalWebRtcViewers: totalExtWebRtc,
        maxExternalViewers: mseBridge.maxExternalClients,
        tunnelWebRtcStun: settings.tunnelWebRtcStun !== false,
        tunnelMaxBitrateKbps: Number(settings.tunnelMaxBitrateKbps) || 2400,
        tunnelBitrateGuard: settings.tunnelBitrateGuard !== false,
      };
      sendJson(res, 200, {
        ...status,
        isExternal,
        tunnelWebRtcStun: settings.tunnelWebRtcStun !== false,
        runtimeMode,
        staleBinaries: isLocalAdmin ? staleBinaries : [],
        vdd: {
          ...cachedVddStatus,
          autoSyncVdd: settings.autoSyncVdd !== false,
          autoCleanupVddOnExit: settings.autoCleanupVddOnExit !== false,
          startupVirtualCount: Math.max(0, Math.min(10, Number(settings.startupVirtualCount) || 0)),
        },
        locks: exposedLocks,
        browserTvs: exposedBrowserTvs,
        discoveredTvs: isLocalAdmin ? tvCaster.getDiscoveredTvs() : [],
        remoteInputEnabled: isExternal ? false : inputBridge.enabled,
        tunnel: isLocalAdmin ? tunnelStatusFull : { status: tunnel.status, protocol: tunnel.protocol },
        hotspot: isLocalAdmin ? hotspotState : { status: hotspot.status },
        mdns: isExternal ? null : mdnsStatus,
        network: {
          primaryIp,
          addresses: isExternal ? [] : lanAddrs,
          httpPort: settings.httpPort,
          tvUrl: `http://${primaryIp}:${settings.httpPort}`,
          mdnsUrl: `http://tv.local:${settings.httpPort}`,
          mdnsShortUrl: (mdnsStatus.port80Active || hotspotState.status === 'running') ? 'http://tv.local' : null,
          mirrorUrl: `http://${primaryIp}:${settings.httpPort}/mirror`,
          adminUrl: `http://localhost:${settings.httpPort}/admin`,
        },
      });
      return;
    }

    // Exclusive per-tab session lock API
    if (pathname === '/api/locks/release' && req.method === 'POST') {
      try {
        const body = await readJsonBody(req);
        const released = lockManager.releaseBySession(body.sessionId, body.screenId || null);
        sendJson(res, 200, { ok: true, released });
      } catch {
        sendJson(res, 200, { ok: false });
      }
      return;
    }

    const lockMatch = pathname.match(/^\/api\/locks\/(tv\d+)\/(acquire|heartbeat|force-unlock)$/);
    if (lockMatch && req.method === 'POST') {
      const screenId = lockMatch[1];
      const action = lockMatch[2];
      if (!settings.screens.some((s) => s.id === screenId)) {
        sendJson(res, 404, { ok: false, error: 'Screen not found' });
        return;
      }
      try {
        const body = await readJsonBody(req);
        if (action === 'acquire') {
          const result = lockManager.acquire(screenId, {
            sessionId: typeof body.sessionId === 'string' ? body.sessionId.slice(0, 80) : '',
            clientIp: tunnel.getRealClientIp(req),
            deviceLabel: typeof body.deviceLabel === 'string' ? body.deviceLabel.trim().slice(0, 40) : 'Browser',
          });
          sendJson(res, result.ok ? 200 : 409, result);
          return;
        }
        if (action === 'heartbeat') {
          const result = lockManager.heartbeat(screenId, body.sessionId);
          sendJson(res, result.ok ? 200 : 409, result);
          return;
        }
        if (action === 'force-unlock') {
          lockManager.forceUnlock(screenId);
          inputBridge.disconnectScreen(screenId);
          sendJson(res, 200, { ok: true });
          return;
        }
      } catch (e) {
        sendJson(res, e.statusCode || 400, { error: e.message });
      }
      return;
    }

    // LAN TV Discovery & Casting API
    if (pathname === '/api/tvs/scan' && req.method === 'POST') {
      const discoveredTvs = await tvCaster.scanLanTvs(2200);
      sendJson(res, 200, {
        ok: true,
        discoveredTvs,
        browserTvs: tvCaster.getBrowserTvs(),
      });
      return;
    }

    const applySourceConfig = async (targetCfg, srcBody, targetScreenId) => {
      if (!targetCfg || !srcBody || typeof srcBody !== 'object') return;
      if (typeof srcBody.displayIndex === 'number') {
        targetCfg.displayIndex = srcBody.displayIndex;
      }

      // For Extend VR displays (tv1..N): NEVER crop/change capture mode to a window —
      // always stream the full virtual display normally, and simply move the chosen window onto that display!
      if (targetScreenId !== 'mirror') {
        targetCfg.sourceType = 'display';
        targetCfg.windowHwnd = '';
        targetCfg.windowTitle = '';
        targetCfg.windowProcess = '';
        manager.windowBounds.delete(targetScreenId);
        if (srcBody.sourceType === 'window' && srcBody.windowHwnd) {
          await manager.sendWindowToScreen(targetScreenId, srcBody.windowHwnd);
        }
        return;
      }

      // For Duplicate (mirror): support sharing entire display OR capturing a single window
      if (srcBody.sourceType === 'window' || srcBody.sourceType === 'display') {
        targetCfg.sourceType = srcBody.sourceType;
      }
      if (typeof srcBody.windowHwnd === 'string') {
        targetCfg.windowHwnd = srcBody.windowHwnd.trim();
      }
      if (typeof srcBody.windowTitle === 'string') {
        targetCfg.windowTitle = srcBody.windowTitle.trim().slice(0, 160);
      }
      if (typeof srcBody.windowProcess === 'string') {
        targetCfg.windowProcess = srcBody.windowProcess.trim().slice(0, 80);
      }

      if (targetCfg.sourceType === 'window') {
        if (targetCfg.windowHwnd && !targetCfg.windowTitle) {
          const foundWin = (manager.windows || []).find(
            (w) => w.hwnd.toUpperCase() === targetCfg.windowHwnd.toUpperCase()
          );
          if (foundWin) {
            targetCfg.windowTitle = foundWin.title;
            targetCfg.windowProcess = foundWin.processName;
          }
        }
        await manager.resolveWindowForScreen(targetScreenId, {
          restoreIfMinimized: true,
          moveToScreenDisplay: false,
        });
      } else {
        manager.windowBounds.delete(targetScreenId);
      }
    };

    if (pathname === '/api/tvs/push-cast' && req.method === 'POST') {
      try {
        const body = await readJsonBody(req);
        let targetScreenId = body.screenId || null;

        // Allow selecting entire screen or specific application window right when casting!
        const inlineSource = body.source || (body.sourceType ? body : null);
        if (inlineSource && (inlineSource.sourceType === 'display' || inlineSource.sourceType === 'window')) {
          if (!targetScreenId) targetScreenId = 'mirror';
          const targetCfg = targetScreenId === 'mirror'
            ? manager.getDuplicateConfig()
            : settings.screens.find((s) => s.id === targetScreenId);
          if (!targetCfg) {
            sendJson(res, 404, { ok: false, error: `Screen not found: ${targetScreenId}` });
            return;
          }
          if (targetScreenId !== 'mirror' && inlineSource.sourceType === 'window' && inlineSource.windowHwnd) {
            // Extend VR screen: simply move the chosen window onto that VR display without touching/restarting FFmpeg!
            const moveRes = await manager.sendWindowToScreen(targetScreenId, inlineSource.windowHwnd);
            if (moveRes && moveRes.ok) {
              setScreenStandby(targetScreenId, false);
            }
            if (!targetCfg.enabled) {
              targetCfg.enabled = true;
              saveSettings(settings);
              manager.startScreen(targetScreenId);
            }
          } else {
            targetCfg.enabled = true;
            await manager.refreshDisplays();
            await applySourceConfig(targetCfg, inlineSource, targetScreenId);
            saveSettings(settings);
            manager.startScreen(targetScreenId);
          }
        }

        if (targetScreenId && targetScreenId !== 'mirror' && !manager.isWindowChannelId(targetScreenId)) {
          // Release any old lock on that Extend screen so Admin push-cast always succeeds
          lockManager.forceUnlock(targetScreenId);
        }
        const result = tvCaster.pushCastToBrowser(body.sessionId, targetScreenId);
        sendJson(res, result.ok ? 200 : 404, {
          ...result,
          screenId: targetScreenId,
          screens: buildControlSnapshot(),
          browserTvs: tvCaster.getBrowserTvs(),
        });
      } catch (e) {
        sendJson(res, 400, { ok: false, error: e.message });
      }
      return;
    }

    if (pathname === '/api/tvs/standby' && req.method === 'POST') {
      try {
        const body = await readJsonBody(req);
        const sessionId = typeof body.sessionId === 'string' ? body.sessionId.trim() : '';
        const nextStandby = Boolean(body.standby);
        const standbyConfig = manager.getStandbyConfig();

        if (!sessionId) {
          sendJson(res, 400, { ok: false, error: 'Missing sessionId' });
          return;
        }

        const getScreenCfg = (sid) => {
          if (!sid) return null;
          if (sid === 'mirror') return manager.getDuplicateConfig();
          if (manager.isWindowChannelId(sid)) return manager.windowChannels.get(sid) || null;
          return settings.screens.find((s) => s.id === sid) || null;
        };

        if (sessionId === 'all') {
          const watchedScreens = new Set();
          for (const entry of tvCaster.browserTvs.values()) {
            if (entry.currentScreen) watchedScreens.add(entry.currentScreen);
            tvCaster.setBrowserStandby(entry.sessionId, nextStandby, standbyConfig);
          }
          if (!nextStandby) {
            for (const sid of watchedScreens) {
              const cfg = getScreenCfg(sid);
              if (cfg && cfg.standby) {
                setScreenStandby(sid, false, { preserveDeviceStandby: true });
              }
            }
          }
          sendJson(res, 200, {
            ok: true,
            standby: nextStandby,
            browserTvs: tvCaster.getBrowserTvs(),
            screens: buildControlSnapshot(),
          });
          return;
        }

        const targetTv = tvCaster.browserTvs.get(sessionId);
        if (!targetTv) {
          sendJson(res, 404, { ok: false, error: 'TV Browser offline' });
          return;
        }

        if (!nextStandby && targetTv.currentScreen) {
          const curScreenId = targetTv.currentScreen;
          const curCfg = getScreenCfg(curScreenId);
          if (curCfg && curCfg.standby) {
            // Preserve standby on any other TV currently sharing this screen before clearing channel standby
            for (const other of tvCaster.browserTvs.values()) {
              if (other.sessionId !== sessionId && other.currentScreen === curScreenId) {
                tvCaster.setBrowserStandby(other.sessionId, true, standbyConfig);
              }
            }
            setScreenStandby(curScreenId, false, { preserveDeviceStandby: true });
          }
        }

        const result = tvCaster.setBrowserStandby(sessionId, nextStandby, standbyConfig);
        sendJson(res, result.ok ? 200 : 404, {
          ok: result.ok,
          error: result.error,
          standby: nextStandby,
          browserTvs: tvCaster.getBrowserTvs(),
          screens: buildControlSnapshot(),
        });
      } catch (e) {
        sendJson(res, 400, { ok: false, error: e.message });
      }
      return;
    }

    if (pathname === '/api/tvs/dlna-cast' && req.method === 'POST') {
      try {
        const body = await readJsonBody(req);
        let targetScreenId = typeof body.screenId === 'string' && /^(tv\d+|mirror|win_[0-9a-f]+)$/i.test(body.screenId)
          ? body.screenId.toLowerCase()
          : null;
        if (body.screenId && !targetScreenId) {
          sendJson(res, 400, { ok: false, error: 'Invalid screenId' });
          return;
        }

        const inlineSource = body.source || (body.sourceType ? body : null);
        if (inlineSource && (inlineSource.sourceType === 'display' || inlineSource.sourceType === 'window')) {
          if (!targetScreenId) targetScreenId = 'mirror';
          const targetCfg = targetScreenId === 'mirror'
            ? manager.getDuplicateConfig()
            : settings.screens.find((s) => s.id === targetScreenId);
          if (targetCfg) {
            if (targetScreenId !== 'mirror' && inlineSource.sourceType === 'window' && inlineSource.windowHwnd) {
              const moveRes = await manager.sendWindowToScreen(targetScreenId, inlineSource.windowHwnd);
              if (moveRes && moveRes.ok) {
                setScreenStandby(targetScreenId, false);
              }
              if (!targetCfg.enabled) {
                targetCfg.enabled = true;
                saveSettings(settings);
                manager.startScreen(targetScreenId);
              }
            } else {
              targetCfg.enabled = true;
              await manager.refreshDisplays();
              await applySourceConfig(targetCfg, inlineSource, targetScreenId);
              saveSettings(settings);
              manager.startScreen(targetScreenId);
            }
          }
        }

        const result = targetScreenId
          ? await tvCaster.castViaDlna(body.ip, targetScreenId)
          : await tvCaster.stopDlnaCast(body.ip);
        sendJson(res, 200, { ...result, screenId: targetScreenId, screens: buildControlSnapshot() });
      } catch (e) {
        sendJson(res, 400, { ok: false, error: e.message });
      }
      return;
    }

    const castTsMatch = pathname.match(/^\/cast\/(tv\d+|mirror|win_[0-9a-f]+)\.ts$/i);
    if (castTsMatch && (req.method === 'GET' || req.method === 'HEAD')) {
      tvCaster.serveHttpTsStream(req, res, castTsMatch[1].toLowerCase());
      return;
    }

    // Instant lightweight JPEG thumbnail (/api/thumb/tv1, /api/thumb/mirror, or /api/thumb/win_<hex>) — cached 3s in RAM!
    const thumbMatch = pathname.match(/^\/api\/thumb\/(tv\d+|mirror|win_[0-9a-f]+)$/i);
    if (thumbMatch && req.method === 'GET') {
      const targetId = thumbMatch[1].toLowerCase();
      if (manager.isWindowChannelId(targetId)) {
        const wc = manager.windowChannels.get(targetId);
        if (!wc || !wc.hwnd) {
          res.writeHead(404);
          res.end();
          return;
        }
        const buf = await vdd.captureWindowThumbnailBuffer(wc.hwnd, 3000);
        if (!buf) {
          res.writeHead(204, { 'Cache-Control': 'no-store' });
          res.end();
          return;
        }
        res.writeHead(200, {
          'Content-Type': 'image/jpeg',
          'Content-Length': buf.length,
          'Cache-Control': 'no-store',
        });
        res.end(buf);
        return;
      }
      const screen = targetId === 'mirror'
        ? manager.getDuplicateConfig()
        : settings.screens.find((s) => s.id === targetId);
      if (!screen) {
        res.writeHead(404);
        res.end();
        return;
      }
      let captureRect = null;
      if (screen.sourceType === 'window') {
        let winRegion = manager.windowBounds.get(targetId);
        if (!winRegion && (screen.windowHwnd || screen.windowTitle)) {
          winRegion = await manager.resolveWindowForScreen(targetId, { restoreIfMinimized: false });
        }
        if (winRegion) {
          captureRect = {
            x: winRegion.absX,
            y: winRegion.absY,
            width: winRegion.width,
            height: winRegion.height,
          };
        }
      }
      const disp = captureRect || manager.displays[screen.displayIndex] || manager.displays[0];
      if (!disp) {
        res.writeHead(404);
        res.end();
        return;
      }
      const buf = await vdd.captureThumbnailBuffer(disp, 3000);
      if (!buf) {
        res.writeHead(503);
        res.end();
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'image/jpeg',
        'Content-Length': buf.length,
        'Cache-Control': 'no-store',
      });
      res.end(buf);
      return;
    }

    // ===== Integrated Virtual Display (MttVDD) Control & Window Rescue API =====
    if (pathname === '/api/vdd/status' && req.method === 'GET') {
      cachedVddStatus = await vdd.getStatus();
      sendJson(res, 200, {
        ...cachedVddStatus,
        autoSyncVdd: settings.autoSyncVdd !== false,
        autoCleanupVddOnExit: settings.autoCleanupVddOnExit !== false,
      });
      return;
    }

    if (pathname === '/api/vdd/rescue' && req.method === 'POST') {
      const result = await vdd.rescueWindows();
      sendJson(res, 200, result);
      return;
    }

    if (pathname === '/api/vdd/set-count' && req.method === 'POST') {
      try {
        const body = await readJsonBody(req);
        const result = await runSerialized(async () => {
          const targetCount = Math.max(0, Math.min(10, Number(body.count) || 0));
          if (targetCount === 0) {
            for (const s of settings.screens) {
              s.enabled = false;
              manager.stopScreen(s.id);
            }
            saveSettings(settings);
          }
          const resVdd = await vdd.setVirtualCount(targetCount);
          cachedVddStatus = await vdd.getStatus();
          const displays = await manager.refreshDisplays();

          if (body.autoAssign && targetCount > 0) {
            const extended = displays.filter((d) => !d.primary);
            settings.screens.forEach((s, i) => {
              if (extended[i]) {
                s.displayIndex = extended[i].index;
                s.width = extended[i].width;
                s.height = extended[i].height;
                s.enabled = true;
              } else {
                s.enabled = false;
                manager.stopScreen(s.id);
              }
            });
            saveSettings(settings);
            for (const s of settings.screens) {
              if (s.enabled) manager.startScreen(s.id);
            }
          }
          return { resVdd, displays };
        });
        sendJson(res, result.resVdd.ok ? 200 : 500, { ...result.resVdd, vdd: cachedVddStatus, displays: result.displays });
      } catch (e) {
        sendJson(res, e.statusCode || 400, { ok: false, error: e.message });
      }
      return;
    }

    if (pathname === '/api/vdd/settings' && req.method === 'POST') {
      try {
        const body = await readJsonBody(req);
        if (typeof body.autoSyncVdd === 'boolean') settings.autoSyncVdd = body.autoSyncVdd;
        if (typeof body.autoCleanupVddOnExit === 'boolean') settings.autoCleanupVddOnExit = body.autoCleanupVddOnExit;
        if (typeof body.startupVirtualCount === 'number') {
          settings.startupVirtualCount = Math.max(0, Math.min(10, Math.round(body.startupVirtualCount)));
        }
        saveSettings(settings);
        sendJson(res, 200, { ok: true });
      } catch (e) {
        sendJson(res, 400, { error: e.message });
      }
      return;
    }

    if (pathname === '/api/system/shutdown' && req.method === 'POST') {
      sendJson(res, 200, { ok: true, message: 'กำลังดึงหน้าต่างกลับจอหลัก ลบจอเสมือน และปิดระบบ...' });
      setTimeout(() => shutdown('WEB_SHUTDOWN'), 150);
      return;
    }

    if (pathname === '/api/displays/refresh' && req.method === 'POST') {
      cachedVddStatus = await vdd.getStatus();
      const displays = await manager.refreshDisplays();
      const windows = await manager.refreshWindows();
      sendJson(res, 200, { displays, windows, vdd: cachedVddStatus });
      return;
    }

    if ((pathname === '/api/windows' && req.method === 'GET') || (pathname === '/api/windows/refresh' && req.method === 'POST')) {
      const displays = manager.displays.length ? manager.displays : await manager.refreshDisplays();
      const windows = await manager.refreshWindows();
      const windowChannels = runtimeMode === 'windows'
        ? await manager.syncWindowChannels({ force: true, windowsList: windows })
        : Array.from(manager.windowChannels.values());
      sendJson(res, 200, { ok: true, windows, windowChannels, displays });
      return;
    }

    if (pathname === '/api/windows/restore' && req.method === 'POST') {
      try {
        const body = await readJsonBody(req);
        if (!body.hwnd) {
          sendJson(res, 400, { ok: false, error: 'missing hwnd' });
          return;
        }
        const ok = await restoreWindow(body.hwnd);
        await new Promise((r) => setTimeout(r, 180));
        await manager.syncWindowChannels({ force: true });
        sendJson(res, ok ? 200 : 400, {
          ok: Boolean(ok),
          windows: manager.windows,
          windowChannels: manager.getStatus().windowChannels,
        });
      } catch (e) {
        sendJson(res, 400, { ok: false, error: e.message });
      }
      return;
    }

    if (pathname === '/api/windows/open-browser' && req.method === 'POST') {
      const result = manager.openIsolatedBrowserForWindowMode();
      sendJson(res, result.ok ? 200 : 400, result);
      return;
    }

    if (pathname === '/api/windows/thumb' && req.method === 'GET') {
      const hwnd = parsedUrl.searchParams.get('hwnd') || '';
      const fresh = parsedUrl.searchParams.get('fresh') === '1';
      const buf = await vdd.captureWindowThumbnailBuffer(hwnd, fresh ? 0 : 3000);
      if (!buf) {
        res.writeHead(204, { 'Cache-Control': 'no-store' });
        res.end();
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'image/jpeg',
        'Content-Length': buf.length,
        'Cache-Control': 'no-store',
      });
      res.end(buf);
      return;
    }

    if (pathname === '/api/windows/return-primary' && req.method === 'POST') {
      try {
        const body = await readJsonBody(req);
        let sourceScreenId = typeof body.screenId === 'string' && /^tv\d+$/.test(body.screenId)
          ? body.screenId
          : null;
        if (!sourceScreenId && body.hwnd) {
          const normHwnd = String(body.hwnd).trim().toUpperCase();
          const curWin = (manager.windows || []).find((w) => String(w.hwnd || '').toUpperCase() === normHwnd);
          if (curWin) {
            const primaryDisp = (manager.displays || []).find((d) => d.primary) || manager.displays[0];
            const primaryIdx = primaryDisp ? Number(primaryDisp.index) : 0;
            if (Number(curWin.displayIndex) !== primaryIdx) {
              const matchedScreen = settings.screens.find((s) => Number(s.displayIndex) === Number(curWin.displayIndex));
              if (matchedScreen) sourceScreenId = matchedScreen.id;
            }
          }
        }

        // Turn ON standby logo BEFORE moving the window off the TV so viewers never see an empty desktop flash
        let controlMap = null;
        let prevStandby = null;
        if (sourceScreenId) {
          const srcCfg = settings.screens.find((s) => s.id === sourceScreenId);
          prevStandby = srcCfg ? Boolean(srcCfg.standby) : false;
          controlMap = setScreenStandby(sourceScreenId, true);
          await new Promise((r) => setTimeout(r, 80));
        }

        const resMove = await manager.returnWindowToPrimary(body.hwnd);
        if ((!resMove || !resMove.ok) && sourceScreenId && prevStandby !== null) {
          controlMap = setScreenStandby(sourceScreenId, prevStandby);
        }
        sendJson(res, resMove.ok ? 200 : 400, {
          ...resMove,
          windows: manager.windows,
          screens: controlMap || buildControlSnapshot(),
        });
      } catch (e) {
        sendJson(res, 400, { ok: false, error: e.message });
      }
      return;
    }

    if (pathname === '/api/displays/auto-assign' && req.method === 'POST') {
      const displays = await manager.refreshDisplays();
      const extended = displays.filter((d) => !d.primary);
      settings.screens.forEach((s, i) => {
        if (extended[i]) {
          s.displayIndex = extended[i].index;
          s.width = extended[i].width;
          s.height = extended[i].height;
          s.enabled = true;
        } else if (i === 0 && displays[0]) {
          s.displayIndex = 0;
          s.enabled = true;
        } else {
          s.enabled = false;
        }
      });
      saveSettings(settings);
      for (const s of settings.screens) {
        if (s.enabled) manager.startScreen(s.id);
        else manager.stopScreen(s.id);
      }
      sendJson(res, 200, { ok: true, displays, screens: settings.screens });
      return;
    }

    if (pathname === '/api/settings/audio' && req.method === 'POST') {
      try {
        const body = await readJsonBody(req);
        if (typeof body.muteHostSpeaker === 'boolean') {
          const r = await manager.applyHostSpeakerMute(body.muteHostSpeaker);
          saveSettings(settings);
          sendJson(res, r.ok ? 200 : 400, r);
          return;
        }
        if (typeof body.enabled === 'boolean') settings.audioEnabled = body.enabled;
        if (typeof body.device === 'string') settings.audioDevice = body.device;
        saveSettings(settings);
        await manager.refreshAudioDevices();
        if (settings.audioEnabled) manager.startAudioStream();
        else manager.stopAudioStream();
        sendJson(res, 200, { ok: true });
      } catch (e) {
        sendJson(res, 400, { error: e.message });
      }
      return;
    }

    if (pathname === '/api/audio/refresh' && req.method === 'POST') {
      const devices = await manager.refreshAudioDevices();
      sendJson(res, 200, { devices });
      return;
    }

    // ===== Per-Screen Audio Mixer (Live Volume 0..100% & Mute, Zero Stream Restart!) =====
    const mixerMatch = pathname.match(/^\/api\/mixer\/(tv\d+|mirror|win_[0-9a-f]+|all)$/i);
    if (mixerMatch && req.method === 'POST') {
      try {
        const targetId = mixerMatch[1].toLowerCase();
        const isWinTarget = manager.isWindowChannelId(targetId);
        const body = await readJsonBody(req);
        const targets = targetId === 'all'
          ? [manager.getDuplicateConfig(), ...settings.screens, ...Array.from(manager.windowChannels.values())]
          : targetId === 'mirror'
          ? [manager.getDuplicateConfig()]
          : isWinTarget
          ? [manager.windowChannels.get(targetId)].filter(Boolean)
          : [settings.screens.find((s) => s.id === targetId)].filter(Boolean);

        if (targets.length === 0) {
          sendJson(res, 404, { ok: false, error: `Screen not found: ${targetId}` });
          return;
        }
        for (const t of targets) {
          manager._normalizeScreenSource(t);
          if (typeof body.volume === 'number' && Number.isFinite(body.volume)) {
            t.audioVolume = Math.max(0, Math.min(100, Math.round(body.volume)));
            if (t.audioVolume > 0 && body.autoUnmute !== false && typeof body.muted !== 'boolean') {
              t.audioMuted = false;
            }
          }
          if (typeof body.muted === 'boolean') {
            t.audioMuted = body.muted;
          }
        }
        if (!isWinTarget) saveSettings(settings);
        const controlMap = buildControlSnapshot();
        tvCaster.broadcastJson({ type: 'screen-controls', screens: controlMap });
        sendJson(res, 200, { ok: true, screens: controlMap });
      } catch (e) {
        sendJson(res, 400, { ok: false, error: e.message });
      }
      return;
    }

    // ===== Presentation Logo Standby Screen Control (Per-Screen or All Screens + Custom Logo Upload) =====
    const standbyScreenMatch = pathname.match(/^\/api\/standby\/screen\/(tv\d+|mirror|win_[0-9a-f]+|all)$/i);
    if (standbyScreenMatch && req.method === 'POST') {
      try {
        const targetId = standbyScreenMatch[1].toLowerCase();
        const body = await readJsonBody(req);
        const nextStandby = Boolean(body.standby);
        const controlMap = setScreenStandby(targetId, nextStandby);
        if (!controlMap) {
          sendJson(res, 404, { ok: false, error: `Screen not found: ${targetId}` });
          return;
        }
        sendJson(res, 200, { ok: true, standby: nextStandby, screens: controlMap });
      } catch (e) {
        sendJson(res, 400, { ok: false, error: e.message });
      }
      return;
    }

    if (pathname === '/api/standby/config' && req.method === 'POST') {
      try {
        const body = await readJsonBody(req, 7 * 1024 * 1024);
        const st = manager.getStandbyConfig();
        if (typeof body.title === 'string') st.title = body.title.trim().slice(0, 120);
        if (typeof body.subtitle === 'string') st.subtitle = body.subtitle.trim().slice(0, 160);
        if (typeof body.showClock === 'boolean') st.showClock = body.showClock;
        if (['executive', 'clean', 'dark'].includes(body.theme)) st.theme = body.theme;

        if (body.resetLogo === true) {
          st.logoUrl = '/standby-logo.png';
          st.logoUpdatedAt = Date.now();
        } else if (typeof body.logoDataUrl === 'string' && body.logoDataUrl.startsWith('data:image/')) {
          const m = body.logoDataUrl.match(/^data:image\/(png|jpeg|jpg|webp);base64,([A-Za-z0-9+/=\r\n]+)$/);
          if (!m) {
            sendJson(res, 400, { ok: false, error: 'รองรับเฉพาะไฟล์รูปภาพ PNG / JPG / WebP' });
            return;
          }
          const extMap = { png: '.png', jpeg: '.jpg', jpg: '.jpg', webp: '.webp' };
          const ext = extMap[m[1]] || '.png';
          const buf = Buffer.from(m[2], 'base64');
          if (buf.length > 5 * 1024 * 1024) {
            sendJson(res, 400, { ok: false, error: 'ไฟล์โลโก้ต้องมีขนาดไม่เกิน 5 MB' });
            return;
          }
          const customName = `standby-logo-custom${ext}`;
          await fs.promises.writeFile(path.join(PUBLIC_DIR, customName), buf);
          st.logoUrl = `/${customName}`;
          st.logoUpdatedAt = Date.now();
        }

        saveSettings(settings);
        tvCaster.broadcastJson({ type: 'standby-config', standbyConfig: st });
        sendJson(res, 200, { ok: true, standby: st });
      } catch (e) {
        sendJson(res, e.statusCode || 400, { ok: false, error: e.message });
      }
      return;
    }

    if (pathname === '/api/settings/global' && req.method === 'POST') {
      try {
        const body = await readJsonBody(req);
        if (typeof body.encoder === 'string' && VALID_ENCODERS.has(body.encoder)) settings.encoder = body.encoder;
        if (typeof body.videoCodec === 'string' && VALID_VIDEO_CODECS.has(body.videoCodec)) settings.videoCodec = body.videoCodec;
        if (typeof body.h264Profile === 'string' && VALID_PROFILES.has(body.h264Profile)) settings.h264Profile = body.h264Profile;
        if (typeof body.autoQuality === 'boolean') {
          settings.autoQuality = body.autoQuality;
          if (body.autoQuality) {
            settings.screens.forEach((s) => { s.manualQuality = false; });
            const dupCfg = manager.getDuplicateConfig();
            if (dupCfg) dupCfg.manualQuality = false;
          }
        }
        if (typeof body.onDemandEncoding === 'boolean') {
          settings.onDemandEncoding = body.onDemandEncoding;
        }
        if (typeof body.networkMode === 'string' && VALID_NETWORK_MODES.has(body.networkMode)) {
          settings.networkMode = body.networkMode;
          manager.syncPlayoutDelay();
        }
        if (typeof body.remoteInputEnabled === 'boolean') {
          inputBridge.enabled = body.remoteInputEnabled;
        }
        saveSettings(settings);
        if (runtimeMode === 'windows') {
          manager._reconcileRunningEncoders();
        } else {
          if (runtimeMode !== 'duplicate') {
            for (const s of settings.screens) {
              if (s.enabled) manager.startScreen(s.id);
            }
          }
          const dupCfg = manager.getDuplicateConfig();
          if (dupCfg && dupCfg.enabled) {
            manager.startScreen('mirror');
          }
        }
        sendJson(res, 200, { ok: true });
      } catch (e) {
        sendJson(res, e.statusCode || 400, { error: e.message });
      }
      return;
    }

    // Add a new dynamic TV screen slot (tv4, tv5, ...) — optionally creates a new Virtual Display too!
    if (pathname === '/api/screens' && req.method === 'POST') {
      try {
        const body = await readJsonBody(req);
        const out = await runSerialized(async () => {
          let displays = await manager.refreshDisplays();
          const usedNums = new Set(
            settings.screens.map((s) => {
              const m = s.id.match(/^tv(\d+)$/);
              return m ? Number(m[1]) : 0;
            })
          );
          let nextNum = 1;
          while (usedNums.has(nextNum)) nextNum++;
          const newId = `tv${nextNum}`;

          const targetTvCount = settings.screens.length + 1;
          cachedVddStatus = await vdd.getStatus();
          const currentExtended = displays.filter((d) => !d.primary).length;
          if (settings.autoSyncVdd !== false && cachedVddStatus.deviceFound && currentExtended < targetTvCount) {
            await vdd.setVirtualCount(targetTvCount);
            cachedVddStatus = await vdd.getStatus();
            displays = await manager.refreshDisplays();
          }

          const usedDisplays = new Set(settings.screens.map((s) => Number(s.displayIndex)));
          const freeExt = displays.find((d) => !d.primary && !usedDisplays.has(d.index));
          const fallbackExt = displays.find((d) => !d.primary);
          const chosenDisp = freeExt || fallbackExt || displays[0] || { index: 0, width: 1920, height: 1080 };

          const newScreen = {
            id: newId,
            name: (typeof body.name === 'string' && body.name.trim()) ? body.name.trim().slice(0, 32) : `TV ${nextNum}`,
            enabled: body.enabled !== false,
            sourceType: 'display',
            displayIndex: clampInt(body.displayIndex, 0, Math.max(0, displays.length - 1)) ?? chosenDisp.index,
            windowHwnd: '',
            windowTitle: '',
            windowProcess: '',
            captureMode: VALID_CAPTURE_MODES.has(body.captureMode) ? body.captureMode : 'auto',
            width: clampInt(body.width, 320, 7680) || chosenDisp.width || 1920,
            height: clampInt(body.height, 240, 4320) || chosenDisp.height || 1080,
            fps: clampInt(body.fps, 5, 120) || 60,
            bitrateKbps: clampInt(body.bitrateKbps, 500, 50000) || 5000,
          };

          settings.screens.push(newScreen);
          saveSettings(settings);
          if (newScreen.enabled) {
            manager.startScreen(newId);
          }
          return { screen: newScreen, displays };
        });
        sendJson(res, 200, { ok: true, screen: out.screen, displays: out.displays, vdd: cachedVddStatus });
      } catch (e) {
        sendJson(res, e.statusCode || 400, { error: e.message });
      }
      return;
    }

    const openBrowserMatch = pathname.match(/^\/api\/screens\/(tv\d+)\/open-browser$/);
    if (openBrowserMatch && req.method === 'POST') {
      const result = manager.openIsolatedBrowserForScreen(openBrowserMatch[1]);
      sendJson(res, result.ok ? 200 : 400, result);
      return;
    }

    const sendWinMatch = pathname.match(/^\/api\/screens\/(tv\d+)\/send-window$/);
    if (sendWinMatch && req.method === 'POST') {
      try {
        const screenId = sendWinMatch[1];
        const body = await readJsonBody(req);
        const result = await manager.sendWindowToScreen(screenId, body.hwnd);
        // Automatically turn OFF standby logo once the window lands on the TV screen!
        let controlMap = null;
        if (result && result.ok) {
          controlMap = setScreenStandby(screenId, false);
        }
        sendJson(res, result.ok ? 200 : 400, {
          ...result,
          screens: controlMap || buildControlSnapshot(),
        });
      } catch (e) {
        sendJson(res, 400, { ok: false, error: e.message });
      }
      return;
    }

    const deleteScreenMatch = pathname.match(/^\/api\/screens\/(tv\d+)$/);
    if (deleteScreenMatch && req.method === 'DELETE') {
      const screenId = deleteScreenMatch[1];
      const delRes = await runSerialized(async () => {
        if (settings.screens.length <= 1) {
          return { status: 400, body: { error: 'ต้องเหลือจอ TV อย่างน้อย 1 จอ' } };
        }
        const idx = settings.screens.findIndex((s) => s.id === screenId);
        if (idx === -1) {
          return { status: 404, body: { error: 'Screen not found' } };
        }
        manager.stopScreen(screenId);
        manager.deleteEngineChannel(screenId);
        lockManager.cleanupScreen(screenId);
        inputBridge.disconnectScreen(screenId);
        settings.screens.splice(idx, 1);
        saveSettings(settings);

        // If autoSyncVdd is ON, rescue any windows and shrink virtual displays to match remaining TVs
        cachedVddStatus = await vdd.getStatus();
        if (settings.autoSyncVdd !== false && cachedVddStatus.deviceFound && cachedVddStatus.configuredCount > settings.screens.length) {
          await vdd.setVirtualCount(settings.screens.length);
          cachedVddStatus = await vdd.getStatus();
          const displays = await manager.refreshDisplays();
          const extended = displays.filter((d) => !d.primary);
          let remapped = false;
          settings.screens.forEach((s, i) => {
            if (Number(s.displayIndex) >= displays.length) {
              s.displayIndex = extended[i] ? extended[i].index : 0;
              remapped = true;
            }
          });
          if (remapped) {
            saveSettings(settings);
            for (const s of settings.screens) {
              if (s.enabled) manager.startScreen(s.id);
            }
          }
        }
        return { status: 200, body: { ok: true, vdd: cachedVddStatus } };
      });
      sendJson(res, delRes.status, delRes.body);
      return;
    }

    const screenMatch = pathname.match(/^\/api\/screens\/(tv\d+)(?:\/(start|stop))?$/);
    if (screenMatch && req.method === 'POST') {
      const screenId = screenMatch[1];
      const action = screenMatch[2];
      const screen = settings.screens.find((s) => s.id === screenId);
      if (!screen) {
        sendJson(res, 404, { error: 'Screen not found' });
        return;
      }

      if (action === 'start') {
        await manager.refreshDisplays();
        screen.enabled = true;
        if (screen.sourceType === 'window') {
          await manager.resolveWindowForScreen(screenId, { restoreIfMinimized: true, moveToScreenDisplay: true });
        }
        saveSettings(settings);
        manager.startScreen(screenId);
        sendJson(res, 200, { ok: true });
        return;
      }

      if (action === 'stop') {
        screen.enabled = false;
        saveSettings(settings);
        manager.stopScreen(screenId);
        sendJson(res, 200, { ok: true });
        return;
      }

      try {
        const body = await readJsonBody(req);
        if (typeof body.name === 'string') screen.name = body.name.trim().slice(0, 32) || screen.name;
        if (typeof body.captureMode === 'string' && VALID_CAPTURE_MODES.has(body.captureMode)) screen.captureMode = body.captureMode;
        const nextW = clampInt(body.width, 320, 7680);
        const nextH = clampInt(body.height, 240, 4320);
        const nextFps = clampInt(body.fps, 5, 120);
        const nextBr = clampInt(body.bitrateKbps, 500, 50000);
        if (nextW !== null) { screen.width = nextW; screen.manualQuality = true; }
        if (nextH !== null) { screen.height = nextH; screen.manualQuality = true; }
        if (nextFps !== null) { screen.fps = nextFps; screen.manualQuality = true; }
        if (nextBr !== null) { screen.bitrateKbps = nextBr; screen.manualQuality = true; }
        if (typeof body.manualQuality === 'boolean') screen.manualQuality = body.manualQuality;
        if (typeof body.enabled === 'boolean') screen.enabled = body.enabled;
        await manager.refreshDisplays();
        await applySourceConfig(screen, body, screenId);
        saveSettings(settings);
        if (screen.enabled) {
          manager.startScreen(screenId);
        } else {
          manager.stopScreen(screenId);
        }
        sendJson(res, 200, { ok: true, screen });
      } catch (e) {
        sendJson(res, e.statusCode || 400, { error: e.message });
      }
      return;
    }

    // ===== PC Offline Wi-Fi Hotspot (Windows Wi-Fi Direct SoftAP — Zero Internet Needed!) =====
    if (pathname === '/api/hotspot/start' && req.method === 'POST') {
      try {
        const body = await readJsonBody(req);
        const ssid = typeof body.ssid === 'string' && body.ssid.trim() ? body.ssid.trim().slice(0, 30) : hotspot.ssid;
        const password = typeof body.password === 'string' && body.password.trim().length >= 8 ? body.password.trim().slice(0, 32) : hotspot.password;
        const captivePopup = typeof body.captivePopup === 'boolean' ? body.captivePopup : hotspot.captivePopup;
        settings.hotspot = { ...(settings.hotspot || {}), ssid, password, captivePopup };
        saveSettings(settings);
        const hst = await hotspot.start({ ssid, password, captivePopup, restart: true });
        manager.setHotspotActive(hst.status === 'running');
        sendJson(res, hst.status === 'error' ? 500 : 200, { ok: hst.status === 'running', hotspot: hst });
      } catch (e) {
        sendJson(res, 400, { ok: false, error: e.message });
      }
      return;
    }

    if (pathname === '/api/hotspot/settings' && req.method === 'POST') {
      try {
        const body = await readJsonBody(req);
        if (typeof body.captivePopup === 'boolean') {
          hotspot.setCaptivePopup(body.captivePopup);
          settings.hotspot = {
            ssid: hotspot.ssid,
            password: hotspot.password,
            ...(settings.hotspot || {}),
            captivePopup: body.captivePopup,
          };
          saveSettings(settings);
        }
        sendJson(res, 200, { ok: true, hotspot: hotspot.getStatus() });
      } catch (e) {
        sendJson(res, 400, { ok: false, error: e.message });
      }
      return;
    }

    if (pathname === '/api/hotspot/stop' && req.method === 'POST') {
      hotspot.stop();
      manager.setHotspotActive(false);
      sendJson(res, 200, { ok: true, hotspot: hotspot.getStatus() });
      return;
    }

    // ===== Cloudflare Tunnel Online Backup Control API (LAN/Localhost Only) =====
    if (pathname === '/api/tunnel/start' && req.method === 'POST') {
      const st = await tunnel.start();
      if (st.status === 'running') manager.setTunnelActive(true);
      sendJson(res, st.status === 'error' ? 500 : 200, { ok: st.status === 'running' || st.status === 'starting', tunnel: st });
      return;
    }

    if (pathname === '/api/tunnel/stop' && req.method === 'POST') {
      tunnel.stop();
      manager.setTunnelActive(false);
      sendJson(res, 200, { ok: true, tunnel: tunnel.getStatus() });
      return;
    }

    if (pathname === '/api/tunnel/pin' && req.method === 'POST') {
      try {
        const body = await readJsonBody(req);
        if (typeof body.requirePin === 'boolean') tunnel.setRequirePin(body.requirePin);
        if (body.regenerate) tunnel.regeneratePin();
        sendJson(res, 200, { ok: true, tunnel: tunnel.getStatus() });
      } catch (e) {
        sendJson(res, 400, { ok: false, error: e.message });
      }
      return;
    }

    if (pathname === '/api/tunnel/shortlink' && req.method === 'POST') {
      if (!tunnel.url) {
        sendJson(res, 400, { ok: false, error: 'กรุณาเปิด Tunnel ให้ได้ลิงก์ก่อน' });
        return;
      }
      const shortUrl = await tunnel.createShortUrl(tunnel.url);
      sendJson(res, shortUrl ? 200 : 502, {
        ok: Boolean(shortUrl),
        shortUrl: tunnel.shortUrl,
        shortProvider: tunnel.shortProvider,
        tunnel: tunnel.getStatus(),
        error: shortUrl ? null : 'ไม่สามารถสร้าง Shortlink ได้ (ลองใหม่อีกครั้ง)',
      });
      return;
    }

    if (pathname === '/api/tunnel/settings' && req.method === 'POST') {
      try {
        const body = await readJsonBody(req);
        if (typeof body.tunnelWebRtcStun === 'boolean') settings.tunnelWebRtcStun = body.tunnelWebRtcStun;
        if (typeof body.tunnelBitrateGuard === 'boolean') settings.tunnelBitrateGuard = body.tunnelBitrateGuard;
        const nextMaxExt = clampInt(body.maxExternalViewers, 1, 30);
        if (nextMaxExt !== null) {
          settings.maxExternalViewers = nextMaxExt;
          mseBridge.setMaxExternalClients(nextMaxExt);
        }
        const nextCap = clampInt(body.tunnelMaxBitrateKbps, 800, 8000);
        if (nextCap !== null) {
          settings.tunnelMaxBitrateKbps = nextCap;
        }
        saveSettings(settings);
        if (manager.hasAnyExternalViewers()) {
          manager._scheduleNetworkEncoderSync();
        }
        sendJson(res, 200, {
          ok: true,
          tunnelWebRtcStun: settings.tunnelWebRtcStun !== false,
          tunnelBitrateGuard: settings.tunnelBitrateGuard !== false,
          maxExternalViewers: mseBridge.maxExternalClients,
          tunnelMaxBitrateKbps: Number(settings.tunnelMaxBitrateKbps) || 2400,
        });
      } catch (e) {
        sendJson(res, 400, { ok: false, error: e.message });
      }
      return;
    }

    // ===== Runtime Mode Switch API ('extend' | 'duplicate' | 'windows') =====
    if (pathname === '/api/mode' && req.method === 'POST') {
      try {
        const body = await readJsonBody(req);
        let vddWarning = null;
        await runSerialized(async () => {
          const nextMode = body.mode === 'duplicate'
            ? 'duplicate'
            : body.mode === 'windows'
            ? 'windows'
            : 'extend';
          runtimeMode = nextMode;
          manager.runtimeMode = nextMode;

          if (nextMode === 'windows') {
            // Windows Mode is 100% independent of MttVDD/PnP: stop display encoders and scan open windows immediately!
            for (const s of settings.screens) {
              manager.stopScreen(s.id);
            }
            manager.stopScreen('mirror');
            await manager.syncWindowChannels({ force: true });
            manager.startWindowsModeWatcher();
          } else if (nextMode === 'duplicate') {
            manager.stopAllWindowChannels();
            for (const s of settings.screens) {
              manager.stopScreen(s.id);
            }
            cachedVddStatus = await vdd.getStatus({ force: true });
            if (cachedVddStatus.deviceFound && cachedVddStatus.deviceStatus === 'Started') {
              const vRes = await vdd.setVirtualCount(0);
              if (vRes && !vRes.ok) vddWarning = vRes.error || 'ไม่สามารถปิดจอเสมือนที่ค้างอยู่ได้';
              cachedVddStatus = await vdd.getStatus({ force: true });
            }
            await manager.refreshDisplays();
            const dup = manager.getDuplicateConfig();
            dup.enabled = true;
            if (dup.displayIndex >= manager.displays.length) dup.displayIndex = 0;
            saveSettings(settings);
            manager.startScreen('mirror');
          } else {
            manager.stopAllWindowChannels();
            const targetVdd = Math.max(1, Math.min(10, Number(settings.startupVirtualCount) || settings.screens.length || 1));
            cachedVddStatus = await vdd.getStatus({ force: true });
            if (cachedVddStatus.deviceFound && cachedVddStatus.deviceStatus !== 'Started') {
              await vdd.setVirtualCount(targetVdd);
              cachedVddStatus = await vdd.getStatus({ force: true });
            }
            const displays = await manager.refreshDisplays();
            const extended = displays.filter((d) => !d.primary);
            if (extended.length > 0) {
              settings.screens.forEach((s, i) => {
                if (extended[i]) {
                  s.displayIndex = extended[i].index;
                  s.enabled = true;
                }
              });
              saveSettings(settings);
            }
            const dup = manager.getDuplicateConfig();
            if (dup && dup.enabled !== false) {
              manager.startScreen('mirror');
            }
            for (const s of settings.screens) {
              if (s.enabled) manager.startScreen(s.id);
            }
          }
        });
        sendJson(res, 200, {
          ok: true,
          runtimeMode,
          vddWarning,
          vdd: cachedVddStatus,
          displays: manager.displays,
          windowChannels: manager.getStatus().windowChannels,
        });
      } catch (e) {
        sendJson(res, e.statusCode || 400, { ok: false, error: e.message });
      }
      return;
    }

    if (pathname === '/api/duplicate/start' && req.method === 'POST') {
      await manager.refreshDisplays();
      const dup = manager.getDuplicateConfig();
      dup.enabled = true;
      if (dup.sourceType === 'window') {
        await manager.resolveWindowForScreen('mirror', { restoreIfMinimized: true, moveToScreenDisplay: true });
      } else if (dup.displayIndex >= manager.displays.length) {
        dup.displayIndex = 0;
      }
      saveSettings(settings);
      manager.startScreen('mirror');
      sendJson(res, 200, { ok: true, duplicate: dup });
      return;
    }

    if (pathname === '/api/duplicate/stop' && req.method === 'POST') {
      const dup = manager.getDuplicateConfig();
      dup.enabled = false;
      saveSettings(settings);
      manager.stopScreen('mirror');
      sendJson(res, 200, { ok: true, duplicate: dup });
      return;
    }

    if (pathname === '/api/duplicate' && req.method === 'POST') {
      try {
        const body = await readJsonBody(req);
        const dup = manager.getDuplicateConfig();
        if (typeof body.name === 'string') dup.name = body.name.trim().slice(0, 40) || 'Duplicate';
        if (typeof body.captureMode === 'string' && VALID_CAPTURE_MODES.has(body.captureMode)) dup.captureMode = body.captureMode;
        const nextW = clampInt(body.width, 320, 7680);
        const nextH = clampInt(body.height, 240, 4320);
        const nextFps = clampInt(body.fps, 5, 120);
        const nextBr = clampInt(body.bitrateKbps, 500, 50000);
        if (nextW !== null) { dup.width = nextW; dup.manualQuality = true; }
        if (nextH !== null) { dup.height = nextH; dup.manualQuality = true; }
        if (nextFps !== null) { dup.fps = nextFps; dup.manualQuality = true; }
        if (nextBr !== null) { dup.bitrateKbps = nextBr; dup.manualQuality = true; }
        if (typeof body.manualQuality === 'boolean') dup.manualQuality = body.manualQuality;
        if (typeof body.allowControl === 'boolean') {
          dup.allowControl = body.allowControl;
          if (!dup.allowControl) inputBridge.disconnectScreen('mirror');
        }
        if (body.audioMode === 'system' || body.audioMode === 'display') dup.audioMode = body.audioMode;
        if (typeof body.enabled === 'boolean') dup.enabled = body.enabled;
        await manager.refreshDisplays();
        await applySourceConfig(dup, body, 'mirror');
        saveSettings(settings);
        if (dup.enabled) {
          manager.startScreen('mirror');
        } else {
          manager.stopScreen('mirror');
        }
        sendJson(res, 200, { ok: true, duplicate: dup });
      } catch (e) {
        sendJson(res, e.statusCode || 400, { ok: false, error: e.message });
      }
      return;
    }

    // 3. Static Routes
    if (pathname === '/' || pathname === '/mirror' || /^\/tv\d+$/.test(pathname) || /^\/win_[0-9a-f]+$/i.test(pathname)) {
      await serveStaticFile(req, res, path.join(PUBLIC_DIR, 'index.html'));
      return;
    }
    if (pathname === '/wall') {
      await serveStaticFile(req, res, path.join(PUBLIC_DIR, 'wall.html'));
      return;
    }
    if (pathname === '/admin') {
      await serveStaticFile(req, res, path.join(PUBLIC_DIR, 'admin.html'));
      return;
    }

    const safeRel = pathname.replace(/^\/+/, '');
    await serveStaticFile(req, res, path.join(PUBLIC_DIR, safeRel));
    } catch (err) {
      console.warn('[HTTP Error]', err && err.stack ? err.stack : err);
      if (!res.headersSent) {
        sendJson(res, 500, { ok: false, error: 'Internal server error' });
      } else if (!res.writableEnded) {
        try { res.end(); } catch {}
      }
    }
  });

  // WebSocket Upgrade: MSE fMP4 fallback (/ws/mse/tv1) AND Remote Input (/ws/input/tv1)
  server.on('upgrade', (req, socket, head) => {
    try {
      const parsedUrl = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
      const normPath = path.posix.normalize(parsedUrl.pathname || '/');
      const isExternal = tunnel.isExternalRequest(req);

      if (isExternal && !tunnel.isAuthenticated(req, parsedUrl)) {
        socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
        return;
      }

      const mseMatch = normPath.match(/^\/ws\/mse\/(tv\d+|mirror|win_[0-9a-f]+)$/i);
      if (mseMatch) {
        const mseId = mseMatch[1].toLowerCase();
        if (manager.isWindowChannelId(mseId) && (runtimeMode !== 'windows' || !manager.windowChannels.has(mseId))) {
          socket.end('HTTP/1.1 410 Gone\r\nConnection: close\r\n\r\n');
          return;
        }
        const supportsHevc = parsedUrl.searchParams.get('hevc') !== '0';
        mseBridge.handleUpgrade(req, socket, mseId, head, { isExternal, supportsHevc });
        return;
      }

      const inputMatch = normPath.match(/^\/ws\/input\/(tv\d+|wall|mirror|win_[0-9a-f]+)$/i);
      if (inputMatch) {
        const target = inputMatch[1].toLowerCase();
        // Never allow remote desktop input (SendInput) over external Cloudflare Tunnel (R3-07)!
        if (isExternal) {
          socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
          return;
        }
        const isLocalAdmin = isLoopbackClient(req) && !isExternal;
        if (target === 'wall' && !isLocalAdmin) {
          socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
          return;
        }
        const sessionId = parsedUrl.searchParams.get('sessionId');
        // Never grant privileged special/wall access to remote LAN or Tunnel clients!
        const isSpecial = isLocalAdmin && (parsedUrl.searchParams.get('special') === '1' || target === 'wall');
        inputBridge.handleUpgrade(req, socket, target, sessionId, isSpecial, head);
        return;
      }

      if (normPath === '/ws/presence') {
        tvCaster.handlePresenceUpgrade(req, socket, {
          sessionId: parsedUrl.searchParams.get('sessionId'),
          deviceLabel: parsedUrl.searchParams.get('device') || 'TV Browser',
          clientIp: tunnel.getRealClientIp(req),
        }, head);
        return;
      }

      socket.destroy();
    } catch {
      try { socket.destroy(); } catch {}
    }
  });

  server.on('error', (err) => {
    console.error(`HTTP Server error on port ${settings.httpPort}:`, err.message);
    process.exit(1);
  });

  server.listen(settings.httpPort, '0.0.0.0', async () => {
    mdns.start();
    const addrs = getLanAddresses().filter((a) => !a.isVirtual);
    const ip = getPrimaryLanIp();
    console.log('');
    console.log(`  TV / Mobile Browser URL : http://${ip}:${settings.httpPort}`);
    console.log(`  Short mDNS URL (LAN)    : http://tv.local:${settings.httpPort}  (or http://tv.local)`);
    if (addrs.length > 1) {
      console.log('  All LAN / Hotspot URLs  :');
      addrs.forEach((a) => console.log(`    • [${a.interface}] http://${a.address}:${settings.httpPort}`));
    }
    console.log(`  PC Admin Panel          : http://localhost:${settings.httpPort}/admin`);
    if (openAdminOnBoot && process.platform === 'win32') {
      // Launch Admin URL via explorer.exe AFTER the server is actually listening (de-elevated!)
      const opener = spawn('explorer.exe', [`http://localhost:${settings.httpPort}/admin`], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      });
      opener.on('error', () => {});
      opener.unref();
    }
    if (startHotspotOnBoot) {
      console.log('  Starting PC Offline Wi-Fi Hotspot (Wi-Fi Direct SoftAP, 0 Internet)...');
      const hst = await hotspot.start();
      if (hst.status === 'running') {
        manager.setHotspotActive(true);
        console.log(`  PC Offline Wi-Fi SSID   : ${hst.ssid}`);
        console.log(`  PC Offline Wi-Fi Pass   : ${hst.password}`);
        console.log(`  Hotspot Browser URL     : ${hst.url}  (or http://tv.local)`);
      } else {
        console.warn(`  Offline Hotspot Warning : ${hst.error || 'Could not start Wi-Fi Direct SoftAP'}`);
      }
    }
    if (startTunnelOnBoot) {
      console.log('  Starting Cloudflare Tunnel (Online Backup)...');
      const tst = await tunnel.start();
      if (tst.url) {
        manager.setTunnelActive(true);
        const shortUrl = tst.shortUrl || await tunnel.createShortUrl(tst.url).catch(() => null);
        console.log(`  Online Backup URL       : ${tst.url}`);
        if (shortUrl) {
          console.log(`  Short Online URL (TV)   : ${shortUrl}`);
        }
        console.log(`  Online Access PIN       : ${tst.pin} (Admin blocked externally)`);
      } else {
        console.warn(`  Online Tunnel Warning   : ${tst.error || 'Still connecting... check Admin panel'}`);
      }
    }
    console.log('');
    console.log('Press Ctrl+C to stop.');
  });

  let shuttingDown = false;
  const shutdown = (reason = 'SIGNAL') => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`\nShutting down LAN Extend TV Server (${reason})...`);
    mdns.stop();
    hotspot.stop();
    tunnel.stop();
    tvCaster.stopAll();
    inputBridge.stop();
    mseBridge.stopAll();
    manager.stopAll();

    if (settings.autoCleanupVddOnExit !== false && runtimeMode !== 'windows' && (runtimeMode !== 'duplicate' || cachedVddStatus.deviceStatus === 'Started')) {
      console.log('Rescuing windows back to primary monitor and removing virtual displays...');
      const clean = vdd.cleanupOnExitSync();
      console.log(`Cleanup done: rescued ${clean.rescued} window(s), virtual displays cleared=${clean.ok}`);
    }

    server.closeAllConnections?.();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 1200);
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGHUP', () => shutdown('SIGHUP'));
  process.on('SIGBREAK', () => shutdown('SIGBREAK'));

  // Never crash the entire streaming server on transient Wi-Fi socket disconnects (ECONNRESET/EPIPE)
  process.on('uncaughtException', (err) => {
    console.warn('[Server Warning] Uncaught exception:', err && err.stack ? err.stack : err);
  });
  process.on('unhandledRejection', (reason) => {
    console.warn('[Server Warning] Unhandled rejection:', reason && reason.stack ? reason.stack : reason);
  });
}

main().catch((err) => {
  console.error('Fatal startup error:', err);
  process.exit(1);
});
