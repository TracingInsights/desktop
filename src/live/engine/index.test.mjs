import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ENGINE_MSG, LIVE_TOPICS } from '../contract.mjs';
import { createEngine, redactLogText } from './index.mjs';

const PATH_A = '2026/2026-12-06_Abu_Dhabi_Grand_Prix/2026-12-04_Practice_1/';
const KEY_A = '2026_2026-12-06_Abu_Dhabi_Grand_Prix_2026-12-04_Practice_1';
const PATH_B = '2026/2026-12-06_Abu_Dhabi_Grand_Prix/2026-12-04_Practice_2/';
const KEY_B = '2026_2026-12-06_Abu_Dhabi_Grand_Prix_2026-12-04_Practice_2';
const TOKEN = 'eyJhbGciOiJSUzI1NiJ9.secret-token-value.sig';

/** @param {string} path @param {string} status */
const snapshot = (path, status) => ({
  SessionInfo: {
    Meeting: { Name: 'Abu Dhabi Grand Prix' },
    Name: 'Practice 1',
    StartDate: '2026-12-04T13:30:00',
    GmtOffset: '04:00:00',
    Path: path
  },
  SessionStatus: { Status: status },
  DriverList: { 1: { Tla: 'VER' } }
});

let dir = '';
/** @type {any[]} */
let posted = [];
/** @type {any[]} */
let conns = [];
/** @type {Array<() => void>} */
let timers = [];

/** A fake signalr connection: records its options and calls. */
function fakeCreateConnection(/** @type {any} */ options) {
  const c = {
    options,
    started: 0,
    stopped: /** @type {string[]} */ ([]),
    async start() {
      c.started += 1;
    },
    async stop(/** @type {string} */ reason) {
      c.stopped.push(reason);
    }
  };
  conns.push(c);
  return c;
}

const tick = () => new Promise((r) => setImmediate(r));
/** @param {() => boolean} cond */
async function waitFor(cond) {
  const until = Date.now() + 3000;
  while (!cond() && Date.now() < until)
    await new Promise((r) => setTimeout(r, 2));
}

/** @type {ReturnType<typeof createEngine>} */
let engine;
/** @type {any[]} */
let archiveCalls = [];
/** @type {(opts: any) => Promise<any>} */
let archiveImpl;

/** What D6's fetchArchive returns: a marker line + `a:1` lines. @param {string} path @param {number} e */
function archiveLines(path, e) {
  const u = '2026-12-04T10:40:00.000Z';
  const r = Date.parse(u);
  return [
    JSON.stringify({
      r,
      e,
      t: '__archive__',
      u,
      d: { path, topics: ['SessionInfo', 'TimingData'] },
      a: 1
    }),
    JSON.stringify({
      r,
      e,
      t: 'SessionInfo',
      u,
      d: snapshot(path, 'Ends').SessionInfo,
      a: 1
    }),
    JSON.stringify({
      r: r + 1,
      e,
      t: 'TimingData',
      u,
      d: { Lines: { 1: { NumberOfLaps: 20 } } },
      a: 1
    })
  ];
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'live-engine-'));
  posted = [];
  conns = [];
  timers = [];
  engine = createEngine({
    post: (m) => posted.push(m),
    createConnection: fakeCreateConnection,
    setTimeout: /** @type {any} */ (
      (fn) => {
        timers.push(fn);
        return timers.length;
      }
    ),
    clearTimeout: () => {},
    yieldTurn: tick,
    loadFetchArchive: async () => (/** @type {any} */ opts) => archiveImpl(opts)
  });
  archiveCalls = [];
  archiveImpl = async (opts) => {
    archiveCalls.push(opts);
    return {
      ok: true,
      lines: archiveLines(opts.sessionPath, opts.epoch),
      topics: ['SessionInfo', 'TimingData']
    };
  };
  await engine.handle({
    type: ENGINE_MSG.CONFIG,
    userDataDir: dir,
    topics: LIVE_TOPICS,
    url: 'http://127.0.0.1:5199/signalrcore',
    userAgent: 'UA'
  });
  await engine.recorder?.idle();
});
afterEach(() => {
  engine.recorder?.stop();
  rmSync(dir, { recursive: true, force: true });
});

const ofType = (/** @type {string} */ type) =>
  posted.filter((m) => m.type === type);

describe('engine', () => {
  test('requests before CONFIG get not-configured', async () => {
    const fresh = createEngine({
      post: (m) => posted.push(m),
      createConnection: fakeCreateConnection
    });
    await fresh.handle({ type: ENGINE_MSG.RECORDINGS, id: 7 });
    expect(posted.at(-1)).toEqual({
      type: ENGINE_MSG.REPLY,
      id: 7,
      ok: false,
      error: 'not-configured'
    });
  });

  test('CONNECT: first token from CONNECT, later ones via NEED_TOKEN / TOKEN', async () => {
    await engine.handle({
      type: ENGINE_MSG.CONNECT,
      reason: 'user',
      token: TOKEN,
      windowEndsAt: 0
    });
    expect(conns.length).toBe(1);
    expect(conns[0].started).toBe(1);
    expect(conns[0].options.url).toBe('http://127.0.0.1:5199/signalrcore');
    expect(conns[0].options.topics).toEqual(LIVE_TOPICS);
    expect(await conns[0].options.getToken()).toBe(TOKEN);
    expect(ofType(ENGINE_MSG.NEED_TOKEN).length).toBe(0);

    const second = conns[0].options.getToken();
    expect(ofType(ENGINE_MSG.NEED_TOKEN).length).toBe(1);
    await engine.handle({ type: ENGINE_MSG.TOKEN, token: 'fresh' });
    expect(await second).toBe('fresh');

    const third = conns[0].options.getToken();
    timers.forEach((fn) => fn()); // main never answers → no token → no unauthenticated connect
    await expect(third).rejects.toThrow('no F1 token');
    // an explicit null answer is refused the same way
    const fourth = conns[0].options.getToken();
    await engine.handle({ type: ENGINE_MSG.TOKEN, token: null });
    await expect(fourth).rejects.toThrow('no F1 token');

    // a second CONNECT while connected is a no-op
    await engine.handle({
      type: ENGINE_MSG.CONNECT,
      reason: 'schedule',
      token: null,
      windowEndsAt: 0
    });
    expect(conns.length).toBe(1);
  });

  test('snapshot + feeds → STATUS, SESSION_STATUS; DISCONNECT stops and gzips', async () => {
    await engine.handle({
      type: ENGINE_MSG.CONNECT,
      reason: 'user',
      token: TOKEN,
      windowEndsAt: 0
    });
    const c = conns[0];
    await c.options.getToken();
    c.options.onStatus({ state: 'connecting' });
    c.options.onSnapshot(snapshot(PATH_A, 'Inactive'), 0);
    c.options.onStatus({ state: 'live' });
    c.options.onFeed(
      'SessionStatus',
      { Status: 'Started' },
      '2026-12-04T09:30:00Z'
    );
    c.options.onFeed('TimingData', { Lines: {} }, '2026-12-04T09:30:01Z');

    expect(ofType(ENGINE_MSG.SESSION_STATUS)).toEqual([
      {
        type: ENGINE_MSG.SESSION_STATUS,
        sessionKey: KEY_A,
        status: 'Inactive'
      },
      { type: ENGINE_MSG.SESSION_STATUS, sessionKey: KEY_A, status: 'Started' }
    ]);
    expect(ofType(ENGINE_MSG.STATUS).at(-1).session).toEqual({
      state: 'live',
      sessionKey: KEY_A,
      name: 'Abu Dhabi Grand Prix · Practice 1',
      startsAt: Date.parse('2026-12-04T09:30:00Z')
    });

    c.options.onFeed('SessionStatus', { Status: 'Finalised' }, 'u');
    expect(ofType(ENGINE_MSG.STATUS).at(-1).session.state).toBe('ended');

    await engine.handle({
      type: ENGINE_MSG.DISCONNECT,
      reason: 'window-ended'
    });
    expect(c.stopped).toEqual(['window-ended']);
    expect(existsSync(join(dir, 'live', KEY_A, 'feed.ndjson.gz'))).toBe(true);
    expect(ofType(ENGINE_MSG.STATUS).at(-1).session).toMatchObject({
      state: 'ended',
      sessionKey: KEY_A
    });
    // late callbacks from the stopped connection are ignored
    c.options.onFeed('TimingData', { x: 1 }, 'u');
    expect(engine.recorder?.active()).toBeNull();

    await engine.handle({ type: ENGINE_MSG.RECORDINGS, id: 3 });
    const reply = ofType(ENGINE_MSG.REPLY).at(-1);
    expect(reply).toMatchObject({ id: 3, ok: true });
    expect(reply.recordings[0]).toMatchObject({
      sessionKey: KEY_A,
      messages: 6,
      epochs: 1,
      authenticated: true
    });

    // the token never appears in anything sent to main
    expect(JSON.stringify(posted)).not.toContain('secret-token-value');
  });

  test('ATTACH: REPLY first, then batches ending with replayDone; DETACH', async () => {
    await engine.handle({
      type: ENGINE_MSG.CONNECT,
      reason: 'user',
      token: null,
      windowEndsAt: 0
    });
    const c = conns[0];
    c.options.onSnapshot(snapshot(PATH_A, 'Started'), 0);
    await engine.handle({ type: ENGINE_MSG.ATTACH, id: 1, attachId: 'att-1' });
    await waitFor(() =>
      posted.some((m) => m.type === ENGINE_MSG.BATCH && m.replayDone)
    );
    const replyIdx = posted.findIndex(
      (m) => m.type === ENGINE_MSG.REPLY && m.id === 1
    );
    const firstBatch = posted.findIndex((m) => m.type === ENGINE_MSG.BATCH);
    expect(replyIdx).toBeGreaterThanOrEqual(0);
    expect(replyIdx).toBeLessThan(firstBatch);
    expect(posted[replyIdx]).toMatchObject({
      ok: true,
      attachId: 'att-1',
      sessionKey: KEY_A
    });
    expect(posted[firstBatch]).toMatchObject({
      attachId: 'att-1',
      seq: 0,
      replay: true,
      replayDone: true
    });
    expect(posted[firstBatch].lines.length).toBe(3);
    // joinedLateAt: the first snapshot was already Started
    expect(ofType(ENGINE_MSG.STATUS).at(-1).session.joinedLateAt).toBeNumber();

    await engine.handle({ type: ENGINE_MSG.DETACH, attachId: 'att-1', id: 2 });
    expect(posted.at(-1)).toEqual({ type: ENGINE_MSG.REPLY, id: 2, ok: true });
    expect(engine.attachments?.ids()).toEqual([]);
  });

  test('DELETE_RECORDING refuses the active session', async () => {
    await engine.handle({
      type: ENGINE_MSG.CONNECT,
      reason: 'user',
      token: null,
      windowEndsAt: 0
    });
    conns[0].options.onSnapshot(snapshot(PATH_A, 'Started'), 0);
    await engine.handle({
      type: ENGINE_MSG.DELETE_RECORDING,
      id: 5,
      sessionKey: KEY_A
    });
    expect(posted.at(-1)).toEqual({
      type: ENGINE_MSG.REPLY,
      id: 5,
      ok: false,
      error: 'active-session'
    });
  });

  test('a session first seen through a feed gets one re-subscribe for a full snapshot', async () => {
    await engine.handle({
      type: ENGINE_MSG.CONNECT,
      reason: 'user',
      token: null,
      windowEndsAt: 0
    });
    const c = conns[0];
    c.options.onSnapshot(snapshot(PATH_A, 'Started'), 0);
    c.options.onFeed(
      'SessionInfo',
      { ...snapshot(PATH_B, 'Inactive').SessionInfo },
      'u'
    );
    expect(engine.recorder?.active()?.sessionKey).toBe(KEY_B);
    timers.forEach((fn) => fn());
    expect(c.stopped).toEqual(['resubscribe']);
    expect(conns.length).toBe(2);
    expect(conns[1].started).toBe(1);
    // the new connection's snapshot is epoch 0 of session B, continuing it
    conns[1].options.onSnapshot(snapshot(PATH_B, 'Inactive'), 0);
    expect(engine.recorder?.active()?.sessionKey).toBe(KEY_B);
  });

  test('connection errors are reported with their code', async () => {
    await engine.handle({
      type: ENGINE_MSG.CONNECT,
      reason: 'user',
      token: null,
      windowEndsAt: 0
    });
    conns[0].options.onStatus({ state: 'error', error: 'keeps-dropping' });
    expect(ofType(ENGINE_MSG.STATUS).at(-1).session).toEqual({
      state: 'error',
      error: 'keeps-dropping'
    });
  });

  test('unknown requests get an error reply', async () => {
    await engine.handle({ type: 'bogus', id: 9 });
    expect(posted.at(-1)).toEqual({
      type: ENGINE_MSG.REPLY,
      id: 9,
      ok: false,
      error: 'unknown-message'
    });
  });
});

describe('FETCH_ARCHIVE (LT-16)', () => {
  /** Record session A, close it. */
  async function recordAndClose() {
    await engine.handle({
      type: ENGINE_MSG.CONNECT,
      reason: 'user',
      token: TOKEN,
      windowEndsAt: 0
    });
    const c = conns[0];
    await c.options.getToken();
    c.options.onSnapshot(snapshot(PATH_A, 'Started'), 0);
    c.options.onFeed('TimingData', { x: 1 }, 'u');
    c.options.onFeed('SessionStatus', { Status: 'Finalised' }, 'u');
    await engine.handle({
      type: ENGINE_MSG.DISCONNECT,
      reason: 'window-ended'
    });
  }
  const lastReply = (/** @type {number} */ id) =>
    posted.filter((m) => m.type === ENGINE_MSG.REPLY && m.id === id).at(-1);

  test('fetched once, appended, sent once to an attachment that had finished its replay', async () => {
    await recordAndClose();
    await engine.handle({
      type: ENGINE_MSG.ATTACH,
      id: 1,
      attachId: 'att',
      sessionKey: KEY_A
    });
    await waitFor(() =>
      posted.some((m) => m.type === ENGINE_MSG.BATCH && m.replayDone)
    );

    await engine.handle({
      type: ENGINE_MSG.FETCH_ARCHIVE,
      id: 2,
      sessionKey: KEY_A,
      token: TOKEN
    });
    expect(lastReply(2)).toEqual({
      type: ENGINE_MSG.REPLY,
      id: 2,
      ok: true,
      lines: 3
    });
    expect(archiveCalls.length).toBe(1);
    expect(archiveCalls[0]).toMatchObject({
      sessionPath: PATH_A,
      token: TOKEN,
      userAgent: 'UA',
      epoch: 1
    });

    await waitFor(
      () => posted.filter((m) => m.type === ENGINE_MSG.BATCH).length >= 2
    );
    await new Promise((r) => setTimeout(r, 80)); // past the live coalescing window
    const batches = posted.filter((m) => m.type === ENGINE_MSG.BATCH);
    expect(batches.map((b) => b.seq)).toEqual(batches.map((_, i) => i));
    const live = batches.filter((b) => !b.replay).flatMap((b) => b.lines);
    expect(live.map((l) => JSON.parse(l).t)).toEqual([
      '__archive__',
      'SessionInfo',
      'TimingData'
    ]);

    // once: a second request neither fetches nor appends
    await engine.handle({
      type: ENGINE_MSG.FETCH_ARCHIVE,
      id: 3,
      sessionKey: KEY_A,
      token: TOKEN
    });
    expect(lastReply(3)).toMatchObject({ ok: true, lines: 3 });
    expect(archiveCalls.length).toBe(1);
    const all = [];
    for await (const l of /** @type {any} */ (engine.recorder).load(KEY_A))
      all.push(l);
    expect(all.filter((l) => l.includes('"__archive__"')).length).toBe(1);
    // snapshot (SessionInfo, SessionStatus, DriverList) + 2 feeds + 3 archive lines
    expect(all.length).toBe(3 + 2 + 3);

    // a fresh attach replays live + archive lines once
    await engine.handle({
      type: ENGINE_MSG.ATTACH,
      id: 4,
      attachId: 'att2',
      sessionKey: KEY_A
    });
    await waitFor(() =>
      posted.some((m) => m.attachId === 'att2' && m.replayDone)
    );
    expect(
      posted
        .filter((m) => m.type === ENGINE_MSG.BATCH && m.attachId === 'att2')
        .flatMap((m) => m.lines)
    ).toEqual(all);
    expect(JSON.stringify(posted)).not.toContain('secret-token-value');
  });

  test('concurrent requests share one fetch', async () => {
    await recordAndClose();
    /** @type {(v: any) => void} */
    let release = () => {};
    archiveImpl = (opts) => {
      archiveCalls.push(opts);
      return new Promise(
        (r) =>
          (release = () =>
            r({ ok: true, lines: archiveLines(opts.sessionPath, 0) }))
      );
    };
    const a = engine.handle({
      type: ENGINE_MSG.FETCH_ARCHIVE,
      id: 5,
      sessionKey: KEY_A,
      token: TOKEN
    });
    const b = engine.handle({
      type: ENGINE_MSG.FETCH_ARCHIVE,
      id: 6,
      sessionKey: KEY_A,
      token: TOKEN
    });
    await waitFor(() => archiveCalls.length > 0);
    release(null);
    await Promise.all([a, b]);
    expect(archiveCalls.length).toBe(1);
    expect(lastReply(5)).toMatchObject({ ok: true, lines: 3 });
    expect(lastReply(6)).toMatchObject({ ok: true, lines: 3 });
  });

  test('active session → not-yet, unknown → unknown-session, no token → auth, F1 errors pass through', async () => {
    await engine.handle({
      type: ENGINE_MSG.CONNECT,
      reason: 'user',
      token: null,
      windowEndsAt: 0
    });
    conns[0].options.onSnapshot(snapshot(PATH_A, 'Started'), 0);
    await engine.handle({
      type: ENGINE_MSG.FETCH_ARCHIVE,
      id: 7,
      sessionKey: KEY_A,
      token: TOKEN
    });
    expect(lastReply(7)).toMatchObject({ ok: false, error: 'not-yet' });
    await engine.handle({
      type: ENGINE_MSG.FETCH_ARCHIVE,
      id: 8,
      sessionKey: 'Nope',
      token: TOKEN
    });
    expect(lastReply(8)).toMatchObject({ ok: false, error: 'unknown-session' });
    await engine.handle({
      type: ENGINE_MSG.FETCH_ARCHIVE,
      id: 9,
      sessionKey: KEY_A,
      token: null
    });
    expect(lastReply(9)).toMatchObject({ ok: false, error: 'auth' });
    expect(archiveCalls.length).toBe(0);

    await engine.handle({
      type: ENGINE_MSG.DISCONNECT,
      reason: 'window-ended'
    });
    archiveImpl = async () => ({ ok: false, error: 'not-yet' });
    await engine.handle({
      type: ENGINE_MSG.FETCH_ARCHIVE,
      id: 10,
      sessionKey: KEY_A,
      token: TOKEN
    });
    expect(lastReply(10)).toMatchObject({ ok: false, error: 'not-yet' });
    archiveImpl = async () => {
      throw new Error('boom');
    };
    await engine.handle({
      type: ENGINE_MSG.FETCH_ARCHIVE,
      id: 11,
      sessionKey: KEY_A,
      token: TOKEN
    });
    expect(lastReply(11)).toMatchObject({ ok: false, error: 'network' });
  });

  test('a session never recorded here, with a matching path hint, becomes a recording', async () => {
    await engine.handle({
      type: ENGINE_MSG.FETCH_ARCHIVE,
      id: 12,
      sessionKey: KEY_B,
      token: TOKEN,
      sessionPath: PATH_A
    });
    expect(lastReply(12)).toMatchObject({
      ok: false,
      error: 'unknown-session'
    }); // hint for another key
    await engine.handle({
      type: ENGINE_MSG.FETCH_ARCHIVE,
      id: 13,
      sessionKey: KEY_B,
      token: TOKEN,
      sessionPath: PATH_B
    });
    expect(lastReply(13)).toMatchObject({ ok: true, lines: 3 });
    await engine.handle({ type: ENGINE_MSG.RECORDINGS, id: 14 });
    expect(lastReply(14).recordings[0]).toMatchObject({
      sessionKey: KEY_B,
      messages: 3,
      name: 'Abu Dhabi Grand Prix · Practice 1'
    });
  });
});

// F3: main restarts a crashed engine and the page re-attaches at once — to a
// log the dead engine never closed, before the new engine has connected. The
// recorder then resumes that session (same Path) under the attachment. The
// page must get every line exactly once, in log order.
describe('engine restart: re-attach to the crashed session, then resume (F3)', () => {
  /** more than one replay batch (ATTACH_BATCH_MAX_LINES = 2000) */
  const DISK_FEEDS = 2500;
  const NEW_FEEDS = 40;

  for (const resumeDuringReplay of [false, true]) {
    test(`every line once, in order — resume ${resumeDuringReplay ? 'in the middle of' : 'after'} the disk replay`, async () => {
      // Engine A records, then dies: flushed, meta written, never closed.
      await engine.handle({
        type: ENGINE_MSG.CONNECT,
        reason: 'user',
        token: null,
        windowEndsAt: 0
      });
      const a = conns[0];
      a.options.onSnapshot(snapshot(PATH_A, 'Started'), 0);
      for (let i = 0; i < DISK_FEEDS; i++) {
        a.options.onFeed(
          'TimingData',
          { Lines: { 1: { NumberOfLaps: i } } },
          `2026-12-04T09:31:00.${String(i).padStart(4, '0')}Z`
        );
      }
      const onDisk = [...(engine.recorder?.linesNow(KEY_A) ?? [])];
      expect(onDisk.length).toBe(DISK_FEEDS + 3);
      engine.recorder?.stop();

      // Engine B: the restarted process on the same userData.
      /** @type {any[]} */
      const postedB = [];
      let yields = 0;
      /** @type {() => void} */
      let release = () => {};
      const held = new Promise((resolve) => {
        release = () => resolve(null);
      });
      const b = createEngine({
        post: (m) => postedB.push(m),
        createConnection: fakeCreateConnection,
        setTimeout: /** @type {any} */ (() => 0),
        clearTimeout: () => {},
        // yield 1 = "reply first", yield 2 = after the first replay batch
        yieldTurn: async () => {
          yields += 1;
          if (resumeDuringReplay && yields === 2) await held;
          else await tick();
        }
      });
      await b.handle({
        type: ENGINE_MSG.CONFIG,
        userDataDir: dir,
        topics: LIVE_TOPICS,
        url: 'http://127.0.0.1:5199/signalrcore',
        userAgent: 'UA'
      });
      // ATTACH right after CONFIG, before any CONNECT: from disk.
      await b.handle({
        type: ENGINE_MSG.ATTACH,
        id: 1,
        attachId: 'att-1',
        sessionKey: KEY_A
      });
      expect(postedB.find((m) => m.type === ENGINE_MSG.REPLY)).toMatchObject({
        id: 1,
        ok: true,
        sessionKey: KEY_A
      });
      const batches = () =>
        postedB.filter(
          (m) => m.type === ENGINE_MSG.BATCH && m.attachId === 'att-1'
        );
      if (resumeDuringReplay) {
        await waitFor(() => batches().length === 1);
        expect(batches()[0].replayDone).toBeUndefined();
      } else {
        await waitFor(() => batches().some((m) => m.replayDone));
      }

      // B connects and F1 serves the same session again: resumed from disk.
      await b.handle({
        type: ENGINE_MSG.CONNECT,
        reason: 'schedule',
        token: null,
        windowEndsAt: 0
      });
      const c = conns.at(-1);
      expect(c).not.toBe(a);
      c.options.onSnapshot(snapshot(PATH_A, 'Started'), 1);
      for (let i = 0; i < NEW_FEEDS; i++) {
        c.options.onFeed(
          'TimingData',
          { Lines: { 1: { NumberOfLaps: DISK_FEEDS + i } } },
          `2026-12-04T10:00:00.${String(i).padStart(4, '0')}Z`
        );
      }
      release();
      await b.recorder?.activeLines(KEY_A);
      const log = () => b.recorder?.linesNow(KEY_A) ?? [];
      const count = () => batches().reduce((n, m) => n + m.lines.length, 0);
      await waitFor(() => count() >= log().length);
      await new Promise((r) => setTimeout(r, 120)); // nothing more arrives

      const sent = batches();
      const lines = sent.flatMap((m) => m.lines);
      expect(log().length).toBe(onDisk.length + 3 + NEW_FEEDS);
      expect(lines.length).toBe(log().length);
      expect(lines).toEqual(log());
      expect(lines.slice(0, onDisk.length)).toEqual(onDisk);
      expect(new Set(lines).size).toBe(lines.length);
      expect(sent.map((m) => m.seq)).toEqual(sent.map((_, i) => i));
      expect(sent.filter((m) => m.replayDone)).toHaveLength(1);
      const doneAt = sent.findIndex((m) => m.replayDone);
      expect(sent.slice(0, doneAt + 1).every((m) => m.replay)).toBe(true);
      expect(sent.slice(doneAt + 1).every((m) => !m.replay)).toBe(true);

      b.attachments?.detachAll();
      b.recorder?.stop();
      await b.recorder?.idle();
    });
  }
});

describe('redactLogText (R1 finding 9)', () => {
  test('strips authToken, Bearer values and JWT shapes', () => {
    const jwt =
      'eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ0ZXN0LXVzZXIifQ.c2lnbmF0dXJlLXRlc3Q';
    const out = redactLogText(
      'uncaught exception (connect failed: wss://livetiming.formula1.com/signalrcore' +
        '?id=abc&authToken=opaque-value&x=1; Authorization: Bearer abc.def; ' +
        jwt +
        ')'
    );
    expect(out).not.toContain('opaque-value');
    expect(out).not.toContain('abc.def');
    expect(out).not.toContain(jwt);
    expect(out).toContain('authToken=[redacted]&x=1');
    expect(out).toContain('uncaught exception');
  });
});
