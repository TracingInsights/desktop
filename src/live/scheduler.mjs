/**
 * Live timing — when to connect (docs/LIVE_TIMING_PLAN.md §4.1 "scheduler",
 * §4.5, LT-3, LT-4).
 *
 * Pure and clock-injected: the sessions, the clock, the timers and the kill
 * switch are dependencies. It reads the pets' parsed schedule
 * (`desktop/src/pets/schedule.mjs`) through `getSessions()` and never fetches
 * the schedule itself.
 *
 * Window per session (all times epoch ms, UTC):
 *   opens   start − 15 min
 *   race / sprint            start + 4 h hard stop (red flags)
 *   qualifying / sprint quali / practice / anything else
 *                            scheduled end + 30 min, the scheduled end being
 *                            the feed's `endsAt` when it has one, else start +
 *                            60 min (sprint quali 45 min). A qualifying session
 *                            still running at that point (red flags stop its
 *                            clock) is extended up to start + 4 h.
 *   F1 `SessionStatus` Finalised / Ends closes the window 10 min later — but
 *   only for an F1 session already seen running (any other status) in this
 *   window, or once the scheduled end has passed: a stale snapshot of the
 *   previous session (FP1 "Ends" when we connect for FP2) never closes it.
 *
 * `onRenewDue` fires once per session, 2 h before its window opens (LT-4), or
 * at once when the app starts later than that. `onWindowStart` fires only after
 * `killSwitch.check()` says enabled; during a window the switch is re-checked
 * every 15 min (disabled → `onWindowEnd(session, 'kill-switch')`); a window
 * skipped or ended by the switch is re-checked every 5 min and starts again
 * when it comes back. When a new window opens while another is still active
 * (a sprint's 4 h hard stop running into qualifying), the old one ends with
 * 'next-window' and the new one starts.
 *
 * Timers never wait longer than 6 h; every wake-up re-plans from `now()`, so a
 * wall-clock jump or a sleep is fixed at the next wake-up or `reevaluate()`
 * (call it on `powerMonitor` resume and whenever the schedule changes).
 */

const MIN = 60 * 1000;
const HOUR = 60 * MIN;

export const WINDOW_LEAD_MS = 15 * MIN;
export const RACE_HARD_STOP_MS = 4 * HOUR;
export const OVERRUN_MS = 30 * MIN;
export const FINAL_CLOSE_DELAY_MS = 10 * MIN;
export const RENEW_LEAD_MS = 2 * HOUR;
export const KILL_RECHECK_MS = 15 * MIN;
export const KILL_BLOCKED_RECHECK_MS = 5 * MIN;
export const MAX_TIMER_MS = 6 * HOUR;
export const MIN_TIMER_MS = 1000;
/** A feed `endsAt` further than this after the start is ignored. */
const MAX_SCHEDULED_MS = 12 * HOUR;

/** Scheduled length when the feed gives no end. */
export const NOMINAL_DURATION_MS = Object.freeze({
  practice: 60 * MIN,
  qualifying: 60 * MIN,
  'sprint-qualifying': 45 * MIN,
  sprint: 60 * MIN,
  race: 2 * HOUR
});

/** F1 `SessionStatus.Status` values that mean the session is over. */
export const FINAL_STATUSES = Object.freeze(['Finalised', 'Ends']);
const FINAL = new Set(FINAL_STATUSES);

/**
 * @typedef {{ key: string, kind: string, startsAt: string, endsAt?: string, gp?: string }} ScheduleSession
 *   the pets FeedSession (+ an optional ISO `endsAt`)
 * @typedef {'race' | 'sprint' | 'qualifying' | 'sprint-qualifying' | 'practice'} SessionRule
 * @typedef {{
 *   key: string, session: ScheduleSession, rule: SessionRule,
 *   startsAt: number, opensAt: number, scheduledEnd: number,
 *   end: number, maxEnd: number, renewAt: number, extendable: boolean
 * }} LiveWindow
 *   end = where the window closes without status news; maxEnd = the latest it
 *   can close (extension); scheduledEnd = start + scheduled length.
 * @typedef {'ended' | 'finalised' | 'kill-switch' | 'next-window' | 'stopped'} WindowEndReason
 */

/**
 * Which window rule a schedule kind follows. Tolerant: the pets feed says
 * 'sprint-qualifying', the race reminders 'sprintQualifying'; anything unknown
 * (practice, testing) gets the practice rule.
 * @param {unknown} kind
 * @returns {SessionRule}
 */
export function sessionRule(kind) {
  const k = String(kind ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
  if (k === 'race' || k === 'grandprix') return 'race';
  if (k === 'sprint' || k === 'sprintrace') return 'sprint';
  if (k === 'sprintqualifying' || k === 'sprintshootout')
    return 'sprint-qualifying';
  if (k === 'qualifying') return 'qualifying';
  return 'practice';
}

/**
 * The connection window of one schedule session, or null when the session is
 * unusable (no key, bad start).
 * @param {ScheduleSession} session
 * @returns {LiveWindow | null}
 */
export function computeWindow(session) {
  if (!session || typeof session !== 'object') return null;
  if (typeof session.key !== 'string' || !session.key) return null;
  const startsAt = Date.parse(session.startsAt);
  if (!Number.isFinite(startsAt)) return null;
  const rule = sessionRule(session.kind);
  const fromFeed =
    typeof session.endsAt === 'string' ? Date.parse(session.endsAt) : NaN;
  const scheduledEnd =
    Number.isFinite(fromFeed) &&
    fromFeed > startsAt &&
    fromFeed - startsAt <= MAX_SCHEDULED_MS
      ? fromFeed
      : startsAt + NOMINAL_DURATION_MS[rule];
  const opensAt = startsAt - WINDOW_LEAD_MS;
  const hardStop = startsAt + RACE_HARD_STOP_MS;
  let end;
  let maxEnd;
  let extendable = false;
  if (rule === 'race' || rule === 'sprint') {
    end = hardStop;
    maxEnd = hardStop;
  } else {
    end = scheduledEnd + OVERRUN_MS;
    extendable = rule === 'qualifying' || rule === 'sprint-qualifying';
    maxEnd = extendable ? Math.max(end, hardStop) : end;
  }
  return {
    key: session.key,
    session,
    rule,
    startsAt,
    opensAt,
    scheduledEnd,
    end,
    maxEnd,
    renewAt: opensAt - RENEW_LEAD_MS,
    extendable
  };
}

/** @returns {{ live: Set<string>, last: Map<string, string>, closeAt: number | null, extended: boolean }} */
function freshStatus() {
  return { live: new Set(), last: new Map(), closeAt: null, extended: false };
}

/** Some F1 session seen in this window is still running (not Finalised / Ends). */
function isRunning(st) {
  for (const key of st.live) {
    if (!FINAL.has(st.last.get(key) ?? '')) return true;
  }
  return false;
}

/** @param {LiveWindow} w @param {ReturnType<typeof freshStatus>} st */
function effectiveEnd(w, st) {
  if (st.closeAt !== null)
    return Math.min(st.closeAt, st.extended ? w.maxEnd : w.end);
  return st.extended ? w.maxEnd : w.end;
}

/**
 * @param {{
 *   getSessions: () => ScheduleSession[] | null | Promise<ScheduleSession[] | null>,
 *   now?: () => number,
 *   setTimer?: (fn: () => void, ms: number) => unknown,
 *   clearTimer?: (handle: any) => void,
 *   onWindowStart?: (session: ScheduleSession, windowEndsAt: number) => unknown,
 *   onWindowEnd?: (session: ScheduleSession, reason: WindowEndReason) => unknown,
 *   onWindowExtended?: (session: ScheduleSession, windowEndsAt: number) => unknown,
 *   onRenewDue?: (session: ScheduleSession, window: { opensAt: number, endsAt: number }) => unknown,
 *   killSwitch?: { check: () => Promise<{ enabled: boolean }> } | null,
 *   log?: (level: 'info' | 'warn', message: string, details?: unknown) => void
 * }} options
 */
export function createLiveScheduler({
  getSessions,
  now = Date.now,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  onWindowStart = () => {},
  onWindowEnd = () => {},
  onWindowExtended = () => {},
  onRenewDue = () => {},
  killSwitch = null,
  log = () => {}
}) {
  let running = false;
  /** Bumped by start() / stop(): an evaluation from an older generation stops. */
  let gen = 0;
  let timer = null;
  /** @type {Promise<void> | null} */
  let evaluating = null;
  let again = false;
  /** @type {LiveWindow[]} */
  let known = [];
  /** @type {{ w: LiveWindow, st: ReturnType<typeof freshStatus>, killCheckedAt: number } | null} */
  let active = null;
  /** Sessions whose window is over for good: key → maxEnd (for pruning). */
  const done = new Map();
  /** Renewal already asked for: key → maxEnd. */
  const renewed = new Map();
  /** Windows skipped / ended by the kill switch: key → last check. */
  const blocked = new Map();

  function call(name, fn, ...args) {
    try {
      const result = fn(...args);
      if (result && typeof result.catch === 'function') {
        result.catch((error) =>
          log('warn', `scheduler: ${name} failed`, error)
        );
      }
    } catch (error) {
      log('warn', `scheduler: ${name} failed`, error);
    }
  }

  async function killSwitchEnabled() {
    if (!killSwitch) return true;
    try {
      const state = await killSwitch.check();
      return state?.enabled !== false;
    } catch {
      return true; // fail-open (§4.5)
    }
  }

  function finish(reason) {
    if (!active) return;
    const { w } = active;
    active = null;
    if (reason === 'kill-switch') blocked.set(w.key, now());
    else if (reason !== 'stopped') done.set(w.key, w.maxEnd);
    log('info', `scheduler: window ended (${reason})`, { key: w.key });
    call('onWindowEnd', onWindowEnd, w.session, reason);
  }

  /** Latest-opening usable window containing t that opens after `after`. */
  function candidate(t, after) {
    let best = null;
    for (const w of known) {
      if (done.has(w.key) || (active && active.w.key === w.key)) continue;
      if (w.opensAt > t || t >= w.end || w.opensAt <= after) continue;
      if (!best || w.opensAt > best.opensAt) best = w;
    }
    return best;
  }

  function plan() {
    if (timer !== null) clearTimer(timer);
    timer = null;
    if (!running) return;
    const t = now();
    let next = Infinity;
    const consider = (at) => {
      if (at > t && at < next) next = at;
    };
    if (active) {
      consider(effectiveEnd(active.w, active.st));
      consider(active.killCheckedAt + KILL_RECHECK_MS);
    }
    for (const w of known) {
      if (done.has(w.key)) continue;
      if (t >= w.end && !(active && active.w.key === w.key)) continue;
      consider(w.opensAt);
      if (!renewed.has(w.key)) consider(w.renewAt);
      const checkedAt = blocked.get(w.key);
      if (checkedAt !== undefined)
        consider(checkedAt + KILL_BLOCKED_RECHECK_MS);
    }
    const delay =
      next === Infinity
        ? MAX_TIMER_MS
        : Math.max(MIN_TIMER_MS, Math.min(MAX_TIMER_MS, next - t));
    timer = setTimer(() => {
      timer = null;
      void reevaluate();
    }, delay);
  }

  function prune(t) {
    for (const map of [done, renewed]) {
      for (const [key, until] of map) if (t > until + HOUR) map.delete(key);
    }
    for (const key of blocked.keys()) {
      const w = known.find((x) => x.key === key);
      if (!w || t >= w.maxEnd) blocked.delete(key);
    }
  }

  async function evaluateOnce() {
    const myGen = gen;
    let list = null;
    try {
      list = await getSessions();
    } catch (error) {
      log('warn', 'scheduler: getSessions failed', error);
    }
    if (myGen !== gen || !running) return;
    let t = now();
    const windows = [];
    for (const s of Array.isArray(list) ? list : []) {
      const w = computeWindow(s);
      if (w) windows.push(w);
    }
    known = windows;
    if (active) {
      // Keep the active window's own copy when the schedule loses it.
      const fresh = windows.find((w) => w.key === active.w.key);
      if (fresh) active.w = fresh;
    }
    prune(t);

    // 1. Token renewal, 2 h before each window (LT-4).
    for (const w of windows) {
      if (renewed.has(w.key) || done.has(w.key)) continue;
      if (t < w.renewAt || t >= w.end) continue;
      renewed.set(w.key, w.maxEnd);
      call('onRenewDue', onRenewDue, w.session, {
        opensAt: w.opensAt,
        endsAt: w.end
      });
    }

    // 2. The active window: extend, close, hand over, kill-switch re-check.
    if (active) {
      const { w, st } = active;
      if (
        w.extendable &&
        !st.extended &&
        st.closeAt === null &&
        t >= w.end &&
        isRunning(st)
      ) {
        st.extended = true;
        log('info', 'scheduler: session overran, window extended', {
          key: w.key
        });
        call('onWindowExtended', onWindowExtended, w.session, w.maxEnd);
      }
      if (t >= effectiveEnd(w, st)) {
        finish(st.closeAt !== null && t >= st.closeAt ? 'finalised' : 'ended');
      } else if (candidate(t, w.opensAt)) {
        finish('next-window');
      } else if (
        t - active.killCheckedAt >= KILL_RECHECK_MS ||
        t < active.killCheckedAt
      ) {
        const enabled = await killSwitchEnabled();
        if (myGen !== gen || !running) return;
        t = now();
        if (active && active.w.key === w.key) {
          active.killCheckedAt = t;
          if (!enabled) finish('kill-switch');
        }
      }
    }

    // 3. Start the window we are in (after the kill switch says yes).
    if (!active) {
      const w = candidate(t, -Infinity);
      const checkedAt = w ? blocked.get(w.key) : undefined;
      if (
        w &&
        (checkedAt === undefined ||
          t - checkedAt >= KILL_BLOCKED_RECHECK_MS ||
          t < checkedAt)
      ) {
        const enabled = await killSwitchEnabled();
        if (myGen !== gen || !running) return;
        t = now();
        if (!active && !done.has(w.key) && t < w.end) {
          if (enabled) {
            blocked.delete(w.key);
            active = { w, st: freshStatus(), killCheckedAt: t };
            log('info', 'scheduler: window started', {
              key: w.key,
              endsAt: w.end
            });
            call('onWindowStart', onWindowStart, w.session, w.end);
          } else {
            blocked.set(w.key, t);
            log('info', 'scheduler: window skipped (kill switch)', {
              key: w.key
            });
          }
        }
      }
    }
  }

  /** Re-plan from the clock now (resume, schedule change, timers). */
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
        } catch (error) {
          log('warn', 'scheduler: evaluation failed', error);
        }
      } while (again && running);
    })().finally(() => {
      evaluating = null;
      plan();
    });
    return evaluating;
  }

  function describe(w, extra = {}) {
    return {
      key: w.key,
      session: w.session,
      opensAt: w.opensAt,
      startsAt: w.startsAt,
      ...extra
    };
  }

  return {
    /** Begin (the user switch is on). Resolves after the first evaluation. */
    start() {
      if (running) return evaluating ?? Promise.resolve();
      running = true;
      gen += 1;
      return reevaluate();
    },
    /** Stop planning; an active window ends with 'stopped'. */
    stop() {
      if (!running) return;
      running = false;
      gen += 1;
      if (timer !== null) clearTimer(timer);
      timer = null;
      finish('stopped');
    },
    reevaluate,
    /** The window connected now, or null. */
    currentWindow() {
      if (!active) return null;
      const { w, st } = active;
      return describe(w, {
        endsAt: effectiveEnd(w, st),
        extended: st.extended,
        closing: st.closeAt !== null
      });
    },
    /**
     * The next window that is not connected: the earliest one still to open,
     * or one open now but held back by the kill switch (`blocked: true`).
     */
    nextWindow() {
      const t = now();
      let best = null;
      for (const w of known) {
        if (done.has(w.key) || (active && active.w.key === w.key)) continue;
        if (t >= w.end) continue;
        const isBlocked = blocked.has(w.key) && w.opensAt <= t;
        if (w.opensAt <= t && !isBlocked) continue;
        if (!best || w.opensAt < best.opensAt) best = w;
      }
      if (!best) return null;
      return describe(best, {
        endsAt: best.end,
        renewAt: best.renewAt,
        blocked: blocked.has(best.key) && best.opensAt <= t
      });
    },
    /**
     * F1 `SessionStatus.Status` for an F1 session key (the engine's
     * SESSION_STATUS message). Finalised / Ends closes the window 10 min later.
     * @param {string} sessionKey
     * @param {string} status
     */
    noteSessionStatus(sessionKey, status) {
      if (!active || typeof status !== 'string' || !status)
        return Promise.resolve();
      const { w, st } = active;
      const key = String(sessionKey ?? '');
      const t = now();
      if (FINAL.has(status)) {
        if (st.live.has(key) || t >= w.scheduledEnd) {
          const closeAt = t + FINAL_CLOSE_DELAY_MS;
          if (st.closeAt === null || closeAt < st.closeAt) st.closeAt = closeAt;
        }
      } else {
        st.live.add(key);
      }
      st.last.set(key, status);
      return reevaluate();
    }
  };
}
