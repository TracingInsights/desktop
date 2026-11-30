import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ENCRYPTED_MAGIC,
  TOKEN_FILE,
  createTokenStore
} from './token-store.mjs';

const b64u = (v) => Buffer.from(JSON.stringify(v)).toString('base64url');
const TOKEN = `${b64u({ alg: 'RS256' })}.${b64u({
  exp: 1_900_000_000,
  ents: [{ ent: 'REG' }]
})}.sig`;

/** Reversible fake: XOR so the plaintext never appears in the file. */
function fakeSafeStorage({ available = true, backend } = {}) {
  const xor = (buf) => Buffer.from(buf.map((b) => b ^ 0x5a));
  return {
    available,
    isEncryptionAvailable() {
      return this.available;
    },
    encryptString: (s) => xor(Buffer.from(s, 'utf8')),
    decryptString: (buf) => xor(buf).toString('utf8'),
    ...(backend ? { getSelectedStorageBackend: () => backend } : {})
  };
}

const isPosix = process.platform !== 'win32';
const mode = (file) => statSync(file).mode & 0o777;

let dir;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'tif1ai-token-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('createTokenStore', () => {
  it('encrypts with a real keyring and reads the token back', () => {
    const safeStorage = fakeSafeStorage({ backend: 'gnome_libsecret' });
    const store = createTokenStore({ userDataDir: dir, safeStorage });
    expect(store.save(TOKEN)).toEqual({ ok: true, unencrypted: false });

    const bytes = readFileSync(join(dir, TOKEN_FILE));
    expect(
      bytes.subarray(0, ENCRYPTED_MAGIC.length).equals(ENCRYPTED_MAGIC)
    ).toBe(true);
    expect(bytes.toString('latin1')).not.toContain(TOKEN);
    if (isPosix) expect(mode(join(dir, TOKEN_FILE))).toBe(0o600);

    const fresh = createTokenStore({ userDataDir: dir, safeStorage });
    expect(fresh.load()).toBe(TOKEN);
    expect(fresh.unencrypted).toBe(false);
    expect(fresh.info()).toMatchObject({
      exp: 1_900_000_000,
      tier: 'REG',
      unencrypted: false
    });
  });

  it('treats the basic_text backend as unencrypted (0600 plaintext)', () => {
    const store = createTokenStore({
      userDataDir: dir,
      safeStorage: fakeSafeStorage({ backend: 'basic_text' })
    });
    expect(store.save(TOKEN).unencrypted).toBe(true);
    const file = join(dir, TOKEN_FILE);
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ token: TOKEN });
    if (isPosix) expect(mode(file)).toBe(0o600);
    expect(store.unencrypted).toBe(true);
  });

  it('falls back to plaintext when safeStorage is unavailable', () => {
    const store = createTokenStore({
      userDataDir: dir,
      safeStorage: fakeSafeStorage({ available: false })
    });
    store.save(TOKEN);
    const fresh = createTokenStore({
      userDataDir: dir,
      safeStorage: fakeSafeStorage({ available: false })
    });
    expect(fresh.load()).toBe(TOKEN);
    expect(fresh.unencrypted).toBe(true);
    expect(fresh.info()?.unencrypted).toBe(true);
  });

  it.if(isPosix)('tightens an existing loose file to 0600', () => {
    const file = join(dir, TOKEN_FILE);
    writeFileSync(file, '{}', { mode: 0o644 });
    createTokenStore({ userDataDir: dir }).save(TOKEN);
    expect(mode(file)).toBe(0o600);
  });

  it('reads an encrypted file as no token when the keyring is gone', () => {
    const safeStorage = fakeSafeStorage();
    createTokenStore({ userDataDir: dir, safeStorage }).save(TOKEN);
    safeStorage.available = false;
    const fresh = createTokenStore({ userDataDir: dir, safeStorage });
    expect(fresh.load()).toBeNull();
    expect(fresh.info()).toBeNull();
    expect(fresh.unencrypted).toBe(false);
    // the keyring comes up later (login at boot): the same store reads it
    safeStorage.available = true;
    expect(fresh.load()).toBe(TOKEN);
  });

  it('reads a corrupt file as no token', () => {
    writeFileSync(join(dir, TOKEN_FILE), 'garbage');
    expect(createTokenStore({ userDataDir: dir }).load()).toBeNull();
  });

  it('clear() deletes the file and is idempotent', () => {
    const store = createTokenStore({
      userDataDir: dir,
      safeStorage: fakeSafeStorage()
    });
    store.save(TOKEN);
    store.clear();
    expect(existsSync(join(dir, TOKEN_FILE))).toBe(false);
    expect(store.load()).toBeNull();
    expect(() => store.clear()).not.toThrow();
  });

  it('refuses an empty token', () => {
    expect(() => createTokenStore({ userDataDir: dir }).save('')).toThrow();
  });
});
