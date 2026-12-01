/**
 * Live timing — renew the F1 subscription token over HTTP, without a window
 * (owner decision 30 Nov 2026; docs/LIVE_TIMING.md "Sign-in").
 *
 * The flow F1's own apps use:
 *   1. The subscription JWT carries a `SessionId` claim (a CSG "Ascendon"
 *      session) and `iat`.
 *   2. POST <CSGApi>Subscriber/RefreshSession with that session in
 *      `CD-SessionId` → a new `SessionId`.
 *   3. POST <apiURL>/Subscriber/RetrieveSubscriber with the new session →
 *      `data.subscriptionToken`, the new subscription JWT.
 *   4. Only a token whose `exp` is later than the current one is accepted.
 *
 * The endpoints, `apikey`, `systemId` and `distributionChannel` are read at
 * run time from F1's public account script (`ENV_CONST:{…}` in
 * account.formula1.com/scripts/main.min.js, like FastF1's `discovery.py`
 * reads `davinci:{…}`), cached 24 h. Hosts are pinned: `apiURL` must be
 * https on formula1.com, `CSGApi` https on contentdirect.tv, else `config`.
 *
 * Pure ESM with no Node imports: the desktop main process (f1-auth.mjs) and
 * the TracingInsights Companion extension both import it. `fetchImpl` is
 * injected. Nothing here logs or returns the token, the SessionId, the
 * apikey or a response body: log lines are fixed strings plus HTTP status
 * codes. Response bodies are read only for `SessionId` /
 * `data.subscriptionToken` and then dropped (RetrieveSubscriber also returns
 * the subscriber's profile).
 */

import { decodeJwtPayload, looksLikeJwt, tokenInfo } from './jwt.mjs';

/** F1's public account frontend script (anonymous GET). */
export const ACCOUNT_CONFIG_URL =
  'https://account.formula1.com/scripts/main.min.js';
/** The parsed config is reused this long. */
export const ACCOUNT_CONFIG_TTL_MS = 24 * 60 * 60 * 1000;
/** A token younger than this (from `iat`) is not refreshed unless forced. */
export const REFRESH_MIN_AGE_MS = 24 * 60 * 60 * 1000;
/** Each request (headers and body) is abandoned after this. */
export const REFRESH_REQUEST_TIMEOUT_MS = 15_000;
/** `CD-DeviceType` sent to CSG (what F1's web account page sends). */
export const CSG_DEVICE_TYPE = '2';
export const CSG_LANGUAGE = 'en-GB';

/** Every `error` a refresh can end with. */
export const REFRESH_ERRORS = Object.freeze([
  'not-due',
  'no-session-id',
  'no-subscription',
  'config',
  'refresh-rejected',
  'refresh-failed',
  'retrieve-failed',
  'no-token',
  'not-newer',
  'network',
  'timeout'
]);

/** The script is ~200 kB; refuse anything absurd. */
const MAX_SCRIPT_CHARS = 8 * 1024 * 1024;
/** ENV_CONST is ~5 kB; stop scanning one object after this. */
const MAX_OBJECT_CHARS = 256 * 1024;
const MAX_SESSION_ID_CHARS = 4096;

// ---------------------------------------------------------------------------
// Config discovery
// ---------------------------------------------------------------------------

/**
 * @typedef {object} AccountConfig
 * @property {string} apikey               F1 account API key (public, in F1's script)
 * @property {string} apiURL               e.g. https://api.formula1.com/v1/account
 * @property {string} CSGApi               e.g. https://services.prd3.contentdirect.tv/
 * @property {string} systemId
 * @property {string} distributionChannel  falls back to `channelId`
 */

/**
 * @param {unknown} value
 * @param {(host: string) => boolean} hostOk
 */
function httpsUrlOn(value, hostOk) {
  if (typeof value !== 'string' || !value) return false;
  try {
    const u = new URL(value);
    return (
      u.protocol === 'https:' &&
      !u.username &&
      !u.password &&
      !u.port &&
      !u.search &&
      !u.hash &&
      hostOk(u.hostname.toLowerCase())
    );
  } catch {
    return false;
  }
}

/** @param {string} host @param {string} domain */
const onDomain = (host, domain) =>
  host === domain || host.endsWith(`.${domain}`);

/** A header-safe, non-empty identifier. @param {unknown} v */
const headerValue = (v) =>
  typeof v === 'string' &&
  v.length > 0 &&
  v.length <= 512 &&
  !/[\r\n\0]/.test(v);

/**
 * The validated config, or null when a field is missing or points elsewhere.
 * Also used on a cached entry (a persisted cache may be stale or edited).
 * @param {unknown} fields
 * @returns {AccountConfig | null}
 */
export function validateAccountConfig(fields) {
  if (!fields || typeof fields !== 'object') return null;
  const f = /** @type {Record<string, unknown>} */ (fields);
  const distributionChannel = headerValue(f.distributionChannel)
    ? f.distributionChannel
    : f.channelId;
  if (
    !headerValue(f.apikey) ||
    !headerValue(f.systemId) ||
    !headerValue(distributionChannel) ||
    !httpsUrlOn(f.apiURL, (h) => onDomain(h, 'formula1.com')) ||
    !httpsUrlOn(f.CSGApi, (h) => onDomain(h, 'contentdirect.tv'))
  ) {
    return null;
  }
  return {
    apikey: /** @type {string} */ (f.apikey),
    apiURL: /** @type {string} */ (f.apiURL),
    CSGApi: /** @type {string} */ (f.CSGApi),
    systemId: /** @type {string} */ (f.systemId),
    distributionChannel: /** @type {string} */ (distributionChannel)
  };
}

const WS = /\s/;
const IDENT = /^[A-Za-z_$][\w$]*/;
const ESCAPES = /** @type {Record<string, string>} */ ({
  n: '\n',
  r: '\r',
  t: '\t',
  b: '\b',
  f: '\f',
  v: '\v',
  0: '\0'
});

/** @param {string} s @param {number} i */
function skipWs(s, i) {
  while (i < s.length && WS.test(s[i])) i++;
  return i;
}

/**
 * A quoted JS string literal starting at `s[i]` (`"` or `'`).
 * @param {string} s @param {number} i @param {number} limit
 * @returns {{ value: string, end: number } | null} end = index after the quote
 */
function readString(s, i, limit) {
  const quote = s[i];
  let out = '';
  for (let j = i + 1; j < limit; j++) {
    const c = s[j];
    if (c === quote) return { value: out, end: j + 1 };
    if (c === '\n') return null;
    if (c !== '\\') {
      out += c;
      continue;
    }
    const n = s[++j];
    if (n === 'u' && /^[0-9a-fA-F]{4}$/.test(s.slice(j + 1, j + 5))) {
      out += String.fromCharCode(parseInt(s.slice(j + 1, j + 5), 16));
      j += 4;
    } else if (n === 'x' && /^[0-9a-fA-F]{2}$/.test(s.slice(j + 1, j + 3))) {
      out += String.fromCharCode(parseInt(s.slice(j + 1, j + 3), 16));
      j += 2;
    } else if (n !== undefined) {
      out += ESCAPES[n] ?? n;
    }
  }
  return null;
}

/**
 * Skip one value expression (anything: `!0`, `null`, `[…]`, `{…}`, a call)
 * up to the `,` or `}` that ends it at this level (not consumed).
 * @returns {number} index of that `,` / `}`, or -1
 */
function skipValue(s, i, limit) {
  let depth = 0;
  for (let j = i; j < limit; j++) {
    const c = s[j];
    if (c === '"' || c === "'" || c === '`') {
      const end = skipQuoted(s, j, limit);
      if (end < 0) return -1;
      j = end - 1;
    } else if (c === '{' || c === '[' || c === '(') depth++;
    else if (c === '}' || c === ']' || c === ')') {
      if (depth === 0) return c === '}' ? j : -1;
      depth--;
    } else if (c === ',' && depth === 0) return j;
  }
  return -1;
}

/** Index after a quoted string / template literal (no `${}` nesting). */
function skipQuoted(s, i, limit) {
  const quote = s[i];
  for (let j = i + 1; j < limit; j++) {
    if (s[j] === '\\') j++;
    else if (s[j] === quote) return j + 1;
  }
  return -1;
}

/**
 * The plain string-valued properties directly inside the object literal that
 * opens at `s[open]` (nested objects, arrays and expressions are skipped, so
 * a nested `apiKey` never shadows the top-level `apikey`).
 * @param {string} s
 * @param {number} open index of `{`
 * @returns {Map<string, string> | null}
 */
function topLevelStrings(s, open) {
  const limit = Math.min(s.length, open + MAX_OBJECT_CHARS);
  /** @type {Map<string, string>} */
  const out = new Map();
  let i = open + 1;
  while (i < limit) {
    i = skipWs(s, i);
    if (s[i] === '}') return out;
    /** @type {string} */
    let key;
    if (s[i] === '"' || s[i] === "'") {
      const k = readString(s, i, limit);
      if (!k) return null;
      key = k.value;
      i = k.end;
    } else {
      const m = IDENT.exec(s.slice(i, i + 256));
      if (!m) return null;
      key = m[0];
      i += key.length;
    }
    i = skipWs(s, i);
    if (s[i] !== ':') return null;
    i = skipWs(s, i + 1);
    let value = null;
    if (s[i] === '"' || s[i] === "'") {
      const v = readString(s, i, limit);
      if (!v) return null;
      i = skipWs(s, v.end);
      // `"a"+b` and the like are expressions, not plain strings
      if (s[i] === ',' || s[i] === '}') value = v.value;
    }
    if (value === null) {
      i = skipValue(s, i, limit);
      if (i < 0) return null;
    } else if (!out.has(key)) {
      out.set(key, value);
    }
    if (s[i] === ',') i++;
    else if (s[i] === '}') return out;
    else return null;
  }
  return null;
}

const ENV_CONST_OPEN = /(?:\bENV_CONST|"ENV_CONST"|'ENV_CONST')\s*:\s*\{/g;

/**
 * Parse F1's account script (or just its `ENV_CONST:{…}` object) into the
 * config the refresh needs. Null when no `ENV_CONST` object has every
 * required field on the expected hosts.
 * @param {unknown} scriptText
 * @returns {AccountConfig | null}
 */
export function parseAccountConfig(scriptText) {
  if (typeof scriptText !== 'string' || scriptText.length > MAX_SCRIPT_CHARS)
    return null;
  for (const m of scriptText.matchAll(ENV_CONST_OPEN)) {
    const open = /** @type {number} */ (m.index) + m[0].length - 1;
    const fields = topLevelStrings(scriptText, open);
    const config = fields && validateAccountConfig(Object.fromEntries(fields));
    if (config) return config;
  }
  return null;
}

/**
 * @typedef {{ config: AccountConfig, fetchedAt: number }} ConfigCacheEntry
 * @typedef {{ get: () => (ConfigCacheEntry | null | undefined),
 *             set: (entry: ConfigCacheEntry | null) => void }} ConfigCache
 *   `set(null)` drops the entry. The extension may persist it (it holds no
 *   secret beyond F1's public script values).
 */

/** An in-memory config cache. @returns {ConfigCache} */
export function createMemoryConfigCache() {
  /** @type {ConfigCacheEntry | null} */
  let entry = null;
  return {
    get: () => entry,
    set: (next) => {
      entry = next;
    }
  };
}

/** @param {ConfigCache | undefined} cache */
function safeCacheGet(cache) {
  try {
    return cache?.get?.() ?? null;
  } catch {
    return null;
  }
}

/** @param {ConfigCache | undefined} cache @param {ConfigCacheEntry | null} entry */
function safeCacheSet(cache, entry) {
  try {
    cache?.set?.(entry);
  } catch {
    // a broken cache only costs a refetch
  }
}

/**
 * @typedef {{ ok: true, config: AccountConfig } |
 *           { ok: false, error: 'config' | 'network' | 'timeout' }} ConfigResult
 */

/**
 * The account config: a fresh cache entry (< 24 h old, re-validated), else
 * F1's script fetched anonymously (no credentials) and parsed. Failures are
 * not cached.
 * @param {{ fetchImpl: typeof fetch, now?: () => number, cache?: ConfigCache,
 *           timeoutMs?: number, ttlMs?: number, log?: (message: string) => void }} deps
 * @returns {Promise<ConfigResult>}
 */
export async function fetchAccountConfig({
  fetchImpl,
  now = Date.now,
  cache,
  timeoutMs = REFRESH_REQUEST_TIMEOUT_MS,
  ttlMs = ACCOUNT_CONFIG_TTL_MS,
  log
}) {
  const t = now();
  const cached = safeCacheGet(cache);
  if (
    cached &&
    Number.isFinite(cached.fetchedAt) &&
    cached.fetchedAt <= t &&
    t - cached.fetchedAt < ttlMs
  ) {
    const config = validateAccountConfig(cached.config);
    if (config) return { ok: true, config };
  }
  const r = await timedRequest(
    fetchImpl,
    ACCOUNT_CONFIG_URL,
    { method: 'GET', headers: { Accept: '*/*' } },
    timeoutMs,
    (res) => res.text()
  );
  if ('error' in r) {
    say(log, `config script: ${r.error}`);
    return { ok: false, error: r.error };
  }
  if (!r.ok) {
    say(log, `config script: HTTP ${r.status}`);
    return { ok: false, error: 'config' };
  }
  const config = parseAccountConfig(r.body);
  if (!config) {
    say(log, 'config script: ENV_CONST not found or incomplete');
    return { ok: false, error: 'config' };
  }
  safeCacheSet(cache, { config, fetchedAt: t });
  return { ok: true, config };
}

// ---------------------------------------------------------------------------
// The refresh
// ---------------------------------------------------------------------------

/**
 * `base` + relative `path`, whether or not `base` ends with a slash
 * (`https://x/v1/account` + `Subscriber/X` → `https://x/v1/account/Subscriber/X`).
 * @param {string} base
 * @param {string} path
 */
export function joinUrl(base, path) {
  const dir = base.endsWith('/') ? base : `${base}/`;
  return new URL(path.replace(/^\/+/, ''), dir).href;
}

/**
 * The CSG session inside a subscription token (`SessionId` claim), or null.
 * @param {unknown} token
 * @returns {string | null}
 */
export function sessionIdFromToken(token) {
  const claims = decodeJwtPayload(token);
  const id = claims?.SessionId ?? claims?.sessionId;
  return typeof id === 'string' && sessionIdOk(id) ? id : null;
}

/**
 * True when the token is old enough for the daily refresh: its `iat` is at
 * least `minAgeMs` ago, or it carries no `iat`.
 * @param {unknown} token
 * @param {number} nowMs
 * @param {number} [minAgeMs]
 */
export function refreshDue(token, nowMs, minAgeMs = REFRESH_MIN_AGE_MS) {
  const iat = tokenInfo(token)?.iat;
  if (iat === undefined) return true;
  return nowMs - iat * 1000 >= minAgeMs;
}

/**
 * @typedef {{ ok: true, token: string, iat: number | undefined, exp: number } |
 *           { ok: false, error: string }} RefreshResult
 *   `iat` / `exp` in epoch seconds (the new token's claims).
 */

/**
 * Renew the subscription token over HTTP. Never throws; never logs a secret.
 * The caller stores `token` (and should re-check that the stored token is
 * still the one it passed in: the user may have signed out meanwhile).
 * @param {{
 *   token: string,
 *   fetchImpl: typeof fetch,
 *   now?: () => number,
 *   force?: boolean,
 *   minAgeMs?: number,
 *   config?: AccountConfig,
 *   cache?: ConfigCache,
 *   timeoutMs?: number,
 *   log?: (message: string) => void
 * }} options
 * @returns {Promise<RefreshResult>}
 */
export async function refreshSubscriptionToken({
  token,
  fetchImpl,
  now = Date.now,
  force = false,
  minAgeMs = REFRESH_MIN_AGE_MS,
  config,
  cache,
  timeoutMs = REFRESH_REQUEST_TIMEOUT_MS,
  log
}) {
  try {
    const current = tokenInfo(token);
    const sessionId = current ? sessionIdFromToken(token) : null;
    if (!current || !sessionId) return fail(log, 'no-session-id');
    // Free accounts: F1's RetrieveSubscriber returns no token for them (real
    // test, 30 Nov, SubscriptionStatus 'inactive'), so they never take this
    // route — the hidden window / background tab renews them instead.
    if (
      current.subscriptionStatus !== undefined &&
      current.subscriptionStatus.toLowerCase() !== 'active'
    ) {
      return { ok: false, error: 'no-subscription' };
    }
    if (!force && !refreshDue(token, now(), minAgeMs)) {
      return { ok: false, error: 'not-due' };
    }

    /** @type {AccountConfig | null} */
    let cfg = config ? validateAccountConfig(config) : null;
    const fromCache = !config;
    if (!cfg) {
      if (config) return fail(log, 'config');
      const r = await fetchAccountConfig({
        fetchImpl,
        now,
        cache,
        timeoutMs,
        log
      });
      if (!r.ok) return fail(log, r.error);
      cfg = r.config;
    }

    // 2. CSG: a new session from the token's one.
    const refresh = await timedRequest(
      fetchImpl,
      joinUrl(cfg.CSGApi, 'Subscriber/RefreshSession'),
      {
        method: 'POST',
        headers: {
          'CD-SessionId': sessionId,
          'CD-SystemId': cfg.systemId,
          'CD-DistributionChannel': cfg.distributionChannel,
          'CD-DeviceType': CSG_DEVICE_TYPE,
          'CD-Language': CSG_LANGUAGE,
          'Content-Type': 'application/json; charset=UTF-8',
          Accept: 'application/json'
        },
        body: JSON.stringify({ RequireAuthenticatedSession: true })
      },
      timeoutMs,
      readJson
    );
    if ('error' in refresh) return fail(log, refresh.error, 'RefreshSession');
    if (refresh.status === 401 || refresh.status === 403) {
      return fail(
        log,
        'refresh-rejected',
        `RefreshSession HTTP ${refresh.status}`
      );
    }
    if (!refresh.ok) {
      if (fromCache && refresh.status === 404) safeCacheSet(cache, null);
      return fail(
        log,
        'refresh-failed',
        `RefreshSession HTTP ${refresh.status}`
      );
    }
    const newSessionId = refresh.body?.SessionId;
    if (typeof newSessionId !== 'string' || !sessionIdOk(newSessionId)) {
      return fail(
        log,
        'refresh-failed',
        'RefreshSession: no session in the reply'
      );
    }

    // 3. F1 account API: the subscriber, with the new subscription token.
    const retrieve = await timedRequest(
      fetchImpl,
      joinUrl(cfg.apiURL, 'Subscriber/RetrieveSubscriber'),
      {
        method: 'POST',
        headers: {
          apiKey: cfg.apikey,
          'CD-SessionId': newSessionId,
          'CD-SystemId': cfg.systemId,
          'CD-Language': CSG_LANGUAGE,
          'Content-Type': 'application/json',
          Accept: 'application/json'
        },
        body: '{}'
      },
      timeoutMs,
      readJson
    );
    if ('error' in retrieve)
      return fail(log, retrieve.error, 'RetrieveSubscriber');
    if (!retrieve.ok) {
      if (fromCache && retrieve.status === 404) safeCacheSet(cache, null);
      return fail(
        log,
        'retrieve-failed',
        `RetrieveSubscriber HTTP ${retrieve.status}`
      );
    }
    const next = retrieve.body?.data?.subscriptionToken;
    const info = looksLikeJwt(next) ? tokenInfo(next) : null;
    if (!info)
      return fail(log, 'no-token', 'RetrieveSubscriber: no subscription token');

    // 4. Only a later expiry counts.
    if (!(info.exp > current.exp)) return fail(log, 'not-newer');
    say(log, 'token refreshed over HTTP');
    return {
      ok: true,
      token: /** @type {string} */ (next),
      iat: info.iat,
      exp: info.exp
    };
  } catch (error) {
    // Defensive: nothing above should throw. Name only, never a message.
    say(
      log,
      `unexpected ${String(/** @type {any} */ (error)?.name ?? 'error').slice(0, 40)}`
    );
    return { ok: false, error: 'refresh-failed' };
  }
}

/** @param {string} id */
function sessionIdOk(id) {
  return (
    id.length > 0 && id.length <= MAX_SESSION_ID_CHARS && !/[\r\n\0]/.test(id)
  );
}

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

/** @param {Response} res */
async function readJson(res) {
  try {
    return await res.json();
  } catch {
    return null;
  }
}

/**
 * One request with a hard timeout covering the headers and the body (a
 * `fetchImpl` that ignores the abort signal still times out). Anonymous:
 * no cookies, no redirects followed, no cache.
 * @template T
 * @param {typeof fetch} fetchImpl
 * @param {string} url
 * @param {RequestInit} init
 * @param {number} timeoutMs
 * @param {(res: Response) => Promise<T>} read  called for 2xx only
 * @returns {Promise<{ ok: boolean, status: number, body: T | null } | { error: 'network' | 'timeout' }>}
 */
async function timedRequest(fetchImpl, url, init, timeoutMs, read) {
  const controller =
    typeof AbortController === 'function' ? new AbortController() : null;
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => {
      try {
        controller?.abort();
      } catch {
        // ignore
      }
      resolve(/** @type {const} */ ({ error: 'timeout' }));
    }, timeoutMs);
  });
  const work = (async () => {
    try {
      const res = await fetchImpl(url, {
        ...init,
        credentials: 'omit',
        redirect: 'error',
        cache: 'no-store',
        ...(controller ? { signal: controller.signal } : {})
      });
      const status = Number(res?.status) || 0;
      const ok = Boolean(res?.ok);
      const body = ok ? await read(res) : null;
      return { ok, status, body };
    } catch {
      return /** @type {const} */ ({ error: 'network' });
    }
  })();
  try {
    return /** @type {any} */ (await Promise.race([work, timeout]));
  } finally {
    clearTimeout(timer);
  }
}

/**
 * @param {((message: string) => void) | undefined} log
 * @param {string} message  fixed text + status codes only
 */
function say(log, message) {
  try {
    log?.(`token refresh: ${message}`);
  } catch {
    // logging never breaks a refresh
  }
}

/**
 * @param {((message: string) => void) | undefined} log
 * @param {string} error
 * @param {string} [detail]
 * @returns {{ ok: false, error: string }}
 */
function fail(log, error, detail) {
  say(log, detail ? `${error} (${detail})` : error);
  return { ok: false, error };
}
