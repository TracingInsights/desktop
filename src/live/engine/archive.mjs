// Live timing — LT-16 fallback: F1's post-session archive (docs/LIVE_TIMING_PLAN.md
// §0 LT-16, §4.1). When the CDN still lacks a finished session, the page asks
// for F1's own archive: `https://livetiming.formula1.com/static/<Path><Topic>.jsonStream`.
// This module fetches those files with the user's token and turns them into
// session-log lines (contract `LogLine`, each with `a: 1`), preceded by one
// `__archive__` marker line. It never interprets topics beyond what it needs
// for the UTC anchor (§6 rule 7).
//
// Rules kept here (§6): the token goes only to https://livetiming.formula1.com
// (default port, no redirects followed); nothing logged ever carries the token
// or the Authorization header.

import { inflateRawSync } from 'node:zlib';
import {
  ARCHIVE_BASE_URL,
  ARCHIVE_TOPICS,
  F1_LIVETIMING_HOST
} from '../contract.mjs';

/** Topics without which there is no session: 403 / 404 on them = archive not written yet. */
export const REQUIRED_ARCHIVE_TOPICS = Object.freeze([
  'SessionInfo',
  'TimingData'
]);
export const ARCHIVE_CONCURRENCY = 3;
export const ARCHIVE_TIMEOUT_MS = 30_000;
/**
 * V4 m-B: a file that failed transiently (5xx, 429, network or timeout) is
 * tried again after each of these waits before the download gives up.
 */
export const ARCHIVE_RETRY_DELAYS_MS = Object.freeze([500, 1000]);

/**
 * `SessionInfo.Path`, e.g. `2026/2026-11-29_Qatar_Grand_Prix/2026-11-29_Race/`.
 * Letters are Unicode (`2026/2026-11-08_São_Paulo_Grand_Prix/…`, V3 M1); URLs
 * use `encodeSessionPath`.
 */
const SESSION_PATH_RE =
  /^\d{4}\/[\p{L}\p{M}\p{N}_.-]+\/[\p{L}\p{M}\p{N}_.-]+\/$/u;
/** Topic file names: `TimingData`, `CarData.z`. */
const TOPIC_RE = /^[A-Za-z][A-Za-z0-9]*(\.z)?$/;
/**
 * Stream line prefix: offset from stream start, `HH:MM:SS.mmm`, or `D.HH:MM:SS.mmm`
 * past a day (the 2026 Mexico City race archive holds a Saturday block on day 0
 * and the race on day 1, one clock: `1.01:46:23.757`).
 */
const OFFSET_RE = /^(?:(\d+)\.)?(\d{2,}):(\d{2}):(\d{2})\.(\d{3})/;
const DAY_MS = 86_400_000;
/** Topics whose offset-0 initial state survives `dropEarlierRecordings` (a later block has none). */
const KEEP_INITIAL_STATE = new Set(['SessionInfo', 'TrackStatus']);
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

/**
 * True for a well-formed `SessionInfo.Path` (and nothing else): year / meeting /
 * session, trailing slash, no `.` / `..` segments.
 * @param {unknown} path
 */
export function isValidSessionPath(path) {
  if (typeof path !== 'string' || !SESSION_PATH_RE.test(path)) return false;
  if (path.includes('..')) return false;
  return path
    .split('/')
    .filter(Boolean)
    .every((seg) => !/^\.+$/.test(seg));
}

/**
 * A valid session path as it goes into a URL: each segment percent-encoded
 * (UTF-8), so `São` → `S%C3%A3o`. ASCII paths come back unchanged.
 * @param {string} path a valid session path
 */
export function encodeSessionPath(path) {
  return path.split('/').map(encodeURIComponent).join('/');
}

/** @param {unknown} topic */
export function isValidTopic(topic) {
  return typeof topic === 'string' && TOPIC_RE.test(topic);
}

/**
 * Decides where archive requests go and whether the token may travel with them.
 * Production: always `ARCHIVE_BASE_URL` (https, F1 host, token allowed).
 * Tests: `baseUrlForTests` must be a loopback http(s) URL; the token is never sent there.
 * @param {string} [baseUrlForTests]
 * @returns {{ base: string, tokenAllowed: boolean }}
 */
export function resolveArchiveBase(baseUrlForTests) {
  if (baseUrlForTests === undefined || baseUrlForTests === null) {
    return { base: ARCHIVE_BASE_URL, tokenAllowed: true };
  }
  let u;
  try {
    u = new URL(String(baseUrlForTests));
  } catch {
    throw new Error('live archive: invalid test base URL');
  }
  if (u.username || u.password || u.search || u.hash) {
    throw new Error(
      'live archive: test base URL must be a plain origin + path'
    );
  }
  if (
    !LOOPBACK_HOSTS.has(u.hostname) ||
    (u.protocol !== 'http:' && u.protocol !== 'https:')
  ) {
    throw new Error(`live archive: host not allowed: ${u.hostname}`);
  }
  const path = u.pathname.endsWith('/') ? u.pathname : `${u.pathname}/`;
  return { base: `${u.protocol}//${u.host}${path}`, tokenAllowed: false };
}

/**
 * Builds and checks one archive URL. Throws if the result would leave the
 * allowed host (defence in depth: the path and topic are validated already).
 * @param {string} base from resolveArchiveBase
 * @param {boolean} tokenAllowed
 * @param {string} sessionPath
 * @param {string} topic
 */
export function archiveUrl(base, tokenAllowed, sessionPath, topic) {
  if (!isValidSessionPath(sessionPath))
    throw new Error('live archive: invalid session path');
  if (!isValidTopic(topic)) throw new Error('live archive: invalid topic');
  const encodedPath = encodeSessionPath(sessionPath);
  const url = new URL(`${base}${encodedPath}${topic}.jsonStream`);
  const baseUrl = new URL(base);
  if (url.host !== baseUrl.host || url.protocol !== baseUrl.protocol) {
    throw new Error('live archive: URL left the allowed host');
  }
  if (
    tokenAllowed &&
    (url.protocol !== 'https:' ||
      url.hostname !== F1_LIVETIMING_HOST ||
      url.port !== '')
  ) {
    throw new Error(
      'live archive: token URL must be https://' + F1_LIVETIMING_HOST
    );
  }
  if (!url.pathname.startsWith(baseUrl.pathname + encodedPath)) {
    throw new Error('live archive: URL path escaped the session folder');
  }
  return url.href;
}

/**
 * `HH:MM:SS.mmm` → integer ms. Null if the line has no offset prefix.
 * @param {string} line
 * @returns {{ ms: number, rest: string } | null}
 */
export function splitStreamLine(line) {
  const m = OFFSET_RE.exec(line);
  if (!m) return null;
  const ms =
    (((Number(m[1] ?? 0) * 24 + Number(m[2])) * 60 + Number(m[3])) * 60 +
      Number(m[4])) *
      1000 +
    Number(m[5]);
  return { ms, rest: line.slice(m[0].length) };
}

/**
 * Parses one `.jsonStream` file. Strips the UTF-8 BOM; skips blank and broken
 * lines (FastF1 does the same) and counts the broken ones.
 * @param {string} text
 * @returns {{ entries: Array<{ o: number, d: unknown }>, bad: number }}
 */
export function parseJsonStream(text) {
  let s = String(text);
  if (s.charCodeAt(0) === 0xfeff) s = s.slice(1);
  /** @type {Array<{ o: number, d: unknown }>} */
  const entries = [];
  let bad = 0;
  for (const raw of s.split('\n')) {
    let line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    if (line.charCodeAt(0) === 0xfeff) line = line.slice(1);
    if (!line.trim()) continue;
    const split = splitStreamLine(line);
    if (!split) {
      bad++;
      continue;
    }
    try {
      entries.push({ o: split.ms, d: JSON.parse(split.rest) });
    } catch {
      bad++;
    }
  }
  return { entries, bad };
}

/**
 * A session folder that holds two recordings on one clock (2026 Mexico City
 * race: ~20 min of Saturday FP3 on day 0, the race from `1.01:46`): keeps only
 * the latest day's lines, plus the offset-0 initial state of SessionInfo and
 * TrackStatus. A one-day stream is returned as is. Mutates `streams`; returns
 * the number of entries dropped.
 * @param {Map<string, Array<{ o: number, d: unknown }>>} streams
 */
export function dropEarlierRecordings(streams) {
  let lastDay = 0;
  for (const entries of streams.values())
    for (const e of entries)
      lastDay = Math.max(lastDay, Math.floor(e.o / DAY_MS));
  if (lastDay === 0) return 0;
  const from = lastDay * DAY_MS;
  let dropped = 0;
  for (const [topic, entries] of streams) {
    const kept = entries.filter(
      (e) => e.o >= from || (e.o === 0 && KEEP_INITIAL_STATE.has(topic))
    );
    dropped += entries.length - kept.length;
    streams.set(topic, kept);
  }
  return dropped;
}

/**
 * F1 timestamp → integer µs since the epoch, fraction truncated to 6 digits
 * (FastF1 `to_datetime`). Accepts `…Z` or no zone (always UTC in the feed).
 * @param {unknown} iso e.g. '2026-10-10T08:17:35.1234567Z'
 * @returns {number | null}
 */
export function utcToMicros(iso) {
  const m =
    /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?Z?$/.exec(
      String(iso ?? '')
    );
  if (!m) return null;
  const sec = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]) / 1000;
  if (!Number.isFinite(sec)) return null;
  const frac = Number(((m[7] || '') + '000000').slice(0, 6));
  return sec * 1_000_000 + frac;
}

/** `08:00:00` / `-04:00:00` → signed µs. */
function gmtOffsetMicros(text) {
  const m = /^(-)?(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(String(text ?? ''));
  if (!m) return null;
  const v =
    ((Number(m[2]) * 60 + Number(m[3])) * 60 + Number(m[4] || 0)) * 1_000_000;
  return m[1] ? -v : v;
}

/**
 * Inflated-size ceiling for one `.z` payload (R1 finding 6: a deflate bomb
 * inflates ~770:1). Real `.z` lines inflate to a few hundred KB.
 */
export const MAX_INFLATED_BYTES = 32 * 1024 * 1024;

/**
 * Inflates a `.z` payload (base64 of raw deflate) → parsed JSON, or null
 * (corrupt, or larger than `maxBytes` once inflated).
 * @param {unknown} b64
 * @param {number} [maxBytes]
 */
export function inflateZ(b64, maxBytes = MAX_INFLATED_BYTES) {
  try {
    return JSON.parse(
      inflateRawSync(Buffer.from(String(b64), 'base64'), {
        maxOutputLength: maxBytes
      }).toString('utf8')
    );
  } catch {
    return null;
  }
}

/** First entry (by offset) of a stream. */
function firstEntry(entries) {
  let best = null;
  for (const e of entries || []) if (!best || e.o < best.o) best = e;
  return best;
}

/**
 * The UTC instant of stream offset 0, as integer µs.
 * Order: first `CarData.z` entry `Utc` (FastF1's method) → first `Position.z`
 * `Timestamp` → first `Heartbeat` `Utc` → first `RaceControlMessages` `Utc`
 * (second precision) → `SessionInfo.StartDate` − `GmtOffset` pinned to the
 * first `Started` SessionStatus line (approximate: a delayed start shifts it).
 * Free accounts may have no `.z` files, hence the fallbacks.
 * @param {Map<string, Array<{ o: number, d: any }>>} streams topic → entries
 * @returns {{ t0Micros: number, source: string, approximate: boolean } | null}
 */
export function findAnchor(streams) {
  const car = firstEntry(streams.get('CarData.z'));
  if (car) {
    const utc = utcToMicros(inflateZ(car.d)?.Entries?.[0]?.Utc);
    if (utc !== null)
      return {
        t0Micros: utc - car.o * 1000,
        source: 'CarData.z',
        approximate: false
      };
  }
  const pos = firstEntry(streams.get('Position.z'));
  if (pos) {
    const utc = utcToMicros(inflateZ(pos.d)?.Position?.[0]?.Timestamp);
    if (utc !== null)
      return {
        t0Micros: utc - pos.o * 1000,
        source: 'Position.z',
        approximate: false
      };
  }
  const hb = firstEntry(streams.get('Heartbeat'));
  if (hb) {
    const utc = utcToMicros(hb.d?.Utc);
    if (utc !== null)
      return {
        t0Micros: utc - hb.o * 1000,
        source: 'Heartbeat',
        approximate: false
      };
  }
  for (const e of [...(streams.get('RaceControlMessages') || [])].sort(
    (a, b) => a.o - b.o
  )) {
    const msgs = e.d?.Messages;
    const list = Array.isArray(msgs)
      ? msgs
      : msgs && typeof msgs === 'object'
        ? Object.values(msgs)
        : [];
    const utc = utcToMicros(list[list.length - 1]?.Utc);
    if (utc !== null) {
      return {
        t0Micros: utc - e.o * 1000,
        source: 'RaceControlMessages',
        approximate: true
      };
    }
  }
  const info = firstEntry(streams.get('SessionInfo'));
  if (info) {
    const start = utcToMicros(info.d?.StartDate);
    const gmt = gmtOffsetMicros(info.d?.GmtOffset);
    if (start !== null && gmt !== null) {
      const started = (streams.get('SessionStatus') || [])
        .filter((e) => e.d?.Status === 'Started')
        .sort((a, b) => a.o - b.o)[0];
      const pin = started ? started.o : 0;
      return {
        t0Micros: start - gmt - pin * 1000,
        source: started
          ? 'SessionInfo.StartDate@Started'
          : 'SessionInfo.StartDate@0',
        approximate: true
      };
    }
  }
  return null;
}

/** Epoch ms → ISO UTC with ms (`2026-10-10T08:17:34.176Z`). */
function isoMs(ms) {
  return new Date(ms).toISOString();
}

/**
 * Archive streams → session-log lines. Sorted by (offset, topic name, line
 * index), independent of fetch order. `r` = `u` as epoch ms (truncated).
 * The marker's `r` / `u` = stream start (t0), so it sorts first.
 * @param {{ sessionPath: string, streams: Map<string, Array<{ o: number, d: unknown }>>,
 *           topics: string[], anchor: { t0Micros: number }, epoch?: number }} input
 * @returns {string[]}
 */
export function buildArchiveLines({
  sessionPath,
  streams,
  topics,
  anchor,
  epoch = 0
}) {
  /** @type {Array<{ o: number, t: string, i: number, d: unknown }>} */
  const rows = [];
  for (const [t, entries] of streams) {
    entries.forEach((e, i) => rows.push({ o: e.o, t, i, d: e.d }));
  }
  rows.sort(
    (a, b) => a.o - b.o || (a.t < b.t ? -1 : a.t > b.t ? 1 : 0) || a.i - b.i
  );
  const t0Ms = Math.floor(anchor.t0Micros / 1000);
  const out = [
    JSON.stringify({
      r: t0Ms,
      e: epoch,
      t: '__archive__',
      u: isoMs(t0Ms),
      d: { path: sessionPath, topics: [...topics] },
      a: 1
    })
  ];
  for (const row of rows) {
    const ms = Math.floor((anchor.t0Micros + row.o * 1000) / 1000);
    out.push(
      JSON.stringify({
        r: ms,
        e: epoch,
        t: row.t,
        u: isoMs(ms),
        d: row.d,
        a: 1
      })
    );
  }
  return out;
}

/** Drops anything token-like from a log message. */
function scrub(text, token) {
  let s = String(text);
  if (token && token.length >= 8) s = s.split(token).join('[redacted]');
  return s
    .replace(/(Bearer\s+)[^\s"',;]+/gi, '$1[redacted]')
    .replace(/eyJ[\w-]{4,}\.[\w-]{4,}\.[\w-]*/g, '[redacted-jwt]');
}

function defaultUserAgent() {
  const chrome =
    (typeof process !== 'undefined' && process.versions?.chrome) || '142.0.0.0';
  const major = String(chrome).split('.')[0];
  return `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`;
}

/**
 * One GET with a timeout covering headers + body, redirects refused.
 * @returns {Promise<{ kind: 'ok', text: string } | { kind: 'status', status: number }
 *   | { kind: 'redirect', status: number } | { kind: 'network', reason: string }>}
 */
async function getText({
  url,
  token,
  tokenAllowed,
  fetchImpl,
  userAgent,
  signal,
  timeoutMs,
  onBytes
}) {
  /** @type {Record<string, string>} */
  const headers = { 'User-Agent': userAgent, Accept: '*/*' };
  if (tokenAllowed && token) headers.Authorization = `Bearer ${token}`;
  const ctl = new AbortController();
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer;
  const arm = () => {
    clearTimeout(timer);
    timer = setTimeout(() => ctl.abort(new Error('timeout')), timeoutMs);
  };
  arm();
  const onAbort = () => ctl.abort(new Error('aborted'));
  if (signal) {
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  }
  try {
    const res = await fetchImpl(url, {
      method: 'GET',
      headers,
      redirect: 'manual',
      credentials: 'omit',
      signal: ctl.signal
    });
    if (
      res.type === 'opaqueredirect' ||
      (res.status >= 300 && res.status < 400)
    ) {
      res.body?.cancel?.().catch?.(() => {});
      return { kind: 'redirect', status: res.status };
    }
    if (res.url) {
      const want = new URL(url);
      const got = new URL(res.url);
      if (got.host !== want.host || got.protocol !== want.protocol) {
        res.body?.cancel?.().catch?.(() => {});
        return { kind: 'redirect', status: res.status };
      }
    }
    if (res.status !== 200) {
      res.body?.cancel?.().catch?.(() => {});
      return { kind: 'status', status: res.status };
    }
    // Read chunk by chunk: the timeout is a stall timeout (no progress for
    // `timeoutMs`), so a large CarData.z on a slow link still completes.
    if (!res.body?.getReader) {
      const buf = await res.arrayBuffer();
      safeBytes(onBytes, buf.byteLength);
      return {
        kind: 'ok',
        text: new TextDecoder('utf-8').decode(buf)
      };
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let text = '';
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      arm();
      safeBytes(onBytes, value?.byteLength ?? 0);
      text += decoder.decode(value, { stream: true });
    }
    return { kind: 'ok', text: text + decoder.decode() };
  } catch (err) {
    const reason = ctl.signal.aborted
      ? String(ctl.signal.reason?.message || 'aborted')
      : 'fetch failed';
    void err;
    return { kind: 'network', reason };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener?.('abort', onAbort);
  }
}

/** V4 m-B: worth another try (a server hiccup, rate limit or network blip). */
function isTransient(res) {
  return (
    res.kind === 'network' ||
    (res.kind === 'status' && (res.status >= 500 || res.status === 429))
  );
}

/** Resolves true after `ms`, false at once when `signal` aborts. */
function pause(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve(false);
    const done = (/** @type {boolean} */ ok) => {
      clearTimeout(timer);
      signal?.removeEventListener?.('abort', onAbort);
      resolve(ok);
    };
    const onAbort = () => done(false);
    const timer = setTimeout(() => done(true), ms);
    signal?.addEventListener?.('abort', onAbort, { once: true });
  });
}

/**
 * V4 m-B: `getText`, tried again after each wait in `retryDelaysMs` while
 * the answer is transient; never after an abort.
 * @param {Parameters<typeof getText>[0] & { retryDelaysMs?: readonly number[] }} args
 */
async function getTextRetrying(args) {
  let res = await getText(args);
  for (const wait of args.retryDelaysMs ?? ARCHIVE_RETRY_DELAYS_MS) {
    if (!isTransient(res) || args.signal?.aborted) break;
    if (!(await pause(wait, args.signal))) break;
    res = await getText(args);
  }
  return res;
}

/** A progress callback never breaks the fetch. */
function safeBytes(fn, n) {
  if (!fn || !n) return;
  try {
    fn(n);
  } catch {
    // ignore
  }
}

/**
 * @typedef {'ready' | 'not-yet' | 'auth' | 'network' | 'unknown-session'} ProbeResult
 *
 * @typedef {object} ArchiveOptions
 * @property {string} sessionPath           SessionInfo.Path
 * @property {string | null} token          F1 subscriptionToken (the archive needs one)
 * @property {string[]} [topics]            default ARCHIVE_TOPICS
 * @property {typeof fetch} [fetchImpl]
 * @property {string} [userAgent]           Chrome UA
 * @property {(msg: string) => void} [log]  never receives the token
 * @property {AbortSignal} [signal]
 * @property {number} [epoch]               `e` of every line (default 0)
 * @property {number} [timeoutMs]           per file (default 30 s)
 * @property {readonly number[]} [retryDelaysMs] waits before each retry (default ARCHIVE_RETRY_DELAYS_MS)
 * @property {string} [baseUrlForTests]     loopback only; the token is never sent there
 * @property {(p: { files: number, totalFiles: number, bytes: number }) => void} [onProgress]
 *   replay downloads (feature 4): called as bytes arrive and after each file;
 *   `files` = topic files finished (fetched or skipped), `bytes` = body bytes so far
 */

/** Maps a SessionInfo / required-topic answer onto a probe result. */
function classifyRequired(res) {
  if (res.kind === 'ok') return 'ready';
  if (res.kind === 'status') {
    if (res.status === 401) return 'auth';
    if (res.status === 403 || res.status === 404) return 'not-yet';
  }
  return 'network';
}

/** Shared setup for probe + fetch; null = invalid input. */
function prepare(opts) {
  const { sessionPath } = opts;
  if (!isValidSessionPath(sessionPath))
    return { error: /** @type {const} */ ('unknown-session') };
  if (!opts.token) return { error: /** @type {const} */ ('auth') };
  let resolved;
  try {
    resolved = resolveArchiveBase(opts.baseUrlForTests);
  } catch {
    return { error: /** @type {const} */ ('network') };
  }
  return {
    ...resolved,
    fetchImpl: opts.fetchImpl || fetch,
    userAgent: opts.userAgent || defaultUserAgent(),
    timeoutMs: opts.timeoutMs ?? ARCHIVE_TIMEOUT_MS,
    retryDelaysMs: opts.retryDelaysMs ?? ARCHIVE_RETRY_DELAYS_MS,
    log: (/** @type {string} */ msg) => {
      try {
        opts.log?.(scrub(msg, opts.token));
      } catch {
        // a failing logger never breaks the fetch
      }
    }
  };
}

/**
 * One small GET of `SessionInfo.jsonStream`: is the archive written yet?
 * No time gate (LT-16 revised): F1's 403 / 404 until the archive exists is the only gate.
 * @param {ArchiveOptions} opts
 * @returns {Promise<ProbeResult>}
 */
export async function probeArchive(opts) {
  return (await probeInternal(opts)).result;
}

/** @returns {Promise<{ result: ProbeResult, text?: string, ctx?: any }>} */
async function probeInternal(opts) {
  const ctx = prepare(opts);
  if ('error' in ctx) {
    try {
      opts.log?.(`live archive: probe skipped (${ctx.error})`);
    } catch {
      // a failing logger never breaks the fetch
    }
    return { result: ctx.error };
  }
  const url = archiveUrl(
    ctx.base,
    ctx.tokenAllowed,
    opts.sessionPath,
    'SessionInfo'
  );
  const res = await getTextRetrying({
    url,
    token: opts.token,
    ...ctx,
    signal: opts.signal
  });
  const result = classifyRequired(res);
  ctx.log(`live archive: probe SessionInfo → ${describe(res)} (${result})`);
  return { result, text: res.kind === 'ok' ? res.text : undefined, ctx };
}

function describe(res) {
  if (res.kind === 'ok') return `200 ${res.text.length} chars`;
  if (res.kind === 'status') return String(res.status);
  if (res.kind === 'redirect') return `redirect ${res.status} refused`;
  return `network (${res.reason})`;
}

/**
 * Fetches F1's archive for one session and converts it to session-log lines.
 * Calls probeArchive first. Concurrency 3, 30 s per file.
 *   401 anywhere → 'auth'; 403 / 404 on SessionInfo / TimingData → 'not-yet';
 *   403 / 404 / other 4xx on an optional topic → skipped (free accounts may
 *   lack CarData.z / Position.z); 5xx, 429, timeout, network → tried twice
 *   more (V4 m-B, ARCHIVE_RETRY_DELAYS_MS), then 'network', as is a refused
 *   redirect (never a silently incomplete archive).
 * @param {ArchiveOptions} opts
 * @returns {Promise<{ ok: true, lines: string[], topics: string[], anchor: string }
 *   | { ok: false, error: 'not-yet' | 'auth' | 'network' | 'unknown-session' }>}
 */
export async function fetchArchive(opts) {
  const probe = await probeInternal(opts);
  if (probe.result !== 'ready') return { ok: false, error: probe.result };
  const ctx = probe.ctx;
  const { sessionPath, token, signal, epoch = 0 } = opts;

  const wanted = [];
  for (const t of [
    ...REQUIRED_ARCHIVE_TOPICS,
    ...(opts.topics || ARCHIVE_TOPICS)
  ]) {
    if (!isValidTopic(t)) {
      ctx.log(`live archive: ignoring invalid topic name`);
      continue;
    }
    if (!wanted.includes(t)) wanted.push(t);
  }

  /** @type {Map<string, string>} */
  const texts = new Map([['SessionInfo', /** @type {string} */ (probe.text)]]);
  const queue = wanted.filter((t) => t !== 'SessionInfo');
  /** @type {'auth' | 'not-yet' | 'network' | null} */
  let failure = null;
  const stop = new AbortController();
  const onOuter = () => stop.abort();
  signal?.addEventListener?.('abort', onOuter, { once: true });
  if (signal?.aborted) stop.abort();

  const progress = {
    files: 1,
    totalFiles: wanted.length,
    bytes: probe.text?.length ?? 0
  };
  const report = () => {
    if (!opts.onProgress) return;
    try {
      opts.onProgress({ ...progress });
    } catch {
      // a progress callback never breaks the fetch
    }
  };
  report();
  const onBytes = opts.onProgress
    ? (/** @type {number} */ n) => {
        progress.bytes += n;
        report();
      }
    : undefined;

  async function worker() {
    while (queue.length && !failure) {
      const topic = /** @type {string} */ (queue.shift());
      const url = archiveUrl(ctx.base, ctx.tokenAllowed, sessionPath, topic);
      const res = await getTextRetrying({
        url,
        token,
        ...ctx,
        signal: stop.signal,
        onBytes
      });
      if (failure) return;
      const required = REQUIRED_ARCHIVE_TOPICS.includes(topic);
      ctx.log(`live archive: ${topic} → ${describe(res)}`);
      progress.files += 1;
      if (res.kind === 'ok') {
        texts.set(topic, res.text);
        report();
        continue;
      }
      report();
      let outcome;
      if (res.kind === 'status' && res.status === 401) outcome = 'auth';
      else if (required) outcome = classifyRequired(res);
      else if (
        res.kind === 'status' &&
        res.status >= 400 &&
        res.status < 500 &&
        res.status !== 429 // V4 m-B: still rate-limited after the retries
      )
        outcome = 'skip';
      else outcome = 'network';
      if (outcome === 'skip') continue;
      failure = /** @type {'auth' | 'not-yet' | 'network'} */ (outcome);
      stop.abort();
    }
  }

  try {
    await Promise.all(
      Array.from(
        { length: Math.min(ARCHIVE_CONCURRENCY, queue.length) },
        worker
      )
    );
  } finally {
    signal?.removeEventListener?.('abort', onOuter);
  }
  if (signal?.aborted && !failure) failure = 'network';
  if (failure) {
    ctx.log(`live archive: failed (${failure})`);
    return { ok: false, error: failure };
  }

  /** @type {Map<string, Array<{ o: number, d: unknown }>>} */
  const streams = new Map();
  const fetched = wanted.filter((t) => texts.has(t));
  for (const topic of [...fetched].sort()) {
    const { entries, bad } = parseJsonStream(
      /** @type {string} */ (texts.get(topic))
    );
    if (bad) ctx.log(`live archive: ${topic}: ${bad} unreadable lines skipped`);
    streams.set(topic, entries);
  }
  const stale = dropEarlierRecordings(streams);
  if (stale)
    ctx.log(`live archive: ${stale} lines of an earlier recording skipped`);
  if (!streams.get('SessionInfo')?.length) {
    ctx.log('live archive: SessionInfo is empty');
    return { ok: false, error: 'not-yet' };
  }
  const anchor = findAnchor(streams);
  if (!anchor) {
    ctx.log('live archive: no UTC anchor found');
    return { ok: false, error: 'not-yet' };
  }
  ctx.log(
    `live archive: anchor ${anchor.source}${anchor.approximate ? ' (approximate)' : ''} → stream start ${isoMs(Math.floor(anchor.t0Micros / 1000))}`
  );
  const lines = buildArchiveLines({
    sessionPath,
    streams,
    topics: fetched,
    anchor,
    epoch
  });
  ctx.log(
    `live archive: ${lines.length - 1} lines from ${fetched.length} topics`
  );
  return { ok: true, lines, topics: fetched, anchor: anchor.source };
}
