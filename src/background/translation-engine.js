/**
 * @fileoverview VinaSub Hybrid Dual-Engine Translation Engine
 *
 * Supports 3 translation providers with deep Vietnamese contextual nuance:
 * 1. `FREE_GTX` (Zero-config default):
 *    - Google Translate GTX endpoint (`translate.googleapis.com/translate_a/single`).
 *    - Context-Preserving Batch Packing: packs segments into a single contextual paragraph with
 *      numeric/newline anchor delimiters so Google Translate preserves cross-sentence flow,
 *      then splits back strictly to match the exact input `items` count (with per-item fallback if misaligned).
 *    - Vietnamese Natural Post-Processor: smooths stiff machine-translated phrasing into natural
 *      spoken Vietnamese according to `TRANSLATION_STYLES` (`NATURAL`, `TECHNICAL`, `ACADEMIC`, `CASUAL`, `LITERAL`),
 *      while preserving common technical terms when in `TECHNICAL` mode.
 *
 * 2. `GEMINI` (Google Gemini API - `generativelanguage.googleapis.com`):
 *    - Calls `v1beta/models/${model}:generateContent` with `responseMimeType: "application/json"`.
 *    - Specialized Vietnamese Subtitle System Prompt leveraging `videoContext`, `previousContext`
 *      (including already-translated Vietnamese lines for consistent pronoun pairs like "mình - các bạn",
 *      "anh - em", "tôi - quý vị"), `nextContext`, and style-specific instructions.
 *
 * 3. `OPENAI_COMPATIBLE` (OpenAI / Groq / DeepSeek / OpenRouter):
 *    - Calls `customApiEndpoint || 'https://api.openai.com/v1/chat/completions'` with Bearer auth.
 *    - Uses the same context-aware Vietnamese subtitle prompt and strict JSON segment alignment.
 *
 * 4. Seamless Fallback:
 *    - If `GEMINI` or `OPENAI_COMPATIBLE` is selected without an API key, or encounters quota/timeout/API error,
 *      automatically falls back to `FREE_GTX` with `fallbackUsed: true` and a clear Vietnamese `fallbackReason`.
 */

import {
  TRANSLATION_PROVIDERS,
  TRANSLATION_STYLES,
  ERROR_CODES,
  ERROR_MESSAGES_VI,
  DEFAULT_SETTINGS
} from '../shared/contracts.esm.js';
import {
  defaultRateLimiter,
  RateLimiterError,
  isAbortError
} from './rate-limiter.js';
import {
  prepareSourceTextForFreeTranslation,
  polishVietnameseItSubtitle
} from './it-linguistics.js';

const REQUEST_TIMEOUT_MS = 18000;

/**
 * Technical terms to preserve in English when `style === TRANSLATION_STYLES.TECHNICAL`
 * during FREE_GTX batch translation (prevents Google Translate from awkwardly translating software jargon).
 */
const TECHNICAL_PROTECTED_TERMS = [
  'React', 'Next.js', 'Vue', 'Angular', 'Svelte', 'Node.js', 'TypeScript', 'JavaScript',
  'Python', 'Rust', 'Golang', 'Docker', 'Kubernetes', 'GitHub', 'Git', 'Pull Request',
  'Commit', 'Branch', 'Merge', 'Deploy', 'Pipeline', 'Backend', 'Frontend', 'Fullstack',
  'Full-stack', 'API', 'REST API', 'GraphQL', 'WebSocket', 'Webhook', 'Middleware',
  'Framework', 'Library', 'Component', 'Props', 'State', 'Hook', 'Hooks', 'Callback',
  'Promise', 'Async', 'Await', 'Thread', 'Process', 'Memory Leak', 'Garbage Collection',
  'Database', 'SQL', 'NoSQL', 'PostgreSQL', 'MongoDB', 'Redis', 'Cache', 'Caching',
  'Load Balancer', 'Microservices', 'Serverless', 'Cloudflare', 'AWS', 'Docker Container',
  'Prompt', 'LLM', 'Transformer', 'Token', 'Embedding', 'Fine-tuning', 'RAG', 'Agent',
  'Service Worker', 'Content Script', 'DOM', 'Shadow DOM', 'HTML', 'CSS', 'JSON', 'YAML',
  'Endpoint', 'Payload', 'Header', 'Status Code', 'Authentication', 'Authorization',
  'OAuth', 'JWT', 'Token', 'Bug', 'Debug', 'Refactor', 'Compile', 'Compiler', 'Runtime'
];

/**
 * Creates a combined AbortSignal that triggers when either the parent session signal aborts
 * or the per-request timeout expires.
 *
 * @param {AbortSignal} [parentSignal]
 * @param {number} [timeoutMs]
 * @returns {{signal: AbortSignal, cleanup: () => void, didTimeout: () => boolean}}
 */
function createTimedAbortSignal(parentSignal, timeoutMs = REQUEST_TIMEOUT_MS) {
  const controller = new AbortController();
  let timedOut = false;

  const onParentAbort = () => {
    controller.abort(parentSignal.reason || new DOMException('Session aborted', 'AbortError'));
  };

  if (parentSignal) {
    if (parentSignal.aborted) {
      controller.abort(parentSignal.reason || new DOMException('Session aborted', 'AbortError'));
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

// ============================================================================
// 1. VIETNAMESE NATURAL POST-PROCESSOR (FOR FREE_GTX & CLEANUP)
// ============================================================================

/**
 * Protects technical terminology before sending text to FREE_GTX when in TECHNICAL mode.
 * Replaces terms with compact placeholders `[[VT0]]`, `[[VT1]]` and restores them after translation.
 *
 * @param {string} text
 * @param {string} style
 * @returns {{maskedText: string, restoreFn: (translated: string) => string}}
 */
export function maskTechnicalTerms(text, style) {
  if (style !== TRANSLATION_STYLES.TECHNICAL || !text) {
    return {
      maskedText: text,
      restoreFn: (t) => t
    };
  }

  const tokens = [];
  let maskedText = String(text);

  // Match whole-word technical terms (case-insensitive)
  for (const term of TECHNICAL_PROTECTED_TERMS) {
    const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const regex = new RegExp(`\\b(${escaped})\\b`, 'gi');
    maskedText = maskedText.replace(regex, (match) => {
      const idx = tokens.length;
      tokens.push(match);
      return `[[VT${idx}]]`;
    });
  }

  const restoreFn = (translated) => {
    if (!translated || tokens.length === 0) return translated;
    return String(translated).replace(/\[\[\s*VT(\d+)\s*\]\]/gi, (_full, numStr) => {
      const idx = Number(numStr);
      return tokens[idx] !== undefined ? tokens[idx] : _full;
    });
  };

  return { maskedText, restoreFn };
}

/**
 * Post-processes raw machine-translated Vietnamese text into natural, fluent spoken Vietnamese
 * tailored to the user's selected `TranslationStyle`.
 *
 * @param {string} rawText
 * @param {string} [style=TRANSLATION_STYLES.NATURAL]
 * @returns {string}
 */
export function postProcessVietnameseSubtitle(rawText, style = TRANSLATION_STYLES.NATURAL) {
  if (!rawText || typeof rawText !== 'string') return '';

  let text = rawText
    .replace(/\r\n/g, ' ')
    .replace(/\n+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (!text) return '';

  // Remove stray quotes or bracket artifacts around single lines
  text = text.replace(/^["'“”]+|["'“”]+$/g, '').trim();

  // Fix spacing before Vietnamese punctuation
  text = text
    .replace(/\s+([,.;:?!…])/g, '$1')
    .replace(/([,.;:?!])(?=[^\s.,;:?!0-9"”')\]])/g, '$1 ');

  // If LITERAL mode is selected, only normalize whitespace/punctuation without idiomatic rewriting
  if (style === TRANSLATION_STYLES.LITERAL) {
    return text.replace(/\s+/g, ' ').trim();
  }

  // Common stiff machine-translation patterns -> natural Vietnamese spoken phrasing
  const commonNaturalReplacements = [
    // Greeting & transitions
    [/\bXin chào các chàng trai\b/gi, 'Chào các bạn'],
    [/\bChào các chàng trai\b/gi, 'Chào các bạn'],
    [/\bNày các chàng trai\b/gi, 'Này các bạn'],
    [/\bcác chàng trai\b/gi, 'các bạn'],
    [/\bChào mừng trở lại với kênh của tôi\b/gi, 'Chào mừng các bạn đã quay trở lại kênh'],
    [/\bChào mừng quay trở lại\b/gi, 'Chào mừng các bạn quay trở lại'],
    [/\bTrong video ngày hôm nay\b/gi, 'Trong video hôm nay'],
    [/\bHãy bắt đầu ngay thôi\b/gi, 'Cùng bắt đầu ngay nhé'],
    [/\bHãy đi sâu vào\b/gi, 'Hãy cùng đi sâu vào'],
    [/\bHãy cùng lặn vào\b/gi, 'Hãy cùng bắt đầu tìm hiểu'],
    [/\bKhông chần chừ thêm nữa\b/gi, 'Không để các bạn chờ lâu thêm nữa'],
    // Stiff passive / literal constructs
    [/\bNó được khuyến khích để\b/gi, 'Bạn nên'],
    [/\bNó là quan trọng để\b/gi, 'Điều quan trọng là phải'],
    [/\bNó là cần thiết để\b/gi, 'Cần phải'],
    [/\bNó có vẻ như là\b/gi, 'Có vẻ như'],
    [/\bNó phụ thuộc vào\b/gi, 'Điều này tùy thuộc vào'],
    [/\bCó một cái nhìn tại\b/gi, 'Hãy cùng xem qua'],
    [/\bHãy có một cái nhìn\b/gi, 'Hãy cùng xem'],
    [/\bLàm thế nào để bạn\b/gi, 'Làm sao để bạn'],
    [/\bĐiều gì sẽ xảy ra nếu\b/gi, 'Sẽ thế nào nếu'],
    [/\bBây giờ chúng ta hãy\b/gi, 'Giờ chúng ta hãy'],
    [/\bTôi sẽ chỉ cho bạn thấy\b/gi, 'Mình sẽ hướng dẫn các bạn'],
    [/\bTôi sẽ cho bạn thấy\b/gi, 'Mình sẽ cho các bạn xem'],
    [/\bNhư bạn có thể nhìn thấy\b/gi, 'Như các bạn có thể thấy'],
    [/\bNhư bạn có thể thấy\b/gi, 'Như các bạn thấy đấy'],
    [/\bĐừng quên nhấn đăng ký\b/gi, 'Đừng quên bấm đăng ký kênh'],
    [/\bHãy chắc chắn rằng bạn\b/gi, 'Các bạn nhớ'],
    [/\bHãy đảm bảo rằng bạn\b/gi, 'Hãy nhớ']
  ];

  for (const [pattern, replacement] of commonNaturalReplacements) {
    text = text.replace(pattern, replacement);
  }

  // Style-specific nuance adjustments
  if (style === TRANSLATION_STYLES.CASUAL) {
    text = text
      .replace(/\bChúng tôi sẽ\b/g, 'Tụi mình sẽ')
      .replace(/\bTôi nghĩ rằng\b/gi, 'Mình nghĩ là')
      .replace(/\bTôi cảm thấy\b/gi, 'Mình thấy')
      .replace(/\bCác bạn có biết không\b/gi, 'Mọi người biết gì không')
      .replace(/\bThật sự rất tuyệt vời\b/gi, 'Thực sự cực kỳ đỉnh luôn');
  } else if (style === TRANSLATION_STYLES.NATURAL) {
    text = text
      .replace(/\bTôi nghĩ rằng\b/gi, 'Mình nghĩ là')
      .replace(/\bTôi muốn nói rằng\b/gi, 'Ý mình là');
  } else if (style === TRANSLATION_STYLES.ACADEMIC) {
    text = text
      .replace(/\bMình nghĩ là\b/gi, 'Tôi cho rằng')
      .replace(/\bTụi mình\b/gi, 'Chúng ta')
      .replace(/\bcực kỳ\b/gi, 'vô cùng');
  } else if (style === TRANSLATION_STYLES.TECHNICAL) {
    // Restore common mistranslated programming terms if Google Translate translated them
    text = text
      .replace(/\bngười phục vụ\b/gi, 'server')
      .replace(/\bkhách hàng\s*\(client\)/gi, 'client')
      .replace(/\bthùng chứa\s*(Docker)?\b/gi, 'container $1')
      .replace(/\bống dẫn\s*(CI\/CD)?\b/gi, 'pipeline $1');
  }

  // Apply ICTU IT & Academic post-polishing
  text = polishVietnameseItSubtitle(text, style);

  // Capitalize first letter if original starts with lowercase after replacement
  if (text.length > 1 && /^[a-zàáạảãâầấậẩẫăằắặẳẵèéẹẻẽêềếệểễìíịỉĩòóọỏõôồốộổỗơờớợởỡùúụủũưừứựửữỳýỵỷỹđ]/.test(text)) {
    text = text.charAt(0).toUpperCase() + text.slice(1);
  }

  return text.replace(/\s+/g, ' ').trim();
}

// ============================================================================
// 2. PROVIDER 1: FREE_GTX (GOOGLE TRANSLATE GTX + CONTEXT BATCH PACKING)
// ============================================================================

/**
 * Extracts combined translated text from a Google Translate `translate_a/single` JSON payload.
 * @param {any} data
 * @returns {string}
 */
function extractGtxTranslatedString(data) {
  if (!Array.isArray(data) || !Array.isArray(data[0])) {
    throw new RateLimiterError(
      'Cấu trúc dữ liệu từ Google Translate GTX không hợp lệ.',
      ERROR_CODES.TRANSLATION_PROVIDER_ERROR,
      { retryable: true }
    );
  }

  const parts = [];
  for (const chunk of data[0]) {
    if (Array.isArray(chunk) && typeof chunk[0] === 'string') {
      parts.push(chunk[0]);
    }
  }
  return parts.join('');
}

/**
 * Extracts translated text from `clients5.google.com/translate_a/t?client=dict-chrome-ex` JSON response.
 * Formats: `["translated"]` or `[["translated", "en"]]` or `{ sentences: [{ trans }] }`.
 * @param {any} data
 * @returns {string}
 */
function extractClients5TranslatedString(data) {
  if (typeof data === 'string') {
    return data;
  }
  if (Array.isArray(data) && data.length > 0) {
    if (typeof data[0] === 'string') {
      return data.filter((s) => typeof s === 'string').join('\n');
    }
    if (Array.isArray(data[0])) {
      return data
        .map((entry) => (Array.isArray(entry) && typeof entry[0] === 'string' ? entry[0] : ''))
        .filter(Boolean)
        .join('\n');
    }
  }
  if (data && Array.isArray(data.sentences)) {
    return data.sentences.map((s) => (s && typeof s.trans === 'string' ? s.trans : '')).join('');
  }
  return '';
}

/**
 * Calls free translation endpoints with automatic multi-endpoint failover:
 * 1. `translate.googleapis.com/translate_a/single?client=dict-chrome-ex` (Primary - avoids GTX 429)
 * 2. `clients5.google.com/translate_a/t?client=dict-chrome-ex` (Backup 1)
 * 3. `translate.googleapis.com/translate_a/single?client=gtx` (Backup 2)
 * 4. `api.mymemory.translated.net/get` (Backup 3 when query <= 480 chars)
 *
 * @param {string} queryText
 * @param {string} sourceLang
 * @param {AbortSignal} [signal]
 * @returns {Promise<string>}
 */
async function callGtxEndpoint(queryText, sourceLang, signal) {
  const sl = sourceLang && sourceLang !== 'auto' ? encodeURIComponent(sourceLang) : 'auto';
  const encodedQ = encodeURIComponent(queryText);

  const candidates = [
    {
      name: 'google_dict_chrome_ex',
      url: `https://translate.googleapis.com/translate_a/single?client=dict-chrome-ex&sl=${sl}&tl=vi&dt=t&q=${encodedQ}`,
      parse: (data) => extractGtxTranslatedString(data)
    },
    {
      name: 'google_clients5',
      url: `https://clients5.google.com/translate_a/t?client=dict-chrome-ex&sl=${sl}&tl=vi&q=${encodedQ}`,
      parse: (data) => extractClients5TranslatedString(data)
    },
    {
      name: 'google_gtx',
      url: `https://translate.googleapis.com/translate_a/single?client=gtx&sl=${sl}&tl=vi&dt=t&q=${encodedQ}`,
      parse: (data) => extractGtxTranslatedString(data)
    }
  ];

  if (queryText.length <= 480) {
    const mmSl = sourceLang && sourceLang !== 'auto' ? sourceLang.split('-')[0] : 'en';
    candidates.push({
      name: 'mymemory_free',
      url: `https://api.mymemory.translated.net/get?q=${encodedQ}&langpair=${encodeURIComponent(mmSl)}|vi`,
      parse: (data) =>
        data && data.responseData && typeof data.responseData.translatedText === 'string'
          ? data.responseData.translatedText
          : ''
    });
  }

  let lastError = null;

  for (const candidate of candidates) {
    if (signal && signal.aborted) {
      throw createAbortError();
    }

    const timed = createTimedAbortSignal(signal, REQUEST_TIMEOUT_MS);
    try {
      const response = await fetch(candidate.url, {
        method: 'GET',
        signal: timed.signal,
        headers: {
          Accept: 'application/json, text/plain, */*'
        }
      });

      if (!response.ok) {
        if (response.status === 429) {
          lastError = new RateLimiterError(
            ERROR_MESSAGES_VI[ERROR_CODES.RATE_LIMIT_EXCEEDED],
            ERROR_CODES.RATE_LIMIT_EXCEEDED,
            { retryable: true, httpStatus: 429 }
          );
          continue;
        }
        lastError = new RateLimiterError(
          `Free Translate (${candidate.name}) HTTP ${response.status}`,
          ERROR_CODES.TRANSLATION_PROVIDER_ERROR,
          { retryable: response.status >= 500, httpStatus: response.status }
        );
        continue;
      }

      const data = await response.json();
      const translated = candidate.parse(data);
      if (translated && translated.trim().length > 0) {
        return translated;
      }
    } catch (err) {
      if (signal && signal.aborted) {
        throw createAbortError();
      }
      if (timed.didTimeout()) {
        lastError = new RateLimiterError(
          ERROR_MESSAGES_VI[ERROR_CODES.TRANSLATION_TIMEOUT],
          ERROR_CODES.TRANSLATION_TIMEOUT,
          { retryable: true, cause: err }
        );
      } else {
        lastError = err;
      }
    } finally {
      timed.cleanup();
    }
  }

  throw (
    lastError ||
    new RateLimiterError(
      ERROR_MESSAGES_VI[ERROR_CODES.TRANSLATION_PROVIDER_ERROR],
      ERROR_CODES.TRANSLATION_PROVIDER_ERROR,
      { retryable: true }
    )
  );
}

/**
 * Context-Preserving Batch Packing for `FREE_GTX`:
 * Packs all items into a single multi-line payload separated by a deterministic anchor delimiter
 * so Google Translate translates the batch with paragraph-level coherence.
 * Then splits the result back strictly to `items.length`.
 * If the returned segment count diverges from `items.length`, falls back to translating missing lines individually.
 *
 * @param {Array<{segmentId: string, index: number, originalText: string}>} items
 * @param {string} sourceLang
 * @param {string} style
 * @param {AbortSignal} [signal]
 * @returns {Promise<Array<{segmentId: string, index: number, originalText: string, translatedText: string}>>}
 */
export async function translateWithFreeGtx(items, sourceLang = 'auto', style = TRANSLATION_STYLES.NATURAL, signal) {
  if (!Array.isArray(items) || items.length === 0) {
    return [];
  }

  // Normalize single-line texts and run ICTU IT Linguistics pre-processor (idioms + glossary masking)
  const prepared = items.map((item, idx) => {
    const cleanOrig = String(item.originalText || '')
      .replace(/\r?\n+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    const { preparedText, restoreFn } = prepareSourceTextForFreeTranslation(cleanOrig, style);
    return {
      item,
      idx,
      cleanOrig,
      maskedText: preparedText,
      restoreFn
    };
  });

  // Fast path for a single item
  if (prepared.length === 1) {
    const p = prepared[0];
    if (!p.cleanOrig) {
      return [{
        segmentId: p.item.segmentId,
        index: p.item.index,
        originalText: p.item.originalText,
        translatedText: ''
      }];
    }
    const rawVi = await callGtxEndpoint(p.maskedText, sourceLang, signal);
    const restoredVi = p.restoreFn(rawVi);
    return [{
      segmentId: p.item.segmentId,
      index: p.item.index,
      originalText: p.item.originalText,
      translatedText: postProcessVietnameseSubtitle(restoredVi, style)
    }];
  }

  // Context-Preserving Batch Packing using newline + bracketed anchor `[[#0]]`, `[[#1]]`...
  // Also supports plain newline splitting if GTX preserves line breaks cleanly.
  const packedLines = prepared.map((p, idx) => `[#${idx}] ${p.maskedText}`);
  const packedPayload = packedLines.join('\n');

  const rawBatchResult = await callGtxEndpoint(packedPayload, sourceLang, signal);

  // Attempt 1: Parse by anchor tags `[#0]`, `[#1]` (tolerant of spaces introduced by Google Translate like `[ # 0 ]`)
  const parsedByAnchor = new Map();
  const anchorRegex = /\[\s*#\s*(\d+)\s*\]\s*([\s\S]*?)(?=(?:\[\s*#\s*\d+\s*\])|$)/g;
  let match;
  while ((match = anchorRegex.exec(rawBatchResult)) !== null) {
    const idx = Number(match[1]);
    const content = String(match[2] || '').trim();
    if (idx >= 0 && idx < prepared.length && content.length > 0) {
      parsedByAnchor.set(idx, content);
    }
  }

  // Attempt 2: If anchor parsing didn't capture all lines, try strict newline splitting
  let fallbackLines = [];
  if (parsedByAnchor.size !== prepared.length) {
    fallbackLines = rawBatchResult
      .split(/\r?\n/)
      .map((line) => line.replace(/^\[\s*#\s*\d+\s*\]\s*/, '').trim())
      .filter((line) => line.length > 0);
  }

  const results = [];
  for (let i = 0; i < prepared.length; i++) {
    const p = prepared[i];
    let candidateVi = parsedByAnchor.get(i);

    if (!candidateVi && fallbackLines.length === prepared.length) {
      candidateVi = fallbackLines[i];
    }

    // Fallback 3: Individual line translation if batch alignment shifted for this item
    if (!candidateVi && p.cleanOrig.length > 0) {
      const singleRaw = await callGtxEndpoint(p.maskedText, sourceLang, signal);
      candidateVi = singleRaw.replace(/^\[\s*#\s*\d+\s*\]\s*/, '').trim();
    }

    const restoredVi = p.restoreFn(candidateVi || '');
    const finalVi = postProcessVietnameseSubtitle(restoredVi, style);

    results.push({
      segmentId: p.item.segmentId,
      index: p.item.index,
      originalText: p.item.originalText,
      translatedText: finalVi || p.cleanOrig
    });
  }

  return results;
}

// ============================================================================
// 3. VIETNAMESE CONTEXTUAL SYSTEM PROMPT BUILDER (FOR GEMINI & OPENAI)
// ============================================================================

/**
 * Style instruction guide in Vietnamese for LLM system prompts.
 * @type {Record<string, string>}
 */
const STYLE_INSTRUCTIONS_VI = Object.freeze({
  [TRANSLATION_STYLES.NATURAL]:
    'Phong cách TỰ NHIÊN (Natural Spoken Vietnamese): Dịch mượt mà, giàu nhịp điệu khẩu ngữ tự nhiên của người Việt. ' +
    'Tuyệt đối tránh văn phong dịch máy cứng nhắc ("nó là...", "bạn có thể thấy rằng..."). ' +
    'Chọn cặp đại từ xưng hô phù hợp với ngữ cảnh video (ví dụ: "mình - các bạn" cho YouTuber/hướng dẫn/chia sẻ, ' +
    '"tôi - các bạn" cho thuyết trình chuyên nghiệp, "anh/em" trong hội thoại thân mật) và GIỮ NHẤT QUÁN 100% với các câu đã dịch ở phần Ngữ cảnh trước đó.',

  [TRANSLATION_STYLES.TECHNICAL]:
    'Phong cách CÔNG NGHỆ / KỸ THUẬT (Technical & Programming): Dịch rõ ràng, gãy gọn, chuẩn văn phong kỹ sư Việt Nam. ' +
    'BẮT BUỘC GIỮ NGUYÊN các thuật ngữ chuyên ngành CNTT, lập trình, AI, phần cứng bằng tiếng Anh (ví dụ: React, Component, State, Props, Hook, API, Endpoint, Backend, Frontend, Deploy, Docker, Cache, Thread, Token, LLM...). ' +
    'Xưng hô "mình - các bạn" hoặc "chúng ta" tự nhiên như một Senior Developer đang chia sẻ kiến thức.',

  [TRANSLATION_STYLES.ACADEMIC]:
    'Phong cách HỌC THUẬT / BÀI GIẢNG (Academic & Documentary): Dịch chuẩn xác, trang trọng, mạch lạc, dùng từ vựng khoa học - học thuật chuẩn mực. ' +
    'Xưng hô trang trọng ("tôi - các bạn" hoặc "chúng ta - quý vị"). Không dùng từ lóng.',

  [TRANSLATION_STYLES.CASUAL]:
    'Phong cách GIẢI TRÍ / VLOG / GAMING (Casual & Trendy): Dịch trẻ trung, sinh động, gần gũi, bắt đúng cảm xúc và sự hài hước của người nói. ' +
    'Xưng hô tự nhiên ("mình - các bạn", "tụi mình - mọi người", hoặc xưng hô đời thường).',

  [TRANSLATION_STYLES.LITERAL]:
    'Phong cách SÁT NGHĨA GỐC (Literal for Language Learning): Dịch bám sát cấu trúc ngữ pháp và từ vựng của câu gốc để hỗ trợ người xem đối chiếu học ngoại ngữ, nhưng vẫn đảm bảo câu tiếng Việt đúng ngữ pháp, dễ hiểu.'
});

/**
 * Builds the specialized Vietnamese Subtitle System Prompt and User Payload Prompt
 * for `GEMINI` and `OPENAI_COMPATIBLE` providers.
 *
 * @param {Object} params
 * @param {Array<{segmentId: string, index: number, originalText: string}>} params.items
 * @param {Object} [params.videoContext]
 * @param {Array<{index: number, originalText: string, translatedText?: string}>} [params.previousContext]
 * @param {Array<{index: number, originalText: string}>} [params.nextContext]
 * @param {string} [params.style]
 * @returns {{systemPrompt: string, userPrompt: string}}
 */
export function buildContextualVietnamesePrompts({
  items,
  videoContext = {},
  previousContext = [],
  nextContext = [],
  style = TRANSLATION_STYLES.NATURAL
}) {
  const styleGuide = STYLE_INSTRUCTIONS_VI[style] || STYLE_INSTRUCTIONS_VI[TRANSLATION_STYLES.NATURAL];

  const systemPrompt = [
    'Bạn là chuyên gia biên dịch phụ đề video YouTube sang tiếng Việt bản địa cao cấp của hệ thống IctuSubEdu.',
    'Nhiệm vụ của bạn là dịch danh sách các câu phụ đề được cung cấp sang tiếng Việt sao cho tự nhiên, khớp ngữ cảnh video, cô đọng để dễ đọc nhanh trên màn hình.',
    '',
    '### NGUYÊN TẮC VÀNG KHI DỊCH PHỤ ĐỀ TIẾNG VIỆT:',
    `1. ${styleGuide}`,
    '2. NHẤT QUÁN ĐẠI TỪ XƯNG HÔ: Hãy đọc kỹ phần "PREVIOUS_CONTEXT" (đặc biệt là trường `translatedText` tiếng Việt của các câu ngay trước đó). Nếu các câu trước đang dùng cặp đại từ nào (ví dụ: "mình - các bạn", "anh - em", "tôi - quý vị"), BẮT BUỘC giữ nguyên cặp đại từ đó xuyên suốt lô dịch này.',
    '3. LIÊN KẾT MẠCH CÂU: Đọc "PREVIOUS_CONTEXT" và "NEXT_CONTEXT" để hiểu trọn vẹn những câu bị ngắt lửng hoặc nối tiếp ý.',
    '4. ĐỘ DÀI & NHỊP ĐỌC PHỤ ĐỀ: Câu dịch tiếng Việt phải gọn gàng, súc tích, thoát ý, dễ đọc lướt trên video. Không thêm ghi chú của người dịch.',
    '5. ĐỊNH DẠNG ĐẦU RA BẮT BUỘC: Chỉ trả về DUY NHẤT một JSON Object hợp lệ có thuộc tính `"translations"` là mảng chứa đúng số lượng phần tử tương ứng 1-1 với `"ITEMS_TO_TRANSLATE"`. Mỗi phần tử gồm: `{"segmentId": "<giữ nguyên>", "index": <giữ nguyên>, "translatedText": "<bản dịch tiếng Việt>"}`.'
  ].join('\n');

  const cleanVideoContext = {
    title: videoContext.title || 'Unknown YouTube Video',
    channelName: videoContext.channelName || 'Unknown Channel',
    sourceLanguageCode: videoContext.sourceLanguageCode || 'auto',
    isAutoGenerated: Boolean(videoContext.isAutoGenerated)
  };

  const cleanPrev = Array.isArray(previousContext)
    ? previousContext.slice(-4).map((c) => ({
        index: c.index,
        originalText: c.originalText,
        translatedText: c.translatedText || ''
      }))
    : [];

  const cleanNext = Array.isArray(nextContext)
    ? nextContext.slice(0, 3).map((c) => ({
        index: c.index,
        originalText: c.originalText
      }))
    : [];

  const targetPayload = items.map((item) => ({
    segmentId: item.segmentId,
    index: item.index,
    originalText: item.originalText
  }));

  const userPrompt = JSON.stringify(
    {
      VIDEO_METADATA: cleanVideoContext,
      TRANSLATION_STYLE: style,
      PREVIOUS_CONTEXT_DO_NOT_TRANSLATE: cleanPrev,
      ITEMS_TO_TRANSLATE: targetPayload,
      NEXT_CONTEXT_DO_NOT_TRANSLATE: cleanNext
    },
    null,
    2
  );

  return { systemPrompt, userPrompt };
}

/**
 * Parses and validates the JSON response returned by Gemini or OpenAI-compatible LLMs,
 * strictly aligning every translated segment back to the requested `items` array by `segmentId` or `index`.
 *
 * @param {string} rawJsonText
 * @param {Array<{segmentId: string, index: number, originalText: string}>} items
 * @param {string} style
 * @returns {Array<{segmentId: string, index: number, originalText: string, translatedText: string}>}
 */
export function parseAndAlignLlmTranslations(rawJsonText, items, style = TRANSLATION_STYLES.NATURAL) {
  if (!rawJsonText || typeof rawJsonText !== 'string') {
    throw new RateLimiterError(
      'AI API trả về phản hồi rỗng.',
      ERROR_CODES.TRANSLATION_PROVIDER_ERROR,
      { retryable: true }
    );
  }

  // Strip Markdown code fences if the model wrapped the JSON in ```json ... ```
  let cleaned = rawJsonText.trim();
  cleaned = cleaned.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();

  let parsed;
  try {
    parsed = JSON.parse(cleaned);
  } catch (_err) {
    // Try extracting the first JSON object or array substring
    const objMatch = cleaned.match(/(\{[\s\S]*\}|\[[\s\S]*\])/);
    if (!objMatch) {
      throw new RateLimiterError(
        'AI API không trả về định dạng JSON hợp lệ.',
        ERROR_CODES.TRANSLATION_PROVIDER_ERROR,
        { retryable: true }
      );
    }
    try {
      parsed = JSON.parse(objMatch[1]);
    } catch (innerErr) {
      throw new RateLimiterError(
        'Không thể giải mã JSON từ AI API.',
        ERROR_CODES.TRANSLATION_PROVIDER_ERROR,
        { retryable: true, cause: innerErr }
      );
    }
  }

  const list = Array.isArray(parsed)
    ? parsed
    : Array.isArray(parsed.translations)
    ? parsed.translations
    : Array.isArray(parsed.items)
    ? parsed.items
    : null;

  if (!Array.isArray(list) || list.length === 0) {
    throw new RateLimiterError(
      'JSON phản hồi từ AI không chứa danh sách bản dịch.',
      ERROR_CODES.TRANSLATION_PROVIDER_ERROR,
      { retryable: true }
    );
  }

  const bySegmentId = new Map();
  const byIndex = new Map();

  for (const entry of list) {
    if (!entry || typeof entry !== 'object') continue;
    const text =
      typeof entry.translatedText === 'string'
        ? entry.translatedText.trim()
        : typeof entry.translation === 'string'
        ? entry.translation.trim()
        : typeof entry.text === 'string'
        ? entry.text.trim()
        : '';

    if (!text) continue;

    if (typeof entry.segmentId === 'string') {
      bySegmentId.set(entry.segmentId, text);
    }
    if (typeof entry.index === 'number') {
      byIndex.set(entry.index, text);
    }
  }

  const aligned = [];
  let matchedCount = 0;

  for (let i = 0; i < items.length; i++) {
    const reqItem = items[i];
    let translated =
      bySegmentId.get(reqItem.segmentId) ||
      byIndex.get(reqItem.index) ||
      (list[i] &&
        (list[i].translatedText || list[i].translation || list[i].text));

    if (typeof translated === 'string' && translated.trim().length > 0) {
      matchedCount++;
      translated = postProcessVietnameseSubtitle(translated, style);
    } else {
      translated = '';
    }

    aligned.push({
      segmentId: reqItem.segmentId,
      index: reqItem.index,
      originalText: reqItem.originalText,
      translatedText: translated
    });
  }

  if (matchedCount === 0) {
    throw new RateLimiterError(
      'AI API không trả về câu dịch nào khớp với segmentId.',
      ERROR_CODES.TRANSLATION_PROVIDER_ERROR,
      { retryable: true }
    );
  }

  return aligned;
}

// ============================================================================
// 4. PROVIDER 2: GOOGLE GEMINI API (`generativelanguage.googleapis.com`)
// ============================================================================

/**
 * Translates a subtitle batch using Google Gemini API with structured JSON output.
 *
 * @param {Object} params
 * @param {Array<{segmentId: string, index: number, originalText: string}>} params.items
 * @param {Object} [params.videoContext]
 * @param {Array} [params.previousContext]
 * @param {Array} [params.nextContext]
 * @param {string} [params.style]
 * @param {string} params.apiKey
 * @param {string} [params.aiModel]
 * @param {AbortSignal} [params.signal]
 * @returns {Promise<Array<{segmentId: string, index: number, originalText: string, translatedText: string}>>}
 */
export async function translateWithGemini({
  items,
  videoContext,
  previousContext,
  nextContext,
  style = TRANSLATION_STYLES.NATURAL,
  apiKey,
  aiModel = DEFAULT_SETTINGS.aiModel,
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

  const model = String(aiModel || 'gemini-2.5-flash').trim() || 'gemini-2.5-flash';
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;

  const { systemPrompt, userPrompt } = buildContextualVietnamesePrompts({
    items,
    videoContext,
    previousContext,
    nextContext,
    style
  });

  const requestBody = {
    systemInstruction: {
      parts: [{ text: systemPrompt }]
    },
    contents: [
      {
        role: 'user',
        parts: [{ text: userPrompt }]
      }
    ],
    generationConfig: {
      temperature: 0.25,
      responseMimeType: 'application/json'
    }
  };

  const timed = createTimedAbortSignal(signal, REQUEST_TIMEOUT_MS);
  try {
    const response = await fetch(endpoint, {
      method: 'POST',
      signal: timed.signal,
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': cleanKey
      },
      body: JSON.stringify(requestBody)
    });

    if (!response.ok) {
      let errorDetail = '';
      try {
        const errJson = await response.json();
        errorDetail = (errJson && errJson.error && errJson.error.message) || '';
      } catch (_e) {}

      if (response.status === 400 && /API_KEY_INVALID|API key not valid/i.test(errorDetail)) {
        throw new RateLimiterError(
          ERROR_MESSAGES_VI[ERROR_CODES.API_KEY_INVALID],
          ERROR_CODES.API_KEY_INVALID,
          { retryable: false, httpStatus: response.status }
        );
      }
      if (response.status === 401 || response.status === 403) {
        throw new RateLimiterError(
          ERROR_MESSAGES_VI[ERROR_CODES.API_KEY_INVALID],
          ERROR_CODES.API_KEY_INVALID,
          { retryable: false, httpStatus: response.status }
        );
      }
      if (response.status === 429) {
        throw new RateLimiterError(
          ERROR_MESSAGES_VI[ERROR_CODES.RATE_LIMIT_EXCEEDED],
          ERROR_CODES.RATE_LIMIT_EXCEEDED,
          { retryable: true, httpStatus: 429 }
        );
      }
      throw new RateLimiterError(
        `Gemini API HTTP ${response.status}: ${errorDetail || 'Lỗi dịch vụ'}`,
        ERROR_CODES.TRANSLATION_PROVIDER_ERROR,
        { retryable: response.status >= 500, httpStatus: response.status }
      );
    }

    const data = await response.json();
    const rawText =
      data &&
      Array.isArray(data.candidates) &&
      data.candidates[0] &&
      data.candidates[0].content &&
      Array.isArray(data.candidates[0].content.parts) &&
      data.candidates[0].content.parts[0] &&
      data.candidates[0].content.parts[0].text;

    const aligned = parseAndAlignLlmTranslations(rawText, items, style);

    // Fill any accidental blanks with FREE_GTX so no single line in the batch is ever empty
    const missingItems = aligned.filter((a) => !a.translatedText);
    if (missingItems.length > 0) {
      const sourceLang = (videoContext && videoContext.sourceLanguageCode) || 'auto';
      const patched = await translateWithFreeGtx(missingItems, sourceLang, style, signal);
      const patchMap = new Map(patched.map((p) => [p.segmentId, p.translatedText]));
      for (const item of aligned) {
        if (!item.translatedText && patchMap.has(item.segmentId)) {
          item.translatedText = patchMap.get(item.segmentId);
        }
      }
    }

    return aligned;
  } catch (err) {
    if (timed.didTimeout()) {
      throw new RateLimiterError(
        ERROR_MESSAGES_VI[ERROR_CODES.TRANSLATION_TIMEOUT],
        ERROR_CODES.TRANSLATION_TIMEOUT,
        { retryable: true, cause: err }
      );
    }
    throw err;
  } finally {
    timed.cleanup();
  }
}

// ============================================================================
// 5. PROVIDER 3: OPENAI-COMPATIBLE API (OpenAI / Groq / DeepSeek / OpenRouter)
// ============================================================================

/**
 * Translates a subtitle batch using an OpenAI-compatible Chat Completions endpoint.
 *
 * @param {Object} params
 * @param {Array<{segmentId: string, index: number, originalText: string}>} params.items
 * @param {Object} [params.videoContext]
 * @param {Array} [params.previousContext]
 * @param {Array} [params.nextContext]
 * @param {string} [params.style]
 * @param {string} params.apiKey
 * @param {string} [params.aiModel]
 * @param {string} [params.customApiEndpoint]
 * @param {AbortSignal} [params.signal]
 * @returns {Promise<Array<{segmentId: string, index: number, originalText: string, translatedText: string}>>}
 */
export async function translateWithOpenAiCompatible({
  items,
  videoContext,
  previousContext,
  nextContext,
  style = TRANSLATION_STYLES.NATURAL,
  apiKey,
  aiModel = 'gpt-4o-mini',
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

  const endpoint =
    typeof customApiEndpoint === 'string' && customApiEndpoint.trim().length > 0
      ? customApiEndpoint.trim()
      : 'https://api.openai.com/v1/chat/completions';

  let parsedUrl;
  try {
    parsedUrl = new URL(endpoint);
  } catch (_err) {
    throw new RateLimiterError(
      'Đường dẫn API tùy chỉnh (Endpoint URL) không hợp lệ. Vui lòng nhập đầy đủ https://...',
      ERROR_CODES.TRANSLATION_PROVIDER_ERROR,
      { retryable: false }
    );
  }

  const isHttps = parsedUrl.protocol === 'https:';
  const isLocalHttp =
    parsedUrl.protocol === 'http:' &&
    (parsedUrl.hostname === 'localhost' || parsedUrl.hostname === '127.0.0.1');

  if (!isHttps && !isLocalHttp) {
    throw new RateLimiterError(
      'Đường dẫn API tùy chỉnh (Endpoint URL) không hợp lệ. Vui lòng nhập đầy đủ https://...',
      ERROR_CODES.TRANSLATION_PROVIDER_ERROR,
      { retryable: false }
    );
  }

  // Ensure model name is sensible if user switched from Gemini without changing model input
  let model = String(aiModel || 'gpt-4o-mini').trim();
  if (!model || /^gemini/i.test(model)) {
    model = 'gpt-4o-mini';
  }

  const { systemPrompt, userPrompt } = buildContextualVietnamesePrompts({
    items,
    videoContext,
    previousContext,
    nextContext,
    style
  });

  const requestBody = {
    model,
    temperature: 0.25,
    response_format: { type: 'json_object' },
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPrompt }
    ]
  };

  const timed = createTimedAbortSignal(signal, REQUEST_TIMEOUT_MS);
  try {
    const response = await fetch(endpoint, {
      method: 'POST',
      signal: timed.signal,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${cleanKey}`
      },
      body: JSON.stringify(requestBody)
    });

    if (!response.ok) {
      let errorDetail = '';
      try {
        const errJson = await response.json();
        errorDetail = (errJson && errJson.error && errJson.error.message) || '';
      } catch (_e) {}

      if (response.status === 401 || response.status === 403) {
        throw new RateLimiterError(
          ERROR_MESSAGES_VI[ERROR_CODES.API_KEY_INVALID],
          ERROR_CODES.API_KEY_INVALID,
          { retryable: false, httpStatus: response.status }
        );
      }
      if (response.status === 429) {
        throw new RateLimiterError(
          ERROR_MESSAGES_VI[ERROR_CODES.RATE_LIMIT_EXCEEDED],
          ERROR_CODES.RATE_LIMIT_EXCEEDED,
          { retryable: true, httpStatus: 429 }
        );
      }
      throw new RateLimiterError(
        `OpenAI-Compatible API HTTP ${response.status}: ${errorDetail || 'Lỗi dịch vụ'}`,
        ERROR_CODES.TRANSLATION_PROVIDER_ERROR,
        { retryable: response.status >= 500, httpStatus: response.status }
      );
    }

    const data = await response.json();
    const rawText =
      data &&
      Array.isArray(data.choices) &&
      data.choices[0] &&
      data.choices[0].message &&
      data.choices[0].message.content;

    const aligned = parseAndAlignLlmTranslations(rawText, items, style);

    const missingItems = aligned.filter((a) => !a.translatedText);
    if (missingItems.length > 0) {
      const sourceLang = (videoContext && videoContext.sourceLanguageCode) || 'auto';
      const patched = await translateWithFreeGtx(missingItems, sourceLang, style, signal);
      const patchMap = new Map(patched.map((p) => [p.segmentId, p.translatedText]));
      for (const item of aligned) {
        if (!item.translatedText && patchMap.has(item.segmentId)) {
          item.translatedText = patchMap.get(item.segmentId);
        }
      }
    }

    return aligned;
  } catch (err) {
    if (timed.didTimeout()) {
      throw new RateLimiterError(
        ERROR_MESSAGES_VI[ERROR_CODES.TRANSLATION_TIMEOUT],
        ERROR_CODES.TRANSLATION_TIMEOUT,
        { retryable: true, cause: err }
      );
    }
    throw err;
  } finally {
    timed.cleanup();
  }
}

// ============================================================================
// 6. ORCHESTRATED BATCH TRANSLATION WITH SEAMLESS FALLBACK
// ============================================================================

/**
 * Translates a batch of missing subtitle segments through the Priority RateLimiter
 * using the configured provider (`FREE_GTX`, `GEMINI`, or `OPENAI_COMPATIBLE`),
 * with automatic seamless fallback to `FREE_GTX` if an AI provider fails or lacks an API key.
 *
 * @param {Object} params
 * @param {string} params.sessionId
 * @param {string} params.batchId
 * @param {string} params.priority
 * @param {Object} params.videoContext
 * @param {Array<{segmentId: string, index: number, originalText: string}>} params.items
 * @param {Array} [params.previousContext]
 * @param {Array} [params.nextContext]
 * @param {Object} params.settings - Validated `UserSettings`
 * @param {import('./rate-limiter.js').TranslationRateLimiter} [params.rateLimiter]
 * @returns {Promise<{
 *   items: Array<{segmentId: string, index: number, originalText: string, translatedText: string}>,
 *   providerUsed: string,
 *   fallbackUsed: boolean,
 *   fallbackReason?: string
 * }>}
 */
export async function translateSubtitleBatch({
  sessionId,
  batchId,
  priority,
  videoContext = {},
  items = [],
  previousContext = [],
  nextContext = [],
  settings = DEFAULT_SETTINGS,
  rateLimiter = defaultRateLimiter
}) {
  if (!Array.isArray(items) || items.length === 0) {
    return {
      items: [],
      providerUsed: settings.provider || TRANSLATION_PROVIDERS.FREE_GTX,
      fallbackUsed: false
    };
  }

  const desiredProvider = settings.provider || TRANSLATION_PROVIDERS.FREE_GTX;
  const style = settings.style || TRANSLATION_STYLES.NATURAL;
  const sourceLang = (videoContext && videoContext.sourceLanguageCode) || 'auto';
  const apiKey = String(settings.apiKey || '').trim();

  // Case 1: User selected Gemini or OpenAI-compatible, but forgot to enter an API key -> Immediate seamless fallback to FREE_GTX
  if (
    (desiredProvider === TRANSLATION_PROVIDERS.GEMINI ||
      desiredProvider === TRANSLATION_PROVIDERS.OPENAI_COMPATIBLE) &&
    !apiKey
  ) {
    const fallbackItems = await rateLimiter.enqueue(
      {
        sessionId,
        jobId: `${batchId}_fallback_nokey`,
        provider: TRANSLATION_PROVIDERS.FREE_GTX,
        priority
      },
      (signal) => translateWithFreeGtx(items, sourceLang, style, signal)
    );

    return {
      items: fallbackItems,
      providerUsed: TRANSLATION_PROVIDERS.FREE_GTX,
      fallbackUsed: true,
      fallbackReason: ERROR_MESSAGES_VI[ERROR_CODES.API_KEY_MISSING]
    };
  }

  // Case 2: Standard FREE_GTX provider
  if (desiredProvider === TRANSLATION_PROVIDERS.FREE_GTX) {
    const translatedItems = await rateLimiter.enqueue(
      {
        sessionId,
        jobId: batchId,
        provider: TRANSLATION_PROVIDERS.FREE_GTX,
        priority
      },
      (signal) => translateWithFreeGtx(items, sourceLang, style, signal)
    );

    return {
      items: translatedItems,
      providerUsed: TRANSLATION_PROVIDERS.FREE_GTX,
      fallbackUsed: false
    };
  }

  // Case 3: AI Provider (GEMINI or OPENAI_COMPATIBLE) with automatic FREE_GTX fallback on error
  try {
    const translatedItems = await rateLimiter.enqueue(
      {
        sessionId,
        jobId: batchId,
        provider: desiredProvider,
        priority
      },
      (signal) => {
        if (desiredProvider === TRANSLATION_PROVIDERS.GEMINI) {
          return translateWithGemini({
            items,
            videoContext,
            previousContext,
            nextContext,
            style,
            apiKey,
            aiModel: settings.aiModel,
            signal
          });
        }
        return translateWithOpenAiCompatible({
          items,
          videoContext,
          previousContext,
          nextContext,
          style,
          apiKey,
          aiModel: settings.aiModel,
          customApiEndpoint: settings.customApiEndpoint,
          signal
        });
      }
    );

    return {
      items: translatedItems,
      providerUsed: desiredProvider,
      fallbackUsed: false
    };
  } catch (err) {
    // Never fallback if the session itself was intentionally cancelled by the user switching videos
    if (isAbortError(err)) {
      throw err;
    }

    const reasonMessage =
      (err && err.errorCode && ERROR_MESSAGES_VI[err.errorCode]) ||
      (err && err.message) ||
      ERROR_MESSAGES_VI[ERROR_CODES.TRANSLATION_PROVIDER_ERROR];

    // Execute seamless fallback on FREE_GTX so the user's subtitle stream is never interrupted
    const fallbackItems = await rateLimiter.enqueue(
      {
        sessionId,
        jobId: `${batchId}_fallback_gtx`,
        provider: TRANSLATION_PROVIDERS.FREE_GTX,
        priority
      },
      (signal) => translateWithFreeGtx(items, sourceLang, style, signal)
    );

    return {
      items: fallbackItems,
      providerUsed: TRANSLATION_PROVIDERS.FREE_GTX,
      fallbackUsed: true,
      fallbackReason: reasonMessage
    };
  }
}

// ============================================================================
// 7. TEST PROVIDER CONNECTION (FOR POPUP "KIỂM TRA KẾT NỐI API" BUTTON)
// ============================================================================

/**
 * Verifies connectivity and API key validity for the selected provider in Popup Settings.
 *
 * @param {Partial<import('../shared/contracts.js').UserSettings>} settingsInput
 * @returns {Promise<{
 *   provider: string,
 *   model: string,
 *   latencyMs: number,
 *   sampleTranslation: string,
 *   messageVi: string
 * }>}
 */
export async function testProviderConnection(settingsInput = {}) {
  const provider = settingsInput.provider || TRANSLATION_PROVIDERS.FREE_GTX;
  const style = settingsInput.style || TRANSLATION_STYLES.NATURAL;
  const apiKey = String(settingsInput.apiKey || '').trim();
  const aiModel = String(settingsInput.aiModel || DEFAULT_SETTINGS.aiModel).trim();
  const customApiEndpoint = String(settingsInput.customApiEndpoint || '').trim();

  const sampleItems = [
    {
      segmentId: 'test_seg_0',
      index: 0,
      originalText: 'Welcome back to our channel! Today we will explore how artificial intelligence works.'
    }
  ];

  const startTime = Date.now();

  if (provider === TRANSLATION_PROVIDERS.FREE_GTX) {
    const res = await translateWithFreeGtx(sampleItems, 'en', style);
    const latencyMs = Date.now() - startTime;
    return {
      provider: TRANSLATION_PROVIDERS.FREE_GTX,
      model: 'Google Translate GTX (Contextual)',
      latencyMs,
      sampleTranslation: (res[0] && res[0].translatedText) || '',
      messageVi: `Kết nối Dịch Miễn Phí thành công (${latencyMs}ms).`
    };
  }

  if (!apiKey) {
    throw new RateLimiterError(
      ERROR_MESSAGES_VI[ERROR_CODES.API_KEY_MISSING],
      ERROR_CODES.API_KEY_MISSING,
      { retryable: false }
    );
  }

  if (provider === TRANSLATION_PROVIDERS.GEMINI) {
    const res = await translateWithGemini({
      items: sampleItems,
      videoContext: {
        videoId: 'test_video',
        title: 'AI Technology Explained',
        channelName: 'Tech Channel',
        sourceLanguageCode: 'en',
        isAutoGenerated: false
      },
      style,
      apiKey,
      aiModel
    });
    const latencyMs = Date.now() - startTime;
    return {
      provider: TRANSLATION_PROVIDERS.GEMINI,
      model: aiModel || 'gemini-2.5-flash',
      latencyMs,
      sampleTranslation: (res[0] && res[0].translatedText) || '',
      messageVi: `Kết nối Google Gemini (${aiModel || 'gemini-2.5-flash'}) thành công (${latencyMs}ms).`
    };
  }

  if (provider === TRANSLATION_PROVIDERS.OPENAI_COMPATIBLE) {
    const res = await translateWithOpenAiCompatible({
      items: sampleItems,
      videoContext: {
        videoId: 'test_video',
        title: 'AI Technology Explained',
        channelName: 'Tech Channel',
        sourceLanguageCode: 'en',
        isAutoGenerated: false
      },
      style,
      apiKey,
      aiModel,
      customApiEndpoint
    });
    const latencyMs = Date.now() - startTime;
    return {
      provider: TRANSLATION_PROVIDERS.OPENAI_COMPATIBLE,
      model: aiModel || 'gpt-4o-mini',
      latencyMs,
      sampleTranslation: (res[0] && res[0].translatedText) || '',
      messageVi: `Kết nối OpenAI-Compatible API thành công (${latencyMs}ms).`
    };
  }

  throw new RateLimiterError(
    'Nhà cung cấp dịch vụ dịch không hợp lệ.',
    ERROR_CODES.INVALID_MESSAGE_PAYLOAD,
    { retryable: false }
  );
}
