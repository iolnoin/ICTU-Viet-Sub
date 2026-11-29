/**
 * @fileoverview VinaSub 2-Tier Translation Cache Manager (L1 Memory Map + L2 chrome.storage.local)
 *
 * Features:
 * - L1 in-memory Map cache for sub-millisecond lookups during active playback & seeking.
 * - L2 persistent cache in `chrome.storage.local` with automatic LRU eviction and 7-day TTL expiration.
 * - Fine-grained segment-level caching (keyed by `segmentId` + lightweight FNV-1a text hash)
 *   enabling Partial Cache Hits (e.g., if 8 of 12 segments in a batch are cached, only 4 need API calls).
 * - Safe fallback to in-memory storage when running in Node.js unit tests without `chrome.storage.local`.
 */

import {
  STORAGE_KEYS,
  BATCH_CONFIG,
  buildVideoCacheKey
} from '../shared/contracts.esm.js';

/**
 * Lightweight deterministic 32-bit FNV-1a hash for original subtitle text verification.
 * Ensures that if a segmentId is reused with different text, stale translations are not returned.
 * @param {string} text
 * @returns {string}
 */
export function hashSegmentText(text) {
  const normalized = String(text || '').trim().replace(/\s+/g, ' ');
  let hash = 0x811c9dc5;
  for (let i = 0; i < normalized.length; i++) {
    hash ^= normalized.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(36);
}

/**
 * @typedef {Object} CachedSegmentRecord
 * @property {string} segmentId
 * @property {number} index
 * @property {string} textHash
 * @property {string} originalText
 * @property {string} translatedText
 * @property {number} updatedAt
 */

/**
 * @typedef {Object} VideoCacheEntry
 * @property {string} cacheKey
 * @property {string} videoId
 * @property {string} sourceLang
 * @property {string} provider
 * @property {string} style
 * @property {number} createdAt
 * @property {number} lastAccessedAt
 * @property {Record<string, CachedSegmentRecord>} segments
 */

/**
 * @typedef {Object} CacheIndexItem
 * @property {string} cacheKey
 * @property {string} videoId
 * @property {number} lastAccessedAt
 * @property {number} createdAt
 * @property {number} segmentCount
 * @property {number} approximateBytes
 */

// L1 Memory Cache: Map<cacheKey, VideoCacheEntry>
const l1MemoryCache = new Map();

// Fallback L2 storage for Node.js testing environments where chrome.storage.local is absent
const l2FallbackStore = new Map();

// Serialized mutex queue for index modifications to prevent race conditions during concurrent batches
let indexMutationChain = Promise.resolve();

/**
 * Checks whether `chrome.storage.local` is available.
 * @returns {boolean}
 */
function hasChromeStorage() {
  return Boolean(
    typeof chrome !== 'undefined' &&
      chrome &&
      chrome.storage &&
      chrome.storage.local &&
      typeof chrome.storage.local.get === 'function'
  );
}

/**
 * Low-level storage reader supporting both `chrome.storage.local` and Node fallback.
 * @param {string | string[] | null} keys
 * @returns {Promise<Record<string, any>>}
 */
async function storageGet(keys) {
  if (!hasChromeStorage()) {
    if (keys === null) {
      const all = {};
      for (const [k, v] of l2FallbackStore.entries()) {
        all[k] = structuredClone ? structuredClone(v) : JSON.parse(JSON.stringify(v));
      }
      return all;
    }
    const keyList = Array.isArray(keys) ? keys : [keys];
    const result = {};
    for (const k of keyList) {
      if (l2FallbackStore.has(k)) {
        const val = l2FallbackStore.get(k);
        result[k] = structuredClone ? structuredClone(val) : JSON.parse(JSON.stringify(val));
      }
    }
    return result;
  }

  return new Promise((resolve) => {
    try {
      chrome.storage.local.get(keys, (res) => {
        if (chrome.runtime && chrome.runtime.lastError) {
          resolve({});
          return;
        }
        resolve(res || {});
      });
    } catch (_err) {
      resolve({});
    }
  });
}

/**
 * Low-level storage writer supporting both `chrome.storage.local` and Node fallback.
 * @param {Record<string, any>} items
 * @returns {Promise<void>}
 */
async function storageSet(items) {
  if (!hasChromeStorage()) {
    for (const [k, v] of Object.entries(items)) {
      l2FallbackStore.set(k, structuredClone ? structuredClone(v) : JSON.parse(JSON.stringify(v)));
    }
    return;
  }

  return new Promise((resolve) => {
    try {
      chrome.storage.local.set(items, () => {
        resolve();
      });
    } catch (_err) {
      resolve();
    }
  });
}

/**
 * Low-level storage remover supporting both `chrome.storage.local` and Node fallback.
 * @param {string | string[]} keys
 * @returns {Promise<void>}
 */
async function storageRemove(keys) {
  const keyList = Array.isArray(keys) ? keys : [keys];
  if (keyList.length === 0) return;

  if (!hasChromeStorage()) {
    for (const k of keyList) {
      l2FallbackStore.delete(k);
    }
    return;
  }

  return new Promise((resolve) => {
    try {
      chrome.storage.local.remove(keyList, () => {
        resolve();
      });
    } catch (_err) {
      resolve();
    }
  });
}

/**
 * Estimates the serialized UTF-8 byte size of an object.
 * @param {any} obj
 * @returns {number}
 */
function estimateByteSize(obj) {
  try {
    const json = JSON.stringify(obj);
    if (typeof TextEncoder !== 'undefined') {
      return new TextEncoder().encode(json).length;
    }
    return json.length * 2;
  } catch (_err) {
    return 0;
  }
}

/**
 * Enqueues a task on the index mutation chain so index reads/writes never interleave destructively.
 * @template T
 * @param {() => Promise<T>} taskFn
 * @returns {Promise<T>}
 */
function withIndexLock(taskFn) {
  const next = indexMutationChain.then(taskFn, taskFn);
  indexMutationChain = next.then(
    () => undefined,
    () => undefined
  );
  return next;
}

/**
 * Reads and normalizes the cache index from L2 storage.
 * @returns {Promise<Record<string, CacheIndexItem>>}
 */
async function readCacheIndexRaw() {
  const raw = await storageGet(STORAGE_KEYS.TRANSLATION_CACHE_INDEX);
  const indexObj = raw && raw[STORAGE_KEYS.TRANSLATION_CACHE_INDEX];
  if (!indexObj || typeof indexObj !== 'object') {
    return {};
  }
  return indexObj;
}

/**
 * Performs TTL expiration and LRU eviction if the number of cached videos exceeds `BATCH_CONFIG.MAX_CACHE_VIDEOS`.
 * @param {Record<string, CacheIndexItem>} indexMap
 * @param {number} [now]
 * @returns {Promise<Record<string, CacheIndexItem>>} Cleaned indexMap
 */
async function pruneExpiredAndOverflowEntries(indexMap, now = Date.now()) {
  const ttlMs = BATCH_CONFIG.CACHE_TTL_MS || 604800000;
  const maxVideos = BATCH_CONFIG.MAX_CACHE_VIDEOS || 50;
  const keysToRemove = [];

  // 1. Prune expired entries by TTL
  for (const [key, meta] of Object.entries(indexMap)) {
    if (!meta || typeof meta !== 'object') {
      keysToRemove.push(key);
      continue;
    }
    const lastAccess = Number(meta.lastAccessedAt || meta.createdAt || 0);
    if (now - lastAccess > ttlMs) {
      keysToRemove.push(key);
    }
  }

  for (const key of keysToRemove) {
    delete indexMap[key];
    l1MemoryCache.delete(key);
  }

  // 2. Enforce LRU max video limit
  const remainingEntries = Object.values(indexMap);
  if (remainingEntries.length > maxVideos) {
    // Sort ascending by lastAccessedAt (oldest accessed first)
    remainingEntries.sort((a, b) => (a.lastAccessedAt || 0) - (b.lastAccessedAt || 0));
    const overflowCount = remainingEntries.length - maxVideos;
    for (let i = 0; i < overflowCount; i++) {
      const victimKey = remainingEntries[i].cacheKey;
      keysToRemove.push(victimKey);
      delete indexMap[victimKey];
      l1MemoryCache.delete(victimKey);
    }
  }

  // Also cap L1 memory cache to maxVideos to keep Service Worker RAM footprint low
  if (l1MemoryCache.size > maxVideos) {
    const l1Entries = Array.from(l1MemoryCache.entries()).sort(
      (a, b) => (a[1].lastAccessedAt || 0) - (b[1].lastAccessedAt || 0)
    );
    while (l1Entries.length > maxVideos) {
      const [oldestKey] = l1Entries.shift();
      l1MemoryCache.delete(oldestKey);
    }
  }

  if (keysToRemove.length > 0) {
    await storageRemove(keysToRemove);
  }

  return indexMap;
}

/**
 * Loads a `VideoCacheEntry` by `cacheKey` from L1 memory or L2 `chrome.storage.local`.
 * Automatically checks TTL expiration.
 * @param {string} cacheKey
 * @returns {Promise<VideoCacheEntry | null>}
 */
async function loadVideoCacheEntry(cacheKey) {
  if (!cacheKey || typeof cacheKey !== 'string') {
    return null;
  }

  const now = Date.now();
  const ttlMs = BATCH_CONFIG.CACHE_TTL_MS || 604800000;

  // 1. Check L1 Memory Map first
  if (l1MemoryCache.has(cacheKey)) {
    const l1Entry = l1MemoryCache.get(cacheKey);
    if (now - (l1Entry.lastAccessedAt || l1Entry.createdAt || 0) <= ttlMs) {
      l1Entry.lastAccessedAt = now;
      return l1Entry;
    }
    // Expired in L1
    l1MemoryCache.delete(cacheKey);
  }

  // 2. Fallback to L2 Storage
  const stored = await storageGet(cacheKey);
  const entry = stored && stored[cacheKey];
  if (!entry || typeof entry !== 'object' || !entry.segments) {
    return null;
  }

  const lastAccess = Number(entry.lastAccessedAt || entry.createdAt || 0);
  if (now - lastAccess > ttlMs) {
    // Expired in L2 -> clean up asynchronously
    withIndexLock(async () => {
      const indexMap = await readCacheIndexRaw();
      delete indexMap[cacheKey];
      await storageRemove(cacheKey);
      await storageSet({ [STORAGE_KEYS.TRANSLATION_CACHE_INDEX]: indexMap });
    }).catch(() => {});
    return null;
  }

  entry.lastAccessedAt = now;
  l1MemoryCache.set(cacheKey, entry);
  return entry;
}

/**
 * Looks up cached translations for a list of requested subtitle segments.
 * Supports Partial Cache Hits: returns both `hits` (already translated items) and `misses` (items needing API translation).
 *
 * @param {string} cacheKey - Key generated by `buildVideoCacheKey(videoId, sourceLang, provider, style)`
 * @param {Array<{segmentId: string, index: number, originalText: string, startMs?: number, endMs?: number}>} items
 * @returns {Promise<{
 *   hits: Array<{segmentId: string, index: number, originalText: string, translatedText: string}>,
 *   misses: Array<{segmentId: string, index: number, originalText: string}>,
 *   hitMap: Map<string, {segmentId: string, index: number, originalText: string, translatedText: string}>,
 *   allHit: boolean
 * }>}
 */
export async function getCachedSegments(cacheKey, items) {
  const safeItems = Array.isArray(items) ? items : [];
  const hits = [];
  const misses = [];
  const hitMap = new Map();

  if (safeItems.length === 0) {
    return { hits, misses, hitMap, allHit: true };
  }

  const entry = await loadVideoCacheEntry(cacheKey);
  if (!entry || !entry.segments) {
    for (const item of safeItems) {
      misses.push(item);
    }
    return { hits, misses, hitMap, allHit: false };
  }

  for (const item of safeItems) {
    if (!item || typeof item.segmentId !== 'string') continue;

    const cachedSeg = entry.segments[item.segmentId];
    const expectedHash = hashSegmentText(item.originalText);

    if (
      cachedSeg &&
      typeof cachedSeg.translatedText === 'string' &&
      cachedSeg.translatedText.trim().length > 0 &&
      cachedSeg.textHash === expectedHash
    ) {
      const hitItem = {
        segmentId: item.segmentId,
        index: typeof item.index === 'number' ? item.index : cachedSeg.index,
        originalText: item.originalText,
        translatedText: cachedSeg.translatedText
      };
      hits.push(hitItem);
      hitMap.set(item.segmentId, hitItem);
    } else {
      misses.push(item);
    }
  }

  // If we had at least one hit, update `lastAccessedAt` in L2 index asynchronously
  if (hits.length > 0) {
    const now = Date.now();
    entry.lastAccessedAt = now;
    withIndexLock(async () => {
      const indexMap = await readCacheIndexRaw();
      if (indexMap[cacheKey]) {
        indexMap[cacheKey].lastAccessedAt = now;
        await storageSet({ [STORAGE_KEYS.TRANSLATION_CACHE_INDEX]: indexMap });
      }
    }).catch(() => {});
  }

  return {
    hits,
    misses,
    hitMap,
    allHit: misses.length === 0 && hits.length === safeItems.length
  };
}

/**
 * Saves newly translated subtitle segments into both L1 memory and L2 persistent cache,
 * updating the LRU index and evicting old videos if needed.
 *
 * @param {string} cacheKey - Key generated by `buildVideoCacheKey`
 * @param {{videoId?: string, sourceLang?: string, provider?: string, style?: string}} metadata
 * @param {Array<{segmentId: string, index: number, originalText: string, translatedText: string}>} translatedItems
 * @returns {Promise<void>}
 */
export async function saveCachedSegments(cacheKey, metadata, translatedItems) {
  if (!cacheKey || typeof cacheKey !== 'string') return;
  if (!Array.isArray(translatedItems) || translatedItems.length === 0) return;

  const now = Date.now();
  const meta = metadata && typeof metadata === 'object' ? metadata : {};

  await withIndexLock(async () => {
    let entry = await loadVideoCacheEntry(cacheKey);
    if (!entry) {
      entry = {
        cacheKey,
        videoId: String(meta.videoId || 'unknown'),
        sourceLang: String(meta.sourceLang || 'auto'),
        provider: String(meta.provider || 'FREE_GTX'),
        style: String(meta.style || 'NATURAL'),
        createdAt: now,
        lastAccessedAt: now,
        segments: {}
      };
    } else {
      entry.lastAccessedAt = now;
    }

    let addedOrUpdatedCount = 0;
    for (const item of translatedItems) {
      if (
        !item ||
        typeof item.segmentId !== 'string' ||
        typeof item.translatedText !== 'string' ||
        item.translatedText.trim().length === 0
      ) {
        continue;
      }

      entry.segments[item.segmentId] = {
        segmentId: item.segmentId,
        index: typeof item.index === 'number' ? item.index : 0,
        textHash: hashSegmentText(item.originalText),
        originalText: String(item.originalText || ''),
        translatedText: item.translatedText.trim(),
        updatedAt: now
      };
      addedOrUpdatedCount++;
    }

    if (addedOrUpdatedCount === 0) {
      return;
    }

    // Save to L1 Memory Map
    l1MemoryCache.set(cacheKey, entry);

    // Update L2 Index and run LRU / TTL cleanup
    let indexMap = await readCacheIndexRaw();
    const segmentCount = Object.keys(entry.segments).length;
    const approximateBytes = estimateByteSize(entry);

    indexMap[cacheKey] = {
      cacheKey,
      videoId: entry.videoId,
      createdAt: entry.createdAt || now,
      lastAccessedAt: now,
      segmentCount,
      approximateBytes
    };

    indexMap = await pruneExpiredAndOverflowEntries(indexMap, now);

    // Only write entry to L2 if it wasn't immediately evicted (it shouldn't be since lastAccessedAt === now)
    const writes = {
      [STORAGE_KEYS.TRANSLATION_CACHE_INDEX]: indexMap
    };
    if (indexMap[cacheKey]) {
      writes[cacheKey] = entry;
    }

    await storageSet(writes);
  });
}

/**
 * Computes and returns current translation cache statistics conforming to `CacheStatsPayload`.
 *
 * @returns {Promise<{
 *   cachedVideosCount: number,
 *   totalCachedSegments: number,
 *   approximateBytes: number,
 *   maxVideosLimit: number
 * }>}
 */
export async function getCacheStats() {
  return withIndexLock(async () => {
    let indexMap = await readCacheIndexRaw();
    indexMap = await pruneExpiredAndOverflowEntries(indexMap, Date.now());
    await storageSet({ [STORAGE_KEYS.TRANSLATION_CACHE_INDEX]: indexMap });

    const entries = Object.values(indexMap);
    let totalCachedSegments = 0;
    let approximateBytes = 0;

    for (const item of entries) {
      totalCachedSegments += Number(item.segmentCount || 0);
      approximateBytes += Number(item.approximateBytes || 0);
    }

    if (entries.length > 0) {
      approximateBytes += estimateByteSize(indexMap);
    }

    return {
      cachedVideosCount: entries.length,
      totalCachedSegments,
      approximateBytes,
      maxVideosLimit: BATCH_CONFIG.MAX_CACHE_VIDEOS || 50
    };
  });
}

/**
 * Purges all cached video translations from both L1 Memory Map and L2 `chrome.storage.local`.
 * Preserves user settings and last video state.
 *
 * @returns {Promise<{clearedVideosCount: number}>}
 */
export async function clearAllCache() {
  return withIndexLock(async () => {
    const indexMap = await readCacheIndexRaw();
    const keysToRemove = Object.keys(indexMap);

    // Also scan for any orphaned keys with TRANSLATION_CACHE_PREFIX
    const allStorage = await storageGet(null);
    for (const key of Object.keys(allStorage)) {
      if (
        key.startsWith(STORAGE_KEYS.TRANSLATION_CACHE_PREFIX) &&
        !keysToRemove.includes(key)
      ) {
        keysToRemove.push(key);
      }
    }

    const clearedVideosCount = keysToRemove.length;
    keysToRemove.push(STORAGE_KEYS.TRANSLATION_CACHE_INDEX);

    l1MemoryCache.clear();
    await storageRemove(keysToRemove);

    return { clearedVideosCount };
  });
}

export { buildVideoCacheKey };
