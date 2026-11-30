/**
 * @fileoverview VinaSub Subtitle Overlay & Quick Player Control Buttons (Subtitles + Voiceover)
 *
 * Chịu trách nhiệm:
 * 1. Tạo và quản lý lớp phủ phụ đề bên trong `#movie_player` (hoặc `.html5-video-player`)
 *    để hiển thị mượt mà ở cả chế độ thường, Theater Mode và Fullscreen.
 * 2. Chống XSS tuyệt đối 100%: Chỉ sử dụng `document.createElement` và `textContent`,
 *    không bao giờ sử dụng `innerHTML` với dữ liệu phụ đề.
 * 3. Hỗ trợ đầy đủ các chế độ hiển thị trong `UserSettings`:
 *    - `BILINGUAL` (Song ngữ: `VI_TOP` hoặc `ORIG_TOP`)
 *    - `VI_ONLY` (Thuần Việt)
 *    - `ORIGINAL_ONLY` (Chỉ câu gốc đã gộp gọn gàng)
 *    - `HIDDEN` (Tạm ẩn)
 * 4. Áp dụng tức thì `fontSize` (`SMALL`, `MEDIUM`, `LARGE`, `EXTRA_LARGE`),
 *    `backgroundOpacity`, `textColorVi`, `textColorOriginal`.
 * 5. Tích hợp 2 nút điều khiển nhanh ngay trên thanh `.ytp-right-controls` của YouTube Player:
 *    - Nút **"VinaSub"** kèm badge trạng thái (`Song ngữ` / `Thuần Việt` / `Gốc` / `Tắt`) để đổi chế độ phụ đề.
 *    - Nút **"🔊 Thuyết minh"** kèm badge (`BẬT` / `TẮT`) để bật/tắt Lồng tiếng Việt tự động bằng 1 cú click.
 */

(function (root) {
  'use strict';

  const Contracts =
    (root && root.VinaSubContracts) ||
    (typeof require === 'function' ? require('../shared/contracts.js') : null);

  const DISPLAY_MODES = Contracts
    ? Contracts.DISPLAY_MODES
    : {
        BILINGUAL: 'BILINGUAL',
        VI_ONLY: 'VI_ONLY',
        ORIGINAL_ONLY: 'ORIGINAL_ONLY',
        HIDDEN: 'HIDDEN'
      };

  const BILINGUAL_ORDERS = Contracts
    ? Contracts.BILINGUAL_ORDERS
    : {
        VI_TOP: 'VI_TOP',
        ORIG_TOP: 'ORIG_TOP'
      };

  const FONT_SIZE_PRESETS = Contracts
    ? Contracts.FONT_SIZE_PRESETS
    : {
        SMALL: 'SMALL',
        MEDIUM: 'MEDIUM',
        LARGE: 'LARGE',
        EXTRA_LARGE: 'EXTRA_LARGE'
      };

  const SESSION_STATES = Contracts
    ? Contracts.SESSION_STATES
    : {
        IDLE: 'IDLE',
        DETECTING_CAPTIONS: 'DETECTING_CAPTIONS',
        MERGING_SENTENCES: 'MERGING_SENTENCES',
        TRANSLATING: 'TRANSLATING',
        READY: 'READY',
        NO_CAPTIONS: 'NO_CAPTIONS',
        ERROR: 'ERROR'
      };

  const DEFAULT_SETTINGS = Contracts
    ? Contracts.DEFAULT_SETTINGS
    : {
        enabled: true,
        displayMode: DISPLAY_MODES.BILINGUAL,
        fontSize: FONT_SIZE_PRESETS.MEDIUM,
        backgroundOpacity: 0.75,
        hideNativeYoutubeCaptions: true,
        bilingualOrder: BILINGUAL_ORDERS.VI_TOP,
        textColorVi: '#FFFFFF',
        textColorOriginal: '#FFD54F',
        voiceoverEnabled: true
      };

  /**
   * Chu trình chuyển đổi nhanh chế độ hiển thị khi người dùng bấm nút "VinaSub" trên thanh điều khiển YouTube.
   */
  const DISPLAY_MODE_CYCLE = [
    DISPLAY_MODES.BILINGUAL,
    DISPLAY_MODES.VI_ONLY,
    DISPLAY_MODES.ORIGINAL_ONLY,
    DISPLAY_MODES.HIDDEN
  ];

  /**
   * Lấy nhãn tiếng Việt ngắn gọn cho badge trên nút Phụ đề "IctuSubEdu".
   * @param {Object} settings
   * @param {string} sessionState
   * @returns {{ badgeText: string, tooltipText: string, stateClass: string }}
   */
  function getControlButtonPresentation(settings, sessionState) {
    const s = settings || DEFAULT_SETTINGS;
    if (!s.enabled || s.displayMode === DISPLAY_MODES.HIDDEN) {
      return {
        badgeText: 'Tắt',
        tooltipText: 'IctuSubEdu đang ẩn (Nhấn để chuyển sang Song ngữ)',
        stateClass: 'vinasub-btn-off'
      };
    }

    if (
      sessionState === SESSION_STATES.DETECTING_CAPTIONS ||
      sessionState === SESSION_STATES.MERGING_SENTENCES ||
      sessionState === SESSION_STATES.TRANSLATING
    ) {
      return {
        badgeText: 'Đang dịch…',
        tooltipText: 'IctuSubEdu đang dịch phụ đề (Nhấn để đổi chế độ hiển thị)',
        stateClass: 'vinasub-btn-translating'
      };
    }

    if (sessionState === SESSION_STATES.NO_CAPTIONS) {
      return {
        badgeText: 'Không CC',
        tooltipText: 'Video này không có phụ đề gốc trên YouTube',
        stateClass: 'vinasub-btn-off'
      };
    }

    switch (s.displayMode) {
      case DISPLAY_MODES.BILINGUAL:
        return {
          badgeText: 'Song ngữ',
          tooltipText: 'IctuSubEdu: Chế độ Song ngữ (Nhấn để chuyển sang Thuần Việt)',
          stateClass: 'vinasub-btn-active'
        };
      case DISPLAY_MODES.VI_ONLY:
        return {
          badgeText: 'Thuần Việt',
          tooltipText: 'IctuSubEdu: Chế độ Thuần Việt (Nhấn để chuyển sang Phụ đề gốc)',
          stateClass: 'vinasub-btn-active'
        };
      case DISPLAY_MODES.ORIGINAL_ONLY:
        return {
          badgeText: 'Gốc',
          tooltipText: 'IctuSubEdu: Chỉ hiển thị câu gốc đã gộp (Nhấn để Tạm ẩn)',
          stateClass: 'vinasub-btn-active'
        };
      default:
        return {
          badgeText: 'Sẵn sàng',
          tooltipText: 'IctuSubEdu: Nhấn để chuyển chế độ phụ đề',
          stateClass: 'vinasub-btn-active'
        };
    }
  }

  /**
   * Lấy nhãn hiển thị cho nút Bật/Tắt Lồng tiếng Việt ("🔊 Thuyết minh") trên thanh điều khiển YouTube.
   * @param {Object} settings
   * @returns {{ labelText: string, badgeText: string, tooltipText: string, stateClass: string }}
   */
  function getVoiceoverButtonPresentation(settings) {
    const s = settings || DEFAULT_SETTINGS;
    const isVoiceOn = Boolean(s.enabled && s.voiceoverEnabled);

    if (isVoiceOn) {
      return {
        labelText: '🔊 Thuyết minh',
        badgeText: 'BẬT',
        tooltipText: 'Lồng tiếng Việt tự động: Đang BẬT (Nhấn để Tắt thuyết minh)',
        stateClass: 'vinasub-btn-voice-on'
      };
    }

    return {
      labelText: '🔇 Thuyết minh',
      badgeText: 'TẮT',
      tooltipText: 'Lồng tiếng Việt tự động: Đang TẮT (Nhấn để Bật thuyết minh)',
      stateClass: 'vinasub-btn-off'
    };
  }

  /**
   * Tính toán chế độ hiển thị kế tiếp khi người dùng bấm nút chuyển nhanh.
   * @param {string} currentMode
   * @param {boolean} [currentlyEnabled=true]
   * @returns {{ enabled: boolean, displayMode: string }}
   */
  function getNextDisplayModeState(currentMode, currentlyEnabled) {
    if (currentlyEnabled === false) {
      return {
        enabled: true,
        displayMode: DISPLAY_MODES.BILINGUAL
      };
    }
    const idx = DISPLAY_MODE_CYCLE.indexOf(currentMode);
    const nextMode =
      idx === -1
        ? DISPLAY_MODES.BILINGUAL
        : DISPLAY_MODE_CYCLE[(idx + 1) % DISPLAY_MODE_CYCLE.length];

    return {
      enabled: true,
      displayMode: nextMode
    };
  }

  /**
   * Ánh xạ `FontSizePreset` sang CSS class chuẩn.
   * @param {string} fontSizePreset
   * @returns {string}
   */
  function getFontSizeClass(fontSizePreset) {
    switch (fontSizePreset) {
      case FONT_SIZE_PRESETS.SMALL:
        return 'vinasub-size-small';
      case FONT_SIZE_PRESETS.LARGE:
        return 'vinasub-size-large';
      case FONT_SIZE_PRESETS.EXTRA_LARGE:
        return 'vinasub-size-extra-large';
      case FONT_SIZE_PRESETS.MEDIUM:
      default:
        return 'vinasub-size-medium';
    }
  }

  class SubtitleOverlay {
    /**
     * @param {Object} [options]
     * @param {Object} [options.settings] - Cấu hình `UserSettings` khởi tạo
     * @param {(nextState: { enabled: boolean, displayMode: string }) => void} [options.onQuickToggleMode]
     * @param {(nextVoiceState: { enabled: boolean, voiceoverEnabled: boolean }) => void} [options.onQuickToggleVoiceover]
     */
    constructor(options) {
      const opts = options || {};
      this.settings = Object.assign({}, DEFAULT_SETTINGS, opts.settings || {});
      this.onQuickToggleMode =
        typeof opts.onQuickToggleMode === 'function' ? opts.onQuickToggleMode : null;
      this.onQuickToggleVoiceover =
        typeof opts.onQuickToggleVoiceover === 'function'
          ? opts.onQuickToggleVoiceover
          : null;

      this.sessionState = SESSION_STATES.IDLE;
      this.currentSegment = null;

      this.playerEl = null;
      this.rootEl = null;
      this.toastEl = null;
      this.toastDotEl = null;
      this.toastTextEl = null;
      this.boxEl = null;
      this.viLineEl = null;
      this.origLineEl = null;

      // Nút điều khiển phụ đề trên thanh YouTube Player (.ytp-right-controls)
      this.controlBtnEl = null;
      this.controlBadgeEl = null;

      // Nút điều khiển lồng tiếng ("🔊 Thuyết minh") trên thanh YouTube Player
      this.voiceBtnEl = null;
      this.voiceLabelEl = null;
      this.voiceBadgeEl = null;

      this._toastTimer = null;
      this._boundOnControlClick = this._onControlClick.bind(this);
      this._boundOnVoiceControlClick = this._onVoiceControlClick.bind(this);
    }

    /**
     * Tìm phần tử YouTube Player (`#movie_player` hoặc `.html5-video-player`) và gắn Overlay + Cụm nút điều khiển vào.
     * @returns {boolean}
     */
    mount() {
      if (typeof document === 'undefined') {
        return false;
      }

      const player =
        document.getElementById('movie_player') ||
        document.querySelector('.html5-video-player') ||
        document.querySelector('[data-purpose="video-player"]') ||
        document.querySelector('.shaka-video-container') ||
        document.querySelector('[class*="video-player--container"]') ||
        document.querySelector('video')?.parentElement;

      if (!player) {
        return false;
      }

      // Đảm bảo container player trên Udemy có position != static để Overlay định vị chuẩn xác cả khi Fullscreen
      if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
        try {
          const computedPos = window.getComputedStyle(player).position;
          if (computedPos === 'static') {
            player.style.position = 'relative';
          }
        } catch (_e) {}
      }

      this.playerEl = player;

      if (!this.rootEl) {
        this._createOverlayDom();
      }

      if (this.rootEl.parentNode !== player) {
        player.appendChild(this.rootEl);
      }

      this._mountPlayerControlButton(player);
      this.applySettings(this.settings);
      return true;
    }

    /**
     * Khởi tạo cấu trúc DOM của Overlay hoàn toàn bằng `document.createElement` và `textContent` (Zero XSS).
     */
    _createOverlayDom() {
      const rootEl = document.createElement('div');
      rootEl.id = 'vinasub-overlay-root';
      rootEl.className = 'vinasub-overlay-root vinasub-is-empty';

      const toastEl = document.createElement('div');
      toastEl.className = 'vinasub-toast-banner vinasub-is-hidden';
      const toastDotEl = document.createElement('span');
      toastDotEl.className = 'vinasub-toast-dot';
      const toastTextEl = document.createElement('span');
      toastTextEl.className = 'vinasub-toast-text';
      toastEl.appendChild(toastDotEl);
      toastEl.appendChild(toastTextEl);

      const boxEl = document.createElement('div');
      boxEl.className = 'vinasub-subtitle-box';

      const viLineEl = document.createElement('div');
      viLineEl.className = 'vinasub-line vinasub-line-vi';

      const origLineEl = document.createElement('div');
      origLineEl.className = 'vinasub-line vinasub-line-orig';

      boxEl.appendChild(viLineEl);
      boxEl.appendChild(origLineEl);

      rootEl.appendChild(toastEl);
      rootEl.appendChild(boxEl);

      this.rootEl = rootEl;
      this.toastEl = toastEl;
      this.toastDotEl = toastDotEl;
      this.toastTextEl = toastTextEl;
      this.boxEl = boxEl;
      this.viLineEl = viLineEl;
      this.origLineEl = origLineEl;
    }

    /**
     * Gắn nút Phụ đề ("VinaSub") và nút Lồng tiếng ("🔊 Thuyết minh") vào `.ytp-right-controls` của YouTube Player.
     * @param {Element} player
     */
    _mountPlayerControlButton(player) {
      if (typeof document === 'undefined' || !player) {
        return;
      }

      const rightControls = player.querySelector('.ytp-right-controls');
      const isFloatingMode = !rightControls;
      let targetHost = rightControls;

      if (isFloatingMode) {
        let floatingBar = player.querySelector('#vinasub-floating-pill');
        if (!floatingBar) {
          floatingBar = document.createElement('div');
          floatingBar.id = 'vinasub-floating-pill';
          floatingBar.className = 'vinasub-floating-pill';
          player.appendChild(floatingBar);
        }
        targetHost = floatingBar;
      }

      const existingSubBtn = targetHost.querySelector('#vinasub-player-toggle-btn');
      const existingVoiceBtn = targetHost.querySelector('#vinasub-player-voiceover-btn');

      if (
        existingSubBtn &&
        existingVoiceBtn &&
        this.controlBtnEl === existingSubBtn &&
        this.voiceBtnEl === existingVoiceBtn
      ) {
        this._updateControlButtonState();
        return;
      }

      if (existingSubBtn && existingSubBtn.parentNode) {
        existingSubBtn.parentNode.removeChild(existingSubBtn);
      }
      if (existingVoiceBtn && existingVoiceBtn.parentNode) {
        existingVoiceBtn.parentNode.removeChild(existingVoiceBtn);
      }

      // 1. Tạo nút Phụ đề "IctuSubEdu"
      const btn = document.createElement('button');
      btn.id = 'vinasub-player-toggle-btn';
      btn.type = 'button';
      btn.className = isFloatingMode
        ? 'vinasub-player-btn vinasub-floating-btn vinasub-btn-active'
        : 'ytp-button vinasub-player-btn vinasub-btn-active';
      btn.setAttribute('aria-label', 'IctuSubEdu - Chuyển chế độ phụ đề tiếng Việt');

      const pill = document.createElement('span');
      pill.className = 'vinasub-player-btn-pill';

      const label = document.createElement('span');
      label.className = 'vinasub-player-btn-label';
      label.textContent = 'IctuSubEdu';

      const badge = document.createElement('span');
      badge.className = 'vinasub-player-btn-badge';
      badge.textContent = 'Song ngữ';

      pill.appendChild(label);
      pill.appendChild(badge);
      btn.appendChild(pill);
      btn.addEventListener('click', this._boundOnControlClick);

      // 2. Tạo nút Lồng tiếng Việt "🔊 Thuyết minh"
      const voiceBtn = document.createElement('button');
      voiceBtn.id = 'vinasub-player-voiceover-btn';
      voiceBtn.type = 'button';
      voiceBtn.className = isFloatingMode
        ? 'vinasub-player-btn vinasub-floating-btn vinasub-btn-voice-on'
        : 'ytp-button vinasub-player-btn vinasub-btn-voice-on';
      voiceBtn.setAttribute('aria-label', 'Bật hoặc tắt Lồng tiếng Việt (Thuyết minh tự động)');

      const voicePill = document.createElement('span');
      voicePill.className = 'vinasub-player-btn-pill';

      const voiceLabel = document.createElement('span');
      voiceLabel.className = 'vinasub-player-btn-label';
      voiceLabel.textContent = '🔊 Thuyết minh';

      const voiceBadge = document.createElement('span');
      voiceBadge.className = 'vinasub-player-btn-badge';
      voiceBadge.textContent = 'BẬT';

      voicePill.appendChild(voiceLabel);
      voicePill.appendChild(voiceBadge);
      voiceBtn.appendChild(voicePill);
      voiceBtn.addEventListener('click', this._boundOnVoiceControlClick);

      // Chèn cả 2 nút vào thanh điều khiển YouTube hoặc Floating Pill trên Udemy
      if (!isFloatingMode && targetHost.firstChild) {
        const anchor = targetHost.firstChild;
        targetHost.insertBefore(btn, anchor);
        targetHost.insertBefore(voiceBtn, anchor);
      } else {
        targetHost.appendChild(btn);
        targetHost.appendChild(voiceBtn);
      }

      this.controlBtnEl = btn;
      this.controlBadgeEl = badge;
      this.voiceBtnEl = voiceBtn;
      this.voiceLabelEl = voiceLabel;
      this.voiceBadgeEl = voiceBadge;

      this._updateControlButtonState();
    }

    /**
     * Xử lý sự kiện khi người dùng nhấn nút "VinaSub" (đổi chế độ phụ đề) trên thanh điều khiển YouTube Player.
     * @param {MouseEvent} event
     */
    _onControlClick(event) {
      if (event) {
        event.preventDefault();
        event.stopPropagation();
      }

      const next = getNextDisplayModeState(
        this.settings.displayMode,
        this.settings.enabled
      );

      this.applySettings(next);

      const presentation = getControlButtonPresentation(this.settings, this.sessionState);
      this.showToast(`IctuSubEdu - Phụ đề: ${presentation.badgeText}`, 'ready', 1800);

      if (this.onQuickToggleMode) {
        this.onQuickToggleMode(next);
      }
    }

    /**
     * Xử lý sự kiện khi người dùng nhấn nút "🔊 Thuyết minh" (Bật/Tắt lồng tiếng Việt) trên thanh điều khiển YouTube Player.
     * @param {MouseEvent} event
     */
    _onVoiceControlClick(event) {
      if (event) {
        event.preventDefault();
        event.stopPropagation();
      }

      const nextVoiceoverEnabled = !(
        Boolean(this.settings.enabled) && Boolean(this.settings.voiceoverEnabled)
      );
      const nextState = {
        enabled: true,
        voiceoverEnabled: nextVoiceoverEnabled
      };

      this.applySettings(nextState);

      this.showToast(
        nextVoiceoverEnabled
          ? '🔊 IctuSubEdu: Đã BẬT Lồng tiếng Việt (Thuyết minh)'
          : '🔇 IctuSubEdu: Đã TẮT Lồng tiếng Việt',
        'ready',
        2000
      );

      if (this.onQuickToggleVoiceover) {
        this.onQuickToggleVoiceover(nextState);
      }
    }

    /**
     * Cập nhật giao diện & badge của nút "VinaSub" và nút "🔊 Thuyết minh" trên thanh điều khiển.
     */
    _updateControlButtonState() {
      if (this.controlBtnEl && this.controlBadgeEl) {
        const pres = getControlButtonPresentation(this.settings, this.sessionState);
        this.controlBadgeEl.textContent = pres.badgeText;
        this.controlBtnEl.title = pres.tooltipText;
        this.controlBtnEl.setAttribute('aria-label', pres.tooltipText);

        this.controlBtnEl.classList.remove(
          'vinasub-btn-active',
          'vinasub-btn-translating',
          'vinasub-btn-off'
        );
        this.controlBtnEl.classList.add(pres.stateClass);
      }

      if (this.voiceBtnEl && this.voiceLabelEl && this.voiceBadgeEl) {
        const vPres = getVoiceoverButtonPresentation(this.settings);
        this.voiceLabelEl.textContent = vPres.labelText;
        this.voiceBadgeEl.textContent = vPres.badgeText;
        this.voiceBtnEl.title = vPres.tooltipText;
        this.voiceBtnEl.setAttribute('aria-label', vPres.tooltipText);

        this.voiceBtnEl.classList.remove(
          'vinasub-btn-voice-on',
          'vinasub-btn-off'
        );
        this.voiceBtnEl.classList.add(vPres.stateClass);
      }
    }

    /**
     * Cập nhật trạng thái phiên dịch (`DETECTING_CAPTIONS`, `TRANSLATING`, `READY`, `NO_CAPTIONS`, `ERROR`).
     * @param {string} state
     */
    setSessionState(state) {
      this.sessionState = state || SESSION_STATES.IDLE;
      this._updateControlButtonState();
    }

    /**
     * Hiển thị thông báo ngắn (Toast) ngay trên hộp phụ đề.
     * @param {string} messageVi
     * @param {'info'|'ready'|'error'} [variant='info']
     * @param {number} [durationMs=3000]
     */
    showToast(messageVi, variant, durationMs) {
      if (!this.toastEl || !this.toastTextEl) {
        this.mount();
      }
      if (!this.toastEl || !this.toastTextEl) {
        return;
      }

      if (this._toastTimer) {
        clearTimeout(this._toastTimer);
        this._toastTimer = null;
      }

      if (!messageVi) {
        this.toastEl.classList.add('vinasub-is-hidden');
        return;
      }

      this.toastTextEl.textContent = String(messageVi);
      this.toastEl.classList.remove(
        'vinasub-is-hidden',
        'vinasub-toast-error',
        'vinasub-toast-ready'
      );

      if (variant === 'error') {
        this.toastEl.classList.add('vinasub-toast-error');
      } else if (variant === 'ready') {
        this.toastEl.classList.add('vinasub-toast-ready');
      }

      const hideAfter = typeof durationMs === 'number' ? durationMs : 3000;
      if (hideAfter > 0) {
        this._toastTimer = setTimeout(() => {
          if (this.toastEl) {
            this.toastEl.classList.add('vinasub-is-hidden');
          }
        }, hideAfter);
      }
    }

    /**
     * Áp dụng ngay lập tức cấu hình `UserSettings`.
     * @param {Partial<Object>} partialSettings
     */
    applySettings(partialSettings) {
      if (partialSettings && typeof partialSettings === 'object') {
        this.settings = Object.assign({}, this.settings, partialSettings);
      }

      if (!this.rootEl || !this.boxEl) {
        this._updateControlButtonState();
        return;
      }

      const s = this.settings;

      this.rootEl.classList.remove(
        'vinasub-size-small',
        'vinasub-size-medium',
        'vinasub-size-large',
        'vinasub-size-extra-large',
        'vinasub-mode-original-only'
      );
      this.rootEl.classList.add(getFontSizeClass(s.fontSize));

      if (s.displayMode === DISPLAY_MODES.ORIGINAL_ONLY) {
        this.rootEl.classList.add('vinasub-mode-original-only');
      }

      const opacity =
        typeof s.backgroundOpacity === 'number' && !Number.isNaN(s.backgroundOpacity)
          ? Math.min(1, Math.max(0, s.backgroundOpacity))
          : 0.75;

      this.rootEl.style.setProperty('--vinasub-bg-opacity', String(opacity));
      this.rootEl.style.setProperty(
        '--vinasub-color-vi',
        s.textColorVi || DEFAULT_SETTINGS.textColorVi
      );
      this.rootEl.style.setProperty(
        '--vinasub-color-orig',
        s.textColorOriginal || DEFAULT_SETTINGS.textColorOriginal
      );

      if (this.viLineEl && this.origLineEl) {
        if (s.bilingualOrder === BILINGUAL_ORDERS.ORIG_TOP) {
          this.boxEl.appendChild(this.origLineEl);
          this.boxEl.appendChild(this.viLineEl);
        } else {
          this.boxEl.appendChild(this.viLineEl);
          this.boxEl.appendChild(this.origLineEl);
        }
      }

      if (!s.enabled || s.displayMode === DISPLAY_MODES.HIDDEN) {
        this.rootEl.classList.add('vinasub-is-hidden');
      } else {
        this.rootEl.classList.remove('vinasub-is-hidden');
      }

      this._updateControlButtonState();
      this.renderSegment(this.currentSegment);
    }

    /**
     * Hiển thị một `MergedSubtitleSegment` lên màn hình (hoặc ẩn hộp phụ đề nếu `segment === null`).
     * Chỉ dùng `textContent` để đảm bảo an toàn XSS 100%.
     * @param {Object|null} segment - Đối tượng `MergedSubtitleSegment`
     */
    renderSegment(segment) {
      this.currentSegment = segment || null;

      if (!this.rootEl || !this.boxEl || !this.viLineEl || !this.origLineEl) {
        if (!this.mount()) {
          return;
        }
      }

      const s = this.settings;

      if (!s.enabled || s.displayMode === DISPLAY_MODES.HIDDEN || !segment) {
        this.rootEl.classList.add('vinasub-is-empty');
        this.viLineEl.textContent = '';
        this.origLineEl.textContent = '';
        return;
      }

      const origText =
        typeof segment.originalText === 'string' ? segment.originalText.trim() : '';
      const viText =
        typeof segment.translatedText === 'string' ? segment.translatedText.trim() : '';

      if (!origText && !viText) {
        this.rootEl.classList.add('vinasub-is-empty');
        return;
      }

      let showVi = false;
      let showOrig = false;
      let viDisplayContent = '';
      let isViLoading = false;

      switch (s.displayMode) {
        case DISPLAY_MODES.BILINGUAL: {
          showOrig = Boolean(origText);
          if (viText) {
            showVi = true;
            viDisplayContent = viText;
          } else if (origText && segment.translationStatus !== 'FAILED') {
            showVi = true;
            viDisplayContent = 'Đang dịch…';
            isViLoading = true;
          } else {
            showVi = false;
          }
          break;
        }

        case DISPLAY_MODES.VI_ONLY: {
          showOrig = false;
          showVi = true;
          if (viText) {
            viDisplayContent = viText;
          } else {
            viDisplayContent = origText;
            isViLoading = segment.translationStatus !== 'FAILED';
          }
          break;
        }

        case DISPLAY_MODES.ORIGINAL_ONLY: {
          showVi = false;
          showOrig = Boolean(origText);
          break;
        }

        default:
          break;
      }

      if (!showVi && !showOrig) {
        this.rootEl.classList.add('vinasub-is-empty');
        return;
      }

      this.rootEl.classList.remove('vinasub-is-empty');

      if (showVi) {
        this.viLineEl.style.display = '';
        this.viLineEl.textContent = viDisplayContent;
        if (isViLoading) {
          this.viLineEl.classList.add('vinasub-line-loading');
        } else {
          this.viLineEl.classList.remove('vinasub-line-loading');
        }
      } else {
        this.viLineEl.style.display = 'none';
        this.viLineEl.textContent = '';
        this.viLineEl.classList.remove('vinasub-line-loading');
      }

      if (showOrig) {
        this.origLineEl.style.display = '';
        this.origLineEl.textContent = origText;
      } else {
        this.origLineEl.style.display = 'none';
        this.origLineEl.textContent = '';
      }
    }

    /**
     * Xóa nội dung phụ đề hiện tại trên màn hình.
     */
    clear() {
      this.currentSegment = null;
      if (this.viLineEl) {
        this.viLineEl.textContent = '';
      }
      if (this.origLineEl) {
        this.origLineEl.textContent = '';
      }
      if (this.rootEl) {
        this.rootEl.classList.add('vinasub-is-empty');
      }
    }

    /**
     * Gỡ bỏ hoàn toàn Overlay và các nút điều khiển khỏi DOM.
     */
    destroy() {
      if (this._toastTimer) {
        clearTimeout(this._toastTimer);
        this._toastTimer = null;
      }
      if (this.controlBtnEl) {
        this.controlBtnEl.removeEventListener('click', this._boundOnControlClick);
        if (this.controlBtnEl.parentNode) {
          this.controlBtnEl.parentNode.removeChild(this.controlBtnEl);
        }
        this.controlBtnEl = null;
        this.controlBadgeEl = null;
      }
      if (this.voiceBtnEl) {
        this.voiceBtnEl.removeEventListener('click', this._boundOnVoiceControlClick);
        if (this.voiceBtnEl.parentNode) {
          this.voiceBtnEl.parentNode.removeChild(this.voiceBtnEl);
        }
        this.voiceBtnEl = null;
        this.voiceLabelEl = null;
        this.voiceBadgeEl = null;
      }
      if (this.rootEl && this.rootEl.parentNode) {
        this.rootEl.parentNode.removeChild(this.rootEl);
      }
      this.rootEl = null;
      this.playerEl = null;
    }
  }

  root.VinaSubContent = root.VinaSubContent || {};
  root.VinaSubContent.SubtitleOverlay = SubtitleOverlay;
  root.VinaSubContent.getControlButtonPresentation = getControlButtonPresentation;
  root.VinaSubContent.getVoiceoverButtonPresentation =
    getVoiceoverButtonPresentation;
  root.VinaSubContent.getNextDisplayModeState = getNextDisplayModeState;
  root.VinaSubContent.getFontSizeClass = getFontSizeClass;

  if (typeof module !== 'undefined' && module && module.exports) {
    module.exports = {
      SubtitleOverlay,
      getControlButtonPresentation,
      getVoiceoverButtonPresentation,
      getNextDisplayModeState,
      getFontSizeClass
    };
  }
})(typeof globalThis !== 'undefined' ? globalThis : typeof self !== 'undefined' ? self : this);
