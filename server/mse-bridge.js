'use strict';

const crypto = require('crypto');
const { spawn } = require('child_process');

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_WS_CTRL_BYTES = 16 * 1024;
const MAX_MP4_BOX_BYTES = 16 * 1024 * 1024;
// Dynamic backpressure baselines (Phase 3): always larger than a single 1080p IDR so keyframes never cause a drop-spiral
const MIN_LAN_BACKPRESSURE_BYTES = 256 * 1024;
const MIN_EXT_BACKPRESSURE_BYTES = 384 * 1024;
const MAX_DYNAMIC_BACKPRESSURE_BYTES = 2 * 1024 * 1024;
// External Tunnel coalescing reduces 60-100 micro WS frames/sec -> ~16-20 bursts/sec (4x less TLS/Cloudflare/appendBuffer overhead)
const EXT_BATCH_WINDOW_MS = 55;
const EXT_BATCH_MAX_BYTES = 32 * 1024;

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

function sendWsText(socket, text) {
  if (socket.destroyed || !socket.writable) return false;
  try {
    socket.write(encodeWsFrame(0x1, Buffer.from(text, 'utf8')));
    return true;
  } catch {
    return false;
  }
}

function sendWsPreEncoded(socket, frame, { allowDrop = true, maxBackpressureBytes = MIN_LAN_BACKPRESSURE_BYTES } = {}) {
  if (socket.destroyed || !socket.writable) return false;
  if (allowDrop && socket.writableLength > maxBackpressureBytes) return false;
  try {
    socket.write(frame);
    return true;
  } catch {
    return false;
  }
}

/**
 * Checks whether an ISO-BMFF `moof` box contains a video sync sample (IDR keyframe).
 * Inspects `traf` -> `tfhd` default_sample_flags and `trun` first_sample_flags / sample_flags.
 * Bit 16 (0x00010000) is `sample_is_non_sync_sample` (0 = sync/keyframe, 1 = non-sync).
 */
function inspectMoof(moofBuf) {
  let pos = 8;
  while (pos + 8 <= moofBuf.length) {
    const size = moofBuf.readUInt32BE(pos);
    if (size < 8 || pos + size > moofBuf.length) break;
    const type = moofBuf.toString('ascii', pos + 4, pos + 8);
    if (type === 'traf') {
      let tPos = pos + 8;
      const tEnd = pos + size;
      let trackId = 0;
      let defaultFlags = null;
      let firstSampleFlags = null;
      while (tPos + 8 <= tEnd) {
        const cSize = moofBuf.readUInt32BE(tPos);
        if (cSize < 8 || tPos + cSize > tEnd) break;
        const cType = moofBuf.toString('ascii', tPos + 4, tPos + 8);
        if (cType === 'tfhd' && cSize >= 16) {
          const flags = ((moofBuf[tPos + 9] << 16) | (moofBuf[tPos + 10] << 8) | moofBuf[tPos + 11]) >>> 0;
          trackId = moofBuf.readUInt32BE(tPos + 12);
          let off = tPos + 16;
          if (flags & 0x000001) off += 8;
          if (flags & 0x000002) off += 4;
          if (flags & 0x000008) off += 4;
          if (flags & 0x000010) off += 4;
          if ((flags & 0x000020) && off + 4 <= tPos + cSize) {
            defaultFlags = moofBuf.readUInt32BE(off);
          }
        } else if (cType === 'trun' && cSize >= 16) {
          const flags = ((moofBuf[tPos + 9] << 16) | (moofBuf[tPos + 10] << 8) | moofBuf[tPos + 11]) >>> 0;
          const sampleCount = moofBuf.readUInt32BE(tPos + 12);
          let off = tPos + 16;
          if (flags & 0x000001) off += 4;
          if ((flags & 0x000004) && off + 4 <= tPos + cSize) {
            firstSampleFlags = moofBuf.readUInt32BE(off);
            off += 4;
          } else if (sampleCount > 0 && (flags & 0x000400)) {
            if (flags & 0x000100) off += 4;
            if (flags & 0x000200) off += 4;
            if (off + 4 <= tPos + cSize) {
              firstSampleFlags = moofBuf.readUInt32BE(off);
            }
          }
        }
        tPos += cSize;
      }
      // Track 1 is always video (0:v:0 mapped first in FFmpeg)
      if (trackId === 1) {
        const effectiveFlags = firstSampleFlags !== null ? firstSampleFlags : defaultFlags;
        const isKeyframe = effectiveFlags !== null ? (effectiveFlags & 0x00010000) === 0 : true;
        return { isVideo: true, isKeyframe };
      }
    }
    pos += size;
  }
  return { isVideo: false, isKeyframe: false };
}

function isMoofKeyframe(moofBuf) {
  return inspectMoof(moofBuf).isKeyframe;
}

/**
 * Extracts exact RFC6381 codec string (e.g. avc1.42e029 or avc1.42e029, mp4a.40.2) from an MP4 moov buffer.
 */
function extractAvcCodec(moovBuf) {
  let videoCodec = 'avc1.42e029';
  const hvcIdx = moovBuf.indexOf(Buffer.from('hvcC', 'ascii'));
  if (hvcIdx !== -1 && hvcIdx + 17 < moovBuf.length) {
    const profileSpace = (moovBuf[hvcIdx + 5] >> 6) & 0x03;
    const tierFlag = (moovBuf[hvcIdx + 5] >> 5) & 0x01;
    const profileIdc = moovBuf[hvcIdx + 5] & 0x1f;
    const levelIdc = moovBuf[hvcIdx + 16];
    const spaceStr = ['', 'A', 'B', 'C'][profileSpace] || '';
    const tierStr = tierFlag ? 'H' : 'L';
    videoCodec = `hvc1.${spaceStr}${profileIdc}.6.${tierStr}${levelIdc}.90`;
  } else {
    const idx = moovBuf.indexOf(Buffer.from('avcC', 'ascii'));
    if (idx !== -1 && idx + 8 < moovBuf.length) {
      const profile = moovBuf[idx + 5];
      const compat = moovBuf[idx + 6];
      const level = moovBuf[idx + 7];
      const hex = (n) => n.toString(16).padStart(2, '0');
      videoCodec = `avc1.${hex(profile)}${hex(compat)}${hex(level)}`;
    }
  }
  const hasAudio = moovBuf.indexOf(Buffer.from('mp4a', 'ascii')) !== -1;
  return hasAudio ? `${videoCodec}, mp4a.40.2` : videoCodec;
}

/**
 * Manages on-demand zero-reencode (-c:v copy) fMP4 remuxing from Pion WebRTC Engine -> WebSocket MSE clients.
 * Phase 3: Supports dual-cadence LAN (0ms) vs External Tunnel (55ms coalesced) delivery, dynamic IDR-safe backpressure,
 * closed-loop client telemetry ABR feedback, external client cap, and automatic video-only -> audio+video upgrade.
 */
class MseBridge {
  constructor({
    ffmpegPath,
    webrtcHttpPort,
    isAudioEnabled = null,
    getVideoCodec = null,
    hasLiveAudio = null,
    onExternalViewerChange = null,
    onMseFeedback = null,
    maxExternalClients = 6,
  }) {
    this.ffmpegPath = ffmpegPath;
    this.webrtcHttpPort = webrtcHttpPort;
    this.isAudioEnabled = isAudioEnabled;
    this.getVideoCodec = getVideoCodec;
    this.hasLiveAudio = hasLiveAudio;
    this.onExternalViewerChange = onExternalViewerChange;
    this.onMseFeedback = onMseFeedback;
    this.maxExternalClients = Math.max(1, Number(maxExternalClients) || 6);
    this.channels = new Map(); // streamId -> channel state
  }

  setMaxExternalClients(max) {
    const n = Number(max);
    if (Number.isFinite(n) && n >= 1) {
      this.maxExternalClients = Math.min(50, Math.round(n));
    }
  }

  getTotalExternalViewers() {
    let total = 0;
    for (const ch of this.channels.values()) {
      for (const c of ch.clients) {
        if (c.isExternal) total++;
      }
    }
    return total;
  }

  getExternalViewerCount(streamId) {
    const ch = this.channels.get(streamId);
    if (!ch) return 0;
    let n = 0;
    for (const c of ch.clients) {
      if (c.isExternal) n++;
    }
    return n;
  }

  allExternalSupportHevc(streamId) {
    const ch = this.channels.get(streamId);
    if (!ch) return true;
    for (const c of ch.clients) {
      if (c.isExternal && !c.supportsHevc) return false;
    }
    return true;
  }

  _emitExternalChange(streamId, channel) {
    if (typeof this.onExternalViewerChange !== 'function') return;
    let extCount = 0;
    let allHevc = true;
    if (channel && !channel.stopped) {
      for (const c of channel.clients) {
        if (c.isExternal) {
          extCount++;
          if (!c.supportsHevc) allHevc = false;
        }
      }
    }
    try {
      this.onExternalViewerChange(streamId, { extCount, allHevc });
    } catch {}
  }

  _emitMseFeedback(streamId, channel, force = false) {
    if (typeof this.onMseFeedback !== 'function' || !channel || channel.stopped) return;
    const now = Date.now();
    if (!force && now - channel.lastFeedbackAt < 2500) return;

    let extClients = 0;
    let maxBufferedMs = 0;
    let totalStalls = 0;
    let totalDrops = 0;
    for (const c of channel.clients) {
      if (!c.isExternal) continue;
      extClients++;
      if (c.bufferedMs > maxBufferedMs) maxBufferedMs = c.bufferedMs;
      totalStalls += c.stalls;
      totalDrops += c.drops;
      c.stalls = 0;
      c.drops = 0;
    }
    if (extClients === 0) return;
    channel.lastFeedbackAt = now;
    try {
      this.onMseFeedback(streamId, {
        extClients,
        maxBufferedMs,
        stalls: totalStalls,
        serverDrops: totalDrops,
      });
    } catch {}
  }

  handleUpgrade(req, socket, streamId, head = null, opts = {}) {
    const isExternal = Boolean(opts && opts.isExternal);
    const supportsHevc = !(opts && opts.supportsHevc === false);

    if (isExternal && this.getTotalExternalViewers() >= this.maxExternalClients) {
      try {
        socket.end(
          'HTTP/1.1 503 Service Unavailable\r\n' +
            'Content-Type: text/plain; charset=utf-8\r\n' +
            'Connection: close\r\n\r\n' +
            'External viewer limit reached'
        );
      } catch {
        try { socket.destroy(); } catch {}
      }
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

    let channel = this.channels.get(streamId);
    if (!channel || channel.stopped) {
      channel = {
        clients: new Set(),
        proc: null,
        stopped: false,
        withAudio: false,
        initSegment: null,
        initFrame: null,
        codec: null,
        codecFrame: null,
        pendingInit: [],
        pendingMoof: null,
        pendingMoofKeyframe: false,
        pendingMoofVideo: false,
        lastKeyframeBytes: 96 * 1024,
        // LAN accumulator: immediate 0ms video frame flush
        lanChunks: [],
        lanBytes: 0,
        lanHasKeyframe: false,
        lanTimer: null,
        // External Tunnel accumulator: 55ms / 32KB coalesced bursts (immediate on IDR)
        extChunks: [],
        extBytes: 0,
        extHasKeyframe: false,
        extTimer: null,
        buffer: Buffer.alloc(0),
        restartTimer: null,
        audioUpgradeTimer: null,
        audioUpgradeChecks: 0,
        lastFeedbackAt: 0,
        lastError: '',
      };
      this.channels.set(streamId, channel);
    }

    const client = {
      socket,
      isExternal,
      supportsHevc,
      sentInit: false,
      awaitingKeyframe: true,
      drops: 0,
      bufferedMs: 0,
      stalls: 0,
      lastTelemetryAt: 0,
    };
    channel.clients.add(client);
    if (isExternal) {
      this._emitExternalChange(streamId, channel);
    }

    // If init segment is already ready, send immediately (client waits for next keyframe before appending media)
    if (channel.initFrame && channel.codecFrame) {
      if (sendWsPreEncoded(socket, channel.codecFrame, { allowDrop: false }) &&
          sendWsPreEncoded(socket, channel.initFrame, { allowDrop: false })) {
        client.sentInit = true;
      }
    }

    // Proper bounded RFC 6455 incoming WS frame handler (Ping / Close / Telemetry JSON)
    const maxWsBufBytes = MAX_WS_CTRL_BYTES * 2;
    let wsBuf = head && head.length ? Buffer.from(head) : Buffer.alloc(0);
    const killWsOversized = () => {
      wsBuf = Buffer.alloc(0);
      try {
        if (!socket.destroyed && socket.writable) {
          socket.write(encodeWsFrame(0x8, Buffer.from([0x03, 0xf1]))); // 1009 Too Big
        }
      } catch {}
      try { socket.destroy(); } catch {}
    };
    const processWs = () => {
      if (wsBuf.length > maxWsBufBytes) {
        killWsOversized();
        return;
      }
      while (wsBuf.length >= 2) {
        const opcode = wsBuf[0] & 0x0f;
        const masked = (wsBuf[1] & 0x80) !== 0;
        let payloadLen = wsBuf[1] & 0x7f;
        let offset = 2;
        if (payloadLen === 126) {
          if (wsBuf.length < 4) return;
          payloadLen = wsBuf.readUInt16BE(2);
          offset = 4;
        } else if (payloadLen === 127) {
          if (wsBuf.length < 10) return;
          const big = wsBuf.readBigUInt64BE(2);
          if (big > BigInt(MAX_WS_CTRL_BYTES)) {
            killWsOversized();
            return;
          }
          payloadLen = Number(big);
          offset = 10;
        }
        if (payloadLen > MAX_WS_CTRL_BYTES) {
          killWsOversized();
          return;
        }
        const maskSize = masked ? 4 : 0;
        const total = offset + maskSize + payloadLen;
        if (wsBuf.length < total) return;

        let payload = wsBuf.subarray(offset + maskSize, total);
        if (masked) {
          const mk = wsBuf.subarray(offset, offset + 4);
          const unmasked = Buffer.allocUnsafe(payloadLen);
          for (let i = 0; i < payloadLen; i++) unmasked[i] = payload[i] ^ mk[i & 3];
          payload = unmasked;
        }
        wsBuf = wsBuf.subarray(total);

        if (opcode === 0x8) {
          try { if (socket.writable) socket.write(encodeWsFrame(0x8, Buffer.alloc(0))); } catch {}
          socket.end();
          return;
        } else if (opcode === 0x9) {
          if (!socket.destroyed && socket.writable) {
            try { socket.write(encodeWsFrame(0xA, payload.subarray(0, 125))); } catch {}
          }
        } else if (opcode === 0x1 && payload.length > 0) {
          // Closed-loop MSE client telemetry ({ type: 'telemetry', bufferedMs, stalls, rxKbps })
          try {
            const msg = JSON.parse(payload.toString('utf8'));
            if (msg && msg.type === 'telemetry') {
              const bMs = Number(msg.bufferedMs);
              const st = Number(msg.stalls);
              if (Number.isFinite(bMs) && bMs >= 0 && bMs <= 60000) client.bufferedMs = bMs;
              if (Number.isFinite(st) && st > 0) client.stalls += Math.min(20, Math.round(st));
              client.lastTelemetryAt = Date.now();
              if (client.isExternal) {
                this._emitMseFeedback(streamId, channel, false);
              }
            }
          } catch {}
        }
      }
    };
    if (wsBuf.length > 0) processWs();
    socket.on('data', (chunk) => {
      if (wsBuf.length + chunk.length > maxWsBufBytes) {
        killWsOversized();
        return;
      }
      wsBuf = wsBuf.length ? Buffer.concat([wsBuf, chunk]) : chunk;
      processWs();
    });

    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      channel.clients.delete(client);
      if (isExternal) {
        this._emitExternalChange(streamId, channel);
      }
      if (channel.clients.size === 0) {
        this._stopChannel(streamId, channel);
      }
    };

    socket.on('close', cleanup);
    socket.on('error', cleanup);

    if (!channel.proc && !channel.stopped) {
      const wantAudio = typeof this.isAudioEnabled === 'function' ? Boolean(this.isAudioEnabled()) : true;
      this._startRemuxer(streamId, channel, wantAudio);
    }
  }

  restartChannel(streamId) {
    const channel = this.channels.get(streamId);
    if (!channel || channel.stopped || channel.clients.size === 0) return;
    clearTimeout(channel.restartTimer);
    channel.restartTimer = null;
    clearTimeout(channel.audioUpgradeTimer);
    channel.audioUpgradeTimer = null;
    if (channel.proc) {
      try { channel.proc.kill('SIGKILL'); } catch {}
      channel.proc = null;
    }
    const wantAudio = typeof this.isAudioEnabled === 'function' ? Boolean(this.isAudioEnabled()) : true;
    this._startRemuxer(streamId, channel, wantAudio);
  }

  _scheduleAudioUpgradeCheck(streamId, channel) {
    clearTimeout(channel.audioUpgradeTimer);
    channel.audioUpgradeTimer = null;
    if (channel.stopped || channel.withAudio || channel.clients.size === 0) return;
    if (typeof this.hasLiveAudio !== 'function') return;
    const audioAllowed = typeof this.isAudioEnabled === 'function' ? Boolean(this.isAudioEnabled()) : true;
    if (!audioAllowed || channel.audioUpgradeChecks >= 12) return;

    channel.audioUpgradeTimer = setTimeout(async () => {
      channel.audioUpgradeTimer = null;
      if (channel.stopped || channel.withAudio || channel.clients.size === 0 || this.channels.get(streamId) !== channel) {
        return;
      }
      const stillAllowed = typeof this.isAudioEnabled === 'function' ? Boolean(this.isAudioEnabled()) : true;
      if (!stillAllowed) return;
      channel.audioUpgradeChecks++;
      let live = false;
      try {
        live = Boolean(await this.hasLiveAudio(streamId));
      } catch {}
      if (live && !channel.stopped && !channel.withAudio && channel.clients.size > 0 && this.channels.get(streamId) === channel) {
        // Audio is now live on webrtc-engine: hot-upgrade remuxer cleanly to audio+video (fixes T-03!)
        if (channel.proc) {
          try { channel.proc.kill('SIGKILL'); } catch {}
          channel.proc = null;
        }
        this._startRemuxer(streamId, channel, true);
      } else {
        this._scheduleAudioUpgradeCheck(streamId, channel);
      }
    }, 5000);
  }

  _startRemuxer(streamId, channel, withAudio = true) {
    if (channel.stopped || channel.clients.size === 0) return;
    if (this.channels.get(streamId) !== channel) return;
    const tapUrl = `http://127.0.0.1:${this.webrtcHttpPort}/tap/${streamId}`;
    const audioTapUrl = `http://127.0.0.1:${this.webrtcHttpPort}/tap-audio/${streamId}`;

    channel.withAudio = Boolean(withAudio);
    channel.initSegment = null;
    channel.initFrame = null;
    channel.codec = null;
    channel.codecFrame = null;
    channel.pendingInit = [];
    channel.pendingMoof = null;
    channel.pendingMoofKeyframe = false;
    channel.pendingMoofVideo = false;
    channel.lanChunks = [];
    channel.lanBytes = 0;
    channel.lanHasKeyframe = false;
    clearTimeout(channel.lanTimer);
    channel.lanTimer = null;
    channel.extChunks = [];
    channel.extBytes = 0;
    channel.extHasKeyframe = false;
    clearTimeout(channel.extTimer);
    channel.extTimer = null;
    clearTimeout(channel.audioUpgradeTimer);
    channel.audioUpgradeTimer = null;
    channel.buffer = Buffer.alloc(0);
    for (const c of channel.clients) {
      c.sentInit = false;
      c.awaitingKeyframe = true;
    }
    const startedAt = Date.now();

    const inCodec = typeof this.getVideoCodec === 'function' ? this.getVideoCodec(streamId) : 'h264';
    const inVideoFmt = (inCodec === 'hevc' || inCodec === 'h265') ? 'hevc' : 'h264';
    const args = withAudio
      ? [
          '-hide_banner',
          '-loglevel', 'error',
          '-avioflags', 'direct',
          '-probesize', '4096',
          '-analyzeduration', '10000',
          '-use_wallclock_as_timestamps', '1',
          '-fflags', '+genpts+nobuffer+flush_packets+discardcorrupt',
          '-flags', 'low_delay',
          '-f', inVideoFmt,
          '-i', tapUrl,
          '-probesize', '4096',
          '-analyzeduration', '10000',
          '-use_wallclock_as_timestamps', '1',
          '-fflags', '+nobuffer+flush_packets+discardcorrupt',
          '-flags', 'low_delay',
          '-f', 'ogg',
          '-i', audioTapUrl,
          '-map', '0:v:0',
          '-map', '1:a:0',
          '-c:v', 'copy',
          '-c:a', 'aac',
          '-profile:a', 'aac_low',
          '-b:a', '64k',
          '-ar', '48000',
          '-ac', '2',
          '-avoid_negative_ts', 'make_zero',
          '-max_interleave_delta', '0',
          '-max_delay', '0',
          '-muxdelay', '0',
          '-muxpreload', '0',
          '-flush_packets', '1',
          '-f', 'mp4',
          '-movflags', 'empty_moov+default_base_moof+frag_every_frame+omit_tfhd_offset',
          'pipe:1',
        ]
      : [
          '-hide_banner',
          '-loglevel', 'error',
          '-avioflags', 'direct',
          '-probesize', '4096',
          '-analyzeduration', '10000',
          '-fflags', '+nobuffer+flush_packets+discardcorrupt',
          '-flags', 'low_delay',
          '-f', inVideoFmt,
          '-i', tapUrl,
          '-c:v', 'copy',
          '-an',
          '-max_delay', '0',
          '-muxdelay', '0',
          '-muxpreload', '0',
          '-flush_packets', '1',
          '-f', 'mp4',
          '-movflags', 'empty_moov+default_base_moof+frag_every_frame+omit_tfhd_offset',
          'pipe:1',
        ];

    const cleanEnv = { ...process.env };
    delete cleanEnv.HTTP_PROXY;
    delete cleanEnv.http_proxy;
    delete cleanEnv.HTTPS_PROXY;
    delete cleanEnv.https_proxy;
    cleanEnv.NO_PROXY = '127.0.0.1,localhost';

    const proc = spawn(this.ffmpegPath, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      env: cleanEnv,
    });
    channel.proc = proc;

    if (!withAudio) {
      this._scheduleAudioUpgradeCheck(streamId, channel);
    }

    const scheduleRestart = () => {
      if (channel.stopped || channel.clients.size === 0 || this.channels.get(streamId) !== channel) return;
      // Respect isAudioEnabled(); if audio+video mux failed before initSegment (e.g. cold audio startup),
      // temporarily fall back to video-only and let audioUpgradeTimer hot-upgrade once audio is live (R3-01 + T-03)!
      const audioAllowed = typeof this.isAudioEnabled === 'function' ? Boolean(this.isAudioEnabled()) : true;
      const nextWithAudio = audioAllowed && withAudio && (Boolean(channel.initSegment) || Date.now() - startedAt >= 5000);
      if (!nextWithAudio && audioAllowed) {
        channel.audioUpgradeChecks = 0;
      }
      clearTimeout(channel.restartTimer);
      channel.restartTimer = setTimeout(() => {
        channel.restartTimer = null;
        if (!channel.stopped && channel.clients.size > 0 && !channel.proc && this.channels.get(streamId) === channel) {
          this._startRemuxer(streamId, channel, nextWithAudio);
        }
      }, nextWithAudio ? 900 : 250);
    };

    proc.on('error', (err) => {
      channel.lastError = err ? err.message : 'ffmpeg spawn error';
      if (channel.proc === proc) channel.proc = null;
      scheduleRestart();
    });

    proc.stdout.on('data', (chunk) => {
      if (channel.stopped || channel.proc !== proc) return;
      this._onMp4Data(streamId, channel, chunk);
    });

    proc.stderr.on('data', (c) => {
      channel.lastError = (channel.lastError + c.toString('utf8')).slice(-600);
    });

    proc.on('exit', () => {
      if (channel.proc === proc) {
        channel.proc = null;
      }
      scheduleRestart();
    });
  }

  _onMp4Data(streamId, channel, chunk) {
    channel.buffer = channel.buffer.length ? Buffer.concat([channel.buffer, chunk]) : chunk;

    while (channel.buffer.length >= 8) {
      let boxSize = channel.buffer.readUInt32BE(0);
      let headerLen = 8;
      if (boxSize === 1) {
        if (channel.buffer.length < 16) return;
        const bigSize = channel.buffer.readBigUInt64BE(8);
        if (bigSize < 16n || bigSize > BigInt(MAX_MP4_BOX_BYTES)) {
          channel.buffer = Buffer.alloc(0);
          if (channel.proc) { try { channel.proc.kill('SIGKILL'); } catch {} }
          return;
        }
        boxSize = Number(bigSize);
        headerLen = 16;
      } else if (boxSize < 8 || boxSize > MAX_MP4_BOX_BYTES) {
        // Corrupt stream sync: kill remuxer so it restarts cleanly at a fresh ftyp/moov boundary
        channel.buffer = Buffer.alloc(0);
        if (channel.proc) { try { channel.proc.kill('SIGKILL'); } catch {} }
        return;
      }
      if (channel.buffer.length < boxSize) {
        return;
      }

      const boxType = channel.buffer.toString('ascii', 4, 8);
      const box = channel.buffer.subarray(0, boxSize);
      channel.buffer = channel.buffer.subarray(boxSize);

      if (boxType === 'ftyp') {
        channel.pendingInit = [Buffer.from(box)];
      } else if (boxType === 'moov') {
        if (channel.pendingInit.length === 0) continue; // ignore orphan moov without ftyp
        channel.pendingInit.push(Buffer.from(box));
        channel.initSegment = Buffer.concat(channel.pendingInit);
        channel.codec = extractAvcCodec(box);
        channel.codecFrame = encodeWsFrame(0x1, Buffer.from(JSON.stringify({ type: 'codec', codec: channel.codec }), 'utf8'));
        channel.initFrame = encodeWsFrame(0x2, channel.initSegment);
        for (const client of channel.clients) {
          if (sendWsPreEncoded(client.socket, channel.codecFrame, { allowDrop: false }) &&
              sendWsPreEncoded(client.socket, channel.initFrame, { allowDrop: false })) {
            client.sentInit = true;
            client.awaitingKeyframe = false; // fresh remuxer starts cleanly with IDR
          }
        }
      } else if (boxType === 'moof') {
        const info = headerLen === 8 ? inspectMoof(box) : { isVideo: false, isKeyframe: false };
        // Flush prior non-keyframe batches BEFORE a keyframe so the keyframe starts at index 0 of the next batch
        if (info.isKeyframe) {
          if (channel.lanChunks.length > 0) this._flushLanBatch(streamId, channel);
          if (channel.extChunks.length > 0) this._flushExtBatch(streamId, channel);
        }
        channel.pendingMoof = Buffer.from(box);
        channel.pendingMoofKeyframe = info.isKeyframe;
        channel.pendingMoofVideo = info.isVideo;
      } else if (boxType === 'mdat') {
        if (channel.pendingMoof) {
          const fragment = Buffer.concat([channel.pendingMoof, box]);
          const isKf = channel.pendingMoofKeyframe;
          const isVid = channel.pendingMoofVideo;
          channel.pendingMoof = null;
          channel.pendingMoofKeyframe = false;
          channel.pendingMoofVideo = false;
          if (isKf && fragment.length > 0) {
            // Exponential moving average of IDR fragment size drives dynamic backpressure cap
            channel.lastKeyframeBytes = Math.round(channel.lastKeyframeBytes * 0.5 + fragment.length * 0.5);
          }

          let hasLan = false;
          let hasExt = false;
          for (const c of channel.clients) {
            if (c.isExternal) hasExt = true;
            else hasLan = true;
            if (hasLan && hasExt) break;
          }

          // 1. LAN path: 0ms per-video-frame flush (minimum latency on local fallback)
          if (hasLan) {
            if (isKf) channel.lanHasKeyframe = true;
            channel.lanChunks.push(fragment);
            channel.lanBytes += fragment.length;
            if (isVid || isKf || channel.lanBytes >= 8 * 1024) {
              this._flushLanBatch(streamId, channel);
            } else if (!channel.lanTimer) {
              channel.lanTimer = setTimeout(() => this._flushLanBatch(streamId, channel), 8);
            }
          }

          // 2. External Tunnel path: 55ms / 32KB coalesced bursts (flush immediately on IDR for fast start/resync!)
          if (hasExt) {
            if (isKf) channel.extHasKeyframe = true;
            channel.extChunks.push(fragment);
            channel.extBytes += fragment.length;
            if (isKf || channel.extBytes >= EXT_BATCH_MAX_BYTES) {
              this._flushExtBatch(streamId, channel);
            } else if (!channel.extTimer) {
              channel.extTimer = setTimeout(() => this._flushExtBatch(streamId, channel), EXT_BATCH_WINDOW_MS);
            }
          }
        }
      }
    }
  }

  _sendBatchToGroup(streamId, channel, chunks, hasKeyframe, targetExternal) {
    if (channel.stopped || !chunks || chunks.length === 0) return;
    const payload = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
    const frame = encodeWsFrame(0x2, payload);

    const baseCap = targetExternal
      ? Math.max(MIN_EXT_BACKPRESSURE_BYTES, Math.min(MAX_DYNAMIC_BACKPRESSURE_BYTES, channel.lastKeyframeBytes * 4))
      : Math.max(MIN_LAN_BACKPRESSURE_BYTES, Math.min(MAX_DYNAMIC_BACKPRESSURE_BYTES, channel.lastKeyframeBytes * 3));
    // Give IDR keyframes 1.8x headroom so an IDR never triggers a self-inflicted drop spiral!
    const effectiveCap = hasKeyframe ? Math.min(MAX_DYNAMIC_BACKPRESSURE_BYTES * 2, Math.round(baseCap * 1.8)) : baseCap;

    let anyExtDrop = false;
    for (const client of channel.clients) {
      if (Boolean(client.isExternal) !== targetExternal) continue;
      if (!client.sentInit && channel.initFrame && channel.codecFrame) {
        if (sendWsPreEncoded(client.socket, channel.codecFrame, { allowDrop: false }) &&
            sendWsPreEncoded(client.socket, channel.initFrame, { allowDrop: false })) {
          client.sentInit = true;
        }
      }
      if (!client.sentInit) continue;
      if (client.awaitingKeyframe) {
        if (!hasKeyframe) continue;
        client.awaitingKeyframe = false;
      }
      if (!sendWsPreEncoded(client.socket, frame, { allowDrop: true, maxBackpressureBytes: effectiveCap })) {
        // Dropped due to sustained TCP backpressure: wait cleanly for next IDR instead of feeding corrupt P-frames!
        client.awaitingKeyframe = true;
        client.drops++;
        if (targetExternal) anyExtDrop = true;
      }
    }
    if (anyExtDrop) {
      this._emitMseFeedback(streamId, channel, false);
    }
  }

  _flushLanBatch(streamId, channel) {
    clearTimeout(channel.lanTimer);
    channel.lanTimer = null;
    if (channel.stopped || !channel.lanChunks || channel.lanChunks.length === 0) return;
    const chunks = channel.lanChunks;
    const hasKf = channel.lanHasKeyframe;
    channel.lanChunks = [];
    channel.lanBytes = 0;
    channel.lanHasKeyframe = false;
    this._sendBatchToGroup(streamId, channel, chunks, hasKf, false);
  }

  _flushExtBatch(streamId, channel) {
    clearTimeout(channel.extTimer);
    channel.extTimer = null;
    if (channel.stopped || !channel.extChunks || channel.extChunks.length === 0) return;
    const chunks = channel.extChunks;
    const hasKf = channel.extHasKeyframe;
    channel.extChunks = [];
    channel.extBytes = 0;
    channel.extHasKeyframe = false;
    this._sendBatchToGroup(streamId, channel, chunks, hasKf, true);
  }

  _stopChannel(streamId, expectedChannel = null) {
    const channel = this.channels.get(streamId);
    if (!channel) return;
    if (expectedChannel && channel !== expectedChannel) return;
    channel.stopped = true;
    clearTimeout(channel.restartTimer);
    channel.restartTimer = null;
    clearTimeout(channel.lanTimer);
    channel.lanTimer = null;
    clearTimeout(channel.extTimer);
    channel.extTimer = null;
    clearTimeout(channel.audioUpgradeTimer);
    channel.audioUpgradeTimer = null;
    if (channel.proc) {
      try {
        channel.proc.kill('SIGKILL');
      } catch {}
      channel.proc = null;
    }
    this.channels.delete(streamId);
  }

  closeChannel(streamId) {
    const channel = this.channels.get(streamId);
    if (!channel) return;
    channel.stopped = true;
    for (const client of Array.from(channel.clients)) {
      try {
        client.socket.destroy();
      } catch {}
    }
    channel.clients.clear();
    this._stopChannel(streamId, channel);
    this._emitExternalChange(streamId, null);
  }

  getViewerCount(streamId) {
    const ch = this.channels.get(streamId);
    return ch ? ch.clients.size : 0;
  }

  stopAll() {
    for (const [id, ch] of Array.from(this.channels.entries())) {
      ch.stopped = true;
      for (const client of ch.clients) {
        try {
          client.socket.destroy();
        } catch {}
      }
      ch.clients.clear();
      this._stopChannel(id, ch);
    }
  }
}

module.exports = MseBridge;
