/* global Bun -- bun:test runs this file */
import { afterEach, describe, expect, test } from 'bun:test';
import {
  backoffDelay,
  createFrameParser,
  createLiveConnection,
  MAX_HELD_FEEDS,
  redact,
  resolveEndpoint,
  RECORD_SEPARATOR
} from './signalr.mjs';

const RS = RECORD_SEPARATOR;
const F1_URL = 'https://livetiming.formula1.com/signalrcore';
const JWT =
  'eyJhbGciOiJSUzI1NiJ9.eyJTdWJzY3JpYmVySWQiOiIxMjMifQ.c2lnbmF0dXJlLXNpZ25hdHVyZQ';
const flush = async (n = 6) => {
  for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r));
};

// ---------------------------------------------------------------------------
// pure helpers
// ---------------------------------------------------------------------------

describe('createFrameParser', () => {
  test('splits several records in one chunk and drops empty ones', () => {
    const p = createFrameParser();
    expect(p.push(`{}${RS}{"type":6}${RS}${RS}`)).toEqual(['{}', '{"type":6}']);
    expect(p.pending).toBe(0);
  });

  test('keeps a partial record until the next chunk completes it', () => {
    const p = createFrameParser();
    expect(p.push('{"type":1,"tar')).toEqual([]);
    expect(p.pending).toBe(14);
    expect(p.push(`get":"feed"}${RS}{"ty`)).toEqual([
      '{"type":1,"target":"feed"}'
    ]);
    expect(p.push(`pe":6}${RS}`)).toEqual(['{"type":6}']);
    expect(p.pending).toBe(0);
  });
});

describe('resolveEndpoint (token host rule)', () => {
  test('F1 over https gets the token and wss', () => {
    expect(resolveEndpoint(F1_URL)).toEqual({
      httpBase: F1_URL,
      wsBase: 'wss://livetiming.formula1.com/signalrcore',
      tokenAllowed: true
    });
  });

  test('loopback is allowed without the token, http → ws', () => {
    expect(resolveEndpoint('http://127.0.0.1:5199/signalrcore/')).toEqual({
      httpBase: 'http://127.0.0.1:5199/signalrcore',
      wsBase: 'ws://127.0.0.1:5199/signalrcore',
      tokenAllowed: false
    });
    expect(
      resolveEndpoint('http://localhost:5199/signalrcore').tokenAllowed
    ).toBe(false);
  });

  test.each([
    'http://livetiming.formula1.com/signalrcore',
    'https://livetiming.formula1.com:8443/signalrcore',
    'https://livetiming.formula1.com.evil.example/signalrcore',
    'https://livetiming.formula1.com@evil.example/signalrcore',
    'https://evil.example/signalrcore',
    'https://formula1.com/signalrcore',
    'ftp://127.0.0.1/signalrcore',
    'https://livetiming.formula1.com/signalrcore?authToken=x',
    'not a url'
  ])('refuses %s', (url) => {
    expect(() => resolveEndpoint(url)).toThrow();
  });

  test('createLiveConnection throws for a foreign host', () => {
    expect(() =>
      createLiveConnection({
        url: 'https://evil.example/signalrcore',
        topics: ['A']
      })
    ).toThrow(/not allowed/);
  });
});

describe('redact', () => {
  test('removes authToken values, Bearer credentials, JWTs and literal secrets', () => {
    const out = redact(
      `wss://h/signalrcore?id=abc&authToken=${JWT}&x=1 Authorization: Bearer secret-value-123 raw ${JWT} plain-secret-xyz`,
      ['plain-secret-xyz']
    );
    expect(out).not.toContain(JWT);
    expect(out).not.toContain('secret-value-123');
    expect(out).not.toContain('plain-secret-xyz');
    expect(out).toContain('id=abc');
    expect(out).toContain('authToken=[redacted]');
    expect(out).toContain('&x=1');
  });
});

test('backoffDelay follows the schedule and repeats the last step', () => {
  const seq = Array.from({ length: 11 }, (_, i) => backoffDelay(i));
  expect(seq).toEqual([
    150, 500, 1000, 2000, 4000, 8000, 10000, 10000, 10000, 10000, 10000
  ]);
});

// ---------------------------------------------------------------------------
// virtual clock + fake fetch / WebSocket (no network)
// ---------------------------------------------------------------------------

function virtualClock() {
  let t = 1_000_000;
  let seq = 0;
  /** @type {Map<number, { due: number, fn: () => void, order: number }>} */
  const timers = new Map();
  return {
    now: () => t,
    setTimeoutImpl: (fn, ms) => {
      const id = ++seq;
      timers.set(id, { due: t + ms, fn, order: id });
      return id;
    },
    clearTimeoutImpl: (id) => timers.delete(id),
    async advance(ms) {
      const end = t + ms;
      for (;;) {
        await flush();
        let next = null;
        for (const [id, x] of timers) {
          if (
            x.due <= end &&
            (!next ||
              x.due < next[1].due ||
              (x.due === next[1].due && x.order < next[1].order))
          ) {
            next = [id, x];
          }
        }
        if (!next) break;
        timers.delete(next[0]);
        t = next[1].due;
        next[1].fn();
      }
      t = end;
      await flush();
    }
  };
}

/** Fake F1 server: fetch + WebSocket classes sharing a script. */
function fakeF1({ negotiateStatus = () => 200, autoSnapshot = true } = {}) {
  /** @type {Array<{ method: string, url: string, headers: Record<string, string> }>} */
  const requests = [];
  /** @type {any[]} */
  const sockets = [];
  let snapshotCount = 0;

  const fetchImpl = async (url, init = {}) => {
    const headers = Object.fromEntries(
      Object.entries(init.headers || {}).map(([k, v]) => [k.toLowerCase(), v])
    );
    requests.push({ method: init.method, url: String(url), headers });
    if (init.method === 'OPTIONS') {
      return new Response('', {
        status: 405,
        headers: [
          ['set-cookie', 'AWSALB=lb1; Path=/'],
          ['set-cookie', 'AWSALBCORS=lb2; Path=/; SameSite=None; Secure']
        ]
      });
    }
    const status = negotiateStatus(
      requests.filter((r) => r.method === 'POST').length
    );
    if (status !== 200) return new Response('no', { status });
    return Response.json({
      negotiateVersion: 1,
      connectionId: 'cid',
      connectionToken: `tok+/${sockets.length}`
    });
  };

  class FakeWebSocket {
    constructor(url, opts) {
      this.url = url;
      this.headers = Object.fromEntries(
        Object.entries(opts?.headers || {}).map(([k, v]) => [
          k.toLowerCase(),
          v
        ])
      );
      this.readyState = 0;
      this.sent = [];
      sockets.push(this);
      queueMicrotask(() => {
        if (this.readyState !== 0) return;
        this.readyState = 1;
        this.onopen?.({});
      });
    }
    send(text) {
      this.sent.push(text);
      const msg = JSON.parse(text.slice(0, -1));
      if (msg.protocol === 'json') this.serverSend(`{}${RS}`);
      else if (msg.target === 'Subscribe' && autoSnapshot) {
        const n = snapshotCount++;
        this.serverSend(
          JSON.stringify({
            type: 3,
            invocationId: msg.invocationId,
            result: { Heartbeat: { n } }
          }) + RS
        );
      }
    }
    serverSend(text) {
      queueMicrotask(
        () => this.readyState === 1 && this.onmessage?.({ data: text })
      );
    }
    close(code = 1000) {
      if (this.readyState === 3) return;
      this.readyState = 3;
      this.closedBy = 'client';
      queueMicrotask(() => this.onclose?.({ code }));
    }
    serverDrop(code = 1006) {
      this.readyState = 3;
      this.onclose?.({ code });
    }
  }
  return { fetchImpl, WebSocketImpl: FakeWebSocket, requests, sockets };
}

function harness(extra = {}) {
  const clock = virtualClock();
  const f1 = fakeF1(extra.server);
  const events = {
    statuses: [],
    snapshots: [],
    feeds: [],
    logs: [],
    tokenCalls: 0
  };
  const conn = createLiveConnection({
    url: F1_URL,
    topics: ['Heartbeat', 'TimingData'],
    userAgent: 'TestUA/1.0',
    getToken: async () => {
      events.tokenCalls++;
      return `${JWT}${events.tokenCalls}`;
    },
    onSnapshot: (s, e) => events.snapshots.push([s, e]),
    onFeed: (...a) => events.feeds.push(a),
    onStatus: (s) => events.statuses.push(s),
    log: (m) => events.logs.push(m),
    fetchImpl: f1.fetchImpl,
    WebSocketImpl: f1.WebSocketImpl,
    now: clock.now,
    setTimeoutImpl: clock.setTimeoutImpl,
    clearTimeoutImpl: clock.clearTimeoutImpl,
    ...extra.options
  });
  return { clock, f1, events, conn };
}

describe('F1 host (fake transport)', () => {
  test('sends the token as Bearer + authToken, carries the LB cookies, never logs the token', async () => {
    const { f1, events, conn, clock } = harness();
    await conn.start();
    await clock.advance(0);

    const [opt, post] = f1.requests;
    expect(opt.method).toBe('OPTIONS');
    expect(opt.headers.authorization).toBeUndefined();
    expect(post.method).toBe('POST');
    // token also in the negotiate query, as MultiViewer's hub URL sends it (1 Dec review J2)
    expect(post.url).toBe(
      `${F1_URL}/negotiate?negotiateVersion=1&authToken=${encodeURIComponent(`${JWT}1`)}`
    );
    expect(post.headers.authorization).toBe(`Bearer ${JWT}1`);
    expect(post.headers.cookie).toBe('AWSALB=lb1; AWSALBCORS=lb2');
    expect(post.headers['user-agent']).toBe('TestUA/1.0');

    const ws = f1.sockets[0];
    expect(ws.url).toBe(
      `wss://livetiming.formula1.com/signalrcore?id=${encodeURIComponent('tok+/0')}&authToken=${encodeURIComponent(`${JWT}1`)}`
    );
    expect(ws.headers).toEqual({
      'user-agent': 'TestUA/1.0',
      cookie: 'AWSALB=lb1; AWSALBCORS=lb2',
      authorization: `Bearer ${JWT}1`
    });
    expect(JSON.parse(ws.sent[1].slice(0, -1))).toEqual({
      type: 1,
      invocationId: '1',
      target: 'Subscribe',
      arguments: [['Heartbeat', 'TimingData']]
    });
    expect(events.snapshots).toEqual([[{ Heartbeat: { n: 0 } }, 0]]);
    expect(events.statuses.at(-1)).toEqual({ state: 'live', epoch: 0 });
    expect(conn.state).toBe('live');

    ws.serverSend(`{"type":7,"error":"bye","allowReconnect":true}${RS}`);
    await clock.advance(150);
    expect(f1.sockets.length).toBe(2);
    expect(events.tokenCalls).toBe(2); // a fresh token per connect
    expect(events.snapshots.at(-1)[1]).toBe(1);

    await conn.stop('test');
    const all = events.logs.join('\n') + JSON.stringify(events.statuses);
    expect(all).not.toContain(JWT);
    expect(events.logs.length).toBeGreaterThan(3);
  });

  test('feeds before the snapshot are held and delivered after it, in the new epoch', async () => {
    const { f1, events, conn, clock } = harness({
      server: { autoSnapshot: false }
    });
    await clock.advance(0);
    void conn.start();
    await clock.advance(0);
    const ws = f1.sockets[0];
    ws.serverSend(
      `{"type":1,"target":"feed","arguments":["TimingData",{"a":1},"2026-12-06T13:00:00.1Z"]}${RS}`
    );
    await clock.advance(0);
    expect(events.feeds).toEqual([]);
    // completion and a later feed arrive split across frames
    ws.serverSend(
      `{"type":3,"invocationId":"1","result":{"TimingData":{}}}${RS}{"type":1,"tar`
    );
    ws.serverSend(
      `get":"feed","arguments":["CarData.z","7ZBBCs","2026-12-06T13:00:00.2Z"]}${RS}`
    );
    await clock.advance(0);
    expect(events.snapshots).toEqual([[{ TimingData: {} }, 0]]);
    expect(events.feeds).toEqual([
      ['TimingData', { a: 1 }, '2026-12-06T13:00:00.1Z', 0],
      ['CarData.z', '7ZBBCs', '2026-12-06T13:00:00.2Z', 0]
    ]);
    await conn.stop();
  });

  test('too many feeds before the snapshot end the attempt instead of piling up', async () => {
    const { f1, events, conn, clock } = harness({
      server: { autoSnapshot: false }
    });
    await clock.advance(0);
    void conn.start();
    await clock.advance(0);
    const ws = f1.sockets[0];
    const feed = `{"type":1,"target":"feed","arguments":["TimingData",{"a":1},"2026-12-06T13:00:00.1Z"]}${RS}`;
    ws.serverSend(feed.repeat(MAX_HELD_FEEDS));
    await clock.advance(0);
    expect(ws.readyState).toBe(1); // at the cap: still waiting
    ws.serverSend(feed);
    await clock.advance(0);
    expect(ws.readyState).toBe(3);
    expect(events.feeds).toEqual([]);
    expect(events.statuses.some((s) => s.error === 'connect-failed')).toBe(
      true
    );
    await conn.stop();
  });

  test('pings every 15 s and treats 30 s of silence as a dead connection', async () => {
    const { f1, events, conn, clock } = harness();
    await conn.start();
    await clock.advance(0);
    const ws = f1.sockets[0];
    await clock.advance(15000);
    expect(ws.sent.filter((s) => s === `{"type":6}${RS}`).length).toBe(1);
    ws.serverSend(`{"type":6}${RS}`);
    await clock.advance(20000); // 35 s total, but the server ping at 15 s reset the watchdog
    expect(ws.readyState).toBe(1);
    await clock.advance(10000); // 30 s since the last frame
    expect(ws.readyState).toBe(3);
    expect(events.statuses.some((s) => s.error === 'connect-failed')).toBe(
      true
    );
    await clock.advance(150);
    expect(f1.sockets.length).toBe(2);
    await conn.stop();
  });

  test('watchdog works when only setTimeoutImpl is injected (no clear)', async () => {
    const { f1, conn, clock } = harness({
      options: { clearTimeoutImpl: undefined }
    });
    await conn.start();
    await clock.advance(0);
    const ws = f1.sockets[0];
    for (let i = 0; i < 4; i++) {
      await clock.advance(10000);
      ws.serverSend(`{"type":6}${RS}`);
    }
    await clock.advance(0);
    expect(ws.readyState).toBe(1); // frames every 10 s: never 30 s of silence
    await conn.stop();
  });

  test('401 → auth-rejected, one immediate retry with a fresh token, then backoff', async () => {
    const { f1, events, conn, clock } = harness({
      server: { negotiateStatus: () => 401 }
    });
    await conn.start();
    await clock.advance(0);
    expect(events.tokenCalls).toBe(2); // the immediate retry
    expect(
      f1.requests
        .filter((r) => r.method === 'POST')
        .map((r) => r.headers.authorization)
    ).toEqual([`Bearer ${JWT}1`, `Bearer ${JWT}2`]);
    expect(
      events.statuses.filter((s) => s.error === 'auth-rejected').length
    ).toBe(2);
    await clock.advance(149);
    expect(events.tokenCalls).toBe(2);
    await clock.advance(1);
    expect(events.tokenCalls).toBe(3);
    await conn.stop();
  });

  test('negotiate failures back off 150 ms … 10 s and never count as drops', async () => {
    const { events, conn, clock } = harness({
      server: { negotiateStatus: () => 503 }
    });
    await conn.start();
    await clock.advance(120000);
    const delays = events.statuses
      .filter((s) => s.error === 'connect-failed')
      .map((s) => s.retryInMs);
    expect(delays.slice(0, 11)).toEqual([
      150, 500, 1000, 2000, 4000, 8000, 10000, 10000, 10000, 10000, 10000
    ]);
    expect(events.statuses.some((s) => s.error === 'keeps-dropping')).toBe(
      false
    );
    await conn.stop();
  });

  test('five short connections in a row → keeps-dropping and a 60 s pause', async () => {
    const { f1, events, conn, clock } = harness();
    await conn.start();
    for (let i = 0; i < 5; i++) {
      await clock.advance(0);
      expect(f1.sockets.length).toBe(i + 1);
      expect(events.snapshots.at(-1)[1]).toBe(i); // epoch +1 per connection
      await clock.advance(5000);
      f1.sockets[i].serverDrop();
      if (i < 4) await clock.advance(150);
    }
    await clock.advance(0);
    expect(events.statuses.at(-1)).toEqual({
      state: 'error',
      error: 'keeps-dropping',
      retryInMs: 60000
    });
    await clock.advance(59999);
    expect(f1.sockets.length).toBe(5);
    await clock.advance(1);
    expect(f1.sockets.length).toBe(6);
    await conn.stop();
  });

  test('a long connection resets the drop streak', async () => {
    const { f1, events, conn, clock } = harness();
    await conn.start();
    for (let i = 0; i < 8; i++) {
      await clock.advance(0);
      await clock.advance(i === 3 ? 25000 : 1000);
      f1.sockets[i].serverDrop();
      await clock.advance(150);
    }
    expect(events.statuses.some((s) => s.error === 'keeps-dropping')).toBe(
      false
    );
    await conn.stop();
  });

  test('a getToken() that never settles times out and is retried', async () => {
    let calls = 0;
    const { f1, events, conn, clock } = harness({
      options: {
        getToken: () => {
          calls++;
          return new Promise(() => {});
        }
      }
    });
    void conn.start();
    await clock.advance(19999);
    expect(calls).toBe(1);
    expect(events.statuses.some((s) => s.error === 'connect-failed')).toBe(
      false
    );
    await clock.advance(1);
    expect(events.statuses.at(-1)).toMatchObject({
      state: 'error',
      error: 'connect-failed',
      retryInMs: 150
    });
    await clock.advance(150);
    expect(calls).toBe(2);
    expect(f1.requests.length).toBe(0);
    await conn.stop();
  });

  test('stop() during negotiate aborts quietly and no callback fires afterwards', async () => {
    const { f1, events, conn, clock } = harness();
    void conn.start();
    await conn.stop('off');
    const n = events.statuses.length;
    await clock.advance(60000);
    expect(f1.sockets.length).toBe(0);
    expect(events.statuses.length).toBe(n);
    expect(conn.state).toBe('stopped');
  });
});

// ---------------------------------------------------------------------------
// real socket: in-process fake SignalR server (Bun.serve)
// ---------------------------------------------------------------------------

describe('loopback mock server (real WebSocket)', () => {
  /** @type {any} */
  let server;
  afterEach(() => server?.stop(true));

  test('handshake, snapshot, split feeds, ping; server close → reconnect with a new epoch; no token on loopback', async () => {
    const upgrades = [];
    const negotiates = [];
    let connections = 0;
    server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch(req, srv) {
        const u = new URL(req.url);
        const h = (k) => req.headers.get(k);
        if (u.pathname === '/signalrcore/negotiate') {
          negotiates.push({
            method: req.method,
            cookie: h('cookie'),
            auth: h('authorization')
          });
          if (req.method === 'OPTIONS') {
            return new Response(null, {
              status: 405,
              headers: { 'set-cookie': 'AWSALBCORS=mock1; Path=/' }
            });
          }
          return Response.json({
            negotiateVersion: 1,
            connectionId: 'c',
            connectionToken: `t${negotiates.length}`
          });
        }
        if (u.pathname === '/signalrcore') {
          upgrades.push({
            search: u.search,
            cookie: h('cookie'),
            ua: h('user-agent'),
            auth: h('authorization')
          });
          if (srv.upgrade(req, { data: { n: connections++ } })) return;
        }
        return new Response('nope', { status: 404 });
      },
      websocket: {
        message(ws, raw) {
          for (const frame of String(raw).split(RS).filter(Boolean)) {
            const msg = JSON.parse(frame);
            if (msg.protocol === 'json') ws.send(`{}${RS}`);
            else if (msg.target === 'Subscribe') {
              const n = ws.data.n;
              ws.send(
                JSON.stringify({
                  type: 3,
                  invocationId: msg.invocationId,
                  result: { SessionInfo: { n } }
                }) + RS
              );
              const feed =
                JSON.stringify({
                  type: 1,
                  target: 'feed',
                  arguments: ['TimingData', { n }, `u${n}`]
                }) + RS;
              ws.send(feed.slice(0, 20)); // split one record over two frames
              ws.send(feed.slice(20) + `{"type":6}${RS}`);
              if (n === 0)
                setTimeout(
                  () => ws.send(`{"type":7,"allowReconnect":true}${RS}`),
                  30
                );
            }
          }
        }
      }
    });

    const snapshots = [];
    const feeds = [];
    const statuses = [];
    let tokenCalls = 0;
    let resolveSecond;
    const second = new Promise((r) => (resolveSecond = r));
    const conn = createLiveConnection({
      url: `http://127.0.0.1:${server.port}/signalrcore`,
      topics: ['SessionInfo', 'TimingData'],
      userAgent: 'TestUA/2.0',
      getToken: async () => {
        tokenCalls++;
        return JWT;
      },
      onSnapshot: (s, e) => {
        snapshots.push([s, e]);
        if (e === 1) resolveSecond();
      },
      onFeed: (...a) => feeds.push(a),
      onStatus: (s) => statuses.push(s)
    });
    await conn.start();
    expect(conn.state).toBe('live');
    await Promise.race([
      second,
      new Promise((_, rej) =>
        setTimeout(() => rej(new Error('no reconnect')), 3000)
      )
    ]);
    await new Promise((r) => setTimeout(r, 30));
    await conn.stop('test');

    expect(snapshots).toEqual([
      [{ SessionInfo: { n: 0 } }, 0],
      [{ SessionInfo: { n: 1 } }, 1]
    ]);
    expect(feeds).toEqual([
      ['TimingData', { n: 0 }, 'u0', 0],
      ['TimingData', { n: 1 }, 'u1', 1]
    ]);
    expect(statuses.filter((s) => s.state === 'live')).toEqual([
      { state: 'live', epoch: 0 },
      { state: 'live', epoch: 1 }
    ]);
    // token rule: never asked for, never sent to loopback
    expect(tokenCalls).toBe(0);
    expect(negotiates.every((n) => n.auth === null)).toBe(true);
    expect(
      negotiates.filter((n) => n.method === 'POST').map((n) => n.cookie)
    ).toEqual(['AWSALBCORS=mock1', 'AWSALBCORS=mock1']);
    expect(upgrades).toEqual([
      {
        search: '?id=t2',
        cookie: 'AWSALBCORS=mock1',
        ua: 'TestUA/2.0',
        auth: null
      },
      {
        search: '?id=t4',
        cookie: 'AWSALBCORS=mock1',
        ua: 'TestUA/2.0',
        auth: null
      }
    ]);
    expect(conn.state).toBe('stopped');
  });
});
