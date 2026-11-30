---
name: chrome-mv3-youtube-media-extension
description: >-
  Production playbook for building zero-build Chrome Extensions (Manifest V3) for YouTube
  real-time subtitles, free resilient translation, and synchronized Vietnamese voiceover (TTS + Audio Ducking).
  Use when designing, debugging, or auditing YouTube MV3 extensions.
---

# Chrome MV3 YouTube Subtitle & Voiceover Playbook

Apply these battle-tested patterns when building or debugging Manifest V3 extensions on YouTube.

## 1. Zero-Build Universal Contracts (MV3 Content Script vs ES Modules)
- Chrome MV3 `content_scripts` run as classic scripts (`import`/`export` at top-level causes syntax errors), whereas `service_worker` (`"type": "module"`) and Popup (`<script type="module">`) support ES Modules.
- Author `src/shared/contracts.js` as an IIFE attaching `Object.freeze(...)` to `globalThis.<App>Contracts` (plus CommonJS `module.exports` for Node tests), and provide `src/shared/contracts.esm.js` that imports `./contracts.js` and re-exports named symbols.
- Load `src/shared/contracts.js` first in `manifest.json` -> `content_scripts[0].js`.

## 2. Hardening MAIN <-> ISOLATED Bridge & Secrets
- Never use wildcard `window.postMessage(msg, '*')` with a static channel alone. Generate a per-page random `bridgeToken` attached to `<script data-bridge-token="...">`, read and immediately `removeAttribute('data-bridge-token')` in the MAIN world script, validate the token on both sides, and pass `window.location.origin`.
- Whitelist YouTube `timedtext` hostnames (`*.youtube.com` + `timedtext` path) before calling `fetch(..., { credentials: 'include' })` in MAIN world.
- Never broadcast `apiKey` in `SETTINGS_CHANGED_BROADCAST` to content scripts; strip `apiKey: ''` before sending to tabs.
- Pass Gemini API keys via HTTP header `x-goog-api-key` rather than URL query `?key=`.
- Never use `innerHTML`, `outerHTML`, or `eval`; render all dynamic text via `document.createElement` + `textContent`.

## 3. Resilient Free Translation & Non-Polluting Cache
- Google's `client=gtx` endpoint frequently returns HTTP 429 on consumer IPs. Always implement a multi-endpoint failover chain:
  1. `translate.googleapis.com/translate_a/single?client=dict-chrome-ex`
  2. `clients5.google.com/translate_a/t?client=dict-chrome-ex` (join all array elements when multi-line)
  3. `translate.googleapis.com/translate_a/single?client=gtx`
  4. `api.mymemory.translated.net/get`
- Always run a live `node -e "fetch(...)"` probe against real endpoints during verification.
- Never write fallback `FREE_GTX` results under an AI provider's cache key (`GEMINI`/`OPENAI`); always key cache writes by `providerUsed`.

## 4. YouTube SPA, ASR Merging & Synchronized Voiceover (TTS + Audio Ducking)
- Track SPA navigation via `yt-navigate-finish`, `yt-page-data-updated`, `popstate`, and URL polling with a unique `sessionId`; cancel in-flight translation/TTS requests on navigation.
- Sync active subtitles on a fast `~75ms` timer (not just `timeupdate` which fires at ~250ms) using `O(log N)` binary search.
- For DOM Caption Fallback, debounce (`~250ms`) on `.ytp-caption-window-container` and perform in-place updates when YouTube ASR rolls up words incrementally.
- For Voiceover:
  - Synthesize Google TTS MP3 (`translate.googleapis.com/translate_tts?client=tw-ob&tl=vi`) in the Background Service Worker (bypassing YouTube CORS), chunk text > 180 chars, concatenate MP3 `ArrayBuffer`s, return Base64 Data URL, and cache in an L1 LRU Map.
  - Use a monotonic `_activePlaybackToken` to prevent overlapping audio, re-check `videoEl.paused || videoEl.ended` right after `await audio.play()`, and keep `preservesPitch = true` when dynamically scaling playback rate to fit segment duration.
  - For Smart Audio Ducking, save user's original `video.volume`, duck to ~22% when speaking, delay volume restoration by ~350ms between consecutive lines to prevent audio pumping, and restore 100% immediately on pause/seek/disable.

## 5. Extension Icons & MV3 Reload Reminder
- When converting a dark/colored emblem logo into `16/48/128px` Chrome icons, place it inside a bright rounded-square (squircle) badge with a subtle brand-colored border so it stays crisp on Chrome's dark toolbar.
- Remind users that Chrome reloads `popup.html` from disk on open, but keeps the old Service Worker and Content Scripts in RAM until **Reload (↻)** is clicked in `chrome://extensions/` and the YouTube tab is refreshed (**F5**).
