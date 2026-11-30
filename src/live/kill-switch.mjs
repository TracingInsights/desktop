/**
 * Live timing — remote kill switch (docs/LIVE_TIMING_PLAN.md §4.5, LT-8).
 *
 * GET `<origin>/desktop/live-timing.json` → `{ enabled, minProtocol }`. The
 * scheduler asks before every session window and every 15 min during one.
 *
 * Fail-open: only a well-formed 200 can change the value. A network error,
 * timeout, non-200, oversized or malformed body keeps the last known value
 * (default `enabled: true`): a session must not be lost because our site is
 * unreachable. Disabled = `enabled: false` or `minProtocol > LIVE_PROTOCOL`.
 * Good answers are cached for 5 min; failures are not cached, and callers
 * share one request in flight. Nothing about the user is sent (§6).
 */
import { KILL_SWITCH_PATH, LIVE_PROTOCOL } from './contract.mjs';

export const KILL_SWITCH_TIMEOUT_MS = 10_000;
export const KILL_SWITCH_CACHE_MS = 5 * 60 * 1000;
const MAX_BYTES = 16 * 1024;

/**
 * @typedef {{ enabled: boolean, minProtocol: number }} KillSwitchState
 * @typedef {KillSwitchState & { checkedAt: number | null, remote: boolean }} KillSwitchLast
 *   checkedAt = when the last good answer arrived (null = never; the value is the default);
 *   remote = the value came from the site (false = the fail-open default).
 */

/**
 * Parse the JSON body. Returns null when it is not a well-formed answer.
 * @param {unknown} raw
 * @returns {KillSwitchState | null}
 */
export function parseKillSwitch(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (typeof raw.enabled !== 'boolean') return null;
  let minProtocol = LIVE_PROTOCOL;
  if (raw.minProtocol !== undefined) {
    if (
      typeof raw.minProtocol !== 'number' ||
      !Number.isFinite(raw.minProtocol)
    )
      return null;
    minProtocol = raw.minProtocol;
  }
  return {
    enabled: raw.enabled && minProtocol <= LIVE_PROTOCOL,
    minProtocol
  };
}

/**
 * @param {{
 *   origin: string,
 *   fetchImpl?: typeof fetch,
 *   now?: () => number,
 *   setTimer?: typeof setTimeout,
 *   clearTimer?: typeof clearTimeout,
 *   timeoutMs?: number,
 *   cacheMs?: number,
 *   log?: (level: 'info' | 'warn', message: string, details?: unknown) => void
 * }} options
 */
export function createKillSwitch({
  origin,
  fetchImpl = globalThis.fetch,
  now = Date.now,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  timeoutMs = KILL_SWITCH_TIMEOUT_MS,
  cacheMs = KILL_SWITCH_CACHE_MS,
  log = () => {}
}) {
  const url = new URL(KILL_SWITCH_PATH, origin).href;
  /** @type {KillSwitchState} */
  let value = { enabled: true, minProtocol: LIVE_PROTOCOL };
  /** @type {number | null} */
  let checkedAt = null;
  /** @type {Promise<KillSwitchState> | null} */
  let inFlight = null;

  const snapshot = () => ({
    enabled: value.enabled,
    minProtocol: value.minProtocol
  });

  async function fetchOnce() {
    const controller = new AbortController();
    const abortTimer = setTimer(() => controller.abort(), timeoutMs);
    try {
      const response = await fetchImpl(url, {
        cache: 'no-store',
        headers: { Accept: 'application/json' },
        signal: controller.signal
      });
      if (response.status !== 200) {
        log('warn', 'kill switch: unexpected status, keeping last value', {
          status: response.status
        });
        return;
      }
      const declared = Number(response.headers?.get?.('content-length'));
      if (Number.isFinite(declared) && declared > MAX_BYTES) return;
      const text = await response.text();
      if (text.length > MAX_BYTES) return;
      let parsed = null;
      try {
        parsed = parseKillSwitch(JSON.parse(text));
      } catch {
        parsed = null;
      }
      if (!parsed) {
        log('warn', 'kill switch: malformed answer, keeping last value');
        return;
      }
      if (parsed.enabled !== value.enabled) {
        log(
          'info',
          `kill switch: live timing ${parsed.enabled ? 'enabled' : 'disabled'}`,
          parsed
        );
      }
      value = parsed;
      checkedAt = now();
    } catch (error) {
      log('warn', 'kill switch: unreachable, keeping last value', {
        error: error instanceof Error ? error.name : String(error)
      });
    } finally {
      clearTimer(abortTimer);
    }
  }

  return {
    /**
     * The current state: a cached good answer (< 5 min old), else a fresh
     * request; never rejects.
     * @returns {Promise<KillSwitchState>}
     */
    check() {
      if (checkedAt !== null) {
        const age = now() - checkedAt;
        // age < 0: the wall clock went backwards — ask again.
        if (age >= 0 && age < cacheMs) return Promise.resolve(snapshot());
      }
      if (!inFlight) {
        inFlight = fetchOnce()
          .then(snapshot)
          .finally(() => {
            inFlight = null;
          });
      }
      return inFlight;
    },
    /** @returns {KillSwitchLast} */
    last() {
      return { ...snapshot(), checkedAt, remote: checkedAt !== null };
    }
  };
}
