/**
 * @fileoverview VinaSub Smart Sentence Merger & Binary Search Engine
 *
 * Giải quyết bài toán cốt lõi của phụ đề tự động YouTube (ASR):
 * 1. Khử chồng lấn thời gian (De-overlap):
 *    - Cắt `cue[i].endMs = Math.min(cue[i].endMs, cue[i+1].startMs)`.
 *    - Khử trùng lặp văn bản (Deduplicate prefix/suffix overlap) khi cue sau lặp lại dòng cuối của cue trước.
 * 2. Gộp câu thông minh theo `MERGE_CONSTRAINTS` (`MAX_CHARS: 140`, `MAX_DURATION_MS: 7000`, `PAUSE_GAP_MS: 800`, `MIN_CHARS_FOR_CLAUSE_SPLIT: 45`):
 *    - Ngắt câu ngay khi gặp dấu kết thúc câu (`.`, `?`, `!`, `…`, `。`, `？`, `！`).
 *    - Ngắt câu khi khoảng lặng giữa 2 cue `gap >= PAUSE_GAP_MS (800ms)`.
 *    - Ngắt mệnh đề khi độ dài hiện tại `>= MIN_CHARS_FOR_CLAUSE_SPLIT (45)` và gặp dấu `,`, `;`, `:`
 *      hoặc từ nối (`but`, `because`, `however`, `although`, `and then`, `so that`).
 *    - Bắt buộc ngắt khi vượt `MAX_CHARS (140)` hoặc `MAX_DURATION_MS (7000)`.
 * 3. Tìm kiếm nhị phân `findActiveSegment(segments, currentTimeMs)` với độ phức tạp `O(log N)`
 *    để khớp phụ đề tức thì (`< 1ms`) khi video đang chạy hoặc khi người dùng tua (`seeking`).
 */

(function (root) {
  'use strict';

  const Contracts =
    (root && root.VinaSubContracts) ||
    (typeof require === 'function' ? require('../shared/contracts.js') : null);

  const DEFAULT_CONSTRAINTS = Object.freeze({
    MAX_CHARS: 140,
    MAX_DURATION_MS: 7000,
    PAUSE_GAP_MS: 800,
    MIN_CHARS_FOR_CLAUSE_SPLIT: 45
  });

  const MERGE_CONSTRAINTS =
    Contracts && Contracts.MERGE_CONSTRAINTS
      ? Contracts.MERGE_CONSTRAINTS
      : DEFAULT_CONSTRAINTS;

  /**
   * Các từ viết tắt tiếng Anh phổ biến có dấu chấm nhưng KHÔNG phải kết thúc câu.
   */
  const COMMON_ABBREVIATIONS = new Set([
    'mr.',
    'mrs.',
    'ms.',
    'dr.',
    'prof.',
    'sr.',
    'jr.',
    'vs.',
    'etc.',
    'e.g.',
    'i.e.',
    'st.',
    'mt.',
    'inc.',
    'ltd.',
    'co.',
    'corp.',
    'u.s.',
    'u.k.'
  ]);

  /**
   * Kiểm tra xem một chuỗi có kết thúc bằng dấu ngắt câu hoàn chỉnh hay không (`.`, `?`, `!`, `…`, `。`, `？`, `！`).
   * Hỗ trợ cả trường hợp có dấu ngoặc kép / ngoặc đơn đóng ở cuối câu (VD: `"Hello world."`).
   * @param {string} text
   * @returns {boolean}
   */
  function endsWithSentenceTerminator(text) {
    if (typeof text !== 'string') {
      return false;
    }
    const trimmed = text.trim();
    if (!trimmed) {
      return false;
    }

    // Kiểm tra các dấu kết thúc câu không phải dấu chấm đơn (luôn là kết thúc câu)
    if (/[?!…？！。]["')\]}]*$/.test(trimmed)) {
      return true;
    }

    // Kiểm tra dấu ba chấm (...)
    if (/\.{3,}["')\]}]*$/.test(trimmed)) {
      return true;
    }

    // Kiểm tra dấu chấm câu (.) có thể kèm dấu đóng ngoặc/nháy ở cuối
    if (/\.["')\]}]*$/.test(trimmed)) {
      const words = trimmed.split(/\s+/);
      const rawLastWord = (words[words.length - 1] || '').replace(/["')\]}]+$/g, '');
      const cleanLastWordLower = rawLastWord.replace(/^[("'\[{]+/g, '').toLowerCase();
      if (COMMON_ABBREVIATIONS.has(cleanLastWordLower)) {
        return false;
      }
      // Tránh ngắt nhầm chữ viết tắt 1 chữ cái hoa như "J. K. Rowling"
      const cleanLastWordCase = rawLastWord.replace(/^[("'\[{]+/g, '');
      if (/^[A-Z]\.$/.test(cleanLastWordCase)) {
        return false;
      }
      return true;
    }

    return false;
  }

  /**
   * Kiểm tra xem chuỗi hiện tại có kết thúc bằng dấu ngắt mệnh đề (`,`, `;`, `:`) hay không.
   * @param {string} text
   * @returns {boolean}
   */
  function endsWithClausePunctuation(text) {
    if (typeof text !== 'string') {
      return false;
    }
    return /[,;:，；：]$/.test(text.trim());
  }

  /**
   * Kiểm tra xem mảnh tiếp theo có bắt đầu bằng liên từ nối mệnh đề
   * (`but`, `because`, `however`, `although`, `and then`, `so that`) hay không.
   * @param {string} nextText
   * @returns {boolean}
   */
  function startsWithClauseConjunction(nextText) {
    if (typeof nextText !== 'string') {
      return false;
    }
    const trimmed = nextText.trim();
    return /^(?:but|because|however|although|and\s+then|so\s+that)\b/i.test(trimmed);
  }

  /**
   * Kiểm tra xem chuỗi hiện tại có kết thúc bằng liên từ nối mệnh đề hay không.
   * @param {string} currentText
   * @returns {boolean}
   */
  function endsWithClauseConjunction(currentText) {
    if (typeof currentText !== 'string') {
      return false;
    }
    const trimmed = currentText.trim();
    return /\b(?:but|because|however|although|and\s+then|so\s+that)[,;:]?$/i.test(trimmed);
  }

  /**
   * Khử trùng lặp văn bản khi cue sau lặp lại phần cuối của cue trước (đặc trưng của YouTube ASR 2-line rollup).
   * Ví dụ:
   * - prevText: "welcome to our channel"
   * - nextText: "to our channel today we will build"
   * -> Trả về phần mới: "today we will build"
   * @param {string} prevText
   * @param {string} nextText
   * @returns {string} Văn bản của `nextText` sau khi đã bỏ phần trùng lặp ở đầu
   */
  function deduplicateOverlappingText(prevText, nextText) {
    if (typeof prevText !== 'string' || typeof nextText !== 'string') {
      return (nextText || '').trim();
    }

    const cleanPrev = prevText.trim();
    const cleanNext = nextText.trim();

    if (!cleanPrev || !cleanNext) {
      return cleanNext;
    }

    const lowerPrev = cleanPrev.toLowerCase();
    const lowerNext = cleanNext.toLowerCase();

    // Trường hợp 1: nextText giống hệt prevText hoặc nằm trọn ở cuối prevText
    if (lowerPrev === lowerNext || lowerPrev.endsWith(' ' + lowerNext)) {
      return '';
    }

    // Trường hợp 2: nextText bắt đầu bằng toàn bộ prevText (VD: prev="hello", next="hello world")
    if (lowerNext.startsWith(lowerPrev + ' ')) {
      return cleanNext.slice(cleanPrev.length).trim();
    }

    // Trường hợp 3: So khớp theo từ (tìm hậu tố dài nhất của prevText trùng với tiền tố của nextText)
    const prevWords = cleanPrev.split(/\s+/);
    const nextWords = cleanNext.split(/\s+/);
    const maxOverlap = Math.min(prevWords.length, nextWords.length, 12);

    for (let k = maxOverlap; k >= 1; k--) {
      let isMatch = true;
      let singleWordCleaned = '';
      for (let i = 0; i < k; i++) {
        const pw = prevWords[prevWords.length - k + i]
          .toLowerCase()
          .replace(/[.,?!;:"']+$/g, '');
        const nw = nextWords[i].toLowerCase().replace(/[.,?!;:"']+$/g, '');
        if (!pw || pw !== nw) {
          isMatch = false;
          break;
        }
        if (k === 1) {
          singleWordCleaned = nw;
        }
      }
      // Với k === 1, chỉ cắt nếu từ đã loại bỏ dấu câu có độ dài >= 3 ký tự (tránh cắt nhầm đại từ ngắn "I", "a", "to")
      if (isMatch) {
        if (k === 1 && singleWordCleaned.length < 3) {
          continue;
        }
        return nextWords.slice(k).join(' ').trim();
      }
    }

    return cleanNext;
  }

  /**
   * Bước 1: Khử chồng lấn thời gian (De-overlap timestamps) và khử trùng lặp text giữa các cue liên tiếp.
   * @param {Array<Object>} rawCues - Danh sách `RawCaptionCue[]`
   * @returns {Array<Object>} Danh sách `RawCaptionCue[]` đã làm sạch và không còn chồng lấn thời gian
   */
  function deoverlapCues(rawCues) {
    if (!Array.isArray(rawCues) || rawCues.length === 0) {
      return [];
    }

    const sorted = rawCues
      .filter((c) => c && typeof c.text === 'string' && c.text.trim().length > 0)
      .map((c, idx) => {
        const startMs = Math.max(0, Number(c.startMs) || 0);
        const rawEnd = Number(c.endMs);
        const durationMs =
          !Number.isNaN(rawEnd) && rawEnd > startMs
            ? rawEnd - startMs
            : Math.max(100, Number(c.durationMs) || 2000);
        return {
          id: c.id || `cue_${idx}`,
          startMs,
          endMs: startMs + durationMs,
          durationMs,
          text: c.text.replace(/\s+/g, ' ').trim(),
          isAutoGenerated: Boolean(c.isAutoGenerated)
        };
      })
      .sort((a, b) => a.startMs - b.startMs);

    if (sorted.length === 0) {
      return [];
    }

    const deduped = [];
    for (let i = 0; i < sorted.length; i++) {
      const current = Object.assign({}, sorted[i]);

      if (deduped.length > 0) {
        const prev = deduped[deduped.length - 1];

        if (current.startMs <= prev.endMs + 1000) {
          const uniqueText = deduplicateOverlappingText(prev.text, current.text);
          if (!uniqueText) {
            if (current.endMs > prev.endMs && current.startMs < prev.endMs) {
              prev.endMs = Math.max(
                prev.endMs,
                Math.min(current.endMs, prev.startMs + 5000)
              );
              prev.durationMs = prev.endMs - prev.startMs;
            }
            continue;
          }
          current.text = uniqueText;
        }
      }

      deduped.push(current);
    }

    // Cắt chồng lấn thời gian: cue[i].endMs = Math.min(cue[i].endMs, cue[i+1].startMs)
    const result = [];
    for (let i = 0; i < deduped.length; i++) {
      const cue = deduped[i];
      if (i < deduped.length - 1) {
        const nextCue = deduped[i + 1];
        if (cue.endMs > nextCue.startMs) {
          cue.endMs = Math.min(cue.endMs, nextCue.startMs);
        }
      }

      if (cue.endMs <= cue.startMs) {
        if (i < deduped.length - 1 && deduped[i + 1].startMs === cue.startMs) {
          deduped[i + 1].text = `${cue.text} ${deduped[i + 1].text}`
            .replace(/\s+/g, ' ')
            .trim();
          continue;
        }
        cue.endMs = cue.startMs + 50;
      }

      cue.durationMs = cue.endMs - cue.startMs;
      result.push(cue);
    }

    return result;
  }

  /**
   * Nối 2 mảnh văn bản phụ đề sao cho khoảng trắng chuẩn xác.
   * @param {string} left
   * @param {string} right
   * @returns {string}
   */
  function joinCueTexts(left, right) {
    const a = (left || '').trim();
    const b = (right || '').trim();
    if (!a) return b;
    if (!b) return a;
    if (/^[,.;:?!…)]/.test(b)) {
      return `${a}${b}`;
    }
    return `${a} ${b}`;
  }

  /**
   * Bước 2: Gộp danh sách `RawCaptionCue[]` thành danh sách `MergedSubtitleSegment[]` hoàn chỉnh theo ngữ cảnh.
   * @param {Array<Object>} rawCues - Danh sách `RawCaptionCue[]`
   * @param {Partial<typeof DEFAULT_CONSTRAINTS>} [customConstraints]
   * @returns {Array<Object>} Danh sách `MergedSubtitleSegment[]`
   */
  function mergeCuesIntoSentences(rawCues, customConstraints) {
    const constraints = Object.assign({}, MERGE_CONSTRAINTS, customConstraints || {});
    const maxChars = Number(constraints.MAX_CHARS) || 140;
    const maxDurationMs = Number(constraints.MAX_DURATION_MS) || 7000;
    const pauseGapMs = Number(constraints.PAUSE_GAP_MS) || 800;
    const minCharsForClauseSplit = Number(constraints.MIN_CHARS_FOR_CLAUSE_SPLIT) || 45;

    const cleanCues = deoverlapCues(rawCues);
    if (cleanCues.length === 0) {
      return [];
    }

    const segments = [];
    let accStartMs = cleanCues[0].startMs;
    let accEndMs = cleanCues[0].endMs;
    let accText = cleanCues[0].text;
    let accCueIds = [cleanCues[0].id];

    const flushSegment = () => {
      const finalText = accText.replace(/\s+/g, ' ').trim();
      if (!finalText) {
        return;
      }
      const index = segments.length;
      const startMs = accStartMs;
      const endMs = Math.max(startMs + 50, accEndMs);
      segments.push({
        segmentId: `seg_${index}`,
        index,
        startMs,
        endMs,
        durationMs: endMs - startMs,
        originalText: finalText,
        translatedText: '',
        translationStatus: 'PENDING',
        sourceCueIds: accCueIds.slice()
      });
    };

    for (let i = 1; i < cleanCues.length; i++) {
      const nextCue = cleanCues[i];
      const gapMs = nextCue.startMs - accEndMs;
      const candidateText = joinCueTexts(accText, nextCue.text);
      const candidateDurationMs = nextCue.endMs - accStartMs;

      const hasSentenceEnd = endsWithSentenceTerminator(accText);
      const hasLongPause = gapMs >= pauseGapMs;
      const hasClauseSplit =
        accText.length >= minCharsForClauseSplit &&
        (endsWithClausePunctuation(accText) ||
          endsWithClauseConjunction(accText) ||
          startsWithClauseConjunction(nextCue.text));
      const exceedsMaxChars = candidateText.length > maxChars;
      const exceedsMaxDuration = candidateDurationMs > maxDurationMs;

      if (
        hasSentenceEnd ||
        hasLongPause ||
        hasClauseSplit ||
        exceedsMaxChars ||
        exceedsMaxDuration
      ) {
        flushSegment();
        accStartMs = nextCue.startMs;
        accEndMs = nextCue.endMs;
        accText = nextCue.text;
        accCueIds = [nextCue.id];
      } else {
        accEndMs = nextCue.endMs;
        accText = candidateText;
        accCueIds.push(nextCue.id);
      }
    }

    flushSegment();

    return segments;
  }

  /**
   * Tìm kiếm nhị phân `O(log N)` để lấy `MergedSubtitleSegment` đang khớp với `currentTimeMs`.
   * @param {Array<Object>} segments - Danh sách `MergedSubtitleSegment[]` đã sắp xếp tăng dần theo `startMs`
   * @param {number} currentTimeMs - Thời điểm hiện tại của video (mili-giây)
   * @returns {Object|null} Đoạn `MergedSubtitleSegment` đang hoạt động hoặc `null` nếu đang ở khoảng lặng
   */
  function findActiveSegment(segments, currentTimeMs) {
    if (!Array.isArray(segments) || segments.length === 0) {
      return null;
    }
    const time = Number(currentTimeMs);
    if (Number.isNaN(time) || time < 0) {
      return null;
    }

    let low = 0;
    let high = segments.length - 1;
    let candidateIndex = -1;

    while (low <= high) {
      const mid = (low + high) >>> 1;
      const seg = segments[mid];
      if (seg.startMs <= time) {
        candidateIndex = mid;
        low = mid + 1;
      } else {
        high = mid - 1;
      }
    }

    if (candidateIndex === -1) {
      return null;
    }

    const candidate = segments[candidateIndex];
    if (time >= candidate.startMs && time < candidate.endMs) {
      return candidate;
    }

    return null;
  }

  /**
   * Tìm chỉ số (`index`) của segment đang phát hoặc sắp phát gần nhất với `currentTimeMs` bằng Binary Search `O(log N)`.
   * @param {Array<Object>} segments
   * @param {number} currentTimeMs
   * @returns {number}
   */
  function findNearestUpcomingSegmentIndex(segments, currentTimeMs) {
    if (!Array.isArray(segments) || segments.length === 0) {
      return -1;
    }
    const time = Math.max(0, Number(currentTimeMs) || 0);

    let low = 0;
    let high = segments.length - 1;
    let resultIdx = -1;

    while (low <= high) {
      const mid = (low + high) >>> 1;
      if (segments[mid].endMs > time) {
        resultIdx = mid;
        high = mid - 1;
      } else {
        low = mid + 1;
      }
    }

    return resultIdx;
  }

  class SentenceMerger {
    /**
     * @param {Partial<typeof DEFAULT_CONSTRAINTS>} [constraints]
     */
    constructor(constraints) {
      this.constraints = Object.assign({}, MERGE_CONSTRAINTS, constraints || {});
    }

    deoverlap(rawCues) {
      return deoverlapCues(rawCues);
    }

    merge(rawCues) {
      return mergeCuesIntoSentences(rawCues, this.constraints);
    }

    findActiveSegment(segments, currentTimeMs) {
      return findActiveSegment(segments, currentTimeMs);
    }

    findNearestUpcomingSegmentIndex(segments, currentTimeMs) {
      return findNearestUpcomingSegmentIndex(segments, currentTimeMs);
    }
  }

  SentenceMerger.deoverlapCues = deoverlapCues;
  SentenceMerger.deduplicateOverlappingText = deduplicateOverlappingText;
  SentenceMerger.mergeCuesIntoSentences = mergeCuesIntoSentences;
  SentenceMerger.findActiveSegment = findActiveSegment;
  SentenceMerger.findNearestUpcomingSegmentIndex = findNearestUpcomingSegmentIndex;
  SentenceMerger.endsWithSentenceTerminator = endsWithSentenceTerminator;

  root.VinaSubContent = root.VinaSubContent || {};
  root.VinaSubContent.SentenceMerger = SentenceMerger;
  root.VinaSubContent.deoverlapCues = deoverlapCues;
  root.VinaSubContent.deduplicateOverlappingText = deduplicateOverlappingText;
  root.VinaSubContent.mergeCuesIntoSentences = mergeCuesIntoSentences;
  root.VinaSubContent.findActiveSegment = findActiveSegment;
  root.VinaSubContent.findNearestUpcomingSegmentIndex = findNearestUpcomingSegmentIndex;

  if (typeof module !== 'undefined' && module && module.exports) {
    module.exports = {
      SentenceMerger,
      deoverlapCues,
      deduplicateOverlappingText,
      mergeCuesIntoSentences,
      findActiveSegment,
      findNearestUpcomingSegmentIndex,
      endsWithSentenceTerminator
    };
  }
})(typeof globalThis !== 'undefined' ? globalThis : typeof self !== 'undefined' ? self : this);
