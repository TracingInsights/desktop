import { describe, expect, test } from 'bun:test';
import {
  SETUP_PROMPT_ACTION,
  createSetupPrompt,
  readSetupPromptSubmit,
  setupPromptHtml
} from './setup-prompt.mjs';

describe('readSetupPromptSubmit', () => {
  test('reads the name from the prompt form, cancel otherwise', () => {
    expect(
      readSetupPromptSubmit(`${SETUP_PROMPT_ACTION}?name=Race+day&do=save`)
    ).toEqual({ kind: 'save', name: 'Race day' });
    expect(
      readSetupPromptSubmit(`${SETUP_PROMPT_ACTION}?name=Race&do=cancel`)
    ).toEqual({ kind: 'cancel' });
    expect(
      readSetupPromptSubmit(`${SETUP_PROMPT_ACTION}?name=%20%20&do=save`)
    ).toEqual({ kind: 'cancel' });
  });

  test('any other URL is not the prompt', () => {
    for (const url of [
      'https://setup-name.invalid.example/save?name=x&do=save',
      'https://setup-name.invalid/save/x?name=x&do=save',
      'http://setup-name.invalid/save?name=x&do=save',
      'https://tracinginsights.com/?name=x&do=save',
      'not a url'
    ]) {
      expect(readSetupPromptSubmit(url)).toBeNull();
    }
  });
});

describe('setupPromptHtml', () => {
  test('a script-free form; names and the suggestion are escaped', () => {
    const html = setupPromptHtml({
      suggestion: '<img src=x onerror=alert(1)>"',
      names: ['A & <b>']
    });
    expect(html).not.toContain('<script');
    expect(html).not.toContain('<img');
    expect(html).not.toContain('<b>');
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;&quot;');
    expect(html).toContain('A &amp; &lt;b&gt;');
    expect(html).toContain("default-src 'none'");
    expect(html).toContain(`action="${SETUP_PROMPT_ACTION}"`);
  });
});

function fakePrompt() {
  const created = [];
  class FakeWindow {
    constructor(options) {
      this.options = options;
      this.handlers = new Map();
      this.contentsHandlers = new Map();
      this.destroyed = false;
      this.focused = 0;
      this.webContents = {
        on: (event, fn) => this.contentsHandlers.set(event, fn),
        setWindowOpenHandler: (fn) => (this.openHandler = fn)
      };
      created.push(this);
    }
    on(event, fn) {
      this.handlers.set(event, fn);
    }
    once(event, fn) {
      this.handlers.set(event, fn);
    }
    loadURL(url) {
      this.url = url;
      return Promise.resolve();
    }
    isDestroyed() {
      return this.destroyed;
    }
    show() {}
    focus() {
      this.focused++;
    }
    close() {
      if (this.destroyed) return;
      this.destroyed = true;
      this.handlers.get('closed')?.();
    }
  }
  return {
    prompt: createSetupPrompt({ BrowserWindow: FakeWindow }),
    created
  };
}

describe('createSetupPrompt', () => {
  test('a JavaScript-free window; the submitted name comes back', async () => {
    const { prompt, created } = fakePrompt();
    const answer = prompt.ask({ suggestion: 'Setup 2', names: ['Race'] });
    const win = created[0];
    expect(win.options.webPreferences).toEqual({
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      javascript: false,
      spellcheck: false
    });
    expect(win.options.webPreferences.preload).toBeUndefined();
    expect(win.url.startsWith('data:text/html;charset=utf-8,')).toBe(true);
    expect(decodeURIComponent(win.url)).toContain('value="Setup 2"');
    expect(win.openHandler()).toEqual({ action: 'deny' });
    const prevented = [];
    win.contentsHandlers.get('will-navigate')(
      { preventDefault: () => prevented.push(true) },
      `${SETUP_PROMPT_ACTION}?name=Quali&do=save`
    );
    expect(await answer).toBe('Quali');
    expect(prevented).toHaveLength(1);
    expect(win.destroyed).toBe(true);
  });

  test('Esc, closing the window or a foreign navigation answer null', async () => {
    const { prompt, created } = fakePrompt();
    const first = prompt.ask();
    created[0].contentsHandlers.get('before-input-event')(
      { preventDefault() {} },
      { type: 'keyDown', key: 'Escape' }
    );
    expect(await first).toBeNull();

    const second = prompt.ask();
    created[1].close();
    expect(await second).toBeNull();

    const third = prompt.ask();
    created[2].contentsHandlers.get('will-navigate')(
      { preventDefault() {} },
      'https://example.com/'
    );
    expect(await third).toBeNull();
  });

  test('one prompt at a time: asking again focuses it and answers null', async () => {
    const { prompt, created } = fakePrompt();
    const first = prompt.ask();
    expect(await prompt.ask()).toBeNull();
    expect(created).toHaveLength(1);
    expect(created[0].focused).toBe(1);
    created[0].contentsHandlers.get('will-navigate')(
      { preventDefault() {} },
      `${SETUP_PROMPT_ACTION}?name=A&do=save`
    );
    expect(await first).toBe('A');
    // closed → a new prompt may open
    void prompt.ask();
    expect(created).toHaveLength(2);
  });
});
