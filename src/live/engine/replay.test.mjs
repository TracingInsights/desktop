// RPE (feature 4): the replay slot (replay.mjs) and the engine's LOAD_REPLAY /
// ATTACH { replay: true } path (index.mjs). bun test src/live/engine/replay.test.mjs
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ARCHIVE_TOPICS,
  ENGINE_MSG,
  LIVE_TOPICS,
  REPLAY_TOPICS
} from '../contract.mjs';
import { createEngine } from './index.mjs';
import { createRecorder, isValidSessionKey } from './recorder.mjs';
import { createReplayStore } from './replay.mjs';

const PATH_A = '2026/2026-10-11_Singapore_Grand_Prix/2026-10-10_Sprint/';
const KEY_A = '2026_2026-10-11_Singapore_Grand_Prix_2026-10-10_Sprint';
const PATH_B = '2025/2025-12-07_Abu_Dhabi_Grand_Prix/2025-12-07_Race/';
const KEY_B = '2025_2025-12-07_Abu_Dhabi_Grand_Prix_2025-12-07_Race';
const TOKEN = 'eyJhbGciOiJSUzI1NiJ9.secret-token-value.sig';

/**
 * fetchArchive-shaped lines: marker + `a:1` lines, ending with a final
 * SessionStatus unless `final` is false (an archive still being written).
 * @param {string} path @param {number} n @param {boolean} [final]
 */
function archiveLines(path, n = 3, final = true) {
  const u0 = Date.parse('2026-10-10T09:00:00.000Z');
  const out = [
    JSON.stringify({
      r: u0,
      e: 0,
      t: '__archive__',
      u: new Date(u0).toISOString(),
      d: { path, topics: ['SessionInfo', 'TimingData'] },
      a: 1
    }),
    JSON.stringify({
      r: u0,
      e: 0,
      t: 'SessionInfo',
      u: new Date(u0).toISOString(),
      d: {
        Meeting: { Name: 'Singapore Grand Prix' },
        Name: 'Sprint',
        StartDate: '2026-10-10T17:00:00',
        GmtOffset: '08:00:00',
        Path: path
      },
      a: 1
    })
  ];
  for (let i = 0; i < n; i += 1) {
    const r = u0 + 1000 * (i + 1);
    out.push(
      JSON.stringify({
        r,
        e: 0,
        t: 'TimingData',
        u: new Date(r).toISOString(),
        d: { Lines: { 1: { NumberOfLaps: i } } },
        a: 1
      })
    );
  }
  if (final) {
    const r = u0 + 1000 * (n + 1);
    out.push(
      JSON.stringify({
        r,
        e: 0,
        t: 'SessionStatus',
        u: new Date(r).toISOString(),
        d: { Status: 'Finalised' },
        a: 1
      })
    );
  }
  return out;
}

const tick = () => new Promise((r) => setImmediate(r));
/** @param {() => boolean} cond */
async function waitFor(cond) {
  const until = Date.now() + 3000;
  while (!cond() && Date.now() < until)
    await new Promise((r) => setTimeout(r, 2));
}

let dir = '';
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'live-replay-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('replay store', () => {
  test('save → current / metaFor / load; a second save replaces the slot', async () => {
    const root = join(dir, 'live');
    const store = createReplayStore({ rootDir: root, now: () => 1000 });
    expect(store.current()).toBeNull();
    const a = await store.save(KEY_A, archiveLines(PATH_A), { path: PATH_A });
    expect(a).toMatchObject({ ok: true, lines: 6 });
    expect(a.bytes).toBeGreaterThan(0);
    expect(store.current()).toMatchObject({
      sessionKey: KEY_A,
      complete: true
    });
    expect(store.metaFor(KEY_A)).toMatchObject({
      sessionKey: KEY_A,
      name: 'Singapore Grand Prix · Sprint',
      messages: 6,
      authenticated: true
    });
    expect(store.sessionPath(KEY_A)).toBe(PATH_A);
    expect(await store.newestKey()).toBe(KEY_A);
    const read = [];
    for await (const line of store.load(KEY_A)) read.push(line);
    expect(read).toEqual(archiveLines(PATH_A));

    await store.save(KEY_B, archiveLines(PATH_B, 1), {
      path: PATH_B,
      name: 'Abu Dhabi Grand Prix · Race'
    });
    expect(readdirSync(join(root, 'replay'))).toEqual([KEY_B]);
    expect(store.current()?.sessionKey).toBe(KEY_B);
    expect(store.metaFor(KEY_A)).toBeNull();
    expect(store.metaFor(KEY_B)?.name).toBe('Abu Dhabi Grand Prix · Race');
  });

  test('sweep drops a crash-left .partial folder and keeps the slot', async () => {
    const root = join(dir, 'live');
    const store = createReplayStore({ rootDir: root });
    await store.save(KEY_A, archiveLines(PATH_A), { path: PATH_A });
    mkdirSync(join(root, 'replay', `${KEY_B}.partial`), { recursive: true });
    writeFileSync(join(root, 'replay', `${KEY_B}.partial`, 'x'), 'x');
    await store.sweep();
    expect(readdirSync(join(root, 'replay'))).toEqual([KEY_A]);
  });

  test('the recorder never lists, deletes or prunes the slot (not one of the 3 kept)', async () => {
    const root = join(dir, 'live');
    expect(isValidSessionKey('replay')).toBe(false);
    const store = createReplayStore({ rootDir: root });
    await store.save(KEY_A, archiveLines(PATH_A), { path: PATH_A });
    // three real recordings next to it, with keepSessions = 1
    for (const [i, key] of ['2026_x_a', '2026_x_b', '2026_x_c'].entries()) {
      mkdirSync(join(root, key), { recursive: true });
      writeFileSync(
        join(root, key, 'meta.json'),
        JSON.stringify({ sessionKey: key, name: key, startedAt: 1000 + i })
      );
    }
    const rec = createRecorder({ rootDir: root, keepSessions: 1 });
    await rec.start();
    await rec.idle();
    expect(existsSync(join(root, 'replay', KEY_A, 'feed.ndjson.gz'))).toBe(
      true
    );
    const list = await rec.recordings();
    expect(list.map((m) => m.sessionKey)).toEqual(['2026_x_c']);
    expect(await rec.delete('replay')).toEqual({
      ok: false,
      error: 'invalid-session-key'
    });
    expect(store.current()?.sessionKey).toBe(KEY_A);
    rec.stop();
  });

  test('REPLAY_TOPICS extend the LT-16 list with the panel snapshot topics', () => {
    for (const t of ARCHIVE_TOPICS) expect(REPLAY_TOPICS).toContain(t);
    for (const t of [
      'SessionData',
      'TopThree',
      'ChampionshipPrediction',
      'WeatherDataSeries'
    ])
      expect(REPLAY_TOPICS).toContain(t);
    expect(new Set(REPLAY_TOPICS).size).toBe(REPLAY_TOPICS.length);
  });
});

describe('engine LOAD_REPLAY + ATTACH { replay: true }', () => {
  /** @type {any[]} */
  let posted;
  /** @type {any[]} */
  let calls;
  /** @type {(opts: any) => Promise<any>} */
  let impl;
  /** @type {ReturnType<typeof createEngine>} */
  let engine;

  beforeEach(async () => {
    posted = [];
    calls = [];
    impl = async (opts) => {
      opts.onProgress?.({ files: 1, totalFiles: 4, bytes: 10 });
      opts.onProgress?.({ files: 2, totalFiles: 4, bytes: 20 });
      opts.onProgress?.({ files: 4, totalFiles: 4, bytes: 40 });
      return { ok: true, lines: archiveLines(opts.sessionPath), topics: [] };
    };
    engine = createEngine({
      post: (m) => posted.push(m),
      createConnection: () => ({ start: async () => {}, stop: async () => {} }),
      yieldTurn: tick,
      loadFetchArchive: async () => async (opts) => {
        calls.push(opts);
        return impl(opts);
      }
    });
    await engine.handle({
      type: ENGINE_MSG.CONFIG,
      userDataDir: dir,
      topics: LIVE_TOPICS,
      url: 'http://127.0.0.1:5199/signalrcore'
    });
    await engine.recorder?.idle();
  });
  afterEach(() => engine.recorder?.stop());

  const replies = () => posted.filter((m) => m.type === ENGINE_MSG.REPLY);
  const replayStatuses = () =>
    posted
      .filter((m) => m.type === ENGINE_MSG.REPLAY_STATUS)
      .map((m) => m.replay);

  test('downloads REPLAY_TOPICS with the token, reports progress, then a replay attach gets every line', async () => {
    await engine.handle({
      type: ENGINE_MSG.LOAD_REPLAY,
      id: 1,
      sessionPath: PATH_A,
      token: TOKEN,
      name: 'Singapore Grand Prix · Sprint'
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      sessionPath: PATH_A,
      token: TOKEN,
      topics: REPLAY_TOPICS,
      epoch: 0
    });
    expect(replies().at(-1)).toMatchObject({
      id: 1,
      ok: true,
      sessionKey: KEY_A,
      lines: 6
    });
    const states = replayStatuses();
    expect(states[0]).toEqual({
      state: 'downloading',
      sessionKey: KEY_A,
      name: 'Singapore Grand Prix · Sprint',
      progress: 0,
      bytes: 0
    });
    expect(states.map((s) => s.progress)).toEqual([0, 0.25, 0.5, 0.99, 1]);
    expect(states.at(-1)).toMatchObject({ state: 'ready', lines: 6 });
    // never a token in anything posted
    expect(JSON.stringify(posted)).not.toContain(TOKEN);

    await engine.handle({
      type: ENGINE_MSG.ATTACH,
      id: 2,
      attachId: 'r1',
      sessionKey: KEY_A,
      replay: true
    });
    expect(replies().at(-1)).toMatchObject({
      id: 2,
      ok: true,
      sessionKey: KEY_A
    });
    await waitFor(() =>
      posted.some((m) => m.type === ENGINE_MSG.BATCH && m.replayDone)
    );
    const lines = posted
      .filter((m) => m.type === ENGINE_MSG.BATCH && m.attachId === 'r1')
      .flatMap((m) => m.lines);
    expect(lines).toEqual(archiveLines(PATH_A));
    // the recordings never see it
    await engine.handle({ type: ENGINE_MSG.RECORDINGS, id: 3 });
    expect(replies().at(-1)).toEqual({
      type: ENGINE_MSG.REPLY,
      id: 3,
      ok: true,
      recordings: []
    });
    // a normal attach of that key finds no recording
    await engine.handle({
      type: ENGINE_MSG.ATTACH,
      id: 4,
      attachId: 'n1',
      sessionKey: KEY_A
    });
    expect(replies().at(-1)).toMatchObject({
      id: 4,
      ok: false,
      error: 'not-found'
    });
    // DETACH reaches the replay attachments
    await engine.handle({ type: ENGINE_MSG.DETACH, id: 5, attachId: 'r1' });
    expect(replies().at(-1)).toMatchObject({ id: 5 });
  });

  test('the held key answers at once, without a request', async () => {
    await engine.handle({
      type: ENGINE_MSG.LOAD_REPLAY,
      id: 1,
      sessionPath: PATH_A,
      token: TOKEN
    });
    await engine.handle({
      type: ENGINE_MSG.LOAD_REPLAY,
      id: 2,
      sessionPath: PATH_A,
      token: TOKEN
    });
    expect(calls).toHaveLength(1);
    expect(replies().at(-1)).toMatchObject({
      id: 2,
      ok: true,
      sessionKey: KEY_A,
      lines: 6
    });
  });

  test('an incomplete slot (archive still being written) is downloaded again', async () => {
    impl = async (opts) => ({
      ok: true,
      lines: archiveLines(opts.sessionPath, 3, calls.length > 1),
      topics: []
    });
    for (const id of [1, 2, 3])
      await engine.handle({
        type: ENGINE_MSG.LOAD_REPLAY,
        id,
        sessionPath: PATH_A,
        token: TOKEN
      });
    // 1: partial → 2: fetched again, now final → 3: reused
    expect(calls).toHaveLength(2);
    expect(engine.replayStore?.current()?.complete).toBe(true);
  });

  test('never while the session is live here (the feed is the source)', async () => {
    await engine.handle({
      type: ENGINE_MSG.CONNECT,
      reason: 'user',
      token: TOKEN,
      windowEndsAt: 0
    });
    engine.recorder?.snapshot(
      {
        SessionInfo: {
          Meeting: { Name: 'Singapore Grand Prix' },
          Name: 'Sprint',
          Path: PATH_A
        },
        SessionStatus: { Status: 'Started' }
      },
      { authenticated: true }
    );
    await engine.recorder?.activeLines(KEY_A);
    await engine.handle({
      type: ENGINE_MSG.LOAD_REPLAY,
      id: 1,
      sessionPath: PATH_A,
      token: TOKEN
    });
    expect(replies().at(-1)).toMatchObject({ ok: false, error: 'not-yet' });
    expect(calls).toHaveLength(0);
  });

  test('a fresh engine reports the slot it finds on disk', async () => {
    await engine.handle({
      type: ENGINE_MSG.LOAD_REPLAY,
      id: 1,
      sessionPath: PATH_A,
      token: TOKEN
    });
    const seen = [];
    const fresh = createEngine({
      post: (m) => seen.push(m),
      createConnection: () => ({ start: async () => {}, stop: async () => {} })
    });
    await fresh.handle({
      type: ENGINE_MSG.CONFIG,
      userDataDir: dir,
      topics: LIVE_TOPICS,
      url: 'http://127.0.0.1:5199/signalrcore'
    });
    await waitFor(() => seen.some((m) => m.type === ENGINE_MSG.REPLAY_STATUS));
    expect(
      seen.find((m) => m.type === ENGINE_MSG.REPLAY_STATUS)?.replay
    ).toMatchObject({
      state: 'ready',
      sessionKey: KEY_A,
      progress: 1,
      lines: 6
    });
    fresh.recorder?.stop();
  });

  test("CANCEL_REPLAY carries main's reason as the error code", async () => {
    impl = (opts) =>
      new Promise((resolve) =>
        opts.signal.addEventListener('abort', () =>
          resolve({ ok: false, error: 'network' })
        )
      );
    const run = engine.handle({
      type: ENGINE_MSG.LOAD_REPLAY,
      id: 1,
      sessionPath: PATH_A,
      token: TOKEN
    });
    await waitFor(() => calls.length === 1);
    await engine.handle({
      type: ENGINE_MSG.CANCEL_REPLAY,
      reason: 'signed-out'
    });
    await run;
    expect(replies().at(-1)).toMatchObject({ ok: false, error: 'signed-out' });
  });

  test('a new key supersedes a running download', async () => {
    /** @type {(v: any) => void} */
    let release = () => {};
    impl = (opts) =>
      opts.sessionPath === PATH_A
        ? new Promise((resolve) => {
            release = resolve;
            opts.signal.addEventListener('abort', () =>
              resolve({ ok: false, error: 'network' })
            );
          })
        : Promise.resolve({
            ok: true,
            lines: archiveLines(PATH_B),
            topics: []
          });
    const first = engine.handle({
      type: ENGINE_MSG.LOAD_REPLAY,
      id: 1,
      sessionPath: PATH_A,
      token: TOKEN
    });
    await waitFor(() => calls.length === 1);
    await engine.handle({
      type: ENGINE_MSG.LOAD_REPLAY,
      id: 2,
      sessionPath: PATH_B,
      token: TOKEN
    });
    await first;
    release({ ok: false, error: 'network' });
    const byId = Object.fromEntries(replies().map((m) => [m.id, m]));
    expect(byId[1]).toMatchObject({ ok: false, error: 'superseded' });
    expect(byId[2]).toMatchObject({ ok: true, sessionKey: KEY_B });
    expect(engine.replayStore?.current()?.sessionKey).toBe(KEY_B);
    expect(replayStatuses().at(-1)).toMatchObject({
      state: 'ready',
      sessionKey: KEY_B
    });
  });

  test('bad input and archive errors', async () => {
    await engine.handle({
      type: ENGINE_MSG.LOAD_REPLAY,
      id: 1,
      sessionPath: '../etc/',
      token: TOKEN
    });
    expect(replies().at(-1)).toMatchObject({
      ok: false,
      error: 'invalid-session'
    });
    await engine.handle({
      type: ENGINE_MSG.LOAD_REPLAY,
      id: 2,
      sessionPath: PATH_A,
      token: null
    });
    expect(replies().at(-1)).toMatchObject({ ok: false, error: 'auth' });
    impl = async () => ({ ok: false, error: 'not-yet' });
    await engine.handle({
      type: ENGINE_MSG.LOAD_REPLAY,
      id: 3,
      sessionPath: PATH_A,
      token: TOKEN
    });
    expect(replies().at(-1)).toMatchObject({ ok: false, error: 'not-yet' });
    expect(replayStatuses().at(-1)).toMatchObject({
      state: 'error',
      error: 'not-yet'
    });
    expect(engine.replayStore?.current()).toBeNull();
  });

  test('CANCEL_REPLAY aborts the running download', async () => {
    impl = (opts) =>
      new Promise((resolve) =>
        opts.signal.addEventListener('abort', () =>
          resolve({ ok: false, error: 'network' })
        )
      );
    const run = engine.handle({
      type: ENGINE_MSG.LOAD_REPLAY,
      id: 1,
      sessionPath: PATH_A,
      token: TOKEN
    });
    await waitFor(() => calls.length === 1);
    await engine.handle({ type: ENGINE_MSG.CANCEL_REPLAY });
    await run;
    expect(replies().at(-1)).toMatchObject({
      id: 1,
      ok: false,
      error: 'cancelled'
    });
    expect(replayStatuses().at(-1)).toMatchObject({
      state: 'error',
      error: 'cancelled'
    });
  });
});
