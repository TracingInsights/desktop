/**
 * Live timing — the user's settings (docs/LIVE_TIMING_PLAN.md §4.6, LT-3).
 *
 * `userData/live-settings.json`: `{ enabled, lastSessions }`. `enabled` is the
 * one user switch "Use my F1 account for live data" (off by default: off =
 * the app never contacts F1). `lastSessions` is fixed at KEEP_SESSIONS in
 * Phase 1 (stored so a later release can make it a choice).
 *
 * Holds no token, account or session data. Written atomically (tmp +
 * rename, 0600); a missing or broken file reads as the defaults.
 */
import * as nodeFs from 'node:fs';
import { join } from 'node:path';
import { KEEP_SESSIONS } from './contract.mjs';

export const LIVE_SETTINGS_FILE = 'live-settings.json';

/** @typedef {{ enabled: boolean, lastSessions: number }} LiveSettings */

/** @returns {LiveSettings} */
export function defaultLiveSettings() {
  return { enabled: false, lastSessions: KEEP_SESSIONS };
}

/**
 * Parsed file contents → settings; anything unexpected falls back to the
 * default for that field.
 * @param {unknown} raw
 * @returns {LiveSettings}
 */
export function normalizeLiveSettings(raw) {
  const settings = defaultLiveSettings();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return settings;
  if (typeof raw.enabled === 'boolean') settings.enabled = raw.enabled;
  // Phase 1: always KEEP_SESSIONS, whatever the file says.
  return settings;
}

/**
 * @param {{
 *   userDataDir: string,
 *   fs?: Pick<typeof nodeFs, 'readFileSync' | 'writeFileSync' | 'renameSync' | 'rmSync'>
 * }} options
 */
export function createLiveSettings({ userDataDir, fs = nodeFs }) {
  const path = join(userDataDir, LIVE_SETTINGS_FILE);
  /** @type {LiveSettings | null} */
  let cached = null;

  function read() {
    try {
      return normalizeLiveSettings(JSON.parse(fs.readFileSync(path, 'utf8')));
    } catch {
      return defaultLiveSettings();
    }
  }

  /** @param {LiveSettings} next */
  function write(next) {
    const tmp = `${path}.${process.pid}.tmp`;
    try {
      fs.writeFileSync(tmp, JSON.stringify(next), { mode: 0o600 });
      fs.renameSync(tmp, path);
      return true;
    } catch {
      try {
        fs.rmSync(tmp, { force: true });
      } catch {
        // nothing to clean up
      }
      return false;
    }
  }

  return {
    /** @returns {LiveSettings} a copy */
    get() {
      if (!cached) cached = read();
      return { ...cached };
    },
    /**
     * Only `enabled` can change in Phase 1.
     * @param {{ enabled?: unknown }} patch
     * @returns {{ ok: true, settings: LiveSettings } | { ok: false, error: string }}
     */
    update(patch) {
      if (!patch || typeof patch !== 'object') {
        return { ok: false, error: 'invalid-settings' };
      }
      const current = this.get();
      const next = { ...current };
      if ('enabled' in patch) {
        if (typeof patch.enabled !== 'boolean') {
          return { ok: false, error: 'invalid-settings' };
        }
        next.enabled = patch.enabled;
      }
      if (!write(next)) return { ok: false, error: 'write-failed' };
      cached = next;
      return { ok: true, settings: { ...next } };
    }
  };
}
