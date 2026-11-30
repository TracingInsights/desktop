import { describe, expect, it } from 'bun:test';
import { createSignInNotifier, signInNotice } from './signin-notify.mjs';

function fakeNotification({ supported = true, throwOnShow = false } = {}) {
  const shown = [];
  class FakeNotification {
    static isSupported() {
      return supported;
    }
    constructor(options) {
      this.options = options;
      this.handlers = {};
    }
    on(name, fn) {
      this.handlers[name] = fn;
    }
    show() {
      if (throwOnShow) throw new Error('no daemon');
      shown.push(this);
    }
  }
  return { FakeNotification, shown };
}

const flush = () => new Promise((r) => setImmediate(r));

describe('signInNotice', () => {
  it('names the session', () => {
    expect(signInNotice('Abu Dhabi Grand Prix · Race').body).toBe(
      'Sign in to your F1 account again to record Abu Dhabi Grand Prix · Race.'
    );
    expect(signInNotice(undefined).body).toContain('the next session');
  });
});

describe('createSignInNotifier', () => {
  it('shows one notification per session window', () => {
    const { FakeNotification, shown } = fakeNotification();
    const n = createSignInNotifier({
      Notification: FakeNotification,
      focusMainWindow() {},
      openSignIn() {}
    });
    expect(n.notifyNeedsSignIn({ windowId: 'w1', sessionName: 'FP1' })).toBe(
      'shown'
    );
    expect(n.notifyNeedsSignIn({ windowId: 'w1', sessionName: 'FP1' })).toBe(
      'duplicate'
    );
    expect(n.notifyNeedsSignIn({ windowId: 'w2', sessionName: 'FP2' })).toBe(
      'shown'
    );
    expect(shown).toHaveLength(2);
    n.reset('w1');
    expect(n.notifyNeedsSignIn({ windowId: 'w1' })).toBe('shown');
  });

  it('click focuses the main window and opens the sign-in', async () => {
    const { FakeNotification, shown } = fakeNotification();
    const calls = [];
    const n = createSignInNotifier({
      Notification: FakeNotification,
      focusMainWindow: () => calls.push('focus'),
      openSignIn: () => calls.push('signIn')
    });
    n.notifyNeedsSignIn({ windowId: 'w1', sessionName: 'Race' });
    shown[0].handlers.click();
    await flush();
    expect(calls).toEqual(['focus', 'signIn']);
  });

  it('does not mark the window when nothing was shown', () => {
    const off = createSignInNotifier({
      Notification: fakeNotification().FakeNotification,
      getSettings: () => ({ notifications: false }),
      focusMainWindow() {},
      openSignIn() {}
    });
    expect(off.notifyNeedsSignIn({ windowId: 'w1' })).toBe('off');
    expect(off.hasNotified('w1')).toBe(false);

    const unsupported = createSignInNotifier({
      Notification: fakeNotification({ supported: false }).FakeNotification,
      focusMainWindow() {},
      openSignIn() {}
    });
    expect(unsupported.notifyNeedsSignIn({ windowId: 'w1' })).toBe(
      'unsupported'
    );
    expect(unsupported.hasNotified('w1')).toBe(false);

    const broken = createSignInNotifier({
      Notification: fakeNotification({ throwOnShow: true }).FakeNotification,
      focusMainWindow() {},
      openSignIn() {}
    });
    expect(broken.notifyNeedsSignIn({ windowId: 'w1' })).toBe('failed');
    expect(broken.hasNotified('w1')).toBe(false);
  });
});
