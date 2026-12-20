import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 8787);
const HOST = process.env.HOST || '127.0.0.1';
const BOUNDARY = 'pixelremoteframe';

// Ensure Homebrew binaries (adb, ffmpeg) are on PATH on macOS.
const EXEC_ENV = {
  ...process.env,
  PATH: `/opt/homebrew/bin:/usr/local/bin:${process.env.PATH || '/usr/bin:/bin'}`,
};

const FAST_MODEL = process.env.FAST_MODEL || 'gemini-flash-latest';
const THINK_MODEL = process.env.THINK_MODEL || 'gemini-pro-latest';

const VALID_SERIAL = /^[A-Za-z0-9._:-]+$/;
const VALID_KEYCODE = /^(KEYCODE_[A-Z0-9_]+|\d{1,4})$/;
const VALID_PACKAGE = /^[a-zA-Z0-9._]+$/;

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function loadGeminiApiKey() {
  if (process.env.GEMINI_API_KEY) return process.env.GEMINI_API_KEY.trim();
  const candidates = [
    path.join(__dirname, '.env'),
    path.join(process.env.HOME || '', 'git/jtui/.env'),
    path.join(process.env.HOME || '', '.env'),
  ];
  for (const file of candidates) {
    try {
      const text = fs.readFileSync(file, 'utf8');
      for (const raw of text.split('\n')) {
        const line = raw.trim();
        if (!line || line.startsWith('#')) continue;
        const eq = line.indexOf('=');
        if (eq === -1) continue;
        const k = line.slice(0, eq).trim();
        let v = line.slice(eq + 1).trim();
        if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
          v = v.slice(1, -1);
        }
        if ((k === 'GEMINI_API_KEY' || k === 'GOOGLE_AI_STUDIO_API_KEY') && v) {
          return v;
        }
      }
    } catch {
      // Try next file.
    }
  }
  return '';
}

function execFileAsync(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { maxBuffer: 25 * 1024 * 1024, env: EXEC_ENV, ...opts }, (err, stdout, stderr) => {
      if (err) {
        err.stderr = stderr;
        return reject(err);
      }
      resolve({ stdout, stderr });
    });
  });
}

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

// --- ADB Helpers ---

async function listDevices() {
  const { stdout } = await execFileAsync('adb', ['devices', '-l']);
  const lines = stdout.split('\n').slice(1);
  const devices = [];
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    const parts = line.split(/\s+/);
    const serial = parts[0];
    const state = parts[1];
    if (state !== 'device') continue;
    let model = serial;
    let width = 1080;
    let height = 2400;
    try {
      const [m, s] = await Promise.all([
        execFileAsync('adb', ['-s', serial, 'shell', 'getprop', 'ro.product.model']),
        execFileAsync('adb', ['-s', serial, 'shell', 'wm', 'size']),
      ]);
      if (m.stdout.trim()) model = m.stdout.trim();
      const match = s.stdout.match(/Override size:\s*(\d+)x(\d+)/) || s.stdout.match(/Physical size:\s*(\d+)x(\d+)/);
      if (match) {
        width = Number(match[1]);
        height = Number(match[2]);
      }
    } catch {
      // Keep fallback values.
    }
    devices.push({ serial, model, width, height });
  }
  return devices;
}

async function getDeviceSize(serial) {
  try {
    const { stdout } = await execFileAsync('adb', ['-s', serial, 'shell', 'wm', 'size']);
    const match = stdout.match(/Override size:\s*(\d+)x(\d+)/) || stdout.match(/Physical size:\s*(\d+)x(\d+)/);
    if (match) return { width: Number(match[1]), height: Number(match[2]) };
  } catch {}
  return { width: 960, height: 2142 };
}

async function capturePng(serial) {
  const { stdout } = await execFileAsync('adb', ['-s', serial, 'exec-out', 'screencap', '-p'], {
    encoding: 'buffer',
  });
  return stdout;
}

function pngToJpeg(pngBuf, maxWidth = 0) {
  return new Promise((resolve, reject) => {
    const args = ['-loglevel', 'error', '-f', 'png_pipe', '-i', 'pipe:0'];
    if (maxWidth > 0) {
      args.push('-vf', `scale=${maxWidth}:-2`);
    }
    args.push('-f', 'mjpeg', '-q:v', '3', 'pipe:1');
    const ff = spawn('ffmpeg', args, { env: EXEC_ENV });
    const chunks = [];
    ff.stdout.on('data', (c) => chunks.push(c));
    ff.on('error', reject);
    ff.on('close', (code) => {
      if (code === 0 && chunks.length) resolve(Buffer.concat(chunks));
      else reject(new Error(`ffmpeg exited with ${code}`));
    });
    ff.stdin.end(pngBuf);
  });
}

async function getLaunchableApps(serial) {
  const { stdout } = await execFileAsync('adb', [
    '-s', serial, 'shell', 'cmd', 'package', 'query-activities',
    '--brief', '-a', 'android.intent.action.MAIN', '-c', 'android.intent.category.LAUNCHER',
  ]);
  const pkgs = new Set();
  for (const line of stdout.split('\n')) {
    const m = line.trim().match(/^([a-zA-Z0-9._]+)\//);
    if (m) pkgs.add(m[1]);
  }
  return Array.from(pkgs).sort();
}

async function getUiSummary(serial) {
  let focused = '';
  try {
    const { stdout } = await execFileAsync('adb', ['-s', serial, 'shell', 'dumpsys', 'window']);
    const m = stdout.match(/mCurrentFocus=Window\{[^}]*\s+([^\s}]+)\}/);
    if (m) focused = m[1];
  } catch {}

  const elements = [];
  try {
    await execFileAsync('adb', ['-s', serial, 'shell', 'uiautomator', 'dump', '/sdcard/window_dump.xml'], {
      timeout: 6000,
    });
    const { stdout: xml } = await execFileAsync('adb', ['-s', serial, 'shell', 'cat', '/sdcard/window_dump.xml'], {
      timeout: 4000,
    });
    const nodeRe = /<node\s+([^>]+?)\/?>(?![\s\S]*?<\/node>)|<node\s+([^>]+?)>/g;
    let m;
    while ((m = nodeRe.exec(xml)) !== null) {
      const attrs = m[1] || m[2] || '';
      const getAttr = (name) => {
        const am = attrs.match(new RegExp(`${name}="([^"]*)"`));
        return am ? am[1] : '';
      };
      const text = getAttr('text');
      const desc = getAttr('content-desc');
      const clickable = getAttr('clickable') === 'true';
      const editable = getAttr('class').includes('EditText');
      const bounds = getAttr('bounds');
      if (!text && !desc && !clickable && !editable) continue;
      const bm = bounds.match(/\[(\d+),(\d+)\]\[(\d+),(\d+)\]/);
      if (!bm) continue;
      const x1 = Number(bm[1]);
      const y1 = Number(bm[2]);
      const x2 = Number(bm[3]);
      const y2 = Number(bm[4]);
      if (x2 <= x1 || y2 <= y1) continue;
      const cx = Math.round((x1 + x2) / 2);
      const cy = Math.round((y1 + y2) / 2);
      const label = [text, desc].filter(Boolean).join(' / ').slice(0, 80);
      if (!label && !editable) continue;
      elements.push({ label: label || '(text field)', center: [cx, cy], clickable, editable });
      if (elements.length >= 60) break;
    }
  } catch {
    // Screenshot still provides full visual context.
  }

  return { focused, elements };
}

function escapeAdbInputText(text) {
  return text
    .replace(/\\/g, '\\\\')
    .replace(/ /g, '%s')
    .replace(/(['"()<>|;&*~$`!?{}[\]])/g, '\\$1');
}

async function doTap(serial, x, y) {
  const ix = Math.round(Number(x));
  const iy = Math.round(Number(y));
  if (!Number.isFinite(ix) || !Number.isFinite(iy)) throw new Error('Invalid coords');
  await execFileAsync('adb', ['-s', serial, 'shell', 'input', 'tap', String(ix), String(iy)]);
  return { x: ix, y: iy };
}

async function doSwipe(serial, x1, y1, x2, y2, duration = 250) {
  const nums = [x1, y1, x2, y2].map((v) => Math.round(Number(v)));
  if (nums.some((n) => !Number.isFinite(n))) throw new Error('Invalid coords');
  const dur = Math.min(2000, Math.max(50, Math.round(Number(duration) || 250)));
  await execFileAsync('adb', ['-s', serial, 'shell', 'input', 'swipe', ...nums.map(String), String(dur)]);
  return { x1: nums[0], y1: nums[1], x2: nums[2], y2: nums[3], duration: dur };
}

async function doKey(serial, keycode) {
  const kc = String(keycode || '');
  if (!VALID_KEYCODE.test(kc)) throw new Error('Invalid keycode');
  await execFileAsync('adb', ['-s', serial, 'shell', 'input', 'keyevent', kc]);
  return { keycode: kc };
}

async function doText(serial, text) {
  if (typeof text !== 'string' || !text.length) throw new Error('Empty text');
  await execFileAsync('adb', ['-s', serial, 'shell', 'input', 'text', escapeAdbInputText(text)]);
  return { text };
}

async function doLaunch(serial, pkg) {
  if (!VALID_PACKAGE.test(pkg || '')) throw new Error('Invalid package');
  await execFileAsync('adb', [
    '-s', serial, 'shell', 'monkey', '-p', pkg,
    '-c', 'android.intent.category.LAUNCHER', '1',
  ]);
  return { package_name: pkg };
}

// --- Gemini API Dual-Model Agent (Fast + Think) ---

const BASE_PHONE_DECLARATIONS = [
  {
    name: 'get_screen',
    description: 'Capture the current Android phone screenshot and UI element list with exact center coordinates.',
    parameters: { type: 'OBJECT', properties: {} },
  },
  {
    name: 'tap',
    description: 'Tap a point on the Android phone screen using exact device pixel coordinates (0..width, 0..height).',
    parameters: {
      type: 'OBJECT',
      properties: {
        x: { type: 'INTEGER', description: 'X coordinate in device pixels' },
        y: { type: 'INTEGER', description: 'Y coordinate in device pixels' },
      },
      required: ['x', 'y'],
    },
  },
  {
    name: 'swipe',
    description: 'Swipe or scroll on the Android phone screen between two pixel coordinates.',
    parameters: {
      type: 'OBJECT',
      properties: {
        x1: { type: 'INTEGER', description: 'Start X coordinate' },
        y1: { type: 'INTEGER', description: 'Start Y coordinate' },
        x2: { type: 'INTEGER', description: 'End X coordinate' },
        y2: { type: 'INTEGER', description: 'End Y coordinate' },
        duration_ms: { type: 'INTEGER', description: 'Swipe duration in ms (default 280)' },
      },
      required: ['x1', 'y1', 'x2', 'y2'],
    },
  },
  {
    name: 'type_text',
    description: 'Type text into the currently focused input field on the phone.',
    parameters: {
      type: 'OBJECT',
      properties: {
        text: { type: 'STRING', description: 'Text to type' },
        press_enter: { type: 'BOOLEAN', description: 'Whether to press Enter after typing' },
      },
      required: ['text'],
    },
  },
  {
    name: 'press_key',
    description: 'Press an Android keycode such as KEYCODE_BACK, KEYCODE_HOME, KEYCODE_APP_SWITCH, KEYCODE_ENTER, KEYCODE_DEL, KEYCODE_POWER, KEYCODE_VOLUME_UP, KEYCODE_VOLUME_DOWN.',
    parameters: {
      type: 'OBJECT',
      properties: {
        keycode: { type: 'STRING', description: 'Android KEYCODE_* name' },
      },
      required: ['keycode'],
    },
  },
  {
    name: 'list_apps',
    description: 'List installed launchable Android app package names on the phone.',
    parameters: { type: 'OBJECT', properties: {} },
  },
  {
    name: 'launch_app',
    description: 'Launch an installed Android app by its package name (e.g., com.android.settings, com.android.chrome).',
    parameters: {
      type: 'OBJECT',
      properties: {
        package_name: { type: 'STRING', description: 'Android package name' },
      },
      required: ['package_name'],
    },
  },
  {
    name: 'wait',
    description: 'Wait 1 to 5 seconds for an app or screen to finish loading, then inspect the screen.',
    parameters: {
      type: 'OBJECT',
      properties: {
        seconds: { type: 'NUMBER', description: 'Seconds to wait (1-5)' },
      },
      required: ['seconds'],
    },
  },
];

const THINK_TOOL_DECLARATION = {
  name: 'consult_thinker',
  description: `Consult ${THINK_MODEL} (the deep thinking model) with the current screenshot and UI tree whenever you need multi-step planning, complex visual/text analysis, disambiguation, or when you are stuck.`,
  parameters: {
    type: 'OBJECT',
    properties: {
      question: { type: 'STRING', description: 'What you want the thinking model to analyze, decide, or plan' },
    },
    required: ['question'],
  },
};

function getToolsForMode(includeThinkTool) {
  return [
    {
      functionDeclarations: includeThinkTool
        ? [...BASE_PHONE_DECLARATIONS, THINK_TOOL_DECLARATION]
        : BASE_PHONE_DECLARATIONS,
    },
  ];
}

function shouldPlanUpfront(message) {
  const m = message.trim().toLowerCase();
  if (m.length > 90) return true;
  return /\b(compare|summarize|analyze|explain|figure out|plan|decide|recommend|cheapest|best|why|how many|find and|and then|then |step by step|search for)\b/.test(m);
}

async function callGemini({ model, contents, systemInstruction, tools, thinkingLevel, signal }) {
  const apiKey = loadGeminiApiKey();
  if (!apiKey) {
    throw new Error('GEMINI_API_KEY is not configured on this server.');
  }
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
  const generationConfig = { temperature: 0.2 };
  if (thinkingLevel) generationConfig.thinkingConfig = { thinkingLevel };
  const payload = {
    systemInstruction: { parts: [{ text: systemInstruction }] },
    contents,
    generationConfig,
  };
  if (tools) payload.tools = tools;

  const resp = await fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    signal,
  });
  const json = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    throw new Error(json?.error?.message || `Gemini API (${model}) HTTP ${resp.status}`);
  }
  return json;
}

async function askThinker({ serial, size, goal, question, screen, signal }) {
  const s = screen || (await captureScreenForModel(serial));
  const sys = [
    `You are ${THINK_MODEL}, the deep-thinking planner and visual analyst for an Android phone controller (${size.width}x${size.height} px).`,
    `Another fast model (${FAST_MODEL}) executes the actual taps, swipes, typing, and app launches.`,
    `Give a crisp, concrete plan or answer (max 6 short bullets) referencing exact visible labels or [x, y] coordinates when helpful.`,
    `If the user's request involves an irreversible action (buying, sending a message, deleting), explicitly instruct the executor to stop and ask the user for confirmation first.`,
  ].join('\n');
  const userParts = [
    { text: `User goal: ${goal}\nQuestion/Task for you: ${question}` },
    { inlineData: { mimeType: 'image/jpeg', data: s.jpegBase64 } },
    { text: `Current screen (${size.width}x${size.height}): focused=${s.ui.focused || 'unknown'}\nUI elements: ${JSON.stringify(s.ui.elements)}` },
  ];
  const resp = await callGemini({
    model: THINK_MODEL,
    contents: [{ role: 'user', parts: userParts }],
    systemInstruction: sys,
    signal,
  });
  const parts = resp?.candidates?.[0]?.content?.parts || [];
  return parts
    .filter((p) => typeof p.text === 'string' && !p.thought)
    .map((p) => p.text)
    .join('\n')
    .trim();
}

const chatSessions = new Map();
const activeChatControllers = new Map();

function sanitizeHistory(contents) {
  while (contents.length > 0) {
    const last = contents[contents.length - 1];
    if (last.role === 'user') {
      contents.pop();
      continue;
    }
    if (last.role === 'model' && Array.isArray(last.parts) && last.parts.some((p) => p.functionCall)) {
      contents.pop();
      continue;
    }
    break;
  }
}

function trimOldImages(contents, keepLastImages = 3) {
  let seen = 0;
  for (let i = contents.length - 1; i >= 0; i--) {
    const parts = contents[i]?.parts;
    if (!Array.isArray(parts)) continue;
    for (let j = parts.length - 1; j >= 0; j--) {
      if (parts[j]?.inlineData) {
        seen++;
        if (seen > keepLastImages) {
          parts.splice(j, 1, { text: '[Earlier screenshot omitted to save context]' });
        }
      } else if (Array.isArray(parts[j]?.functionResponse?.parts)) {
        const frParts = parts[j].functionResponse.parts;
        for (let k = frParts.length - 1; k >= 0; k--) {
          if (frParts[k]?.inlineData) {
            seen++;
            if (seen > keepLastImages) {
              frParts.splice(k, 1);
            }
          }
        }
        if (frParts.length === 0) delete parts[j].functionResponse.parts;
      }
    }
  }
}

async function captureScreenForModel(serial) {
  const [png, ui] = await Promise.all([capturePng(serial), getUiSummary(serial)]);
  const jpeg = await pngToJpeg(png, 540);
  return { jpegBase64: jpeg.toString('base64'), ui };
}

// --- Live Stream Broadcaster (Binary WebSocket + SSE + MJPEG) ---

const streams = new Map();

function writeMjpegFrame(res, jpegBuf) {
  if (res.writableEnded || res.destroyed) return;
  const header = `Content-Type: image/jpeg\r\nContent-Length: ${jpegBuf.length}\r\n\r\n`;
  res.write(header);
  res.write(jpegBuf);
  res.write(`\r\n--${BOUNDARY}\r\n`);
}

function sendWsBinary(socket, payload) {
  if (socket.destroyed || !socket.writable) return;
  if (socket.writableLength > 512 * 1024) return;
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.allocUnsafe(2);
    header[0] = 0x82;
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.allocUnsafe(4);
    header[0] = 0x82;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = 0x82;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  socket.write(header);
  socket.write(payload);
}

function getOrCreateStream(serial, width, height) {
  let state = streams.get(serial);
  if (state) return state;

  const targetW = Math.max(240, Math.round(Math.min(width, 640) / 16) * 16);
  const targetH = Math.max(240, Math.round((height * (targetW / width)) / 16) * 16);

  state = {
    serial,
    sizeStr: `${targetW}x${targetH}`,
    clients: new Set(),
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

  const hasViewers = () =>
    state.clients.size > 0 || state.sseClients.size > 0 || state.wsClients.size > 0;

  const broadcast = (jpegBuf) => {
    const now = Date.now();
    if (now - state.lastBroadcastAt < 30) return;
    state.lastBroadcastAt = now;
    state.lastFrame = jpegBuf;
    for (const sock of state.wsClients) {
      try {
        sendWsBinary(sock, jpegBuf);
      } catch {
        state.wsClients.delete(sock);
      }
    }
    for (const res of state.clients) {
      try {
        writeMjpegFrame(res, jpegBuf);
      } catch {
        state.clients.delete(res);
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
      '--bit-rate=6000000',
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
      '-q:v', '3',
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

    const onExit = () => {
      if (state.adbProc !== adbProc) return;
      stopProcs();
      if (!state.stopped && hasViewers()) {
        state.restartTimer = setTimeout(startPipeline, 300);
      }
    };
    adbProc.on('close', onExit);
    ffProc.on('close', onExit);
  };

  state.startPipeline = startPipeline;
  state.cleanup = () => {
    state.stopped = true;
    stopProcs();
    streams.delete(serial);
  };

  return state;
}

// --- HTTP Server ---

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);

    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
      const indexHtml = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(indexHtml);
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
      const serial = url.searchParams.get('serial') || '';
      const width = Number(url.searchParams.get('w')) || 960;
      const height = Number(url.searchParams.get('h')) || 2142;
      if (!VALID_SERIAL.test(serial)) return sendJson(res, 400, { error: 'Invalid serial' });

      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-store',
        'X-Accel-Buffering': 'no',
        'Connection': 'keep-alive',
      });
      res.write(': connected\n\n');

      const state = getOrCreateStream(serial, width, height);
      const wasEmpty =
        state.clients.size === 0 && state.sseClients.size === 0 && state.wsClients.size === 0;
      state.sseClients.add(res);

      const ping = setInterval(() => {
        if (!res.writableEnded && !res.destroyed) res.write(': ping\n\n');
      }, 15000);

      req.on('close', () => {
        clearInterval(ping);
        state.sseClients.delete(res);
        if (state.clients.size === 0 && state.sseClients.size === 0 && state.wsClients.size === 0) {
          setTimeout(() => {
            if (state.clients.size === 0 && state.sseClients.size === 0 && state.wsClients.size === 0) {
              state.cleanup();
            }
          }, 2000);
        }
      });

      if (state.lastFrame) {
        res.write(`data: ${state.lastFrame.toString('base64')}\n\n`);
      } else {
        capturePng(serial)
          .then((png) => pngToJpeg(png, 640))
          .then((jpeg) => {
            if (!state.lastFrame) state.lastFrame = jpeg;
            if (!res.writableEnded && !res.destroyed) {
              res.write(`data: ${jpeg.toString('base64')}\n\n`);
            }
          })
          .catch(() => {});
      }

      if (wasEmpty) state.startPipeline();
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
      if (sessionId) {
        activeChatControllers.get(sessionId)?.abort();
        activeChatControllers.delete(sessionId);
        chatSessions.delete(sessionId);
      }
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === 'POST' && url.pathname === '/api/chat/stop') {
      const { sessionId } = await readJsonBody(req);
      if (sessionId) {
        activeChatControllers.get(sessionId)?.abort();
        activeChatControllers.delete(sessionId);
      }
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === 'POST' && url.pathname === '/api/chat') {
      const { serial, message, sessionId = 'default', maxSteps = 12, mode = 'hybrid' } = await readJsonBody(req);
      if (!VALID_SERIAL.test(serial || '')) return sendJson(res, 400, { error: 'Invalid serial' });
      if (typeof message !== 'string' || !message.trim()) {
        return sendJson(res, 400, { error: 'Message is required' });
      }

      activeChatControllers.get(sessionId)?.abort();
      const ac = new AbortController();
      activeChatControllers.set(sessionId, ac);

      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-store',
        'X-Accel-Buffering': 'no',
        'Connection': 'keep-alive',
      });

      const sendEvent = (event) => {
        if (!res.writableEnded && !res.destroyed) {
          res.write(`data: ${JSON.stringify(event)}\n\n`);
        }
      };

      req.on('close', () => ac.abort());

      try {
        const size = await getDeviceSize(serial);
        const execMode = ['hybrid', 'fast', 'think'].includes(mode) ? mode : 'hybrid';
        const activeModel = execMode === 'think' ? THINK_MODEL : FAST_MODEL;
        const allowThinkTool = execMode === 'hybrid';

        const systemInstruction = [
          `You are an AI phone controller (${activeModel}) driving the user's Android phone (${serial}, resolution ${size.width}x${size.height} px) via Pixel Web Remote.`,
          `Use the provided tools to inspect the screen, tap, swipe, type, press keys, or launch apps to fulfill the user's request quickly and accurately.`,
          `Always use exact device pixel coordinates (0..${size.width} for x, 0..${size.height} for y). Prefer the exact center [x, y] coordinates from the UI elements list when available.`,
          allowThinkTool
            ? `You are the fast action executor (${FAST_MODEL}). You also have a 'consult_thinker' tool backed by ${THINK_MODEL}: call it whenever you need complex planning, multi-item comparison, deep visual/text analysis, or if an action fails / you feel unsure.`
            : '',
          `SAFETY RULE: Never complete irreversible actions (sending messages/emails, making purchases/payments, posting publicly, deleting accounts/data) without first asking the user for confirmation in chat.`,
          `Keep your replies concise and clearly report what you saw or did.`,
        ].filter(Boolean).join('\n');

        let contents = chatSessions.get(sessionId);
        if (!contents) {
          contents = [];
          chatSessions.set(sessionId, contents);
        }
        sanitizeHistory(contents);

        sendEvent({ type: 'status', text: 'Capturing current screen…' });
        let latestScreen = await captureScreenForModel(serial);
        if (ac.signal.aborted) return;

        let planText = '';
        if (execMode === 'hybrid' && shouldPlanUpfront(message)) {
          sendEvent({ type: 'status', text: `Planning with ${THINK_MODEL}…` });
          planText = await askThinker({
            serial,
            size,
            goal: message.trim(),
            question: 'Analyze the screen and give a concise step-by-step plan (or direct answer if no phone action is needed) for the fast executor.',
            screen: latestScreen,
            signal: ac.signal,
          });
          if (ac.signal.aborted) return;
          if (planText) sendEvent({ type: 'think', model: THINK_MODEL, text: planText });
        }

        const userText = planText
          ? `${message.trim()}\n\n[Plan from ${THINK_MODEL}]:\n${planText}\n\nExecute the plan using the phone tools (or reply directly if no actions are needed).`
          : message.trim();

        contents.push({
          role: 'user',
          parts: [
            { text: userText },
            { inlineData: { mimeType: 'image/jpeg', data: latestScreen.jpegBase64 } },
            {
              text: `Current screen info (${size.width}x${size.height}): focused=${latestScreen.ui.focused || 'unknown'}\nVisible UI elements (center [x,y]): ${JSON.stringify(latestScreen.ui.elements)}`,
            },
          ],
        });

        const stepsLimit = Math.min(20, Math.max(1, Number(maxSteps) || 12));

        for (let step = 0; step < stepsLimit; step++) {
          if (ac.signal.aborted) break;
          trimOldImages(contents, 3);
          sendEvent({
            type: 'status',
            text: step === 0 ? `Acting with ${activeModel}…` : `Step ${step + 1} (${activeModel})…`,
          });

          const response = await callGemini({
            model: activeModel,
            contents,
            systemInstruction,
            tools: getToolsForMode(allowThinkTool),
            thinkingLevel: execMode === 'think' ? undefined : 'LOW',
            signal: ac.signal,
          });
          if (ac.signal.aborted) break;
          const candidate = response?.candidates?.[0];
          const modelContent = candidate?.content;
          if (!modelContent || !Array.isArray(modelContent.parts)) {
            throw new Error(`Empty response from ${activeModel}`);
          }

          contents.push(modelContent);

          const functionCalls = [];
          const textParts = [];
          for (const part of modelContent.parts) {
            if (part.functionCall) functionCalls.push(part.functionCall);
            else if (typeof part.text === 'string' && !part.thought) textParts.push(part.text);
          }

          if (textParts.length && functionCalls.length > 0) {
            sendEvent({ type: 'thought', model: activeModel, text: textParts.join('\n').trim() });
          }

          if (functionCalls.length === 0) {
            const finalReply = textParts.join('\n').trim() || 'Done.';
            sendEvent({ type: 'assistant', model: activeModel, text: finalReply });
            break;
          }

          const responseParts = [];
          let needsScreenCapture = false;

          for (const fc of functionCalls) {
            if (ac.signal.aborted) break;
            const name = fc.name;
            const args = fc.args || {};
            sendEvent({ type: 'tool', model: activeModel, name, args });

            let result;
            try {
              if (name === 'consult_thinker') {
                sendEvent({ type: 'status', text: `Consulting ${THINK_MODEL}…` });
                const advice = await askThinker({
                  serial,
                  size,
                  goal: message.trim(),
                  question: args.question || 'What should we do next?',
                  screen: latestScreen,
                  signal: ac.signal,
                });
                sendEvent({ type: 'think', model: THINK_MODEL, text: advice });
                result = { ok: true, advice };
              } else if (name === 'get_screen') {
                needsScreenCapture = true;
                result = { ok: true, width: size.width, height: size.height };
              } else if (name === 'tap') {
                result = { ok: true, ...(await doTap(serial, args.x, args.y)) };
                await sleep(600);
                needsScreenCapture = true;
              } else if (name === 'swipe') {
                result = { ok: true, ...(await doSwipe(serial, args.x1, args.y1, args.x2, args.y2, args.duration_ms)) };
                await sleep(600);
                needsScreenCapture = true;
              } else if (name === 'type_text') {
                result = { ok: true, ...(await doText(serial, args.text)) };
                if (args.press_enter) {
                  await sleep(150);
                  await doKey(serial, 'KEYCODE_ENTER');
                }
                await sleep(500);
                needsScreenCapture = true;
              } else if (name === 'press_key') {
                result = { ok: true, ...(await doKey(serial, args.keycode)) };
                await sleep(500);
                needsScreenCapture = true;
              } else if (name === 'list_apps') {
                const apps = await getLaunchableApps(serial);
                result = { ok: true, apps };
              } else if (name === 'launch_app') {
                result = { ok: true, ...(await doLaunch(serial, args.package_name)) };
                await sleep(1100);
                needsScreenCapture = true;
              } else if (name === 'wait') {
                const sec = Math.min(5, Math.max(0.5, Number(args.seconds) || 1));
                await sleep(sec * 1000);
                result = { ok: true, waited_seconds: sec };
                needsScreenCapture = true;
              } else {
                result = { ok: false, error: `Unknown tool: ${name}` };
              }
            } catch (toolErr) {
              result = { ok: false, error: toolErr?.message || String(toolErr) };
            }

            sendEvent({ type: 'tool_result', name, ok: Boolean(result.ok), error: result.error });
            responseParts.push({
              functionResponse: { name, response: result },
            });
          }

          if (ac.signal.aborted) break;

          if (needsScreenCapture && responseParts.length > 0) {
            sendEvent({ type: 'status', text: 'Inspecting updated screen…' });
            latestScreen = await captureScreenForModel(serial);
            const lastFr = responseParts[responseParts.length - 1].functionResponse;
            lastFr.response = {
              ...lastFr.response,
              screen_size: `${size.width}x${size.height}`,
              focused_window: latestScreen.ui.focused || 'unknown',
              ui_elements: latestScreen.ui.elements,
            };
            lastFr.parts = [
              { inlineData: { mimeType: 'image/jpeg', data: latestScreen.jpegBase64 } },
            ];
          }

          contents.push({ role: 'user', parts: responseParts });

          if (step === stepsLimit - 1) {
            sendEvent({ type: 'assistant', model: activeModel, text: `Stopped after reaching the ${stepsLimit}-step limit. Send another message to continue.` });
          }
        }
      } catch (err) {
        if (!ac.signal.aborted) {
          sendEvent({ type: 'error', text: err?.message || String(err) });
        } else {
          sendEvent({ type: 'status', text: 'Stopped.' });
        }
      } finally {
        if (activeChatControllers.get(sessionId) === ac) {
          activeChatControllers.delete(sessionId);
        }
        sendEvent({ type: 'done' });
        res.end();
      }
      return;
    }

    sendJson(res, 404, { error: 'Not found' });
  } catch (err) {
    sendJson(res, 500, { error: err?.message || String(err) });
  }
});

server.on('upgrade', (req, socket) => {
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
    const wasEmpty =
      state.clients.size === 0 && state.sseClients.size === 0 && state.wsClients.size === 0;
    state.wsClients.add(socket);

    const cleanupSock = () => {
      state.wsClients.delete(socket);
      if (state.clients.size === 0 && state.sseClients.size === 0 && state.wsClients.size === 0) {
        setTimeout(() => {
          if (state.clients.size === 0 && state.sseClients.size === 0 && state.wsClients.size === 0) {
            state.cleanup();
          }
        }, 2000);
      }
    };
    socket.on('close', cleanupSock);
    socket.on('error', cleanupSock);
    socket.on('data', () => {});

    if (state.lastFrame) {
      sendWsBinary(socket, state.lastFrame);
    } else {
      capturePng(serial)
        .then((png) => pngToJpeg(png, 640))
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
});

server.listen(PORT, HOST, () => {
  console.log(`Pixel Web Remote listening on http://${HOST}:${PORT} (fast: ${FAST_MODEL}, think: ${THINK_MODEL})`);
});
