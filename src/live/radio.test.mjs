import { describe, test, expect, afterAll } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sessionKeyFromPath } from './contract.mjs';
import {
  clipMime,
  clipUrl,
  createRadioClips,
  fetchRadioClip,
  isValidClipPath,
  MAX_CLIP_BYTES,
  sessionPathFromMeta
} from './radio.mjs';

const TOKEN = 'eyJhbGciOiJSUzI1NiJ9.eyJleHAiOjk5OTk5OTk5OTl9.c2lnbmF0dXJl';
const PATH = '2026/2026-12-06_Abu_Dhabi_Grand_Prix/2026-12-04_Practice_1/';
const CLIP = 'TeamRadio/VER_1_20261204_093512.mp3';
const URL_OK = `https://livetiming.formula1.com/static/${PATH}${CLIP}`;

const dirs = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

/** fetch double that records calls and answers with `respond(url, init)` */
function fakeFetch(respond) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), init });
    return respond(String(url), init);
  };
  return { calls, fetchImpl };
}

const audio = (bytes = [1, 2, 3], init = {}) =>
  new Response(new Uint8Array(bytes), { status: 200, ...init });

describe('paths', () => {
  test('clip paths: one file in TeamRadio/, mp3 / m4a / aac only', () => {
    for (const ok of [
      CLIP,
      'TeamRadio/MAXVER01_1_20240302_160135.mp3',
      'TeamRadio/x.m4a',
      'TeamRadio/x-y.aac'
    ]) {
      expect(isValidClipPath(ok)).toBe(true);
    }
    for (const bad of [
      'TeamRadio/../SessionInfo.jsonStream',
      'TeamRadio/..mp3',
      '../TeamRadio/x.mp3',
      '/TeamRadio/x.mp3',
      'TeamRadio/a/b.mp3',
      'TeamRadio/x.mp3?x=1',
      'TeamRadio/x.mp3#a',
      'TeamRadio/x%2F.mp3',
      'TeamRadio/x.wav',
      'Other/x.mp3',
      'https://evil.example/TeamRadio/x.mp3',
      '',
      null,
      5
    ]) {
      expect(isValidClipPath(bad)).toBe(false);
    }
  });

  test('clipUrl: only https://livetiming.formula1.com/static/<session><clip>', () => {
    expect(clipUrl(PATH, CLIP)).toBe(URL_OK);
    for (const bad of [
      '2026/../x/y/',
      '2026/a/b',
      '/2026/a/b/',
      'https://evil.example/',
      '2026/a/b/c/',
      '2026/./b/'
    ]) {
      expect(clipUrl(bad, CLIP)).toBeNull();
    }
    expect(clipUrl(PATH, '../x.mp3')).toBeNull();
  });

  test('clipUrl accepts a São Paulo session and percent-encodes it (V3 M1)', () => {
    const sao = '2026/2026-11-08_São_Paulo_Grand_Prix/2026-11-08_Race/';
    expect(clipUrl(sao, CLIP)).toBe(
      `https://livetiming.formula1.com/static/2026/2026-11-08_S%C3%A3o_Paulo_Grand_Prix/2026-11-08_Race/${CLIP}`
    );
    const mex = '2026/2026-11-01_Mexico_City_Grand_Prix/2026-11-01_Race/';
    expect(clipUrl(mex, CLIP)).toBe(
      `https://livetiming.formula1.com/static/${mex}${CLIP}`
    );
    expect(clipUrl('2026/São Paulo/x/', CLIP)).toBeNull();
  });

  test('the MIME type follows the extension', () => {
    expect(clipMime('TeamRadio/a.mp3')).toBe('audio/mpeg');
    expect(clipMime('TeamRadio/a.m4a')).toBe('audio/mp4');
    expect(clipMime('TeamRadio/a.aac')).toBe('audio/aac');
  });
});

describe('fetchRadioClip', () => {
  test('sends the token to F1 only, no redirects, no cookies; returns exact bytes', async () => {
    const f = fakeFetch(() =>
      audio([9, 8, 7], { headers: { 'content-type': 'text/html' } })
    );
    const result = await fetchRadioClip({
      sessionPath: PATH,
      clipPath: CLIP,
      token: TOKEN,
      fetchImpl: f.fetchImpl,
      userAgent: 'UA Chrome/144'
    });
    expect(result.ok).toBe(true);
    // never F1's content-type: the extension decides
    expect(result.mime).toBe('audio/mpeg');
    expect(result.bytes).toBeInstanceOf(ArrayBuffer);
    expect([...new Uint8Array(result.bytes)]).toEqual([9, 8, 7]);
    expect(f.calls).toHaveLength(1);
    const { url, init } = f.calls[0];
    expect(url).toBe(URL_OK);
    expect(init.headers.Authorization).toBe(`Bearer ${TOKEN}`);
    expect(init.headers['User-Agent']).toBe('UA Chrome/144');
    expect(init.redirect).toBe('manual');
    expect(init.credentials).toBe('omit');
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  test('invalid paths or no token: no request at all', async () => {
    const f = fakeFetch(() => audio());
    for (const [sessionPath, clipPath] of [
      ['2026/../etc/x/', CLIP],
      [PATH, 'TeamRadio/../../SessionInfo.jsonStream'],
      [PATH, 'https://evil.example/a.mp3'],
      [undefined, CLIP]
    ]) {
      expect(
        await fetchRadioClip({
          sessionPath,
          clipPath,
          token: TOKEN,
          fetchImpl: f.fetchImpl
        })
      ).toEqual({ ok: false, error: 'invalid-path' });
    }
    for (const token of [null, '', undefined]) {
      expect(
        await fetchRadioClip({
          sessionPath: PATH,
          clipPath: CLIP,
          token,
          fetchImpl: f.fetchImpl
        })
      ).toEqual({ ok: false, error: 'auth' });
    }
    expect(f.calls).toEqual([]);
  });

  test('a redirect, an opaque redirect or another host is refused', async () => {
    const cases = [
      () =>
        new Response(null, {
          status: 302,
          headers: { location: 'https://evil.example/x.mp3' }
        }),
      () => ({ type: 'opaqueredirect', status: 0, ok: false, url: '' }),
      () => {
        const res = audio();
        Object.defineProperty(res, 'url', {
          value: 'https://evil.example/x.mp3'
        });
        return res;
      }
    ];
    for (const respond of cases) {
      const f = fakeFetch(respond);
      expect(
        await fetchRadioClip({
          sessionPath: PATH,
          clipPath: CLIP,
          token: TOKEN,
          fetchImpl: f.fetchImpl
        })
      ).toEqual({ ok: false, error: 'network' });
    }
  });

  test('status codes map to short errors that never carry the token', async () => {
    const expected = {
      401: 'auth',
      403: 'auth',
      404: 'not-found',
      500: 'network',
      503: 'network'
    };
    for (const [status, error] of Object.entries(expected)) {
      const f = fakeFetch(
        () => new Response(`denied for ${TOKEN}`, { status: Number(status) })
      );
      const result = await fetchRadioClip({
        sessionPath: PATH,
        clipPath: CLIP,
        token: TOKEN,
        fetchImpl: f.fetchImpl
      });
      expect(result).toEqual({ ok: false, error });
    }
    const thrower = fakeFetch(() => {
      throw new Error(`boom Bearer ${TOKEN}`);
    });
    const thrown = await fetchRadioClip({
      sessionPath: PATH,
      clipPath: CLIP,
      token: TOKEN,
      fetchImpl: thrower.fetchImpl
    });
    expect(thrown).toEqual({ ok: false, error: 'network' });
    expect(JSON.stringify(thrown)).not.toContain(TOKEN);
  });

  test('a body over the cap is refused, with or without Content-Length', async () => {
    const big = new Uint8Array(64);
    // declared too large
    let f = fakeFetch(() =>
      audio([1], { headers: { 'content-length': '999999' } })
    );
    expect(
      await fetchRadioClip({
        sessionPath: PATH,
        clipPath: CLIP,
        token: TOKEN,
        fetchImpl: f.fetchImpl,
        maxBytes: 32
      })
    ).toEqual({ ok: false, error: 'too-large' });
    // streamed past the cap with no length header
    let pulled = 0;
    f = fakeFetch(
      () =>
        new Response(
          new ReadableStream({
            pull(controller) {
              pulled += 1;
              if (pulled > 1000) controller.close();
              else controller.enqueue(big.slice());
            }
          }),
          { status: 200 }
        )
    );
    expect(
      await fetchRadioClip({
        sessionPath: PATH,
        clipPath: CLIP,
        token: TOKEN,
        fetchImpl: f.fetchImpl,
        maxBytes: 100
      })
    ).toEqual({ ok: false, error: 'too-large' });
    expect(pulled).toBeLessThan(10);
    expect(MAX_CLIP_BYTES).toBe(5 * 1024 * 1024);
  });

  test('a stalled response times out', async () => {
    const f = fakeFetch(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init.signal.addEventListener('abort', () =>
            reject(new DOMException('aborted', 'AbortError'))
          );
        })
    );
    expect(
      await fetchRadioClip({
        sessionPath: PATH,
        clipPath: CLIP,
        token: TOKEN,
        fetchImpl: f.fetchImpl,
        timeoutMs: 20
      })
    ).toEqual({ ok: false, error: 'timeout' });
  });

  test('bytes from a pooled buffer come back as an exact-length ArrayBuffer', async () => {
    const pool = new Uint8Array(4096).fill(0xee);
    pool.set([1, 2, 3, 4], 100);
    const chunk = pool.subarray(100, 104);
    const f = fakeFetch(() => ({
      ok: true,
      status: 200,
      url: URL_OK,
      headers: new Headers(),
      body: null,
      arrayBuffer: async () => chunk
    }));
    const result = await fetchRadioClip({
      sessionPath: PATH,
      clipPath: CLIP,
      token: TOKEN,
      fetchImpl: f.fetchImpl
    });
    expect(result.ok).toBe(true);
    expect(result.bytes.byteLength).toBe(4);
    expect([...new Uint8Array(result.bytes)]).toEqual([1, 2, 3, 4]);
  });
});

describe('createRadioClips', () => {
  const input = (clipPath = CLIP) => ({
    sessionPath: PATH,
    clipPath,
    token: TOKEN
  });

  test('caches a clip; concurrent requests share one fetch; failures are not cached', async () => {
    let fail = true;
    const f = fakeFetch(() =>
      fail ? new Response('', { status: 404 }) : audio([5])
    );
    const clips = createRadioClips({ fetchImpl: f.fetchImpl });
    expect(await clips.get(input())).toEqual({ ok: false, error: 'not-found' });
    fail = false;
    const [a, b] = await Promise.all([clips.get(input()), clips.get(input())]);
    expect(f.calls).toHaveLength(2);
    expect([...new Uint8Array(a.bytes)]).toEqual([5]);
    expect([...new Uint8Array(b.bytes)]).toEqual([5]);
    // each caller gets its own copy
    expect(a.bytes).not.toBe(b.bytes);
    const c = await clips.get(input());
    expect(f.calls).toHaveLength(2);
    expect(c.mime).toBe('audio/mpeg');
  });

  test('evicts the least recently used clip past 50 entries', async () => {
    const f = fakeFetch(() => audio([1]));
    const clips = createRadioClips({ fetchImpl: f.fetchImpl });
    for (let i = 0; i < 51; i++) await clips.get(input(`TeamRadio/c${i}.mp3`));
    expect(clips.stats().entries).toBe(50);
    expect(f.calls).toHaveLength(51);
    await clips.get(input('TeamRadio/c50.mp3')); // cached
    expect(f.calls).toHaveLength(51);
    await clips.get(input('TeamRadio/c0.mp3')); // evicted → fetched again
    expect(f.calls).toHaveLength(52);
  });

  test('keeps the cache under its byte cap', async () => {
    const f = fakeFetch(() => audio(new Array(40).fill(1)));
    const clips = createRadioClips({ fetchImpl: f.fetchImpl, maxBytes: 100 });
    for (let i = 0; i < 5; i++) await clips.get(input(`TeamRadio/c${i}.mp3`));
    expect(clips.stats()).toEqual({ entries: 2, bytes: 80 });
  });

  test('an invalid path never fetches', async () => {
    const f = fakeFetch(() => audio());
    const clips = createRadioClips({ fetchImpl: f.fetchImpl });
    expect(await clips.get(input('TeamRadio/../x.mp3'))).toEqual({
      ok: false,
      error: 'invalid-path'
    });
    expect(f.calls).toEqual([]);
  });
});

describe('sessionPathFromMeta', () => {
  const key = sessionKeyFromPath(PATH);
  function dirWithMeta(meta, k = key) {
    const dir = mkdtempSync(join(tmpdir(), 'live-radio-'));
    dirs.push(dir);
    mkdirSync(join(dir, 'live', k), { recursive: true });
    writeFileSync(join(dir, 'live', k, 'meta.json'), meta);
    return dir;
  }
  const read = (userDataDir, sessionKey = key) =>
    sessionPathFromMeta({
      userDataDir,
      sessionKey,
      readFile: (p) => readFile(p, 'utf8'),
      join,
      keyFromPath: sessionKeyFromPath
    });

  test('returns SessionInfo.Path when it maps back to the key', async () => {
    expect(
      await read(dirWithMeta(JSON.stringify({ sessionInfo: { Path: PATH } })))
    ).toBe(PATH);
  });

  test('null for a missing or broken meta.json, a bad path or another session', async () => {
    const empty = mkdtempSync(join(tmpdir(), 'live-radio-'));
    dirs.push(empty);
    expect(await read(empty)).toBeNull();
    expect(await read(dirWithMeta('{not json'))).toBeNull();
    expect(
      await read(dirWithMeta(JSON.stringify({ sessionInfo: null })))
    ).toBeNull();
    expect(
      await read(
        dirWithMeta(JSON.stringify({ sessionInfo: { Path: '2026/../../x/' } }))
      )
    ).toBeNull();
    const other = '2026/2026-12-06_Abu_Dhabi_Grand_Prix/2026-12-06_Race/';
    expect(
      await read(dirWithMeta(JSON.stringify({ sessionInfo: { Path: other } })))
    ).toBeNull();
    expect(await read(empty, '../etc')).toBeNull();
  });
});
