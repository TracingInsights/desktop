import { describe, expect, test } from 'bun:test';
import {
  MAX_POPOUTS,
  POPOUT_CHANNEL,
  POPOUT_STATE_FILE,
  cleanSetupName,
  createPopoutManager,
  isCloseShortcut,
  parsePopoutState,
  popoutBounds,
  popoutIdFromUrl,
  popoutNavigation,
  registerPopoutIpc,
  setupsMenuItem
} from './popout.mjs';
import { createLiveIpc } from './ipc.mjs';
import { LIVE_IPC } from './contract.mjs';

const ORIGINS = [
  'https://tracinginsights.com',
  'https://app.tracinginsights.com'
];
const PRIMARY = { x: 0, y: 0, width: 1920, height: 1040 };

describe('popoutIdFromUrl', () => {
  test('accepts exactly /live/panel/<known id> on an app origin', () => {
    expect(
      popoutIdFromUrl(
        'https://tracinginsights.com/live/panel/track-map',
        ORIGINS
      )
    ).toBe('track-map');
    expect(
      popoutIdFromUrl(
        'https://app.tracinginsights.com/live/panel/tower/?x=1#a',
        ORIGINS
      )
    ).toBe('tower');
  });

  test('rejects other origins, unknown ids and deeper paths', () => {
    for (const url of [
      'https://evil.example/live/panel/track-map',
      'https://tracinginsights.com/live/panel/nope',
      'https://tracinginsights.com/live/panel/track-map/extra',
      'https://tracinginsights.com/live/panel/',
      'https://tracinginsights.com/live/panel/..%2Fchat',
      'https://tracinginsights.com/',
      'not a url'
    ]) {
      expect(popoutIdFromUrl(url, ORIGINS)).toBeNull();
    }
  });
});

describe('popoutNavigation', () => {
  test('stays on its own panel, sends other app paths to main, the rest outside', () => {
    const base = 'https://tracinginsights.com';
    expect(
      popoutNavigation(`${base}/live/panel/circle`, 'circle', ORIGINS)
    ).toEqual({
      kind: 'stay'
    });
    expect(popoutNavigation(`${base}/stats?a=1`, 'circle', ORIGINS)).toEqual({
      kind: 'main',
      path: '/stats?a=1'
    });
    expect(
      popoutNavigation(`${base}/live/panel/tower`, 'circle', ORIGINS)
    ).toEqual({ kind: 'main', path: '/live/panel/tower' });
    expect(
      popoutNavigation('https://example.com/x', 'circle', ORIGINS)
    ).toEqual({
      kind: 'outside',
      url: 'https://example.com/x'
    });
  });

  test('a protocol-relative app path never reaches the main window', () => {
    // new URL('//evil.example/x', appUrl) is https://evil.example/x
    expect(
      popoutNavigation(
        'https://tracinginsights.com//evil.example/x',
        'circle',
        ORIGINS
      )
    ).toEqual({
      kind: 'outside',
      url: 'https://tracinginsights.com//evil.example/x'
    });
  });
});

describe('parsePopoutState', () => {
  test('drops unknown ids, bad rects, duplicates; caps the open list', () => {
    const state = parsePopoutState({
      v: 1,
      panels: {
        tower: {
          bounds: { x: 1.4, y: 2, width: 300, height: 700 },
          alwaysOnTop: true
        },
        'track-map': { bounds: { x: 'a' } },
        evil: { bounds: { x: 0, y: 0, width: 1, height: 1 } }
      },
      open: ['tower', 'tower', 'evil', 'circle', 'replay', 'leaderboards']
    });
    expect(state.panels).toEqual({
      tower: {
        bounds: { x: 1, y: 2, width: 300, height: 700 },
        alwaysOnTop: true
      }
    });
    // 'replay' is no pop-out id (V3 m15)
    expect(state.open).toEqual(['tower', 'circle', 'leaderboards']);
  });

  test('anything else is empty', () => {
    for (const raw of [null, 3, { v: 2, open: ['tower'] }, []]) {
      expect(parsePopoutState(raw)).toEqual({
        v: 1,
        panels: {},
        open: [],
        setups: []
      });
    }
  });
});

describe('popoutBounds', () => {
  test('keeps remembered bounds that lie on a display, clamped to it', () => {
    const second = { x: 1920, y: 0, width: 1280, height: 1000 };
    expect(
      popoutBounds({
        id: 'tower',
        saved: { x: 3000, y: 900, width: 400, height: 2000 },
        workAreas: [PRIMARY, second],
        primary: PRIMARY
      })
    ).toEqual({ x: 2800, y: 0, width: 400, height: 1000 });
  });

  test('a remembered window on an unplugged display opens centred, default size', () => {
    expect(
      popoutBounds({
        id: 'track-map',
        saved: { x: 5000, y: 0, width: 400, height: 400 },
        workAreas: [PRIMARY],
        primary: PRIMARY
      })
    ).toEqual({ x: 680, y: 240, width: 560, height: 560 });
  });
});

function fakeEnv(
  initial,
  { deferTimers = false, platform = 'linux', displays = [PRIMARY] } = {}
) {
  const files = new Map();
  if (initial) files.set(`/u/${POPOUT_STATE_FILE}`, JSON.stringify(initial));
  const created = [];
  class FakeWindow {
    constructor(options) {
      this.options = options;
      this.handlers = new Map();
      this.destroyed = false;
      this.onTop = options.alwaysOnTop;
      this.loaded = [];
      this.bounds = {
        x: options.x,
        y: options.y,
        width: options.width,
        height: options.height
      };
      this.focused = 0;
      this.reloads = 0;
      this.webContents = {
        handlers: new Map(),
        // every listener runs, like Electron's (zoom keys + close key)
        on: (event, fn) => {
          const prev = this.webContents.handlers.get(event);
          this.webContents.handlers.set(
            event,
            prev
              ? (...args) => {
                  prev(...args);
                  fn(...args);
                }
              : fn
          );
        },
        getZoomLevel: () => 0,
        setZoomLevel: () => {},
        reload: () => this.reloads++,
        setWindowOpenHandler: (fn) => (this.webContents.openHandler = fn),
        isDestroyed: () => this.destroyed
      };
      created.push(this);
    }
    on(event, fn) {
      this.handlers.set(event, fn);
    }
    once(event, fn) {
      this.handlers.set(event, fn);
    }
    loadURL(url) {
      this.loaded.push(url);
      return Promise.resolve();
    }
    isDestroyed() {
      return this.destroyed;
    }
    getBounds() {
      return this.bounds;
    }
    setBounds(bounds) {
      this.bounds = bounds;
    }
    setAlwaysOnTop(on) {
      this.onTop = on;
    }
    setVisibleOnAllWorkspaces(on, options) {
      this.workspaces = { on, options };
    }
    show() {}
    restore() {}
    focus() {
      this.focused++;
    }
    isMinimized() {
      return false;
    }
    close() {
      this.handlers.get('close')?.();
      this.destroyed = true;
      this.handlers.get('closed')?.();
    }
  }
  const opened = { main: [], outside: [] };
  const manager = createPopoutManager({
    BrowserWindow: FakeWindow,
    screen: {
      getPrimaryDisplay: () => ({ workArea: PRIMARY }),
      getAllDisplays: () => displays.map((workArea) => ({ workArea }))
    },
    appUrl: 'https://tracinginsights.com',
    appOrigin: ORIGINS,
    preloadPath: '/app/preload.cjs',
    userDataDir: '/u',
    fs: {
      readFileSync: (path) => {
        if (!files.has(path)) throw new Error('ENOENT');
        return files.get(path);
      },
      writeFileSync: (path, data) => files.set(path, data),
      renameSync: (from, to) => {
        files.set(to, files.get(from));
        files.delete(from);
      }
    },
    join: (...parts) => parts.join('/'),
    openMain: (path) => opened.main.push(path),
    openOutside: (url) => opened.outside.push(url),
    platform,
    setTimeout: deferTimers ? () => 0 : (fn) => (fn(), 0),
    clearTimeout: () => {},
    log: { warn: () => {} }
  });
  const saved = () =>
    JSON.parse(files.get(`/u/${POPOUT_STATE_FILE}`) ?? 'null');
  return { manager, created, opened, saved };
}

describe('createPopoutManager', () => {
  test('never pops out the replay panel (V3 m15: registry popout: false)', () => {
    const { manager, created } = fakeEnv();
    expect(manager.open('replay')).toEqual({
      ok: false,
      error: 'invalid-panel'
    });
    expect(created).toHaveLength(0);
  });

  test('macOS keep-on-top keeps the dock (V3 m26: skipTransformProcessType)', () => {
    const { manager, created } = fakeEnv(undefined, { platform: 'darwin' });
    manager.open('tower');
    manager.open('tower', { alwaysOnTop: true });
    expect(created[0].workspaces).toEqual({
      on: true,
      options: { visibleOnFullScreen: true, skipTransformProcessType: true }
    });
  });

  test('opens one sandboxed main-preload window per id on the panel URL', () => {
    const { manager, created, saved } = fakeEnv();
    expect(manager.open('race-control')).toEqual({
      ok: true,
      alwaysOnTop: false
    });
    expect(created).toHaveLength(1);
    const win = created[0];
    expect(win.loaded).toEqual([
      'https://tracinginsights.com/live/panel/race-control'
    ]);
    // Q3 A: every pop-out but the map and the circle keeps its frame
    expect(win.options).toMatchObject({
      frame: true,
      backgroundColor: '#0b0b0f'
    });
    expect(win.options.transparent).toBeUndefined();
    expect(win.options.webPreferences).toEqual({
      preload: '/app/preload.cjs',
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    });
    // again → focus, no second window
    expect(manager.open('race-control').ok).toBe(true);
    expect(created).toHaveLength(1);
    expect(win.focused).toBe(1);
    expect(manager.windows()).toEqual([win]);
    expect(saved().open).toEqual(['race-control']);
  });

  test('never builds a URL from page input', () => {
    const { manager, created } = fakeEnv();
    for (const id of ['../chat', '/live/panel/tower', 'https://x', 7, null]) {
      expect(manager.open(id)).toEqual({ ok: false, error: 'invalid-panel' });
    }
    expect(manager.open('tower', { alwaysOnTop: 'yes' })).toEqual({
      ok: false,
      error: 'invalid-input'
    });
    expect(created).toHaveLength(0);
  });

  test('caps the pop-outs so the main window keeps its attachment', () => {
    const { manager, created } = fakeEnv();
    for (const id of ['tower', 'track-map', 'circle']) {
      expect(manager.open(id).ok).toBe(true);
    }
    expect(MAX_POPOUTS).toBe(3);
    expect(manager.open('championship')).toEqual({
      ok: false,
      error: 'too-many-windows'
    });
    expect(created).toHaveLength(3);
    created[0].close();
    expect(manager.open('championship').ok).toBe(true);
  });

  test('keep-on-top is applied to an open window and remembered', () => {
    const { manager, created, saved } = fakeEnv();
    manager.open('tower');
    expect(manager.open('tower', { alwaysOnTop: true })).toEqual({
      ok: true,
      alwaysOnTop: true
    });
    expect(created[0].onTop).toBe(true);
    expect(saved().panels.tower.alwaysOnTop).toBe(true);
    created[0].close();
    manager.open('tower');
    expect(created[1].options.alwaysOnTop).toBe(true);
  });

  test('a user close leaves the list, a quit keeps it for the next start', () => {
    const env = fakeEnv();
    env.manager.open('tower');
    env.manager.open('circle');
    env.created[0].bounds = { x: 10, y: 20, width: 300, height: 600 };
    env.created[0].close();
    expect(env.saved().open).toEqual(['circle']);
    expect(env.saved().panels.tower.bounds).toEqual({
      x: 10,
      y: 20,
      width: 300,
      height: 600
    });
    env.manager.markQuitting();
    env.created[1].close();
    const state = env.saved();
    expect(state.open).toEqual(['circle']);

    const next = fakeEnv(state);
    next.manager.restore();
    expect(next.created.map((w) => w.loaded[0])).toEqual([
      'https://tracinginsights.com/live/panel/circle?overlay=1'
    ]);
    next.manager.open('tower');
    expect(next.created[1].options).toMatchObject({
      x: 10,
      y: 20,
      width: 300,
      height: 600
    });
  });

  test("opens in the asking page's language (known slugs only) and restores it", () => {
    const env = fakeEnv();
    env.manager.open('tower', { lang: 'de' });
    env.manager.open('circle', { lang: '../x' });
    expect(env.created.map((w) => w.loaded[0])).toEqual([
      'https://tracinginsights.com/live/panel/tower?lang=de',
      'https://tracinginsights.com/live/panel/circle?overlay=1'
    ]);
    env.manager.markQuitting();
    const next = fakeEnv(env.saved());
    next.manager.restore();
    expect(next.created[0].loaded[0]).toBe(
      'https://tracinginsights.com/live/panel/tower?lang=de'
    );
  });

  test('a window closed by a quit has its bounds on disk before the app exits', () => {
    // timers never fire here: like a quit, the process is gone first
    const env = fakeEnv(undefined, { deferTimers: true });
    env.manager.open('tower');
    env.manager.markQuitting();
    env.created[0].bounds = { x: 50, y: 60, width: 320, height: 700 };
    env.created[0].close();
    expect(env.saved()).toMatchObject({
      open: ['tower'],
      panels: { tower: { bounds: { x: 50, y: 60, width: 320, height: 700 } } }
    });
  });

  test('moving or resizing is remembered on every platform (move / resize)', () => {
    const env = fakeEnv();
    env.manager.open('circle');
    const win = env.created[0];
    win.bounds = { x: 5, y: 6, width: 500, height: 500 };
    win.handlers.get('move')();
    expect(env.saved().panels.circle.bounds).toEqual({
      x: 5,
      y: 6,
      width: 500,
      height: 500
    });
    win.bounds = { x: 5, y: 6, width: 600, height: 520 };
    win.handlers.get('resize')();
    expect(env.saved().panels.circle.bounds).toEqual({
      x: 5,
      y: 6,
      width: 600,
      height: 520
    });
  });

  test('navigation stays on the panel; other paths go to main or outside', () => {
    const { manager, created, opened } = fakeEnv();
    manager.open('race-control');
    const contents = created[0].webContents;
    const prevented = [];
    const event = { preventDefault: () => prevented.push(true) };
    contents.handlers.get('will-navigate')(
      event,
      'https://tracinginsights.com/live/panel/race-control'
    );
    expect(prevented).toHaveLength(0);
    contents.handlers.get('will-navigate')(
      event,
      'https://tracinginsights.com/chat'
    );
    contents.handlers.get('will-navigate')(event, 'https://example.com/');
    expect(prevented).toHaveLength(2);
    expect(opened).toEqual({
      main: ['/chat'],
      outside: ['https://example.com/']
    });
    // window.open from the pop-out: another panel opens as a pop-out, never a raw window
    expect(
      contents.openHandler({
        url: 'https://tracinginsights.com/live/panel/tower'
      })
    ).toEqual({ action: 'deny' });
    expect(created.map((w) => w.loaded[0])).toContain(
      'https://tracinginsights.com/live/panel/tower'
    );
  });
});

describe('overlay pop-outs (Q3 A)', () => {
  test('the map and the circle open frameless and transparent on ?overlay=1', () => {
    const env = fakeEnv();
    expect(env.manager.open('track-map', { lang: 'de' })).toEqual({
      ok: true,
      alwaysOnTop: false,
      overlay: true,
      background: true
    });
    env.manager.open('circle');
    const [map, circle] = env.created;
    expect(map.loaded).toEqual([
      'https://tracinginsights.com/live/panel/track-map?overlay=1&lang=de'
    ]);
    expect(circle.loaded).toEqual([
      'https://tracinginsights.com/live/panel/circle?overlay=1'
    ]);
    for (const win of [map, circle]) {
      expect(win.options).toMatchObject({
        frame: false,
        transparent: true,
        hasShadow: false,
        backgroundColor: '#00000000',
        resizable: true
      });
    }
  });

  test('the background switch is remembered per overlay id, without focusing', () => {
    const env = fakeEnv();
    env.manager.open('track-map');
    const map = env.created[0];
    expect(env.manager.open('track-map', { background: false })).toEqual({
      ok: true,
      alwaysOnTop: false,
      overlay: true,
      background: false
    });
    expect(map.focused).toBe(0);
    expect(env.saved().panels['track-map'].background).toBe(false);
    expect(env.manager.open('track-map', { background: 'off' })).toEqual({
      ok: false,
      error: 'invalid-input'
    });
    // the page asking for its own id reads it back
    expect(env.manager.open('track-map')).toMatchObject({ background: false });
    // a framed pop-out has no background switch
    expect(env.manager.open('tower', { background: false })).toEqual({
      ok: true,
      alwaysOnTop: false
    });
    expect(env.saved().panels.tower?.background).toBeUndefined();
    // and it survives a restart
    expect(parsePopoutState(env.saved()).panels['track-map'].background).toBe(
      false
    );
  });

  test('Ctrl / Cmd + W closes a frameless overlay window, not a framed one', () => {
    const env = fakeEnv();
    env.manager.open('circle');
    env.manager.open('tower');
    const [circle, tower] = env.created;
    const prevented = [];
    const event = { preventDefault: () => prevented.push(true) };
    const ctrlW = { type: 'keyDown', key: 'w', code: 'KeyW', control: true };
    tower.webContents.handlers.get('before-input-event')(event, ctrlW);
    expect(tower.destroyed).toBe(false);
    circle.webContents.handlers.get('before-input-event')(event, ctrlW);
    expect(circle.destroyed).toBe(true);
    expect(prevented).toHaveLength(1);
  });

  test('isCloseShortcut: Cmd on macOS, Ctrl elsewhere, plain W only', () => {
    const w = { type: 'keyDown', key: 'w', code: 'KeyW' };
    expect(isCloseShortcut({ ...w, meta: true }, 'darwin')).toBe(true);
    expect(isCloseShortcut({ ...w, control: true }, 'darwin')).toBe(false);
    expect(isCloseShortcut({ ...w, control: true }, 'win32')).toBe(true);
    expect(isCloseShortcut({ ...w, control: true, shift: true }, 'linux')).toBe(
      false
    );
    expect(
      isCloseShortcut({ ...w, control: true, type: 'keyUp' }, 'linux')
    ).toBe(false);
    expect(
      isCloseShortcut({ ...w, key: 'q', code: 'KeyQ', control: true }, 'linux')
    ).toBe(false);
  });
});

describe('window setups (Q13 B)', () => {
  test('cleanSetupName: one line, trimmed, at most 40 characters', () => {
    expect(cleanSetupName('  Race\n\tday  ')).toBe('Race day');
    expect(cleanSetupName('x'.repeat(60))).toBe('x'.repeat(40));
    const lineSeparator = String.fromCharCode(0x2028);
    for (const raw of ['', '   ', `\u0007${lineSeparator}`, 7, null]) {
      expect(cleanSetupName(raw)).toBeNull();
    }
  });

  test('stored setups are cleaned: 3 at most, unique names, known ids', () => {
    const state = parsePopoutState({
      v: 1,
      panels: {},
      open: [],
      setups: [
        {
          name: 'Race',
          windows: [
            {
              id: 'track-map',
              bounds: { x: 1.2, y: 2, width: 500, height: 500 },
              background: false,
              lang: 'de'
            },
            { id: 'tower', background: false, alwaysOnTop: true },
            { id: 'evil' },
            { id: 'track-map' }
          ]
        },
        { name: 'RACE', windows: [{ id: 'circle' }] },
        { name: 'Empty', windows: [{ id: 'replay' }] },
        { name: 'B', windows: [{ id: 'circle' }] },
        { name: 'C', windows: [{ id: 'circle' }] },
        { name: 'D', windows: [{ id: 'circle' }] }
      ]
    });
    expect(state.setups).toEqual([
      {
        name: 'Race',
        windows: [
          {
            id: 'track-map',
            bounds: { x: 1, y: 2, width: 500, height: 500 },
            background: false
          },
          { id: 'tower', alwaysOnTop: true }
        ]
      },
      { name: 'B', windows: [{ id: 'circle' }] },
      { name: 'C', windows: [{ id: 'circle' }] }
    ]);
  });

  test('a setup saves the open windows and opening it brings them back, closing the rest', () => {
    const env = fakeEnv();
    expect(env.manager.saveSetup('Race')).toEqual({
      ok: false,
      error: 'no-windows'
    });
    env.manager.open('tower', { alwaysOnTop: true });
    env.manager.open('track-map');
    env.manager.open('track-map', { background: false });
    env.created[0].bounds = { x: 10, y: 20, width: 400, height: 800 };
    env.created[1].bounds = { x: 500, y: 100, width: 600, height: 600 };
    expect(env.manager.saveSetup('  Race\n day ')).toEqual({
      ok: true,
      name: 'Race day',
      replaced: false
    });
    expect(env.saved().setups).toEqual([
      {
        name: 'Race day',
        windows: [
          {
            id: 'tower',
            bounds: { x: 10, y: 20, width: 400, height: 800 },
            alwaysOnTop: true
          },
          {
            id: 'track-map',
            bounds: { x: 500, y: 100, width: 600, height: 600 },
            alwaysOnTop: false,
            background: false
          }
        ]
      }
    ]);

    // Later: other windows, the map moved and its background back on.
    env.created[0].close();
    env.manager.open('circle');
    env.manager.open('championship');
    env.manager.open('track-map', { background: true });
    const map = env.created[1];
    const [circle, championship] = env.created.slice(2);
    map.bounds = { x: 0, y: 0, width: 300, height: 300 };

    expect(env.manager.openSetup('race DAY')).toEqual({
      ok: true,
      ids: ['tower', 'track-map']
    });
    expect(circle.destroyed).toBe(true);
    expect(championship.destroyed).toBe(true);
    // the map stays: moved, its page reloaded for the background change
    expect(map.destroyed).toBe(false);
    expect(map.bounds).toEqual({ x: 500, y: 100, width: 600, height: 600 });
    expect(map.reloads).toBe(1);
    const tower = env.created.at(-1);
    expect(tower.loaded).toEqual([
      'https://tracinginsights.com/live/panel/tower'
    ]);
    expect(tower.options).toMatchObject({
      x: 10,
      y: 20,
      width: 400,
      height: 800,
      alwaysOnTop: true
    });
    const wins = env.manager.windows();
    expect(wins).toHaveLength(2);
    expect(wins).toContain(map);
    expect(wins).toContain(tower);
    expect(env.saved().open).toEqual(['tower', 'track-map']);
    expect(env.saved().panels['track-map'].background).toBe(false);
    expect(env.manager.openSetup('nope')).toEqual({
      ok: false,
      error: 'unknown-setup'
    });
  });

  test('opening a setup frees the cap at once, though a real close is asynchronous', () => {
    const env = fakeEnv();
    for (const id of ['tower', 'circle', 'leaderboards']) env.manager.open(id);
    expect(env.manager.saveSetup('A').ok).toBe(true);
    for (const win of [...env.created]) win.close();
    for (const id of ['championship', 'race-control', 'weather-radar']) {
      env.manager.open(id);
    }
    const others = env.created.slice(3);
    // Electron closes a window later, not inside close()
    for (const win of others) win.close = () => (win.closeAsked = true);
    expect(env.manager.openSetup('A')).toEqual({
      ok: true,
      ids: ['tower', 'circle', 'leaderboards']
    });
    expect(others.every((win) => win.closeAsked)).toBe(true);
    expect(env.created).toHaveLength(9);
    expect(env.manager.windows()).toEqual(env.created.slice(6));
  });

  test('a setup saved on a display that is gone opens inside the primary one', () => {
    const second = { x: 1920, y: 0, width: 1280, height: 1000 };
    const env = fakeEnv(undefined, { displays: [PRIMARY, second] });
    env.manager.open('tower');
    env.created[0].bounds = { x: 2500, y: 100, width: 400, height: 900 };
    expect(env.manager.saveSetup('Two screens').ok).toBe(true);
    env.manager.markQuitting();
    env.created[0].close();

    const next = fakeEnv(env.saved()); // the second display unplugged
    expect(next.manager.openSetup('two screens').ok).toBe(true);
    expect(next.created[0].options).toMatchObject({
      x: 1520,
      y: 100,
      width: 400,
      height: 900
    });
  });

  test('keeps at most 3 setups; a saved name (any case) replaces that one', () => {
    const env = fakeEnv();
    env.manager.open('tower');
    for (const name of ['A', 'B', 'C']) {
      expect(env.manager.saveSetup(name).ok).toBe(true);
    }
    expect(env.manager.saveSetup('D')).toEqual({
      ok: false,
      error: 'too-many-setups'
    });
    env.manager.open('circle');
    expect(env.manager.saveSetup('b')).toEqual({
      ok: true,
      name: 'b',
      replaced: true
    });
    expect(env.manager.setups()).toEqual([
      { name: 'A', ids: ['tower'] },
      { name: 'b', ids: ['tower', 'circle'] },
      { name: 'C', ids: ['tower'] }
    ]);
    expect(env.manager.suggestSetupName()).toBe('Setup 1');
    expect(env.manager.deleteSetup('a')).toBe(true);
    expect(env.manager.deleteSetup('a')).toBe(false);
    expect(env.manager.saveSetup(' \u0007 ')).toEqual({
      ok: false,
      error: 'invalid-name'
    });
    // on disk for the next start
    const next = fakeEnv(env.saved());
    expect(next.manager.setups().map((s) => s.name)).toEqual(['b', 'C']);
  });

  test('the menu: saving needs an open window, names keep a literal &, 3 at most', () => {
    const calls = [];
    const handlers = {
      onSaveNew: () => calls.push(['new']),
      onReplace: (name) => calls.push(['replace', name]),
      onOpen: (name) => calls.push(['open', name]),
      onDelete: (name) => calls.push(['delete', name])
    };
    const item = setupsMenuItem({
      setups: [{ name: 'Q & A', ids: ['tower', 'track-map'] }],
      openIds: [],
      ...handlers
    });
    expect(item.label).toBe('Pop-out window setups');
    const [save, openSetup, remove] = item.submenu;
    expect(save.label).toBe('Save current windows as');
    expect(save.submenu[0]).toMatchObject({
      label: 'New setup…',
      enabled: false
    });
    expect(save.submenu[2]).toMatchObject({
      label: 'Replace “Q && A”',
      enabled: false
    });
    expect(save.submenu.at(-1)).toMatchObject({
      label: 'Open a pop-out window first',
      enabled: false
    });
    expect(openSetup.label).toBe('Open setup');
    expect(openSetup.submenu[0].label).toBe('Q && A (Timing tower, Track map)');
    openSetup.submenu[0].click();
    remove.submenu[0].click();
    expect(calls).toEqual([
      ['open', 'Q & A'],
      ['delete', 'Q & A']
    ]);

    const full = setupsMenuItem({
      setups: ['A', 'B', 'C'].map((name) => ({ name, ids: ['tower'] })),
      openIds: ['tower'],
      ...handlers
    });
    expect(full.submenu[0].submenu[0].enabled).toBe(false);
    expect(full.submenu[0].submenu[2].enabled).toBe(true);
    expect(full.submenu[0].submenu.at(-1)).toMatchObject({
      label: '3 setups saved: replace or delete one',
      enabled: false
    });

    const empty = setupsMenuItem({
      setups: [],
      openIds: ['tower'],
      ...handlers
    });
    expect(empty.submenu[0].submenu).toHaveLength(1);
    empty.submenu[0].submenu[0].click();
    expect(calls.at(-1)).toEqual(['new']);
    expect(empty.submenu[1].submenu).toEqual([
      { label: 'No saved setups', enabled: false }
    ]);
  });
});

describe('registerPopoutIpc', () => {
  test('untrusted senders never reach the manager', async () => {
    const handlers = new Map();
    const calls = [];
    registerPopoutIpc({
      ipcMain: { handle: (channel, fn) => handlers.set(channel, fn) },
      isTrustedSender: (event) => event.trusted === true,
      manager: {
        open: (id, options) => (calls.push([id, options]), { ok: true })
      }
    });
    const handler = handlers.get(POPOUT_CHANNEL);
    expect(await handler({ trusted: false }, 'tower')).toEqual({
      ok: false,
      error: 'untrusted'
    });
    expect(calls).toEqual([]);
    expect(
      await handler({ trusted: true }, 'tower', { alwaysOnTop: true })
    ).toEqual({
      ok: true
    });
    expect(calls).toEqual([['tower', { alwaysOnTop: true }]]);
  });
});

describe('live IPC status fan-out (main window + pop-outs)', () => {
  test('a status reaches every target getStatusTarget lists', () => {
    let listener = null;
    const sent = [];
    const target = (name) => ({
      isDestroyed: () => false,
      send: (channel, payload) => sent.push([name, channel, payload])
    });
    const ipc = createLiveIpc({
      ipcMain: { handle: () => {} },
      isTrustedSender: () => true,
      service: { onStatus: (fn) => ((listener = fn), () => {}) },
      getStatusTarget: () => [target('main'), target('popout')],
      log: { warn() {} }
    });
    ipc.register();
    listener({ enabled: true });
    expect(sent).toEqual([
      ['main', LIVE_IPC.EVENT_STATUS, { enabled: true }],
      ['popout', LIVE_IPC.EVENT_STATUS, { enabled: true }]
    ]);
  });
});
