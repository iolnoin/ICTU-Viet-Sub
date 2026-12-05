/**
 * @fileoverview VinaSub Content Script Orchestrator, Lookahead Translation Scheduler & Voiceover Sync
 *
 * Điều phối toàn bộ vòng đời phụ đề và lồng tiếng Việt (thuyết minh tự động) trên trang YouTube:
 * 1. Khởi tạo Main World Bridge, SpaWatcher, CaptionFetcher, SentenceMerger, VoiceoverEngine, SubtitleOverlay.
 * 2. Điều phối Lookahead Translation Scheduler & Voiceover Prefetch:
 *    - Theo dõi `video.currentTime` (`timeupdate`, `seeking`, `seeked`, `play` + fast 75ms sync timer).
 *    - Ưu tiên gửi lô nhỏ đầu tiên (`INITIAL_FAST_BATCH_SIZE: 5`, `priority: 'HIGH'`) ngay tại vị trí `currentTime`
 *      để có phụ đề và thuyết minh tiếng Việt tức thì (`< 1s`).
 *    - Tiếp tục prefetch các lô tiếp theo (`BATCH_SIZE: 12`) trong cửa sổ `HIGH_PRIORITY_WINDOW_MS (30s)`
 *      và `LOOKAHEAD_WINDOW_MS (90s)`.
 *    - Khi có `activeSegment` đã dịch xong tiếng Việt và `settings.voiceoverEnabled === true`,
 *      tự động phát thuyết minh qua `VoiceoverEngine.speakSegment()` và prefetch trước âm thanh của 2-3 câu kế tiếp.
 *    - Khi người dùng tua video (`seeking` / `seeked`), lập tức ngắt câu thuyết minh cũ (`voiceover.onVideoSeeked()`),
 *      tính lại vị trí `currentTime`, phục hồi các câu `FAILED` và đẩy ngay batch ưu tiên cao.
 * 3. Lắng nghe `chrome.runtime.onMessage` cho các sự kiện từ Popup/Background:
 *    - `MESSAGE_TYPES.SETTINGS_CHANGED_BROADCAST`
 *    - `MESSAGE_TYPES.GET_ACTIVE_VIDEO_STATE`
 *    - `MESSAGE_TYPES.FORCE_RELOAD_SUBTITLES`
 *    - `MESSAGE_TYPES.TOGGLE_DISPLAY_MODE`
 *    - `MESSAGE_TYPES.TOGGLE_VOICEOVER`
 *    - `MESSAGE_TYPES.TRANSLATE_BATCH_PROGRESS`
 */

(function (root) {
  'use strict';

  const Contracts =
    (root && root.VinaSubContracts) ||
    (typeof require === 'function' ? require('../shared/contracts.js') : null);

  const ContentModules = (root && root.VinaSubContent) || {};

  const SpaWatcher =
    ContentModules.SpaWatcher ||
    (typeof require === 'function' ? require('./spa-watcher.js').SpaWatcher : null);

  const CaptionFetcher =
    ContentModules.CaptionFetcher ||
    (typeof require === 'function' ? require('./caption-fetcher.js').CaptionFetcher : null);

  const SentenceMerger =
    ContentModules.SentenceMerger ||
    (typeof require === 'function' ? require('./sentence-merger.js').SentenceMerger : null);

  const VoiceoverEngine =
    ContentModules.VoiceoverEngine ||
    (typeof require === 'function'
      ? require('./voiceover-engine.js').VoiceoverEngine
      : null);

  const SubtitleOverlay =
    ContentModules.SubtitleOverlay ||
    (typeof require === 'function' ? require('./subtitle-overlay.js').SubtitleOverlay : null);

  const getNextDisplayModeState =
    ContentModules.getNextDisplayModeState ||
    (typeof require === 'function'
      ? require('./subtitle-overlay.js').getNextDisplayModeState
      : null);

  if (!Contracts) {
    return;
  }

  const {
    DISPLAY_MODES,
    SESSION_STATES,
    BATCH_PRIORITIES,
    MESSAGE_TYPES,
    ERROR_CODES,
    ERROR_MESSAGES_VI,
    DEFAULT_SETTINGS,
    BATCH_CONFIG,
    createSuccessResponse,
    validateSettings,
    getSettings,
    saveSettings,
    sendRuntimeMessage
  } = Contracts;

  /**
   * Xây dựng các lô dịch (Translation Batches) cần gửi dựa trên vị trí thời gian hiện tại `currentTimeMs`.
   *
   * @param {Array<Object>} segments - Danh sách `MergedSubtitleSegment[]`
   * @param {number} currentTimeMs - Thời điểm phát hiện tại (mili-giây)
   * @param {Object} [config] - Cấu hình `BATCH_CONFIG`
   * @returns {Array<{ priority: string, items: Array<Object>, previousContext: Array<Object>, nextContext: Array<Object>, startIndex: number, endIndex: number }>}
   */
  function planLookaheadBatches(segments, currentTimeMs, config) {
    if (!Array.isArray(segments) || segments.length === 0) {
      return [];
    }

    const cfg = Object.assign({}, BATCH_CONFIG, config || {});
    const fastBatchSize = Number(cfg.INITIAL_FAST_BATCH_SIZE) || 5;
    const standardBatchSize = Number(cfg.BATCH_SIZE) || 12;
    const contextSize = Number(cfg.CONTEXT_WINDOW_SIZE) || 3;
    const highWindowMs = Number(cfg.HIGH_PRIORITY_WINDOW_MS) || 30000;
    const lookaheadWindowMs = Number(cfg.LOOKAHEAD_WINDOW_MS) || 90000;

    const startIdx = SentenceMerger.findNearestUpcomingSegmentIndex(
      segments,
      currentTimeMs
    );
    if (startIdx === -1) {
      return [];
    }

    let needsFastInitialBatch = false;
    const immediateCheckEnd = Math.min(segments.length, startIdx + fastBatchSize);
    for (let i = startIdx; i < immediateCheckEnd; i++) {
      if (segments[i].translationStatus === 'PENDING') {
        needsFastInitialBatch = true;
        break;
      }
    }

    const plannedBatches = [];
    const maxTimeMs = currentTimeMs + lookaheadWindowMs;
    const highPriorityLimitMs = currentTimeMs + highWindowMs;

    let cursor = startIdx;
    let isFirstPendingBatch = needsFastInitialBatch;

    while (cursor < segments.length) {
      const seg = segments[cursor];
      if (seg.startMs > maxTimeMs && plannedBatches.length > 0) {
        break;
      }

      if (seg.translationStatus !== 'PENDING') {
        cursor++;
        continue;
      }

      const targetSize = isFirstPendingBatch ? fastBatchSize : standardBatchSize;
      const batchSegments = [];
      let batchStartIndex = cursor;
      let batchEndIndex = cursor;

      while (cursor < segments.length && batchSegments.length < targetSize) {
        const candidate = segments[cursor];
        if (
          candidate.startMs > maxTimeMs &&
          batchSegments.length > 0 &&
          !isFirstPendingBatch
        ) {
          break;
        }
        if (candidate.translationStatus === 'PENDING') {
          batchSegments.push(candidate);
          batchEndIndex = cursor;
        } else if (batchSegments.length > 0) {
          break;
        }
        cursor++;
      }

      if (batchSegments.length === 0) {
        break;
      }

      const firstSegInBatch = batchSegments[0];
      const priority =
        isFirstPendingBatch || firstSegInBatch.startMs <= highPriorityLimitMs
          ? BATCH_PRIORITIES.HIGH
          : BATCH_PRIORITIES.NORMAL;

      isFirstPendingBatch = false;

      const prevStart = Math.max(0, batchStartIndex - contextSize);
      const previousContext = [];
      for (let p = prevStart; p < batchStartIndex; p++) {
        const pSeg = segments[p];
        const ctxItem = {
          index: pSeg.index,
          originalText: pSeg.originalText
        };
        if (pSeg.translatedText) {
          ctxItem.translatedText = pSeg.translatedText;
        }
        previousContext.push(ctxItem);
      }

      const nextEnd = Math.min(segments.length, batchEndIndex + 1 + contextSize);
      const nextContext = [];
      for (let n = batchEndIndex + 1; n < nextEnd; n++) {
        const nSeg = segments[n];
        nextContext.push({
          index: nSeg.index,
          originalText: nSeg.originalText
        });
      }

      plannedBatches.push({
        priority,
        startIndex: batchStartIndex,
        endIndex: batchEndIndex,
        items: batchSegments.map((s) => ({
          segmentId: s.segmentId,
          index: s.index,
          originalText: s.originalText
        })),
        previousContext,
        nextContext
      });
    }

    return plannedBatches;
  }

  /**
   * Phục hồi các câu đang ở trạng thái `FAILED` trong cửa sổ ưu tiên cao (`HIGH_PRIORITY_WINDOW_MS`)
   * khi người dùng vừa tua video tới đó (cho phép thử lại tối đa 2 lần).
   * @param {Array<Object>} segments
   * @param {number} currentTimeMs
   * @param {number} [windowMs=30000]
   * @returns {number}
   */
  function recoverFailedSegmentsInWindow(segments, currentTimeMs, windowMs) {
    if (!Array.isArray(segments) || segments.length === 0) {
      return 0;
    }
    const highWindow = typeof windowMs === 'number' && windowMs > 0 ? windowMs : 30000;
    const startIdx = SentenceMerger.findNearestUpcomingSegmentIndex(
      segments,
      currentTimeMs
    );
    if (startIdx === -1) {
      return 0;
    }

    const limitMs = currentTimeMs + highWindow;
    let recoveredCount = 0;

    for (let i = startIdx; i < segments.length; i++) {
      const seg = segments[i];
      if (seg.startMs > limitMs) {
        break;
      }
      if (seg.translationStatus === 'FAILED') {
        const retries = Number(seg.retryCount) || 0;
        if (retries < 2) {
          seg.translationStatus = 'PENDING';
          seg.retryCount = retries + 1;
          recoveredCount++;
        }
      }
    }

    return recoveredCount;
  }

  /**
   * Bộ điều phối chính của VinaSub Content Script trên trang YouTube.
   */
  class VinaSubContentOrchestrator {
    constructor() {
      this.settings = Object.assign({}, DEFAULT_SETTINGS);

      this.videoId = '';
      this.sessionId = '';
      this.state = SESSION_STATES.IDLE;
      this.videoContext = {
        videoId: '',
        title: '',
        channelName: '',
        sourceLanguageCode: 'en',
        sourceLanguageName: 'English',
        isAutoGenerated: false,
        descriptionSnippet: ''
      };

      this.rawCues = [];
      this.segments = [];
      this.segmentById = new Map();
      this.translatedSegmentsCount = 0;
      this.activeProvider = this.settings.provider;
      this.usingFallback = false;
      this.errorCode = ERROR_CODES.NONE;
      this.errorMessageVi = '';

      this.videoEl = null;
      this.lastRenderedSegmentId = '';
      this._lastVoiceoverTriggeredSegmentId = '';
      this._batchCounter = 0;
      this._inFlightBatchesCount = 0;
      this._maxConcurrentBatches = 2;
      this._schedulerTimer = null;
      this._syncIntervalId = null;

      this.merger = new SentenceMerger();

      this.voiceover = VoiceoverEngine
        ? new VoiceoverEngine({ settings: this.settings })
        : null;

      this.overlay = new SubtitleOverlay({
        settings: this.settings,
        onQuickToggleMode: (nextState) => this._handleQuickToggleFromPlayer(nextState),
        onQuickToggleVoiceover: (nextVoiceState) =>
          this._handleQuickToggleVoiceoverFromPlayer(nextVoiceState)
      });

      this.captionFetcher = new CaptionFetcher({
        onTimedtextIntercepted: (intercepted) =>
          this._handleTimedtextIntercepted(intercepted),
        onLiveDomCue: (liveCue) => this._handleLiveDomCue(liveCue)
      });

      this.spaWatcher = new SpaWatcher({
        onVideoChange: (info) => this._handleVideoChange(info),
        onVideoLeave: (info) => this._handleVideoLeave(info)
      });

      this._boundOnVideoTimeUpdate = this._onVideoTimeUpdate.bind(this);
      this._boundOnVideoSeeking = this._onVideoSeeking.bind(this);
      this._boundOnVideoSeeked = this._onVideoSeeked.bind(this);
      this._boundOnRuntimeMessage = this._onRuntimeMessage.bind(this);
    }

    /**
     * Khởi chạy bộ điều phối Content Script.
     */
    async init() {
      try {
        const storedSettings = await getSettings();
        this.settings = validateSettings(storedSettings, DEFAULT_SETTINGS);
        this.activeProvider = this.settings.provider;
        this.overlay.applySettings(this.settings);
        if (this.voiceover) {
          this.voiceover.applySettings(this.settings);
        }
      } catch (_e) {
        // Dùng cấu hình mặc định nếu có lỗi đọc storage
      }

      this.captionFetcher.injectMainWorldBridge();

      if (
        typeof chrome !== 'undefined' &&
        chrome &&
        chrome.runtime &&
        chrome.runtime.onMessage &&
        typeof chrome.runtime.onMessage.addListener === 'function'
      ) {
        chrome.runtime.onMessage.addListener(this._boundOnRuntimeMessage);
      }

      this.spaWatcher.start();
    }

    /**
     * Cập nhật và gửi báo cáo trạng thái video hiện tại (`VideoStateReportPayload`) về Background.
     * @param {string} [nextState]
     * @param {string} [errCode]
     * @param {string} [customErrVi]
     */
    _updateSessionState(nextState, errCode, customErrVi) {
      if (nextState) {
        this.state = nextState;
      }
      if (errCode !== undefined) {
        this.errorCode = errCode;
        this.errorMessageVi = customErrVi || ERROR_MESSAGES_VI[errCode] || '';
      }

      this.overlay.setSessionState(this.state);

      const report = this.buildVideoStateReport();
      sendRuntimeMessage(MESSAGE_TYPES.REPORT_VIDEO_STATE, report).catch(() => {});
    }

    /**
     * Đóng gói `VideoStateReportPayload` chuẩn theo `contracts.js`.
     * @returns {Object}
     */
    buildVideoStateReport() {
      return {
        videoId: this.videoId || '',
        sessionId: this.sessionId || '',
        state: this.state,
        videoTitle: this.videoContext.title || '',
        sourceLanguageCode: this.videoContext.sourceLanguageCode || '',
        sourceLanguageName: this.videoContext.sourceLanguageName || '',
        isAutoGenerated: Boolean(this.videoContext.isAutoGenerated),
        totalRawCues: this.rawCues.length,
        totalMergedSegments: this.segments.length,
        translatedSegmentsCount: this.translatedSegmentsCount,
        activeProvider: this.activeProvider || this.settings.provider,
        usingFallback: Boolean(this.usingFallback),
        errorCode: this.errorCode || ERROR_CODES.NONE,
        errorMessageVi: this.errorMessageVi || '',
        updatedAt: Date.now()
      };
    }

    /**
     * Đồng bộ trạng thái ẩn/hiện phụ đề gốc của YouTube dựa theo `settings.hideNativeYoutubeCaptions`
     * và trạng thái hoạt động của VinaSub.
     */
    _syncNativeCaptionVisibility() {
      const shouldHideNative =
        Boolean(this.settings.enabled) &&
        this.settings.displayMode !== DISPLAY_MODES.HIDDEN &&
        Boolean(this.settings.hideNativeYoutubeCaptions) &&
        this.segments.length > 0;

      this.captionFetcher.setNativeCaptionVisibility(!shouldHideNative);
    }

    /**
     * Xử lý khi người dùng chuyển sang một video mới trên YouTube SPA.
     * @param {{ videoId: string, sessionId: string, previousVideoId: string, previousSessionId: string }} info
     */
    async _handleVideoChange(info) {
      const { videoId, sessionId, previousSessionId } = info;

      if (previousSessionId) {
        sendRuntimeMessage(MESSAGE_TYPES.CANCEL_SESSION_REQUEST, {
          sessionId: previousSessionId,
          videoId: info.previousVideoId || '',
          reason: 'VIDEO_CHANGED'
        }).catch(() => {});
      }

      this._resetActiveVideoData();
      this.videoId = videoId;
      this.sessionId = sessionId;
      this.videoContext.videoId = videoId;

      this._attachToVideoElement();
      this.overlay.mount();
      this.overlay.clear();

      if (!this.settings.enabled) {
        this._updateSessionState(SESSION_STATES.IDLE, ERROR_CODES.NONE, '');
        this._syncNativeCaptionVisibility();
        return;
      }

      await this._loadAndProcessCaptions(videoId, sessionId);
    }

    /**
     * Xử lý khi người dùng rời khỏi trang xem video (`/watch` hoặc `/shorts`) về trang chủ YouTube.
     * @param {{ previousVideoId: string, previousSessionId: string }} info
     */
    _handleVideoLeave(info) {
      if (info && info.previousSessionId) {
        sendRuntimeMessage(MESSAGE_TYPES.CANCEL_SESSION_REQUEST, {
          sessionId: info.previousSessionId,
          videoId: info.previousVideoId || '',
          reason: 'VIDEO_CHANGED'
        }).catch(() => {});
      }

      this._resetActiveVideoData();
      this._detachFromVideoElement();
      this.captionFetcher.setNativeCaptionVisibility(true);
      this.overlay.clear();
      this._updateSessionState(SESSION_STATES.IDLE, ERROR_CODES.NONE, '');
    }

    /**
     * Xóa sạch dữ liệu phụ đề và dừng thuyết minh của phiên trước.
     */
    _resetActiveVideoData() {
      this.captionFetcher.stopDomCaptionFallback();
      if (this.voiceover) {
        this.voiceover.stopAll();
        this.voiceover.clearAudioCache();
      }
      if (this._schedulerTimer) {
        clearTimeout(this._schedulerTimer);
        this._schedulerTimer = null;
      }
      this.rawCues = [];
      this.segments = [];
      this.segmentById.clear();
      this.translatedSegmentsCount = 0;
      this.usingFallback = false;
      this.errorCode = ERROR_CODES.NONE;
      this.errorMessageVi = '';
      this.lastRenderedSegmentId = '';
      this._lastVoiceoverTriggeredSegmentId = '';
      this._inFlightBatchesCount = 0;
    }

    /**
     * Tìm thẻ `<video>` chính của YouTube, gắn các listener sự kiện, kết nối VoiceoverEngine
     * và khởi tạo timer đồng bộ nhanh 75ms (`< 80ms`).
     */
    _attachToVideoElement() {
      this._detachFromVideoElement();
      if (typeof document === 'undefined') {
        return;
      }

      const video =
        document.querySelector('#movie_player video.html5-main-video') ||
        document.querySelector('video.html5-main-video') ||
        document.querySelector('[data-purpose="video-player"] video') ||
        document.querySelector('.shaka-video-container video') ||
        document.querySelector('video');

      if (!video) {
        return;
      }

      this.videoEl = video;
      if (this.voiceover) {
        this.voiceover.attachVideo(video);
      }

      video.addEventListener('timeupdate', this._boundOnVideoTimeUpdate);
      video.addEventListener('seeking', this._boundOnVideoSeeking);
      video.addEventListener('seeked', this._boundOnVideoSeeked);
      video.addEventListener('play', this._boundOnVideoTimeUpdate);

      // Đồng bộ phụ đề và thuyết minh siêu mượt mỗi 75ms (< 80ms) khi video đang phát
      this._syncIntervalId = setInterval(() => {
        if (this.videoEl && !this.videoEl.paused && !this.videoEl.ended) {
          this._syncActiveSubtitleToOverlay();
        }
      }, 75);
    }

    /**
     * Gỡ listener khỏi thẻ `<video>`, ngắt VoiceoverEngine và dừng timer đồng bộ 75ms.
     */
    _detachFromVideoElement() {
      if (this._syncIntervalId) {
        clearInterval(this._syncIntervalId);
        this._syncIntervalId = null;
      }
      if (this.voiceover) {
        this.voiceover.detachVideo();
      }
      if (!this.videoEl) {
        return;
      }
      this.videoEl.removeEventListener('timeupdate', this._boundOnVideoTimeUpdate);
      this.videoEl.removeEventListener('seeking', this._boundOnVideoSeeking);
      this.videoEl.removeEventListener('seeked', this._boundOnVideoSeeked);
      this.videoEl.removeEventListener('play', this._boundOnVideoTimeUpdate);
      this.videoEl = null;
    }

    /**
     * Lấy thời gian phát hiện tại của video tính bằng mili-giây (`currentTimeMs`).
     * @returns {number}
     */
    getCurrentTimeMs() {
      if (!this.videoEl || Number.isNaN(this.videoEl.currentTime)) {
        this._attachToVideoElement();
      }
      if (this.videoEl && !Number.isNaN(this.videoEl.currentTime)) {
        return Math.max(0, Math.round(this.videoEl.currentTime * 1000));
      }
      return 0;
    }

    /**
     * Tải phụ đề gốc từ YouTube, gộp câu thông minh và kích hoạt Lookahead Translation Scheduler.
     * @param {string} targetVideoId
     * @param {string} targetSessionId
     */
    async _loadAndProcessCaptions(targetVideoId, targetSessionId) {
      this._updateSessionState(SESSION_STATES.DETECTING_CAPTIONS, ERROR_CODES.NONE, '');
      this.overlay.showToast('IctuSubEdu đang trích xuất phụ đề…', 'info', 2500);

      const fetchOutcome = await this.captionFetcher.fetchCaptionsForVideo(targetVideoId);

      if (this.sessionId !== targetSessionId || this.videoId !== targetVideoId) {
        return;
      }

      if (fetchOutcome.playerData) {
        const pd = fetchOutcome.playerData;
        this.videoContext.title = pd.title || this.videoContext.title || '';
        this.videoContext.channelName = pd.channelName || '';
        this.videoContext.descriptionSnippet = pd.descriptionSnippet || '';
      }

      if (fetchOutcome.track) {
        this.videoContext.sourceLanguageCode =
          fetchOutcome.track.languageCode || 'en';
        this.videoContext.sourceLanguageName =
          fetchOutcome.track.name || fetchOutcome.track.languageCode || 'English';
        this.videoContext.isAutoGenerated = Boolean(
          fetchOutcome.track.isAutoGenerated
        );
      }

      if (
        fetchOutcome.ok &&
        Array.isArray(fetchOutcome.cues) &&
        fetchOutcome.cues.length > 0
      ) {
        this._ingestRawCues(fetchOutcome.cues, targetSessionId);
        return;
      }

      if (fetchOutcome.useDomFallback) {
        this.overlay.showToast(
          'Đang bắt phụ đề trực tiếp từ trình phát YouTube…',
          'info',
          2800
        );
        this.captionFetcher.startDomCaptionFallback((liveCue) =>
          this._handleLiveDomCue(liveCue)
        );
        this._updateSessionState(SESSION_STATES.TRANSLATING, ERROR_CODES.NONE, '');
        return;
      }

      const errCode = fetchOutcome.errorCode || ERROR_CODES.NO_CAPTIONS_AVAILABLE;
      this._updateSessionState(SESSION_STATES.NO_CAPTIONS, errCode);
      this.overlay.showToast(ERROR_MESSAGES_VI[errCode], 'error', 4000);
    }

    /**
     * Nhận danh sách `RawCaptionCue[]`, chạy thuật toán `SentenceMerger` và khởi chạy bộ lập lịch dịch.
     * @param {Array<Object>} rawCues
     * @param {string} [expectedSessionId]
     */
    _ingestRawCues(rawCues, expectedSessionId) {
      if (expectedSessionId && this.sessionId !== expectedSessionId) {
        return;
      }

      this.captionFetcher.stopDomCaptionFallback();
      this._updateSessionState(SESSION_STATES.MERGING_SENTENCES, ERROR_CODES.NONE, '');

      this.rawCues = rawCues;
      this.segments = this.merger.merge(rawCues);
      this.segmentById.clear();

      for (let i = 0; i < this.segments.length; i++) {
        const seg = this.segments[i];
        this.segmentById.set(seg.segmentId, seg);
      }

      if (this.segments.length === 0) {
        this._updateSessionState(
          SESSION_STATES.NO_CAPTIONS,
          ERROR_CODES.EMPTY_SUBTITLE_TRACK
        );
        return;
      }

      this.overlay.mount();
      this._syncNativeCaptionVisibility();

      const srcLang = String(this.videoContext.sourceLanguageCode || '')
        .trim()
        .toLowerCase();
      if (srcLang === 'vi' || srcLang.startsWith('vi-')) {
        for (let i = 0; i < this.segments.length; i++) {
          this.segments[i].translatedText = this.segments[i].originalText;
          this.segments[i].translationStatus = 'TRANSLATED';
        }
        this.translatedSegmentsCount = this.segments.length;
        this._updateSessionState(SESSION_STATES.READY, ERROR_CODES.NONE, '');
        this._syncActiveSubtitleToOverlay();
        return;
      }

      this._updateSessionState(SESSION_STATES.TRANSLATING, ERROR_CODES.NONE, '');
      this._syncActiveSubtitleToOverlay();
      this._scheduleLookaheadTranslation();
    }

    /**
     * Xử lý khi `main-world-bridge.js` tự động bắt (intercept) được gói tin `/api/timedtext` của video đang xem.
     * @param {{ videoId: string, languageCode: string, isAutoGenerated: boolean, cues: Array<Object> }} intercepted
     */
    _handleTimedtextIntercepted(intercepted) {
      if (!intercepted || intercepted.videoId !== this.videoId) {
        return;
      }
      if (!Array.isArray(intercepted.cues) || intercepted.cues.length === 0) {
        return;
      }

      if (this.rawCues.length === 0 && this.settings.enabled) {
        this.videoContext.sourceLanguageCode =
          intercepted.languageCode || this.videoContext.sourceLanguageCode || 'en';
        this.videoContext.isAutoGenerated = Boolean(intercepted.isAutoGenerated);
        this._ingestRawCues(intercepted.cues, this.sessionId);
      }
    }

    /**
     * Xử lý một mảnh phụ đề bắt trực tiếp từ DOM (`.ytp-caption-window-container`) khi ở chế độ DOM Fallback.
     * @param {Object} liveCue
     */
    _handleLiveDomCue(liveCue) {
      if (!this.settings.enabled || !liveCue || !liveCue.text) {
        return;
      }

      const incomingText = String(liveCue.text).trim();
      if (!incomingText) {
        return;
      }

      const prev =
        this.segments.length > 0 ? this.segments[this.segments.length - 1] : null;

      if (prev && liveCue.startMs - prev.startMs < 4500) {
        const prevLower = prev.originalText.toLowerCase();
        const nextLower = incomingText.toLowerCase();
        const dedupedSuffix = SentenceMerger.deduplicateOverlappingText(
          prev.originalText,
          incomingText
        );

        if (prevLower.startsWith(nextLower)) {
          prev.endMs = Math.max(prev.endMs, liveCue.endMs);
          prev.durationMs = prev.endMs - prev.startMs;
          return;
        }

        if (nextLower.startsWith(prevLower)) {
          prev.originalText = incomingText;
          prev.endMs = Math.max(prev.endMs, liveCue.endMs);
          prev.durationMs = prev.endMs - prev.startMs;
          prev.translationStatus = 'PENDING';
          this.lastRenderedSegmentId = '';
          this.overlay.renderSegment(prev);
          this._scheduleLookaheadTranslationDebounced(200);
          return;
        }

        if (dedupedSuffix !== incomingText) {
          if (!dedupedSuffix) {
            return;
          }
          const combinedRollup = `${prev.originalText} ${dedupedSuffix}`
            .replace(/\s+/g, ' ')
            .trim();
          if (combinedRollup.length <= 140) {
            prev.originalText = combinedRollup;
            prev.endMs = Math.max(prev.endMs, liveCue.endMs);
            prev.durationMs = prev.endMs - prev.startMs;
            prev.translationStatus = 'PENDING';
            this.lastRenderedSegmentId = '';
            this.overlay.renderSegment(prev);
            this._scheduleLookaheadTranslationDebounced(200);
            return;
          }
          liveCue = Object.assign({}, liveCue, { text: dedupedSuffix });
        }
      }

      const index = this.segments.length;
      const seg = {
        segmentId: `seg_dom_${index}`,
        index,
        startMs: liveCue.startMs,
        endMs: liveCue.endMs,
        durationMs: liveCue.durationMs,
        originalText: liveCue.text.trim(),
        translatedText: '',
        translationStatus: 'PENDING',
        sourceCueIds: [liveCue.id]
      };

      if (index > 0) {
        const lastSeg = this.segments[index - 1];
        if (lastSeg.endMs > seg.startMs) {
          lastSeg.endMs = Math.max(lastSeg.startMs + 100, seg.startMs);
          lastSeg.durationMs = lastSeg.endMs - lastSeg.startMs;
        }
      }

      this.segments.push(seg);
      this.segmentById.set(seg.segmentId, seg);
      this._syncNativeCaptionVisibility();
      this.overlay.renderSegment(seg);
      this._scheduleLookaheadTranslation();
    }

    /**
     * Tìm tối đa `count` câu phụ đề kế tiếp đã được dịch xong tiếng Việt để `VoiceoverEngine` prefetch âm thanh.
     * @param {number} fromIndex
     * @param {number} [count=2]
     * @returns {Array<Object>}
     */
    _getUpcomingTranslatedSegments(fromIndex, count) {
      const limit = typeof count === 'number' && count > 0 ? count : 2;
      const result = [];
      const start = Math.max(0, fromIndex);

      for (let i = start; i < this.segments.length && result.length < limit; i++) {
        const seg = this.segments[i];
        if (seg && seg.translatedText && seg.translatedText.trim().length > 0) {
          result.push(seg);
        }
      }
      return result;
    }

    /**
     * Đồng bộ câu phụ đề khớp với `video.currentTime` lên `SubtitleOverlay`
     * và kích hoạt đọc thuyết minh tiếng Việt qua `VoiceoverEngine` (tách biệt với renderSignature
     * để không bao giờ kích hoạt lại hay làm gián đoạn câu đang đọc khi lô dịch khác trả về).
     */
    _syncActiveSubtitleToOverlay() {
      if (!this.settings.enabled || this.segments.length === 0) {
        this.overlay.clear();
        return;
      }

      const currentTimeMs = this.getCurrentTimeMs();
      const activeSegment = this.merger.findActiveSegment(
        this.segments,
        currentTimeMs
      );

      const activeId = activeSegment ? activeSegment.segmentId : '';
      const activeStatus = activeSegment ? activeSegment.translationStatus : '';
      const renderSignature = `${activeId}:${activeStatus}:${this.settings.displayMode}`;

      if (renderSignature !== this.lastRenderedSegmentId) {
        this.lastRenderedSegmentId = renderSignature;
        this.overlay.renderSegment(activeSegment);
      }

      // Đồng bộ Lồng tiếng Việt độc lập với render overlay:
      // Chỉ gọi speakSegment đúng 1 lần khi sang câu mới hoặc khi câu hiện tại lần đầu có bản dịch
      // và chưa được phát/xếp hàng trong VoiceoverEngine.
      if (
        this.voiceover &&
        this.settings.voiceoverEnabled &&
        activeSegment &&
        activeSegment.translatedText &&
        activeSegment.segmentId !== this._lastVoiceoverTriggeredSegmentId &&
        !(this.videoEl && (this.videoEl.paused || this.videoEl.ended))
      ) {
        const alreadyActiveOrQueued =
          typeof this.voiceover.isSegmentActiveOrQueued === 'function' &&
          this.voiceover.isSegmentActiveOrQueued(activeSegment.segmentId);

        this._lastVoiceoverTriggeredSegmentId = activeSegment.segmentId;

        if (!alreadyActiveOrQueued) {
          const nextSeg = this.segments[activeSegment.index + 1];
          const nextStartMs = nextSeg ? nextSeg.startMs : undefined;
          this.voiceover.speakSegment(activeSegment, this.sessionId, nextStartMs);
        }

        const upcomingForAudio = this._getUpcomingTranslatedSegments(
          activeSegment.index + 1,
          6
        );
        if (upcomingForAudio.length > 0) {
          this.voiceover.prefetchUpcomingSegments(upcomingForAudio, this.sessionId);
        }
      }
    }

    /**
     * Sự kiện `timeupdate` trên thẻ `<video>`.
     */
    _onVideoTimeUpdate() {
      this._syncActiveSubtitleToOverlay();
      this._scheduleLookaheadTranslationDebounced(250);
    }

    /**
     * Sự kiện khi người dùng đang kéo thanh tua (`seeking`):
     * Dừng ngay tiếng thuyết minh câu cũ và khớp phụ đề tức thì `< 1ms`.
     */
    _onVideoSeeking() {
      this._lastVoiceoverTriggeredSegmentId = '';
      if (this.voiceover) {
        this.voiceover.onVideoSeeked();
      }
      this._syncActiveSubtitleToOverlay();
    }

    /**
     * Sự kiện khi người dùng thả thanh tua (`seeked`):
     * 1. Reset trạng thái câu đã đọc của VoiceoverEngine để đọc ngay câu tại vị trí mới.
     * 2. Phục hồi các câu `FAILED` trong cửa sổ 30s tại vị trí vừa tua tới.
     * 3. Đẩy ngay lập tức lô ưu tiên cao (`priority: 'HIGH'`) tại điểm tua mới.
     */
    _onVideoSeeked() {
      this._lastVoiceoverTriggeredSegmentId = '';
      if (this.voiceover) {
        this.voiceover.onVideoSeeked();
      }
      const currentTimeMs = this.getCurrentTimeMs();
      recoverFailedSegmentsInWindow(
        this.segments,
        currentTimeMs,
        BATCH_CONFIG.HIGH_PRIORITY_WINDOW_MS
      );
      this.lastRenderedSegmentId = '';
      this._syncActiveSubtitleToOverlay();
      this._scheduleLookaheadTranslation(true);
    }

    /**
     * Đặt lịch gọi `_scheduleLookaheadTranslation` có chống dội (debounce nhẹ).
     * @param {number} [delayMs=200]
     */
    _scheduleLookaheadTranslationDebounced(delayMs) {
      if (this._schedulerTimer) {
        return;
      }
      this._schedulerTimer = setTimeout(() => {
        this._schedulerTimer = null;
        this._scheduleLookaheadTranslation(false);
      }, typeof delayMs === 'number' ? delayMs : 200);
    }

    /**
     * Bộ lập lịch dịch đón đầu (Lookahead Translation Scheduler):
     * Nếu `voiceoverEnabled === true`, vẫn phải dịch câu tiếng Việt ngay cả khi `displayMode` là `ORIGINAL_ONLY` hoặc `HIDDEN`
     * để hệ thống có lời thoại tiếng Việt cho bộ đọc thuyết minh!
     * @param {boolean} [forceImmediateHighPriority=false]
     */
    _scheduleLookaheadTranslation(forceImmediateHighPriority) {
      const needsTranslationForDisplay =
        this.settings.displayMode !== DISPLAY_MODES.ORIGINAL_ONLY &&
        this.settings.displayMode !== DISPLAY_MODES.HIDDEN;
      const needsTranslationForVoiceover = Boolean(this.settings.voiceoverEnabled);

      if (
        !this.settings.enabled ||
        (!needsTranslationForDisplay && !needsTranslationForVoiceover) ||
        this.segments.length === 0 ||
        !this.sessionId
      ) {
        return;
      }

      const effectiveMaxConcurrent = forceImmediateHighPriority
        ? this._maxConcurrentBatches + 1
        : this._maxConcurrentBatches;

      if (this._inFlightBatchesCount >= effectiveMaxConcurrent) {
        return;
      }

      const currentTimeMs = this.getCurrentTimeMs();
      const planned = planLookaheadBatches(
        this.segments,
        currentTimeMs,
        BATCH_CONFIG
      );

      if (planned.length === 0) {
        if (
          this.translatedSegmentsCount > 0 &&
          this.state !== SESSION_STATES.READY
        ) {
          this._updateSessionState(SESSION_STATES.READY, ERROR_CODES.NONE, '');
        }
        return;
      }

      const availableSlots =
        effectiveMaxConcurrent - this._inFlightBatchesCount;
      const batchesToDispatch = planned.slice(0, Math.max(1, availableSlots));

      for (let i = 0; i < batchesToDispatch.length; i++) {
        this._dispatchTranslationBatch(batchesToDispatch[i]);
      }
    }

    /**
     * Gửi một lô câu phụ đề lên Background Service Worker qua `MESSAGE_TYPES.TRANSLATE_BATCH_REQUEST`.
     * @param {{ priority: string, items: Array<Object>, previousContext: Array<Object>, nextContext: Array<Object> }} batchPlan
     */
    async _dispatchTranslationBatch(batchPlan) {
      if (
        !batchPlan ||
        !Array.isArray(batchPlan.items) ||
        batchPlan.items.length === 0
      ) {
        return;
      }

      const activeSessionId = this.sessionId;
      const activeVideoId = this.videoId;
      const batchId = `batch_${activeVideoId}_${++this._batchCounter}_${Date.now()}`;

      for (let i = 0; i < batchPlan.items.length; i++) {
        const seg = this.segmentById.get(batchPlan.items[i].segmentId);
        if (seg && seg.translationStatus === 'PENDING') {
          seg.translationStatus = 'TRANSLATING';
        }
      }

      this._inFlightBatchesCount++;

      const requestPayload = {
        sessionId: activeSessionId,
        batchId,
        videoId: activeVideoId,
        priority: batchPlan.priority,
        videoContext: {
          videoId: activeVideoId,
          title: this.videoContext.title || '',
          channelName: this.videoContext.channelName || '',
          sourceLanguageCode: this.videoContext.sourceLanguageCode || 'en',
          isAutoGenerated: Boolean(this.videoContext.isAutoGenerated),
          descriptionSnippet: this.videoContext.descriptionSnippet || ''
        },
        items: batchPlan.items,
        previousContext: batchPlan.previousContext,
        nextContext: batchPlan.nextContext
      };

      try {
        const response = await sendRuntimeMessage(
          MESSAGE_TYPES.TRANSLATE_BATCH_REQUEST,
          requestPayload
        );

        this._inFlightBatchesCount = Math.max(
          0,
          this._inFlightBatchesCount - 1
        );

        if (this.sessionId !== activeSessionId) {
          return;
        }

        if (response && response.ok && response.data) {
          this._applyTranslatedBatchData(response.data);
        } else {
          const errCode =
            (response && response.errorCode) ||
            ERROR_CODES.TRANSLATION_PROVIDER_ERROR;

          for (let i = 0; i < batchPlan.items.length; i++) {
            const seg = this.segmentById.get(batchPlan.items[i].segmentId);
            if (seg && seg.translationStatus === 'TRANSLATING') {
              seg.translationStatus =
                errCode === ERROR_CODES.SESSION_CANCELLED
                  ? 'PENDING'
                  : 'FAILED';
            }
          }

          if (errCode !== ERROR_CODES.SESSION_CANCELLED) {
            this.errorCode = errCode;
            this.errorMessageVi =
              (response && response.errorMessage) ||
              ERROR_MESSAGES_VI[errCode] ||
              '';
          }
          this.lastRenderedSegmentId = '';
          this._syncActiveSubtitleToOverlay();
        }
      } catch (_err) {
        this._inFlightBatchesCount = Math.max(
          0,
          this._inFlightBatchesCount - 1
        );
        if (this.sessionId !== activeSessionId) {
          return;
        }
        for (let i = 0; i < batchPlan.items.length; i++) {
          const seg = this.segmentById.get(batchPlan.items[i].segmentId);
          if (seg && seg.translationStatus === 'TRANSLATING') {
            seg.translationStatus = 'FAILED';
          }
        }
        this.lastRenderedSegmentId = '';
        this._syncActiveSubtitleToOverlay();
      }

      this._scheduleLookaheadTranslation(false);
    }

    /**
     * Áp dụng dữ liệu bản dịch (`TranslateBatchResponsePayload`) vào danh sách `segments`,
     * cập nhật màn hình ngay lập tức và kích hoạt prefetch âm thanh lồng tiếng.
     * @param {Object} batchData - `TranslateBatchResponsePayload`
     */
    _applyTranslatedBatchData(batchData) {
      if (!batchData || typeof batchData !== 'object') {
        return;
      }

      if (batchData.sessionId && batchData.sessionId !== this.sessionId) {
        return;
      }

      if (batchData.providerUsed) {
        this.activeProvider = batchData.providerUsed;
      }

      if (batchData.fallbackUsed) {
        if (!this.usingFallback) {
          this.usingFallback = true;
          this.overlay.showToast(
            'Đã tự động chuyển sang Dịch Miễn Phí để không gián đoạn video.',
            'info',
            3200
          );
        }
      }

      const items = Array.isArray(batchData.items) ? batchData.items : [];
      let newlyTranslated = 0;
      const updatedSegmentIds = new Set();

      for (let i = 0; i < items.length; i++) {
        const item = items[i];
        if (!item) continue;

        let targetSeg = item.segmentId
          ? this.segmentById.get(item.segmentId)
          : null;
        if (
          !targetSeg &&
          typeof item.index === 'number' &&
          this.segments[item.index]
        ) {
          targetSeg = this.segments[item.index];
        }

        if (
          targetSeg &&
          typeof item.translatedText === 'string' &&
          item.translatedText.trim()
        ) {
          if (targetSeg.translationStatus !== 'TRANSLATED') {
            newlyTranslated++;
          }
          targetSeg.translatedText = item.translatedText.trim();
          targetSeg.translationStatus = 'TRANSLATED';
          updatedSegmentIds.add(targetSeg.segmentId);
        } else if (targetSeg && targetSeg.translationStatus === 'TRANSLATING') {
          targetSeg.translationStatus = 'FAILED';
          updatedSegmentIds.add(targetSeg.segmentId);
        }
      }

      if (newlyTranslated > 0) {
        let count = 0;
        for (let i = 0; i < this.segments.length; i++) {
          if (this.segments[i].translationStatus === 'TRANSLATED') {
            count++;
          }
        }
        this.translatedSegmentsCount = count;
      }

      if (
        this.translatedSegmentsCount > 0 &&
        this.state !== SESSION_STATES.READY
      ) {
        this._updateSessionState(SESSION_STATES.READY, ERROR_CODES.NONE, '');
      } else {
        const report = this.buildVideoStateReport();
        sendRuntimeMessage(MESSAGE_TYPES.REPORT_VIDEO_STATE, report).catch(
          () => {}
        );
      }

      // Chỉ làm mới overlay khi câu đang hiển thị thực sự thuộc lô vừa nhận —
      // tuyệt đối không reset bừa để tránh re-trigger hay gián đoạn câu đang phát thuyết minh!
      const nowMs = this.getCurrentTimeMs();
      const activeSegment = this.merger.findActiveSegment(this.segments, nowMs);
      if (activeSegment && updatedSegmentIds.has(activeSegment.segmentId)) {
        this.lastRenderedSegmentId = '';
        this._syncActiveSubtitleToOverlay();
      }

      // Prefetch đón đầu 6 câu đã dịch kế tiếp để tải & giải mã sẵn PCM silence boundaries trong RAM
      if (this.voiceover && this.settings.enabled && this.settings.voiceoverEnabled) {
        const nearestIdx = this.merger.findNearestUpcomingSegmentIndex(
          this.segments,
          nowMs
        );
        if (nearestIdx !== -1) {
          const upcoming = this._getUpcomingTranslatedSegments(nearestIdx, 6);
          if (upcoming.length > 0) {
            this.voiceover.prefetchUpcomingSegments(upcoming, this.sessionId);
          }
        }
      }
    }

    /**
     * Xử lý khi người dùng bấm nút "VinaSub" trên thanh điều khiển YouTube Player để đổi chế độ phụ đề nhanh.
     * @param {{ enabled: boolean, displayMode: string }} nextState
     */
    async _handleQuickToggleFromPlayer(nextState) {
      const updated = validateSettings(nextState, this.settings);
      const prevEnabled = this.settings.enabled;
      this.settings = updated;
      if (this.voiceover) {
        this.voiceover.applySettings(updated);
      }
      this._syncNativeCaptionVisibility();

      try {
        await saveSettings(nextState);
        sendRuntimeMessage(MESSAGE_TYPES.UPDATE_SETTINGS, nextState).catch(
          () => {}
        );
      } catch (_e) {
        // Bỏ qua lỗi lưu
      }

      if (
        !prevEnabled &&
        updated.enabled &&
        this.videoId &&
        this.segments.length === 0
      ) {
        this._loadAndProcessCaptions(this.videoId, this.sessionId);
      } else {
        if (!prevEnabled && updated.enabled) {
          this._lastVoiceoverTriggeredSegmentId = '';
        }
        this.lastRenderedSegmentId = '';
        this._syncActiveSubtitleToOverlay();
        this._scheduleLookaheadTranslation(false);
      }
    }

    /**
     * Xử lý khi người dùng bấm nút "🔊 Thuyết minh" trên thanh điều khiển YouTube Player để Bật/Tắt lồng tiếng Việt.
     * @param {{ enabled: boolean, voiceoverEnabled: boolean }} nextVoiceState
     */
    async _handleQuickToggleVoiceoverFromPlayer(nextVoiceState) {
      const updated = validateSettings(nextVoiceState, this.settings);
      const prevEnabled = this.settings.enabled;
      const prevVoiceoverEnabled = this.settings.voiceoverEnabled;
      this.settings = updated;

      this.overlay.applySettings(updated);
      if (this.voiceover) {
        this.voiceover.applySettings(updated);
      }
      this._syncNativeCaptionVisibility();

      try {
        await saveSettings(nextVoiceState);
        sendRuntimeMessage(MESSAGE_TYPES.UPDATE_SETTINGS, nextVoiceState).catch(
          () => {}
        );
      } catch (_e) {
        // Bỏ qua lỗi lưu
      }

      if (
        !prevEnabled &&
        updated.enabled &&
        this.videoId &&
        this.segments.length === 0
      ) {
        this._loadAndProcessCaptions(this.videoId, this.sessionId);
      } else {
        if (
          (!prevVoiceoverEnabled && updated.voiceoverEnabled) ||
          (!prevEnabled && updated.enabled)
        ) {
          this._lastVoiceoverTriggeredSegmentId = '';
        }
        this.lastRenderedSegmentId = '';
        this._syncActiveSubtitleToOverlay();
        this._scheduleLookaheadTranslation(false);
      }
    }

    /**
     * Áp dụng cấu hình mới khi nhận `SETTINGS_CHANGED_BROADCAST` từ Popup/Background.
     * @param {Partial<Object>} incomingSettings
     */
    _handleSettingsChangedBroadcast(incomingSettings) {
      const prevSettings = this.settings;
      const nextSettings = validateSettings(incomingSettings, prevSettings);
      this.settings = nextSettings;

      const translationParamsChanged =
        prevSettings.provider !== nextSettings.provider ||
        prevSettings.style !== nextSettings.style ||
        prevSettings.aiModel !== nextSettings.aiModel;

      this.overlay.applySettings(nextSettings);
      if (this.voiceover) {
        this.voiceover.applySettings(nextSettings);
      }
      this._syncNativeCaptionVisibility();

      if (!prevSettings.enabled && nextSettings.enabled && this.videoId) {
        if (this.segments.length === 0) {
          this._loadAndProcessCaptions(this.videoId, this.sessionId);
          return;
        }
      }

      if (
        translationParamsChanged &&
        this.segments.length > 0 &&
        nextSettings.enabled
      ) {
        this._retranslateAllSegments();
        return;
      }

      if (
        (!prevSettings.voiceoverEnabled && nextSettings.voiceoverEnabled) ||
        (!prevSettings.enabled && nextSettings.enabled)
      ) {
        this._lastVoiceoverTriggeredSegmentId = '';
      }

      this.lastRenderedSegmentId = '';
      this._syncActiveSubtitleToOverlay();
      this._scheduleLookaheadTranslation(false);
    }

    /**
     * Đặt lại trạng thái các câu về `PENDING` và dịch lại từ vị trí hiện tại.
     */
    _retranslateAllSegments() {
      if (this.sessionId) {
        sendRuntimeMessage(MESSAGE_TYPES.CANCEL_SESSION_REQUEST, {
          sessionId: this.sessionId,
          videoId: this.videoId,
          reason: 'SETTINGS_CHANGED'
        }).catch(() => {});
      }

      if (this.voiceover) {
        this.voiceover.stopAll();
        this.voiceover.clearAudioCache();
      }

      if (this.videoId) {
        this.sessionId = `${this.videoId}_${Date.now()}_reload`;
      }

      const srcLang = String(this.videoContext.sourceLanguageCode || '')
        .trim()
        .toLowerCase();
      if (srcLang === 'vi' || srcLang.startsWith('vi-')) {
        for (let i = 0; i < this.segments.length; i++) {
          this.segments[i].translatedText = this.segments[i].originalText;
          this.segments[i].translationStatus = 'TRANSLATED';
        }
        this.translatedSegmentsCount = this.segments.length;
        this._lastVoiceoverTriggeredSegmentId = '';
        this._updateSessionState(SESSION_STATES.READY, ERROR_CODES.NONE, '');
        this._syncActiveSubtitleToOverlay();
        return;
      }

      for (let i = 0; i < this.segments.length; i++) {
        this.segments[i].translatedText = '';
        this.segments[i].translationStatus = 'PENDING';
        this.segments[i].retryCount = 0;
      }

      this.translatedSegmentsCount = 0;
      this.usingFallback = false;
      this._inFlightBatchesCount = 0;
      this.lastRenderedSegmentId = '';
      this._lastVoiceoverTriggeredSegmentId = '';

      this._updateSessionState(SESSION_STATES.TRANSLATING, ERROR_CODES.NONE, '');
      this._syncActiveSubtitleToOverlay();
      this._scheduleLookaheadTranslation(true);
    }

    /**
     * Xử lý các thông điệp từ Popup / Background Service Worker gửi tới Content Script qua `chrome.runtime.onMessage`.
     * @param {any} message
     * @param {any} _sender
     * @param {(response: any) => void} sendResponse
     * @returns {boolean}
     */
    _onRuntimeMessage(message, _sender, sendResponse) {
      if (
        !message ||
        typeof message !== 'object' ||
        typeof message.type !== 'string'
      ) {
        return false;
      }

      const { type, payload } = message;

      switch (type) {
        case MESSAGE_TYPES.PING: {
          sendResponse(
            createSuccessResponse({
              alive: true,
              videoId: this.videoId,
              sessionId: this.sessionId
            })
          );
          return false;
        }

        case MESSAGE_TYPES.GET_ACTIVE_VIDEO_STATE: {
          sendResponse(createSuccessResponse(this.buildVideoStateReport()));
          return false;
        }

        case MESSAGE_TYPES.SETTINGS_CHANGED_BROADCAST: {
          const nextSettings =
            payload && payload.settings ? payload.settings : payload;
          this._handleSettingsChangedBroadcast(nextSettings || {});
          sendResponse(createSuccessResponse(this.settings));
          return false;
        }

        case MESSAGE_TYPES.FORCE_RELOAD_SUBTITLES: {
          if (this.videoId) {
            if (this.sessionId) {
              sendRuntimeMessage(MESSAGE_TYPES.CANCEL_SESSION_REQUEST, {
                sessionId: this.sessionId,
                videoId: this.videoId,
                reason: 'FORCE_RELOAD'
              }).catch(() => {});
            }
            this._resetActiveVideoData();
            this.sessionId = `${this.videoId}_${Date.now()}_force`;
            this._loadAndProcessCaptions(this.videoId, this.sessionId);
          }
          sendResponse(createSuccessResponse(this.buildVideoStateReport()));
          return false;
        }

        case MESSAGE_TYPES.TOGGLE_DISPLAY_MODE: {
          const requestedMode =
            payload && payload.displayMode
              ? payload.displayMode
              : getNextDisplayModeState
                ? getNextDisplayModeState(
                    this.settings.displayMode,
                    this.settings.enabled
                  ).displayMode
                : DISPLAY_MODES.BILINGUAL;

          this._handleQuickToggleFromPlayer({
            enabled: true,
            displayMode: requestedMode
          });
          sendResponse(
            createSuccessResponse({
              enabled: this.settings.enabled,
              displayMode: this.settings.displayMode
            })
          );
          return false;
        }

        case MESSAGE_TYPES.TOGGLE_VOICEOVER: {
          const nextVoiceoverEnabled =
            payload && typeof payload.voiceoverEnabled === 'boolean'
              ? payload.voiceoverEnabled
              : !this.settings.voiceoverEnabled;

          this._handleQuickToggleVoiceoverFromPlayer({
            enabled: true,
            voiceoverEnabled: nextVoiceoverEnabled
          });
          sendResponse(
            createSuccessResponse({
              enabled: this.settings.enabled,
              voiceoverEnabled: this.settings.voiceoverEnabled
            })
          );
          return false;
        }

        case MESSAGE_TYPES.TRANSLATE_BATCH_PROGRESS: {
          if (payload) {
            this._applyTranslatedBatchData(payload);
          }
          sendResponse(createSuccessResponse({ received: true }));
          return false;
        }

        default:
          return false;
      }
    }
  }

  root.VinaSubContent = root.VinaSubContent || {};
  root.VinaSubContent.VinaSubContentOrchestrator = VinaSubContentOrchestrator;
  root.VinaSubContent.planLookaheadBatches = planLookaheadBatches;
  root.VinaSubContent.recoverFailedSegmentsInWindow = recoverFailedSegmentsInWindow;

  const isBrowserYouTubeEnv =
    typeof window !== 'undefined' &&
    typeof document !== 'undefined' &&
    !(
      typeof process !== 'undefined' &&
      process.versions &&
      process.versions.node
    );

  if (isBrowserYouTubeEnv && !root.__VINASUB_CONTENT_ORCHESTRATOR__) {
    const orchestrator = new VinaSubContentOrchestrator();
    root.__VINASUB_CONTENT_ORCHESTRATOR__ = orchestrator;
    orchestrator.init();
  }

  if (typeof module !== 'undefined' && module && module.exports) {
    module.exports = {
      VinaSubContentOrchestrator,
      planLookaheadBatches,
      recoverFailedSegmentsInWindow
    };
  }
})(typeof globalThis !== 'undefined' ? globalThis : typeof self !== 'undefined' ? self : this);
