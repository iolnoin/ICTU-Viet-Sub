/**
 * @fileoverview VinaSub Vietnamese Voiceover Engine & Smart Audio Ducking
 *
 * Động cơ Lồng Tiếng Việt (Thuyết minh tự động) đồng bộ theo thời gian thực với video YouTube:
 * 1. Dual Playback Engine:
 *    - Chế độ 1 (`GOOGLE_TTS` hoặc `OPENAI_TTS`): Tổng hợp âm thanh qua Background Service Worker
 *      (`MESSAGE_TYPES.SYNTHESIZE_SPEECH_REQUEST`) và phát bằng `HTMLAudioElement` (`preservesPitch = true`).
 *      Tự động fallback tức thì sang `WEB_SPEECH` (`window.speechSynthesis`) nếu API lỗi hoặc offline.
 *    - Chế độ 2 (`WEB_SPEECH`): Phát bằng `window.speechSynthesis` với bộ chọn giọng tiếng Việt tự nhiên tốt nhất
 *      (`Microsoft HoaiMy Online (Natural)`, `Microsoft NamMinh Online (Natural)`, `Google Tiếng Việt`, `vi-VN`).
 * 2. Thuật toán Tự động Khớp Khung Thời Gian (`computeDynamicSpeechRate`):
 *    - Tự động tính toán tốc độ đọc dựa trên độ dài câu tiếng Việt và thời lượng `segmentDurationMs`
 *      để câu thuyết minh đọc vừa vặn, tự nhiên, không bị chồng lấn sang câu sau.
 * 3. Smart Audio Ducking (Hạ âm lượng gốc của video như phim thuyết minh chuyên nghiệp):
 *    - Ghi nhớ âm lượng gốc của người dùng trên thẻ `<video>`, tự động hạ nhỏ xuống `settings.originalVideoVolume` (VD: 22%)
 *      khi đang đọc thuyết minh và khôi phục mượt mà sau khoảng trễ chống nhấp nhô `350ms` khi kết thúc câu.
 * 4. Prefetch Audio Buffer:
 *    - Tải đón đầu 2-3 câu sắp phát vào bộ nhớ đệm `Map<cacheKey, audioDataUrl>` để đạt độ trễ phát `0ms`.
 */

(function (root) {
  'use strict';

  const Contracts =
    (root && root.VinaSubContracts) ||
    (typeof require === 'function' ? require('../shared/contracts.js') : null);

  const TTS_PROVIDERS =
    Contracts && Contracts.TTS_PROVIDERS
      ? Contracts.TTS_PROVIDERS
      : {
          GOOGLE_TTS: 'GOOGLE_TTS',
          WEB_SPEECH: 'WEB_SPEECH',
          OPENAI_TTS: 'OPENAI_TTS'
        };

  const VOICE_GENDERS =
    Contracts && Contracts.VOICE_GENDERS
      ? Contracts.VOICE_GENDERS
      : {
          FEMALE: 'FEMALE',
          MALE: 'MALE',
          AUTO: 'AUTO'
        };

  const MESSAGE_TYPES =
    Contracts && Contracts.MESSAGE_TYPES
      ? Contracts.MESSAGE_TYPES
      : {
          SYNTHESIZE_SPEECH_REQUEST: 'VINASUB_SYNTHESIZE_SPEECH_REQUEST'
        };

  const DEFAULT_SETTINGS =
    Contracts && Contracts.DEFAULT_SETTINGS
      ? Contracts.DEFAULT_SETTINGS
      : {
          enabled: true,
          voiceoverEnabled: true,
          ttsProvider: TTS_PROVIDERS.GOOGLE_TTS,
          voiceGender: VOICE_GENDERS.FEMALE,
          voiceSpeed: 1.05,
          voiceVolume: 1.0,
          duckingEnabled: true,
          originalVideoVolume: 0.22,
          autoFitVoiceSpeed: true
        };

  const sendRuntimeMessage =
    Contracts && typeof Contracts.sendRuntimeMessage === 'function'
      ? Contracts.sendRuntimeMessage
      : async () => ({ ok: false, errorMessage: 'No runtime message bridge' });

  /**
   * Ước lượng thời gian đọc tự nhiên (mili-giây) của một câu tiếng Việt ở tốc độ chuẩn `1.0x`.
   * Trung bình tiếng Việt đọc tự nhiên khoảng 14.5 ký tự/giây hoặc 3.2 âm tiết (từ)/giây.
   * @param {string} textVi
   * @returns {number} Thời lượng ước tính (ms)
   */
  function estimateVietnameseSpeechDurationMs(textVi) {
    if (typeof textVi !== 'string') {
      return 0;
    }
    const cleaned = textVi.replace(/\s+/g, ' ').trim();
    if (!cleaned) {
      return 0;
    }

    const words = cleaned.split(' ').filter(Boolean);
    const byCharsMs = (cleaned.length / 14.5) * 1000;
    const byWordsMs = (words.length / 3.2) * 1000;

    // Lấy trung bình có trọng số + 180ms đệm đầu/cuối câu
    return Math.round(byCharsMs * 0.55 + byWordsMs * 0.45 + 180);
  }

  /**
   * Thuật toán tính toán tốc độ đọc động (`playbackRate`) để câu thuyết minh tiếng Việt
   * vừa khít với thời lượng hiển thị của câu phụ đề và tốc độ phát của video YouTube.
   *
   * @param {string} textVi - Nội dung câu tiếng Việt cần đọc
   * @param {number} segmentDurationMs - Thời lượng của segment trên video (`endMs - startMs`)
   * @param {number} [baseVoiceSpeed=1.05] - Tốc độ giọng cài đặt của người dùng (`0.75` -> `1.6`)
   * @param {number} [videoPlaybackRate=1.0] - Tốc độ phát hiện tại của video YouTube (`video.playbackRate`)
   * @param {boolean} [autoFit=true] - Có tự động tăng tốc câu dài để khớp khung thời gian hay không
   * @returns {number} Tốc độ phát âm thanh hợp lệ (làm tròn 2 chữ số thập phân, giới hạn `0.75` -> `1.65`)
   */
  function computeDynamicSpeechRate(
    textVi,
    segmentDurationMs,
    baseVoiceSpeed,
    videoPlaybackRate,
    autoFit
  ) {
    const baseSpeed =
      typeof baseVoiceSpeed === 'number' && !Number.isNaN(baseVoiceSpeed) && baseVoiceSpeed > 0
        ? baseVoiceSpeed
        : 1.05;
    const vidRate =
      typeof videoPlaybackRate === 'number' && !Number.isNaN(videoPlaybackRate) && videoPlaybackRate > 0
        ? videoPlaybackRate
        : 1.0;

    const targetBaseRate = Math.min(1.65, Math.max(0.75, baseSpeed * vidRate));

    if (autoFit === false) {
      return Math.round(targetBaseRate * 100) / 100;
    }

    const durationMs = Number(segmentDurationMs);
    if (Number.isNaN(durationMs) || durationMs <= 400) {
      return Math.round(targetBaseRate * 100) / 100;
    }

    const estimatedAt1xMs = estimateVietnameseSpeechDurationMs(textVi);
    if (estimatedAt1xMs <= 0) {
      return Math.round(targetBaseRate * 100) / 100;
    }

    // Thời gian thực tế có sẵn trên video (tính theo tốc độ phát video hiện tại)
    const effectiveAvailableMs = durationMs / vidRate;
    const requiredRate = estimatedAt1xMs / Math.max(450, effectiveAvailableMs * 0.96);

    const finalRate = Math.max(targetBaseRate, Math.min(1.85, requiredRate));
    return Math.round(finalRate * 100) / 100;
  }

  /**
   * Tính tốc độ phát CHÍNH XÁC ĐẾN TỪNG MILI-GIÂY dựa trên thời lượng speech thật (`activeDurationMs` hoặc `audio.duration * 1000`)
   * và khung thời gian thực tế còn lại trên video (`availableSlotMs`).
   * Giới hạn tốc độ tối đa tự nhiên ở mức `1.58x` (với `preservesPitch = true`) để không bao giờ bị méo giọng.
   *
   * @param {number} actualAudioDurationMs - `activeDurationMs` (đã cắt im lặng) hoặc `audio.duration * 1000`
   * @param {number} availableSlotMs - Thời lượng khả dụng trên video (tính tới lúc câu sau bắt đầu)
   * @param {number} [baseVoiceSpeed=1.05]
   * @param {number} [videoPlaybackRate=1.0]
   * @param {boolean} [autoFit=true]
   * @param {number} [catchUpBoost=0]
   * @param {boolean} [isPreTrimmed=false] - `true` nếu `actualAudioDurationMs` đã loại bỏ khoảng im lặng đầu/cuối bằng PCM
   * @returns {number}
   */
  function computeExactAudioPlaybackRate(
    actualAudioDurationMs,
    availableSlotMs,
    baseVoiceSpeed,
    videoPlaybackRate,
    autoFit,
    catchUpBoost,
    isPreTrimmed
  ) {
    const baseSpeed =
      typeof baseVoiceSpeed === 'number' && !Number.isNaN(baseVoiceSpeed) && baseVoiceSpeed > 0
        ? baseVoiceSpeed
        : 1.05;
    const vidRate =
      typeof videoPlaybackRate === 'number' && !Number.isNaN(videoPlaybackRate) && videoPlaybackRate > 0
        ? videoPlaybackRate
        : 1.0;

    const boost =
      typeof catchUpBoost === 'number' && Number.isFinite(catchUpBoost) ? catchUpBoost : 0;
    const maxRate =
      vidRate > 1.25 ? Math.min(1.85, Math.max(1.58, baseSpeed * vidRate)) : 1.58;
    const minRate = boost > 0 ? 1.0 : 0.75;
    const targetBaseRate = Math.min(maxRate, Math.max(minRate, baseSpeed * vidRate + boost));

    if (
      autoFit === false ||
      !Number.isFinite(actualAudioDurationMs) ||
      actualAudioDurationMs <= 120 ||
      !Number.isFinite(availableSlotMs) ||
      availableSlotMs <= 200
    ) {
      return Math.round(targetBaseRate * 100) / 100;
    }

    // Nếu đã cắt khoảng lặng bằng PCM (`isPreTrimmed`), dùng đúng activeDurationMs; ngược lại trừ ~120ms đuôi im lặng
    const effectiveAudioMs = isPreTrimmed
      ? Math.max(150, actualAudioDurationMs)
      : Math.max(250, actualAudioDurationMs - 120);
    const effectiveAvailableMs = availableSlotMs / vidRate;
    const requiredRate = effectiveAudioMs / Math.max(350, effectiveAvailableMs * 0.96);

    const finalRate = Math.max(targetBaseRate, Math.min(maxRate, requiredRate));
    return Math.round(finalRate * 100) / 100;
  }

  /**
   * Phân tích mẫu âm thanh PCM (`Float32Array` hoặc mảng số chuẩn hóa `[-1, 1]`)
   * để tìm chính xác ranh giới giọng nói (`trimStartSec`, `trimEndSec`, `activeDurationMs`),
   * loại bỏ ~350-500ms khoảng im lặng chết ở đầu và cuối mỗi file Google TTS MP3.
   *
   * @param {Float32Array|Array<number>} samples - Dữ liệu PCM 1 kênh
   * @param {number} sampleRate - Tần số lấy mẫu (Hz, VD: 24000, 44100, 48000)
   * @param {Object} [options]
   * @param {number} [options.threshold=0.015] - Ngưỡng biên độ nhận diện tiếng nói
   * @param {number} [options.leadMarginSec=0.025] - Đệm dẫn đầu 25ms trước âm tiết đầu tiên
   * @param {number} [options.tailMarginSec=0.035] - Đệm đuôi 35ms sau âm tiết cuối cùng
   * @returns {{ trimStartSec: number, trimEndSec: number|null, activeDurationMs: number|null }}
   */
  function findAudioSilenceBoundariesFromPcm(samples, sampleRate, options) {
    const fallback = {
      trimStartSec: 0,
      trimEndSec: null,
      activeDurationMs: null
    };

    if (
      !samples ||
      typeof samples.length !== 'number' ||
      samples.length === 0 ||
      typeof sampleRate !== 'number' ||
      !Number.isFinite(sampleRate) ||
      sampleRate <= 0
    ) {
      return fallback;
    }

    const opts = options || {};
    const threshold =
      typeof opts.threshold === 'number' && opts.threshold > 0 ? opts.threshold : 0.015;
    const leadMarginSec =
      typeof opts.leadMarginSec === 'number' && opts.leadMarginSec >= 0
        ? opts.leadMarginSec
        : 0.025;
    const tailMarginSec =
      typeof opts.tailMarginSec === 'number' && opts.tailMarginSec >= 0
        ? opts.tailMarginSec
        : 0.035;

    const totalSamples = samples.length;
    const totalDurationSec = totalSamples / sampleRate;

    let firstActiveIdx = -1;
    for (let i = 0; i < totalSamples; i++) {
      if (Math.abs(samples[i]) > threshold) {
        firstActiveIdx = i;
        break;
      }
    }

    if (firstActiveIdx === -1) {
      return fallback;
    }

    let lastActiveIdx = firstActiveIdx;
    for (let i = totalSamples - 1; i >= firstActiveIdx; i--) {
      if (Math.abs(samples[i]) > threshold) {
        lastActiveIdx = i;
        break;
      }
    }

    const rawStartSec = firstActiveIdx / sampleRate;
    const rawEndSec = (lastActiveIdx + 1) / sampleRate;

    const trimStartSec =
      Math.round(Math.max(0, rawStartSec - leadMarginSec) * 10000) / 10000;
    const trimEndSec =
      Math.round(
        Math.min(
          totalDurationSec,
          Math.max(trimStartSec + 0.01, rawEndSec + tailMarginSec)
        ) * 10000
      ) / 10000;
    const activeDurationMs = Math.max(
      1,
      Math.round((trimEndSec - trimStartSec) * 1000)
    );

    return {
      trimStartSec,
      trimEndSec,
      activeDurationMs
    };
  }

  /**
   * Giải mã chuỗi Base64 Audio Data URL (`data:audio/mpeg;base64,...`) thành `ArrayBuffer`.
   * @param {string} audioDataUrl
   * @returns {ArrayBuffer|null}
   */
  function decodeBase64AudioDataUrlToArrayBuffer(audioDataUrl) {
    if (typeof audioDataUrl !== 'string') {
      return null;
    }
    const commaIdx = audioDataUrl.indexOf(',');
    if (commaIdx === -1) {
      return null;
    }
    const header = audioDataUrl.slice(0, commaIdx);
    if (!header.includes(';base64')) {
      return null;
    }
    const base64 = audioDataUrl.slice(commaIdx + 1).trim();
    if (!base64) {
      return null;
    }

    try {
      if (typeof atob === 'function') {
        const binaryStr = atob(base64);
        const len = binaryStr.length;
        const bytes = new Uint8Array(len);
        for (let i = 0; i < len; i++) {
          bytes[i] = binaryStr.charCodeAt(i);
        }
        return bytes.buffer;
      }
      if (typeof Buffer !== 'undefined' && typeof Buffer.from === 'function') {
        const buf = Buffer.from(base64, 'base64');
        return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
      }
    } catch (_err) {
      return null;
    }
    return null;
  }

  /**
   * Chọn giọng đọc tiếng Việt (`SpeechSynthesisVoice`) tốt nhất có sẵn trên trình duyệt.
   * Ưu tiên:
   * 1. Giọng Microsoft Natural (`HoaiMy` cho Nữ, `NamMinh` cho Nam) hoặc Google Tiếng Việt.
   * 2. Bất kỳ giọng nào có `lang` bắt đầu bằng `'vi'`.
   * @param {Array<Object>} voices - Danh sách từ `speechSynthesis.getVoices()`
   * @param {string} [voiceGender='FEMALE'] - `'FEMALE' | 'MALE' | 'AUTO'`
   * @returns {Object|null}
   */
  function selectBestVietnameseWebVoice(voices, voiceGender) {
    if (!Array.isArray(voices) || voices.length === 0) {
      return null;
    }

    const viVoices = voices.filter(
      (v) =>
        v &&
        ((typeof v.lang === 'string' && v.lang.toLowerCase().startsWith('vi')) ||
          (typeof v.name === 'string' &&
            /vietnam|tiếng việt|hoaimy|namminh|an\b/i.test(v.name)))
    );

    if (viVoices.length === 0) {
      return null;
    }

    const gender = voiceGender || VOICE_GENDERS.FEMALE;

    // Chấm điểm từng giọng đọc tiếng Việt
    let bestVoice = viVoices[0];
    let bestScore = -1;

    for (let i = 0; i < viVoices.length; i++) {
      const v = viVoices[i];
      const nameLower = String(v.name || '').toLowerCase();
      let score = 10;

      if (nameLower.includes('natural') || nameLower.includes('online')) {
        score += 35;
      }
      if (nameLower.includes('google')) {
        score += 25;
      }
      if (nameLower.includes('microsoft')) {
        score += 20;
      }

      if (gender === VOICE_GENDERS.MALE) {
        if (
          nameLower.includes('namminh') ||
          nameLower.includes('nam minh') ||
          nameLower.includes('male') ||
          /\ban\b/.test(nameLower)
        ) {
          score += 40;
        }
      } else {
        // Mặc định FEMALE hoặc AUTO ưu tiên HoaiMy / Google Tiếng Việt
        if (
          nameLower.includes('hoaimy') ||
          nameLower.includes('hoai my') ||
          nameLower.includes('female') ||
          nameLower.includes('google')
        ) {
          score += 40;
        }
      }

      if (score > bestScore) {
        bestScore = score;
        bestVoice = v;
      }
    }

    return bestVoice;
  }

  /**
   * Kiểm tra xem trình duyệt hiện tại có giọng Neural Natural tiếng Việt miễn phí
   * (như Microsoft HoaiMy Online (Natural) / Microsoft NamMinh Online (Natural) trên Edge/Windows) hay không.
   * @param {Array<Object>} [voicesOverride]
   * @returns {boolean}
   */
  function hasNaturalVietnameseWebVoice(voicesOverride) {
    let voices = voicesOverride;
    if (!Array.isArray(voices)) {
      if (
        typeof window === 'undefined' ||
        !window.speechSynthesis ||
        typeof window.speechSynthesis.getVoices !== 'function'
      ) {
        return false;
      }
      voices = window.speechSynthesis.getVoices() || [];
    }
    return voices.some(
      (v) =>
        v &&
        ((typeof v.lang === 'string' && v.lang.toLowerCase().startsWith('vi')) ||
          (typeof v.name === 'string' && /vietnam|tiếng việt|hoaimy|namminh/i.test(v.name))) &&
        typeof v.name === 'string' &&
        /natural|online|hoaimy|namminh/i.test(v.name)
    );
  }

  /**
   * Chuẩn hóa phát âm thuật ngữ CNTT & ký hiệu kỹ thuật riêng cho đầu vào TTS tiếng Việt
   * (KHÔNG làm thay đổi chữ hiển thị trên hộp phụ đề).
   * Giúp Google TTS / Web Speech đọc mượt các từ như C++, C#, CI/CD, API, UI/UX, GitHub, Python...
   *
   * @param {string} textVi
   * @returns {string}
   */
  function normalizeVietnameseTechSpeech(textVi) {
    let s = String(textVi || '').trim();
    if (!s) {
      return '';
    }

    // Loại bỏ thẻ âm thanh/chú thích trong ngoặc vuông không cần đọc
    s = s.replace(/\[[^\]]{1,30}\]/g, ' ');

    // Bảng phiên âm chuẩn CNTT Việt Nam (sắp xếp cụm dài trước)
    const techSpeechReplacements = [
      [/(?<![A-Za-z0-9_])C\+\+(?![A-Za-z0-9_])/gi, 'xi cộng cộng'],
      [/(?<![A-Za-z0-9_])C#(?![A-Za-z0-9_])/gi, 'xi thăng'],
      [/(?<![A-Za-z0-9_])CI\/CD(?![A-Za-z0-9_])/gi, 'xi ai xi đi'],
      [/(?<![A-Za-z0-9_])UI\/UX(?![A-Za-z0-9_])/gi, 'iu ai iu ích'],
      [/(?<![A-Za-z0-9_])UX\/UI(?![A-Za-z0-9_])/gi, 'iu ích iu ai'],
      [/(?<![A-Za-z0-9_])Node\.js(?![A-Za-z0-9_])/gi, 'nốt dây ét'],
      [/(?<![A-Za-z0-9_])Next\.js(?![A-Za-z0-9_])/gi, 'nếch dây ét'],
      [/(?<![A-Za-z0-9_])Vue\.js(?![A-Za-z0-9_])/gi, 'viu dây ét'],
      [/(?<![A-Za-z0-9_])REST\s+API(?![A-Za-z0-9_])/gi, 'rét ây pi ai'],
      [/(?<![A-Za-z0-9_])API\s+Gateway(?![A-Za-z0-9_])/gi, 'ây pi ai ghết uây'],
      [/(?<![A-Za-z0-9_])GraphQL(?![A-Za-z0-9_])/gi, 'gờ ráp qui eo'],
      [/(?<![A-Za-z0-9_])NoSQL(?![A-Za-z0-9_])/gi, 'nô ét qui eo'],
      [/(?<![A-Za-z0-9_])MySQL(?![A-Za-z0-9_])/gi, 'mai ét qui eo'],
      [/(?<![A-Za-z0-9_])PostgreSQL(?![A-Za-z0-9_])/gi, 'pốt gờ rét ét qui eo'],
      [/(?<![A-Za-z0-9_])SQL(?![A-Za-z0-9_])/gi, 'ét qui eo'],
      [/(?<![A-Za-z0-9_])HTTPS(?![A-Za-z0-9_])/gi, 'hát tê tê pê ét'],
      [/(?<![A-Za-z0-9_])HTTP(?![A-Za-z0-9_])/gi, 'hát tê tê pê'],
      [/(?<![A-Za-z0-9_])HTML(?![A-Za-z0-9_])/gi, 'hát tê mờ lờ'],
      [/(?<![A-Za-z0-9_])CSS(?![A-Za-z0-9_])/gi, 'xi ét ét'],
      [/(?<![A-Za-z0-9_])JSON(?![A-Za-z0-9_])/gi, 'dây sần'],
      [/(?<![A-Za-z0-9_])YAML(?![A-Za-z0-9_])/gi, 'da mồ'],
      [/(?<![A-Za-z0-9_])API(?![A-Za-z0-9_])/gi, 'ây pi ai'],
      [/(?<![A-Za-z0-9_])URL(?![A-Za-z0-9_])/gi, 'iu a eo'],
      [/(?<![A-Za-z0-9_])LLM(?![A-Za-z0-9_])/gi, 'eo eo em'],
      [/(?<![A-Za-z0-9_])RAG(?![A-Za-z0-9_])/gi, 'rác'],
      [/(?<![A-Za-z0-9_])JWT(?![A-Za-z0-9_])/gi, 'dây đắp liu ti'],
      [/(?<![A-Za-z0-9_])OAuth(?![A-Za-z0-9_])/gi, 'ô oát'],
      [/(?<![A-Za-z0-9_])SDK(?![A-Za-z0-9_])/gi, 'ét đê ca'],
      [/(?<![A-Za-z0-9_])CLI(?![A-Za-z0-9_])/gi, 'xi eo ai'],
      [/(?<![A-Za-z0-9_])IDE(?![A-Za-z0-9_])/gi, 'ai đê e'],
      [/(?<![A-Za-z0-9_])DOM(?![A-Za-z0-9_])/gi, 'đom'],
      [/(?<![A-Za-z0-9_])GitHub(?![A-Za-z0-9_])/gi, 'gít hắp'],
      [/(?<![A-Za-z0-9_])GitLab(?![A-Za-z0-9_])/gi, 'gít láp'],
      [/(?<![A-Za-z0-9_])Python(?![A-Za-z0-9_])/gi, 'pai thần'],
      [/(?<![A-Za-z0-9_])TypeScript(?![A-Za-z0-9_])/gi, 'tai cờ ríp'],
      [/(?<![A-Za-z0-9_])JavaScript(?![A-Za-z0-9_])/gi, 'gia va cờ ríp'],
      [/(?<![A-Za-z0-9_])Docker(?![A-Za-z0-9_])/gi, 'đóc cơ'],
      [/(?<![A-Za-z0-9_])Kubernetes(?![A-Za-z0-9_])/gi, 'cu bơ nét tít'],
      [/(?<![A-Za-z0-9_])React(?![A-Za-z0-9_])/gi, 'ri ắc'],
      [/(?<![A-Za-z0-9_])DevOps(?![A-Za-z0-9_])/gi, 'đép óp'],
      [/(?<![A-Za-z0-9_])PyTorch(?![A-Za-z0-9_])/gi, 'pai tót'],
      [/(?<![A-Za-z0-9_])TensorFlow(?![A-Za-z0-9_])/gi, 'ten xơ phờ lâu'],
      [/(?<![A-Za-z0-9_])AI(?![A-Za-z0-9_])/g, 'ây ai'],
      [/(?<![A-Za-z0-9_])Wi-Fi(?![A-Za-z0-9_])/gi, 'oai phai'],
      [/(\d+)\s*%/g, '$1 phần trăm']
    ];

    for (let i = 0; i < techSpeechReplacements.length; i++) {
      s = s.replace(techSpeechReplacements[i][0], techSpeechReplacements[i][1]);
    }

    // Dọn dẹp dấu ngoặc đơn/kép thừa để giọng đọc trôi chảy tự nhiên
    s = s
      .replace(/[()]/g, ', ')
      .replace(/\s*,\s*,\s*/g, ', ')
      .replace(/\s+/g, ' ')
      .trim();

    return s;
  }

  class VoiceoverEngine {
    /**
     * @param {Object} [options]
     * @param {Object} [options.settings] - Cấu hình `UserSettings`
     */
    constructor(options) {
      const opts = options || {};
      this.settings = Object.assign({}, DEFAULT_SETTINGS, opts.settings || {});

      this.videoEl = null;
      this.isSpeaking = false;
      this._isPreparingPlayback = false;
      this._currentSegmentId = '';
      this._lastSpokenSegmentId = '';
      this._spokenSegmentIds = new Set();
      this._activePlaybackToken = 0;

      // Quản lý HTMLAudioElement hiện tại, PCM Trim-End Monitor & Zero-Cut FIFO Queue
      this._currentAudio = null;
      this._activeTrimEndSec = null;
      this._activeTrimFinishCallback = null;
      this._trimMonitorInterval = null;
      this._pauseFadeCancel = null;
      this._speechQueue = [];
      this._maxQueueLength = 4;
      this._staleDriftMs = 3500;

      // Shared lazily-created AudioContext để decode PCM & cắt khoảng lặng MP3
      this._audioContext = null;

      // Bộ nhớ đệm Prefetch Audio Asset:
      // cacheKey -> { audioDataUrl, trimStartSec, trimEndSec, activeDurationMs }
      this._audioCache = new Map();
      this._pendingPrefetches = new Map();
      this._maxAudioCacheEntries = 60;

      // Quản lý Smart Audio Ducking mượt 200ms & giữ 550ms chống nhấp nhô trên thẻ <video>
      this._isDucked = false;
      this._isRestoringVolume = false;
      this._userOriginalVolume = 1.0;
      this._ignoringVolumeEvent = false;
      this._isRampingVolume = false;
      this._lastProgrammaticVolume = 1.0;
      this._lastProgrammaticVolumeAt = 0;
      this._volumeRampRafId = null;
      this._volumeRampTimerId = null;
      this._unduckTimer = null;
      this._duckRampDurationMs = 200;
      this._unduckHoldMs = 550;

      this._boundOnVideoPause = this._onVideoPause.bind(this);
      this._boundOnVideoPlay = this._onVideoPlay.bind(this);
      this._boundOnVideoVolumeChange = this._onVideoVolumeChange.bind(this);
      this._boundOnVideoRateChange = this._onVideoRateChange.bind(this);
    }

    /**
     * Khởi tạo lười (lazy) một `AudioContext` dùng chung để giải mã PCM tìm ranh giới im lặng.
     * Trả về `null` trong môi trường Node.js hoặc nếu trình duyệt không hỗ trợ.
     * @returns {AudioContext|null}
     */
    _getAudioContext() {
      if (this._audioContext) {
        return this._audioContext;
      }
      const AudioCtx =
        (typeof window !== 'undefined' &&
          (window.AudioContext || window.webkitAudioContext)) ||
        (typeof globalThis !== 'undefined' &&
          (globalThis.AudioContext || globalThis.webkitAudioContext)) ||
        null;

      if (typeof AudioCtx !== 'function') {
        return null;
      }

      try {
        this._audioContext = new AudioCtx();
        return this._audioContext;
      } catch (_err) {
        this._audioContext = null;
        return null;
      }
    }

    /**
     * Giải mã Base64 MP3 Data URL qua `AudioContext.decodeAudioData` và quét mẫu PCM
     * để tìm chính xác `{ trimStartSec, trimEndSec, activeDurationMs }`.
     * Tự động fallback an toàn về `{ trimStartSec: 0, trimEndSec: null, activeDurationMs: null }`
     * trong môi trường Node.js test hoặc khi `AudioContext` lỗi.
     *
     * @param {string} audioDataUrl
     * @returns {Promise<{ trimStartSec: number, trimEndSec: number|null, activeDurationMs: number|null }>}
     */
    async detectSpeechBoundaries(audioDataUrl) {
      const fallback = {
        trimStartSec: 0,
        trimEndSec: null,
        activeDurationMs: null
      };

      if (typeof audioDataUrl !== 'string' || !audioDataUrl.startsWith('data:audio')) {
        return fallback;
      }

      const audioCtx = this._getAudioContext();
      if (!audioCtx || typeof audioCtx.decodeAudioData !== 'function') {
        return fallback;
      }

      try {
        const arrayBuffer = decodeBase64AudioDataUrlToArrayBuffer(audioDataUrl);
        if (!arrayBuffer || arrayBuffer.byteLength === 0) {
          return fallback;
        }

        const audioBuffer = await new Promise((resolve, reject) => {
          try {
            const maybePromise = audioCtx.decodeAudioData(
              arrayBuffer,
              (decoded) => resolve(decoded),
              (err) => reject(err || new Error('decodeAudioData failed'))
            );
            if (maybePromise && typeof maybePromise.then === 'function') {
              maybePromise.then(resolve, reject);
            }
          } catch (err) {
            reject(err);
          }
        });

        if (
          !audioBuffer ||
          !audioBuffer.sampleRate ||
          !audioBuffer.length ||
          typeof audioBuffer.getChannelData !== 'function'
        ) {
          return fallback;
        }

        const numChannels = Math.max(1, audioBuffer.numberOfChannels || 1);
        if (numChannels === 1) {
          return findAudioSilenceBoundariesFromPcm(
            audioBuffer.getChannelData(0),
            audioBuffer.sampleRate
          );
        }

        // Đa kênh: lấy điểm bắt đầu sớm nhất và kết thúc muộn nhất trên tất cả các kênh
        let earliestStart = Infinity;
        let latestEnd = -1;
        for (let ch = 0; ch < numChannels; ch++) {
          const bounds = findAudioSilenceBoundariesFromPcm(
            audioBuffer.getChannelData(ch),
            audioBuffer.sampleRate
          );
          if (bounds.trimEndSec !== null) {
            if (bounds.trimStartSec < earliestStart) {
              earliestStart = bounds.trimStartSec;
            }
            if (bounds.trimEndSec > latestEnd) {
              latestEnd = bounds.trimEndSec;
            }
          }
        }

        if (!Number.isFinite(earliestStart) || latestEnd <= earliestStart) {
          return fallback;
        }

        const trimStartSec = Math.round(earliestStart * 10000) / 10000;
        const trimEndSec = Math.round(latestEnd * 10000) / 10000;
        const activeDurationMs = Math.max(
          1,
          Math.round((trimEndSec - trimStartSec) * 1000)
        );
        return { trimStartSec, trimEndSec, activeDurationMs };
      } catch (_err) {
        return fallback;
      }
    }

    /**
     * Kiểm tra xem một `segmentId` hiện đang phát, đang chờ tải, đang nằm trong hàng đợi FIFO,
     * hay vừa được đọc xong trong phiên hiện tại hay không.
     * @param {string} segmentId
     * @returns {boolean}
     */
    isSegmentActiveOrQueued(segmentId) {
      if (!segmentId) {
        return false;
      }
      if (
        this._currentSegmentId === segmentId ||
        this._lastSpokenSegmentId === segmentId ||
        this._spokenSegmentIds.has(segmentId)
      ) {
        return true;
      }
      for (let i = 0; i < this._speechQueue.length; i++) {
        if (
          this._speechQueue[i] &&
          this._speechQueue[i].segment &&
          this._speechQueue[i].segment.segmentId === segmentId
        ) {
          return true;
        }
      }
      return false;
    }

    /**
     * Ghi nhận `segmentId` vào tập đã phát (giới hạn tối đa 60 phần tử gần nhất để tiết kiệm RAM).
     * @param {string} segmentId
     */
    _markSegmentSpoken(segmentId) {
      if (!segmentId) {
        return;
      }
      this._spokenSegmentIds.add(segmentId);
      if (this._spokenSegmentIds.size > 60) {
        const oldest = this._spokenSegmentIds.values().next().value;
        if (oldest !== undefined) {
          this._spokenSegmentIds.delete(oldest);
        }
      }
    }

    /**
     * Gắn thẻ `<video>` của YouTube vào VoiceoverEngine để đồng bộ Play/Pause, PlaybackRate và Smart Audio Ducking.
     * @param {HTMLVideoElement|Object} videoElement
     */
    attachVideo(videoElement) {
      if (this.videoEl === videoElement) {
        return;
      }
      this.detachVideo();

      if (!videoElement) {
        return;
      }

      this.videoEl = videoElement;
      if (
        typeof videoElement.volume === 'number' &&
        !Number.isNaN(videoElement.volume)
      ) {
        this._userOriginalVolume = videoElement.volume;
      }

      if (typeof videoElement.addEventListener === 'function') {
        videoElement.addEventListener('pause', this._boundOnVideoPause);
        videoElement.addEventListener('play', this._boundOnVideoPlay);
        videoElement.addEventListener('volumechange', this._boundOnVideoVolumeChange);
        videoElement.addEventListener('ratechange', this._boundOnVideoRateChange);
      }
    }

    /**
     * Gỡ thẻ `<video>` và khôi phục hoàn toàn âm lượng gốc của video.
     */
    detachVideo() {
      this.stopAll();
      this._restoreOriginalVideoVolumeImmediate();

      if (this.videoEl && typeof this.videoEl.removeEventListener === 'function') {
        this.videoEl.removeEventListener('pause', this._boundOnVideoPause);
        this.videoEl.removeEventListener('play', this._boundOnVideoPlay);
        this.videoEl.removeEventListener('volumechange', this._boundOnVideoVolumeChange);
        this.videoEl.removeEventListener('ratechange', this._boundOnVideoRateChange);
      }

      this.videoEl = null;
    }

    /**
     * Cập nhật cài đặt `UserSettings` theo thời gian thực.
     * @param {Partial<Object>} partialSettings
     */
    applySettings(partialSettings) {
      const prevVoiceoverEnabled = Boolean(this.settings.voiceoverEnabled);
      const prevEnabled = Boolean(this.settings.enabled);
      const prevProvider = this.settings.ttsProvider;
      const prevGender = this.settings.voiceGender;

      if (partialSettings && typeof partialSettings === 'object') {
        this.settings = Object.assign({}, this.settings, partialSettings);
      }

      // Nếu đổi nguồn giọng hoặc giới tính giọng thì xóa cache âm thanh cũ
      if (
        this.settings.ttsProvider !== prevProvider ||
        this.settings.voiceGender !== prevGender
      ) {
        this.clearAudioCache();
      }

      // Cập nhật âm lượng của HTMLAudioElement đang phát (nếu có)
      if (this._currentAudio) {
        const vol =
          typeof this.settings.voiceVolume === 'number'
            ? Math.min(1, Math.max(0, this.settings.voiceVolume))
            : 1.0;
        this._currentAudio.volume = vol;
      }

      // Nếu người dùng tắt lồng tiếng hoặc tắt extension -> dừng đọc ngay (fade-out chống tách) và khôi phục âm lượng gốc
      if (
        (prevVoiceoverEnabled && !this.settings.voiceoverEnabled) ||
        (prevEnabled && !this.settings.enabled)
      ) {
        this.stopAll();
      } else if (!this.settings.duckingEnabled && this._isDucked) {
        this._restoreOriginalVideoVolume(false);
      } else if (this.settings.duckingEnabled && this.isSpeaking) {
        this._applyAudioDucking();
      }
    }

    /**
     * Tạo khóa cache duy nhất cho một câu thuyết minh theo provider và giới tính giọng.
     * @param {string} segmentId
     * @param {string} textVi
     * @returns {string}
     */
    _buildAudioCacheKey(segmentId, textVi) {
      const provider = this.settings.ttsProvider || TTS_PROVIDERS.GOOGLE_TTS;
      const gender = this.settings.voiceGender || VOICE_GENDERS.FEMALE;
      const cleanText = String(textVi || '').trim();
      return `${provider}:${gender}:${segmentId}:${cleanText}`;
    }

    /**
     * Xóa bộ nhớ đệm âm thanh đã prefetch.
     */
    clearAudioCache() {
      this._audioCache.clear();
      this._pendingPrefetches.clear();
    }

    /**
     * Kiểm tra xem mã có đang chạy trong môi trường Node.js test runner hay không.
     * @returns {boolean}
     */
    _isNodeTestEnvironment() {
      return (
        typeof process !== 'undefined' &&
        Boolean(process.versions && process.versions.node)
      );
    }

    /**
     * Hủy mọi chuyển động ramp âm lượng đang chạy trên thẻ `<video>`.
     */
    _cancelVolumeRamp() {
      if (
        this._volumeRampRafId !== null &&
        typeof cancelAnimationFrame === 'function'
      ) {
        cancelAnimationFrame(this._volumeRampRafId);
        this._volumeRampRafId = null;
      }
      if (this._volumeRampTimerId !== null) {
        clearTimeout(this._volumeRampTimerId);
        this._volumeRampTimerId = null;
      }
      this._isRampingVolume = false;
    }

    /**
     * Gán giá trị `videoEl.volume` có kiểm soát để không kích hoạt nhầm bộ theo dõi thao tác tay của người dùng.
     * @param {number} vol
     */
    _setVideoVolumeProgrammatically(vol) {
      if (!this.videoEl) {
        return;
      }
      const clamped = Math.min(1, Math.max(0, Math.round(vol * 1000) / 1000));
      this._ignoringVolumeEvent = true;
      this._lastProgrammaticVolume = clamped;
      this._lastProgrammaticVolumeAt = Date.now();
      try {
        this.videoEl.volume = clamped;
      } catch (_e) {
        // Bỏ qua lỗi khi thẻ video đã bị gỡ khỏi DOM
      } finally {
        this._ignoringVolumeEvent = false;
      }
    }

    /**
     * Chuyển đổi âm lượng thẻ `<video>` mượt mà trong `durationMs` (~200ms qua `requestAnimationFrame` trên trình duyệt;
     * gán trực tiếp tức thì trong môi trường Node.js mock test để tương thích 100% unit test).
     * @param {number} targetVolume
     * @param {number} [durationMs=200]
     * @param {boolean} [immediate=false]
     * @param {Function} [onComplete]
     */
    _rampVideoVolume(targetVolume, durationMs, immediate, onComplete) {
      this._cancelVolumeRamp();
      if (!this.videoEl) {
        if (typeof onComplete === 'function') {
          onComplete();
        }
        return;
      }

      const clampedTarget = Math.min(1, Math.max(0, targetVolume));
      const currentVol =
        typeof this.videoEl.volume === 'number' && !Number.isNaN(this.videoEl.volume)
          ? this.videoEl.volume
          : clampedTarget;

      const rampMs = typeof durationMs === 'number' && durationMs > 0 ? durationMs : 0;
      const canSmoothRamp =
        !immediate &&
        !this._isNodeTestEnvironment() &&
        typeof requestAnimationFrame === 'function' &&
        rampMs > 0 &&
        Math.abs(currentVol - clampedTarget) > 0.005;

      if (!canSmoothRamp) {
        this._setVideoVolumeProgrammatically(clampedTarget);
        if (typeof onComplete === 'function') {
          onComplete();
        }
        return;
      }

      const startVol = currentVol;
      const usePerf =
        typeof performance !== 'undefined' && typeof performance.now === 'function';
      const startTime = usePerf ? performance.now() : Date.now();

      this._isRampingVolume = true;

      const finishRamp = () => {
        this._cancelVolumeRamp();
        if (this.videoEl) {
          this._setVideoVolumeProgrammatically(clampedTarget);
        }
        if (typeof onComplete === 'function') {
          onComplete();
        }
      };

      // Bộ hẹn giờ bảo vệ khi tab ở nền (nơi requestAnimationFrame bị tạm dừng)
      this._volumeRampTimerId = setTimeout(finishRamp, rampMs + 60);

      const step = () => {
        if (!this.videoEl || !this._isRampingVolume) {
          this._cancelVolumeRamp();
          return;
        }
        const now = usePerf ? performance.now() : Date.now();
        const t = Math.min(1, Math.max(0, (now - startTime) / rampMs));
        const eased = 1 - Math.pow(1 - t, 2);
        const nextVol = startVol + (clampedTarget - startVol) * eased;
        this._setVideoVolumeProgrammatically(nextVol);

        if (t >= 1) {
          finishRamp();
        } else {
          this._volumeRampRafId = requestAnimationFrame(step);
        }
      };

      this._volumeRampRafId = requestAnimationFrame(step);
    }

    /**
     * Hạ âm lượng video gốc của YouTube mượt mà trong 200ms (Smart Audio Ducking) khi bắt đầu câu thuyết minh.
     */
    _applyAudioDucking() {
      if (this._unduckTimer) {
        clearTimeout(this._unduckTimer);
        this._unduckTimer = null;
      }

      if (!this.settings.duckingEnabled || !this.videoEl) {
        return;
      }

      try {
        // Chỉ ghi nhận lại âm lượng gốc của người dùng khi không đang ducked và không đang giữa ramp khôi phục
        if (!this._isDucked && !this._isRestoringVolume) {
          const currentVol =
            typeof this.videoEl.volume === 'number' && !Number.isNaN(this.videoEl.volume)
              ? this.videoEl.volume
              : 1.0;
          this._userOriginalVolume = currentVol;
        }
        this._isDucked = true;
        this._isRestoringVolume = false;

        const duckTarget =
          typeof this.settings.originalVideoVolume === 'number'
            ? Math.min(1, Math.max(0, this.settings.originalVideoVolume))
            : 0.22;

        const targetVolume = Math.min(this._userOriginalVolume, duckTarget);

        if (Math.abs(this.videoEl.volume - targetVolume) > 0.005) {
          this._rampVideoVolume(targetVolume, this._duckRampDurationMs, false);
        }
      } catch (_e) {
        this._ignoringVolumeEvent = false;
      }
    }

    /**
     * Đặt lịch khôi phục âm lượng gốc của video sau khoảng trễ chống nhấp nhô `550ms`
     * (để các câu đọc nối tiếp nhau không bao giờ gây hiệu ứng bơm/hụp âm lượng nền).
     */
    _scheduleRestoreOriginalVideoVolume() {
      if (this._unduckTimer) {
        clearTimeout(this._unduckTimer);
      }
      this._unduckTimer = setTimeout(() => {
        this._unduckTimer = null;
        if (
          !this.isSpeaking &&
          !this._isPreparingPlayback &&
          this._speechQueue.length === 0
        ) {
          this._restoreOriginalVideoVolume(false);
        }
      }, this._unduckHoldMs);
    }

    /**
     * Khôi phục âm lượng gốc của người dùng trên thẻ `<video>` (mượt 200ms trên trình duyệt,
     * hoặc tức thì khi `immediate === true` hoặc trong môi trường Node.js test).
     * Đảm bảo luôn khôi phục đồng bộ khi `immediate === true` kể cả khi đang có một ramp unduck bất đồng bộ đang chạy.
     * @param {boolean} [immediate=false]
     */
    _restoreOriginalVideoVolume(immediate) {
      if (this._unduckTimer) {
        clearTimeout(this._unduckTimer);
        this._unduckTimer = null;
      }

      if (!this.videoEl) {
        this._cancelVolumeRamp();
        this._isDucked = false;
        this._isRestoringVolume = false;
        return;
      }

      if (!this._isDucked && !this._isRestoringVolume) {
        this._cancelVolumeRamp();
        return;
      }

      const restoreVol = Math.min(1, Math.max(0, this._userOriginalVolume));
      this._isDucked = false;

      if (immediate) {
        this._isRestoringVolume = false;
        this._rampVideoVolume(restoreVol, 0, true);
      } else {
        this._isRestoringVolume = true;
        this._rampVideoVolume(
          restoreVol,
          this._duckRampDurationMs,
          false,
          () => {
            this._isRestoringVolume = false;
          }
        );
      }
    }

    /**
     * Khôi phục ngay lập tức 100% âm lượng gốc của người dùng trên thẻ `<video>`.
     */
    _restoreOriginalVideoVolumeImmediate() {
      this._restoreOriginalVideoVolume(true);
    }

    /**
     * Theo dõi nếu người dùng chủ động kéo thanh âm lượng của YouTube trong lúc đang xem.
     */
    _onVideoVolumeChange() {
      if (this._ignoringVolumeEvent || this._isRampingVolume || !this.videoEl) {
        return;
      }
      const currentVol = this.videoEl.volume;
      if (typeof currentVol !== 'number' || Number.isNaN(currentVol)) {
        return;
      }

      // Bỏ qua sự kiện volumechange bất đồng bộ do chính ramp programmatic vừa gán
      if (
        Math.abs(currentVol - this._lastProgrammaticVolume) < 0.025 &&
        Date.now() - this._lastProgrammaticVolumeAt < 350
      ) {
        return;
      }

      const duckTarget =
        typeof this.settings.originalVideoVolume === 'number'
          ? this.settings.originalVideoVolume
          : 0.22;

      if (!this._isDucked || Math.abs(currentVol - duckTarget) > 0.04) {
        this._userOriginalVolume = currentVol;
      }
    }

    /**
     * Hạ âm lượng audio mượt trong ~20ms rồi mới `pause()` để tuyệt đối không có tiếng tách/bụp (audio click/pop).
     * @param {HTMLAudioElement|Object} audio
     * @param {boolean} [clearSource=true] - `true` nếu dừng hẳn, `false` nếu chỉ tạm dừng để có thể resume
     * @param {number} [fadeMs=20]
     * @returns {Function} Hàm hủy fade (dùng khi người dùng bấm Play lại ngay lập tức)
     */
    _fadeOutAndPauseAudio(audio, clearSource, fadeMs) {
      if (!audio) {
        return () => {};
      }

      const durationMs = typeof fadeMs === 'number' && fadeMs > 0 ? fadeMs : 20;
      const shouldClearSrc = clearSource !== false;
      const startVol =
        typeof audio.volume === 'number' && !Number.isNaN(audio.volume)
          ? audio.volume
          : 1.0;

      const stopNow = () => {
        try {
          audio.pause();
          if (shouldClearSrc) {
            audio.src = '';
          }
        } catch (_e) {}
      };

      const canFade =
        !this._isNodeTestEnvironment() &&
        typeof requestAnimationFrame === 'function' &&
        !audio.paused &&
        !audio.ended &&
        startVol > 0.02;

      if (!canFade) {
        stopNow();
        return () => {};
      }

      let cancelled = false;
      let rafId = null;
      let timerId = null;
      const usePerf =
        typeof performance !== 'undefined' && typeof performance.now === 'function';
      const startTime = usePerf ? performance.now() : Date.now();

      const cleanup = () => {
        if (rafId !== null && typeof cancelAnimationFrame === 'function') {
          cancelAnimationFrame(rafId);
          rafId = null;
        }
        if (timerId !== null) {
          clearTimeout(timerId);
          timerId = null;
        }
      };

      const finish = () => {
        if (cancelled) {
          return;
        }
        cancelled = true;
        cleanup();
        try {
          audio.volume = 0;
        } catch (_e) {}
        stopNow();
      };

      timerId = setTimeout(finish, durationMs + 20);

      const step = () => {
        if (cancelled) {
          return;
        }
        const now = usePerf ? performance.now() : Date.now();
        const t = Math.min(1, Math.max(0, (now - startTime) / durationMs));
        try {
          audio.volume = Math.max(0, startVol * (1 - t));
        } catch (_e) {}

        if (t >= 1) {
          finish();
        } else {
          rafId = requestAnimationFrame(step);
        }
      };

      rafId = requestAnimationFrame(step);

      return () => {
        cancelled = true;
        cleanup();
      };
    }

    /**
     * Dừng bộ theo dõi điểm kết thúc `trimEndSec` của file audio hiện tại.
     */
    _clearTrimMonitor() {
      if (this._trimMonitorInterval !== null) {
        clearInterval(this._trimMonitorInterval);
        this._trimMonitorInterval = null;
      }
    }

    /**
     * Khởi chạy bộ theo dõi `audio.currentTime >= trimEndSec` để chuyển câu liền mạch 0ms dead air.
     * @param {HTMLAudioElement|Object} audio
     * @param {number|null} trimEndSec
     * @param {Function} onReachTrimEnd
     */
    _startTrimMonitor(audio, trimEndSec, onReachTrimEnd) {
      this._clearTrimMonitor();
      if (
        !audio ||
        typeof trimEndSec !== 'number' ||
        !Number.isFinite(trimEndSec) ||
        trimEndSec <= 0 ||
        typeof onReachTrimEnd !== 'function'
      ) {
        return;
      }

      this._trimMonitorInterval = setInterval(() => {
        if (this._currentAudio !== audio) {
          this._clearTrimMonitor();
          return;
        }
        if (
          !audio.paused &&
          !audio.ended &&
          typeof audio.currentTime === 'number' &&
          audio.currentTime >= trimEndSec
        ) {
          this._clearTrimMonitor();
          onReachTrimEnd();
        }
      }, 20);
    }

    /**
     * Khi người dùng bấm Pause trên video YouTube -> Fade-out mượt ~20ms, tạm dừng tiếng thuyết minh và khôi phục âm lượng.
     */
    _onVideoPause() {
      this._clearTrimMonitor();
      if (this._pauseFadeCancel) {
        this._pauseFadeCancel();
        this._pauseFadeCancel = null;
      }
      if (this._currentAudio && !this._currentAudio.paused) {
        this._pauseFadeCancel = this._fadeOutAndPauseAudio(
          this._currentAudio,
          false,
          20
        );
      }
      if (
        typeof window !== 'undefined' &&
        window.speechSynthesis &&
        window.speechSynthesis.speaking
      ) {
        try {
          window.speechSynthesis.cancel();
        } catch (_e) {}
      }
      this.isSpeaking = false;
      this._restoreOriginalVideoVolume(false);
    }

    /**
     * Khi người dùng bấm Play lại video YouTube -> Tiếp tục phát câu đang tạm dừng hoặc rút câu tiếp theo trong hàng đợi.
     */
    _onVideoPlay() {
      if (!this.settings.enabled || !this.settings.voiceoverEnabled) {
        return;
      }

      if (this._pauseFadeCancel) {
        this._pauseFadeCancel();
        this._pauseFadeCancel = null;
      }

      if (
        this._currentAudio &&
        !this._currentAudio.ended &&
        (this._currentAudio.paused || this._currentAudio.volume < 0.05)
      ) {
        const vol =
          typeof this.settings.voiceVolume === 'number'
            ? Math.min(1, Math.max(0, this.settings.voiceVolume))
            : 1.0;
        try {
          this._currentAudio.volume = vol;
        } catch (_e) {}

        this.isSpeaking = true;
        this._applyAudioDucking();

        if (
          this._activeTrimEndSec !== null &&
          typeof this._activeTrimFinishCallback === 'function'
        ) {
          this._startTrimMonitor(
            this._currentAudio,
            this._activeTrimEndSec,
            this._activeTrimFinishCallback
          );
        }

        if (this._currentAudio.paused && typeof this._currentAudio.play === 'function') {
          Promise.resolve(this._currentAudio.play()).catch(() => {
            this.isSpeaking = false;
            this._scheduleRestoreOriginalVideoVolume();
          });
        }
        return;
      }

      // Nếu không có audio đang tạm dừng nhưng hàng đợi vẫn còn câu hợp lệ -> phát tiếp ngay
      if (
        !this.isSpeaking &&
        !this._isPreparingPlayback &&
        this._speechQueue.length > 0
      ) {
        this._drainSpeechQueue(this._activePlaybackToken);
      }
    }

    /**
     * Khi người dùng đổi tốc độ phát của YouTube (`1.25x`, `1.5x`...) -> Đồng bộ tốc độ audio đang đọc.
     */
    _onVideoRateChange() {
      if (this._currentAudio && this.videoEl) {
        const vidRate = this.videoEl.playbackRate || 1.0;
        const baseSpeed = this.settings.voiceSpeed || 1.05;
        const maxRate = vidRate > 1.25 ? 1.85 : 1.58;
        this._currentAudio.playbackRate = Math.min(
          maxRate,
          Math.max(0.75, baseSpeed * vidRate)
        );
      }
    }

    /**
     * Chuẩn hóa phần tử lấy từ `_audioCache` (hỗ trợ cả dạng object v2.0 và chuỗi Data URL cũ nếu test chèn tay).
     * @param {any} cached
     * @returns {{ audioDataUrl: string, trimStartSec: number, trimEndSec: number|null, activeDurationMs: number|null }|null}
     */
    _normalizeCachedAudioEntry(cached) {
      if (!cached) {
        return null;
      }
      if (typeof cached === 'string' && cached.startsWith('data:audio')) {
        return {
          audioDataUrl: cached,
          trimStartSec: 0,
          trimEndSec: null,
          activeDurationMs: null
        };
      }
      if (
        typeof cached === 'object' &&
        typeof cached.audioDataUrl === 'string' &&
        cached.audioDataUrl.startsWith('data:audio')
      ) {
        return {
          audioDataUrl: cached.audioDataUrl,
          trimStartSec:
            typeof cached.trimStartSec === 'number' && Number.isFinite(cached.trimStartSec)
              ? Math.max(0, cached.trimStartSec)
              : 0,
          trimEndSec:
            typeof cached.trimEndSec === 'number' && Number.isFinite(cached.trimEndSec)
              ? cached.trimEndSec
              : null,
          activeDurationMs:
            typeof cached.activeDurationMs === 'number' &&
            Number.isFinite(cached.activeDurationMs)
              ? cached.activeDurationMs
              : null
        };
      }
      return null;
    }

    /**
     * Yêu cầu Background Service Worker tổng hợp âm thanh tiếng Việt, tự động giải mã PCM tìm ranh giới im lặng,
     * và lưu `{ audioDataUrl, trimStartSec, trimEndSec, activeDurationMs }` vào `this._audioCache`.
     * @param {Object} segment - `MergedSubtitleSegment`
     * @param {string} sessionId
     * @returns {Promise<{ audioDataUrl: string, trimStartSec: number, trimEndSec: number|null, activeDurationMs: number|null }|null>}
     */
    async _fetchOrGetCachedAudioAsset(segment, sessionId) {
      if (!segment || !segment.translatedText) {
        return null;
      }
      const textVi = String(segment.translatedText).trim();
      if (!textVi) {
        return null;
      }

      const cacheKey = this._buildAudioCacheKey(segment.segmentId, textVi);
      if (this._audioCache.has(cacheKey)) {
        return this._normalizeCachedAudioEntry(this._audioCache.get(cacheKey));
      }

      if (this._pendingPrefetches.has(cacheKey)) {
        return this._pendingPrefetches.get(cacheKey);
      }

      const speechText =
        this.settings.normalizeTechPronunciation !== false
          ? normalizeVietnameseTechSpeech(textVi)
          : textVi;

      const requestPromise = (async () => {
        try {
          const response = await sendRuntimeMessage(
            MESSAGE_TYPES.SYNTHESIZE_SPEECH_REQUEST,
            {
              text: speechText || textVi,
              segmentId: segment.segmentId,
              sessionId: sessionId || '',
              ttsProvider: this.settings.ttsProvider || TTS_PROVIDERS.AUTO_BEST_FREE,
              voiceGender: this.settings.voiceGender || VOICE_GENDERS.FEMALE,
              voiceSpeed: this.settings.voiceSpeed || 1.05
            }
          );

          if (
            response &&
            response.ok &&
            response.data &&
            typeof response.data.audioDataUrl === 'string' &&
            response.data.audioDataUrl.startsWith('data:audio')
          ) {
            const audioDataUrl = response.data.audioDataUrl;
            const boundaries = await this.detectSpeechBoundaries(audioDataUrl);
            const asset = {
              audioDataUrl,
              trimStartSec: boundaries.trimStartSec,
              trimEndSec: boundaries.trimEndSec,
              activeDurationMs: boundaries.activeDurationMs
            };

            // Giới hạn kích thước Map cache trong RAM
            if (this._audioCache.size >= this._maxAudioCacheEntries) {
              const oldestKey = this._audioCache.keys().next().value;
              if (oldestKey !== undefined) {
                this._audioCache.delete(oldestKey);
              }
            }
            this._audioCache.set(cacheKey, asset);
            return asset;
          }
          return null;
        } catch (_err) {
          return null;
        } finally {
          this._pendingPrefetches.delete(cacheKey);
        }
      })();

      this._pendingPrefetches.set(cacheKey, requestPromise);
      return requestPromise;
    }

    /**
     * Tương thích ngược: trả về chuỗi `audioDataUrl` từ `_fetchOrGetCachedAudioAsset`.
     * @param {Object} segment
     * @param {string} sessionId
     * @returns {Promise<string|null>}
     */
    async _fetchOrGetCachedAudioDataUrl(segment, sessionId) {
      const asset = await this._fetchOrGetCachedAudioAsset(segment, sessionId);
      return asset ? asset.audioDataUrl : null;
    }

    /**
     * Prefetch đón đầu âm thanh + giải mã sẵn ranh giới PCM cho tối đa 6 câu phụ đề sắp tới vào RAM
     * để đạt độ trễ chuyển câu `0ms`.
     * @param {Array<Object>} upcomingSegments - Danh sách các `MergedSubtitleSegment` sắp phát đã có `translatedText`
     * @param {string} sessionId
     */
    prefetchUpcomingSegments(upcomingSegments, sessionId) {
      if (
        !this.settings.enabled ||
        !this.settings.voiceoverEnabled ||
        this.settings.ttsProvider === TTS_PROVIDERS.WEB_SPEECH ||
        !Array.isArray(upcomingSegments) ||
        upcomingSegments.length === 0
      ) {
        return;
      }

      const maxPrefetch = Math.min(6, upcomingSegments.length);
      for (let i = 0; i < maxPrefetch; i++) {
        const seg = upcomingSegments[i];
        if (
          seg &&
          seg.segmentId !== this._currentSegmentId &&
          seg.segmentId !== this._lastSpokenSegmentId &&
          typeof seg.translatedText === 'string' &&
          seg.translatedText.trim().length > 0
        ) {
          this._fetchOrGetCachedAudioAsset(seg, sessionId).catch(() => {});
        }
      }
    }

    /**
     * Đưa một câu thuyết minh mới vào hàng đợi Zero-Cut FIFO (`this._speechQueue`),
     * chống trùng lặp theo `segmentId`, giữ tối đa 4 câu mới nhất và kích hoạt prefetch PCM ngay lập tức.
     * @param {Object} segment
     * @param {string} [sessionId]
     * @param {number} [nextSegmentStartMs]
     * @returns {boolean} `true` nếu vừa thêm mới vào hàng đợi
     */
    _enqueueSpeechItem(segment, sessionId, nextSegmentStartMs) {
      if (!segment || !segment.segmentId) {
        return false;
      }

      // Chống trùng lặp trong hàng đợi
      for (let i = 0; i < this._speechQueue.length; i++) {
        if (
          this._speechQueue[i] &&
          this._speechQueue[i].segment &&
          this._speechQueue[i].segment.segmentId === segment.segmentId
        ) {
          return false;
        }
      }

      // Giữ tối đa 4 câu trong hàng đợi (bỏ câu cũ nhất nếu hàng đợi đầy)
      while (this._speechQueue.length >= this._maxQueueLength) {
        const dropped = this._speechQueue.shift();
        if (dropped && dropped.segment && dropped.segment.segmentId) {
          this._markSegmentSpoken(dropped.segment.segmentId);
        }
      }

      this._speechQueue.push({
        segment,
        sessionId: sessionId || '',
        nextSegmentStartMs,
        enqueuedAt: Date.now()
      });

      // Tải & giải mã PCM sẵn cho câu vừa vào hàng đợi để chuyển tiếp 0ms
      if (this.settings.ttsProvider !== TTS_PROVIDERS.WEB_SPEECH) {
        this._fetchOrGetCachedAudioAsset(segment, sessionId).catch(() => {});
      }

      return true;
    }

    /**
     * Đọc thuyết minh tiếng Việt cho câu phụ đề đang hiển thị (`activeSegment`).
     * Kiến trúc Zero-Cut FIFO Queue v2.0:
     * - KHÔNG BAO GIỜ cắt ngang câu đang đọc giữa chữ trong lúc phát bình thường!
     * - Nếu một câu đang phát (hoặc đang tải), câu mới sẽ được đưa vào `this._speechQueue` (tối đa 4 câu, chống trùng ID)
     *   và tự động nối tiếp liền mạch ngay tại `trimEndSec`/`ended`.
     *
     * @param {Object|null} segment - `MergedSubtitleSegment`
     * @param {string} [sessionId]
     * @param {number} [nextSegmentStartMs]
     * @returns {Promise<boolean>} `true` nếu bắt đầu phát hoặc đã xếp hàng thành công
     */
    async speakSegment(segment, sessionId, nextSegmentStartMs) {
      if (
        !this.settings.enabled ||
        !this.settings.voiceoverEnabled ||
        !segment ||
        !segment.segmentId
      ) {
        return false;
      }

      const textVi =
        typeof segment.translatedText === 'string'
          ? segment.translatedText.trim()
          : '';
      if (!textVi) {
        return false;
      }

      // Nếu video đang Pause hoặc kết thúc thì chưa đọc
      if (this.videoEl && (this.videoEl.paused || this.videoEl.ended)) {
        return false;
      }

      // Không đọc lặp lại câu đang phát, đã xếp hàng, hoặc vừa đọc xong
      if (this.isSegmentActiveOrQueued(segment.segmentId)) {
        return false;
      }

      const hasActiveAudio = Boolean(
        this._currentAudio && !this._currentAudio.paused && !this._currentAudio.ended
      );
      const isBusy = this.isSpeaking || this._isPreparingPlayback || hasActiveAudio;

      // Zero-Cut FIFO Queue (mặc định bật `smartTailFinish !== false`):
      // Tuyệt đối không cắt ngang giữa chữ câu đang đọc!
      if (isBusy && this.settings.smartTailFinish !== false) {
        return this._enqueueSpeechItem(segment, sessionId, nextSegmentStartMs);
      }

      // Nếu người dùng chủ động tắt `smartTailFinish`, xóa hàng đợi và chuyển câu mượt với fade-out 20ms
      if (isBusy && this.settings.smartTailFinish === false) {
        this._speechQueue.length = 0;
      }

      return this._executeSpeakSegmentNow(segment, sessionId, 0, nextSegmentStartMs, 0);
    }

    /**
     * Được gọi ngay khoảnh khắc câu hiện tại kết thúc tại `trimEndSec` hoặc sự kiện `ended`/`onend`.
     * Lập tức rút câu hợp lệ tiếp theo trong `this._speechQueue` (bỏ qua câu đã trễ > 3500ms để không trôi nhịp).
     * @param {number} completedToken
     */
    _onCurrentSpeechFinished(completedToken) {
      if (completedToken !== this._activePlaybackToken) {
        return;
      }

      this._clearTrimMonitor();
      this._activeTrimEndSec = null;
      this._activeTrimFinishCallback = null;
      this._currentSegmentId = '';

      if (
        !this.settings.enabled ||
        !this.settings.voiceoverEnabled ||
        (this.videoEl && (this.videoEl.paused || this.videoEl.ended))
      ) {
        this.isSpeaking = false;
        this._scheduleRestoreOriginalVideoVolume();
        return;
      }

      this._drainSpeechQueue(completedToken);
    }

    /**
     * Rút câu hợp lệ tiếp theo từ `this._speechQueue`:
     * - Tự động bỏ qua bất kỳ câu nào có `endMs` đã tụt lại phía sau `video.currentTime * 1000` hơn `3500ms`.
     * - Tính áp lực tồn đọng hàng đợi (`backlogPressure`) để tăng nhẹ `playbackRate` (`1.0x`–`1.58x`) bắt kịp video.
     * @param {number} expectedToken
     */
    _drainSpeechQueue(expectedToken) {
      if (expectedToken !== this._activePlaybackToken) {
        return;
      }

      const videoNowMs =
        this.videoEl &&
        typeof this.videoEl.currentTime === 'number' &&
        Number.isFinite(this.videoEl.currentTime)
          ? this.videoEl.currentTime * 1000
          : null;

      while (this._speechQueue.length > 0) {
        const nextItem = this._speechQueue.shift();
        if (!nextItem || !nextItem.segment || !nextItem.segment.segmentId) {
          continue;
        }

        // Bảo vệ chống trôi nhịp: bỏ qua câu đã quá cũ (> 3500ms phía sau video hiện tại)
        if (
          videoNowMs !== null &&
          typeof nextItem.segment.endMs === 'number' &&
          Number.isFinite(nextItem.segment.endMs) &&
          videoNowMs - nextItem.segment.endMs > this._staleDriftMs
        ) {
          this._markSegmentSpoken(nextItem.segment.segmentId);
          continue;
        }

        const remainingQueueCount = this._speechQueue.length;
        // Áp lực tồn đọng hàng đợi + độ trễ khởi phát
        let catchUpBoost = Math.min(0.28, remainingQueueCount * 0.1);
        if (
          videoNowMs !== null &&
          typeof nextItem.segment.startMs === 'number' &&
          videoNowMs > nextItem.segment.startMs
        ) {
          const startLagMs = videoNowMs - nextItem.segment.startMs;
          catchUpBoost = Math.min(0.45, catchUpBoost + startLagMs / 5000);
        }

        this._executeSpeakSegmentNow(
          nextItem.segment,
          nextItem.sessionId,
          catchUpBoost,
          nextItem.nextSegmentStartMs,
          remainingQueueCount
        ).catch(() => {});
        return;
      }

      // Hàng đợi đã trống hoàn toàn -> kết thúc trạng thái đang nói và giữ ducking thêm 550ms
      this.isSpeaking = false;
      this._isPreparingPlayback = false;
      this._currentSegmentId = '';
      this._scheduleRestoreOriginalVideoVolume();
    }

    /**
     * Thực thi phát âm thanh thuyết minh ngay lập tức cho một segment.
     *
     * @param {Object} segment
     * @param {string} [sessionId]
     * @param {number} [catchUpBoost=0]
     * @param {number} [nextSegmentStartMs]
     * @param {number} [queueBacklogCount=0]
     * @returns {Promise<boolean>}
     */
    async _executeSpeakSegmentNow(
      segment,
      sessionId,
      catchUpBoost,
      nextSegmentStartMs,
      queueBacklogCount
    ) {
      if (
        !this.settings.enabled ||
        !this.settings.voiceoverEnabled ||
        !segment ||
        !segment.segmentId
      ) {
        return false;
      }

      const textVi =
        typeof segment.translatedText === 'string'
          ? segment.translatedText.trim()
          : '';
      if (!textVi) {
        return false;
      }

      if (this.videoEl && (this.videoEl.paused || this.videoEl.ended)) {
        return false;
      }

      this._currentSegmentId = segment.segmentId;
      this._lastSpokenSegmentId = segment.segmentId;
      this._markSegmentSpoken(segment.segmentId);
      this._isPreparingPlayback = true;
      const playbackToken = ++this._activePlaybackToken;

      const speechText =
        this.settings.normalizeTechPronunciation !== false
          ? normalizeVietnameseTechSpeech(textVi)
          : textVi;

      const videoRate =
        this.videoEl &&
        typeof this.videoEl.playbackRate === 'number' &&
        this.videoEl.playbackRate > 0
          ? this.videoEl.playbackRate
          : 1.0;

      // Tính khung thời gian khả dụng thực tế (tận dụng khoảng nghỉ tự nhiên trước câu sau nếu không có tồn đọng)
      let availableSlotMs = Number(segment.durationMs) || 3000;
      const maxGapBorrowMs = queueBacklogCount > 0 ? 400 : 2000;
      const effectiveEndMs =
        typeof nextSegmentStartMs === 'number' && nextSegmentStartMs > (segment.endMs || 0)
          ? Math.min(nextSegmentStartMs, (segment.endMs || 0) + maxGapBorrowMs)
          : segment.endMs;

      if (
        this.videoEl &&
        !Number.isNaN(this.videoEl.currentTime) &&
        typeof effectiveEndMs === 'number'
      ) {
        const nowMs = Math.round(this.videoEl.currentTime * 1000);
        if (effectiveEndMs > nowMs) {
          availableSlotMs = effectiveEndMs - nowMs;
        } else {
          // Đã vào vùng trễ nhẹ (trong ngưỡng <= 3500ms) -> nén slot để bắt kịp êm ái ở mức tối đa 1.58x
          availableSlotMs = Math.max(450, Math.min(availableSlotMs, 1600));
        }
      }

      const boost = typeof catchUpBoost === 'number' && Number.isFinite(catchUpBoost) ? catchUpBoost : 0;
      const baseRate = computeDynamicSpeechRate(
        speechText || textVi,
        availableSlotMs,
        this.settings.voiceSpeed,
        videoRate,
        this.settings.autoFitVoiceSpeed
      );
      const maxFallbackRate = videoRate > 1.25 ? 1.85 : 1.58;
      const minFallbackRate = boost > 0 ? 1.0 : 0.75;
      const fallbackRate = Math.max(
        minFallbackRate,
        Math.min(maxFallbackRate, Math.round((baseRate + boost) * 100) / 100)
      );

      // Chế độ WEB_SPEECH tường minh
      if (this.settings.ttsProvider === TTS_PROVIDERS.WEB_SPEECH) {
        this._isPreparingPlayback = false;
        this._stopCurrentPlaybackOnly();
        const ok = this._playWithWebSpeech(speechText || textVi, fallbackRate, playbackToken);
        if (!ok && playbackToken === this._activePlaybackToken) {
          this._drainSpeechQueue(playbackToken);
        }
        return ok;
      }

      // Tải (hoặc lấy từ RAM Cache 0ms đã giải mã sẵn PCM) trước khi phát
      const audioAsset = await this._fetchOrGetCachedAudioAsset(segment, sessionId);

      // Kiểm tra xem trong lúc chờ tải người dùng có tua/tắt/pause chưa
      if (
        playbackToken !== this._activePlaybackToken ||
        !this.settings.enabled ||
        !this.settings.voiceoverEnabled ||
        (this.videoEl && (this.videoEl.paused || this.videoEl.ended))
      ) {
        if (playbackToken === this._activePlaybackToken) {
          this._isPreparingPlayback = false;
        }
        return false;
      }

      if (audioAsset && audioAsset.audioDataUrl) {
        const playedOk = await this._playWithHtmlAudio(
          audioAsset,
          fallbackRate,
          playbackToken,
          availableSlotMs,
          videoRate,
          boost
        );
        if (playedOk) {
          return true;
        }
      }

      // Fallback tức thì sang Web Speech API nếu Background TTS lỗi hoặc bị chặn autoplay
      if (playbackToken === this._activePlaybackToken) {
        this._isPreparingPlayback = false;
        this._stopCurrentPlaybackOnly();
        const webOk = this._playWithWebSpeech(speechText || textVi, fallbackRate, playbackToken);
        if (!webOk && playbackToken === this._activePlaybackToken) {
          this._drainSpeechQueue(playbackToken);
        }
        return webOk;
      }

      return false;
    }

    /**
     * Phát âm thanh thuyết minh qua `HTMLAudioElement` (`preservesPitch = true`):
     * - Nhảy thẳng tới `audio.currentTime = trimStartSec` (bỏ ~350-500ms im lặng đầu file).
     * - Chuyển giao sang câu tiếp theo ngay tại `audio.currentTime >= trimEndSec` hoặc `ended` (0ms dead air).
     * - Tính tốc độ khớp khung giờ bằng `activeDurationMs` (`1.0x`–`1.58x`).
     *
     * @param {{ audioDataUrl: string, trimStartSec: number, trimEndSec: number|null, activeDurationMs: number|null }} audioAsset
     * @param {number} fallbackRate
     * @param {number} playbackToken
     * @param {number} availableSlotMs
     * @param {number} videoRate
     * @param {number} catchUpBoost
     * @returns {Promise<boolean>}
     */
    async _playWithHtmlAudio(
      audioAsset,
      fallbackRate,
      playbackToken,
      availableSlotMs,
      videoRate,
      catchUpBoost
    ) {
      if (typeof Audio === 'undefined' || !audioAsset || !audioAsset.audioDataUrl) {
        return false;
      }

      try {
        const audio = new Audio(audioAsset.audioDataUrl);
        audio.preload = 'auto';

        // Chờ metadata MP3 (~1-3ms với Data URL) để biết chắc audio.duration & thiết lập currentTime an toàn
        if (!Number.isFinite(audio.duration) || audio.duration <= 0) {
          await new Promise((resolve) => {
            const done = () => resolve();
            const timer = setTimeout(done, 180);
            if (typeof audio.addEventListener === 'function') {
              audio.addEventListener(
                'loadedmetadata',
                () => {
                  clearTimeout(timer);
                  done();
                },
                { once: true }
              );
              audio.addEventListener(
                'error',
                () => {
                  clearTimeout(timer);
                  done();
                },
                { once: true }
              );
            } else {
              clearTimeout(timer);
              done();
            }
          });
        }

        if (
          playbackToken !== this._activePlaybackToken ||
          !this.settings.enabled ||
          !this.settings.voiceoverEnabled ||
          (this.videoEl && (this.videoEl.paused || this.videoEl.ended))
        ) {
          return false;
        }

        const trimStartSec =
          typeof audioAsset.trimStartSec === 'number' &&
          Number.isFinite(audioAsset.trimStartSec) &&
          audioAsset.trimStartSec > 0
            ? audioAsset.trimStartSec
            : 0;
        const trimEndSec =
          typeof audioAsset.trimEndSec === 'number' &&
          Number.isFinite(audioAsset.trimEndSec) &&
          audioAsset.trimEndSec > trimStartSec + 0.05
            ? audioAsset.trimEndSec
            : null;
        const hasActiveDuration =
          typeof audioAsset.activeDurationMs === 'number' &&
          Number.isFinite(audioAsset.activeDurationMs) &&
          audioAsset.activeDurationMs > 50;

        let exactRate = fallbackRate;
        if (hasActiveDuration) {
          exactRate = computeExactAudioPlaybackRate(
            audioAsset.activeDurationMs,
            availableSlotMs,
            this.settings.voiceSpeed,
            videoRate || 1.0,
            this.settings.autoFitVoiceSpeed,
            catchUpBoost || 0,
            true
          );
        } else if (Number.isFinite(audio.duration) && audio.duration > 0) {
          exactRate = computeExactAudioPlaybackRate(
            audio.duration * 1000,
            availableSlotMs,
            this.settings.voiceSpeed,
            videoRate || 1.0,
            this.settings.autoFitVoiceSpeed,
            catchUpBoost || 0,
            false
          );
        }

        const volume =
          typeof this.settings.voiceVolume === 'number'
            ? Math.min(1, Math.max(0, this.settings.voiceVolume))
            : 1.0;

        audio.volume = volume;
        audio.playbackRate = exactRate;
        audio.preservesPitch = true;
        if ('webkitPreservesPitch' in audio) {
          audio.webkitPreservesPitch = true;
        }

        // Bỏ qua khoảng im lặng đầu MP3 bằng cách đặt currentTime = trimStartSec
        if (
          trimStartSec > 0.01 &&
          (!Number.isFinite(audio.duration) || trimStartSec < audio.duration - 0.05)
        ) {
          try {
            audio.currentTime = trimStartSec;
          } catch (_e) {}
        }

        // Dừng êm câu cũ (nếu còn sót) ngay khoảnh khắc câu mới sẵn sàng phát 100%
        this._stopCurrentPlaybackOnly();
        this._currentAudio = audio;
        this._isPreparingPlayback = false;
        this.isSpeaking = true;
        this._applyAudioDucking();

        let hasCompleted = false;
        const completePlayback = (triggeredByTrimEnd) => {
          if (hasCompleted) {
            return;
          }
          hasCompleted = true;
          this._clearTrimMonitor();
          if (this._currentAudio === audio) {
            this._currentAudio = null;
          }
          this._activeTrimEndSec = null;
          this._activeTrimFinishCallback = null;

          if (triggeredByTrimEnd) {
            // Đã vào vùng im lặng cuối câu (+35ms tail) -> dừng nhẹ nhàng không chặn câu tiếp theo
            this._fadeOutAndPauseAudio(audio, true, 15);
          }

          if (playbackToken === this._activePlaybackToken) {
            this._onCurrentSpeechFinished(playbackToken);
          }
        };

        if (typeof audio.addEventListener === 'function') {
          audio.addEventListener('ended', () => completePlayback(false), { once: true });
          audio.addEventListener('error', () => completePlayback(false), { once: true });
        }

        // Nếu có trimEndSec hợp lệ nhỏ hơn tổng độ dài clip, bật theo dõi chuyển giao 0ms dead air
        if (
          trimEndSec !== null &&
          (!Number.isFinite(audio.duration) ||
            audio.duration <= 0 ||
            trimEndSec < audio.duration - 0.02)
        ) {
          this._activeTrimEndSec = trimEndSec;
          this._activeTrimFinishCallback = () => completePlayback(true);
          this._startTrimMonitor(audio, trimEndSec, this._activeTrimFinishCallback);
        } else {
          this._activeTrimEndSec = null;
          this._activeTrimFinishCallback = null;
        }

        await audio.play();

        if (
          playbackToken !== this._activePlaybackToken ||
          !this.settings.enabled ||
          !this.settings.voiceoverEnabled ||
          (this.videoEl && (this.videoEl.paused || this.videoEl.ended))
        ) {
          hasCompleted = true;
          this._clearTrimMonitor();
          if (this._currentAudio === audio) {
            this._currentAudio = null;
          }
          this._activeTrimEndSec = null;
          this._activeTrimFinishCallback = null;
          this._fadeOutAndPauseAudio(audio, true, 20);
          this.isSpeaking = false;
          this._restoreOriginalVideoVolume(false);
          return false;
        }
        return true;
      } catch (_err) {
        this._clearTrimMonitor();
        if (playbackToken === this._activePlaybackToken) {
          this._currentAudio = null;
          this._activeTrimEndSec = null;
          this._activeTrimFinishCallback = null;
          this._isPreparingPlayback = false;
          this.isSpeaking = false;
          this._scheduleRestoreOriginalVideoVolume();
        }
        return false;
      }
    }

    /**
     * Phát âm thanh thuyết minh qua `window.speechSynthesis` (chế độ `WEB_SPEECH` hoặc fallback tự động).
     * @param {string} textVi
     * @param {number} playbackRate
     * @param {number} playbackToken
     * @returns {boolean}
     */
    _playWithWebSpeech(textVi, playbackRate, playbackToken) {
      if (
        typeof window === 'undefined' ||
        !window.speechSynthesis ||
        typeof SpeechSynthesisUtterance === 'undefined'
      ) {
        this.isSpeaking = false;
        this._scheduleRestoreOriginalVideoVolume();
        return false;
      }

      try {
        window.speechSynthesis.cancel();

        const utterance = new SpeechSynthesisUtterance(textVi);
        utterance.lang = 'vi-VN';
        utterance.rate = Math.min(2.0, Math.max(0.7, playbackRate));
        utterance.volume =
          typeof this.settings.voiceVolume === 'number'
            ? Math.min(1, Math.max(0, this.settings.voiceVolume))
            : 1.0;

        const voices = window.speechSynthesis.getVoices();
        const bestViVoice = selectBestVietnameseWebVoice(
          voices,
          this.settings.voiceGender
        );
        if (bestViVoice) {
          utterance.voice = bestViVoice;
        }

        this.isSpeaking = true;
        this._applyAudioDucking();

        const handleEnd = () => {
          if (playbackToken === this._activePlaybackToken) {
            this._onCurrentSpeechFinished(playbackToken);
          }
        };

        utterance.onend = handleEnd;
        utterance.onerror = handleEnd;

        window.speechSynthesis.speak(utterance);
        return true;
      } catch (_err) {
        this.isSpeaking = false;
        this._scheduleRestoreOriginalVideoVolume();
        return false;
      }
    }

    /**
     * Chỉ dừng câu đang phát hiện tại (với fade-out ~20ms chống tiếng tách/bụp) mà không reset ducking ngay lập tức.
     */
    _stopCurrentPlaybackOnly() {
      this._clearTrimMonitor();
      this._activeTrimEndSec = null;
      this._activeTrimFinishCallback = null;

      if (this._pauseFadeCancel) {
        this._pauseFadeCancel();
        this._pauseFadeCancel = null;
      }

      if (this._currentAudio) {
        const dyingAudio = this._currentAudio;
        this._currentAudio = null;
        this._fadeOutAndPauseAudio(dyingAudio, true, 20);
      }

      if (
        typeof window !== 'undefined' &&
        window.speechSynthesis &&
        (window.speechSynthesis.speaking || window.speechSynthesis.pending)
      ) {
        try {
          window.speechSynthesis.cancel();
        } catch (_e) {}
      }
    }

    /**
     * Dừng toàn bộ âm thanh thuyết minh đang phát, xóa sạch hàng đợi `_speechQueue`,
     * fade-out mượt ~20ms chống tiếng tách và khôi phục 100% âm lượng gốc của video.
     * Chỉ gọi khi người dùng tua video (`seeking`/`seeked`), tắt lồng tiếng hoặc rời khỏi video.
     */
    stopAll() {
      this._speechQueue.length = 0;
      this._activePlaybackToken++;
      this._isPreparingPlayback = false;
      this._currentSegmentId = '';
      this._lastSpokenSegmentId = '';
      this._spokenSegmentIds.clear();
      this.isSpeaking = false;
      this._stopCurrentPlaybackOnly();
      this._restoreOriginalVideoVolume(false);
    }

    /**
     * Gọi khi người dùng tua video (`seeked`): Dừng câu cũ, xóa hàng đợi và cho phép đọc ngay câu tại vị trí mới.
     */
    onVideoSeeked() {
      this.stopAll();
    }

    /**
     * Giải phóng tài nguyên hoàn toàn (bao gồm đóng `AudioContext` dùng chung).
     */
    destroy() {
      this.detachVideo();
      this.clearAudioCache();
      if (this._audioContext && typeof this._audioContext.close === 'function') {
        try {
          this._audioContext.close().catch(() => {});
        } catch (_e) {}
      }
      this._audioContext = null;
    }
  }

  // Gắn các hàm tĩnh tiện ích để dễ truy cập và kiểm thử
  VoiceoverEngine.estimateVietnameseSpeechDurationMs =
    estimateVietnameseSpeechDurationMs;
  VoiceoverEngine.computeDynamicSpeechRate = computeDynamicSpeechRate;
  VoiceoverEngine.computeExactAudioPlaybackRate = computeExactAudioPlaybackRate;
  VoiceoverEngine.findAudioSilenceBoundariesFromPcm =
    findAudioSilenceBoundariesFromPcm;
  VoiceoverEngine.selectBestVietnameseWebVoice = selectBestVietnameseWebVoice;
  VoiceoverEngine.hasNaturalVietnameseWebVoice = hasNaturalVietnameseWebVoice;
  VoiceoverEngine.normalizeVietnameseTechSpeech = normalizeVietnameseTechSpeech;

  root.VinaSubContent = root.VinaSubContent || {};
  root.VinaSubContent.VoiceoverEngine = VoiceoverEngine;
  root.VinaSubContent.estimateVietnameseSpeechDurationMs =
    estimateVietnameseSpeechDurationMs;
  root.VinaSubContent.computeDynamicSpeechRate = computeDynamicSpeechRate;
  root.VinaSubContent.computeExactAudioPlaybackRate = computeExactAudioPlaybackRate;
  root.VinaSubContent.findAudioSilenceBoundariesFromPcm =
    findAudioSilenceBoundariesFromPcm;
  root.VinaSubContent.selectBestVietnameseWebVoice =
    selectBestVietnameseWebVoice;
  root.VinaSubContent.hasNaturalVietnameseWebVoice =
    hasNaturalVietnameseWebVoice;
  root.VinaSubContent.normalizeVietnameseTechSpeech =
    normalizeVietnameseTechSpeech;

  if (typeof module !== 'undefined' && module && module.exports) {
    module.exports = {
      VoiceoverEngine,
      estimateVietnameseSpeechDurationMs,
      computeDynamicSpeechRate,
      computeExactAudioPlaybackRate,
      findAudioSilenceBoundariesFromPcm,
      selectBestVietnameseWebVoice,
      hasNaturalVietnameseWebVoice,
      normalizeVietnameseTechSpeech
    };
  }
})(typeof globalThis !== 'undefined' ? globalThis : typeof self !== 'undefined' ? self : this);
