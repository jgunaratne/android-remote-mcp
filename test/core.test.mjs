import test from 'node:test';
import assert from 'node:assert/strict';
import { escapeAdbInputText, parseAdbDevicesOutput } from '../src/adb.mjs';
import { sanitizeHistory, stripImagesForStorage, trimOldImages } from '../src/chat.mjs';
import { shouldPlanUpfront } from '../src/gemini.mjs';
import { renderMarkdown } from '../public/markdown.js';

test('escapeAdbInputText escapes spaces and shell metacharacters', () => {
  assert.equal(escapeAdbInputText('hello world'), 'hello%sworld');
  assert.equal(escapeAdbInputText("a&b;c'd"), "a\\&b\\;c\\'d");
});

test('sanitizeHistory strips dangling user and unanswered functionCall turns', () => {
  const h1 = [
    { role: 'user', parts: [{ text: 'hi' }] },
    { role: 'model', parts: [{ text: 'hello' }] },
    { role: 'user', parts: [{ text: 'open settings' }] },
    { role: 'model', parts: [{ functionCall: { name: 'launch_app', args: {} } }] },
  ];
  sanitizeHistory(h1);
  assert.equal(h1.length, 2);
  assert.equal(h1[1].role, 'model');
});

test('trimOldImages keeps only the newest N images across user and functionResponse turns', () => {
  const contents = [
    { role: 'user', parts: [{ inlineData: { mimeType: 'image/jpeg', data: '1' } }] },
    { role: 'user', parts: [{ functionResponse: { name: 'tap', response: {}, parts: [{ inlineData: { mimeType: 'image/jpeg', data: '2' } }] } }] },
    { role: 'user', parts: [{ inlineData: { mimeType: 'image/jpeg', data: '3' } }] },
  ];
  trimOldImages(contents, 2);
  assert.equal(contents[0].parts[0].inlineData, undefined);
  assert.ok(contents[1].parts[0].functionResponse.parts[0].inlineData);
  assert.ok(contents[2].parts[0].inlineData);
});

test('stripImagesForStorage removes inlineData blobs while preserving text and tool calls', () => {
  const contents = [
    { role: 'user', parts: [{ text: 'hello' }, { inlineData: { mimeType: 'image/jpeg', data: 'abc' } }] },
    { role: 'user', parts: [{ functionResponse: { name: 'tap', response: { ok: true }, parts: [{ inlineData: { mimeType: 'image/jpeg', data: 'xyz' } }] } }] },
  ];
  const stripped = stripImagesForStorage(contents);
  assert.equal(stripped[0].parts[1].inlineData, undefined);
  assert.equal(stripped[1].parts[0].functionResponse.parts, undefined);
  assert.equal(stripped[1].parts[0].functionResponse.response.ok, true);
});

test('shouldPlanUpfront routes simple vs complex prompts', () => {
  assert.equal(shouldPlanUpfront('Go home'), false);
  assert.equal(shouldPlanUpfront('Compare the top 3 items and summarize them'), true);
});

test('parseAdbDevicesOutput captures device, unauthorized, and offline states', () => {
  const sample = [
    'List of devices attached',
    '48161FDAP00624         device usb:1-1 model:Pixel_9_Pro',
    'ABC123                 unauthorized usb:1-2',
    'OFF999                 offline',
  ].join('\n');
  assert.deepEqual(parseAdbDevicesOutput(sample), [
    { serial: '48161FDAP00624', state: 'device' },
    { serial: 'ABC123', state: 'unauthorized' },
    { serial: 'OFF999', state: 'offline' },
  ]);
});

test('renderMarkdown escapes XSS and formats lists, bold, and code', () => {
  const html = renderMarkdown('**Hi** `<script>alert(1)</script>`\n- one\n- two');
  assert.ok(html.includes('<strong>Hi</strong>'));
  assert.ok(html.includes('&lt;script&gt;'));
  assert.ok(html.includes('<ul><li>one</li><li>two</li></ul>'));
});
