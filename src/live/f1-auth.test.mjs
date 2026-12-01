import { describe, expect, it } from 'bun:test';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  A1_URL,
  A2_GRACE_MS,
  CONFIG_SCRIPT_URL,
  DEFAULT_REDIRECT_URI,
  F1_PARTITION,
  RENEW_TIMEOUT_MS,
  TOKEN_URL,
  buildAuthorizeUrl,
  buildTokenRequestBody,
  chromeUserAgent,
  codeChallenge,
  createF1Auth,
  createPkce,
  denyAllPermissions,
  extractAuthResponse,
  isF1CookieDomain,
  isF1Url,
  isSignedInLanding,
  parseDavinciConfig,
  subscriptionTokenFromAccessToken,
  tokenNoncesMatch
} from './f1-auth.mjs';

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

const b64u = (v) => Buffer.from(JSON.stringify(v)).toString('base64url');
const jwt = (payload) => `${b64u({ alg: 'RS256' })}.${b64u(payload)}.sig`;
const NOW = Date.UTC(2026, 11, 3, 12, 0, 0);
const tokenFor = (hoursLeft, extra = {}) =>
  jwt({ exp: NOW / 1000 + hoursLeft * 3600, ents: [{ ent: 'REG' }], ...extra });
const cookieValue = (token) =>
  encodeURIComponent(JSON.stringify({ data: { subscriptionToken: token } }));
const flush = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
};

// ---------------------------------------------------------------------------
// pure helpers
// ---------------------------------------------------------------------------

describe('pure helpers', () => {
  it('builds a Chrome user agent without Electron', () => {
    const ua = chromeUserAgent('144.0.7559.60', 'linux');
    expect(ua).toContain('Chrome/144.0.0.0');
    expect(ua).toContain('X11; Linux x86_64');
    expect(ua).not.toMatch(/electron/i);
    expect(chromeUserAgent('144.1', 'win32')).toContain('Windows NT 10.0');
    expect(chromeUserAgent('144.1', 'darwin')).toContain('Macintosh');
  });

  it('allows only https formula1.com navigation (exact or suffix)', () => {
    expect(isF1Url('https://account.formula1.com/#/en/login')).toBe(true);
    expect(isF1Url('https://consent.formula1.com/x')).toBe(true);
    expect(isF1Url('https://formula1.com/')).toBe(true);
    expect(isF1Url('http://account.formula1.com/')).toBe(false);
    expect(isF1Url('https://evilformula1.com/')).toBe(false);
    expect(isF1Url('https://formula1.com.evil.example/')).toBe(false);
    expect(isF1Url('https://user@account.formula1.com/')).toBe(false);
    expect(isF1Url('javascript:alert(1)')).toBe(false);
  });

  it('matches F1 cookie domains', () => {
    expect(isF1CookieDomain('.formula1.com')).toBe(true);
    expect(isF1CookieDomain('account.formula1.com')).toBe(true);
    expect(isF1CookieDomain('.notformula1.com')).toBe(false);
    expect(isF1CookieDomain(undefined)).toBe(false);
  });

  it('detects the signed-in landing outside the sign-in hosts', () => {
    expect(isSignedInLanding('https://f1tv.formula1.com/')).toBe(true);
    expect(isSignedInLanding('https://account.formula1.com/#/en/login')).toBe(
      false
    );
    expect(isSignedInLanding('https://id.formula1.com/as/authorize')).toBe(
      false
    );
    expect(isSignedInLanding('https://example.com/')).toBe(false);
  });

  it('A1 URL redirects to F1 TV', () => {
    const u = new URL(A1_URL);
    expect(u.origin).toBe('https://account.formula1.com');
    expect(u.hash).toBe(
      '#/en/login?redirect=https%3A%2F%2Ff1tv.formula1.com%2F'
    );
  });

  it('parses the davinci config object like FastF1', () => {
    const script =
      'var a={x:1},cfg={davinci:{clientId:"cid-123",acrValues:"pol-456",apiRoot:"https://id.formula1.com"},b:2};';
    expect(parseDavinciConfig(script)).toEqual({
      clientId: 'cid-123',
      acrValues: 'pol-456',
      redirectUri: null
    });
    expect(
      parseDavinciConfig(
        'davinci:{clientId:"c",acrValues:"p",redirectUri:"https://account.formula1.com/#//login/"}'
      )?.redirectUri
    ).toBe('https://account.formula1.com/#//login/');
    // a redirect elsewhere is ignored
    expect(
      parseDavinciConfig(
        'davinci:{clientId:"c",acrValues:"p",redirectUri:"https://x.example/"}'
      )?.redirectUri
    ).toBeNull();
    expect(parseDavinciConfig('davinci:{clientId:"c"}')).toBeNull();
    expect(parseDavinciConfig('nothing here')).toBeNull();
  });

  it('computes the RFC 7636 S256 challenge', () => {
    // RFC 7636 Appendix B
    expect(codeChallenge('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk')).toBe(
      'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM'
    );
  });

  it('creates a PKCE verifier, challenge, state and nonce', () => {
    const p = createPkce();
    expect(p.verifier).toMatch(/^[A-Za-z0-9_-]{86}$/);
    expect(p.challenge).toBe(
      createHash('sha256').update(p.verifier).digest('base64url')
    );
    expect(p.state).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect(p.state).not.toBe(createPkce().state);
  });

  it('builds the authorize URL', () => {
    const url = new URL(
      buildAuthorizeUrl({
        clientId: 'cid',
        acrValues: 'pol',
        redirectUri: DEFAULT_REDIRECT_URI,
        state: 'st',
        nonce: 'no',
        challenge: 'ch'
      })
    );
    expect(url.origin + url.pathname).toBe(
      'https://id.formula1.com/as/authorize'
    );
    expect(Object.fromEntries(url.searchParams)).toEqual({
      client_id: 'cid',
      response_type: 'code',
      scope: 'openid',
      state: 'st',
      nonce: 'no',
      code_challenge: 'ch',
      code_challenge_method: 'S256',
      acr_values: 'pol',
      redirect_uri: 'https://account.formula1.com/#//login/'
    });
  });

  it('extracts the code from the query or the fragment', () => {
    expect(
      extractAuthResponse(
        'https://account.formula1.com/?code=abc&state=st#//login/',
        DEFAULT_REDIRECT_URI
      )
    ).toEqual({ code: 'abc', state: 'st' });
    expect(
      extractAuthResponse(
        'https://account.formula1.com/#//login/?code=abc&state=st',
        DEFAULT_REDIRECT_URI
      )
    ).toEqual({ code: 'abc', state: 'st' });
    expect(
      extractAuthResponse(
        'https://account.formula1.com/#code=abc&state=st',
        DEFAULT_REDIRECT_URI
      )
    ).toEqual({ code: 'abc', state: 'st' });
    expect(
      extractAuthResponse(
        'https://account.formula1.com/#//login/?error=access_denied&state=st',
        DEFAULT_REDIRECT_URI
      )
    ).toEqual({ error: 'access_denied', state: 'st' });
    expect(
      extractAuthResponse(
        'https://evil.example/?code=abc&state=st',
        DEFAULT_REDIRECT_URI
      )
    ).toBeNull();
    expect(
      extractAuthResponse(
        'https://account.formula1.com/#/en/login',
        DEFAULT_REDIRECT_URI
      )
    ).toBeNull();
  });

  it('builds the token request with the same redirect_uri', () => {
    const body = new URLSearchParams(
      buildTokenRequestBody({
        clientId: 'cid',
        code: 'abc',
        verifier: 'ver',
        redirectUri: DEFAULT_REDIRECT_URI
      })
    );
    expect(Object.fromEntries(body)).toEqual({
      grant_type: 'authorization_code',
      client_id: 'cid',
      code: 'abc',
      code_verifier: 'ver',
      redirect_uri: DEFAULT_REDIRECT_URI
    });
  });

  it('reads subscriptionToken from an access token', () => {
    const sub = tokenFor(96);
    expect(
      subscriptionTokenFromAccessToken(jwt({ subscriptionToken: sub }))
    ).toBe(sub);
    expect(subscriptionTokenFromAccessToken(jwt({ sub: 'x' }))).toBeNull();
    expect(subscriptionTokenFromAccessToken('junk')).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// the window flow, with fake Electron objects
// ---------------------------------------------------------------------------

class Emitter {
  handlers = new Map();
  on(name, fn) {
    if (!this.handlers.has(name)) this.handlers.set(name, []);
    this.handlers.get(name).push(fn);
    return this;
  }
  removeListener(name, fn) {
    this.handlers.set(
      name,
      (this.handlers.get(name) ?? []).filter((h) => h !== fn)
    );
    return this;
  }
  emit(name, ...args) {
    for (const h of [...(this.handlers.get(name) ?? [])]) h(...args);
  }
  count(name) {
    return (this.handlers.get(name) ?? []).length;
  }
}

function harness({ jar = [], fetch } = {}) {
  /** manual clock */
  let t = NOW;
  let timers = [];
  let nextId = 1;
  const clock = {
    now: () => t,
    setTimeout: (fn, ms) => {
      const id = nextId++;
      timers.push({ id, at: t + ms, fn });
      return id;
    },
    clearTimeout: (id) => {
      timers = timers.filter((x) => x.id !== id);
    },
    advance(ms) {
      t += ms;
      const due = timers.filter((x) => x.at <= t);
      timers = timers.filter((x) => x.at > t);
      for (const x of due) x.fn();
    },
    pending: () => timers.length
  };

  const cookies = new Emitter();
  cookies.get = async ({ name }) => jar.filter((c) => c.name === name);
  const fetches = [];
  const ses = {
    cookies,
    userAgent: null,
    cleared: 0,
    setUserAgent(ua) {
      this.userAgent = ua;
    },
    permissionHandlers: {},
    setPermissionRequestHandler(fn) {
      this.permissionHandlers.request = fn;
    },
    setPermissionCheckHandler(fn) {
      this.permissionHandlers.check = fn;
    },
    setDevicePermissionHandler(fn) {
      this.permissionHandlers.device = fn;
    },
    async clearStorageData() {
      this.cleared++;
    },
    async fetch(url, init) {
      fetches.push({ url, init });
      return fetch ? fetch(url, init) : { ok: false, status: 500 };
    }
  };
  const partitions = [];
  const session = {
    fromPartition(name) {
      partitions.push(name);
      return ses;
    }
  };

  const windows = [];
  class FakeBrowserWindow extends Emitter {
    constructor(opts) {
      super();
      this.opts = opts;
      this.destroyed = false;
      this.loaded = [];
      this.webContents = new Emitter();
      this.webContents.setUserAgent = (ua) => (this.webContents.ua = ua);
      this.webContents.setWindowOpenHandler = (fn) => (this.openHandler = fn);
      windows.push(this);
    }
    loadURL(url) {
      this.loaded.push(url);
      return Promise.resolve();
    }
    isDestroyed() {
      return this.destroyed;
    }
    destroy() {
      this.destroyed = true;
      this.emit('closed');
    }
    close() {
      this.destroy();
    }
    focus() {
      this.focused = true;
    }
    show() {}
  }

  const saved = [];
  let stored = null;
  const tokenStore = {
    save(token) {
      saved.push(token);
      stored = token;
      return { ok: true, unencrypted: false };
    },
    load: () => stored,
    clear() {
      stored = null;
      this.cleared = (this.cleared ?? 0) + 1;
    },
    info() {
      if (!stored) return null;
      const exp = JSON.parse(
        Buffer.from(stored.split('.')[1], 'base64url')
      ).exp;
      return { exp };
    },
    setStored(token) {
      stored = token;
    }
  };
  const external = [];
  const logs = [];
  const auth = createF1Auth({
    BrowserWindow: FakeBrowserWindow,
    session,
    net: {},
    parentWindow: () => null,
    tokenStore,
    log: (m) => logs.push(m),
    openExternal: (u) => external.push(u),
    platform: 'linux',
    ...clock
  });
  const changed = (cookie, removed = false) =>
    cookies.emit(
      'changed',
      {},
      cookie,
      removed ? 'explicit' : 'inserted',
      removed
    );
  return {
    auth,
    clock,
    ses,
    session,
    partitions,
    windows,
    saved,
    tokenStore,
    external,
    logs,
    fetches,
    changed,
    cookies
  };
}

const navEvent = (url, isMainFrame = true) => {
  const e = { url, isMainFrame, prevented: false };
  e.preventDefault = () => (e.prevented = true);
  return e;
};

describe('denyAllPermissions (R1 finding 1)', () => {
  const fakeSession = () => {
    const h = {};
    return {
      h,
      setPermissionRequestHandler: (fn) => (h.request = fn),
      setPermissionCheckHandler: (fn) => (h.check = fn),
      setDevicePermissionHandler: (fn) => (h.device = fn)
    };
  };

  it('refuses every request, check and device permission', () => {
    const ses = fakeSession();
    const logs = [];
    expect(denyAllPermissions(ses, (m) => logs.push(m))).toBe(true);
    for (const p of [
      'media',
      'geolocation',
      'notifications',
      'clipboard-read',
      'openExternal',
      'fullscreen'
    ]) {
      let granted = null;
      ses.h.request({}, p, (g) => (granted = g), {
        requestingUrl: 'https://f1tv.formula1.com/'
      });
      expect(granted).toBe(false);
      expect(ses.h.check({}, p, 'https://f1tv.formula1.com', {})).toBe(false);
    }
    expect(ses.h.device({ deviceType: 'usb' })).toBe(false);
    expect(logs.some((m) => m.includes('media'))).toBe(true);
    expect(logs.some((m) => m.includes('formula1.com'))).toBe(false);
  });

  it('is a no-op without a session', () => {
    expect(denyAllPermissions(null)).toBe(false);
    expect(denyAllPermissions({})).toBe(false);
  });
});

describe('createF1Auth — A1 cookie flow', () => {
  it('denies every permission on the partition, hidden renewal included', async () => {
    const h = harness();
    void h.auth.renewSilently();
    await flush();
    const { request, check, device } = h.ses.permissionHandlers;
    expect(typeof request).toBe('function');
    let granted = null;
    request({}, 'media', (g) => (granted = g));
    expect(granted).toBe(false);
    expect(check({}, 'media')).toBe(false);
    expect(device({})).toBe(false);
  });

  it('opens a sandboxed window on its own partition and takes a fresh cookie', async () => {
    const h = harness();
    const result = h.auth.signIn();
    await flush();
    expect(h.windows).toHaveLength(1);
    const win = h.windows[0];
    expect(win.opts).toMatchObject({
      width: 560,
      height: 720,
      show: true,
      webPreferences: {
        partition: F1_PARTITION,
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false
      }
    });
    expect(h.partitions.every((p) => p === F1_PARTITION)).toBe(true);
    expect(win.loaded).toEqual([A1_URL]);
    expect(win.webContents.ua).not.toMatch(/electron/i);

    const token = tokenFor(96);
    h.changed({
      name: 'login-session',
      domain: '.formula1.com',
      value: cookieValue(token)
    });
    expect(await result).toEqual({ ok: true });
    expect(h.saved).toEqual([token]);
    expect(win.destroyed).toBe(true);
    expect(h.cookies.count('changed')).toBe(0);
    expect(h.clock.pending()).toBe(0);
    expect(h.logs.join('\n')).not.toContain(token);
  });

  it('uses a still-valid cookie already in the partition without a window', async () => {
    const token = tokenFor(48);
    const h = harness({
      jar: [
        {
          name: 'login-session',
          domain: '.formula1.com',
          value: cookieValue(token)
        }
      ]
    });
    expect(await h.auth.signIn()).toEqual({ ok: true });
    expect(h.windows).toHaveLength(0);
    expect(h.saved).toEqual([token]);
  });

  it('ignores a stale stored cookie, removals and foreign domains', async () => {
    const stale = tokenFor(-1);
    const h = harness({
      jar: [
        {
          name: 'login-session',
          domain: '.formula1.com',
          value: cookieValue(stale)
        }
      ]
    });
    const result = h.auth.signIn();
    await flush();
    expect(h.windows).toHaveLength(1);
    const fresh = tokenFor(96);
    h.changed(
      {
        name: 'login-session',
        domain: '.formula1.com',
        value: cookieValue(fresh)
      },
      true
    );
    h.changed({
      name: 'login-session',
      domain: '.evil.example',
      value: cookieValue(fresh)
    });
    h.changed({
      name: 'other',
      domain: '.formula1.com',
      value: cookieValue(fresh)
    });
    await flush();
    expect(h.saved).toEqual([]);
    h.changed({
      name: 'login-session',
      domain: 'account.formula1.com',
      value: cookieValue(fresh)
    });
    expect(await result).toEqual({ ok: true });
    expect(h.saved).toEqual([fresh]);
  });

  it('resolves cancelled when the user closes the window', async () => {
    const h = harness();
    const result = h.auth.signIn();
    await flush();
    h.windows[0].close();
    expect(await result).toEqual({ ok: false, error: 'cancelled' });
    expect(h.saved).toEqual([]);
    expect(h.cookies.count('changed')).toBe(0);
    expect(h.auth.busy).toBe(false);
  });

  it('runs one sign-in at a time', async () => {
    const h = harness();
    const a = h.auth.signIn();
    const b = h.auth.signIn();
    await flush();
    expect(h.windows).toHaveLength(1);
    h.changed({
      name: 'login-session',
      domain: '.formula1.com',
      value: cookieValue(tokenFor(96))
    });
    expect(await a).toEqual({ ok: true });
    expect(await b).toEqual({ ok: true });
    expect(h.saved).toHaveLength(1);
  });

  it('two sign-ins during a renewal open one window', async () => {
    const h = harness();
    h.tokenStore.setStored(tokenFor(1));
    const renew = h.auth.renewSilently();
    await flush();
    const a = h.auth.signIn();
    const b = h.auth.signIn();
    h.clock.advance(RENEW_TIMEOUT_MS);
    expect(await renew).toBe(false);
    await flush();
    const visible = h.windows.filter((w) => w.opts.show);
    expect(visible).toHaveLength(1);
    h.changed({
      name: 'login-session',
      domain: '.formula1.com',
      value: cookieValue(tokenFor(96))
    });
    expect(await a).toEqual({ ok: true });
    expect(await b).toEqual({ ok: true });
    expect(h.saved).toHaveLength(1);
  });

  it('keeps main-frame navigation on formula1.com and loads popups in place', async () => {
    const h = harness();
    void h.auth.signIn();
    await flush();
    const wc = h.windows[0].webContents;
    const out = navEvent('https://evil.example/phish');
    wc.emit('will-navigate', out);
    expect(out.prevented).toBe(true);
    expect(h.external).toEqual(['https://evil.example/phish']);

    const inside = navEvent('https://consent.formula1.com/x');
    wc.emit('will-navigate', inside);
    expect(inside.prevented).toBe(false);

    const sub = navEvent('https://captcha.example/frame', false);
    wc.emit('will-redirect', sub);
    expect(sub.prevented).toBe(false);

    expect(
      h.windows[0].openHandler({ url: 'https://id.formula1.com/x' })
    ).toEqual({ action: 'deny' });
    expect(h.windows[0].loaded.at(-1)).toBe('https://id.formula1.com/x');
    h.windows[0].openHandler({ url: 'https://elsewhere.example/' });
    expect(h.external.at(-1)).toBe('https://elsewhere.example/');
    h.windows[0].close();
  });

  it('times out an abandoned window', async () => {
    const h = harness();
    const result = h.auth.signIn();
    await flush();
    h.clock.advance(15 * 60_000);
    expect(await result).toEqual({ ok: false, error: 'timeout' });
    expect(h.windows[0].destroyed).toBe(true);
  });
});

describe('tokenNoncesMatch (R1 #10)', () => {
  it('passes a missing or undecodable claim, rejects any other nonce', () => {
    expect(tokenNoncesMatch({ access_token: jwt({ a: 1 }) }, 'n1')).toBe(true);
    expect(tokenNoncesMatch({ id_token: 'junk' }, 'n1')).toBe(true);
    expect(tokenNoncesMatch(null, 'n1')).toBe(true);
    expect(
      tokenNoncesMatch(
        { access_token: jwt({ nonce: 'n1' }), id_token: jwt({ nonce: 'n1' }) },
        'n1'
      )
    ).toBe(true);
    expect(tokenNoncesMatch({ id_token: jwt({ nonce: 'n2' }) }, 'n1')).toBe(
      false
    );
    expect(
      tokenNoncesMatch(
        { access_token: jwt({ nonce: 'n1' }), id_token: jwt({ nonce: 'x' }) },
        'n1'
      )
    ).toBe(false);
    expect(tokenNoncesMatch({ id_token: jwt({ nonce: 7 }) }, 'n1')).toBe(false);
    expect(tokenNoncesMatch({ id_token: jwt({ nonce: 'n1' }) }, '')).toBe(
      false
    );
  });
});

describe('createF1Auth — A2 PKCE fallback', () => {
  const script = 'x={davinci:{clientId:"cid-1",acrValues:"pol-1"}}';

  function a2Harness(accessTokenPayload) {
    return harness({
      fetch: async (url) => {
        if (url === CONFIG_SCRIPT_URL)
          return { ok: true, status: 200, text: async () => script };
        if (url === TOKEN_URL) {
          return {
            ok: true,
            status: 200,
            json: async () => ({ access_token: jwt(accessTokenPayload) })
          };
        }
        return { ok: false, status: 404 };
      }
    });
  }

  it('runs PKCE 20 s after the signed-in landing when no cookie came', async () => {
    const sub = tokenFor(96);
    const h = a2Harness({ subscriptionToken: sub });
    const result = h.auth.signIn();
    await flush();
    const win = h.windows[0];
    win.webContents.emit('did-navigate', {}, 'https://f1tv.formula1.com/');
    h.clock.advance(A2_GRACE_MS - 1);
    await flush();
    expect(h.fetches).toHaveLength(0);
    h.clock.advance(1);
    await flush();
    expect(h.fetches[0].url).toBe(CONFIG_SCRIPT_URL);
    const authorize = new URL(win.loaded.at(-1));
    expect(authorize.origin + authorize.pathname).toBe(
      'https://id.formula1.com/as/authorize'
    );
    expect(authorize.searchParams.get('client_id')).toBe('cid-1');
    expect(authorize.searchParams.get('acr_values')).toBe('pol-1');
    const state = authorize.searchParams.get('state');

    // F1's own OAuth response (another state) is left alone
    const foreign = navEvent(
      'https://account.formula1.com/?code=theirs&state=other#//login/'
    );
    win.webContents.emit('will-redirect', foreign);
    expect(foreign.prevented).toBe(false);

    const ours = navEvent(
      `https://account.formula1.com/?code=ours&state=${state}#//login/`
    );
    win.webContents.emit('will-redirect', ours);
    expect(ours.prevented).toBe(true);
    expect(await result).toEqual({ ok: true });
    expect(h.saved).toEqual([sub]);

    const tokenCall = h.fetches.find((f) => f.url === TOKEN_URL);
    const body = new URLSearchParams(tokenCall.init.body);
    expect(body.get('code')).toBe('ours');
    expect(body.get('redirect_uri')).toBe(DEFAULT_REDIRECT_URI);
    expect(codeChallenge(body.get('code_verifier'))).toBe(
      authorize.searchParams.get('code_challenge')
    );
    expect(h.logs.join('\n')).not.toContain('ours');
  });

  it('fails cleanly when the access token has no subscription token', async () => {
    const h = a2Harness({ sub: 'someone' });
    const result = h.auth.signIn();
    await flush();
    const win = h.windows[0];
    win.webContents.emit('did-navigate', {}, 'https://f1tv.formula1.com/');
    h.clock.advance(A2_GRACE_MS);
    await flush();
    const state = new URL(win.loaded.at(-1)).searchParams.get('state');
    win.webContents.emit(
      'will-navigate',
      navEvent(`https://account.formula1.com/#//login/?code=c&state=${state}`)
    );
    expect(await result).toEqual({ ok: false, error: 'sign-in-failed' });
    expect(h.saved).toEqual([]);
  });

  /** A2 up to our authorization response; `makeBody(nonce)` gets the authorize URL's nonce. */
  async function a2WithNonce(makeBody) {
    let nonce = '';
    const h = harness({
      fetch: async (url) => {
        if (url === CONFIG_SCRIPT_URL)
          return { ok: true, status: 200, text: async () => script };
        if (url === TOKEN_URL)
          return { ok: true, status: 200, json: async () => makeBody(nonce) };
        return { ok: false, status: 404 };
      }
    });
    const result = h.auth.signIn();
    await flush();
    const win = h.windows[0];
    win.webContents.emit('did-navigate', {}, 'https://f1tv.formula1.com/');
    h.clock.advance(A2_GRACE_MS);
    await flush();
    const authorize = new URL(win.loaded.at(-1));
    nonce = authorize.searchParams.get('nonce') ?? '';
    expect(nonce.length).toBeGreaterThan(20);
    const state = authorize.searchParams.get('state');
    win.webContents.emit(
      'will-redirect',
      navEvent(`https://account.formula1.com/?code=c&state=${state}#//login/`)
    );
    return { h, result: await result };
  }

  it('rejects an id_token whose nonce is not ours (R1 #10)', async () => {
    const sub = tokenFor(96);
    const { h, result } = await a2WithNonce(() => ({
      access_token: jwt({ subscriptionToken: sub }),
      id_token: jwt({ sub: 'x', nonce: 'replayed-nonce' })
    }));
    expect(result).toEqual({ ok: false, error: 'sign-in-failed' });
    expect(h.saved).toEqual([]);
    expect(h.logs.join('\n')).toContain('nonce did not match');
    expect(h.logs.join('\n')).not.toContain('replayed-nonce');
  });

  it('a late cookie during A2 still wins', async () => {
    const h = a2Harness({ sub: 'x' });
    const result = h.auth.signIn();
    await flush();
    h.windows[0].webContents.emit(
      'did-navigate',
      {},
      'https://f1tv.formula1.com/'
    );
    h.clock.advance(A2_GRACE_MS);
    await flush();
    const token = tokenFor(90);
    h.changed({
      name: 'login-session',
      domain: '.formula1.com',
      value: cookieValue(token)
    });
    expect(await result).toEqual({ ok: true });
    expect(h.saved).toEqual([token]);
  });
});

describe('createF1Auth — renewal, paste, sign-out', () => {
  it('renews only with a newer token, in a hidden window', async () => {
    const current = tokenFor(24);
    const h = harness({
      jar: [
        {
          name: 'login-session',
          domain: '.formula1.com',
          value: cookieValue(current)
        }
      ]
    });
    h.tokenStore.setStored(current);
    const result = h.auth.renewSilently();
    await flush();
    // the same (still valid) cookie does not count as a renewal
    expect(h.windows).toHaveLength(1);
    expect(h.windows[0].opts.show).toBe(false);
    expect(h.windows[0].opts.parent).toBeUndefined();
    h.changed({
      name: 'login-session',
      domain: '.formula1.com',
      value: cookieValue(current)
    });
    await flush();
    expect(h.saved).toEqual([]);
    // background renewal never opens the browser
    h.windows[0].webContents.emit(
      'will-navigate',
      navEvent('https://evil.example/')
    );
    expect(h.external).toEqual([]);

    const newer = tokenFor(96);
    h.changed({
      name: 'login-session',
      domain: '.formula1.com',
      value: cookieValue(newer)
    });
    expect(await result).toBe(true);
    expect(h.saved).toEqual([newer]);
  });

  it('gives up after 60 s', async () => {
    const h = harness();
    h.tokenStore.setStored(tokenFor(1));
    const result = h.auth.renewSilently();
    await flush();
    h.clock.advance(RENEW_TIMEOUT_MS);
    expect(await result).toBe(false);
    expect(h.windows[0].destroyed).toBe(true);
  });

  it('pasteToken accepts a JWT or cookie value with a future exp', () => {
    const h = harness();
    const token = tokenFor(10);
    expect(h.auth.pasteToken(` ${token} `)).toEqual({ ok: true });
    expect(h.auth.pasteToken(cookieValue(token))).toEqual({ ok: true });
    expect(h.saved).toEqual([token, token]);
    expect(h.auth.pasteToken(tokenFor(-1))).toEqual({
      ok: false,
      error: 'invalid-token'
    });
    expect(h.auth.pasteToken('password123')).toEqual({
      ok: false,
      error: 'invalid-token'
    });
  });

  it('signOut clears the store and the partition and ends a running sign-in', async () => {
    const h = harness();
    h.tokenStore.setStored(tokenFor(10));
    const running = h.auth.signIn();
    await flush();
    expect(await h.auth.signOut()).toEqual({ ok: true });
    expect(await running).toEqual({ ok: false, error: 'cancelled' });
    expect(h.tokenStore.load()).toBeNull();
    expect(h.ses.cleared).toBe(1);
  });
});

describe('createF1Auth — HTTP refresh first (session-refresh.mjs)', () => {
  const CONFIG_FIXTURE = readFileSync(
    join(import.meta.dir, 'fixtures', 'account-config.txt'),
    'utf8'
  );
  const REFRESH =
    'https://services.prd3.contentdirect.tv/Subscriber/RefreshSession';
  const RETRIEVE =
    'https://api.formula1.com/v1/account/Subscriber/RetrieveSubscriber';
  const SESSION = 'csg-session-abc';
  /** A token issued `ageH` hours ago, valid `leftH` more hours, with a SessionId. */
  const sessionToken = (leftH, ageH = 30) =>
    tokenFor(leftH, { iat: NOW / 1000 - ageH * 3600, SessionId: SESSION });

  /** F1 over HTTP: `refreshStatus` for RefreshSession, `next` from RetrieveSubscriber. */
  function httpHarness({ next, refreshStatus = 200, onRetrieve } = {}) {
    return harness({
      fetch: async (url) => {
        if (url === CONFIG_SCRIPT_URL)
          return new Response(CONFIG_FIXTURE, { status: 200 });
        if (url === REFRESH)
          return new Response(JSON.stringify({ SessionId: 'csg-new' }), {
            status: refreshStatus
          });
        if (url === RETRIEVE) {
          await onRetrieve?.();
          return new Response(
            JSON.stringify({ data: { subscriptionToken: next } }),
            { status: 200 }
          );
        }
        return new Response('', { status: 404 });
      }
    });
  }

  it('renewSilently stores a newer token from HTTP without any window', async () => {
    const next = sessionToken(96, 0);
    const h = httpHarness({ next });
    h.tokenStore.setStored(sessionToken(2));
    expect(await h.auth.renewSilently()).toBe(true);
    expect(h.windows).toHaveLength(0);
    expect(h.saved).toEqual([next]);
    expect(h.fetches.map((f) => f.url)).toEqual([
      CONFIG_SCRIPT_URL,
      REFRESH,
      RETRIEVE
    ]);
    // anonymous, on the F1 partition's session
    expect(h.partitions.every((p) => p === F1_PARTITION)).toBe(true);
    expect(h.fetches.every((f) => f.init.credentials === 'omit')).toBe(true);
    const logs = h.logs.join('\n');
    expect(logs).toContain('token renewed over HTTP');
    expect(logs).not.toContain(SESSION);
    expect(logs).not.toContain('csg-new');
    expect(logs).not.toContain('TEST_APIKEY');
    expect(logs).not.toMatch(/eyJ[\w-]+\./);
  });

  it('falls back to the hidden window when HTTP fails', async () => {
    const h = httpHarness({ next: sessionToken(96, 0), refreshStatus: 401 });
    h.tokenStore.setStored(sessionToken(2));
    const result = h.auth.renewSilently();
    for (let i = 0; i < 4; i++) await flush();
    expect(h.saved).toEqual([]);
    expect(h.windows).toHaveLength(1);
    expect(h.windows[0].opts.show).toBe(false);
    expect(h.logs.join('\n')).toContain('refresh-rejected');
    const newer = tokenFor(120);
    h.changed({
      name: 'login-session',
      domain: '.formula1.com',
      value: cookieValue(newer)
    });
    expect(await result).toBe(true);
    expect(h.saved).toEqual([newer]);
  });

  it('forces the HTTP refresh only when the token runs out before neededUntil', async () => {
    const next = sessionToken(96, 0);
    // a young token (2 h old) that lasts past neededUntil: not due → window
    const h = httpHarness({ next });
    h.tokenStore.setStored(sessionToken(48, 2));
    void h.auth.renewSilently({ neededUntil: NOW + 24 * 3600e3 });
    for (let i = 0; i < 4; i++) await flush();
    expect(h.fetches).toHaveLength(0);
    expect(h.windows).toHaveLength(1);
    // the same token, needed past its expiry: forced over HTTP
    const h2 = httpHarness({ next });
    h2.tokenStore.setStored(sessionToken(48, 2));
    expect(
      await h2.auth.renewSilently({ neededUntil: NOW + 72 * 3600e3 })
    ).toBe(true);
    expect(h2.windows).toHaveLength(0);
    expect(h2.saved).toEqual([next]);
  });

  it('refreshOverHttp: daily, HTTP only, never a window', async () => {
    const next = sessionToken(96, 0);
    const young = httpHarness({ next });
    young.tokenStore.setStored(sessionToken(60, 5));
    expect(await young.auth.refreshOverHttp()).toEqual({
      ok: false,
      error: 'not-due'
    });
    expect(young.fetches).toHaveLength(0);

    const old = httpHarness({ next });
    old.tokenStore.setStored(sessionToken(60, 25));
    expect(await old.auth.refreshOverHttp()).toEqual({ ok: true });
    expect(old.saved).toEqual([next]);

    const failing = httpHarness({ next, refreshStatus: 500 });
    failing.tokenStore.setStored(sessionToken(60, 25));
    expect(await failing.auth.refreshOverHttp()).toEqual({
      ok: false,
      error: 'refresh-failed'
    });
    await flush();
    expect(failing.windows).toHaveLength(0);
    expect(failing.saved).toEqual([]);

    const signedOut = httpHarness({ next });
    expect(await signedOut.auth.refreshOverHttp()).toEqual({
      ok: false,
      error: 'signed-out'
    });
    expect(signedOut.fetches).toHaveLength(0);
  });

  it('does not store a token that arrives after sign-out', async () => {
    /** @type {any} */
    let h = null;
    h = httpHarness({
      next: sessionToken(96, 0),
      onRetrieve: async () => {
        await h.auth.signOut();
      }
    });
    h.tokenStore.setStored(sessionToken(2));
    expect(await h.auth.renewSilently()).toBe(false);
    expect(h.saved).toEqual([]);
    expect(h.tokenStore.load()).toBeNull();
    expect(h.windows).toHaveLength(0);
  });

  it('does not store a token that is not newer than the stored one', async () => {
    const h = httpHarness({ next: sessionToken(50, 0) });
    h.tokenStore.setStored(sessionToken(50));
    expect(await h.auth.refreshOverHttp({ force: true })).toEqual({
      ok: false,
      error: 'not-newer'
    });
    expect(h.saved).toEqual([]);
  });
});
