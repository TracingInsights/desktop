/* eslint-disable @typescript-eslint/no-require-imports -- Electron sandboxed preloads must be CommonJS (ESM preloads are unsupported with sandbox: true). */
// Main-window preload (sandboxed, CommonJS). Exposes the narrow, typed
// harness surface to the web app (docs/custom-providers-desktop.md §7.2).
// Keys are write-only over IPC: only hasKey/masked signals return to the page.
const { contextBridge, ipcRenderer } = require('electron');

// Keep in sync with HARNESS_VERSION in desktop/src/main.mjs — sandboxed
// preloads cannot read local files, so this string is duplicated here.
const HARNESS_VERSION = '1.3.0';

function subscribe(channel, callback) {
  const listener = (_event, payload) => callback(payload);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

contextBridge.exposeInMainWorld('tif1aiDesktop', {
  platform: process.platform,
  harnessVersion: HARNESS_VERSION,

  providers: {
    list: () => ipcRenderer.invoke('providers:list'),
    add: (input) => ipcRenderer.invoke('providers:add', input),
    update: (id, patch) => ipcRenderer.invoke('providers:update', id, patch),
    remove: (id) => ipcRenderer.invoke('providers:remove', id),
    test: (id) => ipcRenderer.invoke('providers:test', id),
    listModels: (input) => ipcRenderer.invoke('providers:listModels', input),
    keysStoredUnencrypted: () =>
      ipcRenderer.invoke('providers:keysStoredUnencrypted')
  },

  inference: {
    generate: (input) => ipcRenderer.invoke('inference:generate', input),
    stream: (input) => ipcRenderer.invoke('inference:stream', input),
    abort: (requestId) => ipcRenderer.invoke('inference:abort', requestId)
  },

  // Desktop pets (harness 1.1.0; docs/DESKTOP_PETS_PLAN.md §4.8). Shape =
  // DesktopPetsSurface in src/lib/desktop-pets/contract.ts; channel names =
  // PETS_CHANNELS in pets/contract.mjs. Every call resolves an envelope.
  pets: {
    status: () => ipcRenderer.invoke('pets:status'),
    search: (input) => ipcRenderer.invoke('pets:search', input),
    shelf: (input) => ipcRenderer.invoke('pets:shelf', input),
    thumbs: (slugs) => ipcRenderer.invoke('pets:thumbs', slugs),
    list: () => ipcRenderer.invoke('pets:list'),
    install: (slug) => ipcRenderer.invoke('pets:install', slug),
    importPet: () => ipcRenderer.invoke('pets:import'),
    remove: (id) => ipcRenderer.invoke('pets:remove', id),
    setActive: (id) => ipcRenderer.invoke('pets:setActive', id),
    updateSettings: (patch) => ipcRenderer.invoke('pets:updateSettings', patch),
    quiet: (kind) => ipcRenderer.invoke('pets:quiet', kind),
    signal: (state) => ipcRenderer.invoke('pets:signal', state),
    restartApp: () => ipcRenderer.invoke('pets:restartApp'),
    // Companion features (docs/DESKTOP_PETS_PLAN.md §12).
    setFavorite: (driverId) => ipcRenderer.invoke('pets:setFavorite', driverId),
    setSecondPet: (id) => ipcRenderer.invoke('pets:setSecondPet', id),
    celebrate: (input) => ipcRenderer.invoke('pets:celebrate', input),
    onboardingDone: () => ipcRenderer.invoke('pets:onboardingDone'),
    openAsk: () => ipcRenderer.invoke('pets:openAsk'),
    onChange: (callback) => subscribe('pets:changed', () => callback())
  },

  // Live timing (harness 1.3.0; docs/LIVE_TIMING_PLAN.md §4.3–4.4). Shape =
  // DesktopLiveTiming in src/lib/live-timing/contract.ts; channel names =
  // LIVE_IPC in live/contract.mjs (duplicated: sandboxed preloads cannot
  // import). The F1 token is write-only: no method returns it.
  liveTiming: {
    protocol: 1,
    status: () => ipcRenderer.invoke('liveTiming:status'),
    setEnabled: (on) => ipcRenderer.invoke('liveTiming:setEnabled', on),
    signIn: () => ipcRenderer.invoke('liveTiming:signIn'),
    signOut: () => ipcRenderer.invoke('liveTiming:signOut'),
    pasteToken: (value) => ipcRenderer.invoke('liveTiming:pasteToken', value),
    attach: (input) => ipcRenderer.invoke('liveTiming:attach', input ?? {}),
    detach: (attachId) => ipcRenderer.invoke('liveTiming:detach', attachId),
    recordings: () => ipcRenderer.invoke('liveTiming:recordings'),
    deleteRecording: (sessionKey) =>
      ipcRenderer.invoke('liveTiming:deleteRecording', sessionKey),
    fetchArchive: (sessionKey) =>
      ipcRenderer.invoke('liveTiming:fetchArchive', sessionKey),
    // LT-20: `{ ok, mime, bytes: ArrayBuffer }` of one team-radio clip
    radioClip: (sessionKey, clipPath) =>
      ipcRenderer.invoke('liveTiming:radioClip', sessionKey, clipPath),
    // Replay any past session (desktop 0.3.1, optional — feature-detected):
    // F1's season index → `{ ok, year, meetings }`; one session's archive into
    // the replay slot → `{ ok, sessionKey, lines, bytes }` (progress in
    // `status.replay`), then `attach({ sessionKey, replay: true })`.
    // `{ refresh: true }` (0.3.1, V4 m-C) skips main's 10-min index cache.
    listArchive: (year, options) =>
      options?.refresh === true
        ? ipcRenderer.invoke('liveTiming:listArchive', year, { refresh: true })
        : ipcRenderer.invoke('liveTiming:listArchive', year),
    loadReplay: (ref) => ipcRenderer.invoke('liveTiming:loadReplay', ref),
    // Live features (desktop 0.3.1, optional — the page feature-detects it):
    // open the panel `id` ('tower', 'track-map', …) in its own app window,
    // or focus it / set "keep on top" (`{ alwaysOnTop }`) / the overlay
    // windows' background (`{ background }`, track map + circle). Main builds
    // the URL from the id; `{ ok, alwaysOnTop, overlay?, background? } |
    // { ok: false, error }`.
    popout: (id, options) =>
      ipcRenderer.invoke('liveTiming:popout', id, options ?? {}),
    // Session-start notifications (desktop 0.3.1, optional — feature-detected):
    // `{ ok, settings, appNotifications? }`; the patch is booleans only.
    getNotifySettings: () => ipcRenderer.invoke('liveTiming:getNotifySettings'),
    setNotifySettings: (patch) =>
      ipcRenderer.invoke('liveTiming:setNotifySettings', patch),
    onBatch: (callback) => subscribe('liveTiming:batch', callback),
    onStatus: (callback) => subscribe('liveTiming:statusChanged', callback)
  },

  // Streaming events: { requestId, delta } chunks and
  // { requestId, text, usage?, finishReason?, error? } end frames.
  onStreamChunk: (callback) => subscribe('inference:chunk', callback),
  onStreamEnd: (callback) => subscribe('inference:end', callback)
});
