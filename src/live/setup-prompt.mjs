/**
 * Live timing — the "Save window setup" name prompt (Q13 B, desktop 0.3.1).
 *
 * Electron has no text-input dialog, so this is a small window with one
 * HTML form, and nothing else:
 * - the page is a `data:` URL built here (no file, no remote content), with
 *   JavaScript OFF, no preload and no IPC channel — Enter submits, the
 *   `required` field and `autofocus` are plain HTML;
 * - the form "submits" to a sentinel URL on the reserved `.invalid` TLD;
 *   `will-navigate` catches it before any request, reads the name from its
 *   query and closes the window (a navigation that is not ours = cancel);
 * - Esc (before-input-event), the Cancel button and closing the window
 *   answer null; one prompt at a time (asking again focuses it and the
 *   second ask answers null).
 * The window never joins the pop-out list (IPC trust, status fan-out and
 * keep-alive stay unchanged). English, like the rest of the desktop menu.
 */
import { MAX_SETUPS, SETUP_NAME_MAX, cleanSetupName } from './popout.mjs';

/** Where the form submits; never fetched (`will-navigate` stops it). */
export const SETUP_PROMPT_ACTION = 'https://setup-name.invalid/save';

/** @param {string} text */
function escapeHtml(text) {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * The prompt page. `suggestion` is pre-filled (escaped); `names` are the
 * saved setups (a saved name replaces that setup).
 * @param {{ suggestion?: string, names?: string[] }} [input]
 */
export function setupPromptHtml({ suggestion = '', names = [] } = {}) {
  const value = escapeHtml(cleanSetupName(suggestion) ?? '');
  const saved = names.length
    ? `<p class="hint">Saved: ${names
        .map((n) => `“${escapeHtml(n)}”`)
        .join(', ')}. Using a saved name replaces that setup.</p>`
    : '';
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; form-action ${SETUP_PROMPT_ACTION}">
<title>Save window setup</title>
<style>
:root { color-scheme: light dark; font: 14px system-ui, sans-serif; }
body { margin: 0; padding: 16px; }
h1 { font-size: 15px; margin: 0 0 8px; }
label { display: block; font-weight: 600; margin-bottom: 4px; }
input { box-sizing: border-box; width: 100%; padding: 6px 8px; font: inherit; }
input:focus-visible, button:focus-visible { outline: 3px solid Highlight; outline-offset: 2px; }
.hint { margin: 6px 0 0; font-size: 12px; opacity: 0.85; }
.row { display: flex; flex-direction: row-reverse; justify-content: flex-start; gap: 8px; margin-top: 12px; }
button { font: inherit; padding: 5px 14px; }
</style>
</head>
<body>
<form method="get" action="${SETUP_PROMPT_ACTION}">
<h1>Save window setup</h1>
<label for="name">Name</label>
<input id="name" name="name" value="${value}" maxlength="${SETUP_NAME_MAX}" required autofocus autocomplete="off" spellcheck="false">
<p class="hint">Saves the pop-out windows that are open now, with their places on screen. Up to ${MAX_SETUPS} setups.</p>
${saved}
<div class="row">
<button type="submit" name="do" value="save">Save</button>
<button type="submit" name="do" value="cancel" formnovalidate>Cancel</button>
</div>
</form>
</body>
</html>`;
}

/**
 * What a navigation from the prompt means: the name to save, a cancel, or
 * null when it is not the prompt's own form.
 * @param {string} url
 * @returns {{ kind: 'save', name: string } | { kind: 'cancel' } | null}
 */
export function readSetupPromptSubmit(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (`${parsed.origin}${parsed.pathname}` !== SETUP_PROMPT_ACTION) {
    return null;
  }
  if (parsed.searchParams.get('do') !== 'save') return { kind: 'cancel' };
  const name = cleanSetupName(parsed.searchParams.get('name'));
  return name ? { kind: 'save', name } : { kind: 'cancel' };
}

/**
 * @param {{
 *   BrowserWindow: new (options: object) => any,
 *   iconPath?: string
 * }} deps
 */
export function createSetupPrompt({ BrowserWindow, iconPath }) {
  /** @type {any} */
  let current = null;

  return {
    /**
     * Ask for a setup name. Resolves the cleaned name, or null (cancelled,
     * closed, or a prompt was already open — that one gets the focus).
     * @param {{ suggestion?: string, names?: string[], parent?: any }} [input]
     * @returns {Promise<string | null>}
     */
    ask({ suggestion, names, parent } = {}) {
      if (current && !current.isDestroyed?.()) {
        current.show?.();
        current.focus?.();
        return Promise.resolve(null);
      }
      return new Promise((resolve) => {
        const usable = parent && !parent.isDestroyed?.() ? parent : undefined;
        const win = new BrowserWindow({
          width: 420,
          height: 230,
          show: false,
          resizable: false,
          minimizable: false,
          maximizable: false,
          fullscreenable: false,
          // above keep-on-top pop-outs (they float at 'floating')
          alwaysOnTop: true,
          autoHideMenuBar: true,
          title: 'Save window setup — TracingInsights',
          ...(usable ? { parent: usable, modal: true } : {}),
          ...(iconPath ? { icon: iconPath } : {}),
          webPreferences: {
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true,
            javascript: false,
            spellcheck: false
          }
        });
        current = win;
        let done = false;
        /** @param {string | null} name */
        const finish = (name) => {
          if (done) return;
          done = true;
          resolve(name);
          if (!win.isDestroyed?.()) win.close();
        };
        const contents = win.webContents;
        contents.setWindowOpenHandler(() => ({ action: 'deny' }));
        contents.on('will-navigate', (event, url) => {
          event.preventDefault();
          const answer = readSetupPromptSubmit(url);
          finish(answer?.kind === 'save' ? answer.name : null);
        });
        contents.on('before-input-event', (event, input) => {
          if (input?.type === 'keyDown' && input.key === 'Escape') {
            event.preventDefault();
            finish(null);
          }
        });
        win.once('ready-to-show', () => {
          if (!win.isDestroyed?.()) win.show();
        });
        win.on('closed', () => {
          if (current === win) current = null;
          finish(null);
        });
        const html = setupPromptHtml({ suggestion, names });
        win
          .loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`)
          .catch(() => finish(null));
      });
    }
  };
}
