/**
 * Live timing — the main-process service (docs/LIVE_TIMING_PLAN.md §3, §4).
 *
 * Owns the user switch (settings.mjs), the F1 account (token-store.mjs,
 * f1-auth.mjs, jwt.mjs, signin-notify.mjs), the session windows
 * (scheduler.mjs, kill-switch.mjs) and the live engine — a utilityProcess
 * (engine/index.mjs) that holds the socket to F1 and the session logs. Main
 * and engine talk over a MessageChannelMain port (ENGINE_MSG in
 * contract.mjs). The page reaches this service only through ipc.mjs.
 *
 * Decisions (plan §4, §6):
 * - Switch off (default) → the app never contacts F1: no scheduler, no
 *   CONNECT. The engine runs while the switch is on; with it off it starts
 *   only on demand to list, delete or replay recordings (no F1 contact) and
 *   stops again when idle.
 * - LT-11: an F1 account is required — signed out means no connection at
 *   all (account `signed-out`, session `idle`). An expired token is renewed
 *   silently first; on failure the account shows `needs-sign-in` and one OS
 *   notification goes out per session window.
 * - The token leaves the main process only to the engine (CONNECT / TOKEN);
 *   it is never part of a status, a reply or a log line.
 * - Engine restarts (F3): every engine process that ends (a crash, or a
 *   stop while the switch goes off) takes its page attachments with it. The
 *   status and every attach reply carry `engineGeneration`, bumped each time
 *   an engine ends; a page whose attachment was made under an older
 *   generation re-attaches and gets the whole session log again (it is on
 *   disk), so nothing is missed and the page resets before the replay.
 * - Team radio (LT-20): `radioClip` fetches a clip here with the token
 *   (radio.mjs) and returns only `{ mime, bytes }`; switch off = no fetch.
 * - Dev: TIF1AI_LIVETIMING_URL may point at a loopback mock server (§7.3).
 *   Then the account gate and the schedule are skipped: switching on
 *   connects at once (the engine never sends a token to loopback). Any
 *   other host in the variable is ignored.
 * - Daily HTTP refresh: 30 s after start and every 6 h, when signed in with
 *   the switch on and the kill switch off, `auth.refreshOverHttp()` renews a
 *   token whose iat is over 24 h old over HTTP (session-refresh.mjs; never
 *   a window). A failure is logged ("[live/f1-auth] daily token refresh:
 *   failed (<code>)") and leaves the account state alone.
 * - Dev: TIF1AI_LIVE_RENEW_NOW=1 runs one silent renewal 10 s after start
 *   (signed in, switch on, kill switch off) and logs
 *   "[live/f1-auth] silent renewal: ok|failed" — never the token. A failure
 *   here leaves the account state alone (no needs-sign-in, no notification).
 *
 * The sibling modules are loaded with a dynamic import in `start()` (or
 * injected by tests): a broken live module must never stop the app opening.
 */
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ENGINE_MSG,
  F1_LIVETIMING_HOST,
  F1_LIVETIMING_URL,
  LIVE_PROTOCOL,
  LIVE_TOPICS,
  sessionKeyFromPath
} from './contract.mjs';
import { createLiveSettings } from './settings.mjs';
// NTF (feature 13): session-start notifications. Import-free module, already
// loaded through settings.mjs.
import {
  NOTIFIED_FILE,
  createDesktopSessionShow,
  createFileNotifiedMemory,
  createSessionNotifyScheduler
} from './session-notify.mjs';
import {
  parseSchedule,
  SCHEDULE_CACHE_FILE,
  upcomingLiveSessions
} from '../pets/schedule.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));

/**
 * The utilityProcess entry (D2). Packaged builds unpack the engine and
 * contract.mjs (electron-builder.yml `asarUnpack`) and fork that copy, so the
 * child never relies on asar support for an ESM entry; dev runs and builds
 * without the unpacked copy fork the file in place.
 * @param {string} [path]
 * @param {(path: string) => boolean} [exists]
 */
export function engineEntry(
  path = join(__dirname, 'engine', 'index.mjs'),
  exists = existsSync
) {
  const unpacked = path.replace(
    /([\\/])app\.asar([\\/])/,
    '$1app.asar.unpacked$2'
  );
  return unpacked !== path && exists(unpacked) ? unpacked : path;
}
export const ENGINE_ENTRY = engineEntry();
export const ENGINE_SERVICE_NAME = 'tif1ai-live';

/** Engine crash restarts: at most this many … */
export const ENGINE_RESTART_MAX = 3;
/** … within this window, then the session shows an error. */
export const ENGINE_RESTART_WINDOW_MS = 10 * 60 * 1000;
const ENGINE_RESTART_DELAY_MS = 1000;
/** After a failed renewal, an expired token is not retried sooner than this. */
export const RENEW_RETRY_MS = 10 * 60 * 1000;
/** Answer NEED_TOKEN within this (the engine gives up after 15 s, D2). */
export const TOKEN_ANSWER_BUDGET_MS = 10_000;
/** Engine request (attach, recordings, delete) without a reply. */
export const ENGINE_REQUEST_TIMEOUT_MS = 30_000;
/** DISCONNECT has no ack: time for the recorder to flush before kill(). */
export const ENGINE_STOP_GRACE_MS = 1500;
/** Engine started on demand while the switch is off: stop after this idle time. */
export const ENGINE_IDLE_STOP_MS = 30_000;
/** Re-plan once the pets' first schedule fetch has had time to land. */
export const SCHEDULE_SETTLE_MS = 15_000;
/** TIF1AI_LIVE_RENEW_NOW=1: the one test renewal runs this long after start. */
export const DEV_RENEW_NOW_DELAY_MS = 10_000;
/** Daily HTTP token refresh: first check this long after start … */
export const DAILY_REFRESH_FIRST_DELAY_MS = 30_000;
/** … then every this (it refreshes only once the token's iat is ≥ 24 h old). */
export const DAILY_REFRESH_INTERVAL_MS = 6 * 60 * 60 * 1000;
/** Dev loopback mode: the forced window lasts this long. */
const DEV_WINDOW_MS = 4 * 60 * 60 * 1000;
/** Renew before a window when the token expires before its end + this (§4.2). */
export const RENEW_AFTER_END_MS = 60 * 60 * 1000;
/** …falling back to start + this when the scheduler gives no window end. */
export const RENEW_IF_EXPIRES_WITHIN_MS = 5 * 60 * 60 * 1000;
/** F1's archive: 17 topic files, 3 at a time, 30 s timeout each (D6). */
export const ARCHIVE_REQUEST_TIMEOUT_MS = 5 * 60 * 1000;

const SESSION_STATES = new Set([
  'idle',
  'scheduled',
  'connecting',
  'live',
  'ended',
  'error'
]);

/** Schedule kinds → the label in `session.name` ("Abu Dhabi Grand Prix · Race"). */
export const LIVE_SESSION_LABELS = Object.freeze({
  'practice-1': 'Practice 1',
  'practice-2': 'Practice 2',
  'practice-3': 'Practice 3',
  practice: 'Practice',
  qualifying: 'Qualifying',
  'sprint-qualifying': 'Sprint Qualifying',
  sprint: 'Sprint',
  race: 'Race'
});

// ---------------------------------------------------------------------------
// Pure helpers (tested)
// ---------------------------------------------------------------------------

/** @param {string} url */
export function isLoopbackUrl(url) {
  try {
    const { protocol, hostname } = new URL(url);
    if (!['http:', 'https:', 'ws:', 'wss:'].includes(protocol)) return false;
    return ['127.0.0.1', 'localhost', '[::1]', '::1'].includes(hostname);
  } catch {
    return false;
  }
}

/**
 * The live-timing URL: F1's, or a loopback override for the mock server.
 * @param {string | undefined} override TIF1AI_LIVETIMING_URL
 * @returns {{ url: string, dev: boolean, ignored: boolean }}
 */
export function resolveLiveTimingUrl(override) {
  if (!override) return { url: F1_LIVETIMING_URL, dev: false, ignored: false };
  if (isLoopbackUrl(override))
    return { url: override, dev: true, ignored: false };
  try {
    if (new URL(override).hostname === F1_LIVETIMING_HOST) {
      return { url: override, dev: false, ignored: false };
    }
  } catch {
    // fall through
  }
  return { url: F1_LIVETIMING_URL, dev: false, ignored: true };
}

/** JWT `exp` (s) or epoch ms → epoch ms; null when missing. */
export function expiryMs(exp) {
  if (!Number.isFinite(exp) || exp <= 0) return null;
  return exp < 1e12 ? exp * 1000 : exp;
}

/**
 * A scheduler / schedule entry → `{ key, name, startsAt }` for the status.
 * Accepts a FeedSession (pets/schedule.mjs) or `{ session }` around one.
 * @param {any} entry
 */
export function describeSession(entry) {
  const session = entry?.session ?? entry;
  if (!session || typeof session !== 'object') return null;
  const out = {};
  if (typeof session.key === 'string') out.key = session.key;
  const label = LIVE_SESSION_LABELS[session.kind] ?? null;
  if (typeof session.name === 'string' && session.name) {
    out.name = session.name.slice(0, 200);
  } else if (typeof session.gp === 'string' && session.gp) {
    out.name = label ? `${session.gp} · ${label}` : session.gp;
  }
  const startsAt =
    typeof session.startsAt === 'string'
      ? Date.parse(session.startsAt)
      : session.startsAt;
  if (Number.isFinite(startsAt)) out.startsAt = startsAt;
  return out;
}

/**
 * Keep only LiveStatus['session'] fields from an engine STATUS.
 * @param {any} raw
 */
export function sanitizeEngineSession(raw) {
  if (!raw || typeof raw !== 'object' || !SESSION_STATES.has(raw.state)) {
    return null;
  }
  const out = { state: raw.state };
  if (
    typeof raw.sessionKey === 'string' &&
    /^[A-Za-z0-9_-]{1,160}$/.test(raw.sessionKey)
  ) {
    out.sessionKey = raw.sessionKey;
  }
  if (typeof raw.name === 'string' && raw.name)
    out.name = raw.name.slice(0, 200);
  if (Number.isFinite(raw.startsAt)) out.startsAt = raw.startsAt;
  if (Number.isFinite(raw.joinedLateAt)) out.joinedLateAt = raw.joinedLateAt;
  if (typeof raw.error === 'string' && /^[a-z0-9-]{1,64}$/.test(raw.error)) {
    out.error = raw.error;
  }
  return out;
}

// --- RPE (feature 4): replay any past session -------------------------------

/** listArchive answers are reused this long (F1's season index changes after each session). */
export const ARCHIVE_INDEX_CACHE_MS = 10 * 60 * 1000;
/**
 * V4 m-C: `listArchive(year, { refresh: true })` (the replay panel's refresh
 * button) skips the cache, except for an answer younger than this, so
 * repeated clicks never hammer F1.
 */
export const ARCHIVE_INDEX_REFRESH_MIN_MS = 30 * 1000;
/** A whole race with CarData.z / Position.z on a slow link. */
export const REPLAY_REQUEST_TIMEOUT_MS = 15 * 60 * 1000;
const REPLAY_STATES = new Set(['downloading', 'ready', 'error']);

/**
 * Keep only LiveStatus['replay'] fields (contract.mjs ReplayStatus) from an
 * engine REPLAY_STATUS; null when it is not one.
 * @param {any} raw
 */
export function sanitizeReplayStatus(raw) {
  if (
    !raw ||
    typeof raw !== 'object' ||
    !REPLAY_STATES.has(raw.state) ||
    typeof raw.sessionKey !== 'string' ||
    !/^[A-Za-z0-9_-]{1,160}$/.test(raw.sessionKey)
  ) {
    return null;
  }
  const progress = Number(raw.progress);
  /** @type {Record<string, unknown>} */
  const out = {
    state: raw.state,
    sessionKey: raw.sessionKey,
    progress: Number.isFinite(progress) ? Math.min(1, Math.max(0, progress)) : 0
  };
  if (typeof raw.name === 'string' && raw.name)
    out.name = raw.name.slice(0, 200);
  if (Number.isSafeInteger(raw.bytes) && raw.bytes >= 0) out.bytes = raw.bytes;
  if (Number.isSafeInteger(raw.lines) && raw.lines >= 0) out.lines = raw.lines;
  if (
    raw.state === 'error' &&
    typeof raw.error === 'string' &&
    /^[a-z0-9-]{1,64}$/.test(raw.error)
  ) {
    out.error = raw.error;
  }
  return out;
}

// --- end RPE ------------------------------------------------------------------

/**
 * Assemble the LiveStatus (contract.mjs) from the service's parts.
 * @param {{
 *   enabled: boolean,
 *   account: { state: string, tier?: string, expiresAt?: number, unencrypted?: boolean },
 *   killSwitch: boolean,
 *   window: { session: any } | null,     the session window we are in (connect)
 *   next: any,                           the next scheduled session, or null
 *   engineSession: object | null,        last engine STATUS (sanitised)
 *   engineFailed?: boolean,              crash-restart limit hit
 *   unavailable?: boolean,               live modules failed to load
 *   dev?: boolean                        loopback mock server: no account gate
 * }} parts
 */
export function buildLiveStatus(parts) {
  const { enabled, account, killSwitch, window, next, engineSession } = parts;
  const upcoming = (() => {
    const d = describeSession(next);
    if (!d) return {};
    const out = {};
    if (d.name) out.name = d.name;
    if (d.startsAt !== undefined) out.startsAt = d.startsAt;
    return out;
  })();
  /** @type {any} */
  let session;
  if (parts.unavailable) {
    session = { state: 'error', error: 'unavailable' };
  } else if (!enabled) {
    session = { state: 'idle', ...upcoming };
  } else if (killSwitch) {
    session = { state: 'error', error: 'kill-switch', ...upcoming };
  } else if (parts.engineFailed) {
    session = { state: 'error', error: 'engine-crashed', ...upcoming };
  } else if (
    window &&
    (account.state === 'signed-in' || parts.dev || engineSession)
  ) {
    const base = {};
    const d = describeSession(window);
    if (d?.name) base.name = d.name;
    if (d?.startsAt !== undefined) base.startsAt = d.startsAt;
    session = engineSession
      ? { ...base, ...engineSession }
      : { state: 'connecting', ...base };
  } else if (account.state === 'signed-out') {
    // LT-11: no account, no connection — nothing is "scheduled" for us.
    session = { state: 'idle', ...upcoming };
  } else if (window) {
    // needs-sign-in / signing-in during a window: not connected.
    const d = describeSession(window);
    session = { state: 'idle', ...(d?.name ? { name: d.name } : {}) };
    if (d?.startsAt !== undefined) session.startsAt = d.startsAt;
  } else if (Object.keys(upcoming).length) {
    session = { state: 'scheduled', ...upcoming };
  } else {
    session = { state: 'idle' };
  }
  return {
    protocol: LIVE_PROTOCOL,
    enabled,
    account,
    session,
    killSwitch
  };
}

/**
 * Kill switch value → disabled? (§4.5; `minProtocol` above ours = disabled.)
 * @param {{ enabled?: boolean, minProtocol?: number } | null | undefined} value
 */
export function killSwitchDisabled(value) {
  if (!value) return false;
  if (value.enabled === false) return true;
  return (
    Number.isFinite(value.minProtocol) && value.minProtocol > LIVE_PROTOCOL
  );
}

/**
 * The schedule for the live scheduler without a second network fetch: the
 * pets runtime fetches `/desktop/schedule.json` daily (even with pets
 * switched off) into `userData/schedule.json`; this re-reads that cache
 * when its mtime changes. (When the pets runtime failed to build, main.mjs
 * runs its own `createSchedule` instead.)
 * @param {{
 *   userDataDir: string,
 *   fs: { statSync: (path: string) => { mtimeMs: number }, readFileSync: (path: string, enc: 'utf8') => string },
 *   now?: () => number
 * }} options
 * @returns {() => object[]}
 */
export function createCachedSessions({ userDataDir, fs, now = Date.now }) {
  const path = join(userDataDir, SCHEDULE_CACHE_FILE);
  let mtimeMs = -1;
  let feed = null;
  return () => {
    try {
      const stat = fs.statSync(path);
      if (stat.mtimeMs !== mtimeMs) {
        feed = parseSchedule(
          JSON.parse(fs.readFileSync(path, 'utf8'))?.schedule
        );
        mtimeMs = stat.mtimeMs;
      }
    } catch {
      mtimeMs = -1;
      feed = null;
    }
    // I1: + free practice (the feed's additive `practice` list): FP1–FP3
    // open live-timing windows too; the pets never see them.
    return upcomingLiveSessions(feed, now());
  };
}

// ---------------------------------------------------------------------------
// Sibling modules (D3 / D4), loaded lazily
// ---------------------------------------------------------------------------

/**
 * Import the scheduler, kill switch, auth, token store, JWT helpers and the
 * sign-in notification. Throws when one is missing (start() then marks the
 * service unavailable).
 */
export async function loadLiveModules() {
  const [auth, store, jwt, scheduler, killSwitch, notify] = await Promise.all([
    import('./f1-auth.mjs'),
    import('./token-store.mjs'),
    import('./jwt.mjs'),
    import('./scheduler.mjs'),
    import('./kill-switch.mjs'),
    import('./signin-notify.mjs')
  ]);
  const modules = {
    createF1Auth: auth.createF1Auth,
    chromeUserAgent: auth.chromeUserAgent,
    createTokenStore: store.createTokenStore,
    tokenInfo: jwt.tokenInfo,
    isUsable: jwt.isUsable,
    createLiveScheduler: scheduler.createLiveScheduler,
    createKillSwitch: killSwitch.createKillSwitch,
    createSignInNotifier: notify.createSignInNotifier
  };
  for (const [name, value] of Object.entries(modules)) {
    if (typeof value !== 'function') throw new Error(`live: missing ${name}`);
  }
  return modules;
}

// ---------------------------------------------------------------------------
// The service
// ---------------------------------------------------------------------------

/**
 * @param {{
 *   app: { getPath: (name: string) => string },
 *   utilityProcess: { fork: (path: string, args: string[], options: object) => any },
 *   MessageChannelMain: new () => { port1: any, port2: any },
 *   BrowserWindow: any, session: any, net: any, safeStorage: any,
 *   Notification: any,
 *   powerMonitor: { on: Function, removeListener?: Function },
 *   getMainWindow: () => any,
 *   focusMain?: (path?: string) => void,
 *   appOrigin: string | readonly string[],
 *   getSessions: () => readonly object[],
 *   log?: Pick<Console, 'warn' | 'info'>,
 *   env?: Record<string, string | undefined>,
 *   platform?: string,
 *   chromeVersion?: string,
 *   now?: () => number,
 *   setTimer?: typeof setTimeout,
 *   clearTimer?: typeof clearTimeout,
 *   fetchImpl?: typeof fetch,
 *   getNotificationSettings?: () => { notifications?: boolean },
 *   modules?: Awaited<ReturnType<typeof loadLiveModules>>,
 *   settings?: ReturnType<typeof createLiveSettings>,
 *   enginePath?: string,
 *   newId?: () => string
 * }} deps
 */
export function createLiveService(deps) {
  const {
    app,
    utilityProcess,
    MessageChannelMain,
    powerMonitor,
    getMainWindow,
    getSessions,
    log = console,
    env = process.env,
    platform = process.platform,
    chromeVersion = process.versions.chrome,
    now = Date.now,
    setTimer = setTimeout,
    clearTimer = clearTimeout,
    fetchImpl = globalThis.fetch,
    enginePath = ENGINE_ENTRY,
    newId = randomUUID
  } = deps;
  const userDataDir = app.getPath('userData');
  const settings = deps.settings ?? createLiveSettings({ userDataDir });
  /** Chrome UA (D4's chromeUserAgent), set once the modules are loaded. */
  let userAgent;
  const target = resolveLiveTimingUrl(env.TIF1AI_LIVETIMING_URL);
  if (target.ignored) {
    log.warn(
      '[live] TIF1AI_LIVETIMING_URL ignored: only livetiming.formula1.com or loopback'
    );
  }
  /** (level, message) logger for the scheduler and the kill switch. */
  const logFn = (level, message) => {
    try {
      (level === 'warn' ? log.warn : (log.info ?? log.warn)).call(
        log,
        `[live] ${message}`
      );
    } catch {
      // logging never breaks the service
    }
  };
  const killSwitchOrigin = Array.isArray(deps.appOrigin)
    ? deps.appOrigin[0]
    : deps.appOrigin;

  /** @type {Awaited<ReturnType<typeof loadLiveModules>> | null} */
  let mods = null;
  let unavailable = false;
  let tokenStore = null;
  let auth = null;
  let killSwitch = null;
  let notifier = null;
  let scheduler = null;
  // NTF: "Notify me when a session starts" (session-notify.mjs). Runs with
  // the switch off and signed out: it needs only the schedule, never F1.
  /** @type {ReturnType<typeof createSessionNotifyScheduler> | null} */
  let sessionNotifier = null;
  let notifySettleTimer = null;
  /** @type {Set<(settings: object) => void>} */
  const notifyListeners = new Set();

  let currentToken = null;
  let signingIn = false;
  /** @type {Promise<object> | null} */
  let signInFlight = null;
  /** @type {Promise<boolean> | null} */
  let renewFlight = null;
  let renewFailed = false;
  let lastRenewAt = -Infinity;
  const notifiedWindows = new Set();

  /** @type {{ session: any, windowEndsAt: number, dev?: boolean } | null} */
  let currentWindow = null;
  let connected = false;
  let engineSession = null;
  let engineFailed = false;
  /** @type {null | { proc: any, port: any, intentional: boolean, exited: boolean, onExit: Array<() => void> }} */
  let engine = null;
  const crashTimes = [];
  /**
   * F3: +1 each time an engine process ends (crash or stop). Attachments
   * live in the engine, so one made under an older value is gone; the page
   * compares it (status vs attach reply) and re-attaches.
   */
  let engineGeneration = 0;
  let restartTimer = null;
  let idleTimer = null;
  let settleTimer = null;
  /** TIF1AI_LIVE_RENEW_NOW=1: the one test renewal */
  let devRenewTimer = null;
  /** The daily HTTP refresh check (re-armed after each run). */
  let dailyTimer = null;
  let dailyRunning = false;
  let nextRequestId = 1;
  /** id → { resolve, timer } */
  const pending = new Map();
  /** attachId → onBatch */
  const routes = new Map();
  /** LT-20: radio.mjs, loaded on the first clip; its clip cache */
  let radioModule = null;
  let radioClips = null;
  // --- RPE (feature 4): replay any past session ---------------------------
  /** engine/archive-index.mjs, loaded on the first listArchive */
  let indexModule = null;
  /** year → { at, listing } (listArchive answers, ARCHIVE_INDEX_CACHE_MS) */
  const archiveIndexCache = new Map();
  /** sessionKey → { path, name } from listArchive answers (loadReplay by key) */
  const archivePaths = new Map();
  /** LiveStatus.replay (absent until a loadReplay) */
  let replayStatus = null;
  // --- end RPE --------------------------------------------------------------

  const listeners = new Set();
  let lastStatusJson = '';
  let stopped = false;

  let resolveReady;
  const ready = new Promise((resolve) => {
    resolveReady = resolve;
  });

  const enabled = () => settings.get().enabled === true;
  const killed = () => killSwitchDisabled(safe(() => killSwitch?.last?.()));

  function safe(fn, fallback = null) {
    try {
      return fn();
    } catch {
      return fallback;
    }
  }

  // --- account -------------------------------------------------------------

  function tokenDetails(token) {
    if (!token || !mods) return null;
    return safe(() => mods.tokenInfo(token));
  }

  function tokenUsable(token) {
    const info = tokenDetails(token);
    return Boolean(info) && Boolean(safe(() => mods.isUsable(info, now())));
  }

  async function refreshToken() {
    try {
      const token = await tokenStore.load();
      currentToken = typeof token === 'string' && token ? token : null;
    } catch {
      currentToken = null;
    }
  }

  function accountStatus() {
    if (signingIn) return { state: 'signing-in' };
    if (!currentToken) return { state: 'signed-out' };
    const info = tokenDetails(currentToken);
    /** @type {any} */
    const account = {
      state: renewFailed || !info ? 'needs-sign-in' : 'signed-in'
    };
    if (info && typeof info.tier === 'string' && info.tier) {
      account.tier = info.tier.slice(0, 80);
    }
    const expiresAt = expiryMs(info?.exp);
    if (expiresAt) account.expiresAt = expiresAt;
    if (safe(() => tokenStore?.unencrypted) === true)
      account.unencrypted = true;
    return account;
  }

  function windowKey() {
    return (
      describeSession(currentWindow)?.key ??
      describeSession(safe(() => scheduler?.nextWindow?.()))?.key ??
      'none'
    );
  }

  function notifyNeedsSignIn(key = windowKey(), name) {
    if (notifiedWindows.has(key) || !notifier) return;
    notifiedWindows.add(key);
    const sessionName =
      name ??
      describeSession(currentWindow)?.name ??
      describeSession(safe(() => scheduler?.nextWindow?.()))?.name ??
      'the next session';
    try {
      notifier.notifyNeedsSignIn({ windowId: key, sessionName });
    } catch (error) {
      log.warn('[live] sign-in notification failed:', error?.name);
    }
  }

  /**
   * Silent renewal (hidden window on F1's page). Single flight.
   * @param {{ notify?: boolean, key?: string, name?: string }} [options]
   */
  function renew(options = {}) {
    if (!renewFlight) {
      lastRenewAt = now();
      renewFlight = (async () => {
        let ok;
        try {
          ok = (await auth.renewSilently()) === true;
        } catch {
          ok = false;
        }
        await refreshToken();
        ok = ok && tokenUsable(currentToken);
        renewFailed = !ok;
        return ok;
      })().finally(() => {
        renewFlight = null;
      });
    }
    return renewFlight.then((ok) => {
      if (!ok && options.notify !== false) {
        notifyNeedsSignIn(options.key, options.name);
      }
      emit();
      return ok;
    });
  }

  /**
   * Dev (TIF1AI_LIVE_RENEW_NOW=1): one real silent renewal, to test it by
   * hand. Calls auth.renewSilently() directly, not renew(): it returns true
   * only for a token with a later `exp`, so "failed" may just mean F1 had
   * no newer token yet, and that must not mark the account needs-sign-in.
   */
  async function devRenewNow() {
    const say = (message) => {
      try {
        (log.info ?? log.warn).call(log, `[live/f1-auth] ${message}`);
      } catch {
        // logging never breaks the service
      }
    };
    if (stopped || unavailable || !auth) return;
    if (!currentToken) return say('silent renewal: skipped (not signed in)');
    if (!enabled() || killed())
      return say('silent renewal: skipped (live timing is off)');
    let ok;
    try {
      ok = (await auth.renewSilently()) === true;
    } catch {
      ok = false;
    }
    if (stopped) return;
    if (ok) {
      await refreshToken();
      renewFailed = false;
      emit();
    }
    say(`silent renewal: ${ok ? 'ok' : 'failed'}`);
  }

  /**
   * The daily HTTP refresh (owner decision 30 Nov): HTTP only, no window.
   * Runs only signed in, switch on, kill switch off, not in loopback dev
   * mode and with no renewal or sign-in in flight; f1-auth skips a token
   * younger than 24 h (`not-due`). A failure is only logged: it never sets
   * needs-sign-in or sends a notification (as devRenewNow).
   */
  async function dailyRefresh() {
    if (stopped || unavailable || !auth || dailyRunning) return;
    if (typeof auth.refreshOverHttp !== 'function') return;
    if (!currentToken || !enabled() || killed() || target.dev) return;
    if (renewFlight || signInFlight || signingIn) return;
    const say = (message) => {
      try {
        (log.info ?? log.warn).call(log, `[live/f1-auth] ${message}`);
      } catch {
        // logging never breaks the service
      }
    };
    dailyRunning = true;
    let result;
    try {
      result = await auth.refreshOverHttp();
    } catch {
      result = { ok: false, error: 'refresh-failed' };
    } finally {
      dailyRunning = false;
    }
    if (stopped) return;
    if (result?.ok === true) {
      await refreshToken();
      if (tokenUsable(currentToken)) {
        renewFailed = false;
        // A window that could not connect for want of a token: connect now
        // (connect() returns at once when already connected).
        if (currentWindow && !connected) void connect('user');
      }
      emit();
      say('daily token refresh: ok');
    } else if (
      result?.error !== 'not-due' &&
      result?.error !== 'no-subscription'
    ) {
      const code = /^[a-z-]{1,40}$/.test(String(result?.error))
        ? result.error
        : 'error';
      say(`daily token refresh: failed (${code})`);
    }
  }

  /** @param {number} delay */
  function scheduleDailyRefresh(delay) {
    if (stopped || unavailable) return;
    if (dailyTimer) clearTimer(dailyTimer);
    dailyTimer = setTimer(() => {
      dailyTimer = null;
      void dailyRefresh().finally(() =>
        scheduleDailyRefresh(DAILY_REFRESH_INTERVAL_MS)
      );
    }, delay);
  }

  /**
   * A token that may be sent now, else null. A still-valid token is used
   * even after a failed renewal (the account shows needs-sign-in, but the
   * session is recorded until the token runs out). An expired one is
   * renewed — after a failure, at most every RENEW_RETRY_MS.
   */
  async function usableToken({ notify = true } = {}) {
    if (!currentToken) return null;
    if (tokenUsable(currentToken)) return currentToken;
    if (renewFailed && now() - lastRenewAt < RENEW_RETRY_MS) return null;
    return (await renew({ notify })) ? currentToken : null;
  }

  // --- engine --------------------------------------------------------------

  function post(message) {
    if (!engine) return false;
    try {
      engine.port.postMessage(message);
      return true;
    } catch (error) {
      log.warn('[live] engine post failed:', error?.name);
      return false;
    }
  }

  function cancelIdleStop() {
    if (idleTimer) clearTimer(idleTimer);
    idleTimer = null;
  }

  /** Switch off and nothing attached: an on-demand engine goes away. */
  function maybeIdleStop() {
    cancelIdleStop();
    if (!engine || enabled() || routes.size > 0 || pending.size > 0) return;
    idleTimer = setTimer(() => {
      idleTimer = null;
      if (!enabled() && routes.size === 0 && pending.size === 0) {
        void stopEngine('off');
      }
    }, ENGINE_IDLE_STOP_MS);
  }

  // RPE: a download that can no longer finish shows as an error, never as
  // 'downloading' for ever (engine gone, sign-out, kill switch).
  function replayInterrupted(error) {
    if (replayStatus?.state !== 'downloading') return;
    replayStatus = { ...replayStatus, state: 'error', error };
    delete replayStatus.bytes;
  }

  function cancelReplay(error) {
    if (replayStatus?.state !== 'downloading') return;
    post({ type: ENGINE_MSG.CANCEL_REPLAY, reason: error });
    replayInterrupted(error);
  }

  function failPending(error) {
    for (const [id, entry] of pending) {
      clearTimer(entry.timer);
      entry.resolve({ ok: false, error });
      pending.delete(id);
    }
  }

  function ensureEngine() {
    if (engine) return true;
    if (engineFailed || stopped || unavailable) return false;
    let proc;
    let channel;
    try {
      channel = new MessageChannelMain();
      proc = utilityProcess.fork(enginePath, [], {
        serviceName: ENGINE_SERVICE_NAME
      });
    } catch (error) {
      log.warn('[live] engine fork failed:', error?.name);
      return false;
    }
    const current = {
      proc,
      port: channel.port1,
      intentional: false,
      exited: false,
      onExit: []
    };
    engine = current;
    channel.port1.on('message', (event) =>
      onEngineMessage(current, event?.data)
    );
    channel.port1.start?.();
    proc.on('exit', (code) => onEngineExit(current, code));
    const config = {
      type: ENGINE_MSG.CONFIG,
      userDataDir,
      topics: [...LIVE_TOPICS],
      url: target.url,
      userAgent
    };
    // The port is handed over with the first message, once the child runs;
    // anything posted on port1 meanwhile is queued by the channel.
    proc.once('spawn', () => {
      try {
        proc.postMessage(config, [channel.port2]);
      } catch (error) {
        log.warn('[live] engine config failed:', error?.name);
      }
    });
    return true;
  }

  function onEngineExit(current, code) {
    current.exited = true;
    for (const fn of current.onExit.splice(0)) fn();
    if (engine !== current) return;
    engine = null;
    engineGeneration += 1;
    connected = false;
    engineSession = null;
    routes.clear();
    failPending('engine-exited');
    replayInterrupted('engine-exited'); // RPE
    if (current.intentional || stopped) {
      emit();
      return;
    }
    log.warn(`[live] engine exited unexpectedly (code ${code})`);
    const t = now();
    crashTimes.push(t);
    while (crashTimes.length && crashTimes[0] < t - ENGINE_RESTART_WINDOW_MS) {
      crashTimes.shift();
    }
    if (crashTimes.length > ENGINE_RESTART_MAX) {
      engineFailed = true;
      emit();
      return;
    }
    emit();
    restartTimer = setTimer(() => {
      restartTimer = null;
      if (stopped || !enabled()) return;
      if (ensureEngine() && currentWindow) void connect('schedule');
    }, ENGINE_RESTART_DELAY_MS);
  }

  /** @param {string} reason ENGINE_MSG.DISCONNECT reason */
  function stopEngine(reason) {
    const current = engine;
    if (!current) return Promise.resolve();
    current.intentional = true;
    engine = null;
    engineGeneration += 1;
    connected = false;
    engineSession = null;
    routes.clear();
    failPending('engine-stopped');
    replayInterrupted('engine-stopped'); // RPE
    cancelIdleStop();
    try {
      current.port.postMessage({ type: ENGINE_MSG.DISCONNECT, reason });
    } catch {
      // already gone
    }
    return new Promise((resolve) => {
      if (current.exited) {
        resolve();
        return;
      }
      const timer = setTimer(() => {
        try {
          current.proc.kill();
        } catch {
          // already gone
        }
        resolve();
      }, ENGINE_STOP_GRACE_MS);
      current.onExit.push(() => {
        clearTimer(timer);
        resolve();
      });
    });
  }

  function onEngineMessage(current, msg) {
    if (engine !== current || !msg || typeof msg !== 'object') return;
    switch (msg.type) {
      case ENGINE_MSG.STATUS:
        engineSession = sanitizeEngineSession(msg.session);
        emit();
        break;
      case ENGINE_MSG.NEED_TOKEN:
        void answerToken(current);
        break;
      case ENGINE_MSG.BATCH: {
        const route = routes.get(msg.attachId);
        if (route) {
          try {
            route(msg);
          } catch (error) {
            log.warn('[live] batch route failed:', error?.name);
          }
        }
        break;
      }
      case ENGINE_MSG.SESSION_STATUS:
        safe(() => scheduler?.noteSessionStatus?.(msg.sessionKey, msg.status));
        break;
      case ENGINE_MSG.REPLAY_STATUS: {
        // RPE: the replay slot's download (sanitised field by field)
        const next = sanitizeReplayStatus(msg.replay);
        if (!next) break;
        // main already set why this download ended (sign-out, kill switch)
        if (
          next.state === 'error' &&
          replayStatus?.state === 'error' &&
          replayStatus.sessionKey === next.sessionKey
        )
          break;
        replayStatus = next;
        // the kill switch flipped outside a session window: stop here too
        if (next.state === 'downloading' && killed()) {
          cancelReplay('kill-switch');
        }
        emit();
        break;
      }
      case ENGINE_MSG.REPLY: {
        const entry = pending.get(msg.id);
        if (!entry) break;
        pending.delete(msg.id);
        clearTimer(entry.timer);
        entry.resolve(msg);
        maybeIdleStop();
        break;
      }
      default:
        break;
    }
  }

  /**
   * Exactly one TOKEN per NEED_TOKEN. No account → DISCONNECT first. A
   * silent renewal can take 60 s but the engine waits only 15 s (then it
   * would connect without a token), so past TOKEN_ANSWER_BUDGET_MS the
   * answer is DISCONNECT + null and the renewal, if it works, reconnects.
   */
  async function answerToken(current) {
    let token = null;
    if (enabled() && !killed() && !target.dev) {
      const pendingToken = usableToken().catch(() => null);
      let budget = null;
      const timedOut = Symbol('timeout');
      const result = await Promise.race([
        pendingToken,
        new Promise((resolve) => {
          budget = setTimer(() => resolve(timedOut), TOKEN_ANSWER_BUDGET_MS);
        })
      ]);
      clearTimer(budget);
      if (result === timedOut) {
        void pendingToken.then((late) => {
          if (late) void connect('user');
        });
      } else {
        token = result;
      }
    }
    if (engine !== current) return;
    if (!token && (!target.dev || !enabled())) {
      post({ type: ENGINE_MSG.DISCONNECT, reason: 'off' });
      connected = false;
      engineSession = null;
    }
    post({ type: ENGINE_MSG.TOKEN, token });
    emit();
  }

  function request(type, payload, timeoutMs = ENGINE_REQUEST_TIMEOUT_MS) {
    if (!ensureEngine()) {
      return Promise.resolve({ ok: false, error: 'engine-unavailable' });
    }
    cancelIdleStop();
    const id = nextRequestId++;
    return new Promise((resolve) => {
      const timer = setTimer(() => {
        pending.delete(id);
        resolve({ ok: false, error: 'timeout' });
        maybeIdleStop();
      }, timeoutMs);
      pending.set(id, { resolve, timer });
      if (!post({ type, id, ...payload })) {
        clearTimer(timer);
        pending.delete(id);
        resolve({ ok: false, error: 'engine-unavailable' });
      }
    });
  }

  // --- connecting ----------------------------------------------------------

  /** @param {'schedule' | 'user' | 'attach'} reason */
  async function connect(reason) {
    if (stopped || unavailable || connected) return;
    if (!enabled() || killed() || !currentWindow) {
      emit();
      return;
    }
    let token = null;
    if (!target.dev) {
      token = await usableToken();
      if (!token) {
        emit();
        return;
      }
    }
    // Things may have changed while renewing.
    if (stopped || connected || !enabled() || killed() || !currentWindow)
      return;
    if (!ensureEngine()) {
      emit();
      return;
    }
    connected = post({
      type: ENGINE_MSG.CONNECT,
      reason,
      token,
      windowEndsAt: currentWindow.windowEndsAt
    });
    emit();
  }

  /** @param {string} reason ENGINE_MSG.DISCONNECT reason */
  function disconnect(reason) {
    if (connected) post({ type: ENGINE_MSG.DISCONNECT, reason });
    connected = false;
    engineSession = null;
  }

  function onWindowStart(owner, session, windowEndsAt) {
    if (owner !== scheduler || stopped) return;
    currentWindow = {
      session,
      windowEndsAt: Number.isFinite(windowEndsAt)
        ? windowEndsAt
        : now() + DEV_WINDOW_MS
    };
    emit();
    void connect('schedule');
  }

  function onWindowEnd(owner, _session, reason) {
    if (owner !== scheduler) return;
    currentWindow = null;
    disconnect(reason === 'kill-switch' ? 'kill-switch' : 'window-ended');
    if (reason === 'kill-switch') cancelReplay('kill-switch'); // RPE
    emit();
  }

  function onWindowExtended(owner, _session, windowEndsAt) {
    if (owner !== scheduler || !currentWindow) return;
    if (Number.isFinite(windowEndsAt))
      currentWindow.windowEndsAt = windowEndsAt;
  }

  /**
   * 2 h before a window (LT-4): renew when the token runs out before the
   * window ends + 1 h.
   */
  function onRenewDue(owner, session, window) {
    if (owner !== scheduler || !currentToken || !enabled()) return;
    const info = tokenDetails(currentToken);
    const expiresAt = expiryMs(info?.exp);
    const d = describeSession(session);
    const endsAt = Number.isFinite(window?.endsAt)
      ? window.endsAt
      : (d?.startsAt ?? now()) +
        RENEW_IF_EXPIRES_WITHIN_MS -
        RENEW_AFTER_END_MS;
    if (expiresAt && expiresAt > endsAt + RENEW_AFTER_END_MS) return;
    void renew({ notify: true, key: d?.key, name: d?.name });
  }

  function startScheduler() {
    if (scheduler || !mods || stopped) return;
    if (target.dev) {
      // Mock-server replay (§7.3): one long window starting now.
      currentWindow = {
        session: null,
        windowEndsAt: now() + DEV_WINDOW_MS,
        dev: true
      };
      void connect('user');
      return;
    }
    let owner = null;
    try {
      owner = mods.createLiveScheduler({
        getSessions: () => safe(() => getSessions(), []) ?? [],
        now,
        setTimer,
        clearTimer,
        onWindowStart: (session, windowEndsAt) =>
          onWindowStart(owner, session, windowEndsAt),
        onWindowEnd: (session, reason) => onWindowEnd(owner, session, reason),
        onWindowExtended: (session, windowEndsAt) =>
          onWindowExtended(owner, session, windowEndsAt),
        onRenewDue: (session, window) => onRenewDue(owner, session, window),
        killSwitch,
        log: logFn
      });
      scheduler = owner;
      const started = owner.start();
      if (started && typeof started.catch === 'function') {
        started.catch((error) => log.warn('[live] scheduler:', error?.name));
      }
    } catch (error) {
      log.warn('[live] scheduler failed:', error?.name);
      scheduler = null;
    }
  }

  function stopScheduler() {
    const owner = scheduler;
    scheduler = null;
    currentWindow = null;
    safe(() => owner?.stop());
  }

  /** The account became usable (sign-in, paste): connect if in a window. */
  function afterAccountChange() {
    renewFailed = false;
    notifiedWindows.clear();
    if (!enabled()) {
      emit();
      return;
    }
    if (currentWindow) void connect('user');
    else safe(() => scheduler?.reevaluate?.());
    emit();
  }

  // --- status --------------------------------------------------------------

  function nextSession() {
    const fromScheduler = safe(() => scheduler?.nextWindow?.());
    if (fromScheduler) return fromScheduler;
    const t = now();
    const list = safe(() => getSessions(), []) ?? [];
    let best = null;
    let bestStart = Infinity;
    for (const session of list) {
      const start = Date.parse(session?.startsAt);
      if (Number.isFinite(start) && start > t && start < bestStart) {
        best = session;
        bestStart = start;
      }
    }
    return best;
  }

  function status() {
    const built = buildLiveStatus({
      enabled: enabled(),
      account: unavailable ? { state: 'signed-out' } : accountStatus(),
      killSwitch: killed(),
      window: currentWindow,
      next: nextSession(),
      engineSession: connected ? engineSession : null,
      engineFailed,
      unavailable,
      dev: target.dev
    });
    // F3: the page re-attaches when this moves past its attachment's value.
    // RPE: `replay` only once a loadReplay ran (older pages ignore it)
    return replayStatus
      ? { ...built, engineGeneration, replay: { ...replayStatus } }
      : { ...built, engineGeneration };
  }

  function emit() {
    if (stopped) return;
    let current;
    try {
      current = status();
    } catch (error) {
      log.warn('[live] status failed:', error?.name);
      return;
    }
    const json = JSON.stringify(current);
    if (json === lastStatusJson) return;
    lastStatusJson = json;
    for (const listener of listeners) {
      try {
        listener(current);
      } catch {
        // a listener must not stop the others
      }
    }
  }

  // --- NTF: session-start notifications ------------------------------------

  function startSessionNotifier() {
    if (sessionNotifier || stopped || unavailable) return;
    try {
      sessionNotifier = createSessionNotifyScheduler({
        getSessions: () => safe(() => getSessions(), []) ?? [],
        getSettings: () => settings.get().notify,
        show: createDesktopSessionShow({
          Notification: deps.Notification,
          focusMain: (path) => deps.focusMain?.(path),
          getAppSettings: deps.getNotificationSettings,
          // V3 m17: no reload when the dashboard is already showing
          currentMainUrl: () =>
            deps.getMainWindow?.()?.webContents?.getURL?.() ?? null,
          log: (message) => logFn('warn', message)
        }),
        // V3 m16: shown notices survive a restart (an update within the
        // late window must not notify twice)
        notified: createFileNotifiedMemory({
          path: join(userDataDir, NOTIFIED_FILE),
          fs: deps.notifyFs ?? { readFileSync, writeFileSync, renameSync },
          now
        }),
        // never while the kill switch is off (fail-open, like the scheduler)
        killSwitch,
        now,
        setTimer,
        clearTimer,
        log: logFn
      });
      const started = sessionNotifier.start();
      if (started && typeof started.catch === 'function') {
        started.catch((error) =>
          log.warn('[live] session notify:', error?.name)
        );
      }
      // The pets' first schedule fetch may land after this: plan again.
      notifySettleTimer = setTimer(() => {
        notifySettleTimer = null;
        void sessionNotifier?.reevaluate();
      }, SCHEDULE_SETTLE_MS);
    } catch (error) {
      log.warn('[live] session notify failed:', error?.name);
      sessionNotifier = null;
    }
  }

  function stopSessionNotifier() {
    if (notifySettleTimer) clearTimer(notifySettleTimer);
    notifySettleTimer = null;
    safe(() => sessionNotifier?.stop());
    sessionNotifier = null;
  }

  function notifySettingsReply() {
    /** @type {{ ok: true, settings: object, appNotifications?: boolean }} */
    const reply = { ok: true, settings: settings.get().notify };
    const app = safe(() => deps.getNotificationSettings?.());
    if (app && typeof app === 'object') {
      reply.appNotifications = app.notifications !== false;
    }
    return reply;
  }

  const onResume = () => {
    safe(() => sessionNotifier?.reevaluate());
    safe(() => scheduler?.reevaluate?.());
    emit();
  };

  // --- public API ----------------------------------------------------------

  async function guard() {
    await ready;
    return !unavailable && !stopped;
  }

  const fail = (error) => ({ ok: false, error });

  const api = {
    /**
     * I1: true while the live switch is on (and not killed) — Electron must
     * stay in the tray to record (LT-3), so the pets runtime does not hand
     * the pet to the native renderer and quit.
     */
    keepsAppAlive() {
      return !stopped && !unavailable && enabled() && !killed();
    },

    /** Load the modules, read the token, start the schedule when switched on. */
    async start() {
      try {
        mods = deps.modules ?? (await loadLiveModules());
        userAgent = mods.chromeUserAgent?.(chromeVersion, platform);
        tokenStore = mods.createTokenStore({
          userDataDir,
          safeStorage: deps.safeStorage
        });
        auth = mods.createF1Auth({
          BrowserWindow: deps.BrowserWindow,
          session: deps.session,
          net: deps.net,
          // A getter: the main window is recreated after close-to-tray.
          parentWindow: () => getMainWindow(),
          tokenStore,
          userAgent,
          log
        });
        killSwitch = mods.createKillSwitch({
          origin: killSwitchOrigin,
          fetchImpl,
          now,
          log: logFn
        });
        notifier = mods.createSignInNotifier({
          Notification: deps.Notification,
          focusMainWindow: () => deps.focusMain?.('/'),
          openSignIn: () => api.signIn(),
          getSettings: deps.getNotificationSettings,
          log: (message) => logFn('info', message)
        });
        await refreshToken();
      } catch (error) {
        unavailable = true;
        log.warn('[live] unavailable:', error?.message ?? error?.name);
      }
      resolveReady();
      powerMonitor?.on?.('resume', onResume);
      if (!unavailable && enabled()) {
        startScheduler();
        settleTimer = setTimer(() => {
          settleTimer = null;
          onResume();
        }, SCHEDULE_SETTLE_MS);
      }
      if (!unavailable && env.TIF1AI_LIVE_RENEW_NOW === '1') {
        devRenewTimer = setTimer(() => {
          devRenewTimer = null;
          void devRenewNow();
        }, DEV_RENEW_NOW_DELAY_MS);
      }
      if (!unavailable) scheduleDailyRefresh(DAILY_REFRESH_FIRST_DELAY_MS);
      startSessionNotifier();
      emit();
    },

    /** Quit: disconnect, give the recorder a moment, kill the engine. */
    async stop() {
      if (stopped) return;
      stopScheduler();
      if (settleTimer) clearTimer(settleTimer);
      if (restartTimer) clearTimer(restartTimer);
      if (devRenewTimer) clearTimer(devRenewTimer);
      devRenewTimer = null;
      if (dailyTimer) clearTimer(dailyTimer);
      dailyTimer = null;
      powerMonitor?.removeListener?.('resume', onResume);
      stopSessionNotifier();
      notifyListeners.clear();
      const done = stopEngine('quit');
      stopped = true;
      listeners.clear();
      radioClips?.clear();
      await done;
    },

    // --- NTF: session-start notification settings (menu, strip) -----------

    /** The current settings, synchronously (the app menu's checkboxes). */
    notifySettings() {
      return settings.get().notify;
    },

    /**
     * `{ ok, settings, appNotifications? }` — appNotifications false = the
     * app-wide notifications switch (pets settings) is off, so nothing shows.
     */
    async getNotifySettings() {
      return notifySettingsReply();
    },

    /** @param {unknown} patch a partial NotifySettings (booleans only) */
    async setNotifySettings(patch) {
      const result = settings.update({ notify: patch });
      if (!result.ok) return fail(result.error);
      safe(() => sessionNotifier?.reevaluate());
      const current = settings.get().notify;
      for (const listener of notifyListeners) {
        try {
          listener(current);
        } catch {
          // a listener must not stop the others
        }
      }
      return notifySettingsReply();
    },

    /** @param {(settings: object) => void} callback */
    onNotifySettings(callback) {
      notifyListeners.add(callback);
      return () => notifyListeners.delete(callback);
    },

    /** Re-plan windows (schedule changed, resume). */
    reevaluate: onResume,

    status,

    /** @param {(status: object) => void} callback */
    onStatus(callback) {
      listeners.add(callback);
      return () => listeners.delete(callback);
    },

    /** @param {boolean} on */
    async setEnabled(on) {
      if (!(await guard())) return fail('unavailable');
      const result = settings.update({ enabled: on === true });
      if (!result.ok) return fail(result.error);
      if (!on) {
        stopScheduler();
        await stopEngine('off');
        emit();
        return { ok: true };
      }
      engineFailed = false;
      crashTimes.length = 0;
      startScheduler();
      let signingInNow = false;
      if (!target.dev && !tokenUsable(currentToken)) {
        // No usable token: renew silently if there is one, else sign in.
        signingInNow = true;
        const hadToken = Boolean(currentToken);
        void (async () => {
          if (hadToken && (await renew({ notify: false }))) {
            afterAccountChange();
            return;
          }
          if (enabled()) await api.signIn();
        })();
      }
      emit();
      return signingInNow ? { ok: true, signingIn: true } : { ok: true };
    },

    async signIn() {
      if (!(await guard())) return fail('unavailable');
      if (signInFlight) return signInFlight;
      signingIn = true;
      emit();
      signInFlight = (async () => {
        try {
          const result = await auth.signIn();
          await refreshToken();
          if (result?.ok && currentToken) {
            signingIn = false;
            afterAccountChange();
            return { ok: true };
          }
          return fail(
            typeof result?.error === 'string' ? result.error : 'sign-in-failed'
          );
        } catch {
          return fail('sign-in-failed');
        } finally {
          signingIn = false;
          signInFlight = null;
          emit();
        }
      })();
      return signInFlight;
    },

    async signOut() {
      if (!(await guard())) return fail('unavailable');
      cancelReplay('signed-out'); // RPE
      try {
        await auth.signOut();
      } catch (error) {
        log.warn('[live] sign-out failed:', error?.name);
      }
      await refreshToken();
      if (currentToken) {
        // The store refused to clear: try once more directly.
        try {
          await tokenStore.clear();
        } catch {
          // reported below
        }
        await refreshToken();
      }
      renewFailed = false;
      notifiedWindows.clear();
      if (!target.dev) disconnect('off');
      emit();
      return currentToken ? fail('sign-out-failed') : { ok: true };
    },

    /** @param {string} value JWT or `login-session` cookie value (write-only) */
    async pasteToken(value) {
      if (!(await guard())) return fail('unavailable');
      let result;
      try {
        result = await auth.pasteToken(value);
      } catch {
        result = null;
      }
      if (!result?.ok) return fail('invalid-token');
      await refreshToken();
      if (!currentToken) return fail('invalid-token');
      afterAccountChange();
      return { ok: true };
    },

    /**
     * Replay a recording to the page, then follow it live (§4.1 attach).
     * `onBatch` is registered before the engine is asked, so no batch that
     * beats the reply is lost.
     * @param {{ sessionKey?: string }} input
     * @param {(batch: object) => void} onBatch
     */
    async attach(input, onBatch) {
      if (!(await guard())) return fail('unavailable');
      if (!ensureEngine()) return fail('engine-unavailable');
      const attachId = newId();
      routes.set(attachId, onBatch);
      const payload = { attachId };
      if (input?.sessionKey) payload.sessionKey = input.sessionKey;
      if (input?.replay === true) payload.replay = true; // RPE: the replay slot
      const reply = await request(ENGINE_MSG.ATTACH, payload);
      if (!reply?.ok) {
        routes.delete(attachId);
        // A timed-out ATTACH may still land in the engine: end it there
        // rather than leave an orphan until eviction (X3).
        if (reply?.error === 'timeout') {
          post({ type: ENGINE_MSG.DETACH, attachId });
        }
        maybeIdleStop();
        return fail(
          typeof reply?.error === 'string' ? reply.error : 'attach-failed'
        );
      }
      if (!routes.has(attachId)) {
        // The engine went away between the reply and now.
        return fail('engine-exited');
      }
      return {
        ok: true,
        attachId,
        sessionKey: reply.sessionKey,
        meta: reply.meta,
        // F3: the engine that holds this attachment; once the status shows
        // a higher value it has ended and the page re-attaches.
        engineGeneration
      };
    },

    /** @param {string} attachId */
    async detach(attachId) {
      await ready;
      const known = routes.delete(attachId);
      if (known) post({ type: ENGINE_MSG.DETACH, attachId });
      maybeIdleStop();
      return { ok: true };
    },

    async recordings() {
      if (!(await guard())) return fail('unavailable');
      const reply = await request(ENGINE_MSG.RECORDINGS, {});
      if (!reply?.ok) return fail(reply?.error ?? 'failed');
      return {
        ok: true,
        recordings: Array.isArray(reply.recordings) ? reply.recordings : []
      };
    },

    /** @param {string} sessionKey */
    async deleteRecording(sessionKey) {
      if (!(await guard())) return fail('unavailable');
      const reply = await request(ENGINE_MSG.DELETE_RECORDING, { sessionKey });
      return reply?.ok ? { ok: true } : fail(reply?.error ?? 'failed');
    },

    /**
     * LT-16 fallback: the engine fetches F1's post-session archive for a
     * recorded session (token to livetiming.formula1.com only) and re-sends
     * it to attachments as archive lines. Needs the switch on and an F1
     * account (the page asks only when the CDN is late).
     * @param {string} sessionKey
     */
    async fetchArchive(sessionKey) {
      if (!(await guard())) return fail('unavailable');
      if (!enabled() || killed()) return fail('disabled');
      const token = await usableToken({ notify: false });
      if (!token) return fail(currentToken ? 'needs-sign-in' : 'signed-out');
      const reply = await request(
        ENGINE_MSG.FETCH_ARCHIVE,
        { sessionKey, token },
        ARCHIVE_REQUEST_TIMEOUT_MS
      );
      if (!reply?.ok) return fail(reply?.error ?? 'failed');
      return {
        ok: true,
        lines:
          Number.isFinite(reply.lines) && reply.lines >= 0 ? reply.lines : 0
      };
    },

    /**
     * LT-20: one team-radio clip of a recorded session, fetched here with the
     * user's token (radio.mjs: livetiming.formula1.com only, paths checked,
     * no redirects, 5 MB cap, LRU cache). The session path comes from the
     * recording's meta.json, never from the page. Needs the switch on and an
     * F1 account, like fetchArchive: switched off, the app never contacts F1.
     * @param {string} sessionKey
     * @param {string} clipPath `TeamRadio/<file>.mp3` as F1 listed it
     */
    async radioClip(sessionKey, clipPath) {
      if (!(await guard())) return fail('unavailable');
      if (!enabled() || killed()) return fail('disabled');
      let radio;
      try {
        radioModule ??= import('./radio.mjs');
        radio = await radioModule;
      } catch (error) {
        radioModule = null;
        log.warn('[live] radio module failed to load:', error?.name);
        return fail('unavailable');
      }
      if (!radio.isValidClipPath(clipPath)) return fail('invalid-path');
      const sessionPath = await radio.sessionPathFromMeta({
        userDataDir,
        sessionKey,
        readFile: (path) => readFile(path, 'utf8'),
        join,
        keyFromPath: sessionKeyFromPath
      });
      if (!sessionPath) return fail('unknown-session');
      const token = await usableToken({ notify: false });
      if (!token) return fail(currentToken ? 'needs-sign-in' : 'signed-out');
      radioClips ??= radio.createRadioClips({ fetchImpl });
      const result = await radioClips.get({
        sessionPath,
        clipPath,
        token,
        userAgent
      });
      if (!result?.ok) {
        log.warn('[live] radio clip failed:', result?.error ?? 'error');
        return fail(result?.error ?? 'network');
      }
      return result;
    },

    // --- RPE (feature 4): replay any past session -------------------------

    /**
     * F1's season index (`static/<year>/Index.json`, token to
     * livetiming.formula1.com only) → the sessions a user can replay. Same
     * gate as fetchArchive: switch on, kill switch off, an F1 account.
     * Answers are cached for ARCHIVE_INDEX_CACHE_MS; the session paths are
     * remembered so loadReplay can take a key. `{ refresh: true }` (V4 m-C,
     * 0.3.1) skips the cache unless the answer is younger than
     * ARCHIVE_INDEX_REFRESH_MIN_MS.
     * @param {number} year
     * @param {{ refresh?: boolean }} [options]
     */
    async listArchive(year, options) {
      if (!(await guard())) return fail('unavailable');
      if (!enabled() || killed()) return fail('disabled');
      let mod;
      try {
        indexModule ??= import('./engine/archive-index.mjs');
        mod = await indexModule;
      } catch (error) {
        indexModule = null;
        log.warn('[live] archive index module failed to load:', error?.name);
        return fail('unavailable');
      }
      if (!mod.isValidArchiveYear(year)) return fail('invalid-year');
      const cached = archiveIndexCache.get(year);
      const maxAge =
        options?.refresh === true
          ? ARCHIVE_INDEX_REFRESH_MIN_MS
          : ARCHIVE_INDEX_CACHE_MS;
      if (cached && now() - cached.at < maxAge) {
        return { ok: true, ...cached.listing };
      }
      const token = await usableToken({ notify: false });
      if (!token) return fail(currentToken ? 'needs-sign-in' : 'signed-out');
      const result = await mod.fetchArchiveIndex({
        year,
        token,
        fetchImpl,
        userAgent,
        log: (message) => logFn('info', `[live] ${message}`)
      });
      if (!result?.ok) return fail(result?.error ?? 'network');
      const listing = mod.toArchiveListing(result);
      if (!listing) return fail('invalid-index');
      archiveIndexCache.set(year, { at: now(), listing });
      for (const meeting of listing.meetings) {
        for (const session of meeting.sessions) {
          archivePaths.set(session.sessionKey, {
            path: session.path,
            name: [meeting.name, session.name].filter(Boolean).join(' · ')
          });
        }
      }
      return { ok: true, ...listing };
    },

    /**
     * Download one past session's archive into the replay slot (engine,
     * REPLAY_TOPICS); progress goes out as `LiveStatus.replay`. `ref` is a
     * session key from this app's listArchive answers (or a recording here)
     * or a valid SessionInfo.Path. The page attaches with `{ replay: true }`.
     * @param {string} ref
     */
    async loadReplay(ref) {
      if (!(await guard())) return fail('unavailable');
      if (!enabled() || killed()) return fail('disabled');
      let mod;
      try {
        indexModule ??= import('./engine/archive-index.mjs');
        mod = await indexModule;
      } catch {
        indexModule = null;
        return fail('unavailable');
      }
      /** @type {string | null} */
      let sessionPath;
      let name;
      if (mod.isArchiveSessionPath(ref)) {
        sessionPath = ref;
        name = archivePaths.get(sessionKeyFromPath(ref))?.name;
      } else if (
        typeof ref === 'string' &&
        /^[A-Za-z0-9_-]{1,160}$/.test(ref)
      ) {
        const known = archivePaths.get(ref);
        if (known) {
          sessionPath = known.path;
          name = known.name;
        } else {
          // a recording on this device (its meta.json), never the page's word
          let radio;
          try {
            radioModule ??= import('./radio.mjs');
            radio = await radioModule;
            sessionPath = await radio.sessionPathFromMeta({
              userDataDir,
              sessionKey: ref,
              readFile: (path) => readFile(path, 'utf8'),
              join,
              keyFromPath: sessionKeyFromPath
            });
          } catch {
            sessionPath = null;
          }
        }
      } else {
        return fail('invalid-session');
      }
      if (!sessionPath) return fail('unknown-session');
      const token = await usableToken({ notify: false });
      if (!token) return fail(currentToken ? 'needs-sign-in' : 'signed-out');
      const reply = await request(
        ENGINE_MSG.LOAD_REPLAY,
        { sessionPath, token, ...(name ? { name } : {}) },
        REPLAY_REQUEST_TIMEOUT_MS
      );
      if (!reply?.ok) {
        if (reply?.error === 'timeout') cancelReplay('timeout');
        emit();
        return fail(reply?.error ?? 'failed');
      }
      return {
        ok: true,
        sessionKey: reply.sessionKey,
        lines: Number.isSafeInteger(reply.lines) ? reply.lines : 0,
        bytes: Number.isSafeInteger(reply.bytes) ? reply.bytes : 0
      };
    },

    // --- end RPE ----------------------------------------------------------

    /** Tests / diagnostics. */
    _debug: () => ({
      engineRunning: Boolean(engine),
      connected,
      routes: routes.size,
      pending: pending.size,
      currentWindow,
      dev: target.dev,
      url: target.url
    })
  };
  return api;
}
