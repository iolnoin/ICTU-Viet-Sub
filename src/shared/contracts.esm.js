/**
 * @fileoverview ES Module Wrapper cho VinaSub Architecture Contracts.
 *
 * Dùng cho Background Service Worker (`"type": "module"`), Popup (`<script type="module">`)
 * và các bài kiểm thử ES Module.
 *
 * File này nạp `./contracts.js` (vốn tự gắn vào `globalThis.VinaSubContracts`)
 * và re-export tường minh toàn bộ hằng số cùng hàm helper.
 */

import './contracts.js';

const contracts = globalThis.VinaSubContracts;

if (!contracts) {
  throw new Error('[VinaSub] Không thể khởi tạo globalThis.VinaSubContracts từ contracts.js');
}

export const {
  DISPLAY_MODES,
  BILINGUAL_ORDERS,
  TRANSLATION_STYLES,
  TRANSLATION_PROVIDERS,
  FONT_SIZE_PRESETS,
  TTS_PROVIDERS,
  VOICE_GENDERS,
  SESSION_STATES,
  BATCH_PRIORITIES,
  STORAGE_KEYS,
  MESSAGE_TYPES,
  BRIDGE_EVENTS,
  ERROR_CODES,
  ERROR_MESSAGES_VI,
  DEFAULT_SETTINGS,
  MERGE_CONSTRAINTS,
  BATCH_CONFIG,
  createSuccessResponse,
  createErrorResponse,
  createBridgeMessage,
  isValidBridgeMessage,
  validateSettings,
  getSettings,
  saveSettings,
  resetSettings,
  sendRuntimeMessage,
  buildVideoCacheKey
} = contracts;

export default contracts;
