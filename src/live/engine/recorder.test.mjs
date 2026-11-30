import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync, gunzipSync } from 'node:zlib';
import { createAttachments } from './attach.mjs';
import {
  createRecorder,
  MAX_LINE_CHARS,
  MAX_MEMORY_CHARS,
  serializeLine,
  sessionIdentity,
  sessionStartMs,
  truncateTornTail
} from './recorder.mjs';

const SINGAPORE =
  '/run/media/harish/Data/tif1ai-livetiming-fixtures/2026-singapore-sprint-archive/feed.ndjson';

const PATH_A = '2026/2026-12-06_Abu_Dhabi_Grand_Prix/2026-12-04_Practice_1/';
const KEY_A = '2026_2026-12-06_Abu_Dhabi_Grand_Prix_2026-12-04_Practice_1';
const PATH_B = '2026/2026-12-06_Abu_Dhabi_Grand_Prix/2026-12-04_Practice_2/';
const KEY_B = '2026_2026-12-06_Abu_Dhabi_Grand_Prix_2026-12-04_Practice_2';

/** @param {string} path @param {string} [status] */
function info(path, name = 'Practice 1') {
  return {
    Meeting: { Name: 'Abu Dhabi Grand Prix' },
    Name: name,
    StartDate: '2026-12-04T13:30:00',
    GmtOffset: '04:00:00',
    Path: path
  };
}

/** @param {string} path @param {string} status */
function snap(path, status = 'Inactive', extra = {}) {
  return {
    Heartbeat: { Utc: '2026-12-04T09:00:00Z' },
    SessionInfo: info(path),
    SessionStatus: { Status: status },
    ...extra
  };
}

let dir = '';
let clock = 1_800_000_000_000;
/** @type {Array<() => void>} */
let timers = [];
/** @type {ReturnType<typeof createRecorder>[]} */
let made = [];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'live-rec-'));
  clock = 1_800_000_000_000;
  timers = [];
  made = [];
});
afterEach(() => {
  for (const r of made) r.stop();
  rmSync(dir, { recursive: true, force: true });
});

/** @param {Partial<Parameters<typeof createRecorder>[0]>} [opts] */
function recorder(opts = {}) {
  const r = createRecorder({
    rootDir: dir,
    now: () => clock,
    setTimeout: /** @type {any} */ (
      (fn) => {
        timers.push(fn);
        return timers.length;
      }
    ),
    clearTimeout: () => {},
    metaMs: 0,
    ...opts
  });
  made.push(r);
  return r;
}

function runTimers() {
  const due = timers;
  timers = [];
  for (const fn of due) fn();
}

/** @param {string} key */
function diskLines(key) {
  const plain = join(dir, key, 'feed.ndjson');
  const gz = join(dir, key, 'feed.ndjson.gz');
  const text = existsSync(plain)
    ? readFileSync(plain, 'utf8')
    : gunzipSync(readFileSync(gz)).toString();
  return text.split('\n').filter(Boolean);
}

describe('line format', () => {
  test('feed line is {r,e,t,u,d}, .z data stays base64', async () => {
    const r = recorder();
    await r.start();
    r.snapshot(snap(PATH_A));
    clock += 5;
    r.feed('CarData.z', '7ZW/CsIwEIff5eZY8j8x', '2026-12-04T09:30:00.123Z');
    const lines = await collect(r.load(KEY_A));
    expect(lines.at(-1)).toBe(
      `{"r":${clock},"e":0,"t":"CarData.z","u":"2026-12-04T09:30:00.123Z","d":"7ZW/CsIwEIff5eZY8j8x"}`
    );
  });

  test('serializeLine keeps the key order and marks snapshots', () => {
    expect(
      serializeLine({ r: 1, e: 2, t: 'X', u: 'U', d: { a: 1 }, s: 1 })
    ).toBe('{"r":1,"e":2,"t":"X","u":"U","d":{"a":1},"s":1}');
  });

  test('snapshot: one line per topic, SessionInfo first, s:1, u = receive time', async () => {
    const r = recorder();
    await r.start();
    r.snapshot(snap(PATH_A));
    const lines = (await collect(r.load(KEY_A))).map((l) => JSON.parse(l));
    expect(lines.map((l) => l.t)).toEqual([
      'SessionInfo',
      'Heartbeat',
      'SessionStatus'
    ]);
    for (const l of lines) {
      expect(l.s).toBe(1);
      expect(l.e).toBe(0);
      expect(l.r).toBe(clock);
      expect(l.u).toBe(new Date(clock).toISOString());
    }
  });
});

describe('session identity', () => {
  test('key, name and UTC start from SessionInfo', () => {
    expect(sessionIdentity(info(PATH_A))).toEqual({
      path: PATH_A,
      sessionKey: KEY_A,
      name: 'Abu Dhabi Grand Prix · Practice 1',
      startsAt: Date.parse('2026-12-04T09:30:00Z')
    });
    expect(sessionStartMs('2026-10-10T09:00:00', '-05:00:00')).toBe(
      Date.parse('2026-10-10T14:00:00Z')
    );
  });

  test('a patch without Path carries no identity', () => {
    expect(
      sessionIdentity({ ArchiveStatus: { Status: 'Complete' } })
    ).toBeNull();
    expect(sessionIdentity({ Path: '' })).toBeNull();
  });
});

describe('recording', () => {
  test('lines before SessionInfo are buffered, then written in order', async () => {
    const r = recorder();
    await r.start();
    r.feed('Heartbeat', { Utc: 'h1' }, '2026-12-04T09:00:01Z');
    r.feed('TimingData', { Lines: {} }, '2026-12-04T09:00:02Z');
    expect(existsSync(join(dir, KEY_A))).toBe(false);
    r.feed('SessionInfo', info(PATH_A), '2026-12-04T09:00:03Z');
    runTimers();
    const lines = diskLines(KEY_A).map((l) => JSON.parse(l));
    expect(lines.map((l) => l.t)).toEqual([
      'Heartbeat',
      'TimingData',
      'SessionInfo'
    ]);
    expect(lines.every((l) => l.e === 0 && l.s === undefined)).toBe(true);
  });

  test('a SessionInfo patch without Path does not switch sessions', async () => {
    const r = recorder();
    await r.start();
    r.snapshot(snap(PATH_A));
    r.feed('SessionInfo', { ArchiveStatus: { Status: 'Complete' } }, 'u');
    expect(r.active()?.sessionKey).toBe(KEY_A);
    expect((await collect(r.load(KEY_A))).length).toBe(4);
  });

  test('a new Path closes (gzips) the old session and starts a new one', async () => {
    const r = recorder();
    await r.start();
    r.snapshot(snap(PATH_A, 'Started'));
    r.feed('TimingData', { x: 1 }, 'u1');
    clock += 1000;
    r.feed('SessionInfo', info(PATH_B, 'Practice 2'), 'u2');
    r.feed('TimingData', { x: 2 }, 'u3');
    await r.idle();
    expect(r.active()?.sessionKey).toBe(KEY_B);
    expect(existsSync(join(dir, KEY_A, 'feed.ndjson'))).toBe(false);
    expect(diskLines(KEY_A).length).toBe(4);
    const meta = JSON.parse(
      readFileSync(join(dir, KEY_A, 'meta.json'), 'utf8')
    );
    expect(meta.endedAt).toBe(clock - 1000);
    expect(meta.messages).toBe(4);
    runTimers();
    expect(diskLines(KEY_B).map((l) => JSON.parse(l).t)).toEqual([
      'SessionInfo',
      'TimingData'
    ]);
  });

  test('disconnect flushes synchronously, then gzips', async () => {
    const r = recorder();
    await r.start();
    r.snapshot(snap(PATH_A, 'Started'));
    r.feed('TimingData', { x: 1 }, 'u1');
    const closing = r.disconnect();
    // before any await: the plain file already holds every line
    expect(
      readFileSync(join(dir, KEY_A, 'feed.ndjson'), 'utf8')
        .split('\n')
        .filter(Boolean).length
    ).toBe(4);
    await closing;
    expect(existsSync(join(dir, KEY_A, 'feed.ndjson'))).toBe(false);
    expect(existsSync(join(dir, KEY_A, 'feed.ndjson.gz'))).toBe(true);
    expect(diskLines(KEY_A).length).toBe(4);
    expect(r.active()).toBeNull();
  });

  test('a session seen again after a disconnect resumes with the next epoch', async () => {
    const r = recorder();
    await r.start();
    r.snapshot(snap(PATH_A, 'Started'), { authenticated: true });
    r.feed('TimingData', { x: 1 }, 'u1');
    await r.disconnect();
    /** @type {string[][]} */
    const statuses = [];
    r.onSessionStatus((key, status) => statuses.push([key, status]));
    r.snapshot(snap(PATH_A, 'Started'));
    // reported again after a resume (a restarted main's scheduler needs it)
    expect(statuses).toEqual([[KEY_A, 'Started']]);
    r.feed('TimingData', { x: 2 }, 'u2');
    const lines = (await collect(r.load(KEY_A))).map((l) => JSON.parse(l));
    expect(lines.length).toBe(8);
    expect(lines.slice(4).every((l) => l.e === 1)).toBe(true);
    expect(lines[4].s).toBe(1);
    await r.disconnect();
    expect(diskLines(KEY_A).length).toBe(8);
    const [rec] = await r.recordings();
    expect(rec).toMatchObject({
      sessionKey: KEY_A,
      messages: 8,
      epochs: 2,
      authenticated: true
    });
    expect(rec.bytes).toBeGreaterThan(0);
  });

  test('joinedLateAt when the first snapshot shows a running session', async () => {
    const r = recorder();
    await r.start();
    /** @type {any[]} */
    const seen = [];
    r.onSession((s) => seen.push(s));
    r.snapshot(snap(PATH_A, 'Started'));
    expect(seen[0]).toMatchObject({
      sessionKey: KEY_A,
      via: 'snapshot',
      joinedLateAt: clock
    });
    r.feed('SessionInfo', info(PATH_B), 'u');
    expect(seen.at(-1)).toMatchObject({ sessionKey: KEY_B, via: 'feed' });
    expect(seen.at(-1).joinedLateAt).toBeUndefined();
  });

  test('SessionStatus changes are reported with the session key', async () => {
    const r = recorder();
    await r.start();
    /** @type {string[][]} */
    const seen = [];
    r.onSessionStatus((key, status) => seen.push([key, status]));
    r.snapshot(snap(PATH_A, 'Inactive'));
    r.feed('SessionStatus', { Status: 'Started' }, 'u');
    r.feed('SessionStatus', { Started: 'Started' }, 'u'); // patch without Status
    r.feed('SessionStatus', { Status: 'Finalised' }, 'u');
    expect(seen).toEqual([
      [KEY_A, 'Inactive'],
      [KEY_A, 'Started'],
      [KEY_A, 'Finalised']
    ]);
  });

  test("a finished session's snapshot is not recorded; buffered feeds go to the next session", async () => {
    const r = recorder();
    await r.start();
    r.snapshot(snap(PATH_A, 'Started'));
    r.feed('SessionStatus', { Status: 'Ends' }, 'u');
    await r.disconnect();
    const before = diskLines(KEY_A).length;
    // next connect, before F1 switched: the old session's final state
    r.snapshot(snap(PATH_A, 'Ends'));
    expect(r.active()).toBeNull();
    r.feed('Heartbeat', { Utc: 'h' }, 'u1');
    r.feed('SessionInfo', info(PATH_B), 'u2');
    runTimers();
    await r.idle();
    expect(diskLines(KEY_A).length).toBe(before);
    expect(diskLines(KEY_B).map((l) => JSON.parse(l).t)).toEqual([
      'Heartbeat',
      'SessionInfo'
    ]);
  });

  test("a finished session's snapshot never closes another, live session", async () => {
    const r = recorder();
    await r.start();
    r.snapshot(snap(PATH_A, 'Started'));
    r.feed('SessionStatus', { Status: 'Ends' }, 'u');
    await r.disconnect();
    // F1 switched to B while we were connected (feed) …
    r.snapshot(snap(PATH_A, 'Ends')); // stale, ignored
    r.feed('SessionInfo', info(PATH_B), 'u1');
    // … and a re-subscribe snapshot still shows the finished A
    r.snapshot(snap(PATH_A, 'Ends'));
    expect(r.active()?.sessionKey).toBe(KEY_B);
    r.feed('TimingData', { x: 1 }, 'u2');
    expect((await collect(r.load(KEY_B))).map((l) => JSON.parse(l).t)).toEqual([
      'SessionInfo',
      'TimingData'
    ]);
  });

  test('a never-seen session that is already over is not recorded', async () => {
    const r = recorder();
    await r.start();
    r.snapshot(snap(PATH_A, 'Finalised'));
    expect(r.active()).toBeNull();
    expect(existsSync(join(dir, KEY_A))).toBe(false);
  });

  // the fixture lives outside the repo (LT-15): skipped where it is absent
  test.skipIf(!existsSync(SINGAPORE))(
    'records the Singapore Sprint fixture unchanged',
    async () => {
      const source = readFileSync(SINGAPORE, 'utf8')
        .split('\n')
        .filter(Boolean)
        .slice(0, 2000);
      const r = recorder();
      await r.start();
      for (const raw of source) {
        const l = JSON.parse(raw);
        clock = l.r;
        r.feed(l.t, l.d, l.u);
      }
      const key = '2026_2026-10-11_Singapore_Grand_Prix_2026-10-10_Sprint';
      expect(r.active()?.sessionKey).toBe(key);
      await r.disconnect();
      // JS orders integer-like keys numerically on re-serialisation: compare values
      expect(diskLines(key).map((l) => JSON.parse(l))).toEqual(
        source.map((l) => JSON.parse(l))
      );
    }
  );
});

describe('disk maintenance', () => {
  /** @param {string} key @param {number} startedAt @param {number} [size] */
  function fakeSession(key, startedAt, size = 10) {
    mkdirSync(join(dir, key), { recursive: true });
    writeFileSync(
      join(dir, key, 'meta.json'),
      JSON.stringify({ sessionKey: key, name: key, startedAt, status: 'Ends' })
    );
    writeFileSync(join(dir, key, 'feed.ndjson.gz'), Buffer.alloc(size));
  }

  test('start prunes to the newest KEEP sessions', async () => {
    for (let i = 1; i <= 5; i += 1) fakeSession(`S${i}`, i * 1000);
    await recorder().start();
    expect(readdirSync(dir).sort()).toEqual(['S3', 'S4', 'S5']);
  });

  test('the active session counts toward the KEEP sessions', async () => {
    for (let i = 1; i <= 3; i += 1) fakeSession(`S${i}`, i * 1000);
    const r = recorder();
    await r.start();
    r.snapshot(snap(PATH_A, 'Started'));
    r.feed('SessionInfo', info(PATH_B), 'u'); // closes A → prune; B active
    await r.idle();
    expect(readdirSync(dir).sort()).toEqual([KEY_A, KEY_B, 'S3'].sort());
  });

  test('prune by total bytes drops the oldest first, never the active one', async () => {
    // S1, S2: 2000 B of log + ~80 B meta each; A, B: well under 1500 B
    fakeSession('S1', 1000, 2000);
    fakeSession('S2', 2000, 2000);
    const r = recorder({ maxBytesTotal: 5000, keepSessions: 10 });
    await r.start();
    expect(readdirSync(dir).sort()).toEqual(['S1', 'S2']);
    r.snapshot(snap(PATH_A, 'Started'));
    r.feed('TimingData', { pad: 'x'.repeat(400) }, 'u');
    r.feed('SessionInfo', info(PATH_B), 'u'); // closes A → prune
    await r.idle();
    // > 5000 B in total: the oldest (S1) goes, S2 + A + active B stay
    expect(readdirSync(dir).sort()).toEqual([KEY_A, KEY_B, 'S2'].sort());
    // a cap below the active session alone still never deletes it
    const r2 = recorder({ maxBytesTotal: 1, keepSessions: 10 });
    r.stop();
    await r2.start();
    r2.snapshot(snap(PATH_B, 'Started'));
    r2.feed('SessionInfo', info(PATH_A), 'u'); // closes B → prune
    await r2.idle();
    expect(readdirSync(dir)).toEqual([KEY_A]);
  });

  test('a directory without meta.json is still pruned (by mtime)', async () => {
    mkdirSync(join(dir, 'Old'));
    writeFileSync(join(dir, 'Old', 'feed.ndjson.gz'), 'x');
    const t = Date.now();
    for (let i = 1; i <= 3; i += 1) fakeSession(`S${i}`, t + i * 1000);
    await recorder().start();
    expect(readdirSync(dir).sort()).toEqual(['S1', 'S2', 'S3']);
  });

  test('start gzips a plain log left by a crash, cutting a torn last line', async () => {
    mkdirSync(join(dir, KEY_A));
    writeFileSync(join(dir, KEY_A, 'feed.ndjson'), '{"a":1}\n{"b":2}\n{"c":');
    writeFileSync(join(dir, KEY_A, 'feed.ndjson.gz.tmp'), 'junk');
    await recorder().start();
    expect(readdirSync(join(dir, KEY_A))).toEqual(['feed.ndjson.gz']);
    expect(diskLines(KEY_A)).toEqual(['{"a":1}', '{"b":2}']);
  });

  test('truncateTornTail keeps a clean file', () => {
    const f = join(dir, 'f');
    writeFileSync(f, '{"a":1}\n');
    truncateTornTail(f);
    expect(readFileSync(f, 'utf8')).toBe('{"a":1}\n');
  });

  test('resume from a gz written earlier', async () => {
    mkdirSync(join(dir, KEY_A));
    writeFileSync(
      join(dir, KEY_A, 'feed.ndjson.gz'),
      gzipSync(
        '{"r":1,"e":0,"t":"SessionInfo","u":"u","d":{},"s":1}\n{"r":2,"e":0,"t":"X","u":"u","d":1}\n'
      )
    );
    writeFileSync(
      join(dir, KEY_A, 'meta.json'),
      JSON.stringify({
        sessionKey: KEY_A,
        startedAt: 1,
        epochs: 1,
        status: 'Started'
      })
    );
    const r = recorder();
    await r.start();
    r.snapshot(snap(PATH_A, 'Started'));
    const lines = await collect(r.load(KEY_A));
    expect(lines.length).toBe(5);
    expect(JSON.parse(lines[2]).e).toBe(1);
    expect(existsSync(join(dir, KEY_A, 'feed.ndjson.gz'))).toBe(false);
    runTimers();
    expect(diskLines(KEY_A).length).toBe(5);
  });

  test('delete refuses the active session and bad keys, removes others', async () => {
    fakeSession('S1', 1000);
    const r = recorder();
    await r.start();
    r.snapshot(snap(PATH_A, 'Started'));
    expect(await r.delete(KEY_A)).toEqual({
      ok: false,
      error: 'active-session'
    });
    expect(await r.delete('../etc')).toEqual({
      ok: false,
      error: 'invalid-session-key'
    });
    expect(await r.delete('Nope')).toEqual({ ok: false, error: 'not-found' });
    expect(await r.delete('S1')).toEqual({ ok: true });
    expect(existsSync(join(dir, 'S1'))).toBe(false);
  });

  test('recordings: newest first, no paths', async () => {
    fakeSession('S1', 1000);
    const r = recorder();
    await r.start();
    r.snapshot(snap(PATH_A, 'Started'));
    const list = await r.recordings();
    expect(list.map((m) => m.sessionKey)).toEqual([KEY_A, 'S1']);
    expect(JSON.stringify(list)).not.toContain(dir);
  });

  test('a failing disk degrades to memory-only', async () => {
    writeFileSync(join(dir, 'blocked'), 'file, not a dir');
    const r = recorder({ rootDir: join(dir, 'blocked') });
    await r.start();
    r.snapshot(snap(PATH_A, 'Started'));
    r.feed('TimingData', { x: 1 }, 'u');
    runTimers();
    expect((await collect(r.load(KEY_A))).length).toBe(4);
    await r.disconnect();
  });
});

describe('resource caps (R1 #7)', () => {
  test('defaults: 8 MB per line, 256 MB in memory', () => {
    expect(MAX_LINE_CHARS).toBe(8 * 1024 * 1024);
    expect(MAX_MEMORY_CHARS).toBe(256 * 1024 * 1024);
  });

  test('a line over the cap is not recorded and takes no index; the log names topic and size only', async () => {
    /** @type {string[]} */
    const logs = [];
    const r = recorder({ maxLineChars: 300, log: (m) => logs.push(m) });
    await r.start();
    r.snapshot(snap(PATH_A, 'Started'));
    /** @type {number[]} */
    const indices = [];
    r.onLine((_k, _l, i) => indices.push(i));
    r.feed('TimingData', { x: 1 }, 'u1');
    r.feed('CarData.z', 'SECRETPAYLOAD'.repeat(40), 'u2');
    r.feed('TimingData', { x: 2 }, 'u3');
    const lines = await collect(r.load(KEY_A));
    expect(lines.length).toBe(5);
    expect(lines.some((l) => l.includes('SECRETPAYLOAD'))).toBe(false);
    expect(indices).toEqual([3, 4]);
    expect(r.metaFor(KEY_A)?.messages).toBe(5);
    const line = logs.find((m) => m.includes('over the cap'));
    expect(line).toContain('CarData.z');
    expect(logs.join('\n')).not.toContain('SECRETPAYLOAD');
  });

  test('over the memory cap the session spills: memory released, load() reads the flushed disk log', async () => {
    const r = recorder({ maxMemoryChars: 2000 });
    await r.start();
    r.snapshot(snap(PATH_A, 'Started'));
    /** @type {string[]} */
    const emitted = [];
    /** @type {number[]} */
    const indices = [];
    r.onLine((_k, l, i) => {
      emitted.push(l);
      indices.push(i);
    });
    for (let i = 0; i < 60; i += 1) r.feed('TimingData', { i }, `u${i}`);
    expect(r.linesNow(KEY_A)).toBeNull();
    expect(await r.activeLines(KEY_A)).toBeNull();
    // no runTimers(): load() flushes what is pending itself
    const lines = await collect(r.load(KEY_A));
    expect(lines.length).toBe(63);
    expect(lines.slice(3)).toEqual(emitted);
    expect(indices).toEqual(emitted.map((_, i) => i + 3));
    expect(r.metaFor(KEY_A)?.messages).toBe(63);
    r.feed('TimingData', { i: 'late' }, 'u');
    expect(indices.at(-1)).toBe(63);
    expect((await collect(r.load(KEY_A))).length).toBe(64);
  });

  test('attach to a spilled session: every line once, in order, then live lines', async () => {
    const r = recorder({ maxMemoryChars: 2000 });
    await r.start();
    r.snapshot(snap(PATH_A, 'Started'));
    for (let i = 0; i < 60; i += 1) r.feed('TimingData', { i }, `u${i}`);
    expect(r.linesNow(KEY_A)).toBeNull();
    /** @type {any[]} */
    const batches = [];
    let yields = 0;
    /** @type {Array<() => void>} */
    const liveTimers = [];
    const att = createAttachments({
      recorder: r,
      send: (b) => batches.push(b),
      maxLines: 7,
      setTimeout: /** @type {any} */ ((fn) => liveTimers.push(fn)),
      clearTimeout: () => {},
      yieldTurn: async () => {
        yields += 1;
        // live traffic before the disk read starts and in the middle of it
        if (yields === 1 || yields === 3)
          r.feed('TimingData', { mid: yields }, 'u');
        await new Promise((res) => setImmediate(res));
      }
    });
    expect((await att.attach({ attachId: 'a1' })).ok).toBe(true);
    const until = Date.now() + 3000;
    while (!batches.some((b) => b.replayDone) && Date.now() < until)
      await new Promise((res) => setTimeout(res, 2));
    r.feed('TimingData', { after: 1 }, 'u');
    for (const fn of liveTimers.splice(0)) fn();
    await new Promise((res) => setImmediate(res));
    for (const fn of liveTimers.splice(0)) fn();
    const got = batches.flatMap((b) => b.lines);
    const log = await collect(r.load(KEY_A));
    expect(log.length).toBe(66);
    expect(got).toEqual(log);
    expect(batches.map((b) => b.seq)).toEqual(batches.map((_, i) => i));
  });

  test('a session resumed over the memory cap is counted, not loaded, and continues spilled', async () => {
    const first = recorder();
    await first.start();
    first.snapshot(snap(PATH_A, 'Started'));
    for (let i = 0; i < 60; i += 1) first.feed('TimingData', { i }, `u${i}`);
    await first.disconnect(); // flush + gzip
    const before = diskLines(KEY_A);
    expect(before.length).toBe(63);

    const r = recorder({ maxMemoryChars: 2000 });
    await r.start();
    /** @type {number[]} */
    const indices = [];
    r.onLine((_k, _l, i) => indices.push(i));
    r.snapshot(snap(PATH_A, 'Started'));
    await r.activeLines(KEY_A); // the reopen has run
    expect(r.linesNow(KEY_A)).toBeNull();
    expect(indices).toEqual([63, 64, 65]); // the new snapshot's 3 lines
    r.feed('TimingData', { next: 1 }, 'u');
    expect(indices.at(-1)).toBe(66);
    const lines = await collect(r.load(KEY_A));
    expect(lines.length).toBe(67);
    expect(lines.slice(0, 63)).toEqual(before);
    expect(r.metaFor(KEY_A)?.messages).toBe(67);
    expect(JSON.parse(lines[63]).e).toBe(1);
  });

  test('with the disk unavailable the memory copy stops growing at the cap (logged once)', async () => {
    writeFileSync(join(dir, 'blocked'), 'file, not a dir');
    /** @type {string[]} */
    const logs = [];
    const r = recorder({
      rootDir: join(dir, 'blocked'),
      maxMemoryChars: 1500,
      log: (m) => logs.push(m)
    });
    await r.start();
    r.snapshot(snap(PATH_A, 'Started'));
    for (let i = 0; i < 60; i += 1) r.feed('TimingData', { i }, `u${i}`);
    const lines = await collect(r.load(KEY_A));
    expect(lines.length).toBeGreaterThan(3);
    expect(lines.length).toBeLessThan(63);
    expect(lines.reduce((n, l) => n + l.length, 0)).toBeLessThanOrEqual(1500);
    expect(r.metaFor(KEY_A)?.messages).toBe(lines.length);
    expect(logs.filter((m) => m.includes('memory cap reached')).length).toBe(1);
    await r.disconnect();
  });
});

/** @param {AsyncIterable<string>} it */
async function collect(it) {
  const out = [];
  for await (const l of it) out.push(l);
  return out;
}
