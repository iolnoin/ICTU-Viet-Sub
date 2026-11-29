/**
 * @fileoverview VinaSub Priority Queue Scheduler, Concurrency Rate Limiter & Session Abort Manager
 *
 * Features:
 * - Priority Queue scheduling: `HIGH` (active seek / immediate playback) > `NORMAL` (90s lookahead) > `LOW` (background prefetch).
 * - Session-scoped `AbortController` tracking (`Map<sessionId, Set<AbortController>>`):
 *   When the user navigates to a new YouTube SPA video or seeks rapidly (`CANCEL_SESSION_REQUEST`),
 *   all pending queue jobs AND in-flight HTTP requests for that `sessionId` are immediately aborted.
 * - Per-provider concurrency limiter (default: max 2 concurrent requests per provider) to prevent HTTP 429 Too Many Requests.
 * - Exponential Backoff with Jitter (up to 2 retries on transient network errors, HTTP 429, or 5xx responses).
 */

import {
  BATCH_PRIORITIES,
  TRANSLATION_PROVIDERS,
  ERROR_CODES
} from '../shared/contracts.esm.js';

/**
 * Priority weight map (higher number = higher execution priority).
 * @readonly
 */
const PRIORITY_WEIGHTS = Object.freeze({
  [BATCH_PRIORITIES.HIGH]: 3,
  [BATCH_PRIORITIES.NORMAL]: 2,
  [BATCH_PRIORITIES.LOW]: 1
});

/**
 * Custom error class carrying a standardized VinaSub `errorCode` and `retryable` flag.
 */
export class RateLimiterError extends Error {
  /**
   * @param {string} message
   * @param {string} errorCode
   * @param {object} [options]
   * @param {boolean} [options.retryable]
   * @param {number} [options.httpStatus]
   * @param {any} [options.cause]
   */
  constructor(message, errorCode = ERROR_CODES.UNKNOWN_ERROR, options = {}) {
    super(message);
    this.name = 'RateLimiterError';
    this.errorCode = errorCode;
    this.retryable = Boolean(options.retryable);
    this.httpStatus = options.httpStatus || null;
    this.cause = options.cause || null;
  }
}

/**
 * Checks if an Error is an AbortError or session cancellation error.
 * @param {any} err
 * @returns {boolean}
 */
export function isAbortError(err) {
  if (!err) return false;
  if (err.name === 'AbortError') return true;
  if (err.errorCode === ERROR_CODES.SESSION_CANCELLED) return true;
  if (typeof err.message === 'string' && /aborted|cancelled|canceled/i.test(err.message)) {
    return true;
  }
  return false;
}

/**
 * Checks whether an error from `fetch` or a provider is transient and worth retrying.
 * @param {any} err
 * @returns {boolean}
 */
export function isRetryableError(err) {
  if (!err || isAbortError(err)) return false;

  // Explicit non-retryable codes (e.g., missing or invalid API key)
  if (
    err.errorCode === ERROR_CODES.API_KEY_MISSING ||
    err.errorCode === ERROR_CODES.API_KEY_INVALID ||
    err.httpStatus === 401 ||
    err.httpStatus === 403
  ) {
    return false;
  }

  if (typeof err.retryable === 'boolean') {
    return err.retryable;
  }

  const status = Number(err.httpStatus || err.status || 0);
  if (status === 429 || status === 408 || (status >= 500 && status <= 599)) {
    return true;
  }

  if (
    err.errorCode === ERROR_CODES.RATE_LIMIT_EXCEEDED ||
    err.errorCode === ERROR_CODES.TRANSLATION_TIMEOUT ||
    err.errorCode === ERROR_CODES.NETWORK_OFFLINE
  ) {
    return true;
  }

  // Standard fetch TypeError (network failure / DNS / connection reset)
  if (err.name === 'TypeError' || /network|fetch|timeout|econnreset|etimedout/i.test(String(err.message))) {
    return true;
  }

  return false;
}

/**
 * Priority Queue & Concurrency Rate Limiter Manager.
 */
export class TranslationRateLimiter {
  /**
   * @param {Object} [config]
   * @param {number} [config.maxConcurrencyPerProvider=2] - Max simultaneous HTTP requests per provider
   * @param {number} [config.maxRetries=2] - Max retry attempts before throwing / triggering fallback
   * @param {number} [config.baseBackoffMs=450] - Base backoff delay in milliseconds
   * @param {number} [config.maxBackoffMs=3500] - Max backoff cap in milliseconds
   */
  constructor(config = {}) {
    this.maxConcurrencyPerProvider =
      typeof config.maxConcurrencyPerProvider === 'number' && config.maxConcurrencyPerProvider > 0
        ? config.maxConcurrencyPerProvider
        : 2;
    this.maxRetries =
      typeof config.maxRetries === 'number' && config.maxRetries >= 0
        ? config.maxRetries
        : 2;
    this.baseBackoffMs =
      typeof config.baseBackoffMs === 'number' && config.baseBackoffMs >= 0
        ? config.baseBackoffMs
        : 450;
    this.maxBackoffMs =
      typeof config.maxBackoffMs === 'number' && config.maxBackoffMs > 0
        ? config.maxBackoffMs
        : 3500;

    /**
     * Waiting queue of jobs sorted by priority descending, then sequence number ascending (FIFO within same priority).
     * @type {Array<{
     *   jobId: string,
     *   sessionId: string,
     *   provider: string,
     *   priority: string,
     *   weight: number,
     *   seq: number,
     *   controller: AbortController,
     *   taskFn: (signal: AbortSignal) => Promise<any>,
     *   resolve: (value: any) => void,
     *   reject: (reason?: any) => void
     * }>}
     */
    this.queue = [];

    /**
     * Active in-flight request count per provider.
     * @type {Map<string, number>}
     */
    this.activeCountByProvider = new Map();

    /**
     * Tracks all active and queued `AbortController` instances per `sessionId`.
     * @type {Map<string, Set<AbortController>>}
     */
    this.sessionControllers = new Map();

    /**
     * Monotonically increasing sequence counter for FIFO ordering within identical priority levels.
     * @type {number}
     */
    this.sequenceCounter = 0;
  }

  /**
   * Registers an `AbortController` under a `sessionId`.
   * @param {string} sessionId
   * @param {AbortController} controller
   */
  _registerController(sessionId, controller) {
    const cleanSessionId = String(sessionId || 'default_session');
    if (!this.sessionControllers.has(cleanSessionId)) {
      this.sessionControllers.set(cleanSessionId, new Set());
    }
    this.sessionControllers.get(cleanSessionId).add(controller);
  }

  /**
   * Unregisters an `AbortController` once a job finishes or aborts.
   * @param {string} sessionId
   * @param {AbortController} controller
   */
  _unregisterController(sessionId, controller) {
    const cleanSessionId = String(sessionId || 'default_session');
    const set = this.sessionControllers.get(cleanSessionId);
    if (!set) return;
    set.delete(controller);
    if (set.size === 0) {
      this.sessionControllers.delete(cleanSessionId);
    }
  }

  /**
   * Gets current active count for a given provider.
   * @param {string} provider
   * @returns {number}
   */
  getActiveCount(provider) {
    const key = String(provider || TRANSLATION_PROVIDERS.FREE_GTX);
    return this.activeCountByProvider.get(key) || 0;
  }

  /**
   * Increments active count for a provider.
   * @param {string} provider
   */
  _incrementActive(provider) {
    const key = String(provider || TRANSLATION_PROVIDERS.FREE_GTX);
    this.activeCountByProvider.set(key, this.getActiveCount(key) + 1);
  }

  /**
   * Decrements active count for a provider.
   * @param {string} provider
   */
  _decrementActive(provider) {
    const key = String(provider || TRANSLATION_PROVIDERS.FREE_GTX);
    const current = this.getActiveCount(key);
    this.activeCountByProvider.set(key, Math.max(0, current - 1));
  }

  /**
   * Enqueues a translation task with priority scheduling, per-provider concurrency limiting,
   * session cancellation support, and exponential backoff retries.
   *
   * @template T
   * @param {Object} options
   * @param {string} options.sessionId - Active video session ID
   * @param {string} [options.provider] - Provider identifier (`FREE_GTX`, `GEMINI`, `OPENAI_COMPATIBLE`)
   * @param {string} [options.priority] - Priority level (`HIGH`, `NORMAL`, `LOW`)
   * @param {string} [options.jobId] - Optional debug identifier (e.g. `batchId`)
   * @param {number} [options.maxRetries] - Optional override for retry count
   * @param {(signal: AbortSignal, attempt: number) => Promise<T>} taskFn - Async function receiving an `AbortSignal`
   * @returns {Promise<T>}
   */
  enqueue(options, taskFn) {
    const opts = options && typeof options === 'object' ? options : {};
    const sessionId = String(opts.sessionId || 'default_session');
    const provider = String(opts.provider || TRANSLATION_PROVIDERS.FREE_GTX);
    const priority = PRIORITY_WEIGHTS[opts.priority] ? opts.priority : BATCH_PRIORITIES.NORMAL;
    const weight = PRIORITY_WEIGHTS[priority];
    const jobId = String(opts.jobId || `job_${this.sequenceCounter + 1}`);
    const maxRetries =
      typeof opts.maxRetries === 'number' && opts.maxRetries >= 0
        ? opts.maxRetries
        : this.maxRetries;

    const controller = new AbortController();
    this._registerController(sessionId, controller);

    return new Promise((resolve, reject) => {
      const job = {
        jobId,
        sessionId,
        provider,
        priority,
        weight,
        seq: ++this.sequenceCounter,
        maxRetries,
        controller,
        taskFn,
        resolve,
        reject
      };

      // Insert into priority queue maintaining sorted order:
      // Higher weight first; if equal weight, smaller seq first (FIFO)
      let inserted = false;
      for (let i = 0; i < this.queue.length; i++) {
        const existing = this.queue[i];
        if (
          job.weight > existing.weight ||
          (job.weight === existing.weight && job.seq < existing.seq)
        ) {
          this.queue.splice(i, 0, job);
          inserted = true;
          break;
        }
      }
      if (!inserted) {
        this.queue.push(job);
      }

      this._pumpQueue();
    });
  }

  /**
   * Immediately aborts all queued and in-flight requests belonging to `sessionId` (or all sessions if `sessionId === '*'`).
   *
   * @param {string} sessionId - Target sessionId or `'*'` for all sessions
   * @param {string} [reason='SESSION_CANCELLED']
   * @returns {{cancelledQueued: number, abortedInFlight: number}}
   */
  cancelSession(sessionId, reason = 'SESSION_CANCELLED') {
    const cancelAll = sessionId === '*';
    const targetSessionId = String(sessionId || '');
    if (!cancelAll && !targetSessionId) {
      return { cancelledQueued: 0, abortedInFlight: 0 };
    }

    const abortErr = new RateLimiterError(
      `Phiên dịch (${targetSessionId}) đã bị hủy: ${reason}`,
      ERROR_CODES.SESSION_CANCELLED,
      { retryable: false }
    );
    abortErr.name = 'AbortError';

    // 1. Remove matching jobs from waiting queue and reject them immediately
    let cancelledQueued = 0;
    const remainingQueue = [];
    for (const job of this.queue) {
      if (cancelAll || job.sessionId === targetSessionId) {
        cancelledQueued++;
        try {
          job.controller.abort(abortErr);
        } catch (_err) {}
        this._unregisterController(job.sessionId, job.controller);
        job.reject(abortErr);
      } else {
        remainingQueue.push(job);
      }
    }
    this.queue = remainingQueue;

    // 2. Abort any in-flight AbortControllers for the session
    let abortedInFlight = 0;
    if (cancelAll) {
      for (const [_sid, controllerSet] of this.sessionControllers.entries()) {
        for (const controller of controllerSet) {
          if (!controller.signal.aborted) {
            abortedInFlight++;
            try {
              controller.abort(abortErr);
            } catch (_err) {}
          }
        }
      }
      this.sessionControllers.clear();
    } else {
      const controllerSet = this.sessionControllers.get(targetSessionId);
      if (controllerSet) {
        for (const controller of controllerSet) {
          if (!controller.signal.aborted) {
            abortedInFlight++;
            try {
              controller.abort(abortErr);
            } catch (_err) {}
          }
        }
        this.sessionControllers.delete(targetSessionId);
      }
    }

    // Pump queue in case slots were freed
    this._pumpQueue();

    return { cancelledQueued, abortedInFlight };
  }

  /**
   * Attempts to dequeue and execute eligible jobs whose provider currently has available concurrency slots.
   */
  _pumpQueue() {
    if (this.queue.length === 0) return;

    let i = 0;
    while (i < this.queue.length) {
      const job = this.queue[i];

      // Skip and clean up if already aborted while sitting in queue
      if (job.controller.signal.aborted) {
        this.queue.splice(i, 1);
        this._unregisterController(job.sessionId, job.controller);
        job.reject(
          new RateLimiterError(
            'Yêu cầu dịch đã bị hủy trước khi thực thi.',
            ERROR_CODES.SESSION_CANCELLED,
            { retryable: false }
          )
        );
        continue;
      }

      const activeForProvider = this.getActiveCount(job.provider);
      if (activeForProvider < this.maxConcurrencyPerProvider) {
        // Dequeue and execute
        this.queue.splice(i, 1);
        this._incrementActive(job.provider);
        this._executeJobWithRetry(job);
      } else {
        // Provider is at capacity; look ahead in queue in case a job for another provider can run
        i++;
      }
    }
  }

  /**
   * Executes a single job with Exponential Backoff & Jitter on retryable errors.
   * @param {any} job
   */
  async _executeJobWithRetry(job) {
    const { controller, sessionId, provider, maxRetries, taskFn, resolve, reject } = job;
    let attempt = 0;

    try {
      while (true) {
        if (controller.signal.aborted) {
          throw new RateLimiterError(
            'Phiên dịch đã bị hủy.',
            ERROR_CODES.SESSION_CANCELLED,
            { retryable: false }
          );
        }

        try {
          const result = await taskFn(controller.signal, attempt);
          if (controller.signal.aborted) {
            throw new RateLimiterError(
              'Phiên dịch đã bị hủy ngay sau khi hoàn tất.',
              ERROR_CODES.SESSION_CANCELLED,
              { retryable: false }
            );
          }
          resolve(result);
          return;
        } catch (err) {
          if (controller.signal.aborted || isAbortError(err)) {
            const cancelErr = new RateLimiterError(
              'Phiên dịch đã bị hủy.',
              ERROR_CODES.SESSION_CANCELLED,
              { retryable: false, cause: err }
            );
            cancelErr.name = 'AbortError';
            throw cancelErr;
          }

          const canRetry = attempt < maxRetries && isRetryableError(err);
          if (!canRetry) {
            throw err;
          }

          attempt++;
          const delayMs = this._computeBackoffWithJitter(attempt, err);
          await this._abortableSleep(delayMs, controller.signal);
        }
      }
    } catch (finalErr) {
      reject(finalErr);
    } finally {
      this._decrementActive(provider);
      this._unregisterController(sessionId, controller);
      this._pumpQueue();
    }
  }

  /**
   * Computes Exponential Backoff with full Jitter.
   * Formula: min(maxBackoffMs, baseBackoffMs * 2^(attempt - 1)) * (0.7 + 0.6 * random())
   * If HTTP 429 penalty is detected, slightly increases base delay.
   *
   * @param {number} attempt - 1-based retry attempt index
   * @param {any} [err]
   * @returns {number} Delay in milliseconds
   */
  _computeBackoffWithJitter(attempt, err) {
    const isRateLimit =
      err &&
      (err.httpStatus === 429 || err.errorCode === ERROR_CODES.RATE_LIMIT_EXCEEDED);
    const base = isRateLimit ? Math.max(this.baseBackoffMs, 800) : this.baseBackoffMs;
    const exponential = Math.min(this.maxBackoffMs, base * Math.pow(2, Math.max(0, attempt - 1)));
    const jitterFactor = 0.75 + Math.random() * 0.5; // [0.75, 1.25]
    return Math.round(Math.min(this.maxBackoffMs, exponential * jitterFactor));
  }

  /**
   * Sleeps for `ms` milliseconds, rejecting immediately if `signal` aborts during the wait.
   * @param {number} ms
   * @param {AbortSignal} signal
   * @returns {Promise<void>}
   */
  _abortableSleep(ms, signal) {
    if (ms <= 0) return Promise.resolve();
    if (signal && signal.aborted) {
      return Promise.reject(
        new RateLimiterError('Aborted during backoff sleep', ERROR_CODES.SESSION_CANCELLED)
      );
    }

    return new Promise((resolve, reject) => {
      let timer = null;
      const onAbort = () => {
        if (timer !== null) clearTimeout(timer);
        const abortErr = new RateLimiterError(
          'Aborted during backoff sleep',
          ERROR_CODES.SESSION_CANCELLED
        );
        abortErr.name = 'AbortError';
        reject(abortErr);
      };

      if (signal) {
        signal.addEventListener('abort', onAbort, { once: true });
      }

      timer = setTimeout(() => {
        if (signal) {
          signal.removeEventListener('abort', onAbort);
        }
        resolve();
      }, ms);
    });
  }

  /**
   * Returns live queue and concurrency diagnostics.
   */
  getStats() {
    const activeByProvider = {};
    for (const [k, v] of this.activeCountByProvider.entries()) {
      activeByProvider[k] = v;
    }
    return {
      queuedJobsCount: this.queue.length,
      activeByProvider,
      activeSessionsCount: this.sessionControllers.size
    };
  }
}

// Singleton instance used by the Background Service Worker
export const defaultRateLimiter = new TranslationRateLimiter({
  maxConcurrencyPerProvider: 2,
  maxRetries: 2,
  baseBackoffMs: 450,
  maxBackoffMs: 3500
});

export default defaultRateLimiter;
