'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_WS_PAYLOAD_BYTES = 16 * 1024;
const MAX_WS_BUFFER_BYTES = 32 * 1024;
const MAX_AGENT_QUEUE_BYTES = 16 * 1024;
const HEARTBEAT_THROTTLE_MS = 3000;

function encodeWsFrame(opcode, payload) {
  const buf = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  const len = buf.length;
  let header;
  if (len < 126) {
    header = Buffer.allocUnsafe(2);
    header[0] = 0x80 | opcode;
    header[1] = len;
  } else if (len <= 0xffff) {
    header = Buffer.allocUnsafe(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, buf]);
}

function rejectUpgrade(socket, statusLine) {
  try {
    socket.end(`${statusLine}\r\nConnection: close\r\n\r\n`);
  } catch {}
  const t = setTimeout(() => {
    try { socket.destroy(); } catch {}
  }, 1000);
  if (t.unref) t.unref();
}

class InputBridge {
  constructor({ rootDir, manager, lockManager = null }) {
    this.agentPath = path.join(rootDir, 'bin', 'input-agent.exe');
    this.manager = manager;
    this.lockManager = lockManager;
    this.proc = null;
    this.procStartedAt = 0;
    this.restartBackoffMs = 1000;
    this.restartTimer = null;
    this.releaseTimers = new Set();
    this.stopping = false;
    this.enabled = true;
    this.missingWarned = false;
    this.clients = new Map(); // socket -> { screenId, sessionId, isSpecial }
  }

  start() {
    if (this.proc || this.stopping) return;
    if (!fs.existsSync(this.agentPath)) {
      if (!this.missingWarned) {
        this.missingWarned = true;
        console.warn(`[InputBridge] Warning: ${this.agentPath} not found. Run scripts\\build-tools.ps1 to enable remote mouse/keyboard control.`);
      }
      return;
    }
    const proc = spawn(this.agentPath, [], {
      stdio: ['pipe', 'ignore', 'ignore'],
      windowsHide: true,
    });
    this.proc = proc;
    this.procStartedAt = Date.now();
    if (proc.stdin) {
      proc.stdin.on('error', () => {});
    }
    proc.on('error', (err) => {
      if (this.proc === proc) this.proc = null;
      if (!this.missingWarned) {
        this.missingWarned = true;
        console.warn(`[InputBridge] Failed to start input-agent.exe: ${err.message}`);
      }
    });
    proc.on('exit', () => {
      if (this.proc === proc) this.proc = null;
      if (this.stopping) return;
      if (Date.now() - this.procStartedAt > 10000) {
        this.restartBackoffMs = 1000;
      } else {
        this.restartBackoffMs = Math.min(10000, this.restartBackoffMs * 2);
      }
      clearTimeout(this.restartTimer);
      this.restartTimer = setTimeout(() => {
        this.restartTimer = null;
        if (!this.stopping && this.clients.size > 0) this.start();
      }, this.restartBackoffMs);
    });
  }

  sendToAgent(cmdObj) {
    if (!this.enabled) return;
    if (!this.proc) this.start();
    if (!this.proc || !this.proc.stdin || !this.proc.stdin.writable) return;
    // Drop high-frequency pointer moves if stdin queue backs up to prevent input lag/OOM
    if (cmdObj && cmdObj.t === 'move' && this.proc.stdin.writableLength > MAX_AGENT_QUEUE_BYTES) {
      return;
    }
    try {
      this.proc.stdin.write(JSON.stringify(cmdObj) + '\n');
    } catch {}
  }

  _resolveDisplayForScreen(screenId) {
    const screen = typeof this.manager._getScreenConfig === 'function'
      ? this.manager._getScreenConfig(screenId)
      : (screenId === 'mirror'
          ? this.manager.getDuplicateConfig()
          : this.manager.settings.screens.find((s) => s.id === screenId));
    const idx = screen ? Number(screen.displayIndex) || 0 : 0;
    const displays = this.manager.displays || [];
    return displays[idx] || displays[0] || { x: 0, y: 0, width: 1920, height: 1080 };
  }

  _mapNormalizedToPoint(screenId, nx, ny) {
    const screen = typeof this.manager._getScreenConfig === 'function'
      ? this.manager._getScreenConfig(screenId)
      : (screenId === 'mirror'
          ? this.manager.getDuplicateConfig()
          : this.manager.settings.screens.find((s) => s.id === screenId));

    let winRegion = null;
    if (screen && screen.sourceType === 'wgc_window' && screen.winWidth > 0 && screen.winHeight > 0) {
      winRegion = {
        absX: Number(screen.winX) || 0,
        absY: Number(screen.winY) || 0,
        width: Number(screen.winWidth) || 0,
        height: Number(screen.winHeight) || 0,
      };
    } else if (screen && screen.sourceType === 'window' && this.manager.windowBounds) {
      winRegion = this.manager.windowBounds.get(screenId);
    }

    if (winRegion && winRegion.width > 0 && winRegion.height > 0) {
      const w = this.manager.workers.get(screenId);
      const eff = (w && w.effectiveParams) || this.manager.resolveEffectiveParams(screen);
      const outW = Math.max(64, Number(eff.width) || 1920);
      const outH = Math.max(64, Number(eff.height) || 1080);
      const scale = Math.min(outW / winRegion.width, outH / winRegion.height);
      const fracW = (winRegion.width * scale) / outW;
      const fracH = (winRegion.height * scale) / outH;
      const padX = (1 - fracW) / 2;
      const padY = (1 - fracH) / 2;
      const wx = Math.max(0, Math.min(1, (nx - padX) / Math.max(0.001, fracW)));
      const wy = Math.max(0, Math.min(1, (ny - padY) / Math.max(0.001, fracH)));
      const minX = winRegion.absX + 2;
      const maxX = winRegion.absX + Math.max(4, winRegion.width - 3);
      const minY = winRegion.absY + 2;
      const maxY = winRegion.absY + Math.max(4, winRegion.height - 3);
      return {
        x: Math.max(minX, Math.min(maxX, Math.round(winRegion.absX + wx * (winRegion.width - 1)))),
        y: Math.max(minY, Math.min(maxY, Math.round(winRegion.absY + wy * (winRegion.height - 1)))),
      };
    }

    const disp = this._resolveDisplayForScreen(screenId);
    const minX = disp.x + 2;
    const maxX = disp.x + Math.max(4, disp.width - 3);
    const minY = disp.y + 2;
    const maxY = disp.y + Math.max(4, disp.height - 3);
    return {
      x: Math.max(minX, Math.min(maxX, Math.round(disp.x + nx * (disp.width - 1)))),
      y: Math.max(minY, Math.min(maxY, Math.round(disp.y + ny * (disp.height - 1)))),
    };
  }

  _handleCommand(screenId, msg, isSpecial = false) {
    if (!msg || typeof msg.t !== 'string') return;

    if (msg.t === 'reset') {
      this.sendToAgent({ t: 'reset' });
      return;
    }

    if (msg.t === 'text' && typeof msg.text === 'string' && msg.text.length > 0) {
      this.sendToAgent({ t: 'text', text: msg.text.slice(0, 512) });
      return;
    }

    if (msg.t === 'key' && typeof msg.key === 'string' && msg.key.length > 0 && msg.key.length <= 32) {
      // Block Windows Meta key from normal remote TV clients so they cannot push windows across monitors
      if (!isSpecial && (msg.key === 'Meta' || msg.key === 'OS')) return;
      const cmd = {
        t: 'key',
        key: msg.key,
        ctrl: Boolean(msg.ctrl),
        alt: Boolean(msg.alt),
        shift: Boolean(msg.shift),
      };
      if (typeof msg.code === 'string' && msg.code.length > 0 && msg.code.length <= 32) {
        cmd.code = msg.code;
      }
      this.sendToAgent(cmd);
      return;
    }

    if (['move', 'down', 'up', 'click', 'dblclick', 'wheel'].includes(msg.t)) {
      const btn = Number.isFinite(Number(msg.btn)) ? Math.max(0, Math.min(2, Math.trunc(Number(msg.btn)))) : 0;
      const rawDy = Number(msg.dy);
      const dy = Number.isFinite(rawDy) ? Math.max(-2400, Math.min(2400, Math.round(rawDy))) : 0;

      // Unified Multi-Screen Wall mode: direct unrestricted virtual-desktop coordinates across ALL screens
      if (screenId === 'wall' && isSpecial && Number.isFinite(msg.vx) && Number.isFinite(msg.vy)) {
        this.sendToAgent({
          t: msg.t,
          x: Math.max(-32768, Math.min(32768, Math.round(msg.vx))),
          y: Math.max(-32768, Math.min(32768, Math.round(msg.vy))),
          btn,
          dy,
        });
        return;
      }

      // Single-screen or window mode: strictly clamped INSIDE that screen/window's bounds (2px inner margin)
      const rawNx = Number(msg.nx);
      const rawNy = Number(msg.ny);
      if (!Number.isFinite(rawNx) || !Number.isFinite(rawNy)) return;
      const nx = Math.max(0, Math.min(1, rawNx));
      const ny = Math.max(0, Math.min(1, rawNy));
      const { x, y } = this._mapNormalizedToPoint(screenId, nx, ny);
      this.sendToAgent({ t: msg.t, x, y, btn, dy });
    }
  }

  disconnectScreen(screenId) {
    for (const [sock, info] of this.clients.entries()) {
      if (info.screenId === screenId) {
        try { sock.destroy(); } catch {}
        this.clients.delete(sock);
      }
    }
  }

  hasActiveSession(screenId, sessionId) {
    for (const info of this.clients.values()) {
      if (info.screenId === screenId && info.sessionId === sessionId) return true;
    }
    return false;
  }

  handleUpgrade(req, socket, screenId, sessionId = null, isSpecial = false, head = null) {
    if (screenId === 'wall' && !isSpecial) {
      rejectUpgrade(socket, 'HTTP/1.1 403 Forbidden');
      return;
    }
    if (screenId === 'mirror') {
      const dupCfg = this.manager.getDuplicateConfig();
      if (!isSpecial && !dupCfg.allowControl) {
        rejectUpgrade(socket, 'HTTP/1.1 403 Forbidden');
        return;
      }
    } else if (/^win_[0-9a-f]+$/i.test(screenId)) {
      const winCfg = typeof this.manager._getScreenConfig === 'function' ? this.manager._getScreenConfig(screenId) : null;
      if (!isSpecial && (!winCfg || !winCfg.allowControl)) {
        rejectUpgrade(socket, 'HTTP/1.1 403 Forbidden');
        return;
      }
    } else if (!isSpecial && screenId !== 'wall' && this.lockManager && !this.lockManager.isOwner(screenId, sessionId)) {
      rejectUpgrade(socket, 'HTTP/1.1 403 Forbidden');
      return;
    }

    const key = req.headers['sec-websocket-key'];
    if (!key) {
      socket.destroy();
      return;
    }
    const accept = crypto
      .createHash('sha1')
      .update(key + WS_GUID)
      .digest('base64');

    socket.setNoDelay(true);
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
    );

    if (!this.proc) this.start();
    this.clients.set(socket, { screenId, sessionId, isSpecial });

    let buffer = head && head.length ? Buffer.from(head) : Buffer.alloc(0);
    let lastHeartbeatAt = 0;

    const killWsOversized = () => {
      buffer = Buffer.alloc(0);
      try {
        if (!socket.destroyed && socket.writable) {
          socket.write(encodeWsFrame(0x8, Buffer.from([0x03, 0xf1]))); // 1009 Too Big
        }
      } catch {}
      try { socket.destroy(); } catch {}
    };

    const processBuffer = () => {
      if (buffer.length > MAX_WS_BUFFER_BYTES) {
        killWsOversized();
        return;
      }

      while (buffer.length >= 2) {
        const b0 = buffer[0];
        const b1 = buffer[1];
        const opcode = b0 & 0x0f;
        const masked = (b1 & 0x80) !== 0;
        let payloadLen = b1 & 0x7f;
        let offset = 2;

        if (payloadLen === 126) {
          if (buffer.length < 4) return;
          payloadLen = buffer.readUInt16BE(2);
          offset = 4;
        } else if (payloadLen === 127) {
          if (buffer.length < 10) return;
          const bigLen = buffer.readBigUInt64BE(2);
          if (bigLen > BigInt(MAX_WS_PAYLOAD_BYTES)) {
            killWsOversized();
            return;
          }
          payloadLen = Number(bigLen);
          offset = 10;
        }

        if (payloadLen > MAX_WS_PAYLOAD_BYTES) {
          killWsOversized();
          return;
        }

        const maskSize = masked ? 4 : 0;
        const totalLen = offset + maskSize + payloadLen;
        if (buffer.length < totalLen) return;

        let payload = buffer.subarray(offset + maskSize, totalLen);
        if (masked) {
          const maskKey = buffer.subarray(offset, offset + 4);
          const unmasked = Buffer.allocUnsafe(payloadLen);
          for (let i = 0; i < payloadLen; i++) {
            unmasked[i] = payload[i] ^ maskKey[i & 3];
          }
          payload = unmasked;
        }
        buffer = buffer.subarray(totalLen);

        if (opcode === 0x8) {
          try { if (socket.writable) socket.write(encodeWsFrame(0x8, Buffer.alloc(0))); } catch {}
          socket.end();
          return;
        } else if (opcode === 0x9) {
          if (!socket.destroyed && socket.writable) {
            socket.write(encodeWsFrame(0xA, payload.subarray(0, 125)));
          }
        } else if (opcode === 0x1) {
          if (!isSpecial && screenId !== 'wall' && screenId !== 'mirror' && this.lockManager && !this.lockManager.isOwner(screenId, sessionId)) {
            try { socket.destroy(); } catch {}
            return;
          }
          try {
            const msg = JSON.parse(payload.toString('utf8'));
            this._handleCommand(screenId, msg, isSpecial);
          } catch {}
        }
      }
    };

    if (buffer.length > 0) processBuffer();

    socket.on('data', (chunk) => {
      if (buffer.length + chunk.length > MAX_WS_BUFFER_BYTES) {
        killWsOversized();
        return;
      }
      if (!isSpecial && screenId !== 'wall' && screenId !== 'mirror' && this.lockManager && sessionId) {
        const now = Date.now();
        if (now - lastHeartbeatAt >= HEARTBEAT_THROTTLE_MS) {
          lastHeartbeatAt = now;
          this.lockManager.heartbeat(screenId, sessionId);
        }
      }
      buffer = buffer.length ? Buffer.concat([buffer, chunk]) : chunk;
      processBuffer();
    });

    const cleanup = () => {
      if (!this.clients.has(socket)) return;
      this.clients.delete(socket);
      // Release any mouse button that may have been held when the client disconnected mid-drag.
      // Do NOT prematurely release the 30s SessionLockManager lock on transient WS drops (R3-04):
      // lock lifecycle is managed by /api/locks/:id/heartbeat TTL and /api/locks/release beacon.
      this.sendToAgent({ t: 'reset' });
    };
    socket.on('close', cleanup);
    socket.on('error', cleanup);
  }

  stop() {
    this.stopping = true;
    clearTimeout(this.restartTimer);
    this.restartTimer = null;
    for (const t of this.releaseTimers) clearTimeout(t);
    this.releaseTimers.clear();
    for (const s of this.clients.keys()) {
      try { s.destroy(); } catch {}
    }
    this.clients.clear();
    if (this.proc) {
      try { this.proc.kill('SIGKILL'); } catch {}
      this.proc = null;
    }
  }
}

module.exports = InputBridge;
