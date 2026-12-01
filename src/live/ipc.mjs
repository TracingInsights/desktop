/**
 * Live timing — the `liveTiming:*` IPC surface (docs/LIVE_TIMING_PLAN.md
 * §4.3). Channel names: LIVE_IPC in ./contract.mjs; page-side shape:
 * DesktopLiveTiming in src/lib/live-timing/contract.ts.
 *
 * - Every handler first checks `isTrustedSender` (the app-origin document in
 *   the main window or a live pop-out window, ./popout.mjs —
 *   `isTrustedAppSender` from ../ipc.mjs, wired in main.mjs). `getStatusTarget`
 *   returns one webContents or a list (status goes to each). An untrusted
 *   sender gets `{ ok: false, error: 'untrusted' }`
 *   and the service is never called.
 * - `status()` resolves a LiveStatus; every other method an envelope
 *   (`{ ok: true, … } | { ok: false, error }`), never a rejection.
 * - Nothing that crosses this boundary carries the F1 token or a file path:
 *   `pasteToken` is write-only, recordings are copied field by field into
 *   RecordingMeta, errors are short codes.
 * - Attachments are tracked per webContents; a real navigation (incl.
 *   reload), a crashed renderer or a destroyed webContents detaches all of
 *   that page's attachments (the page detaches itself on a client-side
 *   route change).
 */
import { LIVE_IPC } from './contract.mjs';
// RPE (feature 4): pure, Node-free (imports only ./contract.mjs)
import {
  isArchiveSessionPath,
  isValidArchiveYear as isArchiveYear,
  toArchiveListing
} from './engine/archive-index.mjs';
// NTF (feature 13): pure, import-free
import { copyNotifyPatch, copyNotifyReply } from './session-notify.mjs';

/** Session keys are directory names in the engine: same alphabet as sessionKeyFromPath. */
export const SESSION_KEY_RE = /^[A-Za-z0-9_-]{1,160}$/;
/** A JWT or a `login-session` cookie value is a few KB at most. */
export const MAX_PASTE_CHARS = 16 * 1024;

/** @param {string} error */
const fail = (error) => ({ ok: false, error });

/** LT-20: same rule as radio.mjs CLIP_PATH_RE (kept here so ipc.mjs stays import-light). */
const CLIP_PATH_RE = /^TeamRadio\/[A-Za-z0-9_.-]+\.(mp3|m4a|aac)$/;
/** The only MIME types a radio clip reply may carry (radio.mjs clipMime). */
export const RADIO_MIME_TYPES = new Set([
  'audio/mpeg',
  'audio/mp4',
  'audio/aac'
]);

/** @param {unknown} path */
export function isClipPath(path) {
  return (
    typeof path === 'string' && CLIP_PATH_RE.test(path) && !path.includes('..')
  );
}

/**
 * A plain ArrayBuffer of the clip (structured-cloned by Electron IPC), or
 * null for anything else.
 * @param {unknown} value
 */
function toArrayBuffer(value) {
  if (value instanceof ArrayBuffer) return value;
  if (ArrayBuffer.isView(value)) {
    return value.buffer.slice(
      value.byteOffset,
      value.byteOffset + value.byteLength
    );
  }
  return null;
}

/** Short, path-free error code from whatever a service call returned. */
function errorCode(value, fallback) {
  return typeof value === 'string' && /^[a-z0-9-]{1,64}$/.test(value)
    ? value
    : fallback;
}

/** @param {unknown} key */
export function isSessionKey(key) {
  return typeof key === 'string' && SESSION_KEY_RE.test(key);
}

/**
 * Copy only the RecordingMeta fields (contract.mjs) — engine replies can
 * never leak a path or anything else through this.
 * @param {any} raw
 * @returns {import('./contract.mjs').RecordingMeta | null}
 */
export function toRecordingMeta(raw) {
  if (!raw || typeof raw !== 'object' || !isSessionKey(raw.sessionKey)) {
    return null;
  }
  const num = (v) => (Number.isFinite(v) && v >= 0 ? v : 0);
  /** @type {any} */
  const meta = {
    sessionKey: raw.sessionKey,
    name: typeof raw.name === 'string' ? raw.name.slice(0, 200) : '',
    startedAt: num(raw.startedAt),
    bytes: num(raw.bytes),
    messages: num(raw.messages),
    epochs: num(raw.epochs),
    authenticated: raw.authenticated === true
  };
  if (Number.isFinite(raw.endedAt)) meta.endedAt = raw.endedAt;
  return meta;
}

/**
 * Only the LiveBatch fields, so nothing else the engine adds reaches the page.
 * @param {any} batch
 */
export function toLiveBatch(batch) {
  /** @type {any} */
  const out = {
    attachId: String(batch?.attachId ?? ''),
    seq: Number.isFinite(batch?.seq) ? batch.seq : 0,
    replay: batch?.replay === true,
    lines: Array.isArray(batch?.lines)
      ? batch.lines.filter((line) => typeof line === 'string')
      : []
  };
  if (batch?.replayDone === true) out.replayDone = true;
  return out;
}

/**
 * The service the handlers call (desktop/src/live/index.mjs).
 * @typedef {{
 *   status: () => object,
 *   setEnabled: (on: boolean) => Promise<object>,
 *   signIn: () => Promise<object>,
 *   signOut: () => Promise<object>,
 *   pasteToken: (value: string) => Promise<object>,
 *   attach: (input: { sessionKey?: string }, onBatch: (batch: object) => void) => Promise<any>,
 *   detach: (attachId: string) => Promise<object>,
 *   recordings: () => Promise<any>,
 *   deleteRecording: (sessionKey: string) => Promise<object>,
 *   fetchArchive: (sessionKey: string) => Promise<any>,
 *   radioClip: (sessionKey: string, clipPath: string) => Promise<any>,
 *   listArchive: (year: number, options?: { refresh?: boolean }) => Promise<any>,
 *   loadReplay: (ref: string) => Promise<any>,
 *   getNotifySettings?: () => Promise<any>,
 *   setNotifySettings?: (patch: object) => Promise<any>,
 *   onStatus: (callback: (status: object) => void) => () => void
 * }} LiveServiceApi
 */

/**
 * @param {{
 *   ipcMain: { handle: (channel: string, handler: (event: any, ...args: any[]) => any) => void,
 *              removeHandler?: (channel: string) => void },
 *   isTrustedSender: (event: any) => boolean,
 *   service: LiveServiceApi,
 *   getStatusTarget: () => any,
 *   log?: { warn: (...args: any[]) => void }
 * }} deps
 */
export function createLiveIpc({
  ipcMain,
  isTrustedSender,
  service,
  getStatusTarget,
  log = console
}) {
  /** webContents → attachIds it holds */
  const bySender = new Map();
  /** webContents → navigation count (a pending attach compares it) */
  const generations = new WeakMap();
  /** webContents already watched for navigation / crash / destruction */
  const watched = new WeakSet();
  let unsubscribeStatus = null;

  function idsOf(sender) {
    let ids = bySender.get(sender);
    if (!ids) {
      ids = new Set();
      bySender.set(sender, ids);
    }
    return ids;
  }

  const generationOf = (sender) => generations.get(sender) ?? 0;

  /** Detach everything one page attached (navigation, crash, destroyed). */
  function detachSender(sender) {
    generations.set(sender, generationOf(sender) + 1);
    const ids = [...(bySender.get(sender) ?? [])];
    bySender.delete(sender);
    for (const id of ids) {
      Promise.resolve()
        .then(() => service.detach(id))
        .catch((error) => log.warn('[live] detach failed:', error?.name));
    }
  }

  function watch(sender) {
    if (!sender || watched.has(sender) || typeof sender.on !== 'function') {
      return;
    }
    watched.add(sender);
    const drop = () => detachSender(sender);
    sender.on('did-navigate', drop);
    sender.on('render-process-gone', drop);
    sender.on('destroyed', drop);
  }

  function send(sender, channel, payload) {
    try {
      if (sender && !sender.isDestroyed?.()) sender.send(channel, payload);
    } catch {
      // The page went away between the check and the send.
    }
  }

  function handle(channel, handler) {
    ipcMain.handle(channel, async (event, ...args) => {
      if (!isTrustedSender(event)) return fail('untrusted');
      try {
        return await handler(event, ...args);
      } catch (error) {
        log.warn(`[live] ${channel} failed:`, error?.name ?? 'error');
        return fail('internal');
      }
    });
  }

  /** Normalise a service envelope to `{ ok: true } | { ok: false, error }`. */
  function plain(result, fallback) {
    return result?.ok === true
      ? { ok: true }
      : fail(errorCode(result?.error, fallback));
  }

  return {
    register() {
      handle(LIVE_IPC.STATUS, () => service.status());

      handle(LIVE_IPC.SET_ENABLED, async (_event, on) => {
        if (typeof on !== 'boolean') return fail('invalid-input');
        const result = await service.setEnabled(on);
        if (result?.ok !== true) return plain(result, 'failed');
        return result.signingIn === true
          ? { ok: true, signingIn: true }
          : { ok: true };
      });

      handle(LIVE_IPC.SIGN_IN, async () =>
        plain(await service.signIn(), 'sign-in-failed')
      );

      handle(LIVE_IPC.SIGN_OUT, async () =>
        plain(await service.signOut(), 'failed')
      );

      // Write-only: the value is never echoed, logged or returned.
      handle(LIVE_IPC.PASTE_TOKEN, async (_event, value) => {
        if (
          typeof value !== 'string' ||
          !value.trim() ||
          value.length > MAX_PASTE_CHARS
        ) {
          return fail('invalid-token');
        }
        return plain(await service.pasteToken(value.trim()), 'invalid-token');
      });

      handle(LIVE_IPC.ATTACH, async (event, input) => {
        const sessionKey = input?.sessionKey;
        if (sessionKey !== undefined && sessionKey !== null) {
          if (!isSessionKey(sessionKey)) return fail('invalid-session-key');
        }
        const sender = event.sender;
        watch(sender);
        const generation = generationOf(sender);
        // RPE: `replay: true` attaches the replay slot (feature 4)
        const replay = input?.replay === true;
        const result = await service.attach(
          {
            ...(sessionKey ? { sessionKey } : {}),
            ...(replay ? { replay: true } : {})
          },
          (batch) => send(sender, LIVE_IPC.EVENT_BATCH, toLiveBatch(batch))
        );
        if (result?.ok !== true || typeof result.attachId !== 'string') {
          return fail(errorCode(result?.error, 'attach-failed'));
        }
        // The page navigated (or died) while the engine was replying.
        if (sender.isDestroyed?.() || generationOf(sender) !== generation) {
          await Promise.resolve(service.detach(result.attachId)).catch(
            () => {}
          );
          return fail('navigated');
        }
        idsOf(sender).add(result.attachId);
        /** @type {any} */
        const reply = {
          ok: true,
          attachId: result.attachId,
          sessionKey: isSessionKey(result.sessionKey) ? result.sessionKey : '',
          meta: toRecordingMeta(result.meta)
        };
        // F3: the engine generation this attachment lives in; the page
        // re-attaches once the status carries a different one (the engine
        // crashed or stopped and took the attachment with it).
        if (
          Number.isSafeInteger(result.engineGeneration) &&
          result.engineGeneration >= 0
        ) {
          reply.engineGeneration = result.engineGeneration;
        }
        return reply;
      });

      handle(LIVE_IPC.DETACH, async (event, attachId) => {
        const ids = bySender.get(event.sender);
        if (typeof attachId !== 'string' || !ids?.has(attachId)) {
          return fail('unknown-attachment');
        }
        ids.delete(attachId);
        return plain(await service.detach(attachId), 'failed');
      });

      handle(LIVE_IPC.RECORDINGS, async () => {
        const result = await service.recordings();
        if (result?.ok !== true) {
          return fail(errorCode(result?.error, 'failed'));
        }
        const list = Array.isArray(result.recordings) ? result.recordings : [];
        return {
          ok: true,
          recordings: list.map(toRecordingMeta).filter(Boolean)
        };
      });

      handle(LIVE_IPC.DELETE_RECORDING, async (_event, sessionKey) => {
        if (!isSessionKey(sessionKey)) return fail('invalid-session-key');
        return plain(await service.deleteRecording(sessionKey), 'failed');
      });

      // LT-16: the engine fetches F1's archive; lines arrive as batches on
      // the page's existing attachments. The result carries a count only.
      handle(LIVE_IPC.FETCH_ARCHIVE, async (_event, sessionKey) => {
        if (!isSessionKey(sessionKey)) return fail('invalid-session-key');
        const result = await service.fetchArchive(sessionKey);
        if (result?.ok !== true)
          return fail(errorCode(result?.error, 'failed'));
        return {
          ok: true,
          lines:
            Number.isSafeInteger(result.lines) && result.lines >= 0
              ? result.lines
              : 0
        };
      });

      // LT-20: team-radio clip bytes. The page names the session and F1's
      // clip path (`TeamRadio/<file>.mp3`, checked here and again in
      // radio.mjs); main resolves the session path and holds the token. Only
      // an allow-listed audio MIME type and an ArrayBuffer cross back.
      handle(LIVE_IPC.RADIO_CLIP, async (_event, sessionKey, clipPath) => {
        if (!isSessionKey(sessionKey)) return fail('invalid-session-key');
        if (!isClipPath(clipPath)) return fail('invalid-path');
        const result = await service.radioClip(sessionKey, clipPath);
        if (result?.ok !== true)
          return fail(errorCode(result?.error, 'failed'));
        const bytes = toArrayBuffer(result.bytes);
        if (!bytes || !RADIO_MIME_TYPES.has(result.mime)) {
          return fail('failed');
        }
        return { ok: true, mime: result.mime, bytes };
      });

      // --- RPE (feature 4): replay any past session ---------------------
      // The listing is copied field by field (toArchiveListing); loadReplay
      // takes a session key or a SessionInfo.Path, nothing else, and answers
      // counts only. The token never crosses (main holds it).
      // V4 m-C: the optional second argument is read as `{ refresh: true }`
      // or nothing (untrusted renderer input; 0.3.0 pages never send it).
      handle(LIVE_IPC.LIST_ARCHIVE, async (_event, year, options) => {
        if (!isArchiveYear(year)) return fail('invalid-year');
        const refresh =
          typeof options === 'object' &&
          options !== null &&
          options.refresh === true;
        const result = await (refresh
          ? service.listArchive(year, { refresh: true })
          : service.listArchive(year));
        if (result?.ok !== true)
          return fail(errorCode(result?.error, 'failed'));
        const listing = toArchiveListing(result);
        return listing ? { ok: true, ...listing } : fail('invalid-index');
      });

      handle(LIVE_IPC.LOAD_REPLAY, async (_event, ref) => {
        if (!isSessionKey(ref) && !isArchiveSessionPath(ref))
          return fail('invalid-session');
        const result = await service.loadReplay(ref);
        if (result?.ok !== true)
          return fail(errorCode(result?.error, 'failed'));
        const count = (v) => (Number.isSafeInteger(v) && v >= 0 ? v : 0);
        return {
          ok: true,
          sessionKey: isSessionKey(result.sessionKey) ? result.sessionKey : '',
          lines: count(result.lines),
          bytes: count(result.bytes)
        };
      });
      // --- end RPE --------------------------------------------------------

      // --- NTF (feature 13): session-start notification settings ---------
      // Booleans only cross (copyNotifyPatch / copyNotifyReply rebuild both
      // sides field by field); no schedule or live data.
      handle(LIVE_IPC.GET_NOTIFY_SETTINGS, async () =>
        copyNotifyReply(await service.getNotifySettings?.())
      );

      handle(LIVE_IPC.SET_NOTIFY_SETTINGS, async (_event, patch) => {
        const clean = copyNotifyPatch(patch);
        if (!clean) return fail('invalid-settings');
        return copyNotifyReply(await service.setNotifySettings?.(clean));
      });
      // --- end NTF --------------------------------------------------------

      // One target (the main window) or several (+ live pop-out windows).
      unsubscribeStatus = service.onStatus((status) => {
        const target = getStatusTarget();
        for (const sender of Array.isArray(target) ? target : [target]) {
          send(sender, LIVE_IPC.EVENT_STATUS, status);
        }
      });
    },

    detachSender,

    /** Attachments a page holds (tests, diagnostics). */
    attachmentsOf: (sender) => [...(bySender.get(sender) ?? [])],

    dispose() {
      unsubscribeStatus?.();
      unsubscribeStatus = null;
      for (const sender of [...bySender.keys()]) detachSender(sender);
    }
  };
}
