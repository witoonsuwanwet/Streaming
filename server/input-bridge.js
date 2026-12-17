'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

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

class InputBridge {
  constructor({ rootDir, manager, lockManager = null }) {
    this.agentPath = path.join(rootDir, 'bin', 'input-agent.exe');
    this.manager = manager;
    this.lockManager = lockManager;
    this.proc = null;
    this.stopping = false;
    this.enabled = true;
    this.missingWarned = false;
    this.clients = new Map(); // socket -> { screenId, sessionId }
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
    proc.on('error', (err) => {
      if (this.proc === proc) this.proc = null;
      if (!this.missingWarned) {
        this.missingWarned = true;
        console.warn(`[InputBridge] Failed to start input-agent.exe: ${err.message}`);
      }
    });
    proc.on('exit', () => {
      if (this.proc === proc) this.proc = null;
      if (!this.stopping) {
        setTimeout(() => this.start(), 1000);
      }
    });
  }

  sendToAgent(cmdObj) {
    if (!this.enabled) return;
    if (!this.proc) this.start();
    if (!this.proc || !this.proc.stdin || !this.proc.stdin.writable) return;
    try {
      this.proc.stdin.write(JSON.stringify(cmdObj) + '\n');
    } catch {}
  }

  _resolveDisplayForScreen(screenId) {
    const screen = screenId === 'mirror'
      ? this.manager.getDuplicateConfig()
      : this.manager.settings.screens.find((s) => s.id === screenId);
    const idx = screen ? Number(screen.displayIndex) || 0 : 0;
    const displays = this.manager.displays || [];
    return displays[idx] || displays[0] || { x: 0, y: 0, width: 1920, height: 1080 };
  }

  _mapNormalizedToPoint(screenId, nx, ny) {
    const screen = screenId === 'mirror'
      ? this.manager.getDuplicateConfig()
      : this.manager.settings.screens.find((s) => s.id === screenId);

    if (screen && screen.sourceType === 'window' && this.manager.windowBounds) {
      const winRegion = this.manager.windowBounds.get(screenId);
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

    if (msg.t === 'text' && typeof msg.text === 'string' && msg.text.length > 0) {
      this.sendToAgent({ t: 'text', text: msg.text.slice(0, 512) });
      return;
    }

    if (msg.t === 'key' && typeof msg.key === 'string') {
      // Block Windows Meta key from normal remote TV clients so they cannot push windows across monitors
      if (!isSpecial && (msg.key === 'Meta' || msg.key === 'OS')) return;
      this.sendToAgent({
        t: 'key',
        key: msg.key,
        ctrl: Boolean(msg.ctrl),
        alt: Boolean(msg.alt),
        shift: Boolean(msg.shift),
      });
      return;
    }

    if (['move', 'down', 'up', 'click', 'dblclick', 'wheel'].includes(msg.t)) {
      // Unified Multi-Screen Wall mode: direct unrestricted virtual-desktop coordinates across ALL screens
      // so users can smoothly drag programs from Display 0 -> TV 1 -> TV 2 -> TV 3 in a single browser window!
      if (screenId === 'wall' && typeof msg.vx === 'number' && typeof msg.vy === 'number') {
        this.sendToAgent({
          t: msg.t,
          x: Math.round(msg.vx),
          y: Math.round(msg.vy),
          btn: Number(msg.btn) || 0,
          dy: Number(msg.dy) || 0,
        });
        return;
      }

      // Single-screen or window mode: strictly clamped INSIDE that screen/window's bounds (2px inner margin)
      const nx = Math.max(0, Math.min(1, Number(msg.nx) || 0));
      const ny = Math.max(0, Math.min(1, Number(msg.ny) || 0));
      const { x, y } = this._mapNormalizedToPoint(screenId, nx, ny);
      this.sendToAgent({
        t: msg.t,
        x,
        y,
        btn: Number(msg.btn) || 0,
        dy: Number(msg.dy) || 0,
      });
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

  handleUpgrade(req, socket, screenId, sessionId = null, isSpecial = false) {
    if (screenId === 'mirror') {
      const dupCfg = this.manager.getDuplicateConfig();
      if (!isSpecial && !dupCfg.allowControl) {
        socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
      }
    } else if (!isSpecial && screenId !== 'wall' && this.lockManager && !this.lockManager.isOwner(screenId, sessionId)) {
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      socket.destroy();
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

    let buffer = Buffer.alloc(0);

    socket.on('data', (chunk) => {
      if (!isSpecial && screenId !== 'wall' && screenId !== 'mirror' && this.lockManager && sessionId) {
        this.lockManager.heartbeat(screenId, sessionId);
      }
      buffer = buffer.length ? Buffer.concat([buffer, chunk]) : chunk;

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
          payloadLen = Number(buffer.readBigUInt64BE(2));
          offset = 10;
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
          socket.end();
          return;
        } else if (opcode === 0x9) {
          socket.write(encodeWsFrame(0xA, payload));
        } else if (opcode === 0x1) {
          if (!isSpecial && screenId !== 'wall' && screenId !== 'mirror' && this.lockManager && !this.lockManager.isOwner(screenId, sessionId)) {
            socket.end();
            return;
          }
          try {
            const msg = JSON.parse(payload.toString('utf8'));
            this._handleCommand(screenId, msg, isSpecial);
          } catch {}
        }
      }
    });

    const cleanup = () => {
      if (!this.clients.has(socket)) return;
      this.clients.delete(socket);
      if (!isSpecial && screenId !== 'wall' && this.lockManager && sessionId) {
        setTimeout(() => {
          if (!this.hasActiveSession(screenId, sessionId)) {
            this.lockManager.releaseBySession(sessionId, screenId);
          }
        }, 2000);
      }
    };
    socket.on('close', cleanup);
    socket.on('error', cleanup);
  }

  stop() {
    this.stopping = true;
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
