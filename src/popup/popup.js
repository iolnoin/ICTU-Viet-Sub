/**
 * @fileoverview IctuSubEdu Popup Controller (Manifest V3 - ES Module)
 *
 * Phụ trách:
 * - Đồng bộ hóa cài đặt 2 chiều tức thì (< 50ms) với Background & Content Script
 * - Hiển thị Thẻ trạng thái video trực tiếp & thanh tiến độ dịch theo thời gian thực
 * - Cập nhật khung Xem trước phụ đề trực tiếp (Live Subtitle Preview Box)
 * - Quản lý kiểm tra kết nối AI, thống kê/xóa bộ nhớ đệm và khôi phục mặc định
 * - Tuân thủ nghiêm ngặt CSP Manifest V3 (không inline script, không dùng innerHTML với dữ liệu động)
 */

import {
  DISPLAY_MODES,
  BILINGUAL_ORDERS,
  TRANSLATION_STYLES,
  TRANSLATION_PROVIDERS,
  FONT_SIZE_PRESETS,
  TTS_PROVIDERS,
  VOICE_GENDERS,
  SESSION_STATES,
  STORAGE_KEYS,
  MESSAGE_TYPES,
  ERROR_MESSAGES_VI,
  DEFAULT_SETTINGS,
  validateSettings,
  getSettings,
  saveSettings,
  resetSettings,
  sendRuntimeMessage
} from '../shared/contracts.esm.js';

// ============================================================================
// 1. BẢNG NHÃN HIỂN THỊ TIẾNG VIỆT THÂN THIỆN
// ============================================================================

const STYLE_SHORT_LABELS = Object.freeze({
  [TRANSLATION_STYLES.NATURAL]: 'Tự nhiên',
  [TRANSLATION_STYLES.TECHNICAL]: 'Công nghệ',
  [TRANSLATION_STYLES.ACADEMIC]: 'Học thuật',
  [TRANSLATION_STYLES.CASUAL]: 'Giải trí / Phim',
  [TRANSLATION_STYLES.LITERAL]: 'Dịch sát nghĩa'
});

const FONT_SIZE_LABELS = Object.freeze({
  [FONT_SIZE_PRESETS.SMALL]: 'Nhỏ (Gọn gàng)',
  [FONT_SIZE_PRESETS.MEDIUM]: 'Vừa (Mặc định)',
  [FONT_SIZE_PRESETS.LARGE]: 'Lớn (Dễ đọc)',
  [FONT_SIZE_PRESETS.EXTRA_LARGE]: 'Rất lớn (TV / Xa)'
});

const PREVIEW_FONT_SIZES = Object.freeze({
  [FONT_SIZE_PRESETS.SMALL]: { vi: '11.5px', orig: '10px' },
  [FONT_SIZE_PRESETS.MEDIUM]: { vi: '13px', orig: '11.2px' },
  [FONT_SIZE_PRESETS.LARGE]: { vi: '14.8px', orig: '12.4px' },
  [FONT_SIZE_PRESETS.EXTRA_LARGE]: { vi: '16.5px', orig: '13.5px' }
});

const PROVIDER_PILL_LABELS = Object.freeze({
  [TRANSLATION_PROVIDERS.FREE_GTX]: 'Miễn phí • Dùng ngay',
  [TRANSLATION_PROVIDERS.GEMINI]: 'Google Gemini AI',
  [TRANSLATION_PROVIDERS.OPENAI_COMPATIBLE]: 'OpenAI / Tùy chỉnh'
});

const FREE_AI_PRESETS = Object.freeze({
  GEMINI_FREE: Object.freeze({
    provider: TRANSLATION_PROVIDERS.GEMINI,
    aiModel: 'gemini-2.5-flash',
    customApiEndpoint: '',
    toastMessage: 'Đã bật preset Google Gemini 2.5 Flash (Miễn phí) — Dán API Key để sử dụng'
  }),
  GROQ_FREE: Object.freeze({
    provider: TRANSLATION_PROVIDERS.OPENAI_COMPATIBLE,
    aiModel: 'llama-3.3-70b-versatile',
    customApiEndpoint: 'https://api.groq.com/openai/v1/chat/completions',
    toastMessage: 'Đã bật preset Groq Llama 3.3 70B (Siêu tốc) — Dán API Key để sử dụng'
  })
});

const DISPLAY_MODE_CYCLE = Object.freeze([
  DISPLAY_MODES.BILINGUAL,
  DISPLAY_MODES.VI_ONLY,
  DISPLAY_MODES.ORIGINAL_ONLY,
  DISPLAY_MODES.HIDDEN
]);

const DISPLAY_MODE_NAMES_VI = Object.freeze({
  [DISPLAY_MODES.BILINGUAL]: 'Song ngữ (Tiếng Việt + Gốc)',
  [DISPLAY_MODES.VI_ONLY]: 'Thuần Việt (Chỉ Tiếng Việt)',
  [DISPLAY_MODES.ORIGINAL_ONLY]: 'Chỉ câu gốc (Đã gộp gọn)',
  [DISPLAY_MODES.HIDDEN]: 'Tạm ẩn phụ đề'
});

/** Câu mẫu xem trước biến thiên theo văn phong để người dùng cảm nhận rõ sự khác biệt */
const PREVIEW_SAMPLES_BY_STYLE = Object.freeze({
  [TRANSLATION_STYLES.NATURAL]: {
    vi: 'Chào mọi người, hôm nay mình sẽ chia sẻ cách học hiệu quả mà không bị quá tải nhé.',
    orig: 'Hey everyone, today I will share how to learn effectively without getting overwhelmed.'
  },
  [TRANSLATION_STYLES.TECHNICAL]: {
    vi: 'Khi triển khai kiến trúc Microservices, chúng ta cần tối ưu latency tại tầng API Gateway.',
    orig: 'When deploying Microservices architecture, we need to optimize latency at the API Gateway layer.'
  },
  [TRANSLATION_STYLES.ACADEMIC]: {
    vi: 'Nghiên cứu này chứng minh mối tương quan chặt chẽ giữa giấc ngủ sâu và trí nhớ dài hạn.',
    orig: 'This study demonstrates a strong correlation between deep sleep and long-term memory.'
  },
  [TRANSLATION_STYLES.CASUAL]: {
    vi: 'Trời ơi khúc này đỉnh thực sự luôn á, xem mà nổi hết cả da gà!',
    orig: 'Oh my gosh, this part is absolutely insane, watching it gives me total goosebumps!'
  },
  [TRANSLATION_STYLES.LITERAL]: {
    vi: 'Hành trình một ngàn dặm bắt đầu cùng với một bước chân duy nhất.',
    orig: 'A journey of a thousand miles begins with a single step.'
  }
});

// ============================================================================
// 2. TRẠNG THÁI NỘI BỘ CỦA POPUP
// ============================================================================

/** @type {import('../shared/contracts.js').UserSettings} */
let currentSettings = Object.assign({}, DEFAULT_SETTINGS);

/** @type {number | null} */
let activeYoutubeTabId = null;

/** @type {number | null} */
let textInputDebounceTimer = null;

/** @type {number | null} */
let appearanceDebounceTimer = null;

/** @type {number | null} */
let toastTimeoutId = null;

/** @type {HTMLAudioElement | null} */
let activeSampleAudio = null;

// ============================================================================
// 3. TRUY VẤN DOM ELEMENTS
// ============================================================================

const dom = {
  appShell: document.getElementById('appShell'),
  masterEnabledToggle: document.getElementById('masterEnabledToggle'),
  masterToggleText: document.getElementById('masterToggleText'),

  // Live Status Card
  statusBadge: document.getElementById('statusBadge'),
  statusBadgeText: document.getElementById('statusBadgeText'),
  sourceLangPill: document.getElementById('sourceLangPill'),
  videoTitleText: document.getElementById('videoTitleText'),
  progressLabel: document.getElementById('progressLabel'),
  progressNumbers: document.getElementById('progressNumbers'),
  progressBarTrack: document.getElementById('progressBarTrack'),
  progressBarFill: document.getElementById('progressBarFill'),
  statusAlertBox: document.getElementById('statusAlertBox'),
  statusAlertText: document.getElementById('statusAlertText'),
  btnForceReload: document.getElementById('btnForceReload'),
  btnQuickToggleMode: document.getElementById('btnQuickToggleMode'),

  // Khu vực 1: Display Mode
  displayModeGroup: document.getElementById('displayModeGroup'),

  // Khu vực Lồng Tiếng Việt (Voiceover / Thuyết Minh Tự Động)
  voiceoverSection: document.getElementById('voiceoverSection'),
  voiceoverStatusBadge: document.getElementById('voiceoverStatusBadge'),
  voiceoverEnabledToggle: document.getElementById('voiceoverEnabledToggle'),
  voiceoverBody: document.getElementById('voiceoverBody'),
  ttsProviderGroup: document.getElementById('ttsProviderGroup'),
  voiceGenderGroup: document.getElementById('voiceGenderGroup'),
  voiceSpeedSlider: document.getElementById('voiceSpeedSlider'),
  voiceSpeedValueLabel: document.getElementById('voiceSpeedValueLabel'),
  chkAutoFitVoiceSpeed: document.getElementById('chkAutoFitVoiceSpeed'),
  chkSmartTailFinish: document.getElementById('chkSmartTailFinish'),
  chkNormalizeTechPronunciation: document.getElementById('chkNormalizeTechPronunciation'),
  voiceVolumeSlider: document.getElementById('voiceVolumeSlider'),
  voiceVolumeValueLabel: document.getElementById('voiceVolumeValueLabel'),
  chkDuckingEnabled: document.getElementById('chkDuckingEnabled'),
  originalVolumeBlock: document.getElementById('originalVolumeBlock'),
  originalVideoVolumeSlider: document.getElementById('originalVideoVolumeSlider'),
  originalVideoVolumeValueLabel: document.getElementById('originalVideoVolumeValueLabel'),
  btnTestVoiceover: document.getElementById('btnTestVoiceover'),
  btnTestVoiceoverLabel: document.getElementById('btnTestVoiceoverLabel'),
  testVoiceoverResult: document.getElementById('testVoiceoverResult'),

  // Khu vực 2: Translation Style
  activeStyleBadge: document.getElementById('activeStyleBadge'),
  translationStyleGroup: document.getElementById('translationStyleGroup'),

  // Khu vực 3: Appearance & Live Preview
  previewSubtitleBox: document.getElementById('previewSubtitleBox'),
  previewLineVi: document.getElementById('previewLineVi'),
  previewLineOrig: document.getElementById('previewLineOrig'),
  fontSizeValueLabel: document.getElementById('fontSizeValueLabel'),
  fontSizeGroup: document.getElementById('fontSizeGroup'),
  bilingualOrderGroup: document.getElementById('bilingualOrderGroup'),
  opacitySlider: document.getElementById('opacitySlider'),
  opacityValueLabel: document.getElementById('opacityValueLabel'),
  colorPickerVi: document.getElementById('colorPickerVi'),
  colorSwatchesVi: document.getElementById('colorSwatchesVi'),
  colorPickerOrig: document.getElementById('colorPickerOrig'),
  colorSwatchesOrig: document.getElementById('colorSwatchesOrig'),
  chkHideNativeCaptions: document.getElementById('chkHideNativeCaptions'),

  // Khu vực 4: AI Provider & Config
  aiProviderAccordion: document.getElementById('aiProviderAccordion'),
  activeProviderPill: document.getElementById('activeProviderPill'),
  freeAiPresetsBox: document.getElementById('freeAiPresetsBox'),
  freeAiPresetGroup: document.getElementById('freeAiPresetGroup'),
  btnPresetGeminiFree: document.getElementById('btnPresetGeminiFree'),
  btnPresetGroqFree: document.getElementById('btnPresetGroqFree'),
  providerGroup: document.getElementById('providerGroup'),
  aiConfigPanel: document.getElementById('aiConfigPanel'),
  inputAiModel: document.getElementById('inputAiModel'),
  modelPresetsGroup: document.getElementById('modelPresetsGroup'),
  inputApiKey: document.getElementById('inputApiKey'),
  btnToggleApiKeyVisibility: document.getElementById('btnToggleApiKeyVisibility'),
  apiKeyVisibilityLabel: document.getElementById('apiKeyVisibilityLabel'),
  aiKeyHelperBox: document.getElementById('aiKeyHelperBox'),
  linkGeminiFreeKey: document.getElementById('linkGeminiFreeKey'),
  linkGroqFreeKey: document.getElementById('linkGroqFreeKey'),
  customEndpointGroup: document.getElementById('customEndpointGroup'),
  inputCustomEndpoint: document.getElementById('inputCustomEndpoint'),
  btnTestProviderConnection: document.getElementById('btnTestProviderConnection'),
  testBtnLabel: document.getElementById('testBtnLabel'),
  testConnectionResult: document.getElementById('testConnectionResult'),

  // Footer
  cacheStatsText: document.getElementById('cacheStatsText'),
  btnClearCache: document.getElementById('btnClearCache'),
  btnResetSettings: document.getElementById('btnResetSettings'),
  toastFeedback: document.getElementById('toastFeedback')
};

// ============================================================================
// 4. HELPER GIAO TIẾP TAB & BACKGROUND
// ============================================================================

/**
 * Tìm tab đang mở ở cửa sổ hiện tại và kiểm tra xem có phải trang YouTube hay không.
 * @returns {Promise<chrome.tabs.Tab | null>}
 */
async function findActiveTab() {
  if (typeof chrome === 'undefined' || !chrome.tabs || typeof chrome.tabs.query !== 'function') {
    return null;
  }
  return new Promise((resolve) => {
    try {
      chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
        if (chrome.runtime && chrome.runtime.lastError) {
          resolve(null);
          return;
        }
        resolve(tabs && tabs.length > 0 ? tabs[0] : null);
      });
    } catch (_err) {
      resolve(null);
    }
  });
}

/**
 * Kiểm tra một URL có phải là trang học tập được hỗ trợ (YouTube, Udemy, Udemy Business) hay không.
 * @param {string} [url]
 * @returns {boolean}
 */
function isYoutubeUrl(url) {
  if (typeof url !== 'string') {
    return false;
  }
  return /^https:\/\/([a-z0-9-]+\.)?(youtube\.com|udemy\.com|udemybusiness\.com)\//i.test(url);
}

/**
 * Gửi message trực tiếp tới Content Script trên tab YouTube đang mở.
 * @param {number} tabId
 * @param {string} type
 * @param {any} [payload]
 * @returns {Promise<any>}
 */
async function sendTabMessageSafe(tabId, type, payload) {
  if (
    !tabId ||
    typeof chrome === 'undefined' ||
    !chrome.tabs ||
    typeof chrome.tabs.sendMessage !== 'function'
  ) {
    return null;
  }

  return new Promise((resolve) => {
    try {
      chrome.tabs.sendMessage(
        tabId,
        {
          type,
          payload: payload !== undefined ? payload : null,
          timestamp: Date.now()
        },
        (response) => {
          if (chrome.runtime && chrome.runtime.lastError) {
            resolve(null);
            return;
          }
          resolve(response || null);
        }
      );
    } catch (_err) {
      resolve(null);
    }
  });
}

/**
 * Hiển thị thông báo ngắn (Toast) ở cuối Popup.
 * @param {string} messageVi
 */
function showToast(messageVi) {
  if (!dom.toastFeedback) {
    return;
  }
  dom.toastFeedback.textContent = messageVi;
  dom.toastFeedback.hidden = false;

  if (toastTimeoutId) {
    clearTimeout(toastTimeoutId);
  }
  toastTimeoutId = window.setTimeout(() => {
    dom.toastFeedback.hidden = true;
  }, 2400);
}

// ============================================================================
// 5. RENDER GIAO DIỆN TỪ CÀI ĐẶT & KHUNG XEM TRƯỚC TRỰC TIẾP
// ============================================================================

/**
 * Cập nhật trạng thái active cho một nhóm nút chọn (radio buttons / segmented pills).
 * @param {HTMLElement | null} container
 * @param {string} dataAttr
 * @param {string} activeValue
 */
function updateRadioGroupUI(container, dataAttr, activeValue) {
  if (!container) {
    return;
  }
  const buttons = container.querySelectorAll(`[${dataAttr}]`);
  buttons.forEach((btn) => {
    const val = btn.getAttribute(dataAttr);
    const isMatched = val === activeValue;
    btn.classList.toggle('is-active', isMatched);
    btn.setAttribute('aria-checked', isMatched ? 'true' : 'false');
  });
}

/**
 * Cập nhật Khung Xem Trước Phụ Đề Trực Tiếp (Live Subtitle Preview Box)
 * theo đúng cài đặt hiện tại của người dùng.
 * @param {import('../shared/contracts.js').UserSettings} settings
 */
function renderLiveSubtitlePreview(settings) {
  if (!dom.previewSubtitleBox || !dom.previewLineVi || !dom.previewLineOrig) {
    return;
  }

  // Nội dung câu mẫu theo văn phong đang chọn
  const sample =
    PREVIEW_SAMPLES_BY_STYLE[settings.style] || PREVIEW_SAMPLES_BY_STYLE[TRANSLATION_STYLES.NATURAL];
  dom.previewLineVi.textContent = sample.vi;
  dom.previewLineOrig.textContent = sample.orig;

  // Màu sắc chữ
  dom.previewLineVi.style.color = settings.textColorVi;
  dom.previewLineOrig.style.color = settings.textColorOriginal;

  // Kích thước chữ tỉ lệ trong khung preview
  const fontPreset =
    PREVIEW_FONT_SIZES[settings.fontSize] || PREVIEW_FONT_SIZES[FONT_SIZE_PRESETS.MEDIUM];
  dom.previewLineVi.style.fontSize = fontPreset.vi;
  dom.previewLineOrig.style.fontSize = fontPreset.orig;

  // Độ mờ nền hộp phụ đề
  const alpha = Math.min(1, Math.max(0, Number(settings.backgroundOpacity ?? 0.75)));
  dom.previewSubtitleBox.style.backgroundColor = `rgba(12, 14, 20, ${alpha})`;

  // Thứ tự dòng song ngữ (VI_TOP vs ORIG_TOP)
  if (settings.bilingualOrder === BILINGUAL_ORDERS.ORIG_TOP) {
    dom.previewSubtitleBox.style.flexDirection = 'column-reverse';
  } else {
    dom.previewSubtitleBox.style.flexDirection = 'column';
  }

  // Ẩn/hiện từng dòng theo Chế độ hiển thị & Master Toggle
  if (!settings.enabled || settings.displayMode === DISPLAY_MODES.HIDDEN) {
    dom.previewLineVi.hidden = false;
    dom.previewLineOrig.hidden = true;
    dom.previewLineVi.textContent = settings.enabled
      ? 'Đang ở chế độ "Tạm ẩn" — Phụ đề được ẩn trên video'
      : 'Phụ đề IctuSubEdu đang TẮT — Gạt nút BẬT ở góc trên để kích hoạt';
    dom.previewLineVi.style.opacity = '0.65';
    return;
  }

  dom.previewLineVi.style.opacity = '1';

  if (settings.displayMode === DISPLAY_MODES.BILINGUAL) {
    dom.previewLineVi.hidden = false;
    dom.previewLineOrig.hidden = false;
  } else if (settings.displayMode === DISPLAY_MODES.VI_ONLY) {
    dom.previewLineVi.hidden = false;
    dom.previewLineOrig.hidden = true;
  } else if (settings.displayMode === DISPLAY_MODES.ORIGINAL_ONLY) {
    dom.previewLineVi.hidden = true;
    dom.previewLineOrig.hidden = false;
  }
}

/**
 * Đổ toàn bộ dữ liệu `UserSettings` lên giao diện Popup.
 * @param {import('../shared/contracts.js').UserSettings} settings
 */
function renderSettingsToUI(settings) {
  currentSettings = validateSettings(settings, DEFAULT_SETTINGS);

  // Master Toggle
  if (dom.masterEnabledToggle) {
    dom.masterEnabledToggle.checked = currentSettings.enabled;
  }
  if (dom.masterToggleText) {
    dom.masterToggleText.textContent = currentSettings.enabled ? 'BẬT' : 'TẮT';
  }
  if (dom.appShell) {
    dom.appShell.classList.toggle('is-disabled', !currentSettings.enabled);
  }

  // Khu vực 1: Chế độ hiển thị
  updateRadioGroupUI(dom.displayModeGroup, 'data-display-mode', currentSettings.displayMode);

  // Khu vực Lồng Tiếng Việt (Voiceover / Thuyết Minh Tự Động)
  const isVoiceoverOn = Boolean(currentSettings.voiceoverEnabled);
  if (dom.voiceoverEnabledToggle) {
    dom.voiceoverEnabledToggle.checked = isVoiceoverOn;
  }
  if (dom.voiceoverStatusBadge) {
    dom.voiceoverStatusBadge.textContent = isVoiceoverOn
      ? 'Đang bật thuyết minh'
      : 'Chỉ hiện phụ đề';
    dom.voiceoverStatusBadge.classList.toggle('is-active', isVoiceoverOn);
  }
  if (dom.voiceoverBody) {
    dom.voiceoverBody.classList.toggle('is-muted', !isVoiceoverOn);
  }

  updateRadioGroupUI(dom.ttsProviderGroup, 'data-tts-provider', currentSettings.ttsProvider);
  updateRadioGroupUI(dom.voiceGenderGroup, 'data-voice-gender', currentSettings.voiceGender);

  const speedVal = Number(currentSettings.voiceSpeed ?? 1.05);
  if (dom.voiceSpeedSlider) {
    dom.voiceSpeedSlider.value = String(speedVal);
  }
  if (dom.voiceSpeedValueLabel) {
    dom.voiceSpeedValueLabel.textContent = `${speedVal.toFixed(2).replace(/\.00$/, '.0').replace(/(\.\d)0$/, '$1')}x`;
  }

  if (dom.chkAutoFitVoiceSpeed) {
    dom.chkAutoFitVoiceSpeed.checked = Boolean(currentSettings.autoFitVoiceSpeed);
  }
  if (dom.chkSmartTailFinish) {
    dom.chkSmartTailFinish.checked = Boolean(currentSettings.smartTailFinish);
  }
  if (dom.chkNormalizeTechPronunciation) {
    dom.chkNormalizeTechPronunciation.checked = Boolean(
      currentSettings.normalizeTechPronunciation
    );
  }

  const voiceVolPercent = Math.round(Number(currentSettings.voiceVolume ?? 1.0) * 100);
  if (dom.voiceVolumeSlider) {
    dom.voiceVolumeSlider.value = String(voiceVolPercent);
  }
  if (dom.voiceVolumeValueLabel) {
    dom.voiceVolumeValueLabel.textContent = `${voiceVolPercent}%`;
  }

  const isDuckingOn = Boolean(currentSettings.duckingEnabled);
  if (dom.chkDuckingEnabled) {
    dom.chkDuckingEnabled.checked = isDuckingOn;
  }
  if (dom.originalVolumeBlock) {
    dom.originalVolumeBlock.style.opacity = isDuckingOn ? '1' : '0.45';
  }

  const origVolPercent = Math.round(Number(currentSettings.originalVideoVolume ?? 0.22) * 100);
  if (dom.originalVideoVolumeSlider) {
    dom.originalVideoVolumeSlider.value = String(origVolPercent);
  }
  if (dom.originalVideoVolumeValueLabel) {
    dom.originalVideoVolumeValueLabel.textContent = `${origVolPercent}%`;
  }

  // Khu vực 2: Văn phong Tiếng Việt
  updateRadioGroupUI(dom.translationStyleGroup, 'data-style', currentSettings.style);
  if (dom.activeStyleBadge) {
    dom.activeStyleBadge.textContent =
      STYLE_SHORT_LABELS[currentSettings.style] || 'Tự nhiên';
  }

  // Khu vực 3: Kích cỡ chữ, Thứ tự song ngữ, Độ mờ nền, Màu chữ, Checkbox
  updateRadioGroupUI(dom.fontSizeGroup, 'data-font-size', currentSettings.fontSize);
  if (dom.fontSizeValueLabel) {
    dom.fontSizeValueLabel.textContent =
      FONT_SIZE_LABELS[currentSettings.fontSize] || FONT_SIZE_LABELS[FONT_SIZE_PRESETS.MEDIUM];
  }

  updateRadioGroupUI(
    dom.bilingualOrderGroup,
    'data-bilingual-order',
    currentSettings.bilingualOrder
  );

  const opacityPercent = Math.round(currentSettings.backgroundOpacity * 100);
  if (dom.opacitySlider) {
    dom.opacitySlider.value = String(opacityPercent);
  }
  if (dom.opacityValueLabel) {
    dom.opacityValueLabel.textContent = `${opacityPercent}%`;
  }

  if (dom.colorPickerVi) {
    dom.colorPickerVi.value = currentSettings.textColorVi;
  }
  updateRadioGroupUI(
    dom.colorSwatchesVi,
    'data-color-vi',
    currentSettings.textColorVi.toUpperCase()
  );

  if (dom.colorPickerOrig) {
    dom.colorPickerOrig.value = currentSettings.textColorOriginal;
  }
  updateRadioGroupUI(
    dom.colorSwatchesOrig,
    'data-color-orig',
    currentSettings.textColorOriginal.toUpperCase()
  );

  if (dom.chkHideNativeCaptions) {
    dom.chkHideNativeCaptions.checked = currentSettings.hideNativeYoutubeCaptions;
  }

  // Khu vực 4: Nguồn dịch & Cấu hình AI
  updateRadioGroupUI(dom.providerGroup, 'data-provider', currentSettings.provider);
  const normalizedEndpoint = (currentSettings.customApiEndpoint || '').trim().toLowerCase();
  const normalizedModel = (currentSettings.aiModel || '').trim().toLowerCase();
  const isGroqEndpoint = normalizedEndpoint.includes('api.groq.com');
  const isGeminiFreePreset =
    currentSettings.provider === TRANSLATION_PROVIDERS.GEMINI &&
    normalizedModel === 'gemini-2.5-flash' &&
    normalizedEndpoint === '';
  const isGroqFreePreset =
    currentSettings.provider === TRANSLATION_PROVIDERS.OPENAI_COMPATIBLE &&
    normalizedModel === 'llama-3.3-70b-versatile' &&
    isGroqEndpoint;

  if (dom.btnPresetGeminiFree) {
    dom.btnPresetGeminiFree.classList.toggle('is-active', isGeminiFreePreset);
    dom.btnPresetGeminiFree.setAttribute('aria-pressed', isGeminiFreePreset ? 'true' : 'false');
  }
  if (dom.btnPresetGroqFree) {
    dom.btnPresetGroqFree.classList.toggle('is-active', isGroqFreePreset);
    dom.btnPresetGroqFree.setAttribute('aria-pressed', isGroqFreePreset ? 'true' : 'false');
  }

  if (dom.activeProviderPill) {
    if (
      currentSettings.provider === TRANSLATION_PROVIDERS.OPENAI_COMPATIBLE &&
      isGroqEndpoint
    ) {
      dom.activeProviderPill.textContent = 'Groq Llama 3.3 • Siêu tốc';
    } else {
      dom.activeProviderPill.textContent =
        PROVIDER_PILL_LABELS[currentSettings.provider] ||
        PROVIDER_PILL_LABELS[TRANSLATION_PROVIDERS.FREE_GTX];
    }
  }

  const requiresAiConfig =
    currentSettings.provider === TRANSLATION_PROVIDERS.GEMINI ||
    currentSettings.provider === TRANSLATION_PROVIDERS.OPENAI_COMPATIBLE;

  if (dom.aiConfigPanel) {
    dom.aiConfigPanel.hidden = !requiresAiConfig;
  }
  if (dom.customEndpointGroup) {
    dom.customEndpointGroup.hidden =
      currentSettings.provider !== TRANSLATION_PROVIDERS.OPENAI_COMPATIBLE;
  }
  if (dom.aiKeyHelperBox) {
    dom.aiKeyHelperBox.hidden = !requiresAiConfig;
  }
  if (dom.linkGeminiFreeKey) {
    dom.linkGeminiFreeKey.hidden = currentSettings.provider !== TRANSLATION_PROVIDERS.GEMINI;
  }
  if (dom.linkGroqFreeKey) {
    dom.linkGroqFreeKey.hidden =
      currentSettings.provider !== TRANSLATION_PROVIDERS.OPENAI_COMPATIBLE;
  }

  if (dom.inputAiModel && document.activeElement !== dom.inputAiModel) {
    dom.inputAiModel.value = currentSettings.aiModel;
  }
  updateRadioGroupUI(dom.modelPresetsGroup, 'data-model-preset', currentSettings.aiModel);

  if (dom.inputApiKey && document.activeElement !== dom.inputApiKey) {
    dom.inputApiKey.value = currentSettings.apiKey;
  }
  if (dom.inputCustomEndpoint && document.activeElement !== dom.inputCustomEndpoint) {
    dom.inputCustomEndpoint.value = currentSettings.customApiEndpoint;
  }

  // Cập nhật khung Xem Trước Phụ Đề Trực Tiếp
  renderLiveSubtitlePreview(currentSettings);
}

// ============================================================================
// 6. ĐỒNG BỘ CÀI ĐẶT TỨC THÌ (< 50ms) TỚI CONTENT SCRIPT & BACKGROUND
// ============================================================================

/**
 * Tạo bản sao cài đặt đã lược bỏ `apiKey` để broadcast an toàn xuống Content Script của tab YouTube.
 * @param {import('../shared/contracts.js').UserSettings} settings
 * @returns {import('../shared/contracts.js').UserSettings}
 */
function stripApiKeyForTabBroadcast(settings) {
  return Object.assign({}, settings, { apiKey: '' });
}

/**
 * Thực thi đồng bộ cài đặt đã được validate tới Tab YouTube đang mở và Background Service Worker.
 * Chỉ fallback sang `saveSettings` cục bộ nếu `sendRuntimeMessage` không thành công, tránh ghi lặp 2 lần.
 * @param {import('../shared/contracts.js').UserSettings} nextSettings
 */
async function commitSettingsSync(nextSettings) {
  // 1. Phát trực tiếp `SETTINGS_CHANGED_BROADCAST` (đã ẩn apiKey) tới tab YouTube đang active (< 50ms)
  if (activeYoutubeTabId) {
    sendTabMessageSafe(
      activeYoutubeTabId,
      MESSAGE_TYPES.SETTINGS_CHANGED_BROADCAST,
      stripApiKeyForTabBroadcast(nextSettings)
    );
  }

  // 2. Gửi `UPDATE_SETTINGS` lên Background Service Worker để lưu vào storage và đồng bộ toàn cục
  const response = await sendRuntimeMessage(MESSAGE_TYPES.UPDATE_SETTINGS, nextSettings);
  if (response && response.ok && response.data && typeof response.data === 'object') {
    currentSettings = validateSettings(response.data, nextSettings);
    return;
  }

  // 3. Fallback lưu trực tiếp qua `saveSettings` nếu Background chưa phản hồi thành công
  try {
    await saveSettings(nextSettings);
  } catch (_err) {
    // Bỏ qua nếu môi trường test không có storage
  }
}

/**
 * Lưu thay đổi cài đặt vào Storage, báo cho Background và phát sóng trực tiếp tới tab YouTube đang mở.
 * @param {Partial<import('../shared/contracts.js').UserSettings>} partialSettings
 */
async function applySettingsChange(partialSettings) {
  if (appearanceDebounceTimer) {
    clearTimeout(appearanceDebounceTimer);
    appearanceDebounceTimer = null;
  }
  const nextSettings = validateSettings(partialSettings, currentSettings);
  renderSettingsToUI(nextSettings);
  await commitSettingsSync(nextSettings);
}

/**
 * Cập nhật giao diện và Khung Xem Trước Phụ Đề ngay lập tức (0ms, 60fps),
 * đồng thời debounce việc ghi Storage & gửi message để chống nghẽn khi kéo thanh trượt hoặc chọn màu.
 * @param {Partial<import('../shared/contracts.js').UserSettings>} partialSettings
 * @param {number} [delayMs=120]
 */
function applySettingsChangeDebounced(partialSettings, delayMs = 120) {
  currentSettings = validateSettings(partialSettings, currentSettings);
  renderSettingsToUI(currentSettings);

  if (appearanceDebounceTimer) {
    clearTimeout(appearanceDebounceTimer);
  }
  const snapshotSettings = Object.assign({}, currentSettings);
  appearanceDebounceTimer = window.setTimeout(() => {
    appearanceDebounceTimer = null;
    commitSettingsSync(snapshotSettings);
  }, delayMs);
}

// ============================================================================
// 7. RENDER THẺ TRẠNG THÁI VIDEO TRỰC TIẾP (LIVE VIDEO STATUS CARD)
// ============================================================================

/**
 * Giải mã trạng thái phiên dịch sang thông điệp tiếng Việt thân thiện cho người dùng phổ thông.
 * @param {import('../shared/contracts.js').VideoStateReportPayload | null} videoState
 * @returns {{badgeState: string, badgeText: string}}
 */
function resolveFriendlyStatusBadge(videoState) {
  if (!currentSettings.enabled) {
    return {
      badgeState: SESSION_STATES.IDLE,
      badgeText: 'Phụ đề IctuSubEdu đang tạm tắt'
    };
  }

  if (!videoState || !videoState.videoId) {
    return {
      badgeState: SESSION_STATES.IDLE,
      badgeText: 'Hãy mở một video YouTube để bắt đầu'
    };
  }

  switch (videoState.state) {
    case SESSION_STATES.DETECTING_CAPTIONS:
      return {
        badgeState: SESSION_STATES.DETECTING_CAPTIONS,
        badgeText: 'Đang nhận diện phụ đề gốc...'
      };
    case SESSION_STATES.MERGING_SENTENCES:
      return {
        badgeState: SESSION_STATES.MERGING_SENTENCES,
        badgeText: 'Đang gộp câu thông minh'
      };
    case SESSION_STATES.TRANSLATING:
      return {
        badgeState: SESSION_STATES.TRANSLATING,
        badgeText: 'Đang dịch mượt mà'
      };
    case SESSION_STATES.READY:
      return {
        badgeState: SESSION_STATES.READY,
        badgeText: 'Đang dịch mượt mà'
      };
    case SESSION_STATES.NO_CAPTIONS:
      return {
        badgeState: SESSION_STATES.NO_CAPTIONS,
        badgeText: 'Video chưa có phụ đề gốc'
      };
    case SESSION_STATES.ERROR:
      return {
        badgeState: SESSION_STATES.ERROR,
        badgeText: 'Tạm gián đoạn phụ đề'
      };
    default:
      return {
        badgeState: SESSION_STATES.IDLE,
        badgeText: 'Hãy mở một video YouTube để bắt đầu'
      };
  }
}

/**
 * Cập nhật giao diện Thẻ Trạng Thái Video Trực Tiếp.
 * @param {import('../shared/contracts.js').VideoStateReportPayload | null} videoState
 */
function renderVideoStateCard(videoState) {
  const { badgeState, badgeText } = resolveFriendlyStatusBadge(videoState);

  if (dom.statusBadge) {
    dom.statusBadge.setAttribute('data-state', badgeState);
  }
  if (dom.statusBadgeText) {
    dom.statusBadgeText.textContent = badgeText;
  }

  const hasActiveVideo = Boolean(videoState && videoState.videoId);

  // Tiêu đề video
  if (dom.videoTitleText) {
    if (hasActiveVideo) {
      dom.videoTitleText.textContent =
        videoState.videoTitle && videoState.videoTitle.trim().length > 0
          ? videoState.videoTitle.trim()
          : `Đang xem video YouTube (${videoState.videoId})`;
    } else {
      dom.videoTitleText.textContent = 'Hãy mở một video trên YouTube để trải nghiệm phụ đề tiếng Việt';
    }
  }

  // Ngôn ngữ gốc
  if (dom.sourceLangPill) {
    const langDisplay =
      (videoState && (videoState.sourceLanguageName || videoState.sourceLanguageCode)) || '';
    if (hasActiveVideo && langDisplay) {
      dom.sourceLangPill.hidden = false;
      dom.sourceLangPill.textContent = `Gốc: ${langDisplay}`;
    } else {
      dom.sourceLangPill.hidden = true;
    }
  }

  // Tiến độ dịch (translatedSegmentsCount / totalMergedSegments)
  const totalSegments = Math.max(0, Number((videoState && videoState.totalMergedSegments) || 0));
  const translatedCount = Math.min(
    totalSegments,
    Math.max(0, Number((videoState && videoState.translatedSegmentsCount) || 0))
  );
  const percent =
    totalSegments > 0 ? Math.min(100, Math.round((translatedCount / totalSegments) * 100)) : 0;

  if (dom.progressNumbers) {
    dom.progressNumbers.textContent = `${translatedCount} / ${totalSegments} câu (${percent}%)`;
  }
  if (dom.progressBarFill) {
    dom.progressBarFill.style.width = `${percent}%`;
  }
  if (dom.progressBarTrack) {
    dom.progressBarTrack.setAttribute('aria-valuenow', String(percent));
  }

  // Hiển thị cảnh báo lỗi hoặc thông báo fallback thân thiện nếu có
  if (dom.statusAlertBox && dom.statusAlertText) {
    let alertMsg = '';
    if (videoState && videoState.errorMessageVi) {
      alertMsg = videoState.errorMessageVi;
    } else if (videoState && videoState.errorCode && ERROR_MESSAGES_VI[videoState.errorCode]) {
      alertMsg = ERROR_MESSAGES_VI[videoState.errorCode];
    } else if (videoState && videoState.usingFallback) {
      alertMsg =
        'Đang tự động dùng chế độ Dịch Miễn Phí dự phòng để đảm bảo phụ đề không bị gián đoạn.';
    }

    if (alertMsg) {
      dom.statusAlertText.textContent = alertMsg;
      dom.statusAlertBox.hidden = false;
    } else {
      dom.statusAlertBox.hidden = true;
    }
  }
}

/**
 * Truy vấn trạng thái video hiện tại từ Tab YouTube đang mở (kèm fallback qua Background & Storage).
 */
async function refreshActiveVideoState() {
  const activeTab = await findActiveTab();
  if (activeTab && activeTab.id && isYoutubeUrl(activeTab.url)) {
    activeYoutubeTabId = activeTab.id;

    // 1. Ưu tiên hỏi trực tiếp Content Script của tab YouTube đang active
    const tabRes = await sendTabMessageSafe(
      activeYoutubeTabId,
      MESSAGE_TYPES.GET_ACTIVE_VIDEO_STATE
    );
    if (tabRes) {
      const stateData = tabRes.data !== undefined ? tabRes.data : tabRes;
      if (stateData && typeof stateData === 'object' && 'state' in stateData) {
        renderVideoStateCard(stateData);
        return;
      }
    }
  } else {
    activeYoutubeTabId = null;
  }

  // 2. Fallback hỏi Background Service Worker
  const bgRes = await sendRuntimeMessage(MESSAGE_TYPES.GET_ACTIVE_VIDEO_STATE, {
    tabId: activeYoutubeTabId
  });
  if (bgRes && bgRes.ok && bgRes.data && typeof bgRes.data === 'object') {
    renderVideoStateCard(bgRes.data);
    return;
  }

  // 3. Fallback đọc trạng thái gần nhất trong `chrome.storage.local` nếu đang ở tab YouTube
  if (
    activeYoutubeTabId &&
    typeof chrome !== 'undefined' &&
    chrome.storage &&
    chrome.storage.local
  ) {
    chrome.storage.local.get([STORAGE_KEYS.LAST_VIDEO_STATE], (res) => {
      const storedState = res && res[STORAGE_KEYS.LAST_VIDEO_STATE];
      if (storedState && typeof storedState === 'object') {
        renderVideoStateCard(storedState);
      } else {
        renderVideoStateCard(null);
      }
    });
    return;
  }

  renderVideoStateCard(null);
}

// ============================================================================
// 8. QUẢN LÝ THỐNG KÊ BỘ NHỚ ĐỆM (CACHE STATS)
// ============================================================================

/**
 * Hiển thị số lượng video đã lưu trong bộ nhớ đệm một cách an toàn (không dùng innerHTML).
 * @param {import('../shared/contracts.js').CacheStatsPayload | null} stats
 */
function renderCacheStats(stats) {
  if (!dom.cacheStatsText) {
    return;
  }
  const videosCount = Math.max(0, Number((stats && stats.cachedVideosCount) || 0));
  const segmentsCount = Math.max(0, Number((stats && stats.totalCachedSegments) || 0));

  dom.cacheStatsText.textContent = '';
  const prefix = document.createTextNode('Bộ nhớ đệm: ');
  const strong = document.createElement('strong');
  strong.textContent =
    segmentsCount > 0 ? `${videosCount} video (${segmentsCount} câu)` : `${videosCount} video`;
  const suffix = document.createTextNode(' đã lưu');

  dom.cacheStatsText.appendChild(prefix);
  dom.cacheStatsText.appendChild(strong);
  dom.cacheStatsText.appendChild(suffix);
}

/**
 * Tải thông tin bộ nhớ đệm từ Background Service Worker.
 */
async function refreshCacheStats() {
  const res = await sendRuntimeMessage(MESSAGE_TYPES.GET_CACHE_STATS);
  if (res && res.ok && res.data) {
    renderCacheStats(res.data);
  } else {
    renderCacheStats({
      cachedVideosCount: 0,
      totalCachedSegments: 0,
      approximateBytes: 0,
      maxVideosLimit: 50
    });
  }
}

// ============================================================================
// 9. ĐĂNG KÝ SỰ KIỆN TƯƠNG TÁC NGƯỜI DÙNG (EVENT LISTENERS)
// ============================================================================

function bindUIEvents() {
  // 1. Nút Gạt Tổng (Master Toggle)
  if (dom.masterEnabledToggle) {
    dom.masterEnabledToggle.addEventListener('change', () => {
      const enabled = Boolean(dom.masterEnabledToggle.checked);
      applySettingsChange({ enabled });
      renderVideoStateCard(null);
      refreshActiveVideoState();
      showToast(enabled ? 'Đã bật phụ đề IctuSubEdu' : 'Đã tạm tắt phụ đề IctuSubEdu');
    });
  }

  // 2. Hai nút thao tác nhanh trên thẻ trạng thái
  if (dom.btnForceReload) {
    dom.btnForceReload.addEventListener('click', async () => {
      if (activeYoutubeTabId) {
        await sendTabMessageSafe(activeYoutubeTabId, MESSAGE_TYPES.FORCE_RELOAD_SUBTITLES);
      }
      await sendRuntimeMessage(MESSAGE_TYPES.FORCE_RELOAD_SUBTITLES, {
        tabId: activeYoutubeTabId
      });
      showToast('Đang tải lại và chuẩn hóa phụ đề...');
      window.setTimeout(refreshActiveVideoState, 250);
    });
  }

  if (dom.btnQuickToggleMode) {
    dom.btnQuickToggleMode.addEventListener('click', async () => {
      const currentIndex = DISPLAY_MODE_CYCLE.indexOf(currentSettings.displayMode);
      const nextMode =
        DISPLAY_MODE_CYCLE[(currentIndex + 1) % DISPLAY_MODE_CYCLE.length] ||
        DISPLAY_MODES.BILINGUAL;

      await applySettingsChange({ displayMode: nextMode });
      if (activeYoutubeTabId) {
        sendTabMessageSafe(activeYoutubeTabId, MESSAGE_TYPES.TOGGLE_DISPLAY_MODE, {
          displayMode: nextMode
        });
      }
      showToast(`Chế độ: ${DISPLAY_MODE_NAMES_VI[nextMode]}`);
    });
  }

  // 3. Khu vực 1: Chọn Chế độ hiển thị (1 chạm áp dụng ngay)
  if (dom.displayModeGroup) {
    dom.displayModeGroup.addEventListener('click', (event) => {
      const btn =
        event.target instanceof Element ? event.target.closest('[data-display-mode]') : null;
      if (!btn) {
        return;
      }
      const mode = btn.getAttribute('data-display-mode');
      if (mode && Object.values(DISPLAY_MODES).includes(mode)) {
        applySettingsChange({ displayMode: mode });
      }
    });
  }

  // 3B. Khu vực Lồng Tiếng Việt (Thuyết Minh Tự Động)
  if (dom.voiceoverEnabledToggle) {
    dom.voiceoverEnabledToggle.addEventListener('change', async () => {
      const voiceoverEnabled = Boolean(dom.voiceoverEnabledToggle.checked);
      await applySettingsChange({ voiceoverEnabled });
      if (activeYoutubeTabId) {
        sendTabMessageSafe(activeYoutubeTabId, MESSAGE_TYPES.TOGGLE_VOICEOVER, {
          voiceoverEnabled
        });
      }
      showToast(
        voiceoverEnabled
          ? 'Đã bật Lồng tiếng Việt (Thuyết minh tự động)'
          : 'Đã tắt thuyết minh — Chỉ hiển thị phụ đề'
      );
    });
  }

  if (dom.ttsProviderGroup) {
    dom.ttsProviderGroup.addEventListener('click', (event) => {
      const btn =
        event.target instanceof Element ? event.target.closest('[data-tts-provider]') : null;
      if (!btn) {
        return;
      }
      const ttsProvider = btn.getAttribute('data-tts-provider');
      if (ttsProvider && Object.values(TTS_PROVIDERS).includes(ttsProvider)) {
        if (dom.testVoiceoverResult) {
          dom.testVoiceoverResult.hidden = true;
        }
        applySettingsChange({ ttsProvider });
      }
    });
  }

  if (dom.voiceGenderGroup) {
    dom.voiceGenderGroup.addEventListener('click', (event) => {
      const btn =
        event.target instanceof Element ? event.target.closest('[data-voice-gender]') : null;
      if (!btn) {
        return;
      }
      const voiceGender = btn.getAttribute('data-voice-gender');
      if (voiceGender && Object.values(VOICE_GENDERS).includes(voiceGender)) {
        applySettingsChange({ voiceGender });
      }
    });
  }

  if (dom.voiceSpeedSlider) {
    dom.voiceSpeedSlider.addEventListener('input', () => {
      const voiceSpeed = Number(dom.voiceSpeedSlider.value || 1.05);
      applySettingsChangeDebounced({ voiceSpeed }, 120);
    });
  }

  if (dom.chkAutoFitVoiceSpeed) {
    dom.chkAutoFitVoiceSpeed.addEventListener('change', () => {
      applySettingsChange({
        autoFitVoiceSpeed: Boolean(dom.chkAutoFitVoiceSpeed.checked)
      });
    });
  }

  if (dom.chkSmartTailFinish) {
    dom.chkSmartTailFinish.addEventListener('change', () => {
      const smartTailFinish = Boolean(dom.chkSmartTailFinish.checked);
      applySettingsChange({ smartTailFinish });
      showToast(
        smartTailFinish
          ? 'Đã bật chế độ đọc trọn câu không cắt ngang (Zero-Cut Queue)'
          : 'Đã tắt chế độ đợi trọn câu Zero-Cut Queue'
      );
    });
  }

  if (dom.chkNormalizeTechPronunciation) {
    dom.chkNormalizeTechPronunciation.addEventListener('change', () => {
      const normalizeTechPronunciation = Boolean(dom.chkNormalizeTechPronunciation.checked);
      applySettingsChange({ normalizeTechPronunciation });
      showToast(
        normalizeTechPronunciation
          ? 'Đã bật chuẩn hóa phát âm thuật ngữ CNTT'
          : 'Đã tắt chuẩn hóa phát âm thuật ngữ CNTT'
      );
    });
  }

  if (dom.voiceVolumeSlider) {
    dom.voiceVolumeSlider.addEventListener('input', () => {
      const percent = Number(dom.voiceVolumeSlider.value || 100);
      const voiceVolume = Math.min(1, Math.max(0, Math.round(percent) / 100));
      applySettingsChangeDebounced({ voiceVolume }, 120);
    });
  }

  if (dom.chkDuckingEnabled) {
    dom.chkDuckingEnabled.addEventListener('change', () => {
      applySettingsChange({
        duckingEnabled: Boolean(dom.chkDuckingEnabled.checked)
      });
    });
  }

  if (dom.originalVideoVolumeSlider) {
    dom.originalVideoVolumeSlider.addEventListener('input', () => {
      const percent = Number(dom.originalVideoVolumeSlider.value || 22);
      const originalVideoVolume = Math.min(1, Math.max(0, Math.round(percent) / 100));
      applySettingsChangeDebounced({ originalVideoVolume }, 120);
    });
  }

  if (dom.btnTestVoiceover) {
    dom.btnTestVoiceover.addEventListener('click', async () => {
      if (!dom.testVoiceoverResult || !dom.btnTestVoiceoverLabel) {
        return;
      }

      const sampleTextVi =
        'Xin chào, đây là giọng thuyết minh tiếng Việt tự động của IctuSubEdu, giúp bạn học tập và xem video YouTube thoải mái mà không cần căng mắt đọc phụ đề.';

      // Dừng âm thanh mẫu cũ nếu đang phát
      if (activeSampleAudio) {
        try {
          activeSampleAudio.pause();
          activeSampleAudio = null;
        } catch (_err) {
          // ignore
        }
      }
      if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
        try {
          window.speechSynthesis.cancel();
        } catch (_err) {
          // ignore
        }
      }

      const playWithWebSpeechFallback = (notePrefix = '') => {
        if (typeof window === 'undefined' || !('speechSynthesis' in window)) {
          dom.testVoiceoverResult.className = 'test-result-box is-error';
          dom.testVoiceoverResult.textContent =
            '✕ Trình duyệt hiện tại không hỗ trợ Web Speech API.';
          dom.testVoiceoverResult.hidden = false;
          return;
        }

        const utterance = new SpeechSynthesisUtterance(sampleTextVi);
        utterance.lang = 'vi-VN';
        utterance.rate = Math.min(1.6, Math.max(0.75, Number(currentSettings.voiceSpeed || 1.05)));
        utterance.volume = Math.min(1, Math.max(0, Number(currentSettings.voiceVolume ?? 1.0)));

        const voices = window.speechSynthesis.getVoices() || [];
        const viVoices = voices.filter(
          (v) =>
            (v.lang && v.lang.toLowerCase().startsWith('vi')) ||
            (v.name && /viet|hoaimy|namminh|an\b/i.test(v.name))
        );
        if (viVoices.length > 0) {
          const wantMale = currentSettings.voiceGender === VOICE_GENDERS.MALE;
          const matchedVoice =
            viVoices.find((v) =>
              wantMale ? /namminh|male|nam/i.test(v.name) : /hoaimy|female|nu|google/i.test(v.name)
            ) || viVoices[0];
          utterance.voice = matchedVoice;
        }

        window.speechSynthesis.speak(utterance);
        dom.testVoiceoverResult.className = 'test-result-box is-success';
        dom.testVoiceoverResult.textContent = `${notePrefix}🔊 Đang đọc thử bằng giọng Hệ điều hành (${currentSettings.voiceSpeed}x)...`;
        dom.testVoiceoverResult.hidden = false;
      };

      // Nếu chọn WEB_SPEECH, hoặc AUTO_BEST_FREE khi máy có sẵn giọng Neural Natural (Microsoft HoaiMy / NamMinh)
      const hasLocalNaturalViVoice =
        typeof window !== 'undefined' &&
        'speechSynthesis' in window &&
        (window.speechSynthesis.getVoices() || []).some(
          (v) =>
            v &&
            ((v.lang && v.lang.toLowerCase().startsWith('vi')) ||
              (v.name && /vietnam|tiếng việt|hoaimy|namminh/i.test(v.name))) &&
            v.name &&
            /natural|online|hoaimy|namminh/i.test(v.name)
        );

      if (
        currentSettings.ttsProvider === TTS_PROVIDERS.WEB_SPEECH ||
        (currentSettings.ttsProvider === TTS_PROVIDERS.AUTO_BEST_FREE && hasLocalNaturalViVoice)
      ) {
        playWithWebSpeechFallback(
          currentSettings.ttsProvider === TTS_PROVIDERS.AUTO_BEST_FREE
            ? 'Tự động chọn giọng Neural tự nhiên: '
            : ''
        );
        return;
      }

      // Ngược lại: Gửi yêu cầu tổng hợp giọng nói mẫu lên Background Service Worker (GOOGLE_TTS hoặc OPENAI_TTS)
      dom.btnTestVoiceover.disabled = true;
      dom.btnTestVoiceoverLabel.textContent = '⏳ Đang tạo giọng thuyết minh mẫu...';
      dom.testVoiceoverResult.hidden = true;

      const res = await sendRuntimeMessage(MESSAGE_TYPES.TEST_VOICEOVER_SAMPLE, {
        text: sampleTextVi,
        ttsProvider: currentSettings.ttsProvider,
        voiceGender: currentSettings.voiceGender,
        voiceSpeed: currentSettings.voiceSpeed,
        voiceVolume: currentSettings.voiceVolume
      });

      dom.btnTestVoiceover.disabled = false;
      dom.btnTestVoiceoverLabel.textContent = '🔊 Nghe thử giọng thuyết minh';

      const audioDataUrl =
        res &&
        res.ok &&
        res.data &&
        typeof res.data === 'object' &&
        (res.data.audioDataUrl || res.data.dataUrl);

      if (audioDataUrl && typeof audioDataUrl === 'string') {
        try {
          const audio = new Audio(audioDataUrl);
          activeSampleAudio = audio;
          audio.volume = Math.min(1, Math.max(0, Number(currentSettings.voiceVolume ?? 1.0)));
          audio.playbackRate = Math.min(
            1.6,
            Math.max(0.75, Number(currentSettings.voiceSpeed || 1.05))
          );
          await audio.play();

          dom.testVoiceoverResult.className = 'test-result-box is-success';
          const msgVi =
            (res.data && (res.data.messageVi || res.data.message)) ||
            `Đang phát thử giọng thuyết minh Tiếng Việt (${currentSettings.voiceSpeed}x)...`;
          dom.testVoiceoverResult.textContent = `✓ ${msgVi}`;
          dom.testVoiceoverResult.hidden = false;
          return;
        } catch (_playErr) {
          playWithWebSpeechFallback('✓ (Dự phòng) ');
          return;
        }
      }

      // Nếu Background trả về useWebSpeech hoặc lỗi mạng thì fallback mượt sang Web Speech
      if (res && res.ok && res.data && res.data.useWebSpeech) {
        playWithWebSpeechFallback();
        return;
      }

      if (res && !res.ok && res.errorMessage) {
        dom.testVoiceoverResult.className = 'test-result-box is-error';
        dom.testVoiceoverResult.textContent = `✕ ${res.errorMessage}`;
        dom.testVoiceoverResult.hidden = false;
      } else {
        playWithWebSpeechFallback('✓ ');
      }
    });
  }

  // 4. Khu vực 2: Chọn Văn phong Tiếng Việt
  if (dom.translationStyleGroup) {
    dom.translationStyleGroup.addEventListener('click', (event) => {
      const btn = event.target instanceof Element ? event.target.closest('[data-style]') : null;
      if (!btn) {
        return;
      }
      const style = btn.getAttribute('data-style');
      if (style && Object.values(TRANSLATION_STYLES).includes(style)) {
        applySettingsChange({ style });
        showToast(`Đã chọn văn phong: ${STYLE_SHORT_LABELS[style]}`);
      }
    });
  }

  // 5. Khu vực 3: Kích cỡ chữ, Thứ tự song ngữ, Độ mờ nền, Màu sắc, Ẩn phụ đề gốc
  if (dom.fontSizeGroup) {
    dom.fontSizeGroup.addEventListener('click', (event) => {
      const btn =
        event.target instanceof Element ? event.target.closest('[data-font-size]') : null;
      if (!btn) {
        return;
      }
      const fontSize = btn.getAttribute('data-font-size');
      if (fontSize && Object.values(FONT_SIZE_PRESETS).includes(fontSize)) {
        applySettingsChange({ fontSize });
      }
    });
  }

  if (dom.bilingualOrderGroup) {
    dom.bilingualOrderGroup.addEventListener('click', (event) => {
      const btn =
        event.target instanceof Element ? event.target.closest('[data-bilingual-order]') : null;
      if (!btn) {
        return;
      }
      const bilingualOrder = btn.getAttribute('data-bilingual-order');
      if (bilingualOrder && Object.values(BILINGUAL_ORDERS).includes(bilingualOrder)) {
        applySettingsChange({ bilingualOrder });
      }
    });
  }

  if (dom.opacitySlider) {
    dom.opacitySlider.addEventListener('input', () => {
      const percent = Number(dom.opacitySlider.value || 75);
      const backgroundOpacity = Math.min(1, Math.max(0, Math.round(percent) / 100));
      applySettingsChangeDebounced({ backgroundOpacity }, 120);
    });
  }

  if (dom.colorSwatchesVi) {
    dom.colorSwatchesVi.addEventListener('click', (event) => {
      const btn = event.target instanceof Element ? event.target.closest('[data-color-vi]') : null;
      if (!btn) {
        return;
      }
      const textColorVi = btn.getAttribute('data-color-vi');
      if (textColorVi) {
        applySettingsChange({ textColorVi });
      }
    });
  }

  if (dom.colorPickerVi) {
    dom.colorPickerVi.addEventListener('input', () => {
      applySettingsChangeDebounced({ textColorVi: dom.colorPickerVi.value }, 120);
    });
  }

  if (dom.colorSwatchesOrig) {
    dom.colorSwatchesOrig.addEventListener('click', (event) => {
      const btn =
        event.target instanceof Element ? event.target.closest('[data-color-orig]') : null;
      if (!btn) {
        return;
      }
      const textColorOriginal = btn.getAttribute('data-color-orig');
      if (textColorOriginal) {
        applySettingsChange({ textColorOriginal });
      }
    });
  }

  if (dom.colorPickerOrig) {
    dom.colorPickerOrig.addEventListener('input', () => {
      applySettingsChangeDebounced({ textColorOriginal: dom.colorPickerOrig.value }, 120);
    });
  }

  if (dom.chkHideNativeCaptions) {
    dom.chkHideNativeCaptions.addEventListener('change', () => {
      applySettingsChange({
        hideNativeYoutubeCaptions: Boolean(dom.chkHideNativeCaptions.checked)
      });
    });
  }

  // 6. Khu vực 4: Nguồn dịch & Cấu hình AI
  // 6A. Bật nhanh 1 chạm: AI Dịch Sâu Ý Tác Giả (Gemini 2.5 Flash / Groq Llama 3.3 70B Free Tier)
  if (dom.freeAiPresetGroup) {
    dom.freeAiPresetGroup.addEventListener('click', (event) => {
      const btn =
        event.target instanceof Element ? event.target.closest('[data-free-ai-preset]') : null;
      if (!btn) {
        return;
      }
      const presetKey = btn.getAttribute('data-free-ai-preset');
      const preset = presetKey && FREE_AI_PRESETS[presetKey];
      if (!preset) {
        return;
      }

      if (textInputDebounceTimer) {
        clearTimeout(textInputDebounceTimer);
        textInputDebounceTimer = null;
      }

      if (dom.inputAiModel) {
        dom.inputAiModel.value = preset.aiModel;
      }
      if (dom.inputCustomEndpoint) {
        dom.inputCustomEndpoint.value = preset.customApiEndpoint;
      }
      if (dom.testConnectionResult) {
        dom.testConnectionResult.hidden = true;
      }
      if (dom.aiProviderAccordion) {
        dom.aiProviderAccordion.open = true;
      }

      applySettingsChange({
        provider: preset.provider,
        aiModel: preset.aiModel,
        customApiEndpoint: preset.customApiEndpoint
      });

      if (dom.inputApiKey && !dom.inputApiKey.value.trim()) {
        dom.inputApiKey.focus();
      }

      showToast(preset.toastMessage);
    });
  }

  if (dom.providerGroup) {
    dom.providerGroup.addEventListener('click', (event) => {
      const btn = event.target instanceof Element ? event.target.closest('[data-provider]') : null;
      if (!btn) {
        return;
      }
      const provider = btn.getAttribute('data-provider');
      if (!provider || !Object.values(TRANSLATION_PROVIDERS).includes(provider)) {
        return;
      }

      // Gợi ý model mặc định phù hợp khi người dùng chuyển giữa Gemini và OpenAI
      const patch = { provider };
      if (
        provider === TRANSLATION_PROVIDERS.GEMINI &&
        !currentSettings.aiModel.toLowerCase().includes('gemini')
      ) {
        patch.aiModel = 'gemini-2.5-flash';
      } else if (
        provider === TRANSLATION_PROVIDERS.OPENAI_COMPATIBLE &&
        currentSettings.aiModel.toLowerCase().includes('gemini')
      ) {
        patch.aiModel = 'gpt-4o-mini';
      }

      if (dom.testConnectionResult) {
        dom.testConnectionResult.hidden = true;
      }
      applySettingsChange(patch);
    });
  }

  // Gợi ý nhanh Model AI
  if (dom.modelPresetsGroup) {
    dom.modelPresetsGroup.addEventListener('click', (event) => {
      const chip =
        event.target instanceof Element ? event.target.closest('[data-model-preset]') : null;
      if (!chip) {
        return;
      }
      const aiModel = chip.getAttribute('data-model-preset');
      if (aiModel) {
        if (dom.inputAiModel) {
          dom.inputAiModel.value = aiModel;
        }
        applySettingsChange({ aiModel });
      }
    });
  }

  // Ô nhập Model, API Key, Custom Endpoint (debounce nhẹ để mượt khi gõ)
  const scheduleTextSettingsSave = () => {
    if (textInputDebounceTimer) {
      clearTimeout(textInputDebounceTimer);
    }
    textInputDebounceTimer = window.setTimeout(() => {
      applySettingsChange({
        aiModel: dom.inputAiModel ? dom.inputAiModel.value.trim() : currentSettings.aiModel,
        apiKey: dom.inputApiKey ? dom.inputApiKey.value.trim() : currentSettings.apiKey,
        customApiEndpoint: dom.inputCustomEndpoint
          ? dom.inputCustomEndpoint.value.trim()
          : currentSettings.customApiEndpoint
      });
    }, 220);
  };

  if (dom.inputAiModel) {
    dom.inputAiModel.addEventListener('input', scheduleTextSettingsSave);
  }
  if (dom.inputApiKey) {
    dom.inputApiKey.addEventListener('input', scheduleTextSettingsSave);
  }
  if (dom.inputCustomEndpoint) {
    dom.inputCustomEndpoint.addEventListener('input', scheduleTextSettingsSave);
  }

  // Nút Hiện / Ẩn API Key
  if (dom.btnToggleApiKeyVisibility && dom.inputApiKey) {
    dom.btnToggleApiKeyVisibility.addEventListener('click', () => {
      const isPassword = dom.inputApiKey.type === 'password';
      dom.inputApiKey.type = isPassword ? 'text' : 'password';
      if (dom.apiKeyVisibilityLabel) {
        dom.apiKeyVisibilityLabel.textContent = isPassword ? 'Ẩn' : 'Hiện';
      }
    });
  }

  // Nút Kiểm tra kết nối AI
  if (dom.btnTestProviderConnection) {
    dom.btnTestProviderConnection.addEventListener('click', async () => {
      if (!dom.testConnectionResult || !dom.testBtnLabel) {
        return;
      }

      // Đồng bộ giá trị mới nhất từ ô input trước khi test
      const latestPatch = {
        provider: currentSettings.provider,
        aiModel: dom.inputAiModel
          ? dom.inputAiModel.value.trim() || currentSettings.aiModel
          : currentSettings.aiModel,
        apiKey: dom.inputApiKey ? dom.inputApiKey.value.trim() : currentSettings.apiKey,
        customApiEndpoint: dom.inputCustomEndpoint
          ? dom.inputCustomEndpoint.value.trim()
          : currentSettings.customApiEndpoint
      };
      await applySettingsChange(latestPatch);

      dom.btnTestProviderConnection.disabled = true;
      dom.testBtnLabel.textContent = 'Đang kiểm tra kết nối AI...';
      dom.testConnectionResult.hidden = true;

      const res = await sendRuntimeMessage(MESSAGE_TYPES.TEST_PROVIDER_CONNECTION, {
        provider: currentSettings.provider,
        aiModel: currentSettings.aiModel,
        apiKey: currentSettings.apiKey,
        customApiEndpoint: currentSettings.customApiEndpoint
      });

      dom.btnTestProviderConnection.disabled = false;
      dom.testBtnLabel.textContent = 'Kiểm tra kết nối AI';
      dom.testConnectionResult.hidden = false;

      if (res && res.ok) {
        dom.testConnectionResult.className = 'test-result-box is-success';
        const msgVi =
          (res.data && typeof res.data === 'object' && (res.data.messageVi || res.data.message)) ||
          'Kết nối thành công! Sẵn sàng dịch phụ đề tiếng Việt mượt mà.';
        const sample =
          res.data && typeof res.data === 'object' && res.data.sampleTranslation
            ? ` — Dịch thử: "${res.data.sampleTranslation}"`
            : '';
        dom.testConnectionResult.textContent = `✓ ${msgVi}${sample}`;
      } else {
        dom.testConnectionResult.className = 'test-result-box is-error';
        const errText =
          (res && res.errorMessage) ||
          ERROR_MESSAGES_VI[(res && res.errorCode) || ''] ||
          'Không thể kết nối tới máy chủ AI. Vui lòng kiểm tra lại API Key hoặc tên mô hình.';
        dom.testConnectionResult.textContent = `✕ ${errText}`;
      }
    });
  }

  // 7. Footer: Xóa bộ nhớ đệm & Khôi phục mặc định
  if (dom.btnClearCache) {
    dom.btnClearCache.addEventListener('click', async () => {
      const res = await sendRuntimeMessage(MESSAGE_TYPES.CLEAR_TRANSLATION_CACHE);
      if (res && res.ok) {
        await refreshCacheStats();
        showToast('Đã xóa sạch bộ nhớ đệm phụ đề');
      } else {
        renderCacheStats(null);
        showToast('Đã làm mới bộ nhớ đệm');
      }
    });
  }

  if (dom.btnResetSettings) {
    dom.btnResetSettings.addEventListener('click', async () => {
      const res = await sendRuntimeMessage(MESSAGE_TYPES.RESET_SETTINGS);
      let restored = DEFAULT_SETTINGS;
      if (res && res.ok && res.data) {
        restored = validateSettings(res.data, DEFAULT_SETTINGS);
      } else {
        try {
          restored = await resetSettings();
        } catch (_err) {
          restored = Object.assign({}, DEFAULT_SETTINGS);
        }
      }

      renderSettingsToUI(restored);
      if (activeYoutubeTabId) {
        sendTabMessageSafe(
          activeYoutubeTabId,
          MESSAGE_TYPES.SETTINGS_CHANGED_BROADCAST,
          stripApiKeyForTabBroadcast(restored)
        );
      }
      if (dom.testConnectionResult) {
        dom.testConnectionResult.hidden = true;
      }
      showToast('Đã khôi phục toàn bộ cài đặt mặc định');
    });
  }
}

// ============================================================================
// 10. LẮNG NGHE SỰ KIỆN THỜI GIAN THỰC TỪ CONTENT SCRIPT & BACKGROUND
// ============================================================================

function registerRealtimeMessageListeners() {
  if (
    typeof chrome === 'undefined' ||
    !chrome.runtime ||
    !chrome.runtime.onMessage ||
    typeof chrome.runtime.onMessage.addListener !== 'function'
  ) {
    return;
  }

  chrome.runtime.onMessage.addListener((message) => {
    if (!message || typeof message !== 'object') {
      return;
    }

    // Cập nhật thanh tiến độ dịch & trạng thái video theo thời gian thực
    if (
      message.type === MESSAGE_TYPES.VIDEO_STATE_BROADCAST ||
      message.type === MESSAGE_TYPES.REPORT_VIDEO_STATE
    ) {
      const statePayload = message.payload || message.data || null;
      if (statePayload && typeof statePayload === 'object') {
        renderVideoStateCard(statePayload);
      }
      return;
    }

    // Đồng bộ nếu cài đặt được thay đổi từ nơi khác (ví dụ nút tắt nhanh trên player)
    if (message.type === MESSAGE_TYPES.SETTINGS_CHANGED_BROADCAST) {
      const nextSettings = message.payload || message.data || null;
      if (nextSettings && typeof nextSettings === 'object') {
        renderSettingsToUI(validateSettings(nextSettings, currentSettings));
      }
    }
  });
}

// ============================================================================
// 11. KHỞI ĐỘNG POPUP
// ============================================================================

async function initializePopup() {
  bindUIEvents();
  registerRealtimeMessageListeners();

  // 1. Nạp cấu hình hiện tại (ưu tiên từ storage nhanh, sau đó xác thực qua Background)
  const localSettings = await getSettings();
  renderSettingsToUI(localSettings);

  sendRuntimeMessage(MESSAGE_TYPES.GET_SETTINGS).then((res) => {
    if (res && res.ok && res.data && typeof res.data === 'object') {
      renderSettingsToUI(res.data);
      // Nếu người dùng đang chọn nguồn AI nâng cấp thì tự động mở sẵn accordion để tiện quan sát
      if (
        dom.aiProviderAccordion &&
        res.data.provider &&
        res.data.provider !== TRANSLATION_PROVIDERS.FREE_GTX
      ) {
        dom.aiProviderAccordion.open = true;
      }
    }
  });

  // 2. Nạp trạng thái video trực tiếp & thống kê bộ nhớ đệm
  await Promise.all([refreshActiveVideoState(), refreshCacheStats()]);
}

initializePopup();
