// `wrap` against a local node:http server standing in for the ping host.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { chmodSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { EXIT } from '../../src/cli/args.js';
import { CHILD_ENV_DROPPED, OUTPUT_MAX, TailBuffer, childEnv, createWrapCommand, exitCodeOf, tailText } from '../../src/cli/wrap.js';
import { makeIo, tmpHome } from '../_support/cli/helpers.js';

const BIN = fileURLToPath(new URL('../../bin/synacl-gateway.js', import.meta.url));
const KEY = 'pk_Wrap0123456789abcdefXYZ';
const KEY2 = 'whsk_0123456789abcdef0123456789abcdef0123456789abcdef';
const NODE = process.execPath;
const posix = process.platform !== 'win32';

/** A ping host: records every request; `respond(hit)` picks the status (default 200). */
async function pingServer(t, respond = () => 200) {
  const hits = [];
  const srv = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', async () => {
      const hit = { method: req.method, url: req.url, type: req.headers['content-type'], body: body ? JSON.parse(body) : null };
      hits.push(hit);
      const status = await respond(hit, hits);
      res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8' });
      res.end(status === 200 ? 'OK' : 'Nope');
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => { srv.closeAllConnections?.(); srv.close(() => r()); }));
  return { base: `http://127.0.0.1:${srv.address().port}`, hits };
}

/** An address nothing listens on. */
async function deadBase() {
  const srv = createServer();
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const { port } = srv.address();
  await new Promise((r) => srv.close(r));
  return `http://127.0.0.1:${port}`;
}

function ioFor(t, { base, env = {}, home } = {}) {
  return makeIo({ home: home ?? tmpHome(t), env: { PATH: process.env.PATH, ...(base ? { SYNACL_PING_URL: base } : {}), ...env } });
}

/** No real waits between retries, and signals from a private emitter (never the test process's). */
const wrapWith = (deps = {}) => createWrapCommand({ sleep: async () => {}, signals: new EventEmitter(), ...deps });
const job = (code) => ['--', NODE, '-e', code];

async function until(cond, ms = 10000) {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 10));
  }
}

test('exit 0: start, then /0 with duration_s and no output; the output passes through untouched', async (t) => {
  const s = await pingServer(t);
  const io = ioFor(t, { base: s.base });
  const code = await wrapWith()(['--key', KEY, ...job("process.stdout.write('hello \\x1b[32mout\\x1b[0m\\n'); process.stderr.write('hello err\\n')")], io);
  assert.equal(code, EXIT.OK);
  assert.equal(io.out(), 'hello \x1b[32mout\x1b[0m\n', 'the tee is byte for byte, colours included');
  assert.equal(io.err(), 'hello err\n');
  assert.deepEqual(s.hits.map((h) => `${h.method} ${h.url}`), [`GET /${KEY}/start`, `POST /${KEY}/0`]);
  assert.equal(s.hits[1].type, 'application/json');
  assert.deepEqual(Object.keys(s.hits[1].body), ['duration_s']);
  assert.ok(s.hits[1].body.duration_s >= 0 && s.hits[1].body.duration_s < 30);
});

test('exit 3: the code passes through and, by default, the output tail goes with it', async (t) => {
  const s = await pingServer(t);
  const io = ioFor(t, { base: s.base });
  const code = await wrapWith()(['--key', KEY, ...job("console.log('copying'); console.error('\\x1b[31mdisk full\\x1b[0m'); process.exit(3)")], io);
  assert.equal(code, 3);
  assert.equal(s.hits[1].url, `/${KEY}/3`);
  assert.equal(s.hits[1].body.output, 'copying\ndisk full');
});

test('--output always sends the tail on success; --output never sends none and leaves stdio to the command', async (t) => {
  const s = await pingServer(t);
  let io = ioFor(t, { base: s.base });
  assert.equal(await wrapWith()(['--key', KEY, '--output', 'always', ...job("console.log('all good')")], io), 0);
  assert.equal(s.hits[1].body.output, 'all good');

  const seen = [];
  const spy = (file, args, opts) => { seen.push(opts.stdio); return spawn(file, args, opts); };
  io = ioFor(t, { base: s.base });
  assert.equal(await wrapWith({ spawn: spy })(['--key', KEY, '--output', 'never', ...job('process.exit(3)')], io), 3);
  assert.deepEqual(seen, ['inherit']);
  assert.equal(s.hits[3].url, `/${KEY}/3`);
  assert.deepEqual(Object.keys(s.hits[3].body), ['duration_s']);
});

test('a missing command exits 127, one that cannot run 126; both are still reported', async (t) => {
  const s = await pingServer(t);
  let io = ioFor(t, { base: s.base });
  assert.equal(await wrapWith()(['--key', KEY, '--', 'synacl-no-such-command-x9'], io), 127);
  assert.match(io.err(), /wrap: synacl-no-such-command-x9: command not found/);
  assert.equal(s.hits[1].url, `/${KEY}/127`);
  assert.match(s.hits[1].body.output, /command not found/);

  if (!posix) return;
  const home = tmpHome(t);
  const script = join(home, 'not-executable.sh');
  writeFileSync(script, '#!/bin/sh\necho hi\n', { mode: 0o644 });
  io = ioFor(t, { base: s.base, home });
  assert.equal(await wrapWith()(['--key', KEY, '--', script], io), 126);
  assert.match(io.err(), /cannot run it \(EACCES\)/);
  assert.equal(s.hits[3].url, `/${KEY}/126`);
});

test('death by a signal is 128+n', { skip: !posix && 'POSIX signals' }, async (t) => {
  const s = await pingServer(t);
  const io = ioFor(t, { base: s.base });
  assert.equal(await wrapWith()(['--key', KEY, ...job("process.kill(process.pid, 'SIGTERM')")], io), 143);
  assert.equal(s.hits[1].url, `/${KEY}/143`);
  assert.equal(exitCodeOf({ code: null, signal: 'SIGKILL' }), 137);
  assert.equal(exitCodeOf({ code: 5, signal: null }), 5);
});

test('SIGINT, SIGTERM and SIGHUP are forwarded to the command; the handlers are removed afterwards', { skip: !posix && 'POSIX signals' }, async (t) => {
  const s = await pingServer(t);
  const io = ioFor(t, { base: s.base });
  const signals = new EventEmitter();
  const child = [
    "process.on('SIGHUP', () => console.log('got HUP'));",
    "process.on('SIGINT', () => console.log('got INT'));",
    "process.on('SIGTERM', () => process.exit(7));",
    "console.log('ready'); setInterval(() => {}, 1000);",
  ].join(' ');
  const running = wrapWith({ signals })(['--key', KEY, ...job(child)], io);
  await until(() => io.out().includes('ready'));
  signals.emit('SIGHUP');
  await until(() => io.out().includes('got HUP'));
  signals.emit('SIGINT');
  await until(() => io.out().includes('got INT'));
  signals.emit('SIGTERM');
  assert.equal(await running, 7);
  assert.equal(s.hits.at(-1).url, `/${KEY}/7`);
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) assert.equal(signals.listenerCount(sig), 0, sig);
});

test('the start ping never delays the job, and the finish waits for it to settle', async (t) => {
  const events = [];
  const fetchImpl = (url, init) => {
    if (url.endsWith('/start')) {
      events.push('start sent');
      return new Promise((_, reject) => init.signal.addEventListener('abort', () => { events.push('start timed out'); reject(new Error('aborted')); }));
    }
    events.push('finish sent');
    return Promise.resolve(new Response('OK'));
  };
  const spy = (file, args, opts) => {
    events.push('spawned');
    const c = spawn(file, args, opts);
    c.on('exit', () => events.push('job exited'));
    return c;
  };
  const io = ioFor(t, { base: 'http://127.0.0.1:9' });
  const code = await wrapWith({ fetch: fetchImpl, spawn: spy, startTimeoutMs: 1500 })(['--key', KEY, ...job('')], io);
  assert.equal(code, 0);
  assert.deepEqual(events, ['spawned', 'start sent', 'job exited', 'start timed out', 'finish sent']);
  assert.equal(io.err(), '', 'a failed start ping is not worth a line when the finish got through');
});

test('a ping host that fails never changes the exit code: 3 tries, then one line; -q silences it', async (t) => {
  const s = await pingServer(t, (hit) => (hit.method === 'POST' ? 503 : 200));
  let io = ioFor(t, { base: s.base });
  assert.equal(await wrapWith()(['--key', KEY, ...job('process.exit(4)')], io), 4);
  assert.equal(s.hits.filter((h) => h.method === 'POST').length, 3);
  const lines = io.err().trim().split('\n');
  assert.equal(lines.length, 1);
  assert.match(lines[0], /could not report the result to the monitor \(HTTP 503 after 3 tries\); the exit code \(4\) is the command's/);

  io = ioFor(t, { base: s.base });
  assert.equal(await wrapWith()(['-q', '--key', KEY, ...job('process.exit(4)')], io), 4);
  assert.equal(io.err(), '');

  // Nothing listening at all.
  io = ioFor(t, { base: await deadBase() });
  assert.equal(await wrapWith()(['--key', KEY, ...job('process.exit(0)')], io), 0);
  assert.match(io.err(), /could not report .*network error.*after 3 tries/);

  // 404 is final: one try, and a hint that does not repeat the key.
  const gone = await pingServer(t, (hit) => (hit.method === 'POST' ? 404 : 200));
  io = ioFor(t, { base: gone.base });
  assert.equal(await wrapWith()(['--key', KEY, ...job('process.exit(2)')], io), 2);
  assert.equal(gone.hits.filter((h) => h.method === 'POST').length, 1);
  assert.match(io.err(), /404 — check the key or the monitor name/);
});

test('the real timings: a host that never answers costs about 20 s at most, never the exit code', { timeout: 40000 }, async (t) => {
  // Accepts the connection and never answers.
  const srv = createServer(() => {});
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => { srv.closeAllConnections?.(); srv.close(() => r()); }));
  const io = ioFor(t, { base: `http://127.0.0.1:${srv.address().port}` });
  const t0 = Date.now();
  // Real sleeps and the real 5 s timeouts.
  assert.equal(await createWrapCommand({ signals: new EventEmitter() })(['--key', KEY, ...job('process.exit(6)')], io), 6);
  const took = Date.now() - t0;
  // The start's 5 s, then 3 tries of 4 s with 1 s and 2 s between them.
  assert.ok(took >= 19000 && took < 22500, `took ${took} ms`);
  assert.match(io.err(), /no answer within 4 s after 3 tries/);
});

test('the tail is the last 256 characters, cut on a character boundary, multi-byte text included', async (t) => {
  const s = await pingServer(t);
  const io = ioFor(t, { base: s.base });
  // 4-byte emoji (2 UTF-16 units each) after 3-byte euro signs, written in odd-sized chunks.
  const child = "const t = 'start ' + '€'.repeat(400) + ' 😀'.repeat(150) + ' end'; const b = Buffer.from(t); for (let i = 0; i < b.length; i += 7) process.stdout.write(b.subarray(i, i + 7)); process.exit(1)";
  assert.equal(await wrapWith()(['--key', KEY, ...job(child)], io), 1);
  const out = s.hits[1].body.output;
  assert.ok(out.length <= OUTPUT_MAX, `length ${out.length}`);
  assert.ok(out.length >= OUTPUT_MAX - 2);
  assert.ok(out.endsWith('😀 end'));
  assert.doesNotMatch(out, /^[\uDC00-\uDFFF]/, 'never starts with half a pair');
  assert.ok(!out.includes('�'), 'no broken characters');
  assert.equal(Buffer.from(out, 'utf8').toString('utf8'), out);
});

test('tailText: ANSI, carriage-return overwrites, control and bidi characters go; newlines stay', () => {
  assert.equal(tailText('\x1b[1;31mERROR\x1b[0m: \x1b]0;title\x07failed\x1b(B'), 'ERROR: failed');
  assert.equal(tailText('download 10%\rdownload 55%\rdownload 100%\r\ndone\n'), 'download 100%\ndone');
  assert.equal(tailText('a\x00b\x07c\x7fd\x85e\u202eF\u2066g\th'), 'abcdeFg h');
  assert.equal(tailText('\x9b1mC1 CSI\x9b0m'), 'C1 CSI');
  assert.equal(tailText('one\n\n\n\n\ntwo   \n  '), 'one\n\ntwo');
  assert.equal(tailText('\n\x1b[2K\r\n'), '');
  const s = `x${'😀'.repeat(200)}`;
  const cut = tailText(s, 255);
  assert.ok(cut.length <= 255 && /^\uD83D/.test(cut), 'an odd cut drops the orphaned half');
  assert.equal(tailText('é'.repeat(300)).length, 256);
});

test('TailBuffer keeps the last bytes in order and drops a character cut at its start', () => {
  const b = new TailBuffer(8);
  b.push('abc');
  assert.equal(b.text(), 'abc');
  b.push('defgh');
  assert.equal(b.text(), 'abcdefgh');
  b.push('ij');
  assert.equal(b.text(), 'cdefghij');
  b.push(Buffer.from('0123456789ABCDEF'));
  assert.equal(b.text(), '89ABCDEF');
  b.push('x€');                      // 1 + 3 bytes: the window is now 'CDEFx' + '€'
  assert.equal(b.text(), 'CDEFx€');
  const c = new TailBuffer(5);
  c.push('a€€');                     // 7 bytes, the first € cut in half
  assert.equal(c.text(), '€', 'the half character at the start is dropped, not shown as U+FFFD');
});

test('the key: --key, else --monitor in ping.json, else SYNACL_PING_KEY — a flag beats the environment', async (t) => {
  const s = await pingServer(t);
  const home = tmpHome(t);
  writeFileSync(join(home, 'ping.json'), JSON.stringify({ backup: KEY2, other: 'short' }), { mode: 0o600 });

  let io = ioFor(t, { base: s.base, home, env: { SYNACL_PING_KEY: KEY } });
  assert.equal(await wrapWith()(['--key', KEY2, ...job('')], io), 0);
  assert.equal(s.hits.at(-1).url, `/${KEY2}/0`, '--key wins over the environment');

  io = ioFor(t, { base: s.base, home, env: { SYNACL_PING_KEY: KEY } });
  assert.equal(await wrapWith()(job(''), io), 0);
  assert.equal(s.hits.at(-1).url, `/${KEY}/0`);

  io = ioFor(t, { base: s.base, home });
  assert.equal(await wrapWith()(['--monitor', 'backup', ...job('')], io), 0);
  assert.equal(s.hits.at(-1).url, `/${KEY2}/0`);
  assert.equal(io.err(), '');

  // --monitor beats the environment, silently.
  io = ioFor(t, { base: s.base, home, env: { SYNACL_PING_KEY: KEY } });
  assert.equal(await wrapWith()(['--monitor', 'backup', ...job('')], io), 0);
  assert.equal(s.hits.at(-1).url, `/${KEY2}/0`, '--monitor wins over the environment');
  assert.equal(io.err(), '');

  // A --monitor that cannot be resolved never falls back to the environment's key.
  const before = s.hits.length;
  io = ioFor(t, { base: s.base, home, env: { SYNACL_PING_KEY: KEY } });
  assert.equal(await wrapWith()(['--monitor', 'nightly', ...job('')], io), 0);
  assert.match(io.err(), /no monitor "nightly" in .*ping\.json/);
  assert.equal(s.hits.length, before, 'nothing was reported to the environment\'s monitor');
});

test('a key problem never stops the job: it runs unreported, with one line saying why', async (t) => {
  const s = await pingServer(t);
  const home = tmpHome(t);
  const cases = [
    [['--monitor', 'backup'], {}, /no .*ping\.json; create it/],
    [[], {}, /no ping key: pass --key <key> or --monitor <name>, or set SYNACL_PING_KEY/],
    [[], { SYNACL_PING_KEY: 'has/slash/in/it/x' }, /SYNACL_PING_KEY does not look like a ping key/],
    [['--key', KEY], { SYNACL_PING_URL: 'http://ping.example.com' }, /must use https:\/\//],
    [['--key', KEY], { SYNACL_PING_URL: 'not a url' }, /SYNACL_PING_URL is not a valid URL/],
  ];
  for (const [flags, env, why] of cases) {
    const io = ioFor(t, { base: s.base, home, env });
    assert.equal(await wrapWith()([...flags, ...job("console.log('ran'); process.exit(5)")], io), 5, String(why));
    assert.equal(io.out(), 'ran\n');
    assert.match(io.err(), why);
    assert.match(io.err(), /running the command without reporting it/);
  }
  writeFileSync(join(home, 'ping.json'), JSON.stringify({ backup: 'short' }), { mode: 0o600 });
  let io = ioFor(t, { base: s.base, home });
  assert.equal(await wrapWith()(['--monitor', 'nightly', ...job('')], io), 0);
  assert.match(io.err(), /no monitor "nightly" in .*ping\.json/);
  io = ioFor(t, { base: s.base, home });
  assert.equal(await wrapWith()(['--monitor', 'backup', ...job('')], io), 0);
  assert.match(io.err(), /the key for "backup" in .*ping\.json does not look like a ping key/);
  writeFileSync(join(home, 'ping.json'), '{not json');
  io = ioFor(t, { base: s.base, home });
  assert.equal(await wrapWith()(['--monitor', 'backup', ...job('')], io), 0);
  assert.match(io.err(), /ping\.json is not valid JSON/);
  assert.equal(s.hits.length, 0, 'nothing was sent anywhere');
});

test('a ping.json other users can read (or change) is refused: the job runs unreported, one line says chmod 600', { skip: !posix && 'POSIX modes' }, async (t) => {
  const s = await pingServer(t);
  const home = tmpHome(t);
  const file = join(home, 'ping.json');
  for (const mode of [0o644, 0o640, 0o604, 0o620]) {
    writeFileSync(file, JSON.stringify({ backup: KEY2 }));
    chmodSync(file, mode);
    for (const quiet of [[], ['-q']]) {
      const io = ioFor(t, { base: s.base, home });
      assert.equal(await wrapWith()([...quiet, '--monitor', 'backup', ...job("console.log('ran'); process.exit(4)")], io), 4);
      assert.equal(io.out(), 'ran\n', 'the job ran');
      const lines = io.err().trim().split('\n');
      assert.equal(lines.length, 1, io.err());
      assert.match(lines[0], new RegExp(`ping\\.json can be read or changed by other users \\(mode 0${mode.toString(8)}\\), so its keys are not used: chmod 600 .*ping\\.json — running the command without reporting it`));
    }
  }
  assert.equal(s.hits.length, 0, 'nothing was reported with a key others can read');
  chmodSync(file, 0o600);
  const io = ioFor(t, { base: s.base, home });
  assert.equal(await wrapWith()(['--monitor', 'backup', ...job('')], io), 0);
  assert.equal(s.hits.at(-1).url, `/${KEY2}/0`);
  assert.equal(io.err(), '');
});

test('the job does not get the ping key or the passwords from our environment (SYNACL_PASS_FILE, a path, stays)', async (t) => {
  const s = await pingServer(t);
  const env = { SYNACL_PING_KEY: KEY, SYNACL_PASS: 'gw-pass-0123456789', SYNACL_PASSWORD: 'account-pass-0123', SYNACL_PASS_FILE: '/run/secrets/pass', KEEP_ME: '1' };
  const home = tmpHome(t);
  const out = join(home, 'seen.json');
  for (const flags of [[], ['--key', KEY2], ['--output', 'never']]) {
    const io = ioFor(t, { base: s.base, env, home });
    const names = JSON.stringify(Object.keys(env));
    const code = await wrapWith()([...flags, ...job(`require('node:fs').writeFileSync(${JSON.stringify(out)}, JSON.stringify(${names}.filter((k) => k in process.env)))`)], io);
    assert.equal(code, 0);
    assert.deepEqual(JSON.parse(readFileSync(out, 'utf8')), ['SYNACL_PASS_FILE', 'KEEP_ME'], `with ${flags.join(' ') || 'the key from the environment'}`);
  }
  assert.deepEqual(childEnv({ PATH: '/bin', SYNACL_PING_KEY: 'k', SYNACL_PASS: 'p', SYNACL_PASSWORD: 'q', SYNACL_PASS_FILE: '/f' }), { PATH: '/bin', SYNACL_PASS_FILE: '/f' });
  assert.deepEqual(CHILD_ENV_DROPPED, ['SYNACL_PING_KEY', 'SYNACL_PASS', 'SYNACL_PASSWORD']);
  assert.equal(s.hits.filter((h) => h.method === 'POST').length, 3, 'still reported');
});

test('the key never appears in anything wrap prints', async (t) => {
  const failing = await pingServer(t, () => 500);
  const home = tmpHome(t);
  writeFileSync(join(home, 'ping.json'), JSON.stringify({ backup: KEY2 }), { mode: 0o600 });
  const runs = [
    [['--key', KEY], {}],
    [[], { SYNACL_PING_KEY: KEY }],
    [['--monitor', 'backup'], {}],
    [['--key', KEY], { SYNACL_PING_URL: 'http://ping.example.com' }],
  ];
  for (const [flags, env] of runs) {
    const io = ioFor(t, { base: failing.base, home, env });
    await wrapWith()([...flags, ...job('process.exit(9)')], io);
    assert.ok(io.err().length > 0);
    assert.ok(!io.all().includes(KEY) && !io.all().includes(KEY2), io.all());
  }
  const bad = 'bad/key/with/slashes/0123456789';
  const io = ioFor(t, { base: failing.base });
  assert.equal(await wrapWith()(['--key', bad, ...job('')], io), EXIT.USAGE);
  assert.ok(!io.all().includes(bad));
});

test('usage errors exit 2 and run nothing; our flags end at --', async (t) => {
  const s = await pingServer(t);
  let spawned = 0;
  const spy = (...a) => { spawned++; return spawn(...a); };
  const cases = [
    [['--key', KEY, NODE, '-e', ''], /put -- before the command/],
    [['--key', KEY, '--'], /no command after --/],
    [['--key', KEY, '--monitor', 'x', ...job('')], /use --key or --monitor, not both/],
    [['--key', KEY, '--output', 'sometimes', ...job('')], /--output must be failure, always or never/],
    [['--key', KEY, '--bogus', ...job('')], /unknown option --bogus/],
    [['--key', ...job('')], /--key needs a value/],
    [['--bogus'], /unknown option --bogus/],
  ];
  for (const [argv, why] of cases) {
    const io = ioFor(t, { base: s.base });
    assert.equal(await wrapWith({ spawn: spy })(argv, io), EXIT.USAGE, String(why));
    assert.match(io.err(), why);
  }
  assert.equal(spawned, 0);
  assert.equal(s.hits.length, 0);

  // The command's own flags, -h and -- included, are never ours.
  const io = ioFor(t, { base: s.base });
  const code = await wrapWith()(['--key', KEY, '--', NODE, '-e', 'console.log(JSON.stringify(process.argv.slice(1)))', 'a', '--', '--key', 'x', '-h', '-q'], io);
  assert.equal(code, 0);
  assert.equal(io.out(), '["a","--","--key","x","-h","-q"]\n');

  const help = ioFor(t, { base: s.base });
  assert.equal(await wrapWith()(['--help'], help), EXIT.OK);
  assert.match(help.out(), /Usage: synacl-gateway wrap \[--key <key> \| --monitor <name>\]/);
  const sgw = { ...ioFor(t, { base: s.base }), prog: 'sgw' };
  assert.equal(await wrapWith()(['-h', '--', 'x'], sgw), EXIT.OK);
  assert.match(sgw.out(), /Usage: sgw wrap/);
});

test('the real bin: exit code, a reader that goes away, and a forwarded SIGTERM', { skip: !posix && 'POSIX signals', timeout: 30000 }, async (t) => {
  const s = await pingServer(t);
  const env = { ...process.env, SYNACL_GATEWAY_HOME: tmpHome(t), SYNACL_PING_URL: s.base, SYNACL_PING_KEY: KEY };
  const run = (args, onSpawn = () => {}) => new Promise((resolve) => {
    const p = spawn(NODE, [BIN, 'wrap', '--', NODE, '-e', ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    p.stdout.on('data', (c) => { out += c; onSpawn(p, out); });
    p.stderr.on('data', (c) => { err += c; });
    p.on('close', (code, signal) => resolve({ code, signal, out, err }));
  });

  // The reader closes the pipe after the first line; the job keeps writing, then fails.
  const big = "console.log('first'); setTimeout(() => { for (let i = 0; i < 2000; i++) console.log('line ' + i); process.exitCode = 4; }, 200)";
  let r = await run([big], (p) => p.stdout.destroy());
  assert.equal(r.code, 4, r.err);
  assert.equal(s.hits.at(-1).url, `/${KEY}/4`);
  assert.match(s.hits.at(-1).body.output, /line 1999$/);
  assert.ok(!r.err.includes(KEY));

  // SIGTERM to wrap reaches the job, whose own exit code is wrap's.
  const waits = "process.on('SIGTERM', () => { console.log('bye'); process.exit(7); }); console.log('ready'); setInterval(() => {}, 1000)";
  let sent = false;
  r = await run([waits], (p, out) => { if (!sent && out.includes('ready')) { sent = true; p.kill('SIGTERM'); } });
  assert.equal(r.code, 7, r.err);
  assert.match(r.out, /bye/);
  assert.equal(s.hits.at(-1).url, `/${KEY}/7`);
});
