import { describe, test, expect, afterAll } from 'bun:test';
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import * as nodeFs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ENGINE_MSG, F1_LIVETIMING_URL, LIVE_TOPICS } from './contract.mjs';
import {
  buildLiveStatus,
  createCachedSessions,
  createLiveService,
  DAILY_REFRESH_FIRST_DELAY_MS,
  DAILY_REFRESH_INTERVAL_MS,
  DEV_RENEW_NOW_DELAY_MS,
  engineEntry,
  ENGINE_REQUEST_TIMEOUT_MS,
  ENGINE_RESTART_MAX,
  ENGINE_STOP_GRACE_MS,
  resolveLiveTimingUrl,
  sanitizeReplayStatus, // RPE
  TOKEN_ANSWER_BUDGET_MS
} from './index.mjs';

const T0 = Date.parse('2026-12-06T12:45:00Z');
const RACE = {
  key: '2026_24_race_2026-12-06T13:00',
  kind: 'race',
  year: 2026,
  round: 24,
  gp: 'Abu Dhabi Grand Prix',
  startsAt: '2026-12-06T13:00:00Z'
};
const WINDOW_END = Date.parse('2026-12-06T17:00:00Z');

const dirs = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});
function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'live-service-'));
  dirs.push(dir);
  return dir;
}

const flush = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};

function fakeClock(start = T0) {
  let t = start;
  let nextId = 0;
  const timers = new Map();
  return {
    now: () => t,
    setTimer: (fn, ms) => {
      nextId += 1;
      timers.set(nextId, { fn, at: t + ms });
      return nextId;
    },
    clearTimer: (id) => timers.delete(id),
    async advance(ms) {
      t += ms;
      const due = [...timers.entries()]
        .filter(([, x]) => x.at <= t)
        .sort((a, b) => a[1].at - b[1].at);
      for (const [id, x] of due) {
        if (!timers.has(id)) continue;
        timers.delete(id);
        x.fn();
        await flush();
      }
    }
  };
}

/** utilityProcess + MessageChannelMain fakes; `engines[i].send(msg)` = engine → main. */
function fakeEngineHost() {
  const engines = [];
  class FakeChannel {
    constructor() {
      this.port1 = {
        sent: [],
        handler: null,
        on(event, fn) {
          if (event === 'message') this.handler = fn;
        },
        start() {},
        postMessage(message) {
          this.sent.push(message);
        }
      };
      this.port2 = { name: 'port2' };
      FakeChannel.last = this;
    }
  }
  const utilityProcess = {
    fork(path, args, options) {
      const channel = FakeChannel.last;
      const handlers = new Map();
      const proc = {
        path,
        args,
        options,
        config: null,
        transfer: null,
        killed: false,
        on(event, fn) {
          handlers.set(event, [...(handlers.get(event) ?? []), fn]);
        },
        once(event, fn) {
          const wrapped = (...a) => {
            handlers.set(
              event,
              (handlers.get(event) ?? []).filter((f) => f !== wrapped)
            );
            fn(...a);
          };
          proc.on(event, wrapped);
        },
        emit(event, ...a) {
          for (const fn of [...(handlers.get(event) ?? [])]) fn(...a);
        },
        postMessage(message, transfer) {
          proc.config = message;
          proc.transfer = transfer;
        },
        kill() {
          proc.killed = true;
          proc.emit('exit', 0);
        }
      };
      const engine = {
        proc,
        port: channel.port1,
        sent: channel.port1.sent,
        types: () => channel.port1.sent.map((m) => m.type),
        send: (data) => channel.port1.handler?.({ data }),
        crash: (code = 1) => proc.emit('exit', code)
      };
      engines.push(engine);
      queueMicrotask(() => proc.emit('spawn'));
      return proc;
    }
  };
  return { engines, utilityProcess, MessageChannelMain: FakeChannel };
}

/** Fake D3 / D4 modules: token = 'eyJ.<expSeconds>.sig' (JWT-shaped). */
function fakeModules(options = {}) {
  const state = {
    token: options.token ?? null,
    renewResult: options.renewResult ?? false,
    renewToken: options.renewToken ?? null,
    signInResult: options.signInResult ?? { ok: true },
    signInToken: options.signInToken ?? null,
    httpResult: options.httpResult ?? null,
    httpToken: options.httpToken ?? null,
    killSwitch: options.killSwitch ?? { enabled: true, minProtocol: 1 },
    calls: [],
    notices: [],
    scheduler: null
  };
  const modules = {
    chromeUserAgent: (version, platform) => `UA ${platform} Chrome/${version}`,
    createTokenStore: () => ({
      load: () => state.token,
      save: (t) => (state.token = t),
      clear: () => (state.token = null),
      info: () => null,
      unencrypted: false
    }),
    tokenInfo: (token) => {
      const m = /^eyJ\.(\d+)\.sig$/.exec(String(token));
      return m
        ? { exp: Number(m[1]), expiresAt: Number(m[1]) * 1000, tier: 'REG' }
        : null;
    },
    isUsable: (info, nowMs) =>
      Boolean(info) && info.exp * 1000 - 5 * 60e3 > nowMs,
    createF1Auth: (deps) => {
      state.authDeps = deps;
      return {
        signIn: async () => {
          state.calls.push('signIn');
          if (state.signInResult.ok && state.signInToken)
            state.token = state.signInToken;
          return state.signInResult;
        },
        renewSilently: async () => {
          state.calls.push('renew');
          if (state.renewSlow) return state.renewSlow;
          if (state.renewResult && state.renewToken)
            state.token = state.renewToken;
          return state.renewResult;
        },
        // the daily HTTP refresh, only when a test sets `httpResult`
        ...(options.httpResult
          ? {
              refreshOverHttp: async () => {
                state.calls.push('http');
                const r = state.httpResult;
                if (r.ok && state.httpToken) state.token = state.httpToken;
                return r;
              }
            }
          : {}),
        signOut: async () => {
          state.calls.push('signOut');
          state.token = null;
          return { ok: true };
        },
        pasteToken: (value) => {
          state.calls.push('paste');
          if (!/^eyJ\.\d+\.sig$/.test(value))
            return { ok: false, error: 'invalid-token' };
          state.token = value;
          return { ok: true };
        }
      };
    },
    createLiveScheduler: (deps) => {
      const scheduler = {
        deps,
        started: 0,
        stopped: 0,
        reevaluated: 0,
        noted: [],
        next: null,
        start() {
          scheduler.started += 1;
          return Promise.resolve();
        },
        stop() {
          scheduler.stopped += 1;
        },
        reevaluate() {
          scheduler.reevaluated += 1;
          return Promise.resolve();
        },
        nextWindow: () => scheduler.next,
        currentWindow: () => null,
        noteSessionStatus(key, status) {
          scheduler.noted.push([key, status]);
        }
      };
      state.scheduler = scheduler;
      return scheduler;
    },
    createKillSwitch: () => ({
      check: async () => state.killSwitch,
      last: () => state.killSwitch
    }),
    createSignInNotifier: () => ({
      notifyNeedsSignIn: (notice) => {
        state.notices.push(notice);
        return 'shown';
      }
    })
  };
  return { modules, state };
}

const VALID = `eyJ.${Math.floor(T0 / 1000) + 4 * 24 * 3600}.sig`;
const EXPIRED = `eyJ.${Math.floor(T0 / 1000) - 3600}.sig`;
const RENEWED = `eyJ.${Math.floor(T0 / 1000) + 5 * 24 * 3600}.sig`;

async function setup({
  enabled = true,
  env = {},
  fetchImpl = async () => new Response('{}'),
  log = { warn() {}, info() {} },
  ...moduleOptions
} = {}) {
  const userDataDir = tempDir();
  if (enabled) {
    writeFileSync(
      join(userDataDir, 'live-settings.json'),
      JSON.stringify({ enabled: true })
    );
  }
  const clock = fakeClock();
  const host = fakeEngineHost();
  const { modules, state } = fakeModules(moduleOptions);
  const statuses = [];
  let n = 0;
  const service = createLiveService({
    app: { getPath: () => userDataDir },
    utilityProcess: host.utilityProcess,
    MessageChannelMain: host.MessageChannelMain,
    BrowserWindow: {},
    session: {},
    net: {},
    safeStorage: {},
    Notification: {},
    powerMonitor: { on() {} },
    getMainWindow: () => null,
    appOrigin: [
      'https://tracinginsights.com',
      'https://app.tracinginsights.com'
    ],
    getSessions: () => [RACE],
    log,
    env,
    platform: 'linux',
    chromeVersion: '144.0.7000.1',
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    fetchImpl,
    modules,
    newId: () => `att-${++n}`
  });
  service.onStatus((s) => statuses.push(s));
  await service.start();
  await flush();
  const windowStart = async () => {
    state.scheduler.deps.onWindowStart(RACE, WINDOW_END);
    await flush();
  };
  return { service, state, host, clock, statuses, userDataDir, windowStart };
}

describe('live service — TIF1AI_LIVE_RENEW_NOW dev trigger (X3)', () => {
  /** @param {object} options */
  async function run(options) {
    const lines = [];
    const log = {
      warn: (...a) => lines.push(a.join(' ')),
      info: (...a) => lines.push(a.join(' '))
    };
    const ctx = await setup({ log, ...options });
    await ctx.clock.advance(DEV_RENEW_NOW_DELAY_MS);
    await flush();
    const renewLines = () => lines.filter((l) => l.includes('silent renewal'));
    return { ...ctx, lines, renewLines };
  }
  const RENEW_ENV = { TIF1AI_LIVE_RENEW_NOW: '1' };

  test('signed in: one renewal 10 s after start; a new token is taken up, logged "ok", never the token', async () => {
    const { state, renewLines, lines, service, clock } = await run({
      token: VALID,
      env: RENEW_ENV,
      renewResult: true,
      renewToken: RENEWED
    });
    expect(state.calls.filter((c) => c === 'renew').length).toBe(1);
    expect(renewLines()).toEqual(['[live/f1-auth] silent renewal: ok']);
    expect(service.status().account.expiresAt).toBe(
      Number(RENEWED.split('.')[1]) * 1000
    );
    expect(lines.join('\n')).not.toContain('eyJ');
    await clock.advance(DEV_RENEW_NOW_DELAY_MS * 10);
    expect(state.calls.filter((c) => c === 'renew').length).toBe(1);
  });

  test('a failed renewal is logged "failed" and leaves the account signed in (no notification)', async () => {
    const { state, renewLines, service } = await run({
      token: VALID,
      env: RENEW_ENV
    });
    expect(state.calls).toContain('renew');
    expect(renewLines()).toEqual(['[live/f1-auth] silent renewal: failed']);
    expect(service.status().account.state).toBe('signed-in');
    expect(state.notices).toEqual([]);
  });

  test('signed out or switched off: a "skipped" line; another value: nothing', async () => {
    const signedOut = await run({ token: null, env: RENEW_ENV });
    expect(signedOut.state.calls).not.toContain('renew');
    expect(signedOut.renewLines()).toEqual([
      '[live/f1-auth] silent renewal: skipped (not signed in)'
    ]);
    const off = await run({ token: VALID, env: RENEW_ENV, enabled: false });
    expect(off.state.calls).not.toContain('renew');
    expect(off.renewLines()).toEqual([
      '[live/f1-auth] silent renewal: skipped (live timing is off)'
    ]);
    // only the exact value '1' arms it
    const other = await run({
      token: VALID,
      env: { TIF1AI_LIVE_RENEW_NOW: 'yes' }
    });
    expect(other.state.calls).not.toContain('renew');
    expect(other.renewLines()).toEqual([]);
  });

  test('stop() before the delay cancels it', async () => {
    const lines = [];
    const ctx = await setup({
      token: VALID,
      env: RENEW_ENV,
      log: { warn() {}, info: (m) => lines.push(m) }
    });
    await ctx.service.stop();
    await ctx.clock.advance(DEV_RENEW_NOW_DELAY_MS);
    expect(ctx.state.calls).not.toContain('renew');
  });
});

describe('live service — daily HTTP token refresh', () => {
  /** @param {object} options */
  async function run(options) {
    const lines = [];
    const log = {
      warn: (...a) => lines.push(a.join(' ')),
      info: (...a) => lines.push(a.join(' '))
    };
    const ctx = await setup({ log, ...options });
    await ctx.clock.advance(DAILY_REFRESH_FIRST_DELAY_MS);
    await flush();
    const httpCalls = () => ctx.state.calls.filter((c) => c === 'http').length;
    const dailyLines = () => lines.filter((l) => l.includes('daily token'));
    return { ...ctx, lines, httpCalls, dailyLines };
  }

  test('signed in, switch on: 30 s after start, then every 6 h; a new token is taken up', async () => {
    const { service, clock, state, httpCalls, dailyLines, lines } = await run({
      token: VALID,
      httpResult: { ok: true },
      httpToken: RENEWED
    });
    expect(httpCalls()).toBe(1);
    expect(dailyLines()).toEqual(['[live/f1-auth] daily token refresh: ok']);
    expect(service.status().account).toMatchObject({
      state: 'signed-in',
      expiresAt: Number(RENEWED.split('.')[1]) * 1000
    });
    expect(lines.join('\n')).not.toContain('eyJ');
    // HTTP only: never the window renewal
    expect(state.calls).not.toContain('renew');
    await clock.advance(DAILY_REFRESH_INTERVAL_MS - 1);
    await flush();
    expect(httpCalls()).toBe(1);
    await clock.advance(1);
    await flush();
    expect(httpCalls()).toBe(2);
  });

  test('a window left unconnected by an expired token connects once the daily refresh lands', async () => {
    const { service, host, state, windowStart, clock } = await setup({
      token: EXPIRED,
      httpResult: { ok: true },
      httpToken: RENEWED
    });
    await windowStart();
    expect(host.engines.length).toBe(0);
    expect(service.status().account.state).toBe('needs-sign-in');
    await clock.advance(DAILY_REFRESH_FIRST_DELAY_MS);
    await flush();
    expect(state.calls).toEqual(['renew', 'http']);
    expect(service.status().account.state).toBe('signed-in');
    expect(host.engines[0].sent[0]).toMatchObject({
      type: ENGINE_MSG.CONNECT,
      token: RENEWED
    });
  });

  test('a failure is only logged: account stays signed in, no notification', async () => {
    const { service, state, dailyLines } = await run({
      token: VALID,
      httpResult: { ok: false, error: 'refresh-rejected' }
    });
    expect(state.calls).toEqual(['http']);
    expect(dailyLines()).toEqual([
      '[live/f1-auth] daily token refresh: failed (refresh-rejected)'
    ]);
    expect(service.status().account.state).toBe('signed-in');
    expect(state.notices).toEqual([]);
  });

  test('not due: nothing logged', async () => {
    const { httpCalls, dailyLines } = await run({
      token: VALID,
      httpResult: { ok: false, error: 'not-due' }
    });
    expect(httpCalls()).toBe(1);
    expect(dailyLines()).toEqual([]);
  });

  test('switched off, signed out or killed: never contacts F1', async () => {
    const off = await run({
      token: VALID,
      enabled: false,
      httpResult: { ok: true }
    });
    expect(off.httpCalls()).toBe(0);
    const signedOut = await run({ token: null, httpResult: { ok: true } });
    expect(signedOut.httpCalls()).toBe(0);
    const killed = await run({
      token: VALID,
      httpResult: { ok: true },
      killSwitch: { enabled: false, minProtocol: 1 }
    });
    expect(killed.httpCalls()).toBe(0);
  });

  test('stop() cancels the check', async () => {
    const ctx = await setup({ token: VALID, httpResult: { ok: true } });
    await ctx.service.stop();
    await ctx.clock.advance(DAILY_REFRESH_FIRST_DELAY_MS);
    await flush();
    expect(ctx.state.calls).not.toContain('http');
  });
});

describe('live service — account gate (LT-11)', () => {
  test('signed out: a session window never forks or connects; session stays idle', async () => {
    const { service, host, windowStart } = await setup({ token: null });
    await windowStart();
    expect(host.engines.length).toBe(0);
    const status = service.status();
    expect(status.account).toEqual({ state: 'signed-out' });
    expect(status.session.state).toBe('idle');
  });

  test('signed in: forks the engine, configures it, connects with the token', async () => {
    const { service, host, state, windowStart } = await setup({ token: VALID });
    await windowStart();
    expect(host.engines.length).toBe(1);
    const engine = host.engines[0];
    expect(engine.proc.options).toEqual({ serviceName: 'tif1ai-live' });
    expect(engine.proc.path.endsWith(join('live', 'engine', 'index.mjs'))).toBe(
      true
    );
    expect(engine.proc.config).toEqual({
      type: ENGINE_MSG.CONFIG,
      userDataDir: expect.any(String),
      topics: [...LIVE_TOPICS],
      url: F1_LIVETIMING_URL,
      userAgent: 'UA linux Chrome/144.0.7000.1'
    });
    expect(engine.proc.transfer).toEqual([{ name: 'port2' }]);
    expect(engine.sent).toEqual([
      {
        type: ENGINE_MSG.CONNECT,
        reason: 'schedule',
        token: VALID,
        windowEndsAt: WINDOW_END
      }
    ]);
    expect(state.authDeps.userAgent).toBe('UA linux Chrome/144.0.7000.1');
    const status = service.status();
    expect(status.account).toMatchObject({ state: 'signed-in', tier: 'REG' });
    expect(status.session).toEqual({
      state: 'connecting',
      name: 'Abu Dhabi Grand Prix · Race',
      startsAt: Date.parse(RACE.startsAt)
    });
    engine.send({
      type: ENGINE_MSG.STATUS,
      session: {
        state: 'live',
        sessionKey: '2026_Abu_Dhabi_Race',
        joinedLateAt: 5,
        token: VALID
      }
    });
    expect(service.status().session).toEqual({
      state: 'live',
      name: 'Abu Dhabi Grand Prix · Race',
      startsAt: Date.parse(RACE.startsAt),
      sessionKey: '2026_Abu_Dhabi_Race',
      joinedLateAt: 5
    });
  });

  test('expired at connect time: renews silently first, then connects with the new token', async () => {
    const { host, state, windowStart } = await setup({
      token: EXPIRED,
      renewResult: true,
      renewToken: RENEWED
    });
    await windowStart();
    expect(state.calls).toEqual(['renew']);
    expect(host.engines[0].sent[0]).toMatchObject({
      type: ENGINE_MSG.CONNECT,
      token: RENEWED
    });
    expect(state.notices).toEqual([]);
  });

  test('expired and renewal fails: no connection, needs-sign-in, one notification per window', async () => {
    const { service, host, state, windowStart } = await setup({
      token: EXPIRED
    });
    await windowStart();
    expect(host.engines.length).toBe(0);
    expect(service.status().account.state).toBe('needs-sign-in');
    expect(service.status().session.state).toBe('idle');
    expect(state.notices).toEqual([
      { windowId: RACE.key, sessionName: 'Abu Dhabi Grand Prix · Race' }
    ]);
    // The scheduler re-opens the same window (e.g. after resume): no second notice.
    state.scheduler.deps.onWindowEnd(RACE, 'stopped');
    await windowStart();
    expect(state.notices.length).toBe(1);
  });

  test('a failed pre-window renewal does not stop a still-valid token from recording', async () => {
    const SHORT = `eyJ.${Math.floor(T0 / 1000) + 3600}.sig`;
    const { service, host, state, windowStart } = await setup({ token: SHORT });
    state.scheduler.deps.onRenewDue(RACE, { opensAt: T0, endsAt: WINDOW_END });
    await flush();
    expect(state.calls).toEqual(['renew']);
    expect(service.status().account.state).toBe('needs-sign-in');
    await windowStart();
    const engine = host.engines[0];
    expect(engine.sent[0]).toMatchObject({
      type: ENGINE_MSG.CONNECT,
      token: SHORT
    });
    engine.send({ type: ENGINE_MSG.NEED_TOKEN });
    await flush();
    expect(engine.sent.at(-1)).toEqual({
      type: ENGINE_MSG.TOKEN,
      token: SHORT
    });
    engine.send({ type: ENGINE_MSG.STATUS, session: { state: 'live' } });
    expect(service.status().session.state).toBe('live');
    expect(state.calls).toEqual(['renew']);
  });

  test('every NEED_TOKEN gets exactly one TOKEN; losing the account sends DISCONNECT first', async () => {
    const { service, host, windowStart } = await setup({ token: VALID });
    await windowStart();
    const engine = host.engines[0];
    engine.send({ type: ENGINE_MSG.NEED_TOKEN });
    await flush();
    expect(engine.sent.at(-1)).toEqual({
      type: ENGINE_MSG.TOKEN,
      token: VALID
    });
    await service.signOut();
    engine.send({ type: ENGINE_MSG.NEED_TOKEN });
    await flush();
    const tail = engine.sent.slice(-2);
    expect(tail).toEqual([
      { type: ENGINE_MSG.DISCONNECT, reason: 'off' },
      { type: ENGINE_MSG.TOKEN, token: null }
    ]);
    expect(engine.sent.filter((m) => m.type === ENGINE_MSG.TOKEN).length).toBe(
      2
    );
  });

  test('a renewal slower than the engine waits: DISCONNECT + null now, reconnect when it lands', async () => {
    const SHORT = `eyJ.${Math.floor(T0 / 1000) + 3600}.sig`;
    const { host, state, clock, windowStart } = await setup({ token: SHORT });
    await windowStart();
    const engine = host.engines[0];
    expect(engine.sent[0]).toMatchObject({
      type: ENGINE_MSG.CONNECT,
      token: SHORT
    });
    // An hour into the session the token has run out; F1 drops the socket.
    await clock.advance(3600_000);
    let finishRenew;
    state.renewSlow = new Promise((resolve) => (finishRenew = resolve));
    engine.send({ type: ENGINE_MSG.NEED_TOKEN });
    await flush();
    await clock.advance(TOKEN_ANSWER_BUDGET_MS);
    expect(engine.sent.slice(-2)).toEqual([
      { type: ENGINE_MSG.DISCONNECT, reason: 'off' },
      { type: ENGINE_MSG.TOKEN, token: null }
    ]);
    state.token = RENEWED;
    finishRenew(true);
    await flush();
    expect(engine.sent.at(-1)).toEqual({
      type: ENGINE_MSG.CONNECT,
      reason: 'user',
      token: RENEWED,
      windowEndsAt: WINDOW_END
    });
  });

  test('the token never appears in a status', async () => {
    const { service, statuses, host, windowStart } = await setup({
      token: VALID
    });
    await windowStart();
    host.engines[0].send({
      type: ENGINE_MSG.STATUS,
      session: { state: 'live', error: VALID }
    });
    expect(statuses.length).toBeGreaterThan(1);
    for (const status of [...statuses, service.status()]) {
      expect(JSON.stringify(status)).not.toContain('eyJ');
    }
  });
});

describe('live service — the switch', () => {
  test('off by default: no scheduler, nothing forked, session idle with the next session', async () => {
    const { service, host, state } = await setup({
      enabled: false,
      token: VALID
    });
    expect(state.scheduler).toBe(null);
    expect(host.engines.length).toBe(0);
    expect(service.status()).toMatchObject({
      enabled: false,
      session: { state: 'idle', name: 'Abu Dhabi Grand Prix · Race' }
    });
  });

  test('on without a token starts the sign-in; with one, the scheduler runs', async () => {
    const off = await setup({
      enabled: false,
      token: null,
      signInToken: VALID
    });
    expect(await off.service.setEnabled(true)).toEqual({
      ok: true,
      signingIn: true
    });
    await flush();
    expect(off.state.calls).toEqual(['signIn']);
    expect(off.state.scheduler.started).toBe(1);
    expect(off.service.status().account.state).toBe('signed-in');

    const signedIn = await setup({ enabled: false, token: VALID });
    expect(await signedIn.service.setEnabled(true)).toEqual({ ok: true });
    expect(signedIn.state.calls).toEqual([]);
  });

  test('off: disconnects, kills the engine after the grace period, stops the scheduler', async () => {
    const { service, host, state, clock, windowStart } = await setup({
      token: VALID
    });
    await windowStart();
    const engine = host.engines[0];
    const done = service.setEnabled(false);
    await flush();
    expect(engine.sent.at(-1)).toEqual({
      type: ENGINE_MSG.DISCONNECT,
      reason: 'off'
    });
    expect(engine.proc.killed).toBe(false);
    await clock.advance(ENGINE_STOP_GRACE_MS);
    expect(await done).toEqual({ ok: true });
    expect(engine.proc.killed).toBe(true);
    expect(state.scheduler.stopped).toBe(1);
    expect(service.status().enabled).toBe(false);
  });

  test('the remote kill switch blocks connecting and shows in the status', async () => {
    const { service, host, windowStart } = await setup({
      token: VALID,
      killSwitch: { enabled: false, minProtocol: 1 }
    });
    await windowStart();
    expect(host.engines.length).toBe(0);
    expect(service.status()).toMatchObject({
      killSwitch: true,
      session: { state: 'error', error: 'kill-switch' }
    });
  });

  test('a loopback TIF1AI_LIVETIMING_URL connects at once without an account (mock server)', async () => {
    const { host, state } = await setup({
      token: null,
      env: { TIF1AI_LIVETIMING_URL: 'http://127.0.0.1:5199/signalrcore' }
    });
    expect(state.scheduler).toBe(null);
    expect(host.engines.length).toBe(1);
    expect(host.engines[0].proc.config.url).toBe(
      'http://127.0.0.1:5199/signalrcore'
    );
    expect(host.engines[0].sent[0]).toMatchObject({
      type: ENGINE_MSG.CONNECT,
      token: null
    });
  });
});

describe('live service — engine', () => {
  test('restarts a crashed engine and reconnects; gives up after the limit', async () => {
    const { service, host, clock, windowStart } = await setup({ token: VALID });
    await windowStart();
    for (let i = 0; i < ENGINE_RESTART_MAX; i++) {
      host.engines.at(-1).crash(1);
      await clock.advance(1000);
      expect(host.engines.length).toBe(i + 2);
      expect(host.engines.at(-1).sent[0]).toMatchObject({
        type: ENGINE_MSG.CONNECT,
        token: VALID
      });
    }
    host.engines.at(-1).crash(1);
    await clock.advance(1000);
    expect(host.engines.length).toBe(ENGINE_RESTART_MAX + 1);
    expect(service.status().session).toMatchObject({
      state: 'error',
      error: 'engine-crashed'
    });
  });

  test('attach: a batch that beats the reply still reaches the page', async () => {
    const { service, host } = await setup({ token: VALID });
    const batches = [];
    const pending = service.attach({}, (b) => batches.push(b));
    await flush();
    const engine = host.engines[0];
    const request = engine.sent.find((m) => m.type === ENGINE_MSG.ATTACH);
    expect(request).toMatchObject({ attachId: 'att-1' });
    expect(request).not.toHaveProperty('sessionKey');
    engine.send({
      type: ENGINE_MSG.BATCH,
      attachId: 'att-1',
      seq: 0,
      replay: true,
      lines: ['{}']
    });
    engine.send({
      type: ENGINE_MSG.REPLY,
      id: request.id,
      ok: true,
      sessionKey: '2026_Abu_Dhabi_Race',
      meta: { sessionKey: '2026_Abu_Dhabi_Race' }
    });
    expect(await pending).toEqual({
      ok: true,
      attachId: 'att-1',
      sessionKey: '2026_Abu_Dhabi_Race',
      meta: { sessionKey: '2026_Abu_Dhabi_Race' },
      engineGeneration: 0
    });
    expect(batches).toEqual([
      {
        type: ENGINE_MSG.BATCH,
        attachId: 'att-1',
        seq: 0,
        replay: true,
        lines: ['{}']
      }
    ]);
    await service.detach('att-1');
    expect(engine.sent.at(-1)).toEqual({
      type: ENGINE_MSG.DETACH,
      attachId: 'att-1'
    });
  });

  test('attach: a timed-out ATTACH is detached in the engine, not left orphaned', async () => {
    const { service, host, clock } = await setup({ token: VALID });
    const pending = service.attach({}, () => {});
    await flush();
    const engine = host.engines[0];
    expect(engine.sent.some((m) => m.type === ENGINE_MSG.ATTACH)).toBe(true);
    await clock.advance(ENGINE_REQUEST_TIMEOUT_MS);
    expect(await pending).toEqual({ ok: false, error: 'timeout' });
    expect(service._debug().routes).toBe(0);
    expect(engine.sent.filter((m) => m.type === ENGINE_MSG.DETACH)).toEqual([
      { type: ENGINE_MSG.DETACH, attachId: 'att-1' }
    ]);
  });

  /** attach through the service and answer from the given fake engine */
  async function attachVia(service, engine, attachId, batches) {
    const pending = service.attach({}, (b) => batches.push(b));
    await flush();
    const request = engine.sent.find(
      (m) => m.type === ENGINE_MSG.ATTACH && m.attachId === attachId
    );
    expect(request).toBeDefined();
    engine.send({
      type: ENGINE_MSG.REPLY,
      id: request.id,
      ok: true,
      sessionKey: '2026_Abu_Dhabi_Race',
      meta: { sessionKey: '2026_Abu_Dhabi_Race' }
    });
    return pending;
  }

  test('F3: a crash mid-replay bumps engineGeneration; the old attachment is dead, a re-attach replays from the new engine', async () => {
    const { service, host, clock, statuses, windowStart } = await setup({
      token: VALID
    });
    await windowStart();
    const first = host.engines[0];
    const oldBatches = [];
    const attached = await attachVia(service, first, 'att-1', oldBatches);
    expect(attached).toMatchObject({ ok: true, engineGeneration: 0 });
    expect(service.status().engineGeneration).toBe(0);
    first.send({
      type: ENGINE_MSG.BATCH,
      attachId: 'att-1',
      seq: 0,
      replay: true,
      lines: ['l0', 'l1']
    });

    // The engine dies before the replay is done.
    first.crash(1);
    await flush();
    expect(service.status().engineGeneration).toBe(1);
    expect(statuses.at(-1).engineGeneration).toBe(1);
    expect(service._debug().routes).toBe(0);
    // Anything the dead engine still had queued never reaches the page.
    first.send({
      type: ENGINE_MSG.BATCH,
      attachId: 'att-1',
      seq: 1,
      replay: true,
      replayDone: true,
      lines: ['l2']
    });
    expect(oldBatches.map((b) => b.lines)).toEqual([['l0', 'l1']]);

    // The page re-attaches (detaching the dead id is harmless) before the
    // restart timer: the attach forks the new engine itself.
    expect(await service.detach('att-1')).toEqual({ ok: true });
    const newBatches = [];
    const pending = service.attach({}, (b) => newBatches.push(b));
    await flush();
    expect(host.engines.length).toBe(2);
    const second = host.engines[1];
    const request = second.sent.find((m) => m.type === ENGINE_MSG.ATTACH);
    expect(request).toMatchObject({ attachId: 'att-2' });
    expect(first.sent.filter((m) => m.type === ENGINE_MSG.DETACH)).toEqual([]);
    second.send({
      type: ENGINE_MSG.REPLY,
      id: request.id,
      ok: true,
      sessionKey: '2026_Abu_Dhabi_Race',
      meta: { sessionKey: '2026_Abu_Dhabi_Race' }
    });
    expect(await pending).toMatchObject({
      ok: true,
      attachId: 'att-2',
      engineGeneration: 1
    });
    second.send({
      type: ENGINE_MSG.BATCH,
      attachId: 'att-2',
      seq: 0,
      replay: true,
      replayDone: true,
      lines: ['l0', 'l1', 'l2']
    });
    expect(newBatches.map((b) => b.lines)).toEqual([['l0', 'l1', 'l2']]);
    expect(oldBatches).toHaveLength(1);

    // The restart timer reuses the engine the attach started and reconnects.
    await clock.advance(1000);
    expect(host.engines.length).toBe(2);
    expect(second.sent.some((m) => m.type === ENGINE_MSG.CONNECT)).toBe(true);
    expect(service.status().engineGeneration).toBe(1);
  });

  test('F3: an attach the crash interrupts fails, and no route is left behind', async () => {
    const { service, host } = await setup({ token: VALID });
    const pending = service.attach({}, () => {});
    await flush();
    host.engines[0].crash(1);
    expect(await pending).toEqual({ ok: false, error: 'engine-exited' });
    expect(service._debug().routes).toBe(0);
    expect(service.status().engineGeneration).toBe(1);
  });

  test('F3: switching off with a page attached also bumps engineGeneration', async () => {
    const { service, host, clock, statuses, windowStart } = await setup({
      token: VALID
    });
    await windowStart();
    await attachVia(service, host.engines[0], 'att-1', []);
    const off = service.setEnabled(false);
    await flush();
    await clock.advance(ENGINE_STOP_GRACE_MS);
    expect(await off).toEqual({ ok: true });
    expect(statuses.at(-1).engineGeneration).toBe(1);
    expect(service._debug().routes).toBe(0);
  });

  test('switch off: recordings start the engine on demand, which stops again when idle', async () => {
    const { service, host, clock } = await setup({ enabled: false });
    const pending = service.recordings();
    await flush();
    const engine = host.engines[0];
    const request = engine.sent.find((m) => m.type === ENGINE_MSG.RECORDINGS);
    expect(engine.sent.some((m) => m.type === ENGINE_MSG.CONNECT)).toBe(false);
    engine.send({
      type: ENGINE_MSG.REPLY,
      id: request.id,
      ok: true,
      recordings: [{ sessionKey: 'k' }]
    });
    expect(await pending).toEqual({
      ok: true,
      recordings: [{ sessionKey: 'k' }]
    });
    await clock.advance(30_000);
    expect(engine.sent.at(-1)).toEqual({
      type: ENGINE_MSG.DISCONNECT,
      reason: 'off'
    });
    await clock.advance(ENGINE_STOP_GRACE_MS);
    expect(engine.proc.killed).toBe(true);
  });

  test('SessionStatus from the engine goes to the scheduler', async () => {
    const { host, state, windowStart } = await setup({ token: VALID });
    await windowStart();
    host.engines[0].send({
      type: ENGINE_MSG.SESSION_STATUS,
      sessionKey: 'k',
      status: 'Finalised'
    });
    expect(state.scheduler.noted).toEqual([['k', 'Finalised']]);
  });

  test('fetchArchive (LT-16): needs the switch and an account; passes the token to the engine only', async () => {
    const off = await setup({ enabled: false, token: VALID });
    expect(await off.service.fetchArchive('k')).toEqual({
      ok: false,
      error: 'disabled'
    });
    const signedOut = await setup({ token: null });
    expect(await signedOut.service.fetchArchive('k')).toEqual({
      ok: false,
      error: 'signed-out'
    });

    const { service, host } = await setup({ token: VALID });
    const pending = service.fetchArchive('2026_Abu_Dhabi_Race');
    await flush();
    const request = host.engines[0].sent.find(
      (m) => m.type === ENGINE_MSG.FETCH_ARCHIVE
    );
    expect(request).toMatchObject({
      sessionKey: '2026_Abu_Dhabi_Race',
      token: VALID
    });
    host.engines[0].send({
      type: ENGINE_MSG.REPLY,
      id: request.id,
      ok: true,
      lines: 4200
    });
    expect(await pending).toEqual({ ok: true, lines: 4200 });
  });
});

describe('live service — team radio (LT-20)', () => {
  const PATH = '2026/2026-12-06_Abu_Dhabi_Grand_Prix/2026-12-04_Practice_1/';
  const KEY = '2026_2026-12-06_Abu_Dhabi_Grand_Prix_2026-12-04_Practice_1';
  const CLIP = 'TeamRadio/VER_1_20261204_093512.mp3';

  function writeMeta(userDataDir, key, path) {
    nodeFs.mkdirSync(join(userDataDir, 'live', key), { recursive: true });
    writeFileSync(
      join(userDataDir, 'live', key, 'meta.json'),
      JSON.stringify({ sessionKey: key, sessionInfo: { Path: path } })
    );
  }

  function recordingFetch() {
    const calls = [];
    const fetchImpl = async (url, init) => {
      calls.push({ url: String(url), init });
      return new Response(new Uint8Array([7, 8, 9]), { status: 200 });
    };
    return { calls, fetchImpl };
  }

  test('switch off, kill switch, signed out or an unknown session: no request to F1', async () => {
    const off = recordingFetch();
    const a = await setup({
      enabled: false,
      token: VALID,
      fetchImpl: off.fetchImpl
    });
    writeMeta(a.userDataDir, KEY, PATH);
    expect(await a.service.radioClip(KEY, CLIP)).toEqual({
      ok: false,
      error: 'disabled'
    });

    const killed = recordingFetch();
    const b = await setup({
      token: VALID,
      fetchImpl: killed.fetchImpl,
      killSwitch: { enabled: false, minProtocol: 1 }
    });
    writeMeta(b.userDataDir, KEY, PATH);
    expect(await b.service.radioClip(KEY, CLIP)).toEqual({
      ok: false,
      error: 'disabled'
    });

    const out = recordingFetch();
    const c = await setup({ token: null, fetchImpl: out.fetchImpl });
    writeMeta(c.userDataDir, KEY, PATH);
    expect(await c.service.radioClip(KEY, CLIP)).toEqual({
      ok: false,
      error: 'signed-out'
    });

    const unknown = recordingFetch();
    const d = await setup({ token: VALID, fetchImpl: unknown.fetchImpl });
    expect(await d.service.radioClip(KEY, CLIP)).toEqual({
      ok: false,
      error: 'unknown-session'
    });
    // meta.json whose Path does not map back to the key
    writeMeta(
      d.userDataDir,
      KEY,
      '2026/2026-12-06_Abu_Dhabi_Grand_Prix/2026-12-06_Race/'
    );
    expect((await d.service.radioClip(KEY, CLIP)).error).toBe(
      'unknown-session'
    );
    expect(await d.service.radioClip(KEY, 'TeamRadio/../x.mp3')).toEqual({
      ok: false,
      error: 'invalid-path'
    });

    for (const f of [off, killed, out, unknown]) expect(f.calls).toEqual([]);
  });

  test('signed in: fetches from F1 with the token, session path from meta.json, caches the clip', async () => {
    const f = recordingFetch();
    const { service, userDataDir } = await setup({
      token: VALID,
      fetchImpl: f.fetchImpl
    });
    writeMeta(userDataDir, KEY, PATH);
    const result = await service.radioClip(KEY, CLIP);
    expect(result.ok).toBe(true);
    expect(result.mime).toBe('audio/mpeg');
    expect([...new Uint8Array(result.bytes)]).toEqual([7, 8, 9]);
    expect(JSON.stringify(result)).not.toContain(VALID);
    expect(f.calls).toHaveLength(1);
    expect(f.calls[0].url).toBe(
      `https://livetiming.formula1.com/static/${PATH}${CLIP}`
    );
    expect(f.calls[0].init.headers.Authorization).toBe(`Bearer ${VALID}`);
    expect(f.calls[0].init.redirect).toBe('manual');
    // second play: from the cache
    expect((await service.radioClip(KEY, CLIP)).ok).toBe(true);
    expect(f.calls).toHaveLength(1);
  });
});

describe('helpers', () => {
  test('packaged builds fork the unpacked engine when it exists', () => {
    const packed =
      '/opt/TracingInsights/resources/app.asar/src/live/engine/index.mjs';
    const unpacked =
      '/opt/TracingInsights/resources/app.asar.unpacked/src/live/engine/index.mjs';
    expect(engineEntry(packed, (p) => p === unpacked)).toBe(unpacked);
    expect(engineEntry(packed, () => false)).toBe(packed);
    expect(
      engineEntry(
        'C:\\TI\\resources\\app.asar\\src\\live\\engine\\index.mjs',
        () => true
      )
    ).toBe(
      'C:\\TI\\resources\\app.asar.unpacked\\src\\live\\engine\\index.mjs'
    );
    expect(
      engineEntry('/home/me/desktop/src/live/engine/index.mjs', () => true)
    ).toBe('/home/me/desktop/src/live/engine/index.mjs');
  });

  test('TIF1AI_LIVETIMING_URL: F1 or loopback only', () => {
    expect(resolveLiveTimingUrl(undefined)).toEqual({
      url: F1_LIVETIMING_URL,
      dev: false,
      ignored: false
    });
    expect(resolveLiveTimingUrl('http://localhost:5199/signalrcore').dev).toBe(
      true
    );
    expect(resolveLiveTimingUrl('https://evil.example/signalrcore')).toEqual({
      url: F1_LIVETIMING_URL,
      dev: false,
      ignored: true
    });
  });

  test('status: scheduled outside a window when signed in, idle when signed out', () => {
    const base = {
      enabled: true,
      killSwitch: false,
      window: null,
      next: RACE,
      engineSession: null
    };
    expect(
      buildLiveStatus({ ...base, account: { state: 'signed-in' } }).session
    ).toEqual({
      state: 'scheduled',
      name: 'Abu Dhabi Grand Prix · Race',
      startsAt: Date.parse(RACE.startsAt)
    });
    expect(
      buildLiveStatus({ ...base, account: { state: 'signed-out' } }).session
        .state
    ).toBe('idle');
  });

  test('createCachedSessions re-reads the pets schedule cache only when it changes', () => {
    const dir = tempDir();
    const path = join(dir, 'schedule.json');
    const feed = (sessions) =>
      JSON.stringify({
        etag: null,
        fetchedAt: 0,
        schedule: { v: 1, sessions }
      });
    writeFileSync(path, feed([RACE]));
    let reads = 0;
    const fs = {
      statSync: (p) => nodeFs.statSync(p),
      readFileSync: (p, enc) => {
        reads += 1;
        return nodeFs.readFileSync(p, enc);
      }
    };
    const sessions = createCachedSessions({
      userDataDir: dir,
      fs,
      now: () => T0
    });
    expect(sessions().map((s) => s.key)).toEqual([RACE.key]);
    expect(sessions().length).toBe(1);
    expect(reads).toBe(1);
    writeFileSync(path, feed([]));
    utimesSync(path, new Date(T0 + 60_000), new Date(T0 + 60_000));
    expect(sessions()).toEqual([]);
    expect(reads).toBe(2);
    rmSync(path);
    expect(sessions()).toEqual([]);
  });
});

describe('live service — session-start notifications (NTF)', () => {
  class FakeNotification {
    static created = [];
    static isSupported() {
      return true;
    }
    constructor(options) {
      this.options = options;
      this.handlers = {};
      FakeNotification.created.push(this);
    }
    on(event, fn) {
      this.handlers[event] = fn;
    }
    show() {}
  }

  /** Live switch OFF, signed out: notifications need only the schedule. */
  async function notifySetup({
    notify = { enabled: true },
    killSwitch,
    appNotifications
  } = {}) {
    FakeNotification.created = [];
    const userDataDir = tempDir();
    writeFileSync(
      join(userDataDir, 'live-settings.json'),
      JSON.stringify({ enabled: false, notify })
    );
    const clock = fakeClock();
    const host = fakeEngineHost();
    const { modules, state } = fakeModules(killSwitch ? { killSwitch } : {});
    const focused = [];
    const service = createLiveService({
      app: { getPath: () => userDataDir },
      utilityProcess: host.utilityProcess,
      MessageChannelMain: host.MessageChannelMain,
      BrowserWindow: {},
      session: {},
      net: {},
      safeStorage: {},
      Notification: FakeNotification,
      powerMonitor: { on() {} },
      getMainWindow: () => null,
      focusMain: (path) => focused.push(path),
      appOrigin: 'https://tracinginsights.com',
      getSessions: () => [RACE],
      getNotificationSettings:
        appNotifications === undefined
          ? undefined
          : () => ({ notifications: appNotifications }),
      log: { warn() {}, info() {} },
      env: {},
      platform: 'linux',
      chromeVersion: '144.0.7000.1',
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      fetchImpl: async () => new Response('{}'),
      modules
    });
    await service.start();
    await flush();
    return { service, state, clock, focused, host };
  }

  const TO_START = Date.parse(RACE.startsAt) - T0;

  test('switch off, signed out: one notice at the start; a click opens /', async () => {
    const { service, clock, focused, host, state } = await notifySetup();
    expect(state.scheduler).toBe(null); // the live scheduler never ran
    await clock.advance(TO_START - 60_000);
    expect(FakeNotification.created.length).toBe(0);
    await clock.advance(60_000);
    await flush();
    expect(FakeNotification.created.map((n) => n.options.body)).toEqual([
      'Abu Dhabi Grand Prix · Race is starting'
    ]);
    FakeNotification.created[0].handlers.click();
    expect(focused).toEqual(['/']);
    // no engine: nothing contacted F1
    expect(host.engines.length).toBe(0);
    await service.stop();
  });

  test('kill switch off → no notice', async () => {
    const { service, clock } = await notifySetup({
      killSwitch: { enabled: false, minProtocol: 1 }
    });
    await clock.advance(TO_START);
    await flush();
    expect(FakeNotification.created.length).toBe(0);
    await service.stop();
  });

  test('race switched off, or the app-wide notifications off → no notice', async () => {
    const raceOff = await notifySetup({
      notify: { enabled: true, race: false }
    });
    await raceOff.clock.advance(TO_START);
    await flush();
    expect(FakeNotification.created.length).toBe(0);
    await raceOff.service.stop();

    const appOff = await notifySetup({ appNotifications: false });
    expect((await appOff.service.getNotifySettings()).appNotifications).toBe(
      false
    );
    await appOff.clock.advance(TO_START);
    await flush();
    expect(FakeNotification.created.length).toBe(0);
    await appOff.service.stop();
  });

  test('settings: get / set / listeners; a bad patch is refused', async () => {
    const { service, clock } = await notifySetup({ notify: {} });
    expect((await service.getNotifySettings()).settings.enabled).toBe(false);
    const seen = [];
    service.onNotifySettings((s) => seen.push(s));
    expect(await service.setNotifySettings({ enabled: 'yes' })).toEqual({
      ok: false,
      error: 'invalid-settings'
    });
    const result = await service.setNotifySettings({ enabled: true });
    expect(result.ok).toBe(true);
    expect(result.settings.enabled).toBe(true);
    expect(service.notifySettings().enabled).toBe(true);
    expect(seen.length).toBe(1);
    // switched on now: the race start notifies
    await flush();
    await clock.advance(TO_START);
    await flush();
    expect(FakeNotification.created.length).toBe(1);
    await service.stop();
  });
});

// --- RPE (feature 4): replay any past session -------------------------------
describe('live service — replay any past session (RPE)', () => {
  const PATH = '2026/2026-10-11_Singapore_Grand_Prix/2026-10-10_Sprint/';
  const KEY = '2026_2026-10-11_Singapore_Grand_Prix_2026-10-10_Sprint';
  const INDEX = {
    Meetings: [
      {
        Name: 'Singapore Grand Prix',
        Location: 'Marina Bay',
        Sessions: [
          {
            Type: 'Race',
            Name: 'Sprint',
            StartDate: '2026-10-10T17:00:00',
            GmtOffset: '08:00:00',
            Path: PATH
          }
        ]
      }
    ]
  };

  test('listArchive: same gate as fetchArchive; the token goes to F1 only; cached', async () => {
    const off = await setup({ enabled: false, token: VALID });
    expect(await off.service.listArchive(2026)).toEqual({
      ok: false,
      error: 'disabled'
    });
    const signedOut = await setup({ token: null });
    expect(await signedOut.service.listArchive(2026)).toEqual({
      ok: false,
      error: 'signed-out'
    });
    const calls = [];
    const { service } = await setup({
      token: VALID,
      fetchImpl: async (url, init) => {
        calls.push({ url: String(url), auth: init?.headers?.Authorization });
        return new Response(JSON.stringify(INDEX), { status: 200 });
      }
    });
    expect(await service.listArchive(1990)).toEqual({
      ok: false,
      error: 'invalid-year'
    });
    const listing = await service.listArchive(2026);
    expect(listing).toMatchObject({
      ok: true,
      year: 2026,
      meetings: [
        {
          name: 'Singapore Grand Prix',
          sessions: [
            { name: 'Sprint', type: 'Race', path: PATH, sessionKey: KEY }
          ]
        }
      ]
    });
    const f1 = calls.filter((c) => c.url.includes('/Index.json'));
    expect(f1).toEqual([
      {
        url: 'https://livetiming.formula1.com/static/2026/Index.json',
        auth: `Bearer ${VALID}`
      }
    ]);
    await service.listArchive(2026);
    expect(calls.filter((c) => c.url.includes('/Index.json'))).toHaveLength(1);
  });

  test('listArchive { refresh: true } skips the cache, but not for an answer under 30 s old (V4 m-C)', async () => {
    let fetches = 0;
    const { service, clock } = await setup({
      token: VALID,
      fetchImpl: async (url) => {
        if (String(url).includes('/Index.json')) fetches++;
        return new Response(JSON.stringify(INDEX), { status: 200 });
      }
    });
    expect(await service.listArchive(2026)).toMatchObject({ ok: true });
    expect(fetches).toBe(1);
    // a click right after the answer: still the cached one
    expect(await service.listArchive(2026, { refresh: true })).toMatchObject({
      ok: true,
      year: 2026
    });
    expect(fetches).toBe(1);
    await clock.advance(31_000);
    // without refresh the 10-min cache still answers …
    await service.listArchive(2026);
    expect(fetches).toBe(1);
    // … with it F1 is asked again
    expect(await service.listArchive(2026, { refresh: true })).toMatchObject({
      ok: true,
      year: 2026
    });
    expect(fetches).toBe(2);
  });

  test('loadReplay: key from listArchive → LOAD_REPLAY with path + token; status.replay follows the engine; attach passes replay', async () => {
    const { service, host, statuses } = await setup({
      token: VALID,
      fetchImpl: async () => new Response(JSON.stringify(INDEX))
    });
    expect(await service.loadReplay(KEY)).toEqual({
      ok: false,
      error: 'unknown-session'
    });
    await service.listArchive(2026);
    const pending = service.loadReplay(KEY);
    await flush();
    const engine = host.engines.at(-1);
    const request = engine.sent.find((m) => m.type === ENGINE_MSG.LOAD_REPLAY);
    expect(request).toMatchObject({
      sessionPath: PATH,
      token: VALID,
      name: 'Singapore Grand Prix · Sprint'
    });
    engine.send({
      type: ENGINE_MSG.REPLAY_STATUS,
      replay: {
        state: 'downloading',
        sessionKey: KEY,
        progress: 0.4,
        bytes: 99,
        junk: 'x'
      }
    });
    expect(service.status().replay).toEqual({
      state: 'downloading',
      sessionKey: KEY,
      progress: 0.4,
      bytes: 99
    });
    engine.send({
      type: ENGINE_MSG.REPLY,
      id: request.id,
      ok: true,
      sessionKey: KEY,
      lines: 50,
      bytes: 1234
    });
    expect(await pending).toEqual({
      ok: true,
      sessionKey: KEY,
      lines: 50,
      bytes: 1234
    });
    expect(statuses.at(-1).replay?.state).toBe('downloading');
    expect(JSON.stringify(statuses)).not.toContain(VALID);

    const attaching = service.attach(
      { sessionKey: KEY, replay: true },
      () => {}
    );
    await flush();
    const att = engine.sent.find((m) => m.type === ENGINE_MSG.ATTACH);
    expect(att).toMatchObject({ sessionKey: KEY, replay: true });
    engine.send({
      type: ENGINE_MSG.REPLY,
      id: att.id,
      ok: true,
      sessionKey: KEY,
      meta: null
    });
    expect((await attaching).ok).toBe(true);
  });

  test('a download the engine can no longer finish shows as an error; sign-out cancels it', async () => {
    const { service, host } = await setup({ token: VALID });
    const pending = service.loadReplay(PATH);
    await flush();
    const engine = host.engines.at(-1);
    engine.send({
      type: ENGINE_MSG.REPLAY_STATUS,
      replay: { state: 'downloading', sessionKey: KEY, progress: 0.1 }
    });
    await service.signOut();
    expect(engine.sent.some((m) => m.type === ENGINE_MSG.CANCEL_REPLAY)).toBe(
      true
    );
    expect(service.status().replay).toMatchObject({
      state: 'error',
      error: 'signed-out'
    });
    expect(
      engine.sent.find((m) => m.type === ENGINE_MSG.CANCEL_REPLAY)
    ).toMatchObject({ reason: 'signed-out' });
    // the engine's own end report never overwrites main's reason
    engine.send({
      type: ENGINE_MSG.REPLAY_STATUS,
      replay: {
        state: 'error',
        sessionKey: KEY,
        progress: 0,
        error: 'cancelled'
      }
    });
    expect(service.status().replay).toMatchObject({ error: 'signed-out' });
    engine.send({
      type: ENGINE_MSG.REPLAY_STATUS,
      replay: { state: 'downloading', sessionKey: KEY, progress: 0.2 }
    });
    engine.crash(1);
    expect(service.status().replay).toMatchObject({
      state: 'error',
      error: 'engine-exited'
    });
    expect((await pending).ok).toBe(false);
    expect(await service.loadReplay('not a path/')).toEqual({
      ok: false,
      error: 'invalid-session'
    });
  });

  test('sanitizeReplayStatus keeps the documented fields only', () => {
    expect(sanitizeReplayStatus({ state: 'nope', sessionKey: KEY })).toBeNull();
    expect(
      sanitizeReplayStatus({ state: 'ready', sessionKey: '../x' })
    ).toBeNull();
    expect(
      sanitizeReplayStatus({
        state: 'error',
        sessionKey: KEY,
        progress: 7,
        error: 'Not A Code',
        path: '/home/x'
      })
    ).toEqual({ state: 'error', sessionKey: KEY, progress: 1 });
  });
});
