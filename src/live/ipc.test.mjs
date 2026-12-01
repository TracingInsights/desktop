import { describe, test, expect } from 'bun:test';
import { LIVE_IPC } from './contract.mjs';
import { createLiveIpc, toRecordingMeta } from './ipc.mjs';

const TOKEN = 'eyJhbGciOiJSUzI1NiJ9.eyJleHAiOjk5OTk5OTk5OTl9.c2lnbmF0dXJl';

class FakeWebContents {
  constructor(id) {
    this.id = id;
    this.handlers = new Map();
    this.sent = [];
    this.destroyed = false;
  }
  on(event, fn) {
    const list = this.handlers.get(event) ?? [];
    list.push(fn);
    this.handlers.set(event, list);
  }
  emit(event, ...args) {
    for (const fn of this.handlers.get(event) ?? []) fn(...args);
  }
  send(channel, payload) {
    this.sent.push([channel, payload]);
  }
  isDestroyed() {
    return this.destroyed;
  }
}

function fakeService(overrides = {}) {
  const calls = [];
  let nextAttach = 1;
  const batchSinks = new Map();
  let statusListener = null;
  const service = {
    calls,
    batchSinks,
    pushStatus: (status) => statusListener?.(status),
    status: () => ({
      protocol: 1,
      enabled: false,
      account: { state: 'signed-out' },
      session: { state: 'idle' },
      killSwitch: false
    }),
    setEnabled: async (on) => (calls.push(['setEnabled', on]), { ok: true }),
    signIn: async () => (calls.push(['signIn']), { ok: true }),
    signOut: async () => (calls.push(['signOut']), { ok: true }),
    pasteToken: async (value) => (
      calls.push(['pasteToken', value]),
      { ok: true }
    ),
    attach: async (input, onBatch) => {
      const attachId = `a${nextAttach++}`;
      calls.push(['attach', input]);
      batchSinks.set(attachId, onBatch);
      return {
        ok: true,
        attachId,
        sessionKey: input.sessionKey ?? '2026_Abu_Dhabi_Race',
        meta: {
          sessionKey: '2026_Abu_Dhabi_Race',
          name: 'Abu Dhabi Grand Prix · Race',
          startedAt: 1,
          bytes: 10,
          messages: 2,
          epochs: 1,
          authenticated: true,
          path: '/home/someone/.config/TracingInsights/live/x'
        }
      };
    },
    detach: async (id) => (calls.push(['detach', id]), { ok: true }),
    recordings: async () => ({
      ok: true,
      recordings: [
        {
          sessionKey: 'k1',
          name: 'n',
          startedAt: 5,
          endedAt: 9,
          bytes: 1,
          messages: 1,
          epochs: 0,
          authenticated: false,
          dir: '/secret/path'
        },
        { sessionKey: '../etc', name: 'bad' }
      ]
    }),
    deleteRecording: async (key) => (calls.push(['delete', key]), { ok: true }),
    fetchArchive: async (key) => (
      calls.push(['fetchArchive', key]),
      { ok: true, lines: 1200 }
    ),
    radioClip: async (key, clipPath) => (
      calls.push(['radioClip', key, clipPath]),
      {
        ok: true,
        mime: 'audio/mpeg',
        bytes: new Uint8Array([1, 2, 3]).buffer,
        url: 'https://livetiming.formula1.com/static/secret',
        token: TOKEN
      }
    ),
    onStatus: (fn) => {
      statusListener = fn;
      return () => (statusListener = null);
    },
    ...overrides
  };
  return service;
}

function setup(serviceOverrides) {
  const handlers = new Map();
  const main = new FakeWebContents('main');
  const other = new FakeWebContents('other');
  const service = fakeService(serviceOverrides);
  const ipc = createLiveIpc({
    ipcMain: { handle: (channel, fn) => handlers.set(channel, fn) },
    isTrustedSender: (event) => event.sender === main,
    service,
    getStatusTarget: () => main,
    log: { warn() {} }
  });
  ipc.register();
  const call = (channel, sender, ...args) =>
    handlers.get(channel)(
      { sender, senderFrame: { url: 'https://tracinginsights.com/' } },
      ...args
    );
  return { handlers, main, other, service, ipc, call };
}

describe('liveTiming IPC', () => {
  test('registers every request channel', () => {
    const { handlers } = setup();
    for (const [key, channel] of Object.entries(LIVE_IPC)) {
      if (!key.startsWith('EVENT_')) expect(handlers.has(channel)).toBe(true);
    }
  });

  test('an untrusted sender gets an envelope and never reaches the service', async () => {
    const { handlers, other, service, call } = setup();
    for (const [key, channel] of Object.entries(LIVE_IPC)) {
      if (key.startsWith('EVENT_')) continue;
      expect(await call(channel, other, 'x')).toEqual({
        ok: false,
        error: 'untrusted'
      });
    }
    expect(service.calls).toEqual([]);
    expect(handlers.size).toBeGreaterThan(0);
  });

  test('status resolves the LiveStatus; the rest resolve envelopes', async () => {
    const { main, call } = setup();
    expect((await call(LIVE_IPC.STATUS, main)).protocol).toBe(1);
    expect(await call(LIVE_IPC.SET_ENABLED, main, true)).toEqual({ ok: true });
    expect(await call(LIVE_IPC.SET_ENABLED, main, 'yes')).toEqual({
      ok: false,
      error: 'invalid-input'
    });
    expect(await call(LIVE_IPC.SIGN_IN, main)).toEqual({ ok: true });
    expect(await call(LIVE_IPC.SIGN_OUT, main)).toEqual({ ok: true });
  });

  test('a service error becomes a short code, a throw becomes internal', async () => {
    const { main, call } = setup({
      signIn: async () => ({ ok: false, error: 'window-closed' }),
      signOut: async () => ({
        ok: false,
        error: 'Failed at /home/me/x: EACCES'
      }),
      recordings: async () => {
        throw new Error('boom /home/me');
      }
    });
    expect(await call(LIVE_IPC.SIGN_IN, main)).toEqual({
      ok: false,
      error: 'window-closed'
    });
    expect(await call(LIVE_IPC.SIGN_OUT, main)).toEqual({
      ok: false,
      error: 'failed'
    });
    expect(await call(LIVE_IPC.RECORDINGS, main)).toEqual({
      ok: false,
      error: 'internal'
    });
  });

  test('pasteToken is write-only: nothing of the value comes back', async () => {
    const { main, service, call } = setup();
    const result = await call(LIVE_IPC.PASTE_TOKEN, main, `  ${TOKEN}\n`);
    expect(result).toEqual({ ok: true });
    expect(JSON.stringify(result)).not.toContain('eyJ');
    expect(service.calls).toContainEqual(['pasteToken', TOKEN]);
    expect(await call(LIVE_IPC.PASTE_TOKEN, main, 42)).toEqual({
      ok: false,
      error: 'invalid-token'
    });
    expect(await call(LIVE_IPC.PASTE_TOKEN, main, 'x'.repeat(20_000))).toEqual({
      ok: false,
      error: 'invalid-token'
    });
  });

  test('attach returns attachId + meta without paths and forwards batches to that page only', async () => {
    const { main, service, call } = setup();
    const result = await call(LIVE_IPC.ATTACH, main, {});
    expect(result).toEqual({
      ok: true,
      attachId: 'a1',
      sessionKey: '2026_Abu_Dhabi_Race',
      meta: {
        sessionKey: '2026_Abu_Dhabi_Race',
        name: 'Abu Dhabi Grand Prix · Race',
        startedAt: 1,
        bytes: 10,
        messages: 2,
        epochs: 1,
        authenticated: true
      }
    });
    service.batchSinks.get('a1')({
      attachId: 'a1',
      seq: 0,
      replay: true,
      replayDone: true,
      lines: ['{"t":"SessionInfo"}', 7],
      extra: 'dropped'
    });
    expect(main.sent).toEqual([
      [
        LIVE_IPC.EVENT_BATCH,
        {
          attachId: 'a1',
          seq: 0,
          replay: true,
          replayDone: true,
          lines: ['{"t":"SessionInfo"}']
        }
      ]
    ]);
  });

  test('attach passes the engine generation through (F3), only as a whole number', async () => {
    for (const [value, expected] of [
      [3, 3],
      [0, 0],
      [-1, undefined],
      [1.5, undefined],
      ['2', undefined],
      [undefined, undefined]
    ]) {
      const { main, call } = setup({
        attach: async () => ({
          ok: true,
          attachId: 'g',
          sessionKey: 'k',
          meta: null,
          engineGeneration: value
        })
      });
      const result = await call(LIVE_IPC.ATTACH, main, {});
      expect(result.ok).toBe(true);
      expect(result.engineGeneration).toBe(expected);
      expect('engineGeneration' in result).toBe(expected !== undefined);
    }
  });

  test('attach / deleteRecording / fetchArchive refuse a session key that is not a plain name', async () => {
    const { main, service, call } = setup();
    for (const bad of ['../x', 'a/b', '', 'x'.repeat(161), 5]) {
      expect(
        (await call(LIVE_IPC.ATTACH, main, { sessionKey: bad })).error
      ).toBe('invalid-session-key');
      expect((await call(LIVE_IPC.DELETE_RECORDING, main, bad)).error).toBe(
        'invalid-session-key'
      );
      expect((await call(LIVE_IPC.FETCH_ARCHIVE, main, bad)).error).toBe(
        'invalid-session-key'
      );
    }
    expect(service.calls).toEqual([]);
    expect(
      await call(LIVE_IPC.FETCH_ARCHIVE, main, '2026_Abu_Dhabi_Race')
    ).toEqual({ ok: true, lines: 1200 });
  });

  test('radioClip (LT-20): checks key and clip path, returns only mime + bytes', async () => {
    const { main, service, call } = setup();
    const key = '2026_2026-12-06_Abu_Dhabi_Grand_Prix_2026-12-04_Practice_1';
    for (const bad of [
      '../TeamRadio/x.mp3',
      'TeamRadio/../x.mp3',
      'TeamRadio/a/b.mp3',
      'TeamRadio/x.wav',
      'TeamRadio/x.mp3?a=1',
      'https://evil.example/TeamRadio/x.mp3',
      '/TeamRadio/x.mp3',
      '',
      5
    ]) {
      expect(await call(LIVE_IPC.RADIO_CLIP, main, key, bad)).toEqual({
        ok: false,
        error: 'invalid-path'
      });
    }
    expect(
      (await call(LIVE_IPC.RADIO_CLIP, main, '../x', 'TeamRadio/VER_1_x.mp3'))
        .error
    ).toBe('invalid-session-key');
    expect(service.calls).toEqual([]);

    const result = await call(
      LIVE_IPC.RADIO_CLIP,
      main,
      key,
      'TeamRadio/VER_1_20261204_093512.mp3'
    );
    expect(Object.keys(result).sort()).toEqual(['bytes', 'mime', 'ok']);
    expect(result.mime).toBe('audio/mpeg');
    expect(result.bytes).toBeInstanceOf(ArrayBuffer);
    expect([...new Uint8Array(result.bytes)]).toEqual([1, 2, 3]);
    expect(JSON.stringify(result)).not.toContain(TOKEN);
    expect(service.calls).toEqual([
      ['radioClip', key, 'TeamRadio/VER_1_20261204_093512.mp3']
    ]);
  });

  test('radioClip: service errors become short codes; an odd MIME type is refused', async () => {
    const key = '2026_Abu_Dhabi_Race';
    const clip = 'TeamRadio/VER_1_x.mp3';
    let s = setup({
      radioClip: async () => ({ ok: false, error: 'signed-out' })
    });
    expect(await s.call(LIVE_IPC.RADIO_CLIP, s.main, key, clip)).toEqual({
      ok: false,
      error: 'signed-out'
    });
    s = setup({
      radioClip: async () => ({
        ok: false,
        error: 'Bearer ' + TOKEN + ' at /home/x'
      })
    });
    expect(await s.call(LIVE_IPC.RADIO_CLIP, s.main, key, clip)).toEqual({
      ok: false,
      error: 'failed'
    });
    s = setup({
      radioClip: async () => ({
        ok: true,
        mime: 'text/html',
        bytes: new ArrayBuffer(2)
      })
    });
    expect(await s.call(LIVE_IPC.RADIO_CLIP, s.main, key, clip)).toEqual({
      ok: false,
      error: 'failed'
    });
    s = setup({
      radioClip: async () => ({ ok: true, mime: 'audio/mpeg', bytes: 'abc' })
    });
    expect(await s.call(LIVE_IPC.RADIO_CLIP, s.main, key, clip)).toEqual({
      ok: false,
      error: 'failed'
    });
  });

  test('navigation, a crashed renderer and destruction detach that page', async () => {
    for (const event of ['did-navigate', 'render-process-gone', 'destroyed']) {
      const { main, service, ipc, call } = setup();
      await call(LIVE_IPC.ATTACH, main, {});
      await call(LIVE_IPC.ATTACH, main, { sessionKey: 'older_session' });
      expect(ipc.attachmentsOf(main)).toEqual(['a1', 'a2']);
      main.emit(event);
      await Promise.resolve();
      await Promise.resolve();
      expect(ipc.attachmentsOf(main)).toEqual([]);
      expect(service.calls.filter((c) => c[0] === 'detach')).toEqual([
        ['detach', 'a1'],
        ['detach', 'a2']
      ]);
    }
  });

  test('a navigation while the engine replies detaches the late attachment', async () => {
    let release;
    const gate = new Promise((resolve) => (release = resolve));
    const { main, service, ipc, call } = setup({
      attach: async () => {
        await gate;
        return { ok: true, attachId: 'late', sessionKey: 'k', meta: null };
      }
    });
    const pending = call(LIVE_IPC.ATTACH, main, {});
    await Promise.resolve();
    main.emit('did-navigate');
    release();
    expect(await pending).toEqual({ ok: false, error: 'navigated' });
    expect(service.calls).toContainEqual(['detach', 'late']);
    expect(ipc.attachmentsOf(main)).toEqual([]);
  });

  test('detach only for an attachment the page holds', async () => {
    const { main, service, call } = setup();
    await call(LIVE_IPC.ATTACH, main, {});
    expect(await call(LIVE_IPC.DETACH, main, 'someone-else')).toEqual({
      ok: false,
      error: 'unknown-attachment'
    });
    expect(await call(LIVE_IPC.DETACH, main, 'a1')).toEqual({ ok: true });
    expect(service.calls).toContainEqual(['detach', 'a1']);
  });

  test('recordings are copied field by field (no paths, bad keys dropped)', async () => {
    const { main, call } = setup();
    expect(await call(LIVE_IPC.RECORDINGS, main)).toEqual({
      ok: true,
      recordings: [
        {
          sessionKey: 'k1',
          name: 'n',
          startedAt: 5,
          endedAt: 9,
          bytes: 1,
          messages: 1,
          epochs: 0,
          authenticated: false
        }
      ]
    });
    expect(toRecordingMeta(null)).toBe(null);
  });

  test('status changes go to the status target', () => {
    const { main, service } = setup();
    service.pushStatus({ protocol: 1, enabled: true });
    expect(main.sent).toEqual([
      [LIVE_IPC.EVENT_STATUS, { protocol: 1, enabled: true }]
    ]);
  });
});

// --- RPE (feature 4): replay any past session -------------------------------
describe('liveTiming IPC — replay (RPE)', () => {
  const PATH = '2026/2026-10-11_Singapore_Grand_Prix/2026-10-10_Sprint/';
  const KEY = '2026_2026-10-11_Singapore_Grand_Prix_2026-10-10_Sprint';
  const listing = {
    ok: true,
    year: 2026,
    meetings: [
      {
        name: 'Singapore Grand Prix',
        location: 'Marina Bay',
        token: TOKEN,
        sessions: [
          {
            name: 'Sprint',
            type: 'Race',
            path: PATH,
            sessionKey: KEY,
            dir: '/x'
          },
          { name: 'Bad', type: 'Race', path: '../x/', sessionKey: 'x' }
        ]
      }
    ]
  };

  test('listArchive checks the year and copies the listing field by field', async () => {
    const { main, service, call } = setup({
      listArchive: async (year) => (
        service.calls.push(['listArchive', year]),
        listing
      )
    });
    expect(await call(LIVE_IPC.LIST_ARCHIVE, main, '2026')).toEqual({
      ok: false,
      error: 'invalid-year'
    });
    expect(await call(LIVE_IPC.LIST_ARCHIVE, main, 2017)).toEqual({
      ok: false,
      error: 'invalid-year'
    });
    const result = await call(LIVE_IPC.LIST_ARCHIVE, main, 2026);
    expect(result).toEqual({
      ok: true,
      year: 2026,
      meetings: [
        {
          name: 'Singapore Grand Prix',
          location: 'Marina Bay',
          sessions: [
            { name: 'Sprint', type: 'Race', path: PATH, sessionKey: KEY }
          ]
        }
      ]
    });
    expect(service.calls).toEqual([['listArchive', 2026]]);
  });

  test('listArchive passes { refresh: true } on and nothing else (V4 m-C)', async () => {
    const { main, service, call } = setup({
      listArchive: async (...args) => (
        service.calls.push(['listArchive', ...args]),
        listing
      )
    });
    await call(LIVE_IPC.LIST_ARCHIVE, main, 2026, { refresh: true });
    await call(LIVE_IPC.LIST_ARCHIVE, main, 2026, {
      refresh: 'yes',
      path: '/'
    });
    await call(LIVE_IPC.LIST_ARCHIVE, main, 2026, null);
    await call(LIVE_IPC.LIST_ARCHIVE, main, 2026);
    expect(service.calls).toEqual([
      ['listArchive', 2026, { refresh: true }],
      ['listArchive', 2026],
      ['listArchive', 2026],
      ['listArchive', 2026]
    ]);
  });

  test('loadReplay takes a key or a session path; answers counts only', async () => {
    const { main, service, call } = setup({
      loadReplay: async (ref) => (
        service.calls.push(['loadReplay', ref]),
        {
          ok: true,
          sessionKey: KEY,
          lines: 10,
          bytes: 20,
          path: '/secret',
          token: TOKEN
        }
      )
    });
    for (const bad of ['../etc/', 'https://evil.example/', 42, null, 'a b'])
      expect(await call(LIVE_IPC.LOAD_REPLAY, main, bad)).toEqual({
        ok: false,
        error: 'invalid-session'
      });
    expect(await call(LIVE_IPC.LOAD_REPLAY, main, PATH)).toEqual({
      ok: true,
      sessionKey: KEY,
      lines: 10,
      bytes: 20
    });
    expect(await call(LIVE_IPC.LOAD_REPLAY, main, KEY)).toMatchObject({
      ok: true
    });
    expect(service.calls).toEqual([
      ['loadReplay', PATH],
      ['loadReplay', KEY]
    ]);
  });

  test('attach passes replay: true through (and only a boolean true)', async () => {
    const { main, service, call } = setup();
    await call(LIVE_IPC.ATTACH, main, { sessionKey: KEY, replay: true });
    await call(LIVE_IPC.ATTACH, main, { sessionKey: KEY, replay: 'yes' });
    expect(service.calls.filter((c) => c[0] === 'attach')).toEqual([
      ['attach', { sessionKey: KEY, replay: true }],
      ['attach', { sessionKey: KEY }]
    ]);
  });
});

// NTF (feature 13): session-start notification settings over IPC.
describe('liveTiming IPC — notify settings', () => {
  const SETTINGS = {
    enabled: true,
    race: true,
    sprint: false,
    qualifying: true,
    sprintQualifying: false,
    practice: false
  };

  test('get answers the settings rebuilt field by field', async () => {
    const { main, call } = setup({
      getNotifySettings: async () => ({
        ok: true,
        settings: { ...SETTINGS, extra: 'x' },
        appNotifications: false,
        token: TOKEN
      })
    });
    expect(await call(LIVE_IPC.GET_NOTIFY_SETTINGS, main)).toEqual({
      ok: true,
      settings: SETTINGS,
      appNotifications: false
    });
  });

  test('set forwards only known boolean fields; nothing usable → invalid-settings', async () => {
    const { main, service, call } = setup({
      setNotifySettings: async (patch) => (
        service.calls.push(['setNotifySettings', patch]),
        { ok: true, settings: { ...SETTINGS, ...patch } }
      )
    });
    for (const bad of [null, 42, 'on', [], { enabled: 'yes' }, { other: true }])
      expect(await call(LIVE_IPC.SET_NOTIFY_SETTINGS, main, bad)).toEqual({
        ok: false,
        error: 'invalid-settings'
      });
    expect(
      await call(LIVE_IPC.SET_NOTIFY_SETTINGS, main, {
        sprint: true,
        other: 1,
        practice: 'x'
      })
    ).toEqual({ ok: true, settings: { ...SETTINGS, sprint: true } });
    expect(service.calls).toEqual([['setNotifySettings', { sprint: true }]]);
  });

  test('a service without the methods answers failed, never throws', async () => {
    const { main, call } = setup();
    expect(await call(LIVE_IPC.GET_NOTIFY_SETTINGS, main)).toEqual({
      ok: false,
      error: 'failed'
    });
  });
});
