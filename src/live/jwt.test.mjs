import { describe, expect, it } from 'bun:test';
import {
  createJwksCache,
  decodeJwtPayload,
  isUsable,
  looksLikeJwt,
  parsePastedToken,
  tokenFromLoginSessionCookie,
  tokenInfo,
  verifyRs256
} from './jwt.mjs';

const b64u = (value) =>
  Buffer.from(typeof value === 'string' ? value : JSON.stringify(value), 'utf8')
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');

/** Unsigned test JWT (the signature segment is junk). */
function makeJwt(payload, header = { alg: 'RS256', typ: 'JWT' }) {
  return `${b64u(header)}.${b64u(payload)}.c2ln`;
}

const NOW = Date.UTC(2026, 11, 3, 12, 0, 0);
const NOW_S = NOW / 1000;

describe('decodeJwtPayload / tokenInfo', () => {
  it('decodes UTF-8 claims and summarises them', () => {
    const token = makeJwt({
      exp: NOW_S + 4 * 86400,
      iat: NOW_S,
      SubscriptionStatus: 'inactive',
      FirstName: 'Sérgio',
      ents: [{ country: 'GBR', ent: 'REG' }]
    });
    expect(decodeJwtPayload(token)?.FirstName).toBe('Sérgio');
    expect(tokenInfo(token)).toEqual({
      exp: NOW_S + 4 * 86400,
      expiresAt: (NOW_S + 4 * 86400) * 1000,
      iat: NOW_S,
      tier: 'REG',
      subscriptionStatus: 'inactive'
    });
  });

  it('joins several entitlements', () => {
    const token = makeJwt({
      exp: NOW_S + 10,
      ents: [{ ent: 'F1TV' }, { ent: 'PRO' }]
    });
    expect(tokenInfo(token)?.tier).toBe('F1TV PRO');
  });

  it('rejects non-JWTs and tokens without a numeric exp', () => {
    expect(tokenInfo('nope')).toBeNull();
    expect(tokenInfo(null)).toBeNull();
    expect(tokenInfo(`${b64u({})}.${b64u('not json')}.x`)).toBeNull();
    expect(tokenInfo(makeJwt({ iat: NOW_S }))).toBeNull();
    expect(tokenInfo(makeJwt({ exp: 'soon' }))).toBeNull();
    expect(looksLikeJwt('a.b.c')).toBe(true);
    expect(looksLikeJwt('a.b')).toBe(false);
  });
});

describe('isUsable', () => {
  it('needs the expiry beyond now plus the margin', () => {
    const info = tokenInfo(makeJwt({ exp: NOW_S + 600 }));
    expect(isUsable(info, NOW)).toBe(true); // 10 min left, 5 min margin
    expect(isUsable(info, NOW + 6 * 60e3)).toBe(false);
    expect(isUsable(info, NOW + 6 * 60e3, 0)).toBe(true);
    expect(isUsable(null, NOW)).toBe(false);
  });
});

describe('login-session cookie', () => {
  const token = makeJwt({ exp: NOW_S + 3600 });
  const json = JSON.stringify({ data: { subscriptionToken: token } });

  it('reads data.subscriptionToken from the URL-encoded JSON', () => {
    expect(tokenFromLoginSessionCookie(encodeURIComponent(json))).toBe(token);
  });

  it('tolerates decoded and double-encoded values', () => {
    expect(tokenFromLoginSessionCookie(json)).toBe(token);
    expect(
      tokenFromLoginSessionCookie(encodeURIComponent(encodeURIComponent(json)))
    ).toBe(token);
  });

  it('returns null without a token', () => {
    expect(
      tokenFromLoginSessionCookie(encodeURIComponent('{"data":{}}'))
    ).toBeNull();
    expect(tokenFromLoginSessionCookie('%E0%A4%A')).toBeNull();
    expect(tokenFromLoginSessionCookie('')).toBeNull();
  });
});

describe('parsePastedToken', () => {
  const token = makeJwt({ exp: NOW_S + 3600 });
  const cookie = encodeURIComponent(
    JSON.stringify({ data: { subscriptionToken: token } })
  );

  it('accepts a JWT with stray whitespace, quotes or a Bearer prefix', () => {
    expect(parsePastedToken(`  ${token}\n`, NOW)).toBe(token);
    expect(parsePastedToken(`"${token}"`, NOW)).toBe(token);
    expect(parsePastedToken(`Bearer ${token}`, NOW)).toBe(token);
  });

  it('accepts a login-session value, with or without the cookie name', () => {
    expect(parsePastedToken(cookie, NOW)).toBe(token);
    expect(parsePastedToken(`login-session=${cookie};`, NOW)).toBe(token);
  });

  it('rejects expired tokens and junk', () => {
    expect(parsePastedToken(makeJwt({ exp: NOW_S - 1 }), NOW)).toBeNull();
    expect(parsePastedToken('hello', NOW)).toBeNull();
    expect(parsePastedToken(42, NOW)).toBeNull();
  });
});

describe('verifyRs256', () => {
  async function signed(payload, kid = 'k1') {
    const pair = await crypto.subtle.generateKey(
      {
        name: 'RSASSA-PKCS1-v1_5',
        modulusLength: 2048,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash: 'SHA-256'
      },
      true,
      ['sign', 'verify']
    );
    const head = b64u({ alg: 'RS256', typ: 'JWT', kid });
    const body = b64u(payload);
    const sig = await crypto.subtle.sign(
      'RSASSA-PKCS1-v1_5',
      pair.privateKey,
      new TextEncoder().encode(`${head}.${body}`)
    );
    const jwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
    return {
      token: `${head}.${body}.${Buffer.from(sig).toString('base64url')}`,
      jwks: { keys: [{ ...jwk, kid, use: 'sig', alg: 'RS256' }] }
    };
  }

  it('accepts a token signed by a key in the set', async () => {
    const { token, jwks } = await signed({ exp: NOW_S });
    expect(await verifyRs256(token, jwks)).toBe(true);
  });

  it('rejects a changed payload, an unknown kid and a missing set', async () => {
    const { token, jwks } = await signed({ exp: NOW_S });
    const [h, , s] = token.split('.');
    expect(
      await verifyRs256(`${h}.${b64u({ exp: NOW_S + 1 })}.${s}`, jwks)
    ).toBe(false);
    expect(
      await verifyRs256(token, { keys: [{ ...jwks.keys[0], kid: 'other' }] })
    ).toBe(false);
    expect(await verifyRs256(token, null)).toBe(false);
    expect(await verifyRs256('a.b.c', jwks)).toBe(false);
  });
});

describe('createJwksCache', () => {
  it('fetches once per TTL and survives failures', async () => {
    let calls = 0;
    let fail = false;
    let t = 0;
    const cache = createJwksCache({
      now: () => t,
      ttlMs: 1000,
      fetch: async () => {
        calls++;
        if (fail) throw new Error('offline');
        return {
          ok: true,
          json: async () => ({ keys: [{ kid: String(calls) }] })
        };
      }
    });
    expect((await cache.get())?.keys[0].kid).toBe('1');
    expect((await cache.get())?.keys[0].kid).toBe('1');
    expect(calls).toBe(1);
    t = 1500;
    fail = true;
    // expired + offline: the stale set is better than nothing
    expect((await cache.get())?.keys[0].kid).toBe('1');
    expect(calls).toBe(2);
  });

  it('resolves null when the first fetch fails', async () => {
    const cache = createJwksCache({
      fetch: async () => ({ ok: false, status: 503, json: async () => ({}) })
    });
    expect(await cache.get()).toBeNull();
  });
});
