import { describe, test, expect, afterAll } from 'bun:test';
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createLiveSettings,
  LIVE_SETTINGS_FILE,
  normalizeLiveSettings
} from './settings.mjs';
import { defaultNotifySettings } from './session-notify.mjs';

const NOTIFY = defaultNotifySettings();

const dirs = [];
function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'live-settings-'));
  dirs.push(dir);
  return dir;
}
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

describe('live settings', () => {
  test('off by default, keeps the last 3 sessions', () => {
    expect(createLiveSettings({ userDataDir: tempDir() }).get()).toEqual({
      enabled: false,
      lastSessions: 3,
      notify: NOTIFY
    });
  });

  test('the switch persists across instances in a 0600 file', () => {
    const dir = tempDir();
    const first = createLiveSettings({ userDataDir: dir });
    expect(first.update({ enabled: true })).toEqual({
      ok: true,
      settings: { enabled: true, lastSessions: 3, notify: NOTIFY }
    });
    expect(createLiveSettings({ userDataDir: dir }).get().enabled).toBe(true);
    const path = join(dir, LIVE_SETTINGS_FILE);
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({
      enabled: true,
      lastSessions: 3,
      notify: NOTIFY
    });
    if (process.platform !== 'win32') {
      expect(statSync(path).mode & 0o777).toBe(0o600);
    }
  });

  test('a broken or foreign file reads as the defaults', () => {
    const dir = tempDir();
    writeFileSync(join(dir, LIVE_SETTINGS_FILE), '{not json');
    expect(createLiveSettings({ userDataDir: dir }).get().enabled).toBe(false);
    expect(normalizeLiveSettings({ enabled: 'yes', lastSessions: 50 })).toEqual(
      { enabled: false, lastSessions: 3, notify: NOTIFY }
    );
    expect(normalizeLiveSettings([true])).toEqual({
      enabled: false,
      lastSessions: 3,
      notify: NOTIFY
    });
  });

  test('session-start notifications persist; a bad patch changes nothing', () => {
    const dir = tempDir();
    const first = createLiveSettings({ userDataDir: dir });
    expect(first.get().notify).toEqual(NOTIFY);
    const result = first.update({ notify: { enabled: true, practice: true } });
    expect(result).toEqual({
      ok: true,
      settings: {
        enabled: false,
        lastSessions: 3,
        notify: { ...NOTIFY, enabled: true, practice: true }
      }
    });
    const again = createLiveSettings({ userDataDir: dir });
    expect(again.get().notify).toEqual({
      ...NOTIFY,
      enabled: true,
      practice: true
    });
    expect(again.update({ enabled: true, notify: { race: 'no' } })).toEqual({
      ok: false,
      error: 'invalid-settings'
    });
    expect(again.get().enabled).toBe(false);
    // a copy: mutating it does not change the stored settings
    again.get().notify.race = false;
    expect(again.get().notify.race).toBe(true);
  });

  test('rejects a non-boolean switch and reports a failed write', () => {
    const settings = createLiveSettings({ userDataDir: tempDir() });
    expect(settings.update({ enabled: 1 })).toEqual({
      ok: false,
      error: 'invalid-settings'
    });
    const broken = createLiveSettings({
      userDataDir: tempDir(),
      fs: {
        readFileSync: () => {
          throw new Error('ENOENT');
        },
        writeFileSync: () => {
          throw new Error('EACCES');
        },
        renameSync: () => {},
        rmSync: () => {}
      }
    });
    expect(broken.update({ enabled: true })).toEqual({
      ok: false,
      error: 'write-failed'
    });
    expect(broken.get().enabled).toBe(false);
  });
});
