/* global Bun -- bun:test runs this file */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { deflateRawSync } from 'node:zlib';
import {
  ARCHIVE_BASE_URL,
  ARCHIVE_TOPICS,
  F1_LIVETIMING_HOST
} from '../contract.mjs';
import {
  archiveUrl,
  buildArchiveLines,
  dropEarlierRecordings,
  encodeSessionPath,
  splitStreamLine,
  fetchArchive,
  findAnchor,
  inflateZ,
  isValidSessionPath,
  MAX_INFLATED_BYTES,
  parseJsonStream,
  probeArchive,
  resolveArchiveBase,
  utcToMicros
} from './archive.mjs';

const TOKEN =
  'eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ0ZXN0LXVzZXIifQ.c2lnbmF0dXJlLXRlc3Q';
const PATH = '2026/2026-10-11_Singapore_Grand_Prix/2026-10-10_Sprint/';
const FIXTURE_DIR =
  '/run/media/harish/Data/tif1ai-livetiming-fixtures/2026-singapore-sprint-archive';
const HAS_FIXTURE = existsSync(join(FIXTURE_DIR, 'feed.ndjson'));

const z = (obj) =>
  deflateRawSync(Buffer.from(JSON.stringify(obj))).toString('base64');
const BOM = '﻿';
const SESSION_INFO = `${BOM}00:00:00.000{"Path":"${PATH}","StartDate":"2026-10-10T17:00:00","GmtOffset":"08:00:00"}\r\n`;
const TIMING = `${BOM}00:00:01.500{"Lines":{"1":{"Position":"1"}}}\r\n00:00:03.000{"Lines":{"1":{"Position":"2"}}}\r\n`;
const HEARTBEAT = `${BOM}00:00:10.000{"Utc":"2026-10-10T08:30:10.1234567Z","_kf":true}\r\n`;

/** Stub fetch: `routes` maps topic → body string or status number. Records every call. */
function stubFetch(routes) {
  const calls = [];
  const impl = async (url, init) => {
    calls.push({ url, init });
    const topic = decodeURIComponent(
      new URL(url).pathname.split('/').pop()
    ).replace(/\.jsonStream$/, '');
    const r = routes[topic];
    if (r === undefined) return new Response('not found', { status: 404 });
    if (typeof r === 'number') return new Response('x', { status: r });
    if (typeof r === 'function') return r(init);
    return new Response(r, { status: 200 });
  };
  return { impl, calls };
}

const logsOf = () => {
  const logs = [];
  return { logs, log: (m) => logs.push(m) };
};

describe('isValidSessionPath', () => {
  test('accepts SessionInfo.Path shapes', () => {
    expect(isValidSessionPath(PATH)).toBe(true);
    expect(
      isValidSessionPath('2026/2026-11-29_Qatar_Grand_Prix/2026-11-29_Race/')
    ).toBe(true);
  });
  test('rejects everything else', () => {
    for (const p of [
      '',
      null,
      42,
      '2026/2026-11-29_Qatar_Grand_Prix/2026-11-29_Race', // no trailing slash
      '/2026/a/b/',
      '2026/../b/',
      '2026/a/../',
      '2026/./b/',
      '2026/a/b/c/',
      '2026/a b/c/',
      '2026/a/b/?x=1/',
      '2026/a%2F/b/',
      'https://evil.example/a/b/',
      '26/a/b/'
    ]) {
      expect(isValidSessionPath(p)).toBe(false);
    }
  });
});

describe('host rules', () => {
  test('production URLs are https on the F1 host', () => {
    const { base, tokenAllowed } = resolveArchiveBase();
    expect(base).toBe(ARCHIVE_BASE_URL);
    expect(tokenAllowed).toBe(true);
    const url = new URL(archiveUrl(base, tokenAllowed, PATH, 'CarData.z'));
    expect(url.protocol).toBe('https:');
    expect(url.host).toBe(F1_LIVETIMING_HOST);
    expect(url.pathname).toBe(`/static/${PATH}CarData.z.jsonStream`);
  });
  test('test base must be loopback, and never gets the token', () => {
    expect(resolveArchiveBase('http://127.0.0.1:5199/static/')).toEqual({
      base: 'http://127.0.0.1:5199/static/',
      tokenAllowed: false
    });
    expect(() => resolveArchiveBase('https://evil.example/static/')).toThrow();
    expect(() =>
      resolveArchiveBase('https://livetiming.formula1.com.evil.example/')
    ).toThrow();
    expect(() => resolveArchiveBase('ftp://127.0.0.1/static/')).toThrow();
  });
  test('archiveUrl refuses bad topics and paths', () => {
    expect(() =>
      archiveUrl(ARCHIVE_BASE_URL, true, PATH, '../Index')
    ).toThrow();
    expect(() => archiveUrl(ARCHIVE_BASE_URL, true, PATH, 'a/b')).toThrow();
    expect(() =>
      archiveUrl(ARCHIVE_BASE_URL, true, '2026/../x/', 'TimingData')
    ).toThrow();
  });
  test('a non-loopback test base fetches nothing and sends no token', async () => {
    const { impl, calls } = stubFetch({
      SessionInfo: SESSION_INFO,
      TimingData: TIMING
    });
    const res = await fetchArchive({
      sessionPath: PATH,
      token: TOKEN,
      fetchImpl: impl,
      baseUrlForTests: 'https://evil.example/static/'
    });
    expect(res).toEqual({ ok: false, error: 'network' });
    expect(calls.length).toBe(0);
  });
});

describe('parseJsonStream', () => {
  test('strips the BOM, splits CRLF, skips blank and broken lines', () => {
    const text = `${BOM}00:00:00.000{"a":1}\r\n\r\n00:01:02.345"c3RyaW5n"\r\nnot-a-line\r\n01:00:00.001{broken\r\n10:00:00.000{"b":2}`;
    const { entries, bad } = parseJsonStream(text);
    expect(entries).toEqual([
      { o: 0, d: { a: 1 } },
      { o: 62_345, d: 'c3RyaW5n' },
      { o: 36_000_000, d: { b: 2 } }
    ]);
    expect(bad).toBe(2);
  });
});

describe('utcToMicros', () => {
  test('truncates the fraction to µs and treats no zone as UTC', () => {
    const base = Date.UTC(2026, 9, 10, 8, 17, 35) * 1000;
    expect(utcToMicros('2026-10-10T08:17:35.1234567Z')).toBe(base + 123_456);
    expect(utcToMicros('2026-10-10T08:17:35.12Z')).toBe(base + 120_000);
    expect(utcToMicros('2026-10-10T08:17:35')).toBe(base);
    expect(utcToMicros('nope')).toBe(null);
  });
});

describe('findAnchor', () => {
  const streams = (obj) =>
    new Map(
      Object.entries(obj).map(([k, v]) => [k, parseJsonStream(v).entries])
    );

  test('CarData.z first entry Utc minus its offset', () => {
    const car = `${BOM}00:00:02.000"${z({ Entries: [{ Utc: '2026-10-10T08:30:02.5009999Z', Cars: {} }] })}"\r\n`;
    const a = findAnchor(
      streams({
        'CarData.z': car,
        Heartbeat: HEARTBEAT,
        SessionInfo: SESSION_INFO
      })
    );
    expect(a.source).toBe('CarData.z');
    expect(a.t0Micros).toBe(Date.UTC(2026, 9, 10, 8, 30, 0) * 1000 + 500_999);
  });
  test('no .z files (free account) → Heartbeat', () => {
    const a = findAnchor(
      streams({ Heartbeat: HEARTBEAT, SessionInfo: SESSION_INFO })
    );
    expect(a.source).toBe('Heartbeat');
    expect(a.approximate).toBe(false);
    expect(a.t0Micros).toBe(Date.UTC(2026, 9, 10, 8, 30, 0) * 1000 + 123_456);
  });
  test('Position.z Timestamp when there is no CarData.z', () => {
    const pos = `${BOM}00:00:04.000"${z({ Position: [{ Timestamp: '2026-10-10T08:30:05.0000000Z', Entries: {} }] })}"\r\n`;
    const a = findAnchor(streams({ 'Position.z': pos, Heartbeat: HEARTBEAT }));
    expect(a.source).toBe('Position.z');
    expect(a.t0Micros).toBe(Date.UTC(2026, 9, 10, 8, 30, 1) * 1000);
  });
  test('RaceControlMessages Utc (array and keyed patch)', () => {
    const rcm = `${BOM}00:00:20.000{"Messages":[{"Utc":"2026-10-10T08:30:20","Message":"GREEN LIGHT"}]}\r\n00:00:30.000{"Messages":{"1":{"Utc":"2026-10-10T08:30:31"}}}\r\n`;
    const a = findAnchor(
      streams({ RaceControlMessages: rcm, SessionInfo: SESSION_INFO })
    );
    expect(a.source).toBe('RaceControlMessages');
    expect(a.approximate).toBe(true);
    expect(a.t0Micros).toBe(Date.UTC(2026, 9, 10, 8, 30, 0) * 1000);
  });
  test('SessionInfo StartDate − GmtOffset pinned to Started (negative offset too)', () => {
    const info = `${BOM}00:00:00.000{"StartDate":"2026-10-25T14:00:00","GmtOffset":"-05:00:00"}\r\n`;
    const status = `${BOM}00:00:05.000{"Status":"Inactive"}\r\n01:00:00.000{"Status":"Started"}\r\n`;
    const a = findAnchor(streams({ SessionInfo: info, SessionStatus: status }));
    expect(a.source).toBe('SessionInfo.StartDate@Started');
    expect(a.t0Micros).toBe(
      (Date.UTC(2026, 9, 25, 19, 0, 0) - 3_600_000) * 1000
    );
    const b = findAnchor(streams({ SessionInfo: info }));
    expect(b.source).toBe('SessionInfo.StartDate@0');
    expect(b.t0Micros).toBe(Date.UTC(2026, 9, 25, 19, 0, 0) * 1000);
  });
  test('nothing usable → null', () => {
    expect(findAnchor(streams({ TimingData: TIMING }))).toBe(null);
  });
});

describe('buildArchiveLines', () => {
  test('marker first, then lines sorted by (offset, topic, index), r = u in ms', () => {
    const streams = new Map([
      ['TrackStatus', [{ o: 0, d: { Status: '1' } }]],
      [
        'SessionInfo',
        [
          { o: 0, d: { x: 1 } },
          { o: 0, d: { x: 2 } }
        ]
      ],
      ['TimingData', [{ o: 1, d: {} }]]
    ]);
    const t0Micros = Date.UTC(2026, 9, 10, 8, 0, 0) * 1000 + 999_999;
    const lines = buildArchiveLines({
      sessionPath: PATH,
      streams,
      topics: ['SessionInfo'],
      anchor: { t0Micros },
      epoch: 2
    }).map((l) => JSON.parse(l));
    expect(lines[0]).toEqual({
      r: Date.UTC(2026, 9, 10, 8, 0, 0) + 999,
      e: 2,
      t: '__archive__',
      u: '2026-10-10T08:00:00.999Z',
      d: { path: PATH, topics: ['SessionInfo'] },
      a: 1
    });
    expect(lines.slice(1).map((l) => [l.t, l.d.x ?? null])).toEqual([
      ['SessionInfo', 1],
      ['SessionInfo', 2],
      ['TrackStatus', null],
      ['TimingData', null]
    ]);
    expect(lines[4].u).toBe('2026-10-10T08:00:01.000Z');
    expect(lines[4].r).toBe(Date.UTC(2026, 9, 10, 8, 0, 1));
    expect(lines.every((l) => l.a === 1 && l.e === 2)).toBe(true);
  });
});

describe('status mapping (stub fetch, production URL)', () => {
  test('sends the Bearer token and a UA only to the F1 host, never logs it', async () => {
    const { impl, calls } = stubFetch({
      SessionInfo: SESSION_INFO,
      TimingData: TIMING,
      Heartbeat: HEARTBEAT
    });
    const { logs, log } = logsOf();
    const res = await fetchArchive({
      sessionPath: PATH,
      token: TOKEN,
      fetchImpl: impl,
      log,
      userAgent: 'UA-test'
    });
    expect(res.ok).toBe(true);
    expect(res.topics).toEqual(['SessionInfo', 'TimingData', 'Heartbeat']);
    expect(res.anchor).toBe('Heartbeat');
    // SessionInfo is fetched once (the probe) and every ARCHIVE_TOPICS file once.
    expect(calls.length).toBe(ARCHIVE_TOPICS.length);
    for (const c of calls) {
      const u = new URL(c.url);
      expect(u.protocol).toBe('https:');
      expect(u.host).toBe(F1_LIVETIMING_HOST);
      expect(c.url.startsWith(ARCHIVE_BASE_URL + PATH)).toBe(true);
      expect(c.init.headers.Authorization).toBe(`Bearer ${TOKEN}`);
      expect(c.init.headers['User-Agent']).toBe('UA-test');
      expect(c.init.redirect).toBe('manual');
    }
    const all = logs.join('\n');
    expect(all).not.toContain(TOKEN);
    expect(all).not.toContain('Bearer');
    expect(all).toContain('anchor Heartbeat');
    const parsed = res.lines.map((l) => JSON.parse(l));
    expect(parsed[0].t).toBe('__archive__');
    expect(parsed.length).toBe(1 + 1 + 2 + 1);
  });

  test('logger that echoes a token still never sees it', async () => {
    const { impl } = stubFetch({ SessionInfo: 401 });
    const { logs, log } = logsOf();
    await fetchArchive({
      sessionPath: PATH,
      token: TOKEN,
      fetchImpl: impl,
      log
    });
    expect(logs.length).toBeGreaterThan(0);
    expect(logs.join('\n')).not.toContain(TOKEN);
  });

  const cases = [
    ['401 on SessionInfo', { SessionInfo: 401 }, 'auth'],
    ['403 on SessionInfo', { SessionInfo: 403 }, 'not-yet'],
    ['404 on SessionInfo', {}, 'not-yet'],
    ['404 on TimingData', { SessionInfo: SESSION_INFO }, 'not-yet'],
    [
      '403 on TimingData',
      { SessionInfo: SESSION_INFO, TimingData: 403 },
      'not-yet'
    ],
    [
      '401 on an optional topic',
      { SessionInfo: SESSION_INFO, TimingData: TIMING, 'CarData.z': 401 },
      'auth'
    ],
    [
      '500 on an optional topic',
      { SessionInfo: SESSION_INFO, TimingData: TIMING, WeatherData: 500 },
      'network'
    ],
    ['500 on SessionInfo', { SessionInfo: 503 }, 'network'],
    [
      '302 on an optional topic',
      { SessionInfo: SESSION_INFO, TimingData: TIMING, TeamRadio: 302 },
      'network'
    ]
  ];
  for (const [name, routes, error] of cases) {
    test(`${name} → ${error}`, async () => {
      const { impl } = stubFetch({ Heartbeat: HEARTBEAT, ...routes });
      expect(
        await fetchArchive({ sessionPath: PATH, token: TOKEN, fetchImpl: impl })
      ).toEqual({ ok: false, error });
    });
  }

  test('missing (404) or forbidden (403) optional topics are skipped', async () => {
    const { impl } = stubFetch({
      SessionInfo: SESSION_INFO,
      TimingData: TIMING,
      Heartbeat: HEARTBEAT,
      'CarData.z': 403
    });
    const res = await fetchArchive({
      sessionPath: PATH,
      token: TOKEN,
      fetchImpl: impl
    });
    expect(res.ok).toBe(true);
    expect(res.topics).toEqual(['SessionInfo', 'TimingData', 'Heartbeat']);
    expect(JSON.parse(res.lines[0]).d.topics).toEqual([
      'SessionInfo',
      'TimingData',
      'Heartbeat'
    ]);
  });

  test('invalid path → unknown-session; no token → auth; neither fetches', async () => {
    const { impl, calls } = stubFetch({ SessionInfo: SESSION_INFO });
    expect(
      await fetchArchive({
        sessionPath: '2026/../x/',
        token: TOKEN,
        fetchImpl: impl
      })
    ).toEqual({
      ok: false,
      error: 'unknown-session'
    });
    expect(
      await fetchArchive({ sessionPath: PATH, token: null, fetchImpl: impl })
    ).toEqual({ ok: false, error: 'auth' });
    expect(
      await fetchArchive({ sessionPath: PATH, token: '', fetchImpl: impl })
    ).toEqual({ ok: false, error: 'auth' });
    expect(calls.length).toBe(0);
  });

  test('a thrown fetch → network', async () => {
    const impl = async () => {
      throw new TypeError('fetch failed');
    };
    expect(
      await fetchArchive({ sessionPath: PATH, token: TOKEN, fetchImpl: impl })
    ).toEqual({ ok: false, error: 'network' });
  });

  test('timeout covers a slow body → network', async () => {
    const slow = (init) => {
      const body = new ReadableStream({
        start(c) {
          c.enqueue(new TextEncoder().encode('00:00:00.000{'));
          init.signal.addEventListener('abort', () =>
            c.error(new Error('aborted'))
          );
        }
      });
      return new Response(body, { status: 200 });
    };
    const { impl } = stubFetch({
      SessionInfo: SESSION_INFO,
      TimingData: slow,
      Heartbeat: HEARTBEAT
    });
    expect(
      await fetchArchive({
        sessionPath: PATH,
        token: TOKEN,
        fetchImpl: impl,
        timeoutMs: 100
      })
    ).toEqual({
      ok: false,
      error: 'network'
    });
  });

  test('the timeout is a stall timeout: a slow but steady body completes', async () => {
    const trickle = () => {
      const parts = TIMING.match(/[\s\S]{1,12}/g);
      const body = new ReadableStream({
        async pull(c) {
          await new Promise((r) => setTimeout(r, 40));
          const p = parts.shift();
          if (p === undefined) c.close();
          else c.enqueue(new TextEncoder().encode(p));
        }
      });
      return new Response(body, { status: 200 });
    };
    const { impl } = stubFetch({
      SessionInfo: SESSION_INFO,
      TimingData: trickle,
      Heartbeat: HEARTBEAT
    });
    // ~6 chunks × 40 ms > 100 ms in total, but never 100 ms without progress
    const res = await fetchArchive({
      sessionPath: PATH,
      token: TOKEN,
      fetchImpl: impl,
      timeoutMs: 100
    });
    expect(res.ok).toBe(true);
    expect(res.topics).toContain('TimingData');
  });

  test('outer abort signal → network', async () => {
    const ctl = new AbortController();
    ctl.abort();
    const { impl } = stubFetch({
      SessionInfo: SESSION_INFO,
      TimingData: TIMING
    });
    expect(
      await fetchArchive({
        sessionPath: PATH,
        token: TOKEN,
        fetchImpl: impl,
        signal: ctl.signal
      })
    ).toEqual({
      ok: false,
      error: 'network'
    });
  });
});

describe('probeArchive', () => {
  const probe = (routes, extra = {}) => {
    const { impl, calls } = stubFetch(routes);
    return probeArchive({
      sessionPath: PATH,
      token: TOKEN,
      fetchImpl: impl,
      ...extra
    }).then((r) => ({ r, calls }));
  };
  test('ready / not-yet / auth / network', async () => {
    const ready = await probe({ SessionInfo: SESSION_INFO });
    expect(ready.r).toBe('ready');
    expect(ready.calls.length).toBe(1);
    expect(ready.calls[0].url).toBe(
      `${ARCHIVE_BASE_URL}${PATH}SessionInfo.jsonStream`
    );
    expect((await probe({})).r).toBe('not-yet');
    expect((await probe({ SessionInfo: 403 })).r).toBe('not-yet');
    expect((await probe({ SessionInfo: 401 })).r).toBe('auth');
    expect((await probe({ SessionInfo: 502 })).r).toBe('network');
    expect((await probe({ SessionInfo: 301 })).r).toBe('network');
  });
  test('bad input never fetches', async () => {
    const a = await probe({ SessionInfo: SESSION_INFO }, { sessionPath: 'x/' });
    expect(a.r).toBe('unknown-session');
    expect(a.calls.length).toBe(0);
    const b = await probe({ SessionInfo: SESSION_INFO }, { token: null });
    expect(b.r).toBe('auth');
    expect(b.calls.length).toBe(0);
  });
});

describe('redirects (real fetch, loopback)', () => {
  let target;
  let redirector;
  let targetHits = 0;
  beforeAll(() => {
    target = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch() {
        targetHits++;
        return new Response(SESSION_INFO);
      }
    });
    redirector = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch(req) {
        const u = new URL(req.url);
        return new Response(null, {
          status: 302,
          headers: { Location: `http://127.0.0.1:${target.port}${u.pathname}` }
        });
      }
    });
  });
  afterAll(() => {
    target?.stop(true);
    redirector?.stop(true);
  });
  test('a 302 is refused and never followed', async () => {
    const base = `http://127.0.0.1:${redirector.port}/static/`;
    expect(
      await probeArchive({
        sessionPath: PATH,
        token: TOKEN,
        baseUrlForTests: base
      })
    ).toBe('network');
    expect(
      await fetchArchive({
        sessionPath: PATH,
        token: TOKEN,
        baseUrlForTests: base
      })
    ).toEqual({
      ok: false,
      error: 'network'
    });
    expect(targetHits).toBe(0);
  });
});

describe.skipIf(!HAS_FIXTURE)(
  'Singapore Sprint 2026 archive (real files)',
  () => {
    let server;
    const seenAuth = [];
    beforeAll(() => {
      const files = new Set(
        readdirSync(FIXTURE_DIR).filter((f) => f.endsWith('.jsonStream'))
      );
      server = Bun.serve({
        port: 0,
        hostname: '127.0.0.1',
        fetch(req) {
          seenAuth.push(req.headers.get('authorization'));
          const u = new URL(req.url);
          const prefix = `/static/${PATH}`;
          const name = decodeURIComponent(u.pathname.slice(prefix.length));
          if (!u.pathname.startsWith(prefix) || !files.has(name))
            return new Response('no', { status: 404 });
          return new Response(Bun.file(join(FIXTURE_DIR, name)));
        }
      });
    });
    afterAll(() => server?.stop(true));

    test('lines, order and UTC anchor match the prototype feed.ndjson', async () => {
      const { logs, log } = logsOf();
      const res = await fetchArchive({
        sessionPath: PATH,
        token: TOKEN,
        log,
        epoch: 0,
        baseUrlForTests: `http://127.0.0.1:${server.port}/static/`
      });
      expect(res.ok).toBe(true);
      expect(res.anchor).toBe('CarData.z');
      expect(logs.join('\n')).toContain('anchor CarData.z');
      expect(seenAuth.every((h) => h === null)).toBe(true); // never a token on loopback
      expect([...res.topics].sort()).toEqual([
        'CarData.z',
        'DriverList',
        'LapCount',
        'Position.z',
        'SessionInfo',
        'SessionStatus',
        'TimingAppData',
        'TimingData',
        'TrackStatus'
      ]);

      const expected = readFileSync(join(FIXTURE_DIR, 'feed.ndjson'), 'utf8')
        .split('\n')
        .filter(Boolean);
      expect(res.lines.length).toBe(expected.length + 1);
      const marker = JSON.parse(res.lines[0]);
      expect(marker.t).toBe('__archive__');
      expect(marker.d.path).toBe(PATH);
      expect(marker.a).toBe(1);
      expect(marker.r).toBeLessThanOrEqual(JSON.parse(expected[0]).r);

      let mismatches = 0;
      for (let i = 0; i < expected.length; i++) {
        const got = JSON.parse(res.lines[i + 1]);
        const want = JSON.parse(expected[i]);
        if (
          got.t !== want.t ||
          got.u !== want.u ||
          got.r !== want.r ||
          got.e !== 0 ||
          got.a !== 1
        ) {
          if (mismatches++ < 5)
            console.log('mismatch', i, {
              got: [got.t, got.u, got.r],
              want: [want.t, want.u, want.r]
            });
          continue;
        }
        if (i === 0 || i === expected.length - 1 || i % 997 === 0)
          expect(got.d).toEqual(want.d);
      }
      expect(mismatches).toBe(0);
    }, 60_000);
  }
);

describe('inflateZ output cap (R1 finding 6)', () => {
  test('refuses a payload that inflates past the cap', () => {
    // a few KB of base64 that inflates to 2 MB of JSON
    const bomb = z({ pad: ' '.repeat(2 * 1024 * 1024) });
    expect(bomb.length).toBeLessThan(16 * 1024);
    expect(inflateZ(bomb, 1024 * 1024)).toBeNull();
    expect(inflateZ(bomb, 4 * 1024 * 1024)).not.toBeNull();
  });

  test('the default cap is 32 MB', () => {
    expect(MAX_INFLATED_BYTES).toBe(32 * 1024 * 1024);
    const bomb = deflateRawSync(
      Buffer.alloc(MAX_INFLATED_BYTES + 1, 32)
    ).toString('base64');
    expect(inflateZ(bomb)).toBeNull();
  });
});

// V3 M1: F1's real 2026 paths (from the 2026 data repo's session_info.json).
describe('Unicode session paths (V3 M1)', () => {
  const SAO = '2026/2026-11-08_São_Paulo_Grand_Prix/2026-11-06_Practice_1/';
  const SAO_ENCODED =
    '2026/2026-11-08_S%C3%A3o_Paulo_Grand_Prix/2026-11-06_Practice_1/';
  const MEX = '2026/2026-11-01_Mexico_City_Grand_Prix/2026-11-01_Race/';

  test('São Paulo and Mexico City paths are valid', () => {
    expect(isValidSessionPath(SAO)).toBe(true);
    expect(isValidSessionPath(MEX)).toBe(true);
    for (const bad of [
      '2026/São Paulo/x/',
      '2026/São/../',
      '2026/a%C3%A3/b/',
      '2026/São/b/c/'
    ]) {
      expect(isValidSessionPath(bad)).toBe(false);
    }
  });

  test('archiveUrl percent-encodes the segments; ASCII paths are unchanged', () => {
    expect(encodeSessionPath(SAO)).toBe(SAO_ENCODED);
    expect(encodeSessionPath(MEX)).toBe(MEX);
    const sao = new URL(archiveUrl(ARCHIVE_BASE_URL, true, SAO, 'TimingData'));
    expect(sao.host).toBe(F1_LIVETIMING_HOST);
    expect(sao.pathname).toBe(`/static/${SAO_ENCODED}TimingData.jsonStream`);
    expect(archiveUrl(ARCHIVE_BASE_URL, true, MEX, 'TimingData')).toBe(
      `${ARCHIVE_BASE_URL}${MEX}TimingData.jsonStream`
    );
  });

  test('fetchArchive fills a São Paulo session', async () => {
    const info = `${BOM}00:00:00.000{"Path":"${SAO}","StartDate":"2026-11-06T11:30:00","GmtOffset":"-03:00:00"}\r\n`;
    const { impl, calls } = stubFetch({
      SessionInfo: info,
      TimingData: TIMING,
      Heartbeat: HEARTBEAT
    });
    const res = await fetchArchive({
      sessionPath: SAO,
      token: TOKEN,
      fetchImpl: impl
    });
    expect(res.ok).toBe(true);
    expect(calls.length).toBeGreaterThan(0);
    for (const c of calls) {
      expect(c.url.startsWith(ARCHIVE_BASE_URL + SAO_ENCODED)).toBe(true);
    }
  });
});

// The 2026 Mexico City race folder: Saturday FP3 on day 0, the race on day 1
// (`1.01:46:23.757`), one clock (2026 data repo, MexicoRaceArchiveFix.py).
describe('day-prefixed offsets (Mexico City 2026 race archive)', () => {
  const DAY = 86_400_000;
  const RACE = DAY + (1 * 3600 + 46 * 60 + 23) * 1000 + 757;

  test('splitStreamLine reads D.HH:MM:SS.mmm', () => {
    expect(splitStreamLine('1.01:46:23.757{"a":1}')).toEqual({
      ms: RACE,
      rest: '{"a":1}'
    });
    expect(splitStreamLine('01:46:23.757{}')?.ms).toBe(RACE - DAY);
    expect(parseJsonStream('1.01:46:23.757{"a":1}\r\n')).toEqual({
      entries: [{ o: RACE, d: { a: 1 } }],
      bad: 0
    });
  });

  test('dropEarlierRecordings keeps the race and the initial session state', () => {
    const streams = new Map([
      ['SessionInfo', [{ o: 0, d: { Name: 'Race' } }]],
      [
        'TrackStatus',
        [
          { o: 0, d: { Status: '1' } },
          { o: 5000, d: {} }
        ]
      ],
      [
        'TimingData',
        [
          { o: 0, d: { fp3: true } },
          { o: 60_000, d: { fp3: true } },
          { o: RACE, d: { race: true } }
        ]
      ]
    ]);
    expect(dropEarlierRecordings(streams)).toBe(3);
    expect(streams.get('SessionInfo')).toEqual([{ o: 0, d: { Name: 'Race' } }]);
    expect(streams.get('TrackStatus')).toEqual([{ o: 0, d: { Status: '1' } }]);
    expect(streams.get('TimingData')).toEqual([{ o: RACE, d: { race: true } }]);
  });

  test('a one-day stream is untouched', () => {
    const entries = [
      { o: 0, d: {} },
      { o: DAY - 1, d: {} }
    ];
    const streams = new Map([['TimingData', entries]]);
    expect(dropEarlierRecordings(streams)).toBe(0);
    expect(streams.get('TimingData')).toEqual(entries);
  });

  test('fetchArchive replays the race block, not the Saturday one', async () => {
    const MEX = '2026/2026-11-01_Mexico_City_Grand_Prix/2026-11-01_Race/';
    const { impl } = stubFetch({
      SessionInfo: `${BOM}00:00:00.000{"Path":"${MEX}","StartDate":"2026-11-01T14:00:00","GmtOffset":"-06:00:00"}\r\n`,
      TimingData: `${BOM}00:00:01.500{"Lines":{"1":{"fp3":true}}}\r\n1.01:46:30.000{"Lines":{"1":{"race":true}}}\r\n`,
      Heartbeat: `${BOM}1.01:46:40.000{"Utc":"2026-11-01T19:09:14.1234567Z","_kf":true}\r\n`
    });
    const res = await fetchArchive({
      sessionPath: MEX,
      token: TOKEN,
      fetchImpl: impl
    });
    expect(res.ok).toBe(true);
    const timing = res.lines
      .map((l) => JSON.parse(l))
      .filter((l) => l.t === 'TimingData');
    expect(timing.map((l) => l.d)).toEqual([{ Lines: { 1: { race: true } } }]);
    expect(timing[0].u.startsWith('2026-11-01T19:09:04')).toBe(true);
  });
});

// V4 m-B: one transient failure no longer fails a whole replay download.
describe('retries (V4 m-B)', () => {
  const WEATHER = `${BOM}00:00:05.000{"AirTemp":"30.1"}\r\n`;
  const flaky = (failures, status, body) => {
    let n = 0;
    return () =>
      ++n <= failures
        ? new Response('x', { status })
        : new Response(body, { status: 200 });
  };
  const hits = (calls, topic) =>
    calls.filter((c) => c.url.includes(`/${topic}.jsonStream`)).length;

  test('a 503 then 200 on an optional topic: tried again, the download completes', async () => {
    const { impl, calls } = stubFetch({
      SessionInfo: SESSION_INFO,
      TimingData: TIMING,
      Heartbeat: HEARTBEAT,
      WeatherData: flaky(1, 503, WEATHER)
    });
    const res = await fetchArchive({
      sessionPath: PATH,
      token: TOKEN,
      fetchImpl: impl,
      retryDelaysMs: [0, 0]
    });
    expect(res.ok).toBe(true);
    expect(res.topics).toContain('WeatherData');
    expect(hits(calls, 'WeatherData')).toBe(2);
  });

  test('a thrown fetch on the probe is tried again', async () => {
    let n = 0;
    const { impl: inner } = stubFetch({ SessionInfo: SESSION_INFO });
    const impl = async (url, init) => {
      if (++n === 1) throw new TypeError('fetch failed');
      return inner(url, init);
    };
    expect(
      await probeArchive({
        sessionPath: PATH,
        token: TOKEN,
        fetchImpl: impl,
        retryDelaysMs: [0, 0]
      })
    ).toBe('ready');
    expect(n).toBe(2);
  });

  test('three 5xx in a row → network (two retries, never silently incomplete)', async () => {
    const { impl, calls } = stubFetch({
      SessionInfo: SESSION_INFO,
      TimingData: TIMING,
      Heartbeat: HEARTBEAT,
      WeatherData: 502
    });
    expect(
      await fetchArchive({
        sessionPath: PATH,
        token: TOKEN,
        fetchImpl: impl,
        retryDelaysMs: [0, 0]
      })
    ).toEqual({ ok: false, error: 'network' });
    expect(hits(calls, 'WeatherData')).toBe(3);
  });

  test('a 429 that persists on an optional topic → network, not skipped', async () => {
    const { impl } = stubFetch({
      SessionInfo: SESSION_INFO,
      TimingData: TIMING,
      Heartbeat: HEARTBEAT,
      WeatherData: 429
    });
    expect(
      await fetchArchive({
        sessionPath: PATH,
        token: TOKEN,
        fetchImpl: impl,
        retryDelaysMs: [0, 0]
      })
    ).toEqual({ ok: false, error: 'network' });
  });

  test('a 404 is not retried', async () => {
    const { impl, calls } = stubFetch({
      SessionInfo: SESSION_INFO,
      TimingData: TIMING,
      Heartbeat: HEARTBEAT
    });
    const res = await fetchArchive({
      sessionPath: PATH,
      token: TOKEN,
      fetchImpl: impl,
      retryDelaysMs: [0, 0]
    });
    expect(res.ok).toBe(true);
    expect(hits(calls, 'WeatherData')).toBe(1);
  });

  test('an abort during the wait ends at once, without another request', async () => {
    const outer = new AbortController();
    const { impl, calls } = stubFetch({ SessionInfo: 503 });
    const started = Date.now();
    const pending = probeArchive({
      sessionPath: PATH,
      token: TOKEN,
      fetchImpl: impl,
      signal: outer.signal,
      retryDelaysMs: [60_000, 60_000]
    });
    await new Promise((r) => setTimeout(r, 20));
    outer.abort();
    expect(await pending).toBe('network');
    expect(calls.length).toBe(1);
    expect(Date.now() - started).toBeLessThan(5_000);
  });
});
