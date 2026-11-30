import { describe, test, expect } from 'bun:test';
import {
  computeWindow,
  createLiveScheduler,
  sessionRule,
  KILL_BLOCKED_RECHECK_MS,
  KILL_RECHECK_MS,
  MAX_TIMER_MS
} from './scheduler.mjs';

const MIN = 60_000;
const HOUR = 60 * MIN;
const at = (iso) => Date.parse(iso);

const session = (kind, startsAt, extra = {}) => ({
  key: `2026_24_${kind}_${startsAt}`,
  kind,
  year: 2026,
  round: 24,
  gp: 'Abu Dhabi Grand Prix',
  startsAt,
  ...extra
});

const FP1 = session('practice', '2026-12-04T09:30:00Z');
const QUALI = session('qualifying', '2026-12-05T14:00:00Z');
const SPRINT_Q = session('sprint-qualifying', '2026-12-04T13:30:00Z');
const SPRINT = session('sprint', '2026-12-05T10:00:00Z');
const RACE = session('race', '2026-12-06T13:00:00Z');

/** Virtual clock + timers; `advanceTo` fires due timers in order. */
function virtualClock(startIso) {
  const clock = { t: at(startIso) };
  let seq = 0;
  /** @type {{ id: number, at: number, fn: () => void, ms: number }[]} */
  const timers = [];
  const delays = [];
  const flush = async () => {
    for (let i = 0; i < 20; i += 1) await new Promise((r) => setImmediate(r));
  };
  return {
    clock,
    delays,
    now: () => clock.t,
    setTimer: (fn, ms) => {
      const timer = { id: ++seq, at: clock.t + ms, fn, ms };
      timers.push(timer);
      delays.push(ms);
      return timer.id;
    },
    clearTimer: (id) => {
      const i = timers.findIndex((x) => x.id === id);
      if (i >= 0) timers.splice(i, 1);
    },
    pending: () => timers.length,
    flush,
    async advanceTo(target) {
      const end = typeof target === 'string' ? at(target) : target;
      for (;;) {
        timers.sort((a, b) => a.at - b.at || a.id - b.id);
        const next = timers[0];
        if (!next || next.at > end) break;
        timers.shift();
        clock.t = Math.max(clock.t, next.at);
        next.fn();
        await flush();
      }
      clock.t = end;
      await flush();
    }
  };
}

function harness(startIso, sessions, { enabled = true } = {}) {
  const vc = virtualClock(startIso);
  const events = [];
  const ks = { enabled, checks: 0 };
  const killSwitch = {
    check: async () => {
      ks.checks += 1;
      return { enabled: ks.enabled, minProtocol: 1 };
    }
  };
  const list = { sessions };
  const scheduler = createLiveScheduler({
    getSessions: () => list.sessions,
    now: vc.now,
    setTimer: vc.setTimer,
    clearTimer: vc.clearTimer,
    killSwitch,
    onWindowStart: (s, endsAt) =>
      events.push({ type: 'start', key: s.key, endsAt, t: vc.clock.t }),
    onWindowEnd: (s, reason) =>
      events.push({ type: 'end', key: s.key, reason, t: vc.clock.t }),
    onWindowExtended: (s, endsAt) =>
      events.push({ type: 'extend', key: s.key, endsAt, t: vc.clock.t }),
    onRenewDue: (s) => events.push({ type: 'renew', key: s.key, t: vc.clock.t })
  });
  const of = (type) => events.filter((e) => e.type === type);
  return { vc, events, ks, list, scheduler, of };
}

describe('sessionRule', () => {
  test('maps feed and reminder kind names; unknown → practice', () => {
    expect(sessionRule('race')).toBe('race');
    expect(sessionRule('sprint')).toBe('sprint');
    expect(sessionRule('qualifying')).toBe('qualifying');
    expect(sessionRule('sprint-qualifying')).toBe('sprint-qualifying');
    expect(sessionRule('sprintQualifying')).toBe('sprint-qualifying');
    expect(sessionRule('practice')).toBe('practice');
    expect(sessionRule('fp1')).toBe('practice');
    expect(sessionRule('testing')).toBe('practice');
    expect(sessionRule(undefined)).toBe('practice');
  });
});

describe('computeWindow', () => {
  test('race and sprint: start − 15 min … start + 4 h', () => {
    for (const s of [RACE, SPRINT]) {
      const w = computeWindow(s);
      const start = at(s.startsAt);
      expect(w.opensAt).toBe(start - 15 * MIN);
      expect(w.end).toBe(start + 4 * HOUR);
      expect(w.maxEnd).toBe(start + 4 * HOUR);
      expect(w.extendable).toBe(false);
    }
  });

  test('qualifying: 60 min + 30, extendable to start + 4 h', () => {
    const w = computeWindow(QUALI);
    const start = at(QUALI.startsAt);
    expect(w.opensAt).toBe(start - 15 * MIN);
    expect(w.end).toBe(start + 90 * MIN);
    expect(w.maxEnd).toBe(start + 4 * HOUR);
    expect(w.extendable).toBe(true);
  });

  test('sprint qualifying: 45 min + 30', () => {
    const w = computeWindow(SPRINT_Q);
    expect(w.end).toBe(at(SPRINT_Q.startsAt) + 75 * MIN);
    expect(w.extendable).toBe(true);
  });

  test('practice: 60 min + 30, not extendable', () => {
    const w = computeWindow(FP1);
    expect(w.end).toBe(at(FP1.startsAt) + 90 * MIN);
    expect(w.maxEnd).toBe(w.end);
    expect(w.extendable).toBe(false);
  });

  test('a feed endsAt is used (+30 min); a nonsensical one is ignored', () => {
    const long = session('practice', '2026-02-20T07:00:00Z', {
      endsAt: '2026-02-20T16:00:00Z'
    });
    expect(computeWindow(long).end).toBe(at('2026-02-20T16:30:00Z'));
    const backwards = session('practice', '2026-02-20T07:00:00Z', {
      endsAt: '2026-02-20T06:00:00Z'
    });
    expect(computeWindow(backwards).end).toBe(at('2026-02-20T08:30:00Z'));
  });

  test('renewal is due 2 h before the window opens', () => {
    const w = computeWindow(RACE);
    expect(w.renewAt).toBe(at(RACE.startsAt) - 15 * MIN - 2 * HOUR);
  });

  test('unusable sessions → null', () => {
    expect(computeWindow(null)).toBeNull();
    expect(computeWindow({ kind: 'race', startsAt: RACE.startsAt })).toBeNull();
    expect(
      computeWindow({ key: 'x', kind: 'race', startsAt: 'soon' })
    ).toBeNull();
  });
});

describe('createLiveScheduler', () => {
  test('opens at start − 15 min and ends at the hard stop', async () => {
    const h = harness('2026-12-06T08:00:00Z', [RACE]);
    await h.scheduler.start();
    expect(h.of('start')).toHaveLength(0);
    expect(h.scheduler.nextWindow()).toMatchObject({
      key: RACE.key,
      opensAt: at('2026-12-06T12:45:00Z')
    });
    await h.vc.advanceTo('2026-12-06T12:44:59Z');
    expect(h.of('start')).toHaveLength(0);
    await h.vc.advanceTo('2026-12-06T12:45:00Z');
    expect(h.of('start')).toEqual([
      {
        type: 'start',
        key: RACE.key,
        endsAt: at('2026-12-06T17:00:00Z'),
        t: at('2026-12-06T12:45:00Z')
      }
    ]);
    expect(h.scheduler.currentWindow()).toMatchObject({ key: RACE.key });
    await h.vc.advanceTo('2026-12-06T17:00:00Z');
    expect(h.of('end')).toEqual([
      {
        type: 'end',
        key: RACE.key,
        reason: 'ended',
        t: at('2026-12-06T17:00:00Z')
      }
    ]);
    expect(h.scheduler.currentWindow()).toBeNull();
    await h.scheduler.reevaluate();
    expect(h.of('start')).toHaveLength(1);
  });

  test('started mid-window: connects at once', async () => {
    const h = harness('2026-12-04T10:05:00Z', [FP1]);
    await h.scheduler.start();
    expect(h.of('start')).toEqual([
      expect.objectContaining({
        key: FP1.key,
        endsAt: at('2026-12-04T11:00:00Z')
      })
    ]);
  });

  test('started after the window: nothing happens', async () => {
    const h = harness('2026-12-04T11:00:00Z', [FP1]);
    await h.scheduler.start();
    expect(h.events).toHaveLength(0);
    expect(h.scheduler.nextWindow()).toBeNull();
  });

  test('Finalised closes the window 10 min later; Ends does not push it back', async () => {
    const h = harness('2026-12-04T09:00:00Z', [FP1]);
    await h.scheduler.start();
    await h.vc.advanceTo('2026-12-04T09:15:00Z');
    expect(h.of('start')).toHaveLength(1);
    const f1Key = '2026_2026-12-06_Abu_Dhabi_Grand_Prix_2026-12-04_Practice_1';
    await h.scheduler.noteSessionStatus(f1Key, 'Inactive');
    await h.vc.advanceTo('2026-12-04T09:30:00Z');
    await h.scheduler.noteSessionStatus(f1Key, 'Started');
    await h.vc.advanceTo('2026-12-04T10:31:00Z');
    await h.scheduler.noteSessionStatus(f1Key, 'Finalised');
    expect(h.scheduler.currentWindow()).toMatchObject({
      endsAt: at('2026-12-04T10:41:00Z'),
      closing: true
    });
    await h.vc.advanceTo('2026-12-04T10:35:00Z');
    await h.scheduler.noteSessionStatus(f1Key, 'Ends');
    await h.vc.advanceTo('2026-12-04T10:40:59Z');
    expect(h.of('end')).toHaveLength(0);
    await h.vc.advanceTo('2026-12-04T10:41:00Z');
    expect(h.of('end')).toEqual([
      expect.objectContaining({
        reason: 'finalised',
        t: at('2026-12-04T10:41:00Z')
      })
    ]);
    // A Finalised-closed window never reopens (resume, schedule refresh).
    await h.scheduler.reevaluate();
    expect(h.of('start')).toHaveLength(1);
  });

  test("a stale Finalised / Ends of the previous session doesn't close the window", async () => {
    const h = harness('2026-12-04T13:15:00Z', [SPRINT_Q]);
    await h.scheduler.start();
    expect(h.of('start')).toHaveLength(1);
    await h.scheduler.noteSessionStatus('2026_…_Practice_1', 'Ends');
    await h.scheduler.noteSessionStatus('2026_…_Practice_1', 'Finalised');
    expect(h.scheduler.currentWindow().closing).toBe(false);
    await h.vc.advanceTo('2026-12-04T13:40:00Z');
    expect(h.of('end')).toHaveLength(0);
  });

  test('late join after the session ended: Finalised still closes it', async () => {
    const h = harness('2026-12-04T10:32:00Z', [FP1]);
    await h.scheduler.start();
    await h.scheduler.noteSessionStatus('fp1', 'Finalised');
    await h.vc.advanceTo('2026-12-04T10:42:00Z');
    expect(h.of('end')).toEqual([
      expect.objectContaining({ reason: 'finalised' })
    ]);
  });

  test('qualifying without status news ends exactly at end + 30 min', async () => {
    const h = harness('2026-12-05T13:00:00Z', [QUALI]);
    await h.scheduler.start();
    await h.vc.advanceTo('2026-12-05T15:30:00Z');
    expect(h.of('extend')).toHaveLength(0);
    expect(h.of('end')).toEqual([
      expect.objectContaining({
        reason: 'ended',
        t: at('2026-12-05T15:30:00Z')
      })
    ]);
  });

  test('qualifying still running at its end is extended, then closes on Finalised', async () => {
    const h = harness('2026-12-05T13:50:00Z', [QUALI]);
    await h.scheduler.start();
    await h.scheduler.noteSessionStatus('q', 'Started');
    await h.vc.advanceTo('2026-12-05T15:00:00Z');
    await h.scheduler.noteSessionStatus('q', 'Aborted'); // red flag
    await h.vc.advanceTo('2026-12-05T15:30:00Z');
    expect(h.of('end')).toHaveLength(0);
    expect(h.of('extend')).toEqual([
      expect.objectContaining({
        key: QUALI.key,
        endsAt: at('2026-12-05T18:00:00Z')
      })
    ]);
    expect(h.scheduler.currentWindow()).toMatchObject({ extended: true });
    await h.scheduler.noteSessionStatus('q', 'Started');
    await h.vc.advanceTo('2026-12-05T16:10:00Z');
    await h.scheduler.noteSessionStatus('q', 'Finished');
    await h.scheduler.noteSessionStatus('q', 'Finalised');
    await h.vc.advanceTo('2026-12-05T16:20:00Z');
    expect(h.of('end')).toEqual([
      expect.objectContaining({
        reason: 'finalised',
        t: at('2026-12-05T16:20:00Z')
      })
    ]);
  });

  test('practice is never extended', async () => {
    const h = harness('2026-12-04T09:20:00Z', [FP1]);
    await h.scheduler.start();
    await h.scheduler.noteSessionStatus('fp1', 'Started');
    await h.vc.advanceTo('2026-12-04T11:00:00Z');
    expect(h.of('extend')).toHaveLength(0);
    expect(h.of('end')).toEqual([expect.objectContaining({ reason: 'ended' })]);
  });

  test('renewal fires 2 h before the window, once', async () => {
    const h = harness('2026-12-06T06:00:00Z', [RACE]);
    await h.scheduler.start();
    await h.vc.advanceTo('2026-12-06T10:44:59Z');
    expect(h.of('renew')).toHaveLength(0);
    await h.vc.advanceTo('2026-12-06T10:45:00Z');
    expect(h.of('renew')).toEqual([
      { type: 'renew', key: RACE.key, t: at('2026-12-06T10:45:00Z') }
    ]);
    await h.scheduler.reevaluate();
    await h.vc.advanceTo('2026-12-06T13:00:00Z');
    expect(h.of('renew')).toHaveLength(1);
  });

  test('started inside the 2 h lead (or mid-window): renewal fires at once, before the start', async () => {
    const h = harness('2026-12-06T12:00:00Z', [RACE]);
    await h.scheduler.start();
    expect(h.of('renew')).toHaveLength(1);
    const late = harness('2026-12-06T14:00:00Z', [RACE]);
    await late.scheduler.start();
    expect(late.events.map((e) => e.type)).toEqual(['renew', 'start']);
  });

  test('kill switch off before the window: skipped, re-checked, starts when back on', async () => {
    const h = harness('2026-12-06T12:00:00Z', [RACE], { enabled: false });
    await h.scheduler.start();
    await h.vc.advanceTo('2026-12-06T12:45:00Z');
    expect(h.of('start')).toHaveLength(0);
    expect(h.scheduler.nextWindow()).toMatchObject({
      key: RACE.key,
      blocked: true
    });
    await h.vc.advanceTo(at('2026-12-06T12:45:00Z') + KILL_BLOCKED_RECHECK_MS);
    expect(h.ks.checks).toBe(2);
    h.ks.enabled = true;
    await h.vc.advanceTo(
      at('2026-12-06T12:45:00Z') + 2 * KILL_BLOCKED_RECHECK_MS
    );
    expect(h.of('start')).toHaveLength(1);
    expect(h.scheduler.nextWindow()).toBeNull();
  });

  test('kill switch turned off mid-window: ends within 15 min, restarts when back on', async () => {
    const h = harness('2026-12-06T12:45:00Z', [RACE]);
    await h.scheduler.start();
    expect(h.of('start')).toHaveLength(1);
    h.ks.enabled = false;
    await h.vc.advanceTo(at('2026-12-06T12:45:00Z') + KILL_RECHECK_MS - 1);
    expect(h.of('end')).toHaveLength(0);
    await h.vc.advanceTo(at('2026-12-06T12:45:00Z') + KILL_RECHECK_MS);
    expect(h.of('end')).toEqual([
      expect.objectContaining({ reason: 'kill-switch' })
    ]);
    h.ks.enabled = true;
    await h.vc.advanceTo(
      at('2026-12-06T12:45:00Z') + KILL_RECHECK_MS + KILL_BLOCKED_RECHECK_MS
    );
    expect(h.of('start')).toHaveLength(2);
  });

  test('a throwing kill switch fails open', async () => {
    const vc = virtualClock('2026-12-06T13:00:00Z');
    const starts = [];
    const scheduler = createLiveScheduler({
      getSessions: () => [RACE],
      now: vc.now,
      setTimer: vc.setTimer,
      clearTimer: vc.clearTimer,
      killSwitch: {
        check: async () => {
          throw new Error('boom');
        }
      },
      onWindowStart: (s) => starts.push(s.key)
    });
    await scheduler.start();
    expect(starts).toEqual([RACE.key]);
  });

  test('stop() during the kill-switch check: no start afterwards', async () => {
    const vc = virtualClock('2026-12-06T13:00:00Z');
    const starts = [];
    let release;
    const scheduler = createLiveScheduler({
      getSessions: () => [RACE],
      now: vc.now,
      setTimer: vc.setTimer,
      clearTimer: vc.clearTimer,
      killSwitch: {
        check: () =>
          new Promise((resolve) => {
            release = () => resolve({ enabled: true, minProtocol: 1 });
          })
      },
      onWindowStart: (s) => starts.push(s.key)
    });
    const first = scheduler.start();
    await vc.flush();
    scheduler.stop();
    release();
    await first;
    expect(starts).toEqual([]);
    expect(vc.pending()).toBe(0);
  });

  test('concurrent reevaluate() calls start a window once', async () => {
    const h = harness('2026-12-06T13:00:00Z', [RACE]);
    await Promise.all([
      h.scheduler.start(),
      h.scheduler.reevaluate(),
      h.scheduler.reevaluate()
    ]);
    expect(h.of('start')).toHaveLength(1);
  });

  test('stop() ends the window with "stopped"; start() again mid-window reconnects', async () => {
    const h = harness('2026-12-06T13:00:00Z', [RACE]);
    await h.scheduler.start();
    h.scheduler.stop();
    expect(h.of('end')).toEqual([
      expect.objectContaining({ reason: 'stopped' })
    ]);
    expect(h.vc.pending()).toBe(0);
    await h.scheduler.start(); // the user turns the switch back on
    expect(h.of('start')).toHaveLength(2);
  });

  test('timers never wait longer than 6 h', async () => {
    const h = harness('2026-11-29T12:00:00Z', [RACE]);
    await h.scheduler.start();
    await h.vc.advanceTo('2026-12-06T12:45:00Z');
    expect(h.vc.delays.length).toBeGreaterThan(20);
    expect(Math.max(...h.vc.delays)).toBeLessThanOrEqual(MAX_TIMER_MS);
    expect(h.of('renew')).toHaveLength(1);
    expect(h.of('start')).toEqual([
      expect.objectContaining({ t: at('2026-12-06T12:45:00Z') })
    ]);
  });

  test('no sessions: one 6 h re-plan timer', async () => {
    const h = harness('2026-11-29T12:00:00Z', []);
    await h.scheduler.start();
    expect(h.vc.delays).toEqual([MAX_TIMER_MS]);
  });

  test('a wall-clock jump into a window is caught by reevaluate() (resume)', async () => {
    const h = harness('2026-12-01T12:00:00Z', [RACE]);
    await h.scheduler.start();
    h.vc.clock.t = at('2026-12-06T14:00:00Z'); // the laptop slept for days
    await h.scheduler.reevaluate();
    expect(h.of('start')).toEqual([
      expect.objectContaining({
        key: RACE.key,
        endsAt: at('2026-12-06T17:00:00Z')
      })
    ]);
  });

  test('a wall-clock jump past the window end closes it at the next wake-up', async () => {
    const h = harness('2026-12-06T13:00:00Z', [RACE]);
    await h.scheduler.start();
    h.vc.clock.t = at('2026-12-06T18:00:00Z');
    await h.scheduler.reevaluate();
    expect(h.of('end')).toEqual([expect.objectContaining({ reason: 'ended' })]);
  });

  test('overlapping windows: the next window takes over ("next-window")', async () => {
    // Sprint 10:00 (hard stop 14:00) and qualifying 14:00 (opens 13:45).
    const h = harness('2026-12-05T09:45:00Z', [SPRINT, QUALI]);
    await h.scheduler.start();
    expect(h.of('start')).toEqual([
      expect.objectContaining({ key: SPRINT.key })
    ]);
    await h.vc.advanceTo('2026-12-05T13:45:00Z');
    expect(
      h.events
        .filter((e) => e.type !== 'renew')
        .map((e) => [e.type, e.key, e.reason])
    ).toEqual([
      ['start', SPRINT.key, undefined],
      ['end', SPRINT.key, 'next-window'],
      ['start', QUALI.key, undefined]
    ]);
    expect(h.scheduler.currentWindow()).toMatchObject({ key: QUALI.key });
  });

  test('the active window survives the schedule losing it', async () => {
    const h = harness('2026-12-06T13:00:00Z', [RACE]);
    await h.scheduler.start();
    h.list.sessions = [];
    await h.scheduler.reevaluate();
    expect(h.of('end')).toHaveLength(0);
    await h.vc.advanceTo('2026-12-06T17:00:00Z');
    expect(h.of('end')).toEqual([expect.objectContaining({ reason: 'ended' })]);
  });

  test('statuses outside a window are ignored', async () => {
    const h = harness('2026-12-06T08:00:00Z', [RACE]);
    await h.scheduler.start();
    await h.scheduler.noteSessionStatus('x', 'Finalised');
    await h.vc.advanceTo('2026-12-06T13:00:00Z');
    expect(h.scheduler.currentWindow()).toMatchObject({ closing: false });
  });
});
