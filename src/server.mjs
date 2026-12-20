import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import {
  capturePng,
  doKey,
  doLaunch,
  doSwipe,
  doTap,
  doText,
  getLaunchableApps,
  listDevices,
} from './adb.mjs';
import { handleChatRequest, resetChatSession, stopChatSession } from './chat.mjs';
import { FAST_MODEL, HOST, PORT, PUBLIC_DIR, THINK_MODEL, VALID_SERIAL } from './config.mjs';
import { handleSseStream, handleWsUpgrade } from './stream.mjs';

const STATIC_FILES = {
  '/': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/index.html': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/styles.css': { file: 'styles.css', type: 'text/css; charset=utf-8' },
  '/app.js': { file: 'app.js', type: 'text/javascript; charset=utf-8' },
  '/markdown.js': { file: 'markdown.js', type: 'text/javascript; charset=utf-8' },
};

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > 2 * 1024 * 1024) {
        req.destroy();
        return reject(new Error('Body too large'));
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {});
      } catch {
        reject(new Error('Invalid JSON'));
      }
    });
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);

    if (req.method === 'GET' && Object.hasOwn(STATIC_FILES, url.pathname)) {
      const entry = STATIC_FILES[url.pathname];
      const content = fs.readFileSync(path.join(PUBLIC_DIR, entry.file));
      res.writeHead(200, {
        'Content-Type': entry.type,
        'Content-Length': content.length,
        'Cache-Control': 'no-store',
      });
      res.end(content);
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/devices') {
      const devices = await listDevices();
      return sendJson(res, 200, { devices, fastModel: FAST_MODEL, thinkModel: THINK_MODEL });
    }

    if (req.method === 'GET' && url.pathname === '/api/screenshot') {
      const serial = url.searchParams.get('serial') || '';
      if (!VALID_SERIAL.test(serial)) return sendJson(res, 400, { error: 'Invalid serial' });
      const png = await capturePng(serial);
      res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'no-store' });
      res.end(png);
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/stream-sse') {
      handleSseStream(req, res, url);
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/apps') {
      const serial = url.searchParams.get('serial') || '';
      if (!VALID_SERIAL.test(serial)) return sendJson(res, 400, { error: 'Invalid serial' });
      const apps = await getLaunchableApps(serial);
      return sendJson(res, 200, { apps });
    }

    if (req.method === 'POST' && url.pathname === '/api/tap') {
      const { serial, x, y } = await readJsonBody(req);
      if (!VALID_SERIAL.test(serial || '')) return sendJson(res, 400, { error: 'Invalid serial' });
      await doTap(serial, x, y);
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === 'POST' && url.pathname === '/api/swipe') {
      const { serial, x1, y1, x2, y2, duration } = await readJsonBody(req);
      if (!VALID_SERIAL.test(serial || '')) return sendJson(res, 400, { error: 'Invalid serial' });
      await doSwipe(serial, x1, y1, x2, y2, duration);
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === 'POST' && url.pathname === '/api/key') {
      const { serial, keycode } = await readJsonBody(req);
      if (!VALID_SERIAL.test(serial || '')) return sendJson(res, 400, { error: 'Invalid serial' });
      await doKey(serial, keycode);
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === 'POST' && url.pathname === '/api/text') {
      const { serial, text } = await readJsonBody(req);
      if (!VALID_SERIAL.test(serial || '')) return sendJson(res, 400, { error: 'Invalid serial' });
      await doText(serial, text);
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === 'POST' && url.pathname === '/api/launch') {
      const { serial, pkg } = await readJsonBody(req);
      if (!VALID_SERIAL.test(serial || '')) return sendJson(res, 400, { error: 'Invalid serial' });
      await doLaunch(serial, pkg);
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === 'POST' && url.pathname === '/api/chat/reset') {
      const { sessionId } = await readJsonBody(req);
      resetChatSession(sessionId);
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === 'POST' && url.pathname === '/api/chat/stop') {
      const { sessionId } = await readJsonBody(req);
      stopChatSession(sessionId);
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === 'POST' && url.pathname === '/api/chat') {
      const body = await readJsonBody(req);
      if (!VALID_SERIAL.test(body.serial || '')) return sendJson(res, 400, { error: 'Invalid serial' });
      if (typeof body.message !== 'string' || !body.message.trim()) {
        return sendJson(res, 400, { error: 'Message is required' });
      }
      await handleChatRequest(req, res, body);
      return;
    }

    sendJson(res, 404, { error: 'Not found' });
  } catch (err) {
    sendJson(res, 500, { error: err?.message || String(err) });
  }
});

server.on('upgrade', handleWsUpgrade);

server.listen(PORT, HOST, () => {
  console.log(`Android Remote listening on http://${HOST}:${PORT} (fast: ${FAST_MODEL}, think: ${THINK_MODEL})`);
});
