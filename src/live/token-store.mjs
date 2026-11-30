/**
 * Live timing — the F1 subscription token at rest (docs/LIVE_TIMING_PLAN.md
 * §4.2, §6 rule 4).
 *
 * One file, `userData/f1-token.bin`, holding only `{ token }` (never an
 * email or password; tier / expiry are derived from the token when shown).
 *
 * - Encrypted with Electron `safeStorage` when it can really encrypt:
 *   `isEncryptionAvailable()` and, on Linux, a selected backend other than
 *   `basic_text` (Chromium's hard-coded-password fallback when no keyring is
 *   present). The file starts with ENCRYPTED_MAGIC followed by the
 *   `encryptString` bytes.
 * - Otherwise a mode-0600 plaintext JSON file and `unencrypted === true`, so
 *   the switch can show "stored unencrypted" — the same never-refuse-to-save
 *   rule as the provider keys (docs/custom-providers-desktop.md).
 *
 * The format of an existing file is read from its content, not from today's
 * backend, so a keyring that disappears never makes `load()` throw: an
 * undecryptable file reads as "no token".
 *
 * Never logs the token.
 */

import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync
} from 'node:fs';
import { join } from 'node:path';
import { tokenInfo } from './jwt.mjs';

export const TOKEN_FILE = 'f1-token.bin';
/** Prefix of an encrypted token file ("TIF1 encrypted, version 1"). */
export const ENCRYPTED_MAGIC = Buffer.from('TIF1ENC1\n', 'utf8');

/**
 * True when safeStorage encrypts with a real OS secret store.
 * @param {any} safeStorage
 */
export function canEncrypt(safeStorage) {
  try {
    if (!safeStorage?.isEncryptionAvailable?.()) return false;
    if (typeof safeStorage.getSelectedStorageBackend === 'function') {
      // Linux only; other platforms have no such method.
      if (safeStorage.getSelectedStorageBackend() === 'basic_text') {
        return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * @typedef {object} TokenStore
 * @property {(token: string) => { ok: true, unencrypted: boolean }} save   throws on an empty token or a write error
 * @property {() => string | null} load
 * @property {() => void} clear
 * @property {() => (import('./jwt.mjs').TokenInfo & { unencrypted: boolean }) | null} info
 * @property {boolean} unencrypted  true when the stored token is a plaintext file
 */

/**
 * @param {{ userDataDir: string, safeStorage?: any, fs?: Partial<typeof import('node:fs')> }} deps
 *   `fs` overrides for tests (defaults: node:fs)
 * @returns {TokenStore}
 */
export function createTokenStore({ userDataDir, safeStorage, fs = {} }) {
  const io = {
    chmodSync,
    existsSync,
    mkdirSync,
    readFileSync,
    renameSync,
    unlinkSync,
    writeFileSync,
    ...fs
  };
  const file = join(userDataDir, TOKEN_FILE);

  /** In-memory copy, so the OS keyring is asked once per run. */
  /** @type {{ token: string | null, unencrypted: boolean } | undefined} */
  let cache;

  /**
   * Only a successful read (or "no file") is cached: a keyring that is
   * locked or not up yet at login is asked again next time.
   * @returns {{ token: string | null, unencrypted: boolean }}
   */
  function read() {
    if (cache) return cache;
    const none = { token: null, unencrypted: false };
    try {
      if (!io.existsSync(file)) return (cache = none);
      const bytes = /** @type {Buffer} */ (io.readFileSync(file));
      if (
        bytes.length > ENCRYPTED_MAGIC.length &&
        bytes.subarray(0, ENCRYPTED_MAGIC.length).equals(ENCRYPTED_MAGIC)
      ) {
        if (!safeStorage?.isEncryptionAvailable?.()) return none;
        const json = safeStorage.decryptString(
          Buffer.from(bytes.subarray(ENCRYPTED_MAGIC.length))
        );
        const token = tokenField(json);
        return token ? (cache = { token, unencrypted: false }) : none;
      }
      const token = tokenField(bytes.toString('utf8'));
      return token ? (cache = { token, unencrypted: true }) : none;
    } catch {
      return none;
    }
  }

  function writeAtomic(contents) {
    io.mkdirSync(userDataDir, { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    try {
      io.writeFileSync(tmp, contents, { mode: 0o600 });
      // `mode` is ignored when the file already exists.
      io.chmodSync(tmp, 0o600);
      io.renameSync(tmp, file);
    } catch (error) {
      try {
        io.unlinkSync(tmp);
      } catch {
        // nothing to clean up
      }
      // The cause is a node:fs error (code, syscall, path), never the contents.
      throw new Error(`could not write ${TOKEN_FILE}: ${errorCode(error)}`, {
        cause: error
      });
    }
  }

  return {
    save(token) {
      if (typeof token !== 'string' || !token) {
        throw new Error('empty token');
      }
      const json = JSON.stringify({ token });
      const encrypt = canEncrypt(safeStorage);
      if (encrypt) {
        writeAtomic(
          Buffer.concat([ENCRYPTED_MAGIC, safeStorage.encryptString(json)])
        );
      } else {
        writeAtomic(json);
      }
      cache = { token, unencrypted: !encrypt };
      return { ok: true, unencrypted: !encrypt };
    },

    load() {
      return read().token;
    },

    clear() {
      cache = { token: null, unencrypted: false };
      try {
        io.unlinkSync(file);
      } catch (error) {
        if (errorCode(error) !== 'ENOENT') {
          throw new Error(
            `could not delete ${TOKEN_FILE}: ${errorCode(error)}`,
            { cause: error }
          );
        }
      }
    },

    info() {
      const { token, unencrypted } = read();
      const info = tokenInfo(token);
      return info ? { ...info, unencrypted } : null;
    },

    get unencrypted() {
      const { token, unencrypted } = read();
      return Boolean(token) && unencrypted;
    }
  };
}

/** @param {string} json */
function tokenField(json) {
  try {
    const token = JSON.parse(json)?.token;
    return typeof token === 'string' && token ? token : null;
  } catch {
    return null;
  }
}

/** Error code only — fs messages carry paths, never tokens, but keep it short. */
function errorCode(error) {
  return (
    (error && typeof error === 'object' && 'code' in error && error.code) ||
    'error'
  );
}
