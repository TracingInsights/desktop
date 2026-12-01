// RPE (feature 4): F1's season index (archive-index.mjs) and the archive
// download's progress (archive.mjs onProgress). bun test src/live/engine/archive-index.test.mjs
import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { REPLAY_TOPICS } from '../contract.mjs';
import {
  fetchArchiveIndex,
  indexUrl,
  INDEX_BASE_URL,
  isArchiveSessionPath,
  isSupportSeriesPath,
  localToUtcMs,
  parseArchiveIndex,
  toArchiveListing
} from './archive-index.mjs';
import { fetchArchive } from './archive.mjs';

const TOKEN =
  'eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ0ZXN0LXVzZXIifQ.c2lnbmF0dXJlLXRlc3Q';
const BOM = '﻿';

/** An index in the recorded SessionInfo key family (Meeting / session fields). */
const INDEX = {
  Year: 2026,
  Meetings: [
    {
      Key: 1296,
      Name: 'Singapore Grand Prix',
      OfficialName: 'FORMULA 1 SINGAPORE AIRLINES SINGAPORE GRAND PRIX 2026',
      Location: 'Marina Bay',
      Number: 17,
      Country: { Key: 157, Code: 'SGP', Name: 'Singapore' },
      Circuit: { Key: 61, ShortName: 'Singapore' },
      Sessions: [
        {
          Key: 11383,
          Type: 'Race',
          Name: 'Sprint',
          StartDate: '2026-10-10T17:00:00',
          EndDate: '2026-10-10T18:00:00',
          GmtOffset: '08:00:00',
          Path: '2026/2026-10-11_Singapore_Grand_Prix/2026-10-10_Sprint/'
        },
        {
          Key: 11380,
          Type: 'Practice',
          Name: 'Practice 1',
          StartDate: '2026-10-09T17:30:00',
          GmtOffset: '08:00:00',
          Path: '2026/2026-10-11_Singapore_Grand_Prix/2026-10-09_Practice_1/',
          Secret: 'never copied'
        },
        // not written yet / cancelled: no Path
        {
          Key: 11385,
          Type: 'Race',
          Name: 'Race',
          StartDate: '2026-10-11T20:00:00'
        },
        // a path that escapes
        { Key: 1, Type: 'Race', Name: 'Bad', Path: '2026/../x/' }
      ]
    },
    {
      Key: 1295,
      Name: 'Azerbaijan Grand Prix',
      Location: 'Baku',
      Number: 16,
      Country: { Name: 'Azerbaijan' },
      Sessions: {
        0: {
          Key: 11370,
          Type: 'Qualifying',
          Name: 'Qualifying',
          StartDate: '2026-09-26T16:00:00',
          GmtOffset: '04:00:00',
          Path: '2026/2026-09-27_Azerbaijan_Grand_Prix/2026-09-26_Qualifying/'
        }
      }
    },
    // only sessions of another year → dropped
    {
      Name: 'Old',
      Sessions: [
        {
          Name: 'Race',
          Type: 'Race',
          Path: '2025/2025-12-07_Abu_Dhabi_Grand_Prix/2025-12-07_Race/'
        }
      ]
    },
    { Name: 'No sessions', Sessions: [] }
  ]
};

describe('parseArchiveIndex', () => {
  test('copies the documented fields, skips sessions without a valid Path, orders by start', () => {
    const listing = parseArchiveIndex(INDEX, 2026);
    expect(listing.year).toBe(2026);
    expect(listing.meetings.map((m) => m.name)).toEqual([
      'Azerbaijan Grand Prix',
      'Singapore Grand Prix'
    ]);
    const sg = listing.meetings[1];
    expect(sg).toEqual({
      name: 'Singapore Grand Prix',
      officialName: 'FORMULA 1 SINGAPORE AIRLINES SINGAPORE GRAND PRIX 2026',
      location: 'Marina Bay',
      country: 'Singapore',
      number: 17,
      sessions: [
        {
          name: 'Practice 1',
          type: 'Practice',
          path: '2026/2026-10-11_Singapore_Grand_Prix/2026-10-09_Practice_1/',
          sessionKey:
            '2026_2026-10-11_Singapore_Grand_Prix_2026-10-09_Practice_1',
          startsAt: Date.parse('2026-10-09T09:30:00Z')
        },
        {
          name: 'Sprint',
          type: 'Race',
          path: '2026/2026-10-11_Singapore_Grand_Prix/2026-10-10_Sprint/',
          sessionKey: '2026_2026-10-11_Singapore_Grand_Prix_2026-10-10_Sprint',
          startsAt: Date.parse('2026-10-10T09:00:00Z'),
          endsAt: Date.parse('2026-10-10T10:00:00Z')
        }
      ]
    });
    // index-keyed objects instead of arrays are read too
    expect(listing.meetings[0].sessions[0].sessionKey).toBe(
      '2026_2026-09-27_Azerbaijan_Grand_Prix_2026-09-26_Qualifying'
    );
  });

  test('garbage in → empty listing, never a throw', () => {
    for (const raw of [
      null,
      42,
      'x',
      { Meetings: 'no' },
      { Meetings: [null, 1] }
    ])
      expect(parseArchiveIndex(raw, 2026)).toEqual({
        year: 2026,
        meetings: []
      });
  });

  test('localToUtcMs applies GmtOffset (west of UTC too)', () => {
    expect(localToUtcMs('2026-10-10T17:00:00', '08:00:00')).toBe(
      Date.parse('2026-10-10T09:00:00Z')
    );
    expect(localToUtcMs('2026-10-25T14:00:00', '-05:00:00')).toBe(
      Date.parse('2026-10-25T19:00:00Z')
    );
    expect(localToUtcMs('nope', '08:00:00')).toBeUndefined();
  });

  test('isArchiveSessionPath', () => {
    expect(isArchiveSessionPath('2026/a_b/c_d/')).toBe(true);
    // V3 M1: São Paulo was dropped from the listing by an ASCII-only rule
    expect(
      isArchiveSessionPath(
        '2026/2026-11-08_São_Paulo_Grand_Prix/2026-11-06_Practice_1/'
      )
    ).toBe(true);
    expect(
      isArchiveSessionPath(
        '2026/2026-11-01_Mexico_City_Grand_Prix/2026-11-01_Race/'
      )
    ).toBe(true);
    expect(isArchiveSessionPath('2026/São Paulo/x/')).toBe(false);
    for (const p of ['2026/a/../', '2026/a/b', '/2026/a/b/', 'https://x/', 7])
      expect(isArchiveSessionPath(p)).toBe(false);
  });
});

describe('support series (V3 m27)', () => {
  test('F2 / F3 session paths are not listed as F1 sessions', () => {
    const meeting = (path) => ({
      Name: 'Bahrain Grand Prix',
      Location: 'Sakhir',
      Sessions: [
        {
          Name: 'Race',
          Type: 'Race',
          Path: '2026/2026-04-12_Bahrain_Grand_Prix/2026-04-12_Race/',
          StartDate: '2026-04-12T18:00:00',
          GmtOffset: '03:00:00'
        },
        {
          Name: 'Feature Race',
          Type: 'Race',
          Path: path,
          StartDate: '2026-04-12T10:00:00',
          GmtOffset: '03:00:00'
        }
      ]
    });
    for (const path of [
      '2026/2026-04-12_Bahrain_Grand_Prix/2026-04-12_F2_Feature_Race/',
      '2026/2026-04-12_Bahrain_Grand_Prix/2026-04-11_F3_Sprint_Race/'
    ]) {
      expect(isSupportSeriesPath(path)).toBe(true);
      const listing = parseArchiveIndex({ Meetings: [meeting(path)] }, 2026);
      expect(listing.meetings[0].sessions.map((s) => s.path)).toEqual([
        '2026/2026-04-12_Bahrain_Grand_Prix/2026-04-12_Race/'
      ]);
    }
    for (const path of [
      '2026/2026-04-12_Bahrain_Grand_Prix/2026-04-12_Race/',
      '2026/2026-04-12_Bahrain_Grand_Prix/2026-04-10_Practice_2/',
      '2026/2026-11-08_São_Paulo_Grand_Prix/2026-11-06_Practice_1/'
    ]) {
      expect(isSupportSeriesPath(path)).toBe(false);
    }
  });
});

describe('toArchiveListing', () => {
  test('keeps only documented fields and paths that map to their key', () => {
    const listing = parseArchiveIndex(INDEX, 2026);
    const dirty = JSON.parse(JSON.stringify(listing));
    dirty.extra = 'x';
    dirty.meetings[0].token = TOKEN;
    dirty.meetings[1].sessions[0].sessionKey = 'other';
    dirty.meetings[1].sessions[1].secret = 'x';
    const clean = toArchiveListing(dirty);
    expect(JSON.stringify(clean)).not.toContain(TOKEN);
    expect(JSON.stringify(clean)).not.toContain('secret');
    expect(clean?.meetings[1].sessions.map((s) => s.name)).toEqual(['Sprint']);
    expect(toArchiveListing({ year: 1999, meetings: [] })).toBeNull();
  });
});

/** Stub fetch recording every call. */
function stub(respond) {
  const calls = [];
  return {
    calls,
    impl: async (url, init) => {
      calls.push({ url, init });
      return respond(url, init);
    }
  };
}

describe('fetchArchiveIndex', () => {
  test('GETs https://livetiming.formula1.com/static/<year>/Index.json with the token; BOM stripped', async () => {
    const f = stub(
      () => new Response(BOM + JSON.stringify(INDEX), { status: 200 })
    );
    const logs = [];
    const result = await fetchArchiveIndex({
      year: 2026,
      token: TOKEN,
      fetchImpl: f.impl,
      log: (m) => logs.push(m)
    });
    expect(result.ok).toBe(true);
    expect(result.meetings).toHaveLength(2);
    expect(f.calls).toHaveLength(1);
    expect(f.calls[0].url).toBe(`${INDEX_BASE_URL}2026/Index.json`);
    expect(f.calls[0].init.headers.Authorization).toBe(`Bearer ${TOKEN}`);
    expect(f.calls[0].init.redirect).toBe('manual');
    expect(f.calls[0].init.credentials).toBe('omit');
    expect(logs.join('\n')).not.toContain(TOKEN);
  });

  test('V4 m-C: never an HTTP-cache copy (a session just published must list)', async () => {
    const f = stub(() => new Response(JSON.stringify(INDEX), { status: 200 }));
    await fetchArchiveIndex({ year: 2026, token: TOKEN, fetchImpl: f.impl });
    expect(f.calls[0].init.cache).toBe('no-store');
  });

  test('status codes, redirects, size cap, bad JSON, no token, bad year', async () => {
    const run = (respond, extra = {}) =>
      fetchArchiveIndex({
        year: 2026,
        token: TOKEN,
        fetchImpl: stub(respond).impl,
        ...extra
      });
    expect(await run(() => new Response('', { status: 401 }))).toEqual({
      ok: false,
      error: 'auth'
    });
    expect(await run(() => new Response('', { status: 404 }))).toEqual({
      ok: false,
      error: 'not-found'
    });
    expect(await run(() => new Response('', { status: 503 }))).toEqual({
      ok: false,
      error: 'network'
    });
    expect(
      await run(
        () =>
          new Response('', {
            status: 302,
            headers: { Location: 'https://evil.example/' }
          })
      )
    ).toEqual({ ok: false, error: 'network' });
    expect(
      await run(() => new Response('x'.repeat(2000), { status: 200 }), {
        maxBytes: 1000
      })
    ).toEqual({ ok: false, error: 'invalid-index' });
    expect(await run(() => new Response('{nope', { status: 200 }))).toEqual({
      ok: false,
      error: 'invalid-index'
    });
    expect(await run(() => Promise.reject(new Error('down')))).toEqual({
      ok: false,
      error: 'network'
    });
    const none = stub(() => new Response('{}'));
    expect(
      await fetchArchiveIndex({ year: 2026, token: null, fetchImpl: none.impl })
    ).toEqual({ ok: false, error: 'auth' });
    expect(
      await fetchArchiveIndex({
        year: 2017,
        token: TOKEN,
        fetchImpl: none.impl
      })
    ).toEqual({ ok: false, error: 'invalid-year' });
    expect(none.calls).toHaveLength(0);
  });

  test('a loopback test base never gets the token; other hosts are refused', async () => {
    const f = stub(() => new Response(JSON.stringify(INDEX)));
    const ok = await fetchArchiveIndex({
      year: 2026,
      token: TOKEN,
      fetchImpl: f.impl,
      baseUrlForTests: 'http://127.0.0.1:5199/static'
    });
    expect(ok.ok).toBe(true);
    expect(f.calls[0].url).toBe('http://127.0.0.1:5199/static/2026/Index.json');
    expect(f.calls[0].init.headers.Authorization).toBeUndefined();
    const g = stub(() => new Response('{}'));
    expect(
      await fetchArchiveIndex({
        year: 2026,
        token: TOKEN,
        fetchImpl: g.impl,
        baseUrlForTests: 'https://evil.example/static/'
      })
    ).toEqual({ ok: false, error: 'network' });
    expect(g.calls).toHaveLength(0);
    expect(() =>
      indexUrl('https://livetiming.formula1.com/static/', true, 3000.5)
    ).toThrow();
  });
});

const FIXTURE_DIR =
  '/run/media/harish/Data/tif1ai-livetiming-fixtures/2026-singapore-sprint-archive';
const HAS_FIXTURE = existsSync(join(FIXTURE_DIR, 'SessionInfo.jsonStream'));

describe('fetchArchive onProgress (replay download)', () => {
  test.skipIf(!HAS_FIXTURE)(
    'the Singapore sprint archive with REPLAY_TOPICS: files reach the total, bytes grow, topics a session lacks are skipped',
    async () => {
      const files = new Set(
        readdirSync(FIXTURE_DIR).filter((f) => f.endsWith('.jsonStream'))
      );
      const impl = async (url) => {
        const name = decodeURIComponent(new URL(url).pathname.split('/').pop());
        if (!files.has(name)) return new Response('', { status: 404 });
        return new Response(readFileSync(join(FIXTURE_DIR, name)), {
          status: 200
        });
      };
      /** @type {Array<{ files: number, totalFiles: number, bytes: number }>} */
      const seen = [];
      const result = await fetchArchive({
        sessionPath: '2026/2026-10-11_Singapore_Grand_Prix/2026-10-10_Sprint/',
        token: TOKEN,
        topics: REPLAY_TOPICS,
        fetchImpl: /** @type {any} */ (impl),
        onProgress: (p) => seen.push(p)
      });
      expect(result.ok).toBe(true);
      expect(result.topics).toContain('CarData.z');
      expect(result.topics).toContain('Position.z');
      const last = seen.at(-1);
      expect(last?.files).toBe(last?.totalFiles);
      expect(last?.totalFiles).toBe(REPLAY_TOPICS.length);
      let total = 0;
      for (const f of files)
        total += readFileSync(join(FIXTURE_DIR, f)).byteLength;
      expect(last?.bytes).toBeGreaterThanOrEqual(total - 2000);
      for (let i = 1; i < seen.length; i += 1)
        expect(seen[i].bytes).toBeGreaterThanOrEqual(seen[i - 1].bytes);
    },
    60_000
  );
});
