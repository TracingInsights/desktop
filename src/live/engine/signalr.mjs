// Live timing — minimal SignalR Core (JSON hub protocol, WebSockets) client for
// F1's live-timing feed (docs/LIVE_TIMING_PLAN.md §1.1, §4.1 "signalr.mjs").
//
// Runs in the live engine's utilityProcess. No dependency: the runtime's global
// `fetch` and `WebSocket` (undici in Node / Electron; Bun's in tests) both send
// custom headers (`new WebSocket(url, { headers })`), verified 29 Nov 2026.
//
// Flow per connection: OPTIONS negotiate (load-balancer cookies; F1 answers 405
// but still sets AWSALB / AWSALBCORS) → POST negotiate?negotiateVersion=1 →
// WebSocket ?id=<connectionToken>[&authToken=<token>] → handshake → Subscribe.
// The Subscribe completion is the snapshot (a new epoch); `feed` invocations are
// patches. Reconnects forever with backoff until stop().
//
// Token rule (§6-4): the token goes ONLY to https://livetiming.formula1.com.
// Loopback (the mock server) is allowed without a token; any other host throws.
// The token never appears in a log line or a status object.

import { F1_LIVETIMING_HOST } from '../contract.mjs';

export const RECORD_SEPARATOR = '\x1e';

/** Default timings (ms). Tests override them through `timing`. */
export const DEFAULT_TIMING = Object.freeze({
  /** Delay before reconnect attempt n (0-based); the last value repeats. */
  backoffMs: Object.freeze([
    150, 500, 1000, 2000, 4000, 8000, 10000, 10000, 10000
  ]),
  /** We send a ping this often once the handshake is done. */
  pingIntervalMs: 15000,
  /** No frame from the server for this long → the connection is dead. */
  serverTimeoutMs: 30000,
  /** Each negotiate request is aborted after this long. */
  negotiateTimeoutMs: 15000,
  /** getToken() must settle within this (the engine answers null after 15 s itself). */
  tokenTimeoutMs: 20000,
  /** A connection that lasted less than this counts towards the drop streak. */
  shortConnectionMs: 20000,
  /** This many short connections in a row → 'keeps-dropping' + pause. */
  dropStreakLimit: 5,
  dropPauseMs: 60000
});

/** A frame without a separator this large is a protocol error (snapshots are a few MB at most). */
const MAX_BUFFER_CHARS = 64 * 1024 * 1024;
/**
 * Feeds held while the Subscribe completion is outstanding (it normally comes
 * within a second, with a handful of feeds before it); past this the attempt
 * fails and reconnects.
 */
export const MAX_HELD_FEEDS = 50_000;

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

/**
 * Validates the endpoint and decides whether the token may be sent there.
 * Throws for anything other than https://livetiming.formula1.com/… or loopback.
 * @param {string} url e.g. 'https://livetiming.formula1.com/signalrcore'
 * @returns {{ httpBase: string, wsBase: string, tokenAllowed: boolean }}
 */
export function resolveEndpoint(url) {
  let u;
  try {
    u = new URL(String(url));
  } catch {
    throw new Error('live timing: invalid URL');
  }
  if (u.username || u.password)
    throw new Error('live timing: credentials in URL not allowed');
  if (u.search || u.hash)
    throw new Error('live timing: URL must not carry a query or fragment');
  const path = u.pathname.replace(/\/+$/, '');
  if (u.hostname === F1_LIVETIMING_HOST) {
    if (u.protocol !== 'https:' || u.port !== '') {
      throw new Error(
        'live timing: F1 must be reached over https on the default port'
      );
    }
    return {
      httpBase: `https://${F1_LIVETIMING_HOST}${path}`,
      wsBase: `wss://${F1_LIVETIMING_HOST}${path}`,
      tokenAllowed: true
    };
  }
  if (
    LOOPBACK_HOSTS.has(u.hostname) &&
    (u.protocol === 'http:' || u.protocol === 'https:')
  ) {
    const origin = `${u.protocol}//${u.host}`;
    return {
      httpBase: `${origin}${path}`,
      wsBase: `${u.protocol === 'https:' ? 'wss:' : 'ws:'}//${u.host}${path}`,
      tokenAllowed: false
    };
  }
  throw new Error(`live timing: host not allowed: ${u.hostname}`);
}

/**
 * Removes secrets from a string before it is logged: `authToken=` query values,
 * `Bearer …` credentials, JWT-shaped strings and any extra literal secrets.
 * @param {unknown} text
 * @param {Array<string | null | undefined>} [secrets]
 */
export function redact(text, secrets = []) {
  let s = String(text);
  for (const secret of secrets) {
    if (secret && secret.length >= 8) s = s.split(secret).join('[redacted]');
  }
  return s
    .replace(/(authToken=)[^&\s"'#]+/gi, '$1[redacted]')
    .replace(/(Bearer\s+)[^\s"',;]+/gi, '$1[redacted]')
    .replace(/eyJ[\w-]{4,}\.[\w-]{4,}\.[\w-]*/g, '[redacted-jwt]');
}

/**
 * Splits a stream of text chunks into SignalR records (separator \x1e). Keeps a
 * trailing partial record until the next chunk completes it.
 */
export function createFrameParser() {
  let buffer = '';
  return {
    /**
     * @param {string} chunk
     * @returns {string[]} complete records (without the separator; empty ones dropped)
     */
    push(chunk) {
      buffer += chunk;
      const out = [];
      let start = 0;
      let i;
      while ((i = buffer.indexOf(RECORD_SEPARATOR, start)) !== -1) {
        if (i > start) out.push(buffer.slice(start, i));
        start = i + 1;
      }
      buffer = start === 0 ? buffer : buffer.slice(start);
      if (buffer.length > MAX_BUFFER_CHARS) {
        buffer = '';
        throw new Error('live timing: frame too large');
      }
      return out;
    },
    /** Characters held for an incomplete record. */
    get pending() {
      return buffer.length;
    },
    reset() {
      buffer = '';
    }
  };
}

/** Backoff delay for reconnect attempt `attempt` (0-based); the last value repeats. */
export function backoffDelay(attempt, backoffMs = DEFAULT_TIMING.backoffMs) {
  return backoffMs[Math.min(Math.max(0, attempt), backoffMs.length - 1)];
}

/** Collects Set-Cookie name=value pairs (attributes dropped). */
function createCookieJar() {
  /** @type {Map<string, string>} */
  const jar = new Map();
  return {
    /** @param {Response} res */
    take(res) {
      const h = res?.headers;
      if (!h) return;
      let list = [];
      if (typeof h.getSetCookie === 'function') list = h.getSetCookie();
      else if (typeof h.get === 'function' && h.get('set-cookie'))
        list = [h.get('set-cookie')];
      for (const raw of list) {
        const pair = String(raw).split(';')[0];
        const eq = pair.indexOf('=');
        if (eq <= 0) continue;
        jar.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
      }
    },
    header() {
      return [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
    },
    get size() {
      return jar.size;
    }
  };
}

function defaultUserAgent() {
  const chrome =
    (typeof process !== 'undefined' && process.versions?.chrome) || '142.0.0.0';
  const major = String(chrome).split('.')[0];
  return `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`;
}

class ConnectError extends Error {
  /** @param {string} message @param {{ auth?: boolean }} [opts] */
  constructor(message, opts = {}) {
    super(message);
    this.auth = Boolean(opts.auth);
  }
}

/**
 * @typedef {{ state: 'connecting' | 'live' | 'error', error?: 'connect-failed' | 'keeps-dropping' | 'auth-rejected',
 *             epoch?: number, attempt?: number, retryInMs?: number }} SignalrStatus
 *
 * @typedef {object} LiveConnectionOptions
 * @property {string} url                 https://livetiming.formula1.com/signalrcore or a loopback mock
 * @property {readonly string[]} topics   Subscribe argument
 * @property {() => Promise<string | null>} [getToken]  called before every (re)connect, only for the F1 host
 * @property {string} [userAgent]         Chrome-like UA (default built from process.versions.chrome)
 * @property {(snapshot: Record<string, unknown>, epoch: number) => void} [onSnapshot]
 *   Subscribe completion = full state per topic; epoch 0 first, +1 per later snapshot
 * @property {(topic: string, data: unknown, utc: string, epoch: number) => void} [onFeed]
 *   patches; feeds that arrive before the snapshot are held and delivered right after it
 * @property {(status: SignalrStatus) => void} [onStatus]
 * @property {(message: string, level?: 'info' | 'warn' | 'error') => void} [log]  messages are redacted
 * @property {any} [WebSocketImpl]        default globalThis.WebSocket
 * @property {typeof fetch} [fetchImpl]   default globalThis.fetch
 * @property {() => number} [now]         default Date.now (connection durations only)
 * @property {(fn: () => void, ms: number) => unknown} [setTimeoutImpl]
 * @property {(handle: unknown) => void} [clearTimeoutImpl]
 * @property {Partial<typeof DEFAULT_TIMING>} [timing]
 */

/**
 * Creates a self-reconnecting live-timing connection. Throws synchronously when
 * the URL is not allowed (§6-4).
 *
 * - `start()` begins the connect loop and resolves once the first attempt has
 *   settled (live, or failed with a retry scheduled). It never rejects for
 *   network errors: the loop retries until `stop()`.
 * - `stop(reason)` is idempotent; no callback fires after it resolves.
 * - `state`: 'idle' | 'connecting' | 'live' | 'waiting' | 'stopped'.
 *
 * @param {LiveConnectionOptions} options
 */
export function createLiveConnection(options) {
  const {
    url,
    topics,
    getToken = async () => null,
    userAgent = defaultUserAgent(),
    onSnapshot = () => {},
    onFeed = () => {},
    onStatus = () => {},
    log = () => {},
    WebSocketImpl = globalThis.WebSocket,
    fetchImpl = globalThis.fetch,
    now = Date.now,
    setTimeoutImpl = (fn, ms) => setTimeout(fn, ms),
    clearTimeoutImpl = (h) => clearTimeout(/** @type {any} */ (h))
  } = options;
  const timing = { ...DEFAULT_TIMING, ...(options.timing || {}) };
  const endpoint = resolveEndpoint(url);
  if (!Array.isArray(topics) || topics.length === 0)
    throw new Error('live timing: topics required');
  if (typeof WebSocketImpl !== 'function')
    throw new Error('live timing: no WebSocket implementation');
  if (typeof fetchImpl !== 'function')
    throw new Error('live timing: no fetch implementation');
  const topicList = [...topics];

  /** @type {'idle' | 'connecting' | 'live' | 'waiting' | 'stopped'} */
  let state = 'idle';
  let stopped = true;
  let generation = 0; // bumps per attempt and on stop; stale callbacks compare against it
  let attempt = 0; // backoff index; reset by a snapshot
  let epoch = -1; // last delivered snapshot epoch
  let dropStreak = 0;
  let authRetryUsed = false;
  /** @type {string | null} */
  let currentToken = null; // only for redaction
  /** @type {unknown} */
  let retryTimer = null;
  /** @type {null | { gen: number, ws: any, abort: AbortController, timers: Set<unknown>, closed: Promise<void>, resolveClosed: () => void }} */
  let conn = null;
  /** @type {null | (() => void)} */
  let firstSettled = null;

  const say = (message, level = 'info') => {
    try {
      log(redact(message, [currentToken]), level);
    } catch {
      /* a broken logger must not break the connection */
    }
  };
  const safe = (name, fn) => {
    try {
      fn();
    } catch (err) {
      say(`${name} handler threw: ${err?.message || err}`, 'error');
    }
  };
  const status = (s) => safe('onStatus', () => onStatus(s));
  const settleFirst = () => {
    const f = firstSettled;
    firstSettled = null;
    if (f) f();
  };

  function later(fn, ms, gen, timers) {
    const h = setTimeoutImpl(() => {
      timers?.delete(h);
      if (gen === generation && !stopped) fn();
    }, ms);
    timers?.add(h);
    return h;
  }

  function scheduleRetry(delay) {
    if (stopped) return;
    state = 'waiting';
    const gen = generation;
    if (retryTimer) clearTimeoutImpl(retryTimer);
    retryTimer = later(
      () => {
        retryTimer = null;
        void connectOnce();
      },
      delay,
      gen,
      null
    );
  }

  /**
   * Ends the current connection (once) and decides what happens next.
   * @param {{ opened: boolean, openedAt?: number, error?: ConnectError | Error | null, reason: string }} info
   */
  function endConnection(c, info) {
    if (!c || conn !== c) return; // already handled (error + close both fire)
    conn = null;
    for (const t of c.timers) clearTimeoutImpl(t);
    c.timers.clear();
    try {
      c.abort.abort();
    } catch {
      /* ignore */
    }
    if (c.ws) {
      try {
        if (c.ws.readyState === 0 || c.ws.readyState === 1)
          c.ws.close(1000, 'client');
      } catch {
        /* ignore */
      }
    }
    if (stopped) {
      c.resolveClosed();
      return;
    }
    generation++; // invalidate any late event of this attempt
    say(`connection ended: ${info.reason}`, info.error ? 'warn' : 'info');
    c.resolveClosed();
    settleFirst();

    const err = info.error;
    if (err && /** @type {ConnectError} */ (err).auth) {
      status({ state: 'error', error: 'auth-rejected', attempt });
      if (!authRetryUsed) {
        authRetryUsed = true;
        scheduleRetry(0);
        return;
      }
    }

    if (info.opened && typeof info.openedAt === 'number') {
      const lasted = now() - info.openedAt;
      if (lasted < timing.shortConnectionMs) dropStreak++;
      else dropStreak = 0;
      if (dropStreak >= timing.dropStreakLimit) {
        dropStreak = 0;
        attempt = 0;
        status({
          state: 'error',
          error: 'keeps-dropping',
          retryInMs: timing.dropPauseMs
        });
        scheduleRetry(timing.dropPauseMs);
        return;
      }
    }

    const delay = backoffDelay(attempt, timing.backoffMs);
    attempt++;
    if (!(err && /** @type {ConnectError} */ (err).auth)) {
      status({
        state: 'error',
        error: 'connect-failed',
        attempt,
        retryInMs: delay
      });
    }
    scheduleRetry(delay);
  }

  async function negotiate(c, token) {
    const jar = createCookieJar();
    const negotiateUrl = `${endpoint.httpBase}/negotiate?negotiateVersion=1`;
    const baseHeaders = { 'User-Agent': userAgent };
    const timer = later(
      () => c.abort.abort(),
      timing.negotiateTimeoutMs,
      c.gen,
      c.timers
    );
    try {
      // F1 answers OPTIONS with 405 but sets the AWSALB / AWSALBCORS cookies.
      try {
        const opt = await fetchImpl(negotiateUrl, {
          method: 'OPTIONS',
          headers: baseHeaders,
          redirect: 'error',
          signal: c.abort.signal
        });
        jar.take(opt);
        await opt.body?.cancel?.().catch?.(() => {});
      } catch (err) {
        if (c.abort.signal.aborted) throw err;
        say(
          `negotiate OPTIONS failed (ignored): ${err?.message || err}`,
          'warn'
        );
      }
      /** @type {Record<string, string>} */
      const headers = { ...baseHeaders };
      if (jar.size) headers.Cookie = jar.header();
      if (token) headers.Authorization = `Bearer ${token}`;
      // The token also rides in the negotiate query, as MultiViewer's hub URL
      // sends it on negotiate and the socket (F1 may bind the subscription to
      // the connection at negotiate). The OPTIONS probe above carries none.
      const postUrl = token
        ? `${negotiateUrl}&authToken=${encodeURIComponent(token)}`
        : negotiateUrl;
      const res = await fetchImpl(postUrl, {
        method: 'POST',
        headers,
        redirect: 'error',
        signal: c.abort.signal
      });
      jar.take(res);
      if (res.status === 401 || res.status === 403) {
        throw new ConnectError(`negotiate rejected (${res.status})`, {
          auth: true
        });
      }
      if (!res.ok) throw new ConnectError(`negotiate failed (${res.status})`);
      const body = await res.json();
      if (body && typeof body === 'object' && (body.url || body.accessToken)) {
        throw new ConnectError('negotiate redirect refused');
      }
      if (body?.error) throw new ConnectError(`negotiate error: ${body.error}`);
      const id = body?.connectionToken || body?.connectionId;
      if (typeof id !== 'string' || !id)
        throw new ConnectError('negotiate: no connection token');
      return { id, cookie: jar.header() };
    } finally {
      clearTimeoutImpl(timer);
      c.timers.delete(timer);
    }
  }

  async function connectOnce() {
    if (stopped) return;
    const gen = ++generation;
    let resolveClosed = () => {};
    const closed = new Promise((r) => (resolveClosed = r));
    const c = {
      gen,
      ws: null,
      abort: new AbortController(),
      timers: new Set(),
      closed,
      resolveClosed
    };
    conn = c;
    state = 'connecting';
    status({ state: 'connecting', attempt });

    let token = null;
    try {
      if (endpoint.tokenAllowed) {
        // A token request that never settles must not stall the loop.
        token =
          (await new Promise((resolve, reject) => {
            const h = later(
              () => reject(new ConnectError('token request timed out')),
              timing.tokenTimeoutMs,
              c.gen,
              c.timers
            );
            Promise.resolve()
              .then(() => getToken())
              .then(resolve, reject)
              .finally(() => {
                clearTimeoutImpl(h);
                c.timers.delete(h);
              });
          })) || null;
        currentToken = token;
      }
      if (conn !== c || stopped) return;
      const { id, cookie } = await negotiate(c, token);
      if (conn !== c || stopped) return;
      openSocket(c, id, cookie, token);
    } catch (err) {
      if (conn !== c || stopped) return;
      endConnection(c, {
        opened: false,
        error:
          err instanceof ConnectError
            ? err
            : new ConnectError(String(err?.message || err)),
        reason: err?.message || String(err)
      });
    }
  }

  function openSocket(c, id, cookie, token) {
    let wsUrl = `${endpoint.wsBase}?id=${encodeURIComponent(id)}`;
    if (token) wsUrl += `&authToken=${encodeURIComponent(token)}`;
    /** @type {Record<string, string>} */
    const headers = { 'User-Agent': userAgent };
    if (cookie) headers.Cookie = cookie;
    if (token) headers.Authorization = `Bearer ${token}`;

    const parser = createFrameParser();
    const decoder = new TextDecoder();
    let opened = false;
    let openedAt = 0;
    let handshakeDone = false;
    let snapshotDone = false;
    const invocationId = '1';
    /** @type {Array<[string, unknown, string]>} */
    const held = [];
    /** @type {unknown} */
    let watchdog = null;
    // Only the newest watchdog may fire: an injected setTimeoutImpl may come
    // without a matching clearTimeoutImpl, so clearing is best effort.
    let watchdogSeq = 0;

    const fail = (reason, error = null) =>
      endConnection(c, { opened, openedAt, error, reason });
    const send = (obj) => {
      try {
        c.ws.send(JSON.stringify(obj) + RECORD_SEPARATOR);
      } catch (err) {
        fail(
          `send failed: ${err?.message || err}`,
          new ConnectError('send failed')
        );
      }
    };
    const feedWatchdog = () => {
      if (watchdog) {
        clearTimeoutImpl(watchdog);
        c.timers.delete(watchdog);
      }
      const mine = ++watchdogSeq;
      watchdog = later(
        () => {
          if (mine === watchdogSeq)
            fail('server silent', new ConnectError('server timeout'));
        },
        timing.serverTimeoutMs,
        c.gen,
        c.timers
      );
    };
    const schedulePing = () => {
      later(
        () => {
          send({ type: 6 });
          if (conn === c) schedulePing();
        },
        timing.pingIntervalMs,
        c.gen,
        c.timers
      );
    };

    try {
      c.ws = new WebSocketImpl(wsUrl, { headers });
    } catch (err) {
      fail(
        `socket failed: ${err?.message || err}`,
        new ConnectError('socket failed')
      );
      return;
    }
    try {
      c.ws.binaryType = 'arraybuffer';
    } catch {
      /* ignore */
    }
    feedWatchdog(); // covers connect + handshake + Subscribe too
    const ws = c.ws;
    const live = () => conn === c && !stopped;

    ws.onopen = () => {
      if (!live()) return;
      opened = true;
      openedAt = now();
      say('socket open; handshake');
      try {
        ws.send(
          JSON.stringify({ protocol: 'json', version: 1 }) + RECORD_SEPARATOR
        );
      } catch (err) {
        fail(
          `handshake send failed: ${err?.message || err}`,
          new ConnectError('send failed')
        );
      }
    };

    ws.onmessage = (ev) => {
      if (!live()) return;
      let text;
      const data = ev?.data;
      if (typeof data === 'string') text = data;
      else if (data instanceof ArrayBuffer)
        text = decoder.decode(new Uint8Array(data), { stream: true });
      else if (ArrayBuffer.isView(data))
        text = decoder.decode(data, { stream: true });
      else {
        say('ignored a non-text frame', 'warn');
        return;
      }
      feedWatchdog();
      let records;
      try {
        records = parser.push(text);
      } catch (err) {
        fail(err?.message || 'parse error', new ConnectError('protocol error'));
        return;
      }
      for (const raw of records) {
        if (!live()) return;
        let msg;
        try {
          msg = JSON.parse(raw);
        } catch {
          say(`skipped an unparseable frame (${raw.length} chars)`, 'warn');
          continue;
        }
        if (!handshakeDone) {
          if (msg && msg.error) {
            fail(
              `handshake error: ${msg.error}`,
              new ConnectError('handshake error')
            );
            return;
          }
          handshakeDone = true;
          say('handshake ok; subscribing');
          send({
            type: 1,
            invocationId,
            target: 'Subscribe',
            arguments: [topicList]
          });
          schedulePing();
          continue;
        }
        handleMessage(msg);
      }
    };

    function handleMessage(msg) {
      switch (msg?.type) {
        case 1: {
          if (msg.target !== 'feed' && msg.target !== 'Feed') return;
          const args = Array.isArray(msg.arguments) ? msg.arguments : [];
          const topic = args[0];
          if (typeof topic !== 'string') return;
          const utc =
            typeof args[2] === 'string' ? args[2] : String(args[2] ?? '');
          if (!snapshotDone) {
            // R1 #7 / X3: a Subscribe that never completes must not grow
            // the held list without bound; reconnect instead.
            if (held.length >= MAX_HELD_FEEDS) {
              held.length = 0;
              fail(
                'too many feeds before the snapshot',
                new ConnectError('protocol error')
              );
              return;
            }
            held.push([topic, args[1], utc]);
            return;
          }
          safe('onFeed', () => onFeed(topic, args[1], utc, epoch));
          return;
        }
        case 3: {
          if (String(msg.invocationId) !== invocationId || snapshotDone) return;
          if (msg.error) {
            fail(
              `Subscribe failed: ${msg.error}`,
              new ConnectError('subscribe error')
            );
            return;
          }
          snapshotDone = true;
          epoch++;
          attempt = 0;
          authRetryUsed = false;
          state = 'live';
          const snapshot =
            msg.result && typeof msg.result === 'object' ? msg.result : {};
          say(
            `snapshot received (epoch ${epoch}, ${Object.keys(snapshot).length} topics)`
          );
          safe('onSnapshot', () => onSnapshot(snapshot, epoch));
          for (const [topic, d, utc] of held.splice(0)) {
            if (!live()) return;
            safe('onFeed', () => onFeed(topic, d, utc, epoch));
          }
          if (live()) status({ state: 'live', epoch });
          settleFirst();
          return;
        }
        case 6:
          return; // server keepalive; the watchdog was already fed
        case 7: {
          const allow = msg.allowReconnect !== false;
          fail(
            `server closed${msg.error ? `: ${msg.error}` : ''}${allow ? '' : ' (no reconnect advised)'}`,
            msg.error ? new ConnectError('server close') : null
          );
          return;
        }
        default:
          return; // 2 / 4 / 5 are not used by this hub
      }
    }

    ws.onerror = (ev) => {
      if (!live()) return;
      fail(
        `socket error: ${ev?.message || ev?.error?.message || 'error'}`,
        new ConnectError('socket error')
      );
    };
    ws.onclose = (ev) => {
      if (!live()) return;
      fail(
        `socket closed (${ev?.code ?? '?'})`,
        opened ? null : new ConnectError('socket closed')
      );
    };
  }

  return {
    get state() {
      return state;
    },
    /** @returns {Promise<void>} */
    start() {
      if (!stopped) return Promise.resolve();
      stopped = false;
      attempt = 0;
      dropStreak = 0;
      authRetryUsed = false;
      const p = new Promise((resolve) => (firstSettled = resolve));
      void connectOnce();
      return p;
    },
    /**
     * @param {string} [reason]
     * @returns {Promise<void>}
     */
    async stop(reason = 'stop') {
      if (stopped) return;
      stopped = true;
      state = 'stopped';
      generation++;
      if (retryTimer) {
        clearTimeoutImpl(retryTimer);
        retryTimer = null;
      }
      settleFirst();
      const c = conn;
      if (c) {
        say(`stopping: ${reason}`);
        endConnection(c, { opened: false, reason }); // aborts negotiate, closes the socket
        await c.closed; // resolved by endConnection; no callback fires after this
      }
      currentToken = null;
    }
  };
}
