/**
 * @fileoverview VinaSub Universal Architecture Contracts (Manifest V3)
 *
 * This module operates seamlessly across:
 * 1. Content Scripts (ISOLATED world, non-module classic script via `globalThis.VinaSubContracts`)
 * 2. Background Service Worker (`type: "module"`, via `globalThis.VinaSubContracts` or `contracts.esm.js`)
 * 3. Popup UI (`<script type="module">`, via `globalThis.VinaSubContracts` or `contracts.esm.js`)
 * 4. Node.js Test Runners (via `globalThis.VinaSubContracts` and CommonJS `module.exports`)
 *
 * Zero syntax errors in non-module environments (no top-level `export` keyword in this file).
 */

(function (root) {
  'use strict';

  // ============================================================================
  // 1. JSDOC TYPE DEFINITIONS (SHARED DATA CONTRACTS)
  // ============================================================================

  /**
   * Chế độ hiển thị phụ đề trên màn hình video.
   * - `'BILINGUAL'`: Song ngữ (Tiếng Việt + Ngôn ngữ gốc)
   * - `'VI_ONLY'`: Chỉ hiển thị tiếng Việt
   * - `'ORIGINAL_ONLY'`: Chỉ hiển thị ngôn ngữ gốc (đã gộp câu gọn gàng)
   * - `'HIDDEN'`: Tạm ẩn overlay phụ đề
   * @typedef {'BILINGUAL' | 'VI_ONLY' | 'ORIGINAL_ONLY' | 'HIDDEN'} DisplayMode
   */

  /**
   * Thứ tự hiển thị dòng khi ở chế độ song ngữ (`BILINGUAL`).
   * - `'VI_TOP'`: Dòng tiếng Việt ở trên, dòng gốc ở dưới
   * - `'ORIG_TOP'`: Dòng gốc ở trên, dòng tiếng Việt ở dưới
   * @typedef {'VI_TOP' | 'ORIG_TOP'} BilingualOrder
   */

  /**
   * Phong cách dịch thuật cho AI / Engine dịch.
   * - `'NATURAL'`: Tự nhiên, mượt mà, đời thường, ưu tiên ngữ cảnh nói
   * - `'TECHNICAL'`: Công nghệ / Lập trình / Khoa học (giữ nguyên thuật ngữ chuyên ngành tiếng Anh)
   * - `'ACADEMIC'`: Học thuật, bài giảng, trang trọng, chuẩn xác
   * - `'CASUAL'`: Giải trí, Vlog, Gaming, gần gũi
   * - `'LITERAL'`: Dịch sát nghĩa gốc để học ngoại ngữ
   * @typedef {'NATURAL' | 'TECHNICAL' | 'ACADEMIC' | 'CASUAL' | 'LITERAL'} TranslationStyle
   */

  /**
   * Nhà cung cấp dịch vụ dịch thuật.
   * - `'FREE_GTX'`: Miễn phí, không cần API Key (Google Translate GTX + Heuristic Context Pipeline)
   * - `'GEMINI'`: Google Gemini API (Context-aware LLM translation, hỗ trợ Gemini 2.5 Flash / 2.0 Flash)
   * - `'OPENAI_COMPATIBLE'`: OpenAI / Groq / DeepSeek / OpenRouter / Custom Endpoint tương thích chuẩn OpenAI
   * @typedef {'FREE_GTX' | 'GEMINI' | 'OPENAI_COMPATIBLE'} TranslationProvider
   */

  /**
   * Kích thước chữ phụ đề hiển thị.
   * - `'SMALL'`: Nhỏ (khoảng 18px trên desktop)
   * - `'MEDIUM'`: Vừa - Mặc định (khoảng 22px trên desktop)
   * - `'LARGE'`: Lớn (khoảng 26px trên desktop)
   * - `'EXTRA_LARGE'`: Rất lớn (khoảng 32px trên desktop)
   * @typedef {'SMALL' | 'MEDIUM' | 'LARGE' | 'EXTRA_LARGE'} FontSizePreset
   */

  /**
   * Trạng thái phiên dịch phụ đề của video hiện tại.
   * - `'IDLE'`: Chưa kích hoạt hoặc chưa vào trang xem video (`/watch`)
   * - `'DETECTING_CAPTIONS'`: Đang tìm và trích xuất caption gốc từ YouTube Player
   * - `'MERGING_SENTENCES'`: Đang phân tích và gộp các mảnh auto-caption thành câu hoàn chỉnh
   * - `'TRANSLATING'`: Đang dịch các đoạn phụ đề theo luồng ưu tiên
   * - `'READY'`: Đã sẵn sàng và đang hiển thị phụ đề tiếng Việt mượt mà
   * - `'NO_CAPTIONS'`: Video không có phụ đề gốc hoặc không thể lấy được phụ đề
   * - `'ERROR'`: Gặp lỗi trong quá trình xử lý hoặc gọi API dịch
   * @typedef {'IDLE' | 'DETECTING_CAPTIONS' | 'MERGING_SENTENCES' | 'TRANSLATING' | 'READY' | 'NO_CAPTIONS' | 'ERROR'} SessionLifecycleState
   */

  /**
   * Mức độ ưu tiên của yêu cầu dịch batch.
   * - `'HIGH'`: Cần dịch ngay lập tức (vị trí người dùng vừa tua tới hoặc 30 giây sắp phát)
   * - `'NORMAL'`: Dịch đón đầu (lookahead buffer 90 giây tiếp theo)
   * - `'LOW'`: Dịch nền trước cho phần còn lại của video
   * @typedef {'HIGH' | 'NORMAL' | 'LOW'} BatchPriority
   */

  /**
   * Cấu hình người dùng được lưu trong `chrome.storage.local`.
   * @typedef {Object} UserSettings
   * @property {boolean} enabled - Bật/tắt toàn bộ tính năng VinaSub
   * @property {DisplayMode} displayMode - Chế độ hiển thị (`BILINGUAL`, `VI_ONLY`, `ORIGINAL_ONLY`, `HIDDEN`)
   * @property {TranslationStyle} style - Phong cách dịch (`NATURAL`, `TECHNICAL`, `ACADEMIC`, `CASUAL`, `LITERAL`)
   * @property {TranslationProvider} provider - Nguồn dịch (`FREE_GTX`, `GEMINI`, `OPENAI_COMPATIBLE`)
   * @property {string} aiModel - Tên model AI (VD: `'gemini-2.5-flash'`, `'gpt-4o-mini'`)
   * @property {string} customApiEndpoint - URL endpoint tùy chỉnh khi dùng `OPENAI_COMPATIBLE` (rỗng = mặc định OpenAI)
   * @property {string} apiKey - API Key của người dùng (lưu cục bộ trong `chrome.storage.local`)
   * @property {FontSizePreset} fontSize - Kích cỡ chữ phụ đề (`SMALL`, `MEDIUM`, `LARGE`, `EXTRA_LARGE`)
   * @property {number} backgroundOpacity - Độ mờ nền hộp phụ đề (từ `0.0` đến `1.0`, mặc định `0.75`)
   * @property {boolean} hideNativeYoutubeCaptions - Tự động ẩn phụ đề gốc của YouTube khi VinaSub hiển thị
   * @property {BilingualOrder} bilingualOrder - Thứ tự hiển thị song ngữ (`VI_TOP` hoặc `ORIG_TOP`)
   * @property {string} textColorVi - Mã màu HEX cho dòng phụ đề tiếng Việt (mặc định `'#FFFFFF'`)
   * @property {string} textColorOriginal - Mã màu HEX cho dòng phụ đề ngôn ngữ gốc (mặc định `'#FFD54F'`)
   */

  /**
   * Một mảnh caption thô lấy trực tiếp từ YouTube timedtext (`json3` hoặc `srv3` / XML).
   * @typedef {Object} RawCaptionCue
   * @property {string} id - ID định danh mảnh thô (VD: `'cue_0'`, `'cue_1'`)
   * @property {number} startMs - Thời điểm bắt đầu (mili-giây, >= 0)
   * @property {number} endMs - Thời điểm kết thúc (mili-giây, > startMs)
   * @property {number} durationMs - Thời lượng hiển thị (`endMs - startMs`, mili-giây)
   * @property {string} text - Nội dung văn bản thô đã lọc bỏ thẻ HTML/ký tự rác
   * @property {boolean} [isAutoGenerated] - Cờ đánh dấu nguồn là YouTube ASR (auto-generated)
   */

  /**
   * Một câu hoặc mệnh đề phụ đề hoàn chỉnh sau khi qua bộ gộp câu thông minh (`sentence-merger.js`).
   * @typedef {Object} MergedSubtitleSegment
   * @property {string} segmentId - ID duy nhất của đoạn phụ đề (VD: `'seg_0'`, `'seg_1'`)
   * @property {number} index - Thứ tự đoạn liên tiếp bắt đầu từ 0 (`0, 1, 2, ...`)
   * @property {number} startMs - Thời điểm bắt đầu hiển thị (mili-giây)
   * @property {number} endMs - Thời điểm kết thúc hiển thị (mili-giây)
   * @property {number} durationMs - Tổng thời lượng hiển thị (`endMs - startMs`, mili-giây)
   * @property {string} originalText - Câu ngôn ngữ gốc đã gộp hoàn chỉnh và chuẩn hóa khoảng trắng
   * @property {string} translatedText - Bản dịch tiếng Việt tự nhiên (rỗng `""` nếu chưa dịch xong)
   * @property {'PENDING' | 'TRANSLATING' | 'TRANSLATED' | 'FAILED'} translationStatus - Trạng thái dịch của đoạn này
   * @property {string[]} sourceCueIds - Danh sách các `RawCaptionCue.id` tạo nên đoạn này
   */

  /**
   * Thông tin một track phụ đề của video YouTube.
   * @typedef {Object} CaptionTrackInfo
   * @property {string} baseUrl - Đường dẫn tải dữ liệu timedtext của YouTube
   * @property {string} languageCode - Mã ngôn ngữ (VD: `'en'`, `'vi'`, `'ja'`, `'ko'`)
   * @property {string} name - Tên hiển thị của track (VD: `'English (auto-generated)'`)
   * @property {string} [vssId] - Định danh nội bộ YouTube (VD: `'.en'`, `'a.en'`)
   * @property {boolean} isAutoGenerated - `true` nếu là phụ đề tự động (`kind === 'asr'`)
   * @property {boolean} isTranslatable - `true` nếu YouTube cho phép dịch tự động
   */

  /**
   * Thông tin ngữ cảnh của video đang phát, giúp AI dịch đúng chủ đề và xưng hô.
   * @typedef {Object} VideoContextMeta
   * @property {string} videoId - Mã ID video YouTube (11 ký tự, VD: `'dQw4w9WgXcQ'`)
   * @property {string} title - Tiêu đề video YouTube
   * @property {string} channelName - Tên kênh YouTube đăng tải
   * @property {string} sourceLanguageCode - Mã ngôn ngữ phụ đề gốc đang chọn (VD: `'en'`)
   * @property {boolean} isAutoGenerated - Phụ đề gốc có phải auto-generated (ASR) hay không
   * @property {string} [descriptionSnippet] - Tóm tắt ngắn 200 ký tự đầu của phần mô tả video (nếu có)
   */

  /**
   * Một phần tử đầu vào/đầu ra trong lô dịch (Batch Translation Item).
   * @typedef {Object} TranslatedItem
   * @property {string} segmentId - ID của `MergedSubtitleSegment` cần dịch
   * @property {number} index - Chỉ số thứ tự của đoạn trong danh sách phụ đề
   * @property {string} originalText - Nội dung câu gốc
   * @property {string} translatedText - Nội dung câu tiếng Việt đã dịch
   * @property {number} [startMs] - Thời gian bắt đầu (tùy chọn để hỗ trợ debug/align)
   * @property {number} [endMs] - Thời gian kết thúc (tùy chọn để hỗ trợ debug/align)
   */

  /**
   * Payload gửi từ Content Script lên Background Service Worker yêu cầu dịch một lô câu (`TRANSLATE_BATCH_REQUEST`).
   * @typedef {Object} TranslateBatchRequestPayload
   * @property {string} sessionId - ID phiên xem video hiện tại (để hủy/bỏ qua khi người dùng chuyển bài hoặc tua)
   * @property {string} batchId - ID định danh duy nhất cho lô dịch này
   * @property {string} videoId - Mã video YouTube hiện tại
   * @property {BatchPriority} priority - Độ ưu tiên (`'HIGH'`, `'NORMAL'`, `'LOW'`)
   * @property {VideoContextMeta} videoContext - Ngữ cảnh tiêu đề/kênh/ngôn ngữ của video
   * @property {Array<{segmentId: string, index: number, originalText: string}>} items - Danh sách các câu cần dịch trong lô này
   * @property {Array<{index: number, originalText: string, translatedText?: string}>} [previousContext] - Các câu ngay trước lô này để giữ mạch ngữ cảnh và đại từ xưng hô
   * @property {Array<{index: number, originalText: string}>} [nextContext] - Các câu ngay sau lô này để AI hiểu câu chưa kết thúc ý
   * @property {Partial<UserSettings>} [settingsOverride] - Ghi đè cài đặt dịch nếu cần
   */

  /**
   * Payload phản hồi từ Background Service Worker sau khi dịch xong một lô (`TRANSLATE_BATCH_RESPONSE`).
   * @typedef {Object} TranslateBatchResponsePayload
   * @property {string} sessionId - ID phiên yêu cầu
   * @property {string} batchId - ID của lô dịch
   * @property {string} videoId - Mã video YouTube
   * @property {TranslationProvider} providerUsed - Nguồn dịch thực tế đã thực hiện lô này (`FREE_GTX`, `GEMINI`, `OPENAI_COMPATIBLE`)
   * @property { boolean } fromCache - `true` nếu kết quả được lấy trực tiếp từ bộ nhớ đệm (Cache)
   * @property { boolean } fallbackUsed - `true` nếu AI API lỗi và đã tự động chuyển về `FREE_GTX` để không gián đoạn trải nghiệm
   * @property {string} [fallbackReason] - Lý do fallback (nếu `fallbackUsed === true`)
   * @property {TranslatedItem[]} items - Danh sách câu đã dịch khớp `segmentId`
   * @property {number} latencyMs - Thời gian xử lý lô dịch (mili-giây)
   */

  /**
   * Payload yêu cầu hủy các lô dịch đang chờ của phiên cũ (`CANCEL_SESSION_REQUEST`).
   * @typedef {Object} CancelSessionPayload
   * @property {string} sessionId - ID phiên cần hủy (hoặc `'*'` để hủy tất cả phiên cũ)
   * @property {string} [videoId] - Mã video liên quan
   * @property {string} [reason] - Lý do hủy (VD: `'VIDEO_CHANGED'`, `'USER_SEEKED'`, `'DISABLED'`)
   */

  /**
   * Payload báo cáo trạng thái hiện tại của video giữa Content Script, Background và Popup (`VIDEO_STATE_REPORT`).
   * @typedef {Object} VideoStateReportPayload
   * @property {string} videoId - Mã video hiện tại (rỗng nếu không ở trang `/watch`)
   * @property {string} sessionId - ID phiên làm việc hiện tại
   * @property {SessionLifecycleState} state - Trạng thái hoạt động (`IDLE`, `DETECTING_CAPTIONS`, `MERGING_SENTENCES`, `TRANSLATING`, `READY`, `NO_CAPTIONS`, `ERROR`)
   * @property {string} [videoTitle] - Tiêu đề video đang phát
   * @property {string} [sourceLanguageCode] - Ngôn ngữ gốc đang sử dụng
   * @property {string} [sourceLanguageName] - Tên hiển thị ngôn ngữ gốc (VD: `'English (auto-generated)'`)
   * @property {boolean} [isAutoGenerated] - Nguồn caption có phải auto-generated hay không
   * @property {number} totalRawCues - Tổng số mảnh caption thô ban đầu
   * @property {number} totalMergedSegments - Tổng số câu hoàn chỉnh sau khi gộp
   * @property {number} translatedSegmentsCount - Số câu đã được dịch sang tiếng Việt
   * @property {TranslationProvider} [activeProvider] - Nguồn dịch đang hoạt động
   * @property {boolean} [usingFallback] - Có đang phải dùng fallback miễn phí do lỗi API hay không
   * @property {string} [errorCode] - Mã lỗi chuẩn từ `ERROR_CODES` (nếu `state === 'ERROR'` hoặc có cảnh báo)
   * @property {string} [errorMessageVi] - Thông báo lỗi tiếng Việt thân thiện cho người dùng
   * @property {number} updatedAt - Timestamp cập nhật (`Date.now()`)
   */

  /**
   * Thông tin thống kê bộ nhớ đệm bản dịch (`CacheStatsPayload`).
   * @typedef {Object} CacheStatsPayload
   * @property {number} cachedVideosCount - Số lượng video đang được lưu cache
   * @property {number} totalCachedSegments - Tổng số câu đã dịch được lưu trong cache
   * @property {number} approximateBytes - Dung lượng ước tính (bytes) trong `chrome.storage.local`
   * @property {number} maxVideosLimit - Giới hạn số lượng video tối đa trong cache
   */

  /**
   * Cấu trúc gói phản hồi chuẩn hóa giữa tất cả các thành phần (Content Script, Background, Popup).
   * @template T
   * @typedef {Object} StandardResponse
   * @property {boolean} ok - `true` nếu thành công, `false` nếu thất bại
   * @property {T} [data] - Dữ liệu trả về khi `ok === true`
   * @property {string} [errorCode] - Mã lỗi từ `ERROR_CODES` khi `ok === false`
   * @property {string} [errorMessage] - Thông báo lỗi tiếng Việt thân thiện khi `ok === false`
   * @property {any} [details] - Chi tiết kỹ thuật bổ sung phục vụ debug
   * @property {number} timestamp - Thời điểm tạo phản hồi (`Date.now()`)
   */

  // ============================================================================
  // 2. ENUMS & CONSTANTS
  // ============================================================================

  /**
   * Các chế độ hiển thị phụ đề hợp lệ.
   * @readonly
   * @enum {DisplayMode}
   */
  const DISPLAY_MODES = Object.freeze({
    BILINGUAL: 'BILINGUAL',
    VI_ONLY: 'VI_ONLY',
    ORIGINAL_ONLY: 'ORIGINAL_ONLY',
    HIDDEN: 'HIDDEN'
  });

  /**
   * Thứ tự dòng khi hiển thị song ngữ.
   * @readonly
   * @enum {BilingualOrder}
   */
  const BILINGUAL_ORDERS = Object.freeze({
    VI_TOP: 'VI_TOP',
    ORIG_TOP: 'ORIG_TOP'
  });

  /**
   * Các phong cách dịch thuật hợp lệ.
   * @readonly
   * @enum {TranslationStyle}
   */
  const TRANSLATION_STYLES = Object.freeze({
    NATURAL: 'NATURAL',
    TECHNICAL: 'TECHNICAL',
    ACADEMIC: 'ACADEMIC',
    CASUAL: 'CASUAL',
    LITERAL: 'LITERAL'
  });

  /**
   * Các nhà cung cấp dịch vụ dịch thuật hợp lệ.
   * @readonly
   * @enum {TranslationProvider}
   */
  const TRANSLATION_PROVIDERS = Object.freeze({
    FREE_GTX: 'FREE_GTX',
    GEMINI: 'GEMINI',
    OPENAI_COMPATIBLE: 'OPENAI_COMPATIBLE'
  });

  /**
   * Các kích thước phông chữ hợp lệ.
   * @readonly
   * @enum {FontSizePreset}
   */
  const FONT_SIZE_PRESETS = Object.freeze({
    SMALL: 'SMALL',
    MEDIUM: 'MEDIUM',
    LARGE: 'LARGE',
    EXTRA_LARGE: 'EXTRA_LARGE'
  });

  /**
   * Các nguồn giọng đọc lồng tiếng Việt (Vietnamese Text-To-Speech Providers).
   * - `'GOOGLE_TTS'`: Giọng đọc tiếng Việt tự nhiên qua Google Translate TTS (Miễn phí, hoạt động trên mọi máy không cần cài gói giọng Windows)
   * - `'WEB_SPEECH'`: Giọng đọc nội bộ trình duyệt / Hệ điều hành (Microsoft HoaiMy / NamMinh Natural trên Edge/Windows hoặc Google Tiếng Việt)
   * - `'OPENAI_TTS'`: Giọng đọc AI Neural cao cấp qua OpenAI Audio Speech API (`tts-1` / `gpt-4o-mini-tts`)
   * @readonly
   */
  const TTS_PROVIDERS = Object.freeze({
    AUTO_BEST_FREE: 'AUTO_BEST_FREE',
    GOOGLE_TTS: 'GOOGLE_TTS',
    WEB_SPEECH: 'WEB_SPEECH',
    OPENAI_TTS: 'OPENAI_TTS'
  });

  /**
   * Lựa chọn giới tính / màu giọng lồng tiếng.
   * @readonly
   */
  const VOICE_GENDERS = Object.freeze({
    FEMALE: 'FEMALE',
    MALE: 'MALE',
    AUTO: 'AUTO'
  });

  /**
   * Các trạng thái vòng đời của một phiên phụ đề.
   * @readonly
   * @enum {SessionLifecycleState}
   */
  const SESSION_STATES = Object.freeze({
    IDLE: 'IDLE',
    DETECTING_CAPTIONS: 'DETECTING_CAPTIONS',
    MERGING_SENTENCES: 'MERGING_SENTENCES',
    TRANSLATING: 'TRANSLATING',
    READY: 'READY',
    NO_CAPTIONS: 'NO_CAPTIONS',
    ERROR: 'ERROR'
  });

  /**
   * Các mức độ ưu tiên khi xếp hàng dịch.
   * @readonly
   * @enum {BatchPriority}
   */
  const BATCH_PRIORITIES = Object.freeze({
    HIGH: 'HIGH',
    NORMAL: 'NORMAL',
    LOW: 'LOW'
  });

  /**
   * Khóa lưu trữ chuẩn trong `chrome.storage.local`.
   * @readonly
   */
  const STORAGE_KEYS = Object.freeze({
    USER_SETTINGS: 'vinasub_user_settings_v1',
    TRANSLATION_CACHE_INDEX: 'vinasub_cache_index_v1',
    TRANSLATION_CACHE_PREFIX: 'vinasub_cache_video_v1_',
    LAST_VIDEO_STATE: 'vinasub_last_video_state_v1'
  });

  // ============================================================================
  // 3. MESSAGE TYPES (CONTENT SCRIPT <-> BACKGROUND <-> POPUP)
  // ============================================================================

  /**
   * Toàn bộ các loại thông điệp giao tiếp qua `chrome.runtime.sendMessage` và `chrome.tabs.sendMessage`.
   * @readonly
   */
  const MESSAGE_TYPES = Object.freeze({
    // Dịch thuật & Quản lý phiên dịch (Content Script -> Background)
    TRANSLATE_BATCH_REQUEST: 'VINASUB_TRANSLATE_BATCH_REQUEST',
    CANCEL_SESSION_REQUEST: 'VINASUB_CANCEL_SESSION_REQUEST',
    TEST_PROVIDER_CONNECTION: 'VINASUB_TEST_PROVIDER_CONNECTION',

    // Đẩy kết quả hoặc tiến độ dịch bất đồng bộ (Background -> Content Script)
    TRANSLATE_BATCH_PROGRESS: 'VINASUB_TRANSLATE_BATCH_PROGRESS',

    // Quản lý cấu hình (Popup / Content Script <-> Background)
    GET_SETTINGS: 'VINASUB_GET_SETTINGS',
    UPDATE_SETTINGS: 'VINASUB_UPDATE_SETTINGS',
    RESET_SETTINGS: 'VINASUB_RESET_SETTINGS',
    SETTINGS_CHANGED_BROADCAST: 'VINASUB_SETTINGS_CHANGED_BROADCAST',

    // Trạng thái Video & Điều khiển trực tiếp (Content Script <-> Background <-> Popup)
    REPORT_VIDEO_STATE: 'VINASUB_REPORT_VIDEO_STATE',
    GET_ACTIVE_VIDEO_STATE: 'VINASUB_GET_ACTIVE_VIDEO_STATE',
    VIDEO_STATE_BROADCAST: 'VINASUB_VIDEO_STATE_BROADCAST',
    FORCE_RELOAD_SUBTITLES: 'VINASUB_FORCE_RELOAD_SUBTITLES',
    TOGGLE_DISPLAY_MODE: 'VINASUB_TOGGLE_DISPLAY_MODE',
    TOGGLE_VOICEOVER: 'VINASUB_TOGGLE_VOICEOVER',

    // Tổng hợp giọng nói Lồng tiếng Việt (Content Script / Popup -> Background)
    SYNTHESIZE_SPEECH_REQUEST: 'VINASUB_SYNTHESIZE_SPEECH_REQUEST',
    TEST_VOICEOVER_SAMPLE: 'VINASUB_TEST_VOICEOVER_SAMPLE',
    FETCH_CAPTION_URL: 'VINASUB_FETCH_CAPTION_URL',

    // Quản lý bộ nhớ đệm (Popup <-> Background)
    GET_CACHE_STATS: 'VINASUB_GET_CACHE_STATS',
    CLEAR_TRANSLATION_CACHE: 'VINASUB_CLEAR_TRANSLATION_CACHE',

    // Kiểm tra kết nối sống (Health check)
    PING: 'VINASUB_PING'
  });

  // ============================================================================
  // 4. MAIN WORLD BRIDGE EVENTS (MAIN WORLD <-> ISOLATED CONTENT SCRIPT)
  // ============================================================================

  /**
   * Giao thức và hằng số sự kiện giao tiếp qua `window.postMessage` giữa
   * `src/content/main-world-bridge.js` (MAIN world) và `src/content/caption-fetcher.js` / `spa-watcher.js` (ISOLATED world).
   * @readonly
   */
  const BRIDGE_EVENTS = Object.freeze({
    /** Tiền tố kênh bảo mật bắt buộc để lọc các message khác trên trang YouTube */
    CHANNEL_PREFIX: '__VINASUB_BRIDGE_V1__',

    /** Nguồn gửi từ Main World Bridge */
    SOURCE_MAIN: 'VINASUB_MAIN_WORLD',

    /** Nguồn gửi từ Isolated Content Script */
    SOURCE_ISOLATED: 'VINASUB_ISOLATED_CONTENT',

    // Các sự kiện từ Main World -> Isolated Content Script
    BRIDGE_READY: 'VINASUB_BRIDGE_READY',
    PLAYER_DATA_EXTRACTED: 'VINASUB_PLAYER_DATA_EXTRACTED',
    TIMEDTEXT_INTERCEPTED: 'VINASUB_TIMEDTEXT_INTERCEPTED',
    SPA_NAVIGATION_DETECTED: 'VINASUB_SPA_NAVIGATION_DETECTED',
    CAPTION_TRACK_FETCH_RESULT: 'VINASUB_CAPTION_TRACK_FETCH_RESULT',
    BRIDGE_ERROR: 'VINASUB_BRIDGE_ERROR',

    // Các lệnh từ Isolated Content Script -> Main World
    REQUEST_PLAYER_DATA: 'VINASUB_REQUEST_PLAYER_DATA',
    FETCH_CAPTION_TRACK_IN_MAIN: 'VINASUB_FETCH_CAPTION_TRACK_IN_MAIN',
    SET_NATIVE_CAPTION_VISIBILITY: 'VINASUB_SET_NATIVE_CAPTION_VISIBILITY'
  });

  // ============================================================================
  // 5. ERROR CODES & VIETNAMESE USER-FRIENDLY MESSAGES
  // ============================================================================

  /**
   * Mã lỗi chuẩn hóa trên toàn hệ thống.
   * @readonly
   */
  const ERROR_CODES = Object.freeze({
    NONE: 'NONE',
    NO_CAPTIONS_AVAILABLE: 'NO_CAPTIONS_AVAILABLE',
    CAPTION_FETCH_FAILED: 'CAPTION_FETCH_FAILED',
    CAPTION_PARSE_FAILED: 'CAPTION_PARSE_FAILED',
    EMPTY_SUBTITLE_TRACK: 'EMPTY_SUBTITLE_TRACK',
    API_KEY_MISSING: 'API_KEY_MISSING',
    API_KEY_INVALID: 'API_KEY_INVALID',
    RATE_LIMIT_EXCEEDED: 'RATE_LIMIT_EXCEEDED',
    TRANSLATION_TIMEOUT: 'TRANSLATION_TIMEOUT',
    TRANSLATION_PROVIDER_ERROR: 'TRANSLATION_PROVIDER_ERROR',
    NETWORK_OFFLINE: 'NETWORK_OFFLINE',
    SESSION_CANCELLED: 'SESSION_CANCELLED',
    INVALID_MESSAGE_PAYLOAD: 'INVALID_MESSAGE_PAYLOAD',
    STORAGE_ERROR: 'STORAGE_ERROR',
    UNKNOWN_ERROR: 'UNKNOWN_ERROR'
  });

  /**
   * Thông báo lỗi tiếng Việt thân thiện, dễ hiểu dành cho người dùng phổ thông.
   * @readonly
   * @type {Record<string, string>}
   */
  const ERROR_MESSAGES_VI = Object.freeze({
    [ERROR_CODES.NONE]: '',
    [ERROR_CODES.NO_CAPTIONS_AVAILABLE]:
      'Video này hiện chưa có phụ đề gốc trên YouTube nên chưa thể dịch tự động.',
    [ERROR_CODES.CAPTION_FETCH_FAILED]:
      'Không thể tải dữ liệu phụ đề từ YouTube. Hãy thử nhấn "Tải lại phụ đề" hoặc làm mới trang.',
    [ERROR_CODES.CAPTION_PARSE_FAILED]:
      'Định dạng phụ đề của video này không tương thích hoặc bị lỗi dữ liệu.',
    [ERROR_CODES.EMPTY_SUBTITLE_TRACK]:
      'Bản phụ đề của video này trống (không có lời thoại).',
    [ERROR_CODES.API_KEY_MISSING]:
      'Bạn chưa nhập Mã khóa API (API Key). Hệ thống đang tự động dùng chế độ Dịch Miễn Phí.',
    [ERROR_CODES.API_KEY_INVALID]:
      'Mã khóa API (API Key) không hợp lệ hoặc đã hết hạn. Vui lòng kiểm tra lại trong phần Cài đặt.',
    [ERROR_CODES.RATE_LIMIT_EXCEEDED]:
      'Đã vượt quá giới hạn tốc độ gọi API miễn phí. Hệ thống đang tự động chuyển sang luồng dự phòng.',
    [ERROR_CODES.TRANSLATION_TIMEOUT]:
      'Máy chủ dịch phản hồi quá lâu. Đang tự động thử lại bằng chế độ dịch nhanh.',
    [ERROR_CODES.TRANSLATION_PROVIDER_ERROR]:
      'Dịch vụ dịch AI đang tạm thời gián đoạn. Hệ thống đã chuyển sang chế độ Dịch Miễn Phí để không làm gián đoạn video.',
    [ERROR_CODES.NETWORK_OFFLINE]:
      'Mất kết nối mạng Internet. Vui lòng kiểm tra lại đường truyền của bạn.',
    [ERROR_CODES.SESSION_CANCELLED]:
      'Phiên dịch cũ đã được hủy để ưu tiên đoạn video mới.',
    [ERROR_CODES.INVALID_MESSAGE_PAYLOAD]:
      'Dữ liệu yêu cầu nội bộ không hợp lệ.',
    [ERROR_CODES.STORAGE_ERROR]:
      'Không thể lưu cài đặt vào bộ nhớ trình duyệt.',
    [ERROR_CODES.UNKNOWN_ERROR]:
      'Đã xảy ra lỗi không xác định. Vui lòng thử tải lại phụ đề.'
  });

  // ============================================================================
  // 6. DEFAULT SETTINGS & ALGORITHM CONSTRAINTS
  // ============================================================================

  /**
   * Cấu hình mặc định tối ưu ngay khi cài đặt cho người dùng phổ thông (Zero-config).
   * @readonly
   * @type {UserSettings}
   */
  const DEFAULT_SETTINGS = Object.freeze({
    enabled: true,
    displayMode: DISPLAY_MODES.BILINGUAL,
    style: TRANSLATION_STYLES.NATURAL,
    provider: TRANSLATION_PROVIDERS.FREE_GTX,
    aiModel: 'gemini-2.5-flash',
    customApiEndpoint: '',
    apiKey: '',
    fontSize: FONT_SIZE_PRESETS.MEDIUM,
    backgroundOpacity: 0.75,
    hideNativeYoutubeCaptions: true,
    bilingualOrder: BILINGUAL_ORDERS.VI_TOP,
    textColorVi: '#FFFFFF',
    textColorOriginal: '#FFD54F',
    // Cấu hình Lồng tiếng Việt (Vietnamese Voiceover / Thuyết minh tự động)
    voiceoverEnabled: true,
    ttsProvider: TTS_PROVIDERS.AUTO_BEST_FREE,
    voiceGender: VOICE_GENDERS.FEMALE,
    voiceSpeed: 1.05,
    voiceVolume: 1.0,
    duckingEnabled: true,
    originalVideoVolume: 0.22,
    autoFitVoiceSpeed: true,
    smartTailFinish: true,
    normalizeTechPronunciation: true
  });

  /**
   * Các hằng số ràng buộc chuẩn cho thuật toán gộp mảnh câu (`src/content/sentence-merger.js`).
   * Giúp khắc phục triệt để tình trạng phụ đề tự động của YouTube bị cắt vụn từng chữ.
   * @readonly
   */
  const MERGE_CONSTRAINTS = Object.freeze({
    /** Số ký tự tối đa của một câu hiển thị trên màn hình (tránh tràn quá 2 dòng) */
    MAX_CHARS: 140,
    /** Thời lượng tối đa của một câu phụ đề đã gộp (mili-giây) */
    MAX_DURATION_MS: 7000,
    /** Khoảng lặng giữa 2 mảnh vượt quá ngưỡng này (ms) thì coi là ngắt câu tự nhiên */
    PAUSE_GAP_MS: 800,
    /** Độ dài tối thiểu (ký tự) trước khi cho phép ngắt ở dấu phẩy / liên từ phụ */
    MIN_CHARS_FOR_CLAUSE_SPLIT: 45
  });

  /**
   * Các hằng số cấu hình cho bộ lập lịch dịch đón đầu (Lookahead Batching) và Lưu trữ Cache.
   * @readonly
   */
  const BATCH_CONFIG = Object.freeze({
    /** Số câu tối đa trong một lô dịch chuẩn */
    BATCH_SIZE: 12,
    /** Số câu lô đầu tiên khi người dùng vừa mở video hoặc vừa tua (nhỏ hơn để có kết quả tức thì < 500ms) */
    INITIAL_FAST_BATCH_SIZE: 5,
    /** Số câu ngữ cảnh liền trước/liền sau gửi kèm cho AI để dịch chuẩn đại từ và mạch văn */
    CONTEXT_WINDOW_SIZE: 3,
    /** Cửa sổ thời gian dịch đón đầu tính từ vị trí phát hiện tại (90 giây = 90000ms) */
    LOOKAHEAD_WINDOW_MS: 90000,
    /** Cửa sổ thời gian ưu tiên cao tính từ vị trí phát hiện tại (30 giây = 30000ms) */
    HIGH_PRIORITY_WINDOW_MS: 30000,
    /** Số lượng video tối đa được lưu trong bộ nhớ đệm LRU (`chrome.storage.local`) */
    MAX_CACHE_VIDEOS: 50,
    /** Thời gian sống của bản dịch trong cache (7 ngày = 604800000ms) */
    CACHE_TTL_MS: 604800000
  });

  // ============================================================================
  // 7. HELPER FUNCTIONS (MESSAGE ENVELOPES, BRIDGE HELPERS, SETTINGS & STORAGE)
  // ============================================================================

  /**
   * Tạo gói phản hồi thành công theo chuẩn `StandardResponse`.
   * @template T
   * @param {T} [data] - Dữ liệu trả về
   * @returns {StandardResponse<T>}
   */
  function createSuccessResponse(data) {
    return {
      ok: true,
      data: data !== undefined ? data : null,
      timestamp: Date.now()
    };
  }

  /**
   * Tạo gói phản hồi lỗi theo chuẩn `StandardResponse` kèm thông báo tiếng Việt thân thiện.
   * @param {string} errorCode - Mã lỗi thuộc `ERROR_CODES`
   * @param {string} [customMessageVi] - Thông báo tiếng Việt tùy chỉnh (nếu không truyền sẽ lấy từ `ERROR_MESSAGES_VI`)
   * @param {any} [details] - Thông tin kỹ thuật bổ sung
   * @returns {StandardResponse<null>}
   */
  function createErrorResponse(errorCode, customMessageVi, details) {
    const validCode =
      errorCode && ERROR_CODES[errorCode] ? errorCode : ERROR_CODES.UNKNOWN_ERROR;
    const message =
      typeof customMessageVi === 'string' && customMessageVi.trim().length > 0
        ? customMessageVi.trim()
        : ERROR_MESSAGES_VI[validCode] || ERROR_MESSAGES_VI[ERROR_CODES.UNKNOWN_ERROR];

    return {
      ok: false,
      errorCode: validCode,
      errorMessage: message,
      details: details !== undefined ? details : null,
      timestamp: Date.now()
    };
  }

  /**
   * Tạo gói tin chuẩn để gửi qua `window.postMessage` giữa Main World và Isolated Content Script.
   * @param {string} eventType - Tên sự kiện từ `BRIDGE_EVENTS`
   * @param {any} [payload] - Dữ liệu đính kèm
   * @param {'VINASUB_MAIN_WORLD' | 'VINASUB_ISOLATED_CONTENT'} [source] - Nguồn gửi
   * @param {string} [requestId] - ID yêu cầu để khớp phản hồi bất đồng bộ
   */
  function createBridgeMessage(eventType, payload, source, requestId) {
    return {
      channel: BRIDGE_EVENTS.CHANNEL_PREFIX,
      source: source || BRIDGE_EVENTS.SOURCE_ISOLATED,
      type: eventType,
      requestId: requestId || null,
      payload: payload !== undefined ? payload : null,
      timestamp: Date.now()
    };
  }

  /**
   * Kiểm tra xem một `MessageEvent.data` từ `window.addEventListener('message')` có phải là gói tin hợp lệ của VinaSub Bridge hay không.
   * @param {any} messageData - `event.data`
   * @param {'VINASUB_MAIN_WORLD' | 'VINASUB_ISOLATED_CONTENT'} [expectedSource] - Nguồn gửi kỳ vọng (tùy chọn)
   * @returns {boolean}
   */
  function isValidBridgeMessage(messageData, expectedSource) {
    if (!messageData || typeof messageData !== 'object') {
      return false;
    }
    if (messageData.channel !== BRIDGE_EVENTS.CHANNEL_PREFIX) {
      return false;
    }
    if (typeof messageData.type !== 'string' || messageData.type.length === 0) {
      return false;
    }
    if (expectedSource && messageData.source !== expectedSource) {
      return false;
    }
    return true;
  }

  /**
   * Kiểm tra một mã màu HEX có hợp lệ hay không (`#RGB` hoặc `#RRGGBB`).
   * @param {any} value
   * @param {string} fallback
   * @returns {string}
   */
  function sanitizeHexColor(value, fallback) {
    if (typeof value === 'string' && /^#([0-9A-Fa-f]{3}|[0-9A-Fa-f]{6})$/.test(value.trim())) {
      return value.trim().toUpperCase();
    }
    return fallback;
  }

  /**
   * Chuẩn hóa và xác thực đối tượng cài đặt người dùng, đảm bảo mọi trường đều hợp lệ và an toàn kiểu dữ liệu.
   * @param {Partial<UserSettings>} [rawSettings] - Cài đặt thô đầu vào
   * @param {UserSettings} [baseSettings] - Cài đặt nền để merge (mặc định là `DEFAULT_SETTINGS`)
   * @returns {UserSettings} Đối tượng `UserSettings` hoàn chỉnh và hợp lệ
   */
  function validateSettings(rawSettings, baseSettings) {
    const base = baseSettings && typeof baseSettings === 'object' ? baseSettings : DEFAULT_SETTINGS;
    const input = rawSettings && typeof rawSettings === 'object' ? rawSettings : {};

    const enabled =
      typeof input.enabled === 'boolean' ? input.enabled : Boolean(base.enabled);

    const displayMode = Object.values(DISPLAY_MODES).includes(input.displayMode)
      ? input.displayMode
      : base.displayMode;

    const style = Object.values(TRANSLATION_STYLES).includes(input.style)
      ? input.style
      : base.style;

    const provider = Object.values(TRANSLATION_PROVIDERS).includes(input.provider)
      ? input.provider
      : base.provider;

    const aiModel =
      typeof input.aiModel === 'string' && input.aiModel.trim().length > 0
        ? input.aiModel.trim()
        : base.aiModel;

    const customApiEndpoint =
      typeof input.customApiEndpoint === 'string'
        ? input.customApiEndpoint.trim()
        : base.customApiEndpoint;

    const apiKey =
      typeof input.apiKey === 'string' ? input.apiKey.trim() : base.apiKey;

    const fontSize = Object.values(FONT_SIZE_PRESETS).includes(input.fontSize)
      ? input.fontSize
      : base.fontSize;

    let backgroundOpacity = Number(
      input.backgroundOpacity !== undefined ? input.backgroundOpacity : base.backgroundOpacity
    );
    if (Number.isNaN(backgroundOpacity)) {
      backgroundOpacity = DEFAULT_SETTINGS.backgroundOpacity;
    } else {
      backgroundOpacity = Math.min(1, Math.max(0, Math.round(backgroundOpacity * 100) / 100));
    }

    const hideNativeYoutubeCaptions =
      typeof input.hideNativeYoutubeCaptions === 'boolean'
        ? input.hideNativeYoutubeCaptions
        : Boolean(base.hideNativeYoutubeCaptions);

    const bilingualOrder = Object.values(BILINGUAL_ORDERS).includes(input.bilingualOrder)
      ? input.bilingualOrder
      : base.bilingualOrder;

    const textColorVi = sanitizeHexColor(
      input.textColorVi !== undefined ? input.textColorVi : base.textColorVi,
      DEFAULT_SETTINGS.textColorVi
    );

    const textColorOriginal = sanitizeHexColor(
      input.textColorOriginal !== undefined ? input.textColorOriginal : base.textColorOriginal,
      DEFAULT_SETTINGS.textColorOriginal
    );

    const voiceoverEnabled =
      typeof input.voiceoverEnabled === 'boolean'
        ? input.voiceoverEnabled
        : Boolean(base.voiceoverEnabled);

    const ttsProvider = Object.values(TTS_PROVIDERS).includes(input.ttsProvider)
      ? input.ttsProvider
      : base.ttsProvider || DEFAULT_SETTINGS.ttsProvider;

    const voiceGender = Object.values(VOICE_GENDERS).includes(input.voiceGender)
      ? input.voiceGender
      : base.voiceGender || DEFAULT_SETTINGS.voiceGender;

    let voiceSpeed = Number(
      input.voiceSpeed !== undefined ? input.voiceSpeed : base.voiceSpeed
    );
    if (Number.isNaN(voiceSpeed)) {
      voiceSpeed = DEFAULT_SETTINGS.voiceSpeed;
    } else {
      voiceSpeed = Math.min(1.6, Math.max(0.75, Math.round(voiceSpeed * 100) / 100));
    }

    let voiceVolume = Number(
      input.voiceVolume !== undefined ? input.voiceVolume : base.voiceVolume
    );
    if (Number.isNaN(voiceVolume)) {
      voiceVolume = DEFAULT_SETTINGS.voiceVolume;
    } else {
      voiceVolume = Math.min(1, Math.max(0, Math.round(voiceVolume * 100) / 100));
    }

    const duckingEnabled =
      typeof input.duckingEnabled === 'boolean'
        ? input.duckingEnabled
        : Boolean(base.duckingEnabled);

    let originalVideoVolume = Number(
      input.originalVideoVolume !== undefined ? input.originalVideoVolume : base.originalVideoVolume
    );
    if (Number.isNaN(originalVideoVolume)) {
      originalVideoVolume = DEFAULT_SETTINGS.originalVideoVolume;
    } else {
      originalVideoVolume = Math.min(1, Math.max(0, Math.round(originalVideoVolume * 100) / 100));
    }

    const autoFitVoiceSpeed =
      typeof input.autoFitVoiceSpeed === 'boolean'
        ? input.autoFitVoiceSpeed
        : Boolean(base.autoFitVoiceSpeed);

    const smartTailFinish =
      typeof input.smartTailFinish === 'boolean'
        ? input.smartTailFinish
        : base.smartTailFinish !== undefined
          ? Boolean(base.smartTailFinish)
          : DEFAULT_SETTINGS.smartTailFinish;

    const normalizeTechPronunciation =
      typeof input.normalizeTechPronunciation === 'boolean'
        ? input.normalizeTechPronunciation
        : base.normalizeTechPronunciation !== undefined
          ? Boolean(base.normalizeTechPronunciation)
          : DEFAULT_SETTINGS.normalizeTechPronunciation;

    return {
      enabled,
      displayMode,
      style,
      provider,
      aiModel,
      customApiEndpoint,
      apiKey,
      fontSize,
      backgroundOpacity,
      hideNativeYoutubeCaptions,
      bilingualOrder,
      textColorVi,
      textColorOriginal,
      voiceoverEnabled,
      ttsProvider,
      voiceGender,
      voiceSpeed,
      voiceVolume,
      duckingEnabled,
      originalVideoVolume,
      autoFitVoiceSpeed,
      smartTailFinish,
      normalizeTechPronunciation
    };
  }

  // Bộ nhớ tạm trong RAM cho môi trường test không có `chrome.storage.local`
  let memorySettingsFallback = Object.assign({}, DEFAULT_SETTINGS);

  /**
   * Kiểm tra sự tồn tại của API `chrome.storage.local`.
   * @returns {boolean}
   */
  function hasChromeStorageLocal() {
    return Boolean(
      typeof chrome !== 'undefined' &&
        chrome &&
        chrome.storage &&
        chrome.storage.local &&
        typeof chrome.storage.local.get === 'function'
    );
  }

  /**
   * Đọc cấu hình người dùng từ `chrome.storage.local` (tự động điền giá trị mặc định nếu chưa có hoặc thiếu trường).
   * Hoạt động an toàn trong cả môi trường Extension thật lẫn Node.js Test.
   * @returns {Promise<UserSettings>}
   */
  async function getSettings() {
    if (!hasChromeStorageLocal()) {
      return validateSettings(memorySettingsFallback, DEFAULT_SETTINGS);
    }

    return new Promise((resolve) => {
      try {
        chrome.storage.local.get([STORAGE_KEYS.USER_SETTINGS], (result) => {
          if (chrome.runtime && chrome.runtime.lastError) {
            resolve(validateSettings({}, DEFAULT_SETTINGS));
            return;
          }
          const stored = result && result[STORAGE_KEYS.USER_SETTINGS];
          resolve(validateSettings(stored, DEFAULT_SETTINGS));
        });
      } catch (_err) {
        resolve(validateSettings({}, DEFAULT_SETTINGS));
      }
    });
  }

  /**
   * Lưu (hoặc cập nhật một phần) cấu hình người dùng vào `chrome.storage.local`.
   * Tự động merge với cấu hình hiện tại và validate nghiêm ngặt trước khi lưu.
   * @param {Partial<UserSettings>} partialSettings - Các trường cài đặt cần cập nhật
   * @returns {Promise<UserSettings>} Cấu hình hoàn chỉnh sau khi lưu
   */
  async function saveSettings(partialSettings) {
    const currentSettings = await getSettings();
    const nextSettings = validateSettings(partialSettings, currentSettings);
    memorySettingsFallback = Object.assign({}, nextSettings);

    if (!hasChromeStorageLocal()) {
      return nextSettings;
    }

    return new Promise((resolve, reject) => {
      try {
        chrome.storage.local.set(
          { [STORAGE_KEYS.USER_SETTINGS]: nextSettings },
          () => {
            if (chrome.runtime && chrome.runtime.lastError) {
              reject(new Error(chrome.runtime.lastError.message));
              return;
            }
            resolve(nextSettings);
          }
        );
      } catch (err) {
        reject(err);
      }
    });
  }

  /**
   * Khôi phục toàn bộ cài đặt về mặc định (`DEFAULT_SETTINGS`).
   * @returns {Promise<UserSettings>}
   */
  async function resetSettings() {
    memorySettingsFallback = Object.assign({}, DEFAULT_SETTINGS);
    if (!hasChromeStorageLocal()) {
      return Object.assign({}, DEFAULT_SETTINGS);
    }

    return new Promise((resolve, reject) => {
      try {
        chrome.storage.local.set(
          { [STORAGE_KEYS.USER_SETTINGS]: Object.assign({}, DEFAULT_SETTINGS) },
          () => {
            if (chrome.runtime && chrome.runtime.lastError) {
              reject(new Error(chrome.runtime.lastError.message));
              return;
            }
            resolve(Object.assign({}, DEFAULT_SETTINGS));
          }
        );
      } catch (err) {
        reject(err);
      }
    });
  }

  /**
   * Gửi message tới Background Service Worker một cách an toàn qua Promise.
   * Luôn trả về cấu trúc `StandardResponse`.
   * @template T
   * @param {string} type - Một loại message từ `MESSAGE_TYPES`
   * @param {any} [payload] - Dữ liệu gửi kèm
   * @returns {Promise<StandardResponse<T>>}
   */
  async function sendRuntimeMessage(type, payload) {
    if (
      typeof chrome === 'undefined' ||
      !chrome ||
      !chrome.runtime ||
      typeof chrome.runtime.sendMessage !== 'function'
    ) {
      return createErrorResponse(
        ERROR_CODES.UNKNOWN_ERROR,
        'Môi trường hiện tại không hỗ trợ chrome.runtime.sendMessage.'
      );
    }

    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage(
          {
            type,
            payload: payload !== undefined ? payload : null,
            timestamp: Date.now()
          },
          (response) => {
            if (chrome.runtime.lastError) {
              resolve(
                createErrorResponse(
                  ERROR_CODES.UNKNOWN_ERROR,
                  undefined,
                  chrome.runtime.lastError.message
                )
              );
              return;
            }
            if (!response || typeof response !== 'object') {
              resolve(createSuccessResponse(response));
              return;
            }
            if (typeof response.ok === 'boolean') {
              resolve(response);
              return;
            }
            resolve(createSuccessResponse(response));
          }
        );
      } catch (err) {
        resolve(
          createErrorResponse(
            ERROR_CODES.UNKNOWN_ERROR,
            undefined,
            err && err.message ? err.message : String(err)
          )
        );
      }
    });
  }

  /**
   * Tạo khóa cache duy nhất cho một video theo ngôn ngữ gốc, nhà cung cấp dịch và phong cách dịch.
   * @param {string} videoId
   * @param {string} sourceLang
   * @param {TranslationProvider} provider
   * @param {TranslationStyle} style
   * @returns {string}
   */
  function buildVideoCacheKey(videoId, sourceLang, provider, style) {
    const cleanId = String(videoId || 'unknown').trim();
    const cleanLang = String(sourceLang || 'auto').trim().toLowerCase();
    const cleanProvider = String(provider || TRANSLATION_PROVIDERS.FREE_GTX).trim();
    const cleanStyle = String(style || TRANSLATION_STYLES.NATURAL).trim();
    return `${STORAGE_KEYS.TRANSLATION_CACHE_PREFIX}${cleanId}_${cleanLang}_${cleanProvider}_${cleanStyle}`;
  }

  // ============================================================================
  // 8. EXPORT TO GLOBAL & COMMONJS (UNIVERSAL UMD-LITE)
  // ============================================================================

  const VinaSubContracts = Object.freeze({
    // Enums & Constants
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

    // Helper Functions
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
  });

  // Gắn cố định vào globalThis (hoặc window / self) cho Content Script, Service Worker, Popup
  if (root) {
    root.VinaSubContracts = VinaSubContracts;
  }
  if (typeof globalThis !== 'undefined') {
    globalThis.VinaSubContracts = VinaSubContracts;
  }

  // Hỗ trợ thêm CommonJS cho Node.js nếu được require()
  if (typeof module !== 'undefined' && module && module.exports) {
    module.exports = VinaSubContracts;
  }
})(typeof globalThis !== 'undefined' ? globalThis : typeof self !== 'undefined' ? self : this);
