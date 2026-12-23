import fs from 'node:fs';
import path from 'node:path';
import {
  capturePng,
  doKey,
  doLaunch,
  doSwipe,
  doTap,
  doText,
  getDeviceSize,
  getLaunchableApps,
  getUiSummary,
  pngToJpeg,
} from './adb.mjs';
import { FAST_MODEL, ROOT_DIR, THINK_MODEL } from './config.mjs';
import { askThinker, callGemini, getToolsForMode, shouldPlanUpfront } from './gemini.mjs';

const SESSIONS_FILE = path.join(ROOT_DIR, '.chat-sessions.json');
const activeChatControllers = new Map();

export function stripImagesForStorage(contents) {
  return contents.map((turn) => ({
    ...turn,
    parts: (turn.parts || [])
      .map((part) => {
        if (part?.inlineData) return { text: '[Earlier screenshot omitted]' };
        if (Array.isArray(part?.functionResponse?.parts)) {
          const { parts: _drop, ...restFr } = part.functionResponse;
          return { ...part, functionResponse: restFr };
        }
        return part;
      }),
  }));
}

function loadSessionsFromDisk() {
  const map = new Map();
  try {
    const raw = JSON.parse(fs.readFileSync(SESSIONS_FILE, 'utf8'));
    if (raw && typeof raw === 'object') {
      for (const [id, contents] of Object.entries(raw)) {
        if (Array.isArray(contents)) map.set(id, contents);
      }
    }
  } catch {
    // First run or unreadable cache.
  }
  return map;
}

const chatSessions = loadSessionsFromDisk();

function saveSessionsToDisk() {
  try {
    const obj = {};
    for (const [id, contents] of chatSessions.entries()) {
      // Keep last 40 turns per session on disk without base64 screenshots.
      obj[id] = stripImagesForStorage(contents.slice(-40));
    }
    const tmp = `${SESSIONS_FILE}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(obj), { mode: 0o600 });
    fs.renameSync(tmp, SESSIONS_FILE);
  } catch {
    // Best-effort persistence.
  }
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

export function sanitizeHistory(contents) {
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

export function trimOldImages(contents, keepLastImages = 3) {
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
            if (seen > keepLastImages) frParts.splice(k, 1);
          }
        }
        if (frParts.length === 0) delete parts[j].functionResponse.parts;
      }
    }
  }
}

async function captureScreenForModel(serial) {
  const [png, ui] = await Promise.all([capturePng(serial), getUiSummary(serial)]);
  const jpeg = await pngToJpeg(png, 540, 5);
  return { jpegBase64: jpeg.toString('base64'), ui };
}

export function stopChatSession(sessionId) {
  if (!sessionId) return;
  activeChatControllers.get(sessionId)?.abort();
  activeChatControllers.delete(sessionId);
}

export function resetChatSession(sessionId) {
  stopChatSession(sessionId);
  if (sessionId) {
    chatSessions.delete(sessionId);
    saveSessionsToDisk();
  }
}

async function executePhoneTool({ name, args, serial, size, message, latestScreen, sendEvent, signal }) {
  if (name === 'consult_thinker') {
    sendEvent({ type: 'status', text: `Consulting ${THINK_MODEL}…` });
    const advice = await askThinker({
      size,
      goal: message.trim(),
      question: args.question || 'What should we do next?',
      screen: latestScreen,
      signal,
    });
    sendEvent({ type: 'think', model: THINK_MODEL, text: advice });
    return { result: { ok: true, advice }, needsScreenCapture: false };
  }
  if (name === 'get_screen') {
    return { result: { ok: true, width: size.width, height: size.height }, needsScreenCapture: true };
  }
  if (name === 'tap') {
    const out = await doTap(serial, args.x, args.y);
    await sleep(600);
    return { result: { ok: true, ...out }, needsScreenCapture: true };
  }
  if (name === 'swipe') {
    const out = await doSwipe(serial, args.x1, args.y1, args.x2, args.y2, args.duration_ms);
    await sleep(600);
    return { result: { ok: true, ...out }, needsScreenCapture: true };
  }
  if (name === 'type_text') {
    const out = await doText(serial, args.text);
    if (args.press_enter) {
      await sleep(150);
      await doKey(serial, 'KEYCODE_ENTER');
    }
    await sleep(500);
    return { result: { ok: true, ...out }, needsScreenCapture: true };
  }
  if (name === 'press_key') {
    const out = await doKey(serial, args.keycode);
    await sleep(500);
    return { result: { ok: true, ...out }, needsScreenCapture: true };
  }
  if (name === 'list_apps') {
    const apps = await getLaunchableApps(serial);
    return { result: { ok: true, apps }, needsScreenCapture: false };
  }
  if (name === 'launch_app') {
    const out = await doLaunch(serial, args.package_name);
    await sleep(1100);
    return { result: { ok: true, ...out }, needsScreenCapture: true };
  }
  if (name === 'wait') {
    const sec = Math.min(5, Math.max(0.5, Number(args.seconds) || 1));
    await sleep(sec * 1000);
    return { result: { ok: true, waited_seconds: sec }, needsScreenCapture: true };
  }
  return { result: { ok: false, error: `Unknown tool: ${name}` }, needsScreenCapture: false };
}

export async function handleChatRequest(req, res, { serial, message, sessionId = 'default', maxSteps = 100, mode = 'hybrid' }) {
  stopChatSession(sessionId);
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

  res.on('close', () => {
    if (!res.writableEnded) ac.abort();
  });

  try {
    const size = await getDeviceSize(serial);
    const execMode = ['hybrid', 'fast', 'think'].includes(mode) ? mode : 'hybrid';
    const activeModel = execMode === 'think' ? THINK_MODEL : FAST_MODEL;
    const allowThinkTool = execMode === 'hybrid';

    const systemInstruction = [
      `You are an AI phone controller (${activeModel}) driving the user's Android phone (${serial}, resolution ${size.width}x${size.height} px).`,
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

    const stepsLimit = Math.min(100, Math.max(1, Number(maxSteps) || 100));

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
      const modelContent = response?.candidates?.[0]?.content;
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
        sendEvent({ type: 'assistant', model: activeModel, text: textParts.join('\n').trim() || 'Done.' });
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
          const exec = await executePhoneTool({
            name,
            args,
            serial,
            size,
            message,
            latestScreen,
            sendEvent,
            signal: ac.signal,
          });
          result = exec.result;
          if (exec.needsScreenCapture) needsScreenCapture = true;
        } catch (toolErr) {
          result = { ok: false, error: toolErr?.message || String(toolErr) };
        }

        sendEvent({ type: 'tool_result', name, ok: Boolean(result.ok), error: result.error });
        responseParts.push({ functionResponse: { name, response: result } });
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
        lastFr.parts = [{ inlineData: { mimeType: 'image/jpeg', data: latestScreen.jpegBase64 } }];
      }

      contents.push({ role: 'user', parts: responseParts });

      if (step === stepsLimit - 1) {
        sendEvent({
          type: 'assistant',
          model: activeModel,
          text: `Stopped after reaching the ${stepsLimit}-step limit. Send another message to continue.`,
        });
      }
    }
  } catch (err) {
    if (!ac.signal.aborted) {
      sendEvent({ type: 'error', text: err?.message || String(err) });
    } else {
      sendEvent({ type: 'status', text: 'Stopped.' });
    }
  } finally {
    if (activeChatControllers.get(sessionId) === ac) activeChatControllers.delete(sessionId);
    saveSessionsToDisk();
    sendEvent({ type: 'done' });
    res.end();
  }
}
