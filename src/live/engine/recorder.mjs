/**
 * Live timing — session log recorder (docs/LIVE_TIMING_PLAN.md §4.1).
 *
 * Every F1 message becomes one NDJSON `LogLine` (contract.mjs):
 *   feed      {"r":<recv ms>,"e":<epoch>,"t":"<topic>","u":"<F1 utc>","d":<data>}
 *   snapshot  one line per topic of a Subscribe completion, `u` = receive time
 *             (ISO) and `"s":1` (SessionInfo first, so the key is known first)
 * `.z` payloads stay base64 (raw fidelity for fixtures and the golden replay).
 *
 * Lines live in memory (an append-only array of strings per session, for
 * attach) and on disk in `<rootDir>/<sessionKey>/feed.ndjson` (buffered,
 * flushed within `flushMs`, synchronous appends — small and ordered), plus
 * `meta.json` (every `metaMs` and at close). Closing a session gzips the plain
 * file to `feed.ndjson.gz` and prunes old sessions.
 *
 * Session identity comes only from `SessionInfo.Path`; the only other topic
 * read is `SessionStatus.Status` (window end) — plan §6 rule 7.
 *
 * Epochs are numbered per session by the recorder: each snapshot (Subscribe
 * completion) of a session takes the next number, starting at 0, so a session
 * resumed after an engine restart or a switch off/on keeps counting.
 *
 * Robustness rules:
 *  - one serialised queue for heavy fs work (gzip on close, reopen, prune,
 *    delete, the startup sweep) so two jobs never touch one directory at once;
 *  - every fs failure is caught: the session continues memory-only;
 *  - a session seen again (same Path) after a close or crash is reopened from
 *    disk and continues — unless it had already reached Finalised / Ends, in
 *    which case the snapshot is the previous session's final state, served
 *    before F1 switches to the next session: it is not recorded ("stale").
 *    The same goes for a never-seen session whose first snapshot is already
 *    Finalised / Ends. Feed lines that arrive while stale are buffered and go
 *    to the next session once its Path arrives.
 *  - session keys are checked against KEY_RE before any path is built.
 *
 * Resource caps (R1 #7, X3):
 *  - a single line over MAX_LINE_CHARS (8 MB) is not recorded (logged with
 *    its topic and size only); it takes no index in the log;
 *  - the active session's in-memory copy is capped at MAX_MEMORY_CHARS: past
 *    it the session is "spilled" (one way): memory is released and replays
 *    read the log on disk (flushed first), so indices stay those of the file;
 *  - with the disk unavailable the memory copy is all there is: once it is
 *    full, further lines are not recorded (logged once).
 */
import {
  appendFileSync,
  closeSync,
  createReadStream,
  createWriteStream,
  existsSync,
  fstatSync,
  ftruncateSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  statSync,
  writeFileSync
} from 'node:fs';
import { copyFile, lstat, readdir, rm, stat, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { pipeline as streamPipeline } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { StringDecoder } from 'node:string_decoder';
import { createGunzip, createGzip, gzip } from 'node:zlib';
import { promisify } from 'node:util';
import {
  KEEP_SESSIONS,
  MAX_LOG_BYTES_TOTAL,
  sessionKeyFromPath
} from '../contract.mjs';

const gzipAsync = promisify(gzip);

/** Topic of the marker line that starts an archive run (contract LogLine.a). */
export const ARCHIVE_MARKER_TOPIC = '__archive__';

export const FEED_FILE = 'feed.ndjson';
export const FEED_GZ = 'feed.ndjson.gz';
export const META_FILE = 'meta.json';
/** Statuses after which a session is over (window end, plan §4.1). */
export const CLOSED_STATUSES = Object.freeze(['Finalised', 'Ends']);
/** Longest log line recorded (one F1 message); longer ones are dropped. */
export const MAX_LINE_CHARS = 8 * 1024 * 1024;
/**
 * In-memory copy of the active session (≈ bytes: the log is ASCII-heavy
 * JSON). Real sessions are far below it (sprint ~14 MB, 8 h testing ~50 MB).
 */
export const MAX_MEMORY_CHARS = 256 * 1024 * 1024;

/** Only these directory names are ever treated as sessions (no traversal). */
export const KEY_RE = /^[A-Za-z0-9_-]{1,160}$/;
/**
 * Directory names under `<userData>/live/` that are not recordings: `replay/`
 * holds the replay slot (./replay.mjs) — never listed, swept, pruned,
 * deleted or attached as a recording. No real key can collide: keys come from
 * `SessionInfo.Path` (`<year>_<meeting>_<session>`).
 */
export const RESERVED_KEYS = Object.freeze(['replay']);

/** @param {unknown} key */
export function isValidSessionKey(key) {
  return (
    typeof key === 'string' && KEY_RE.test(key) && !RESERVED_KEYS.includes(key)
  );
}

/** @param {unknown} status */
export function isClosedStatus(status) {
  return typeof status === 'string' && CLOSED_STATUSES.includes(status);
}

/**
 * One log line. Property order is fixed (r, e, t, u, d[, s]).
 * @param {{ r: number, e: number, t: string, u: string, d: unknown, s?: 1 }} line
 */
export function serializeLine({ r, e, t, u, d, s }) {
  /** @type {Record<string, unknown>} */
  const out = { r, e, t, u, d: d === undefined ? null : d };
  if (s) out.s = 1;
  return JSON.stringify(out);
}

/**
 * SessionInfo state/patch → identity. Patches without a non-empty `Path`
 * string carry no identity (they never switch sessions).
 * @param {any} info
 * @returns {{ path: string, sessionKey: string, name: string, startsAt?: number } | null}
 */
export function sessionIdentity(info) {
  if (!info || typeof info !== 'object') return null;
  const path = info.Path;
  if (typeof path !== 'string' || !path.trim()) return null;
  const sessionKey = sessionKeyFromPath(path);
  if (!isValidSessionKey(sessionKey)) return null;
  const meeting =
    info.Meeting && typeof info.Meeting.Name === 'string'
      ? info.Meeting.Name
      : '';
  const session = typeof info.Name === 'string' ? info.Name : '';
  const name = [meeting, session].filter(Boolean).join(' · ') || sessionKey;
  const startsAt = sessionStartMs(info.StartDate, info.GmtOffset);
  return startsAt === undefined
    ? { path, sessionKey, name }
    : { path, sessionKey, name, startsAt };
}

/**
 * `StartDate` is local track time without a zone; `GmtOffset` "08:00:00" /
 * "-05:00:00" gives UTC.
 * @param {unknown} startDate
 * @param {unknown} gmtOffset
 */
export function sessionStartMs(startDate, gmtOffset) {
  if (typeof startDate !== 'string') return undefined;
  const local = Date.parse(
    /[zZ]|[+-]\d\d:?\d\d$/.test(startDate) ? startDate : `${startDate}Z`
  );
  if (!Number.isFinite(local)) return undefined;
  if (typeof gmtOffset !== 'string') return local;
  const m = /^(-)?(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(gmtOffset.trim());
  if (!m) return local;
  const ms =
    (Number(m[2]) * 3600 + Number(m[3]) * 60 + Number(m[4] || 0)) * 1000;
  return local - (m[1] ? -ms : ms);
}

/**
 * Snapshot result → ordered [topic, state] pairs (SessionInfo first).
 * @param {Record<string, unknown>} result
 */
export function snapshotEntries(result) {
  if (!result || typeof result !== 'object') return [];
  const entries = Object.entries(result);
  entries.sort(
    (a, b) => Number(b[0] === 'SessionInfo') - Number(a[0] === 'SessionInfo')
  );
  return entries;
}

/**
 * Cut a torn last line (crash mid-append): truncate to the last '\n'.
 * Sync, reads only the tail. @param {string} file
 */
export function truncateTornTail(file) {
  const fd = openSync(file, 'r+');
  try {
    const size = fstatSync(fd).size;
    if (size === 0) return;
    const chunk = Buffer.alloc(Math.min(size, 64 * 1024));
    let end = size;
    // Walk back until a newline is found (or the start of the file).
    for (;;) {
      const from = Math.max(0, end - chunk.length);
      const n = readSync(fd, chunk, 0, end - from, from);
      if (end === size && n > 0 && chunk[n - 1] === 0x0a) return; // clean
      const idx = chunk.subarray(0, n).lastIndexOf(0x0a);
      if (idx !== -1) {
        ftruncateSync(fd, from + idx + 1);
        return;
      }
      if (from === 0) {
        ftruncateSync(fd, 0);
        return;
      }
      end = from;
    }
  } finally {
    closeSync(fd);
  }
}

/**
 * @typedef {import('../contract.mjs').RecordingMeta} RecordingMeta
 *
 * @typedef {{ sessionKey: string, name: string, via: 'snapshot' | 'feed',
 *             startsAt?: number, joinedLateAt?: number }} SessionAnnouncement
 *   via = how the session was first seen; 'feed' = no snapshot yet
 *
 * @typedef {object} SessionState
 * @property {string} sessionKey
 * @property {string} dir
 * @property {string} name
 * @property {number} [startsAt]
 * @property {number} startedAt          first line's receive time
 * @property {number} [endedAt]
 * @property {number} [joinedLateAt]
 * @property {number} epochs             snapshots so far (next snapshot's e)
 * @property {boolean} authenticated
 * @property {string | null} status      latest SessionStatus.Status
 * @property {any} sessionInfo
 * @property {string[]} lines            append-only while active (empty once spilled)
 * @property {number} count              lines in the log (= next line's index)
 * @property {number} memChars           total length of `lines`
 * @property {boolean} spilled           over the memory cap: replays read the disk
 * @property {boolean} memFullLogged
 * @property {string[]} pending          not yet on disk
 * @property {number} bytes              bytes on disk (plain)
 * @property {number} firstMessageAt
 * @property {number} lastMessageAt
 * @property {boolean} diskOk
 * @property {boolean} ready             false while reopening from disk
 * @property {Promise<void>} readyPromise
 * @property {boolean} closed
 * @property {boolean} archived          LT-16 archive lines appended
 * @property {number} archiveLines
 */

/**
 * @param {object} options
 * @param {string} options.rootDir                 `userData/live`
 * @param {() => number} [options.now]
 * @param {typeof setTimeout} [options.setTimeout]
 * @param {typeof clearTimeout} [options.clearTimeout]
 * @param {typeof setInterval} [options.setInterval]
 * @param {typeof clearInterval} [options.clearInterval]
 * @param {number} [options.keepSessions]
 * @param {number} [options.maxBytesTotal]
 * @param {number} [options.flushMs]
 * @param {number} [options.metaMs]
 * @param {number} [options.maxBufferedLines]     pre-key buffer cap
 * @param {number} [options.maxLineChars]         longest line recorded
 * @param {number} [options.maxMemoryChars]       active session's memory copy
 * @param {(msg: string) => void} [options.log]   never receives data or tokens
 */
export function createRecorder({
  rootDir,
  now = Date.now,
  setTimeout: setTimeoutImpl = globalThis.setTimeout,
  clearTimeout: clearTimeoutImpl = globalThis.clearTimeout,
  setInterval: setIntervalImpl = globalThis.setInterval,
  clearInterval: clearIntervalImpl = globalThis.clearInterval,
  keepSessions = KEEP_SESSIONS,
  maxBytesTotal = MAX_LOG_BYTES_TOTAL,
  flushMs = 1000,
  metaMs = 30_000,
  maxBufferedLines = 200_000,
  maxLineChars = MAX_LINE_CHARS,
  maxMemoryChars = MAX_MEMORY_CHARS,
  log = () => {}
}) {
  /** @type {SessionState | null} */
  let active = null;
  /** key of a finished session whose snapshot we are ignoring */
  let staleKey = /** @type {string | null} */ (null);
  /** pre-key buffer: lines whose session is not known yet */
  /** @type {Array<{ r: number, t: string, u: string, d: unknown, s?: 1, group: number }>} */
  let buffer = [];
  let bufferGroups = 0;
  let bufferDropped = 0;
  let flushTimer = /** @type {any} */ (null);
  let metaTimer = /** @type {any} */ (null);
  /** heavy fs work, strictly one job at a time */
  let queue = Promise.resolve();
  /** @type {Set<(key: string, line: string, index: number) => void>} */
  const lineListeners = new Set();
  /** @type {Set<(session: SessionAnnouncement | null) => void>} */
  const sessionListeners = new Set();
  /** @type {Set<(key: string, status: string) => void>} */
  const statusListeners = new Set();

  /** @template T @param {() => Promise<T>} job @returns {Promise<T>} */
  function enqueue(job) {
    const run = queue.then(job, job);
    queue = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  /** @param {string} key */
  const dirOf = (key) => join(rootDir, key);

  // -------------------------------------------------------------------------
  // disk helpers (all failures caught by callers)
  // -------------------------------------------------------------------------

  /** @param {SessionState} s */
  function metaOf(s) {
    /** @type {Record<string, unknown>} */
    const meta = {
      sessionKey: s.sessionKey,
      name: s.name,
      startedAt: s.startedAt,
      messages: s.count,
      epochs: s.epochs,
      authenticated: s.authenticated,
      status: s.status,
      firstMessageAt: s.firstMessageAt,
      lastMessageAt: s.lastMessageAt,
      sessionInfo: s.sessionInfo ?? null
    };
    if (s.endedAt !== undefined) meta.endedAt = s.endedAt;
    if (s.startsAt !== undefined) meta.startsAt = s.startsAt;
    if (s.joinedLateAt !== undefined) meta.joinedLateAt = s.joinedLateAt;
    if (s.archived) {
      meta.archived = true;
      meta.archiveLines = s.archiveLines;
    }
    return meta;
  }

  /** @param {SessionState} s */
  function writeMetaSync(s) {
    // While reopening, `lines` lacks the old part: the meta on disk stays.
    if (!s.diskOk || !s.ready) return;
    try {
      const file = join(s.dir, META_FILE);
      writeFileSync(`${file}.tmp`, JSON.stringify(metaOf(s)));
      renameSync(`${file}.tmp`, file);
    } catch (err) {
      diskFailed(s, 'meta', err);
    }
  }

  /** Atomic meta.json write for a session that is not active. */
  function writeMetaFile(
    /** @type {string} */ dir,
    /** @type {object} */ meta
  ) {
    const file = join(dir, META_FILE);
    writeFileSync(`${file}.tmp`, JSON.stringify(meta));
    renameSync(`${file}.tmp`, file);
  }

  /** @param {string} key */
  function readMetaSync(key) {
    try {
      return JSON.parse(readFileSync(join(dirOf(key), META_FILE), 'utf8'));
    } catch {
      return null;
    }
  }

  /** @param {SessionState} s @param {string} what @param {unknown} err */
  function diskFailed(s, what, err) {
    if (s.diskOk) {
      log(
        `recorder: disk ${what} failed for ${s.sessionKey} (${errCode(err)}); continuing in memory`
      );
    }
    s.diskOk = false;
    s.pending = [];
  }

  /** @param {SessionState} s */
  function flushSync(s) {
    if (!s.ready || !s.diskOk || s.pending.length === 0) return;
    const chunk = s.pending.join('\n') + '\n';
    s.pending = [];
    try {
      appendFileSync(join(s.dir, FEED_FILE), chunk);
      s.bytes += Buffer.byteLength(chunk);
    } catch (err) {
      diskFailed(s, 'append', err);
    }
  }

  function scheduleFlush() {
    if (flushTimer) return;
    flushTimer = setTimeoutImpl(() => {
      flushTimer = null;
      if (active) flushSync(active);
    }, flushMs);
  }

  /** gzip `dir/feed.ndjson` → `feed.ndjson.gz` (tmp + rename), drop plain. */
  async function compressDir(dir) {
    const plain = join(dir, FEED_FILE);
    if (!existsSync(plain)) return;
    truncateTornTail(plain);
    const gz = join(dir, FEED_GZ);
    await pipeline(
      createReadStream(plain),
      createGzip(),
      createWriteStream(`${gz}.tmp`)
    );
    renameSync(`${gz}.tmp`, gz);
    await unlink(plain);
  }

  /** @param {string} dir */
  async function dirBytes(dir) {
    let total = 0;
    for (const name of await readdir(dir)) {
      try {
        const st = await lstat(join(dir, name));
        if (st.isFile()) total += st.size;
      } catch {
        // vanished
      }
    }
    return total;
  }

  /** Session dirs on disk (validated names, real directories only). */
  async function listSessionDirs() {
    let entries;
    try {
      entries = await readdir(rootDir, { withFileTypes: true });
    } catch {
      return [];
    }
    return entries
      .filter((d) => d.isDirectory() && isValidSessionKey(d.name))
      .map((d) => d.name);
  }

  async function sweepJob() {
    for (const key of await listSessionDirs()) {
      if (active && active.sessionKey === key) continue;
      const dir = dirOf(key);
      try {
        for (const name of await readdir(dir)) {
          if (name.endsWith('.tmp')) await rm(join(dir, name), { force: true });
        }
        await compressDir(dir);
      } catch (err) {
        log(`recorder: sweep of ${key} failed (${errCode(err)})`);
      }
    }
  }

  async function pruneJob() {
    const keys = await listSessionDirs();
    /** @type {Array<{ key: string, startedAt: number, bytes: number }>} */
    const sessions = [];
    for (const key of keys) {
      const dir = dirOf(key);
      let startedAt = Number(readMetaSync(key)?.startedAt);
      try {
        if (!Number.isFinite(startedAt)) startedAt = (await stat(dir)).mtimeMs;
        sessions.push({ key, startedAt, bytes: await dirBytes(dir) });
      } catch {
        // vanished
      }
    }
    sessions.sort((a, b) => b.startedAt - a.startedAt);
    const isActive = (/** @type {string} */ key) =>
      active !== null && active.sessionKey === key;
    // the active session is one of the kept ones (LT-3: "last 3 sessions")
    const kept = [];
    for (const s of sessions) {
      if (isActive(s.key) || kept.length < keepSessions) {
        kept.push(s);
        continue;
      }
      await removeDir(s.key, 'count');
    }
    // bytes: drop oldest (never active) until under the cap
    let total = kept.reduce((sum, s) => sum + s.bytes, 0);
    for (let i = kept.length - 1; i >= 0 && total > maxBytesTotal; i -= 1) {
      const s = kept[i];
      if (isActive(s.key)) continue;
      await removeDir(s.key, 'bytes');
      total -= s.bytes;
    }
  }

  /** @param {string} key @param {string} why */
  async function removeDir(key, why) {
    try {
      await rm(dirOf(key), { recursive: true, force: true });
      log(`recorder: pruned ${key} (${why})`);
    } catch (err) {
      log(`recorder: prune of ${key} failed (${errCode(err)})`);
    }
  }

  // -------------------------------------------------------------------------
  // sessions
  // -------------------------------------------------------------------------

  /**
   * @param {{ sessionKey: string, name: string, startsAt?: number }} id
   * @param {any} sessionInfo
   * @param {number} at
   * @param {boolean} authenticated
   */
  function openSession(id, sessionInfo, at, authenticated) {
    const dir = dirOf(id.sessionKey);
    const onDisk = existsSync(dir);
    const prior = onDisk ? readMetaSync(id.sessionKey) : null;
    /** @type {SessionState} */
    const s = {
      sessionKey: id.sessionKey,
      dir,
      name: id.name,
      startedAt: Number.isFinite(prior?.startedAt) ? prior.startedAt : at,
      epochs: Number.isFinite(prior?.epochs) ? prior.epochs : 0,
      authenticated: Boolean(prior?.authenticated) || authenticated,
      // not the prior status: the first status of this run is reported again
      // (a restarted main's scheduler must learn the session is live)
      status: null,
      sessionInfo,
      lines: [],
      count: 0,
      memChars: 0,
      spilled: false,
      memFullLogged: false,
      pending: [],
      bytes: 0,
      firstMessageAt: Number.isFinite(prior?.firstMessageAt)
        ? prior.firstMessageAt
        : at,
      lastMessageAt: at,
      diskOk: true,
      archived: Boolean(prior?.archived),
      archiveLines: Number(prior?.archiveLines) || 0,
      ready: !onDisk,
      readyPromise: Promise.resolve(),
      closed: false
    };
    if (id.startsAt !== undefined) s.startsAt = id.startsAt;
    if (Number.isFinite(prior?.joinedLateAt))
      s.joinedLateAt = prior.joinedLateAt;
    active = s;
    staleKey = null;
    if (!onDisk) {
      try {
        mkdirSync(dir, { recursive: true });
      } catch (err) {
        diskFailed(s, 'mkdir', err);
      }
    } else {
      s.readyPromise = enqueue(() => reopenJob(s));
    }
    writeMetaSync(s);
    log(`recorder: session ${s.sessionKey}${onDisk ? ' (resumed)' : ''}`);
    return s;
  }

  /**
   * Load a closed / crashed session back into memory and continue it. The
   * log is streamed with the same reader as a disk replay (readLogLines), so
   * the indices given here are the ones a replay yields; a log over the
   * memory cap is only counted and the session continues spilled.
   */
  async function reopenJob(/** @type {SessionState} */ s) {
    /** @type {string[]} */
    let old = [];
    let oldCount = 0;
    let oldChars = 0;
    let spill = false;
    try {
      const plain = join(s.dir, FEED_FILE);
      const gz = join(s.dir, FEED_GZ);
      if (!existsSync(plain) && existsSync(gz)) {
        const tmp = `${plain}.tmp`;
        await pipeline(
          createReadStream(gz),
          createGunzip(),
          createWriteStream(tmp)
        );
        renameSync(tmp, plain);
        await unlink(gz);
      }
      if (existsSync(plain)) {
        truncateTornTail(plain);
        s.bytes = statSync(plain).size;
        let maxEpoch = -1;
        for await (const line of readLogLines(s.dir)) {
          oldCount += 1;
          const m = /^\{"r":[^,]*,"e":(\d+)/.exec(line);
          if (m) maxEpoch = Math.max(maxEpoch, Number(m[1]));
          if (spill) continue;
          old.push(line);
          oldChars += line.length;
          if (oldChars > maxMemoryChars) {
            spill = true;
            old = [];
            oldChars = 0;
          }
        }
        // Lines that arrived while loading carry e from `epochs` as read
        // from meta; meta is authoritative unless the log saw more.
        if (maxEpoch + 1 > s.epochs) s.epochs = maxEpoch + 1;
      }
    } catch (err) {
      old = [];
      oldCount = 0;
      oldChars = 0;
      spill = false;
      diskFailed(s, 'reopen', err);
    }
    // Lines that arrived while loading were held back from listeners: emit
    // them now, with their real index in the log.
    const arrived = s.lines;
    if (spill && s.diskOk) {
      // the arrived lines are still in `pending`: the flush below writes
      // them after the old part
      s.spilled = true;
      s.lines = [];
      s.memChars = 0;
      log(
        `recorder: ${s.sessionKey} is over the memory cap; replays read the disk`
      );
    } else {
      s.lines = old.length ? old.concat(arrived) : arrived;
      s.memChars += oldChars;
    }
    s.count = oldCount + arrived.length;
    s.ready = true;
    for (let i = 0; i < arrived.length; i += 1)
      emitLine(s.sessionKey, arrived[i], oldCount + i);
    if (!s.closed) {
      flushSync(s);
      writeMetaSync(s);
    }
    maybeSpill(s);
  }

  /** Past the memory cap (and the disk working): drop the memory copy. */
  function maybeSpill(/** @type {SessionState} */ s) {
    if (s.spilled || !s.ready || !s.diskOk || s.memChars <= maxMemoryChars)
      return;
    s.spilled = true;
    s.lines = [];
    s.memChars = 0;
    log(
      `recorder: ${s.sessionKey} is over the memory cap; replays read the disk`
    );
  }

  /**
   * Close the active session: flush + meta synchronously, then gzip + prune
   * in the queue. Returns when the gzip is done.
   */
  function closeActive() {
    const s = active;
    if (!s) return Promise.resolve();
    active = null;
    s.closed = true;
    s.endedAt = s.lastMessageAt;
    flushSync(s);
    writeMetaSync(s);
    for (const fn of sessionListeners) safeCall(() => fn(null));
    return enqueue(async () => {
      await s.readyPromise;
      if (s.ready && s.pending.length) flushSync(s);
      writeMetaSync(s);
      if (s.diskOk) {
        try {
          await compressDir(s.dir);
        } catch (err) {
          log(`recorder: gzip of ${s.sessionKey} failed (${errCode(err)})`);
        }
      }
      await pruneJob();
    });
  }

  /** @param {SessionState} s @param {{ r: number, e: number, t: string, u: string, d: unknown, s?: 1 }} entry */
  function append(s, entry) {
    const line = serializeLine(entry);
    if (line.length > maxLineChars) {
      log(
        `recorder: not recording a ${safeTopic(entry.t)} message of ${line.length} bytes (over the cap)`
      );
      return;
    }
    if (!s.spilled) {
      if (!s.diskOk && s.memChars + line.length > maxMemoryChars) {
        // nowhere left to keep it: memory full and no disk
        if (!s.memFullLogged) {
          s.memFullLogged = true;
          log(
            `recorder: ${s.sessionKey} memory cap reached with the disk unavailable; not recording further lines`
          );
        }
        return;
      }
      s.lines.push(line);
      s.memChars += line.length;
    }
    // while reopening, `count` covers only the lines that arrived meanwhile;
    // reopenJob adds the old part and emits these with their real index
    const index = s.count;
    s.count += 1;
    s.lastMessageAt = entry.r;
    if (s.diskOk) {
      s.pending.push(line);
      scheduleFlush();
    }
    if (s.ready) emitLine(s.sessionKey, line, index);
    maybeSpill(s);
  }

  /** @param {string} key @param {string} line @param {number} index position in the session log */
  function emitLine(key, line, index) {
    for (const fn of lineListeners) safeCall(() => fn(key, line, index));
  }

  /** @param {SessionState} s @param {unknown} status */
  function noteStatus(s, status) {
    if (typeof status !== 'string' || !status || status === s.status) return;
    s.status = status;
    for (const fn of statusListeners) safeCall(() => fn(s.sessionKey, status));
  }

  /** @param {{ r: number, t: string, u: string, d: unknown, s?: 1 }} entry @param {boolean} newGroup */
  function bufferLine(entry, newGroup) {
    if (newGroup) bufferGroups += 1;
    buffer.push({ ...entry, group: bufferGroups });
    if (buffer.length > maxBufferedLines) {
      buffer.shift();
      if (bufferDropped++ === 0)
        log('recorder: pre-session buffer full, dropping oldest lines');
    }
  }

  /** Release the pre-key buffer into `s`. */
  function releaseBuffer(/** @type {SessionState} */ s) {
    if (buffer.length === 0) return;
    const base = s.epochs;
    for (const item of buffer) {
      const { group, ...entry } = item;
      append(s, { ...entry, e: Math.max(0, base + group - 1) });
    }
    s.epochs = base + bufferGroups;
    clearBuffer();
  }

  function clearBuffer() {
    buffer = [];
    bufferGroups = 0;
    bufferDropped = 0;
  }

  /** @param {SessionState} s @param {'snapshot' | 'feed'} via */
  function announce(s, via) {
    const info = {
      sessionKey: s.sessionKey,
      name: s.name,
      via,
      ...(s.startsAt !== undefined ? { startsAt: s.startsAt } : {}),
      ...(s.joinedLateAt !== undefined ? { joinedLateAt: s.joinedLateAt } : {})
    };
    for (const fn of sessionListeners) safeCall(() => fn(info));
  }

  // -------------------------------------------------------------------------
  // public API
  // -------------------------------------------------------------------------

  return {
    /** mkdir, sweep leftovers (tmp files, plain logs → gz), prune. */
    async start() {
      try {
        mkdirSync(rootDir, { recursive: true });
      } catch (err) {
        log(`recorder: cannot create log dir (${errCode(err)})`);
      }
      if (!metaTimer && metaMs > 0) {
        metaTimer = setIntervalImpl(() => {
          if (active && active.ready) {
            flushSync(active);
            writeMetaSync(active);
          }
        }, metaMs);
      }
      await enqueue(async () => {
        await sweepJob();
        await pruneJob();
      });
    },

    /**
     * A Subscribe completion.
     * @param {Record<string, unknown> | null | undefined} result
     * @param {{ authenticated?: boolean }} [opts]
     */
    snapshot(result, { authenticated = false } = {}) {
      const at = now();
      const u = new Date(at).toISOString();
      const entries = snapshotEntries(result ?? {});
      const id = sessionIdentity(result?.SessionInfo);
      const status = /** @type {any} */ (result?.SessionStatus)?.Status;

      if (!id) {
        if (active) {
          const s = active;
          const e = s.epochs++;
          s.authenticated ||= authenticated;
          for (const [t, d] of entries) append(s, { r: at, e, t, u, d, s: 1 });
          noteStatus(s, status);
          writeMetaSync(s);
          return;
        }
        for (const [t, d] of entries)
          bufferLine({ r: at, t, u, d, s: 1 }, t === entries[0][0]);
        return;
      }

      if (active && active.sessionKey === id.sessionKey) {
        const s = active;
        const e = s.epochs++;
        s.authenticated ||= authenticated;
        s.sessionInfo = result?.SessionInfo;
        for (const [t, d] of entries) append(s, { r: at, e, t, u, d, s: 1 });
        noteStatus(s, status);
        writeMetaSync(s);
        return;
      }

      // A different (or first) session.
      const prior = existsSync(dirOf(id.sessionKey))
        ? readMetaSync(id.sessionKey)
        : null;
      const finishedBefore = prior
        ? isClosedStatus(prior.status)
        : isClosedStatus(status);
      if (finishedBefore) {
        // The previous session's final state, served outside a session. With
        // another session live (e.g. a re-subscribe right after F1 switched),
        // it is ignored and never closes that session.
        if (active) {
          log(`recorder: ignoring a snapshot of finished ${id.sessionKey}`);
          return;
        }
        if (staleKey !== id.sessionKey)
          log(`recorder: ${id.sessionKey} already finished, not recording`);
        staleKey = id.sessionKey;
        clearBuffer();
        return;
      }
      if (active) void closeActive();
      const s = openSession(id, result?.SessionInfo, at, authenticated);
      if (
        !prior &&
        typeof status === 'string' &&
        status !== 'Inactive' &&
        s.joinedLateAt === undefined
      ) {
        s.joinedLateAt = at;
      }
      releaseBuffer(s);
      const e = s.epochs++;
      for (const [t, d] of entries) append(s, { r: at, e, t, u, d, s: 1 });
      noteStatus(s, status);
      writeMetaSync(s);
      announce(s, 'snapshot');
    },

    /**
     * A `feed` invocation.
     * @param {string} topic
     * @param {unknown} data
     * @param {string} utc
     * @param {{ authenticated?: boolean }} [opts]
     */
    feed(topic, data, utc, { authenticated = false } = {}) {
      const at = now();
      const u =
        typeof utc === 'string' && utc ? utc : new Date(at).toISOString();
      const entry = { r: at, t: String(topic), u, d: data };
      if (topic === 'SessionInfo') {
        const id = sessionIdentity(data);
        if (id && (!active || active.sessionKey !== id.sessionKey)) {
          if (id.sessionKey === staleKey) return; // still the finished one
          if (active) void closeActive();
          const s = openSession(id, data, at, authenticated);
          releaseBuffer(s);
          const e = Math.max(0, s.epochs - 1);
          append(s, { ...entry, e });
          announce(s, 'feed');
          return;
        }
      }
      if (!active) {
        bufferLine(entry, false);
        return;
      }
      const s = active;
      s.authenticated ||= authenticated;
      append(s, { ...entry, e: Math.max(0, s.epochs - 1) });
      if (topic === 'SessionStatus')
        noteStatus(s, /** @type {any} */ (data)?.Status);
    },

    /**
     * The connection was stopped by main: flush synchronously, close (gzip)
     * the active session, forget stale / buffered state. A later connect in
     * the same session resumes it from disk.
     */
    disconnect() {
      staleKey = null;
      clearBuffer();
      if (flushTimer) {
        clearTimeoutImpl(flushTimer);
        flushTimer = null;
      }
      return closeActive();
    },

    /** Quit: flush + meta synchronously, stop timers (no gzip). */
    stop() {
      if (flushTimer) clearTimeoutImpl(flushTimer);
      flushTimer = null;
      if (metaTimer) clearIntervalImpl(metaTimer);
      metaTimer = null;
      if (active) {
        flushSync(active);
        writeMetaSync(active);
      }
    },

    /**
     * Every line added to a session log, with its index in that log (lines
     * replayed from memory or disk have indices 0 … n−1).
     * @param {(key: string, line: string, index: number) => void} fn
     */
    onLine(fn) {
      lineListeners.add(fn);
      return () => lineListeners.delete(fn);
    },
    /** @param {(session: SessionAnnouncement | null) => void} fn */
    onSession(fn) {
      sessionListeners.add(fn);
      return () => sessionListeners.delete(fn);
    },
    /** @param {(key: string, status: string) => void} fn */
    onSessionStatus(fn) {
      statusListeners.add(fn);
      return () => statusListeners.delete(fn);
    },

    /** The active session (identity + status), or null. */
    active() {
      if (!active) return null;
      return {
        sessionKey: active.sessionKey,
        name: active.name,
        status: active.status,
        ...(active.startsAt !== undefined ? { startsAt: active.startsAt } : {}),
        ...(active.joinedLateAt !== undefined
          ? { joinedLateAt: active.joinedLateAt }
          : {})
      };
    },

    /**
     * The active session's in-memory lines (append-only array; read only),
     * once it is ready. Callers must capture `length` and subscribe with
     * `onLine` in the same tick.
     * @param {string} key
     * @returns {Promise<string[] | null>}
     */
    async activeLines(key) {
      const s = active;
      if (!s || s.sessionKey !== key) return null;
      await s.readyPromise;
      return active === s && !s.spilled ? s.lines : null;
    },

    /**
     * Synchronous: the active, ready session's lines array, else null. Use
     * after `await activeLines(key)` to capture `length` and subscribe in one
     * synchronous step.
     * @param {string} key
     */
    linesNow(key) {
      const s = active;
      return s && s.sessionKey === key && s.ready && !s.spilled
        ? s.lines
        : null;
    },

    /** @param {string} key */
    metaFor(key) {
      if (active && active.sessionKey === key)
        return toRecordingMeta(metaOf(active), active.bytes);
      if (!isValidSessionKey(key)) return null;
      const meta = readMetaSync(key);
      return meta ? toRecordingMeta(meta, 0) : null;
    },

    /** Newest recording's key (active first), or null. */
    async newestKey() {
      if (active) return active.sessionKey;
      const list = await this.recordings();
      return list.length ? list[0].sessionKey : null;
    },

    /** @returns {Promise<RecordingMeta[]>} newest first */
    async recordings() {
      await queue;
      /** @type {RecordingMeta[]} */
      const out = [];
      for (const key of await listSessionDirs()) {
        if (active && active.sessionKey === key) {
          out.push(
            toRecordingMeta(metaOf(active), await safeBytes(dirOf(key)))
          );
          continue;
        }
        const meta = readMetaSync(key);
        if (!meta) continue;
        out.push(
          toRecordingMeta(
            { ...meta, sessionKey: key },
            await safeBytes(dirOf(key))
          )
        );
      }
      out.sort((a, b) => b.startedAt - a.startedAt);
      return out;
    },

    /**
     * @param {string} key
     * @returns {Promise<{ ok: true } | { ok: false, error: string }>}
     */
    delete(key) {
      if (!isValidSessionKey(key))
        return Promise.resolve({ ok: false, error: 'invalid-session-key' });
      if (active && active.sessionKey === key)
        return Promise.resolve({ ok: false, error: 'active-session' });
      return enqueue(async () => {
        if (active && active.sessionKey === key)
          return { ok: false, error: 'active-session' };
        if (!existsSync(dirOf(key))) return { ok: false, error: 'not-found' };
        try {
          await rm(dirOf(key), { recursive: true, force: true });
          return { ok: true };
        } catch (err) {
          return { ok: false, error: `delete-failed:${errCode(err)}` };
        }
      });
    },

    /**
     * Lines of a recording: the active session from memory (a copy of what
     * exists now), others from disk (plain or gz), streamed.
     * @param {string} key
     * @returns {AsyncGenerator<string>}
     */
    async *load(key) {
      if (!isValidSessionKey(key)) return;
      await queue; // a close (gzip), reopen or archive append may be running
      const lines = await this.activeLines(key);
      if (lines) {
        const n = lines.length;
        for (let i = 0; i < n; i += 1) yield lines[i];
        return;
      }
      // A spilled active session: write what is pending first, so the file
      // holds every line up to now (later ones reach attachments live).
      const s = active;
      if (s && s.sessionKey === key && s.ready) flushSync(s);
      yield* readLogLines(dirOf(key));
    },

    /**
     * What the LT-16 archive fetch needs about a recording, or null when the
     * engine never recorded it.
     * @param {string} key
     * @returns {{ sessionPath: string | null, epoch: number, archived: boolean,
     *   archiveLines: number, active: boolean, status: string | null,
     *   endedAt: number | null } | null}
     */
    archiveInfo(key) {
      if (!isValidSessionKey(key)) return null;
      if (active && active.sessionKey === key) {
        return {
          sessionPath: pathOf(active.sessionInfo),
          epoch: active.epochs,
          archived: active.archived,
          archiveLines: active.archiveLines,
          active: true,
          status: active.status,
          endedAt: null
        };
      }
      const meta = readMetaSync(key);
      if (!meta) return null;
      const endedAt = Number.isFinite(meta.endedAt)
        ? meta.endedAt
        : Number.isFinite(meta.lastMessageAt)
          ? meta.lastMessageAt
          : null;
      return {
        sessionPath: pathOf(meta.sessionInfo),
        epoch: Number(meta.epochs) || 0,
        archived: Boolean(meta.archived),
        archiveLines: Number(meta.archiveLines) || 0,
        active: false,
        status: typeof meta.status === 'string' ? meta.status : null,
        endedAt
      };
    },

    /**
     * Append an archive run (marker line + `a:1` lines, LT-16) to a recording
     * that is not active, once: a log that already holds a marker is left as
     * it is. A session never recorded here becomes a recording made of the
     * archive alone. The lines go to `onLine` listeners after the write,
     * with their indices in the log. Closed logs get one more gzip member
     * (copy + append + rename: atomic, nothing recompressed).
     * @param {string} key
     * @param {readonly string[]} input
     * @returns {Promise<{ ok: true, lines: number, appended: boolean } | { ok: false, error: string }>}
     */
    appendArchive(key, input) {
      if (!isValidSessionKey(key))
        return Promise.resolve({ ok: false, error: 'unknown-session' });
      const lines = input.filter(
        (line) => typeof line === 'string' && line.length <= maxLineChars
      );
      if (lines.length < input.length)
        log(
          `recorder: archive for ${key}: ${input.length - lines.length} lines over the cap not recorded`
        );
      return enqueue(async () => {
        if (active && active.sessionKey === key)
          return { ok: false, error: 'not-yet' };
        const dir = dirOf(key);
        try {
          const fresh = !existsSync(dir);
          if (fresh) mkdirSync(dir, { recursive: true });
          if (existsSync(join(dir, FEED_FILE))) await compressDir(dir);
          let count = 0;
          let markerAt = -1;
          if (!fresh) {
            for await (const line of readLogLines(dir)) {
              if (markerAt < 0 && isArchiveMarker(line)) markerAt = count;
              count += 1;
            }
          }
          const prior = readMetaSync(key);
          if (markerAt >= 0) {
            if (prior && !prior.archived) {
              writeMetaFile(dir, {
                ...prior,
                archived: true,
                archiveLines: count - markerAt
              });
            }
            return { ok: true, lines: count - markerAt, appended: false };
          }
          const member = await gzipAsync(
            lines.length ? lines.join('\n') + '\n' : ''
          );
          const gz = join(dir, FEED_GZ);
          const tmp = `${gz}.tmp`;
          if (existsSync(gz)) await copyFile(gz, tmp);
          else writeFileSync(tmp, '');
          appendFileSync(tmp, member);
          renameSync(tmp, gz);
          const at = now();
          const info = archiveSummary(lines);
          const id = sessionIdentity(info.sessionInfo);
          /** @type {Record<string, any>} */
          const meta = prior ?? {
            sessionKey: key,
            name: id?.name ?? key,
            startedAt: at,
            firstMessageAt: at,
            authenticated: true,
            sessionInfo: info.sessionInfo,
            ...(id?.startsAt !== undefined ? { startsAt: id.startsAt } : {})
          };
          meta.messages = count + lines.length;
          meta.epochs = Math.max(Number(meta.epochs) || 0, info.maxEpoch + 1);
          meta.archived = true;
          meta.archiveLines = lines.length;
          if (!Number.isFinite(meta.endedAt)) meta.endedAt = at;
          if (!Number.isFinite(meta.lastMessageAt)) meta.lastMessageAt = at;
          if (typeof meta.status !== 'string' && info.status)
            meta.status = info.status;
          if (!meta.sessionInfo && info.sessionInfo)
            meta.sessionInfo = info.sessionInfo;
          writeMetaFile(dir, meta);
          for (let i = 0; i < lines.length; i += 1)
            emitLine(key, lines[i], count + i);
          if (fresh) await pruneJob();
          return { ok: true, lines: lines.length, appended: true };
        } catch (err) {
          log(`recorder: archive append for ${key} failed (${errCode(err)})`);
          return { ok: false, error: 'disk' };
        }
      });
    },

    /** Resolves when queued fs work (gzip, prune, delete) is done. */
    idle() {
      return queue;
    }
  };
}

/** @param {Record<string, any>} meta @param {number} bytes @returns {import('../contract.mjs').RecordingMeta} */
export function toRecordingMeta(meta, bytes) {
  /** @type {any} */
  const out = {
    sessionKey: String(meta.sessionKey),
    name: typeof meta.name === 'string' ? meta.name : String(meta.sessionKey),
    startedAt: Number(meta.startedAt) || 0,
    bytes,
    messages: Number(meta.messages) || 0,
    epochs: Number(meta.epochs) || 0,
    authenticated: Boolean(meta.authenticated)
  };
  if (Number.isFinite(meta.endedAt)) out.endedAt = meta.endedAt;
  return out;
}

/**
 * Lines of a session directory on disk (plain file first, else gz), streamed.
 * Same rules everywhere (replay, archive index count): trimmed, empty lines
 * skipped, a last line without '\n' only if it is complete JSON. Does not
 * wait for the fs queue (callers do, or run inside it).
 * @param {string} dir
 * @returns {AsyncGenerator<string>}
 */
export async function* readLogLines(dir) {
  const plain = join(dir, FEED_FILE);
  const gz = join(dir, FEED_GZ);
  /** @type {import('node:stream').Readable} */
  let input;
  if (existsSync(plain)) input = createReadStream(plain);
  else if (existsSync(gz)) {
    // pipeline (not .pipe) so a read error (file deleted / pruned) ends the
    // iteration with an error instead of hanging it
    input = streamPipeline(createReadStream(gz), createGunzip(), () => {});
  } else return;
  const decoder = new StringDecoder('utf8');
  let rest = '';
  try {
    for await (const chunk of input) {
      rest += typeof chunk === 'string' ? chunk : decoder.write(chunk);
      let start = 0;
      let nl = rest.indexOf('\n');
      while (nl !== -1) {
        const line = rest.slice(start, nl).trim();
        if (line) yield line;
        start = nl + 1;
        nl = rest.indexOf('\n', start);
      }
      rest = rest.slice(start);
    }
    rest += decoder.end();
    const last = rest.trim();
    if (last && isCompleteJson(last)) yield last;
  } finally {
    input.destroy();
  }
}

/** @param {any} info */
function pathOf(info) {
  return info && typeof info.Path === 'string' && info.Path ? info.Path : null;
}

/** Is this log line an archive-run marker? Parses only candidates. @param {string} line */
export function isArchiveMarker(line) {
  if (!line.includes('"__archive__"')) return false;
  try {
    return JSON.parse(line).t === ARCHIVE_MARKER_TOPIC;
  } catch {
    return false;
  }
}

/**
 * SessionInfo (merged), last SessionStatus.Status and highest epoch of an
 * archive run. Parses only the SessionInfo / SessionStatus lines and reads
 * `e` with a regexp.
 * @param {readonly string[]} lines
 */
function archiveSummary(lines) {
  /** @type {any} */
  let sessionInfo = null;
  /** @type {string | null} */
  let status = null;
  let maxEpoch = -1;
  for (const line of lines) {
    const m = /^\{"r":[^,]*,"e":(\d+)/.exec(line);
    if (m) maxEpoch = Math.max(maxEpoch, Number(m[1]));
    if (
      !line.includes('"t":"SessionInfo"') &&
      !line.includes('"t":"SessionStatus"')
    )
      continue;
    try {
      const l = JSON.parse(line);
      if (l.t === 'SessionInfo' && l.d && typeof l.d === 'object')
        sessionInfo = { ...(sessionInfo || {}), ...l.d };
      else if (l.t === 'SessionStatus' && typeof l.d?.Status === 'string')
        status = l.d.Status;
    } catch {
      // skip
    }
  }
  return { sessionInfo, status, maxEpoch };
}

/** @param {string} text */
function isCompleteJson(text) {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

/** @param {string} dir */
async function safeBytes(dir) {
  try {
    let total = 0;
    for (const name of await readdir(dir)) {
      const st = await lstat(join(dir, name)).catch(() => null);
      if (st?.isFile()) total += st.size;
    }
    return total;
  } catch {
    return 0;
  }
}

/** @param {unknown} err */
function errCode(err) {
  return (
    (err && typeof err === 'object' && 'code' in err && err.code) || 'error'
  );
}

/** A topic name fit for a log line (it comes off the wire). @param {unknown} topic */
function safeTopic(topic) {
  return String(topic)
    .replace(/[^A-Za-z0-9_.-]/g, '?')
    .slice(0, 40);
}

/** @param {() => void} fn */
function safeCall(fn) {
  try {
    fn();
  } catch {
    // listeners never break recording
  }
}
