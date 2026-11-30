/**
 * @fileoverview VinaSub YouTube SPA Navigation Watcher
 *
 * Theo dõi và phát hiện chính xác 100% sự kiện chuyển video hoặc rời trang xem video trên YouTube SPA:
 * - Lắng nghe sự kiện YouTube Polymer (`yt-navigate-finish`, `yt-page-data-updated`, `popstate`)
 * - Lắng nghe thông báo `SPA_NAVIGATION_DETECTED` từ `main-world-bridge.js`
 * - Kết hợp `MutationObserver` (có throttle 200ms) và bộ kiểm tra URL định kỳ nhẹ nhàng
 * - Quản lý `sessionId` duy nhất (`${videoId}_${Date.now()}`) cho mỗi lần mở video
 */

(function (root) {
  'use strict';

  const Contracts =
    (root && root.VinaSubContracts) ||
    (typeof require === 'function' ? require('../shared/contracts.js') : null);

  const BRIDGE_EVENTS = Contracts ? Contracts.BRIDGE_EVENTS : {
    CHANNEL_PREFIX: '__VINASUB_BRIDGE_V1__',
    SOURCE_MAIN: 'VINASUB_MAIN_WORLD',
    SPA_NAVIGATION_DETECTED: 'VINASUB_SPA_NAVIGATION_DETECTED'
  };

  /**
   * Nhận diện nền tảng học tập từ URL (`'YOUTUBE'`, `'UDEMY'`, hoặc `'UNKNOWN'`).
   * @param {string} [urlString]
   * @returns {'YOUTUBE' | 'UDEMY' | 'UNKNOWN'}
   */
  function detectPlatformFromUrl(urlString) {
    const targetUrl =
      typeof urlString === 'string'
        ? urlString
        : typeof window !== 'undefined' && window.location
          ? window.location.href
          : '';

    if (!targetUrl) {
      return 'UNKNOWN';
    }
    try {
      const parsed = new URL(targetUrl, 'https://www.youtube.com');
      const host = (parsed.hostname || '').toLowerCase();
      if (host === 'udemy.com' || host.endsWith('.udemy.com') || host.endsWith('.udemybusiness.com')) {
        return 'UDEMY';
      }
      if (host === 'youtube.com' || host.endsWith('.youtube.com')) {
        return 'YOUTUBE';
      }
      return 'UNKNOWN';
    } catch (_err) {
      return 'UNKNOWN';
    }
  }

  /**
   * Trích xuất `videoId` từ đường dẫn URL YouTube (`/watch?v=...`, `/shorts/...`)
   * HOẶC Udemy (`/course/.../learn/lecture/<lectureId>` -> `'udemy_<lectureId>'`).
   * @param {string} [urlString]
   * @returns {string}
   */
  function extractVideoIdFromUrl(urlString) {
    const targetUrl =
      typeof urlString === 'string'
        ? urlString
        : typeof window !== 'undefined' && window.location
          ? window.location.href
          : '';

    if (!targetUrl) {
      return '';
    }

    try {
      const parsed = new URL(targetUrl, 'https://www.youtube.com');
      const host = (parsed.hostname || '').toLowerCase();

      // 1. Udemy / Udemy Business lecture URL: /course/<slug>/learn/lecture/<lectureId>
      if (host === 'udemy.com' || host.endsWith('.udemy.com') || host.endsWith('.udemybusiness.com')) {
        const lectureMatch = parsed.pathname.match(/\/learn\/lecture\/(\d+)/i);
        if (lectureMatch && lectureMatch[1]) {
          return `udemy_${lectureMatch[1]}`;
        }
        // Course preview video page (nếu người dùng xem video giới thiệu khóa học)
        const coursePreviewMatch = parsed.pathname.match(/^\/course\/([^/]+)\/?$/i);
        if (coursePreviewMatch && coursePreviewMatch[1] && typeof document !== 'undefined' && document.querySelector('video')) {
          return `udemy_preview_${coursePreviewMatch[1].slice(0, 32)}`;
        }
        return '';
      }

      // 2. YouTube URLs
      if (parsed.pathname === '/watch') {
        const v = parsed.searchParams.get('v');
        return v ? v.trim() : '';
      }
      const shortsMatch = parsed.pathname.match(/^\/shorts\/([a-zA-Z0-9_-]{8,15})/);
      if (shortsMatch && shortsMatch[1]) {
        return shortsMatch[1].trim();
      }
      const embedMatch = parsed.pathname.match(/^\/embed\/([a-zA-Z0-9_-]{8,15})/);
      if (embedMatch && embedMatch[1]) {
        return embedMatch[1].trim();
      }
      return '';
    } catch (_err) {
      return '';
    }
  }

  /**
   * Tạo `sessionId` duy nhất cho phiên xem video.
   * @param {string} videoId
   * @returns {string}
   */
  function generateSessionId(videoId) {
    const cleanId = String(videoId || 'unknown').trim();
    const randomSuffix = Math.random().toString(36).slice(2, 7);
    return `${cleanId}_${Date.now()}_${randomSuffix}`;
  }

  class SpaWatcher {
    /**
     * @param {Object} [options]
     * @param {(info: { videoId: string, sessionId: string, previousVideoId: string, previousSessionId: string, url: string }) => void} [options.onVideoChange]
     * @param {(info: { previousVideoId: string, previousSessionId: string, url: string }) => void} [options.onVideoLeave]
     * @param {number} [options.pollIntervalMs=750]
     */
    constructor(options) {
      const opts = options || {};
      this.onVideoChange =
        typeof opts.onVideoChange === 'function' ? opts.onVideoChange : null;
      this.onVideoLeave =
        typeof opts.onVideoLeave === 'function' ? opts.onVideoLeave : null;
      this.pollIntervalMs =
        typeof opts.pollIntervalMs === 'number' && opts.pollIntervalMs > 100
          ? opts.pollIntervalMs
          : 750;

      this.currentVideoId = '';
      this.currentSessionId = '';
      this.lastCheckedHref = '';
      this.isRunning = false;

      this._pollTimer = null;
      this._mutationObserver = null;
      this._mutationThrottleTimer = null;
      this._boundCheckUrl = this.checkCurrentUrl.bind(this);
      this._boundOnBridgeMessage = this._onBridgeMessage.bind(this);
    }

    /**
     * Bắt đầu theo dõi sự kiện chuyển trang SPA trên YouTube.
     */
    start() {
      if (this.isRunning) {
        return;
      }
      this.isRunning = true;

      if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
        window.addEventListener('yt-navigate-finish', this._boundCheckUrl, true);
        window.addEventListener('yt-page-data-updated', this._boundCheckUrl, true);
        window.addEventListener('popstate', this._boundCheckUrl, true);
        window.addEventListener('hashchange', this._boundCheckUrl, true);
        window.addEventListener('message', this._boundOnBridgeMessage);
      }

      if (typeof document !== 'undefined' && typeof MutationObserver !== 'undefined') {
        const targetNode =
          document.querySelector('ytd-app') ||
          document.body ||
          document.documentElement;
        if (targetNode) {
          this._mutationObserver = new MutationObserver(() => {
            if (this._mutationThrottleTimer) {
              return;
            }
            this._mutationThrottleTimer = setTimeout(() => {
              this._mutationThrottleTimer = null;
              if (typeof window !== 'undefined') {
                const isUdemyPage = detectPlatformFromUrl(window.location.href) === 'UDEMY';
                if (isUdemyPage || window.location.href !== this.lastCheckedHref) {
                  this.checkCurrentUrl();
                }
              }
            }, 200);
          });
          this._mutationObserver.observe(targetNode, {
            childList: true,
            subtree: true
          });
        }
      }

      this._pollTimer = setInterval(this._boundCheckUrl, this.pollIntervalMs);

      // Kiểm tra ngay lập tức lúc khởi tạo
      this.checkCurrentUrl();
    }

    /**
     * Dừng theo dõi và giải phóng toàn bộ listener.
     */
    stop() {
      if (!this.isRunning) {
        return;
      }
      this.isRunning = false;

      if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
        window.removeEventListener('yt-navigate-finish', this._boundCheckUrl, true);
        window.removeEventListener('yt-page-data-updated', this._boundCheckUrl, true);
        window.removeEventListener('popstate', this._boundCheckUrl, true);
        window.removeEventListener('hashchange', this._boundCheckUrl, true);
        window.removeEventListener('message', this._boundOnBridgeMessage);
      }

      if (this._mutationThrottleTimer) {
        clearTimeout(this._mutationThrottleTimer);
        this._mutationThrottleTimer = null;
      }

      if (this._mutationObserver) {
        this._mutationObserver.disconnect();
        this._mutationObserver = null;
      }

      if (this._pollTimer) {
        clearInterval(this._pollTimer);
        this._pollTimer = null;
      }
    }

    /**
     * Xử lý sự kiện từ Main World Bridge báo chuyển trang SPA.
     * @param {MessageEvent} event
     */
    _onBridgeMessage(event) {
      if (typeof window === 'undefined' || event.source !== window) {
        return;
      }
      const data = event.data;
      const expectedToken = root && root.__VINASUB_BRIDGE_TOKEN__;
      if (
        data &&
        data.channel === BRIDGE_EVENTS.CHANNEL_PREFIX &&
        data.source === BRIDGE_EVENTS.SOURCE_MAIN &&
        data.type === BRIDGE_EVENTS.SPA_NAVIGATION_DETECTED &&
        (!expectedToken || !data.bridgeToken || data.bridgeToken === expectedToken)
      ) {
        this.checkCurrentUrl();
      }
    }

    /**
     * Kiểm tra URL hiện tại (hoặc URL truyền vào) và kích hoạt `onVideoChange` / `onVideoLeave` khi có thay đổi.
     * @param {string} [overrideUrl]
     */
    checkCurrentUrl(overrideUrl) {
      const currentHref =
        typeof overrideUrl === 'string'
          ? overrideUrl
          : typeof window !== 'undefined' && window.location
            ? window.location.href
            : '';

      this.lastCheckedHref = currentHref;
      const nextVideoId = extractVideoIdFromUrl(currentHref);

      // Không có sự thay đổi videoId
      if (nextVideoId === this.currentVideoId) {
        return;
      }

      const previousVideoId = this.currentVideoId;
      const previousSessionId = this.currentSessionId;

      if (nextVideoId) {
        this.currentVideoId = nextVideoId;
        this.currentSessionId = generateSessionId(nextVideoId);

        if (this.onVideoChange) {
          this.onVideoChange({
            videoId: this.currentVideoId,
            sessionId: this.currentSessionId,
            previousVideoId,
            previousSessionId,
            url: currentHref
          });
        }
      } else {
        this.currentVideoId = '';
        this.currentSessionId = '';

        if (previousVideoId && this.onVideoLeave) {
          this.onVideoLeave({
            previousVideoId,
            previousSessionId,
            url: currentHref
          });
        }
      }
    }

    /**
     * Buộc tạo mới `sessionId` cho video hiện tại (ví dụ khi người dùng bấm "Tải lại phụ đề").
     * @returns {{ videoId: string, sessionId: string } | null}
     */
    refreshSession() {
      const videoId = this.currentVideoId || extractVideoIdFromUrl();
      if (!videoId) {
        return null;
      }
      const previousVideoId = this.currentVideoId;
      const previousSessionId = this.currentSessionId;
      this.currentVideoId = videoId;
      this.currentSessionId = generateSessionId(videoId);

      if (this.onVideoChange) {
        this.onVideoChange({
          videoId: this.currentVideoId,
          sessionId: this.currentSessionId,
          previousVideoId,
          previousSessionId,
          url: this.lastCheckedHref
        });
      }

      return {
        videoId: this.currentVideoId,
        sessionId: this.currentSessionId
      };
    }

    /**
     * Lấy thông tin phiên hiện tại.
     * @returns {{ videoId: string, sessionId: string }}
     */
    getActiveSession() {
      return {
        videoId: this.currentVideoId,
        sessionId: this.currentSessionId
      };
    }
  }

  // Gắn vào namespace globalThis.VinaSubContent
  root.VinaSubContent = root.VinaSubContent || {};
  root.VinaSubContent.SpaWatcher = SpaWatcher;
  root.VinaSubContent.detectPlatformFromUrl = detectPlatformFromUrl;
  root.VinaSubContent.extractVideoIdFromUrl = extractVideoIdFromUrl;
  root.VinaSubContent.generateSessionId = generateSessionId;

  if (typeof module !== 'undefined' && module && module.exports) {
    module.exports = {
      SpaWatcher,
      detectPlatformFromUrl,
      extractVideoIdFromUrl,
      generateSessionId
    };
  }
})(typeof globalThis !== 'undefined' ? globalThis : typeof self !== 'undefined' ? self : this);
