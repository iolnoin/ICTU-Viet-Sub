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
   * Tính tốc độ phát CHÍNH XÁC ĐẾN TỪNG MILI-GIÂY dựa trên thời lượng MP3 thật (`audio.duration * 1000`)
   * và khung thời gian thực tế còn lại trên video (`availableSlotMs`).
   * Giúp câu thuyết minh vừa khít 100% khung giờ, không bị cắt ngang giữa chữ và không trễ nhịp!
   *
   * @param {number} actualAudioDurationMs - `audio.duration * 1000`
   * @param {number} availableSlotMs - Thời lượng khả dụng trên video (tính tới lúc câu sau bắt đầu)
   * @param {number} [baseVoiceSpeed=1.05]
   * @param {number} [videoPlaybackRate=1.0]
   * @param {boolean} [autoFit=true]
   * @param {number} [catchUpBoost=0]
   * @returns {number}
   */
  function computeExactAudioPlaybackRate(
    actualAudioDurationMs,
    availableSlotMs,
    baseVoiceSpeed,
    videoPlaybackRate,
    autoFit,
    catchUpBoost
  ) {
    const baseSpeed =
      typeof baseVoiceSpeed === 'number' && !Number.isNaN(baseVoiceSpeed) && baseVoiceSpeed > 0
        ? baseVoiceSpeed
        : 1.05;
    const vidRate =
      typeof videoPlaybackRate === 'number' && !Number.isNaN(videoPlaybackRate) && videoPlaybackRate > 0
        ? videoPlaybackRate
        : 1.0;

    const targetBaseRate = Math.min(1.85, Math.max(0.75, baseSpeed * vidRate + (catchUpBoost || 0)));

    if (
      autoFit === false ||
      !Number.isFinite(actualAudioDurationMs) ||
      actualAudioDurationMs <= 200 ||
      !Number.isFinite(availableSlotMs) ||
      availableSlotMs <= 350
    ) {
      return Math.round(targetBaseRate * 100) / 100;
    }

    // Trừ ~120ms khoảng im lặng đệm ở cuối file MP3 Google TTS
    const effectiveAudioMs = Math.max(250, actualAudioDurationMs - 120);
    const effectiveAvailableMs = availableSlotMs / vidRate;
    const requiredRate = effectiveAudioMs / Math.max(400, effectiveAvailableMs * 0.96);

    const finalRate = Math.max(targetBaseRate, Math.min(1.85, requiredRate));
    return Math.round(finalRate * 100) / 100;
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
      this._lastSpokenSegmentId = '';
      this._activePlaybackToken = 0;

      // Quản lý HTMLAudioElement hiện tại & Smart Tail-Finish (<= 700ms)
      this._currentAudio = null;
      this._pendingTailRequest = null;
      this._tailFinishTimer = null;

      // Bộ nhớ đệm Prefetch Audio Data URL: cacheKey -> Promise<string|null> | string
      this._audioCache = new Map();
      this._pendingPrefetches = new Map();
      this._maxAudioCacheEntries = 60;

      // Quản lý Smart Audio Ducking trên thẻ <video>
      this._isDucked = false;
      this._userOriginalVolume = 1.0;
      this._ignoringVolumeEvent = false;
      this._unduckTimer = null;

      this._boundOnVideoPause = this._onVideoPause.bind(this);
      this._boundOnVideoPlay = this._onVideoPlay.bind(this);
      this._boundOnVideoVolumeChange = this._onVideoVolumeChange.bind(this);
      this._boundOnVideoRateChange = this._onVideoRateChange.bind(this);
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

      // Nếu người dùng tắt lồng tiếng hoặc tắt extension -> dừng đọc ngay và khôi phục âm lượng gốc
      if (
        (prevVoiceoverEnabled && !this.settings.voiceoverEnabled) ||
        (prevEnabled && !this.settings.enabled)
      ) {
        this.stopAll();
      } else if (!this.settings.duckingEnabled && this._isDucked) {
        this._restoreOriginalVideoVolumeImmediate();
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
     * Hạ âm lượng video gốc của YouTube (Smart Audio Ducking) khi bắt đầu câu thuyết minh.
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
        if (!this._isDucked) {
          const currentVol =
            typeof this.videoEl.volume === 'number' && !Number.isNaN(this.videoEl.volume)
              ? this.videoEl.volume
              : 1.0;
          this._userOriginalVolume = currentVol;
          this._isDucked = true;
        }

        const duckTarget =
          typeof this.settings.originalVideoVolume === 'number'
            ? Math.min(1, Math.max(0, this.settings.originalVideoVolume))
            : 0.22;

        const targetVolume = Math.min(this._userOriginalVolume, duckTarget);

        if (Math.abs(this.videoEl.volume - targetVolume) > 0.01) {
          this._ignoringVolumeEvent = true;
          this.videoEl.volume = targetVolume;
          this._ignoringVolumeEvent = false;
        }
      } catch (_e) {
        this._ignoringVolumeEvent = false;
      }
    }

    /**
     * Đặt lịch khôi phục âm lượng gốc của video sau khoảng trễ ngắn `350ms`
     * (để nếu câu tiếp theo phát nối tiếp ngay sau đó thì âm lượng nền không bị nhấp nhô).
     */
    _scheduleRestoreOriginalVideoVolume() {
      if (this._unduckTimer) {
        clearTimeout(this._unduckTimer);
      }
      this._unduckTimer = setTimeout(() => {
        this._unduckTimer = null;
        if (!this.isSpeaking) {
          this._restoreOriginalVideoVolumeImmediate();
        }
      }, 350);
    }

    /**
     * Khôi phục ngay lập tức 100% âm lượng gốc của người dùng trên thẻ `<video>`.
     */
    _restoreOriginalVideoVolumeImmediate() {
      if (this._unduckTimer) {
        clearTimeout(this._unduckTimer);
        this._unduckTimer = null;
      }

      if (!this._isDucked || !this.videoEl) {
        this._isDucked = false;
        return;
      }

      try {
        const restoreVol = Math.min(1, Math.max(0, this._userOriginalVolume));
        this._ignoringVolumeEvent = true;
        this.videoEl.volume = restoreVol;
        this._ignoringVolumeEvent = false;
      } catch (_e) {
        this._ignoringVolumeEvent = false;
      }

      this._isDucked = false;
    }

    /**
     * Theo dõi nếu người dùng chủ động kéo thanh âm lượng của YouTube trong lúc đang xem.
     */
    _onVideoVolumeChange() {
      if (this._ignoringVolumeEvent || !this.videoEl) {
        return;
      }
      const currentVol = this.videoEl.volume;
      if (typeof currentVol !== 'number' || Number.isNaN(currentVol)) {
        return;
      }

      const duckTarget =
        typeof this.settings.originalVideoVolume === 'number'
          ? this.settings.originalVideoVolume
          : 0.22;

      // Nếu không ở trạng thái ducked, hoặc người dùng kéo âm lượng cao hơn mức ducking
      if (!this._isDucked || Math.abs(currentVol - duckTarget) > 0.04) {
        this._userOriginalVolume = currentVol;
      }
    }

    /**
     * Khi người dùng bấm Pause trên video YouTube -> Tạm dừng ngay tiếng thuyết minh và khôi phục âm lượng.
     */
    _onVideoPause() {
      if (this._currentAudio && !this._currentAudio.paused) {
        try {
          this._currentAudio.pause();
        } catch (_e) {}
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
      this._restoreOriginalVideoVolumeImmediate();
    }

    /**
     * Khi người dùng bấm Play lại video YouTube -> Tiếp tục phát file audio nếu đang tạm dừng giữa câu.
     */
    _onVideoPlay() {
      if (
        this.settings.enabled &&
        this.settings.voiceoverEnabled &&
        this._currentAudio &&
        this._currentAudio.paused &&
        this._currentAudio.currentTime > 0 &&
        !this._currentAudio.ended
      ) {
        this.isSpeaking = true;
        this._applyAudioDucking();
        this._currentAudio.play().catch(() => {
          this.isSpeaking = false;
          this._scheduleRestoreOriginalVideoVolume();
        });
      }
    }

    /**
     * Khi người dùng đổi tốc độ phát của YouTube (`1.25x`, `1.5x`...) -> Đồng bộ tốc độ audio đang đọc.
     */
    _onVideoRateChange() {
      if (this._currentAudio && this.videoEl) {
        const vidRate = this.videoEl.playbackRate || 1.0;
        const baseSpeed = this.settings.voiceSpeed || 1.05;
        this._currentAudio.playbackRate = Math.min(1.65, Math.max(0.75, baseSpeed * vidRate));
      }
    }

    /**
     * Yêu cầu Background Service Worker tổng hợp âm thanh tiếng Việt (`audioDataUrl`) hoặc lấy từ Prefetch Cache.
     * @param {Object} segment - `MergedSubtitleSegment`
     * @param {string} sessionId
     * @returns {Promise<string|null>} Chuỗi `data:audio/mpeg;base64,...` hoặc `null` nếu thất bại
     */
    async _fetchOrGetCachedAudioDataUrl(segment, sessionId) {
      if (!segment || !segment.translatedText) {
        return null;
      }
      const textVi = String(segment.translatedText).trim();
      if (!textVi) {
        return null;
      }

      const cacheKey = this._buildAudioCacheKey(segment.segmentId, textVi);
      if (this._audioCache.has(cacheKey)) {
        return this._audioCache.get(cacheKey);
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
            // Giới hạn kích thước Map cache trong RAM
            if (this._audioCache.size >= this._maxAudioCacheEntries) {
              const oldestKey = this._audioCache.keys().next().value;
              if (oldestKey !== undefined) {
                this._audioCache.delete(oldestKey);
              }
            }
            this._audioCache.set(cacheKey, response.data.audioDataUrl);
            return response.data.audioDataUrl;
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
     * Prefetch đón đầu âm thanh của 2-3 câu phụ đề sắp tới vào RAM để đạt độ trễ phát `0ms`.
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

      const maxPrefetch = Math.min(5, upcomingSegments.length);
      for (let i = 0; i < maxPrefetch; i++) {
        const seg = upcomingSegments[i];
        if (
          seg &&
          seg.segmentId !== this._lastSpokenSegmentId &&
          typeof seg.translatedText === 'string' &&
          seg.translatedText.trim().length > 0
        ) {
          this._fetchOrGetCachedAudioDataUrl(seg, sessionId).catch(() => {});
        }
      }
    }

    /**
     * Đọc thuyết minh tiếng Việt cho câu phụ đề đang hiển thị trên màn hình (`activeSegment`).
     * Đảm bảo không bao giờ đọc lặp lại cùng một `segmentId` khi hàm đồng bộ gọi mỗi `75ms`.
     *
     * @param {Object|null} segment - `MergedSubtitleSegment`
     * @param {string} [sessionId]
     * @returns {Promise<boolean>} `true` nếu bắt đầu phát thành công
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

      // Nếu video đang Pause thì chưa đọc
      if (this.videoEl && (this.videoEl.paused || this.videoEl.ended)) {
        return false;
      }

      // Không đọc lặp lại câu đã/đang đọc
      if (this._lastSpokenSegmentId === segment.segmentId) {
        return false;
      }

      // Smart Tail-Finish (<= 700ms): Nếu câu trước chỉ còn <= 700ms là đọc hết chữ cuối,
      // cho phép đọc nốt trọn chữ cuối rồi mới phát ngay câu mới (kèm tăng nhẹ tốc độ bắt kịp nhịp video)
      if (
        this.settings.smartTailFinish !== false &&
        this._currentAudio &&
        !this._currentAudio.paused &&
        !this._currentAudio.ended &&
        Number.isFinite(this._currentAudio.duration) &&
        this._currentAudio.duration > 0
      ) {
        const currentRate = this._currentAudio.playbackRate || 1.0;
        const audioRemainingMs =
          ((this._currentAudio.duration - this._currentAudio.currentTime) / currentRate) * 1000;

        if (audioRemainingMs > 40 && audioRemainingMs <= 700) {
          this._clearPendingTail();
          this._pendingTailRequest = { segment, sessionId, nextSegmentStartMs, catchUpBoost: 0.1 };
          const activeAudio = this._currentAudio;

          const flushTail = () => {
            const pending = this._pendingTailRequest;
            this._clearPendingTail();
            if (pending && pending.segment) {
              this._executeSpeakSegmentNow(
                pending.segment,
                pending.sessionId,
                pending.catchUpBoost,
                pending.nextSegmentStartMs
              );
            }
          };

          activeAudio.addEventListener('ended', flushTail, { once: true });
          this._tailFinishTimer = setTimeout(
            flushTail,
            Math.min(750, Math.ceil(audioRemainingMs) + 45)
          );
          return true;
        }
      }

      this._clearPendingTail();
      return this._executeSpeakSegmentNow(segment, sessionId, 0, nextSegmentStartMs);
    }

    /**
     * Hủy hàng đợi Smart Tail-Finish đang chờ.
     */
    _clearPendingTail() {
      this._pendingTailRequest = null;
      if (this._tailFinishTimer) {
        clearTimeout(this._tailFinishTimer);
        this._tailFinishTimer = null;
      }
    }

    /**
     * Thực thi phát âm thanh thuyết minh ngay lập tức cho một segment.
     * Quan trọng: Tải sẵn audio mới TRƯỚC khi dừng audio cũ để đạt chuyển câu liền mạch 0ms (không bị hụt hơi/cà giật).
     *
     * @param {Object} segment
     * @param {string} [sessionId]
     * @param {number} [catchUpBoost=0]
     * @param {number} [nextSegmentStartMs]
     * @returns {Promise<boolean>}
     */
    async _executeSpeakSegmentNow(segment, sessionId, catchUpBoost, nextSegmentStartMs) {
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

      if (this._lastSpokenSegmentId === segment.segmentId) {
        return false;
      }

      this._lastSpokenSegmentId = segment.segmentId;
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

      // Tính khung thời gian khả dụng thực tế (tận dụng cả khoảng nghỉ tự nhiên trước khi câu sau bắt đầu!)
      let availableSlotMs = Number(segment.durationMs) || 3000;
      const effectiveEndMs =
        typeof nextSegmentStartMs === 'number' && nextSegmentStartMs > (segment.endMs || 0)
          ? Math.min(nextSegmentStartMs, (segment.endMs || 0) + 2200)
          : segment.endMs;

      if (
        this.videoEl &&
        !Number.isNaN(this.videoEl.currentTime) &&
        typeof effectiveEndMs === 'number'
      ) {
        const nowMs = Math.round(this.videoEl.currentTime * 1000);
        if (effectiveEndMs > nowMs) {
          availableSlotMs = effectiveEndMs - nowMs;
        }
      }

      const baseRate = computeDynamicSpeechRate(
        speechText || textVi,
        availableSlotMs,
        this.settings.voiceSpeed,
        videoRate,
        this.settings.autoFitVoiceSpeed
      );
      const fallbackRate = Math.min(1.85, Math.round((baseRate + (catchUpBoost || 0)) * 100) / 100);

      // Chế độ WEB_SPEECH tường minh (luôn ưu tiên MP3 HTMLAudioElement cho AUTO_BEST_FREE / GOOGLE_TTS vì đo được chính xác audio.duration và không bị giật trên Chrome)
      if (this.settings.ttsProvider === TTS_PROVIDERS.WEB_SPEECH) {
        this._stopCurrentPlaybackOnly();
        return this._playWithWebSpeech(speechText || textVi, fallbackRate, playbackToken);
      }

      // Tải (hoặc lấy từ Prefetch Cache 0ms) audioDataUrl TRƯỚC khi ngắt câu cũ -> ZERO dead air!
      const audioDataUrl = await this._fetchOrGetCachedAudioDataUrl(
        segment,
        sessionId
      );

      // Kiểm tra xem trong lúc chờ tải audio người dùng có tua hoặc chuyển sang câu mới chưa
      if (
        playbackToken !== this._activePlaybackToken ||
        !this.settings.enabled ||
        !this.settings.voiceoverEnabled ||
        (this.videoEl && this.videoEl.paused)
      ) {
        return false;
      }

      if (audioDataUrl) {
        const playedOk = await this._playWithHtmlAudio(
          audioDataUrl,
          fallbackRate,
          playbackToken,
          availableSlotMs,
          videoRate,
          catchUpBoost || 0
        );
        if (playedOk) {
          return true;
        }
      }

      // Fallback tức thì sang Web Speech API nếu Background TTS lỗi hoặc bị chặn autoplay
      if (playbackToken === this._activePlaybackToken) {
        this._stopCurrentPlaybackOnly();
        return this._playWithWebSpeech(speechText || textVi, fallbackRate, playbackToken);
      }

      return false;
    }

    /**
     * Phát âm thanh thuyết minh qua `HTMLAudioElement` (`new Audio(audioDataUrl)`)
     * với kỹ thuật **Exact MP3 Duration Time-Fitting**: chờ `loadedmetadata` (~2ms cho Data URL)
     * để đo đúng `audio.duration` và co giãn tốc độ khớp 100% khung thời gian trước khi phát.
     */
    async _playWithHtmlAudio(
      audioDataUrl,
      fallbackRate,
      playbackToken,
      availableSlotMs,
      videoRate,
      catchUpBoost
    ) {
      if (typeof Audio === 'undefined') {
        return false;
      }

      try {
        const audio = new Audio(audioDataUrl);
        audio.preload = 'auto';

        // Chờ đọc metadata MP3 (~1-3ms với Data URL) để biết chính xác tuyệt đối audio.duration
        if (!Number.isFinite(audio.duration) || audio.duration <= 0) {
          await new Promise((resolve) => {
            const done = () => resolve();
            const timer = setTimeout(done, 180);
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

        const exactRate =
          Number.isFinite(audio.duration) && audio.duration > 0
            ? computeExactAudioPlaybackRate(
                audio.duration * 1000,
                availableSlotMs,
                this.settings.voiceSpeed,
                videoRate || 1.0,
                this.settings.autoFitVoiceSpeed,
                catchUpBoost || 0
              )
            : fallbackRate;

        const volume =
          typeof this.settings.voiceVolume === 'number'
            ? Math.min(1, Math.max(0, this.settings.voiceVolume))
            : 1.0;

        audio.volume = volume;
        audio.playbackRate = exactRate;
        if ('preservesPitch' in audio) {
          audio.preservesPitch = true;
        } else if ('webkitPreservesPitch' in audio) {
          audio.webkitPreservesPitch = true;
        }

        // Chỉ ngắt câu cũ ngay khoảnh khắc câu mới đã sẵn sàng phát 100% -> Không còn khoảng lặng cà giật!
        this._stopCurrentPlaybackOnly();
        this._currentAudio = audio;
        this.isSpeaking = true;
        this._applyAudioDucking();

        const onEndedOrError = () => {
          if (this._currentAudio === audio) {
            this._currentAudio = null;
          }
          if (playbackToken === this._activePlaybackToken) {
            this.isSpeaking = false;
            this._scheduleRestoreOriginalVideoVolume();
          }
        };

        audio.addEventListener('ended', onEndedOrError, { once: true });
        audio.addEventListener('error', onEndedOrError, { once: true });

        await audio.play();

        if (
          playbackToken !== this._activePlaybackToken ||
          !this.settings.enabled ||
          !this.settings.voiceoverEnabled ||
          (this.videoEl && (this.videoEl.paused || this.videoEl.ended))
        ) {
          try {
            audio.pause();
            audio.src = '';
          } catch (_e) {}
          if (this._currentAudio === audio) {
            this._currentAudio = null;
          }
          this.isSpeaking = false;
          this._restoreOriginalVideoVolumeImmediate();
          return false;
        }
        return true;
      } catch (_err) {
        if (playbackToken === this._activePlaybackToken) {
          this._currentAudio = null;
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
            this.isSpeaking = false;
            this._scheduleRestoreOriginalVideoVolume();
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
     * Chỉ dừng câu đang phát hiện tại để chuẩn bị phát câu mới liền kề (không reset ducking ngay lập tức).
     */
    _stopCurrentPlaybackOnly() {
      if (this._currentAudio) {
        try {
          this._currentAudio.pause();
          this._currentAudio.src = '';
        } catch (_e) {}
        this._currentAudio = null;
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
     * Dừng toàn bộ âm thanh thuyết minh đang phát và khôi phục âm lượng gốc của video.
     * Gọi khi người dùng tua video (`seeking`), tắt lồng tiếng hoặc chuyển sang video khác.
     */
    stopAll() {
      this._clearPendingTail();
      this._activePlaybackToken++;
      this._lastSpokenSegmentId = '';
      this.isSpeaking = false;
      this._stopCurrentPlaybackOnly();
      this._restoreOriginalVideoVolumeImmediate();
    }

    /**
     * Gọi khi người dùng tua video (`seeked`): Dừng câu cũ và cho phép đọc ngay câu tại vị trí mới.
     */
    onVideoSeeked() {
      this.stopAll();
    }

    /**
     * Giải phóng tài nguyên hoàn toàn.
     */
    destroy() {
      this.detachVideo();
      this.clearAudioCache();
    }
  }

  // Gắn các hàm tĩnh tiện ích để dễ truy cập và kiểm thử
  VoiceoverEngine.estimateVietnameseSpeechDurationMs =
    estimateVietnameseSpeechDurationMs;
  VoiceoverEngine.computeDynamicSpeechRate = computeDynamicSpeechRate;
  VoiceoverEngine.computeExactAudioPlaybackRate = computeExactAudioPlaybackRate;
  VoiceoverEngine.selectBestVietnameseWebVoice = selectBestVietnameseWebVoice;
  VoiceoverEngine.hasNaturalVietnameseWebVoice = hasNaturalVietnameseWebVoice;
  VoiceoverEngine.normalizeVietnameseTechSpeech = normalizeVietnameseTechSpeech;

  root.VinaSubContent = root.VinaSubContent || {};
  root.VinaSubContent.VoiceoverEngine = VoiceoverEngine;
  root.VinaSubContent.estimateVietnameseSpeechDurationMs =
    estimateVietnameseSpeechDurationMs;
  root.VinaSubContent.computeDynamicSpeechRate = computeDynamicSpeechRate;
  root.VinaSubContent.computeExactAudioPlaybackRate = computeExactAudioPlaybackRate;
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
      selectBestVietnameseWebVoice,
      hasNaturalVietnameseWebVoice,
      normalizeVietnameseTechSpeech
    };
  }
})(typeof globalThis !== 'undefined' ? globalThis : typeof self !== 'undefined' ? self : this);
