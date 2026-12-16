'use strict';

const crypto = require('crypto');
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

function sendWsText(socket, text) {
  if (socket.destroyed || !socket.writable) return;
  socket.write(encodeWsFrame(0x1, Buffer.from(text, 'utf8')));
}

function sendWsBinary(socket, buf) {
  if (socket.destroyed || !socket.writable) return;
  // Tight 160KB TCP backpressure cap prevents multi-second Cloudflare Tunnel bufferbloat
  if (socket.writableLength > 160 * 1024) return;
  socket.write(encodeWsFrame(0x2, buf));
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
 * Manages on-demand zero-reencode (-c:v copy) fMP4 remuxing from MediaMTX RTSP -> WebSocket MSE clients.
 */
class MseBridge {
  constructor({ ffmpegPath, webrtcHttpPort }) {
    this.ffmpegPath = ffmpegPath;
    this.webrtcHttpPort = webrtcHttpPort;
    this.channels = new Map(); // streamId -> { clients: Set<Socket>, proc, initSegment, codec, stopping }
  }

  handleUpgrade(req, socket, streamId) {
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
    if (!channel) {
      channel = {
        clients: new Set(),
        proc: null,
        initSegment: null,
        codec: null,
        pendingInit: [],
        pendingMoof: null,
        batchChunks: [],
        batchBytes: 0,
        batchTimer: null,
        buffer: Buffer.alloc(0),
        restartTimer: null,
      };
      this.channels.set(streamId, channel);
    }

    const client = { socket, sentInit: false };
    channel.clients.add(client);

    // If init segment is already ready, send immediately
    if (channel.initSegment && channel.codec) {
      sendWsText(socket, JSON.stringify({ type: 'codec', codec: channel.codec }));
      sendWsBinary(socket, channel.initSegment);
      client.sentInit = true;
    }

    // Minimal incoming WS frame handler (handle Ping / Close)
    socket.on('data', (chunk) => {
      if (chunk.length < 2) return;
      const opcode = chunk[0] & 0x0f;
      if (opcode === 0x8) {
        socket.end();
      } else if (opcode === 0x9) {
        // Pong
        socket.write(encodeWsFrame(0xA, Buffer.alloc(0)));
      }
    });

    const cleanup = () => {
      channel.clients.delete(client);
      if (channel.clients.size === 0) {
        this._stopChannel(streamId);
      }
    };

    socket.on('close', cleanup);
    socket.on('error', cleanup);

    if (!channel.proc) {
      this._startRemuxer(streamId, channel);
    }
  }

  _startRemuxer(streamId, channel, withAudio = true) {
    if (channel.clients.size === 0) return;
    const tapUrl = `http://127.0.0.1:${this.webrtcHttpPort}/tap/${streamId}`;
    const audioTapUrl = `http://127.0.0.1:${this.webrtcHttpPort}/tap-audio/${streamId}`;

    channel.initSegment = null;
    channel.codec = null;
    channel.pendingInit = [];
    channel.pendingMoof = null;
    channel.batchChunks = [];
    channel.batchBytes = 0;
    clearTimeout(channel.batchTimer);
    channel.batchTimer = null;
    channel.buffer = Buffer.alloc(0);
    const startedAt = Date.now();

    const args = withAudio
      ? [
          '-hide_banner',
          '-loglevel', 'error',
          '-probesize', '32768',
          '-analyzeduration', '50000',
          '-use_wallclock_as_timestamps', '1',
          '-fflags', '+genpts+nobuffer+flush_packets',
          '-flags', 'low_delay',
          '-f', 'h264',
          '-i', tapUrl,
          '-probesize', '8192',
          '-analyzeduration', '50000',
          '-use_wallclock_as_timestamps', '1',
          '-fflags', 'nobuffer+flush_packets',
          '-flags', 'low_delay',
          '-f', 'ogg',
          '-i', audioTapUrl,
          '-map', '0:v:0',
          '-map', '1:a:0',
          '-c:v', 'copy',
          '-c:a', 'aac',
          '-b:a', '96k',
          '-ar', '48000',
          '-ac', '2',
          '-max_interleave_delta', '0',
          '-muxdelay', '0',
          '-muxpreload', '0',
          '-flush_packets', '1',
          '-f', 'mp4',
          '-movflags', 'empty_moov+default_base_moof+frag_every_frame',
          'pipe:1',
        ]
      : [
          '-hide_banner',
          '-loglevel', 'error',
          '-probesize', '32768',
          '-analyzeduration', '50000',
          '-fflags', 'nobuffer+flush_packets',
          '-flags', 'low_delay',
          '-f', 'h264',
          '-i', tapUrl,
          '-c:v', 'copy',
          '-an',
          '-muxdelay', '0',
          '-muxpreload', '0',
          '-flush_packets', '1',
          '-f', 'mp4',
          '-movflags', 'empty_moov+default_base_moof+frag_every_frame',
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

    proc.stdout.on('data', (chunk) => {
      this._onMp4Data(channel, chunk);
    });

    proc.stderr.on('data', () => {
      // suppress verbose stderr unless debugging
    });

    proc.on('exit', () => {
      if (channel.proc === proc) {
        channel.proc = null;
      }
      if (channel.clients.size > 0) {
        // If audio+video mux failed before initSegment (e.g. audio disabled), immediately fall back to video-only!
        const nextWithAudio = withAudio && !channel.initSegment && Date.now() - startedAt < 4000 ? false : true;
        clearTimeout(channel.restartTimer);
        channel.restartTimer = setTimeout(() => {
          if (channel.clients.size > 0 && !channel.proc) {
            this._startRemuxer(streamId, channel, nextWithAudio);
          }
        }, nextWithAudio ? 900 : 250);
      }
    });
  }

  _onMp4Data(channel, chunk) {
    channel.buffer = channel.buffer.length ? Buffer.concat([channel.buffer, chunk]) : chunk;

    while (channel.buffer.length >= 8) {
      const boxSize = channel.buffer.readUInt32BE(0);
      if (boxSize < 8) {
        // Corrupt stream sync, reset
        channel.buffer = Buffer.alloc(0);
        return;
      }
      if (channel.buffer.length < boxSize) {
        // Wait for more bytes
        return;
      }

      const boxType = channel.buffer.toString('ascii', 4, 8);
      const box = channel.buffer.subarray(0, boxSize);
      channel.buffer = channel.buffer.subarray(boxSize);

      if (boxType === 'ftyp') {
        channel.pendingInit = [Buffer.from(box)];
      } else if (boxType === 'moov') {
        channel.pendingInit.push(Buffer.from(box));
        channel.initSegment = Buffer.concat(channel.pendingInit);
        channel.codec = extractAvcCodec(box);
        for (const client of channel.clients) {
          sendWsText(client.socket, JSON.stringify({ type: 'codec', codec: channel.codec }));
          sendWsBinary(client.socket, channel.initSegment);
          client.sentInit = true;
        }
      } else if (boxType === 'moof') {
        channel.pendingMoof = Buffer.from(box);
      } else if (boxType === 'mdat') {
        if (channel.pendingMoof) {
          const fragment = Buffer.concat([channel.pendingMoof, box]);
          channel.pendingMoof = null;
          channel.batchChunks.push(fragment);
          channel.batchBytes += fragment.length;
          if (channel.batchBytes >= 24 * 1024) {
            this._flushBatch(channel);
          } else if (!channel.batchTimer) {
            channel.batchTimer = setTimeout(() => this._flushBatch(channel), 25);
          }
        }
      }
    }
  }

  _flushBatch(channel) {
    clearTimeout(channel.batchTimer);
    channel.batchTimer = null;
    if (!channel.batchChunks || channel.batchChunks.length === 0) return;
    const payload = channel.batchChunks.length === 1
      ? channel.batchChunks[0]
      : Buffer.concat(channel.batchChunks);
    channel.batchChunks = [];
    channel.batchBytes = 0;

    for (const client of channel.clients) {
      if (!client.sentInit && channel.initSegment && channel.codec) {
        sendWsText(client.socket, JSON.stringify({ type: 'codec', codec: channel.codec }));
        sendWsBinary(client.socket, channel.initSegment);
        client.sentInit = true;
      }
      if (client.sentInit) {
        sendWsBinary(client.socket, payload);
      }
    }
  }

  _stopChannel(streamId) {
    const channel = this.channels.get(streamId);
    if (!channel) return;
    clearTimeout(channel.restartTimer);
    clearTimeout(channel.batchTimer);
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
    for (const [id, ch] of this.channels.entries()) {
      for (const client of ch.clients) {
        try {
          client.socket.destroy();
        } catch {}
      }
      this._stopChannel(id);
    }
  }
}

module.exports = MseBridge;
