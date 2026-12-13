// exec driver: commands from the local config only, run with node scripts (process.execPath) so
// the tests are portable; parsing modes, timeouts and group kill, the output cap, shared runs,
// the per-command interval, refusal of a config.json others can write, and the contract harness.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn as realSpawn } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CONFIG_FILE, EXEC_REASONS, WARN_ONCE_MAX, checkExecSection, commandEnv, createExecDriver, execDriver, valueFromRun,
} from '../../src/drivers/exec.js';
import { createDriverRegistry } from '../../src/drivers/index.js';
import { CONFIG_FILE as CLI_CONFIG_FILE, loadFileConfig } from '../../src/cli/args.js';
import { assertDriver } from '../../src/conformance/driver-harness.js';
import { createCaptureLog, createFakeClock, makeCtx, makeDevice, realClock, waitFor } from '../_support/drivers/helpers.js';

const posix = process.platform !== 'win32';
const node = process.execPath;
const tmp = mkdtempSync(join(tmpdir(), 'synacl-exec-'));
after(() => rmSync(tmp, { recursive: true, force: true }));

/** A command running a node script. */
const js = (code, more = {}) => ({ argv: [node, '-e', code], ...more });

function setup(commands, { clock = realClock, spawn, env, log = createCaptureLog(), signal, dataDir, options } = {}) {
  const def = createExecDriver({ ...(spawn ? { spawn } : {}), ...(env ? { env } : {}) });
  const ctx = { ...makeCtx({ log, clock, signal, options: options ?? { commands } }), ...(dataDir ? { dataDir } : {}) };
  const drv = def.create(ctx);
  return { drv, log };
}
const tags = (...pairs) => pairs.map(([name, metric, jsonPath = '']) => ({ name, metric, jsonPath }));
async function readOnce(drv, tagList, opts = {}) {
  const h = await drv.open(makeDevice({ protocol: 'exec', tags: tagList }));
  return drv.read(h, tagList, { reason: 'interval', signal: new AbortController().signal, ...opts });
}
const isAlive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

// ─── the config section ──────────────────────────────────────────────────────────────────

test('checkExecSection: defaults, clamps, and every refusal names the command', () => {
  const { commands, problems } = checkExecSection({
    commands: {
      ok: { argv: ['/bin/echo', '1'] },
      tuned: { argv: ['/bin/echo'], parse: 'json', timeoutMs: 50, minIntervalMs: 1000, env: { X: '1' } },
      'Bad Name': { argv: ['/bin/echo'] },
      relative: { argv: ['echo', '1'] },
      shell: { argv: 'echo 1' },
      nul: { argv: ['/bin/echo', 'a\0b'] },
      parse: { argv: ['/bin/echo'], parse: 'yaml' },
      empty: { argv: [] },
    },
    extra: true,
  });
  assert.deepEqual([...commands.keys()], ['ok', 'tuned']);
  assert.deepEqual({ ...commands.get('ok') }, { name: 'ok', argv: ['/bin/echo', '1'], parse: 'number', timeoutMs: 10_000, minIntervalMs: 5_000 });
  assert.equal(commands.get('tuned').timeoutMs, 100, 'timeoutMs raised to its minimum');
  assert.equal(commands.get('tuned').minIntervalMs, 5_000, 'the 5 s floor');
  const text = problems.join('\n');
  assert.match(text, /"exec\.extra" is not a setting/);
  assert.match(text, /"tuned": "env" is not supported/);
  assert.match(text, /"Bad Name" is not usable: a name is 1-64/);
  assert.match(text, /"relative" is not usable: "argv\[0\]" must be the absolute path/);
  assert.match(text, /"shell" is not usable: "argv" must be a non-empty array/);
  assert.match(text, /"nul" is not usable: "argv" must not contain NUL/);
  assert.match(text, /"parse" is not usable: "parse" must be one of number, json, exit, text/);
  assert.match(text, /"empty" is not usable/);
  assert.deepEqual(checkExecSection(undefined), { commands: new Map(), problems: [] });
  assert.match(checkExecSection('x').problems[0], /must be an object/);
});

test('the child environment is PATH, HOME and LANG only (SystemRoot added on Windows)', () => {
  const env = { PATH: '/usr/bin', HOME: '/home/pi', LANG: 'C.UTF-8', SYNACL_PASS: 'hunter2hunter2', SystemRoot: 'C:\\Windows', LC_ALL: 'C' };
  assert.deepEqual(commandEnv(env, 'linux'), { PATH: '/usr/bin', HOME: '/home/pi', LANG: 'C.UTF-8' });
  assert.deepEqual(commandEnv(env, 'win32'), { PATH: '/usr/bin', HOME: '/home/pi', LANG: 'C.UTF-8', SystemRoot: 'C:\\Windows' });
});

// ─── parsing ─────────────────────────────────────────────────────────────────────────────

test('valueFromRun: number, json, exit, text; a non-zero exit is exec/exit_<n> except for parse exit', () => {
  const cmd = (parse) => ({ name: 'c', argv: ['/x'], parse, timeoutMs: 1000, minIntervalMs: 5000 });
  const ok = (stdout, code = 0) => ({ code, stdout });
  assert.deepEqual(valueFromRun(cmd('number'), ok('temp=-21.5C\nnext 7\n')), { value: -21.5 });
  assert.deepEqual(valueFromRun(cmd('number'), ok('1.5e3')), { value: 1500 });
  assert.deepEqual(valueFromRun(cmd('number'), ok('no digits')), { error: { reason: 'exec/parse', detail: 'no number in the output' } });
  assert.deepEqual(valueFromRun(cmd('number'), ok('9', 2)), { error: { reason: 'exec/exit_2' } });
  assert.deepEqual(valueFromRun(cmd('exit'), ok('', 3)), { value: 3 });
  assert.deepEqual(valueFromRun(cmd('exit'), ok('', 0)), { value: 0 });
  assert.deepEqual(valueFromRun(cmd('text'), ok('  hello world \n')), { value: 'hello world' });
  assert.equal(valueFromRun(cmd('text'), ok(`${'é'.repeat(300)}`)).value.length, 256);
  assert.equal(valueFromRun(cmd('text'), ok(`${'a'.repeat(255)}😀`)).value.length, 255, 'never half a surrogate pair');
  assert.deepEqual(valueFromRun(cmd('text'), ok(' \n')), { error: { reason: 'exec/parse', detail: 'no output' } });
  const doc = JSON.stringify({ a: { b: 4.5, on: true, s: 'up', n: '12', o: {} }, list: [10, 20] });
  assert.deepEqual(valueFromRun(cmd('json'), ok(doc), 'a.b'), { value: 4.5 });
  assert.deepEqual(valueFromRun(cmd('json'), ok(doc), 'list.1'), { value: 20 });
  assert.deepEqual(valueFromRun(cmd('json'), ok(doc), 'a.on'), { value: 1 });
  assert.deepEqual(valueFromRun(cmd('json'), ok(doc), 'a.s'), { value: 'up' });
  assert.deepEqual(valueFromRun(cmd('json'), ok(doc), 'a.n'), { value: 12 });
  assert.equal(valueFromRun(cmd('json'), ok(doc), 'a.x').error.reason, 'exec/parse');
  assert.match(valueFromRun(cmd('json'), ok(doc), 'a.o').error.detail, /not a number, string or boolean/);
  assert.match(valueFromRun(cmd('json'), ok(doc), '').error.detail, /set a JSON path/);
  assert.deepEqual(valueFromRun(cmd('json'), ok('42'), ''), { value: 42 });
  assert.deepEqual(valueFromRun(cmd('json'), ok('{oops'), 'a'), { error: { reason: 'exec/parse', detail: 'the output is not JSON' } });
  assert.equal(valueFromRun(cmd('json'), ok(doc), '__proto__.x').error.reason, 'exec/parse');
});

test('every parse mode end to end, with a real process', async () => {
  const { drv } = setup({
    num: js('console.log("load: 0.42")'),
    doc: js('console.log(JSON.stringify({disk: {free_gb: 12.5}, ok: true}))', { parse: 'json' }),
    code: js('process.exit(3)', { parse: 'exit' }),
    txt: js('console.log("  v2.4.1  ")', { parse: 'text' }),
    fails: js('console.log(5); process.exit(2)'),
  });
  const res = await readOnce(drv, tags(['load', 'num'], ['free', 'doc', 'disk.free_gb'], ['ok', 'doc', 'ok'], ['code', 'code'], ['ver', 'txt'], ['bad', 'fails']));
  assert.deepEqual(res.values, { load: 0.42, free: 12.5, ok: 1, code: 3, ver: 'v2.4.1' });
  assert.deepEqual(res.errors, { bad: 'exec/exit_2' });
  assert.equal(res.reachable, true);
});

test('a signal death is 128 + n; a missing program is exec/exit_127 even with parse exit', { skip: !posix && 'POSIX signals' }, async () => {
  const { drv, log } = setup({
    killed: js('process.kill(process.pid, "SIGTERM"); setTimeout(() => {}, 5000)', { parse: 'exit' }),
    missing: { argv: [join(tmp, 'no-such-program')], parse: 'exit' },
  });
  const res = await readOnce(drv, tags(['k', 'killed'], ['m', 'missing']));
  assert.deepEqual(res.values, { k: 143 });
  assert.deepEqual(res.errors, { m: 'exec/exit_127: program not found' });
  assert.match(log.text(), /command "missing" cannot start .*no-such-program \(ENOENT\) \(exec\/exit_127\)/);
  const notExecutable = join(tmp, 'not-executable.sh');
  writeFileSync(notExecutable, '#!/bin/sh\necho 1\n');
  chmodSync(notExecutable, 0o644);
  const { drv: d2 } = setup({ noexec: { argv: [notExecutable] } });
  assert.deepEqual((await readOnce(d2, tags(['n', 'noexec']))).errors, { n: 'exec/exit_126: the program cannot be run (EACCES)' });
});

// ─── what the child gets ─────────────────────────────────────────────────────────────────

test('the child runs with a fixed env, stdin closed, the driver data dir as cwd; stderr is never published or logged', async () => {
  const dataDir = mkdtempSync(join(tmp, 'data-'));
  const secret = 'Sup3rSecretFromStderr';
  const { drv, log } = setup({
    env: js('console.log(JSON.stringify(Object.keys(process.env).sort()))', { parse: 'text' }),
    stdin: js('let n = 0; process.stdin.on("data", (b) => { n += b.length; }); process.stdin.on("end", () => console.log(n))'),
    cwd: js('console.log(process.cwd())', { parse: 'text' }),
    noisy: js(`console.error(${JSON.stringify(secret)}); console.log(7)`),
  }, { env: { PATH: process.env.PATH, HOME: '/home/test', LANG: 'C', SYNACL_PASS: 'hunter2hunter2', SystemRoot: process.env.SystemRoot } , dataDir });
  const res = await readOnce(drv, tags(['env', 'env'], ['stdin', 'stdin'], ['cwd', 'cwd'], ['noisy', 'noisy']));
  const keys = JSON.parse(res.values.env);
  assert.ok(!keys.includes('SYNACL_PASS'), 'the gateway password never reaches a command');
  // macOS adds __CF_USER_TEXT_ENCODING to every process it starts; it is not inherited from us.
  // Windows fills in its own set (USERPROFILE, TEMP, WINDIR, …) for every process, whatever env it is given.
  if (posix) assert.ok(keys.every((k) => ['PATH', 'HOME', 'LANG', '__CF_USER_TEXT_ENCODING'].includes(k)), `unexpected variables: ${keys}`);
  assert.equal(res.values.stdin, 0, 'stdin is at EOF from the start');
  assert.equal(res.values.cwd, (await import('node:fs')).realpathSync(dataDir));
  assert.equal(res.values.noisy, 7);
  assert.ok(!JSON.stringify(res).includes(secret) && !log.text().includes(secret));
});

test('the platform names a command; nothing it sends reaches argv (an unknown name is refused, a path is just a name)', async () => {
  let spawned = 0;
  const { drv, log } = setup({ up: js('console.log(1)') }, { spawn: (...a) => { spawned++; return realSpawn(...a); } });
  const res = await readOnce(drv, tags(['a', '/bin/sh'], ['b', 'up; rm -rf /'], ['c', ''], ['d', 'down']));
  assert.equal(spawned, 0);
  assert.equal(res.reachable, false);
  assert.equal(res.reason, 'exec/unknown_command');
  assert.deepEqual(Object.keys(res.errors), ['a', 'b', 'c', 'd']);
  assert.ok(Object.values(res.errors).every((e) => e.startsWith('exec/unknown_command')));
  assert.match(res.errors.c, /names no command/);
  const res2 = await readOnce(drv, tags(['d', 'down']));
  assert.equal(res2.reason, 'exec/unknown_command');
  assert.equal(log.lines.filter((l) => /names command "down"/.test(l.msg)).length, 1, 'warned once per name');
});

test('the warn-once memory is bounded: names chosen by the platform cannot grow it without end', async () => {
  const { drv, log } = setup({ up: js('console.log(1)') });
  const n = WARN_ONCE_MAX + 50;
  for (let i = 0; i < n; i++) await readOnce(drv, tags(['t', `cmd${i}`]));
  const warned = log.lines.filter((l) => /names command "cmd\d+"/.test(l.msg));
  assert.equal(warned.length, WARN_ONCE_MAX, 'one line per name up to the cap, then none');
  assert.match(warned.at(-1).msg, /further warnings like this are not logged until the gateway restarts/);
  const res = await readOnce(drv, tags(['t', `cmd${n + 1}`]));
  assert.equal(res.reason, 'exec/unknown_command', 'past the cap the tag still reports why');
  await readOnce(drv, tags(['t', 'cmd0']));
  assert.equal(log.lines.filter((l) => /names command "cmd0"/.test(l.msg)).length, 1);
});

// ─── timeouts, the cap, shutdown ─────────────────────────────────────────────────────────

test('a timeout kills the whole process group, grandchildren included', { skip: !posix && 'process groups are POSIX' }, async () => {
  const pidFile = join(tmp, 'grandchild.pid');
  const script = `
    const { spawn } = require('node:child_process');
    const c = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(c.pid));
    setInterval(() => {}, 1000);`;
  const { drv, log } = setup({ hang: js(script, { timeoutMs: 800 }) });
  const t0 = Date.now();
  const res = await readOnce(drv, tags(['h', 'hang']));
  assert.ok(Date.now() - t0 < 5000);
  assert.equal(res.reason, 'exec/timeout');
  assert.deepEqual(res.errors, { h: 'exec/timeout: killed after 800 ms' });
  const grandchild = Number(readFileSync(pidFile, 'utf8'));
  await waitFor(() => !isAlive(grandchild), { what: 'the grandchild to be killed with its group' });
  assert.match(log.text(), /command "hang" did not finish within 800 ms and was killed \(exec\/timeout\)/);
});

test('whatever a command leaves running in its group is killed when it exits', { skip: !posix && 'process groups are POSIX' }, async () => {
  const pidFile = join(tmp, 'straggler.pid');
  const script = `
    const { spawn } = require('node:child_process');
    const c = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'inherit' });
    require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(c.pid));
    console.log(1); process.exit(0);`;
  const { drv } = setup({ leave: js(script, { timeoutMs: 20_000 }) });
  const t0 = Date.now();
  const res = await readOnce(drv, tags(['v', 'leave']));
  assert.deepEqual(res.values, { v: 1 });
  assert.ok(Date.now() - t0 < 10_000, 'a straggler holding stdout does not hold up the read');
  await waitFor(() => !isAlive(Number(readFileSync(pidFile, 'utf8'))), { what: 'the straggler to be killed' });
});

test('stdout over 64 KB kills the command: exec/parse, long before the timeout', async () => {
  const { drv } = setup({ chatty: js('const s = "x".repeat(4096); setInterval(() => process.stdout.write(s), 1)', { timeoutMs: 30_000 }) });
  const t0 = Date.now();
  const res = await readOnce(drv, tags(['c', 'chatty']));
  assert.ok(Date.now() - t0 < 10_000);
  assert.deepEqual(res.errors, { c: 'exec/parse: output over 64 KB' });
  assert.deepEqual(res.values, {});
});

test('an aborted read settles at once; the command keeps its own timeout and a later read gets its result', async () => {
  const { drv } = setup({ slow: js('setTimeout(() => console.log(9), 400)') });
  const h = await drv.open(makeDevice({ protocol: 'exec' }));
  const ac = new AbortController();
  const p = drv.read(h, tags(['s', 'slow']), { reason: 'interval', signal: ac.signal });
  ac.abort();
  const res = await p;
  assert.equal(res.reason, 'exec/timeout');
  assert.match(res.errors.s, /cancelled/);
  const later = await drv.read(h, tags(['s', 'slow']), { reason: 'interval', signal: new AbortController().signal });
  assert.deepEqual(later.values, { s: 9 }, 'joined the run already in flight');
});

test('gateway shutdown (ctx.signal) kills commands in flight and starts no new ones', { skip: !posix && 'process groups are POSIX' }, async () => {
  const ac = new AbortController();
  let spawned = 0;
  const { drv } = setup({ hang: js('setInterval(() => {}, 1000)', { timeoutMs: 60_000 }), other: js('console.log(1)') }, { signal: ac.signal, spawn: (...a) => { spawned++; return realSpawn(...a); } });
  const h = await drv.open(makeDevice({ protocol: 'exec' }));
  const p = drv.read(h, tags(['h', 'hang']), { reason: 'interval' });
  await waitFor(() => spawned === 1);
  ac.abort();
  const res = await p;
  assert.match(res.errors.h, /^exec\/timeout: stopped: the gateway is shutting down/);
  const after = await drv.read(h, tags(['h2', 'other']), { reason: 'interval' });
  assert.deepEqual(after.errors, { h2: 'exec/timeout: stopped: the gateway is shutting down' });
  assert.equal(spawned, 1);
});

// ─── sharing and pacing ──────────────────────────────────────────────────────────────────

test('tags naming one command share one run; so do concurrent reads of two devices', async () => {
  let spawned = 0;
  const { drv } = setup({
    doc: js('setTimeout(() => console.log(JSON.stringify({a: 1, b: 2})), 200)', { parse: 'json' }),
  }, { spawn: (...a) => { spawned++; return realSpawn(...a); } });
  const h1 = await drv.open(makeDevice({ protocol: 'exec' }));
  const h2 = await drv.open(makeDevice({ protocol: 'exec' }));
  const sig = { reason: 'interval', signal: new AbortController().signal };
  const [r1, r2] = await Promise.all([
    drv.read(h1, tags(['a', 'doc', 'a'], ['b', 'doc', 'b']), sig),
    drv.read(h2, tags(['x', 'doc', 'b']), sig),
  ]);
  assert.deepEqual(r1.values, { a: 1, b: 2 });
  assert.deepEqual(r2.values, { x: 2 });
  assert.equal(spawned, 1);
});

test('a command runs at most once per minIntervalMs (never below 5 s); inside the window the last result is returned', async () => {
  const clock = createFakeClock();
  let spawned = 0;
  const { drv, log } = setup({
    fast: js('console.log(Date.now())', { minIntervalMs: 1000 }),
    slow: js('console.log(1)', { minIntervalMs: 60_000 }),
  }, { clock, spawn: (...a) => { spawned++; return realSpawn(...a); } });
  // The floor is applied when the section is read.
  assert.match(log.text(), /"fast": "minIntervalMs" 1000 is below 5000; using 5000/);
  const h = await drv.open(makeDevice({ protocol: 'exec' }));
  const read = () => drv.read(h, tags(['f', 'fast'], ['s', 'slow']), { reason: 'once', signal: new AbortController().signal });
  const first = await read();
  assert.equal(spawned, 2);
  clock.advance(4_999);
  const cached = await read();
  assert.equal(spawned, 2, 'a read-once burst cannot spawn a burst of processes');
  assert.deepEqual(cached.values, first.values);
  clock.advance(1);
  await read();
  assert.equal(spawned, 3, 'fast is due again after 5 s; slow is not');
  clock.advance(55_000);
  await read();
  assert.equal(spawned, 5);
});

test('failures are cached for the window too, and logged once until the command works again', async () => {
  const clock = createFakeClock();
  const flag = join(tmp, 'flaky.flag');
  const { drv, log } = setup({ flaky: js(`process.exit(require('node:fs').existsSync(${JSON.stringify(flag)}) ? 0 : 4)`, { parse: 'exit' }), check: js(`console.log(1); process.exit(require('node:fs').existsSync(${JSON.stringify(flag)}) ? 0 : 4)`) }, { clock });
  const h = await drv.open(makeDevice({ protocol: 'exec' }));
  const read = () => drv.read(h, tags(['c', 'check']), { reason: 'interval', signal: new AbortController().signal });
  assert.equal((await read()).reason, 'exec/exit_4');
  clock.advance(5_000);
  assert.equal((await read()).reason, 'exec/exit_4');
  assert.equal(log.lines.filter((l) => /command "check" exited with code 4/.test(l.msg)).length, 1);
  writeFileSync(flag, '');
  clock.advance(5_000);
  assert.deepEqual((await read()).values, { c: 1 });
  assert.match(log.text(), /command "check" works again/);
});

// ─── the insecure-config refusal and the capability report ───────────────────────────────

function registryWith(config, home = tmp) {
  const log = createCaptureLog();
  return createDriverRegistry({ config: { gateway: 'gw-test-1', ...config }, home, log, clock: realClock, signal: new AbortController().signal }).then((r) => ({ r, log }));
}

test('listed in the capability report only with a usable command; the names go in sensorModels.exec', async () => {
  const file = join(tmp, 'secure.json');
  writeFileSync(file, '{}', { mode: 0o600 });
  chmodSync(file, 0o600);
  const commands = { 'disk.free': js('console.log(1)'), backup_ok: js('process.exit(0)', { parse: 'exit' }), Bad: js('1') };
  const { r, log } = await registryWith({ exec: { commands }, [CONFIG_FILE]: file });
  assert.ok(r.protocols().includes('exec'));
  assert.deepEqual(r.capabilities().sensorModels, { exec: ['disk.free', 'backup_ok'] });
  assert.match(log.text(), /exec: 2 commands available: disk\.free, backup_ok/);
  assert.match(log.text(), /"Bad" is not usable/);

  const none = await registryWith({ exec: { commands: {} } });
  assert.ok(!none.r.protocols().includes('exec'));
  assert.deepEqual(none.r.capabilities().sensorModels, {});
  const onlyBad = await registryWith({ exec: { commands: { Bad: js('1') } } });
  assert.ok(!onlyBad.r.protocols().includes('exec'));
});

test('a config.json others can write is refused: not listed, logged once, every exec tag reports exec/config_insecure', { skip: !posix && 'file modes are POSIX' }, async () => {
  const file = join(tmp, 'loose.json');
  writeFileSync(file, '{}');
  chmodSync(file, 0o664);
  let spawned = 0;
  const def = createExecDriver({ spawn: (...a) => { spawned++; return realSpawn(...a); } });
  const log = createCaptureLog();
  const r = await createDriverRegistry({ config: { gateway: 'gw-test-1', exec: { commands: { up: js('console.log(1)') } }, [CONFIG_FILE]: file }, home: tmp, log, clock: realClock, builtins: [def] });
  assert.deepEqual(r.protocols(), []);
  assert.deepEqual(r.capabilities().sensorModels, {});
  const refusals = log.lines.filter((l) => l.level === 'error' && /refusing its exec commands/.test(l.msg));
  assert.equal(refusals.length, 1);
  assert.match(refusals[0].msg, /writable by its group \(mode 664\).*chmod 600.*exec\/config_insecure/);
  const inst = r.forProtocol('exec');
  const h = await inst.open(makeDevice({ protocol: 'exec', tags: [{ name: 'u', metric: 'up' }] }));
  const res = await inst.read(h, [{ name: 'u', metric: 'up', jsonPath: '' }, { name: 'v', metric: 'other', jsonPath: '' }], { reason: 'interval', signal: new AbortController().signal });
  assert.deepEqual(res, { values: {}, reachable: false, reason: 'exec/config_insecure', errors: { u: 'exec/config_insecure', v: 'exec/config_insecure' } });
  assert.equal(spawned, 0);
  assert.equal(log.lines.filter((l) => /refusing/.test(l.msg)).length, 1, 'creating the instance does not log it again');

  chmodSync(file, 0o600);
  const ok = await registryWith({ exec: { commands: { up: js('console.log(1)') } }, [CONFIG_FILE]: file });
  assert.ok(ok.r.protocols().includes('exec'));
});

test('a driver created outside the registry judges the file it was handed, and says so itself', { skip: !posix && 'file modes are POSIX' }, async () => {
  const file = join(tmp, 'loose-direct.json');
  writeFileSync(file, '{}');
  chmodSync(file, 0o646);
  let spawned = 0;
  const { drv, log } = setup(undefined, { spawn: (...a) => { spawned++; return realSpawn(...a); }, options: { commands: { up: js('console.log(1)') }, [CONFIG_FILE]: file } });
  const res = await readOnce(drv, tags(['u', 'up']));
  assert.equal(res.reason, 'exec/config_insecure');
  assert.equal(spawned, 0);
  assert.match(log.text(), /exec: refusing every command in .*loose-direct\.json: it is writable by every user \(mode 646\)/);
});

test('loadFileConfig marks where the settings came from; config.json itself cannot', { skip: !posix && 'file modes are POSIX' }, async () => {
  assert.equal(CLI_CONFIG_FILE, CONFIG_FILE);
  const home = mkdtempSync(join(tmp, 'home-'));
  const path = join(home, 'config.json');
  const doc = {
    schema: 1, broker: 'mqtts://mqtt.synacl.com:8883', tenant: 'a1b2c3d4e5f6a7b8c9d0e1f2', gateway: 'gw-test-1', username: 'u', password: 'Zx8vQm2Lk9Rt4Yb7Nc1Sd6Fg',
    exec: { commands: { up: { argv: [node, '-e', 'console.log(1)'] } } },
  };
  writeFileSync(path, JSON.stringify(doc), { mode: 0o600 });
  chmodSync(path, 0o666);
  const { config } = loadFileConfig({ home: join(tmp, 'elsewhere'), configPath: path });
  assert.equal(config[CONFIG_FILE], path);
  assert.ok(!JSON.stringify(config).includes('Symbol'), 'never serialised');
  const log = createCaptureLog();
  const r = await createDriverRegistry({ config, home: join(tmp, 'elsewhere'), log, clock: realClock });
  assert.ok(!r.protocols().includes('exec'), 'a --config file is checked, not just the default location');
  assert.match(log.text(), /config\.json: refusing its exec commands: it is writable by its group and every user/);

  // Without the marker, the registry checks the default location when there is a file.
  const { r: r2 } = await registryWith({ exec: doc.exec }, home);
  assert.ok(!r2.protocols().includes('exec'));
  assert.equal(existsSync(join(tmp, 'config.json')), false);
});

// ─── the driver contract ─────────────────────────────────────────────────────────────────

test('honours the driver contract (synacl-gateway/testing)', async () => {
  await assertDriver(execDriver, {
    device: { conn: { sampleIntervalMs: 10_000 }, tags: [{ name: 'load', metric: 'load' }, { name: 'free', metric: 'doc', jsonPath: 'free' }, { name: 'gone', metric: 'missing' }] },
    options: { commands: { load: js('console.log(0.5)'), doc: js('console.log(JSON.stringify({free: 3}))', { parse: 'json' }) } },
  });
  // A driver with no commands at all still honours it (every tag is a per-tag error).
  await assertDriver(execDriver, { device: { tags: [{ name: 'x', metric: 'x' }] }, options: {} });
});
