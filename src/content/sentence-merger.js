/**
 * @fileoverview VinaSub Smart Sentence Merger & Binary Search Engine (v2.0)
 *
 * Giải quyết bài toán cốt lõi của phụ đề tự động YouTube (ASR):
 * 1. Khử chồng lấn thời gian (De-overlap):
 *    - Cắt `cue[i].endMs = Math.min(cue[i].endMs, cue[i+1].startMs)`.
 *    - Khử trùng lặp văn bản (Deduplicate prefix/suffix overlap) khi cue sau lặp lại dòng cuối của cue trước.
 * 2. Gộp câu thông minh cho ASR không dấu câu theo `MERGE_CONSTRAINTS` (`MAX_CHARS: 140`, `SOFT_MAX_CHARS: 170`, `MAX_DURATION_MS: 7000`, `SOFT_MAX_DURATION_MS: 8500`, `PAUSE_GAP_MS: 800`, `MIN_CHARS_FOR_CLAUSE_SPLIT: 45`, `MIN_CHARS_FOR_DISCOURSE_SPLIT: 55`):
 *    - Ngắt câu ngay khi gặp dấu kết thúc câu (`.`, `?`, `!`, `…`, `。`, `？`, `！`).
 *    - Ngắt câu khi khoảng lặng giữa 2 cue `gap >= PAUSE_GAP_MS (800ms)`.
 *    - Dangling-Word Guard: Không bao giờ cắt ngang cụm từ ngay sau từ chức năng lửng (`the`, `to`, `of`, `that`, `and`, `because`, `is`, `with`, ...); cho phép nới mềm lên `SOFT_MAX_CHARS (170)` / `SOFT_MAX_DURATION_MS (8500)` để hoàn thiện ý, hoặc lùi từ lửng sang đoạn kế tiếp khi buộc phải ngắt cứng.
 *    - Discourse Transition Detection: Khi `currentChars >= 55`, ưu tiên tách sạch ngay TRƯỚC các cụm chuyển ý mạnh (`however`, `therefore`, `basically`, `actually`, `for example`, `in other words`, `on the other hand`, `meanwhile`, `first of all`, `secondly`, `finally`, `so basically`, `now let's`, `here's the thing`, `the thing is`, `turns out`, `and then`, `what if`, ...).
 *    - Orphan Micro-Segment Consolidation: Hậu xử lý gộp các mảnh vụn siêu ngắn (`< 22` ký tự, `< 1300ms`, khoảng cách `<= 450ms`, tổng `<= 165` ký tự) để tránh giọng đọc bị ngắt vụn.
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
    SOFT_MAX_CHARS: 170,
    MAX_DURATION_MS: 7000,
    SOFT_MAX_DURATION_MS: 8500,
    PAUSE_GAP_MS: 800,
    MIN_CHARS_FOR_CLAUSE_SPLIT: 45,
    MIN_CHARS_FOR_DISCOURSE_SPLIT: 55,
    ORPHAN_MAX_CHARS: 22,
    ORPHAN_MAX_DURATION_MS: 1300,
    ORPHAN_MAX_GAP_MS: 450,
    ORPHAN_COMBINED_MAX_CHARS: 165
  });

  const MERGE_CONSTRAINTS = Object.freeze(
    Object.assign(
      {},
      DEFAULT_CONSTRAINTS,
      Contracts && Contracts.MERGE_CONSTRAINTS ? Contracts.MERGE_CONSTRAINTS : {}
    )
  );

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
   * Tập các từ chức năng lửng (articles, prepositions, auxiliaries, relative pronouns,
   * coordinating/subordinating conjunctions, possessives, demonstratives & spoken auxiliary contractions).
   * Không bao giờ được cắt đoạn ngay sau các từ này trong ASR không dấu câu.
   */
  const DANGLING_WORDS = new Set([
    // Articles
    'a',
    'an',
    'the',
    // Prepositions
    'to',
    'of',
    'in',
    'on',
    'at',
    'for',
    'with',
    'by',
    'from',
    'about',
    'into',
    'onto',
    'upon',
    'toward',
    'towards',
    'among',
    'during',
    'without',
    'than',
    // Relative / Subordinating words
    'that',
    'which',
    'who',
    'whom',
    'whose',
    'where',
    'when',
    'while',
    'if',
    'unless',
    'because',
    'although',
    'though',
    'whether',
    'whereas',
    // Coordinating conjunctions
    'and',
    'or',
    'but',
    'nor',
    'so',
    'yet',
    // Auxiliaries & Modals
    'is',
    'are',
    'was',
    'were',
    'be',
    'been',
    'being',
    'have',
    'has',
    'had',
    'do',
    'does',
    'did',
    'will',
    'would',
    'shall',
    'should',
    'can',
    'could',
    'may',
    'might',
    'must',
    // Possessives & Demonstratives
    'my',
    'your',
    'his',
    'her',
    'its',
    'our',
    'their',
    'this',
    'these',
    'those',
    // Spoken auxiliary/subject contractions that cannot end a clause cleanly
    "i'm",
    "you're",
    "we're",
    "they're",
    "he's",
    "she's",
    "it's",
    "that's",
    "there's",
    "here's",
    "what's",
    "who's",
    "let's",
    "i've",
    "you've",
    "we've",
    "they've",
    "i'll",
    "you'll",
    "we'll",
    "they'll",
    "isn't",
    "aren't",
    "wasn't",
    "weren't",
    "don't",
    "doesn't",
    "didn't",
    "won't",
    "wouldn't",
    "can't",
    "couldn't",
    "shouldn't",
    "haven't",
    "hasn't",
    "hadn't"
  ]);

  /**
   * Các cụm 2 từ lửng không bao giờ nên đứng ở cuối đoạn phụ đề.
   */
  const TRAILING_MULTIWORD_DANGLING_REGEX =
    /(?:^|\s)(and\s+then|so\s+that|such\s+as|not\s+only|even\s+if|even\s+though)$/i;

  /**
   * Các liên từ đẳng lập có thể kéo sang đầu đoạn sau khi cue kế tiếp mở đầu bằng từ chuyển ý mạnh.
   */
  const COORDINATING_PEEL_WORDS = new Set(['and', 'but', 'so']);

  /**
   * Các cụm chuyển ý / khởi đầu luận điểm mạnh cho cả bài giảng kỹ thuật và podcast/kể chuyện.
   */
  const DISCOURSE_TRANSITION_REGEX = new RegExp(
    '^(?:' +
      [
        'however',
        'therefore',
        'basically',
        'actually',
        'for\\s+example',
        'for\\s+instance',
        'in\\s+other\\s+words',
        'on\\s+the\\s+other\\s+hand',
        'meanwhile',
        'first\\s+of\\s+all',
        'secondly',
        'thirdly',
        'finally',
        'lastly',
        'so\\s+basically',
        "now\\s+let['\u2019]?s",
        'now\\s+let\\s+us',
        "here['\u2019]?s\\s+the\\s+thing",
        'here\\s+is\\s+the\\s+thing',
        "here['\u2019]?s\\s+why",
        "here['\u2019]?s\\s+how",
        'the\\s+thing\\s+is',
        'the\\s+problem\\s+is',
        'the\\s+reason\\s+is',
        'the\\s+truth\\s+is',
        'it\\s+turns\\s+out',
        'turns\\s+out',
        'and\\s+then',
        'what\\s+if',
        'furthermore',
        'moreover',
        'consequently',
        'nevertheless',
        'nonetheless',
        'in\\s+addition',
        'in\\s+summary',
        'in\\s+conclusion',
        'as\\s+a\\s+result',
        'that\\s+being\\s+said',
        'having\\s+said\\s+that',
        'with\\s+that\\s+said',
        'at\\s+the\\s+same\\s+time',
        'by\\s+the\\s+way',
        'long\\s+story\\s+short',
        'to\\s+be\\s+honest',
        'all\\s+of\\s+a\\s+sudden',
        "that['\u2019]?s\\s+why",
        "let['\u2019]?s\\s+talk\\s+about",
        "let['\u2019]?s\\s+look\\s+at",
        'after\\s+that',
        'moving\\s+on'
      ].join('|') +
      ')\\b',
    'i'
  );

  /**
   * Các cụm từ đệm / phản hồi 1-2 từ trong hội thoại tự nhiên (được phép gộp ngay cả sau dấu `.?!`).
   */
  const SHORT_FILLER_PHRASES = new Set([
    'right',
    'yeah',
    'yes',
    'yep',
    'yup',
    'no',
    'nope',
    'okay',
    'ok',
    'well',
    'so',
    'um',
    'uh',
    'umm',
    'uhh',
    'hmm',
    'huh',
    'wow',
    'hey',
    'oh',
    'ah',
    'now',
    'actually',
    'basically',
    'literally',
    'exactly',
    'sure',
    'cool',
    'nice',
    'great',
    'thanks',
    'bye',
    'alright',
    'anyway',
    'anyways',
    'see',
    'look',
    'wait',
    'really',
    'true',
    'indeed',
    'totally',
    'definitely',
    'obviously',
    'you know',
    'i mean',
    'you see',
    'all right',
    'of course',
    'oh yeah',
    'oh no',
    'oh wow',
    'oh okay',
    'um yeah',
    'uh yeah',
    'yeah right',
    'right now',
    'so yeah',
    'and yeah',
    'well yeah',
    'okay so',
    'so um',
    'so uh',
    'thank you',
    'got it',
    'makes sense',
    'fair enough',
    'for sure',
    'no way',
    'wait what',
    "let's see"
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
   * Trích xuất từ cuối cùng (chữ thường) nếu chuỗi KHÔNG kết thúc bằng dấu ngắt câu hoặc dấu mệnh đề.
   * @param {string} text
   * @returns {string}
   */
  function extractTrailingUnpunctuatedWord(text) {
    if (typeof text !== 'string') {
      return '';
    }
    const trimmed = text.trim();
    if (!trimmed) {
      return '';
    }
    if (/[.,;:?!…？！。，；：]["')\]}]*$/.test(trimmed)) {
      return '';
    }
    const words = trimmed.split(/\s+/);
    const rawLast = words[words.length - 1] || '';
    return rawLast
      .replace(/^["'(\[{]+/, '')
      .replace(/["')\]}]+$/, '')
      .replace(/\u2019/g, "'")
      .toLowerCase();
  }

  /**
   * Kiểm tra xem chuỗi có kết thúc bằng từ chức năng lửng (dangling word) hay không.
   * @param {string} text
   * @returns {boolean}
   */
  function endsWithDanglingWord(text) {
    if (typeof text !== 'string') {
      return false;
    }
    const trimmed = text.trim();
    if (!trimmed) {
      return false;
    }
    if (/[.,;:?!…？！。，；：]["')\]}]*$/.test(trimmed)) {
      return false;
    }
    const lastWord = extractTrailingUnpunctuatedWord(trimmed);
    if (lastWord && DANGLING_WORDS.has(lastWord)) {
      return true;
    }
    if (TRAILING_MULTIWORD_DANGLING_REGEX.test(trimmed)) {
      return true;
    }
    return false;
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
   * Kiểm tra xem mảnh tiếp theo có mở đầu bằng cụm chuyển ý / khởi đầu luận điểm mạnh hay không.
   * @param {string} nextText
   * @returns {boolean}
   */
  function startsWithDiscourseTransition(nextText) {
    if (typeof nextText !== 'string') {
      return false;
    }
    const trimmed = nextText.trim().replace(/^[-–—"'(\[]+\s*/, '');
    if (!trimmed) {
      return false;
    }
    return DISCOURSE_TRANSITION_REGEX.test(trimmed);
  }

  /**
   * Kiểm tra xem một đoạn phụ đề ngắn có phải từ đệm / backchannel 1-2 từ hay không.
   * @param {string} text
   * @returns {boolean}
   */
  function isShortFillerSegment(text) {
    if (typeof text !== 'string') {
      return false;
    }
    const normalized = text
      .trim()
      .replace(/\u2019/g, "'")
      .replace(/^["'(\[{–—-]+/, '')
      .replace(/[.,;:?!…？！。，；："')\]}]+$/g, '')
      .replace(/\s+/g, ' ')
      .toLowerCase()
      .trim();
    if (!normalized) {
      return false;
    }
    const words = normalized.split(' ');
    if (words.length < 1 || words.length > 2) {
      return false;
    }
    return SHORT_FILLER_PHRASES.has(normalized);
  }

  /**
   * Tách các từ chức năng lửng ở cuối `leftText` (tối đa `maxPeel` từ) để chuyển sang đầu đoạn kế tiếp
   * khi bắt buộc phải ngắt cứng ở giới hạn độ dài / thời lượng hoặc trước cụm chuyển ý.
   * @param {string} leftText
   * @param {number} [maxPeel=3]
   * @returns {{ leftText: string, peeledText: string }}
   */
  function peelDanglingTail(leftText, maxPeel) {
    const limit = typeof maxPeel === 'number' && maxPeel > 0 ? maxPeel : 3;
    if (typeof leftText !== 'string' || !endsWithDanglingWord(leftText)) {
      return { leftText: (leftText || '').trim(), peeledText: '' };
    }

    const words = leftText.trim().split(/\s+/);
    if (words.length < 3) {
      return { leftText: leftText.trim(), peeledText: '' };
    }

    let peelCount = 0;

    // Ưu tiên kiểm tra cụm 2 từ lửng ở cuối (VD: "and then", "so that", "such as")
    if (
      words.length - 2 >= 2 &&
      limit >= 2 &&
      TRAILING_MULTIWORD_DANGLING_REGEX.test(words.slice(words.length - 2).join(' '))
    ) {
      peelCount = 2;
    }

    while (peelCount < limit && words.length - peelCount > 2) {
      const candidateIdx = words.length - 1 - peelCount;
      const token = words[candidateIdx];
      if (/[.,;:?!…？！。，；：]["')\]}]*$/.test(token)) {
        break;
      }
      const cleanToken = token
        .replace(/^["'(\[{]+/, '')
        .replace(/["')\]}]+$/, '')
        .replace(/\u2019/g, "'")
        .toLowerCase();
      if (!DANGLING_WORDS.has(cleanToken)) {
        break;
      }
      peelCount++;
    }

    if (peelCount === 0) {
      return { leftText: leftText.trim(), peeledText: '' };
    }

    const newLeft = words.slice(0, words.length - peelCount).join(' ').trim();
    if (newLeft.length < 8) {
      return { leftText: leftText.trim(), peeledText: '' };
    }

    const peeled = words.slice(words.length - peelCount).join(' ').trim();
    return { leftText: newLeft, peeledText: peeled };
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
   * Hậu xử lý gộp các mảnh vụn siêu ngắn (Orphan Micro-Segment Consolidation) để tránh
   * giọng đọc lồng tiếng bị ngắt vụn từng đoạn 0.5-1.2 giây.
   * Điều kiện ứng viên mảnh vụn:
   * - `originalText.length < ORPHAN_MAX_CHARS (22)`
   * - `durationMs < ORPHAN_MAX_DURATION_MS (1300)`
   * - Khoảng cách tới đoạn liền kề `<= ORPHAN_MAX_GAP_MS (450)`
   * - Độ dài sau khi gộp `<= ORPHAN_COMBINED_MAX_CHARS (165)`
   * - Đoạn trước không kết thúc bằng dấu kết thúc câu mạnh `.?!` (trừ khi mảnh vụn là từ đệm 1-2 từ)
   *
   * @param {Array<Object>} segments
   * @param {Partial<typeof DEFAULT_CONSTRAINTS>} [customConstraints]
   * @returns {Array<Object>}
   */
  function consolidateOrphanSegments(segments, customConstraints) {
    if (!Array.isArray(segments) || segments.length <= 1) {
      return Array.isArray(segments) ? segments : [];
    }

    const constraints = Object.assign({}, MERGE_CONSTRAINTS, customConstraints || {});
    const orphanMaxChars = Number(constraints.ORPHAN_MAX_CHARS) || DEFAULT_CONSTRAINTS.ORPHAN_MAX_CHARS;
    const orphanMaxDurationMs =
      Number(constraints.ORPHAN_MAX_DURATION_MS) || DEFAULT_CONSTRAINTS.ORPHAN_MAX_DURATION_MS;
    const orphanMaxGapMs =
      Number(constraints.ORPHAN_MAX_GAP_MS) || DEFAULT_CONSTRAINTS.ORPHAN_MAX_GAP_MS;
    const orphanCombinedMaxChars =
      Number(constraints.ORPHAN_COMBINED_MAX_CHARS) || DEFAULT_CONSTRAINTS.ORPHAN_COMBINED_MAX_CHARS;

    const list = segments.map((s) => ({
      segmentId: s.segmentId,
      index: s.index,
      startMs: s.startMs,
      endMs: s.endMs,
      durationMs: s.durationMs,
      originalText: s.originalText,
      translatedText: s.translatedText || '',
      translationStatus: s.translationStatus || 'PENDING',
      sourceCueIds: Array.isArray(s.sourceCueIds) ? s.sourceCueIds.slice() : []
    }));

    const mergePair = (left, right) => {
      const mergedText = joinCueTexts(left.originalText, right.originalText);
      const startMs = left.startMs;
      const endMs = Math.max(startMs + 50, right.endMs);
      const cueIds = left.sourceCueIds.slice();
      for (let k = 0; k < right.sourceCueIds.length; k++) {
        if (cueIds[cueIds.length - 1] !== right.sourceCueIds[k]) {
          cueIds.push(right.sourceCueIds[k]);
        }
      }
      return {
        segmentId: left.segmentId,
        index: left.index,
        startMs,
        endMs,
        durationMs: endMs - startMs,
        originalText: mergedText,
        translatedText: '',
        translationStatus: 'PENDING',
        sourceCueIds: cueIds
      };
    };

    let i = 0;
    while (i < list.length) {
      const seg = list[i];
      const isOrphan =
        seg.originalText.length < orphanMaxChars && seg.durationMs < orphanMaxDurationMs;

      if (!isOrphan) {
        i++;
        continue;
      }

      const prev = i > 0 ? list[i - 1] : null;
      const next = i < list.length - 1 ? list[i + 1] : null;

      const orphanIsFiller = isShortFillerSegment(seg.originalText);
      const orphanEndsTerminal = endsWithSentenceTerminator(seg.originalText);

      const gapToPrev = prev ? seg.startMs - prev.endMs : Infinity;
      const prevEndsTerminal = prev ? endsWithSentenceTerminator(prev.originalText) : false;
      const combinedPrevText = prev ? joinCueTexts(prev.originalText, seg.originalText) : '';
      const canMergePrev =
        Boolean(prev) &&
        gapToPrev <= orphanMaxGapMs &&
        combinedPrevText.length <= orphanCombinedMaxChars &&
        (!prevEndsTerminal || orphanIsFiller);

      const gapToNext = next ? next.startMs - seg.endMs : Infinity;
      const combinedNextText = next ? joinCueTexts(seg.originalText, next.originalText) : '';
      const canMergeNext =
        Boolean(next) &&
        gapToNext <= orphanMaxGapMs &&
        combinedNextText.length <= orphanCombinedMaxChars &&
        (!orphanEndsTerminal || orphanIsFiller);

      let target = null;
      if (canMergePrev && canMergeNext) {
        if (
          endsWithDanglingWord(seg.originalText) ||
          startsWithDiscourseTransition(seg.originalText) ||
          (prevEndsTerminal && !orphanEndsTerminal)
        ) {
          target = 'next';
        } else if (orphanEndsTerminal && !prevEndsTerminal) {
          target = 'prev';
        } else if (gapToNext < gapToPrev && endsWithClausePunctuation(prev.originalText)) {
          target = 'next';
        } else {
          target = 'prev';
        }
      } else if (canMergePrev) {
        target = 'prev';
      } else if (canMergeNext) {
        target = 'next';
      }

      if (target === 'prev') {
        list[i - 1] = mergePair(prev, seg);
        list.splice(i, 1);
      } else if (target === 'next') {
        list[i] = mergePair(seg, next);
        list.splice(i + 1, 1);
        if (
          list[i].originalText.length >= orphanMaxChars ||
          list[i].durationMs >= orphanMaxDurationMs
        ) {
          i++;
        }
      } else {
        i++;
      }
    }

    for (let idx = 0; idx < list.length; idx++) {
      list[idx].index = idx;
      list[idx].segmentId = `seg_${idx}`;
    }

    return list;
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
    const softMaxChars = Math.max(
      maxChars,
      Number(constraints.SOFT_MAX_CHARS) || DEFAULT_CONSTRAINTS.SOFT_MAX_CHARS
    );
    const maxDurationMs = Number(constraints.MAX_DURATION_MS) || 7000;
    const softMaxDurationMs = Math.max(
      maxDurationMs,
      Number(constraints.SOFT_MAX_DURATION_MS) || DEFAULT_CONSTRAINTS.SOFT_MAX_DURATION_MS
    );
    const pauseGapMs = Number(constraints.PAUSE_GAP_MS) || 800;
    const minCharsForClauseSplit = Number(constraints.MIN_CHARS_FOR_CLAUSE_SPLIT) || 45;
    const minCharsForDiscourseSplit =
      Number(constraints.MIN_CHARS_FOR_DISCOURSE_SPLIT) ||
      DEFAULT_CONSTRAINTS.MIN_CHARS_FOR_DISCOURSE_SPLIT;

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

      const isDanglingEnd = endsWithDanglingWord(accText);
      const trailingWord = isDanglingEnd ? extractTrailingUnpunctuatedWord(accText) : '';

      const hasSentenceEnd = endsWithSentenceTerminator(accText);
      const hasLongPause = gapMs >= pauseGapMs;

      // Ngắt mệnh đề ở dấu câu phụ hoặc trước liên từ mệnh đề (không ngắt khi đang lửng từ chức năng)
      const hasClauseSplit =
        !isDanglingEnd &&
        accText.length >= minCharsForClauseSplit &&
        (endsWithClausePunctuation(accText) || startsWithClauseConjunction(nextCue.text));

      // Ngắt mạch tư duy sạch ngay TRƯỚC cụm chuyển ý mạnh (cho bài giảng CNTT & kể chuyện/podcast)
      const nextStartsDiscourse = startsWithDiscourseTransition(nextCue.text);
      const hasDirectDiscourseSplit =
        !isDanglingEnd &&
        accText.length >= minCharsForDiscourseSplit &&
        nextStartsDiscourse;

      // Nếu cue trước kết thúc bằng `and`/`but`/`so` ngay trước cụm chuyển ý (VD: "...and" + "then..."),
      // lùi liên từ đó sang đầu đoạn kế tiếp để cả hai đoạn đều trọn vẹn ý.
      let coordinatingPeelResult = null;
      if (
        isDanglingEnd &&
        accText.length >= minCharsForDiscourseSplit &&
        COORDINATING_PEEL_WORDS.has(trailingWord)
      ) {
        const bridgedNext = joinCueTexts(trailingWord, nextCue.text);
        if (nextStartsDiscourse || startsWithDiscourseTransition(bridgedNext)) {
          const peeled = peelDanglingTail(accText, 1);
          if (peeled.peeledText && !endsWithDanglingWord(peeled.leftText)) {
            coordinatingPeelResult = peeled;
          }
        }
      }
      const hasCoordinatingDiscourseSplit = Boolean(coordinatingPeelResult);

      // Dangling-Word Guard: khi buffer đang kết thúc bằng từ lửng, cho phép nới mềm
      // lên SOFT_MAX_CHARS (170) / SOFT_MAX_DURATION_MS (8500) để hấp thụ thêm 1-2 cue ngắn.
      const exceedsMaxChars = isDanglingEnd
        ? candidateText.length > softMaxChars
        : candidateText.length > maxChars;
      const exceedsMaxDuration = isDanglingEnd
        ? candidateDurationMs > softMaxDurationMs
        : candidateDurationMs > maxDurationMs;

      if (
        hasSentenceEnd ||
        hasLongPause ||
        hasClauseSplit ||
        hasDirectDiscourseSplit ||
        hasCoordinatingDiscourseSplit ||
        exceedsMaxChars ||
        exceedsMaxDuration
      ) {
        let nextSegmentText = nextCue.text;

        if (coordinatingPeelResult && !hasSentenceEnd && !hasLongPause) {
          accText = coordinatingPeelResult.leftText;
          nextSegmentText = joinCueTexts(coordinatingPeelResult.peeledText, nextCue.text);
        } else if (
          isDanglingEnd &&
          !hasSentenceEnd &&
          !hasLongPause &&
          (exceedsMaxChars || exceedsMaxDuration)
        ) {
          const peeled = peelDanglingTail(accText, 3);
          if (peeled.peeledText) {
            accText = peeled.leftText;
            nextSegmentText = joinCueTexts(peeled.peeledText, nextCue.text);
          }
        }

        flushSegment();
        accStartMs = nextCue.startMs;
        accEndMs = nextCue.endMs;
        accText = nextSegmentText;
        accCueIds = [nextCue.id];
      } else {
        accEndMs = nextCue.endMs;
        accText = candidateText;
        accCueIds.push(nextCue.id);
      }
    }

    flushSegment();

    return consolidateOrphanSegments(segments, constraints);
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
  SentenceMerger.endsWithDanglingWord = endsWithDanglingWord;
  SentenceMerger.startsWithDiscourseTransition = startsWithDiscourseTransition;
  SentenceMerger.consolidateOrphanSegments = consolidateOrphanSegments;

  root.VinaSubContent = root.VinaSubContent || {};
  root.VinaSubContent.SentenceMerger = SentenceMerger;
  root.VinaSubContent.deoverlapCues = deoverlapCues;
  root.VinaSubContent.deduplicateOverlappingText = deduplicateOverlappingText;
  root.VinaSubContent.mergeCuesIntoSentences = mergeCuesIntoSentences;
  root.VinaSubContent.findActiveSegment = findActiveSegment;
  root.VinaSubContent.findNearestUpcomingSegmentIndex = findNearestUpcomingSegmentIndex;
  root.VinaSubContent.endsWithDanglingWord = endsWithDanglingWord;
  root.VinaSubContent.startsWithDiscourseTransition = startsWithDiscourseTransition;
  root.VinaSubContent.consolidateOrphanSegments = consolidateOrphanSegments;

  if (typeof module !== 'undefined' && module && module.exports) {
    module.exports = {
      SentenceMerger,
      deoverlapCues,
      deduplicateOverlappingText,
      mergeCuesIntoSentences,
      findActiveSegment,
      findNearestUpcomingSegmentIndex,
      endsWithSentenceTerminator,
      endsWithDanglingWord,
      startsWithDiscourseTransition,
      consolidateOrphanSegments
    };
  }
})(typeof globalThis !== 'undefined' ? globalThis : typeof self !== 'undefined' ? self : this);
