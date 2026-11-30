/**
 * @fileoverview VinaSub Main World Bridge (Injected into YouTube MAIN World)
 *
 * Chạy trực tiếp trong MAIN world của trang YouTube để:
 * 1. Trích xuất dữ liệu từ `#movie_player` (`getPlayerResponse`, `getVideoData`) hoặc `window.ytInitialPlayerResponse`.
 * 2. Tải trực tiếp file phụ đề timedtext với đầy đủ session credentials / PO Token của phiên YouTube.
 * 3. Tự động bắt (intercept) mọi phản hồi `/api/timedtext` từ `window.fetch` và `XMLHttpRequest`.
 * 4. Ẩn/hiện container phụ đề gốc của YouTube (`.ytp-caption-window-container`) bằng CSS mà không tắt nút CC.
 *
 * Giao tiếp hai chiều với ISOLATED world qua `window.postMessage` với kênh bảo mật `__VINASUB_BRIDGE_V1__`,
 * xác thực `bridgeToken` theo phiên và giới hạn `targetOrigin` an toàn.
 */

(function (root) {
  'use strict';

  // Đọc bridgeToken ngay từ thẻ <script data-bridge-token="..."> lúc nạp và xóa thuộc tính khỏi DOM
  let activeBridgeToken = null;
  if (typeof document !== 'undefined' && document.currentScript) {
    try {
      const tokenAttr = document.currentScript.getAttribute('data-bridge-token');
      if (tokenAttr) {
        activeBridgeToken = tokenAttr;
        document.currentScript.removeAttribute('data-bridge-token');
      }
    } catch (_e) {
      // Bỏ qua nếu môi trường không cho phép đọc currentScript
    }
  }
  if (!activeBridgeToken && root && root.__VINASUB_BRIDGE_TOKEN__) {
    activeBridgeToken = root.__VINASUB_BRIDGE_TOKEN__;
  }

  // Tránh khởi tạo trùng lặp nếu script được inject nhiều lần
  if (root.__VINASUB_MAIN_BRIDGE_INITIALIZED__) {
    return;
  }
  root.__VINASUB_MAIN_BRIDGE_INITIALIZED__ = true;

  const BRIDGE_EVENTS = Object.freeze({
    CHANNEL_PREFIX: '__VINASUB_BRIDGE_V1__',
    SOURCE_MAIN: 'VINASUB_MAIN_WORLD',
    SOURCE_ISOLATED: 'VINASUB_ISOLATED_CONTENT',

    BRIDGE_READY: 'VINASUB_BRIDGE_READY',
    PLAYER_DATA_EXTRACTED: 'VINASUB_PLAYER_DATA_EXTRACTED',
    TIMEDTEXT_INTERCEPTED: 'VINASUB_TIMEDTEXT_INTERCEPTED',
    SPA_NAVIGATION_DETECTED: 'VINASUB_SPA_NAVIGATION_DETECTED',
    CAPTION_TRACK_FETCH_RESULT: 'VINASUB_CAPTION_TRACK_FETCH_RESULT',
    BRIDGE_ERROR: 'VINASUB_BRIDGE_ERROR',

    REQUEST_PLAYER_DATA: 'VINASUB_REQUEST_PLAYER_DATA',
    FETCH_CAPTION_TRACK_IN_MAIN: 'VINASUB_FETCH_CAPTION_TRACK_IN_MAIN',
    SET_NATIVE_CAPTION_VISIBILITY: 'VINASUB_SET_NATIVE_CAPTION_VISIBILITY'
  });

  const NATIVE_HIDE_STYLE_ID = 'vinasub-hide-native-captions-style';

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
   * Gửi thông điệp từ MAIN world sang ISOLATED world.
   * @param {string} type
   * @param {any} [payload]
   * @param {string|null} [requestId]
   */
  function postToIsolated(type, payload, requestId) {
    if (typeof window === 'undefined' || typeof window.postMessage !== 'function') {
      return;
    }
    const msg = {
      channel: BRIDGE_EVENTS.CHANNEL_PREFIX,
      source: BRIDGE_EVENTS.SOURCE_MAIN,
      type: type,
      requestId: requestId || null,
      payload: payload !== undefined ? payload : null,
      timestamp: Date.now()
    };
    if (activeBridgeToken) {
      msg.bridgeToken = activeBridgeToken;
    }
    window.postMessage(msg, getSafeTargetOrigin());
  }

  /**
   * Kiểm tra gói tin hợp lệ từ ISOLATED world (bao gồm cả kiểm tra `bridgeToken` nếu đã thiết lập).
   * @param {any} data
   * @returns {boolean}
   */
  function isFromIsolated(data) {
    if (
      !data ||
      typeof data !== 'object' ||
      data.channel !== BRIDGE_EVENTS.CHANNEL_PREFIX ||
      data.source !== BRIDGE_EVENTS.SOURCE_ISOLATED ||
      typeof data.type !== 'string'
    ) {
      return false;
    }

    if (activeBridgeToken && data.bridgeToken !== activeBridgeToken) {
      return false;
    }

    return true;
  }

  /**
   * Kiểm tra một URL timedtext có thực sự thuộc domain YouTube hợp lệ và có đường dẫn chứa `timedtext` hay không.
   * Ngăn chặn triệt để nguy cơ SSRF / Credential Leak khi gọi `fetch(..., { credentials: 'include' })`.
   * @param {string} rawUrl
   * @returns {boolean}
   */
  function isValidYouTubeTimedtextUrl(rawUrl) {
    if (!rawUrl || typeof rawUrl !== 'string') {
      return false;
    }
    try {
      const baseOrigin =
        typeof window !== 'undefined' &&
        window.location &&
        window.location.origin &&
        window.location.origin !== 'null'
          ? window.location.origin
          : 'https://www.youtube.com';
      const parsed = new URL(rawUrl, baseOrigin);
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
        return false;
      }
      const host = parsed.hostname.toLowerCase();
      const pathnameLower = parsed.pathname.toLowerCase();
      const isYoutubeHost =
        host === 'youtube.com' || host.endsWith('.youtube.com');
      const hasTimedtextPath = pathnameLower.includes('timedtext');
      if (isYoutubeHost && hasTimedtextPath) {
        return true;
      }

      const isUdemyHost =
        host === 'udemy.com' ||
        host.endsWith('.udemy.com') ||
        host.endsWith('.udemycdn.com') ||
        host.endsWith('.udemybusiness.com');
      const isCleanVtt =
        /\.vtt$/i.test(pathnameLower) &&
        !/thumb|sprite|storyboard|trickplay|preview-img/i.test(parsed.href);
      return isUdemyHost && isCleanVtt;
    } catch (_e) {
      return false;
    }
  }

  /**
   * Trích xuất videoId hiện tại từ URL trang YouTube.
   * @returns {string}
   */
  function getVideoIdFromUrl() {
    try {
      const url = new URL(window.location.href);
      const host = (url.hostname || '').toLowerCase();
      if (host === 'udemy.com' || host.endsWith('.udemy.com') || host.endsWith('.udemybusiness.com')) {
        const lectureMatch = url.pathname.match(/\/learn\/lecture\/(\d+)/i);
        if (lectureMatch && lectureMatch[1]) {
          return 'udemy_' + lectureMatch[1];
        }
        const previewMatch = url.pathname.match(/^\/course\/([^/]+)\/?$/i);
        if (previewMatch && previewMatch[1]) {
          return 'udemy_preview_' + previewMatch[1].slice(0, 32);
        }
        return '';
      }
      if (url.pathname === '/watch') {
        return url.searchParams.get('v') || '';
      }
      const shortsMatch = url.pathname.match(/^\/shorts\/([a-zA-Z0-9_-]{8,15})/);
      if (shortsMatch) {
        return shortsMatch[1];
      }
      return '';
    } catch (_e) {
      return '';
    }
  }

  /**
   * Chuẩn hóa danh sách captionTracks từ YouTube Player Response.
   * @param {any[]} rawTracks
   * @returns {Array<Object>}
   */
  function normalizeCaptionTracks(rawTracks) {
    if (!Array.isArray(rawTracks)) {
      return [];
    }
    return rawTracks
      .filter((t) => t && typeof t.baseUrl === 'string' && t.baseUrl.length > 0)
      .map((t) => {
        let name = '';
        if (t.name) {
          if (typeof t.name.simpleText === 'string') {
            name = t.name.simpleText;
          } else if (Array.isArray(t.name.runs)) {
            name = t.name.runs.map((r) => r.text || '').join('');
          }
        }
        const isAuto =
          t.kind === 'asr' ||
          (typeof t.vssId === 'string' && t.vssId.startsWith('a.'));
        return {
          baseUrl: t.baseUrl,
          languageCode: String(t.languageCode || 'en').trim(),
          name: name || String(t.languageCode || 'Unknown'),
          vssId: String(t.vssId || ''),
          isAutoGenerated: Boolean(isAuto),
          isTranslatable: Boolean(t.isTranslatable)
        };
      });
  }

  /**
   * Trích xuất thông tin Player Response và Caption Tracks từ `#movie_player` hoặc `window.ytInitialPlayerResponse`.
   * @param {string} [expectedVideoId]
   * @returns {Object}
   */
  function extractPlayerData(expectedVideoId) {
    const urlVideoId = expectedVideoId || getVideoIdFromUrl();
    const player =
      typeof document !== 'undefined' ? document.getElementById('movie_player') : null;

    let playerResponse = null;
    let videoData = null;

    if (player) {
      try {
        if (typeof player.getPlayerResponse === 'function') {
          playerResponse = player.getPlayerResponse();
        }
      } catch (_e) {
        // Bỏ qua lỗi truy cập player
      }
      try {
        if (typeof player.getVideoData === 'function') {
          videoData = player.getVideoData();
        }
      } catch (_e) {
        // Bỏ qua
      }
    }

    const prVideoId =
      playerResponse &&
      playerResponse.videoDetails &&
      playerResponse.videoDetails.videoId
        ? playerResponse.videoDetails.videoId
        : '';

    // Nếu playerResponse thuộc video cũ (khi vừa chuyển SPA), loại bỏ để không lấy nhầm track cũ
    if (urlVideoId && prVideoId && prVideoId !== urlVideoId) {
      playerResponse = null;
    }

    // Chỉ dùng window.ytInitialPlayerResponse khi khớp với urlVideoId hiện tại (hoặc khi urlVideoId rỗng)
    if (
      !playerResponse &&
      typeof window !== 'undefined' &&
      window.ytInitialPlayerResponse
    ) {
      const initPr = window.ytInitialPlayerResponse;
      const initId =
        initPr.videoDetails && initPr.videoDetails.videoId
          ? initPr.videoDetails.videoId
          : '';
      if (!urlVideoId || initId === urlVideoId) {
        playerResponse = initPr;
      }
    }

    const details = (playerResponse && playerResponse.videoDetails) || {};
    const vdId = videoData && videoData.video_id ? videoData.video_id : '';
    const validVideoData = !urlVideoId || !vdId || vdId === urlVideoId ? videoData : null;

    const videoId =
      (validVideoData && validVideoData.video_id) ||
      details.videoId ||
      urlVideoId ||
      '';
    const title =
      (validVideoData && validVideoData.title) ||
      details.title ||
      (typeof document !== 'undefined' ? document.title.replace(/ - YouTube$/, '') : '');
    const channelName =
      (validVideoData && validVideoData.author) ||
      details.author ||
      '';
    const shortDescription =
      typeof details.shortDescription === 'string'
        ? details.shortDescription.slice(0, 200)
        : '';

    let rawTracks = [];
    if (
      playerResponse &&
      playerResponse.captions &&
      playerResponse.captions.playerCaptionsTracklistRenderer &&
      Array.isArray(
        playerResponse.captions.playerCaptionsTracklistRenderer.captionTracks
      )
    ) {
      rawTracks =
        playerResponse.captions.playerCaptionsTracklistRenderer.captionTracks;
    }

    const captionTracks = normalizeCaptionTracks(rawTracks);

    let subtitlesEnabledInPlayer = false;
    if (player && typeof player.getOption === 'function') {
      try {
        const track = player.getOption('captions', 'track');
        subtitlesEnabledInPlayer = Boolean(track && track.languageCode);
      } catch (_e) {
        // Bỏ qua
      }
    }

    return {
      videoId,
      title,
      channelName,
      descriptionSnippet: shortDescription,
      captionTracks,
      subtitlesEnabledInPlayer,
      hasPlayerInstance: Boolean(player)
    };
  }

  /**
   * Chuẩn hóa URL timedtext kèm định dạng `fmt`.
   * @param {string} baseUrl
   * @param {string} [fmt='json3']
   * @returns {string}
   */
  function buildTimedtextUrl(baseUrl, fmt) {
    if (!baseUrl || typeof baseUrl !== 'string') {
      return '';
    }
    const targetFmt = fmt || 'json3';
    try {
      const baseOrigin =
        typeof window !== 'undefined' && window.location && window.location.origin
          ? window.location.origin
          : 'https://www.youtube.com';
      const url = new URL(baseUrl, baseOrigin);
      url.searchParams.set('fmt', targetFmt);
      return url.toString();
    } catch (_e) {
      if (baseUrl.includes('fmt=')) {
        return baseUrl.replace(/fmt=[^&]+/, 'fmt=' + targetFmt);
      }
      return baseUrl + (baseUrl.includes('?') ? '&' : '?') + 'fmt=' + targetFmt;
    }
  }

  /**
   * Kích hoạt module captions của YouTube Player qua API nội bộ (không tự ý click nút CC trên UI
   * để tránh làm nháy phụ đề gốc ngoài ý muốn của người dùng).
   * @param {string} [languageCode]
   */
  function triggerPlayerCaptionLoad(languageCode) {
    if (typeof document === 'undefined') {
      return;
    }
    const player = document.getElementById('movie_player');
    if (!player) {
      return;
    }
    try {
      if (typeof player.loadModule === 'function') {
        player.loadModule('captions');
      }
      if (languageCode && typeof player.setOption === 'function') {
        player.setOption('captions', 'track', { languageCode: languageCode });
      }
    } catch (_e) {
      // Bỏ qua nếu player không hỗ trợ
    }
  }

  /**
   * Tải dữ liệu phụ đề ngay trong MAIN world (có kiểm tra URL YouTube hợp lệ và thử cả `json3` lẫn `srv3`).
   * @param {Object} payload
   * @param {string|null} requestId
   */
  async function handleFetchCaptionTrackInMain(payload, requestId) {
    const baseUrl = payload && payload.baseUrl ? String(payload.baseUrl) : '';
    const languageCode = payload && payload.languageCode ? String(payload.languageCode) : '';
    const videoId = payload && payload.videoId ? String(payload.videoId) : getVideoIdFromUrl();
    const triggerPlayer = Boolean(payload && payload.triggerPlayer);

    if (!baseUrl || !isValidYouTubeTimedtextUrl(baseUrl)) {
      if (!baseUrl && triggerPlayer) {
        triggerPlayerCaptionLoad(languageCode);
      }
      postToIsolated(
        BRIDGE_EVENTS.CAPTION_TRACK_FETCH_RESULT,
        {
          ok: false,
          videoId,
          languageCode,
          error: !baseUrl ? 'Missing baseUrl' : 'Invalid or untrusted timedtext URL'
        },
        requestId
      );
      return;
    }

    const isVttUrl = /\.vtt(\?|$)/i.test(baseUrl);
    const formatsToTry = isVttUrl ? [''] : ['json3', 'srv3', ''];
    let lastError = '';

    for (let i = 0; i < formatsToTry.length; i++) {
      const fmt = formatsToTry[i];
      const fetchUrl = fmt ? buildTimedtextUrl(baseUrl, fmt) : baseUrl;

      if (!isValidYouTubeTimedtextUrl(fetchUrl)) {
        continue;
      }

      try {
        const isUdemyCdn = /udemycdn\.com/i.test(fetchUrl);
        const response = await window.fetch(fetchUrl, {
          method: 'GET',
          credentials: isUdemyCdn ? 'omit' : 'include'
        });

        if (response && response.ok) {
          const rawText = await response.text();
          if (rawText && rawText.trim().length > 0 && !isThumbnailSpriteVtt(rawText)) {
            postToIsolated(
              BRIDGE_EVENTS.CAPTION_TRACK_FETCH_RESULT,
              {
                ok: true,
                videoId,
                languageCode,
                format: isVttUrl ? 'vtt' : fmt || 'auto',
                url: fetchUrl,
                rawText: rawText
              },
              requestId
            );
            return;
          } else {
            lastError = 'Empty timedtext response body (possible POToken requirement)';
          }
        } else {
          lastError = 'HTTP status ' + (response ? response.status : 'unknown');
        }
      } catch (err) {
        lastError = err && err.message ? err.message : String(err);
      }
    }

    // Nếu tải trực tiếp trả về rỗng (do thiếu POToken của YouTube), kích hoạt API module captions của player
    if (triggerPlayer !== false) {
      triggerPlayerCaptionLoad(languageCode);
    }

    postToIsolated(
      BRIDGE_EVENTS.CAPTION_TRACK_FETCH_RESULT,
      {
        ok: false,
        videoId,
        languageCode,
        error: lastError || 'Failed to fetch timedtext track in MAIN world'
      },
      requestId
    );
  }

  /**
   * Ẩn hoặc hiện container phụ đề gốc của YouTube (`.ytp-caption-window-container`) bằng CSS class,
   * giữ nguyên trạng thái hoạt động của nút CC để YouTube vẫn tiếp tục tải dữ liệu timedtext.
   * @param {boolean} visible - `true` để hiển thị phụ đề gốc, `false` để ẩn đi
   */
  function setNativeCaptionVisibility(visible) {
    if (typeof document === 'undefined' || !document.head) {
      return;
    }
    let styleEl = document.getElementById(NATIVE_HIDE_STYLE_ID);

    if (!visible) {
      if (!styleEl) {
        styleEl = document.createElement('style');
        styleEl.id = NATIVE_HIDE_STYLE_ID;
        styleEl.textContent =
          '.html5-video-player .ytp-caption-window-container, ' +
          '[class*="captions-display--captions-container"], ' +
          '[data-purpose="captions-cue-text"] { opacity: 0 !important; pointer-events: none !important; visibility: hidden !important; } ' +
          'video::cue { color: transparent !important; background: transparent !important; text-shadow: none !important; }';
        document.head.appendChild(styleEl);
      }
    } else {
      if (styleEl && styleEl.parentNode) {
        styleEl.parentNode.removeChild(styleEl);
      }
    }
  }

  /**
   * Kiểm tra xem URL có phải là endpoint `/api/timedtext` của YouTube hoặc file `.vtt` của Udemy hay không.
   * @param {string} urlStr
   * @returns {boolean}
   */
  function isTimedtextUrl(urlStr) {
    if (typeof urlStr !== 'string') {
      return false;
    }
    if (urlStr.includes('/api/timedtext') || urlStr.includes('timedtext?')) {
      return true;
    }
    // Chặn tuyệt đối các file VTT ảnh xem trước thanh tua (thumb-sprites.vtt / storyboard / trickplay)
    if (/thumb|sprite|storyboard|trickplay|preview-img/i.test(urlStr)) {
      return false;
    }
    if (/\.vtt(\?|$)/i.test(urlStr) && /udemy(cdn|business)?\.com/i.test(urlStr)) {
      return true;
    }
    return false;
  }

  /**
   * Kiểm tra nội dung văn bản có phải là file VTT ảnh thumbnail (`#xywh=`) hay không.
   * @param {string} rawText
   * @returns {boolean}
   */
  function isThumbnailSpriteVtt(rawText) {
    if (typeof rawText !== 'string') {
      return false;
    }
    const sample = rawText.slice(0, 800);
    return /#xywh=/i.test(sample) || /thumb[-_]?sprite/i.test(sample);
  }

  /**
   * Phân tích metadata từ URL `/api/timedtext` (YouTube) hoặc `.vtt` (Udemy) bị intercept.
   * @param {string} urlStr
   * @returns {{ videoId: string, languageCode: string, format: string, isAutoGenerated: boolean }}
   */
  function parseTimedtextUrlMeta(urlStr) {
    try {
      const baseOrigin =
        typeof window !== 'undefined' && window.location && window.location.origin
          ? window.location.origin
          : 'https://www.youtube.com';
      const url = new URL(urlStr, baseOrigin);

      if (/\.vtt(\?|$)/i.test(url.pathname)) {
        const videoId = getVideoIdFromUrl();
        const langMatch = url.pathname.match(/[_-]([a-z]{2}(?:-[A-Z]{2})?)\.vtt$/i);
        return {
          videoId: videoId,
          languageCode: (langMatch && langMatch[1]) || 'en',
          format: 'vtt',
          isAutoGenerated: /auto/i.test(url.pathname)
        };
      }

      const videoId = url.searchParams.get('v') || getVideoIdFromUrl();
      const languageCode =
        url.searchParams.get('lang') ||
        url.searchParams.get('tlang') ||
        'en';
      const format = url.searchParams.get('fmt') || 'xml';
      const kind = url.searchParams.get('kind') || '';
      const caps = url.searchParams.get('caps') || '';
      return {
        videoId,
        languageCode,
        format,
        isAutoGenerated: kind === 'asr' || caps === 'asr'
      };
    } catch (_e) {
      return {
        videoId: getVideoIdFromUrl(),
        languageCode: 'en',
        format: 'unknown',
        isAutoGenerated: false
      };
    }
  }

  /**
   * Monkey-patch an toàn `window.fetch` và `XMLHttpRequest` để tự động bắt mọi gói tin `/api/timedtext`.
   */
  function installTimedtextInterceptors() {
    if (typeof window === 'undefined') {
      return;
    }

    // 1. Intercept window.fetch
    if (typeof window.fetch === 'function' && !window.fetch.__vinasubPatched) {
      const originalFetch = window.fetch;
      const patchedFetch = async function (...args) {
        const response = await originalFetch.apply(this, args);
        try {
          const reqInfo = args[0];
          const urlStr =
            typeof reqInfo === 'string'
              ? reqInfo
              : reqInfo && typeof reqInfo.url === 'string'
                ? reqInfo.url
                : response && response.url
                  ? response.url
                  : '';

          if (
            (isTimedtextUrl(urlStr) || (urlStr.includes('/api-2.0/') && urlStr.includes('/lectures/'))) &&
            response &&
            response.ok &&
            typeof response.clone === 'function'
          ) {
            const cloned = response.clone();
            cloned
              .text()
              .then((rawText) => {
                if (urlStr.includes('/api-2.0/') && urlStr.includes('/lectures/')) {
                  captureUdemyLectureApiJson(urlStr, rawText);
                  return;
                }
                if (rawText && rawText.trim().length > 0 && !isThumbnailSpriteVtt(rawText)) {
                  const meta = parseTimedtextUrlMeta(urlStr);
                  postToIsolated(BRIDGE_EVENTS.TIMEDTEXT_INTERCEPTED, {
                    url: urlStr,
                    videoId: meta.videoId,
                    languageCode: meta.languageCode,
                    format: meta.format,
                    isAutoGenerated: meta.isAutoGenerated,
                    rawText: rawText
                  });
                }
              })
              .catch(() => {
                // Không làm ảnh hưởng luồng chính của YouTube
              });
          }
        } catch (_err) {
          // An toàn tuyệt đối cho YouTube
        }
        return response;
      };
      patchedFetch.__vinasubPatched = true;
      window.fetch = patchedFetch;
    }

    // 2. Intercept XMLHttpRequest
    if (
      typeof window.XMLHttpRequest === 'function' &&
      window.XMLHttpRequest.prototype &&
      !window.XMLHttpRequest.prototype.__vinasubPatched
    ) {
      const xhrProto = window.XMLHttpRequest.prototype;
      const originalOpen = xhrProto.open;
      const originalSend = xhrProto.send;

      xhrProto.open = function (method, url, ...rest) {
        try {
          this.__vinasubUrl = typeof url === 'string' ? url : String(url || '');
        } catch (_e) {
          this.__vinasubUrl = '';
        }
        return originalOpen.call(this, method, url, ...rest);
      };

      xhrProto.send = function (...args) {
        try {
          if (this.__vinasubUrl && isTimedtextUrl(this.__vinasubUrl)) {
            this.addEventListener('load', function () {
              try {
                if (this.status >= 200 && this.status < 300) {
                  let rawText = '';
                  if (!this.responseType || this.responseType === 'text') {
                    rawText = this.responseText || '';
                  } else if (this.responseType === 'json' && this.response) {
                    rawText = JSON.stringify(this.response);
                  }
                  if (rawText && rawText.trim().length > 0 && !isThumbnailSpriteVtt(rawText)) {
                    const meta = parseTimedtextUrlMeta(this.__vinasubUrl);
                    postToIsolated(BRIDGE_EVENTS.TIMEDTEXT_INTERCEPTED, {
                      url: this.__vinasubUrl,
                      videoId: meta.videoId,
                      languageCode: meta.languageCode,
                      format: meta.format,
                      isAutoGenerated: meta.isAutoGenerated,
                      rawText: rawText
                    });
                  }
                }
              } catch (_e) {
                // Bỏ qua lỗi đọc XHR
              }
            });
          }
        } catch (_e) {
          // Bỏ qua lỗi gắn listener
        }
        return originalSend.apply(this, args);
      };

      xhrProto.__vinasubPatched = true;
    }
  }

  /** Bộ nhớ tạm lưu danh sách `asset.captions` của Udemy vừa intercept được ở `document_start` theo `lectureId` */
  const udemyCaptionsByLectureId = new Map();

  function captureUdemyLectureApiJson(urlStr, rawText) {
    if (
      typeof urlStr !== 'string' ||
      !urlStr.includes('/api-2.0/') ||
      typeof rawText !== 'string' ||
      !rawText.includes('captions')
    ) {
      return;
    }
    try {
      const json = JSON.parse(rawText);
      const tracks = normalizeUdemyCaptionsFromJson(json);
      if (tracks.length === 0) {
        return;
      }
      const lecMatch = urlStr.match(/\/lectures\/(\d+)/i);
      const lecId = (lecMatch && lecMatch[1]) || (json && json.id ? String(json.id) : '');
      const title = json && typeof json.title === 'string' ? json.title.trim() : '';
      if (lecId) {
        udemyCaptionsByLectureId.set(lecId, { tracks, title, updatedAt: Date.now() });
      }
      udemyCaptionsByLectureId.set('__latest__', { tracks, title, updatedAt: Date.now() });
    } catch (_e) {
      // Không phải JSON hợp lệ
    }
  }

  /**
   * Chuẩn hóa danh sách captions từ JSON API của Udemy (`asset.captions`).
   * @param {any} jsonData
   * @returns {Array<Object>}
   */
  function normalizeUdemyCaptionsFromJson(jsonData) {
    if (!jsonData || typeof jsonData !== 'object') {
      return [];
    }
    const rawCaptions =
      (jsonData.asset && Array.isArray(jsonData.asset.captions) && jsonData.asset.captions) ||
      (Array.isArray(jsonData.captions) && jsonData.captions) ||
      [];

    const normalized = [];
    for (let i = 0; i < rawCaptions.length; i++) {
      const cap = rawCaptions[i];
      if (!cap || typeof cap.url !== 'string' || !cap.url.trim()) {
        continue;
      }
      if (/thumb|sprite|storyboard|trickplay/i.test(cap.url)) {
        continue;
      }
      const locale = String(cap.locale_id || cap.locale || 'en').replace('_', '-');
      const langCode = locale.split('-')[0].toLowerCase() || 'en';
      const title = String(cap.title || cap.video_label || locale);
      const isAuto =
        /auto/i.test(title) ||
        String(cap.source || '').toLowerCase() === 'auto';

      normalized.push({
        baseUrl: cap.url.trim(),
        languageCode: langCode,
        name: title,
        vssId: (isAuto ? 'a.' : '.') + langCode,
        isAutoGenerated: isAuto,
        isTranslatable: true
      });
    }
    return normalized;
  }

  /**
   * Tự động tìm danh sách phụ đề `.vtt` của bài giảng Udemy ngay cả khi:
   * - Người dùng đang tắt nút CC gốc trên Udemy
   * - Người dùng vừa bấm F5 (extension nạp ở `document_idle` sau khi Udemy đã gọi API xong)
   *
   * @param {string} expectedVideoId - VD: `'udemy_51184255'` hoặc `'udemy_preview_...'`
   * @returns {Promise<Object>}
   */
  async function extractUdemyPlayerDataAsync(expectedVideoId) {
    const lectureIdMatch = String(expectedVideoId || '').match(/^udemy_(\d+)$/);
    const lectureId = lectureIdMatch ? lectureIdMatch[1] : '';
    const rawTitle =
      (typeof document !== 'undefined' &&
        (document.querySelector('[data-purpose="lecture-title"]')?.textContent ||
          document.title)) ||
      'Bài giảng Udemy';

    const result = {
      videoId: expectedVideoId || getVideoIdFromUrl(),
      title: String(rawTitle).replace(/\s*\|\s*Udemy.*$/i, '').trim(),
      channelName: 'Udemy',
      descriptionSnippet: '',
      captionTracks: [],
      source: 'udemy_api_discovery'
    };

    if (lectureId && udemyCaptionsByLectureId.has(lectureId)) {
      const cached = udemyCaptionsByLectureId.get(lectureId);
      if (cached && Array.isArray(cached.tracks) && cached.tracks.length > 0) {
        if (cached.title) {
          result.title = cached.title;
        }
        result.captionTracks = cached.tracks;
        result.source = 'udemy_document_start_intercept';
        return result;
      }
    }

    try {
      const perfEntries =
        typeof window !== 'undefined' &&
        window.performance &&
        typeof window.performance.getEntriesByType === 'function'
          ? window.performance.getEntriesByType('resource') || []
          : [];

      let discoveredCourseId = '';
      let matchedLectureApiUrl = '';
      const discoveredVttUrls = [];

      for (let i = perfEntries.length - 1; i >= 0; i--) {
        const entry = perfEntries[i];
        const name = entry && typeof entry.name === 'string' ? entry.name : '';
        if (!name) continue;

        if (!discoveredCourseId) {
          const cMatch = name.match(/\/(?:subscribed-courses|courses)\/(\d+)\//i);
          if (cMatch && cMatch[1]) {
            discoveredCourseId = cMatch[1];
          }
        }

        if (
          lectureId &&
          !matchedLectureApiUrl &&
          name.includes('/api-2.0/') &&
          name.includes('/lectures/' + lectureId)
        ) {
          matchedLectureApiUrl = name;
        }

        if (
          /\.vtt(\?|$)/i.test(name) &&
          /udemy(cdn|business)?\.com/i.test(name) &&
          !/thumb|sprite|storyboard|trickplay|preview-img/i.test(name)
        ) {
          if (!discoveredVttUrls.includes(name)) {
            discoveredVttUrls.push(name);
          }
        }
      }

      if (!discoveredCourseId && typeof document !== 'undefined') {
        const courseEl = document.querySelector('[data-course-id]');
        if (courseEl) {
          discoveredCourseId = String(courseEl.getAttribute('data-course-id') || '').trim();
        }
      }

      // 1. Gọi lại Udemy Lecture API (same-origin, credentials: 'include') để lấy đủ `asset.captions` ngay cả khi CC đang tắt
      const apiUrlsToTry = [];
      if (discoveredCourseId && lectureId && typeof window !== 'undefined' && window.location) {
        apiUrlsToTry.push(
          `${window.location.origin}/api-2.0/users/me/subscribed-courses/${discoveredCourseId}/lectures/${lectureId}?fields[lecture]=title,asset&fields[asset]=captions`
        );
      }
      if (matchedLectureApiUrl && !apiUrlsToTry.includes(matchedLectureApiUrl)) {
        apiUrlsToTry.push(matchedLectureApiUrl);
      }

      for (let u = 0; u < apiUrlsToTry.length; u++) {
        try {
          const resp = await window.fetch(apiUrlsToTry[u], { credentials: 'include' });
          if (resp && resp.ok) {
            const json = await resp.json();
            if (json && typeof json.title === 'string' && json.title.trim()) {
              result.title = json.title.trim();
            }
            const tracks = normalizeUdemyCaptionsFromJson(json);
            if (tracks.length > 0) {
              result.captionTracks = tracks;
              return result;
            }
          }
        } catch (_e) {
          // Tiếp tục thử phương án kế
        }
      }

      // 2. Nếu có URL .vtt sạch trong performance resources (Preview Modal hoặc bài đã bật CC)
      if (discoveredVttUrls.length > 0) {
        result.captionTracks = discoveredVttUrls.map((vttUrl, idx) => {
          const langMatch = vttUrl.match(/[_-]([a-z]{2}(?:-[A-Z]{2})?)\.vtt/i);
          const langCode = langMatch && langMatch[1] ? langMatch[1].split('-')[0].toLowerCase() : 'en';
          return {
            baseUrl: vttUrl,
            languageCode: langCode,
            name: `Udemy VTT #${idx + 1} (${langCode})`,
            vssId: '.' + langCode,
            isAutoGenerated: /auto/i.test(vttUrl),
            isTranslatable: true
          };
        });
      }
    } catch (_err) {
      // An toàn tuyệt đối
    }

    return result;
  }

  /**
   * Khởi tạo bộ lắng nghe lệnh từ ISOLATED world và sự kiện chuyển trang SPA của YouTube.
   */
  function initMainWorldListeners() {
    if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') {
      return;
    }

    window.addEventListener('message', (event) => {
      if (event.source !== window || !isFromIsolated(event.data)) {
        return;
      }

      const { type, payload, requestId } = event.data;

      switch (type) {
        case BRIDGE_EVENTS.REQUEST_PLAYER_DATA: {
          const expectedVideoId =
            payload && payload.videoId ? String(payload.videoId) : '';
          if (expectedVideoId.startsWith('udemy_')) {
            extractUdemyPlayerDataAsync(expectedVideoId).then((data) => {
              postToIsolated(BRIDGE_EVENTS.PLAYER_DATA_EXTRACTED, data, requestId);
            });
          } else {
            const data = extractPlayerData(expectedVideoId);
            postToIsolated(BRIDGE_EVENTS.PLAYER_DATA_EXTRACTED, data, requestId);
          }
          break;
        }

        case BRIDGE_EVENTS.FETCH_CAPTION_TRACK_IN_MAIN: {
          handleFetchCaptionTrackInMain(payload || {}, requestId);
          break;
        }

        case BRIDGE_EVENTS.SET_NATIVE_CAPTION_VISIBILITY: {
          const visible = Boolean(payload && payload.visible);
          setNativeCaptionVisibility(visible);
          break;
        }

        default:
          break;
      }
    });

    // Bắt thêm sự kiện chuyển trang SPA nội bộ của YouTube trong MAIN world
    const notifyNavigation = () => {
      const videoId = getVideoIdFromUrl();
      postToIsolated(BRIDGE_EVENTS.SPA_NAVIGATION_DETECTED, {
        videoId,
        href: window.location.href
      });
    };

    window.addEventListener('yt-navigate-finish', notifyNavigation);
    window.addEventListener('yt-page-data-updated', notifyNavigation);
  }

  // Khởi chạy ngay lập tức nếu đang trong môi trường trình duyệt
  if (typeof window !== 'undefined' && typeof document !== 'undefined') {
    installTimedtextInterceptors();
    initMainWorldListeners();
    postToIsolated(BRIDGE_EVENTS.BRIDGE_READY, {
      videoId: getVideoIdFromUrl(),
      href: window.location.href
    });
  }

  // Export phục vụ Unit Test trên Node.js nếu cần
  const MainWorldBridgeExports = {
    BRIDGE_EVENTS,
    normalizeCaptionTracks,
    buildTimedtextUrl,
    isTimedtextUrl,
    isValidYouTubeTimedtextUrl,
    parseTimedtextUrlMeta,
    extractPlayerData,
    setNativeCaptionVisibility
  };

  if (typeof module !== 'undefined' && module && module.exports) {
    module.exports = MainWorldBridgeExports;
  }
})(typeof globalThis !== 'undefined' ? globalThis : typeof self !== 'undefined' ? self : this);
