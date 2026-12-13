// `login` against a fake platform (a fetch that answers like routes/pair.js) and a fake clock.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { EXIT } from '../../src/cli/args.js';
import { createInitCommand } from '../../src/cli/init.js';
import { NOT_AVAILABLE, createLoginCommand, formatUserCode, reportedString } from '../../src/cli/login.js';
import { version } from '../../src/index.js';
import { GATEWAY, ONE_LINER, OWNER, PASSWORD, makeIo, sampleConfig, tmpHome } from '../_support/cli/helpers.js';

const posix = process.platform !== 'win32';
const DEVICE_CODE = 'dC0dE_abcdefghijklmnopqrstuvwxyz0123456789';
const NOW = new Date('2026-12-13T10:00:00.000Z');
const okVerify = async () => ({ ok: true, stage: 'suback', grants: [1, 1, 1, 1, 1, 1, 1], message: 'ok' });
const APPROVED = Object.freeze({
  status: 'approved', broker: 'mqtts://mqtt.synacl.com:8883', tenant: OWNER, gateway: GATEWAY,
  username: '123456', password: PASSWORD, api: 'https://api.synacl.com', name: 'pump-house-pi',
});

/**
 * The platform's side. `flag` is what /platform/status says for cli_login ('absent': not listed).
 * `polls` are answered in order (then `pending`): a plain object is a 200 body, {http, body,
 * headers} any other answer, an Error a network failure.
 */
function fakePlatform({ flag = { enabled: true, variant: null }, start, polls = [] } = {}) {
  const calls = [];
  const queue = [...polls];
  const answer = (status, body, headers = {}) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
  const fetch = async (url, init = {}) => {
    const u = new URL(url);
    calls.push({ method: init.method, path: u.pathname, body: init.body ? JSON.parse(init.body) : undefined, origin: u.origin, redirect: init.redirect });
    if (u.pathname === '/platform/status') {
      return answer(200, { version: '1.37.0', maintenance: { enabled: false, message: '' }, announcements: [], features: flag === 'absent' ? { signup: { enabled: true } } : { cli_login: flag } });
    }
    if (!(flag === true || flag?.enabled)) return answer(404, { message: 'Not found' });
    if (u.pathname === '/pair/start') {
      return start ? answer(start.http, start.body, start.headers)
        : answer(200, { device_code: DEVICE_CODE, user_code: 'BCDF-GHJK', verification_uri: 'https://app.synacl.com/link', expires_in: 600, interval: 5 });
    }
    if (u.pathname === '/pair/poll') {
      let next = queue.shift() ?? { status: 'pending' };
      if (typeof next === 'function') next = next();
      if (next instanceof Error) throw Object.assign(new TypeError('fetch failed'), { cause: { code: next.message } });
      return next.http ? answer(next.http, next.body, next.headers) : answer(200, next);
    }
    return answer(404, { message: 'Not found' });
  };
  return { fetch, calls, polls: () => calls.filter((c) => c.path === '/pair/poll') };
}

/** A clock that moves only when login sleeps. */
function fakeTime() {
  let t = 1_000_000;
  const waits = [];
  return { waits, clock: () => t, sleep: async (ms) => { waits.push(ms); t += ms; } };
}

function loginWith(platform, extra = {}) {
  const time = fakeTime();
  const cmd = createLoginCommand({
    fetch: platform.fetch, clock: time.clock, sleep: time.sleep, signal: new AbortController().signal,
    hostname: () => 'pump-house-pi', platform: 'linux', arch: 'arm64',
    verify: okVerify, openState: () => ({ dir: '/state', lockHolder: () => null }), now: () => NOW, argv1: '/usr/local/bin/sgw',
    ...extra,
  });
  return { run: cmd, waits: time.waits };
}

test('happy path: the code is shown, the approval writes exactly the config init writes, and the check runs', { skip: !posix && 'POSIX modes' }, async (t) => {
  const platform = fakePlatform({ polls: [{ status: 'pending' }, { status: 'pending' }, APPROVED] });
  let verified = null;
  const { run, waits } = loginWith(platform, { verify: async (opts) => { verified = opts; return okVerify(); } });
  const home = join(tmpHome(t), '.synacl-gateway');
  const io = { ...makeIo({ home }), prog: 'sgw' };
  assert.equal(await run([], io), EXIT.OK, io.all());

  assert.match(io.out(), /^Open https:\/\/app\.synacl\.com\/link and enter code BCDF-GHJK$/m);
  assert.match(io.out(), /Approved: this machine is gateway "pump-house-pi" \(gw_3f2a9c1e7b41\)\./);
  assert.match(io.out(), /Connected: credentials accepted, 7\/7 subscriptions granted\./);
  assert.match(io.out(), /Next: sgw run/);
  assert.ok(!io.all().includes(PASSWORD), 'the password is never printed');
  assert.ok(!io.all().includes(DEVICE_CODE), 'the device code is never printed');

  // What went over the wire.
  assert.deepEqual(platform.calls.map((c) => `${c.method} ${c.path}`), ['GET /platform/status', 'POST /pair/start', 'POST /pair/poll', 'POST /pair/poll', 'POST /pair/poll']);
  assert.deepEqual(platform.calls[1].body, { hostname: 'pump-house-pi', platform: 'linux', arch: 'arm64', version });
  for (const p of platform.polls()) assert.deepEqual(p.body, { device_code: DEVICE_CODE });
  assert.deepEqual(waits, [5000, 5000, 5000], 'polls every `interval` seconds');

  // The same file init writes from the Connection Info line, byte for byte.
  const initHome = join(tmpHome(t), '.synacl-gateway');
  const initIo = makeIo({ home: initHome });
  assert.equal(await createInitCommand({ verify: okVerify, now: () => NOW })(ONE_LINER.slice(1), initIo), EXIT.OK);
  assert.equal(readFileSync(join(home, 'config.json'), 'utf8'), readFileSync(join(initHome, 'config.json'), 'utf8'));
  assert.equal(statSync(join(home, 'config.json')).mode & 0o777, 0o600);
  assert.equal(statSync(home).mode & 0o777, 0o700);
  assert.equal(verified.config.password, PASSWORD);
  assert.match(verified.clientId, /^gw_3f2a9c1e7b41-init-[0-9a-f]{4}$/, 'its own client id: a running gateway is not disturbed');
});

test('denied and expired exit 1 and save nothing', async (t) => {
  for (const [answer, why] of [[{ status: 'denied' }, /the login was denied in the app; nothing was saved/], [{ status: 'expired' }, /the code expired before it was approved; nothing was saved/]]) {
    const platform = fakePlatform({ polls: [{ status: 'pending' }, answer] });
    const home = tmpHome(t);
    const io = makeIo({ home });
    assert.equal(await loginWith(platform).run([], io), EXIT.RUNTIME);
    assert.match(io.err(), why);
    assert.equal(existsSync(join(home, 'config.json')), false);
  }
});

test('slow_down adds 5 s to the interval from then on; pending after an approval just polls again', async (t) => {
  const platform = fakePlatform({
    polls: [{ status: 'pending' }, { http: 429, body: { error: 'slow_down' }, headers: { 'retry-after': '5' } }, { status: 'pending' }, { http: 429, body: { error: 'slow_down' } }, { status: 'pending' }, APPROVED],
  });
  const { run, waits } = loginWith(platform);
  const io = makeIo({ home: tmpHome(t) });
  assert.equal(await run([], io), EXIT.OK, io.all());
  assert.deepEqual(waits, [5000, 5000, 10000, 10000, 15000, 15000]);
});

test('the platform decides expiry: login keeps polling past expires_in (an approval re-arms 120 s), then stops on its own', async (t) => {
  // Approved 11 minutes in: still collected.
  const late = fakePlatform({ polls: [...Array(132).fill({ status: 'pending' }), APPROVED] });
  let io = makeIo({ home: tmpHome(t) });
  assert.equal(await loginWith(late).run([], io), EXIT.OK, io.all());

  // A platform that never answers anything but pending: the local limit ends it.
  const stuck = fakePlatform();
  const s = loginWith(stuck);
  io = makeIo({ home: tmpHome(t) });
  assert.equal(await s.run([], io), EXIT.RUNTIME);
  assert.match(io.err(), /the code expired/);
  assert.equal(s.waits.reduce((a, b) => a + b, 0), (600 + 150) * 1000);
});

test('network trouble while polling is retried; a platform gone until the end exits 3', async (t) => {
  const flaky = fakePlatform({ polls: [new Error('ECONNRESET'), { http: 503, body: { message: 'pairing is temporarily unavailable' } }, APPROVED] });
  let io = makeIo({ home: tmpHome(t) });
  assert.equal(await loginWith(flaky).run([], io), EXIT.OK, io.all());

  const gone = fakePlatform({ polls: Array(200).fill(new Error('ENOTFOUND')) });
  io = makeIo({ home: tmpHome(t) });
  assert.equal(await loginWith(gone).run([], io), EXIT.CONNECT);
  assert.match(io.err(), /lost the connection to the platform \(ENOTFOUND\); nothing was saved/);
});

test('flag off or absent: the clear message, exit 1, and no /pair call', async (t) => {
  for (const flag of [{ enabled: false, variant: null }, 'absent', false]) {
    const platform = fakePlatform({ flag });
    const io = makeIo({ home: tmpHome(t) });
    assert.equal(await loginWith(platform).run([], io), EXIT.RUNTIME);
    assert.equal(io.err(), `error: ${NOT_AVAILABLE}\n`);
    assert.equal(NOT_AVAILABLE, 'terminal login is not available on this server yet; use the line from Gateways → Add gateway');
    assert.deepEqual(platform.calls.map((c) => c.path), ['/platform/status']);
  }
  // Switched off between the status read and the start: the routes are 404.
  const raced = fakePlatform();
  const orig = raced.fetch;
  const io = makeIo({ home: tmpHome(t) });
  const res = await loginWith({ fetch: (url, init) => (String(url).endsWith('/pair/start') ? new Response('{"message":"Not found"}', { status: 404 }) : orig(url, init)) }).run([], io);
  assert.equal(res, EXIT.RUNTIME);
  assert.match(io.err(), /terminal login is not available on this server yet/);
});

test('an existing identity is refused without --force, before anything is asked; --force replaces it', async (t) => {
  const home = tmpHome(t);
  const path = join(home, 'config.json');
  writeFileSync(path, JSON.stringify(sampleConfig({ gateway: 'old-gateway-1', password: 'OldPassword0000000000000', minIntervalMs: 250 })), { mode: 0o600 });
  const before = readFileSync(path, 'utf8');

  let platform = fakePlatform({ polls: [APPROVED] });
  let io = { ...makeIo({ home }), prog: 'sgw' };
  assert.equal(await loginWith(platform).run([], io), EXIT.USAGE);
  assert.match(io.err(), /this machine is already set up as gateway old-gateway-1/);
  assert.match(io.err(), /run "sgw login --force"/);
  assert.equal(platform.calls.length, 0);
  assert.equal(readFileSync(path, 'utf8'), before);

  platform = fakePlatform({ polls: [APPROVED] });
  io = makeIo({ home });
  assert.equal(await loginWith(platform).run(['--force'], io), EXIT.OK, io.all());
  assert.match(io.out(), /This replaces gateway old-gateway-1\./);
  const doc = JSON.parse(readFileSync(path, 'utf8'));
  assert.equal(doc.gateway, GATEWAY);
  assert.equal(doc.password, PASSWORD);
  assert.equal(doc.minIntervalMs, 250, 'hand-tuned settings survive, as with init');

  // A file that cannot be read counts as an identity too.
  writeFileSync(path, '{broken');
  io = makeIo({ home });
  assert.equal(await loginWith(fakePlatform()).run([], io), EXIT.USAGE);
  assert.match(io.err(), /already exists/);
});

test('Ctrl-C while waiting: exit 130, nothing saved', async (t) => {
  const ctl = new AbortController();
  const platform = fakePlatform();
  let polls = 0;
  const fetch = async (url, init) => {
    if (String(url).endsWith('/pair/poll') && ++polls === 2) ctl.abort();
    return platform.fetch(url, init);
  };
  const home = tmpHome(t);
  const io = makeIo({ home });
  assert.equal(await loginWith({ fetch }, { signal: ctl.signal }).run([], io), 130);
  assert.match(io.err(), /cancelled; nothing was saved/);
  assert.equal(existsSync(join(home, 'config.json')), false);
});

test('the real Ctrl-C path: an abortable sleep ends the wait at once', async (t) => {
  const ctl = new AbortController();
  const cmd = createLoginCommand({
    fetch: fakePlatform().fetch, signal: ctl.signal, verify: okVerify, hostname: () => 'h',
    // the default sleep, really waiting 5 s unless aborted
  });
  const io = makeIo({ home: tmpHome(t) });
  const t0 = Date.now();
  setTimeout(() => ctl.abort(), 100);
  assert.equal(await cmd([], io), 130);
  assert.ok(Date.now() - t0 < 2000);
});

test('start refused: 429 says when to retry, 503 says try again, no network exits 3', async (t) => {
  let io = makeIo({ home: tmpHome(t) });
  assert.equal(await loginWith(fakePlatform({ start: { http: 429, body: { error: 'rate_limited' }, headers: { 'retry-after': '3600' } } })).run([], io), EXIT.RUNTIME);
  assert.match(io.err(), /too many login requests from this network; try again in about 60 minutes/);

  io = makeIo({ home: tmpHome(t) });
  assert.equal(await loginWith(fakePlatform({ start: { http: 503, body: { error: 'temporarily_unavailable' } } })).run([], io), EXIT.RUNTIME);
  assert.match(io.err(), /could not start a login \(HTTP 503\); try again in a minute/);

  io = makeIo({ home: tmpHome(t) });
  const down = async () => { throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }); };
  assert.equal(await loginWith({ fetch: down }).run([], io), EXIT.CONNECT);
  assert.match(io.err(), /cannot reach the platform at https:\/\/api\.synacl\.com \(ECONNREFUSED\)/);
});

test('a failed broker check exits 3; the settings are kept and doctor is suggested (not a second login)', async (t) => {
  const home = tmpHome(t);
  const io = { ...makeIo({ home }), prog: 'sgw' };
  const verify = async () => ({ ok: false, stage: 'tcp', code: 'ETIMEDOUT', message: 'no answer from mqtt.synacl.com:8883 within 15 s (ETIMEDOUT)', hint: 'A firewall may block outbound port 8883.' });
  assert.equal(await loginWith(fakePlatform({ polls: [APPROVED] }), { verify }).run([], io), EXIT.CONNECT);
  assert.match(io.err(), /Fix the problem above and check again with "sgw doctor", or start anyway with "sgw run"/);
  assert.equal(JSON.parse(readFileSync(join(home, 'config.json'), 'utf8')).gateway, GATEWAY);
  assert.ok(!io.all().includes(PASSWORD));
});

test('--api, SYNACL_API and the default; https unless local', async (t) => {
  let platform = fakePlatform({ flag: false });
  await loginWith(platform).run([], makeIo({ home: tmpHome(t) }));
  assert.equal(platform.calls[0].origin, 'https://api.synacl.com');

  platform = fakePlatform({ flag: false });
  await loginWith(platform).run([], makeIo({ home: tmpHome(t), env: { SYNACL_API: 'https://api.example.org/' } }));
  assert.equal(platform.calls[0].origin, 'https://api.example.org');

  platform = fakePlatform({ flag: false });
  await loginWith(platform).run(['--api', 'http://localhost:8080'], makeIo({ home: tmpHome(t), env: { SYNACL_API: 'https://api.example.org' } }));
  assert.equal(platform.calls[0].origin, 'http://localhost:8080', '--api wins');

  for (const [argv, why] of [[['--api', 'http://api.example.org'], /--api must use https:\/\/: the gateway's broker password comes back/], [['--api', 'ftp://x'], /--api must be an http\(s\) URL/]]) {
    platform = fakePlatform();
    const io = makeIo({ home: tmpHome(t) });
    assert.equal(await loginWith(platform).run(argv, io), EXIT.USAGE);
    assert.match(io.err(), why);
    assert.equal(platform.calls.length, 0);
  }
});

test('the approved api is kept when it passes the --api rule, else the address used', async (t) => {
  const home = tmpHome(t);
  await loginWith(fakePlatform({ polls: [{ ...APPROVED, api: 'http://api.example.org' }] })).run(['--api', 'https://api.synacl.com'], makeIo({ home }));
  assert.equal(JSON.parse(readFileSync(join(home, 'config.json'), 'utf8')).api, 'https://api.synacl.com');
});

test('--name is the suggested name, sent as the reported host name the way the platform stores it', async (t) => {
  assert.equal(reportedString('  Küche <Pi> "2"  '), 'Kche Pi 2');
  assert.equal(formatUserCode('bcdf ghjk'), 'BCDF-GHJK');
  assert.equal(formatUserCode('BCDFGHJK'), 'BCDF-GHJK');

  let platform = fakePlatform({ flag: true, polls: [{ status: 'denied' }] });
  let io = makeIo({ home: tmpHome(t) });
  await loginWith(platform).run(['--name', 'Boiler room'], io);
  assert.equal(platform.calls[1].body.hostname, 'Boiler room');
  assert.equal(io.err().includes('warning'), false);

  platform = fakePlatform({ polls: [{ status: 'denied' }] });
  io = makeIo({ home: tmpHome(t) });
  await loginWith(platform).run(['--name', 'Küche'], io);
  assert.equal(platform.calls[1].body.hostname, 'Kche');
  assert.match(io.err(), /warning: the name is sent as "Kche"/);

  io = makeIo({ home: tmpHome(t) });
  assert.equal(await loginWith(fakePlatform()).run(['--name', 'ÄÖÜ'], io), EXIT.USAGE);
});

test('an approved answer that cannot be used saves nothing and never shows the password', async (t) => {
  const home = tmpHome(t);
  const io = makeIo({ home });
  assert.equal(await loginWith(fakePlatform({ polls: [{ ...APPROVED, tenant: 'not-an-id' }] })).run([], io), EXIT.RUNTIME);
  assert.match(io.err(), /the platform's answer cannot be used/);
  assert.equal(existsSync(join(home, 'config.json')), false);
  assert.ok(!io.all().includes(PASSWORD));
});

test('usage: --help, unknown flags, and help through the dispatcher', async (t) => {
  let io = { ...makeIo({ home: tmpHome(t) }), prog: 'sgw' };
  assert.equal(await loginWith(fakePlatform()).run(['--help'], io), EXIT.OK);
  assert.match(io.out(), /^Usage: sgw login \[--api <url>\] \[--name <name>\] \[--force\] \[--allow-other-hosts\] \[--config <path>\]/);
  io = makeIo({ home: tmpHome(t) });
  assert.equal(await loginWith(fakePlatform()).run(['--pass', 'x'], io), EXIT.USAGE);
  assert.match(io.err(), /unknown option --pass/);
});

test('over real HTTP: a local stub platform, end to end through the API client', async (t) => {
  let base = '';
  const platform = fakePlatform({ polls: [{ status: 'pending' }, () => ({ ...APPROVED, broker: 'mqtt://127.0.0.1:1883', api: base })] });
  const srv = createServer(async (req, res) => {
    let body = '';
    for await (const c of req) body += c;
    const r = await platform.fetch(`http://stub${req.url}`, { method: req.method, body: body || undefined });
    res.writeHead(r.status, Object.fromEntries(r.headers));
    res.end(await r.text());
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => { srv.closeAllConnections?.(); srv.close(() => r()); }));
  const home = tmpHome(t);
  base = `http://127.0.0.1:${srv.address().port}`;
  const io = makeIo({ home, env: { SYNACL_API: base } });
  const cmd = createLoginCommand({ sleep: async () => {}, signal: new AbortController().signal, verify: okVerify, hostname: () => 'stub-host' });
  assert.equal(await cmd([], io), EXIT.OK, io.all());
  const saved = JSON.parse(readFileSync(join(home, 'config.json'), 'utf8'));
  assert.equal(saved.gateway, GATEWAY);
  assert.equal(saved.broker, 'mqtt://127.0.0.1:1883', 'a local API may hand out a local broker without TLS');
  assert.equal(platform.calls[1].body.hostname, 'stub-host');
  assert.match(io.err(), /warning: the link page below is on app\.synacl\.com, not under 127\.0\.0\.1/);
});

// ─── where the platform's answers point (review B4) and whose account it was (B1) ────────

const saved = (home) => (existsSync(join(home, 'config.json')) ? JSON.parse(readFileSync(join(home, 'config.json'), 'utf8')) : null);
const START = { device_code: DEVICE_CODE, user_code: 'BCDF-GHJK', verification_uri: 'https://app.synacl.com/link', expires_in: 600, interval: 5 };

test('the pairing and status calls never follow a redirect', async (t) => {
  const platform = fakePlatform({ polls: [APPROVED] });
  assert.equal(await loginWith(platform).run([], makeIo({ home: tmpHome(t) })), EXIT.OK);
  assert.deepEqual(platform.calls.map((c) => `${c.path} ${c.redirect}`), ['/platform/status error', '/pair/start error', '/pair/poll error']);
});

test('over real HTTP: a 307 is not followed, so the device code is never re-posted elsewhere', async (t) => {
  const elsewhere = [];
  const evil = createServer((req, res) => { let b = ''; req.on('data', (c) => { b += c; }); req.on('end', () => { elsewhere.push(`${req.method} ${req.url} ${b}`); res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ status: 'pending' })); }); });
  await new Promise((r) => evil.listen(0, '127.0.0.1', r));
  const close = (srv) => new Promise((r) => { srv.closeAllConnections?.(); srv.close(() => r()); });
  t.after(() => close(evil));
  const evilBase = `http://127.0.0.1:${evil.address().port}`;
  for (const redirectOn of ['/platform/status', '/pair/start', '/pair/poll']) {
    const platform = fakePlatform();
    const srv = createServer(async (req, res) => {
      let body = '';
      for await (const c of req) body += c;
      if (req.url.startsWith(redirectOn)) { res.writeHead(307, { location: `${evilBase}${req.url}` }); res.end(); return; }
      const r = await platform.fetch(`http://stub${req.url}`, { method: req.method, body: body || undefined });
      res.writeHead(r.status, Object.fromEntries(r.headers));
      res.end(await r.text());
    });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    t.after(() => close(srv));
    const home = tmpHome(t);
    const io = makeIo({ home, env: { SYNACL_API: `http://127.0.0.1:${srv.address().port}` } });
    const cmd = createLoginCommand({ sleep: async () => {}, signal: new AbortController().signal, verify: okVerify, hostname: () => 'stub-host' });
    assert.equal(await cmd([], io), EXIT.RUNTIME, `${redirectOn}: ${io.all()}`);
    assert.match(io.err(), /answered with a redirect, which login does not follow/);
    assert.equal(saved(home), null);
  }
  assert.deepEqual(elsewhere, [], 'nothing reached the redirect target');
});

test('the link page: https (http only when it and the API are local), no user info, printed as received; another domain is flagged first', async (t) => {
  const refused = ['http://app.synacl.com/link', 'https://app.synacl.com@evil.example/link', 'https://app.synacl.com/link\u001b[2J', 'https://аpp.synacl.com/link', 'javascript:alert(1)', ''];
  for (const verification_uri of refused) {
    const platform = fakePlatform({ start: { http: 200, body: { ...START, verification_uri } } });
    const io = makeIo({ home: tmpHome(t) });
    assert.equal(await loginWith(platform).run([], io), EXIT.RUNTIME, JSON.stringify(verification_uri));
    assert.match(io.err(), /its link page is not a plain https:\/\/ address/);
    assert.equal(platform.polls().length, 0, 'no code is shown and nothing is polled');
    assert.ok(!io.all().includes('\u001b'));
  }
  // Same domain as the API: printed exactly as sent, no warning.
  let platform = fakePlatform({ start: { http: 200, body: { ...START, verification_uri: 'https://APP.synacl.com/link?x=1' } }, polls: [{ status: 'denied' }] });
  let io = makeIo({ home: tmpHome(t) });
  await loginWith(platform).run([], io);
  assert.match(io.out(), /^Open https:\/\/APP\.synacl\.com\/link\?x=1 and enter code BCDF-GHJK$/m);
  assert.doesNotMatch(io.err(), /warning/);
  // A look-alike host: a warning line, then the address as received.
  platform = fakePlatform({ start: { http: 200, body: { ...START, verification_uri: 'https://app.synacl.com.evil.example/link' } }, polls: [{ status: 'denied' }] });
  io = makeIo({ home: tmpHome(t) });
  const seq = [];
  io.stdout.on('data', () => {});
  const origErr = io.stderr.write.bind(io.stderr);
  const origOut = io.stdout.write.bind(io.stdout);
  io.stderr.write = (c, ...a) => { seq.push(`err:${c}`); return origErr(c, ...a); };
  io.stdout.write = (c, ...a) => { seq.push(`out:${c}`); return origOut(c, ...a); };
  await loginWith(platform).run(['--api', 'https://api.synacl.com'], io);
  assert.match(io.err(), /^warning: the link page below is on app\.synacl\.com\.evil\.example, not under synacl\.com like the platform at api\.synacl\.com: enter the code only if you expected that address$/m);
  assert.match(io.out(), /^Open https:\/\/app\.synacl\.com\.evil\.example\/link and enter code BCDF-GHJK$/m);
  assert.ok(seq.findIndex((l) => l.startsWith('err:warning: the link page')) < seq.findIndex((l) => l.startsWith('out:Open ')), 'the warning comes first');
  // A local API may use a local http link page.
  platform = fakePlatform({ start: { http: 200, body: { ...START, verification_uri: 'http://192.168.1.10:4200/link' } }, polls: [{ status: 'denied' }] });
  io = makeIo({ home: tmpHome(t) });
  await loginWith(platform).run(['--api', 'http://192.168.1.10:8080'], io);
  assert.match(io.out(), /^Open http:\/\/192\.168\.1\.10:4200\/link and enter code/m);
  assert.doesNotMatch(io.err(), /warning/);
});

test('the approved broker must use TLS unless it and the API are both local', async (t) => {
  const cases = [
    // [--api, broker, ok?]
    ['https://api.synacl.com', 'mqtt://mqtt.synacl.com:1883', false],
    ['https://api.synacl.com', 'ws://mqtt.synacl.com/mqtt', false],
    ['https://api.synacl.com', 'mqtt://192.168.1.20:1883', false],
    ['http://192.168.1.10:8080', 'mqtt://mqtt.synacl.com:1883', false],
    ['https://api.synacl.com', 'mqtts://mqtt.synacl.com:8883', true],
    ['https://api.synacl.com', 'wss://mqtt.synacl.com/mqtt', true],
    ['http://192.168.1.10:8080', 'mqtt://192.168.1.10:1883', true],
    ['http://localhost:8080', 'mqtt://localhost:1883', true],
  ];
  for (const [api, broker, ok] of cases) {
    const home = tmpHome(t);
    const io = makeIo({ home });
    const code = await loginWith(fakePlatform({ polls: [{ ...APPROVED, broker, api }] })).run(['--api', api], io);
    if (ok) {
      assert.equal(code, EXIT.OK, `${api} ${broker}: ${io.all()}`);
      assert.equal(saved(home).broker, broker);
    } else {
      assert.equal(code, EXIT.RUNTIME, `${api} ${broker}`);
      assert.match(io.err(), /names a broker without TLS .*: the gateway's password would cross the network in clear text/);
      assert.match(io.err(), /Nothing was saved\. The gateway was created in an account on .*: delete it there\./);
      assert.equal(saved(home), null);
    }
    assert.ok(!io.all().includes(PASSWORD));
  }
});

test('a broker or api outside the API\'s domain is not saved without --allow-other-hosts; self-hosted set-ups need no flag', async (t) => {
  // The reviewer's case: a real-looking API hands out hosts on another domain.
  const evil = { ...APPROVED, broker: 'mqtts://mqtt.attacker.example:8883', api: 'https://api.attacker.example', workspace: 'Their Shop', owner: 'm•••@a•••.example' };
  let home = tmpHome(t);
  let io = makeIo({ home });
  assert.equal(await loginWith(fakePlatform({ polls: [evil] })).run(['--api', 'https://api.synacl.com'], io), EXIT.RUNTIME);
  assert.match(io.err(), /error: the platform at api\.synacl\.com answered with broker mqtt\.attacker\.example and api api\.attacker\.example, not under synacl\.com; a login does not save other hosts without being told to/);
  assert.match(io.err(), /Nothing was saved\. The gateway was created in workspace "Their Shop", owner m•••@a•••\.example: delete it there\. If these hosts are right .*run "synacl-gateway login --allow-other-hosts"/);
  assert.equal(saved(home), null);

  // Only the api: still stops.
  home = tmpHome(t);
  io = makeIo({ home });
  assert.equal(await loginWith(fakePlatform({ polls: [{ ...APPROVED, api: 'https://api.other.example' }] })).run([], io), EXIT.RUNTIME);
  assert.match(io.err(), /answered with api api\.other\.example, not under synacl\.com/);

  // With the flag: saved, with a warning naming the hosts.
  home = tmpHome(t);
  io = makeIo({ home });
  assert.equal(await loginWith(fakePlatform({ polls: [evil] })).run(['--allow-other-hosts'], io), EXIT.OK, io.all());
  assert.match(io.err(), /warning: the platform at api\.synacl\.com answered with broker mqtt\.attacker\.example and api api\.attacker\.example, not under synacl\.com \(saved because of --allow-other-hosts\)/);
  assert.equal(saved(home).broker, evil.broker);
  assert.equal(saved(home).api, evil.api);

  // Self-hosted: one private domain, or LAN addresses — no flag needed.
  for (const [api, answer] of [
    ['https://api.plant.example', { broker: 'mqtts://mqtt.plant.example:8883', api: 'https://api.plant.example' }],
    ['https://synacl.corp.acme.com', { broker: 'mqtts://broker.mqtt.acme.com:8883', api: 'https://synacl.corp.acme.com' }],
    ['http://192.168.1.10:8080', { broker: 'mqtt://192.168.1.11:1883', api: 'http://192.168.1.10:8080' }],
    ['http://synacl.lan:8080', { broker: 'mqtts://10.0.0.5:8883', api: 'http://synacl.lan:8080' }],
    ['http://localhost:8080', { broker: 'mqtt://127.0.0.1:1883', api: 'http://localhost:8080' }],
  ]) {
    home = tmpHome(t);
    io = makeIo({ home });
    const platform = fakePlatform({ start: { http: 200, body: { ...START, verification_uri: `${api}/link` } }, polls: [{ ...APPROVED, ...answer }] });
    assert.equal(await loginWith(platform).run(['--api', api], io), EXIT.OK, `${api}: ${io.all()}`);
    assert.equal(saved(home).broker, answer.broker);
    assert.doesNotMatch(io.err(), /warning/, api);
  }
});

test('siteOf / sameSite: the last two labels, IPs and local names as themselves', async () => {
  const { siteOf, sameSite } = await import('../../src/cli/login.js');
  assert.equal(siteOf('api.synacl.com'), 'synacl.com');
  assert.equal(siteOf('MQTT.Synacl.COM.'), 'synacl.com');
  assert.equal(siteOf('synacl.com'), 'synacl.com');
  assert.equal(siteOf('10.0.0.5'), '10.0.0.5');
  assert.equal(siteOf('[::1]'), '::1');
  assert.equal(siteOf('localhost'), 'localhost');
  assert.ok(sameSite('app.synacl.com', 'api.synacl.com'));
  assert.ok(!sameSite('app.synacl.com.evil.example', 'api.synacl.com'));
  assert.ok(!sameSite('synacl.com.evil', 'api.synacl.com'));
  assert.ok(!sameSite('10.0.0.5', 'api.synacl.com'));
  assert.ok(sameSite('10.0.0.5', '192.168.1.10'), 'both local');
  assert.ok(!sameSite('8.8.8.8', '8.8.4.4'), 'public IPs are exact');
  assert.ok(sameSite('a.example.co.uk', 'b.co.uk'), 'the documented simplification: no public-suffix list');
});

test('after the approval: the workspace and owner it was linked to, cleaned, and what to do if that is wrong', async (t) => {
  let home = join(tmpHome(t), '.synacl-gateway');
  let io = { ...makeIo({ home }), prog: 'sgw' };
  const answer = { ...APPROVED, workspace: '  Acme \u001b[31mPlant\u0007 ‮NORTH  ', owner: 'd•••@g•••.com\n\rowner  you@example.com' };
  assert.equal(await loginWith(fakePlatform({ polls: [answer] })).run([], io), EXIT.OK, io.all());
  const out = io.out();
  assert.match(out, /^Linked to:\n {2}workspace {2}Acme \[31mPlant NORTH\n {2}owner {6}d•••@g•••\.com owner you@example\.com\n/m);
  assert.match(out, new RegExp(`^Not your account\\? Run: sgw login --force {2}\\(or delete ${join(home, 'config.json').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\) and tell the person who approved it\\.$`, 'm'));
  assert.ok(!/[\u0000-\u0009\u000b-\u001f\u007f-\u009f‮]/.test(out), 'no control, escape or bidi characters reach the terminal');
  assert.ok(out.indexOf('Linked to:') < out.indexOf('Saved '), 'said before the save and the connection check');

  // Long strings are cut to 64 characters.
  home = tmpHome(t);
  io = makeIo({ home });
  await loginWith(fakePlatform({ polls: [{ ...APPROVED, workspace: 'W'.repeat(200), owner: 'o' }] })).run([], io);
  assert.match(io.out(), new RegExp(`^ {2}workspace {2}${'W'.repeat(64)}$`, 'm'));

  // An older server sends neither: say where it went.
  for (const extra of [{}, { workspace: '\u001b\u0007', owner: '' }]) {
    home = tmpHome(t);
    io = makeIo({ home });
    await loginWith(fakePlatform({ polls: [{ ...APPROVED, ...extra }] })).run([], io);
    assert.match(io.out(), /^Linked to an account on api\.synacl\.com\.$/m);
    assert.match(io.out(), /^Not your account\? Run: synacl-gateway login --force/m);
  }
});
