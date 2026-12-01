/**
 * Live timing — pop-out panel windows (live features §10, desktop 0.3.1).
 *
 * A live panel (track map, race control, …) or the timing tower opens in its
 * own app window on `${appUrl}/live/panel/<id>` with the MAIN preload, so the
 * page there attaches to the session log itself (its own `liveTiming.attach`).
 * The page asks through the optional `liveTiming.popout(id, { alwaysOnTop })`
 * (feature-detected: 0.3.0 has no such method and the page then offers no
 * pop-out); a same-origin `window.open('/live/panel/<id>')` from the main
 * window ends up here too.
 *
 * Rules:
 * - The page names a panel id from a fixed allow-list, never a path or a
 *   URL; main builds the URL.
 * - One window per id: asking again focuses it (and applies `alwaysOnTop`
 *   when given — the pop-out's own "Keep on top" toggle uses that).
 * - At most MAX_POPOUTS windows: the engine holds 4 attachments and a new
 *   one evicts the oldest, so main + 3 pop-outs is the ceiling before the
 *   windows start evicting each other (`too-many-windows`).
 * - Navigation stays on the panel's own path: other app paths open in the
 *   main window, anything else in the default browser (like the ask window).
 * - Bounds and "keep on top" are remembered per id, and the list of open
 *   pop-outs survives a quit (a window the user closes leaves the list; one
 *   closed by the app quitting stays), in `userData/live-popouts.json` —
 *   restored on the next start when the live switch is on.
 * - No live data passes through here: each window's page attaches on its
 *   own, through the same `liveTiming:*` handlers (trusted like the main
 *   window: `windows()` feeds `isTrustedAppSender`).
 * - Overlay pop-outs (Q3 A, DSK): the track map and the gap circle open
 *   frameless and transparent on `/live/panel/<id>?overlay=1`; the page
 *   draws a drag handle, a "Background" on / off button (+ T) and a close
 *   button, and keeps its background unless the user turns it off
 *   (`{ background }`, remembered per id). Ctrl / Cmd + W closes them.
 *   Every other pop-out stays a framed, opaque window.
 * - Window setups (Q13 B, DSK): up to MAX_SETUPS named sets of open
 *   pop-outs (id, bounds, keep on top, background) in the same file, saved
 *   and opened from the app menu (`setupsMenuItem`); opening one closes
 *   the pop-outs it does not hold and clamps its bounds to the displays
 *   there are now (`clampToDisplays`).
 */
import { isAppOrigin } from '../app-origin.mjs';
import { attachZoomKeys } from '../zoom-keys.mjs';

/** IPC channel of `liveTiming.popout(id, options)` (preload.cjs). */
export const POPOUT_CHANNEL = 'liveTiming:popout';
/** The site's pop-out route (`src/routes/live/panel/[id]`). */
export const POPOUT_PATH_PREFIX = '/live/panel/';
/** Panels that may open in their own window (LivePanelId + the tower). */
export const POPOUT_IDS = Object.freeze([
  'tower',
  'track-map',
  'race-control',
  'championship',
  'circle',
  'leaderboards',
  'weather-radar'
  // never 'replay' (V3 m15): its registry entry has `popout: false`, and a
  // second window's loadReplay would replace the main window's replay slot
]);
/**
 * The site's translated homepages (`HOME_LOCALES` in src/lib/i18n/locales.ts,
 * English = no `lang`): a pop-out opened from `/de/` shows German strings.
 */
export const POPOUT_LANGS = Object.freeze([
  'de',
  'es',
  'fr',
  'it',
  'nl',
  'pt',
  'id',
  'ru',
  'ja',
  'zh',
  'ko',
  'ar',
  'hi',
  'bn',
  'ta',
  'te',
  'kn'
]);
/**
 * Pop-outs created see-through-capable (Q3 A): frameless, transparent, with
 * `?overlay=1` in their URL (the route's overlay bar keys on it). Keep in
 * sync with OVERLAY_IDS in
 * `src/routes/live/panel/[id]/overlay.ts`.
 */
export const OVERLAY_IDS = Object.freeze(['track-map', 'circle']);
/** main window + 3 pop-outs = the engine's 4 attachments (attach.mjs). */
export const MAX_POPOUTS = 3;
/** Named window setups kept (Q13 B). */
export const MAX_SETUPS = 3;
/** Longest setup name (characters). */
export const SETUP_NAME_MAX = 40;
/** `userData/<file>` with the remembered bounds and open list. */
export const POPOUT_STATE_FILE = 'live-popouts.json';
export const POPOUT_MIN_WIDTH = 280;
export const POPOUT_MIN_HEIGHT = 240;
/** At least this much of a remembered window must lie on a display. */
const MIN_VISIBLE_PX = 80;
const SAVE_DEBOUNCE_MS = 500;

/** Default size per panel (the tower is tall and narrow, the map square). */
const DEFAULT_SIZES = {
  tower: { width: 400, height: 820 },
  'track-map': { width: 560, height: 560 },
  circle: { width: 560, height: 560 },
  'weather-radar': { width: 600, height: 560 }
};
const DEFAULT_SIZE = { width: 480, height: 640 };

/** English window titles (the OS title bar; the page has its own heading). */
const TITLES = {
  tower: 'Timing tower',
  'track-map': 'Track map',
  'race-control': 'Race control',
  championship: 'Championship predictions',
  circle: 'Gap circle',
  leaderboards: 'Leaderboards',
  'weather-radar': 'Weather'
};

/**
 * @typedef {{ x: number, y: number, width: number, height: number }} Rect
 * @typedef {{ bounds?: Rect, alwaysOnTop?: boolean, background?: boolean, lang?: string }} PopoutPrefs
 * @typedef {{ id: string, bounds?: Rect, alwaysOnTop?: boolean, background?: boolean }} SetupWindow
 * @typedef {{ name: string, windows: SetupWindow[] }} PopoutSetup
 * @typedef {{ v: 1, panels: Record<string, PopoutPrefs>, open: string[], setups: PopoutSetup[] }} PopoutState
 */

/** @param {unknown} id */
export function isPopoutId(id) {
  return typeof id === 'string' && POPOUT_IDS.includes(id);
}

/** @param {unknown} id */
export function isOverlayId(id) {
  return typeof id === 'string' && OVERLAY_IDS.includes(id);
}

/** @param {unknown} lang */
export function isPopoutLang(lang) {
  return typeof lang === 'string' && POPOUT_LANGS.includes(lang);
}

/**
 * `/live/panel/<id>`, plus `overlay=1` for a see-through-capable window and
 * `lang=<slug>` for a known translation.
 * @param {string} id
 * @param {string} [lang]
 * @param {boolean} [overlay]
 */
export function popoutPath(id, lang, overlay = false) {
  const path = `${POPOUT_PATH_PREFIX}${id}`;
  const query = [
    ...(overlay ? ['overlay=1'] : []),
    ...(isPopoutLang(lang) ? [`lang=${lang}`] : [])
  ];
  return query.length ? `${path}?${query.join('&')}` : path;
}

/**
 * The panel id a URL opens, or null: an app origin and exactly
 * `/live/panel/<id>` (one trailing slash allowed; query and hash ignored).
 * @param {string} url
 * @param {string | readonly string[]} appOrigin
 * @returns {string | null}
 */
export function popoutIdFromUrl(url, appOrigin) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (!isAppOrigin(parsed.origin, appOrigin)) return null;
  const path = parsed.pathname;
  if (!path.startsWith(POPOUT_PATH_PREFIX)) return null;
  const id = path.slice(POPOUT_PATH_PREFIX.length).replace(/\/$/, '');
  return isPopoutId(id) ? id : null;
}

/**
 * What a navigation from the pop-out window for `id` does: stay on its own
 * panel, send another app path to the main window, anything else outside.
 * @param {string} url
 * @param {string} id
 * @param {string | readonly string[]} appOrigin
 * @returns {{ kind: 'stay' } | { kind: 'main', path: string } | { kind: 'outside', url: string }}
 */
export function popoutNavigation(url, id, appOrigin) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return { kind: 'outside', url };
  }
  if (!isAppOrigin(parsed.origin, appOrigin)) {
    return { kind: 'outside', url: parsed.href };
  }
  if (popoutIdFromUrl(parsed.href, appOrigin) === id) return { kind: 'stay' };
  // `https://<app>//evil.example/x` has the path `//evil.example/x`, which
  // the main window would resolve to another origin: open it outside.
  if (parsed.pathname.startsWith('//')) {
    return { kind: 'outside', url: parsed.href };
  }
  return {
    kind: 'main',
    path: `${parsed.pathname}${parsed.search}${parsed.hash}`
  };
}

/** @param {unknown} value */
function isRect(value) {
  if (!value || typeof value !== 'object') return false;
  const r = /** @type {Record<string, unknown>} */ (value);
  return ['x', 'y', 'width', 'height'].every(
    (key) => typeof r[key] === 'number' && Number.isFinite(r[key])
  );
}

/** @returns {PopoutState} */
export function emptyPopoutState() {
  return { v: 1, panels: {}, open: [], setups: [] };
}

/** @param {Rect} b */
function roundRect(b) {
  return {
    x: Math.round(b.x),
    y: Math.round(b.y),
    width: Math.round(b.width),
    height: Math.round(b.height)
  };
}

/**
 * The stored window prefs of `id`, cleaned (bounds, keep on top, background
 * for an overlay id; `lang` only where `withLang`).
 * @param {string} id
 * @param {any} prefs
 * @param {boolean} withLang
 */
function cleanPrefs(id, prefs, withLang) {
  /** @type {PopoutPrefs} */
  const clean = {};
  if (!prefs || typeof prefs !== 'object') return clean;
  if (isRect(prefs.bounds)) clean.bounds = roundRect(prefs.bounds);
  if (typeof prefs.alwaysOnTop === 'boolean') {
    clean.alwaysOnTop = prefs.alwaysOnTop;
  }
  if (isOverlayId(id) && typeof prefs.background === 'boolean') {
    clean.background = prefs.background;
  }
  if (withLang && isPopoutLang(prefs.lang)) clean.lang = prefs.lang;
  return clean;
}

/**
 * A setup name as typed, made safe for a menu label and the file: control
 * and line-separator characters become spaces, runs of space collapse, at
 * most SETUP_NAME_MAX characters. Null when nothing is left.
 * @param {unknown} raw
 * @returns {string | null}
 */
export function cleanSetupName(raw) {
  if (typeof raw !== 'string') return null;
  const name = raw
    // eslint-disable-next-line no-control-regex -- the point: strip them
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!name) return null;
  return [...name].slice(0, SETUP_NAME_MAX).join('').trim() || null;
}

/** Same setup name, ignoring case. @param {string} a @param {string} b */
export function sameSetupName(a, b) {
  return a.toLocaleLowerCase() === b.toLocaleLowerCase();
}

/**
 * Stored setups, cleaned: at most MAX_SETUPS, names cleaned and unique
 * (ignoring case), each with 1–MAX_POPOUTS known, distinct window ids.
 * @param {unknown} raw
 * @returns {PopoutSetup[]}
 */
export function parseSetups(raw) {
  /** @type {PopoutSetup[]} */
  const out = [];
  if (!Array.isArray(raw)) return out;
  for (const entry of raw) {
    if (out.length >= MAX_SETUPS) break;
    if (!entry || typeof entry !== 'object') continue;
    const name = cleanSetupName(entry.name);
    if (!name || out.some((s) => sameSetupName(s.name, name))) continue;
    /** @type {SetupWindow[]} */
    const windows = [];
    for (const w of Array.isArray(entry.windows) ? entry.windows : []) {
      if (windows.length >= MAX_POPOUTS) break;
      if (!w || typeof w !== 'object' || !isPopoutId(w.id)) continue;
      if (windows.some((x) => x.id === w.id)) continue;
      windows.push({ id: w.id, ...cleanPrefs(w.id, w, false) });
    }
    if (windows.length) out.push({ name, windows });
  }
  return out;
}

/**
 * The stored state, cleaned: unknown ids, bad rects and duplicates dropped,
 * the open list capped at MAX_POPOUTS, setups through `parseSetups`.
 * Anything unreadable → empty.
 * @param {unknown} raw parsed JSON
 * @returns {PopoutState}
 */
export function parsePopoutState(raw) {
  const state = emptyPopoutState();
  if (!raw || typeof raw !== 'object') return state;
  const input = /** @type {Record<string, any>} */ (raw);
  if (input.v !== 1) return state;
  if (input.panels && typeof input.panels === 'object') {
    for (const id of POPOUT_IDS) {
      const clean = cleanPrefs(id, input.panels[id], true);
      if (Object.keys(clean).length) state.panels[id] = clean;
    }
  }
  if (Array.isArray(input.open)) {
    for (const id of input.open) {
      if (isPopoutId(id) && !state.open.includes(id)) state.open.push(id);
      if (state.open.length >= MAX_POPOUTS) break;
    }
  }
  state.setups = parseSetups(input.setups);
  return state;
}

/** `rect` moved and sized to lie inside `area` (minimum window size kept). */
function fitInto(/** @type {Rect} */ rect, /** @type {Rect} */ area) {
  const width = clamp(rect.width, POPOUT_MIN_WIDTH, area.width);
  const height = clamp(rect.height, POPOUT_MIN_HEIGHT, area.height);
  return {
    x: Math.round(clamp(rect.x, area.x, area.x + area.width - width)),
    y: Math.round(clamp(rect.y, area.y, area.y + area.height - height)),
    width: Math.round(width),
    height: Math.round(height)
  };
}

/**
 * Saved setup bounds on the displays there are now (Q13 B): inside the
 * display it overlaps, or — its display gone — kept in size (clamped) and
 * moved inside the primary work area. Null for a bad rect.
 * @param {{ rect: unknown, workAreas: Rect[], primary: Rect }} input
 * @returns {Rect | null}
 */
export function clampToDisplays({ rect, workAreas, primary }) {
  if (!isRect(rect)) return null;
  const r = /** @type {Rect} */ (rect);
  const area =
    workAreas.find((a) => overlap(r, a) >= MIN_VISIBLE_PX) ?? primary;
  return fitInto(r, area);
}

/**
 * Where a pop-out opens: its remembered bounds when enough of them lies on a
 * current display (size clamped to that display's work area), else the
 * default size centred on the primary work area.
 * @param {{ id: string, saved?: Rect, workAreas: Rect[], primary: Rect }} input
 * @returns {Rect}
 */
export function popoutBounds({ id, saved, workAreas, primary }) {
  if (saved && isRect(saved)) {
    const area = workAreas.find((a) => overlap(saved, a) >= MIN_VISIBLE_PX);
    if (area) return fitInto(saved, area);
  }
  const size =
    DEFAULT_SIZES[/** @type {keyof typeof DEFAULT_SIZES} */ (id)] ??
    DEFAULT_SIZE;
  const width = Math.min(size.width, primary.width);
  const height = Math.min(size.height, primary.height);
  return {
    x: Math.round(primary.x + (primary.width - width) / 2),
    y: Math.round(primary.y + (primary.height - height) / 2),
    width,
    height
  };
}

/** @param {number} value @param {number} min @param {number} max */
function clamp(value, min, max) {
  return Math.min(Math.max(value, min), Math.max(min, max));
}

/** Smaller of the horizontal and vertical overlap of two rects (px). */
function overlap(a, b) {
  const w = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
  const h = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
  return Math.min(w, h);
}

/**
 * `{ alwaysOnTop?: boolean, background?: boolean, lang?: string }` from the
 * page, or null when malformed. An unknown `lang` is dropped (English), not
 * an error; `background` only means something for an overlay id.
 * @param {unknown} options
 * @returns {{ alwaysOnTop?: boolean, background?: boolean, lang?: string } | null}
 */
export function parsePopoutOptions(options) {
  if (options === undefined || options === null) return {};
  if (typeof options !== 'object' || Array.isArray(options)) return null;
  const input = /** @type {Record<string, unknown>} */ (options);
  /** @type {{ alwaysOnTop?: boolean, background?: boolean, lang?: string }} */
  const out = {};
  for (const key of /** @type {const} */ (['alwaysOnTop', 'background'])) {
    if (input[key] === undefined) continue;
    if (typeof input[key] !== 'boolean') return null;
    out[key] = input[key];
  }
  if (isPopoutLang(input.lang)) out.lang = /** @type {string} */ (input.lang);
  return out;
}

/**
 * Ctrl + W (Cmd + W on macOS): closes a frameless overlay pop-out from the
 * keyboard (it has no title-bar close button).
 * @param {{ type: string, key?: string, code?: string, control?: boolean, meta?: boolean, alt?: boolean, shift?: boolean }} input
 * @param {string} platform
 */
export function isCloseShortcut(input, platform) {
  if (input.type !== 'keyDown' || input.alt || input.shift) return false;
  const modifier = platform === 'darwin' ? input.meta : input.control;
  if (!modifier) return false;
  return input.code === 'KeyW' || input.key === 'w' || input.key === 'W';
}

/** Electron menu labels read `&` as a mnemonic marker: `&&` is a literal one. */
function menuText(/** @type {string} */ text) {
  return text.replace(/&/g, '&&');
}

/**
 * App menu "Pop-out window setups" ▸ (Q13 B; English like the rest of the
 * desktop menu). Pure: the caller rebuilds the menu after every change.
 * @param {{
 *   setups: { name: string, ids: string[] }[],
 *   openIds: string[],
 *   onSaveNew: () => void,
 *   onReplace: (name: string) => void,
 *   onOpen: (name: string) => void,
 *   onDelete: (name: string) => void
 * }} input
 */
export function setupsMenuItem({
  setups,
  openIds,
  onSaveNew,
  onReplace,
  onOpen,
  onDelete
}) {
  const canSave = openIds.length > 0;
  const none = [{ label: 'No saved setups', enabled: false }];
  const summary = (/** @type {string[]} */ ids) =>
    ids
      .map((id) => TITLES[/** @type {keyof typeof TITLES} */ (id)] ?? id)
      .join(', ');
  return {
    label: 'Pop-out window setups',
    submenu: [
      {
        label: 'Save current windows as',
        submenu: [
          {
            label: 'New setup…',
            enabled: canSave && setups.length < MAX_SETUPS,
            click: () => onSaveNew()
          },
          ...(setups.length
            ? [
                { type: 'separator' },
                ...setups.map((s) => ({
                  label: `Replace “${menuText(s.name)}”`,
                  enabled: canSave,
                  click: () => onReplace(s.name)
                }))
              ]
            : []),
          ...(!canSave
            ? [
                { type: 'separator' },
                { label: 'Open a pop-out window first', enabled: false }
              ]
            : setups.length >= MAX_SETUPS
              ? [
                  { type: 'separator' },
                  {
                    label: `${MAX_SETUPS} setups saved: replace or delete one`,
                    enabled: false
                  }
                ]
              : [])
        ]
      },
      {
        label: 'Open setup',
        submenu: setups.length
          ? setups.map((s) => ({
              label: `${menuText(s.name)} (${summary(s.ids)})`,
              click: () => onOpen(s.name)
            }))
          : none
      },
      {
        label: 'Delete setup',
        submenu: setups.length
          ? setups.map((s) => ({
              label: menuText(s.name),
              click: () => onDelete(s.name)
            }))
          : none
      }
    ]
  };
}

/**
 * @param {{
 *   BrowserWindow: new (options: object) => any,
 *   screen: { getPrimaryDisplay: () => { workArea: Rect }, getAllDisplays: () => { workArea: Rect }[] },
 *   appUrl: string,
 *   appOrigin: string | readonly string[],
 *   preloadPath: string,
 *   userDataDir: string,
 *   fs: { readFileSync: Function, writeFileSync: Function, renameSync: Function },
 *   join: (...parts: string[]) => string,
 *   openMain: (path: string) => void,
 *   openOutside: (url: string) => void,
 *   platform?: string,
 *   iconPath?: string,
 *   onCreated?: (window: any) => void,
 *   onClosed?: () => void,
 *   setTimeout?: typeof setTimeout,
 *   clearTimeout?: typeof clearTimeout,
 *   log?: { warn: (...args: any[]) => void }
 * }} deps
 */
export function createPopoutManager(deps) {
  const {
    BrowserWindow,
    screen,
    appUrl,
    appOrigin,
    preloadPath,
    userDataDir,
    fs,
    join,
    openMain,
    openOutside,
    platform = process.platform,
    iconPath,
    onCreated = () => {},
    onClosed = () => {},
    setTimeout: later = setTimeout,
    clearTimeout: cancel = clearTimeout,
    log = console
  } = deps;
  const statePath = join(userDataDir, POPOUT_STATE_FILE);
  /** @type {Map<string, any>} id → BrowserWindow */
  const open = new Map();
  let state = read();
  let quitting = false;
  /** @type {any} */
  let saveTimer = null;

  function read() {
    try {
      return parsePopoutState(JSON.parse(fs.readFileSync(statePath, 'utf8')));
    } catch {
      return emptyPopoutState();
    }
  }

  function writeNow() {
    if (saveTimer) {
      cancel(saveTimer);
      saveTimer = null;
    }
    try {
      const tmp = `${statePath}.tmp`;
      fs.writeFileSync(tmp, `${JSON.stringify(state)}\n`, { mode: 0o600 });
      fs.renameSync(tmp, statePath);
    } catch (error) {
      log.warn('[live] could not save pop-out windows:', error?.name);
    }
  }

  function save() {
    if (saveTimer) cancel(saveTimer);
    saveTimer = later(writeNow, SAVE_DEBOUNCE_MS);
  }

  const alive = (win) => Boolean(win && !win.isDestroyed?.());

  /** @param {string} id @param {Partial<PopoutPrefs>} patch */
  function remember(id, patch) {
    state.panels[id] = { ...state.panels[id], ...patch };
  }

  /** @param {string} id @param {any} win @param {boolean} [now] write at once */
  function noteBounds(id, win, now = false) {
    if (!alive(win) || win.isMinimized?.() || win.isFullScreen?.()) return;
    const bounds = win.getBounds?.();
    if (!isRect(bounds)) return;
    remember(id, { bounds });
    if (now) writeNow();
    else save();
  }

  function setOpenList(next) {
    state.open = next.slice(0, MAX_POPOUTS);
    save();
  }

  /** @param {any} win @param {boolean} on */
  function applyOnTop(win, on) {
    win.setAlwaysOnTop(on, on ? 'floating' : undefined);
    if (platform === 'darwin') {
      // V3 m26: without skipTransformProcessType Electron turns the app
      // into a UIElement and back, which briefly hides the dock and windows.
      win.setVisibleOnAllWorkspaces?.(on, {
        visibleOnFullScreen: on,
        skipTransformProcessType: true
      });
    }
  }

  function leave(target) {
    if (target.kind === 'main') openMain(target.path);
    else if (target.kind === 'outside') openOutside(target.url);
  }

  /** The displays' work areas now (setups, bounds). */
  function displayAreas() {
    const displays = screen.getAllDisplays?.() ?? [];
    return {
      workAreas: displays.map((d) => d.workArea),
      primary: screen.getPrimaryDisplay().workArea
    };
  }

  /** The page's "Background" state (overlay ids; on unless turned off). */
  const backgroundOn = (/** @type {string} */ id) =>
    state.panels[id]?.background !== false;

  /** The reply to the page for `id`. @param {string} id */
  function reply(id) {
    return {
      ok: /** @type {const} */ (true),
      alwaysOnTop: state.panels[id]?.alwaysOnTop === true,
      ...(isOverlayId(id)
        ? { overlay: true, background: backgroundOn(id) }
        : {})
    };
  }

  /** @param {string} id @param {boolean} alwaysOnTop */
  function create(id, alwaysOnTop) {
    const overlay = isOverlayId(id);
    const url = new URL(popoutPath(id, state.panels[id]?.lang, overlay), appUrl)
      .href;
    const bounds = popoutBounds({
      id,
      saved: state.panels[id]?.bounds,
      ...displayAreas()
    });
    const win = new BrowserWindow({
      ...bounds,
      minWidth: POPOUT_MIN_WIDTH,
      minHeight: POPOUT_MIN_HEIGHT,
      show: false,
      // Q3 A: the map and the circle can float see-through over a video —
      // transparency is fixed when the window is made, and a transparent
      // window needs no frame (the page draws the drag handle and a close
      // button). Same recipe as the pet window (pets/pet-window.mjs).
      frame: !overlay,
      ...(overlay ? { transparent: true, hasShadow: false } : {}),
      resizable: true,
      fullscreenable: !overlay,
      alwaysOnTop,
      autoHideMenuBar: true,
      title: `${TITLES[/** @type {keyof typeof TITLES} */ (id)] ?? 'Live'} — TracingInsights`,
      backgroundColor: overlay ? '#00000000' : '#0b0b0f',
      ...(iconPath ? { icon: iconPath } : {}),
      webPreferences: {
        preload: preloadPath,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true
      }
    });
    open.set(id, win);
    const contents = win.webContents;
    attachZoomKeys(contents, platform);
    if (overlay) {
      // No title bar: Ctrl / Cmd + W must still close it (V6 Q3 risk).
      contents.on('before-input-event', (event, input) => {
        if (!isCloseShortcut(input, platform)) return;
        event.preventDefault();
        win.close();
      });
    }
    contents.setWindowOpenHandler(({ url: target }) => {
      const other = popoutIdFromUrl(target, appOrigin);
      if (other) manager.open(other);
      else leave(popoutNavigation(target, id, appOrigin));
      return { action: 'deny' };
    });
    contents.on('will-navigate', (event, target) => {
      const next = popoutNavigation(target, id, appOrigin);
      if (next.kind === 'stay') return;
      event.preventDefault();
      leave(next);
    });
    // A client-side (SvelteKit) link never fires will-navigate: send the
    // path to the main window and put the panel back.
    contents.on('did-navigate-in-page', (_event, target, isMainFrame) => {
      if (isMainFrame === false) return;
      const next = popoutNavigation(target, id, appOrigin);
      if (next.kind === 'stay') return;
      leave(next);
      void win.loadURL(url);
    });
    win.once('ready-to-show', () => {
      if (!alive(win)) return;
      win.show();
      // X11 only takes _NET_WM_STATE_ABOVE on a mapped window.
      if (alwaysOnTop) applyOnTop(win, true);
    });
    // `move` / `resize` (every platform; `moved` / `resized` are macOS and
    // Windows only), debounced; `close` writes at once — a quit may exit
    // before a pending write would run.
    win.on('move', () => noteBounds(id, win));
    win.on('resize', () => noteBounds(id, win));
    win.on('close', () => noteBounds(id, win, true));
    win.on('closed', () => {
      if (open.get(id) === win) open.delete(id);
      // A user close leaves the list; a quit keeps it for the next start.
      if (!quitting) setOpenList(state.open.filter((x) => x !== id));
      onClosed();
    });
    onCreated(win);
    void win.loadURL(url);
    if (!state.open.includes(id)) setOpenList([...state.open, id]);
    return win;
  }

  /** Ids of the pop-outs open now, in the remembered order. */
  function openIds() {
    const ids = state.open.filter((id) => alive(open.get(id)));
    for (const [id, win] of open) {
      if (alive(win) && !ids.includes(id)) ids.push(id);
    }
    return ids;
  }

  const manager = {
    /**
     * Open the pop-out for `id` (or focus it); `alwaysOnTop` given → apply
     * and remember it; `background` given (overlay ids) → remember it (the
     * page draws it).
     * @param {unknown} id
     * @param {unknown} [options]
     * @returns {{ ok: true, alwaysOnTop: boolean, overlay?: true, background?: boolean } | { ok: false, error: string }}
     */
    open(id, options) {
      if (!isPopoutId(id)) return { ok: false, error: 'invalid-panel' };
      const opts = parsePopoutOptions(options);
      if (!opts) return { ok: false, error: 'invalid-input' };
      const panel = /** @type {string} */ (id);
      if (opts.alwaysOnTop !== undefined) {
        remember(panel, { alwaysOnTop: opts.alwaysOnTop });
        save();
      }
      if (opts.background !== undefined && isOverlayId(panel)) {
        remember(panel, { background: opts.background });
        save();
      }
      const change =
        opts.alwaysOnTop !== undefined || opts.background !== undefined;
      // The language of the page that asked (kept for the restore at start).
      const existingWin = open.get(panel);
      if (!alive(existingWin) && options !== undefined) {
        /** @type {PopoutPrefs} */
        const prefs = { ...state.panels[panel] };
        delete prefs.lang;
        if (opts.lang) prefs.lang = opts.lang;
        state.panels[panel] = prefs;
        save();
      }
      const onTop = state.panels[panel]?.alwaysOnTop === true;
      const existing = open.get(panel);
      if (alive(existing)) {
        if (opts.alwaysOnTop !== undefined) applyOnTop(existing, onTop);
        else if (!change) {
          if (existing.isMinimized?.()) existing.restore();
          existing.show();
          existing.focus();
        }
        return reply(panel);
      }
      if (manager.windows().length >= MAX_POPOUTS) {
        return { ok: false, error: 'too-many-windows' };
      }
      create(panel, onTop);
      return reply(panel);
    },

    /** The remembered open list (ids), oldest first. */
    remembered: () => [...state.open],

    /** Ids of the pop-outs open now (menu: can the windows be saved?). */
    openIds,

    /** Saved setups for the menu: name + window ids. */
    setups: () =>
      state.setups.map((s) => ({
        name: s.name,
        ids: s.windows.map((w) => w.id)
      })),

    /** A free "Setup N" name for the save prompt. */
    suggestSetupName() {
      for (let n = 1; ; n++) {
        const name = `Setup ${n}`;
        if (!state.setups.some((s) => sameSetupName(s.name, name))) {
          return name;
        }
      }
    },

    /**
     * Save the open pop-outs (id, bounds, keep on top, background) as the
     * setup `name`: a saved name (any case) is replaced, else a new one is
     * added while fewer than MAX_SETUPS exist.
     * @param {unknown} rawName
     * @returns {{ ok: true, name: string, replaced: boolean } | { ok: false, error: string }}
     */
    saveSetup(rawName) {
      const name = cleanSetupName(rawName);
      if (!name) return { ok: false, error: 'invalid-name' };
      const ids = openIds();
      if (!ids.length) return { ok: false, error: 'no-windows' };
      /** @type {SetupWindow[]} */
      const windows = ids.map((id) => {
        const win = open.get(id);
        const live =
          !win.isMinimized?.() && !win.isFullScreen?.()
            ? win.getBounds?.()
            : undefined;
        const prefs = state.panels[id] ?? {};
        const bounds = isRect(live) ? live : prefs.bounds;
        return {
          id,
          ...(isRect(bounds) ? { bounds: roundRect(bounds) } : {}),
          alwaysOnTop: prefs.alwaysOnTop === true,
          ...(isOverlayId(id) ? { background: backgroundOn(id) } : {})
        };
      });
      const at = state.setups.findIndex((s) => sameSetupName(s.name, name));
      if (at < 0 && state.setups.length >= MAX_SETUPS) {
        return { ok: false, error: 'too-many-setups' };
      }
      if (at >= 0) state.setups[at] = { name, windows };
      else state.setups.push({ name, windows });
      writeNow();
      return { ok: true, name, replaced: at >= 0 };
    },

    /**
     * Open the setup `name`: pop-outs it does not hold close, the others
     * open (or move) to its bounds clamped to the current displays, with
     * its keep-on-top and background. An open overlay window whose
     * background changes reloads (its page reads it at mount).
     * @param {unknown} name
     * @returns {{ ok: true, ids: string[] } | { ok: false, error: string }}
     */
    openSetup(name) {
      const setup =
        typeof name === 'string'
          ? state.setups.find((s) => sameSetupName(s.name, name))
          : undefined;
      if (!setup) return { ok: false, error: 'unknown-setup' };
      const wanted = setup.windows.map((w) => w.id);
      // Out of the map first: a real close is asynchronous, and the cap
      // must count the free slots at once (the `closed` handler only
      // forgets a window still mapped to its id).
      for (const [id, win] of [...open]) {
        if (wanted.includes(id)) continue;
        open.delete(id);
        if (alive(win)) win.close();
      }
      const areas = displayAreas();
      for (const w of setup.windows) {
        const before = backgroundOn(w.id);
        const bounds = clampToDisplays({ rect: w.bounds, ...areas });
        remember(w.id, {
          ...(bounds ? { bounds } : {}),
          alwaysOnTop: w.alwaysOnTop === true,
          ...(isOverlayId(w.id) ? { background: w.background !== false } : {})
        });
        const existing = open.get(w.id);
        if (alive(existing)) {
          if (bounds) existing.setBounds?.(bounds);
          applyOnTop(existing, w.alwaysOnTop === true);
          if (isOverlayId(w.id) && before !== backgroundOn(w.id)) {
            existing.webContents?.reload?.();
          }
          if (existing.isMinimized?.()) existing.restore();
          existing.show();
        } else if (open.size < MAX_POPOUTS) {
          create(w.id, w.alwaysOnTop === true);
        }
      }
      state.open = wanted.filter((id) => alive(open.get(id)));
      writeNow();
      return { ok: true, ids: [...state.open] };
    },

    /** @param {unknown} name @returns {boolean} whether one was deleted */
    deleteSetup(name) {
      if (typeof name !== 'string') return false;
      const before = state.setups.length;
      state.setups = state.setups.filter((s) => !sameSetupName(s.name, name));
      if (state.setups.length === before) return false;
      writeNow();
      return true;
    },

    /** Reopen the windows open at the last quit (call once at start). */
    restore() {
      for (const id of [...state.open]) manager.open(id);
    },

    /** Open pop-out windows (IPC trust, status fan-out). */
    windows: () => [...open.values()].filter(alive),

    /** The app is quitting: closes from now on keep the open list. */
    markQuitting() {
      quitting = true;
      writeNow();
    },

    /** Flush pending writes (tests, quit). */
    flush: () => writeNow()
  };
  return manager;
}

/**
 * The `liveTiming:popout` handler. Trusted senders only (the main window and
 * the pop-outs themselves); replies are envelopes, never rejections.
 * @param {{
 *   ipcMain: { handle: (channel: string, handler: (event: any, ...args: any[]) => any) => void },
 *   isTrustedSender: (event: any) => boolean,
 *   manager: { open: (id: unknown, options?: unknown) => object }
 * }} deps
 */
export function registerPopoutIpc({ ipcMain, isTrustedSender, manager }) {
  ipcMain.handle(POPOUT_CHANNEL, (event, id, options) => {
    if (!isTrustedSender(event)) return { ok: false, error: 'untrusted' };
    try {
      return manager.open(id, options);
    } catch {
      return { ok: false, error: 'internal' };
    }
  });
}
