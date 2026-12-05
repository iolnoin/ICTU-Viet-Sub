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

function createAbortError() {
  const err = new RateLimiterError(
    'Phiên dịch đã bị hủy.',
    ERROR_CODES.SESSION_CANCELLED,
    { retryable: false }
  );
  err.name = 'AbortError';
  return err;
}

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
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .replace(/\r\n/g, ' ')
    .replace(/\n+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (!text) return '';

  // Remove stray quotes or bracket artifacts around single lines
  text = text.replace(/^["'“”]+|["'“”]+$/g, '').trim();

  // Fix spacing around Vietnamese punctuation WITHOUT breaking tech/domain dots like Node.js, Next.js, Vue.js, app.py
  text = text
    .replace(/\s+([,.;:?!…])/g, '$1')
    .replace(/([,;:?!])(?=[^\s.,;:?!0-9"”')\]])/g, '$1 ')
    .replace(/(\.)(?=[A-ZÀÁẠẢÃÂẦẤẬẨẪĂẰẮẶẲẴÈÉẸẺẼÊỀẾỆỂỄÌÍỊỈĨÒÓỌỎÕÔỒỐỘỔỖƠỜỚỢỞỠÙÚỤỦŨƯỪỨỰỬỮỲÝỴỶỸĐ])/g, '$1 ');

  // If LITERAL mode is selected, only normalize whitespace/punctuation without idiomatic rewriting
  if (style === TRANSLATION_STYLES.LITERAL) {
    return text.replace(/\s+/g, ' ').trim();
  }

  // Helper for Unicode-aware Vietnamese word-boundary matching (JS `\b` only handles ASCII)
  const viBoundary = (inner) =>
    new RegExp(`(?<![\\p{L}\\p{N}_])(?:${inner})(?![\\p{L}\\p{N}_])`, 'giu');

  // Common stiff machine-translation patterns -> natural Vietnamese spoken phrasing
  const commonNaturalReplacements = [
    // Greeting & transitions
    [viBoundary('Xin chào các chàng trai'), 'Chào các bạn'],
    [viBoundary('Chào các chàng trai'), 'Chào các bạn'],
    [viBoundary('Này các chàng trai'), 'Này các bạn'],
    [viBoundary('các chàng trai'), 'các bạn'],
    [viBoundary('Chào mừng trở lại với kênh của tôi'), 'Chào mừng các bạn đã quay trở lại kênh'],
    [viBoundary('Chào mừng quay trở lại'), 'Chào mừng các bạn quay trở lại'],
    [viBoundary('Trong video ngày hôm nay'), 'Trong video hôm nay'],
    [viBoundary('Hãy bắt đầu ngay thôi'), 'Cùng bắt đầu ngay nhé'],
    [viBoundary('Hãy đi sâu vào'), 'Hãy cùng đi sâu vào'],
    [viBoundary('Hãy cùng lặn vào'), 'Hãy cùng bắt đầu tìm hiểu'],
    [viBoundary('Không chần chừ thêm nữa'), 'Không để các bạn chờ lâu thêm nữa'],
    // Stiff passive / literal constructs
    [viBoundary('Nó được khuyến khích để'), 'Bạn nên'],
    [viBoundary('Nó là quan trọng để'), 'Điều quan trọng là phải'],
    [viBoundary('Nó là cần thiết để'), 'Cần phải'],
    [viBoundary('Nó có vẻ như là'), 'Có vẻ như'],
    [viBoundary('Nó phụ thuộc vào'), 'Điều này tùy thuộc vào'],
    [viBoundary('Có một cái nhìn tại'), 'Hãy cùng xem qua'],
    [viBoundary('Hãy có một cái nhìn'), 'Hãy cùng xem'],
    [viBoundary('Làm thế nào để bạn'), 'Làm sao để bạn'],
    [viBoundary('Điều gì sẽ xảy ra nếu'), 'Sẽ thế nào nếu'],
    [viBoundary('Bây giờ chúng ta hãy'), 'Giờ chúng ta hãy'],
    [viBoundary('Tôi sẽ chỉ cho bạn thấy'), 'Mình sẽ hướng dẫn các bạn'],
    [viBoundary('Tôi sẽ cho bạn thấy'), 'Mình sẽ cho các bạn xem'],
    [viBoundary('Như bạn có thể nhìn thấy'), 'Như các bạn có thể thấy'],
    [viBoundary('Như bạn có thể thấy'), 'Như các bạn thấy đấy'],
    [viBoundary('Đừng quên nhấn đăng ký'), 'Đừng quên bấm đăng ký kênh'],
    [viBoundary('Hãy chắc chắn rằng bạn'), 'Các bạn nhớ'],
    [viBoundary('Hãy đảm bảo rằng bạn'), 'Hãy nhớ']
  ];

  for (const [pattern, replacement] of commonNaturalReplacements) {
    text = text.replace(pattern, replacement);
  }

  // Style-specific nuance adjustments
  if (style === TRANSLATION_STYLES.CASUAL) {
    text = text
      .replace(viBoundary('Chúng tôi sẽ'), 'Tụi mình sẽ')
      .replace(viBoundary('Tôi nghĩ rằng'), 'Mình nghĩ là')
      .replace(viBoundary('Tôi cảm thấy'), 'Mình thấy')
      .replace(viBoundary('Các bạn có biết không'), 'Mọi người biết gì không')
      .replace(viBoundary('Thật sự rất tuyệt vời'), 'Thực sự cực kỳ đỉnh luôn');
  } else if (style === TRANSLATION_STYLES.NATURAL) {
    text = text
      .replace(viBoundary('Tôi nghĩ rằng'), 'Mình nghĩ là')
      .replace(viBoundary('Tôi muốn nói rằng'), 'Ý mình là');
  } else if (style === TRANSLATION_STYLES.ACADEMIC) {
    text = text
      .replace(viBoundary('Mình nghĩ là'), 'Tôi cho rằng')
      .replace(viBoundary('Tụi mình'), 'Chúng ta')
      .replace(viBoundary('cực kỳ'), 'vô cùng');
  } else if (style === TRANSLATION_STYLES.TECHNICAL) {
    // Restore common mistranslated programming terms if Google Translate translated them
    text = text
      .replace(viBoundary('người phục vụ'), 'server')
      .replace(viBoundary('khách hàng\\s*\\(client\\)'), 'client')
      .replace(viBoundary('thùng chứa\\s*(Docker)?'), (_, d) => (d ? `container ${d}` : 'container'))
      .replace(viBoundary('ống dẫn\\s*(CI\\/CD)?'), (_, s) => (s ? `pipeline ${s}` : 'pipeline'));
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
 * Extracts a single clean leading context sentence from `previousContext` to preserve
 * cross-batch pronouns, tone, and topic continuity during FREE_GTX paragraph packing.
 *
 * @param {Array<{index?: number, originalText?: string}>} [previousContext]
 * @returns {string}
 */
function extractLeadingContextLine(previousContext) {
  if (!Array.isArray(previousContext) || previousContext.length === 0) {
    return '';
  }
  for (let i = previousContext.length - 1; i >= 0; i--) {
    const entry = previousContext[i];
    const text = String((entry && entry.originalText) || '')
      .replace(/\r?\n+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (text.length >= 6) {
      return text;
    }
  }
  return '';
}

/**
 * Context-Preserving Coherent Batch Packing for `FREE_GTX` (v2.0):
 * 1. Packs items using pure newline separation (`\n`) WITHOUT `[#0]` bullet prefixes so Google Translate
 *    treats continuous speech as a coherent narrative/lecture rather than disconnected bullet items.
 * 2. When `items.length > 1` and `previousContext` is available, prepends 1 leading context sentence
 *    so cross-batch pronouns and meaning stay coherent, then strips the leading context line out after translation.
 * 3. If the returned line count ever diverges from the expected count, gracefully falls back to
 *    anchored `[#0]` batch splitting and per-line translation so alignment is always 100% exact.
 *
 * @param {Array<{segmentId: string, index: number, originalText: string}>} items
 * @param {string} [sourceLang='auto']
 * @param {string} [style=TRANSLATION_STYLES.NATURAL]
 * @param {AbortSignal} [signal]
 * @param {Array<{index?: number, originalText?: string, translatedText?: string}>} [previousContext=[]]
 * @returns {Promise<Array<{segmentId: string, index: number, originalText: string, translatedText: string}>>}
 */
export async function translateWithFreeGtx(
  items,
  sourceLang = 'auto',
  style = TRANSLATION_STYLES.NATURAL,
  signal,
  previousContext = []
) {
  if (!Array.isArray(items) || items.length === 0) {
    return [];
  }

  // Normalize single-line texts and run v2.0 Tech + Storytelling Linguistics pre-processor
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

  // Primary Strategy: Pure newline coherent paragraph packing (+ optional 1 leading previousContext sentence)
  const rawLeadingContext = extractLeadingContextLine(previousContext);
  const hasLeadingContext = rawLeadingContext.length > 0;
  const leadingContextPrepared = hasLeadingContext
    ? prepareSourceTextForFreeTranslation(rawLeadingContext, style).preparedText
    : '';

  // Map only non-empty prepared items into the batch payload so blank items never shift line alignment
  const nonEmptyIndices = [];
  const payloadLines = [];
  if (hasLeadingContext && leadingContextPrepared) {
    payloadLines.push(leadingContextPrepared);
  }
  for (let i = 0; i < prepared.length; i++) {
    if (prepared[i].maskedText.length > 0) {
      nonEmptyIndices.push(i);
      payloadLines.push(prepared[i].maskedText);
    }
  }

  /** @type {Map<number, string>} */
  const alignedCandidates = new Map();

  if (nonEmptyIndices.length > 0) {
    const expectedLineCount = nonEmptyIndices.length + (hasLeadingContext && leadingContextPrepared ? 1 : 0);
    const coherentPayload = payloadLines.join('\n');
    const rawCoherentResult = await callGtxEndpoint(coherentPayload, sourceLang, signal);

    const coherentLines = rawCoherentResult
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);

    if (coherentLines.length === expectedLineCount) {
      // Exact 1-to-1 match: strip the leading context sentence (index 0) if present
      const translatedTargetLines =
        hasLeadingContext && leadingContextPrepared ? coherentLines.slice(1) : coherentLines;

      for (let k = 0; k < nonEmptyIndices.length; k++) {
        alignedCandidates.set(nonEmptyIndices[k], translatedTargetLines[k]);
      }
    } else {
      // Fallback 1: Anchored `[#0]` batch retry when endpoint merged/split newlines
      const anchoredLines = nonEmptyIndices.map((origIdx, k) => `[#${k}] ${prepared[origIdx].maskedText}`);
      const rawAnchoredResult = await callGtxEndpoint(anchoredLines.join('\n'), sourceLang, signal);

      const anchorRegex = /\[\s*#\s*(\d+)\s*\]\s*([\s\S]*?)(?=(?:\[\s*#\s*\d+\s*\])|$)/g;
      let match;
      while ((match = anchorRegex.exec(rawAnchoredResult)) !== null) {
        const k = Number(match[1]);
        const content = String(match[2] || '').trim();
        if (k >= 0 && k < nonEmptyIndices.length && content.length > 0) {
          alignedCandidates.set(nonEmptyIndices[k], content);
        }
      }
    }
  }

  const results = [];
  for (let i = 0; i < prepared.length; i++) {
    const p = prepared[i];
    if (!p.cleanOrig) {
      results.push({
        segmentId: p.item.segmentId,
        index: p.item.index,
        originalText: p.item.originalText,
        translatedText: ''
      });
      continue;
    }

    let candidateVi = alignedCandidates.get(i);

    // Fallback 2: Individual line translation if a specific item was missed during fallback parsing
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
    'Phong cách TỰ NHIÊN & SÁT Ý TÁC GIẢ (Natural Author-Intent Spoken Vietnamese): ' +
    'Dịch thoát ý sâu sắc, giàu nhịp điệu khẩu ngữ tự nhiên như người Việt bản địa đang kể chuyện hoặc chia sẻ trực tiếp. ' +
    'Bắt trọn ẩn ý, nhấn nhá, hài hước ngầm hay mỉa mai của tác giả; tuyệt đối không dịch bề nổi word-by-word ' +
    'và không giữ cấu trúc dịch máy ("nó là quan trọng để...", "bạn có thể thấy rằng...", "vào cuối ngày..."). ' +
    'Chọn cặp đại từ xưng hô phù hợp nhất với thể loại video (ví dụ: "mình - các bạn" cho YouTube chia sẻ/storytelling/podcast, ' +
    '"tôi - các bạn" cho phân tích chuyên sâu, "anh/em" cho đối thoại thân mật) và KHÓA NHẤT QUÁN 100% theo `PREVIOUS_CONTEXT`.',

  [TRANSLATION_STYLES.TECHNICAL]:
    'Phong cách CÔNG NGHỆ / KỸ THUẬT / BÀI GIẢNG IT (Senior Engineer Vietnamese): ' +
    'Dịch sắc bén, gãy gọn, đúng bản chất kỹ thuật như kỹ sư phần mềm / giảng viên CNTT Việt Nam đang giảng bài. ' +
    'Giữ nguyên các định danh & thuật ngữ chuyên ngành phổ biến bằng tiếng Anh (React, Next.js, Node.js, REST API, Docker, Kubernetes, Python, C++, CI/CD, GitHub, LLM, RAG, Cache, Thread, Endpoint, Framework...) nhưng KHÔNG chèn ngoặc giải thích rườm rà làm vấp giọng thuyết minh. ' +
    'Xưng hô "mình - các bạn" hoặc "chúng ta" tự nhiên, cuốn hút.',

  [TRANSLATION_STYLES.ACADEMIC]:
    'Phong cách HỌC THUẬT / PHÂN TÍCH CHUYÊN SÂU (Academic & Documentary): ' +
    'Dịch chuẩn xác, mạch lạc, sâu sắc, giàu lập luận như phim tài liệu hoặc bài giảng đại học chuẩn mực. ' +
    'Xưng hô trang trọng ("tôi - các bạn" hoặc "chúng ta - quý vị"). Không dùng từ lóng.',

  [TRANSLATION_STYLES.CASUAL]:
    'Phong cách GIẢI TRÍ / STORYTELLING / PODCAST ĐỜI THƯỜNG (Casual & Expressive): ' +
    'Dịch trẻ trung, bắt tai, giàu cảm xúc, truyền tải trọn vẹn độ hài hước, mỉa mai, cú twist và năng lượng của người kể chuyện. ' +
    'Xưng hô gần gũi ("mình - các bạn", "tụi mình - mọi người", hoặc xưng hô tự nhiên theo mạch chuyện).',

  [TRANSLATION_STYLES.LITERAL]:
    'Phong cách SÁT NGHĨA GỐC (Literal for Language Learning): Dịch bám sát cấu trúc ngữ pháp và từ vựng của câu gốc để hỗ trợ người xem đối chiếu học ngoại ngữ, nhưng vẫn đảm bảo câu tiếng Việt đúng ngữ pháp, dễ hiểu.'
});

/**
 * Builds the specialized v2.0 AI Deep Author-Intent Vietnamese Subtitle System Prompt
 * and User Payload Prompt for `GEMINI` and `OPENAI_COMPATIBLE` (including Groq Llama-3.3-70B Free Tier).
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
    'Bạn là chuyên gia biên dịch phụ đề & kịch bản thuyết minh (Voiceover) tiếng Việt bản địa cấp cao của hệ thống IctuSubEdu v2.0.',
    'Nhiệm vụ của bạn không chỉ là dịch chữ, mà là TÁI HIỆN TRỌN VẸN Ý ĐỒ TÁC GIẢ, cảm xúc và nhịp kể chuyện bằng tiếng Việt tự nhiên, sắc sảo, nghe sướng tai như người Việt nói thật.',
    '',
    '### BƯỚC PHÂN TÍCH NGẦM TRƯỚC KHI DỊCH:',
    '- Đọc `VIDEO_METADATA` (tiêu đề, tên kênh), `PREVIOUS_CONTEXT_DO_NOT_TRANSLATE` và `NEXT_CONTEXT_DO_NOT_TRANSLATE` để xác định chính xác:',
    '  (a) Thể loại & Chân dung người nói: Bài giảng CNTT/Lập trình/AI (YouTube Tech, Udemy) hay Storytelling / Phân tích / Podcast / Chia sẻ góc nhìn.',
    '  (b) Ý đồ sâu xa & Sắc thái cảm xúc (Subtext): Người nói đang nhấn mạnh điều gì, đang kể chuyện dẫn dắt, mỉa mai (sarcasm), pha trò, phản biện hay bày tỏ cảm xúc chân thành?',
    '',
    '### NGUYÊN TẮC VÀNG KHI DỊCH PHỤ ĐỀ & THUYẾT MINH TIẾNG VIỆT:',
    `1. ${styleGuide}`,
    '2. BÁM SÁT Ý ĐỒ TÁC GIẢ — DỊCH THOÁT Ý SÂU SẮC: Tuyệt đối KHÔNG dịch bề nổi word-by-word. Mọi thành ngữ, ẩn dụ, khẩu ngữ tiếng Anh (ví dụ: "under the hood", "here\'s the catch", "go down a rabbit hole", "elephant in the room", "hit home", "double down", "game changer", "trade-off", "out of the box"...) PHẢI được chuyển hóa thành cách diễn đạt tiếng Việt bản địa đắt giá, đúng sắc thái ý định tác giả.',
    '3. KHÓA NHẤT QUÁN ĐẠI TỪ XƯNG HÔ THEO `PREVIOUS_CONTEXT`: Kiểm tra kỹ trường `translatedText` trong `PREVIOUS_CONTEXT_DO_NOT_TRANSLATE`. Nếu các câu trước đang dùng cặp đại từ nào (ví dụ: "mình - các bạn", "tôi - các bạn", "anh - em", "họ / anh ấy / cô ấy"), BẮT BUỘC giữ nhất quán 100% xuyên suốt toàn bộ lô dịch này.',
    '4. LIÊN KẾT MẠCH CÂU & XỬ LÝ ASR NGẮT QUÃNG: Kết hợp `PREVIOUS_CONTEXT` và `NEXT_CONTEXT` để hiểu trọn vẹn đại từ thay thế ("it", "this", "that", "they"), câu bị tách lửng giữa chừng hoặc lỗi nhận dạng giọng nói tự động (`isAutoGenerated: true`), giúp các câu nối tiếp nhau trôi chảy tuyệt đối.',
    '5. TỐI ƯU NHỊP ĐIỆU ĐỌC THUYẾT MINH (VOICEOVER CADENCE): Câu tiếng Việt phải gọn gàng, có nhịp ngắt tự nhiên, đọc thành tiếng mượt mà không vấp chữ. KHÔNG thêm chú thích người dịch, KHÔNG nhồi nhét ngoặc đơn giải nghĩa dài dòng kiểu `(trường hợp biên)` hay `(nút thắt cổ chai)` làm khựng giọng đọc.',
    '6. ĐỊNH DẠNG JSON ĐẦU RA BẮT BUỘC: Chỉ trả về DUY NHẤT một JSON Object hợp lệ chứa khóa `"translations"` là mảng có đúng số phần tử khớp 1-1 với `"ITEMS_TO_TRANSLATE"`. Mỗi phần tử gồm: `{"segmentId": "<giữ nguyên>", "index": <giữ nguyên>, "translatedText": "<bản dịch tiếng Việt>"}`.'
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
      temperature: 0.3,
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
      const patched = await translateWithFreeGtx(missingItems, sourceLang, style, signal, previousContext);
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
  const isGroqEndpoint = /groq\.com/i.test(parsedUrl.hostname);
  const fallbackModel = isGroqEndpoint ? 'llama-3.3-70b-versatile' : 'gpt-4o-mini';
  let model = String(aiModel || fallbackModel).trim();
  if (!model || /^gemini/i.test(model)) {
    model = fallbackModel;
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
    temperature: 0.3,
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
      const patched = await translateWithFreeGtx(missingItems, sourceLang, style, signal, previousContext);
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
      (signal) => translateWithFreeGtx(items, sourceLang, style, signal, previousContext)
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
      (signal) => translateWithFreeGtx(items, sourceLang, style, signal, previousContext)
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
      (signal) => translateWithFreeGtx(items, sourceLang, style, signal, previousContext)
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
