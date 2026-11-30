import { describe, test, expect } from 'bun:test';
import { createInference } from './inference.mjs';
import {
  completionsSse,
  completionsExpected
} from './protocols/__fixtures__/sse-traces.mjs';

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function makeInference() {
  return createInference({
    registry: {
      resolve: (id) =>
        id === 'custom:ok'
          ? {
              entry: {
                id,
                protocol: 'openai-completions',
                baseUrl: 'http://127.0.0.1:11434/v1'
              },
              apiKey: 'sk-test'
            }
          : null
    }
  });
}

/** A chat-completions server that answers `done` as plain JSON. */
const jsonFetch = async () =>
  new Response(
    JSON.stringify({
      choices: [{ message: { content: 'done' }, finish_reason: 'stop' }]
    }),
    { status: 200, headers: { 'content-type': 'application/json' } }
  );

/** A chat-completions server that streams the recorded SSE trace. */
const sseFetch = async () =>
  new Response(completionsSse, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' }
  });

/** A server that never answers; the request ends only when it is aborted. */
function hangingFetch(signals) {
  return (_url, init) => {
    signals.push(init.signal);
    return new Promise((_resolve, reject) => {
      init.signal.addEventListener(
        'abort',
        () => reject(new DOMException('aborted', 'AbortError')),
        { once: true }
      );
    });
  };
}

describe('inference dispatcher', () => {
  test('generates through a custom provider and returns the envelope', async () => {
    const inference = makeInference();
    const result = await inference.generate({
      providerId: 'custom:ok',
      model: 'm',
      messages: [],
      requestId: 'req-1',
      fetchImpl: jsonFetch
    });
    expect(result.ok).toBe(true);
    expect(result.text).toBe('done');
  });

  test('streams deltas through the relay and ends with text + usage', async () => {
    const inference = makeInference();
    const events = [];
    await inference.stream({
      providerId: 'custom:ok',
      model: 'm',
      messages: [],
      requestId: 'req-2',
      fetchImpl: sseFetch,
      send: (channel, payload) => events.push({ channel, payload })
    });
    // The relay batches deltas on a timer; flush synchronously is not
    // guaranteed, so at minimum the end event must arrive.
    await delay(100);
    const end = events.find((e) => e.channel === 'inference:end');
    expect(end).toBeTruthy();
    expect(end.payload.text).toBe(completionsExpected.text);
    expect(end.payload.usage.outputTokens).toBe(
      completionsExpected.usage.outputTokens
    );
    const chunks = events.filter((e) => e.channel === 'inference:chunk');
    expect(chunks.map((c) => c.payload.delta).join('')).toBe(
      completionsExpected.text
    );
  });

  test('abort marks a generate as aborted', async () => {
    const signals = [];
    const inference = makeInference();
    const promise = inference.generate({
      providerId: 'custom:ok',
      model: 'm',
      messages: [],
      requestId: 'req-3',
      fetchImpl: hangingFetch(signals)
    });
    // Wait a tick for the adapter to start, then abort.
    await delay(10);
    inference.abort('req-3');
    const result = await promise;
    expect(result.ok).toBe(false);
    expect(result.error.code).toBe('aborted');
    expect(signals[0]).toBeInstanceOf(AbortSignal);
    expect(signals[0].aborted).toBe(true);
  });

  test('request ids are scoped per sender (main and ask windows)', async () => {
    const signals = [];
    const inference = makeInference();
    const main = { id: 1 };
    const ask = { id: 2 };
    const start = (scope) =>
      inference.generate({
        providerId: 'custom:ok',
        model: 'm',
        messages: [],
        requestId: 'same-id',
        scope,
        fetchImpl: hangingFetch(signals)
      });
    const fromMain = start(main);
    const fromAsk = start(ask);
    await delay(10);
    inference.abort('same-id', ask);
    expect((await fromAsk).error.code).toBe('aborted');
    expect(signals.map((signal) => signal.aborted)).toEqual([false, true]);
    // The main window's request still runs and can still be aborted.
    inference.abort('same-id', main);
    expect((await fromMain).error.code).toBe('aborted');
  });

  test('rejects an unknown custom provider', async () => {
    const inference = makeInference();
    const result = await inference.generate({
      providerId: 'custom:missing',
      model: 'm',
      messages: [],
      requestId: 'req-4'
    });
    expect(result.ok).toBe(false);
    expect(result.error.code).toBe('invalid_request');
  });
});
