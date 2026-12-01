/**
 * Test stand-in for the native pet (`ti-pet`): speaks the JSON-lines
 * protocol of native-protocol.mjs on the socket it is given, checks the
 * token like the real one (re-read on every hello), logs every message it
 * gets to $STUB_LOG and answers `handoff` with `ack`, `quit` by exiting.
 *
 *   STUB_EVENTS=1  in the same write as `ready`, send a `position`, an
 *                  `event click` and a `menuAction` (Open TracingInsights)
 *   STUB_ROUND3=1  after `ready`, send a bubbleAction, a panelAction close
 *                  and a walk's `position` (round 3)
 *   STUB_CAPS=a,b  `ready.caps` (default `duo`, like an old pet)
 *   STUB_CRASH=1   exit right after `ready` (crash-loop tests)
 */
import { appendFileSync, chmodSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';

const arg = (name) => {
  const i = process.argv.indexOf(name);
  return i === -1 ? null : process.argv[i + 1];
};
const socketPath = arg('--socket');
const tokenFile = arg('--token-file');
const log = (entry) => {
  if (process.env.STUB_LOG) {
    appendFileSync(process.env.STUB_LOG, `${JSON.stringify(entry)}\n`);
  }
};

log({
  kind: 'spawned',
  pid: process.pid,
  argv: process.argv.slice(2),
  gdk: process.env.GDK_BACKEND ?? null
});
rmSync(socketPath, { force: true });

const server = createServer((conn) => {
  let buffer = '';
  let hello = false;
  conn.on('data', (chunk) => {
    buffer += chunk.toString('utf8');
    let index;
    while ((index = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      const message = JSON.parse(line);
      log(message);
      if (!hello) {
        const token = readFileSync(tokenFile, 'utf8').trim();
        if (message.kind !== 'hello' || message.token !== token) {
          conn.destroy();
          return;
        }
        hello = true;
        const caps = (process.env.STUB_CAPS ?? 'duo')
          .split(',')
          .filter(Boolean);
        const first = [
          {
            kind: 'ready',
            protocol: 1,
            version: 'stub',
            caps,
            pid: process.pid
          }
        ];
        // In the same write as `ready`, so they reach Electron in one chunk
        // (the click comes before Electron has pushed its menus).
        if (process.env.STUB_EVENTS === '1') {
          first.push(
            {
              kind: 'position',
              x: 40,
              y: 60,
              displayId: 'd1',
              secondSide: 'right'
            },
            { kind: 'event', event: 'click' },
            { kind: 'menuAction', id: 'tray.open-tracinginsights' }
          );
        }
        conn.write(first.map((m) => `${JSON.stringify(m)}\n`).join(''));
        if (process.env.STUB_CRASH === '1')
          setTimeout(() => process.exit(3), 50);
        if (process.env.STUB_ROUND3 === '1') {
          for (const message of [
            { kind: 'event', event: 'bubbleAction', id: 'mute' },
            { kind: 'event', event: 'panelAction', id: 'close' },
            {
              kind: 'position',
              x: 300,
              y: 60,
              displayId: 'd2',
              secondSide: 'left',
              walk: true
            }
          ]) {
            conn.write(`${JSON.stringify(message)}\n`);
          }
        }
        continue;
      }
      if (message.kind === 'handoff') {
        conn.write(`${JSON.stringify({ kind: 'ack', of: 'handoff' })}\n`);
      }
      if (message.kind === 'quit') {
        conn.end();
        server.close();
        rmSync(socketPath, { force: true });
        process.exit(0);
      }
    }
  });
});
server.listen(socketPath, () => {
  chmodSync(socketPath, 0o600);
  log({ kind: 'listening' });
});
// Never outlive a test run by much.
setTimeout(() => process.exit(0), 20_000).unref?.();
setInterval(() => {}, 1000);
