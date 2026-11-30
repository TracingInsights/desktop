/**
 * Live timing — the one OS notification per session window when the F1
 * sign-in has to be renewed by hand (docs/LIVE_TIMING_PLAN.md §4.2, LT-4).
 *
 * The silent renewal failed → "Sign in to your F1 account again to record
 * <Session>", once per session window (deduped by window id; a window is
 * marked only when a notification was really shown). Clicking it focuses
 * the main window and opens the sign-in. This is not the pets module (pets
 * never notify); it does honour the app's notifications setting when one is
 * passed.
 */

export const NOTIFICATION_TITLE = 'TracingInsights live timing';

/**
 * @param {string | undefined} sessionName e.g. 'Abu Dhabi Grand Prix · Race'
 */
export function signInNotice(sessionName) {
  const name = typeof sessionName === 'string' ? sessionName.trim() : '';
  return {
    title: NOTIFICATION_TITLE,
    body: name
      ? `Sign in to your F1 account again to record ${name}.`
      : 'Sign in to your F1 account again to record the next session.'
  };
}

/**
 * @typedef {'shown' | 'duplicate' | 'off' | 'unsupported' | 'failed'} NotifyResult
 */

/**
 * @param {{
 *   Notification: any,
 *   focusMainWindow: () => void,
 *   openSignIn: () => unknown,
 *   getSettings?: () => { notifications?: boolean },
 *   log?: (message: string) => void
 * }} deps
 */
export function createSignInNotifier({
  Notification,
  focusMainWindow,
  openSignIn,
  getSettings,
  log
}) {
  /** Window ids already notified. */
  const notified = new Set();
  /** Shown notifications, kept referenced so their click handler survives GC. */
  const live = new Set();

  return {
    /**
     * @param {{ windowId: string, sessionName?: string }} p
     * @returns {NotifyResult}
     */
    notifyNeedsSignIn({ windowId, sessionName }) {
      const id = String(windowId ?? '');
      if (notified.has(id)) return 'duplicate';
      if (getSettings && getSettings()?.notifications === false) return 'off';
      try {
        if (!Notification?.isSupported?.()) return 'unsupported';
        const notification = new Notification(signInNotice(sessionName));
        live.add(notification);
        const drop = () => live.delete(notification);
        notification.on('click', () => {
          drop();
          try {
            focusMainWindow();
          } finally {
            void Promise.resolve()
              .then(() => openSignIn())
              .catch(() => {});
          }
        });
        notification.on('close', drop);
        notification.show();
        notified.add(id);
        return 'shown';
      } catch {
        log?.('[live/signin-notify] notification failed');
        return 'failed';
      }
    },

    /** Forget a window (or all) — e.g. after a successful sign-in. */
    reset(windowId) {
      if (windowId === undefined) notified.clear();
      else notified.delete(String(windowId));
    },

    /** @param {string} windowId */
    hasNotified(windowId) {
      return notified.has(String(windowId));
    }
  };
}
