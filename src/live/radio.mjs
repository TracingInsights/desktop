/**
 * Live timing — team-radio clips (LT-20, docs/LIVE_TIMING_PLAN.md §5.9).
 *
 * During a session F1 lists each broadcast clip in `TeamRadio.Captures`
 * (`Path: "TeamRadio/VER_1_20261204_093512.mp3"`); the audio lives at
 * `https://livetiming.formula1.com/static/<SessionInfo.Path><Path>` and needs
 * the user's F1 token. The page cannot send it (the token never reaches the
 * renderer, §6), so main fetches the clip here and hands the bytes over IPC;
 * the page plays them from a `blob:` URL.
 *
 * Rules kept here:
 * - The token goes only to `https://livetiming.formula1.com` (default port);
 *   the URL is rebuilt and re-checked after both paths are validated.
 * - Both paths are validated strictly: the session path like the archive
 *   fetcher (`isValidSessionPath`, engine/archive.mjs), the clip path against
 *   `CLIP_PATH_RE` — no `..`, no query, no other folder.
 * - No redirect is followed (`redirect: 'manual'`): a 3xx, an opaque
 *   redirect or a response from another host is refused.
 * - The body is capped at MAX_CLIP_BYTES while it streams (a lying or missing
 *   Content-Length cannot get round it); 15 s timeout for the whole fetch.
 * - The MIME type comes from the validated file extension, never from F1's
 *   headers, so the page only ever gets an `audio/*` type we chose.
 * - Logs carry a short code only: never the token, a header or the URL.
 * - Successful clips are kept in a small in-memory LRU (count and bytes);
 *   failures are never cached.
 */
import { ARCHIVE_BASE_URL, F1_LIVETIMING_HOST } from './contract.mjs';
import { encodeSessionPath, isValidSessionPath } from './engine/archive.mjs';

/** `TeamRadio/<file>.<mp3|m4a|aac>` — one file in F1's TeamRadio folder. */
export const CLIP_PATH_RE = /^TeamRadio\/[A-Za-z0-9_.-]+\.(mp3|m4a|aac)$/;
export const MAX_CLIP_BYTES = 5 * 1024 * 1024;
export const CLIP_TIMEOUT_MS = 15_000;
export const CLIP_CACHE_MAX_ENTRIES = 50;
/** Bytes cap for the cache as well: 50 clips of the 5 MB cap would be 250 MB. */
export const CLIP_CACHE_MAX_BYTES = 64 * 1024 * 1024;

const MIME_BY_EXT = Object.freeze({
  mp3: 'audio/mpeg',
  m4a: 'audio/mp4',
  aac: 'audio/aac'
});

/** @param {unknown} path */
export function isValidClipPath(path) {
  return (
    typeof path === 'string' && CLIP_PATH_RE.test(path) && !path.includes('..')
  );
}

/** @param {string} clipPath a valid clip path */
export function clipMime(clipPath) {
  const ext = /** @type {keyof typeof MIME_BY_EXT} */ (
    clipPath.slice(clipPath.lastIndexOf('.') + 1)
  );
  return MIME_BY_EXT[ext] ?? 'audio/mpeg';
}

/**
 * The clip URL, or null when either path is invalid or the result would
 * leave `https://livetiming.formula1.com/static/<sessionPath>TeamRadio/`.
 * @param {unknown} sessionPath
 * @param {unknown} clipPath
 */
export function clipUrl(sessionPath, clipPath) {
  if (!isValidSessionPath(sessionPath) || !isValidClipPath(clipPath)) {
    return null;
  }
  let url;
  try {
    url = new URL(
      `${ARCHIVE_BASE_URL}${encodeSessionPath(sessionPath)}${clipPath}`
    );
  } catch {
    return null;
  }
  const base = new URL(ARCHIVE_BASE_URL);
  if (
    url.protocol !== 'https:' ||
    url.hostname !== F1_LIVETIMING_HOST ||
    url.port !== '' ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !==
      `${base.pathname}${encodeSessionPath(sessionPath)}${clipPath}`
  ) {
    return null;
  }
  return url.href;
}

/**
 * Read a response body up to `max` bytes; throws `too-large` past it.
 * @param {Response} res
 * @param {number} max
 * @returns {Promise<Uint8Array>}
 */
async function readCapped(res, max) {
  const body = res.body;
  if (!body || typeof body.getReader !== 'function') {
    // No stream (some test doubles): read it whole, then check.
    const buf = new Uint8Array(await res.arrayBuffer());
    if (buf.byteLength > max) throw codeError('too-large');
    return buf;
  }
  const reader = body.getReader();
  /** @type {Uint8Array[]} */
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.byteLength;
    if (total > max) {
      try {
        await reader.cancel();
      } catch {
        // the abort below ends it anyway
      }
      throw codeError('too-large');
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/** @param {string} code */
function codeError(code) {
  const error = new Error(code);
  /** @type {any} */ (error).code = code;
  return error;
}

/** An ArrayBuffer of exactly these bytes (never a pooled Buffer's backing store). */
function exactArrayBuffer(/** @type {Uint8Array} */ bytes) {
  return bytes.byteOffset === 0 &&
    bytes.byteLength === bytes.buffer.byteLength &&
    bytes.buffer instanceof ArrayBuffer
    ? bytes.buffer
    : bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
}

/**
 * Fetch one clip with the user's token.
 * @param {{
 *   sessionPath: string,
 *   clipPath: string,
 *   token: string,
 *   fetchImpl?: typeof fetch,
 *   userAgent?: string,
 *   timeoutMs?: number,
 *   maxBytes?: number
 * }} input
 * @returns {Promise<{ ok: true, mime: string, bytes: ArrayBuffer } | { ok: false, error: string }>}
 *   errors: 'invalid-path' | 'auth' | 'not-found' | 'too-large' | 'timeout' | 'network'
 */
export async function fetchRadioClip({
  sessionPath,
  clipPath,
  token,
  fetchImpl = globalThis.fetch,
  userAgent,
  timeoutMs = CLIP_TIMEOUT_MS,
  maxBytes = MAX_CLIP_BYTES
}) {
  const href = clipUrl(sessionPath, clipPath);
  if (!href) return { ok: false, error: 'invalid-path' };
  if (typeof token !== 'string' || !token) return { ok: false, error: 'auth' };
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  try {
    /** @type {Record<string, string>} */
    const headers = {
      Authorization: `Bearer ${token}`,
      Accept: 'audio/*'
    };
    if (userAgent) headers['User-Agent'] = userAgent;
    const res = await fetchImpl(href, {
      method: 'GET',
      headers,
      redirect: 'manual',
      credentials: 'omit',
      signal: controller.signal
    });
    if (
      res.type === 'opaqueredirect' ||
      (res.status >= 300 && res.status < 400)
    ) {
      return { ok: false, error: 'network' };
    }
    if (res.url) {
      let host;
      try {
        host = new URL(res.url).host;
      } catch {
        host = '';
      }
      if (host !== F1_LIVETIMING_HOST) return { ok: false, error: 'network' };
    }
    if (res.status === 401 || res.status === 403) {
      return { ok: false, error: 'auth' };
    }
    if (res.status === 404) return { ok: false, error: 'not-found' };
    if (!res.ok) return { ok: false, error: 'network' };
    const length = Number(res.headers?.get?.('content-length'));
    if (Number.isFinite(length) && length > maxBytes) {
      controller.abort();
      return { ok: false, error: 'too-large' };
    }
    const bytes = await readCapped(res, maxBytes);
    if (bytes.byteLength === 0) return { ok: false, error: 'network' };
    return {
      ok: true,
      mime: clipMime(clipPath),
      bytes: exactArrayBuffer(bytes)
    };
  } catch (error) {
    if (/** @type {any} */ (error)?.code === 'too-large') {
      controller.abort();
      return { ok: false, error: 'too-large' };
    }
    return { ok: false, error: timedOut ? 'timeout' : 'network' };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Clip fetcher with an in-memory LRU and one in-flight fetch per clip.
 * @param {{
 *   fetchImpl?: typeof fetch,
 *   maxEntries?: number,
 *   maxBytes?: number,
 *   fetchClip?: typeof fetchRadioClip
 * }} [options]
 */
export function createRadioClips(options = {}) {
  const {
    fetchImpl = globalThis.fetch,
    maxEntries = CLIP_CACHE_MAX_ENTRIES,
    maxBytes = CLIP_CACHE_MAX_BYTES,
    fetchClip = fetchRadioClip
  } = options;
  /** key → { mime, bytes } in LRU order (oldest first) */
  const cache = new Map();
  /** key → in-flight promise */
  const inflight = new Map();
  let cachedBytes = 0;

  function remember(key, entry) {
    if (entry.bytes.byteLength > maxBytes) return;
    cache.delete(key);
    cache.set(key, entry);
    cachedBytes += entry.bytes.byteLength;
    while (cache.size > maxEntries || cachedBytes > maxBytes) {
      const [oldest, old] = cache.entries().next().value;
      cache.delete(oldest);
      cachedBytes -= old.bytes.byteLength;
    }
  }

  /** A copy, so the page (or a structured clone that detaches) never shares the cached bytes. */
  const copyOf = (entry) => ({
    ok: true,
    mime: entry.mime,
    bytes: entry.bytes.slice(0)
  });

  return {
    /**
     * @param {{ sessionPath: string, clipPath: string, token: string, userAgent?: string }} input
     */
    async get({ sessionPath, clipPath, token, userAgent }) {
      if (!clipUrl(sessionPath, clipPath)) {
        return { ok: false, error: 'invalid-path' };
      }
      const key = `${sessionPath}${clipPath}`;
      const hit = cache.get(key);
      if (hit) {
        cache.delete(key);
        cache.set(key, hit);
        return copyOf(hit);
      }
      let run = inflight.get(key);
      if (!run) {
        run = fetchClip({ sessionPath, clipPath, token, fetchImpl, userAgent })
          .catch(() => ({ ok: false, error: 'network' }))
          .finally(() => inflight.delete(key));
        inflight.set(key, run);
      }
      const result = await run;
      if (!result?.ok) return { ok: false, error: result?.error ?? 'network' };
      if (!cache.has(key)) {
        remember(key, { mime: result.mime, bytes: result.bytes });
      }
      const entry = cache.get(key) ?? {
        mime: result.mime,
        bytes: result.bytes
      };
      return copyOf(entry);
    },

    clear() {
      cache.clear();
      cachedBytes = 0;
    },

    /** tests / diagnostics */
    stats: () => ({ entries: cache.size, bytes: cachedBytes })
  };
}

/**
 * `SessionInfo.Path` of a recording, read from the engine's `meta.json`
 * (`<userData>/live/<sessionKey>/meta.json`, written by the recorder when the
 * session opens). Accepted only when it is a valid session path that maps
 * back to the key. Null otherwise.
 * @param {{ userDataDir: string, sessionKey: string,
 *   readFile: (path: string) => Promise<string>,
 *   join: (...parts: string[]) => string,
 *   keyFromPath: (path: string) => string }} input
 */
export async function sessionPathFromMeta({
  userDataDir,
  sessionKey,
  readFile,
  join,
  keyFromPath
}) {
  if (
    typeof sessionKey !== 'string' ||
    !/^[A-Za-z0-9_-]{1,160}$/.test(sessionKey)
  ) {
    return null;
  }
  let meta;
  try {
    meta = JSON.parse(
      await readFile(join(userDataDir, 'live', sessionKey, 'meta.json'))
    );
  } catch {
    // RPE (feature 4): a session in the replay slot (engine/replay.mjs)
    try {
      meta = JSON.parse(
        await readFile(
          join(userDataDir, 'live', 'replay', sessionKey, 'meta.json')
        )
      );
    } catch {
      return null;
    }
  }
  const path = meta?.sessionInfo?.Path;
  if (!isValidSessionPath(path)) return null;
  return keyFromPath(path) === sessionKey ? path : null;
}
