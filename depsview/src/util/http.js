/**
 * Shared HTTP utilities used by all registry API clients.
 */

import { debugLog } from "./debugging.js";

const DEFAULT_MAX_RETRIES = 3;
const DEFAULT_RETRY_BASE_MS = 1000;
const MAX_RETRY_AFTER_MS = 60_000;

/**
 * Parses an HTTP `Retry-After` header (delta-seconds or HTTP-date) into a bounded
 * delay in milliseconds, falling back to `fallbackMs` when absent or unparseable.
 * Caps the wait at `maxMs` so a misbehaving server cannot stall a run indefinitely.
 * @param {string|null|undefined} headerValue - raw Retry-After header value
 * @param {number} fallbackMs - delay to use when the header is missing or invalid
 * @param {number} [maxMs=MAX_RETRY_AFTER_MS] - upper bound in milliseconds
 * @returns {number} non-negative bounded delay in milliseconds
 */
function parseRetryAfterMs(headerValue, fallbackMs, maxMs = MAX_RETRY_AFTER_MS) {
  if (!headerValue) return fallbackMs;
  const trimmed = headerValue.trim();
  if (/^\d+$/.test(trimmed)) {
    return Math.min(Number(trimmed) * 1000, maxMs);
  }
  // Only parse HTTP-dates (e.g. "Wed, 21 Oct 2015 07:28:00 GMT"), not stray numbers like "-5".
  if (/^[A-Za-z]/.test(trimmed)) {
    const dateMs = Date.parse(trimmed);
    if (Number.isFinite(dateMs)) {
      return Math.min(Math.max(0, dateMs - Date.now()), maxMs);
    }
  }
  return fallbackMs;
}

/**
 * Pauses execution for the given number of milliseconds.
 * @param {number} ms
 * @returns {Promise<void>}
 */
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Sends a request with automatic exponential-backoff retry on 429 responses.
 *
 * Behaviour on failure:
 *   - 404            → always returns null (resource does not exist)
 *   - network error  → retries up to maxRetries; then throws if throwOnError,
 *                       otherwise returns null
 *   - 429            → retries up to maxRetries honouring Retry-After header;
 *                       then throws if throwOnError, otherwise returns null
 *   - other non-2xx  → immediately throws if throwOnError, otherwise returns null
 *
 * @param {string} url - full URL to fetch
 * @param {object} opts - see fetchWithRetry
 * @returns {Promise<Response|null>} a successful response, or a 304 when a condition was sent
 */
async function requestWithRetry(url, opts) {
  const {
    serviceName = "HTTP",
    throwOnError = true,
    maxRetries = DEFAULT_MAX_RETRIES,
    retryBaseMs = DEFAULT_RETRY_BASE_MS,
    headers = {},
    method = "GET",
    body,
    onRetry,
    onAnswer,
    maxRetryAfterMs,
  } = opts;

  for (let attempt = 0; attempt < maxRetries; attempt++) {
    let response;
    try {
      response = await fetch(url, { method, headers, body });
    } catch (networkErr) {
      debugLog(`${serviceName} network error fetching ${url}: ${networkErr.message}`);
      if (attempt === maxRetries - 1) {
        if (throwOnError) throw new Error(`Network error fetching ${url}: ${networkErr.message}`);
        return null;
      }
      const waitMs = retryBaseMs * 2 ** attempt;
      onRetry?.(waitMs);
      await sleep(waitMs);
      continue;
    }

    if (response.ok || response.status === 304 || response.status === 404) onAnswer?.();
    if (response.status === 404) return null;

    if (response.status === 429) {
      const retryAfter = response.headers.get("retry-after");
      const fallbackMs = retryBaseMs * 2 ** attempt;
      const waitMs = parseRetryAfterMs(retryAfter, fallbackMs, maxRetryAfterMs);
      debugLog(
        `${serviceName} rate-limited (429) for ${url}, waiting ${waitMs}ms (attempt ${attempt + 1}/${maxRetries})`,
      );
      if (attempt === maxRetries - 1) {
        if (throwOnError)
          throw new Error(`Rate limited by ${serviceName} after ${maxRetries} attempts`);
        return null;
      }
      onRetry?.(waitMs);
      await sleep(waitMs);
      continue;
    }

    if (response.status === 304) return response;

    if (!response.ok) {
      debugLog(`${serviceName} HTTP ${response.status} for ${url}`);
      if (throwOnError)
        throw new Error(`${serviceName} returned HTTP ${response.status} for ${url}`);
      return null;
    }

    return response;
  }
  return null;
}

/**
 * Fetches a URL, retrying as described at requestWithRetry.
 * @param {string} url - full URL to fetch
 * @param {object} [opts]
 * @param {string}  [opts.serviceName='HTTP']        - name used in debug/error messages
 * @param {boolean} [opts.throwOnError=true]         - false makes all failures return null
 * @param {number}  [opts.maxRetries=3]              - total attempts (1 = no retries)
 * @param {number}  [opts.retryBaseMs=1000]          - base delay for exponential backoff
 * @param {object}  [opts.headers={}]                - additional request headers
 * @param {(waitMs: number) => void} [opts.onRetry]  - called before each wait
 * @param {() => void} [opts.onAnswer]               - called when the server gave a usable answer
 * @param {number}  [opts.maxRetryAfterMs=60000]     - longest wait a Retry-After header may ask for
 * @param {string}  [opts.method='GET']              - HTTP method
 * @param {string}  [opts.body]                      - request body (for POST/PUT)
 * @param {'json'|'text'} [opts.responseType='json'] - how to parse a successful response
 * @returns {Promise<object|string|null>} parsed body, or null on 404 / soft failures
 */
async function fetchWithRetry(url, opts = {}) {
  const response = await requestWithRetry(url, opts);
  if (!response) return null;
  return opts.responseType === "text" ? response.text() : response.json();
}

/** How long an answer that can never change is kept without asking again. */
const IMMUTABLE_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * Answers are reused for at least this long. A CDN may have kept an answer for most of the
 * time the server allows, and asking again within minutes would rarely tell anything new.
 */
const MIN_FRESH_MS = 10 * 60 * 1000;

/** @type {{ read: (url: string) => object|null, write: (url: string, entry: object) => void }|null} */
let responseStore = null;

/**
 * Sets where fetchCached keeps answers between runs. The CLI uses files; web pages set
 * nothing, because the browser has its own cache.
 * @param {{ read: (url: string) => object|null, write: (url: string, entry: object) => void }|null} store
 */
function setResponseStore(store) {
  responseStore = store;
}

/**
 * Works out how long the server allows an answer to be reused.
 * @param {Response} response
 * @returns {number} milliseconds, 0 when it must be checked every time
 */
function getFreshMs(response) {
  const control = response.headers.get("cache-control") ?? "";
  if (/no-cache|no-store/i.test(control)) return 0;
  const maxAge = Number(/max-age=(\d+)/i.exec(control)?.[1] ?? 0);
  const age = Number(response.headers.get("age")) || 0;
  return Math.max(0, maxAge - age) * 1000;
}

/**
 * Fetches public registry data like fetchWithRetry, but reuses the answer of an earlier run
 * for ten minutes, or longer when the server allows it. After that, the server is asked whether it changed.
 * Failures and missing packages are never kept.
 *
 * @param {string} url
 * @param {object} [opts] - see fetchWithRetry, plus:
 * @param {(body: any) => any} [opts.select] - keeps only the needed parts of the body
 * @param {boolean} [opts.isImmutable=false] - the answer can never change
 * @param {(value: any) => boolean} [opts.isUsable] - false for an answer that must not be kept,
 *   such as an error page sent as a success
 * @param {boolean} [opts.isKept=true] - false asks the server every time
 * @param {number} [opts.minFreshMs=600000] - reuse for at least this long
 * @returns {Promise<any>} the selected body, or null on 404 / soft failures
 */
async function fetchCached(url, opts = {}) {
  const {
    select = (body) => body,
    isImmutable = false,
    isKept = true,
    isUsable = () => true,
    minFreshMs = MIN_FRESH_MS,
    ...request
  } = opts;
  if (!responseStore || !isKept) {
    const body = await fetchWithRetry(url, request);
    return body === null ? null : select(body);
  }
  const known = responseStore.read(url);
  if (known && Date.now() < known.freshUntil) return known.value;

  const condition = known?.etag ? { "If-None-Match": known.etag } : {};
  const response = await requestWithRetry(url, {
    ...request,
    headers: { ...request.headers, ...condition },
  });
  if (!response) return null;
  const isUnchanged = response.status === 304;
  const value = isUnchanged
    ? known.value
    : select(await (request.responseType === "text" ? response.text() : response.json()));
  const etag = isUnchanged ? known.etag : response.headers.get("etag");
  const freshMs = isImmutable ? IMMUTABLE_MS : Math.max(minFreshMs, getFreshMs(response));
  if (isUsable(value) && (freshMs > 0 || etag)) {
    responseStore.write(url, { etag, freshUntil: Date.now() + freshMs, value });
  }
  return value;
}

/**
 * Like fetchCached, for a request that answers many names at once. Each name is remembered
 * on its own, because the next run may ask for another combination.
 * @template T
 * @param {string[]} names
 * @param {object} opts
 * @param {(name: string) => string} opts.urlOf - names the answer for one name in the store
 * @param {number} opts.freshMs - how long an answer is reused
 * @param {(names: string[]) => Promise<Map<string, T>|null>} opts.load - asks for the names that
 *   are not known yet; null when the request failed
 * @returns {Promise<Map<string, T>>} names without an answer are left out
 */
async function fetchEachCached(names, { urlOf, freshMs, load }) {
  const answers = new Map();
  const missing = [];
  for (const name of names) {
    const known = responseStore?.read(urlOf(name));
    if (known && Date.now() < known.freshUntil) answers.set(name, known.value);
    else missing.push(name);
  }
  if (missing.length === 0) return answers;
  for (const [name, value] of (await load(missing)) ?? []) {
    answers.set(name, value);
    // The registry may not know the name, which then has no place in the cache.
    if (value === null) continue;
    responseStore?.write(urlOf(name), { etag: null, freshUntil: Date.now() + freshMs, value });
  }
  return answers;
}

export {
  sleep,
  fetchEachCached,
  fetchWithRetry,
  fetchCached,
  setResponseStore,
  parseRetryAfterMs,
  MAX_RETRY_AFTER_MS,
};
