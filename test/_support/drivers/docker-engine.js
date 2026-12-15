// A stub Docker Engine API for the tests: an HTTP server on a temporary unix socket — on Windows,
// which has no unix sockets in the file system, a named pipe, which the driver accepts as
// socketPath too (the engine there listens on one) — or on TCP. It records every request, answers
// `/_ping` and the container list (`state.list`, swappable), hands any other GET to `handle`, and
// `state.override` can take over any request (return false from it to fall through).
import { createServer } from 'node:http';
import { join } from 'node:path';

const posix = process.platform !== 'win32';

/**
 * Where a stub engine listens: `<dir>/<name>.sock`, or a per-process named pipe on Windows.
 * @param {string} dir
 * @param {string} [name]
 */
export const engineSocket = (dir, name = 'd') => (posix ? join(dir, `${name}.sock`) : `\\\\.\\pipe\\sgw-dk-${name}-${process.pid}`);

/**
 * @param {string | import('node:net').ListenOptions} listen  A socket path / pipe name, or {port, host}.
 * @param {{list?: any[], handle?: (req: import('node:http').IncomingMessage, send: (status: number, body: any) => void) => (void|false)}} [opts]
 */
export async function startEngine(listen, { list = [], handle } = {}) {
  const requests = [];
  const state = { requests, list, override: null };
  const server = createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`);
    if (state.override && state.override(req, res) !== false) return;
    const send = (status, body) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(typeof body === 'string' ? body : JSON.stringify(body));
    };
    if (req.method !== 'GET') return send(405, { message: 'stub: GET only' });
    if (req.url === '/_ping') return send(200, 'OK');
    if (req.url === '/containers/json?all=1') return send(200, state.list);
    if (handle && handle(req, send) !== false) return;
    return send(404, { message: 'page not found' });
  });
  await new Promise((resolve) => server.listen(listen, resolve));
  return { requests, server, state, close: () => new Promise((r) => server.close(r)) };
}
