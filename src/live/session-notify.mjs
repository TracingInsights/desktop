/**
 * Live timing — "Notify me when a session starts" (feature 13 of the live
 * features build, 30 Nov 2026).
 *
 * One OS notification when a scheduled session starts: "<Event> · <Session>
 * is starting". A click opens tracinginsights.com `/` (desktop: the main
 * window on `/`; the TracingInsights Companion: a tracinginsights.com tab).
 *
 * It needs only the schedule (`/desktop/schedule.json`, the same list the
 * live scheduler reads), never F1: it runs with the live switch off and
 * without an F1 account. It never shows while the kill switch is off
 * (`killSwitch.check()` right before each notification; fail-open like the
 * live scheduler, so an unreachable site does not lose a notification).
 *
 * Pure ESM with no imports at all (settings.mjs loads it statically, so it
 * must not pull the scheduler in) and clock-injected: the desktop
 * service (index.mjs) and the TracingInsights Companion
 * (extension/src/background/session-notify.ts) both import it, each with its
 * own timers, `show()` and dedupe memory.
 *
 * Rules:
 * - Settings: a master switch (off by default, NOTIFY_DEFAULT_ENABLED) and
 *   one switch per session type: Race, Sprint, Qualifying (on), Sprint
 *   Qualifying, Practice (off).
 * - Fires at `startsAt`, or up to NOTIFY_LATE_MS after it when the timer ran
 *   late (sleep, a stopped Chrome service worker woken by its alarm). Later
 *   than that it is skipped silently: the schedule keeps sessions for 3 h
 *   after their start, so starting the app mid-race must not say "is
 *   starting".
 * - Once per session key (the `notified` memory; the extension persists it,
 *   the desktop keeps it in memory). A session the kill switch or a setting
 *   held back is marked too, so it is never shown late.
 * - Timers never wait longer than 6 h; every wake-up re-plans from `now()`
 *   (call `reevaluate()` on resume, schedule and settings changes).
 */
const MIN = 60 * 1000;
const HOUR = 60 * MIN;

/** A session counts as "starting" this long after its scheduled start. */
export const NOTIFY_LATE_MS = 10 * MIN;
export const NOTIFY_MAX_TIMER_MS = 6 * HOUR;
export const NOTIFY_MIN_TIMER_MS = 1000;
/**
 * Switched on but no start ahead (the schedule has not arrived yet, or the
 * season is over): look again this often.
 */
export const NOTIFY_IDLE_RECHECK_MS = HOUR;
/** Dedupe entries are kept this long after the session's start. */
export const NOTIFY_MEMORY_MS = 6 * HOUR;

/** Owner default for the master switch (unstated in the brief: opt-in). */
export const NOTIFY_DEFAULT_ENABLED = false;

/** Per session type switches, in display order. */
export const NOTIFY_KINDS = Object.freeze([
  'race',
  'sprint',
  'qualifying',
  'sprintQualifying',
  'practice'
]);

/** English labels of the per-type switches (desktop menu; the site and the extension translate). */
export const NOTIFY_KIND_LABELS = Object.freeze({
  race: 'Race',
  sprint: 'Sprint',
  qualifying: 'Qualifying',
  sprintQualifying: 'Sprint Qualifying',
  practice: 'Practice'
});

/**
 * @typedef {{
 *   enabled: boolean, race: boolean, sprint: boolean, qualifying: boolean,
 *   sprintQualifying: boolean, practice: boolean
 * }} NotifySettings
 * @typedef {'race' | 'sprint' | 'qualifying' | 'sprintQualifying' | 'practice'} NotifyKind
 * @typedef {{ key: string, kind: string, startsAt: string, gp?: string, name?: string }} NotifySession
 */

/** @returns {NotifySettings} */
export function defaultNotifySettings() {
  return {
    enabled: NOTIFY_DEFAULT_ENABLED,
    race: true,
    sprint: true,
    qualifying: true,
    sprintQualifying: false,
    practice: false
  };
}

/**
 * Stored / received value → settings; anything unexpected falls back to the
 * default for that field.
 * @param {unknown} raw
 * @returns {NotifySettings}
 */
export function normalizeNotifySettings(raw) {
  const out = defaultNotifySettings();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  const r = /** @type {Record<string, unknown>} */ (raw);
  for (const field of ['enabled', ...NOTIFY_KINDS]) {
    if (typeof r[field] === 'boolean') out[field] = r[field];
  }
  return out;
}

/**
 * Apply a partial update. Only known fields, booleans only; an empty or
 * wrong patch is refused (nothing changes).
 * @param {NotifySettings} current
 * @param {unknown} patch
 * @returns {{ ok: true, settings: NotifySettings } | { ok: false, error: 'invalid-settings' }}
 */
export function patchNotifySettings(current, patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    return { ok: false, error: 'invalid-settings' };
  }
  const next = normalizeNotifySettings(current);
  let changed = 0;
  for (const [field, value] of Object.entries(patch)) {
    if (field !== 'enabled' && !NOTIFY_KINDS.includes(field)) {
      return { ok: false, error: 'invalid-settings' };
    }
    if (typeof value !== 'boolean') {
      return { ok: false, error: 'invalid-settings' };
    }
    next[field] = value;
    changed += 1;
  }
  if (!changed) return { ok: false, error: 'invalid-settings' };
  return { ok: true, settings: next };
}

/**
 * Which per-type switch a schedule kind belongs to ('practice-1' →
 * 'practice', 'sprint-qualifying' → 'sprintQualifying', unknown → practice).
 * Same tolerance as scheduler.mjs `sessionRule` (not imported: see above).
 * @param {unknown} kind
 * @returns {NotifyKind}
 */
export function notifyKindOf(kind) {
  const k = String(kind ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
  if (k === 'race' || k === 'grandprix') return 'race';
  if (k === 'sprint' || k === 'sprintrace') return 'sprint';
  if (k === 'sprintqualifying' || k === 'sprintshootout')
    return 'sprintQualifying';
  if (k === 'qualifying') return 'qualifying';
  return 'practice';
}

/** English session names (desktop; the extension translates). */
export const SESSION_LABELS = Object.freeze({
  'practice-1': 'Practice 1',
  'practice-2': 'Practice 2',
  'practice-3': 'Practice 3',
  practice: 'Practice',
  qualifying: 'Qualifying',
  'sprint-qualifying': 'Sprint Qualifying',
  sprint: 'Sprint',
  race: 'Race'
});

/**
 * The text parts of one notice: the event ('Abu Dhabi Grand Prix') and the
 * session ('Race'). Either may be empty.
 * @param {{ kind?: string, gp?: string }} session
 * @param {(kind: string) => string} [label]
 */
export function sessionStartParts(session, label) {
  const event =
    typeof session?.gp === 'string' ? session.gp.trim().slice(0, 120) : '';
  const kind = typeof session?.kind === 'string' ? session.kind : '';
  let name;
  try {
    name = label ? String(label(kind) ?? '') : '';
  } catch {
    name = '';
  }
  if (!name) name = SESSION_LABELS[kind] ?? '';
  return { event, session: name };
}

export const SESSION_START_TITLE = 'TracingInsights';

/**
 * Desktop notice: "<Event> · <Session> is starting".
 * @param {NotifySession} session
 */
export function sessionStartNotice(session) {
  const { event, session: name } = sessionStartParts(session);
  const what = [event, name].filter(Boolean).join(' · ');
  return {
    title: SESSION_START_TITLE,
    body: what ? `${what} is starting` : 'A session is starting'
  };
}

/**
 * Pure planning step.
 *  - `due`: sessions to handle now (start passed, within NOTIFY_LATE_MS,
 *    not handled yet), each with `show` = whether the settings want it.
 *  - `nextAt`: the next start still to come that the settings want (null =
 *    none; with the master switch off always null).
 * @param {{
 *   sessions: readonly NotifySession[] | null | undefined,
 *   settings: NotifySettings,
 *   now: number,
 *   notified: { has: (key: string) => boolean }
 * }} input
 * @returns {{ due: { session: NotifySession, startsAt: number, show: boolean }[], nextAt: number | null }}
 */
export function planSessionNotifications({
  sessions,
  settings,
  now,
  notified
}) {
  const s = normalizeNotifySettings(settings);
  /** @type {{ session: NotifySession, startsAt: number, show: boolean }[]} */
  const due = [];
  let nextAt = null;
  if (!s.enabled) return { due, nextAt };
  for (const session of Array.isArray(sessions) ? sessions : []) {
    if (!session || typeof session !== 'object') continue;
    if (typeof session.key !== 'string' || !session.key) continue;
    const startsAt = Date.parse(session.startsAt);
    if (!Number.isFinite(startsAt)) continue;
    if (notified.has(session.key)) continue;
    const wanted = s[notifyKindOf(session.kind)] === true;
    if (startsAt <= now) {
      if (now - startsAt <= NOTIFY_LATE_MS) {
        due.push({ session, startsAt, show: wanted });
      }
      continue;
    }
    if (wanted && (nextAt === null || startsAt < nextAt)) nextAt = startsAt;
  }
  due.sort((a, b) => a.startsAt - b.startsAt);
  return { due, nextAt };
}

/**
 * In-memory dedupe memory (desktop). The extension passes its own,
 * persisted in storage.local.
 * @param {() => number} now
 */
export function createNotifiedMemory(now) {
  /** key → until */
  const map = new Map();
  return {
    has: (key) => map.has(key),
    add(key, startsAt) {
      map.set(key, startsAt + NOTIFY_MEMORY_MS);
    },
    prune() {
      const t = now();
      for (const [key, until] of map) if (t > until) map.delete(key);
    },
    size: () => map.size
  };
}

/** V3 m16: the desktop's notified memory, in the app's userData folder. */
export const NOTIFIED_FILE = 'live-session-notified.json';
/** At most this many keys are kept on disk (a season is ~120 sessions). */
const NOTIFIED_FILE_MAX = 300;

/**
 * V3 m16: the desktop dedupe memory, kept on disk (as the Companion keeps
 * its own in storage.local), so a restart within the late window — an app
 * update, a crash — never shows the same session's notice twice. Session
 * keys and times only; any read or write failure leaves it in memory.
 * @param {{
 *   path: string,
 *   fs: {
 *     readFileSync: (path: string, enc: 'utf8') => string,
 *     writeFileSync: (path: string, data: string, options?: object) => void,
 *     renameSync: (from: string, to: string) => void
 *   },
 *   now?: () => number
 * }} options
 */
export function createFileNotifiedMemory({ path, fs, now = Date.now }) {
  /** key → until */
  const map = new Map();
  let loaded = false;
  function load() {
    if (loaded) return;
    loaded = true;
    try {
      const raw = JSON.parse(fs.readFileSync(path, 'utf8'));
      const until = raw && raw.v === 1 ? raw.until : null;
      if (!until || typeof until !== 'object' || Array.isArray(until)) return;
      for (const [key, value] of Object.entries(until)) {
        if (map.size >= NOTIFIED_FILE_MAX) break;
        if (key.length <= 200 && Number.isFinite(value)) map.set(key, value);
      }
    } catch {
      // no file yet, or unreadable: start empty
    }
  }
  function save() {
    try {
      const tmp = `${path}.tmp`;
      const until = Object.fromEntries([...map].slice(-NOTIFIED_FILE_MAX));
      fs.writeFileSync(tmp, JSON.stringify({ v: 1, until }), { mode: 0o600 });
      fs.renameSync(tmp, path);
    } catch {
      // read-only or full disk: this run still remembers
    }
  }
  return {
    load: async () => load(),
    has(key) {
      load();
      return map.has(key);
    },
    add(key, startsAt) {
      load();
      map.set(key, startsAt + NOTIFY_MEMORY_MS);
      save();
    },
    prune() {
      load();
      const t = now();
      let changed = false;
      for (const [key, until] of map) {
        if (t > until) {
          map.delete(key);
          changed = true;
        }
      }
      if (changed) save();
    },
    size() {
      load();
      return map.size;
    }
  };
}

/**
 * V3 m17: the main window already shows the live dashboard (`/` or a
 * translated homepage `/<lang>/`), so a click needs no navigation — which
 * would reload it (refolding the log, and a `/de/` visitor would land on
 * English).
 * @param {string | null | undefined} url
 */
export function isHomeUrl(url) {
  if (typeof url !== 'string' || !url) return false;
  let pathname;
  try {
    pathname = new URL(url).pathname;
  } catch {
    return false;
  }
  return pathname === '/' || /^\/[a-z]{2}\/?$/.test(pathname);
}

/**
 * @typedef {'shown' | 'off' | 'unsupported' | 'failed'} ShowResult
 */

/**
 * The timer loop around `planSessionNotifications`.
 * @param {{
 *   getSessions: () => readonly NotifySession[] | null | Promise<readonly NotifySession[] | null>,
 *   getSettings: () => NotifySettings | Promise<NotifySettings>,
 *   show: (session: NotifySession) => ShowResult | Promise<ShowResult>,
 *   killSwitch?: { check: () => Promise<{ enabled: boolean }> } | null,
 *   notified?: {
 *     has: (key: string) => boolean,
 *     add: (key: string, startsAt: number) => unknown,
 *     prune?: () => unknown,
 *     load?: () => Promise<unknown>
 *   },
 *   now?: () => number,
 *   setTimer?: (fn: () => void, ms: number) => unknown,
 *   clearTimer?: (handle: any) => void,
 *   log?: (level: 'info' | 'warn', message: string) => void
 * }} options
 */
export function createSessionNotifyScheduler({
  getSessions,
  getSettings,
  show,
  killSwitch = null,
  now = Date.now,
  notified,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  log = () => {}
}) {
  const memory = notified ?? createNotifiedMemory(now);
  let running = false;
  let gen = 0;
  let timer = null;
  /** @type {Promise<void> | null} */
  let evaluating = null;
  let again = false;
  /** @type {number | null} */
  let nextAt = null;
  /** the master switch at the last evaluation */
  let switchedOn = false;

  const say = (level, message) => {
    try {
      log(level, `session notify: ${message}`);
    } catch {
      // logging never breaks the notifier
    }
  };

  async function killSwitchAllows() {
    if (!killSwitch) return true;
    try {
      const state = await killSwitch.check();
      return state?.enabled !== false;
    } catch {
      return true; // fail-open, as the live scheduler
    }
  }

  function plan() {
    if (timer !== null) clearTimer(timer);
    timer = null;
    if (!running || !switchedOn) return;
    const delay =
      nextAt === null
        ? NOTIFY_IDLE_RECHECK_MS
        : Math.max(
            NOTIFY_MIN_TIMER_MS,
            Math.min(NOTIFY_MAX_TIMER_MS, nextAt - now())
          );
    timer = setTimer(() => {
      timer = null;
      void reevaluate();
    }, delay);
  }

  async function evaluateOnce() {
    const myGen = gen;
    try {
      await memory.load?.();
    } catch {
      // empty memory
    }
    let settings = defaultNotifySettings();
    try {
      settings = normalizeNotifySettings(await getSettings());
    } catch {
      say('warn', 'settings unavailable');
    }
    if (myGen !== gen || !running) return;
    // Switched off: never touch the schedule (the Companion's getSessions
    // may fetch it), no timer.
    if (!settings.enabled) {
      nextAt = null;
      switchedOn = false;
      return;
    }
    let sessions = null;
    try {
      sessions = await getSessions();
    } catch {
      say('warn', 'schedule unavailable');
    }
    if (myGen !== gen || !running) return;
    try {
      memory.prune?.();
    } catch {
      // keep the memory as it is
    }
    const planned = planSessionNotifications({
      sessions,
      settings,
      now: now(),
      notified: memory
    });
    nextAt = planned.nextAt;
    switchedOn = true;
    if (!planned.due.length) return;
    const wanted = planned.due.filter((d) => d.show);
    const allowed = wanted.length ? await killSwitchAllows() : true;
    if (myGen !== gen || !running) return;
    for (const d of planned.due) {
      if (memory.has(d.session.key)) continue;
      memory.add(d.session.key, d.startsAt);
      if (!d.show) continue;
      if (!allowed) {
        say('info', 'skipped (kill switch)');
        continue;
      }
      let result;
      try {
        result = await show(d.session);
      } catch {
        result = 'failed';
      }
      say('info', `notification ${result}`);
    }
  }

  function reevaluate() {
    if (!running) return Promise.resolve();
    if (evaluating) {
      again = true;
      return evaluating;
    }
    evaluating = (async () => {
      do {
        again = false;
        try {
          await evaluateOnce();
        } catch {
          say('warn', 'evaluation failed');
        }
      } while (again && running);
    })().finally(() => {
      evaluating = null;
      plan();
    });
    return evaluating;
  }

  return {
    start() {
      if (running) return evaluating ?? Promise.resolve();
      running = true;
      gen += 1;
      return reevaluate();
    },
    stop() {
      if (!running) return;
      running = false;
      gen += 1;
      if (timer !== null) clearTimer(timer);
      timer = null;
      nextAt = null;
      switchedOn = false;
    },
    reevaluate,
    /** The next notification time (ms) or null. */
    nextAt: () => nextAt,
    isRunning: () => running
  };
}

/**
 * IPC (ipc.mjs `liveTiming:setNotifySettings`): the page's patch, copied
 * field by field — known fields with boolean values only; null when nothing
 * usable is left (the handler then answers `invalid-settings`).
 * @param {unknown} raw
 * @returns {Partial<NotifySettings> | null}
 */
export function copyNotifyPatch(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  /** @type {Record<string, boolean>} */
  const out = {};
  for (const field of ['enabled', ...NOTIFY_KINDS]) {
    if (Object.hasOwn(raw, field) && typeof raw[field] === 'boolean')
      out[field] = raw[field];
  }
  return Object.keys(out).length ? out : null;
}

/**
 * IPC: the service's settings reply rebuilt as exactly
 * `{ ok: true, settings, appNotifications? }` or `{ ok: false, error }`.
 * @param {unknown} reply
 */
export function copyNotifyReply(reply) {
  const r = /** @type {any} */ (reply);
  if (!r || r.ok !== true) {
    const error =
      typeof r?.error === 'string' && /^[a-z0-9-]{1,64}$/.test(r.error)
        ? r.error
        : 'failed';
    return { ok: false, error };
  }
  /** @type {{ ok: true, settings: NotifySettings, appNotifications?: boolean }} */
  const out = { ok: true, settings: normalizeNotifySettings(r.settings) };
  if (typeof r.appNotifications === 'boolean')
    out.appNotifications = r.appNotifications;
  return out;
}

export const NOTIFY_MENU_LABEL = 'Session start notifications';
export const NOTIFY_MASTER_LABEL = 'Notify me when a session starts';
export const NOTIFY_APP_OFF_LABEL =
  'Notifications are off in the app settings (Pets…)';

/**
 * The desktop menu entry (app menu; the tray can reuse it): a submenu with
 * the master checkbox and one per session type (greyed out while the master
 * is off). `onChange` gets the patch for setNotifySettings.
 * @param {NotifySettings} settings
 * @param {{ appNotifications?: boolean, onChange: (patch: Partial<NotifySettings>) => void }} options
 */
export function notifyMenuItem(
  settings,
  { appNotifications = true, onChange }
) {
  const s = normalizeNotifySettings(settings);
  const toggle = (field) => (item) =>
    onChange({ [field]: Boolean(item?.checked) });
  return {
    label: NOTIFY_MENU_LABEL,
    submenu: [
      {
        label: NOTIFY_MASTER_LABEL,
        type: 'checkbox',
        checked: s.enabled,
        click: toggle('enabled')
      },
      { type: 'separator' },
      ...NOTIFY_KINDS.map((kind) => ({
        label: NOTIFY_KIND_LABELS[kind],
        type: 'checkbox',
        checked: s[kind],
        enabled: s.enabled,
        click: toggle(kind)
      })),
      ...(appNotifications === false
        ? [
            { type: 'separator' },
            { label: NOTIFY_APP_OFF_LABEL, enabled: false }
          ]
        : [])
    ]
  };
}

/**
 * Desktop `show()`: an Electron Notification whose click focuses the main
 * window on `/`. Honours the app-wide notifications switch (pets settings)
 * like signin-notify.mjs.
 * A click shows the main window without navigating when it already shows
 * the dashboard (`currentMainUrl`, V3 m17); else it opens `/`.
 * @param {{
 *   Notification: any,
 *   focusMain: (path?: string) => void,
 *   getAppSettings?: () => { notifications?: boolean } | null | undefined,
 *   currentMainUrl?: () => string | null | undefined,
 *   log?: (message: string) => void
 * }} deps
 * @returns {(session: NotifySession) => ShowResult}
 */
export function createDesktopSessionShow({
  Notification,
  focusMain,
  getAppSettings,
  currentMainUrl,
  log
}) {
  /** Shown notifications, kept referenced so their click handler survives GC. */
  const live = new Set();
  return (session) => {
    try {
      if (getAppSettings && getAppSettings()?.notifications === false) {
        return 'off';
      }
    } catch {
      // unreadable app settings: notifications stay on (pets/notify.mjs)
    }
    try {
      if (!Notification?.isSupported?.()) return 'unsupported';
      const notification = new Notification(sessionStartNotice(session));
      live.add(notification);
      const drop = () => live.delete(notification);
      notification.on('click', () => {
        drop();
        let home = false;
        try {
          home = isHomeUrl(currentMainUrl?.());
        } catch {
          // unknown: open the dashboard
        }
        try {
          if (home) focusMain();
          else focusMain('/');
        } catch {
          // the window could not be shown
        }
      });
      notification.on('close', drop);
      notification.show();
      return 'shown';
    } catch {
      log?.('[live/session-notify] notification failed');
      return 'failed';
    }
  };
}
