/**
 * @fileoverview VinaSub Vietnamese Voiceover Text-To-Speech Service (Background Service Worker)
 *
 * Runs inside the MV3 Background Service Worker to bypass YouTube page CORS/CSP restrictions,
 * returning ready-to-play `data:audio/mpeg;base64,...` Data URLs to the Content Script or Popup.
 *
 * Features:
 * 1. `TTS_PROVIDERS.GOOGLE_TTS` (Zero-config Free Default):
 *    - Calls `https://translate.googleapis.com/translate_tts?ie=UTF-8&q=...&tl=vi&client=tw-ob&ttsspeed=1`.
 *    - Automatically splits long Vietnamese sentences (> 180 chars) via `splitTextForGoogleTts(text, 180)`
 *      on natural clause/word boundaries, fetches each MP3 buffer, and concatenates the MP3 `ArrayBuffer`s
 *      into a single seamless MP3 stream before encoding as a Base64 Data URL.
 *
 * 2. `TTS_PROVIDERS.OPENAI_TTS` (Premium Neural Voice):
 *    - Calls `https://api.openai.com/v1/audio/speech` (or validated custom OpenAI-compatible audio speech endpoint)
 *      with `Authorization: Bearer ${apiKey}`, `{ model: 'tts-1', input: text, voice: voiceGender === 'MALE' ? 'onyx' : 'nova', response_format: 'mp3', speed: 1.0 }`.
 *    - Seamless Fallback: If `OPENAI_TTS` is selected without an API key or encounters any API/network error,
 *      automatically falls back to `GOOGLE_TTS` (`fallbackUsed: true`) so Vietnamese dubbing never drops out.
 *
 * 3. L1 In-Memory Audio LRU Cache (`MAX_AUDIO_CACHE_ITEMS = 120`):
 *    - Stores recently synthesized audio segments in `Map<audioCacheKey, { audioDataUrl, providerUsed, createdAt }>`.
 *    - Delivers `< 1ms` instant replay (`fromCache: true`) when prefetching or seeking backward.
 *
 * 4. Session-Scoped `AbortController` Management (`cancelTtsSession(sessionId)`):
 *    - Immediately aborts in-flight audio downloads when the user navigates to a new video or seeks rapidly.
 */

import {
  TTS_PROVIDERS,
  VOICE_GENDERS,
  ERROR_CODES,
  ERROR_MESSAGES_VI
} from '../shared/contracts.esm.js';
import {
  RateLimiterError,
  isAbortError
} from './rate-limiter.js';
import {
  hashSegmentText
} from './cache-manager.js';

const MAX_AUDIO_CACHE_ITEMS = 120;
const TTS_REQUEST_TIMEOUT_MS = 14000;
const GOOGLE_TTS_MAX_CHARS = 180;

/**
 * Default Vietnamese voiceover sample for the Popup "Nghe thử giọng đọc" button.
 */
export const DEFAULT_VOICEOVER_SAMPLE_TEXT_VI =
  'Xin chào, đây là giọng thuyết minh tiếng Việt tự động của IctuSubEdu, giúp bạn học tập và xem YouTube dễ hiểu, tự nhiên hơn.';

/**
 * L1 Audio LRU Cache in Service Worker RAM.
 * Key: `${provider}_${voiceGender}_${textHash}`
 * Value: `{ audioDataUrl: string, providerUsed: string, createdAt: number }`
 * @type {Map<string, {audioDataUrl: string, providerUsed: string, createdAt: number}>}
 */
const l1AudioCache = new Map();

/**
 * Active in-flight synthesis promises for deduplicating simultaneous identical requests.
 * @type {Map<string, Promise<{audioDataUrl: string, providerUsed: string, fallbackUsed: boolean, fallbackReason?: string}>>}
 */
const inFlightAudioRequests = new Map();

/**
 * Tracks active `AbortController` instances per `sessionId`.
 * @type {Map<string, Set<AbortController>>}
 */
const ttsSessionControllers = new Map();

/**
 * Registers an `AbortController` under a `sessionId`.
 * @param {string} sessionId
 * @param {AbortController} controller
 */
function registerTtsController(sessionId, controller) {
  const sid = String(sessionId || 'default_tts_session');
  if (!ttsSessionControllers.has(sid)) {
    ttsSessionControllers.set(sid, new Set());
  }
  ttsSessionControllers.get(sid).add(controller);
}

/**
 * Unregisters an `AbortController` when a TTS request completes or aborts.
 * @param {string} sessionId
 * @param {AbortController} controller
 */
function unregisterTtsController(sessionId, controller) {
  const sid = String(sessionId || 'default_tts_session');
  const set = ttsSessionControllers.get(sid);
  if (!set) return;
  set.delete(controller);
  if (set.size === 0) {
    ttsSessionControllers.delete(sid);
  }
}

/**
 * Cancels all in-flight TTS audio synthesis HTTP requests for a given `sessionId` (or `'*'` for all sessions).
 *
 * @param {string} [sessionId='*']
 * @returns {{abortedRequests: number}}
 */
export function cancelTtsSession(sessionId = '*') {
  const cancelAll = sessionId === '*';
  const targetSid = String(sessionId || '');
  let abortedRequests = 0;

  const abortErr = new RateLimiterError(
    `Phiên lồng tiếng (${targetSid}) đã bị hủy để ưu tiên đoạn mới.`,
    ERROR_CODES.SESSION_CANCELLED,
    { retryable: false }
  );
  abortErr.name = 'AbortError';

  if (cancelAll) {
    for (const [_sid, set] of ttsSessionControllers.entries()) {
      for (const controller of set) {
        if (!controller.signal.aborted) {
          abortedRequests++;
          try {
            controller.abort(abortErr);
          } catch (_err) {}
        }
      }
    }
    ttsSessionControllers.clear();
  } else if (targetSid && ttsSessionControllers.has(targetSid)) {
    const set = ttsSessionControllers.get(targetSid);
    for (const controller of set) {
      if (!controller.signal.aborted) {
        abortedRequests++;
        try {
          controller.abort(abortErr);
        } catch (_err) {}
      }
    }
    ttsSessionControllers.delete(targetSid);
  }

  return { abortedRequests };
}

/**
 * Clears the L1 in-memory TTS audio cache.
 * @returns {{clearedAudioItems: number}}
 */
export function clearTtsAudioCache() {
  const clearedAudioItems = l1AudioCache.size;
  l1AudioCache.clear();
  return { clearedAudioItems };
}

/**
 * Builds a deterministic L1 audio cache key.
 * @param {string} text
 * @param {string} provider
 * @param {string} voiceGender
 * @returns {string}
 */
export function buildAudioCacheKey(text, provider, voiceGender) {
  const cleanProvider = String(provider || TTS_PROVIDERS.GOOGLE_TTS).trim();
  const cleanGender = String(voiceGender || VOICE_GENDERS.FEMALE).trim();
  const hash = hashSegmentText(text);
  return `tts_${cleanProvider}_${cleanGender}_${hash}`;
}

/**
 * Reads an entry from the L1 Audio LRU Cache and refreshes its position.
 * @param {string} cacheKey
 * @returns {{audioDataUrl: string, providerUsed: string, createdAt: number} | null}
 */
function getFromAudioCache(cacheKey) {
  if (!l1AudioCache.has(cacheKey)) {
    return null;
  }
  const entry = l1AudioCache.get(cacheKey);
  // Refresh LRU order by deleting and re-inserting
  l1AudioCache.delete(cacheKey);
  l1AudioCache.set(cacheKey, entry);
  return entry;
}

/**
 * Stores an entry in the L1 Audio LRU Cache and evicts the oldest entry if size exceeds `MAX_AUDIO_CACHE_ITEMS` (120).
 * @param {string} cacheKey
 * @param {string} audioDataUrl
 * @param {string} providerUsed
 */
function saveToAudioCache(cacheKey, audioDataUrl, providerUsed) {
  if (!cacheKey || !audioDataUrl) return;

  if (l1AudioCache.has(cacheKey)) {
    l1AudioCache.delete(cacheKey);
  }

  l1AudioCache.set(cacheKey, {
    audioDataUrl,
    providerUsed,
    createdAt: Date.now()
  });

  while (l1AudioCache.size > MAX_AUDIO_CACHE_ITEMS) {
    const oldestKey = l1AudioCache.keys().next().value;
    if (oldestKey !== undefined) {
      l1AudioCache.delete(oldestKey);
    } else {
      break;
    }
  }
}

/**
 * Splits a Vietnamese text string into chunks of at most `maxLen` characters (default 180)
 * for Google Translate TTS, preferring natural clause breaks (`.`, `;`, `,`, `:`) and word boundaries.
 *
 * @param {string} text
 * @param {number} [maxLen=180]
 * @returns {string[]}
 */
export function splitTextForGoogleTts(text, maxLen = GOOGLE_TTS_MAX_CHARS) {
  const normalized = String(text || '')
    .replace(/\r?\n+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (!normalized) return [];
  if (normalized.length <= maxLen) return [normalized];

  const chunks = [];
  let remaining = normalized;

  while (remaining.length > 0) {
    if (remaining.length <= maxLen) {
      chunks.push(remaining);
      break;
    }

    const slice = remaining.slice(0, maxLen);

    // 1. Try splitting at major punctuation (. ! ? ; : ,) within the last 60% of the slice
    const minSplitIdx = Math.floor(maxLen * 0.35);
    let splitIdx = -1;

    for (let i = slice.length - 1; i >= minSplitIdx; i--) {
      const ch = slice[i];
      if (ch === '.' || ch === '!' || ch === '?' || ch === ';' || ch === ':' || ch === ',') {
        splitIdx = i + 1;
        break;
      }
    }

    // 2. Fallback to the last whitespace boundary
    if (splitIdx === -1) {
      const lastSpace = slice.lastIndexOf(' ');
      if (lastSpace >= minSplitIdx) {
        splitIdx = lastSpace;
      } else if (lastSpace > 0) {
        splitIdx = lastSpace;
      }
    }

    // 3. Hard cut if a single token has no spaces
    if (splitIdx <= 0) {
      splitIdx = maxLen;
    }

    const piece = remaining.slice(0, splitIdx).trim();
    if (piece.length > 0) {
      chunks.push(piece);
    }
    remaining = remaining.slice(splitIdx).trim();
  }

  return chunks;
}

/**
 * Concatenates multiple `ArrayBuffer` or `Uint8Array` instances into a single `ArrayBuffer`.
 *
 * @param {Array<ArrayBuffer | Uint8Array>} buffers
 * @returns {ArrayBuffer}
 */
export function concatArrayBuffers(buffers) {
  if (!Array.isArray(buffers) || buffers.length === 0) {
    return new ArrayBuffer(0);
  }
  if (buffers.length === 1) {
    const single = buffers[0];
    return single instanceof Uint8Array
      ? single.buffer.slice(single.byteOffset, single.byteOffset + single.byteLength)
      : single;
  }

  let totalLength = 0;
  const views = buffers.map((buf) => {
    const view = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
    totalLength += view.byteLength;
    return view;
  });

  const combined = new Uint8Array(totalLength);
  let offset = 0;
  for (const view of views) {
    combined.set(view, offset);
    offset += view.byteLength;
  }

  return combined.buffer;
}

/**
 * Converts an `ArrayBuffer` (or `Uint8Array`) into a Base64 Data URL (`data:audio/mpeg;base64,...`).
 * Works seamlessly in both Browser Service Workers (`btoa`) and Node.js (`Buffer`).
 *
 * @param {ArrayBuffer | Uint8Array} buffer
 * @param {string} [mimeType='audio/mpeg']
 * @returns {string}
 */
export function arrayBufferToBase64DataUrl(buffer, mimeType = 'audio/mpeg') {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer || 0);
  let base64 = '';

  if (typeof Buffer !== 'undefined' && typeof Buffer.from === 'function') {
    base64 = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
  } else {
    // Chunked String.fromCharCode to avoid stack overflow on large audio buffers in Service Worker
    const chunkSize = 0x8000;
    const binaryParts = [];
    for (let i = 0; i < bytes.length; i += chunkSize) {
      const sub = bytes.subarray(i, i + chunkSize);
      binaryParts.push(String.fromCharCode.apply(null, sub));
    }
    base64 = btoa(binaryParts.join(''));
  }

  return `data:${mimeType};base64,${base64}`;
}

/**
 * Creates a combined timeout + session abort signal for TTS fetch calls.
 * @param {AbortSignal} [parentSignal]
 * @param {number} [timeoutMs]
 */
function createTtsTimedSignal(parentSignal, timeoutMs = TTS_REQUEST_TIMEOUT_MS) {
  const controller = new AbortController();
  let timedOut = false;

  const onParentAbort = () => {
    controller.abort(parentSignal.reason || new DOMException('TTS Session Aborted', 'AbortError'));
  };

  if (parentSignal) {
    if (parentSignal.aborted) {
      controller.abort(parentSignal.reason || new DOMException('TTS Session Aborted', 'AbortError'));
    } else {
      parentSignal.addEventListener('abort', onParentAbort, { once: true });
    }
  }

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(
      new RateLimiterError(
        ERROR_MESSAGES_VI[ERROR_CODES.TRANSLATION_TIMEOUT],
        ERROR_CODES.TRANSLATION_TIMEOUT,
        { retryable: true }
      )
    );
  }, timeoutMs);

  const cleanup = () => {
    clearTimeout(timer);
    if (parentSignal) {
      parentSignal.removeEventListener('abort', onParentAbort);
    }
  };

  return {
    signal: controller.signal,
    cleanup,
    didTimeout: () => timedOut
  };
}

/**
 * Synthesizes Vietnamese speech using Google Translate TTS (`TTS_PROVIDERS.GOOGLE_TTS`).
 * Automatically chunks sentences > 180 characters and merges the returned MP3 buffers.
 *
 * @param {string} text
 * @param {AbortSignal} [signal]
 * @returns {Promise<string>} Base64 MP3 Data URL (`data:audio/mpeg;base64,...`)
 */
export async function synthesizeWithGoogleTts(text, signal) {
  const chunks = splitTextForGoogleTts(text, GOOGLE_TTS_MAX_CHARS);
  if (chunks.length === 0) {
    throw new RateLimiterError(
      'Nội dung văn bản cần đọc trống.',
      ERROR_CODES.INVALID_MESSAGE_PAYLOAD,
      { retryable: false }
    );
  }

  const mp3Buffers = [];

  for (const chunk of chunks) {
    if (signal && signal.aborted) {
      throw new DOMException('TTS Aborted', 'AbortError');
    }

    const url = `https://translate.googleapis.com/translate_tts?ie=UTF-8&q=${encodeURIComponent(chunk)}&tl=vi&client=tw-ob&ttsspeed=1`;
    const timed = createTtsTimedSignal(signal, TTS_REQUEST_TIMEOUT_MS);

    try {
      const response = await fetch(url, {
        method: 'GET',
        signal: timed.signal,
        headers: {
          Accept: 'audio/mpeg, audio/*, */*'
        }
      });

      if (!response.ok) {
        throw new RateLimiterError(
          `Google TTS HTTP ${response.status}`,
          response.status === 429
            ? ERROR_CODES.RATE_LIMIT_EXCEEDED
            : ERROR_CODES.TRANSLATION_PROVIDER_ERROR,
          { retryable: response.status === 429 || response.status >= 500, httpStatus: response.status }
        );
      }

      const buf = await response.arrayBuffer();
      if (!buf || buf.byteLength === 0) {
        throw new RateLimiterError(
          'Google TTS trả về dữ liệu âm thanh rỗng.',
          ERROR_CODES.TRANSLATION_PROVIDER_ERROR,
          { retryable: true }
        );
      }

      mp3Buffers.push(buf);
    } finally {
      timed.cleanup();
    }
  }

  const mergedBuffer = concatArrayBuffers(mp3Buffers);
  return arrayBufferToBase64DataUrl(mergedBuffer, 'audio/mpeg');
}

/**
 * Resolves the OpenAI Audio Speech endpoint (`https://api.openai.com/v1/audio/speech` by default,
 * or derives `/v1/audio/speech` from a valid custom OpenAI-compatible base endpoint).
 *
 * @param {string} [customApiEndpoint]
 * @returns {string}
 */
function resolveOpenAiSpeechEndpoint(customApiEndpoint) {
  const raw = typeof customApiEndpoint === 'string' ? customApiEndpoint.trim() : '';
  if (!raw) {
    return 'https://api.openai.com/v1/audio/speech';
  }

  let parsed;
  try {
    parsed = new URL(raw);
  } catch (_err) {
    throw new RateLimiterError(
      'Đường dẫn API tùy chỉnh (Endpoint URL) không hợp lệ. Vui lòng nhập đầy đủ https://...',
      ERROR_CODES.TRANSLATION_PROVIDER_ERROR,
      { retryable: false }
    );
  }

  const isHttps = parsed.protocol === 'https:';
  const isLocalHttp =
    parsed.protocol === 'http:' &&
    (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1');

  if (!isHttps && !isLocalHttp) {
    throw new RateLimiterError(
      'Đường dẫn API tùy chỉnh (Endpoint URL) không hợp lệ. Vui lòng nhập đầy đủ https://...',
      ERROR_CODES.TRANSLATION_PROVIDER_ERROR,
      { retryable: false }
    );
  }

  if (parsed.pathname.endsWith('/audio/speech')) {
    return parsed.toString();
  }
  if (parsed.pathname.endsWith('/chat/completions')) {
    parsed.pathname = parsed.pathname.replace(/\/chat\/completions$/, '/audio/speech');
    return parsed.toString();
  }

  return 'https://api.openai.com/v1/audio/speech';
}

/**
 * Synthesizes Vietnamese speech using OpenAI Neural Audio Speech API (`TTS_PROVIDERS.OPENAI_TTS`).
 *
 * @param {Object} params
 * @param {string} params.text
 * @param {string} params.apiKey
 * @param {string} [params.voiceGender]
 * @param {string} [params.customApiEndpoint]
 * @param {AbortSignal} [params.signal]
 * @returns {Promise<string>} Base64 MP3 Data URL (`data:audio/mpeg;base64,...`)
 */
export async function synthesizeWithOpenAiTts({
  text,
  apiKey,
  voiceGender = VOICE_GENDERS.FEMALE,
  customApiEndpoint = '',
  signal
}) {
  const cleanKey = String(apiKey || '').trim();
  if (!cleanKey) {
    throw new RateLimiterError(
      ERROR_MESSAGES_VI[ERROR_CODES.API_KEY_MISSING],
      ERROR_CODES.API_KEY_MISSING,
      { retryable: false }
    );
  }

  const cleanText = String(text || '').trim();
  if (!cleanText) {
    throw new RateLimiterError(
      'Nội dung văn bản cần đọc trống.',
      ERROR_CODES.INVALID_MESSAGE_PAYLOAD,
      { retryable: false }
    );
  }

  const endpoint = resolveOpenAiSpeechEndpoint(customApiEndpoint);
  const voice = voiceGender === VOICE_GENDERS.MALE ? 'onyx' : 'nova';

  const timed = createTtsTimedSignal(signal, TTS_REQUEST_TIMEOUT_MS);
  try {
    const response = await fetch(endpoint, {
      method: 'POST',
      signal: timed.signal,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${cleanKey}`
      },
      body: JSON.stringify({
        model: 'tts-1',
        input: cleanText,
        voice,
        response_format: 'mp3',
        speed: 1.0
      })
    });

    if (!response.ok) {
      if (response.status === 401 || response.status === 403) {
        throw new RateLimiterError(
          ERROR_MESSAGES_VI[ERROR_CODES.API_KEY_INVALID],
          ERROR_CODES.API_KEY_INVALID,
          { retryable: false, httpStatus: response.status }
        );
      }
      throw new RateLimiterError(
        `OpenAI TTS HTTP ${response.status}`,
        response.status === 429
          ? ERROR_CODES.RATE_LIMIT_EXCEEDED
          : ERROR_CODES.TRANSLATION_PROVIDER_ERROR,
        { retryable: response.status === 429 || response.status >= 500, httpStatus: response.status }
      );
    }

    const buf = await response.arrayBuffer();
    if (!buf || buf.byteLength === 0) {
      throw new RateLimiterError(
        'OpenAI TTS trả về dữ liệu âm thanh rỗng.',
        ERROR_CODES.TRANSLATION_PROVIDER_ERROR,
        { retryable: true }
      );
    }

    return arrayBufferToBase64DataUrl(buf, 'audio/mpeg');
  } finally {
    timed.cleanup();
  }
}

/**
 * Main Vietnamese TTS synthesis entry point with L1 RAM LRU caching, session cancellation,
 * and automatic seamless fallback from `OPENAI_TTS` to `GOOGLE_TTS`.
 *
 * @param {Object} params
 * @param {string} params.text - Vietnamese subtitle sentence to synthesize
 * @param {string} [params.segmentId] - Subtitle segment ID
 * @param {string} [params.sessionId] - Active video session ID
 * @param {string} [params.ttsProvider] - Desired provider (`GOOGLE_TTS`, `OPENAI_TTS`, `WEB_SPEECH`)
 * @param {string} [params.voiceGender] - Desired voice gender (`FEMALE`, `MALE`, `AUTO`)
 * @param {string} [params.apiKey] - OpenAI API key (when using `OPENAI_TTS`)
 * @param {string} [params.customApiEndpoint] - Optional custom endpoint
 * @returns {Promise<{
 *   segmentId: string,
 *   sessionId: string,
 *   audioDataUrl: string,
 *   providerUsed: string,
 *   fromCache: boolean,
 *   fallbackUsed: boolean,
 *   fallbackReason?: string
 * }>}
 */
export async function synthesizeVietnameseSpeech({
  text,
  segmentId = '',
  sessionId = 'default_tts_session',
  ttsProvider = TTS_PROVIDERS.GOOGLE_TTS,
  voiceGender = VOICE_GENDERS.FEMALE,
  apiKey = '',
  customApiEndpoint = ''
}) {
  const cleanText = String(text || '')
    .replace(/\r?\n+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (!cleanText) {
    throw new RateLimiterError(
      'Không có văn bản tiếng Việt để tổng hợp giọng đọc.',
      ERROR_CODES.INVALID_MESSAGE_PAYLOAD,
      { retryable: false }
    );
  }

  const desiredProvider =
    ttsProvider === TTS_PROVIDERS.OPENAI_TTS ? TTS_PROVIDERS.OPENAI_TTS : TTS_PROVIDERS.GOOGLE_TTS;
  const cleanApiKey = String(apiKey || '').trim();
  const hasApiKey = cleanApiKey.length > 0;

  // If OPENAI_TTS is selected without an API key, resolve effective lookup provider to GOOGLE_TTS
  // so we never pollute OPENAI_TTS audio cache with GOOGLE_TTS audio.
  const effectiveLookupProvider =
    desiredProvider === TTS_PROVIDERS.OPENAI_TTS && !hasApiKey
      ? TTS_PROVIDERS.GOOGLE_TTS
      : desiredProvider;

  const lookupCacheKey = buildAudioCacheKey(cleanText, effectiveLookupProvider, voiceGender);

  // 1. Check L1 Audio LRU Cache (< 1ms hit)
  const cached = getFromAudioCache(lookupCacheKey);
  if (cached) {
    const fallbackUsedOnCache = effectiveLookupProvider !== desiredProvider;
    const res = {
      segmentId,
      sessionId,
      audioDataUrl: cached.audioDataUrl,
      providerUsed: cached.providerUsed,
      fromCache: true,
      fallbackUsed: fallbackUsedOnCache
    };
    if (fallbackUsedOnCache) {
      res.fallbackReason = ERROR_MESSAGES_VI[ERROR_CODES.API_KEY_MISSING];
    }
    return res;
  }

  // 2. Deduplicate simultaneous identical synthesis requests
  if (inFlightAudioRequests.has(lookupCacheKey)) {
    const sharedResult = await inFlightAudioRequests.get(lookupCacheKey);
    return {
      segmentId,
      sessionId,
      audioDataUrl: sharedResult.audioDataUrl,
      providerUsed: sharedResult.providerUsed,
      fromCache: true,
      fallbackUsed: sharedResult.fallbackUsed,
      ...(sharedResult.fallbackReason ? { fallbackReason: sharedResult.fallbackReason } : {})
    };
  }

  const controller = new AbortController();
  registerTtsController(sessionId, controller);

  const synthesisPromise = (async () => {
    try {
      // Case A: OPENAI_TTS without API Key -> Immediate seamless fallback to GOOGLE_TTS
      if (desiredProvider === TTS_PROVIDERS.OPENAI_TTS && !hasApiKey) {
        const audioDataUrl = await synthesizeWithGoogleTts(cleanText, controller.signal);
        const googleCacheKey = buildAudioCacheKey(cleanText, TTS_PROVIDERS.GOOGLE_TTS, voiceGender);
        saveToAudioCache(googleCacheKey, audioDataUrl, TTS_PROVIDERS.GOOGLE_TTS);
        return {
          audioDataUrl,
          providerUsed: TTS_PROVIDERS.GOOGLE_TTS,
          fallbackUsed: true,
          fallbackReason: ERROR_MESSAGES_VI[ERROR_CODES.API_KEY_MISSING]
        };
      }

      // Case B: GOOGLE_TTS (Default Free Provider)
      if (desiredProvider === TTS_PROVIDERS.GOOGLE_TTS) {
        const audioDataUrl = await synthesizeWithGoogleTts(cleanText, controller.signal);
        saveToAudioCache(lookupCacheKey, audioDataUrl, TTS_PROVIDERS.GOOGLE_TTS);
        return {
          audioDataUrl,
          providerUsed: TTS_PROVIDERS.GOOGLE_TTS,
          fallbackUsed: false
        };
      }

      // Case C: OPENAI_TTS with API Key + Seamless Fallback to GOOGLE_TTS on error
      try {
        const audioDataUrl = await synthesizeWithOpenAiTts({
          text: cleanText,
          apiKey: cleanApiKey,
          voiceGender,
          customApiEndpoint,
          signal: controller.signal
        });
        saveToAudioCache(lookupCacheKey, audioDataUrl, TTS_PROVIDERS.OPENAI_TTS);
        return {
          audioDataUrl,
          providerUsed: TTS_PROVIDERS.OPENAI_TTS,
          fallbackUsed: false
        };
      } catch (openAiErr) {
        if (controller.signal.aborted || isAbortError(openAiErr)) {
          throw openAiErr;
        }

        const fallbackAudioDataUrl = await synthesizeWithGoogleTts(cleanText, controller.signal);
        const googleCacheKey = buildAudioCacheKey(cleanText, TTS_PROVIDERS.GOOGLE_TTS, voiceGender);
        saveToAudioCache(googleCacheKey, fallbackAudioDataUrl, TTS_PROVIDERS.GOOGLE_TTS);

        return {
          audioDataUrl: fallbackAudioDataUrl,
          providerUsed: TTS_PROVIDERS.GOOGLE_TTS,
          fallbackUsed: true,
          fallbackReason:
            (openAiErr && openAiErr.message) ||
            ERROR_MESSAGES_VI[ERROR_CODES.TRANSLATION_PROVIDER_ERROR]
        };
      }
    } finally {
      unregisterTtsController(sessionId, controller);
      inFlightAudioRequests.delete(lookupCacheKey);
    }
  })();

  inFlightAudioRequests.set(lookupCacheKey, synthesisPromise);

  const result = await synthesisPromise;
  return {
    segmentId,
    sessionId,
    audioDataUrl: result.audioDataUrl,
    providerUsed: result.providerUsed,
    fromCache: false,
    fallbackUsed: result.fallbackUsed,
    ...(result.fallbackReason ? { fallbackReason: result.fallbackReason } : {})
  };
}
