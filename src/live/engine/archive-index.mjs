// Live timing — replay any past session (feature 4, docs/LIVE_TIMING_FEATURES_PLAN.md):
// F1's season index `https://livetiming.formula1.com/static/<year>/Index.json`
// → the meetings and sessions a user can replay.
//
// Pure ESM with no Node imports: desktop main loads it lazily (like radio.mjs)
// and the TracingInsights Companion background imports it by relative path,
// so one parser serves both. The index needs the user's F1 token (401
// without one, docs/LIVE_TIMING_PLAN.md §1.3); the token goes only to
// https://livetiming.formula1.com (default port, no redirects followed,
// `credentials: 'omit'`) and never into a log line.
//
// Shape (same key family as a recorded `SessionInfo`, whose `Meeting` object
// carries Key / Name / OfficialName / Location / Number / Country / Circuit
// and whose own fields are Key / Type / Name / StartDate / EndDate /
// GmtOffset / Path):
//   { Year, Meetings: [{ Key, Name, OfficialName, Location, Number,
//       Country: { Name }, Sessions: [{ Key, Type, Name, StartDate, EndDate,
//       GmtOffset, Path }] }] }
// Every field is read one by one and type-checked; a session without a valid
// `Path` (not written / cancelled) is left out, a meeting without sessions too.
// NOTE: written from the recorded SessionInfo shape, not checked against the
// live endpoint yet (it needs a token) — see /tmp/ltf/RPE.md "Open issues".

import { F1_LIVETIMING_HOST, sessionKeyFromPath } from '../contract.mjs';

export const INDEX_BASE_URL = `https://${F1_LIVETIMING_HOST}/static/`;
/** F1's static archive starts with 2018. */
export const FIRST_ARCHIVE_YEAR = 2018;
/** A season index is ~100 KB; anything far bigger is not one. */
export const MAX_INDEX_BYTES = 4 * 1024 * 1024;
export const INDEX_TIMEOUT_MS = 15_000;
/** Caps on what one listing can hold (a season has ~24 meetings × ≤ 6 sessions). */
export const MAX_MEETINGS = 60;
export const MAX_SESSIONS_PER_MEETING = 12;
const MAX_TEXT = 200;

/** Letters are Unicode: `2026/2026-11-08_São_Paulo_Grand_Prix/…` (V3 M1). */
const SESSION_PATH_RE =
  /^\d{4}\/[\p{L}\p{M}\p{N}_.-]+\/[\p{L}\p{M}\p{N}_.-]+\/$/u;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

/**
 * @typedef {{ name: string, type: string, path: string, sessionKey: string,
 *   startsAt?: number, endsAt?: number }} ArchiveSession
 * @typedef {{ name: string, officialName?: string, location: string,
 *   country?: string, number?: number, sessions: ArchiveSession[] }} ArchiveMeeting
 * @typedef {{ year: number, meetings: ArchiveMeeting[] }} ArchiveListing
 * @typedef {'invalid-year' | 'auth' | 'not-found' | 'network' | 'invalid-index'} IndexError
 */

/** @param {unknown} year */
export function isValidArchiveYear(year) {
  return (
    typeof year === 'number' &&
    Number.isInteger(year) &&
    year >= FIRST_ARCHIVE_YEAR &&
    year <= 2100
  );
}

/**
 * Same rule as archive.mjs `isValidSessionPath` (kept here: that module
 * imports node:zlib and this one must stay browser-safe).
 * @param {unknown} path
 */
export function isArchiveSessionPath(path) {
  if (typeof path !== 'string' || !SESSION_PATH_RE.test(path)) return false;
  if (path.includes('..')) return false;
  return path
    .split('/')
    .filter(Boolean)
    .every((seg) => !/^\.+$/.test(seg));
}

/** @param {unknown} v */
function text(v) {
  return typeof v === 'string' ? v.trim().slice(0, MAX_TEXT) : '';
}

/**
 * `StartDate` is local track time without a zone; `GmtOffset` ("08:00:00",
 * "-05:00:00") gives UTC. Same rule as recorder.mjs `sessionStartMs`.
 * @param {unknown} date @param {unknown} gmtOffset
 * @returns {number | undefined}
 */
export function localToUtcMs(date, gmtOffset) {
  if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}T/.test(date))
    return undefined;
  const local = Date.parse(
    /[zZ]|[+-]\d\d:?\d\d$/.test(date) ? date : `${date}Z`
  );
  if (!Number.isFinite(local)) return undefined;
  if (typeof gmtOffset !== 'string') return local;
  const m = /^(-)?(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(gmtOffset.trim());
  if (!m) return local;
  const ms =
    (Number(m[2]) * 3600 + Number(m[3]) * 60 + Number(m[4] || 0)) * 1000;
  return local - (m[1] ? -ms : ms);
}

/** @param {unknown} value @returns {unknown[]} */
function listOf(value) {
  if (Array.isArray(value)) return value;
  // F1 sometimes sends index-keyed objects instead of arrays
  if (value && typeof value === 'object') return Object.values(value);
  return [];
}

/**
 * V3 m27: a support-series session path (F2 / F3), e.g. a `_F2_` segment.
 * @param {string} path
 */
export function isSupportSeriesPath(path) {
  return /(^|[/_])F[23](_|\/)/.test(path);
}

/**
 * Parsed index JSON → listing (fields copied one by one; nothing else kept).
 * Meetings and their sessions are ordered by start time.
 * @param {unknown} raw
 * @param {number} year the year asked for (sessions of other years are dropped)
 * @returns {ArchiveListing}
 */
export function parseArchiveIndex(raw, year) {
  /** @type {ArchiveMeeting[]} */
  const meetings = [];
  const root = /** @type {any} */ (raw);
  for (const m of listOf(root?.Meetings).slice(0, MAX_MEETINGS * 2)) {
    const meeting = /** @type {any} */ (m);
    if (!meeting || typeof meeting !== 'object') continue;
    /** @type {ArchiveSession[]} */
    const sessions = [];
    for (const s of listOf(meeting.Sessions)) {
      const session = /** @type {any} */ (s);
      if (!session || typeof session !== 'object') continue;
      const path = session.Path;
      if (!isArchiveSessionPath(path)) continue;
      // V3 m27: support-series sessions (F2 / F3) never list as F1 ones
      if (isSupportSeriesPath(path)) continue;
      if (!path.startsWith(`${year}/`)) continue;
      const sessionKey = sessionKeyFromPath(path);
      if (!/^[A-Za-z0-9_-]{1,160}$/.test(sessionKey)) continue;
      /** @type {ArchiveSession} */
      const out = {
        name: text(session.Name) || sessionKey,
        type: text(session.Type),
        path,
        sessionKey
      };
      const startsAt = localToUtcMs(session.StartDate, session.GmtOffset);
      if (startsAt !== undefined) out.startsAt = startsAt;
      const endsAt = localToUtcMs(session.EndDate, session.GmtOffset);
      if (endsAt !== undefined) out.endsAt = endsAt;
      sessions.push(out);
    }
    if (!sessions.length) continue;
    sessions.sort(byStart);
    /** @type {ArchiveMeeting} */
    const out = {
      name:
        text(meeting.Name) ||
        text(meeting.OfficialName) ||
        sessions[0].sessionKey,
      location: text(meeting.Location),
      sessions: sessions.slice(0, MAX_SESSIONS_PER_MEETING)
    };
    const official = text(meeting.OfficialName);
    if (official) out.officialName = official;
    const country = text(meeting.Country?.Name);
    if (country) out.country = country;
    if (Number.isInteger(meeting.Number) && meeting.Number >= 0)
      out.number = meeting.Number;
    meetings.push(out);
  }
  meetings.sort((a, b) => byStart(a.sessions[0], b.sessions[0]));
  return { year, meetings: meetings.slice(0, MAX_MEETINGS) };
}

/** @param {{ startsAt?: number, sessionKey: string }} a @param {{ startsAt?: number, sessionKey: string }} b */
function byStart(a, b) {
  const x = a.startsAt ?? Infinity;
  const y = b.startsAt ?? Infinity;
  if (x !== y) return x < y ? -1 : 1;
  return a.sessionKey < b.sessionKey ? -1 : a.sessionKey > b.sessionKey ? 1 : 0;
}

/**
 * Where index requests go and whether the token may travel with them.
 * Production: INDEX_BASE_URL. Tests: a loopback base; the token never goes there.
 * @param {string} [baseUrlForTests]
 */
export function resolveIndexBase(baseUrlForTests) {
  if (baseUrlForTests === undefined || baseUrlForTests === null)
    return { base: INDEX_BASE_URL, tokenAllowed: true };
  const u = new URL(String(baseUrlForTests));
  if (u.username || u.password || u.search || u.hash)
    throw new Error(
      'archive index: test base URL must be a plain origin + path'
    );
  if (
    !LOOPBACK_HOSTS.has(u.hostname) ||
    (u.protocol !== 'http:' && u.protocol !== 'https:')
  )
    throw new Error(`archive index: host not allowed: ${u.hostname}`);
  const path = u.pathname.endsWith('/') ? u.pathname : `${u.pathname}/`;
  return { base: `${u.protocol}//${u.host}${path}`, tokenAllowed: false };
}

/**
 * The index URL for `year`, checked: the token URL must be
 * https://livetiming.formula1.com/static/<year>/Index.json.
 * @param {string} base @param {boolean} tokenAllowed @param {number} year
 */
export function indexUrl(base, tokenAllowed, year) {
  if (!isValidArchiveYear(year)) throw new Error('archive index: invalid year');
  const url = new URL(`${base}${year}/Index.json`);
  const baseUrl = new URL(base);
  if (url.host !== baseUrl.host || url.protocol !== baseUrl.protocol)
    throw new Error('archive index: URL left the allowed host');
  if (
    tokenAllowed &&
    (url.protocol !== 'https:' ||
      url.hostname !== F1_LIVETIMING_HOST ||
      url.port !== '' ||
      url.pathname !== `/static/${year}/Index.json`)
  )
    throw new Error(
      'archive index: token URL must be https://' + F1_LIVETIMING_HOST
    );
  return url.href;
}

/** Drops anything token-like from a log message. @param {unknown} msg @param {string | null} token */
function scrub(msg, token) {
  let s = String(msg);
  if (token && token.length >= 8) s = s.split(token).join('[redacted]');
  return s
    .replace(/(Bearer\s+)[^\s"',;]+/gi, '$1[redacted]')
    .replace(/eyJ[\w-]{4,}\.[\w-]{4,}\.[\w-]*/g, '[redacted-jwt]');
}

/**
 * Fetches and parses one season's index.
 * @param {{ year: number, token: string | null, fetchImpl?: typeof fetch,
 *   userAgent?: string, timeoutMs?: number, maxBytes?: number,
 *   baseUrlForTests?: string, signal?: AbortSignal, log?: (msg: string) => void }} opts
 * @returns {Promise<({ ok: true } & ArchiveListing) | { ok: false, error: IndexError }>}
 */
export async function fetchArchiveIndex(opts) {
  const { year, token } = opts;
  const log = (/** @type {string} */ msg) => {
    try {
      opts.log?.(scrub(msg, token));
    } catch {
      // a failing logger never breaks the fetch
    }
  };
  if (!isValidArchiveYear(year)) return { ok: false, error: 'invalid-year' };
  if (!token) return { ok: false, error: 'auth' };
  let base;
  let url;
  try {
    base = resolveIndexBase(opts.baseUrlForTests);
    url = indexUrl(base.base, base.tokenAllowed, year);
  } catch {
    return { ok: false, error: 'network' };
  }
  const fetchImpl =
    opts.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
  const maxBytes = opts.maxBytes ?? MAX_INDEX_BYTES;
  /** @type {Record<string, string>} */
  const headers = { Accept: 'application/json, */*' };
  if (opts.userAgent) headers['User-Agent'] = opts.userAgent;
  if (base.tokenAllowed) headers.Authorization = `Bearer ${token}`;
  const ctl = new AbortController();
  const timer = setTimeout(
    () => ctl.abort(new Error('timeout')),
    opts.timeoutMs ?? INDEX_TIMEOUT_MS
  );
  const onAbort = () => ctl.abort(new Error('aborted'));
  if (opts.signal) {
    if (opts.signal.aborted) onAbort();
    else opts.signal.addEventListener('abort', onAbort, { once: true });
  }
  /** @param {any} res */
  const cancel = (res) => {
    try {
      res?.body?.cancel?.()?.catch?.(() => {});
    } catch {
      // ignore
    }
  };
  let body = '';
  try {
    const res = await fetchImpl(url, {
      method: 'GET',
      headers,
      redirect: 'manual',
      credentials: 'omit',
      // V4 m-C: never an HTTP-cache copy (the Companion's fetch goes through
      // the browser cache): a session F1 has just published must list
      cache: 'no-store',
      signal: ctl.signal
    });
    if (
      res.type === 'opaqueredirect' ||
      (res.status >= 300 && res.status < 400)
    ) {
      cancel(res);
      log(`archive index ${year}: redirect ${res.status} refused`);
      return { ok: false, error: 'network' };
    }
    if (res.url) {
      const got = new URL(res.url);
      const want = new URL(url);
      if (got.host !== want.host || got.protocol !== want.protocol) {
        cancel(res);
        return { ok: false, error: 'network' };
      }
    }
    if (res.status !== 200) {
      cancel(res);
      log(`archive index ${year}: ${res.status}`);
      if (res.status === 401 || res.status === 403)
        return { ok: false, error: 'auth' };
      if (res.status === 404) return { ok: false, error: 'not-found' };
      return { ok: false, error: 'network' };
    }
    const declared = Number(res.headers?.get?.('content-length'));
    if (Number.isFinite(declared) && declared > maxBytes) {
      cancel(res);
      return { ok: false, error: 'invalid-index' };
    }
    if (res.body?.getReader) {
      const reader = res.body.getReader();
      const decoder = new TextDecoder('utf-8');
      let size = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value?.byteLength ?? 0;
        if (size > maxBytes) {
          reader.cancel?.().catch?.(() => {});
          log(`archive index ${year}: larger than ${maxBytes} bytes`);
          return { ok: false, error: 'invalid-index' };
        }
        body += decoder.decode(value, { stream: true });
      }
      body += decoder.decode();
    } else {
      const buf = await res.arrayBuffer();
      if (buf.byteLength > maxBytes)
        return { ok: false, error: 'invalid-index' };
      body = new TextDecoder('utf-8').decode(buf);
    }
  } catch {
    log(
      `archive index ${year}: ${ctl.signal.aborted ? 'timeout / aborted' : 'fetch failed'}`
    );
    return { ok: false, error: 'network' };
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener?.('abort', onAbort);
  }
  if (body.charCodeAt(0) === 0xfeff) body = body.slice(1);
  let raw;
  try {
    raw = JSON.parse(body);
  } catch {
    log(`archive index ${year}: not JSON`);
    return { ok: false, error: 'invalid-index' };
  }
  const listing = parseArchiveIndex(raw, year);
  log(
    `archive index ${year}: ${listing.meetings.length} meetings, ${listing.meetings.reduce((n, m) => n + m.sessions.length, 0)} sessions`
  );
  return { ok: true, ...listing };
}

/**
 * Copy of a listing with only the documented fields (for IPC / the bridge:
 * nothing else a parser or a future field could add crosses the boundary).
 * @param {unknown} value
 * @returns {ArchiveListing | null}
 */
export function toArchiveListing(value) {
  const v = /** @type {any} */ (value);
  if (!v || typeof v !== 'object' || !isValidArchiveYear(v.year)) return null;
  /** @type {ArchiveMeeting[]} */
  const meetings = [];
  for (const m of Array.isArray(v.meetings)
    ? v.meetings.slice(0, MAX_MEETINGS)
    : []) {
    if (!m || typeof m !== 'object') continue;
    /** @type {ArchiveSession[]} */
    const sessions = [];
    for (const s of Array.isArray(m.sessions)
      ? m.sessions.slice(0, MAX_SESSIONS_PER_MEETING)
      : []) {
      if (!s || typeof s !== 'object' || !isArchiveSessionPath(s.path))
        continue;
      const sessionKey = sessionKeyFromPath(s.path);
      if (s.sessionKey !== sessionKey) continue;
      /** @type {ArchiveSession} */
      const out = {
        name: text(s.name),
        type: text(s.type),
        path: s.path,
        sessionKey
      };
      if (Number.isFinite(s.startsAt)) out.startsAt = s.startsAt;
      if (Number.isFinite(s.endsAt)) out.endsAt = s.endsAt;
      sessions.push(out);
    }
    if (!sessions.length) continue;
    /** @type {ArchiveMeeting} */
    const out = { name: text(m.name), location: text(m.location), sessions };
    if (text(m.officialName)) out.officialName = text(m.officialName);
    if (text(m.country)) out.country = text(m.country);
    if (Number.isInteger(m.number) && m.number >= 0) out.number = m.number;
    meetings.push(out);
  }
  return { year: v.year, meetings };
}
