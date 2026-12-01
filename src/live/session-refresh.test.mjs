import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  ACCOUNT_CONFIG_TTL_MS,
  ACCOUNT_CONFIG_URL,
  REFRESH_ERRORS,
  createMemoryConfigCache,
  fetchAccountConfig,
  joinUrl,
  parseAccountConfig,
  refreshDue,
  refreshSubscriptionToken,
  sessionIdFromToken
} from './session-refresh.mjs';

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

const FIXTURE = readFileSync(
  join(import.meta.dir, 'fixtures', 'account-config.txt'),
  'utf8'
);
const SCRIPT = `!function(){var a={davinci:{clientId:"c"}};fom.config.envConstant=function(e){"use strict";return{${FIXTURE.trim()}}}}();`;

const NOW = Date.UTC(2026, 11, 3, 12, 0, 0);
const HOUR = 3600 * 1000;
const SESSION = 'csg-session-old-6f1d';
const NEW_SESSION = 'csg-session-new-9a2c';

const b64u = (v) => Buffer.from(JSON.stringify(v)).toString('base64url');
const jwt = (payload) => `${b64u({ alg: 'RS256' })}.${b64u(payload)}.sig`;
/** A token issued `ageH` hours ago, valid for `leftH` more hours. */
const tokenOf = ({ ageH = 30, leftH = 66, session = SESSION, ...extra } = {}) =>
  jwt({
    iat: (NOW - ageH * HOUR) / 1000,
    exp: (NOW + leftH * HOUR) / 1000,
    ents: [{ ent: 'REG' }],
    ...(session ? { SessionId: session } : {}),
    ...extra
  });

const CONFIG = {
  apikey: 'TEST_APIKEY',
  apiURL: 'https://api.formula1.com/v1/account',
  CSGApi: 'https://services.prd3.contentdirect.tv/',
  systemId: '60a9ad84-e93d-480f-80d6-af37494f2e22',
  distributionChannel: 'd861e38f-05ea-4063-8776-a7e2b6d885a4'
};
const REFRESH_URL =
  'https://services.prd3.contentdirect.tv/Subscriber/RefreshSession';
const RETRIEVE_URL =
  'https://api.formula1.com/v1/account/Subscriber/RetrieveSubscriber';

const json = (status, body) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' }
  });

/**
 * A fake F1: `routes[url]` is a function (init) → Response (or throws).
 * Records every call.
 */
function fakeFetch(routes) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, init });
    const route = routes[url];
    if (!route) return new Response('nope', { status: 404 });
    return route(init);
  };
  return { fetchImpl, calls };
}

function happyRoutes({ newToken, script = SCRIPT } = {}) {
  return {
    [ACCOUNT_CONFIG_URL]: () => new Response(script, { status: 200 }),
    [REFRESH_URL]: () => json(200, { SessionId: NEW_SESSION, Fault: null }),
    [RETRIEVE_URL]: () =>
      json(200, {
        data: {
          subscriptionToken: newToken,
          FirstName: 'Private',
          Email: 'private@example.com'
        }
      })
  };
}

const logger = () => {
  const lines = [];
  return { lines, log: (m) => lines.push(m) };
};

const SECRETS = [SESSION, NEW_SESSION, 'TEST_APIKEY', 'private@example.com'];
const expectNoSecrets = (lines, extra = []) => {
  const text = lines.join('\n');
  for (const s of [...SECRETS, ...extra]) expect(text).not.toContain(s);
  expect(text).not.toMatch(/eyJ[\w-]+\.[\w-]+/);
};

// ---------------------------------------------------------------------------
// config
// ---------------------------------------------------------------------------

describe('parseAccountConfig', () => {
  it('reads the top-level ENV_CONST fields from the fixture', () => {
    expect(parseAccountConfig(FIXTURE)).toEqual(CONFIG);
    // inside the whole script too, and nested apiKey values never win
    expect(parseAccountConfig(SCRIPT)).toEqual(CONFIG);
    expect(FIXTURE).toContain('apiKey:"TEST_NESTED_APIKEY"');
  });

  it('fails when a required field is missing', () => {
    for (const field of ['apikey', 'apiURL', 'CSGApi', 'systemId']) {
      const broken = FIXTURE.replace(new RegExp(`\\b${field}:"[^"]*",`), '');
      expect(broken).not.toBe(FIXTURE);
      expect(parseAccountConfig(broken)).toBeNull();
    }
    expect(parseAccountConfig('nothing here')).toBeNull();
    expect(parseAccountConfig(undefined)).toBeNull();
  });

  it('falls back from distributionChannel to channelId', () => {
    const noDc = FIXTURE.replace(/\bdistributionChannel:"[^"]*",/, '');
    expect(parseAccountConfig(noDc)?.distributionChannel).toBe(
      'd861e38f-05ea-4063-8776-a7e2b6d885a4'
    );
    const neither = noDc.replace(/\bchannelId:"[^"]*",/, '');
    expect(parseAccountConfig(neither)).toBeNull();
  });

  it('ignores a field only present in a nested object', () => {
    const script =
      'ENV_CONST:{apiURL:"https://api.formula1.com/v1/account",CSGApi:"https://services.prd3.contentdirect.tv/",systemId:"s",distributionChannel:"d",inner:{apikey:"NESTED"}}';
    expect(parseAccountConfig(script)).toBeNull();
    expect(
      parseAccountConfig(script.replace('inner:{', 'apikey:"TOP",inner:{'))
        ?.apikey
    ).toBe('TOP');
  });

  it('handles quoted keys, escapes, expressions and string commas', () => {
    const script =
      'ENV_CONST:{"apikey":"k\\u0031",note:"a,apikey:\\"x\\"",x:"a"+b,f:fn(1,{y:2}),' +
      'apiURL:"https:\\/\\/api.formula1.com\\/v1\\/account",CSGApi:\'https://services.prd3.contentdirect.tv/\',' +
      'systemId:"s",distributionChannel:"d"}';
    expect(parseAccountConfig(script)).toEqual({
      apikey: 'k1',
      apiURL: 'https://api.formula1.com/v1/account',
      CSGApi: 'https://services.prd3.contentdirect.tv/',
      systemId: 's',
      distributionChannel: 'd'
    });
  });

  it('pins the endpoints to F1 and CSG over https', () => {
    const swap = (from, to) => parseAccountConfig(FIXTURE.replace(from, to));
    expect(
      swap('apiURL:"https://api.formula1.com', 'apiURL:"https://evil.example')
    ).toBeNull();
    expect(
      swap(
        'apiURL:"https://api.formula1.com',
        'apiURL:"https://api.formula1.com.evil.example'
      )
    ).toBeNull();
    expect(
      swap(
        'apiURL:"https://api.formula1.com',
        'apiURL:"http://api.formula1.com'
      )
    ).toBeNull();
    expect(
      swap(
        'CSGApi:"https://services.prd3.contentdirect.tv/',
        'CSGApi:"https://services.example/'
      )
    ).toBeNull();
  });

  it('takes the first complete ENV_CONST', () => {
    const script = `ENV_CONST:{apikey:"dev"},${FIXTURE}`;
    expect(parseAccountConfig(script)?.apikey).toBe('TEST_APIKEY');
  });
});

describe('fetchAccountConfig', () => {
  it('fetches anonymously, caches 24 h, refetches after', async () => {
    const { fetchImpl, calls } = fakeFetch(happyRoutes());
    const cache = createMemoryConfigCache();
    let t = NOW;
    const now = () => t;
    expect(await fetchAccountConfig({ fetchImpl, now, cache })).toEqual({
      ok: true,
      config: CONFIG
    });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(ACCOUNT_CONFIG_URL);
    expect(calls[0].init.credentials).toBe('omit');
    t += ACCOUNT_CONFIG_TTL_MS - 1;
    await fetchAccountConfig({ fetchImpl, now, cache });
    expect(calls).toHaveLength(1);
    t += 1;
    await fetchAccountConfig({ fetchImpl, now, cache });
    expect(calls).toHaveLength(2);
  });

  it('re-validates a cached entry and does not cache failures', async () => {
    const cache = createMemoryConfigCache();
    cache.set({
      config: { ...CONFIG, CSGApi: 'https://evil.example/' },
      fetchedAt: NOW
    });
    const bad = fakeFetch({
      [ACCOUNT_CONFIG_URL]: () => new Response('no config', { status: 200 })
    });
    expect(
      await fetchAccountConfig({
        fetchImpl: bad.fetchImpl,
        now: () => NOW,
        cache
      })
    ).toEqual({ ok: false, error: 'config' });
    expect(bad.calls).toHaveLength(1);
    const down = fakeFetch({
      [ACCOUNT_CONFIG_URL]: () => new Response('', { status: 503 })
    });
    expect(
      await fetchAccountConfig({
        fetchImpl: down.fetchImpl,
        now: () => NOW,
        cache
      })
    ).toEqual({ ok: false, error: 'config' });
    const offline = await fetchAccountConfig({
      fetchImpl: async () => {
        throw new TypeError('fetch failed');
      },
      now: () => NOW,
      cache
    });
    expect(offline).toEqual({ ok: false, error: 'network' });
    // the bad entry was never replaced by a failure
    expect(cache.get()?.config.CSGApi).toBe('https://evil.example/');
  });
});

// ---------------------------------------------------------------------------
// pure helpers
// ---------------------------------------------------------------------------

describe('helpers', () => {
  it('joins paths onto a base with or without a trailing slash', () => {
    expect(joinUrl('https://a.formula1.com/v1/account', 'Subscriber/X')).toBe(
      'https://a.formula1.com/v1/account/Subscriber/X'
    );
    expect(joinUrl('https://a.formula1.com/v1/account/', '/Subscriber/X')).toBe(
      'https://a.formula1.com/v1/account/Subscriber/X'
    );
    expect(
      joinUrl('https://services.prd3.contentdirect.tv', 'Subscriber/R')
    ).toBe('https://services.prd3.contentdirect.tv/Subscriber/R');
  });

  it('reads the SessionId claim', () => {
    expect(sessionIdFromToken(tokenOf())).toBe(SESSION);
    expect(sessionIdFromToken(tokenOf({ session: null }))).toBeNull();
    expect(sessionIdFromToken(tokenOf({ session: 'a\r\nb' }))).toBeNull();
    expect(sessionIdFromToken('not a jwt')).toBeNull();
  });

  it('is due from 24 h after iat (or without iat)', () => {
    expect(refreshDue(tokenOf({ ageH: 23.9 }), NOW)).toBe(false);
    expect(refreshDue(tokenOf({ ageH: 24 }), NOW)).toBe(true);
    expect(
      refreshDue(jwt({ exp: NOW / 1000 + 3600, SessionId: 's' }), NOW)
    ).toBe(true);
  });

  it('lists every error code', () => {
    expect([...REFRESH_ERRORS].sort()).toEqual(
      [
        'not-due',
        'no-session-id',
        'no-subscription',
        'config',
        'refresh-rejected',
        'refresh-failed',
        'retrieve-failed',
        'no-token',
        'not-newer',
        'network',
        'timeout'
      ].sort()
    );
  });
});

// ---------------------------------------------------------------------------
// refreshSubscriptionToken
// ---------------------------------------------------------------------------

describe('refreshSubscriptionToken', () => {
  // 30 Nov real test (free REG account, SubscriptionStatus 'inactive'):
  // RefreshSession answered, but RetrieveSubscriber returned no token, and
  // the hidden-window renewal after it failed too. A free account never
  // takes the HTTP route: no request at all, the window / tab path renews it.
  it('a token without an active F1 TV subscription makes no request', async () => {
    const calls = [];
    const fetchImpl = async (url) => {
      calls.push(String(url));
      throw new Error('must not be called');
    };
    const r = await refreshSubscriptionToken({
      token: tokenOf({ SubscriptionStatus: 'inactive' }),
      fetchImpl,
      now: () => NOW,
      force: true,
      config: CONFIG
    });
    expect(r).toEqual({ ok: false, error: 'no-subscription' });
    expect(calls).toEqual([]);
  });

  it('runs config → RefreshSession → RetrieveSubscriber with the exact requests', async () => {
    const newToken = tokenOf({ ageH: 0, leftH: 96, session: NEW_SESSION });
    const { fetchImpl, calls } = fakeFetch(happyRoutes({ newToken }));
    const { lines, log } = logger();
    const result = await refreshSubscriptionToken({
      token: tokenOf(),
      fetchImpl,
      now: () => NOW,
      log
    });
    expect(result).toEqual({
      ok: true,
      token: newToken,
      iat: NOW / 1000,
      exp: (NOW + 96 * HOUR) / 1000
    });
    expect(calls.map((c) => c.url)).toEqual([
      ACCOUNT_CONFIG_URL,
      REFRESH_URL,
      RETRIEVE_URL
    ]);
    const [, refresh, retrieve] = calls;
    expect(refresh.init.method).toBe('POST');
    expect(refresh.init.headers).toEqual({
      'CD-SessionId': SESSION,
      'CD-SystemId': CONFIG.systemId,
      'CD-DistributionChannel': CONFIG.distributionChannel,
      'CD-DeviceType': '2',
      'CD-Language': 'en-GB',
      'Content-Type': 'application/json; charset=UTF-8',
      Accept: 'application/json'
    });
    expect(JSON.parse(refresh.init.body)).toEqual({
      RequireAuthenticatedSession: true
    });
    expect(retrieve.init.method).toBe('POST');
    expect(retrieve.init.headers).toEqual({
      apiKey: 'TEST_APIKEY',
      'CD-SessionId': NEW_SESSION,
      'CD-SystemId': CONFIG.systemId,
      'CD-Language': 'en-GB',
      'Content-Type': 'application/json',
      Accept: 'application/json'
    });
    expect(retrieve.init.body).toBe('{}');
    for (const c of calls) {
      expect(c.init.credentials).toBe('omit');
      expect(c.init.redirect).toBe('error');
      expect(c.init.signal).toBeInstanceOf(AbortSignal);
    }
    expectNoSecrets(lines);
    expect(lines.join('\n')).toContain('token refreshed over HTTP');
  });

  it('uses a given config without fetching the script', async () => {
    const newToken = tokenOf({ ageH: 0, leftH: 96 });
    const { fetchImpl, calls } = fakeFetch(happyRoutes({ newToken }));
    const r = await refreshSubscriptionToken({
      token: tokenOf(),
      fetchImpl,
      now: () => NOW,
      config: { ...CONFIG, CSGApi: 'https://services.prd3.contentdirect.tv' }
    });
    expect(r.ok).toBe(true);
    expect(calls.map((c) => c.url)).toEqual([REFRESH_URL, RETRIEVE_URL]);
    // an invalid given config is `config`, never a request
    const none = fakeFetch(happyRoutes({ newToken }));
    expect(
      await refreshSubscriptionToken({
        token: tokenOf(),
        fetchImpl: none.fetchImpl,
        now: () => NOW,
        config: { ...CONFIG, apiURL: 'https://evil.example/v1' }
      })
    ).toEqual({ ok: false, error: 'config' });
    expect(none.calls).toHaveLength(0);
  });

  it('is not due for a token younger than 24 h unless forced', async () => {
    const newToken = tokenOf({ ageH: 0, leftH: 96 });
    const { fetchImpl, calls } = fakeFetch(happyRoutes({ newToken }));
    const young = tokenOf({ ageH: 2 });
    expect(
      await refreshSubscriptionToken({
        token: young,
        fetchImpl,
        now: () => NOW
      })
    ).toEqual({ ok: false, error: 'not-due' });
    expect(calls).toHaveLength(0);
    expect(
      await refreshSubscriptionToken({
        token: young,
        fetchImpl,
        now: () => NOW,
        minAgeMs: HOUR
      })
    ).toMatchObject({ ok: true });
    const forced = await refreshSubscriptionToken({
      token: young,
      fetchImpl,
      now: () => NOW,
      force: true
    });
    expect(forced).toMatchObject({ ok: true, token: newToken });
  });

  it('needs a SessionId claim (checked before any request)', async () => {
    const { fetchImpl, calls } = fakeFetch(happyRoutes());
    for (const token of [tokenOf({ session: null }), 'garbage', undefined]) {
      expect(
        await refreshSubscriptionToken({
          token,
          fetchImpl,
          now: () => NOW,
          force: true
        })
      ).toEqual({ ok: false, error: 'no-session-id' });
    }
    expect(calls).toHaveLength(0);
  });

  it('maps every failure to its error', async () => {
    const newToken = tokenOf({ ageH: 0, leftH: 96 });
    const cases = [
      [
        { [ACCOUNT_CONFIG_URL]: () => new Response('x', { status: 200 }) },
        'config'
      ],
      [{ [REFRESH_URL]: () => json(401, { Fault: {} }) }, 'refresh-rejected'],
      [{ [REFRESH_URL]: () => json(403, {}) }, 'refresh-rejected'],
      [{ [REFRESH_URL]: () => json(500, {}) }, 'refresh-failed'],
      [
        { [REFRESH_URL]: () => json(200, { Fault: { Code: 1 } }) },
        'refresh-failed'
      ],
      [
        { [REFRESH_URL]: () => new Response('<html>', { status: 200 }) },
        'refresh-failed'
      ],
      [{ [RETRIEVE_URL]: () => json(401, {}) }, 'retrieve-failed'],
      [{ [RETRIEVE_URL]: () => json(502, {}) }, 'retrieve-failed'],
      [{ [RETRIEVE_URL]: () => json(200, { data: {} }) }, 'no-token'],
      [
        {
          [RETRIEVE_URL]: () =>
            json(200, { data: { subscriptionToken: 'x.y' } })
        },
        'no-token'
      ],
      [
        {
          [RETRIEVE_URL]: () => {
            throw new TypeError(`fetch failed for ${NEW_SESSION} TEST_APIKEY`);
          }
        },
        'network'
      ],
      [
        {
          [REFRESH_URL]: () => {
            throw new TypeError(`connect ECONNREFUSED ${SESSION}`);
          }
        },
        'network'
      ]
    ];
    for (const [override, error] of cases) {
      const { fetchImpl } = fakeFetch({
        ...happyRoutes({ newToken }),
        ...override
      });
      const { lines, log } = logger();
      const r = await refreshSubscriptionToken({
        token: tokenOf(),
        fetchImpl,
        now: () => NOW,
        log
      });
      expect({ error, r }).toEqual({ error, r: { ok: false, error } });
      expectNoSecrets(lines);
    }
  });

  it('accepts only a later expiry', async () => {
    for (const leftH of [66, 10]) {
      const { fetchImpl } = fakeFetch(
        happyRoutes({ newToken: tokenOf({ ageH: 0, leftH }) })
      );
      expect(
        await refreshSubscriptionToken({
          token: tokenOf(),
          fetchImpl,
          now: () => NOW
        })
      ).toEqual({ ok: false, error: 'not-newer' });
    }
  });

  it('times out a hung request (headers or body) after timeoutMs', async () => {
    const hang = (init) =>
      new Promise((_, reject) => {
        init.signal?.addEventListener('abort', () =>
          reject(new DOMException('aborted', 'AbortError'))
        );
      });
    const newToken = tokenOf({ ageH: 0, leftH: 96 });
    // headers never arrive (and the fake honours abort)
    let aborted = false;
    const headers = fakeFetch({
      ...happyRoutes({ newToken }),
      [REFRESH_URL]: (init) => {
        init.signal.addEventListener('abort', () => (aborted = true));
        return hang(init);
      }
    });
    const started = Date.now();
    expect(
      await refreshSubscriptionToken({
        token: tokenOf(),
        fetchImpl: headers.fetchImpl,
        now: () => NOW,
        timeoutMs: 30
      })
    ).toEqual({ ok: false, error: 'timeout' });
    expect(aborted).toBe(true);
    // body never finishes, from a fetch that ignores the signal
    const body = fakeFetch({
      ...happyRoutes({ newToken }),
      [RETRIEVE_URL]: () => ({
        ok: true,
        status: 200,
        json: () => new Promise(() => {})
      })
    });
    expect(
      await refreshSubscriptionToken({
        token: tokenOf(),
        fetchImpl: body.fetchImpl,
        now: () => NOW,
        timeoutMs: 30
      })
    ).toEqual({ ok: false, error: 'timeout' });
    // the config script too
    const script = fakeFetch({ [ACCOUNT_CONFIG_URL]: (init) => hang(init) });
    expect(
      await refreshSubscriptionToken({
        token: tokenOf(),
        fetchImpl: script.fetchImpl,
        now: () => NOW,
        timeoutMs: 30
      })
    ).toEqual({ ok: false, error: 'timeout' });
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it('drops a cached config whose endpoint is gone (404)', async () => {
    const cache = createMemoryConfigCache();
    const { fetchImpl } = fakeFetch({
      ...happyRoutes(),
      [REFRESH_URL]: () => new Response('', { status: 404 })
    });
    expect(
      await refreshSubscriptionToken({
        token: tokenOf(),
        fetchImpl,
        now: () => NOW,
        cache
      })
    ).toEqual({ ok: false, error: 'refresh-failed' });
    expect(cache.get()).toBeNull();
  });

  it('works without Buffer (browser / extension)', async () => {
    const newToken = tokenOf({ ageH: 0, leftH: 96 });
    const oldToken = tokenOf();
    const { fetchImpl } = fakeFetch(happyRoutes({ newToken }));
    const saved = globalThis.Buffer;
    let r;
    try {
      delete globalThis.Buffer;
      expect(globalThis.Buffer).toBeUndefined();
      r = await refreshSubscriptionToken({
        token: oldToken,
        fetchImpl,
        now: () => NOW
      });
    } finally {
      globalThis.Buffer = saved;
    }
    expect(r).toMatchObject({ ok: true, token: newToken });
  });
});
