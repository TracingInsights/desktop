// Live timing — the desktop side of the shared contract (docs/LIVE_TIMING_PLAN.md
// §4). Mirror of src/lib/live-timing/contract.ts: keep the two in sync.
//
// Three boundaries are defined here:
//   1. page ↔ main      IPC channels `liveTiming:*` (preload surface, §4.3)
//   2. main ↔ engine    messages over the utilityProcess MessagePort (§4.1)
//   3. the session log  one NDJSON line per F1 message (§4.1 recorder)

/** Bumped on any breaking change of the page-facing IPC (§4.4). */
export const LIVE_PROTOCOL = 1;

/** Only host that ever receives the F1 token (§6 rule 4). */
export const F1_LIVETIMING_HOST = 'livetiming.formula1.com';
export const F1_LIVETIMING_URL = `https://${F1_LIVETIMING_HOST}/signalrcore`;

/** Topics subscribed (§1.1). `.z` = base64 raw-deflate payloads. */
export const LIVE_TOPICS = Object.freeze([
  'Heartbeat',
  'ArchiveStatus',
  'AudioStreams',
  'CarData.z',
  'ChampionshipPrediction',
  'ContentStreams',
  'DriverList',
  'ExtrapolatedClock',
  'LapCount',
  'LapSeries',
  'PitLaneTimeCollection',
  'PitStop',
  'PitStopSeries',
  'Position.z',
  'RaceControlMessages',
  'RcmSeries',
  'SessionData',
  'SessionInfo',
  'SessionStatus',
  'TeamRadio',
  'TimingAppData',
  'TimingData',
  'TimingStats',
  'TopThree',
  'TrackStatus',
  'WeatherData',
  'WeatherDataSeries',
  'DriverTracker',
  'OvertakeSeries',
  'DriverRaceInfo',
  'CurrentTyres',
  'TyreStintSeries',
  'TlaRcm'
]);

/** Sessions kept on disk (LT-3) and the safety cap (§4.1). */
export const KEEP_SESSIONS = 3;
export const MAX_LOG_BYTES_TOTAL = 500 * 1024 * 1024;

/** Attach batches (§4.1): whichever limit is hit first. */
export const ATTACH_BATCH_MAX_BYTES = 1024 * 1024;
export const ATTACH_BATCH_MAX_LINES = 2000;
/** Live lines are coalesced for this long before a batch is sent. */
export const LIVE_COALESCE_MS = 50;

/** Kill switch JSON (§4.5), served prerendered by the site. */
export const KILL_SWITCH_PATH = '/desktop/live-timing.json';

// ---------------------------------------------------------------------------
// 1. page ↔ main IPC (ipcRenderer.invoke / webContents.send)
// ---------------------------------------------------------------------------

export const LIVE_IPC = Object.freeze({
  STATUS: 'liveTiming:status',
  SET_ENABLED: 'liveTiming:setEnabled',
  SIGN_IN: 'liveTiming:signIn',
  SIGN_OUT: 'liveTiming:signOut',
  PASTE_TOKEN: 'liveTiming:pasteToken',
  ATTACH: 'liveTiming:attach',
  DETACH: 'liveTiming:detach',
  RECORDINGS: 'liveTiming:recordings',
  DELETE_RECORDING: 'liveTiming:deleteRecording',
  /**
   * LT-16 fallback: fetch F1's post-session archive. The page asks whenever the
   * CDN lacks a finished session (no time gate; each 2-min handover cycle until
   * it succeeds). `(sessionKey)` → `{ ok, lines }` |
   * `{ ok:false, error }` ('not-yet' = archive not written yet / session still
   * live, 'auth', 'network', 'unknown-session', 'disabled', 'signed-out').
   */
  FETCH_ARCHIVE: 'liveTiming:fetchArchive',
  /** LT-20: (sessionKey, clipPath) → { ok, mime, bytes: ArrayBuffer }; main fetches the clip with the token from livetiming.formula1.com/static/<session path from the recording's meta.json><clipPath> (host-locked, no redirects, 5 MB, 15 s) */
  RADIO_CLIP: 'liveTiming:radioClip',
  /** main → page events */
  EVENT_BATCH: 'liveTiming:batch',
  EVENT_STATUS: 'liveTiming:statusChanged'
});

/**
 * @typedef {'signed-out' | 'signing-in' | 'signed-in' | 'needs-sign-in'} AccountState
 * @typedef {'idle' | 'scheduled' | 'connecting' | 'live' | 'ended' | 'error'} SessionState
 *
 * @typedef {object} LiveStatus
 * @property {1} protocol
 * @property {boolean} enabled          the user switch (LT-3)
 * @property {{ state: AccountState, tier?: string, expiresAt?: number, unencrypted?: boolean }} account
 *   tier = the token's `ents` joined (e.g. 'REG'); display only, never a gate (LT-11)
 * @property {{ state: SessionState, sessionKey?: string, name?: string, startsAt?: number,
 *              joinedLateAt?: number, error?: string }} session
 *   name = human label e.g. 'Abu Dhabi Grand Prix · Race'; startsAt / joinedLateAt = epoch ms;
 *   error codes: 'connect-failed' | 'keeps-dropping' | 'auth-rejected' | 'kill-switch'
 *   | 'engine-crashed' (restart limit hit) | 'unavailable' (live modules failed to load);
 *   state 'connecting' also covers "connected, but F1 still serves the previous, finished session".
 *   account.state stays 'signed-in' while a stored token is merely expired and no renewal has
 *   failed yet; it turns 'needs-sign-in' only after a failed renewal (LT-4) — never infer
 *   expiry from expiresAt alone.
 * @property {boolean} killSwitch        true = disabled remotely (§4.5)
 * @property {number} [engineGeneration] +1 each time the engine process ends; the page re-attaches when it grows
 *
 * @typedef {{ ok: true } & Record<string, unknown> | { ok: false, error: string }} Envelope
 *   setEnabled may resolve { ok: true, signingIn: true } (switch on, sign-in window opened)
 *
 * Batch event payload (main → page, LIVE_IPC.EVENT_BATCH):
 * @typedef {{ attachId: string, seq: number, replay: boolean, replayDone?: boolean, lines: string[] }} LiveBatch
 *   lines = session-log NDJSON lines (below), in order; `replayDone: true` on the
 *   last replay batch (it may carry zero lines); seq starts at 0 per attachment.
 *
 * Recording summary (no file paths ever cross IPC):
 * @typedef {{ sessionKey: string, name: string, startedAt: number, endedAt?: number,
 *             bytes: number, messages: number, epochs: number, authenticated: boolean }} RecordingMeta
 */

// ---------------------------------------------------------------------------
// 2. main ↔ engine (utilityProcess, MessagePort). Every request with an `id`
//    gets exactly one { type: 'reply', id, ok, ... }.
// ---------------------------------------------------------------------------

export const ENGINE_MSG = Object.freeze({
  // main → engine
  CONFIG: 'config', // { userDataDir, topics, url, userAgent }  (first message)
  CONNECT: 'connect', // { reason: 'schedule' | 'user' | 'attach', token: string | null, windowEndsAt: number }
  //   (the engine does not act on windowEndsAt today; main owns the window end, so an extended window needs no message)
  DISCONNECT: 'disconnect', // { reason: 'off' | 'window-ended' | 'kill-switch' | 'quit' | 'signed-out' }
  TOKEN: 'token', // { token: string | null }  answer to NEED_TOKEN / renewal
  ATTACH: 'attach', // { id, attachId, sessionKey?: string }
  DETACH: 'detach', // { attachId }
  RECORDINGS: 'recordings', // { id }
  DELETE_RECORDING: 'deleteRecording', // { id, sessionKey }
  FETCH_ARCHIVE: 'fetchArchive', // { id, sessionKey, token, sessionPath? }  → reply { ok, lines: number } | { ok:false, error:'not-yet'|'auth'|'network'|'unknown-session' }
  //   sessionPath (optional) = SessionInfo.Path, accepted only if sessionKeyFromPath(sessionPath) === sessionKey;
  //   without it the engine uses the recording's SessionInfo. Fetched once per session (LT-16).
  // engine → main
  STATUS: 'status', // { session: LiveStatus['session'] }
  NEED_TOKEN: 'needToken', // {}  before every (re)connect; main answers TOKEN
  BATCH: 'batch', // LiveBatch
  SESSION_STATUS: 'sessionStatus', // { sessionKey, status }  F1 SessionStatus.Status (window end, §4.1)
  REPLY: 'reply' // { id, ok, ...data } | { id, ok: false, error }
});

// ---------------------------------------------------------------------------
// 3. Session log line (NDJSON, one per F1 message; §4.1)
// ---------------------------------------------------------------------------

/**
 * @typedef {object} LogLine
 * @property {number} r   received-at, epoch ms (local clock)
 * @property {number} e   epoch: 0 for the first connection, +1 per reconnect snapshot
 * @property {string} t   topic as received, e.g. 'TimingData' or 'CarData.z'
 * @property {string} u   F1 timestamp (ISO UTC) — feed arg 3; for snapshot lines the
 *                        receive time in ISO
 * @property {unknown} d  data as received (`.z` left as the base64 string)
 * @property {1} [s]      present on snapshot lines (one line per topic of a
 *                        Subscribe completion) — `d` is full state, not a patch
 * @property {1} [a]      present on lines from F1's post-session archive (LT-16
 *                        fallback). Archive lines are a complete session: when a
 *                        session has any, the page builds it from archive lines
 *                        only. They are appended after a `{"t":"__archive__","a":1}`
 *                        marker line and re-sent to attachments as a new batch run.
 */

/** Archive topic files fetched by the LT-16 fallback (`<Path><Topic>.jsonStream`). */
export const ARCHIVE_TOPICS = Object.freeze([
  'SessionInfo',
  'SessionStatus',
  'DriverList',
  'LapCount',
  'TrackStatus',
  'TimingData',
  'TimingAppData',
  'TimingStats',
  'CarData.z',
  'Position.z',
  'RaceControlMessages',
  'WeatherData',
  'TeamRadio',
  'PitStopSeries',
  'PitLaneTimeCollection',
  'ExtrapolatedClock',
  'Heartbeat'
]);
export const ARCHIVE_BASE_URL = `https://${F1_LIVETIMING_HOST}/static/`;

/** Session key from SessionInfo.Path ("2026/2026-12-06_Abu_Dhabi_Grand_Prix/2026-12-06_Race/"). */
export function sessionKeyFromPath(path) {
  return String(path || '')
    .replace(/\/+$/, '')
    .split('/')
    .filter(Boolean)
    .join('_')
    .replace(/[^A-Za-z0-9_-]/g, '_')
    .slice(0, 160);
}
