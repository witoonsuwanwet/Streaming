'use strict';

const crypto = require('crypto');
const { spawn } = require('child_process');

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_WS_CTRL_BYTES = 16 * 1024;
const MAX_MP4_BOX_BYTES = 16 * 1024 * 1024;
// Tight 64 KB socket backpressure cap prevents slow Tunnel/Wi-Fi links from queuing >300ms of stale TCP backlog
const MAX_SOCKET_BACKPRESSURE_BYTES = 64 * 1024;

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

function sendWsPreEncoded(socket, frame, { allowDrop = true } = {}) {
  if (socket.destroyed || !socket.writable) return false;
  if (allowDrop && socket.writableLength > MAX_SOCKET_BACKPRESSURE_BYTES) return false;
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
  const idx = moovBuf.indexOf(Buffer.from('avcC', 'ascii'));
  if (idx !== -1 && idx + 8 < moovBuf.length) {
    const profile = moovBuf[idx + 5];
    const compat = moovBuf[idx + 6];
    const level = moovBuf[idx + 7];
    const hex = (n) => n.toString(16).padStart(2, '0');
    videoCodec = `avc1.${hex(profile)}${hex(compat)}${hex(level)}`;
  }
  const hasAudio = moovBuf.indexOf(Buffer.from('mp4a', 'ascii')) !== -1;
  return hasAudio ? `${videoCodec}, mp4a.40.2` : videoCodec;
}

/**
 * Manages on-demand zero-reencode (-c:v copy) fMP4 remuxing from Pion WebRTC Engine -> WebSocket MSE clients.
 */
class MseBridge {
  constructor({ ffmpegPath, webrtcHttpPort, isAudioEnabled = null }) {
    this.ffmpegPath = ffmpegPath;
    this.webrtcHttpPort = webrtcHttpPort;
    this.isAudioEnabled = isAudioEnabled;
    this.channels = new Map(); // streamId -> channel state
  }

  handleUpgrade(req, socket, streamId, head = null) {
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
        initSegment: null,
        initFrame: null,
        codec: null,
        codecFrame: null,
        pendingInit: [],
        pendingMoof: null,
        pendingMoofKeyframe: false,
        pendingMoofVideo: false,
        batchChunks: [],
        batchBytes: 0,
        batchHasKeyframe: false,
        batchTimer: null,
        buffer: Buffer.alloc(0),
        restartTimer: null,
        lastError: '',
      };
      this.channels.set(streamId, channel);
    }

    const client = { socket, sentInit: false, awaitingKeyframe: true };
    channel.clients.add(client);

    // If init segment is already ready, send immediately (client waits for next keyframe before appending media)
    if (channel.initFrame && channel.codecFrame) {
      if (sendWsPreEncoded(socket, channel.codecFrame, { allowDrop: false }) &&
          sendWsPreEncoded(socket, channel.initFrame, { allowDrop: false })) {
        client.sentInit = true;
      }
    }

    // Proper bounded RFC 6455 incoming WS frame handler (Ping / Close)
    let wsBuf = head && head.length ? Buffer.from(head) : Buffer.alloc(0);
    const processWs = () => {
      if (wsBuf.length > MAX_WS_CTRL_BYTES * 2) {
        socket.end();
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
            socket.end();
            return;
          }
          payloadLen = Number(big);
          offset = 10;
        }
        if (payloadLen > MAX_WS_CTRL_BYTES) {
          socket.end();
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
        }
      }
    };
    if (wsBuf.length > 0) processWs();
    socket.on('data', (chunk) => {
      wsBuf = wsBuf.length ? Buffer.concat([wsBuf, chunk]) : chunk;
      processWs();
    });

    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      channel.clients.delete(client);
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

  _startRemuxer(streamId, channel, withAudio = true) {
    if (channel.stopped || channel.clients.size === 0) return;
    if (this.channels.get(streamId) !== channel) return;
    const tapUrl = `http://127.0.0.1:${this.webrtcHttpPort}/tap/${streamId}`;
    const audioTapUrl = `http://127.0.0.1:${this.webrtcHttpPort}/tap-audio/${streamId}`;

    channel.initSegment = null;
    channel.initFrame = null;
    channel.codec = null;
    channel.codecFrame = null;
    channel.pendingInit = [];
    channel.pendingMoof = null;
    channel.pendingMoofKeyframe = false;
    channel.pendingMoofVideo = false;
    channel.batchChunks = [];
    channel.batchBytes = 0;
    channel.batchHasKeyframe = false;
    clearTimeout(channel.batchTimer);
    channel.batchTimer = null;
    channel.buffer = Buffer.alloc(0);
    for (const c of channel.clients) {
      c.sentInit = false;
      c.awaitingKeyframe = true;
    }
    const startedAt = Date.now();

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
          '-f', 'h264',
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
          '-f', 'h264',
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

    const scheduleRestart = () => {
      if (channel.stopped || channel.clients.size === 0 || this.channels.get(streamId) !== channel) return;
      // If audio+video mux failed before initSegment (e.g. audio disabled), immediately fall back to video-only!
      const nextWithAudio = withAudio && !channel.initSegment && Date.now() - startedAt < 4000 ? false : true;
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
        // Flush any prior non-keyframe batch BEFORE a keyframe so the keyframe starts at index 0 of the next batch
        if (info.isKeyframe && channel.batchChunks.length > 0) {
          this._flushBatch(channel);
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
          if (isKf) channel.batchHasKeyframe = true;
          channel.batchChunks.push(fragment);
          channel.batchBytes += fragment.length;
          // Flush EVERY video frame immediately at 0ms (zero artificial batch delay over Cloudflare Tunnel!);
          // tiny audio-only fragments coalesce for at most 8ms with the next video frame
          if (isVid || isKf || channel.batchBytes >= 8 * 1024) {
            this._flushBatch(channel);
          } else if (!channel.batchTimer) {
            channel.batchTimer = setTimeout(() => this._flushBatch(channel), 8);
          }
        }
      }
    }
  }

  _flushBatch(channel) {
    clearTimeout(channel.batchTimer);
    channel.batchTimer = null;
    if (channel.stopped || !channel.batchChunks || channel.batchChunks.length === 0) return;
    const payload = channel.batchChunks.length === 1
      ? channel.batchChunks[0]
      : Buffer.concat(channel.batchChunks);
    const hasKeyframe = channel.batchHasKeyframe;
    channel.batchChunks = [];
    channel.batchBytes = 0;
    channel.batchHasKeyframe = false;

    // Encode WebSocket binary frame ONCE for all viewers on this channel
    const frame = encodeWsFrame(0x2, payload);

    for (const client of channel.clients) {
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
      if (!sendWsPreEncoded(client.socket, frame, { allowDrop: true })) {
        // Dropped due to TCP backpressure: wait for the next IDR keyframe instead of feeding corrupt P-frames!
        client.awaitingKeyframe = true;
      }
    }
  }

  _stopChannel(streamId, expectedChannel = null) {
    const channel = this.channels.get(streamId);
    if (!channel) return;
    if (expectedChannel && channel !== expectedChannel) return;
    channel.stopped = true;
    clearTimeout(channel.restartTimer);
    channel.restartTimer = null;
    clearTimeout(channel.batchTimer);
    channel.batchTimer = null;
    if (channel.proc) {
      try {
        channel.proc.kill('SIGKILL');
      } catch {}
      channel.proc = null;
    }
    this.channels.delete(streamId);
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
