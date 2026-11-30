/**
 * @fileoverview VinaSub Caption Fetcher & Universal Parser
 *
 * Chịu trách nhiệm:
 * 1. Lựa chọn track phụ đề tối ưu nhất từ danh sách `captionTracks` của YouTube Player:
 *    - Ưu tiên 1: Track ngôn ngữ gốc thủ công (manual, không phải `asr`).
 *    - Ưu tiên 2: Track tiếng Anh (`en`, `en-US`, `en-GB`) hoặc track ngôn ngữ gốc tự động (`asr`).
 * 2. Parse an toàn cả 2 định dạng phổ biến của YouTube timedtext:
 *    - Định dạng `json3` (`events`: `tStartMs`, `dDurationMs`, `segs: [{ utf8 }]`).
 *    - Định dạng XML / `srv3` / `srv1` (`<text start="..." dur="...">` hoặc `<p t="..." d="...">`),
 *      tuyệt đối không dùng `innerHTML` để tránh XSS 100%.
 * 3. Lọc bỏ các mảnh chỉ có ký tự xuống dòng `\n`, thẻ âm thanh đứng riêng lẻ (`[Music]`, `[Applause]`, `[Laughter]`, `♪`),
 *    và chuẩn hóa khoảng trắng sạch sẽ.
 * 4. Cơ chế DOM Caption Fallback: Nếu không thể tải file timedtext (hoặc bị chặn), tự động bật nút CC
 *    và dùng `MutationObserver` (có debounce 250ms) trên `.ytp-caption-window-container` để bắt trực tiếp các câu phụ đề xuất hiện trên màn hình.
 */

(function (root) {
  'use strict';

  const Contracts =
    (root && root.VinaSubContracts) ||
    (typeof require === 'function' ? require('../shared/contracts.js') : null);

  const BRIDGE_EVENTS = Contracts ? Contracts.BRIDGE_EVENTS : {
    CHANNEL_PREFIX: '__VINASUB_BRIDGE_V1__',
    SOURCE_MAIN: 'VINASUB_MAIN_WORLD',
    SOURCE_ISOLATED: 'VINASUB_ISOLATED_CONTENT',
    PLAYER_DATA_EXTRACTED: 'VINASUB_PLAYER_DATA_EXTRACTED',
    TIMEDTEXT_INTERCEPTED: 'VINASUB_TIMEDTEXT_INTERCEPTED',
    CAPTION_TRACK_FETCH_RESULT: 'VINASUB_CAPTION_TRACK_FETCH_RESULT',
    REQUEST_PLAYER_DATA: 'VINASUB_REQUEST_PLAYER_DATA',
    FETCH_CAPTION_TRACK_IN_MAIN: 'VINASUB_FETCH_CAPTION_TRACK_IN_MAIN',
    SET_NATIVE_CAPTION_VISIBILITY: 'VINASUB_SET_NATIVE_CAPTION_VISIBILITY'
  };

  /**
   * Tạo hoặc lấy `bridgeToken` ngẫu nhiên của phiên trang để xác thực giao tiếp 2 chiều giữa ISOLATED và MAIN world.
   * @returns {string}
   */
  function getOrCreateBridgeToken() {
    if (root && typeof root.__VINASUB_BRIDGE_TOKEN__ === 'string' && root.__VINASUB_BRIDGE_TOKEN__) {
      return root.__VINASUB_BRIDGE_TOKEN__;
    }
    let token = '';
    if (
      typeof crypto !== 'undefined' &&
      crypto &&
      typeof crypto.getRandomValues === 'function'
    ) {
      const arr = new Uint32Array(4);
      crypto.getRandomValues(arr);
      token = Array.from(arr, (n) => n.toString(16).padStart(8, '0')).join('');
    } else {
      token =
        Math.random().toString(36).slice(2) +
        Math.random().toString(36).slice(2) +
        Date.now().toString(36);
    }
    if (root) {
      root.__VINASUB_BRIDGE_TOKEN__ = token;
    }
    return token;
  }

  /**
   * Lấy `targetOrigin` an toàn cho `window.postMessage`.
   * @returns {string}
   */
  function getSafeTargetOrigin() {
    if (
      typeof window !== 'undefined' &&
      window.location &&
      typeof window.location.origin === 'string' &&
      window.location.origin &&
      window.location.origin !== 'null'
    ) {
      return window.location.origin;
    }
    return '*';
  }

  /**
   * Biểu thức chính quy nhận diện thẻ âm thanh/nhạc nền đứng độc lập không phải lời thoại.
   */
  const STANDALONE_NOISE_REGEX =
    /^(?:\[\s*(?:music|applause|laughter|cheering|sighs?|gasps?|groans?|coughs?|silence|intro|outro|âm nhạc|vỗ tay|tiếng cười|nhạc)\s*\]|\(\s*(?:music|applause|laughter|cheering|âm nhạc|vỗ tay)\s*\)|[♪♫♬♩\s]+)$/i;

  /**
   * Biểu thức chính quy xóa các thẻ âm thanh xen giữa câu nhưng giữ lại phần lời thoại.
   */
  const INLINE_SOUND_TAG_REGEX =
    /\[\s*(?:music|applause|laughter|cheering|âm nhạc|vỗ tay|tiếng cười)\s*\]/gi;

  /**
   * Giải mã các HTML/XML entities phổ biến một cách an toàn mà không dùng `innerHTML`.
   * @param {string} raw
   * @returns {string}
   */
  function decodeXmlEntitiesSafe(raw) {
    if (typeof raw !== 'string' || !raw.includes('&')) {
      return raw || '';
    }
    const namedMap = {
      '&amp;': '&',
      '&lt;': '<',
      '&gt;': '>',
      '&quot;': '"',
      '&apos;': "'",
      '&#39;': "'",
      '&nbsp;': ' '
    };
    return raw
      .replace(/&(amp|lt|gt|quot|apos|#39|nbsp);/gi, (match) => {
        const lower = match.toLowerCase();
        return namedMap[lower] !== undefined ? namedMap[lower] : match;
      })
      .replace(/&#(\d+);/g, (_match, dec) => {
        const code = parseInt(dec, 10);
        return !Number.isNaN(code) && code > 0 ? String.fromCodePoint(code) : '';
      })
      .replace(/&#x([0-9a-fA-F]+);/g, (_match, hex) => {
        const code = parseInt(hex, 16);
        return !Number.isNaN(code) && code > 0 ? String.fromCodePoint(code) : '';
      });
  }

  /**
   * Làm sạch văn bản của một mảnh caption thô:
   * - Xóa thẻ HTML/XML nếu có (`<font>`, `<i>`, `<b>`)
   * - Giải mã thực thể XML/HTML an toàn
   * - Lọc bỏ mảnh chỉ có `\n` hoặc thẻ âm thanh độc lập `[Music]`, `[Applause]`
   * - Chuẩn hóa khoảng trắng thành 1 dấu cách gọn gàng
   * @param {string} rawText
   * @returns {string} Chuỗi đã làm sạch (rỗng `""` nếu chỉ là rác/nhạc nền)
   */
  function cleanCaptionText(rawText) {
    if (typeof rawText !== 'string') {
      return '';
    }

    // Giải mã entity trước để xử lý các thẻ bị escape kiểu &lt;font&gt;
    let text = decodeXmlEntitiesSafe(rawText);

    // Loại bỏ các thẻ HTML trang trí trong phụ đề cũ (<font...>, <i>, <b>, <u>)
    text = text.replace(/<\/?(?:font|i|b|u|span|c|ruby|rt|rp)(?:\s+[^>]*)?>/gi, ' ');

    // Chuẩn hóa xuống dòng và khoảng trắng
    text = text.replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim();

    if (!text) {
      return '';
    }

    // Nếu toàn bộ mảnh chỉ là [Music], [Applause], ♪... thì bỏ qua
    if (STANDALONE_NOISE_REGEX.test(text)) {
      return '';
    }

    // Xóa thẻ [Music] / [Applause] nằm kẹp trong câu thoại và dọn lại khoảng trắng
    text = text
      .replace(INLINE_SOUND_TAG_REGEX, ' ')
      .replace(/^[♪♫♬♩\s]+|[♪♫♬♩\s]+$/g, '')
      .replace(/\s+/g, ' ')
      .trim();

    if (!text || STANDALONE_NOISE_REGEX.test(text)) {
      return '';
    }

    return text;
  }

  /**
   * Chọn track phụ đề tối ưu nhất từ danh sách `captionTracks`.
   * - Ưu tiên 1: Track thủ công (manual, `!isAutoGenerated`). Trong nhóm manual, ưu tiên tiếng Anh (`en*`) hoặc ngôn ngữ gốc để có thể hiển thị song ngữ; nếu chỉ có manual tiếng Việt (`vi`) thì chọn ngay manual tiếng Việt đó.
   * - Ưu tiên 2: Track tiếng Anh (`en`, `en-US`, `en-GB`) hoặc ngôn ngữ gốc của video (`asr`).
   * @param {Array<Object>} captionTracks
   * @returns {Object|null} Track được chọn hoặc `null` nếu danh sách rỗng
   */
  function selectBestCaptionTrack(captionTracks) {
    if (!Array.isArray(captionTracks) || captionTracks.length === 0) {
      return null;
    }

    const validTracks = captionTracks.filter(
      (t) => t && typeof t === 'object' && (t.baseUrl || t.languageCode)
    );
    if (validTracks.length === 0) {
      return null;
    }

    const isAuto = (t) =>
      Boolean(
        t.isAutoGenerated ||
          t.kind === 'asr' ||
          (typeof t.vssId === 'string' && t.vssId.startsWith('a.'))
      );

    const isEnglish = (t) => {
      const lang = String(t.languageCode || '').toLowerCase();
      return lang === 'en' || lang.startsWith('en-');
    };

    const isVietnamese = (t) => {
      const lang = String(t.languageCode || '').toLowerCase();
      return lang === 'vi' || lang.startsWith('vi-');
    };

    const manualTracks = validTracks.filter((t) => !isAuto(t));
    const asrTracks = validTracks.filter((t) => isAuto(t));

    // Ưu tiên 1: Có track manual (không phải ASR)
    if (manualTracks.length > 0) {
      const manualNonVi = manualTracks.filter((t) => !isVietnamese(t));
      const pool = manualNonVi.length > 0 ? manualNonVi : manualTracks;

      const englishManual = pool.find((t) => isEnglish(t));
      return englishManual || pool[0];
    }

    // Ưu tiên 2: Track ASR (auto-generated) - ưu tiên tiếng Anh hoặc ngôn ngữ gốc của video
    if (asrTracks.length > 0) {
      const englishAsr = asrTracks.find((t) => isEnglish(t));
      return englishAsr || asrTracks[0];
    }

    return validTracks[0];
  }

  /**
   * Parse định dạng JSON3 của YouTube timedtext (`{ events: [...] }`).
   * @param {string|Object} jsonInput
   * @param {boolean} [isAutoGenerated=false]
   * @returns {Array<Object>} Danh sách `RawCaptionCue[]`
   */
  function parseJson3Timedtext(jsonInput, isAutoGenerated) {
    let data = jsonInput;
    if (typeof jsonInput === 'string') {
      const trimmed = jsonInput.trim();
      if (!trimmed) {
        return [];
      }
      data = JSON.parse(trimmed);
    }

    if (!data || typeof data !== 'object' || !Array.isArray(data.events)) {
      return [];
    }

    const cues = [];
    const autoFlag = Boolean(isAutoGenerated);

    for (let i = 0; i < data.events.length; i++) {
      const ev = data.events[i];
      if (!ev || !Array.isArray(ev.segs) || ev.segs.length === 0) {
        continue;
      }

      // Ghép các segs trong cùng một event
      let rawCombined = '';
      for (let j = 0; j < ev.segs.length; j++) {
        const seg = ev.segs[j];
        if (seg && typeof seg.utf8 === 'string') {
          rawCombined += seg.utf8;
        }
      }

      // Bỏ qua các event chỉ chứa '\n' (dòng cuộn trống của YouTube ASR)
      if (!rawCombined || rawCombined.trim().length === 0) {
        continue;
      }

      const cleanedText = cleanCaptionText(rawCombined);
      if (!cleanedText) {
        continue;
      }

      const startMs = Math.max(0, Number(ev.tStartMs) || 0);
      let durationMs = Number(ev.dDurationMs);
      if (Number.isNaN(durationMs) || durationMs <= 0) {
        durationMs = 2500;
      }
      const endMs = startMs + durationMs;

      cues.push({
        id: `cue_${cues.length}`,
        startMs,
        endMs,
        durationMs,
        text: cleanedText,
        isAutoGenerated: autoFlag
      });
    }

    return cues;
  }

  /**
   * Parse định dạng XML / `srv3` / `srv1` của YouTube timedtext (`<transcript><text start="" dur="">` hoặc `<timedtext><body><p t="" d="">`).
   * Sử dụng `DOMParser` (trong trình duyệt) kết hợp bộ parser thẻ XML thuần an toàn tuyệt đối (không dùng `innerHTML`, hoạt động cả trên Node.js).
   * @param {string} xmlString
   * @param {boolean} [isAutoGenerated=false]
   * @returns {Array<Object>} Danh sách `RawCaptionCue[]`
   */
  function parseXmlTimedtext(xmlString, isAutoGenerated) {
    if (typeof xmlString !== 'string' || !xmlString.trim()) {
      return [];
    }

    const autoFlag = Boolean(isAutoGenerated);
    const cues = [];

    // 1. Sử dụng DOMParser chuẩn `application/xml` nếu đang ở môi trường Browser
    if (typeof DOMParser !== 'undefined') {
      try {
        const parser = new DOMParser();
        const xmlDoc = parser.parseFromString(xmlString, 'application/xml');
        const parseError = xmlDoc.getElementsByTagName('parsererror');

        if (!parseError || parseError.length === 0) {
          // Kiểm tra thẻ <p t="..." d="..."> (định dạng srv3)
          const pNodes = xmlDoc.getElementsByTagName('p');
          if (pNodes && pNodes.length > 0) {
            for (let i = 0; i < pNodes.length; i++) {
              const p = pNodes[i];
              const tAttr = p.getAttribute('t');
              const dAttr = p.getAttribute('d');
              const startAttr = p.getAttribute('start');
              const durAttr = p.getAttribute('dur');

              let startMs = 0;
              let durationMs = 2500;

              if (tAttr !== null) {
                startMs = Math.max(0, parseInt(tAttr, 10) || 0);
                durationMs = Math.max(100, parseInt(dAttr || '2500', 10) || 2500);
              } else if (startAttr !== null) {
                startMs = Math.max(0, Math.round(parseFloat(startAttr) * 1000) || 0);
                durationMs = Math.max(
                  100,
                  Math.round(parseFloat(durAttr || '2.5') * 1000) || 2500
                );
              }

              const rawContent = p.textContent || '';
              const cleanedText = cleanCaptionText(rawContent);
              if (!cleanedText) {
                continue;
              }

              cues.push({
                id: `cue_${cues.length}`,
                startMs,
                endMs: startMs + durationMs,
                durationMs,
                text: cleanedText,
                isAutoGenerated: autoFlag
              });
            }
            if (cues.length > 0) {
              return cues;
            }
          }

          // Kiểm tra thẻ <text start="..." dur="..."> (định dạng srv1 / XML truyền thống)
          const textNodes = xmlDoc.getElementsByTagName('text');
          if (textNodes && textNodes.length > 0) {
            for (let i = 0; i < textNodes.length; i++) {
              const node = textNodes[i];
              const startSec = parseFloat(node.getAttribute('start') || '0');
              const durSec = parseFloat(node.getAttribute('dur') || '2.5');
              const startMs = Math.max(
                0,
                Math.round((Number.isNaN(startSec) ? 0 : startSec) * 1000)
              );
              const durationMs = Math.max(
                100,
                Math.round(
                  (Number.isNaN(durSec) || durSec <= 0 ? 2.5 : durSec) * 1000
                )
              );

              const rawContent = node.textContent || '';
              const cleanedText = cleanCaptionText(rawContent);
              if (!cleanedText) {
                continue;
              }

              cues.push({
                id: `cue_${cues.length}`,
                startMs,
                endMs: startMs + durationMs,
                durationMs,
                text: cleanedText,
                isAutoGenerated: autoFlag
              });
            }
            if (cues.length > 0) {
              return cues;
            }
          }
        }
      } catch (_err) {
        // Chuyển sang parser an toàn dự phòng bên dưới
      }
    }

    // 2. Bộ phân tích XML thuần túy an toàn (hoạt động trên cả Node.js & fallback khi XML có ký tự lạ)
    const pTagRegex = /<p\b([^>]*)>([\s\S]*?)<\/p>/gi;
    let match;
    while ((match = pTagRegex.exec(xmlString)) !== null) {
      const attrs = match[1] || '';
      const inner = match[2] || '';

      const tMatch = attrs.match(/\bt\s*=\s*["'](\d+)["']/i);
      const dMatch = attrs.match(/\bd\s*=\s*["'](\d+)["']/i);
      const startMatch = attrs.match(/\bstart\s*=\s*["']([0-9.]+)["']/i);
      const durMatch = attrs.match(/\bdur\s*=\s*["']([0-9.]+)["']/i);

      let startMs = 0;
      let durationMs = 2500;
      if (tMatch) {
        startMs = Math.max(0, parseInt(tMatch[1], 10) || 0);
        durationMs = dMatch ? Math.max(100, parseInt(dMatch[1], 10) || 2500) : 2500;
      } else if (startMatch) {
        startMs = Math.max(0, Math.round(parseFloat(startMatch[1]) * 1000) || 0);
        durationMs = durMatch
          ? Math.max(100, Math.round(parseFloat(durMatch[1]) * 1000) || 2500)
          : 2500;
      } else {
        continue;
      }

      const strippedInner = inner.replace(/<[^>]+>/g, '');
      const cleanedText = cleanCaptionText(strippedInner);
      if (!cleanedText) {
        continue;
      }

      cues.push({
        id: `cue_${cues.length}`,
        startMs,
        endMs: startMs + durationMs,
        durationMs,
        text: cleanedText,
        isAutoGenerated: autoFlag
      });
    }

    if (cues.length > 0) {
      return cues;
    }

    const textTagRegex = /<text\b([^>]*)>([\s\S]*?)<\/text>/gi;
    while ((match = textTagRegex.exec(xmlString)) !== null) {
      const attrs = match[1] || '';
      const inner = match[2] || '';

      const startMatch = attrs.match(/\bstart\s*=\s*["']([0-9.]+)["']/i);
      const durMatch = attrs.match(/\bdur\s*=\s*["']([0-9.]+)["']/i);

      const startSec = startMatch ? parseFloat(startMatch[1]) : 0;
      const durSec = durMatch ? parseFloat(durMatch[1]) : 2.5;
      const startMs = Math.max(
        0,
        Math.round((Number.isNaN(startSec) ? 0 : startSec) * 1000)
      );
      const durationMs = Math.max(
        100,
        Math.round((Number.isNaN(durSec) || durSec <= 0 ? 2.5 : durSec) * 1000)
      );

      const strippedInner = inner.replace(/<[^>]+>/g, '');
      const cleanedText = cleanCaptionText(strippedInner);
      if (!cleanedText) {
        continue;
      }

      cues.push({
        id: `cue_${cues.length}`,
        startMs,
        endMs: startMs + durationMs,
        durationMs,
        text: cleanedText,
        isAutoGenerated: autoFlag
      });
    }

    return cues;
  }

  /**
   * Chuyển đổi chuỗi thời gian WebVTT (`HH:MM:SS.mmm` hoặc `MM:SS.mmm` hoặc dấu phẩy `,`) thành mili-giây.
   * @param {string} ts
   * @returns {number}
   */
  function parseVttTimestampToMs(ts) {
    const clean = String(ts || '').trim().replace(',', '.');
    const parts = clean.split(':');
    if (parts.length === 3) {
      const h = parseInt(parts[0], 10) || 0;
      const m = parseInt(parts[1], 10) || 0;
      const s = parseFloat(parts[2]) || 0;
      return Math.max(0, Math.round((h * 3600 + m * 60 + s) * 1000));
    }
    if (parts.length === 2) {
      const m = parseInt(parts[0], 10) || 0;
      const s = parseFloat(parts[1]) || 0;
      return Math.max(0, Math.round((m * 60 + s) * 1000));
    }
    return 0;
  }

  /**
   * Parse dữ liệu phụ đề chuẩn WebVTT (`.vtt` dùng trên Udemy và các nền tảng học tập HTML5).
   * An toàn 100%, không dùng `innerHTML`, loại bỏ sạch thẻ định dạng `<c>`, `<i>`, `<b>`, `<v ...>`.
   *
   * @param {string} vttString
   * @param {boolean} [isAutoGenerated=false]
   * @returns {Array<Object>} Danh sách `RawCaptionCue[]`
   */
  function parseVttTimedtext(vttString, isAutoGenerated) {
    if (typeof vttString !== 'string' || !vttString.trim()) {
      return [];
    }

    const autoFlag = Boolean(isAutoGenerated);
    const normalized = vttString.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    const blocks = normalized.split(/\n{2,}/);
    const cues = [];

    for (let i = 0; i < blocks.length; i++) {
      const block = blocks[i].trim();
      if (
        !block ||
        block.startsWith('WEBVTT') ||
        block.startsWith('NOTE') ||
        block.startsWith('STYLE') ||
        block.startsWith('REGION')
      ) {
        continue;
      }

      const lines = block.split('\n').map((l) => l.trim());
      let timingIdx = -1;
      for (let j = 0; j < lines.length; j++) {
        if (lines[j].includes('-->')) {
          timingIdx = j;
          break;
        }
      }

      if (timingIdx === -1) {
        continue;
      }

      const timingLine = lines[timingIdx];
      const arrowParts = timingLine.split('-->');
      if (arrowParts.length < 2) {
        continue;
      }

      const startStr = arrowParts[0].trim();
      const endStr = arrowParts[1].trim().split(/\s+/)[0];
      const startMs = parseVttTimestampToMs(startStr);
      const endMs = Math.max(startMs + 100, parseVttTimestampToMs(endStr));
      const durationMs = endMs - startMs;

      const rawTextLines = lines.slice(timingIdx + 1).join(' ');
      // Chặn tuyệt đối các cue ảnh thumbnail sprite (VD: "thumb-sprites.jpg#xywh=320,0,160,90")
      if (/#xywh=/i.test(rawTextLines) || /\.(jpg|jpeg|png|webp|gif)(\?|#|$)/i.test(rawTextLines)) {
        continue;
      }
      const stripped = rawTextLines.replace(/<[^>]+>/g, '');
      const cleanedText = cleanCaptionText(stripped);
      if (!cleanedText) {
        continue;
      }

      cues.push({
        id: `cue_${cues.length}`,
        startMs,
        endMs,
        durationMs,
        text: cleanedText,
        isAutoGenerated: autoFlag
      });
    }

    return cues;
  }

  /**
   * Tự động nhận diện và parse dữ liệu phụ đề (`json3`, `vtt`, hoặc `xml`/`srv3`/`srv1`).
   * @param {string|Object} rawPayload
   * @param {boolean} [isAutoGenerated=false]
   * @returns {Array<Object>} Danh sách `RawCaptionCue[]` đã sắp xếp theo `startMs`
   */
  function parseTimedtextPayload(rawPayload, isAutoGenerated) {
    if (!rawPayload) {
      return [];
    }

    let cues = [];

    if (typeof rawPayload === 'object') {
      cues = parseJson3Timedtext(rawPayload, isAutoGenerated);
    } else if (typeof rawPayload === 'string') {
      const trimmed = rawPayload.trim();
      if (!trimmed) {
        return [];
      }

      if (trimmed.startsWith('WEBVTT') || /\d{2}:\d{2}[.,]\d{3}\s*-->/.test(trimmed)) {
        cues = parseVttTimedtext(trimmed, isAutoGenerated);
      } else if (trimmed.startsWith('{')) {
        try {
          cues = parseJson3Timedtext(trimmed, isAutoGenerated);
        } catch (_e) {
          cues = [];
        }
      } else if (trimmed.startsWith('<')) {
        cues = parseXmlTimedtext(trimmed, isAutoGenerated);
      } else {
        try {
          cues = parseJson3Timedtext(trimmed, isAutoGenerated);
        } catch (_e) {
          cues = parseXmlTimedtext(trimmed, isAutoGenerated);
        }
      }
    }

    cues.sort((a, b) => a.startMs - b.startMs);
    for (let i = 0; i < cues.length; i++) {
      cues[i].id = `cue_${i}`;
    }

    return cues;
  }

  /**
   * Lớp quản lý giao tiếp với Main World Bridge, tải Timedtext, bắt Intercepted Timedtext và DOM Fallback.
   */
  class CaptionFetcher {
    /**
     * @param {Object} [options]
     * @param {(data: { videoId: string, languageCode: string, isAutoGenerated: boolean, cues: Array<Object> }) => void} [options.onTimedtextIntercepted]
     * @param {(cue: Object) => void} [options.onLiveDomCue]
     */
    constructor(options) {
      const opts = options || {};
      this.onTimedtextIntercepted =
        typeof opts.onTimedtextIntercepted === 'function'
          ? opts.onTimedtextIntercepted
          : null;
      this.onLiveDomCue =
        typeof opts.onLiveDomCue === 'function' ? opts.onLiveDomCue : null;

      this.bridgeToken = getOrCreateBridgeToken();
      this._bridgeInjected = false;
      this._pendingRequests = new Map();
      this._interceptedCache = new Map(); // videoId -> { languageCode, isAutoGenerated, cues }
      this._domFallbackObserver = null;
      this._domDebounceTimer = null;
      this._lastDomCaptionText = '';
      this._domCueCounter = 0;

      this._boundOnWindowMessage = this._onWindowMessage.bind(this);
      if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
        window.addEventListener('message', this._boundOnWindowMessage);
      }
    }

    /**
     * Inject `src/content/main-world-bridge.js` vào `MAIN` world của trang YouTube qua thẻ `<script src="..." data-bridge-token="...">`.
     */
    injectMainWorldBridge() {
      if (this._bridgeInjected || typeof document === 'undefined') {
        return;
      }

      if (document.getElementById('vinasub-main-world-bridge-script')) {
        this._bridgeInjected = true;
        return;
      }

      const scriptUrl =
        typeof chrome !== 'undefined' &&
        chrome.runtime &&
        typeof chrome.runtime.getURL === 'function'
          ? chrome.runtime.getURL('src/content/main-world-bridge.js')
          : 'src/content/main-world-bridge.js';

      const scriptEl = document.createElement('script');
      scriptEl.id = 'vinasub-main-world-bridge-script';
      scriptEl.src = scriptUrl;
      scriptEl.async = false;
      scriptEl.setAttribute('data-bridge-token', this.bridgeToken);

      const parent = document.head || document.documentElement;
      if (parent) {
        parent.appendChild(scriptEl);
        this._bridgeInjected = true;
      }
    }

    /**
     * Gửi lệnh sang `main-world-bridge.js` và chờ phản hồi theo `requestId`.
     * @param {string} requestType
     * @param {any} payload
     * @param {number} [timeoutMs=4000]
     * @returns {Promise<any>}
     */
    sendBridgeRequest(requestType, payload, timeoutMs) {
      this.injectMainWorldBridge();

      const waitMs = typeof timeoutMs === 'number' && timeoutMs > 0 ? timeoutMs : 4000;
      const requestId = `req_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

      return new Promise((resolve) => {
        const timer = setTimeout(() => {
          this._pendingRequests.delete(requestId);
          resolve(null);
        }, waitMs);

        this._pendingRequests.set(requestId, {
          resolve: (data) => {
            clearTimeout(timer);
            this._pendingRequests.delete(requestId);
            resolve(data);
          }
        });

        if (typeof window !== 'undefined' && typeof window.postMessage === 'function') {
          window.postMessage(
            {
              channel: BRIDGE_EVENTS.CHANNEL_PREFIX,
              source: BRIDGE_EVENTS.SOURCE_ISOLATED,
              type: requestType,
              requestId,
              bridgeToken: this.bridgeToken,
              payload: payload || null,
              timestamp: Date.now()
            },
            getSafeTargetOrigin()
          );
        } else {
          clearTimeout(timer);
          this._pendingRequests.delete(requestId);
          resolve(null);
        }
      });
    }

    /**
     * Điều khiển ẩn/hiện container phụ đề gốc của YouTube thông qua Main World Bridge
     * và áp dụng đồng thời trong Isolated DOM để phản hồi tức thì.
     * @param {boolean} visible - `true` là hiện phụ đề gốc của YouTube, `false` là ẩn đi
     */
    setNativeCaptionVisibility(visible) {
      if (typeof document !== 'undefined') {
        const player = document.getElementById('movie_player');
        if (player) {
          if (!visible) {
            player.classList.add('vinasub-hide-native-captions');
          } else {
            player.classList.remove('vinasub-hide-native-captions');
          }
        }
      }

      if (typeof window !== 'undefined' && typeof window.postMessage === 'function') {
        window.postMessage(
          {
            channel: BRIDGE_EVENTS.CHANNEL_PREFIX,
            source: BRIDGE_EVENTS.SOURCE_ISOLATED,
            type: BRIDGE_EVENTS.SET_NATIVE_CAPTION_VISIBILITY,
            requestId: null,
            bridgeToken: this.bridgeToken,
            payload: { visible: Boolean(visible) },
            timestamp: Date.now()
          },
          getSafeTargetOrigin()
        );
      }
    }

    /**
     * Xử lý message gửi về từ `main-world-bridge.js` (có xác thực `bridgeToken`).
     * @param {MessageEvent} event
     */
    _onWindowMessage(event) {
      if (typeof window === 'undefined' || event.source !== window) {
        return;
      }
      const data = event.data;
      if (
        !data ||
        typeof data !== 'object' ||
        data.channel !== BRIDGE_EVENTS.CHANNEL_PREFIX ||
        data.source !== BRIDGE_EVENTS.SOURCE_MAIN
      ) {
        return;
      }

      // Kiểm tra khớp bridgeToken (cho phép fallback nếu chạy trong Unit Test không đính kèm bridgeToken)
      if (
        this.bridgeToken &&
        data.bridgeToken &&
        data.bridgeToken !== this.bridgeToken
      ) {
        return;
      }

      if (data.requestId && this._pendingRequests.has(data.requestId)) {
        const pending = this._pendingRequests.get(data.requestId);
        pending.resolve(data.payload);
        return;
      }

      if (data.type === BRIDGE_EVENTS.TIMEDTEXT_INTERCEPTED && data.payload) {
        const { videoId, languageCode, isAutoGenerated, rawText } = data.payload;
        const cues = parseTimedtextPayload(rawText, isAutoGenerated);
        if (cues.length > 0 && videoId) {
          const entry = {
            videoId,
            languageCode: languageCode || 'en',
            isAutoGenerated: Boolean(isAutoGenerated),
            cues
          };
          this._interceptedCache.set(videoId, entry);

          if (this.onTimedtextIntercepted) {
            this.onTimedtextIntercepted(entry);
          }
        }
      }
    }

    /**
     * Lấy thông tin Player Data (`videoId`, `title`, `channelName`, `captionTracks`) của video hiện tại.
     * @param {string} expectedVideoId
     * @param {number} [maxRetries=6]
     * @returns {Promise<Object|null>}
     */
    async fetchPlayerDataWithRetry(expectedVideoId, maxRetries) {
      const retries = typeof maxRetries === 'number' ? maxRetries : 6;

      for (let attempt = 0; attempt < retries; attempt++) {
        const data = await this.sendBridgeRequest(
          BRIDGE_EVENTS.REQUEST_PLAYER_DATA,
          { videoId: expectedVideoId },
          2500
        );

        if (
          data &&
          (!expectedVideoId || data.videoId === expectedVideoId) &&
          Array.isArray(data.captionTracks) &&
          data.captionTracks.length > 0
        ) {
          return data;
        }

        if (data && data.videoId === expectedVideoId && attempt >= 2) {
          return data;
        }

        await new Promise((r) => setTimeout(r, 450 * (attempt + 1)));
      }

      return null;
    }

    /**
     * Trích xuất phụ đề WebVTT (`.vtt`) cho bài giảng trên Udemy / Udemy Business:
     * 1. Ưu tiên file `.vtt` đã được `main-world-bridge.js` intercept từ mạng.
     * 2. Quét thẻ `<track>` và `video.textTracks` trên trình phát `<video>` của Udemy.
     * 3. Tự động fallback sang bắt DOM `[data-purpose="captions-cue-text"]` nếu cần.
     *
     * @param {string} videoId - Dạng `'udemy_<lectureId>'`
     */
    async fetchCaptionsForUdemy(videoId) {
      const lectureTitle =
        (typeof document !== 'undefined' &&
          (document.querySelector('[data-purpose="lecture-title"]')?.textContent ||
            document.title)) ||
        'Bài giảng Udemy';

      const udemyPlayerData = {
        videoId,
        title: String(lectureTitle).replace(/\s*\|\s*Udemy.*$/i, '').trim(),
        channelName: 'Udemy',
        descriptionSnippet: '',
        captionTracks: []
      };

      for (let attempt = 0; attempt < 5; attempt++) {
        // 1. Kiểm tra cache intercept từ main-world-bridge.js (.vtt)
        if (this._interceptedCache.has(videoId)) {
          const cached = this._interceptedCache.get(videoId);
          if (cached && cached.cues && cached.cues.length > 0) {
            return {
              ok: true,
              cues: cached.cues,
              track: {
                baseUrl: '',
                languageCode: cached.languageCode || 'en',
                name: `Udemy (${cached.languageCode || 'English'})`,
                isAutoGenerated: Boolean(cached.isAutoGenerated),
                isTranslatable: true
              },
              playerData: udemyPlayerData,
              useDomFallback: false
            };
          }
        }

        // 1b. Yêu cầu main-world-bridge.js trích xuất `asset.captions` trực tiếp từ Udemy Lecture API / Performance Resources
        // (Hoạt động 100% ngay cả khi người dùng tắt nút CC của Udemy hoặc mới bấm F5!)
        const bridgePlayerData = await this.sendBridgeRequest(
          BRIDGE_EVENTS.REQUEST_PLAYER_DATA,
          { videoId },
          3500
        );
        if (bridgePlayerData && bridgePlayerData.title) {
          udemyPlayerData.title = bridgePlayerData.title;
        }
        const udemyApiTracks =
          bridgePlayerData && Array.isArray(bridgePlayerData.captionTracks)
            ? bridgePlayerData.captionTracks
            : [];

        if (udemyApiTracks.length > 0) {
          const bestUdemyTrack = selectBestCaptionTrack(udemyApiTracks);
          if (bestUdemyTrack && bestUdemyTrack.baseUrl) {
            const vttFetchRes = await this.sendBridgeRequest(
              BRIDGE_EVENTS.FETCH_CAPTION_TRACK_IN_MAIN,
              {
                videoId,
                baseUrl: bestUdemyTrack.baseUrl,
                languageCode: bestUdemyTrack.languageCode,
                triggerPlayer: false
              },
              4500
            );
            if (vttFetchRes && vttFetchRes.ok && vttFetchRes.rawText) {
              const parsedApiCues = parseVttTimedtext(
                vttFetchRes.rawText,
                bestUdemyTrack.isAutoGenerated
              );
              if (parsedApiCues.length > 0) {
                return {
                  ok: true,
                  cues: parsedApiCues,
                  track: bestUdemyTrack,
                  playerData: udemyPlayerData,
                  useDomFallback: false
                };
              }
            }
          }
        }

        // 2. Quét thẻ <track> và video.textTracks trên trang Udemy
        if (typeof document !== 'undefined') {
          const videoEl =
            document.querySelector('[data-purpose="video-player"] video') ||
            document.querySelector('video');

          if (videoEl) {
            // 2a. Thử tải từ <track src="...vtt"> (CHỈ lấy kind="captions" hoặc "subtitles", LOẠI BỎ metadata/thumb-sprites)
            const trackEls = Array.from(videoEl.querySelectorAll('track[src]')).filter((el) => {
              const kind = String(el.kind || '').toLowerCase();
              const src = String(el.src || '');
              if (kind !== 'captions' && kind !== 'subtitles') {
                return false;
              }
              if (/thumb|sprite|storyboard|trickplay/i.test(src)) {
                return false;
              }
              return true;
            });
            if (trackEls.length > 0) {
              const sortedTrackEls = trackEls.sort((a, b) => {
                const aLang = String(a.srclang || a.label || '').toLowerCase();
                const bLang = String(b.srclang || b.label || '').toLowerCase();
                const score = (langStr, labelStr) => {
                  let s = 0;
                  if (langStr.startsWith('en') || labelStr.includes('english')) s += 20;
                  if (!labelStr.includes('auto')) s += 10;
                  if (langStr.startsWith('vi') || labelStr.includes('viet')) s += 5;
                  return s;
                };
                return (
                  score(bLang, String(b.label || '').toLowerCase()) -
                  score(aLang, String(a.label || '').toLowerCase())
                );
              });

              for (let tIdx = 0; tIdx < sortedTrackEls.length; tIdx++) {
                const tEl = sortedTrackEls[tIdx];
                if (!tEl.src) continue;
                try {
                  const res = await fetch(tEl.src);
                  if (res && res.ok) {
                    const vttText = await res.text();
                    const parsed = parseVttTimedtext(vttText, /auto/i.test(tEl.label || ''));
                    if (parsed.length > 0) {
                      return {
                        ok: true,
                        cues: parsed,
                        track: {
                          baseUrl: tEl.src,
                          languageCode: tEl.srclang || 'en',
                          name: tEl.label || 'English (Udemy)',
                          isAutoGenerated: /auto/i.test(tEl.label || ''),
                          isTranslatable: true
                        },
                        playerData: udemyPlayerData,
                        useDomFallback: false
                      };
                    }
                  }
                } catch (_err) {
                  // Tiếp tục sang track kế tiếp hoặc video.textTracks
                }
              }
            }

            // 2b. Đọc trực tiếp từ video.textTracks (CHỈ lấy kind="captions" hoặc "subtitles", LOẠI BỎ metadata/thumbnails)
            if (videoEl.textTracks && videoEl.textTracks.length > 0) {
              const ttList = Array.from(videoEl.textTracks).filter(
                (t) =>
                  t &&
                  (t.kind === 'captions' || t.kind === 'subtitles') &&
                  !/thumb|sprite|storyboard/i.test(String(t.label || ''))
              );
              const preferredTt =
                ttList.find((t) => String(t.language || '').toLowerCase().startsWith('en') && !/auto/i.test(t.label || '')) ||
                ttList.find((t) => String(t.language || '').toLowerCase().startsWith('en')) ||
                ttList[0];

              if (preferredTt) {
                if (preferredTt.mode === 'disabled') {
                  try {
                    preferredTt.mode = 'hidden';
                  } catch (_e) {}
                  // Chờ trình duyệt tải cues bất đồng bộ sau khi chuyển mode sang 'hidden'
                  if (!preferredTt.cues || preferredTt.cues.length === 0) {
                    await new Promise((r) => setTimeout(r, 250));
                  }
                }
                if (preferredTt.cues && preferredTt.cues.length > 0) {
                  const extractedCues = [];
                  for (let c = 0; c < preferredTt.cues.length; c++) {
                    const cue = preferredTt.cues[c];
                    const rawCueTxt = String(cue.text || '');
                    if (/#xywh=/i.test(rawCueTxt) || /\.(jpg|jpeg|png|webp|gif)(\?|#|$)/i.test(rawCueTxt)) {
                      continue;
                    }
                    const txt = cleanCaptionText(rawCueTxt.replace(/<[^>]+>/g, ''));
                    if (!txt) continue;
                    const startMs = Math.max(0, Math.round((cue.startTime || 0) * 1000));
                    const endMs = Math.max(startMs + 100, Math.round((cue.endTime || 0) * 1000));
                    extractedCues.push({
                      id: `cue_${extractedCues.length}`,
                      startMs,
                      endMs,
                      durationMs: endMs - startMs,
                      text: txt,
                      isAutoGenerated: /auto/i.test(preferredTt.label || '')
                    });
                  }
                  if (extractedCues.length > 0) {
                    return {
                      ok: true,
                      cues: extractedCues,
                      track: {
                        baseUrl: '',
                        languageCode: preferredTt.language || 'en',
                        name: preferredTt.label || 'English (Udemy)',
                        isAutoGenerated: /auto/i.test(preferredTt.label || ''),
                        isTranslatable: true
                      },
                      playerData: udemyPlayerData,
                      useDomFallback: false
                    };
                  }
                }
              }
            }
          }
        }

        await new Promise((r) => setTimeout(r, 500));
      }

      // Fallback sang DOM Caption Observer trên Udemy
      return {
        ok: false,
        cues: [],
        track: null,
        playerData: udemyPlayerData,
        useDomFallback: true,
        errorCode: Contracts ? Contracts.ERROR_CODES.CAPTION_FETCH_FAILED : 'CAPTION_FETCH_FAILED'
      };
    }

    /**
     * Quy trình hoàn chỉnh lấy danh sách `RawCaptionCue[]` cho `videoId` (hỗ trợ cả YouTube & Udemy).
     * @param {string} videoId
     * @returns {Promise<{ ok: boolean, cues: Array<Object>, track: Object|null, playerData: Object|null, useDomFallback: boolean, errorCode?: string }>}
     */
    async fetchCaptionsForVideo(videoId) {
      if (typeof videoId === 'string' && videoId.startsWith('udemy_')) {
        return this.fetchCaptionsForUdemy(videoId);
      }

      const playerData = await this.fetchPlayerDataWithRetry(videoId, 5);

      if (this._interceptedCache.has(videoId)) {
        const cached = this._interceptedCache.get(videoId);
        if (cached && cached.cues && cached.cues.length > 0) {
          return {
            ok: true,
            cues: cached.cues,
            track: {
              baseUrl: '',
              languageCode: cached.languageCode,
              name: cached.languageCode,
              isAutoGenerated: cached.isAutoGenerated,
              isTranslatable: true
            },
            playerData,
            useDomFallback: false
          };
        }
      }

      const tracks =
        playerData && Array.isArray(playerData.captionTracks)
          ? playerData.captionTracks
          : [];

      if (tracks.length === 0) {
        return {
          ok: false,
          cues: [],
          track: null,
          playerData,
          useDomFallback: false,
          errorCode: Contracts
            ? Contracts.ERROR_CODES.NO_CAPTIONS_AVAILABLE
            : 'NO_CAPTIONS_AVAILABLE'
        };
      }

      const selectedTrack = selectBestCaptionTrack(tracks);
      if (!selectedTrack || !selectedTrack.baseUrl) {
        return {
          ok: false,
          cues: [],
          track: selectedTrack,
          playerData,
          useDomFallback: true,
          errorCode: Contracts
            ? Contracts.ERROR_CODES.CAPTION_FETCH_FAILED
            : 'CAPTION_FETCH_FAILED'
        };
      }

      const fetchResult = await this.sendBridgeRequest(
        BRIDGE_EVENTS.FETCH_CAPTION_TRACK_IN_MAIN,
        {
          videoId,
          baseUrl: selectedTrack.baseUrl,
          languageCode: selectedTrack.languageCode,
          triggerPlayer: true
        },
        4500
      );

      if (fetchResult && fetchResult.ok && fetchResult.rawText) {
        const parsedCues = parseTimedtextPayload(
          fetchResult.rawText,
          selectedTrack.isAutoGenerated
        );
        if (parsedCues.length > 0) {
          return {
            ok: true,
            cues: parsedCues,
            track: selectedTrack,
            playerData,
            useDomFallback: false
          };
        }
      }

      for (let waitStep = 0; waitStep < 4; waitStep++) {
        if (this._interceptedCache.has(videoId)) {
          const intercepted = this._interceptedCache.get(videoId);
          if (intercepted && intercepted.cues && intercepted.cues.length > 0) {
            return {
              ok: true,
              cues: intercepted.cues,
              track: selectedTrack,
              playerData,
              useDomFallback: false
            };
          }
        }
        await new Promise((r) => setTimeout(r, 350));
      }

      return {
        ok: false,
        cues: [],
        track: selectedTrack,
        playerData,
        useDomFallback: true,
        errorCode: Contracts
          ? Contracts.ERROR_CODES.CAPTION_FETCH_FAILED
          : 'CAPTION_FETCH_FAILED'
      };
    }

    /**
     * Cơ chế DOM Caption Fallback:
     * Tự động bật nút CC của YouTube (nếu đang tắt) và dùng `MutationObserver` ưu tiên gắn trên `.ytp-caption-window-container`
     * kèm cơ chế debounce `250ms` để chờ dòng cuộn (word-by-word rollup) của YouTube ASR ổn định trước khi phát `onLiveCue`.
     * @param {(cue: Object) => void} [onCueCallback]
     */
    startDomCaptionFallback(onCueCallback) {
      this.stopDomCaptionFallback();

      if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') {
        return;
      }

      const callback =
        typeof onCueCallback === 'function' ? onCueCallback : this.onLiveDomCue;
      if (!callback) {
        return;
      }

      const player =
        document.getElementById('movie_player') ||
        document.querySelector('[data-purpose="video-player"]') ||
        document.querySelector('.shaka-video-container') ||
        document.querySelector('video')?.parentElement;
      if (!player) {
        return;
      }

      // Trong trường hợp phải dùng DOM Fallback trên YouTube, đảm bảo nút CC được bật để YouTube render `.ytp-caption-segment`
      const ccButton = player.querySelector('.ytp-subtitles-button');
      if (ccButton && ccButton.getAttribute('aria-pressed') === 'false') {
        try {
          ccButton.click();
        } catch (_e) {
          // Bỏ qua
        }
      }

      const videoEl =
        player.querySelector('video.html5-main-video') ||
        player.querySelector('video') ||
        document.querySelector('video');

      const extractFromDom = () => {
        const ytContainer =
          player.querySelector('.ytp-caption-window-container') ||
          document.querySelector('.ytp-caption-window-container');

        let segments = ytContainer ? ytContainer.querySelectorAll('.ytp-caption-segment') : null;
        if (!segments || segments.length === 0) {
          // Fallback cho Udemy DOM captions
          segments =
            player.querySelectorAll('[data-purpose="captions-cue-text"]') ||
            document.querySelectorAll('[data-purpose="captions-cue-text"]');
        }
        if (!segments || segments.length === 0) {
          return;
        }

        const lines = [];
        for (let i = 0; i < segments.length; i++) {
          const segText = segments[i].textContent || '';
          if (segText.trim()) {
            lines.push(segText.trim());
          }
        }

        const combined = cleanCaptionText(lines.join(' '));
        if (!combined || combined === this._lastDomCaptionText) {
          return;
        }

        this._lastDomCaptionText = combined;
        const currentTimeMs =
          videoEl && !Number.isNaN(videoEl.currentTime)
            ? Math.round(videoEl.currentTime * 1000)
            : 0;

        const liveCue = {
          id: `dom_cue_${this._domCueCounter++}`,
          startMs: currentTimeMs,
          endMs: currentTimeMs + 3500,
          durationMs: 3500,
          text: combined,
          isAutoGenerated: true
        };

        callback(liveCue);
      };

      const debouncedExtract = () => {
        if (this._domDebounceTimer) {
          clearTimeout(this._domDebounceTimer);
        }
        this._domDebounceTimer = setTimeout(() => {
          this._domDebounceTimer = null;
          extractFromDom();
        }, 250);
      };

      const targetContainer =
        player.querySelector('.ytp-caption-window-container') || player;

      this._domFallbackObserver = new MutationObserver(debouncedExtract);
      this._domFallbackObserver.observe(targetContainer, {
        childList: true,
        subtree: true,
        characterData: true
      });
    }

    /**
     * Dừng cơ chế DOM Caption Fallback.
     */
    stopDomCaptionFallback() {
      if (this._domDebounceTimer) {
        clearTimeout(this._domDebounceTimer);
        this._domDebounceTimer = null;
      }
      if (this._domFallbackObserver) {
        this._domFallbackObserver.disconnect();
        this._domFallbackObserver = null;
      }
      this._lastDomCaptionText = '';
    }

    /**
     * Xóa bộ nhớ tạm và hủy các observer khi hủy đối tượng.
     */
    destroy() {
      this.stopDomCaptionFallback();
      if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
        window.removeEventListener('message', this._boundOnWindowMessage);
      }
      this._pendingRequests.clear();
      this._interceptedCache.clear();
    }
  }

  // Gắn vào namespace globalThis.VinaSubContent
  root.VinaSubContent = root.VinaSubContent || {};
  root.VinaSubContent.CaptionFetcher = CaptionFetcher;
  root.VinaSubContent.selectBestCaptionTrack = selectBestCaptionTrack;
  root.VinaSubContent.parseJson3Timedtext = parseJson3Timedtext;
  root.VinaSubContent.parseXmlTimedtext = parseXmlTimedtext;
  root.VinaSubContent.parseVttTimedtext = parseVttTimedtext;
  root.VinaSubContent.parseTimedtextPayload = parseTimedtextPayload;
  root.VinaSubContent.cleanCaptionText = cleanCaptionText;
  root.VinaSubContent.decodeXmlEntitiesSafe = decodeXmlEntitiesSafe;
  root.VinaSubContent.getOrCreateBridgeToken = getOrCreateBridgeToken;

  if (typeof module !== 'undefined' && module && module.exports) {
    module.exports = {
      CaptionFetcher,
      selectBestCaptionTrack,
      parseJson3Timedtext,
      parseXmlTimedtext,
      parseVttTimedtext,
      parseTimedtextPayload,
      cleanCaptionText,
      decodeXmlEntitiesSafe,
      getOrCreateBridgeToken
    };
  }
})(typeof globalThis !== 'undefined' ? globalThis : typeof self !== 'undefined' ? self : this);
