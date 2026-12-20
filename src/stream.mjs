import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { capturePng, pngToJpeg } from './adb.mjs';
import {
  EXEC_ENV,
  STREAM_BITRATE,
  STREAM_JPEG_QUALITY,
  STREAM_MAX_WIDTH,
  STREAM_MIN_INTERVAL_MS,
  VALID_SERIAL,
} from './config.mjs';

const streams = new Map();

function sendWsFrame(socket, opcode, payload) {
  if (socket.destroyed || !socket.writable) return;
  if (opcode === 0x82 && socket.writableLength > 512 * 1024) return;
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.allocUnsafe(2);
    header[0] = opcode;
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.allocUnsafe(4);
    header[0] = opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  socket.write(header);
  socket.write(payload);
}

export function sendWsBinary(socket, payload) {
  sendWsFrame(socket, 0x82, payload);
}

function sendWsText(socket, obj) {
  sendWsFrame(socket, 0x81, Buffer.from(JSON.stringify(obj), 'utf8'));
}

function getOrCreateStream(serial, width, height) {
  let state = streams.get(serial);
  if (state) return state;

  const targetW = Math.max(240, Math.round(Math.min(width, STREAM_MAX_WIDTH) / 16) * 16);
  const targetH = Math.max(240, Math.round((height * (targetW / width)) / 16) * 16);

  state = {
    serial,
    sizeStr: `${targetW}x${targetH}`,
    sseClients: new Set(),
    wsClients: new Set(),
    lastFrame: null,
    lastBroadcastAt: 0,
    adbProc: null,
    ffProc: null,
    restartTimer: null,
    stopped: false,
  };
  streams.set(serial, state);

  const hasViewers = () => state.sseClients.size > 0 || state.wsClients.size > 0;

  const broadcast = (jpegBuf) => {
    const now = Date.now();
    if (now - state.lastBroadcastAt < STREAM_MIN_INTERVAL_MS) return;
    state.lastBroadcastAt = now;
    state.lastFrame = jpegBuf;
    for (const sock of state.wsClients) {
      try {
        sendWsBinary(sock, jpegBuf);
      } catch {
        state.wsClients.delete(sock);
      }
    }
    if (state.sseClients.size > 0) {
      const payload = `data: ${jpegBuf.toString('base64')}\n\n`;
      for (const res of state.sseClients) {
        try {
          if (!res.writableEnded && !res.destroyed) res.write(payload);
        } catch {
          state.sseClients.delete(res);
        }
      }
    }
  };

  const stopProcs = () => {
    if (state.restartTimer) {
      clearTimeout(state.restartTimer);
      state.restartTimer = null;
    }
    if (state.adbProc) {
      try { state.adbProc.kill('SIGKILL'); } catch {}
      state.adbProc = null;
    }
    if (state.ffProc) {
      try { state.ffProc.kill('SIGKILL'); } catch {}
      state.ffProc = null;
    }
  };

  const startPipeline = () => {
    if (state.stopped || !hasViewers()) return;
    stopProcs();

    const adbProc = spawn('adb', [
      '-s', serial,
      'exec-out',
      'screenrecord',
      '--output-format=h264',
      `--bit-rate=${STREAM_BITRATE}`,
      `--size=${state.sizeStr}`,
      '--time-limit=175',
      '-',
    ], { env: EXEC_ENV });

    const ffProc = spawn('ffmpeg', [
      '-loglevel', 'error',
      '-threads', '1',
      '-probesize', '65536',
      '-analyzeduration', '500000',
      '-f', 'h264',
      '-i', 'pipe:0',
      '-strict', 'unofficial',
      '-flush_packets', '1',
      '-threads', '1',
      '-f', 'image2pipe',
      '-vcodec', 'mjpeg',
      '-q:v', String(STREAM_JPEG_QUALITY),
      'pipe:1',
    ], { env: EXEC_ENV });

    state.adbProc = adbProc;
    state.ffProc = ffProc;

    adbProc.stdout.pipe(ffProc.stdin);
    ffProc.stdin.on('error', () => {});
    adbProc.stderr.on('data', () => {});
    ffProc.stderr.on('data', () => {});

    let buf = Buffer.alloc(0);
    ffProc.stdout.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      while (true) {
        const start = buf.indexOf(Buffer.from([0xff, 0xd8]));
        if (start === -1) {
          buf = Buffer.alloc(0);
          break;
        }
        const end = buf.indexOf(Buffer.from([0xff, 0xd9]), start + 2);
        if (end === -1) {
          if (start > 0) buf = buf.subarray(start);
          break;
        }
        const frame = buf.subarray(start, end + 2);
        buf = buf.subarray(end + 2);
        broadcast(frame);
      }
    });

    const onExit = (code) => {
      if (state.adbProc !== adbProc) return;
      stopProcs();
      const failed = typeof code === 'number' && code !== 0;
      if (failed) {
        state.lastFrame = null;
        for (const sock of state.wsClients) {
          try { sendWsText(sock, { type: 'device_disconnected' }); } catch {}
        }
      }
      if (!state.stopped && hasViewers()) {
        state.restartTimer = setTimeout(startPipeline, failed ? 2000 : 300);
      }
    };
    adbProc.on('close', onExit);
    ffProc.on('close', onExit);
  };

  state.startPipeline = startPipeline;
  state.hasViewers = hasViewers;
  state.cleanup = () => {
    state.stopped = true;
    stopProcs();
    streams.delete(serial);
  };

  return state;
}

function scheduleCleanupIfEmpty(state) {
  if (!state.hasViewers()) {
    setTimeout(() => {
      if (!state.hasViewers()) state.cleanup();
    }, 2000);
  }
}

export function handleSseStream(req, res, url) {
  const serial = url.searchParams.get('serial') || '';
  const width = Number(url.searchParams.get('w')) || 960;
  const height = Number(url.searchParams.get('h')) || 2142;
  if (!VALID_SERIAL.test(serial)) {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Invalid serial' }));
    return;
  }

  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-store',
    'X-Accel-Buffering': 'no',
    'Connection': 'keep-alive',
  });
  res.write(': connected\n\n');

  const state = getOrCreateStream(serial, width, height);
  const wasEmpty = !state.hasViewers();
  state.sseClients.add(res);

  const ping = setInterval(() => {
    if (!res.writableEnded && !res.destroyed) res.write(': ping\n\n');
  }, 15000);

  req.on('close', () => {
    clearInterval(ping);
    state.sseClients.delete(res);
    scheduleCleanupIfEmpty(state);
  });

  if (state.lastFrame) {
    res.write(`data: ${state.lastFrame.toString('base64')}\n\n`);
  } else {
    capturePng(serial)
      .then((png) => pngToJpeg(png, STREAM_MAX_WIDTH))
      .then((jpeg) => {
        if (!state.lastFrame) state.lastFrame = jpeg;
        if (!res.writableEnded && !res.destroyed) res.write(`data: ${jpeg.toString('base64')}\n\n`);
      })
      .catch(() => {});
  }

  if (wasEmpty) state.startPipeline();
}

export function handleWsUpgrade(req, socket) {
  try {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    if (url.pathname !== '/api/stream-ws') {
      socket.destroy();
      return;
    }
    const serial = url.searchParams.get('serial') || '';
    const width = Number(url.searchParams.get('w')) || 960;
    const height = Number(url.searchParams.get('h')) || 2142;
    const key = req.headers['sec-websocket-key'];
    if (!VALID_SERIAL.test(serial) || !key) {
      socket.destroy();
      return;
    }

    const accept = crypto
      .createHash('sha1')
      .update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
      .digest('base64');

    const requestedProto = String(req.headers['sec-websocket-protocol'] || '')
      .split(',')
      .map((s) => s.trim())
      .find((s) => s === 'agentd');

    socket.setNoDelay(true);
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${accept}\r\n` +
      (requestedProto ? `Sec-WebSocket-Protocol: ${requestedProto}\r\n` : '') +
      '\r\n',
    );

    const state = getOrCreateStream(serial, width, height);
    const wasEmpty = !state.hasViewers();
    state.wsClients.add(socket);

    const cleanupSock = () => {
      state.wsClients.delete(socket);
      scheduleCleanupIfEmpty(state);
    };
    socket.on('close', cleanupSock);
    socket.on('error', cleanupSock);
    socket.on('data', () => {});

    if (state.lastFrame) {
      sendWsBinary(socket, state.lastFrame);
    } else {
      capturePng(serial)
        .then((png) => pngToJpeg(png, STREAM_MAX_WIDTH))
        .then((jpeg) => {
          if (!state.lastFrame) state.lastFrame = jpeg;
          sendWsBinary(socket, jpeg);
        })
        .catch(() => {});
    }

    if (wasEmpty) state.startPipeline();
  } catch {
    socket.destroy();
  }
}
