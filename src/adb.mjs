import { execFile, spawn } from 'node:child_process';
import { EXEC_ENV, STREAM_JPEG_QUALITY, VALID_KEYCODE, VALID_PACKAGE } from './config.mjs';

export function execFileAsync(cmd, args, opts = {}) {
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

export function escapeAdbInputText(text) {
  return text
    .replace(/\\/g, '\\\\')
    .replace(/ /g, '%s')
    .replace(/(['"()<>|;&*~$`!?{}[\]])/g, '\\$1');
}

export function parseAdbDevicesOutput(stdout) {
  const entries = [];
  for (const raw of stdout.split('\n').slice(1)) {
    const line = raw.trim();
    if (!line) continue;
    const [serial, state] = line.split(/\s+/);
    if (!serial || !state) continue;
    entries.push({ serial, state });
  }
  return entries;
}

export async function listDevices() {
  const { stdout } = await execFileAsync('adb', ['devices', '-l']);
  const devices = [];
  for (const { serial, state } of parseAdbDevicesOutput(stdout)) {
    if (state !== 'device') {
      devices.push({ serial, state, model: serial, width: 960, height: 2142 });
      continue;
    }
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
      // Keep defaults on transient ADB query failure.
    }
    devices.push({ serial, state, model, width, height });
  }
  return devices;
}

export async function getDeviceSize(serial) {
  try {
    const { stdout } = await execFileAsync('adb', ['-s', serial, 'shell', 'wm', 'size']);
    const match = stdout.match(/Override size:\s*(\d+)x(\d+)/) || stdout.match(/Physical size:\s*(\d+)x(\d+)/);
    if (match) return { width: Number(match[1]), height: Number(match[2]) };
  } catch {}
  return { width: 960, height: 2142 };
}

export async function capturePng(serial) {
  const { stdout } = await execFileAsync('adb', ['-s', serial, 'exec-out', 'screencap', '-p'], {
    encoding: 'buffer',
  });
  return stdout;
}

export function pngToJpeg(pngBuf, maxWidth = 0, quality = STREAM_JPEG_QUALITY) {
  return new Promise((resolve, reject) => {
    const args = ['-loglevel', 'error', '-f', 'png_pipe', '-i', 'pipe:0'];
    if (maxWidth > 0) args.push('-vf', `scale=${maxWidth}:-2`);
    args.push('-f', 'mjpeg', '-q:v', String(quality), 'pipe:1');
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

export async function getLaunchableApps(serial) {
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

export async function getUiSummary(serial) {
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
      const [x1, y1, x2, y2] = bm.slice(1).map(Number);
      if (x2 <= x1 || y2 <= y1) continue;
      const label = [text, desc].filter(Boolean).join(' / ').slice(0, 80);
      if (!label && !editable) continue;
      elements.push({
        label: label || '(text field)',
        center: [Math.round((x1 + x2) / 2), Math.round((y1 + y2) / 2)],
        clickable,
        editable,
      });
      if (elements.length >= 60) break;
    }
  } catch {
    // Screenshot still provides full visual context.
  }

  return { focused, elements };
}

export async function doTap(serial, x, y) {
  const ix = Math.round(Number(x));
  const iy = Math.round(Number(y));
  if (!Number.isFinite(ix) || !Number.isFinite(iy)) throw new Error('Invalid coords');
  await execFileAsync('adb', ['-s', serial, 'shell', 'input', 'tap', String(ix), String(iy)]);
  return { x: ix, y: iy };
}

export async function doSwipe(serial, x1, y1, x2, y2, duration = 250) {
  const nums = [x1, y1, x2, y2].map((v) => Math.round(Number(v)));
  if (nums.some((n) => !Number.isFinite(n))) throw new Error('Invalid coords');
  const dur = Math.min(2000, Math.max(50, Math.round(Number(duration) || 250)));
  await execFileAsync('adb', ['-s', serial, 'shell', 'input', 'swipe', ...nums.map(String), String(dur)]);
  return { x1: nums[0], y1: nums[1], x2: nums[2], y2: nums[3], duration: dur };
}

export async function doKey(serial, keycode) {
  const kc = String(keycode || '');
  if (!VALID_KEYCODE.test(kc)) throw new Error('Invalid keycode');
  await execFileAsync('adb', ['-s', serial, 'shell', 'input', 'keyevent', kc]);
  return { keycode: kc };
}

export async function doText(serial, text) {
  if (typeof text !== 'string' || !text.length) throw new Error('Empty text');
  await execFileAsync('adb', ['-s', serial, 'shell', 'input', 'text', escapeAdbInputText(text)]);
  return { text };
}

export async function doLaunch(serial, pkg) {
  if (!VALID_PACKAGE.test(pkg || '')) throw new Error('Invalid package');
  await execFileAsync('adb', [
    '-s', serial, 'shell', 'monkey', '-p', pkg,
    '-c', 'android.intent.category.LAUNCHER', '1',
  ]);
  return { package_name: pkg };
}
