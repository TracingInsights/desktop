/**
 * Live timing — the engine process (Electron `utilityProcess`, plan §4.1).
 *
 * main ↔ engine protocol: ENGINE_MSG in ../contract.mjs. The first message on
 * `process.parentPort` is CONFIG; if it carries a MessagePort (`e.ports[0]`)
 * every further message both ways goes over that port, else over parentPort.
 *
 * The engine owns one F1 connection (./signalr.mjs, created on CONNECT and
 * stopped on DISCONNECT), one Recorder (./recorder.mjs) and the attachments
 * (./attach.mjs). It interprets no topic beyond SessionInfo / SessionStatus
 * (plan §6 rule 7) and never logs data or the token.
 *
 * Token: CONNECT may carry one (used for the first connect); before every
 * later (re)connect the engine posts NEED_TOKEN and waits for TOKEN (null on
 * timeout). The token stays in memory inside the connection's getToken call.
 */
import { join } from 'node:path';
import { ENGINE_MSG, REPLAY_TOPICS, sessionKeyFromPath } from '../contract.mjs';
import { createAttachments } from './attach.mjs';
import { isArchiveSessionPath } from './archive-index.mjs';
import {
  createRecorder,
  isClosedStatus,
  isValidSessionKey
} from './recorder.mjs';
import { createReplayStore } from './replay.mjs';

/** Error codes FETCH_ARCHIVE may reply with (contract ENGINE_MSG.FETCH_ARCHIVE). */
export const ARCHIVE_ERRORS = Object.freeze([
  'not-yet',
  'auth',
  'network',
  'unknown-session'
]);

/** Error codes LOAD_REPLAY may reply with (besides the archive's). */
export const REPLAY_ERRORS = Object.freeze([
  ...ARCHIVE_ERRORS,
  'invalid-session',
  'disk',
  'superseded',
  'cancelled'
]);

/** Time main gets to answer NEED_TOKEN. */
export const TOKEN_TIMEOUT_MS = 15_000;
/**
 * A session first seen through a SessionInfo feed (F1 switched sessions while
 * we were connected) has no snapshot: re-subscribe once after this delay to
 * log a full one.
 */
export const RESUBSCRIBE_DELAY_MS = 2_000;

/**
 * @typedef {object} Connection
 * @property {() => Promise<void>} start
 * @property {(reason?: string) => Promise<void>} stop
 *
 * @typedef {(options: {
 *   url: string, topics: readonly string[], userAgent?: string,
 *   getToken: () => Promise<string | null>,
 *   onSnapshot: (result: Record<string, unknown>, epoch: number) => void,
 *   onFeed: (topic: string, data: unknown, utc: string) => void,
 *   onStatus: (status: { state: string, error?: string }) => void,
 *   log: (msg: string) => void
 * }) => Connection} CreateConnection
 */

/**
 * @param {object} options
 * @param {(msg: Record<string, unknown>) => void} options.post   engine → main
 * @param {CreateConnection} options.createConnection
 * @param {(config: { rootDir: string, log: (msg: string) => void }) => ReturnType<typeof createRecorder>} [options.createRecorder]
 * @param {(msg: string) => void} [options.log]
 * @param {typeof setTimeout} [options.setTimeout]
 * @param {typeof clearTimeout} [options.clearTimeout]
 * @param {() => Promise<void>} [options.yieldTurn]   attach batches (tests)
 * @param {number} [options.tokenTimeoutMs]
 * @param {number} [options.resubscribeDelayMs]
 * @param {() => Promise<(opts: any) => Promise<any>>} [options.loadFetchArchive]
 *   LT-16 archive fetcher (./archive.mjs `fetchArchive`), loaded on first use
 *   (also the replay download, feature 4)
 * @param {(config: { rootDir: string, log: (msg: string) => void }) => ReturnType<typeof createReplayStore>} [options.createReplayStore]
 */
export function createEngine({
  post,
  createConnection,
  createRecorder: makeRecorder = (cfg) => createRecorder(cfg),
  createReplayStore: makeReplayStore = (cfg) => createReplayStore(cfg),
  log = () => {},
  setTimeout: setTimeoutImpl = globalThis.setTimeout,
  clearTimeout: clearTimeoutImpl = globalThis.clearTimeout,
  yieldTurn,
  tokenTimeoutMs = TOKEN_TIMEOUT_MS,
  resubscribeDelayMs = RESUBSCRIBE_DELAY_MS,
  loadFetchArchive = () =>
    import('./archive.mjs').then((mod) => mod.fetchArchive)
}) {
  /** @type {{ userDataDir: string, topics: readonly string[], url: string, userAgent?: string } | null} */
  let config = null;
  /** @type {ReturnType<typeof createRecorder> | null} */
  let recorder = null;
  /** @type {ReturnType<typeof createAttachments> | null} */
  let attachments = null;
  /** feature 4: the replay slot and its own attachments (never live lines) */
  /** @type {ReturnType<typeof createReplayStore> | null} */
  let replayStore = null;
  /** @type {ReturnType<typeof createAttachments> | null} */
  let replayAttachments = null;
  /** the running replay download, one at a time */
  /** @type {{ key: string, abort: AbortController, promise: Promise<Record<string, unknown>> } | null} */
  let replayRun = null;
  /** @type {Connection | null} */
  let conn = null;
  /** connection state from signalr: 'connecting' | 'live' | 'error' */
  let connState = 'idle';
  /** @type {string | undefined} */
  let connError;
  /** token from CONNECT, used once for the first connect */
  /** @type {string | null} */
  let connectToken = null;
  let authenticated = false;
  /** @type {Array<(token: string | null) => void>} */
  let tokenWaiters = [];
  /** last announced session (kept after close, for 'ended') */
  /** @type {{ sessionKey: string, name: string, startsAt?: number, joinedLateAt?: number } | null} */
  let lastSession = null;
  /** @type {string | null} */
  let lastSessionStatus = null;
  let lastStatusJson = '';
  /** @type {Set<string>} */
  const resubscribed = new Set();
  /** in-flight archive fetches per session key (one at a time) */
  /** @type {Map<string, Promise<Record<string, unknown>>>} */
  const archiveRuns = new Map();
  /** @type {any} */
  let resubscribeTimer = null;

  /** @param {Record<string, unknown>} msg */
  function send(msg) {
    try {
      post(msg);
    } catch (err) {
      log(`engine: post failed (${errMessage(err)})`);
    }
  }

  function sessionStatus() {
    /** @type {Record<string, unknown>} */
    const session = {};
    const active = recorder?.active() ?? null;
    if (!conn) {
      session.state =
        lastSession && isClosedStatus(lastSessionStatus) ? 'ended' : 'idle';
    } else if (connState === 'error') {
      session.state = 'error';
      if (connError) session.error = connError;
    } else if (connState === 'live' && active) {
      session.state = isClosedStatus(active.status) ? 'ended' : 'live';
    } else {
      // connecting, or connected while F1 still serves a finished session
      session.state = 'connecting';
    }
    const s = active ?? (conn ? null : lastSession);
    if (s) {
      session.sessionKey = s.sessionKey;
      session.name = s.name;
      if (s.startsAt !== undefined) session.startsAt = s.startsAt;
      if (s.joinedLateAt !== undefined) session.joinedLateAt = s.joinedLateAt;
    }
    return session;
  }

  function postStatus() {
    const session = sessionStatus();
    const json = JSON.stringify(session);
    if (json === lastStatusJson) return;
    lastStatusJson = json;
    send({ type: ENGINE_MSG.STATUS, session });
  }

  /** @returns {Promise<string | null>} */
  function requestToken() {
    return new Promise((resolve) => {
      let done = false;
      /** @param {string | null} token */
      const finish = (token) => {
        if (done) return;
        done = true;
        clearTimeoutImpl(timer);
        tokenWaiters = tokenWaiters.filter((w) => w !== finish);
        resolve(token);
      };
      const timer = setTimeoutImpl(() => {
        log('engine: no token answer from main; not connecting this attempt');
        finish(null);
      }, tokenTimeoutMs);
      tokenWaiters.push(finish);
      send({ type: ENGINE_MSG.NEED_TOKEN });
    });
  }

  function startConnection() {
    if (!config || !recorder) return;
    const rec = recorder;
    /** @type {Connection | null} */
    let self = null;
    const mine = () => self !== null && conn === self;
    const options = {
      url: config.url,
      topics: config.topics,
      userAgent: config.userAgent,
      log,
      getToken: async () => {
        /** @type {string | null} */
        let token;
        if (connectToken) {
          token = connectToken;
          connectToken = null;
        } else {
          token = await requestToken();
        }
        authenticated = typeof token === 'string' && token.length > 0;
        // I1: never an unauthenticated F1 connection as a fallback (LT-11,
        // desktop/AGENTS.md "signed out means no connection"). No token (main
        // said null, or did not answer in time) = this attempt fails and the
        // connection's backoff retries later, asking main again. getToken is
        // only called for the F1 host; a loopback mock server never asks.
        if (!authenticated)
          throw new Error('no F1 token; not connecting without one');
        return token;
      },
      /** @param {Record<string, unknown>} result */
      onSnapshot: (result) => {
        if (!mine()) return;
        rec.snapshot(result, { authenticated });
        postStatus();
      },
      /** @param {string} topic @param {unknown} data @param {string} utc */
      onFeed: (topic, data, utc) => {
        if (!mine()) return;
        rec.feed(topic, data, utc, { authenticated });
      },
      /** @param {{ state: string, error?: string }} status */
      onStatus: (status) => {
        if (!mine() || !status || typeof status.state !== 'string') return;
        connState = status.state;
        connError = status.error;
        postStatus();
      }
    };
    connState = 'connecting';
    connError = undefined;
    try {
      self = createConnection(options);
    } catch (err) {
      log(`engine: cannot create connection (${errMessage(err)})`);
      conn = /** @type {any} */ ({
        start: async () => {},
        stop: async () => {}
      });
      connState = 'error';
      connError = 'connect-failed';
      postStatus();
      return;
    }
    conn = self;
    postStatus();
    self.start().catch((err) => {
      if (!mine()) return;
      log(`engine: connection failed (${errMessage(err)})`);
      connState = 'error';
      connError = 'connect-failed';
      postStatus();
    });
  }

  /** Replace the connection (fresh Subscribe → fresh snapshot). */
  function resubscribe() {
    const old = conn;
    if (!old) return;
    conn = null;
    old.stop('resubscribe').catch((err) => {
      log(`engine: stop for resubscribe failed (${errMessage(err)})`);
    });
    startConnection();
  }

  /** @param {string | undefined} reason */
  async function disconnect(reason) {
    const old = conn;
    conn = null;
    connState = 'idle';
    connError = undefined;
    connectToken = null;
    if (resubscribeTimer) clearTimeoutImpl(resubscribeTimer);
    resubscribeTimer = null;
    for (const waiter of [...tokenWaiters]) waiter(null);
    // Flush + close the session synchronously first: main may kill us soon.
    const closing = recorder ? recorder.disconnect() : Promise.resolve();
    if (reason === 'quit') {
      recorder?.stop();
      replayRun?.abort.abort('cancelled');
    }
    postStatus();
    if (old) {
      try {
        await old.stop(reason);
      } catch (err) {
        log(`engine: stop failed (${errMessage(err)})`);
      }
    }
    await closing;
  }

  /** @param {any} msg */
  function configure(msg) {
    if (config) return; // CONFIG only once
    if (typeof msg.userDataDir !== 'string' || typeof msg.url !== 'string') {
      log('engine: invalid config');
      return;
    }
    config = {
      userDataDir: msg.userDataDir,
      topics: Array.isArray(msg.topics) ? msg.topics : [],
      url: msg.url,
      userAgent: typeof msg.userAgent === 'string' ? msg.userAgent : undefined
    };
    const rec = makeRecorder({
      rootDir: join(config.userDataDir, 'live'),
      log
    });
    recorder = rec;
    attachments = createAttachments({
      recorder: rec,
      send: (batch) => send(batch),
      log,
      ...(yieldTurn ? { yieldTurn } : {})
    });
    rec.onSession((session) => {
      if (session) {
        lastSession = session;
        lastSessionStatus = rec.active()?.status ?? null;
        if (
          session.via === 'feed' &&
          conn &&
          !resubscribed.has(session.sessionKey)
        ) {
          resubscribed.add(session.sessionKey);
          if (resubscribeTimer) clearTimeoutImpl(resubscribeTimer);
          resubscribeTimer = setTimeoutImpl(() => {
            resubscribeTimer = null;
            if (conn && rec.active()?.sessionKey === session.sessionKey) {
              log(
                `engine: re-subscribing for a snapshot of ${session.sessionKey}`
              );
              resubscribe();
            }
          }, resubscribeDelayMs);
        }
      }
      postStatus();
    });
    rec.onSessionStatus((sessionKey, status) => {
      if (lastSession?.sessionKey === sessionKey) lastSessionStatus = status;
      send({ type: ENGINE_MSG.SESSION_STATUS, sessionKey, status });
      postStatus();
    });
    rec.start().catch((err) => {
      log(`engine: recorder start failed (${errMessage(err)})`);
    });
    try {
      const store = makeReplayStore({
        rootDir: join(config.userDataDir, 'live'),
        log
      });
      replayStore = store;
      replayAttachments = createAttachments({
        recorder: store,
        send: (batch) => send(batch),
        log,
        ...(yieldTurn ? { yieldTurn } : {})
      });
      // the slot outlives the process: tell main what it holds
      store
        .sweep()
        .then(() => {
          const held = store.current();
          if (held && !replayRun)
            postReplayStatus({
              state: 'ready',
              sessionKey: held.sessionKey,
              name: held.meta.name,
              progress: 1,
              bytes: held.meta.bytes,
              lines: held.meta.messages
            });
        })
        .catch(() => {});
    } catch (err) {
      log(`engine: replay slot unavailable (${errMessage(err)})`);
    }
    postStatus();
  }

  // -------------------------------------------------------------------------
  // feature 4: replay any past session (docs/LIVE_TIMING_FEATURES_PLAN.md)
  // -------------------------------------------------------------------------

  /** @param {Record<string, unknown>} replay */
  function postReplayStatus(replay) {
    send({ type: ENGINE_MSG.REPLAY_STATUS, replay });
  }

  /**
   * Download one session's archive (REPLAY_TOPICS) into the replay slot.
   * The held key answers at once; the same key while running joins the run;
   * another key aborts the running one ('superseded'). The token goes only
   * to fetchArchive (livetiming.formula1.com).
   * @param {any} msg
   * @returns {Promise<Record<string, unknown>>}
   */
  function loadReplay(msg) {
    const sessionPath = msg.sessionPath;
    if (!isArchiveSessionPath(sessionPath))
      return Promise.resolve({ ok: false, error: 'invalid-session' });
    const key = sessionKeyFromPath(sessionPath);
    if (
      !replayStore ||
      !replayAttachments ||
      !/^[A-Za-z0-9_-]{1,160}$/.test(key)
    )
      return Promise.resolve({ ok: false, error: 'invalid-session' });
    const token = typeof msg.token === 'string' && msg.token ? msg.token : null;
    // The live feed is the source while a session runs here (LT-16 rule).
    if (recorder?.archiveInfo(key)?.active)
      return Promise.resolve({ ok: false, error: 'not-yet' });
    if (replayRun && replayRun.key === key) return replayRun.promise;
    const held = replayStore.current();
    // reuse the slot only when its archive was complete (Finalised / Ends)
    if (held && held.sessionKey === key && held.complete && !replayRun) {
      const ready = {
        state: 'ready',
        sessionKey: key,
        name: held.meta.name,
        progress: 1,
        bytes: held.meta.bytes,
        lines: held.meta.messages
      };
      postReplayStatus(ready);
      return Promise.resolve({
        ok: true,
        sessionKey: key,
        lines: held.meta.messages,
        bytes: held.meta.bytes
      });
    }
    if (!token) return Promise.resolve({ ok: false, error: 'auth' });
    if (replayRun) replayRun.abort.abort('superseded');
    const abort = new AbortController();
    const name =
      typeof msg.name === 'string' ? msg.name.slice(0, 200) : undefined;
    const run = {
      key,
      abort,
      promise: /** @type {Promise<Record<string, unknown>>} */ (
        Promise.resolve()
      )
    };
    run.promise = replayDownload(run, sessionPath, token, name).finally(() => {
      if (replayRun === run) replayRun = null;
    });
    replayRun = run;
    return run.promise;
  }

  /**
   * @param {{ key: string, abort: AbortController }} run
   * @param {string} sessionPath @param {string} token @param {string | undefined} name
   */
  async function replayDownload(run, sessionPath, token, name) {
    const { key, abort } = run;
    const store = /** @type {ReturnType<typeof createReplayStore>} */ (
      replayStore
    );
    const base = { sessionKey: key, ...(name ? { name } : {}) };
    let lastPct = -1;
    postReplayStatus({ state: 'downloading', ...base, progress: 0, bytes: 0 });
    /** @param {string} error */
    const failed = (error) => {
      if (replayRun === run || error !== 'superseded')
        postReplayStatus({ state: 'error', ...base, progress: 0, error });
      return { ok: false, error };
    };
    // the abort reason is the error code (superseded, cancelled, or main's
    // CANCEL_REPLAY reason: signed-out, kill-switch, timeout)
    const aborted = () => {
      const reason = abort.signal.reason;
      return typeof reason === 'string' && /^[a-z0-9-]{1,64}$/.test(reason)
        ? reason
        : 'cancelled';
    };
    let result;
    try {
      const fetchArchive = await loadFetchArchive();
      result = await fetchArchive({
        sessionPath,
        token,
        topics: REPLAY_TOPICS,
        userAgent: config?.userAgent,
        log,
        signal: abort.signal,
        epoch: 0,
        onProgress: (
          /** @type {{ files: number, totalFiles: number, bytes: number }} */ p
        ) => {
          if (abort.signal.aborted) return;
          const total = Math.max(1, p.totalFiles);
          // files done, never 1 before the lines are stored
          const progress = Math.min(0.99, p.files / total);
          const pct = Math.floor(progress * 100);
          if (pct === lastPct) return;
          lastPct = pct;
          postReplayStatus({
            state: 'downloading',
            ...base,
            progress: pct / 100,
            bytes: p.bytes
          });
        }
      });
    } catch (err) {
      log(`engine: replay download failed (${errMessage(err)})`);
      return failed(abort.signal.aborted ? aborted() : 'network');
    }
    if (abort.signal.aborted) return failed(aborted());
    if (!result?.ok || !Array.isArray(result.lines)) {
      return failed(
        ARCHIVE_ERRORS.includes(result?.error) ? result.error : 'network'
      );
    }
    // attachments on the old slot end before its files go (Windows locks open files)
    replayAttachments?.detachAll();
    const saved = await store.save(key, result.lines, {
      path: sessionPath,
      ...(name ? { name } : {})
    });
    if (abort.signal.aborted) return failed(aborted());
    if (!saved.ok) return failed('disk');
    const meta = store.metaFor(key);
    postReplayStatus({
      state: 'ready',
      sessionKey: key,
      name: name || meta?.name || key,
      progress: 1,
      bytes: saved.bytes,
      lines: saved.lines
    });
    log(`engine: replay ${key}: ${saved.lines} lines, ${saved.bytes} bytes`);
    return {
      ok: true,
      sessionKey: key,
      lines: saved.lines,
      bytes: saved.bytes
    };
  }

  /**
   * LT-16: fetch F1's post-session archive for a recording once, append it
   * (marker + `a:1` lines) and let the attachments of that key receive it.
   * The token goes only to fetchArchive (livetiming.formula1.com, D6).
   * @param {any} msg
   * @returns {Promise<Record<string, unknown>>}
   */
  function archive(msg) {
    const key = msg.sessionKey;
    if (!isValidSessionKey(key))
      return Promise.resolve({ ok: false, error: 'unknown-session' });
    const token = typeof msg.token === 'string' && msg.token ? msg.token : null;
    if (!token) return Promise.resolve({ ok: false, error: 'auth' });
    const running = archiveRuns.get(key);
    if (running) return running;
    const run = archiveRun(key, token, msg.sessionPath).finally(() =>
      archiveRuns.delete(key)
    );
    archiveRuns.set(key, run);
    return run;
  }

  /** @param {string} key @param {string} token @param {unknown} pathHint */
  async function archiveRun(key, token, pathHint) {
    const rec = /** @type {ReturnType<typeof createRecorder>} */ (recorder);
    const info = rec.archiveInfo(key);
    // The live feed is the source while the session runs (LT-16).
    if (info?.active) return { ok: false, error: 'not-yet' };
    if (info?.archived) return { ok: true, lines: info.archiveLines };
    let sessionPath = info?.sessionPath ?? null;
    // optional hint for a session never recorded here; must map to the key
    if (
      !sessionPath &&
      typeof pathHint === 'string' &&
      sessionKeyFromPath(pathHint) === key
    ) {
      sessionPath = pathHint;
    }
    if (!sessionPath) return { ok: false, error: 'unknown-session' };
    let result;
    try {
      const fetchArchive = await loadFetchArchive();
      result = await fetchArchive({
        sessionPath,
        token,
        userAgent: config?.userAgent,
        log,
        epoch: info?.epoch ?? 0
      });
    } catch (err) {
      log(`engine: archive fetch failed (${errMessage(err)})`);
      return { ok: false, error: 'network' };
    }
    if (!result?.ok || !Array.isArray(result.lines)) {
      const error = ARCHIVE_ERRORS.includes(result?.error)
        ? result.error
        : 'network';
      return { ok: false, error };
    }
    const appended = await rec.appendArchive(key, result.lines);
    if (!appended.ok) {
      // a session that became active meanwhile → later; a disk failure is
      // reported as 'network' (the contract's codes), the page retries
      return {
        ok: false,
        error: appended.error === 'not-yet' ? 'not-yet' : 'network'
      };
    }
    log(`engine: archive for ${key}: ${appended.lines} lines`);
    return { ok: true, lines: appended.lines };
  }

  /** @param {unknown} id @param {Record<string, unknown>} payload */
  function reply(id, payload) {
    send({ type: ENGINE_MSG.REPLY, id, ...payload });
  }

  return {
    /**
     * Handle one message from main. Resolves when its work is done (tests).
     * @param {any} msg
     */
    async handle(msg) {
      if (!msg || typeof msg !== 'object' || typeof msg.type !== 'string')
        return;
      const { type } = msg;
      if (type === ENGINE_MSG.CONFIG) return configure(msg);
      if (type === ENGINE_MSG.TOKEN) {
        const token =
          typeof msg.token === 'string' && msg.token ? msg.token : null;
        for (const waiter of [...tokenWaiters]) waiter(token);
        return;
      }
      if (!config || !recorder || !attachments) {
        if (msg.id !== undefined)
          reply(msg.id, { ok: false, error: 'not-configured' });
        return;
      }
      try {
        switch (type) {
          case ENGINE_MSG.CONNECT: {
            if (conn) return; // already connected / connecting
            connectToken =
              typeof msg.token === 'string' && msg.token ? msg.token : null;
            startConnection();
            return;
          }
          case ENGINE_MSG.DISCONNECT:
            return await disconnect(
              typeof msg.reason === 'string' ? msg.reason : undefined
            );
          case ENGINE_MSG.ATTACH: {
            if (msg.replay === true) {
              // feature 4: the replay slot (never the recordings)
              const result = replayAttachments
                ? await replayAttachments.attach({
                    attachId: msg.attachId,
                    sessionKey:
                      typeof msg.sessionKey === 'string'
                        ? msg.sessionKey
                        : undefined
                  })
                : { ok: false, error: 'no-recording' };
              reply(msg.id, result);
              return;
            }
            const result = await attachments.attach({
              attachId: msg.attachId,
              sessionKey:
                typeof msg.sessionKey === 'string' ? msg.sessionKey : undefined
            });
            reply(msg.id, result);
            return;
          }
          case ENGINE_MSG.DETACH: {
            const ok =
              attachments.detach(msg.attachId) ||
              Boolean(replayAttachments?.detach(msg.attachId));
            if (msg.id !== undefined)
              reply(
                msg.id,
                ok ? { ok: true } : { ok: false, error: 'not-found' }
              );
            return;
          }
          case ENGINE_MSG.RECORDINGS: {
            const recordings = await recorder.recordings();
            reply(msg.id, { ok: true, recordings });
            return;
          }
          case ENGINE_MSG.FETCH_ARCHIVE: {
            reply(msg.id, await archive(msg));
            return;
          }
          case ENGINE_MSG.LOAD_REPLAY: {
            reply(msg.id, await loadReplay(msg));
            return;
          }
          case ENGINE_MSG.CANCEL_REPLAY: {
            replayRun?.abort.abort(
              typeof msg.reason === 'string' &&
                /^[a-z0-9-]{1,64}$/.test(msg.reason)
                ? msg.reason
                : 'cancelled'
            );
            if (msg.id !== undefined) reply(msg.id, { ok: true });
            return;
          }
          case ENGINE_MSG.DELETE_RECORDING: {
            const result = await recorder.delete(msg.sessionKey);
            reply(msg.id, result);
            return;
          }
          default:
            if (msg.id !== undefined)
              reply(msg.id, { ok: false, error: 'unknown-message' });
        }
      } catch (err) {
        log(`engine: ${type} failed (${errMessage(err)})`);
        if (msg.id !== undefined)
          reply(msg.id, { ok: false, error: 'internal' });
      }
    },

    /** tests / diagnostics */
    get recorder() {
      return recorder;
    },
    get attachments() {
      return attachments;
    },
    get replayStore() {
      return replayStore;
    },
    get replayAttachments() {
      return replayAttachments;
    }
  };
}

/**
 * Strips anything token-like from an engine log line (R1 finding 9): the
 * `authToken=` query parameter, `Bearer` values and JWT shapes. Applied to
 * every line the bootstrap prints, so an exception message that echoes a
 * request URL (undici's WebSocket / fetch) never shows the token. Same
 * patterns as `redact()` in ./signalr.mjs (kept local: that module loads
 * lazily).
 * @param {unknown} text
 */
export function redactLogText(text) {
  return String(text)
    .replace(/(authToken=)[^&\s"'#]+/gi, '$1[redacted]')
    .replace(/(Bearer\s+)[^\s"',;]+/gi, '$1[redacted]')
    .replace(/eyJ[\w-]{4,}\.[\w-]{4,}\.[\w-]*/g, '[redacted-jwt]');
}

/** @param {unknown} err */
function errMessage(err) {
  return err instanceof Error ? err.message : String(err);
}

// ---------------------------------------------------------------------------
// utilityProcess bootstrap (only when spawned by Electron)
// ---------------------------------------------------------------------------

function bootstrap() {
  const parentPort = /** @type {any} */ (process).parentPort;
  const log = (/** @type {string} */ msg) =>
    console.log(`[live-engine] ${redactLogText(msg)}`);
  /** @type {any} */
  let port = null;
  /** @param {Record<string, unknown>} msg */
  const post = (msg) => (port ?? parentPort).postMessage(msg);
  /** @type {any[]} */
  const pending = [];
  /** @type {(msg: any) => void} */
  let dispatch = (msg) => pending.push(msg);

  /** @param {any} event */
  const onMessage = (event) => dispatch(event?.data);

  parentPort.on('message', (/** @type {any} */ event) => {
    if (!port && event?.ports?.[0]) {
      port = event.ports[0];
      port.on('message', onMessage);
      port.on('close', () => {
        // main is gone: flush and leave
        Promise.resolve(
          dispatch({ type: ENGINE_MSG.DISCONNECT, reason: 'quit' })
        ).finally(() => process.exit(0));
      });
      port.start();
    }
    onMessage(event);
  });

  process.on('unhandledRejection', (reason) => {
    log(`unhandled rejection (${errMessage(reason)})`);
  });
  process.on('uncaughtException', (err) => {
    // keep recording; main restarts us only a few times
    log(`uncaught exception (${errMessage(err)})`);
  });

  /** @type {CreateConnection} */
  let createConnection = () => {
    throw new Error('signalr client unavailable');
  };
  import('./signalr.mjs')
    .then((mod) => {
      createConnection = mod.createLiveConnection;
    })
    .catch((err) => log(`cannot load signalr client (${errMessage(err)})`))
    .finally(() => {
      const engine = createEngine({
        post,
        createConnection: (options) => createConnection(options),
        log
      });
      dispatch = (msg) => engine.handle(msg);
      for (const msg of pending.splice(0)) void engine.handle(msg);
    });
}

if (/** @type {any} */ (process).parentPort) bootstrap();
