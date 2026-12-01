/**
 * Live timing — the replay slot (feature 4, docs/LIVE_TIMING_FEATURES_PLAN.md):
 * one past session downloaded from F1's archive so the page can replay it
 * like a recording (`attach({ sessionKey, replay: true })`).
 *
 * On disk: `<userData>/live/replay/<sessionKey>/feed.ndjson.gz` + `meta.json`.
 * `replay` is a reserved name for the recorder (recorder.mjs RESERVED_KEYS):
 * the slot is never listed, swept, pruned or counted in the 3-session
 * retention. It holds one session; saving another replaces it. A save is
 * written to `replay/<key>.partial/` first and renamed into place, so a
 * crash mid-write never leaves a half slot.
 *
 * The store also speaks the recorder's attach interface (attach.mjs
 * RecorderLike): a replay is never active, so every attachment replays the
 * file from disk and then simply stays quiet (no live lines).
 *
 * The lines are `fetchArchive` output (archive.mjs: an `__archive__` marker,
 * then `a: 1` lines), which the page's worker already folds as a finished,
 * archive-built session (LT-16). Nothing here interprets a topic beyond
 * `SessionInfo` (name, start) — plan §6 rule 7.
 */
import {
  existsSync,
  readdirSync,
  readFileSync,
  renameSync,
  writeFileSync
} from 'node:fs';
import { mkdir, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { gzip } from 'node:zlib';
import { sessionKeyFromPath } from '../contract.mjs';
import {
  FEED_GZ,
  isClosedStatus,
  KEY_RE,
  META_FILE,
  readLogLines,
  sessionIdentity,
  toRecordingMeta
} from './recorder.mjs';

const gzipAsync = promisify(gzip);

export const REPLAY_DIR = 'replay';
const PARTIAL_SUFFIX = '.partial';

/** @param {unknown} key */
export function isReplayKey(key) {
  return typeof key === 'string' && KEY_RE.test(key);
}

/**
 * @param {{ rootDir: string, now?: () => number, log?: (msg: string) => void }} options
 *   rootDir = `<userData>/live` (the recorder's root)
 */
export function createReplayStore({ rootDir, now = Date.now, log = () => {} }) {
  const dir = join(rootDir, REPLAY_DIR);
  /** @type {Promise<unknown>} one fs job at a time */
  let queue = Promise.resolve();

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
  const slotOf = (key) => join(dir, key);

  /** @param {string} key @returns {Record<string, any> | null} */
  function readMeta(key) {
    if (!isReplayKey(key)) return null;
    try {
      const meta = JSON.parse(
        readFileSync(join(slotOf(key), META_FILE), 'utf8')
      );
      return meta &&
        meta.sessionKey === key &&
        existsSync(join(slotOf(key), FEED_GZ))
        ? meta
        : null;
    } catch {
      return null;
    }
  }

  /** Key of the session in the slot (synchronous), or null. */
  function currentKey() {
    // Normally one entry; an old slot that could not be removed yet (Windows
    // keeps a file being read locked) loses to the newest load.
    let best = null;
    let bestAt = -Infinity;
    for (const name of readdirSyncSafe(dir)) {
      const meta = readMeta(name);
      const at = Number(meta?.loadedAt) || 0;
      if (meta && at >= bestAt) {
        best = name;
        bestAt = at;
      }
    }
    return best;
  }

  const store = {
    dir,

    /**
     * `{ sessionKey, meta, complete }` of the slot, or null. `complete` = the
     * archive's last SessionStatus was Finalised / Ends (a slot loaded while
     * F1 still wrote the archive is not reused as it is).
     */
    current() {
      const key = currentKey();
      if (!key) return null;
      const meta = readMeta(key);
      return meta
        ? {
            sessionKey: key,
            meta: toRecordingMeta(meta, Number(meta.bytes) || 0),
            complete: isClosedStatus(meta.status)
          }
        : null;
    },

    /** SessionInfo.Path of the slot when it holds `key` (team radio), else null. */
    sessionPath(key) {
      const meta = readMeta(/** @type {string} */ (key));
      const path = meta?.sessionInfo?.Path ?? meta?.path;
      return typeof path === 'string' && sessionKeyFromPath(path) === key
        ? path
        : null;
    },

    /**
     * Replace the slot with `lines` (archive lines, marker first). Resolves
     * `{ ok, lines, bytes }` (bytes = gzip size on disk) or `{ ok: false, error: 'disk' }`.
     * @param {string} key
     * @param {readonly string[]} lines
     * @param {{ path: string, name?: string, startsAt?: number }} info
     */
    save(key, lines, info) {
      if (!isReplayKey(key))
        return Promise.resolve({ ok: false, error: 'unknown-session' });
      return enqueue(async () => {
        const partial = join(dir, `${key}${PARTIAL_SUFFIX}`);
        try {
          await mkdir(dir, { recursive: true });
          await rm(partial, { recursive: true, force: true });
          await mkdir(partial, { recursive: true });
          const gz = await gzipAsync(
            lines.length ? lines.join('\n') + '\n' : ''
          );
          writeFileSync(join(partial, FEED_GZ), gz);
          const summary = summarise(lines);
          const id = sessionIdentity(summary.sessionInfo);
          const at = now();
          const meta = {
            sessionKey: key,
            name: info.name || id?.name || key,
            startedAt: info.startsAt ?? id?.startsAt ?? summary.firstR ?? at,
            endedAt: summary.lastR ?? at,
            messages: lines.length,
            epochs: 1,
            authenticated: true,
            status: summary.status,
            sessionInfo: summary.sessionInfo ?? { Path: info.path },
            path: info.path,
            bytes: gz.byteLength,
            loadedAt: at,
            replay: true
          };
          writeFileSync(join(partial, META_FILE), JSON.stringify(meta));
          // the slot holds one session: drop everything else, then move in
          // (a folder still open elsewhere is left for the next sweep)
          for (const name of readdirSyncSafe(dir)) {
            if (name === `${key}${PARTIAL_SUFFIX}`) continue;
            await rm(join(dir, name), { recursive: true, force: true }).catch(
              (err) => log(`replay: could not remove ${name} (${errCode(err)})`)
            );
          }
          if (existsSync(slotOf(key)))
            throw Object.assign(new Error('slot busy'), { code: 'EBUSY' });
          renameSync(partial, slotOf(key));
          return { ok: true, lines: lines.length, bytes: gz.byteLength };
        } catch (err) {
          log(`replay: saving ${key} failed (${errCode(err)})`);
          await rm(partial, { recursive: true, force: true }).catch(() => {});
          return { ok: false, error: 'disk' };
        }
      });
    },

    /** Empty the slot. */
    clear() {
      return enqueue(async () => {
        await rm(dir, { recursive: true, force: true }).catch(() => {});
      });
    },

    /** Leftover `.partial` folders from a crash (engine start). */
    sweep() {
      return enqueue(async () => {
        let names;
        try {
          names = await readdir(dir);
        } catch {
          return;
        }
        const keep = currentKey();
        for (const name of names) {
          if (name === keep) continue;
          await rm(join(dir, name), { recursive: true, force: true }).catch(
            () => {}
          );
        }
      });
    },

    /** Resolves when queued fs work is done. */
    idle() {
      return queue;
    },

    // --- attach.mjs RecorderLike ------------------------------------------

    /** a replay is never active */
    async activeLines() {
      return null;
    },
    linesNow() {
      return null;
    },
    /** @param {string} key */
    async *load(key) {
      if (!isReplayKey(key)) return;
      await queue; // a save may be moving the slot
      if (!readMeta(key)) return;
      yield* readLogLines(slotOf(key));
    },
    /** no live lines ever: attachments stay quiet after the replay */
    onLine() {
      return () => {};
    },
    /** @param {string} key */
    metaFor(key) {
      const meta = readMeta(key);
      return meta ? toRecordingMeta(meta, Number(meta.bytes) || 0) : null;
    },
    async newestKey() {
      await queue;
      return currentKey();
    }
  };
  return store;
}

/** @param {string} path @returns {string[]} */
function readdirSyncSafe(path) {
  try {
    return readdirSync(path);
  } catch {
    return [];
  }
}

/**
 * SessionInfo (merged), last SessionStatus.Status, first / last `r` of the
 * lines. Parses only the SessionInfo / SessionStatus lines.
 * @param {readonly string[]} lines
 */
function summarise(lines) {
  /** @type {any} */
  let sessionInfo = null;
  /** @type {string | null} */
  let status = null;
  /** @type {number | null} */
  let firstR = null;
  /** @type {number | null} */
  let lastR = null;
  for (const line of lines) {
    const m = /^\{"r":(-?\d+)/.exec(line);
    if (m) {
      const r = Number(m[1]);
      if (firstR === null) firstR = r;
      lastR = r;
    }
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
  return { sessionInfo, status, firstR, lastR };
}

/** @param {unknown} err */
function errCode(err) {
  return (
    (err && typeof err === 'object' && 'code' in err && err.code) || 'error'
  );
}
