import { describe, test, expect } from 'bun:test';
import {
  copyNotifyPatch,
  copyNotifyReply,
  createDesktopSessionShow,
  createFileNotifiedMemory,
  createSessionNotifyScheduler,
  defaultNotifySettings,
  isHomeUrl,
  normalizeNotifySettings,
  notifyMenuItem,
  notifyKindOf,
  NOTIFY_IDLE_RECHECK_MS,
  NOTIFY_LATE_MS,
  NOTIFY_MAX_TIMER_MS,
  patchNotifySettings,
  planSessionNotifications,
  sessionStartNotice
} from './session-notify.mjs';

const MIN = 60_000;
const HOUR = 60 * MIN;
const at = (iso) => Date.parse(iso);

const session = (kind, startsAt) => ({
  key: `2026_24_${kind}`,
  kind,
  year: 2026,
  round: 24,
  gp: 'Abu Dhabi Grand Prix',
  startsAt
});

const FP1 = session('practice-1', '2026-12-04T09:30:00Z');
const SPRINT_Q = session('sprint-qualifying', '2026-12-04T13:30:00Z');
const SPRINT = session('sprint', '2026-12-05T10:00:00Z');
const QUALI = session('qualifying', '2026-12-05T14:00:00Z');
const RACE = session('race', '2026-12-06T13:00:00Z');
const ALL = [FP1, SPRINT_Q, SPRINT, QUALI, RACE];

const ON = { ...defaultNotifySettings(), enabled: true };

/** Virtual clock + timers; `advanceTo` fires due timers in order. */
function virtualClock(startIso) {
  const clock = { t: at(startIso) };
  let seq = 0;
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
      const timer = { id: ++seq, at: clock.t + ms, fn };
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

function harness(
  startIso,
  { sessions = ALL, settings = ON, kill = true } = {}
) {
  const vc = virtualClock(startIso);
  const shown = [];
  const state = { settings, kill, checks: 0 };
  const notifier = createSessionNotifyScheduler({
    getSessions: () => sessions,
    getSettings: () => state.settings,
    show: (s) => {
      shown.push({ key: s.key, at: vc.clock.t });
      return 'shown';
    },
    killSwitch: {
      check: async () => {
        state.checks += 1;
        return { enabled: state.kill };
      }
    },
    now: vc.now,
    setTimer: vc.setTimer,
    clearTimer: vc.clearTimer
  });
  return { vc, shown, state, notifier };
}

describe('settings', () => {
  test('defaults: master off, race + sprint + qualifying on', () => {
    expect(defaultNotifySettings()).toEqual({
      enabled: false,
      race: true,
      sprint: true,
      qualifying: true,
      sprintQualifying: false,
      practice: false
    });
  });

  test('normalize keeps booleans only', () => {
    expect(
      normalizeNotifySettings({ enabled: true, practice: 'yes', race: false })
    ).toEqual({ ...defaultNotifySettings(), enabled: true, race: false });
    expect(normalizeNotifySettings(null)).toEqual(defaultNotifySettings());
    expect(normalizeNotifySettings([true])).toEqual(defaultNotifySettings());
  });

  test('patch: known boolean fields only', () => {
    const base = defaultNotifySettings();
    expect(patchNotifySettings(base, { practice: true })).toEqual({
      ok: true,
      settings: { ...base, practice: true }
    });
    expect(patchNotifySettings(base, { practice: 1 }).ok).toBe(false);
    expect(patchNotifySettings(base, { testing: true }).ok).toBe(false);
    expect(patchNotifySettings(base, {}).ok).toBe(false);
    expect(patchNotifySettings(base, null).ok).toBe(false);
  });

  test('schedule kinds map to the five switches', () => {
    expect(notifyKindOf('practice-2')).toBe('practice');
    expect(notifyKindOf('sprint-qualifying')).toBe('sprintQualifying');
    expect(notifyKindOf('sprint')).toBe('sprint');
    expect(notifyKindOf('qualifying')).toBe('qualifying');
    expect(notifyKindOf('race')).toBe('race');
  });

  test('notice text', () => {
    expect(sessionStartNotice(RACE)).toEqual({
      title: 'TracingInsights',
      body: 'Abu Dhabi Grand Prix · Race is starting'
    });
    expect(sessionStartNotice(FP1).body).toBe(
      'Abu Dhabi Grand Prix · Practice 1 is starting'
    );
  });
});

describe('planSessionNotifications', () => {
  const none = { has: () => false };

  test('master off → nothing', () => {
    const p = planSessionNotifications({
      sessions: ALL,
      settings: defaultNotifySettings(),
      now: at(RACE.startsAt),
      notified: none
    });
    expect(p).toEqual({ due: [], nextAt: null });
  });

  test('next start skips switched-off types', () => {
    const p = planSessionNotifications({
      sessions: ALL,
      settings: ON,
      now: at('2026-12-04T00:00:00Z'),
      notified: none
    });
    // FP1 and sprint qualifying are off by default
    expect(p.nextAt).toBe(at(SPRINT.startsAt));
  });

  test('a start more than NOTIFY_LATE_MS ago is not due', () => {
    const p = planSessionNotifications({
      sessions: [RACE],
      settings: ON,
      now: at(RACE.startsAt) + NOTIFY_LATE_MS + 1,
      notified: none
    });
    expect(p.due).toEqual([]);
  });
});

describe('createSessionNotifyScheduler', () => {
  test('one notification at each wanted start, none for practice', async () => {
    const { vc, shown, notifier } = harness('2026-12-04T00:00:00Z');
    await notifier.start();
    await vc.advanceTo('2026-12-07T00:00:00Z');
    expect(shown).toEqual([
      { key: SPRINT.key, at: at(SPRINT.startsAt) },
      { key: QUALI.key, at: at(QUALI.startsAt) },
      { key: RACE.key, at: at(RACE.startsAt) }
    ]);
    notifier.stop();
  });

  test('timers never wait longer than 6 h', async () => {
    const { vc, notifier } = harness('2026-12-01T00:00:00Z');
    await notifier.start();
    expect(Math.max(...vc.delays)).toBeLessThanOrEqual(NOTIFY_MAX_TIMER_MS);
    notifier.stop();
  });

  test('practice on → practice notifies too', async () => {
    const { vc, shown, notifier } = harness('2026-12-04T00:00:00Z', {
      settings: { ...ON, practice: true, sprintQualifying: true }
    });
    await notifier.start();
    await vc.advanceTo('2026-12-04T14:00:00Z');
    expect(shown.map((s) => s.key)).toEqual([FP1.key, SPRINT_Q.key]);
    notifier.stop();
  });

  test('master off → no timer, no notification', async () => {
    const { vc, shown, notifier } = harness('2026-12-04T00:00:00Z', {
      settings: defaultNotifySettings()
    });
    await notifier.start();
    expect(vc.pending()).toBe(0);
    await vc.advanceTo('2026-12-07T00:00:00Z');
    expect(shown).toEqual([]);
    notifier.stop();
  });

  test('master off: the schedule is never read (no fetch for people who did not opt in)', async () => {
    let reads = 0;
    const notifier = createSessionNotifyScheduler({
      getSessions: () => {
        reads += 1;
        return ALL;
      },
      getSettings: () => defaultNotifySettings(),
      show: () => 'shown',
      now: () => at('2026-12-04T00:00:00Z'),
      setTimer: () => 0,
      clearTimer: () => {}
    });
    await notifier.start();
    await notifier.reevaluate();
    expect(reads).toBe(0);
    notifier.stop();
  });

  test('switching on later plans from then', async () => {
    const { vc, shown, state, notifier } = harness('2026-12-04T00:00:00Z', {
      settings: defaultNotifySettings()
    });
    await notifier.start();
    state.settings = ON;
    await notifier.reevaluate();
    await vc.advanceTo('2026-12-06T14:00:00Z');
    expect(shown.map((s) => s.key)).toEqual([SPRINT.key, QUALI.key, RACE.key]);
    notifier.stop();
  });

  test('kill switch off → nothing shown, and not shown late either', async () => {
    const { vc, shown, state, notifier } = harness('2026-12-06T12:00:00Z', {
      kill: false
    });
    await notifier.start();
    await vc.advanceTo(at(RACE.startsAt) + MIN);
    expect(shown).toEqual([]);
    expect(state.checks).toBeGreaterThan(0);
    state.kill = true;
    await notifier.reevaluate();
    expect(shown).toEqual([]);
    notifier.stop();
  });

  test('the kill switch is asked only when something is due', async () => {
    const { vc, state, notifier } = harness('2026-12-06T08:00:00Z');
    await notifier.start();
    await vc.advanceTo('2026-12-06T12:59:00Z');
    expect(state.checks).toBe(0);
    await vc.advanceTo('2026-12-06T13:00:00Z');
    expect(state.checks).toBe(1);
    notifier.stop();
  });

  test('starting a few minutes late still notifies; mid-race does not', async () => {
    const late = harness(new Date(at(RACE.startsAt) + 3 * MIN).toISOString());
    await late.notifier.start();
    expect(late.shown.map((s) => s.key)).toEqual([RACE.key]);
    late.notifier.stop();

    const mid = harness(new Date(at(RACE.startsAt) + HOUR).toISOString());
    await mid.notifier.start();
    expect(mid.shown).toEqual([]);
    mid.notifier.stop();
  });

  test('a wake-up after sleep past the grace shows nothing', async () => {
    const { vc, shown, notifier } = harness('2026-12-06T12:00:00Z');
    await notifier.start();
    // the machine slept through the start: the clock jumps, no timer ran
    vc.clock.t = at(RACE.startsAt) + 30 * MIN;
    await notifier.reevaluate();
    expect(shown).toEqual([]);
    notifier.stop();
  });

  test('re-evaluating never repeats a notification', async () => {
    const { vc, shown, notifier } = harness('2026-12-06T12:50:00Z');
    await notifier.start();
    await vc.advanceTo('2026-12-06T13:01:00Z');
    await notifier.reevaluate();
    await notifier.reevaluate();
    expect(shown.length).toBe(1);
    notifier.stop();
  });

  test('a schedule that arrives later is picked up within the idle re-check', async () => {
    const vc = virtualClock('2026-12-06T08:00:00Z');
    const shown = [];
    let sessions = [];
    const notifier = createSessionNotifyScheduler({
      getSessions: () => sessions,
      getSettings: () => ON,
      show: (s) => {
        shown.push(s.key);
        return 'shown';
      },
      now: vc.now,
      setTimer: vc.setTimer,
      clearTimer: vc.clearTimer
    });
    await notifier.start();
    expect(vc.delays).toEqual([NOTIFY_IDLE_RECHECK_MS]);
    sessions = [RACE];
    await vc.advanceTo('2026-12-06T13:00:00Z');
    expect(shown).toEqual([RACE.key]);
    notifier.stop();
  });

  test('stop() clears the timer', async () => {
    const { vc, shown, notifier } = harness('2026-12-06T12:00:00Z');
    await notifier.start();
    expect(vc.pending()).toBe(1);
    notifier.stop();
    expect(vc.pending()).toBe(0);
    await vc.advanceTo('2026-12-06T14:00:00Z');
    expect(shown).toEqual([]);
  });
});

describe('createDesktopSessionShow', () => {
  function fakeNotification({ supported = true } = {}) {
    const created = [];
    class FakeNotification {
      static isSupported() {
        return supported;
      }
      constructor(options) {
        this.options = options;
        this.handlers = {};
        this.shown = false;
        created.push(this);
      }
      on(event, fn) {
        this.handlers[event] = fn;
      }
      show() {
        this.shown = true;
      }
    }
    return { FakeNotification, created };
  }

  test('shows the notice; a click focuses the main window on /', () => {
    const { FakeNotification, created } = fakeNotification();
    const focused = [];
    const show = createDesktopSessionShow({
      Notification: FakeNotification,
      focusMain: (path) => focused.push(path)
    });
    expect(show(RACE)).toBe('shown');
    expect(created[0].options.body).toBe(
      'Abu Dhabi Grand Prix · Race is starting'
    );
    expect(created[0].shown).toBe(true);
    created[0].handlers.click();
    expect(focused).toEqual(['/']);
  });

  test('a click on the dashboard already showing does not reload it (V3 m17)', () => {
    const { FakeNotification, created } = fakeNotification();
    const focused = [];
    let url = 'https://tracinginsights.com/de/';
    const show = createDesktopSessionShow({
      Notification: FakeNotification,
      focusMain: (...args) => focused.push(args),
      currentMainUrl: () => url
    });
    show(RACE);
    created[0].handlers.click();
    expect(focused).toEqual([[]]);
    url = 'https://tracinginsights.com/stats/drivers/';
    show(RACE);
    created[1].handlers.click();
    expect(focused).toEqual([[], ['/']]);
  });

  test('the app-wide notifications switch off → off', () => {
    const { FakeNotification, created } = fakeNotification();
    const show = createDesktopSessionShow({
      Notification: FakeNotification,
      focusMain: () => {},
      getAppSettings: () => ({ notifications: false })
    });
    expect(show(RACE)).toBe('off');
    expect(created.length).toBe(0);
  });

  test('unsupported platform', () => {
    const { FakeNotification } = fakeNotification({ supported: false });
    const show = createDesktopSessionShow({
      Notification: FakeNotification,
      focusMain: () => {}
    });
    expect(show(RACE)).toBe('unsupported');
  });
});

describe('notifyMenuItem', () => {
  test('master + five types; types greyed out while the master is off', () => {
    const patches = [];
    const item = notifyMenuItem(defaultNotifySettings(), {
      onChange: (p) => patches.push(p)
    });
    expect(item.label).toBe('Session start notifications');
    const checks = item.submenu.filter((i) => i.type === 'checkbox');
    expect(checks.map((i) => [i.label, i.checked, i.enabled])).toEqual([
      ['Notify me when a session starts', false, undefined],
      ['Race', true, false],
      ['Sprint', true, false],
      ['Qualifying', true, false],
      ['Sprint Qualifying', false, false],
      ['Practice', false, false]
    ]);
    // Electron flips `checked` before calling click
    checks[0].click({ checked: true });
    checks[5].click({ checked: true });
    expect(patches).toEqual([{ enabled: true }, { practice: true }]);
  });

  test('says so when the app-wide notifications are off', () => {
    const item = notifyMenuItem(ON, {
      appNotifications: false,
      onChange: () => {}
    });
    expect(item.submenu.at(-1)).toEqual({
      label: 'Notifications are off in the app settings (Pets…)',
      enabled: false
    });
    expect(item.submenu.find((i) => i.label === 'Race').enabled).toBe(true);
  });
});

describe('IPC copies', () => {
  test('copyNotifyPatch keeps known boolean fields only', () => {
    expect(
      copyNotifyPatch({ enabled: true, practice: 'x', evil: true, race: false })
    ).toEqual({ enabled: true, race: false });
    expect(copyNotifyPatch({ practice: 1 })).toBe(null);
    expect(copyNotifyPatch(null)).toBe(null);
    expect(copyNotifyPatch([true])).toBe(null);
    expect(copyNotifyPatch(Object.create({ enabled: true }))).toBe(null);
  });

  test('copyNotifyReply rebuilds the reply', () => {
    expect(
      copyNotifyReply({
        ok: true,
        settings: { ...ON, path: '/x' },
        appNotifications: false,
        extra: 1
      })
    ).toEqual({ ok: true, settings: ON, appNotifications: false });
    expect(copyNotifyReply({ ok: false, error: 'invalid-settings' })).toEqual({
      ok: false,
      error: 'invalid-settings'
    });
    expect(copyNotifyReply({ ok: false, error: 'Bad /path' })).toEqual({
      ok: false,
      error: 'failed'
    });
  });
});

describe('isHomeUrl (V3 m17)', () => {
  test('the dashboard: / and the translated homepages', () => {
    for (const url of [
      'https://tracinginsights.com/',
      'https://tracinginsights.com/de/',
      'https://tracinginsights.com/ja',
      'http://localhost:5173/?x=1'
    ]) {
      expect(isHomeUrl(url)).toBe(true);
    }
    for (const url of [
      'https://tracinginsights.com/stats/',
      'https://tracinginsights.com/live/panel/tower',
      'https://tracinginsights.com/desktop/ask',
      'about:blank',
      '',
      null,
      undefined,
      'not a url'
    ]) {
      expect(isHomeUrl(url)).toBe(false);
    }
  });
});

describe('createFileNotifiedMemory (V3 m16)', () => {
  function fakeFs() {
    const files = new Map();
    return {
      files,
      readFileSync(path) {
        if (!files.has(path)) throw new Error('ENOENT');
        return files.get(path);
      },
      writeFileSync(path, data) {
        files.set(path, data);
      },
      renameSync(from, to) {
        files.set(to, files.get(from));
        files.delete(from);
      }
    };
  }

  test('a notice shown before a restart is not shown again after it', async () => {
    const fs = fakeFs();
    const start = at('2026-12-06T13:00:00Z');
    const first = createFileNotifiedMemory({
      path: '/u/notified.json',
      fs,
      now: () => start
    });
    await first.load();
    expect(first.has(RACE.key)).toBe(false);
    first.add(RACE.key, start);
    expect([...fs.files.keys()]).toEqual(['/u/notified.json']);

    // The app restarts (an update) two minutes later.
    const second = createFileNotifiedMemory({
      path: '/u/notified.json',
      fs,
      now: () => start + 2 * MIN
    });
    await second.load();
    expect(second.has(RACE.key)).toBe(true);

    // The scheduler on top of it does not notify twice.
    const shown = [];
    const scheduler = createSessionNotifyScheduler({
      getSessions: () => [RACE],
      getSettings: () => ({ enabled: true }),
      show: (s) => {
        shown.push(s.key);
        return 'shown';
      },
      notified: second,
      now: () => Date.parse(RACE.startsAt) + 2 * MIN,
      setTimer: () => 0,
      clearTimer: () => {}
    });
    await scheduler.start();
    expect(shown).toEqual([]);
    scheduler.stop();
  });

  test('old entries are pruned from the file; a broken file starts empty', () => {
    const fs = fakeFs();
    let t = at('2026-12-06T13:00:00Z');
    const memory = createFileNotifiedMemory({
      path: '/u/n.json',
      fs,
      now: () => t
    });
    memory.add('a', t);
    t += 7 * HOUR;
    memory.prune();
    expect(memory.size()).toBe(0);
    expect(JSON.parse(fs.files.get('/u/n.json'))).toEqual({ v: 1, until: {} });

    fs.files.set('/u/n.json', '{not json');
    const broken = createFileNotifiedMemory({ path: '/u/n.json', fs });
    expect(broken.size()).toBe(0);
  });
});
