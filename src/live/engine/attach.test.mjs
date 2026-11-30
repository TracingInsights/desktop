import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  chunkLines,
  createAttachments,
  MAX_ATTACHMENTS,
  MAX_QUEUE_CHARS,
  MAX_QUEUE_LINES
} from './attach.mjs';
import { createRecorder } from './recorder.mjs';

const PATH_A = '2026/2026-12-06_Abu_Dhabi_Grand_Prix/2026-12-06_Race/';
const KEY_A = '2026_2026-12-06_Abu_Dhabi_Grand_Prix_2026-12-06_Race';

let dir = '';
let clock = 0;
/** @type {ReturnType<typeof createRecorder>} */
let rec;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'live-attach-'));
  clock = 1_800_000_000_000;
  rec = createRecorder({
    rootDir: dir,
    now: () => clock++,
    setTimeout: /** @type {any} */ (() => 0),
    clearTimeout: () => {},
    metaMs: 0
  });
  await rec.start();
  rec.snapshot({
    SessionInfo: {
      Meeting: { Name: 'Abu Dhabi Grand Prix' },
      Name: 'Race',
      Path: PATH_A
    },
    SessionStatus: { Status: 'Started' }
  });
});
afterEach(() => {
  rec.stop();
  rmSync(dir, { recursive: true, force: true });
});

/** @param {number} n @param {string} [tag] */
function feedMany(n, tag = 'a') {
  for (let i = 0; i < n; i += 1) rec.feed('TimingData', { [tag]: i }, `u${i}`);
}

/** @param {AsyncIterable<string>} it */
async function collect(it) {
  const out = [];
  for await (const l of it) out.push(l);
  return out;
}

/** Fake timers for the live coalescing. */
function fakeTimers() {
  /** @type {Map<number, () => void>} */
  const pending = new Map();
  let id = 0;
  return {
    setTimeout: /** @type {any} */ (
      (fn) => {
        pending.set(++id, fn);
        return id;
      }
    ),
    clearTimeout: /** @type {any} */ ((t) => pending.delete(t)),
    run() {
      const due = [...pending.values()];
      pending.clear();
      for (const fn of due) fn();
    },
    get size() {
      return pending.size;
    }
  };
}

const tick = () => new Promise((r) => setImmediate(r));
/** Poll (real time, fs work runs on the thread pool) until `cond()` or 3 s. */
async function waitFor(cond) {
  const until = Date.now() + 3000;
  while (!cond() && Date.now() < until)
    await new Promise((r) => setTimeout(r, 2));
}

describe('chunkLines', () => {
  test('respects the line cap and the byte cap; an oversized line goes alone', () => {
    const big = 'x'.repeat(50);
    expect(chunkLines(['a', 'b', 'c'], { maxLines: 2, maxBytes: 100 })).toEqual(
      [['a', 'b'], ['c']]
    );
    expect(
      chunkLines(['aaaa', 'bbbb', 'cc'], { maxLines: 10, maxBytes: 8 })
    ).toEqual([['aaaa', 'bbbb'], ['cc']]);
    expect(chunkLines(['a', big, 'b'], { maxLines: 10, maxBytes: 10 })).toEqual(
      [['a'], [big], ['b']]
    );
    expect(chunkLines([], {})).toEqual([]);
  });
});

describe('attach', () => {
  test('replay in batches, then lines that arrived mid-replay, in order, no loss or duplicates', async () => {
    feedMany(35);
    const timers = fakeTimers();
    /** @type {any[]} */
    const batches = [];
    let yields = 0;
    const att = createAttachments({
      recorder: rec,
      send: (b) => batches.push(b),
      maxLines: 10,
      ...timers,
      yieldTurn: async () => {
        yields += 1;
        // live traffic while the replay is running
        if (yields === 2) feedMany(3, 'mid');
        await tick();
      }
    });
    const reply = await att.attach({ attachId: 'a1' });
    expect(reply).toMatchObject({
      ok: true,
      attachId: 'a1',
      sessionKey: KEY_A
    });
    expect(batches.length).toBe(0); // the REPLY goes out before any batch
    await waitFor(() => batches.some((b) => b.replayDone));
    await tick();
    feedMany(2, 'late');
    timers.run();

    expect(batches.map((b) => b.seq)).toEqual(batches.map((_, i) => i));
    const doneAt = batches.findIndex((b) => b.replayDone);
    expect(batches.slice(0, doneAt + 1).every((b) => b.replay === true)).toBe(
      true
    );
    expect(
      batches
        .slice(doneAt + 1)
        .every((b) => b.replay === false && !b.replayDone)
    ).toBe(true);
    expect(
      batches.every((b) => b.lines.length <= 10 && b.attachId === 'a1')
    ).toBe(true);
    // replay = what existed at attach time (2 snapshot lines + 35)
    expect(batches.slice(0, doneAt + 1).flatMap((b) => b.lines).length).toBe(
      37
    );
    const all = batches.flatMap((b) => b.lines);
    expect(all).toEqual(await collect(rec.load(KEY_A)));
    expect(all.length).toBe(42);
  });

  test('live lines are coalesced into one batch per window', async () => {
    const timers = fakeTimers();
    /** @type {any[]} */
    const batches = [];
    const att = createAttachments({
      recorder: rec,
      send: (b) => batches.push(b),
      ...timers,
      yieldTurn: tick
    });
    await att.attach({ attachId: 'a1' });
    await waitFor(() => batches.some((b) => b.replayDone));
    feedMany(5);
    expect(timers.size).toBe(1);
    timers.run();
    expect(batches.length).toBe(2);
    expect(batches[1]).toMatchObject({ seq: 1, replay: false });
    expect(batches[1].lines.length).toBe(5);
  });

  test('detach mid-replay stops everything for that attachment only', async () => {
    feedMany(50);
    const timers = fakeTimers();
    /** @type {any[]} */
    const batches = [];
    /** @type {ReturnType<typeof createAttachments>} */
    let att;
    let yields = 0;
    att = createAttachments({
      recorder: rec,
      send: (b) => batches.push(b),
      maxLines: 10,
      ...timers,
      yieldTurn: async () => {
        yields += 1;
        if (yields === 3) att.detach('a1');
        await tick();
      }
    });
    await att.attach({ attachId: 'a1' });
    await att.attach({ attachId: 'a2' });
    await waitFor(() =>
      batches.some((b) => b.attachId === 'a2' && b.replayDone)
    );
    feedMany(3);
    timers.run();
    const a1 = batches.filter((b) => b.attachId === 'a1');
    const a2 = batches.filter((b) => b.attachId === 'a2');
    expect(a1.some((b) => b.replayDone)).toBe(false);
    expect(a1.flatMap((b) => b.lines).length).toBeLessThan(52);
    expect(a2.flatMap((b) => b.lines).length).toBe(55);
    expect(att.ids()).toEqual(['a2']);
  });

  test('a closed recording replays from disk (gz), then nothing live', async () => {
    feedMany(12);
    await rec.disconnect();
    const timers = fakeTimers();
    /** @type {any[]} */
    const batches = [];
    const att = createAttachments({
      recorder: rec,
      send: (b) => batches.push(b),
      maxLines: 5,
      ...timers,
      yieldTurn: tick
    });
    const reply = await att.attach({ attachId: 'd1', sessionKey: KEY_A });
    expect(reply).toMatchObject({
      ok: true,
      sessionKey: KEY_A,
      meta: { messages: 14 }
    });
    await waitFor(() => batches.some((b) => b.replayDone));
    expect(batches.flatMap((b) => b.lines).length).toBe(14);
    expect(batches.at(-1).replayDone).toBe(true);
    expect(timers.size).toBe(0);
  });

  // yield 1 = before the stream opens (the file is gone: it used to hang),
  // yield 2 = after the first batch (mid-stream)
  for (const deleteAt of [1, 2]) {
    test(`a recording deleted under a replay still ends with replayDone (yield ${deleteAt})`, async () => {
      feedMany(30);
      await rec.disconnect();
      /** @type {any[]} */
      const batches = [];
      let yields = 0;
      const att = createAttachments({
        recorder: rec,
        send: (b) => batches.push(b),
        maxLines: 5,
        yieldTurn: async () => {
          yields += 1;
          if (yields === deleteAt) await rec.delete(KEY_A);
          await tick();
        }
      });
      await att.attach({ attachId: 'd1', sessionKey: KEY_A });
      await waitFor(() => batches.some((b) => b.replayDone));
      expect(batches.at(-1).replayDone).toBe(true);
      expect(batches.map((b) => b.seq)).toEqual(batches.map((_, i) => i));
    });
  }

  // LT-16: an archive run appended to a closed recording while it is being
  // replayed from disk reaches the attachment exactly once.
  for (const appendAt of [1, 2]) {
    test(`archive appended during a disk replay arrives once (yield ${appendAt})`, async () => {
      feedMany(30);
      await rec.disconnect();
      const e = 1;
      const archive = [
        JSON.stringify({
          r: 1,
          e,
          t: '__archive__',
          u: 'u',
          d: { path: PATH_A, topics: [] },
          a: 1
        }),
        JSON.stringify({ r: 2, e, t: 'TimingData', u: 'u', d: { z: 1 }, a: 1 })
      ];
      const timers = fakeTimers();
      /** @type {any[]} */
      const batches = [];
      let yields = 0;
      const att = createAttachments({
        recorder: rec,
        send: (b) => batches.push(b),
        maxLines: 5,
        ...timers,
        yieldTurn: async () => {
          yields += 1;
          if (yields === appendAt)
            expect(await rec.appendArchive(KEY_A, archive)).toMatchObject({
              ok: true,
              appended: true
            });
          await tick();
        }
      });
      await att.attach({ attachId: 'd1', sessionKey: KEY_A });
      await waitFor(() => batches.some((b) => b.replayDone));
      timers.run();
      const got = batches.flatMap((b) => b.lines);
      const log = await collect(rec.load(KEY_A));
      expect(log.length).toBe(34);
      expect(got).toEqual(log);
      expect(batches.map((b) => b.seq)).toEqual(batches.map((_, i) => i));
    });
  }

  test('a large live run (archive) yields between batches, in seq order', async () => {
    feedMany(3);
    await rec.disconnect();
    const timers = fakeTimers();
    /** @type {any[]} */
    const batches = [];
    const att = createAttachments({
      recorder: rec,
      send: (b) => batches.push(b),
      maxLines: 5,
      ...timers,
      yieldTurn: tick
    });
    await att.attach({ attachId: 'd1', sessionKey: KEY_A });
    await waitFor(() => batches.some((b) => b.replayDone));
    const archive = Array.from({ length: 12 }, (_, i) =>
      JSON.stringify({ r: i, e: 1, t: 'TimingData', u: 'u', d: { i }, a: 1 })
    );
    await rec.appendArchive(KEY_A, archive);
    const before = batches.length;
    timers.run();
    expect(batches.length - before).toBe(1); // the rest after yields
    await waitFor(() => batches.length - before === 3);
    expect(batches.slice(before).map((b) => b.lines.length)).toEqual([5, 5, 2]);
    expect(batches.slice(before).flatMap((b) => b.lines)).toEqual(archive);
    expect(batches.map((b) => b.seq)).toEqual(batches.map((_, i) => i));
  });

  test('errors: unknown session, duplicate id, nothing recorded', async () => {
    const att = createAttachments({
      recorder: rec,
      send: () => {},
      yieldTurn: tick
    });
    expect(await att.attach({ attachId: 'x', sessionKey: 'Nope' })).toEqual({
      ok: false,
      error: 'not-found'
    });
    await att.attach({ attachId: 'y' });
    expect(await att.attach({ attachId: 'y' })).toEqual({
      ok: false,
      error: 'duplicate-attach-id'
    });
    const empty = createRecorder({ rootDir: join(dir, 'empty'), metaMs: 0 });
    await empty.start();
    const att2 = createAttachments({
      recorder: empty,
      send: () => {},
      yieldTurn: tick
    });
    expect(await att2.attach({ attachId: 'z' })).toEqual({
      ok: false,
      error: 'no-recording'
    });
  });
});

describe('resource caps (R1 #7)', () => {
  test('defaults: 4 attachments; the queue cap holds a whole 8 h archive run', () => {
    expect(MAX_ATTACHMENTS).toBe(4);
    // testing day 3 archive: 117,601 lines, 49.6 MB of NDJSON
    expect(MAX_QUEUE_LINES).toBeGreaterThan(4 * 117_601);
    expect(MAX_QUEUE_CHARS).toBeGreaterThan(4 * 49_598_148);
  });

  test('a fifth attach evicts the oldest, which gets a seq gap and nothing more', async () => {
    const timers = fakeTimers();
    /** @type {any[]} */
    const batches = [];
    const logs = [];
    const att = createAttachments({
      recorder: rec,
      send: (b) => batches.push(b),
      ...timers,
      yieldTurn: tick,
      log: (m) => logs.push(m)
    });
    for (const id of ['a1', 'a2', 'a3', 'a4'])
      await att.attach({ attachId: id });
    await waitFor(() => batches.filter((b) => b.replayDone).length === 4);
    expect(att.ids()).toEqual(['a1', 'a2', 'a3', 'a4']);
    expect((await att.attach({ attachId: 'a5' })).ok).toBe(true);
    expect(att.ids()).toEqual(['a2', 'a3', 'a4', 'a5']);
    const a1 = batches.filter((b) => b.attachId === 'a1');
    // seq 0 = the replay, then the drop signal skips seq 1
    expect(a1.map((b) => b.seq)).toEqual([0, 2]);
    expect(a1.at(-1)).toMatchObject({ replay: false, lines: [] });
    expect(logs.some((m) => m.includes('a1 (too-many-attachments)'))).toBe(
      true
    );
    await waitFor(() =>
      batches.some((b) => b.attachId === 'a5' && b.replayDone)
    );
    feedMany(2);
    timers.run();
    expect(batches.filter((b) => b.attachId === 'a1').length).toBe(2);
    expect(
      batches.filter((b) => b.attachId === 'a5').flatMap((b) => b.lines).length
    ).toBe(4);
  });

  test('a queue at the cap is kept; over it during a replay the attachment is dropped (seq gap)', async () => {
    feedMany(20);
    const timers = fakeTimers();
    /** @type {any[]} */
    const batches = [];
    let release = () => {};
    const held = new Promise((r) => (release = r));
    let yields = 0;
    const att = createAttachments({
      recorder: rec,
      send: (b) => batches.push(b),
      maxLines: 5,
      maxQueueLines: 10,
      ...timers,
      yieldTurn: async () => {
        yields += 1;
        // hold the replay of a1 after its first batch (a stalled replay)
        if (yields === 2) await held;
        await tick();
      }
    });
    await att.attach({ attachId: 'a1' });
    await waitFor(() => batches.length === 1);
    feedMany(10, 'live'); // exactly at the cap: kept
    expect(att.ids()).toEqual(['a1']);
    feedMany(1, 'more'); // 11 queued > 10
    expect(att.ids()).toEqual([]);
    const a1 = batches.filter((b) => b.attachId === 'a1');
    expect(a1.map((b) => b.seq)).toEqual([0, 2]);
    expect(a1.at(-1).lines).toEqual([]);
    release();
    await tick();
    await tick();
    timers.run();
    // the held replay ends quietly: no replayDone, no more batches
    expect(batches.filter((b) => b.attachId === 'a1').length).toBe(2);

    // a fresh attachment under the cap gets every line
    const reply = await att.attach({ attachId: 'b1' });
    expect(reply.ok).toBe(true);
  });
});
