import { renderMarkdown } from './markdown.js';

const TOKEN_KEY = 'agentd_jtui_token';
const MAX_STEPS_KEY = 'android_remote_max_steps';
const SESSION_ID_KEY = 'android_remote_session_id';
const CHAT_LOG_KEY = 'android_remote_chat_log';
const MAX_SAVED_LOG_ITEMS = 200;
const API_BASE = location.pathname.endsWith('/') ? `${location.pathname}api` : `${location.pathname}/api`;

const KEY_MAP = {
  Backspace: 'KEYCODE_DEL',
  Delete: 'KEYCODE_FORWARD_DEL',
  Enter: 'KEYCODE_ENTER',
  Escape: 'KEYCODE_BACK',
  Tab: 'KEYCODE_TAB',
  ArrowUp: 'KEYCODE_DPAD_UP',
  ArrowDown: 'KEYCODE_DPAD_DOWN',
  ArrowLeft: 'KEYCODE_DPAD_LEFT',
  ArrowRight: 'KEYCODE_DPAD_RIGHT',
};

const $ = (id) => document.getElementById(id);
const stage = $('stage');
const screenImg = $('screenImg');
const screenCanvas = $('screenCanvas');
const screenCtx = screenCanvas.getContext('2d');
const fxCanvas = $('fxCanvas');
const fxCtx = fxCanvas.getContext('2d');
const deviceSelect = $('deviceSelect');
const toggleConnectBtn = $('toggleConnectBtn');
const stageOverlay = $('stageOverlay');
const overlayTitle = $('overlayTitle');
const overlaySub = $('overlaySub');
const appSelect = $('appSelect');
const statusBadge = $('statusBadge');
const statusText = $('statusText');
const modelBadge = $('modelBadge');
const statusLine = $('statusLine');
const textInput = $('textInput');
const modeLiveBtn = $('modeLiveBtn');
const modeSnapBtn = $('modeSnapBtn');
const directKeyBtn = $('directKeyBtn');
const directKeyLabel = $('directKeyLabel');
const authBar = $('authBar');
const tokenInput = $('tokenInput');
const authErr = $('authErr');
const chatLog = $('chatLog');
const chatInput = $('chatInput');
const chatSendBtn = $('chatSendBtn');
const chatStopBtn = $('chatStopBtn');
const chatStatus = $('chatStatus');
const queueBar = $('queueBar');
const maxStepsInput = $('maxStepsInput');

function loadOrCreateSessionId() {
  try {
    const existing = localStorage.getItem(SESSION_ID_KEY);
    if (existing) return existing;
    const created = 'sess-' + Math.random().toString(36).slice(2, 10);
    localStorage.setItem(SESSION_ID_KEY, created);
    return created;
  } catch {
    return 'sess-' + Math.random().toString(36).slice(2, 10);
  }
}

let sessionId = loadOrCreateSessionId();
let savedChatItems = [];
let bearerToken = '';
let devices = [];
let activeDevice = null;
let manuallyDisconnected = false;
let devicePollTimer = null;
let streamMode = 'live';
let snapTimer = null;
let streamWs = null;
let wsReconnectTimer = null;
let decodingFrame = false;
let pendingBlob = null;
let lastShotUrl = null;
let directKeys = true;
let pointerStart = null;
let wheelCooldown = 0;
let chatAbort = null;
let stopRequested = false;
let queuedMessages = [];
let chatMode = 'hybrid';
let keyQueue = Promise.resolve();
let pendingChars = '';
let charFlushTimer = null;

$('themeToggleBtn').addEventListener('click', () => document.documentElement.classList.toggle('dark'));
const setStatus = (msg) => { statusLine.textContent = msg; };

function showOverlay(title, sub) {
  overlayTitle.textContent = title;
  overlaySub.textContent = sub;
  stageOverlay.classList.remove('hidden');
}

function hideOverlay() {
  stageOverlay.classList.add('hidden');
}

function syncConnectButton() {
  if (manuallyDisconnected) {
    toggleConnectBtn.textContent = 'Connect';
    toggleConnectBtn.classList.add('btn-primary');
    toggleConnectBtn.classList.remove('btn-outline');
  } else {
    toggleConnectBtn.textContent = 'Disconnect';
    toggleConnectBtn.classList.remove('btn-primary');
    toggleConnectBtn.classList.add('btn-outline');
  }
}

function startDevicePolling() {
  if (devicePollTimer) return;
  devicePollTimer = setInterval(() => {
    if (bearerToken) refreshDevices({ silent: true });
  }, 3000);
}

function stopDevicePolling() {
  if (devicePollTimer) {
    clearInterval(devicePollTimer);
    devicePollTimer = null;
  }
}

function authHeaders(extra = {}) {
  return bearerToken ? { ...extra, Authorization: `Bearer ${bearerToken}` } : { ...extra };
}

function syncCanvasSize() {
  fxCanvas.width = stage.clientWidth;
  fxCanvas.height = stage.clientHeight;
}
window.addEventListener('resize', syncCanvasSize);

function drawRipple(x, y, color = '250, 250, 250') {
  syncCanvasSize();
  let r = 6;
  let alpha = 0.9;
  const step = () => {
    fxCtx.clearRect(0, 0, fxCanvas.width, fxCanvas.height);
    fxCtx.beginPath();
    fxCtx.arc(x, y, r, 0, Math.PI * 2);
    fxCtx.strokeStyle = `rgba(${color}, ${alpha})`;
    fxCtx.lineWidth = 2.5;
    fxCtx.stroke();
    r += 3;
    alpha -= 0.08;
    if (alpha > 0) requestAnimationFrame(step);
    else fxCtx.clearRect(0, 0, fxCanvas.width, fxCanvas.height);
  };
  requestAnimationFrame(step);
}

function drawDragLine(x1, y1, x2, y2, color = '250, 250, 250') {
  syncCanvasSize();
  fxCtx.clearRect(0, 0, fxCanvas.width, fxCanvas.height);
  fxCtx.beginPath();
  fxCtx.moveTo(x1, y1);
  fxCtx.lineTo(x2, y2);
  fxCtx.strokeStyle = `rgba(${color}, 0.85)`;
  fxCtx.lineWidth = 2.5;
  fxCtx.lineCap = 'round';
  fxCtx.stroke();
}

function toDeviceCoords(clientX, clientY) {
  const rect = stage.getBoundingClientRect();
  const nx = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
  const ny = Math.max(0, Math.min(1, (clientY - rect.top) / rect.height));
  return {
    x: Math.round(nx * activeDevice.width),
    y: Math.round(ny * activeDevice.height),
    lx: clientX - rect.left,
    ly: clientY - rect.top,
  };
}

function toStageCoords(dx, dy) {
  return {
    lx: (dx / activeDevice.width) * stage.clientWidth,
    ly: (dy / activeDevice.height) * stage.clientHeight,
  };
}

async function postApi(subpath, body) {
  const res = await fetch(`${API_BASE}/${subpath}`, {
    method: 'POST',
    headers: authHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err?.error?.message || err?.error || `HTTP ${res.status}`);
  }
  return res.json();
}

async function fetchScreenshotBlob(serial) {
  const res = await fetch(`${API_BASE}/screenshot?serial=${encodeURIComponent(serial)}&t=${Date.now()}`, {
    headers: authHeaders(),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.blob();
}

async function showOneScreenshot(serial) {
  try {
    const blob = await fetchScreenshotBlob(serial);
    const url = URL.createObjectURL(blob);
    if (lastShotUrl) URL.revokeObjectURL(lastShotUrl);
    lastShotUrl = url;
    screenImg.src = url;
  } catch {}
}

function stopStream() {
  if (snapTimer) { clearInterval(snapTimer); snapTimer = null; }
  if (wsReconnectTimer) { clearTimeout(wsReconnectTimer); wsReconnectTimer = null; }
  if (streamWs) { streamWs.onclose = null; streamWs.onerror = null; streamWs.close(); streamWs = null; }
  pendingBlob = null;
  decodingFrame = false;
  screenCanvas.style.display = 'none';
  screenImg.style.display = 'block';
}

async function renderBlob(blob) {
  if (decodingFrame) { pendingBlob = blob; return; }
  decodingFrame = true;
  try {
    const bmp = await createImageBitmap(blob);
    if (screenCanvas.width !== bmp.width || screenCanvas.height !== bmp.height) {
      screenCanvas.width = bmp.width;
      screenCanvas.height = bmp.height;
    }
    screenCanvas.style.display = 'block';
    screenImg.style.display = 'none';
    screenCtx.drawImage(bmp, 0, 0);
    bmp.close();
  } catch {
    // Ignore transient partial frame.
  } finally {
    decodingFrame = false;
    if (pendingBlob) {
      const next = pendingBlob;
      pendingBlob = null;
      renderBlob(next);
    }
  }
}

function startStream() {
  stopStream();
  if (!activeDevice || !bearerToken) return;
  stage.style.aspectRatio = `${activeDevice.width} / ${activeDevice.height}`;
  syncCanvasSize();

  if (streamMode === 'live') {
    showOneScreenshot(activeDevice.serial);
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const q = new URLSearchParams({
      serial: activeDevice.serial,
      w: String(activeDevice.width),
      h: String(activeDevice.height),
    });
    let frameCount = 0;
    let lastFpsTick = performance.now();
    let wsOpened = false;

    streamWs = new WebSocket(`${proto}//${location.host}${API_BASE}/stream-ws?${q}`, ['agentd', `bearer.${bearerToken}`]);
    streamWs.binaryType = 'blob';
    streamWs.onopen = () => {
      wsOpened = true;
      setStatus(`Live · ${activeDevice.width}×${activeDevice.height}`);
    };
    streamWs.onmessage = (e) => {
      if (typeof e.data === 'string') {
        try {
          const msg = JSON.parse(e.data);
          if (msg.type === 'device_disconnected') {
            showOverlay('Phone disconnected', 'Plug in your Android device via USB to reconnect automatically.');
            statusText.textContent = 'Disconnected';
            statusBadge.classList.add('offline');
            setStatus('Waiting for device…');
            refreshDevices({ silent: true });
          }
        } catch {}
        return;
      }
      if (e.data instanceof Blob) {
        hideOverlay();
        renderBlob(e.data);
        frameCount++;
        const now = performance.now();
        if (now - lastFpsTick >= 1000) {
          const fps = Math.round((frameCount * 1000) / (now - lastFpsTick));
          setStatus(`Live · ${fps} fps · ${activeDevice.width}×${activeDevice.height}`);
          frameCount = 0;
          lastFpsTick = now;
        }
      }
    };
    streamWs.onerror = () => {
      if (!wsOpened && streamMode === 'live') {
        streamMode = 'snap';
        modeSnapBtn.classList.add('active');
        modeLiveBtn.classList.remove('active');
        startStream();
      }
    };
    streamWs.onclose = () => {
      if (wsOpened && streamMode === 'live' && activeDevice && bearerToken) {
        setStatus('Reconnecting stream…');
        wsReconnectTimer = setTimeout(startStream, 1500);
      }
    };
  } else {
    showOneScreenshot(activeDevice.serial);
    snapTimer = setInterval(() => activeDevice && showOneScreenshot(activeDevice.serial), 1000);
    setStatus(`Snapshot · ${activeDevice.width}×${activeDevice.height}`);
  }
}

async function loadApps() {
  if (!activeDevice || !bearerToken) return;
  appSelect.innerHTML = '<option value="">Loading apps…</option>';
  try {
    const res = await fetch(`${API_BASE}/apps?serial=${encodeURIComponent(activeDevice.serial)}`, {
      headers: authHeaders(),
    });
    const { apps } = await res.json();
    appSelect.innerHTML = '<option value="">Launch an app…</option>' +
      (apps || []).map((p) => `<option value="${p}">${p}</option>`).join('');
  } catch {
    appSelect.innerHTML = '<option value="">Failed to load apps</option>';
  }
}

async function refreshDevices({ silent = false } = {}) {
  if (!bearerToken) return;
  if (!silent) authErr.textContent = '';
  try {
    const res = await fetch(`${API_BASE}/devices`, { headers: authHeaders() });
    if (res.status === 401 || res.status === 403) {
      stopDevicePolling();
      authBar.classList.remove('hidden');
      authErr.textContent = 'Invalid or insufficient token (needs exec or admin scope).';
      statusText.textContent = 'Unauthorized';
      statusBadge.classList.add('offline');
      return;
    }
    const data = await res.json();
    authBar.classList.add('hidden');
    startDevicePolling();
    try { localStorage.setItem(TOKEN_KEY, bearerToken); } catch {}
    if (data.fastModel && data.thinkModel) {
      modelBadge.textContent = `${data.fastModel.replace('gemini-', '')} + ${data.thinkModel.replace('gemini-', '')}`;
    }

    const allDevices = data.devices || [];
    const onlineDevices = allDevices.filter((d) => !d.state || d.state === 'device');
    const unauthorizedDevice = allDevices.find((d) => d.state === 'unauthorized');
    const prevSerial = activeDevice?.serial || '';

    devices = onlineDevices;
    const desiredSelection = onlineDevices.some((d) => d.serial === deviceSelect.value)
      ? deviceSelect.value
      : (onlineDevices[0]?.serial || '');
    const listSignature = onlineDevices.map((d) => `${d.serial}:${d.model}`).join('|');
    if (deviceSelect.dataset.sig !== listSignature) {
      deviceSelect.dataset.sig = listSignature;
      deviceSelect.innerHTML = onlineDevices.length
        ? onlineDevices.map((d) => `<option value="${d.serial}">${d.model} (${d.serial})</option>`).join('')
        : '<option value="">No ADB devices</option>';
      if (desiredSelection) deviceSelect.value = desiredSelection;
    }

    syncConnectButton();
    if (manuallyDisconnected) {
      if (activeDevice) {
        activeDevice = null;
        stopStream();
      }
      statusText.textContent = 'Disconnected';
      statusBadge.classList.add('offline');
      showOverlay('Phone disconnected', 'Click Connect to resume viewing and controlling your phone.');
      setStatus(onlineDevices.length ? `${onlineDevices[0].model} ready` : 'Waiting for USB device…');
      return;
    }

    const nextDevice = onlineDevices.find((d) => d.serial === deviceSelect.value) || onlineDevices[0] || null;
    if (nextDevice) {
      const changed = !activeDevice || activeDevice.serial !== nextDevice.serial;
      activeDevice = nextDevice;
      statusText.textContent = 'Connected';
      statusBadge.classList.remove('offline');
      hideOverlay();
      if (changed) {
        startStream();
        loadApps();
      }
    } else {
      if (activeDevice || prevSerial) {
        activeDevice = null;
        stopStream();
      }
      if (unauthorizedDevice) {
        statusText.textContent = 'Unauthorized';
        statusBadge.classList.add('offline');
        showOverlay('Authorize USB debugging', `Tap "Allow" on your phone (${unauthorizedDevice.serial}) to connect.`);
        setStatus('Waiting for USB authorization…');
      } else {
        statusText.textContent = 'Disconnected';
        statusBadge.classList.add('offline');
        showOverlay('No phone connected', 'Plug in an Android device via USB to connect automatically.');
        setStatus('Waiting for USB device…');
      }
    }
  } catch (e) {
    if (!silent) {
      statusText.textContent = 'Error';
      statusBadge.classList.add('offline');
      setStatus(e.message);
    }
  }
}

toggleConnectBtn.addEventListener('click', () => {
  manuallyDisconnected = !manuallyDisconnected;
  syncConnectButton();
  if (manuallyDisconnected) {
    activeDevice = null;
    stopStream();
    statusText.textContent = 'Disconnected';
    statusBadge.classList.add('offline');
    showOverlay('Phone disconnected', 'Click Connect to resume viewing and controlling your phone.');
    setStatus('Disconnected');
  } else {
    refreshDevices();
  }
});

function connectWithToken(raw) {
  const t = (raw || '').trim();
  if (!t) { authErr.textContent = 'Enter a bearer token.'; return; }
  bearerToken = t;
  refreshDevices();
}

$('connectTokenBtn').addEventListener('click', () => connectWithToken(tokenInput.value));
tokenInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') { e.preventDefault(); connectWithToken(tokenInput.value); }
});
$('forgetTokenBtn').addEventListener('click', () => {
  bearerToken = '';
  tokenInput.value = '';
  try { localStorage.removeItem(TOKEN_KEY); } catch {}
  stopDevicePolling();
  stopStream();
  activeDevice = null;
  statusText.textContent = 'Locked';
  statusBadge.classList.add('offline');
  authBar.classList.remove('hidden');
});

// --- Chat ---

function saveChatItems() {
  try {
    localStorage.setItem(CHAT_LOG_KEY, JSON.stringify(savedChatItems.slice(-MAX_SAVED_LOG_ITEMS)));
  } catch {}
}

function renderMsgElement(cls, text) {
  const div = document.createElement('div');
  if (cls === 'assistant' || cls === 'think') {
    div.className = `msg ${cls} md`;
    div.innerHTML = renderMarkdown(text);
  } else {
    div.className = `msg ${cls}`;
    div.textContent = text;
  }
  chatLog.appendChild(div);
  chatLog.scrollTop = chatLog.scrollHeight;
  return div;
}

function renderToolPillElement(name, args, model) {
  const div = document.createElement('div');
  div.className = 'tool-pill';
  const argStr = Object.entries(args || {}).map(([k, v]) => `${k}=${JSON.stringify(v)}`).join(', ');
  const tag = model ? `[${model.replace('gemini-', '')}] ` : '';
  div.textContent = `${tag}${name}(${argStr})`;
  chatLog.appendChild(div);
  chatLog.scrollTop = chatLog.scrollHeight;
}

function appendMsg(cls, text) {
  savedChatItems.push({ kind: 'msg', cls, text });
  saveChatItems();
  return renderMsgElement(cls, text);
}

function appendToolPill(name, args, model) {
  savedChatItems.push({ kind: 'tool', name, args, model });
  saveChatItems();
  renderToolPillElement(name, args, model);
}

function restoreChatHistory() {
  try {
    const raw = localStorage.getItem(CHAT_LOG_KEY);
    if (!raw) return;
    const items = JSON.parse(raw);
    if (!Array.isArray(items) || items.length === 0) return;
    savedChatItems = items.slice(-MAX_SAVED_LOG_ITEMS);
    chatLog.innerHTML = '';
    for (const item of savedChatItems) {
      if (item.kind === 'tool') renderToolPillElement(item.name, item.args, item.model);
      else if (item.kind === 'msg') renderMsgElement(item.cls, item.text);
    }
  } catch {}
}

restoreChatHistory();

document.querySelectorAll('#modeBar button').forEach((btn) => {
  btn.addEventListener('click', () => {
    chatMode = btn.dataset.mode;
    document.querySelectorAll('#modeBar button').forEach((b) => b.classList.toggle('active', b === btn));
  });
});

function renderQueue() {
  if (!queuedMessages.length) {
    queueBar.classList.add('hidden');
    queueBar.innerHTML = '';
    return;
  }
  queueBar.classList.remove('hidden');
  queueBar.innerHTML = '';
  queuedMessages.forEach((msg, idx) => {
    const pill = document.createElement('span');
    pill.className = 'queue-pill';
    const label = document.createElement('span');
    label.className = 'queue-pill-label';
    label.textContent = idx === 0 ? 'Next' : `#${idx + 1}`;
    const text = document.createElement('span');
    text.className = 'queue-pill-text';
    text.textContent = msg;
    text.title = msg;
    const remove = document.createElement('button');
    remove.className = 'queue-pill-remove';
    remove.type = 'button';
    remove.textContent = '×';
    remove.title = 'Remove queued message';
    remove.addEventListener('click', () => {
      queuedMessages.splice(idx, 1);
      renderQueue();
    });
    pill.append(label, text, remove);
    queueBar.appendChild(pill);
  });
}

function setChatBusy(busy) {
  chatSendBtn.textContent = busy ? 'Queue' : 'Send';
  chatInput.placeholder = busy
    ? 'Type a follow-up to queue next…'
    : 'Tell Gemini what to do on the phone…';
  chatStopBtn.classList.toggle('hidden', !busy);
  if (!busy) chatStatus.textContent = '';
}

function getMaxSteps() {
  const n = Math.round(Number(maxStepsInput.value));
  const clamped = Number.isFinite(n) ? Math.min(100, Math.max(1, n)) : 100;
  maxStepsInput.value = String(clamped);
  return clamped;
}

maxStepsInput.addEventListener('change', () => {
  const val = getMaxSteps();
  try { localStorage.setItem(MAX_STEPS_KEY, String(val)); } catch {}
});

try {
  const savedSteps = localStorage.getItem(MAX_STEPS_KEY);
  if (savedSteps) maxStepsInput.value = String(Math.min(100, Math.max(1, Number(savedSteps) || 100)));
} catch {}

async function sendChat(overrideText) {
  const text = (overrideText ?? chatInput.value).trim();
  if (!text || !activeDevice || !bearerToken) return;
  if (overrideText == null) chatInput.value = '';

  if (chatAbort) {
    queuedMessages.push(text);
    renderQueue();
    return;
  }

  stopRequested = false;
  appendMsg('user', text);
  setChatBusy(true);
  chatStatus.textContent = 'Starting…';

  const ac = new AbortController();
  chatAbort = ac;
  try {
    const resp = await fetch(`${API_BASE}/chat`, {
      method: 'POST',
      headers: authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        serial: activeDevice.serial,
        message: text,
        sessionId,
        mode: chatMode,
        maxSteps: getMaxSteps(),
      }),
      signal: ac.signal,
    });
    if (!resp.ok) {
      const err = await resp.json().catch(() => ({}));
      throw new Error(err?.error?.message || err?.error || `HTTP ${resp.status}`);
    }
    const reader = resp.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const chunks = buffer.split('\n\n');
      buffer = chunks.pop() || '';
      for (const chunk of chunks) {
        const line = chunk.split('\n').find((l) => l.startsWith('data: '));
        if (!line) continue;
        const evt = JSON.parse(line.slice(6));
        if (evt.type === 'status') chatStatus.textContent = evt.text;
        else if (evt.type === 'think') appendMsg('think', evt.text);
        else if (evt.type === 'thought') appendMsg('assistant', evt.text);
        else if (evt.type === 'tool') {
          appendToolPill(evt.name, evt.args, evt.model);
          if (evt.name === 'tap' && activeDevice) {
            const p = toStageCoords(evt.args.x, evt.args.y);
            drawRipple(p.lx, p.ly, '167, 139, 250');
          } else if (evt.name === 'swipe' && activeDevice) {
            const p1 = toStageCoords(evt.args.x1, evt.args.y1);
            const p2 = toStageCoords(evt.args.x2, evt.args.y2);
            drawDragLine(p1.lx, p1.ly, p2.lx, p2.ly, '167, 139, 250');
            setTimeout(() => fxCtx.clearRect(0, 0, fxCanvas.width, fxCanvas.height), 450);
          }
        } else if (evt.type === 'assistant') appendMsg('assistant', evt.text);
        else if (evt.type === 'error') appendMsg('error', evt.text);
      }
    }
  } catch (err) {
    if (err.name !== 'AbortError') appendMsg('error', err.message || String(err));
  } finally {
    chatAbort = null;
    if (!stopRequested && queuedMessages.length > 0 && activeDevice && bearerToken) {
      const next = queuedMessages.shift();
      renderQueue();
      sendChat(next);
    } else {
      setChatBusy(false);
    }
  }
}

chatSendBtn.addEventListener('click', () => sendChat());
chatInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendChat(); }
});
chatStopBtn.addEventListener('click', async () => {
  stopRequested = true;
  queuedMessages = [];
  renderQueue();
  chatAbort?.abort();
  await postApi('chat/stop', { sessionId }).catch(() => {});
});
$('clearChatBtn').addEventListener('click', async () => {
  stopRequested = true;
  queuedMessages = [];
  renderQueue();
  chatAbort?.abort();
  const prevSession = sessionId;
  await postApi('chat/reset', { sessionId: prevSession }).catch(() => {});
  savedChatItems = [];
  sessionId = 'sess-' + Math.random().toString(36).slice(2, 10);
  try {
    localStorage.removeItem(CHAT_LOG_KEY);
    localStorage.setItem(SESSION_ID_KEY, sessionId);
  } catch {}
  chatLog.innerHTML = '<div class="msg assistant md"><p>Chat cleared. What should I do on the phone?</p></div>';
});
document.querySelectorAll('.chip').forEach((c) => c.addEventListener('click', () => sendChat(c.dataset.prompt)));

// --- Direct Touch, Keyboard & Controls ---

deviceSelect.addEventListener('change', () => {
  activeDevice = devices.find((d) => d.serial === deviceSelect.value) || null;
  startStream();
  loadApps();
});
$('refreshDevicesBtn').addEventListener('click', refreshDevices);
modeLiveBtn.addEventListener('click', () => {
  streamMode = 'live'; modeLiveBtn.classList.add('active'); modeSnapBtn.classList.remove('active'); startStream();
});
modeSnapBtn.addEventListener('click', () => {
  streamMode = 'snap'; modeSnapBtn.classList.add('active'); modeLiveBtn.classList.remove('active'); startStream();
});

stage.addEventListener('pointerdown', (e) => {
  if (document.activeElement && typeof document.activeElement.blur === 'function') {
    document.activeElement.blur();
  }
  if (!activeDevice || !bearerToken) return;
  stage.setPointerCapture(e.pointerId);
  pointerStart = { ...toDeviceCoords(e.clientX, e.clientY), time: Date.now() };
});
stage.addEventListener('pointermove', (e) => {
  if (!pointerStart || !activeDevice) return;
  const cur = toDeviceCoords(e.clientX, e.clientY);
  if (Math.hypot(cur.lx - pointerStart.lx, cur.ly - pointerStart.ly) > 8) {
    drawDragLine(pointerStart.lx, pointerStart.ly, cur.lx, cur.ly);
  }
});
stage.addEventListener('pointerup', async (e) => {
  if (!pointerStart || !activeDevice) return;
  const end = toDeviceCoords(e.clientX, e.clientY);
  const start = pointerStart;
  pointerStart = null;
  fxCtx.clearRect(0, 0, fxCanvas.width, fxCanvas.height);
  const dist = Math.hypot(end.lx - start.lx, end.ly - start.ly);
  try {
    if (dist < 10) {
      drawRipple(end.lx, end.ly);
      setStatus(`Tap (${end.x}, ${end.y})`);
      await postApi('tap', { serial: activeDevice.serial, x: end.x, y: end.y });
    } else {
      const duration = Math.min(800, Math.max(120, Date.now() - start.time));
      setStatus(`Swipe (${start.x},${start.y}) → (${end.x},${end.y})`);
      await postApi('swipe', { serial: activeDevice.serial, x1: start.x, y1: start.y, x2: end.x, y2: end.y, duration });
    }
  } catch (err) { setStatus(`Error: ${err.message}`); }
});

stage.addEventListener('wheel', async (e) => {
  if (!activeDevice || !bearerToken) return;
  e.preventDefault();
  const now = Date.now();
  if (now - wheelCooldown < 280) return;
  wheelCooldown = now;
  const cx = Math.round(activeDevice.width / 2);
  const cy = Math.round(activeDevice.height / 2);
  const delta = Math.round(activeDevice.height * 0.25);
  const y2 = e.deltaY > 0 ? cy - delta : cy + delta;
  try {
    await postApi('swipe', { serial: activeDevice.serial, x1: cx, y1: cy, x2: cx, y2, duration: 220 });
  } catch (err) { setStatus(`Error: ${err.message}`); }
}, { passive: false });

document.querySelectorAll('[data-key]').forEach((btn) => {
  btn.addEventListener('click', async () => {
    if (!activeDevice || !bearerToken) return;
    const keycode = btn.dataset.key;
    setStatus(`Key ${keycode}`);
    try { await postApi('key', { serial: activeDevice.serial, keycode }); }
    catch (err) { setStatus(`Error: ${err.message}`); }
  });
});

async function sendText() {
  if (!activeDevice || !bearerToken || !textInput.value) return;
  const text = textInput.value;
  textInput.value = '';
  setStatus(`Typing "${text}"`);
  try { await postApi('text', { serial: activeDevice.serial, text }); }
  catch (err) { setStatus(`Error: ${err.message}`); }
}
$('sendTextBtn').addEventListener('click', sendText);
textInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); sendText(); } });

directKeyBtn.addEventListener('click', () => {
  directKeys = !directKeys;
  directKeyLabel.textContent = `Keys: ${directKeys ? 'On' : 'Off'}`;
  directKeyBtn.classList.toggle('btn-active', directKeys);
});

const isPageInputFocused = () => Boolean(document.activeElement && ['INPUT', 'SELECT', 'TEXTAREA'].includes(document.activeElement.tagName));
const enqueuePhoneAction = (fn) => { keyQueue = keyQueue.then(fn).catch((err) => setStatus(`Error: ${err.message}`)); };

function flushPendingChars() {
  if (charFlushTimer) { clearTimeout(charFlushTimer); charFlushTimer = null; }
  if (!pendingChars || !activeDevice) { pendingChars = ''; return; }
  const batch = pendingChars;
  pendingChars = '';
  const serial = activeDevice.serial;
  enqueuePhoneAction(() => postApi('text', { serial, text: batch }));
}

window.addEventListener('keydown', (e) => {
  if (!directKeys || !activeDevice || !bearerToken || isPageInputFocused()) return;
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  const mapped = KEY_MAP[e.key];
  if (mapped) {
    e.preventDefault();
    flushPendingChars();
    const serial = activeDevice.serial;
    enqueuePhoneAction(() => postApi('key', { serial, keycode: mapped }));
    return;
  }
  if (e.key.length === 1) {
    e.preventDefault();
    pendingChars += e.key;
    if (!charFlushTimer) charFlushTimer = setTimeout(flushPendingChars, 40);
  }
});

window.addEventListener('paste', (e) => {
  if (!directKeys || !activeDevice || !bearerToken || isPageInputFocused()) return;
  const text = e.clipboardData?.getData('text');
  if (!text) return;
  e.preventDefault();
  flushPendingChars();
  const serial = activeDevice.serial;
  setStatus(`Pasting (${text.length} chars)`);
  enqueuePhoneAction(() => postApi('text', { serial, text }));
});

$('launchAppBtn').addEventListener('click', async () => {
  if (!activeDevice || !bearerToken || !appSelect.value) return;
  const pkg = appSelect.value;
  setStatus(`Launching ${pkg}`);
  try { await postApi('launch', { serial: activeDevice.serial, pkg }); }
  catch (err) { setStatus(`Error: ${err.message}`); }
});

$('saveShotBtn').addEventListener('click', async () => {
  if (!activeDevice || !bearerToken) return;
  try {
    const blob = await fetchScreenshotBlob(activeDevice.serial);
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${activeDevice.model.replace(/\s+/g, '_')}_${Date.now()}.png`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  } catch {}
});

try {
  const saved = localStorage.getItem(TOKEN_KEY) || '';
  if (saved) {
    tokenInput.value = saved;
    connectWithToken(saved);
  }
} catch {}
