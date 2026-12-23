import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export const ROOT_DIR = path.resolve(__dirname, '..');
export const PUBLIC_DIR = path.join(ROOT_DIR, 'public');

export const HOST = process.env.HOST || '127.0.0.1';
export const PORT = Number(process.env.PORT || 8787);

export const FAST_MODEL = process.env.FAST_MODEL || 'gemini-flash-latest';
export const THINK_MODEL = process.env.THINK_MODEL || 'gemini-pro-latest';

export const STREAM_MAX_WIDTH = Number(process.env.STREAM_MAX_WIDTH || 640);
export const STREAM_BITRATE = Number(process.env.STREAM_BITRATE || 6000000);
export const STREAM_JPEG_QUALITY = Number(process.env.STREAM_JPEG_QUALITY || 3);
export const STREAM_MIN_INTERVAL_MS = Number(process.env.STREAM_MIN_INTERVAL_MS || 30);

export const VALID_SERIAL = /^[A-Za-z0-9._:-]+$/;
export const VALID_KEYCODE = /^(KEYCODE_[A-Z0-9_]+|\d{1,4})$/;
export const VALID_PACKAGE = /^[a-zA-Z0-9._]+$/;

export const EXEC_ENV = {
  ...process.env,
  PATH: `/opt/homebrew/bin:/usr/local/bin:${process.env.PATH || '/usr/bin:/bin'}`,
};

export function loadGeminiApiKey() {
  if (process.env.GEMINI_API_KEY) return process.env.GEMINI_API_KEY.trim();
  const home = process.env.HOME || '';
  const candidates = [
    path.join(ROOT_DIR, '.env'),
    path.resolve(ROOT_DIR, '../jtui/.env'),
    path.join(home, 'git/jtui/.env'),
    path.join(home, '.env'),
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
      // Try next candidate.
    }
  }
  return '';
}
