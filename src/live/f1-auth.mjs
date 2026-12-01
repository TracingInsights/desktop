/**
 * Live timing — signing in to the user's own F1 account (main process;
 * docs/LIVE_TIMING_PLAN.md §1.2, §4.2; LT-4, LT-11; §6 rules 4–5).
 *
 * - A1 (primary): F1's own sign-in page in a child window on its own
 *   partition (`persist:f1-account`, never the app's cookies). The token is
 *   read from the `login-session` cookie (`data.subscriptionToken`).
 * - A2 (automatic fallback): when F1's page has landed signed in but no
 *   usable cookie arrives within 20 s, an OAuth 2 Authorization-Code + PKCE
 *   flow runs in the same window against id.formula1.com with the client
 *   id / policy scraped from account.formula1.com (as FastF1's discovery),
 *   and the access token's `subscriptionToken` claim is taken.
 * - C: a pasted JWT or `login-session` value (Advanced).
 * - Silent renewal: first over HTTP (session-refresh.mjs: the token's CSG
 *   `SessionId` → RefreshSession → RetrieveSubscriber, no window), then, only
 *   if that fails, the same partition in a hidden window, 60 s.
 * - Daily HTTP refresh (`refreshOverHttp()`, run by index.mjs): HTTP only,
 *   never a window, only when the token's `iat` is over 24 h old.
 *
 * Any F1 account is accepted (LT-11: no SubscriptionStatus gate). The token
 * goes only to the token store; this module never sends it anywhere (the
 * HTTP refresh sends only its `SessionId` claim, to F1's CSG / account APIs)
 * and never logs it, a SessionId, a cookie value, a `code=` URL or a token
 * response.
 *
 * Electron is injected (`BrowserWindow`, `session`, `net`) so the flow runs
 * under `bun test` with fakes; the pure helpers are exported for tests.
 */

import { createHash, randomBytes } from 'node:crypto';
import {
  decodeJwtPayload,
  isUsable,
  looksLikeJwt,
  parsePastedToken,
  tokenFromLoginSessionCookie,
  tokenInfo
} from './jwt.mjs';
import {
  createMemoryConfigCache,
  refreshSubscriptionToken
} from './session-refresh.mjs';

/** The sign-in window's own cookie store (§6 rule 5). */
export const F1_PARTITION = 'persist:f1-account';

export const ACCOUNT_ORIGIN = 'https://account.formula1.com';
export const IDP_ORIGIN = 'https://id.formula1.com';
export const AUTHORIZE_URL = `${IDP_ORIGIN}/as/authorize`;
export const TOKEN_URL = `${IDP_ORIGIN}/as/token`;
export const CONFIG_SCRIPT_URL = `${ACCOUNT_ORIGIN}/scripts/main.min.js`;
/** Redirect used when the frontend config names none (§1.2). */
export const DEFAULT_REDIRECT_URI = `${ACCOUNT_ORIGIN}/#//login/`;

/** A1: F1's sign-in page, landing on F1 TV once signed in. */
export const A1_URL = `${ACCOUNT_ORIGIN}/#/en/login?redirect=${encodeURIComponent(
  'https://f1tv.formula1.com/'
)}`;

export const LOGIN_SESSION_COOKIE = 'login-session';
/** No cookie this long after the signed-in landing → A2. */
export const A2_GRACE_MS = 20_000;
export const RENEW_TIMEOUT_MS = 60_000;
/** The interactive window gives up after this (the user walked away). */
export const SIGN_IN_TIMEOUT_MS = 15 * 60_000;

export const WINDOW_WIDTH = 560;
export const WINDOW_HEIGHT = 720;

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

/**
 * A current stable-Chrome user agent built from Electron's Chromium version
 * (reduced UA form, `<major>.0.0.0`), without "Electron" or the app name.
 * @param {string | undefined} chromeVersion e.g. process.versions.chrome
 * @param {string} [platform] process.platform
 */
export function chromeUserAgent(chromeVersion, platform = process.platform) {
  const major = /^(\d+)/.exec(String(chromeVersion || ''))?.[1] || '140';
  const os =
    platform === 'win32'
      ? 'Windows NT 10.0; Win64; x64'
      : platform === 'darwin'
        ? 'Macintosh; Intel Mac OS X 10_15_7'
        : 'X11; Linux x86_64';
  return `Mozilla/5.0 (${os}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`;
}

/** @param {string} host */
function isF1Hostname(host) {
  const h = host.toLowerCase().replace(/\.$/, '');
  return h === 'formula1.com' || h.endsWith('.formula1.com');
}

/**
 * Main-frame navigation allow-list: https on formula1.com or a subdomain
 * (account., id., consent., f1tv., www.). Exact / suffix match only.
 * @param {string} url
 */
export function isF1Url(url) {
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && !u.username && isF1Hostname(u.hostname);
  } catch {
    return false;
  }
}

/**
 * True for a cookie domain on formula1.com (`.formula1.com`, `account.…`).
 * @param {unknown} domain
 */
export function isF1CookieDomain(domain) {
  if (typeof domain !== 'string' || !domain) return false;
  return isF1Hostname(domain.replace(/^\./, ''));
}

/**
 * F1's page has left the sign-in hosts for another formula1.com page (the
 * `redirect=` target, normally f1tv.formula1.com) — i.e. it reports the user
 * as signed in.
 * @param {string} url
 */
export function isSignedInLanding(url) {
  if (!isF1Url(url)) return false;
  const host = new URL(url).hostname.toLowerCase();
  return ![
    'account.formula1.com',
    'id.formula1.com',
    'consent.formula1.com'
  ].includes(host);
}

/**
 * The `davinci:{…}` object of account.formula1.com's frontend script
 * (FastF1 `discovery.py`): `clientId` and `acrValues` are required, a
 * `redirectUri` is used when present.
 * @param {string} script
 * @returns {{ clientId: string, acrValues: string, redirectUri: string | null } | null}
 */
export function parseDavinciConfig(script) {
  if (typeof script !== 'string') return null;
  const obj = /\bdavinci:\{([^}]*)\}/.exec(script);
  if (!obj) return null;
  /** @param {string} name */
  const field = (name) =>
    new RegExp(`\\b${name}:"([^"]+)"`).exec(obj[1])?.[1] ?? null;
  const clientId = field('clientId');
  const acrValues = field('acrValues');
  if (!clientId || !acrValues) return null;
  const redirect = field('redirectUri') ?? field('redirectURI');
  return {
    clientId,
    acrValues,
    redirectUri:
      redirect && redirect.startsWith(`${ACCOUNT_ORIGIN}/`) ? redirect : null
  };
}

/** @param {Buffer} bytes */
function base64Url(bytes) {
  return bytes
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

/**
 * PKCE S256 code challenge (RFC 7636 §4.2).
 * @param {string} verifier
 */
export function codeChallenge(verifier) {
  return base64Url(createHash('sha256').update(verifier, 'ascii').digest());
}

/**
 * A fresh verifier (86 chars, as FastF1's token_urlsafe(64)), its challenge,
 * `state` and `nonce`.
 * @param {(n: number) => Buffer} [random]
 */
export function createPkce(random = randomBytes) {
  const verifier = base64Url(random(64));
  return {
    verifier,
    challenge: codeChallenge(verifier),
    state: base64Url(random(24)),
    nonce: base64Url(random(24))
  };
}

/**
 * @param {{ clientId: string, acrValues: string, redirectUri: string,
 *           state: string, nonce: string, challenge: string }} p
 */
export function buildAuthorizeUrl(p) {
  const url = new URL(AUTHORIZE_URL);
  url.search = new URLSearchParams({
    client_id: p.clientId,
    response_type: 'code',
    // the subscription token is included with any scope (FastF1)
    scope: 'openid',
    state: p.state,
    nonce: p.nonce,
    code_challenge: p.challenge,
    code_challenge_method: 'S256',
    acr_values: p.acrValues,
    redirect_uri: p.redirectUri
  }).toString();
  return url.href;
}

/**
 * The authorization response carried by a navigation to the redirect URI:
 * `code` / `state` / `error` from the query or from the fragment (the
 * redirect URI itself has a `#//login/` fragment). Null when `url` is not on
 * the redirect URI's origin or carries none of them.
 * @param {string} url
 * @param {string} redirectUri
 * @returns {{ code?: string, state: string | null, error?: string } | null}
 */
export function extractAuthResponse(url, redirectUri) {
  let u;
  let target;
  try {
    u = new URL(url);
    target = new URL(redirectUri);
  } catch {
    return null;
  }
  if (u.origin !== target.origin) return null;
  const params = new URLSearchParams(u.search);
  const hash = u.hash.replace(/^#/, '');
  const q = hash.indexOf('?');
  const fragmentParams = new URLSearchParams(
    q >= 0 ? hash.slice(q + 1) : hash.includes('=') ? hash : ''
  );
  const get = (/** @type {string} */ k) =>
    params.get(k) ?? fragmentParams.get(k);
  const code = get('code');
  const error = get('error');
  if (!code && !error) return null;
  const state = get('state');
  return error
    ? { error, state }
    : { code: /** @type {string} */ (code), state };
}

/**
 * Form body of the code exchange (redirect_uri must equal the one sent to
 * /as/authorize).
 * @param {{ clientId: string, code: string, verifier: string, redirectUri: string }} p
 */
export function buildTokenRequestBody(p) {
  return new URLSearchParams({
    grant_type: 'authorization_code',
    client_id: p.clientId,
    code: p.code,
    code_verifier: p.verifier,
    redirect_uri: p.redirectUri
  }).toString();
}

/**
 * The `subscriptionToken` claim of a PingOne access token (unverified).
 * @param {unknown} accessToken
 * @returns {string | null}
 */
export function subscriptionTokenFromAccessToken(accessToken) {
  const token = decodeJwtPayload(accessToken)?.subscriptionToken;
  return looksLikeJwt(token) ? token : null;
}

/**
 * R1 #10: the OIDC `nonce` sent to /as/authorize must come back unchanged in
 * every token of the /as/token response that carries the claim (`id_token`,
 * `access_token`). A token without the claim, or one that does not decode,
 * is accepted: PKCE + `state` already bind the code, and A2 has not been run
 * against F1's IdP, so a missing claim must not break sign-in.
 * @param {unknown} body   the parsed /as/token response
 * @param {string} expected
 * @returns {boolean} false = a nonce claim that is not ours
 */
export function tokenNoncesMatch(body, expected) {
  if (!body || typeof body !== 'object') return true;
  for (const key of ['id_token', 'access_token']) {
    const claims = decodeJwtPayload(/** @type {any} */ (body)[key]);
    if (!claims || typeof claims !== 'object') continue;
    const nonce = /** @type {any} */ (claims).nonce;
    if (nonce === undefined || nonce === null) continue;
    if (typeof expected !== 'string' || !expected || nonce !== expected)
      return false;
  }
  return true;
}

/**
 * Normalise Electron's navigation event arguments (the details object since
 * Electron 25, the positional ones before).
 * @returns {{ url: string, isMainFrame: boolean }}
 */
function navArgs(details, urlArg, _isInPlace, isMainFrameArg) {
  const url =
    typeof details?.url === 'string' ? details.url : String(urlArg ?? '');
  const isMainFrame =
    typeof details?.isMainFrame === 'boolean'
      ? details.isMainFrame
      : typeof isMainFrameArg === 'boolean'
        ? isMainFrameArg
        : true;
  return { url, isMainFrame };
}

/**
 * Deny every permission on the F1 sign-in partition (R1 finding 1). Electron
 * grants every request when a session has no handler, and the partition loads
 * F1's pages plus whatever third-party scripts they embed — in the hidden
 * renewal window too. F1's sign-in needs no permission (no camera,
 * microphone, notifications, geolocation, clipboard read, external protocol
 * or device access), so all three handlers refuse everything. Only the
 * permission name is logged, never a URL.
 * @param {any} ses an Electron Session
 * @param {(message: string) => void} [say]
 * @returns {boolean} true when the request and check handlers are installed
 */
export function denyAllPermissions(ses, say) {
  if (!ses || typeof ses.setPermissionRequestHandler !== 'function') {
    return false;
  }
  ses.setPermissionRequestHandler(
    /** @type {(wc: any, permission: string, callback: (granted: boolean) => void) => void} */
    (_wc, permission, callback) => {
      try {
        say?.(`denied permission request: ${String(permission).slice(0, 40)}`);
      } catch {
        // logging must never stop the denial
      }
      callback(false);
    }
  );
  ses.setPermissionCheckHandler?.(() => false);
  ses.setDevicePermissionHandler?.(() => false);
  return typeof ses.setPermissionCheckHandler === 'function';
}

// ---------------------------------------------------------------------------
// The sign-in service
// ---------------------------------------------------------------------------

/**
 * @typedef {{ ok: true } | { ok: false, error: string }} AuthResult
 *   errors: 'cancelled' | 'timeout' | 'sign-in-failed' | 'store-failed' |
 *   'invalid-token' | 'sign-out-failed'
 */

/**
 * @param {{
 *   BrowserWindow: any,
 *   session: any,
 *   net?: any,
 *   parentWindow?: any | (() => any),
 *   tokenStore: import('./token-store.mjs').TokenStore,
 *   userAgent?: string,
 *   log?: ((message: string) => void) | { info?: Function, warn?: Function, log?: Function },
 *   openExternal?: (url: string) => void,
 *   now?: () => number,
 *   setTimeout?: typeof setTimeout,
 *   clearTimeout?: typeof clearTimeout,
 *   platform?: string,
 *   random?: (n: number) => Buffer,
 *   fetchImpl?: typeof fetch,
 *   refreshTimeoutMs?: number
 * }} deps
 *   `fetchImpl`: the HTTP refresh's fetch (default: the F1 partition's
 *   session fetch, else `net.fetch`, else global fetch).
 */
export function createF1Auth({
  BrowserWindow,
  session,
  net,
  parentWindow,
  tokenStore,
  userAgent,
  log,
  openExternal,
  now = Date.now,
  setTimeout: setTimer = setTimeout,
  clearTimeout: clearTimer = clearTimeout,
  platform = process.platform,
  random = randomBytes,
  fetchImpl,
  refreshTimeoutMs
}) {
  const ua =
    userAgent && !/electron/i.test(userAgent)
      ? userAgent
      : chromeUserAgent(process.versions.chrome, platform);

  /** @param {string} message never a token, cookie, code or response body */
  function say(message) {
    const line = `[live/f1-auth] ${message}`;
    try {
      if (typeof log === 'function') log(line);
      else if (log && typeof log === 'object') {
        (log.info ?? log.log ?? log.warn)?.call(log, line);
      }
    } catch {
      // logging must never break sign-in
    }
  }

  function resolveParent() {
    try {
      const win =
        typeof parentWindow === 'function' ? parentWindow() : parentWindow;
      return win && !win.isDestroyed?.() ? win : null;
    } catch {
      return null;
    }
  }

  /** @type {WeakSet<object>} sessions whose permission handlers are set */
  const lockedDown = new WeakSet();

  /** The F1 partition, its permission handlers installed on first use. */
  function partitionSession() {
    const ses = session.fromPartition(F1_PARTITION);
    if (ses && typeof ses === 'object' && !lockedDown.has(ses)) {
      lockedDown.add(ses);
      denyAllPermissions(ses, say);
    }
    return ses;
  }

  /** fetch on the partition's session (its IdP cookies), else net.fetch. */
  function sessionFetch(ses, url, init = {}) {
    const request = { credentials: 'include', ...init };
    if (typeof ses?.fetch === 'function') return ses.fetch(url, request);
    return net.fetch(url, request);
  }

  /**
   * @type {null | { kind: 'interactive' | 'renew', promise: Promise<any>,
   *                 cancel: () => void, focus: () => void }}
   */
  let current = null;

  /**
   * One sign-in window run (A1, then A2 when needed).
   * @param {{ visible: boolean, timeoutMs: number,
   *           isAcceptable: (info: import('./jwt.mjs').TokenInfo) => boolean }} opts
   * @returns {{ promise: Promise<{ ok: true, token: string, via: string } | { ok: false, error: string }>,
   *             cancel: () => void, focus: () => void }}
   */
  function runFlow({ visible, timeoutMs, isAcceptable }) {
    const ses = partitionSession();
    let done = false;
    /** @type {any} */
    let win = null;
    const timers = new Set();
    let phase = /** @type {'a1' | 'a2'} */ ('a1');
    let a2Scheduled = false;
    let exchanging = false;
    /** @type {null | { verifier: string, state: string, nonce: string, clientId: string, redirectUri: string }} */
    let pkce = null;
    /** @type {(r: any) => void} */
    let resolve = () => {};
    const promise = new Promise((r) => (resolve = r));

    const later = (fn, ms) => {
      const t = setTimer(() => {
        timers.delete(t);
        fn();
      }, ms);
      timers.add(t);
    };

    function finish(result) {
      if (done) return;
      done = true;
      for (const t of timers) clearTimer(t);
      timers.clear();
      try {
        ses.cookies.removeListener('changed', onCookie);
      } catch {
        // session gone
      }
      if (win && !win.isDestroyed()) {
        win.removeListener('closed', onClosed);
        win.destroy();
      }
      win = null;
      resolve(result);
    }

    /** @returns {boolean} accepted */
    function offer(token, via) {
      if (done || !token) return false;
      const info = tokenInfo(token);
      if (!info || !isUsable(info, now()) || !isAcceptable(info)) return false;
      say(`token received (${via})`);
      finish({ ok: true, token, via });
      return true;
    }

    function onCookie(_event, cookie, _cause, removed) {
      if (removed || !cookie || cookie.name !== LOGIN_SESSION_COOKIE) return;
      if (!isF1CookieDomain(cookie.domain)) return;
      offer(tokenFromLoginSessionCookie(cookie.value), 'cookie');
    }

    function onClosed() {
      win = null;
      finish({ ok: false, error: 'cancelled' });
    }

    function openOutside(url) {
      // A background renewal never opens the browser.
      if (!visible || !openExternal) return;
      try {
        if (new URL(url).protocol === 'https:') openExternal(url);
      } catch {
        // malformed: drop it
      }
    }

    /** A2: intercept our own authorization response. */
    function handleCode(url, event) {
      if (phase !== 'a2' || !pkce || exchanging || done) return false;
      const response = extractAuthResponse(url, pkce.redirectUri);
      // F1's own SPA runs its own OAuth flow: only our state counts.
      if (!response || response.state !== pkce.state) return false;
      event?.preventDefault?.();
      exchanging = true;
      if (!response.code) {
        say(
          `PKCE sign-in returned an error (${String(response.error).slice(0, 40)})`
        );
        finish({ ok: false, error: 'sign-in-failed' });
      } else {
        void exchange(response.code);
      }
      return true;
    }

    async function exchange(code) {
      const flow = /** @type {NonNullable<typeof pkce>} */ (pkce);
      try {
        const res = await sessionFetch(ses, TOKEN_URL, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            Accept: 'application/json'
          },
          body: buildTokenRequestBody({
            clientId: flow.clientId,
            code,
            verifier: flow.verifier,
            redirectUri: flow.redirectUri
          })
        });
        if (!res.ok) {
          say(`PKCE token exchange failed (HTTP ${res.status})`);
          finish({ ok: false, error: 'sign-in-failed' });
          return;
        }
        const body = await res.json();
        if (!tokenNoncesMatch(body, flow.nonce)) {
          say('PKCE token nonce did not match; not using it');
          finish({ ok: false, error: 'sign-in-failed' });
          return;
        }
        const token = subscriptionTokenFromAccessToken(body?.access_token);
        if (!offer(token, 'pkce')) {
          say('PKCE access token carried no usable subscription token');
          finish({ ok: false, error: 'sign-in-failed' });
        }
      } catch {
        say('PKCE token exchange failed (network)');
        finish({ ok: false, error: 'sign-in-failed' });
      }
    }

    async function startA2() {
      if (done || phase === 'a2') return;
      phase = 'a2';
      say('no login-session cookie after the signed-in page; trying PKCE');
      try {
        const res = await sessionFetch(ses, CONFIG_SCRIPT_URL, {
          method: 'GET'
        });
        const config = res.ok ? parseDavinciConfig(await res.text()) : null;
        if (done) return;
        if (!config) {
          say('PKCE: client configuration not found');
          finish({ ok: false, error: 'sign-in-failed' });
          return;
        }
        const p = createPkce(random);
        pkce = {
          verifier: p.verifier,
          state: p.state,
          nonce: p.nonce,
          clientId: config.clientId,
          redirectUri: config.redirectUri ?? DEFAULT_REDIRECT_URI
        };
        win
          ?.loadURL(
            buildAuthorizeUrl({
              clientId: config.clientId,
              acrValues: config.acrValues,
              redirectUri: pkce.redirectUri,
              state: p.state,
              nonce: p.nonce,
              challenge: p.challenge
            }),
            { userAgent: ua }
          )
          ?.catch?.(() => {});
      } catch {
        if (done) return;
        say('PKCE: client configuration could not be fetched');
        finish({ ok: false, error: 'sign-in-failed' });
      }
    }

    function guard(event, url) {
      if (handleCode(url, event)) return;
      if (!isF1Url(url)) {
        event?.preventDefault?.();
        openOutside(url);
      }
    }

    function openWindow() {
      if (done) return;
      const parent = visible ? resolveParent() : null;
      win = new BrowserWindow({
        width: WINDOW_WIDTH,
        height: WINDOW_HEIGHT,
        show: visible,
        ...(parent
          ? // A macOS sheet has no close button: keep it a plain child there.
            { parent, modal: platform !== 'darwin' }
          : {}),
        title: 'Sign in to your F1 account',
        autoHideMenuBar: true,
        webPreferences: {
          partition: F1_PARTITION,
          contextIsolation: true,
          sandbox: true,
          nodeIntegration: false,
          webSecurity: true
        }
      });
      const wc = win.webContents;
      wc.setUserAgent?.(ua);
      wc.setWindowOpenHandler(({ url }) => {
        if (isF1Url(url)) {
          win?.loadURL(url, { userAgent: ua })?.catch?.(() => {});
        } else {
          openOutside(url);
        }
        return { action: 'deny' };
      });
      wc.on('will-navigate', (details, urlArg, isInPlace, isMainFrameArg) => {
        const { url, isMainFrame } = navArgs(
          details,
          urlArg,
          isInPlace,
          isMainFrameArg
        );
        if (isMainFrame) guard(details, url);
      });
      wc.on('will-redirect', (details, urlArg, isInPlace, isMainFrameArg) => {
        const { url, isMainFrame } = navArgs(
          details,
          urlArg,
          isInPlace,
          isMainFrameArg
        );
        if (isMainFrame) guard(details, url);
      });
      wc.on('did-navigate', (_event, url) => {
        if (handleCode(String(url), null)) return;
        if (phase === 'a1' && !a2Scheduled && isSignedInLanding(String(url))) {
          a2Scheduled = true;
          later(() => void startA2(), A2_GRACE_MS);
        }
      });
      wc.on('did-navigate-in-page', (_event, url, isMainFrame) => {
        if (isMainFrame !== false) handleCode(String(url), null);
      });
      if (visible) {
        wc.on('before-input-event', (event, input) => {
          if (input?.type === 'keyDown' && input.key === 'Escape') {
            event?.preventDefault?.();
            win?.close();
          }
        });
      }
      win.on('closed', onClosed);
      win.loadURL(A1_URL, { userAgent: ua })?.catch?.(() => {
        // aborted by a redirect or offline: the timeout ends the run
      });
    }

    ses.setUserAgent?.(ua);
    ses.cookies.on('changed', onCookie);
    later(() => {
      say(visible ? 'sign-in window timed out' : 'silent renewal timed out');
      finish({ ok: false, error: 'timeout' });
    }, timeoutMs);

    // A still-valid cookie in the partition: no window at all.
    Promise.resolve()
      .then(() => ses.cookies.get({ name: LOGIN_SESSION_COOKIE }))
      .then((cookies) => {
        for (const c of Array.isArray(cookies) ? cookies : []) {
          if (
            isF1CookieDomain(c?.domain) &&
            offer(tokenFromLoginSessionCookie(c.value), 'stored cookie')
          ) {
            return;
          }
        }
        openWindow();
      })
      .catch(() => openWindow());

    return {
      promise,
      cancel: () => finish({ ok: false, error: 'cancelled' }),
      focus: () => {
        if (win && !win.isDestroyed()) {
          if (win.isMinimized?.()) win.restore?.();
          win.show?.();
          win.focus?.();
        }
      }
    };
  }

  // --- HTTP refresh (session-refresh.mjs) ----------------------------------

  /** F1's account config (public script values), 24 h. */
  const configCache = createMemoryConfigCache();
  /** @type {Promise<{ ok: true } | { ok: false, error: string }> | null} */
  let httpFlight = null;

  /**
   * The refresh's fetch: anonymous (session-refresh sends
   * `credentials: 'omit'`), on the F1 partition's session so it never uses
   * the app window's session.
   * @type {typeof fetch}
   */
  const httpFetch = (url, init) => {
    if (fetchImpl) return fetchImpl(url, init);
    const ses = partitionSession();
    ses?.setUserAgent?.(ua);
    if (typeof ses?.fetch === 'function') return ses.fetch(url, init);
    if (typeof net?.fetch === 'function') return net.fetch(url, init);
    return globalThis.fetch(url, init);
  };

  function storedToken() {
    try {
      const token = tokenStore.load();
      return typeof token === 'string' && token ? token : null;
    } catch {
      return null;
    }
  }

  /**
   * One HTTP refresh at a time (a daily check and a renewal share it). The
   * new token is stored only when the store still holds the token it started
   * from (no sign-out or paste meanwhile), it is usable and its `exp` is
   * later than the stored one's (the same rule as the window renewal).
   * @param {boolean} force  false = only when the token's iat is ≥ 24 h old
   * @returns {Promise<{ ok: true } | { ok: false, error: string }>}
   *   errors: session-refresh.mjs's, plus 'signed-out', 'superseded', 'store-failed'
   */
  function httpRefresh(force) {
    if (httpFlight) return httpFlight;
    const run = (async () => {
      const start = storedToken();
      if (!start) return { ok: false, error: 'signed-out' };
      const r = await refreshSubscriptionToken({
        token: start,
        fetchImpl: httpFetch,
        now,
        force,
        cache: configCache,
        ...(refreshTimeoutMs ? { timeoutMs: refreshTimeoutMs } : {}),
        log: say
      });
      if (!r.ok) return { ok: false, error: r.error };
      if (storedToken() !== start) {
        say('token refresh: the stored token changed meanwhile; not saved');
        return { ok: false, error: 'superseded' };
      }
      const info = tokenInfo(r.token);
      let storedExp;
      try {
        storedExp = tokenStore.info()?.exp ?? 0;
      } catch {
        // the store's info failed: the start token is still the stored one
        storedExp = tokenInfo(start)?.exp ?? 0;
      }
      if (!info || !isUsable(info, now()) || !(info.exp > storedExp)) {
        return { ok: false, error: 'not-newer' };
      }
      try {
        tokenStore.save(r.token);
      } catch {
        say('token refresh: the token could not be stored');
        return { ok: false, error: 'store-failed' };
      }
      say('token renewed over HTTP');
      return { ok: true };
    })().catch(() => ({ ok: false, error: 'refresh-failed' }));
    httpFlight = run;
    void run.then(() => {
      if (httpFlight === run) httpFlight = null;
    });
    return run;
  }

  /** Runs one flow at a time; `current` clears when it settles. */
  function start(kind, opts) {
    const flow = runFlow(opts);
    const entry = { kind, ...flow };
    current = entry;
    flow.promise.then(() => {
      if (current === entry) current = null;
    });
    return flow.promise;
  }

  return {
    /** @returns {Promise<AuthResult>} */
    async signIn() {
      while (current) {
        if (current.kind === 'interactive') {
          current.focus();
          const r = await current.promise;
          return r.ok ? { ok: true } : { ok: false, error: r.error };
        }
        // a renewal on the same partition: wait, then look again (another
        // signIn() may have started the window meanwhile)
        await current.promise;
      }
      say('sign-in started');
      const r = await start('interactive', {
        visible: true,
        timeoutMs: SIGN_IN_TIMEOUT_MS,
        isAcceptable: () => true
      });
      if (!r.ok) {
        say(`sign-in ended: ${r.error}`);
        return { ok: false, error: r.error };
      }
      try {
        tokenStore.save(r.token);
      } catch {
        say('sign-in: the token could not be stored');
        return { ok: false, error: 'store-failed' };
      }
      say('signed in');
      return { ok: true };
    },

    /**
     * Renew without asking the user: over HTTP first (no window), then, if
     * that fails, a hidden window on the same partition. True only when F1
     * issued a token newer than the stored one (and it was saved).
     *
     * `neededUntil` (epoch ms): the HTTP refresh is forced when the stored
     * token expires before it, else it runs only when the token is ≥ 24 h
     * old. Without it (every index.mjs caller: they renew only once the
     * token runs out before a window) the HTTP refresh is always forced.
     * @param {{ neededUntil?: number }} [options]
     * @returns {Promise<boolean>}
     */
    async renewSilently({ neededUntil } = {}) {
      if (current) {
        // A sign-in or renewal already runs on this partition: its caller
        // stores the token it gets.
        const r = await current.promise;
        return Boolean(r.ok);
      }
      const expMs = (tokenStore.info()?.exp ?? 0) * 1000;
      const force = !Number.isFinite(neededUntil) || expMs < neededUntil;
      const http = await httpRefresh(force);
      if (http.ok) return true;
      // Signed out (or a token pasted) while it ran: no window for an old
      // token. ('signed-out' = no stored token to start from: the window
      // runs as before.)
      if (http.error === 'superseded') return false;
      if (current) {
        const r = await current.promise;
        return Boolean(r.ok);
      }
      say(`renewal over HTTP failed (${http.error}); trying the hidden window`);
      const storedExp = tokenStore.info()?.exp ?? 0;
      const r = await start('renew', {
        visible: false,
        timeoutMs: RENEW_TIMEOUT_MS,
        isAcceptable: (info) => info.exp > storedExp
      });
      if (!r.ok) return false;
      try {
        tokenStore.save(r.token);
      } catch {
        say('renewal: the token could not be stored');
        return false;
      }
      say('token renewed silently');
      return true;
    },

    /**
     * The daily refresh: HTTP only, never a window, and (unless `force`)
     * only when the stored token's `iat` is ≥ 24 h old (else `not-due`).
     * Skipped while a sign-in or renewal window runs (`busy`).
     * @param {{ force?: boolean }} [options]
     * @returns {Promise<{ ok: true } | { ok: false, error: string }>}
     */
    async refreshOverHttp({ force = false } = {}) {
      if (current) return { ok: false, error: 'busy' };
      return httpRefresh(force === true);
    },

    /** @returns {Promise<AuthResult>} */
    async signOut() {
      current?.cancel();
      let ok = true;
      try {
        tokenStore.clear();
      } catch {
        ok = false;
      }
      try {
        await partitionSession().clearStorageData();
      } catch {
        ok = false;
      }
      say(ok ? 'signed out' : 'sign-out incomplete');
      return ok ? { ok: true } : { ok: false, error: 'sign-out-failed' };
    },

    /**
     * Advanced → "Paste token": a JWT or a `login-session` cookie value
     * whose `exp` is in the future.
     * @param {unknown} value
     * @returns {AuthResult}
     */
    pasteToken(value) {
      const token = parsePastedToken(value, now());
      if (!token) return { ok: false, error: 'invalid-token' };
      try {
        tokenStore.save(token);
      } catch {
        return { ok: false, error: 'store-failed' };
      }
      say('token pasted');
      return { ok: true };
    },

    /** True while a sign-in or renewal window runs. */
    get busy() {
      return current !== null;
    }
  };
}
