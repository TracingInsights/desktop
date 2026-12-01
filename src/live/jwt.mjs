/**
 * Live timing — the F1 `subscriptionToken` JWT, read in the main process
 * (docs/LIVE_TIMING_PLAN.md §1.2, §4.2).
 *
 * Pure helpers: decode the payload without verifying it, summarise the
 * claims for display (LT-11: the tier is display only, never a gate), parse
 * the `login-session` cookie and pasted values, and an optional RS256 check
 * against F1's public JWKS (WebCrypto; a failed JWKS fetch is never fatal).
 *
 * Nothing here logs or sends a token anywhere.
 */

/** F1's public signing keys (RS256), §1.2. */
export const F1_JWKS_URL = 'https://api.formula1.com/static/jwks.json';
/** JWKS cache lifetime (§4.2). */
export const JWKS_TTL_MS = 24 * 60 * 60 * 1000;
/** Default "still usable" margin, as FastF1's EXPIRY_MARGIN (300 s). */
export const DEFAULT_USABLE_MARGIN_MS = 5 * 60 * 1000;

const JWT_SHAPE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*$/;

/**
 * @param {string} segment base64url (padding optional)
 * @returns {Uint8Array}
 */
function base64UrlToBytes(segment) {
  const b64 = segment.replace(/-/g, '+').replace(/_/g, '/');
  const padded = b64 + '='.repeat((4 - (b64.length % 4)) % 4);
  // Node / Electron main: Buffer. A browser (the companion extension imports
  // session-refresh.mjs, which decodes claims here) has no Buffer: atob.
  if (typeof globalThis.Buffer === 'function') {
    return new Uint8Array(globalThis.Buffer.from(padded, 'base64'));
  }
  const binary = globalThis.atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/**
 * True when `value` has the three-segment JWT shape (no decoding).
 * @param {unknown} value
 */
export function looksLikeJwt(value) {
  return typeof value === 'string' && JWT_SHAPE.test(value);
}

/**
 * Decode a JWT segment (header or payload) as UTF-8 JSON. No verification.
 * @param {unknown} token
 * @param {0 | 1} index 0 = header, 1 = payload
 * @returns {Record<string, any> | null}
 */
function decodeSegment(token, index) {
  if (!looksLikeJwt(token)) return null;
  try {
    const part = /** @type {string} */ (token).split('.')[index];
    const json = new TextDecoder('utf-8', { fatal: true }).decode(
      base64UrlToBytes(part)
    );
    const value = JSON.parse(json);
    return value && typeof value === 'object' && !Array.isArray(value)
      ? value
      : null;
  } catch {
    return null;
  }
}

/**
 * The JWT's claims, unverified (F1's servers verify the signature).
 * @param {unknown} token
 * @returns {Record<string, any> | null}
 */
export function decodeJwtPayload(token) {
  return decodeSegment(token, 1);
}

/**
 * @typedef {object} TokenInfo
 * @property {number} exp            claim, epoch **seconds**
 * @property {number} expiresAt      the same instant in epoch **ms** (LiveStatus.account.expiresAt)
 * @property {number | undefined} iat claim, epoch seconds
 * @property {string} tier           `ents[].ent` joined with a space, e.g. 'REG' (display only)
 * @property {string | undefined} subscriptionStatus  claim `SubscriptionStatus` (display only)
 */

/**
 * Summary of a subscription token, or null when it is not a JWT with a
 * numeric `exp`.
 * @param {unknown} token
 * @returns {TokenInfo | null}
 */
export function tokenInfo(token) {
  const claims = decodeJwtPayload(token);
  if (!claims) return null;
  const exp = Number(claims.exp);
  if (!Number.isFinite(exp) || exp <= 0) return null;
  const iat = Number(claims.iat);
  const ents = Array.isArray(claims.ents) ? claims.ents : [];
  const tier = ents
    .map((e) => (e && typeof e === 'object' ? e.ent : e))
    .filter((e) => typeof e === 'string' && e)
    .join(' ');
  const status = claims.SubscriptionStatus ?? claims.subscriptionStatus;
  return {
    exp,
    expiresAt: exp * 1000,
    iat: Number.isFinite(iat) ? iat : undefined,
    tier,
    subscriptionStatus: typeof status === 'string' ? status : undefined
  };
}

/**
 * True when the token is still valid `marginMs` from now.
 * @param {TokenInfo | null | undefined} info
 * @param {number} nowMs epoch ms
 * @param {number} [marginMs]
 */
export function isUsable(info, nowMs, marginMs = DEFAULT_USABLE_MARGIN_MS) {
  if (!info || !Number.isFinite(info.exp)) return false;
  return info.exp * 1000 - marginMs > nowMs;
}

/**
 * The subscription token inside a `login-session` cookie value
 * (URL-encoded JSON, `data.subscriptionToken`). Tolerates an already
 * decoded value and one extra layer of encoding. Null when absent.
 * @param {unknown} value
 * @returns {string | null}
 */
export function tokenFromLoginSessionCookie(value) {
  if (typeof value !== 'string' || !value) return null;
  let text = value.trim();
  for (let attempt = 0; attempt < 3; attempt++) {
    const parsed = tryJson(text);
    if (parsed !== undefined) {
      const token = parsed?.data?.subscriptionToken;
      return looksLikeJwt(token) ? token : null;
    }
    let decoded;
    try {
      decoded = decodeURIComponent(text);
    } catch {
      return null;
    }
    if (decoded === text) return null;
    text = decoded;
  }
  return null;
}

/** @returns {any | undefined} undefined when not JSON */
function tryJson(text) {
  if (!text.startsWith('{')) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/**
 * Advanced → "Paste token" (§4.2 C): accepts the JWT itself or a
 * `login-session` cookie value, with stray whitespace, quotes, a
 * `login-session=` / `Bearer ` prefix. Returns the token only when its `exp`
 * is still in the future (no margin), else null.
 * @param {unknown} value
 * @param {number} nowMs epoch ms
 * @returns {string | null}
 */
export function parsePastedToken(value, nowMs) {
  if (typeof value !== 'string') return null;
  // A cookie value or JWT is a few kB at most.
  if (value.length > 64 * 1024) return null;
  let text = value.trim();
  text = text.replace(/^login-session\s*=\s*/i, '');
  text = text.replace(/^bearer\s+/i, '');
  text = text.replace(/;\s*$/, '').trim();
  if (
    text.length >= 2 &&
    ((text.startsWith('"') && text.endsWith('"')) ||
      (text.startsWith("'") && text.endsWith("'")))
  ) {
    text = text.slice(1, -1).trim();
  }
  const token = looksLikeJwt(text) ? text : tokenFromLoginSessionCookie(text);
  if (!token) return null;
  return isUsable(tokenInfo(token), nowMs, 0) ? token : null;
}

/**
 * Verify an RS256 JWT against a JWKS (`{ keys: JsonWebKey[] }`) with
 * WebCrypto. Resolves false on any mismatch or malformed input; never throws.
 * @param {string} token
 * @param {{ keys?: any[] } | null | undefined} jwks
 * @param {SubtleCrypto} [subtle]
 * @returns {Promise<boolean>}
 */
export async function verifyRs256(
  token,
  jwks,
  subtle = globalThis.crypto?.subtle
) {
  try {
    if (!subtle || !looksLikeJwt(token)) return false;
    const header = decodeSegment(token, 0);
    if (!header || header.alg !== 'RS256') return false;
    const keys = Array.isArray(jwks?.keys) ? jwks.keys : [];
    const candidates = keys.filter(
      (k) =>
        k &&
        k.kty === 'RSA' &&
        (!k.alg || k.alg === 'RS256') &&
        (!k.use || k.use === 'sig') &&
        (header.kid === undefined || k.kid === header.kid)
    );
    if (candidates.length === 0) return false;
    const [h, p, s] = token.split('.');
    const data = new TextEncoder().encode(`${h}.${p}`);
    const signature = base64UrlToBytes(s);
    for (const jwk of candidates) {
      const { kty, n, e } = jwk;
      const key = await subtle.importKey(
        'jwk',
        { kty, n, e, alg: 'RS256', ext: true },
        { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
        false,
        ['verify']
      );
      if (await subtle.verify('RSASSA-PKCS1-v1_5', key, signature, data)) {
        return true;
      }
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * F1's JWKS, fetched at most once per `ttlMs`. `get()` resolves the cached
 * set, or null when it could not be fetched (never throws: verification is
 * optional, §4.2). Only the public key URL is requested — no token is sent.
 * @param {{ fetch: typeof fetch, now?: () => number, ttlMs?: number, url?: string }} deps
 */
export function createJwksCache({
  fetch,
  now = Date.now,
  ttlMs = JWKS_TTL_MS,
  url = F1_JWKS_URL
}) {
  /** @type {{ at: number, jwks: { keys: any[] } } | null} */
  let cached = null;
  /** @type {Promise<{ keys: any[] } | null> | null} */
  let pending = null;
  return {
    async get() {
      if (cached && now() - cached.at < ttlMs) return cached.jwks;
      if (pending) return pending;
      const run = (async () => {
        try {
          const res = await fetch(url, {
            headers: { Accept: 'application/json' }
          });
          if (!res.ok) return cached?.jwks ?? null;
          const body = await res.json();
          if (!body || !Array.isArray(body.keys)) return cached?.jwks ?? null;
          cached = { at: now(), jwks: body };
          return body;
        } catch {
          return cached?.jwks ?? null;
        }
      })();
      pending = run;
      try {
        return await run;
      } finally {
        if (pending === run) pending = null;
      }
    }
  };
}
