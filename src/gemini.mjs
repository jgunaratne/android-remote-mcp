import { FAST_MODEL, loadGeminiApiKey, THINK_MODEL } from './config.mjs';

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

export function getToolsForMode(includeThinkTool) {
  return [
    {
      functionDeclarations: includeThinkTool
        ? [...BASE_PHONE_DECLARATIONS, THINK_TOOL_DECLARATION]
        : BASE_PHONE_DECLARATIONS,
    },
  ];
}

export function shouldPlanUpfront(message) {
  const m = message.trim().toLowerCase();
  if (m.length > 90) return true;
  return /\b(compare|summarize|analyze|explain|figure out|plan|decide|recommend|cheapest|best|why|how many|find and|and then|then |step by step|search for)\b/.test(m);
}

export async function callGemini({ model, contents, systemInstruction, tools, thinkingLevel, signal }) {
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

export async function askThinker({ size, goal, question, screen, signal }) {
  const sys = [
    `You are ${THINK_MODEL}, the deep-thinking planner and visual analyst for an Android phone controller (${size.width}x${size.height} px).`,
    `Another fast model (${FAST_MODEL}) executes the actual taps, swipes, typing, and app launches.`,
    `Give a crisp, concrete plan or answer (max 6 short bullets) referencing exact visible labels or [x, y] coordinates when helpful.`,
    `If the user's request involves an irreversible action (buying, sending a message, deleting), explicitly instruct the executor to stop and ask the user for confirmation first.`,
  ].join('\n');
  const userParts = [
    { text: `User goal: ${goal}\nQuestion/Task for you: ${question}` },
    { inlineData: { mimeType: 'image/jpeg', data: screen.jpegBase64 } },
    { text: `Current screen (${size.width}x${size.height}): focused=${screen.ui.focused || 'unknown'}\nUI elements: ${JSON.stringify(screen.ui.elements)}` },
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
