# Android Remote

A zero-dependency Node.js web app for viewing and controlling an Android phone over ADB, with a shadcn/ui-styled interface, live binary WebSocket video streaming, direct keyboard/paste input, and dual-model Gemini AI control.

## Features

- **Live video stream (~30 FPS):** Streams H.264 via `adb exec-out screenrecord` → `ffmpeg` JPEG over binary WebSockets (`/api/stream-ws`) with `<canvas>` (`createImageBitmap`) rendering and Snapshot fallback.
- **Full interactive control:** Click to tap, drag to swipe, scroll wheel to scroll, hardware buttons (Back, Home, Recents, Power, Volume), app launcher, PNG screenshot export, and direct keyboard typing + clipboard paste.
- **Dual-model Gemini AI chat:** Fast model executes taps, swipes, typing, and app launches (`Hybrid`, `Fast`, and `Think` modes) while the thinking model handles multi-step planning and visual analysis.
- **Zero npm dependencies:** Runs on Node.js 20+ using built-in modules, `adb`, and `ffmpeg`.

## Requirements

- Node.js 20+
- `adb` (`brew install --cask android-platform-tools`)
- `ffmpeg` (`brew install ffmpeg`)
- An Android device with **USB Debugging** enabled

## Quick Start

```bash
export GEMINI_API_KEY="your-api-key"
# Optional overrides:
# export HOST=127.0.0.1
# export PORT=8787
# export FAST_MODEL=gemini-flash-latest
# export THINK_MODEL=gemini-pro-latest

node server.mjs
```

Open `http://127.0.0.1:8787` in your browser.

## Environment Variables

| Variable | Default | Description |
| :--- | :--- | :--- |
| `HOST` | `127.0.0.1` | Bind address |
| `PORT` | `8787` | HTTP / WebSocket listen port |
| `GEMINI_API_KEY` | *(from env or `.env`)* | Gemini API key for AI chat control |
| `FAST_MODEL` | `gemini-flash-latest` | Fast action-execution model |
| `THINK_MODEL` | `gemini-pro-latest` | Deep thinking / planning model |
