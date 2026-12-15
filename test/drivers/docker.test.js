// docker driver against a stub Docker Engine API on a temporary unix socket (and once over TCP):
// container state, health, stats, the engine summary, the error reasons, the request allowlist,
// the container names for the capability report, and that the container environment never
// surfaces anywhere.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DOCKER_NAME_REPORT, DOCKER_REASONS, createDockerDriver, cpuPercent, dockerDriver, dockerGet, dockerPathAllowed, dockerTarget, pickContainerNames, pickStats,
  pingDocker,
} from '../../src/drivers/docker.js';
import { assertDriver } from '../../src/conformance/driver-harness.js';
import { createDriverRegistry } from '../../src/drivers/index.js';
import { createCaptureLog, createFakeClock, makeCtx, makeDevice, realClock, sleep, waitFor } from '../_support/drivers/helpers.js';
import { engineSocket, startEngine as startStubEngine } from '../_support/drivers/docker-engine.js';

const posix = process.platform !== 'win32';
const SECRET = 'Sekr1tEnvValue-never-published';
const NOW = 1_767_225_600_000;
const iso = (ms) => new Date(ms).toISOString().replace('Z', '123456Z'); // the engine's nanosecond precision

const inspect = (state, more = {}) => ({
  Id: 'f'.repeat(64),
  Name: '/x',
  RestartCount: 2,
  State: { Status: 'running', Running: true, Paused: false, Restarting: false, OOMKilled: false, Dead: false, Pid: 42, ExitCode: 0, StartedAt: iso(NOW - 3_600_500), FinishedAt: '0001-01-01T00:00:00Z', ...state },
  Config: { Env: [`DB_PASSWORD=${SECRET}`, 'PATH=/usr/bin'], Labels: { secret: SECRET } },
  Mounts: [{ Source: `/srv/${SECRET}`, Destination: '/data' }],
  ...more,
});
const CONTAINERS = {
  web: inspect({ Health: { Status: 'healthy', FailingStreak: 0, Log: [{ Output: SECRET }] } }),
  stopped: inspect({ Status: 'exited', Running: false, Pid: 0, ExitCode: 137, OOMKilled: true, Health: { Status: 'unhealthy' } }, { RestartCount: 5 }),
  sick: inspect({ Health: { Status: 'unhealthy' } }),
  nohc: inspect({}),
  booting: inspect({ Health: { Status: 'starting' } }),
  paused: inspect({ Status: 'paused', Paused: true }),
  'v1.cgroup': inspect({}),
  odd: { State: { Running: true, Status: 'running' }, Config: { Env: [SECRET] } },
};
const stats = (total, system, memStats = { inactive_file: 50_000_000 }) => ({
  read: '2026-01-01T00:00:00Z',
  cpu_stats: { cpu_usage: { total_usage: total }, system_cpu_usage: system, online_cpus: 4 },
  precpu_stats: { cpu_usage: { total_usage: 0 }, throttling_data: {} },
  memory_stats: { usage: 200_000_000, limit: 1_000_000_000, stats: memStats },
});
const LIST = [
  { Id: 'a', Names: ['/web'], State: 'running', Status: 'Up 1 hour (healthy)', Labels: { secret: SECRET } },
  { Id: 'b', Names: ['/stopped'], State: 'exited', Status: 'Exited (137) 2 minutes ago' },
  { Id: 'c', Names: ['/sick'], State: 'running', Status: 'Up 5 minutes (unhealthy)' },
  { Id: 'd', Names: ['/new'], State: 'created', Status: 'Created' },
  { Id: 'e', Names: ['/paused'], State: 'paused', Status: 'Up 2 hours (Paused)' },
  { Id: 'f', Names: ['/booting'], State: 'running', Status: 'Up 1 second (health: starting)' },
  { Id: 'g', Names: ['/newer-engine'], State: 'running', Status: 'Up 3 hours', Health: { Status: 'unhealthy' } },
  // The engine keeps an exited container's last health: it is stopped, not unhealthy.
  { Id: 'h', Names: ['/long-dead'], State: 'exited', Status: 'Exited (1) 3 months ago', Health: { Status: 'unhealthy' } },
];

let dir;
let engine;
// Windows has no unix sockets in the file system; the stub engine there listens on a named pipe,
// which the driver accepts as socketPath too (test/_support/drivers/docker-engine.js).
const sock = () => engineSocket(dir);

/** A stub engine with the containers above (LIST, CONTAINERS, a stats queue of its own); records every request. */
function startEngine(listen) {
  const statsQueue = { web: [stats(1_000_000_000, 100_000_000_000), stats(1_500_000_000, 110_000_000_000)] };
  return startStubEngine(listen, {
    list: LIST,
    handle(req, send) {
      let m = /^\/containers\/([^/]+)\/json$/.exec(req.url);
      if (m) return CONTAINERS[m[1]] ? send(200, CONTAINERS[m[1]]) : send(404, { message: `No such container: ${m[1]}` });
      m = /^\/containers\/([^/]+)\/stats\?stream=false&one-shot=true$/.exec(req.url);
      if (m) {
        if (m[1] === 'v1.cgroup') return send(200, stats(1, 1, { total_inactive_file: 100_000_000, inactive_file: 1 }));
        const q = statsQueue[m[1]];
        return send(200, q && q.length > 1 ? q.shift() : q?.[0] ?? stats(5, 5));
      }
      return false;
    },
  });
}

before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'sgw-dk-'));
  engine = await startEngine(sock());
});
after(async () => {
  await engine.close();
  rmSync(dir, { recursive: true, force: true });
});

function setup({ options = { socketPath: sock() }, clock = createFakeClock(NOW), log = createCaptureLog() } = {}) {
  const drv = createDockerDriver().create(makeCtx({ log, clock, options }));
  return { drv, log, clock };
}
const tags = (...metrics) => metrics.map((m) => ({ name: m.replace('.', '_'), metric: m }));
async function read(drv, conn, tagList, opts = {}) {
  const h = await drv.open(makeDevice({ protocol: 'docker', conn, tags: tagList }));
  return { h, res: await drv.read(h, tagList, { reason: 'interval', signal: new AbortController().signal, ...opts }) };
}
const ALL = ['running', 'health', 'restart_count', 'exit_code', 'uptime_s', 'cpu_pct', 'mem_used_pct', 'mem_bytes', 'oom_killed'];

// ─── the request surface ─────────────────────────────────────────────────────────────────

test('only four read-only paths are allowed; the container part must match the pattern', () => {
  for (const p of ['/_ping', '/containers/json?all=1', '/containers/web/json', '/containers/my_app.1-2/json', `/containers/${'a'.repeat(128)}/json`,
    '/containers/web/stats?stream=false&one-shot=true']) assert.ok(dockerPathAllowed(p), p);
  for (const p of ['/containers/web/exec', '/containers/web/start', '/containers/web/logs?stdout=1', '/containers/web/json?size=1',
    '/containers/web/stats', '/containers/web/stats?stream=true', '/containers/../json', '/containers/.x/json', '/containers/a%2F..%2Fb/json',
    '/containers/a/b/json', `/containers/${'a'.repeat(129)}/json`, '/containers/json', '/containers/json?all=1&filters=x', '/info', '/version',
    '/images/json', '/v1.43/containers/web/json', '//containers/web/json', '', null]) assert.ok(!dockerPathAllowed(p), String(p));
});

test('dockerGet refuses anything off the allowlist before connecting, and only ever sends GET', async () => {
  const before = engine.requests.length;
  await assert.rejects(dockerGet({ socketPath: sock(), label: 'x' }, '/containers/web/exec', { clock: realClock }),
    (e) => e.reason === DOCKER_REASONS.apiError && /not on the read-only allowlist/.test(e.message));
  assert.equal(engine.requests.length, before, 'nothing was sent');
  await dockerGet({ socketPath: sock(), label: 'x' }, '/_ping', { clock: realClock });
  assert.ok(engine.requests.every((r) => r.startsWith('GET ')));
});

test('where the engine is: config.json only, and no default — unset means switched off', () => {
  for (const off of [undefined, {}, { socketPath: '' }, { host: null }]) {
    const r = dockerTarget(off, 'linux');
    assert.equal(r.target, undefined);
    assert.equal(r.off, true);
    assert.match(r.error, /not switched on in config\.json: set "docker\.socketPath" \(usually \/var\/run\/docker\.sock\) or "docker\.host"/);
  }
  assert.match(dockerTarget({}, 'win32').error, /usually \/\/\.\/pipe\/docker_engine/);
  assert.deepEqual(dockerTarget({ socketPath: '/run/user/1000/docker.sock' }, 'linux').target.socketPath, '/run/user/1000/docker.sock');
  assert.deepEqual(dockerTarget({ host: 'http://127.0.0.1:2375' }).target, { host: '127.0.0.1', port: 2375, label: '127.0.0.1:2375' });
  assert.deepEqual(dockerTarget({ host: 'tcp://docker-proxy:2375' }).target, { host: 'docker-proxy', port: 2375, label: 'docker-proxy:2375' });
  assert.equal(dockerTarget({ host: 'http://[::1]:2375' }).target.host, '::1');
  assert.match(dockerTarget({ host: 'https://h:2376' }).error, /TLS to the engine is not supported/);
  assert.match(dockerTarget({ host: 'http://u:p@h:2375' }).error, /no credentials or path/);
  assert.match(dockerTarget({ host: 'http://h:2375/v1.43' }).error, /no credentials or path/);
  assert.match(dockerTarget({ host: 'not a url' }).error, /not a URL/);
  assert.match(dockerTarget({ socketPath: 'docker.sock' }, 'linux').error, /must be an absolute path/);
  const both = dockerTarget({ socketPath: '/a.sock', host: 'http://h:1' });
  assert.equal(both.target.socketPath, '/a.sock');
  assert.match(both.notes[0], /using socketPath/);
});

// ─── a container ─────────────────────────────────────────────────────────────────────────

test('a running, healthy container: every metric; the environment never surfaces', async () => {
  const { drv, log } = setup();
  const { h, res } = await read(drv, { container: 'web', sampleIntervalMs: 10_000 }, tags(...ALL));
  assert.equal(res.reachable, true);
  assert.deepEqual(res.values, { running: 1, health: 1, restart_count: 2, exit_code: 0, uptime_s: 3600, mem_used_pct: 15, mem_bytes: 150_000_000, oom_killed: 0 });
  assert.match(res.errors.cpu_pct, /needs a second reading/, 'one-shot stats carry no precpu: the first reading has no CPU figure');
  const second = await drv.read(h, tags('cpu_pct'), { reason: 'interval', signal: new AbortController().signal });
  assert.deepEqual(second.values, { cpu_pct: 20 }, '(0.5e9 / 10e9) × 4 CPUs × 100, as docker stats computes it');
  const everything = JSON.stringify([res, second, log.lines]);
  assert.ok(!everything.includes(SECRET), 'Config.Env, labels, mounts and health logs never surface');
});

test('a stopped container reads running 0, its exit code and OOM flag, and zero usage without asking for stats', async () => {
  const { drv } = setup();
  const n = engine.requests.length;
  const { res } = await read(drv, { container: 'stopped' }, tags(...ALL));
  assert.deepEqual(res, { values: { running: 0, health: 0, restart_count: 5, exit_code: 137, uptime_s: 0, cpu_pct: 0, mem_used_pct: 0, mem_bytes: 0, oom_killed: 1 }, reachable: true });
  assert.deepEqual(engine.requests.slice(n), ['GET /containers/stopped/json']);
});

test('health: unhealthy 0; starting is left out; no healthcheck is docker/no_healthcheck', async () => {
  const { drv } = setup();
  assert.deepEqual((await read(drv, { container: 'sick' }, tags('health'))).res.values, { health: 0 });
  const starting = (await read(drv, { container: 'booting' }, tags('health', 'running'))).res;
  assert.deepEqual(starting.values, { running: 1 });
  assert.match(starting.errors.health, /starting/);
  const none = (await read(drv, { container: 'nohc' }, tags('health', 'running'))).res;
  assert.deepEqual(none.values, { running: 1 });
  assert.equal(none.errors.health, 'docker/no_healthcheck: the container has no healthcheck');
  assert.equal(none.reachable, true);
});

test('a paused container is not "running" but still has usage; cgroup v1 memory figures', async () => {
  const { drv } = setup();
  assert.deepEqual((await read(drv, { container: 'paused' }, tags('running', 'uptime_s'))).res.values, { running: 0, uptime_s: 3600 });
  const v1 = (await read(drv, { container: 'v1.cgroup' }, tags('mem_bytes', 'mem_used_pct'))).res.values;
  assert.deepEqual(v1, { mem_bytes: 100_000_000, mem_used_pct: 10 }, 'usage minus total_inactive_file');
});

test('stats are fetched only when a CPU or memory tag asks for them', async () => {
  const { drv } = setup();
  const n = engine.requests.length;
  await read(drv, { container: 'nohc' }, tags('running', 'uptime_s', 'restart_count'));
  assert.deepEqual(engine.requests.slice(n), ['GET /containers/nohc/json']);
  await read(drv, { container: 'nohc' }, tags('mem_bytes'));
  assert.deepEqual(engine.requests.slice(n + 1), ['GET /containers/nohc/json', 'GET /containers/nohc/stats?stream=false&one-shot=true']);
});

test('a missing container is unreachable with docker/no_such_container; a bad name never reaches a URL', async () => {
  const { drv, log } = setup();
  const { res } = await read(drv, { container: 'gone' }, tags('running', 'health'));
  assert.deepEqual(res, { values: {}, errors: { running: 'docker/no_such_container', health: 'docker/no_such_container' }, reachable: false, reason: 'docker/no_such_container' });
  assert.equal(log.lines.filter((l) => /container gone.*no such container/.test(l.msg)).length, 1);
  const n = engine.requests.length;
  for (const bad of ['../../images', 'a/b', 'web?x=1', '-flag', '.hidden', 'x'.repeat(129), 42]) {
    await assert.rejects(drv.open(makeDevice({ protocol: 'docker', conn: { container: bad } })), (e) => e.reason === 'docker/no_such_container' && (typeof bad !== 'string' || !e.message.includes(bad)));
  }
  assert.equal(engine.requests.length, n);
});

test('mismatched and unknown metrics are per-tag errors', async () => {
  const { drv } = setup();
  const c = (await read(drv, { container: 'web' }, tags('running', 'containers.running', 'bogus'))).res;
  assert.deepEqual(c.values, { running: 1 });
  assert.match(c.errors.containers_running, /engine metric: it needs a Docker device with no container/);
  assert.match(c.errors.bogus, /"bogus" is not a docker metric/);
  const e = (await read(drv, {}, tags('containers.running', 'running'))).res;
  assert.deepEqual(e.values, { containers_running: 4 });
  assert.match(e.errors.running, /container metric: set the device's container/);
});

// ─── the engine summary ──────────────────────────────────────────────────────────────────

test('engine summary: running, stopped (neither running nor paused), unhealthy (running ones only)', async () => {
  const { drv, log } = setup();
  const n = engine.requests.length;
  const { res } = await read(drv, { container: '' }, tags('containers.running', 'containers.stopped', 'containers.unhealthy'));
  assert.deepEqual(res, { values: { containers_running: 4, containers_stopped: 3, containers_unhealthy: 2 }, reachable: true },
    'an exited container whose last health was unhealthy counts as stopped only, as `docker ps --filter health=unhealthy` does');
  assert.deepEqual(engine.requests.slice(n), ['GET /containers/json?all=1']);
  assert.ok(!JSON.stringify(log.lines).includes(SECRET));
  assert.deepEqual((await read(drv, undefined, tags('containers.running'))).res.values, { containers_running: 4 }, 'no conn.container at all');
});

// ─── failures ────────────────────────────────────────────────────────────────────────────

test('no socket: docker/no_socket for every tag, logged once', async () => {
  const { drv, log } = setup({ options: { socketPath: join(dir, 'missing.sock') } });
  const { h, res } = await read(drv, { container: 'web' }, tags('running'));
  assert.deepEqual(res, { values: {}, errors: { running: 'docker/no_socket' }, reachable: false, reason: 'docker/no_socket' });
  await drv.read(h, tags('running'), { reason: 'interval', signal: new AbortController().signal });
  assert.equal(log.lines.filter((l) => /cannot reach the Docker engine at .*missing\.sock \(ENOENT\)/.test(l.msg)).length, 1);
  const summary = (await read(drv, {}, tags('containers.running'))).res;
  assert.equal(summary.reason, 'docker/no_socket');
});

test('a socket we may not use: docker/permission_denied', { skip: (!posix || process.getuid?.() === 0) && 'needs POSIX and a non-root user' }, async () => {
  const locked = await startEngine(join(dir, 'locked.sock'));
  try {
    chmodSync(join(dir, 'locked.sock'), 0o000);
    const { drv } = setup({ options: { socketPath: join(dir, 'locked.sock') } });
    const { res } = await read(drv, { container: 'web' }, tags('running'));
    assert.equal(res.reason, 'docker/permission_denied');
    assert.equal(locked.requests.length, 0);
  } finally {
    await locked.close();
  }
});

test('engine errors: 403 from a socket proxy is permission_denied; 500, bad JSON, oversize and no answer are api_error', async () => {
  const { drv } = setup();
  const answer = (status, body) => (req, res) => { res.writeHead(status); res.end(body); };
  try {
    engine.state.override = answer(403, '{"message":"forbidden by proxy"}');
    assert.equal((await read(drv, { container: 'web' }, tags('running'))).res.reason, 'docker/permission_denied');
    engine.state.override = answer(500, '{"message":"boom"}');
    assert.equal((await read(drv, { container: 'web' }, tags('running'))).res.reason, 'docker/api_error');
    engine.state.override = answer(200, '{not json');
    assert.equal((await read(drv, {}, tags('containers.running'))).res.reason, 'docker/api_error');
    engine.state.override = answer(200, '{"not": "a list"}');
    assert.equal((await read(drv, {}, tags('containers.running'))).res.reason, 'docker/api_error');
    engine.state.override = answer(200, JSON.stringify({ pad: 'x'.repeat(2048) }));
    await assert.rejects(dockerGet({ socketPath: sock(), label: 's' }, '/containers/web/json', { clock: realClock, maxBytes: 1024 }),
      (e) => e.reason === 'docker/api_error' && /more than 1024 bytes/.test(e.message));
    engine.state.override = () => { /* never answers */ };
    await assert.rejects(dockerGet({ socketPath: sock(), label: 's' }, '/_ping', { clock: realClock, timeoutMs: 100 }),
      (e) => e.reason === 'docker/api_error' && /did not answer within 100 ms/.test(e.message));
    // A stats failure after a good inspect is per-tag; the device stays reachable.
    engine.state.override = (req, res) => (req.url.includes('/stats') ? answer(500, '{}')(req, res) : false);
    const partial = (await read(drv, { container: 'web' }, tags('running', 'mem_bytes'))).res;
    assert.deepEqual(partial.values, { running: 1 });
    assert.match(partial.errors.mem_bytes, /^docker\/api_error: stats:/);
    assert.equal(partial.reachable, true);
  } finally {
    engine.state.override = null;
  }
});

test('an aborted read settles at once', async () => {
  const { drv } = setup({ clock: realClock });
  engine.state.override = () => { /* hang */ };
  try {
    const h = await drv.open(makeDevice({ protocol: 'docker', conn: { container: 'web' } }));
    const ac = new AbortController();
    const p = drv.read(h, tags('running'), { reason: 'interval', signal: ac.signal });
    setTimeout(() => ac.abort(), 20);
    const res = await p;
    assert.equal(res.reachable, false);
    assert.equal(res.reason, 'docker/api_error');
  } finally {
    engine.state.override = null;
  }
});

test('an invalid docker section is logged once and reads report docker/no_socket', async () => {
  const { drv, log } = setup({ options: { host: 'https://h:2376' } });
  const n = engine.requests.length;
  const { res } = await read(drv, { container: 'web' }, tags('running'));
  assert.equal(res.reason, 'docker/no_socket');
  assert.equal(engine.requests.length, n);
  assert.equal(log.lines.filter((l) => l.level === 'error' && /TLS to the engine is not supported/.test(l.msg)).length, 1);
});

// A device with no tags is never read, so status() is the only thing that can say its container
// is missing. Both ways: the missing one turns unreachable, the present one stays reachable, and
// a device that IS read costs no request of its own.
test('a container device with no tags: status() looks for the container, at most every 10 s; a read device is never checked', async () => {
  const { drv, clock } = setup();
  const seen = (name) => engine.requests.filter((r) => r === `GET /containers/${name}/json`).length;

  const gone = await drv.open(makeDevice({ protocol: 'docker', conn: { container: 'idle-gone' } }));
  assert.deepEqual(drv.status(gone), { reachable: true }, 'unknown until the engine has answered');
  await waitFor(() => drv.status(gone).reachable === false);
  assert.deepEqual(drv.status(gone), { reachable: false, reason: 'docker/no_such_container' });
  assert.equal(seen('idle-gone'), 1, 'not asked again within 10 s');
  clock.advance(10000);
  drv.status(gone);
  await waitFor(() => seen('idle-gone') === 2);

  const here = await drv.open(makeDevice({ protocol: 'docker', conn: { container: 'nohc' } }));
  const before = seen('nohc');
  drv.status(here);
  await waitFor(() => seen('nohc') === before + 1);
  assert.deepEqual(drv.status(here), { reachable: true });

  const readDev = await drv.open(makeDevice({ protocol: 'docker', conn: { container: 'web' } }));
  await drv.read(readDev, tags('running'));
  const afterRead = seen('web');
  clock.advance(60000);
  assert.deepEqual(drv.status(readDev), { reachable: true });
  await sleep(30);
  assert.equal(seen('web'), afterRead, 'a device that is read is not checked again');

  const engineDev = await drv.open(makeDevice({ protocol: 'docker', conn: {} }));
  const total = engine.requests.length;
  assert.deepEqual(drv.status(engineDev), { reachable: true });
  await sleep(30);
  assert.equal(engine.requests.length, total, 'the engine summary has no container to look for');
});

test('status() follows the reads: unreachable after a failed read, reachable again after a good one', async () => {
  const { drv } = setup();
  const h = await drv.open(makeDevice({ protocol: 'docker', conn: { container: 'missing' } }));
  await drv.read(h, tags('running'));
  assert.deepEqual(drv.status(h), { reachable: false, reason: 'docker/no_such_container' });
  const ok = await drv.open(makeDevice({ protocol: 'docker', conn: { container: 'web' } }));
  await drv.read(ok, tags('running'));
  assert.deepEqual(drv.status(ok), { reachable: true });
});

test('over TCP to a "host" (e.g. a socket proxy)', async () => {
  const tcp = await startEngine({ port: 0, host: '127.0.0.1' });
  try {
    const { port } = tcp.server.address();
    const { drv } = setup({ options: { host: `http://127.0.0.1:${port}` } });
    assert.deepEqual((await read(drv, { container: 'web' }, tags('running', 'health'))).res.values, { running: 1, health: 1 });
    assert.deepEqual(tcp.requests, ['GET /containers/web/json']);
  } finally {
    await tcp.close();
  }
});

test('switched off (no socketPath/host): not listed, but a device configured earlier reads docker/no_socket', async () => {
  for (const docker of [{}, undefined]) {
    const log = createCaptureLog();
    const r = await createDriverRegistry({ config: { gateway: 'gw-test-1', docker }, home: dir, log, clock: realClock });
    assert.ok(!r.protocols().includes('docker'));
    assert.equal(log.lines.filter((l) => l.level !== 'debug').length, 0, 'switched off is not a problem');
    const inst = r.forProtocol('docker');
    const n = engine.requests.length;
    const h = await inst.open(makeDevice({ protocol: 'docker', conn: { container: 'web' } }));
    const res = await inst.read(h, tags('running'), { reason: 'interval', signal: new AbortController().signal });
    assert.deepEqual(res, { values: {}, errors: { running: 'docker/no_socket' }, reachable: false, reason: 'docker/no_socket' });
    assert.equal(engine.requests.length, n, 'nothing is sent anywhere, the default socket included');
    assert.equal(log.lines.filter((l) => /not switched on in config\.json/.test(l.msg)).length, 1, 'said once, for the device');
  }
});

test('switched on: listed when socketPath or host is usable; an invalid section is logged once and not listed', async () => {
  const on = async (docker) => {
    const log = createCaptureLog();
    const r = await createDriverRegistry({ config: { gateway: 'gw-test-1', docker }, home: dir, log, clock: realClock });
    return { r, log };
  };
  const a = await on({ socketPath: sock() });
  assert.ok(a.r.protocols().includes('docker'));
  assert.match(a.log.text(), /docker: reading the Docker engine at .*(d\.sock|sgw-dk-d-\d+)/);
  const inst = a.r.forProtocol('docker');
  const h = await inst.open(makeDevice({ protocol: 'docker', conn: { container: 'web' } }));
  assert.deepEqual((await inst.read(h, tags('running'), { reason: 'interval', signal: new AbortController().signal })).values, { running: 1 });
  assert.ok((await on({ host: 'http://127.0.0.1:2375' })).r.protocols().includes('docker'));
  const bad = await on({ host: 'https://h:2376' });
  assert.ok(!bad.r.protocols().includes('docker'));
  bad.r.forProtocol('docker');
  assert.equal(bad.log.lines.filter((l) => l.level === 'error' && /TLS to the engine is not supported/.test(l.msg)).length, 1, 'logged at start, not again on create');
});

// ─── container names in the capability report ────────────────────────────────────────────

const LISTED = ['booting', 'long-dead', 'new', 'newer-engine', 'paused', 'sick', 'stopped', 'web'];
const dockerRegistry = (docker, { clock = realClock, log = createCaptureLog() } = {}) => createDriverRegistry({ config: { gateway: 'gw-test-1', docker }, home: dir, log, clock })
  .then((r) => ({ r, log }));

test('pickContainerNames: as docker ps -a shows them — no "/", only valid names, de-duplicated, sorted, at most 100', () => {
  assert.deepEqual(pickContainerNames(LIST), LISTED);
  const odd = [
    { Names: ['/web', '/proxy/web-link'] }, // a legacy link alias has a "/" inside: dropped
    { Names: ['/web'] },
    { Names: ['/Zeta', '/alpha.1', 'no-slash'] },
    { Names: ['/-flag', '/.hidden', '/has space', `/${'x'.repeat(129)}`, '/', 42, null] },
    { Names: 'not-a-list' },
    { Id: 'no-names' },
    null,
  ];
  assert.deepEqual(pickContainerNames(odd), ['Zeta', 'alpha.1', 'no-slash', 'web']);
  assert.deepEqual(pickContainerNames({ not: 'a list' }), []);
  const many = Array.from({ length: 150 }, (_, i) => ({ Names: [`/c${String(149 - i).padStart(3, '0')}`] }));
  const names = pickContainerNames(many);
  assert.equal(names.length, DOCKER_NAME_REPORT.maxNames);
  assert.deepEqual([names[0], names.at(-1)], ['c000', 'c099'], 'the first 100 in order');
});

test('switched on: refreshCapabilities puts the container names in sensorModels.docker — one list request, names only', async () => {
  const { r, log } = await dockerRegistry({ socketPath: sock() });
  assert.ok(r.protocols().includes('docker'));
  assert.deepEqual(r.capabilities().sensorModels, {}, 'nothing until the list was read');
  const n = engine.requests.length;
  assert.equal(await r.refreshCapabilities(), true);
  assert.deepEqual(engine.requests.slice(n), ['GET /containers/json?all=1']);
  assert.deepEqual(r.capabilities().sensorModels, { docker: LISTED });
  assert.equal(log.lines.filter((l) => /docker: reporting the names of 8 containers to the platform/.test(l.msg)).length, 1);
  assert.equal(await r.refreshCapabilities(), false, 'the same list is no change');
  assert.ok(!JSON.stringify([r.capabilities(), log.lines]).includes(SECRET), 'labels never surface');
  assert.equal(await r.refreshCapabilities({ protocols: new Set(['host']) }), false);
  assert.equal(engine.requests.length, n + 2, 'no Docker device asked about: no request');
  try {
    // A container created, one removed, one renamed.
    engine.state.list = [...LIST.filter((c) => c.Id !== 'a' && c.Id !== 'b'), { Id: 'z', Names: ['/added'], State: 'created' }, { Id: 'b', Names: ['/renamed'], State: 'exited' }];
    assert.equal(await r.refreshCapabilities({ protocols: new Set(['docker']) }), true);
    assert.deepEqual(r.capabilities().sensorModels.docker, ['added', 'booting', 'long-dead', 'new', 'newer-engine', 'paused', 'renamed', 'sick']);
    // The engine failing later keeps the last list (said once).
    engine.state.override = (req, res) => { res.writeHead(500); res.end('{}'); };
    assert.equal(await r.refreshCapabilities(), false);
    assert.equal(await r.refreshCapabilities(), false);
    assert.deepEqual(r.capabilities().sensorModels.docker, ['added', 'booting', 'long-dead', 'new', 'newer-engine', 'paused', 'renamed', 'sick']);
    assert.equal(log.lines.filter((l) => l.level === 'warn' && /could not list the containers \(docker\/api_error: .*\); keeping the last list/.test(l.msg)).length, 1);
  } finally {
    engine.state.list = LIST;
    engine.state.override = null;
  }
  const empty = await dockerRegistry({ socketPath: sock() });
  engine.state.list = [];
  try {
    assert.equal(await empty.r.refreshCapabilities(), true);
    assert.deepEqual(empty.r.capabilities().sensorModels, { docker: [] }, 'an engine with no containers: an empty list');
  } finally {
    engine.state.list = LIST;
  }
});

test('"reportContainers": false keeps the names out and asks the engine nothing; a value that is not a boolean counts as false', async () => {
  for (const [reportContainers, warned] of [[false, 0], ['false', 1], [0, 1]]) {
    const { r, log } = await dockerRegistry({ socketPath: sock(), reportContainers });
    const n = engine.requests.length;
    assert.equal(await r.refreshCapabilities(), false);
    assert.equal(engine.requests.length, n);
    assert.ok(r.protocols().includes('docker'), 'still listed: devices still read');
    assert.deepEqual(r.capabilities().sensorModels, {});
    assert.equal(log.lines.filter((l) => l.level === 'warn' && /"docker\.reportContainers" in config\.json must be true or false/.test(l.msg)).length, warned);
  }
  for (const reportContainers of [true, null]) {
    const { r } = await dockerRegistry({ socketPath: sock(), reportContainers });
    assert.equal(await r.refreshCapabilities(), true);
    assert.deepEqual(r.capabilities().sensorModels, { docker: LISTED });
  }
});

test('switched off: no discovery, no key, no request', async () => {
  for (const docker of [{}, undefined, { reportContainers: true }]) {
    const { r } = await dockerRegistry(docker);
    const n = engine.requests.length;
    assert.equal(await r.refreshCapabilities(), false);
    assert.equal(engine.requests.length, n);
    assert.ok(!r.protocols().includes('docker'));
    assert.deepEqual(r.capabilities().sensorModels, {});
  }
});

test('the engine down when the list is taken: docker listed without names, said once', async () => {
  const { r, log } = await dockerRegistry({ socketPath: join(dir, 'missing.sock') });
  assert.equal(await r.refreshCapabilities(), false);
  assert.equal(await r.refreshCapabilities(), false);
  assert.ok(r.protocols().includes('docker'));
  assert.deepEqual(r.capabilities().sensorModels, {});
  assert.equal(log.lines.filter((l) => l.level === 'warn' && /could not list the containers \(docker\/no_socket: cannot reach the Docker engine .*\); reporting docker without container names/.test(l.msg)).length, 1);
});

test('a slow engine: the list is given up after 2 s and docker stays listed without names', async () => {
  const clock = createFakeClock(NOW);
  engine.state.override = () => { /* never answers */ };
  try {
    const { r } = await dockerRegistry({ socketPath: sock() }, { clock });
    const n = engine.requests.length;
    let settled = false;
    const p = r.refreshCapabilities().then((v) => { settled = true; return v; });
    await waitFor(() => engine.requests.length > n, { what: 'the list request' });
    assert.deepEqual(engine.requests.slice(n), ['GET /containers/json?all=1']);
    clock.advance(DOCKER_NAME_REPORT.timeoutMs - 1);
    await sleep(5);
    assert.equal(settled, false);
    clock.advance(1);
    assert.equal(await p, false);
    assert.deepEqual(r.capabilities().sensorModels, {});
    assert.ok(r.protocols().includes('docker'));
    assert.equal(clock.pending(), 0, 'no timer left behind');
  } finally {
    engine.state.override = null;
  }
});

test('pingDocker for diagnostics', async () => {
  assert.deepEqual(await pingDocker({ socketPath: sock() }), { ok: true, target: sock() });
  const no = await pingDocker({ socketPath: join(dir, 'none.sock') });
  assert.equal(no.ok, false);
  assert.equal(no.reason, 'docker/no_socket');
  assert.equal((await pingDocker({ host: 'ftp://x' })).reason, 'docker/no_socket');
  const off = await pingDocker({});
  assert.equal(off.reason, 'docker/no_socket');
  assert.match(off.message, /not switched on/);
});

test('cpuPercent and pickStats follow the docker CLI', () => {
  assert.equal(cpuPercent({ total: 100, system: 1000 }, { total: 150, system: 1100, online: 2 }), 100);
  assert.equal(cpuPercent({ total: 100, system: 1000 }, { total: 100, system: 1100, online: 2 }), 0, 'idle is a real 0');
  assert.equal(cpuPercent(null, { total: 1, system: 1, online: 1 }), undefined);
  assert.equal(cpuPercent({ total: 200, system: 1000 }, { total: 100, system: 1100, online: 1 }), undefined, 'a counter reset gives no figure');
  assert.equal(cpuPercent({ total: 100, system: 1000 }, { total: 150, system: 1000, online: 1 }), undefined);
  const s = pickStats({ cpu_stats: { cpu_usage: { total_usage: 9, percpu_usage: [1, 2, 3] }, system_cpu_usage: 99 }, precpu_stats: { cpu_usage: { total_usage: 4 }, system_cpu_usage: 50 }, memory_stats: { usage: 100, limit: 400, stats: { cache: 20 } } });
  assert.deepEqual(s, { cpu: { total: 9, system: 99, online: 3 }, precpu: { total: 4, system: 50 }, memUsed: 80, memLimit: 400 });
  assert.equal(pickStats({ memory_stats: {} }).memUsed, undefined, 'no figures is not 0');
});

// ─── the driver contract ─────────────────────────────────────────────────────────────────

test('honours the driver contract (synacl-gateway/testing): a container and the engine summary', async () => {
  await assertDriver(dockerDriver, { device: { conn: { container: 'web' }, tags: tags('running', 'health', 'cpu_pct', 'mem_used_pct') }, options: { socketPath: sock() } });
  await assertDriver(dockerDriver, { device: { conn: {}, tags: tags('containers.running', 'containers.unhealthy') }, options: { socketPath: sock() } });
  await assertDriver(dockerDriver, { device: { conn: { container: 'gone' }, tags: tags('running') }, options: { socketPath: join(dir, 'missing.sock') } });
  await assertDriver(dockerDriver, { device: { conn: { container: 'web' }, tags: tags('running') }, options: {} });
});
