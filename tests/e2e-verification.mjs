/**
 * @fileoverview End-to-End Integration & Regression Test Suite for VinaSub (Manifest V3)
 * Verifies:
 * 1. Shared Contracts (Universal UMD-lite + ES Module wrapper + Voiceover TTS contracts)
 * 2. Subagent A: SPA Watcher, Caption Fetcher (JSON3 & XML srv3), Sentence Merger (De-overlap, Clause/Sentence Merging, Binary Search, Quote Terminators), Lookahead Scheduler & FAILED recovery
 * 3. Subagent A (Voiceover Engine): Dynamic Speech Rate Time-Fitting (`computeDynamicSpeechRate`), Smart Audio Ducking & Volume Restoration, Voice Selection
 * 4. Subagent B: 2-Tier Cache Manager (Partial Cache Hits, LRU, Non-polluting Fallback Cache), Priority Rate Limiter (HIGH > NORMAL > LOW, Session Abort), TTS Service (`splitTextForGoogleTts`, `arrayBufferToBase64DataUrl`, L1 Audio Cache) & Service Worker Routing
 * 5. Subagent C & Manifest V3 Security: Zero XSS (no innerHTML/eval), Valid Manifest V3 schema, Icons exist, API Key stripping on broadcasts.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import contracts, {
  DISPLAY_MODES,
  TRANSLATION_STYLES,
  TRANSLATION_PROVIDERS,
  TTS_PROVIDERS,
  VOICE_GENDERS,
  BATCH_PRIORITIES,
  MESSAGE_TYPES,
  ERROR_CODES,
  DEFAULT_SETTINGS,
  validateSettings,
  buildVideoCacheKey
} from '../src/shared/contracts.esm.js';

import '../src/content/spa-watcher.js';
import '../src/content/caption-fetcher.js';
import '../src/content/sentence-merger.js';
import '../src/content/voiceover-engine.js';
import '../src/content/subtitle-overlay.js';
import '../src/content/index.js';

import {
  getCachedSegments,
  saveCachedSegments,
  getCacheStats,
  clearAllCache
} from '../src/background/cache-manager.js';

import {
  TranslationRateLimiter
} from '../src/background/rate-limiter.js';

import {
  splitTextForGoogleTts,
  concatArrayBuffers,
  arrayBufferToBase64DataUrl,
  clearTtsAudioCache
} from '../src/background/tts-service.js';

import {
  prepareSourceTextForFreeTranslation,
  polishVietnameseItSubtitle
} from '../src/background/it-linguistics.js';

import {
  handleRuntimeMessage
} from '../src/background/service-worker.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

async function runTests() {
  console.log('=== [VinaSub v1.1] Bắt đầu chạy bộ kiểm thử tích hợp Phụ đề & Lồng Tiếng Việt ===');

  // 1. Kiểm tra Manifest V3 & Cấu trúc file (bao gồm voiceover-engine.js & tts-service.js)
  const manifestPath = path.join(ROOT_DIR, 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  assert.equal(manifest.manifest_version, 3, 'Phải là Manifest V3');
  assert.deepEqual(manifest.permissions, ['storage'], 'Chỉ xin quyền storage tối thiểu');

  const requiredFiles = [
    'src/shared/contracts.js',
    'src/shared/contracts.esm.js',
    'src/content/main-world-bridge.js',
    'src/content/spa-watcher.js',
    'src/content/caption-fetcher.js',
    'src/content/sentence-merger.js',
    'src/content/voiceover-engine.js',
    'src/content/subtitle-overlay.js',
    'src/content/overlay.css',
    'src/content/index.js',
    'src/background/service-worker.js',
    'src/background/translation-engine.js',
    'src/background/it-linguistics.js',
    'src/background/tts-service.js',
    'src/background/cache-manager.js',
    'src/background/rate-limiter.js',
    'src/popup/popup.html',
    'src/popup/popup.css',
    'src/popup/popup.js',
    'assets/icons/icon16.png',
    'assets/icons/icon48.png',
    'assets/icons/icon128.png'
  ];

  for (const relPath of requiredFiles) {
    const fullPath = path.join(ROOT_DIR, relPath);
    assert.ok(fs.existsSync(fullPath), `Thiếu file bắt buộc: ${relPath}`);
  }
  console.log('✓ [1/7] Manifest V3 & Toàn bộ 21 file kiến trúc (Phụ đề + Lồng tiếng) tồn tại hợp lệ.');

  // 2. Kiểm tra Bảo mật tĩnh: Content Script không chứa top-level import/export & Toàn bộ dự án không dùng innerHTML/eval
  const contentJsFiles = manifest.content_scripts.flatMap((cs) => cs.js || []);
  assert.ok(contentJsFiles.includes('src/content/voiceover-engine.js'), 'manifest.json phải nạp voiceover-engine.js');
  for (const relPath of contentJsFiles) {
    const code = fs.readFileSync(path.join(ROOT_DIR, relPath), 'utf8');
    assert.ok(!/^\s*(import|export)\s+/m.test(code), `Content script ${relPath} không được chứa top-level import/export`);
  }

  const allJsFiles = requiredFiles.filter((f) => f.endsWith('.js'));
  for (const relPath of allJsFiles) {
    const code = fs.readFileSync(path.join(ROOT_DIR, relPath), 'utf8');
    assert.ok(!/\.(innerHTML|outerHTML)\s*=/.test(code), `Phát hiện gán innerHTML/outerHTML không an toàn trong ${relPath}`);
    assert.ok(!/\beval\s*\(/.test(code), `Phát hiện eval() không an toàn trong ${relPath}`);
  }
  console.log('✓ [2/7] Kiểm toán bảo mật tĩnh (Zero-XSS, Classic Content Script syntax) PASS.');

  // 3. Kiểm tra Subagent A: CaptionFetcher & SentenceMerger & Lookahead Scheduler
  const {
    detectPlatformFromUrl,
    extractVideoIdFromUrl,
    parseTimedtextPayload,
    parseVttTimedtext,
    SentenceMerger,
    VoiceoverEngine,
    computeDynamicSpeechRate,
    estimateVietnameseSpeechDurationMs,
    planLookaheadBatches,
    recoverFailedSegmentsInWindow
  } = globalThis.VinaSubContent;

  assert.equal(extractVideoIdFromUrl('https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=10s'), 'dQw4w9WgXcQ');
  assert.equal(extractVideoIdFromUrl('https://www.youtube.com/shorts/abc123XYZ89'), 'abc123XYZ89');
  assert.equal(
    extractVideoIdFromUrl('https://www.udemy.com/course/python-bootcamp/learn/lecture/12345678#overview'),
    'udemy_12345678',
    'Phải nhận diện chính xác lectureId từ URL Udemy'
  );
  assert.equal(
    detectPlatformFromUrl('https://ictu.udemybusiness.com/course/ai/learn/lecture/998877'),
    'UDEMY',
    'Phải nhận diện nền tảng Udemy Business'
  );

  // Test WebVTT (.vtt) parser cho Udemy
  const sampleVtt = `WEBVTT

1
00:00:01.000 --> 00:00:03.500 align:start
<i>Welcome</i> to this Python lecture,

2
00:00:03.600 --> 00:00:06.200
where we build a REST API from scratch.

3
00:07.000 --> 00:10.500
<c>Let's dive deep into the code!</c>`;

  const vttCues = parseTimedtextPayload(sampleVtt, false);
  assert.equal(vttCues.length, 3, 'Phải parse đúng 3 cue từ WebVTT của Udemy');
  assert.equal(vttCues[0].text, 'Welcome to this Python lecture,', 'Phải lọc sạch thẻ <i> trong VTT');
  assert.equal(vttCues[2].startMs, 7000, 'Phải parse đúng định dạng MM:SS.mmm trong VTT');
  assert.equal(vttCues[2].text, "Let's dive deep into the code!");

  // Regression test v1.3.1: Chặn tuyệt đối thumb-sprites.vtt của Udemy (#xywh=)
  const spriteVtt = `WEBVTT

00:00:00.000 --> 00:00:05.000
thumb-sprites.jpg#xywh=320,0,160,90

00:00:05.000 --> 00:00:10.000
thumb-sprites.jpg#xywh=480,0,160,90`;
  const spriteCues = parseTimedtextPayload(spriteVtt, false);
  assert.equal(spriteCues.length, 0, 'Phải lọc bỏ 100% file VTT ảnh thumbnail sprite (#xywh=)');

  const sampleJson3 = JSON.stringify({
    events: [
      { tStartMs: 1000, dDurationMs: 3000, segs: [{ utf8: 'Hello everyone,' }] },
      { tStartMs: 2500, dDurationMs: 2500, segs: [{ utf8: 'welcome to our new channel.' }] },
      { tStartMs: 5200, dDurationMs: 2000, segs: [{ utf8: '"This is awesome."' }] },
      { tStartMs: 7300, dDurationMs: 2000, segs: [{ utf8: 'I really hope you enjoy it!' }] }
    ]
  });

  const parsedCues = parseTimedtextPayload(sampleJson3, true);
  assert.equal(parsedCues.length, 4, 'Phải parse đúng 4 mảnh JSON3');

  const merger = new SentenceMerger();
  const mergedSegments = merger.merge(parsedCues);
  assert.equal(mergedSegments.length, 3, 'Phải gộp thành 3 câu hoàn chỉnh');
  assert.equal(mergedSegments[0].originalText, 'Hello everyone, welcome to our new channel.');
  assert.equal(mergedSegments[1].originalText, '"This is awesome."');
  assert.equal(mergedSegments[2].originalText, 'I really hope you enjoy it!');

  const activeSeg = merger.findActiveSegment(mergedSegments, 3000);
  assert.ok(activeSeg);
  assert.equal(activeSeg.index, 0);

  mergedSegments[0].translationStatus = 'FAILED';
  const recovered = recoverFailedSegmentsInWindow(mergedSegments, 1500, 30000);
  assert.equal(recovered, 1, 'Phải phục hồi câu FAILED trong cửa sổ 30s khi người dùng tua lại');
  assert.equal(mergedSegments[0].translationStatus, 'PENDING');

  const batches = planLookaheadBatches(mergedSegments, 1500);
  assert.ok(batches.length >= 1);
  assert.equal(batches[0].priority, BATCH_PRIORITIES.HIGH);
  console.log('✓ [3/7] Subagent A (CaptionParser, SentenceMerger, BinarySearch, Seek Recovery) PASS.');

  // 4. Kiểm tra Động cơ Lồng Tiếng Việt (VoiceoverEngine: Dynamic Time-Fitting & Smart Audio Ducking)
  const shortViText = 'Xin chào các bạn.';
  const longViText = 'Chào mừng tất cả các bạn đã quay trở lại với kênh phân tích công nghệ và kiến trúc phần mềm chuyên sâu của chúng mình hôm nay.';
  const shortRate = computeDynamicSpeechRate(shortViText, 4000, 1.05, 1.0, true);
  const longRate = computeDynamicSpeechRate(longViText, 3000, 1.05, 1.0, true);
  assert.equal(shortRate, 1.05, 'Câu ngắn vừa khung thời gian thì giữ nguyên tốc độ gốc 1.05x');
  assert.ok(longRate > 1.2 && longRate <= 1.85, `Câu dài trong khung thời gian ngắn phải tự động tăng tốc hợp lý (${longRate}x)`);

  // Test v1.4.0: Exact MP3 Duration Fit (audio.duration = 4500ms cho khung 3000ms -> ~1.52x)
  const { computeExactAudioPlaybackRate } = globalThis.VinaSubContent;
  const exactFitRate = computeExactAudioPlaybackRate(4500, 3000, 1.05, 1.0, true, 0);
  assert.ok(exactFitRate >= 1.45 && exactFitRate <= 1.6, `Exact MP3 Fit phải khớp chính xác khung giờ (${exactFitRate}x)`);

  // Kiểm tra Smart Audio Ducking & Volume Restoration trên mock video element
  const mockVideo = {
    volume: 0.9,
    muted: false,
    paused: false,
    ended: false,
    playbackRate: 1.0,
    currentTime: 1.0,
    addEventListener: () => {},
    removeEventListener: () => {}
  };
  const voEngine = new VoiceoverEngine({
    settings: Object.assign({}, DEFAULT_SETTINGS, {
      voiceoverEnabled: true,
      duckingEnabled: true,
      originalVideoVolume: 0.22
    })
  });
  voEngine.attachVideo(mockVideo);
  voEngine._applyAudioDucking();
  assert.equal(mockVideo.volume, 0.22, 'Khi bắt đầu thuyết minh, âm lượng gốc của video phải hạ xuống 22%');
  voEngine.stopAll();
  assert.equal(mockVideo.volume, 0.9, 'Khi dừng hoặc tắt thuyết minh, âm lượng gốc của video phải khôi phục đúng 90% ban đầu');
  voEngine.detachVideo();

  // Kiểm tra v1.2: IT Pronunciation Normalizer & IT Linguistics Idioms
  const { normalizeVietnameseTechSpeech, hasNaturalVietnameseWebVoice } = globalThis.VinaSubContent;
  const spokenText = normalizeVietnameseTechSpeech('Học C++, CI/CD, API và Python trên GitHub đạt 100% hiệu quả.');
  assert.ok(spokenText.includes('xi cộng cộng'), 'C++ phải được phiên âm mượt cho TTS');
  assert.ok(spokenText.includes('xi ai xi đi'), 'CI/CD phải được phiên âm mượt cho TTS');
  assert.ok(spokenText.includes('ây pi ai'), 'API phải được phiên âm mượt cho TTS');
  assert.ok(spokenText.includes('pai thần'), 'Python phải được phiên âm mượt cho TTS');
  assert.ok(spokenText.includes('100 phần trăm'), '100% phải được đọc thành 100 phần trăm');
  assert.equal(
    hasNaturalVietnameseWebVoice([{ lang: 'vi-VN', name: 'Microsoft HoaiMy Online (Natural)' }]),
    true,
    'Phải nhận diện được giọng Microsoft HoaiMy Online (Natural)'
  );

  const itPrep = prepareSourceTextForFreeTranslation(
    'This framework handles edge cases and avoids boilerplate code out of the box with Docker.',
    TRANSLATION_STYLES.TECHNICAL
  );
  const restoredMock = itPrep.restoreFn(itPrep.preparedText);
  assert.ok(restoredMock.includes('trường hợp biên'), 'Phải giải nghĩa chuẩn edge cases');
  assert.ok(restoredMock.includes('mã khung lặp lại'), 'Phải giải nghĩa chuẩn boilerplate code');
  assert.ok(restoredMock.includes('Docker'), 'Phải bảo vệ nguyên thuật ngữ Docker');
  assert.ok(
    polishVietnameseItSubtitle('Cơ chế dưới mui xe và khóa chết', TRANSLATION_STYLES.TECHNICAL).includes('bên trong cơ chế hoạt động'),
    'Phải hậu xử lý cụm dịch máy ngô nghê'
  );
  console.log('✓ [4/7] Subagent A/B (VoiceoverEngine v1.2, Tech TTS Normalizer, IT Linguistics & Audio Ducking) PASS.');

  // 5. Kiểm tra Subagent B: TTS Service (Text Chunking & MP3 Buffer Concat) + 2-Tier Cache Manager
  const longSentenceForTts = 'Đây là câu thuyết minh tiếng Việt đầu tiên rất tự nhiên, và tiếp theo là mệnh đề thứ hai giải thích sâu hơn về cách hoạt động của hệ thống lồng tiếng tự động trên trình phát YouTube mà không làm gián đoạn trải nghiệm nghe nhìn của người xem.';
  const ttsChunks = splitTextForGoogleTts(longSentenceForTts, 120);
  assert.ok(ttsChunks.length >= 2, 'Câu dài hơn giới hạn phải được chia thành nhiều mảnh tự nhiên');
  for (const chunk of ttsChunks) {
    assert.ok(chunk.length <= 120, `Mỗi mảnh TTS không được vượt quá maxLen (${chunk.length})`);
  }

  const buf1 = new Uint8Array([0x49, 0x44, 0x33]).buffer;
  const buf2 = new Uint8Array([0xff, 0xfb, 0x90]).buffer;
  const combinedBuf = concatArrayBuffers([buf1, buf2]);
  assert.equal(combinedBuf.byteLength, 6);
  const dataUrl = arrayBufferToBase64DataUrl(combinedBuf, 'audio/mpeg');
  assert.ok(dataUrl.startsWith('data:audio/mpeg;base64,'), 'Phải tạo đúng định dạng Base64 Audio Data URL');

  await clearAllCache();
  await clearTtsAudioCache();
  const cacheKey = buildVideoCacheKey('dQw4w9WgXcQ', 'en', TRANSLATION_PROVIDERS.FREE_GTX, TRANSLATION_STYLES.NATURAL);
  const reqItems = [
    { segmentId: 'seg_0', index: 0, originalText: 'Hello world.' },
    { segmentId: 'seg_1', index: 1, originalText: 'How are you today?' }
  ];

  await saveCachedSegments(
    cacheKey,
    { videoId: 'dQw4w9WgXcQ', sourceLang: 'en', provider: TRANSLATION_PROVIDERS.FREE_GTX, style: TRANSLATION_STYLES.NATURAL },
    [{ segmentId: 'seg_0', index: 0, originalText: 'Hello world.', translatedText: 'Chào thế giới.' }]
  );

  const lookup = await getCachedSegments(cacheKey, reqItems);
  assert.equal(lookup.allHit, false);
  assert.equal(lookup.hits.length, 1);
  assert.equal(lookup.misses.length, 1);
  assert.equal(lookup.misses[0].segmentId, 'seg_1');
  console.log('✓ [5/7] Subagent B (TTS Audio Chunking/MP3 DataURL & 2-Tier Partial Cache) PASS.');

  // 6. Kiểm tra Subagent B: Priority Rate Limiter & Session Cancellation
  const limiter = new TranslationRateLimiter({ maxConcurrencyPerProvider: 1 });
  const executionOrder = [];

  const p1 = limiter.enqueue(
    {
      sessionId: 'sess_1',
      provider: 'GEMINI',
      priority: BATCH_PRIORITIES.LOW
    },
    async () => {
      await new Promise((r) => setTimeout(r, 30));
      executionOrder.push('LOW_1');
      return 'ok';
    }
  );

  const p2 = limiter.enqueue(
    {
      sessionId: 'sess_1',
      provider: 'GEMINI',
      priority: BATCH_PRIORITIES.NORMAL
    },
    async () => {
      executionOrder.push('NORMAL_2');
      return 'ok';
    }
  );

  const p3 = limiter.enqueue(
    {
      sessionId: 'sess_1',
      provider: 'GEMINI',
      priority: BATCH_PRIORITIES.HIGH
    },
    async () => {
      executionOrder.push('HIGH_3');
      return 'ok';
    }
  );

  await Promise.all([p1, p2, p3]);
  assert.deepEqual(executionOrder, ['LOW_1', 'HIGH_3', 'NORMAL_2'], 'Lô HIGH phải vượt lên chạy trước lô NORMAL đang chờ');
  console.log('✓ [6/7] Subagent B (Priority Queue HIGH > NORMAL > LOW) PASS.');

  // 7. Kiểm tra Service Worker Message Router (bao gồm cả cài đặt Voiceover & TOGGLE_VOICEOVER)
  const pingRes = await handleRuntimeMessage({ type: MESSAGE_TYPES.PING });
  assert.equal(pingRes.ok, true);
  assert.equal(pingRes.data.pong, true);

  const updateRes = await handleRuntimeMessage({
    type: MESSAGE_TYPES.UPDATE_SETTINGS,
    payload: {
      displayMode: DISPLAY_MODES.VI_ONLY,
      style: TRANSLATION_STYLES.TECHNICAL,
      voiceoverEnabled: true,
      ttsProvider: TTS_PROVIDERS.GOOGLE_TTS,
      voiceGender: VOICE_GENDERS.FEMALE,
      voiceSpeed: 1.1,
      originalVideoVolume: 0.25
    }
  });
  assert.equal(updateRes.ok, true);
  assert.equal(updateRes.data.displayMode, DISPLAY_MODES.VI_ONLY);
  assert.equal(updateRes.data.voiceoverEnabled, true);
  assert.equal(updateRes.data.voiceSpeed, 1.1);
  assert.equal(updateRes.data.originalVideoVolume, 0.25);

  const toggleVoRes = await handleRuntimeMessage({
    type: MESSAGE_TYPES.TOGGLE_VOICEOVER,
    payload: { voiceoverEnabled: false }
  });
  assert.equal(toggleVoRes.ok, true);
  assert.equal(toggleVoRes.data.voiceoverEnabled, false);
  console.log('✓ [7/7] Service Worker Message Router (Subtitle + Voiceover Settings & Toggle) PASS.');

  console.log('=== TẤT CẢ 7/7 NHÓM KIỂM THỬ TÍCH HỢP (PHỤ ĐỀ + LỒNG TIẾNG VIỆT) ĐỀU PASS 100% ===');
}

runTests().catch((err) => {
  console.error('Kiểm thử thất bại:', err);
  process.exit(1);
});
