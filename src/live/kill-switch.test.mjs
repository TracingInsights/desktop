import { describe, test, expect } from 'bun:test';
import {
  createKillSwitch,
  parseKillSwitch,
  KILL_SWITCH_CACHE_MS
} from './kill-switch.mjs';
import { LIVE_PROTOCOL } from './contract.mjs';

const ORIGIN = 'https://tracinginsights.com';

function jsonResponse(body, status = 200) {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: { get: () => null },
    text: async () => text
  };
}

/** A fetch whose answers come from a queue; records every call. */
function fakeFetch(answers) {
  const calls = [];
  const impl = async (url, init) => {
    calls.push({ url, init });
    const next = answers.length > 1 ? answers.shift() : answers[0];
    if (next instanceof Error) throw next;
    if (typeof next === 'function') return next(init);
    return next;
  };
  return { impl, calls };
}

function harness(answers, { start = 1_000_000 } = {}) {
  const clock = { t: start };
  const timers = [];
  const { impl, calls } = fakeFetch(answers);
  const ks = createKillSwitch({
    origin: ORIGIN,
    fetchImpl: impl,
    now: () => clock.t,
    setTimer: (fn, ms) => {
      const timer = { fn, ms, cleared: false };
      timers.push(timer);
      return timer;
    },
    clearTimer: (timer) => {
      if (timer) timer.cleared = true;
    }
  });
  return { ks, clock, calls, timers };
}

describe('parseKillSwitch', () => {
  test('well-formed answers', () => {
    expect(parseKillSwitch({ enabled: true, minProtocol: 1 })).toEqual({
      enabled: true,
      minProtocol: 1
    });
    expect(parseKillSwitch({ enabled: false, minProtocol: 1 })).toEqual({
      enabled: false,
      minProtocol: 1
    });
    expect(parseKillSwitch({ enabled: true })).toEqual({
      enabled: true,
      minProtocol: LIVE_PROTOCOL
    });
  });
  test('a newer minimum protocol disables', () => {
    expect(
      parseKillSwitch({ enabled: true, minProtocol: LIVE_PROTOCOL + 1 })
    ).toEqual({ enabled: false, minProtocol: LIVE_PROTOCOL + 1 });
  });
  test('malformed answers are rejected', () => {
    expect(parseKillSwitch(null)).toBeNull();
    expect(parseKillSwitch([])).toBeNull();
    expect(parseKillSwitch({})).toBeNull();
    expect(parseKillSwitch({ enabled: 'false' })).toBeNull();
    expect(parseKillSwitch({ enabled: true, minProtocol: '2' })).toBeNull();
  });
});

describe('createKillSwitch', () => {
  test('GETs the JSON with no-store and a timeout signal', async () => {
    const { ks, calls, timers } = harness([
      jsonResponse({ enabled: true, minProtocol: 1 })
    ]);
    expect(await ks.check()).toEqual({ enabled: true, minProtocol: 1 });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(`${ORIGIN}/desktop/live-timing.json`);
    expect(calls[0].init.cache).toBe('no-store');
    expect(calls[0].init.signal).toBeInstanceOf(AbortSignal);
    expect(timers[0].ms).toBe(10_000);
    expect(timers[0].cleared).toBe(true);
    expect(ks.last()).toMatchObject({ enabled: true, remote: true });
  });

  test('enabled: false disables', async () => {
    const { ks } = harness([jsonResponse({ enabled: false, minProtocol: 1 })]);
    expect((await ks.check()).enabled).toBe(false);
    expect(ks.last().enabled).toBe(false);
  });

  test('minProtocol above ours disables', async () => {
    const { ks } = harness([jsonResponse({ enabled: true, minProtocol: 99 })]);
    expect((await ks.check()).enabled).toBe(false);
  });

  test('unreachable before any answer: fail-open default', async () => {
    const { ks } = harness([new TypeError('fetch failed')]);
    expect(await ks.check()).toEqual({
      enabled: true,
      minProtocol: LIVE_PROTOCOL
    });
    expect(ks.last()).toMatchObject({
      enabled: true,
      remote: false,
      checkedAt: null
    });
  });

  test('unreachable after a disabled answer keeps it disabled', async () => {
    const { ks, clock } = harness([
      jsonResponse({ enabled: false, minProtocol: 1 }),
      new TypeError('fetch failed')
    ]);
    expect((await ks.check()).enabled).toBe(false);
    clock.t += KILL_SWITCH_CACHE_MS;
    expect((await ks.check()).enabled).toBe(false);
  });

  test('non-200 and malformed bodies keep the last value', async () => {
    const { ks, clock, calls } = harness([
      jsonResponse({ enabled: false }),
      jsonResponse('oops', 503),
      jsonResponse('{not json'),
      jsonResponse({ enabled: 'yes' })
    ]);
    expect((await ks.check()).enabled).toBe(false);
    for (let i = 0; i < 3; i += 1) {
      clock.t += KILL_SWITCH_CACHE_MS;
      expect((await ks.check()).enabled).toBe(false);
    }
    expect(calls).toHaveLength(4);
  });

  test('a timeout aborts the request and keeps the last value', async () => {
    const { ks, timers } = harness([
      (init) =>
        new Promise((_, reject) => {
          init.signal.addEventListener('abort', () =>
            reject(new DOMException('aborted', 'AbortError'))
          );
        })
    ]);
    const pending = ks.check();
    timers[0].fn(); // the 10 s timer fires
    expect(await pending).toEqual({
      enabled: true,
      minProtocol: LIVE_PROTOCOL
    });
  });

  test('good answers are cached for 5 min, failures are not', async () => {
    const { ks, clock, calls } = harness([
      jsonResponse({ enabled: true }),
      new TypeError('fetch failed'),
      new TypeError('fetch failed'),
      jsonResponse({ enabled: false })
    ]);
    await ks.check();
    clock.t += KILL_SWITCH_CACHE_MS - 1;
    await ks.check();
    expect(calls).toHaveLength(1);
    clock.t += 1;
    await ks.check(); // fails
    await ks.check(); // fails again: not cached
    expect(calls).toHaveLength(3);
    expect((await ks.check()).enabled).toBe(false);
    expect(calls).toHaveLength(4);
  });

  test('a backwards clock bypasses the cache', async () => {
    const { ks, clock, calls } = harness([jsonResponse({ enabled: true })]);
    await ks.check();
    clock.t -= 60_000;
    await ks.check();
    expect(calls).toHaveLength(2);
  });

  test('concurrent callers share one request', async () => {
    let release;
    const { ks, calls } = harness([
      () =>
        new Promise((resolve) => {
          release = () => resolve(jsonResponse({ enabled: false }));
        })
    ]);
    const a = ks.check();
    const b = ks.check();
    release();
    expect((await a).enabled).toBe(false);
    expect((await b).enabled).toBe(false);
    expect(calls).toHaveLength(1);
  });
});
