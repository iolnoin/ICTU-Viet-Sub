/**
 * @fileoverview End-to-End Integration & Regression Test Suite for IctuSubEdu / VinaSub v2.0 (Manifest V3)
 * Verifies:
 * 1. Manifest V3 (v2.0.0) & File Integrity + Popup DOM ID / CSP Invariants
 * 2. Static Security Audit: Zero innerHTML/outerHTML/eval, Zero top-level import/export in classic content scripts
 * 3. Subagent A: Caption Fetcher (JSON3, WebVTT, Udemy Sprite Block), SentenceMerger v2.0 (Dangling-Word Guard,
 *    Discourse Transition Split, Orphan Micro-Segment Consolidation, Binary Search), Lookahead Scheduler & Seek Recovery
 * 4. Subagent A (VoiceoverEngine v2.0): PCM Silence Boundary Trimming (`findAudioSilenceBoundariesFromPcm`),
 *    Zero-Cut FIFO Queue (no mid-word cutoff, dedupe, stale drift > 3.5s skip, catch-up rate 1.0x-1.58x, preservesPitch),
 *    `stopAll()`/`onVideoSeeked()`/`detachVideo()` 100% Volume Restoration (including simulated browser RAF ramp),
 *    Tech Pronunciation Normalizer
 * 5. Subagent B (Translation & Linguistics v2.0): `it-linguistics.js` Tech + Storytelling/Podcast idioms without `[[C0]]`
 *    broken modifier order, Vietnamese Natural & Author-Voice Polisher (Unicode diacritic boundaries), AI Deep Prompt check
 * 6. Subagent B: TTS Service (Text Chunking & MP3 Buffer Concat) + 2-Tier Partial Cache + Priority Rate Limiter
 * 7. Service Worker Message Router (Subtitle + Voiceover v2.0 settings `smartTailFinish`, `normalizeTechPronunciation`, Toggle)
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  DISPLAY_MODES,
  TRANSLATION_STYLES,
  TRANSLATION_PROVIDERS,
  TTS_PROVIDERS,
  VOICE_GENDERS,
  BATCH_PRIORITIES,
  MESSAGE_TYPES,
  DEFAULT_SETTINGS,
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
  buildContextualVietnamesePrompts,
  postProcessVietnameseSubtitle
} from '../src/background/translation-engine.js';

import {
  handleRuntimeMessage
} from '../src/background/service-worker.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

/**
 * Helper: strip JS line/block comments for accurate static security checks.
 * @param {string} source
 * @returns {string}
 */
function stripJsComments(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:\\])\/\/[^\n]*/g, '$1');
}

async function runTests() {
  console.log('=== [IctuSubEdu v2.0] Bắt đầu chạy bộ kiểm thử tích hợp & hồi quy toàn diện ===');

  // --------------------------------------------------------------------------
  // 1. Manifest V3 (v2.0.0) & Cấu trúc 21 file bắt buộc
  // --------------------------------------------------------------------------
  const manifestPath = path.join(ROOT_DIR, 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  assert.equal(manifest.manifest_version, 3, 'Phải là Manifest V3');
  assert.equal(manifest.version, '2.0.0', 'Phiên bản manifest.json phải là 2.0.0');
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
  console.log('✓ [1/8] Manifest V3 (v2.0.0) & Toàn bộ 21 file kiến trúc tồn tại hợp lệ.');

  // --------------------------------------------------------------------------
  // 2. Bảo mật tĩnh, CSP Manifest V3 & Kiểm tra toàn bộ DOM ID Popup
  // --------------------------------------------------------------------------
  const contentJsFiles = manifest.content_scripts.flatMap((cs) => cs.js || []);
  assert.ok(contentJsFiles.includes('src/content/voiceover-engine.js'), 'manifest.json phải nạp voiceover-engine.js');
  for (const relPath of contentJsFiles) {
    const code = fs.readFileSync(path.join(ROOT_DIR, relPath), 'utf8');
    assert.ok(
      !/^\s*(import|export)\s+/m.test(code),
      `Classic content script ${relPath} không được chứa top-level import/export`
    );
  }

  const allJsFiles = requiredFiles.filter((f) => f.endsWith('.js'));
  for (const relPath of allJsFiles) {
    const rawCode = fs.readFileSync(path.join(ROOT_DIR, relPath), 'utf8');
    const code = stripJsComments(rawCode);
    assert.ok(!/\b(innerHTML|outerHTML)\b/.test(code), `Phát hiện innerHTML/outerHTML trong mã thực thi ${relPath}`);
    assert.ok(!/\beval\s*\(/.test(code), `Phát hiện eval() không an toàn trong ${relPath}`);
    assert.ok(!/\bnew\s+Function\s*\(/.test(code), `Phát hiện new Function() không an toàn trong ${relPath}`);
  }

  const popupJs = fs.readFileSync(path.join(ROOT_DIR, 'src/popup/popup.js'), 'utf8');
  const popupHtml = fs.readFileSync(path.join(ROOT_DIR, 'src/popup/popup.html'), 'utf8');

  assert.ok(!/<script(?![^>]*\bsrc=)[^>]*>/i.test(popupHtml), 'popup.html không được chứa inline <script>');
  assert.ok(!/\son[a-z]+\s*=/i.test(popupHtml), 'popup.html không được chứa inline on* event handler');

  const htmlIds = new Set([...popupHtml.matchAll(/\bid\s*=\s*['"]([^'"]+)['"]/g)].map((m) => m[1]));
  const jsReferencedIds = new Set(
    [...popupJs.matchAll(/document\.getElementById\(\s*['"]([^'"]+)['"]\s*\)/g)].map((m) => m[1])
  );
  assert.ok(jsReferencedIds.size >= 70, `Kỳ vọng >= 70 DOM ID trong popup.js (tìm thấy ${jsReferencedIds.size})`);
  for (const id of jsReferencedIds) {
    assert.ok(htmlIds.has(id), `DOM ID '${id}' được gọi trong popup.js nhưng thiếu trong popup.html`);
  }

  for (const v2Id of [
    'btnPresetGeminiFree',
    'btnPresetGroqFree',
    'linkGeminiFreeKey',
    'linkGroqFreeKey',
    'chkSmartTailFinish',
    'chkNormalizeTechPronunciation'
  ]) {
    assert.ok(htmlIds.has(v2Id) && jsReferencedIds.has(v2Id), `Thiếu điều khiển v2.0 '${v2Id}' giữa popup.html và popup.js`);
  }

  for (const m of popupHtml.matchAll(/<a\b[^>]*href=['"]https?:\/\/[^'"]+['"][^>]*>/gi)) {
    const tag = m[0];
    assert.ok(/target=['"]_blank['"]/i.test(tag), `Link ngoài thiếu target="_blank": ${tag}`);
    assert.ok(/rel=['"][^'"]*noopener[^'"]*noreferrer[^'"]*['"]/i.test(tag), `Link ngoài thiếu rel="noopener noreferrer": ${tag}`);
  }
  console.log(`✓ [2/8] Bảo mật tĩnh MV3 (Zero XSS/eval, Classic Scripts, ${jsReferencedIds.size} Popup DOM IDs khớp 100%) PASS.`);

  // --------------------------------------------------------------------------
  // 3. CaptionFetcher, SentenceMerger v2.0 (Dangling-Word Guard, Discourse, Orphan) & Scheduler
  // --------------------------------------------------------------------------
  const {
    detectPlatformFromUrl,
    extractVideoIdFromUrl,
    parseTimedtextPayload,
    SentenceMerger,
    endsWithDanglingWord,
    startsWithDiscourseTransition,
    consolidateOrphanSegments,
    VoiceoverEngine,
    findAudioSilenceBoundariesFromPcm,
    computeDynamicSpeechRate,
    computeExactAudioPlaybackRate,
    normalizeVietnameseTechSpeech,
    hasNaturalVietnameseWebVoice,
    planLookaheadBatches,
    recoverFailedSegmentsInWindow
  } = globalThis.VinaSubContent;

  assert.equal(extractVideoIdFromUrl('https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=10s'), 'dQw4w9WgXcQ');
  assert.equal(extractVideoIdFromUrl('https://www.youtube.com/shorts/abc123XYZ89'), 'abc123XYZ89');
  assert.equal(
    extractVideoIdFromUrl('https://www.udemy.com/course/python-bootcamp/learn/lecture/12345678#overview'),
    'udemy_12345678'
  );
  assert.equal(
    detectPlatformFromUrl('https://ictu.udemybusiness.com/course/ai/learn/lecture/998877'),
    'UDEMY'
  );

  // WebVTT parser + Udemy sprite filter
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
  assert.equal(vttCues.length, 3);
  assert.equal(vttCues[0].text, 'Welcome to this Python lecture,');
  assert.equal(vttCues[2].startMs, 7000);

  const spriteVtt = `WEBVTT

00:00:00.000 --> 00:00:05.000
thumb-sprites.jpg#xywh=320,0,160,90`;
  assert.equal(parseTimedtextPayload(spriteVtt, false).length, 0);

  // Punctuated JSON3 merging
  const sampleJson3 = JSON.stringify({
    events: [
      { tStartMs: 1000, dDurationMs: 3000, segs: [{ utf8: 'Hello everyone,' }] },
      { tStartMs: 2500, dDurationMs: 2500, segs: [{ utf8: 'welcome to our new channel.' }] },
      { tStartMs: 5200, dDurationMs: 2000, segs: [{ utf8: '"This is awesome."' }] },
      { tStartMs: 7300, dDurationMs: 2000, segs: [{ utf8: 'I really hope you enjoy it!' }] }
    ]
  });
  const parsedCues = parseTimedtextPayload(sampleJson3, true);
  const merger = new SentenceMerger();
  const mergedSegments = merger.merge(parsedCues);
  assert.equal(mergedSegments.length, 3);
  assert.equal(mergedSegments[0].originalText, 'Hello everyone, welcome to our new channel.');
  assert.equal(mergedSegments[1].originalText, '"This is awesome."');
  assert.equal(mergedSegments[2].originalText, 'I really hope you enjoy it!');

  // v2.0 Dangling-Word Guard + Soft Overflow + Discourse Split (Punctuation-less YouTube ASR)
  assert.equal(endsWithDanglingWord('we deploy this to the'), true);
  assert.equal(endsWithDanglingWord('he decided to'), true);
  assert.equal(endsWithDanglingWord('the reason that'), true);
  assert.equal(endsWithDanglingWord('we stayed home because'), true);
  assert.equal(endsWithDanglingWord('build fast APIs and'), true);
  assert.equal(endsWithDanglingWord('build fast APIs.'), false);
  assert.equal(startsWithDiscourseTransition('however when latency spikes'), true);
  assert.equal(startsWithDiscourseTransition("here's the thing about caching"), true);
  assert.equal(startsWithDiscourseTransition('turns out the server crashed'), true);

  const asrDanglingCues = [
    { id: 'd0', startMs: 0, endMs: 2000, text: 'today we are going to explore how modern distributed systems handle traffic spikes across multiple regions and' },
    { id: 'd1', startMs: 2050, endMs: 3600, text: 'ensure zero downtime for the' },
    { id: 'd2', startMs: 3650, endMs: 4900, text: 'entire production cluster' },
    { id: 'd3', startMs: 4950, endMs: 6500, text: 'however when a database node fails unexpectedly' },
    { id: 'd4', startMs: 6550, endMs: 8200, text: 'the failover controller promotes a standby replica to' },
    { id: 'd5', startMs: 8250, endMs: 9500, text: 'keep serving requests because' },
    { id: 'd6', startMs: 9550, endMs: 11200, text: 'users should never see an error page' }
  ];
  const asrMerged = merger.merge(asrDanglingCues);
  assert.equal(asrMerged.length, 2, 'ASR phải gộp gọn thành 2 câu sạch theo ranh giới từ chuyển ý "however"');
  for (const seg of asrMerged) {
    assert.equal(
      endsWithDanglingWord(seg.originalText),
      false,
      `Không được cắt đoạn sau từ chức năng lửng: "${seg.originalText}"`
    );
  }
  assert.ok(asrMerged[0].originalText.endsWith('entire production cluster'), 'Phải nới mềm để hấp thụ cụm sau "the"');
  assert.ok(asrMerged[1].originalText.startsWith('however '), 'Phải tách sạch ngay trước cụm chuyển ý "however"');

  // Forced hard-overflow peel-back when exceeding SOFT_MAX_CHARS (170)
  const hardOverflowCues = [
    { id: 'h0', startMs: 0, endMs: 2500, text: 'building reliable cloud native software requires careful observability tracing structured logging metrics collection and' },
    { id: 'h1', startMs: 2550, endMs: 5000, text: 'automated alerting pipelines that' },
    { id: 'h2', startMs: 5050, endMs: 7500, text: 'continuously notify engineers immediately whenever latency thresholds exceed expectations' }
  ];
  const hardOverflowMerged = merger.merge(hardOverflowCues);
  assert.equal(hardOverflowMerged.length, 2);
  assert.equal(endsWithDanglingWord(hardOverflowMerged[0].originalText), false, 'Ngắt cứng phải lùi từ lửng "that" sang đoạn sau');
  assert.ok(hardOverflowMerged[1].originalText.startsWith('that '), 'Đoạn kế tiếp phải bắt đầu bằng từ lửng đã lùi ("that")');

  // v2.0 Orphan Micro-Segment Consolidation
  const orphanInput = [
    { segmentId: 'seg_0', index: 0, startMs: 0, endMs: 3000, durationMs: 3000, originalText: 'So we deployed the patch to staging first', sourceCueIds: ['o0'] },
    { segmentId: 'seg_1', index: 1, startMs: 3100, endMs: 3800, durationMs: 700, originalText: 'and it worked', sourceCueIds: ['o1'] },
    { segmentId: 'seg_2', index: 2, startMs: 4000, endMs: 7000, durationMs: 3000, originalText: 'Then we rolled it out globally.', sourceCueIds: ['o2'] },
    { segmentId: 'seg_3', index: 3, startMs: 7150, endMs: 7750, durationMs: 600, originalText: 'Right?', sourceCueIds: ['o3'] },
    { segmentId: 'seg_4', index: 4, startMs: 8000, endMs: 11000, durationMs: 3000, originalText: 'Everything stayed green.', sourceCueIds: ['o4'] },
    { segmentId: 'seg_5', index: 5, startMs: 11200, endMs: 11900, durationMs: 700, originalText: 'Zero errors!', sourceCueIds: ['o5'] }
  ];
  const consolidated = consolidateOrphanSegments(orphanInput);
  assert.equal(consolidated.length, 4, 'Phải gộp mảnh vụn không kết câu và từ đệm 1-2 từ, nhưng giữ câu độc lập sau dấu chấm');
  assert.equal(consolidated[0].originalText, 'So we deployed the patch to staging first and it worked');
  assert.equal(consolidated[1].originalText, 'Then we rolled it out globally. Right?');
  assert.equal(consolidated[2].originalText, 'Everything stayed green.');
  assert.equal(consolidated[3].originalText, 'Zero errors!');

  // Binary search & Seek recovery
  const activeSeg = merger.findActiveSegment(mergedSegments, 3000);
  assert.ok(activeSeg && activeSeg.index === 0);
  mergedSegments[0].translationStatus = 'FAILED';
  assert.equal(recoverFailedSegmentsInWindow(mergedSegments, 1500, 30000), 1);
  assert.equal(mergedSegments[0].translationStatus, 'PENDING');
  const batches = planLookaheadBatches(mergedSegments, 1500);
  assert.ok(batches.length >= 1 && batches[0].priority === BATCH_PRIORITIES.HIGH);
  console.log('✓ [3/8] CaptionParser, SentenceMerger v2.0 (Dangling-Word Guard, Discourse Split, Orphan Consolidation) PASS.');

  // --------------------------------------------------------------------------
  // 4. VoiceoverEngine v2.0: PCM Silence Trimming, Zero-Cut FIFO Queue, Stale Drift & Volume Restore
  // --------------------------------------------------------------------------
  // 4A. PCM Silence Boundary Trimming (`findAudioSilenceBoundariesFromPcm`)
  const sampleRate = 1000; // 1 sample = 1ms for exact deterministic math
  const pcm = new Float32Array(2000); // 2.0s total: [0..400ms] silence, [400..1500ms] speech, [1500..2000ms] silence
  for (let i = 400; i < 1500; i++) {
    pcm[i] = 0.25 * Math.sin(i * 0.1);
    if (Math.abs(pcm[i]) <= 0.015) pcm[i] = 0.2;
  }
  const pcmBounds = findAudioSilenceBoundariesFromPcm(pcm, sampleRate);
  assert.equal(pcmBounds.trimStartSec, 0.375, 'trimStartSec phải là 0.400s - 0.025s lead margin = 0.375s');
  assert.equal(pcmBounds.trimEndSec, 1.535, 'trimEndSec phải là 1.500s + 0.035s tail margin = 1.535s');
  assert.equal(pcmBounds.activeDurationMs, 1160, 'activeDurationMs phải khớp chính xác 1160ms');

  const silentPcm = new Float32Array(1000);
  const silentBounds = findAudioSilenceBoundariesFromPcm(silentPcm, sampleRate);
  assert.deepEqual(silentBounds, { trimStartSec: 0, trimEndSec: null, activeDurationMs: null });

  // 4B. Dynamic & Exact Playback Rate Fitting
  assert.equal(computeDynamicSpeechRate('Xin chào các bạn.', 4000, 1.05, 1.0, true), 1.05);
  const longRate = computeDynamicSpeechRate(
    'Chào mừng tất cả các bạn đã quay trở lại với kênh phân tích công nghệ và kiến trúc phần mềm chuyên sâu của chúng mình hôm nay.',
    3000,
    1.05,
    1.0,
    true
  );
  assert.ok(longRate > 1.2 && longRate <= 1.85);
  const exactFitRate = computeExactAudioPlaybackRate(4500, 3000, 1.05, 1.0, true, 0, true);
  assert.ok(exactFitRate >= 1.45 && exactFitRate <= 1.58, `Exact PCM Fit phải trong ngưỡng tự nhiên <= 1.58x (${exactFitRate}x)`);

  // 4C. Zero-Cut FIFO Queue (Active audio NEVER chopped mid-word, dedupe, stale > 3.5s skipped, stopAll/onVideoSeeked/detachVideo restore 100%)
  const createdAudios = [];
  class MockHtmlAudio {
    constructor(src) {
      this.src = src;
      this.preload = '';
      this.duration = 2.0;
      this.currentTime = 0;
      this.volume = 1.0;
      this.playbackRate = 1.0;
      this.preservesPitch = false;
      this.webkitPreservesPitch = false;
      this.paused = true;
      this.ended = false;
      this._listeners = new Map();
      createdAudios.push(this);
    }
    addEventListener(type, fn) {
      if (!this._listeners.has(type)) this._listeners.set(type, []);
      this._listeners.get(type).push(fn);
    }
    async play() {
      this.paused = false;
      this.ended = false;
    }
    pause() {
      this.paused = true;
    }
    emitEnded() {
      this.ended = true;
      this.paused = true;
      const fns = this._listeners.get('ended') || [];
      fns.forEach((fn) => fn());
    }
  }

  const prevGlobalAudio = globalThis.Audio;
  globalThis.Audio = MockHtmlAudio;

  try {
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
        ttsProvider: TTS_PROVIDERS.GOOGLE_TTS,
        duckingEnabled: true,
        originalVideoVolume: 0.22,
        smartTailFinish: true,
        autoFitVoiceSpeed: true
      })
    });
    voEngine.attachVideo(mockVideo);

    // Pre-populate RAM audio cache with PCM-trimmed assets
    const dummyDataUrl = 'data:audio/mpeg;base64,SUQz';
    const seg0 = { segmentId: 'seg_0', index: 0, startMs: 1000, endMs: 3000, durationMs: 2000, translatedText: 'Câu một đang đọc.' };
    const seg1Stale = { segmentId: 'seg_1', index: 1, startMs: 3100, endMs: 5000, durationMs: 1900, translatedText: 'Câu hai sẽ bị trễ.' };
    const seg2Fresh = { segmentId: 'seg_2', index: 2, startMs: 8000, endMs: 10500, durationMs: 2500, translatedText: 'Câu ba vẫn còn kịp.' };
    const seg3Queued = { segmentId: 'seg_3', index: 3, startMs: 10600, endMs: 13000, durationMs: 2400, translatedText: 'Câu bốn đang chờ.' };

    for (const s of [seg0, seg1Stale, seg2Fresh, seg3Queued]) {
      const key = voEngine._buildAudioCacheKey(s.segmentId, s.translatedText);
      voEngine._audioCache.set(key, {
        audioDataUrl: dummyDataUrl,
        trimStartSec: 0.35,
        trimEndSec: 1.75,
        activeDurationMs: 1400
      });
    }

    // Start speaking seg_0
    const started0 = await voEngine.speakSegment(seg0, 'sess_vo', 3100);
    assert.equal(started0, true, 'seg_0 phải bắt đầu phát');
    assert.equal(createdAudios.length, 1);
    const audio0 = createdAudios[0];
    assert.equal(audio0.paused, false);
    assert.equal(audio0.preservesPitch, true, 'HTMLAudioElement phải bật preservesPitch = true');
    assert.equal(audio0.currentTime, 0.35, 'Phải bỏ qua khoảng lặng đầu bằng audio.currentTime = trimStartSec');
    assert.equal(mockVideo.volume, 0.22, 'Smart Audio Ducking phải hạ âm lượng gốc xuống 22%');

    // Enqueue seg_1 (plus duplicate seg_1) and seg_2 while seg_0 is actively playing
    const queued1 = await voEngine.speakSegment(seg1Stale, 'sess_vo', 8000);
    const queued1Dup = await voEngine.speakSegment(seg1Stale, 'sess_vo', 8000);
    const queued2 = await voEngine.speakSegment(seg2Fresh, 'sess_vo', 10600);
    assert.equal(queued1, true, 'seg_1 phải được xếp hàng đợi FIFO');
    assert.equal(queued1Dup, false, 'seg_1 trùng lặp phải bị từ chối');
    assert.equal(queued2, true, 'seg_2 phải được xếp hàng đợi FIFO');
    assert.equal(audio0.paused, false, 'Zero-Cut: câu đang phát (seg_0) tuyệt đối KHÔNG bị cắt ngang giữa chữ!');
    assert.equal(createdAudios.length, 1, 'Chưa được tạo Audio mới khi seg_0 còn đang đọc');
    assert.equal(voEngine._speechQueue.length, 2, 'Hàng đợi FIFO phải chứa đúng 2 câu chưa trùng lặp');

    // Advance video time to 9.0s -> seg_1 (endMs=5000) is 4000ms (> 3500ms stale threshold) behind, seg_2 (endMs=10500) is fresh!
    mockVideo.currentTime = 9.0;
    audio0.emitEnded();
    // Flush microtasks for async _executeSpeakSegmentNow
    await new Promise((r) => setTimeout(r, 25));

    assert.equal(createdAudios.length, 2, 'Phải bỏ qua seg_1 đã trễ > 3.5s và phát thẳng seg_2');
    assert.equal(voEngine._currentSegmentId, 'seg_2', 'Câu đang phát tiếp theo phải là seg_2 (đã bỏ qua seg_1 stale)');
    const audio2 = createdAudios[1];
    assert.equal(audio2.preservesPitch, true);
    assert.ok(audio2.playbackRate >= 1.0 && audio2.playbackRate <= 1.58, `Tốc độ bắt kịp phải nằm trong [1.0, 1.58] (${audio2.playbackRate}x)`);

    // Enqueue seg_3, then test onVideoSeeked() / stopAll() clears queue and restores 100% original volume
    await voEngine.speakSegment(seg3Queued, 'sess_vo', 13500);
    assert.equal(voEngine._speechQueue.length, 1);
    voEngine.onVideoSeeked();
    assert.equal(voEngine._speechQueue.length, 0, 'onVideoSeeked() phải xóa sạch hàng đợi FIFO');
    assert.equal(voEngine.isSpeaking, false, 'onVideoSeeked() phải dừng trạng thái đang đọc');
    assert.equal(audio2.paused, true, 'Audio đang phát phải dừng ngay khi người dùng tua video');
    assert.equal(mockVideo.volume, 0.9, 'Âm lượng gốc của video phải khôi phục chính xác 90% ban đầu');

    // Regression test: detachVideo() in browser RAF mode must synchronously restore videoEl.volume to 0.9
    const prevRaf = globalThis.requestAnimationFrame;
    const prevCancelRaf = globalThis.cancelAnimationFrame;
    globalThis.requestAnimationFrame = (cb) => setTimeout(cb, 16);
    globalThis.cancelAnimationFrame = (id) => clearTimeout(id);
    try {
      const browserVideo = {
        volume: 0.9,
        muted: false,
        paused: false,
        ended: false,
        playbackRate: 1.0,
        currentTime: 1.0,
        addEventListener: () => {},
        removeEventListener: () => {}
      };
      const browserVo = new VoiceoverEngine({
        settings: Object.assign({}, DEFAULT_SETTINGS, {
          voiceoverEnabled: true,
          duckingEnabled: true,
          originalVideoVolume: 0.22
        })
      });
      browserVo._isNodeTestEnvironment = () => false;
      browserVo.attachVideo(browserVideo);
      browserVo._applyAudioDucking();
      browserVo._cancelVolumeRamp();
      browserVideo.volume = 0.22;
      browserVo.detachVideo();
      assert.equal(
        browserVideo.volume,
        0.9,
        'detachVideo() trong môi trường trình duyệt (RAF ramp) phải khôi phục đồng bộ 100% âm lượng gốc trước khi tách <video>'
      );
    } finally {
      globalThis.requestAnimationFrame = prevRaf;
      globalThis.cancelAnimationFrame = prevCancelRaf;
    }

    voEngine.detachVideo();
  } finally {
    globalThis.Audio = prevGlobalAudio;
  }

  // 4D. Tech Pronunciation Normalizer & Natural Web Voice Detector
  const spokenText = normalizeVietnameseTechSpeech('Học C++, CI/CD, API và Python trên GitHub đạt 100% hiệu quả.');
  assert.ok(spokenText.includes('xi cộng cộng'));
  assert.ok(spokenText.includes('xi ai xi đi'));
  assert.ok(spokenText.includes('ây pi ai'));
  assert.ok(spokenText.includes('pai thần'));
  assert.ok(spokenText.includes('100 phần trăm'));
  assert.equal(
    hasNaturalVietnameseWebVoice([{ lang: 'vi-VN', name: 'Microsoft HoaiMy Online (Natural)' }]),
    true
  );
  console.log('✓ [4/8] VoiceoverEngine v2.0 (PCM Silence Trim, Zero-Cut FIFO Queue, Stale Drift Skip, Volume Restore & Tech TTS) PASS.');

  // --------------------------------------------------------------------------
  // 5. Linguistics & Author-Intent Engine v2.0 (Tech Lectures + Storytelling/Podcast)
  // --------------------------------------------------------------------------
  // 5A. Verify zero [[C0]] placeholder corruption (prevents broken Vietnamese modifier order)
  const techPrep = prepareSourceTextForFreeTranslation(
    "Let's build a production-ready REST API from scratch, handle edge cases, avoid boilerplate code out of the box with Docker and Node.js.",
    TRANSLATION_STYLES.TECHNICAL
  );
  assert.ok(!/\[\[C\d+\]\]/.test(techPrep.preparedText), 'Không được chèn placeholder [[C0]] gây vỡ trật tự bổ ngữ tiếng Việt');
  assert.ok(techPrep.preparedText.includes('special boundary cases'), 'Phải chuyển đổi thành ngữ edge cases đúng từ loại tiếng Anh');
  assert.ok(techPrep.preparedText.includes('repetitive template code'), 'Phải chuyển đổi boilerplate code đúng từ loại tiếng Anh');
  assert.ok(techPrep.preparedText.includes('ready to use immediately without setup'), 'Phải chuyển đổi out of the box');
  const techRestored = techPrep.restoreFn(techPrep.preparedText);
  assert.ok(techRestored.includes('REST API'), 'Phải bảo vệ và khôi phục nguyên định danh REST API');
  assert.ok(techRestored.includes('Docker'), 'Phải bảo vệ và khôi phục nguyên định danh Docker');
  assert.ok(techRestored.includes('Node.js'), 'Phải bảo vệ và khôi phục nguyên định danh Node.js');

  // 5B. Storytelling / Podcast / Analysis idioms pre-translation rewrites
  const storyPrep = prepareSourceTextForFreeTranslation(
    "Long story short, here's the catch: she went down a rabbit hole, unpacked the elephant in the room, and doubled down on her bread and butter at the end of the day.",
    TRANSLATION_STYLES.NATURAL
  );
  assert.ok(!/\[\[C\d+\]\]/.test(storyPrep.preparedText), 'Không được chèn [[C0]] vào câu storytelling');
  assert.ok(storyPrep.preparedText.includes('to put it briefly'), 'Phải diễn giải thành ngữ Long story short');
  assert.ok(storyPrep.preparedText.includes('here is the hidden drawback'), 'Phải diễn giải here\'s the catch');
  assert.ok(storyPrep.preparedText.includes('got deeply absorbed in an endless topic'), 'Phải diễn giải went down a rabbit hole');
  assert.ok(storyPrep.preparedText.includes('obvious uncomfortable issue everyone avoids mentioning'), 'Phải diễn giải elephant in the room');
  assert.ok(storyPrep.preparedText.includes('committed even more strongly to'), 'Phải diễn giải doubled down on');
  assert.ok(storyPrep.preparedText.includes('core foundation and main strength'), 'Phải diễn giải bread and butter');
  assert.ok(storyPrep.preparedText.includes('ultimately'), 'Phải diễn giải at the end of the day');

  // 5C. Vietnamese Natural & Author-Voice Post-Polisher (Unicode diacritic boundaries + zero broken modifier order)
  const polishedTech = polishVietnameseItSubtitle(
    'Cơ chế dưới mui xe và khóa chết khi xây dựng sẵn sàng triển khai thực tế REST API.',
    TRANSLATION_STYLES.TECHNICAL
  );
  assert.ok(polishedTech.includes('bên trong cơ chế hoạt động'), 'Phải hậu xử lý "dưới mui xe"');
  assert.ok(polishedTech.includes('tắc nghẽn deadlock'), 'Phải hậu xử lý "khóa chết"');
  assert.ok(polishedTech.includes('REST API sẵn sàng triển khai thực tế'), 'Phải sửa triệt để trật tự danh-tính từ REST API');

  const polishedStory = polishVietnameseItSubtitle(
    'Ở cuối ngày, nó là quan trọng để đối mặt con voi trong phòng thay vì đi xuống một lỗ thỏ.',
    TRANSLATION_STYLES.NATURAL
  );
  assert.ok(polishedStory.includes('Rốt cuộc thì'), 'Unicode boundary phải khớp "Ở cuối ngày" có dấu');
  assert.ok(polishedStory.includes('điều quan trọng là phải'), 'Phải làm mượt calque "nó là quan trọng để"');
  assert.ok(polishedStory.includes('vấn đề hiển nhiên mà ai cũng né tránh'), 'Phải làm mượt "con voi trong phòng"');
  assert.ok(polishedStory.includes('cuốn sâu vào vòng xoáy tìm hiểu bất tận'), 'Phải làm mượt "đi xuống một lỗ thỏ"');

  // Verify Node.js / Next.js dots are NOT split by punctuation spacing
  const dotSafe = postProcessVietnameseSubtitle('Chúng ta dùng Node.js và Next.js để xây dựng REST API.', TRANSLATION_STYLES.TECHNICAL);
  assert.ok(dotSafe.includes('Node.js') && dotSafe.includes('Next.js'), 'Không được tách dấu chấm trong Node.js / Next.js');

  // 5D. AI Deep Author-Intent Prompt checks
  const { systemPrompt } = buildContextualVietnamesePrompts({
    items: [{ segmentId: 'p0', index: 0, originalText: "Here's the catch." }],
    previousContext: [{ index: -1, originalText: 'Hey everyone.', translatedText: 'Chào các bạn.' }],
    style: TRANSLATION_STYLES.NATURAL
  });
  assert.ok(systemPrompt.includes('Ý ĐỒ TÁC GIẢ'), 'System Prompt AI phải nhấn mạnh bám sát ý đồ tác giả');
  assert.ok(systemPrompt.includes('PREVIOUS_CONTEXT'), 'System Prompt AI phải khóa nhất quán đại từ theo PREVIOUS_CONTEXT');
  console.log('✓ [5/8] Translation & Linguistics v2.0 (Tech + Storytelling Idioms, Zero Broken Word Order, AI Author-Intent Prompt) PASS.');

  // --------------------------------------------------------------------------
  // 6. TTS Service (Text Chunking & MP3 Buffer Concat) + 2-Tier Partial Cache
  // --------------------------------------------------------------------------
  const longSentenceForTts = 'Đây là câu thuyết minh tiếng Việt đầu tiên rất tự nhiên, và tiếp theo là mệnh đề thứ hai giải thích sâu hơn về cách hoạt động của hệ thống lồng tiếng tự động trên trình phát YouTube mà không làm gián đoạn trải nghiệm nghe nhìn của người xem.';
  const ttsChunks = splitTextForGoogleTts(longSentenceForTts, 120);
  assert.ok(ttsChunks.length >= 2);
  for (const chunk of ttsChunks) {
    assert.ok(chunk.length <= 120);
  }

  const buf1 = new Uint8Array([0x49, 0x44, 0x33]).buffer;
  const buf2 = new Uint8Array([0xff, 0xfb, 0x90]).buffer;
  const combinedBuf = concatArrayBuffers([buf1, buf2]);
  assert.equal(combinedBuf.byteLength, 6);
  const dataUrl = arrayBufferToBase64DataUrl(combinedBuf, 'audio/mpeg');
  assert.ok(dataUrl.startsWith('data:audio/mpeg;base64,'));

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
  console.log('✓ [6/8] TTS Audio Chunking/MP3 DataURL & 2-Tier Partial Cache PASS.');

  // --------------------------------------------------------------------------
  // 7. Priority Rate Limiter (HIGH > NORMAL > LOW)
  // --------------------------------------------------------------------------
  const limiter = new TranslationRateLimiter({ maxConcurrencyPerProvider: 1 });
  const executionOrder = [];

  const p1 = limiter.enqueue(
    { sessionId: 'sess_1', provider: 'GEMINI', priority: BATCH_PRIORITIES.LOW },
    async () => {
      await new Promise((r) => setTimeout(r, 30));
      executionOrder.push('LOW_1');
      return 'ok';
    }
  );
  const p2 = limiter.enqueue(
    { sessionId: 'sess_1', provider: 'GEMINI', priority: BATCH_PRIORITIES.NORMAL },
    async () => {
      executionOrder.push('NORMAL_2');
      return 'ok';
    }
  );
  const p3 = limiter.enqueue(
    { sessionId: 'sess_1', provider: 'GEMINI', priority: BATCH_PRIORITIES.HIGH },
    async () => {
      executionOrder.push('HIGH_3');
      return 'ok';
    }
  );

  await Promise.all([p1, p2, p3]);
  assert.deepEqual(executionOrder, ['LOW_1', 'HIGH_3', 'NORMAL_2']);
  console.log('✓ [7/8] Priority Queue (HIGH > NORMAL > LOW) PASS.');

  // --------------------------------------------------------------------------
  // 8. Service Worker Message Router (Subtitle + Voiceover v2.0 Toggles & Presets)
  // --------------------------------------------------------------------------
  const pingRes = await handleRuntimeMessage({ type: MESSAGE_TYPES.PING });
  assert.equal(pingRes.ok, true);
  assert.equal(pingRes.data.pong, true);

  const updateRes = await handleRuntimeMessage({
    type: MESSAGE_TYPES.UPDATE_SETTINGS,
    payload: {
      displayMode: DISPLAY_MODES.VI_ONLY,
      style: TRANSLATION_STYLES.TECHNICAL,
      provider: TRANSLATION_PROVIDERS.OPENAI_COMPATIBLE,
      aiModel: 'llama-3.3-70b-versatile',
      customApiEndpoint: 'https://api.groq.com/openai/v1/chat/completions',
      voiceoverEnabled: true,
      ttsProvider: TTS_PROVIDERS.GOOGLE_TTS,
      voiceGender: VOICE_GENDERS.FEMALE,
      voiceSpeed: 1.1,
      originalVideoVolume: 0.25,
      smartTailFinish: false,
      normalizeTechPronunciation: false
    }
  });
  assert.equal(updateRes.ok, true);
  assert.equal(updateRes.data.displayMode, DISPLAY_MODES.VI_ONLY);
  assert.equal(updateRes.data.aiModel, 'llama-3.3-70b-versatile');
  assert.equal(updateRes.data.customApiEndpoint, 'https://api.groq.com/openai/v1/chat/completions');
  assert.equal(updateRes.data.smartTailFinish, false);
  assert.equal(updateRes.data.normalizeTechPronunciation, false);

  const toggleVoRes = await handleRuntimeMessage({
    type: MESSAGE_TYPES.TOGGLE_VOICEOVER,
    payload: { voiceoverEnabled: false }
  });
  assert.equal(toggleVoRes.ok, true);
  assert.equal(toggleVoRes.data.voiceoverEnabled, false);
  console.log('✓ [8/8] Service Worker Message Router (v2.0 Presets, Voiceover Toggles & Toggle) PASS.');

  console.log('=== TẤT CẢ 8/8 NHÓM KIỂM THỬ TÍCH HỢP ICTUSUBEDU v2.0 ĐỀU PASS 100% ===');
}

runTests().catch((err) => {
  console.error('Kiểm thử thất bại:', err);
  process.exit(1);
});
