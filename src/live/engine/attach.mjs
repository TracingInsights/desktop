/**
 * Live timing — attachments: replay a session log to the page, then follow it
 * live (docs/LIVE_TIMING_PLAN.md §4.1 "attach").
 *
 * Per attachment (`attachId`, chosen by main):
 *  1. replay every line that exists at attach time in batches of at most
 *     ATTACH_BATCH_MAX_BYTES / ATTACH_BATCH_MAX_LINES (a single line larger
 *     than the byte cap goes alone), yielding a macrotask between batches so
 *     live traffic and other attachments are not starved;
 *  2. the last replay batch carries `replayDone: true` (it may be empty);
 *  3. lines that arrive meanwhile are queued and sent after it, then new
 *     lines are coalesced for LIVE_COALESCE_MS per batch.
 * `seq` starts at 0 and increases by one per batch. No line is lost or sent
 * twice: the attachment follows the key from the start and every line comes
 * with its index in the log; queued lines the replay already sent
 * (index < lines replayed) are dropped.
 *
 * An attachment is bound to one session key. When the recorder switches to a
 * new session the page re-attaches (status carries the new key). A recording
 * that is not active replays from disk; lines added to it later (an LT-16
 * archive run, a resume) arrive as live batches.
 *
 * Resource caps (R1 #7, X3). The engine cannot see whether the page consumes
 * (batches are posted fire-and-forget through main), so what is bounded is
 * what the engine itself holds:
 *  - at most MAX_ATTACHMENTS at once: a new attach evicts the oldest one
 *    (an orphan left by a timed-out attach request must never lock the page
 *    out);
 *  - the lines queued per attachment (held back during a replay, or a burst
 *    such as a whole LT-16 archive run): over MAX_QUEUE_LINES /
 *    MAX_QUEUE_CHARS the attachment is dropped.
 * A dropped attachment gets one last, empty batch whose `seq` skips a number:
 * the page treats a `seq` gap as "re-attach from scratch" (client.ts), the
 * only signal LiveBatch carries today.
 */
import {
  ATTACH_BATCH_MAX_BYTES,
  ATTACH_BATCH_MAX_LINES,
  ENGINE_MSG,
  LIVE_COALESCE_MS
} from '../contract.mjs';

/**
 * Split lines into batches under both caps (each batch ≥ 1 line).
 * @param {readonly string[]} lines
 * @param {{ maxBytes?: number, maxLines?: number }} [limits]
 * @returns {string[][]}
 */
export function chunkLines(
  lines,
  { maxBytes = ATTACH_BATCH_MAX_BYTES, maxLines = ATTACH_BATCH_MAX_LINES } = {}
) {
  const out = [];
  /** @type {string[]} */
  let batch = [];
  let bytes = 0;
  for (const line of lines) {
    const size = Buffer.byteLength(line);
    if (
      batch.length > 0 &&
      (batch.length >= maxLines || bytes + size > maxBytes)
    ) {
      out.push(batch);
      batch = [];
      bytes = 0;
    }
    batch.push(line);
    bytes += size;
  }
  if (batch.length) out.push(batch);
  return out;
}

/** Attachments held at once; a new attach evicts the oldest. */
export const MAX_ATTACHMENTS = 4;
/**
 * Lines one attachment may hold queued. Sized well above a whole archive run
 * landing at once (8 h testing day: ~118 k lines, ~50 MB).
 */
export const MAX_QUEUE_LINES = 1_000_000;
/** Characters (≈ bytes: the log is ASCII-heavy JSON) one attachment may hold queued. */
export const MAX_QUEUE_CHARS = 256 * 1024 * 1024;

const macrotask = () =>
  new Promise((resolve) =>
    typeof setImmediate === 'function'
      ? setImmediate(resolve)
      : setTimeout(resolve, 0)
  );

/**
 * @typedef {import('../contract.mjs').LiveBatch} LiveBatch
 *
 * @typedef {object} RecorderLike
 * @property {(key: string) => Promise<string[] | null>} activeLines
 * @property {(key: string) => string[] | null} linesNow
 * @property {(key: string) => AsyncIterable<string>} load
 * @property {(fn: (key: string, line: string, index: number) => void) => () => void} onLine
 * @property {(key: string) => unknown} metaFor
 * @property {() => Promise<string | null>} newestKey
 */

/**
 * @param {object} options
 * @param {RecorderLike} options.recorder
 * @param {(msg: { type: string } & LiveBatch) => void} options.send  posts to main
 * @param {() => Promise<void>} [options.yieldTurn]   between replay batches
 * @param {typeof setTimeout} [options.setTimeout]
 * @param {typeof clearTimeout} [options.clearTimeout]
 * @param {number} [options.coalesceMs]
 * @param {number} [options.maxBytes]
 * @param {number} [options.maxLines]
 * @param {number} [options.maxAttachments]
 * @param {number} [options.maxQueueLines]
 * @param {number} [options.maxQueueChars]
 * @param {(msg: string) => void} [options.log]
 */
export function createAttachments({
  recorder,
  send,
  yieldTurn = macrotask,
  setTimeout: setTimeoutImpl = globalThis.setTimeout,
  clearTimeout: clearTimeoutImpl = globalThis.clearTimeout,
  coalesceMs = LIVE_COALESCE_MS,
  maxBytes = ATTACH_BATCH_MAX_BYTES,
  maxLines = ATTACH_BATCH_MAX_LINES,
  maxAttachments = MAX_ATTACHMENTS,
  maxQueueLines = MAX_QUEUE_LINES,
  maxQueueChars = MAX_QUEUE_CHARS,
  log = () => {}
}) {
  const limits = { maxBytes, maxLines };

  /**
   * @typedef {object} Attachment
   * @property {string} attachId
   * @property {string} sessionKey
   * @property {number} seq
   * @property {'replay' | 'live' | 'done'} phase
   * @property {Array<{ line: string, index: number }>} queue
   *   lines added to the log since the attach (held back during the replay)
   * @property {number} queueChars   total length of the queued lines
   * @property {number} replayed     lines sent by the replay (= log indices 0 … replayed−1)
   * @property {any} timer
   * @property {boolean} flushing    a live flush is running
   */
  /** @type {Map<string, Attachment>} */
  const attachments = new Map();

  // Every attachment follows its session key from the moment it exists; the
  // log index of each line tells, once the replay is done, which queued lines
  // the replay already covered (index < replayed) — exact for memory and
  // disk replays, and for archive runs appended to a closed recording.
  recorder.onLine((key, line, index) => {
    for (const a of attachments.values()) {
      if (a.sessionKey !== key || a.phase === 'done') continue;
      a.queue.push({ line, index: Number.isFinite(index) ? index : Infinity });
      a.queueChars += line.length;
      if (a.queue.length > maxQueueLines || a.queueChars > maxQueueChars) {
        drop(a, 'queue-overflow');
        continue;
      }
      if (a.phase === 'live') scheduleLive(a);
    }
  });

  /**
   * End an attachment the engine can no longer serve. Its last batch is
   * empty and skips one `seq`, so the page re-attaches (a gap = start over).
   * @param {Attachment} a @param {string} reason
   */
  function drop(a, reason) {
    if (a.phase === 'done') return;
    log(`attach: dropping ${a.attachId} (${reason})`);
    try {
      send({
        type: ENGINE_MSG.BATCH,
        attachId: a.attachId,
        seq: a.seq + 1,
        replay: false,
        lines: []
      });
    } catch (err) {
      log(`attach: send failed for ${a.attachId} (${errMessage(err)})`);
    }
    end(a);
  }

  /** @param {Attachment} a */
  function end(a) {
    a.phase = 'done';
    if (a.timer) clearTimeoutImpl(a.timer);
    a.timer = null;
    a.queue = [];
    a.queueChars = 0;
    attachments.delete(a.attachId);
  }

  /** @param {Attachment} a @param {string[]} lines @param {boolean} replay @param {boolean} [replayDone] */
  function emit(a, lines, replay, replayDone) {
    if (a.phase === 'done') return;
    /** @type {any} */
    const batch = {
      type: ENGINE_MSG.BATCH,
      attachId: a.attachId,
      seq: a.seq++,
      replay,
      lines
    };
    if (replayDone) batch.replayDone = true;
    try {
      send(batch);
    } catch (err) {
      log(`attach: send failed for ${a.attachId} (${errMessage(err)})`);
    }
  }

  /** @param {Attachment} a */
  function scheduleLive(a) {
    if (a.timer || a.phase !== 'live') return;
    a.timer = setTimeoutImpl(() => {
      a.timer = null;
      void flushLive(a);
    }, coalesceMs);
  }

  /**
   * Send the queued lines. Usually one batch, sent synchronously; a large
   * run (an LT-16 archive: tens of MB) yields a macrotask between batches
   * like the replay. `flushing` keeps one flush per attachment at a time
   * (strict seq order); lines queued meanwhile go out in the same loop.
   * @param {Attachment} a
   */
  async function flushLive(a) {
    if (a.phase !== 'live' || a.flushing || a.queue.length === 0) return;
    a.flushing = true;
    try {
      while (a.phase === 'live' && a.queue.length > 0) {
        const lines = [];
        for (const item of a.queue)
          if (item.index >= a.replayed) lines.push(item.line);
        a.queue = [];
        a.queueChars = 0;
        const chunks = chunkLines(lines, limits);
        for (let i = 0; i < chunks.length; i += 1) {
          if (i > 0) {
            await yieldTurn();
            if (a.phase !== 'live') return;
          }
          emit(a, chunks[i], false);
        }
      }
    } finally {
      a.flushing = false;
    }
  }

  /** @param {Attachment} a @param {AsyncIterable<string> | readonly string[]} source */
  async function replay(a, source) {
    /** @type {string[]} */
    let batch = [];
    let bytes = 0;
    try {
      if (Array.isArray(source)) {
        // in-memory: index loop over a fixed range (array may grow after)
        const n = source.length;
        for (let i = 0; i < n; i += 1) {
          const line = source[i];
          const size = Buffer.byteLength(line);
          if (
            batch.length &&
            (batch.length >= maxLines || bytes + size > maxBytes)
          ) {
            emit(a, batch, true);
            a.replayed += batch.length;
            batch = [];
            bytes = 0;
            await yieldTurn();
            if (a.phase === 'done') return;
          }
          batch.push(line);
          bytes += size;
        }
      } else {
        for await (const line of /** @type {AsyncIterable<string>} */ (
          source
        )) {
          if (a.phase === 'done') return;
          const size = Buffer.byteLength(line);
          if (
            batch.length &&
            (batch.length >= maxLines || bytes + size > maxBytes)
          ) {
            emit(a, batch, true);
            a.replayed += batch.length;
            batch = [];
            bytes = 0;
            await yieldTurn();
            if (a.phase === 'done') return;
          }
          batch.push(line);
          bytes += size;
        }
      }
    } catch (err) {
      // e.g. the recording was deleted / pruned mid-replay: end cleanly
      log(`attach: replay of ${a.sessionKey} stopped (${errMessage(err)})`);
    }
    if (a.phase === 'done') return;
    emit(a, batch, true, true);
    a.replayed += batch.length;
    a.phase = 'live';
    // lines that arrived during the replay, in order, right away
    void flushLive(a);
  }

  return {
    /**
     * Start an attachment. Resolves the REPLY payload; the first batch is
     * sent only after a macrotask, i.e. after the caller posted the reply.
     * @param {{ attachId: string, sessionKey?: string }} request
     * @returns {Promise<{ ok: true, attachId: string, sessionKey: string, meta: unknown } | { ok: false, error: string }>}
     */
    async attach({ attachId, sessionKey }) {
      if (typeof attachId !== 'string' || !attachId)
        return { ok: false, error: 'invalid-attach-id' };
      if (attachments.has(attachId))
        return { ok: false, error: 'duplicate-attach-id' };
      const key =
        typeof sessionKey === 'string' && sessionKey
          ? sessionKey
          : await recorder.newestKey();
      if (!key) return { ok: false, error: 'no-recording' };
      const meta = recorder.metaFor(key);
      if (!meta) return { ok: false, error: 'not-found' };

      /** @type {Attachment} */
      const a = {
        attachId,
        sessionKey: key,
        seq: 0,
        phase: 'replay',
        queue: [],
        queueChars: 0,
        replayed: 0,
        flushing: false,
        timer: null
      };
      if (attachments.has(attachId))
        return { ok: false, error: 'duplicate-attach-id' };
      // the oldest first (Map order); never more than maxAttachments
      for (const old of attachments.values()) {
        if (attachments.size < Math.max(1, maxAttachments)) break;
        drop(old, 'too-many-attachments');
      }
      attachments.set(attachId, a);

      await recorder.activeLines(key); // waits while a resumed session loads
      if (a.phase === 'done')
        return { ok: true, attachId, sessionKey: key, meta };
      const lines = recorder.linesNow(key);
      /** @type {readonly string[] | AsyncIterable<string>} */
      let source;
      if (lines) {
        // active session: replay indices 0 … n−1 from memory
        source = lines.slice(0, lines.length);
      } else {
        source = recorder.load(key);
      }
      void (async () => {
        await yieldTurn(); // the REPLY goes out first
        if (a.phase === 'done') return;
        await replay(a, source);
      })();
      return { ok: true, attachId, sessionKey: key, meta };
    },

    /** @param {string} attachId */
    detach(attachId) {
      const a = attachments.get(attachId);
      if (!a) return false;
      end(a);
      return true;
    },

    detachAll() {
      for (const id of [...attachments.keys()]) this.detach(id);
    },

    /** attachIds (tests / diagnostics) */
    ids() {
      return [...attachments.keys()];
    }
  };
}

/** @param {unknown} err */
function errMessage(err) {
  return err instanceof Error ? err.message : String(err);
}
