# Android Remote

A zero-dependency Node.js web app for viewing and controlling an Android phone over ADB, with a shadcn/ui-styled interface, live binary WebSocket video streaming, direct keyboard/paste input, and dual-model Gemini AI control.

## Project Structure

```text
├── package.json
├── src/
│   ├── server.mjs        # HTTP + WebSocket entrypoint and route wiring
│   ├── config.mjs        # Env configuration, validation patterns, API key loader
│   ├── adb.mjs           # ADB device discovery, input actions, screencap, UI tree
│   ├── stream.mjs        # H.264 -> ffmpeg MJPEG broadcaster + WebSocket binary framing
│   ├── gemini.mjs        # Gemini API client, tool declarations, thinker planner
│   └── chat.mjs          # SSE agent loop, session history sanitization, image trimming
├── public/
│   ├── index.html        # Full-viewport UI shell
│   ├── styles.css        # shadcn/ui Zinc dark/light design tokens & components
│   ├── markdown.js       # XSS-safe Markdown-to-HTML renderer
│   └── app.js            # Frontend controller (auth, WS/canvas stream, touch/keys, chat)
└── test/
    └── core.test.mjs     # Unit tests (node:test)
```

## Requirements

- Node.js 20+
- `adb` (`brew install --cask android-platform-tools`)
- `ffmpeg` (`brew install ffmpeg`)
- An Android device with **USB Debugging** enabled

## Quick Start

```bash
export GEMINI_API_KEY="your-api-key"
npm start
```

Run checks and tests:

```bash
npm run check && npm test
```

## Environment Variables

| Variable | Default | Description |
| :--- | :--- | :--- |
| `HOST` | `127.0.0.1` | Bind address |
| `PORT` | `8787` | HTTP / WebSocket listen port |
| `GEMINI_API_KEY` | *(from env or `.env`)* | Gemini API key for AI chat control |
| `FAST_MODEL` | `gemini-flash-latest` | Fast action-execution model |
| `THINK_MODEL` | `gemini-pro-latest` | Deep thinking / planning model |
| `STREAM_MAX_WIDTH` | `640` | Max live stream width in pixels |
| `STREAM_BITRATE` | `6000000` | H.264 `screenrecord` bitrate (bps) |
| `STREAM_JPEG_QUALITY` | `3` | `ffmpeg` MJPEG quality (`2` best – `31` lowest) |
