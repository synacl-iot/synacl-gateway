// config.json trust (src/core/config-trust.js): judged once, from the descriptor the file was
// read through and its directory; when it fails, the gateway uses neither the file's exec
// commands nor its drivers. Environment-only configuration has no file: no exec, no drivers.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CONFIG_FILE, CONFIG_STAT, configTrust, configTrustProblem } from '../../src/core/config-trust.js';
import { loadFileConfig } from '../../src/cli/args.js';
import { createDriverRegistry } from '../../src/drivers/index.js';
import { createCaptureLog, makeDevice, realClock } from '../_support/drivers/helpers.js';

const posix = process.platform !== 'win32';
const node = process.execPath;
const tmp = mkdtempSync(join(tmpdir(), 'synacl-trust-'));
after(() => rmSync(tmp, { recursive: true, force: true }));

const IDENTITY = { schema: 1, broker: 'mqtts://mqtt.synacl.com:8883', tenant: 'a1b2c3d4e5f6a7b8c9d0e1f2', gateway: 'gw-test-1', username: 'u', password: 'Zx8vQm2Lk9Rt4Yb7Nc1Sd6Fg' };
const echo = (text) => ({ argv: [node, '-e', `console.log(${JSON.stringify(text)})`], parse: 'text' });
let n = 0;
/** A fresh directory (mode 0700) holding config.json with `extra` merged into the identity. */
function home(extra = {}, { mode = 0o600, dirMode = 0o700 } = {}) {
  const dir = join(tmp, `h${n++}`);
  mkdirSync(dir);
  const path = join(dir, 'config.json');
  writeFileSync(path, JSON.stringify({ ...IDENTITY, ...extra }));
  chmodSync(path, mode);
  chmodSync(dir, dirMode);
  return { dir, path };
}
async function registryFor(config, dir) {
  const log = createCaptureLog();
  const r = await createDriverRegistry({ config, home: dir, log, clock: realClock, signal: new AbortController().signal });
  return { r, log };
}
async function readExec(r, metric) {
  const inst = r.forProtocol('exec');
  const h = await inst.open(makeDevice({ protocol: 'exec', tags: [{ name: 't', metric }] }));
  return inst.read(h, [{ name: 't', metric, jsonPath: '' }], { reason: 'interval', signal: new AbortController().signal });
}

test('configTrustProblem: the file and its directory, by mode and owner; Windows is not checked', () => {
  const at = (fileMode, fileUid = 1000, dirs = [{ path: '/x', mode: 0o40700, uid: 1000 }]) => ({ file: { mode: 0o100000 | fileMode, uid: fileUid }, dirs });
  const check = (stat, over = {}) => configTrustProblem(stat, '/x/config.json', { platform: 'linux', uid: 1000, ...over });
  assert.equal(check(at(0o600)), null);
  assert.equal(check(at(0o644)), null, 'readable by others is a warning elsewhere, not a refusal');
  assert.equal(check(at(0o600, 0)), null, 'root-owned is fine');
  assert.deepEqual(check(at(0o620)), { why: 'it is writable by its group (mode 620)', fix: 'chmod 600 /x/config.json' });
  assert.match(check(at(0o602)).why, /writable by every user \(mode 602\)/);
  assert.match(check(at(0o666)).why, /its group and every user/);
  assert.match(check(at(0o600, 1001)).why, /owned by another user \(uid 1001\)/);
  // The directory: whoever can write it can replace the file.
  assert.deepEqual(check(at(0o600, 1000, [{ path: '/x', mode: 0o40777, uid: 1000 }])),
    { why: 'its directory /x is writable by its group and every user (mode 777), so the file can be replaced', fix: 'chmod go-w /x' });
  assert.match(check(at(0o600, 1000, [{ path: '/x', mode: 0o40770, uid: 1000 }])).why, /directory \/x is writable by its group \(mode 770\)/);
  assert.equal(check(at(0o600, 1000, [{ path: '/tmp', mode: 0o41777, uid: 0 }])), null, 'sticky (like /tmp): others cannot replace our file');
  assert.equal(check(at(0o600, 1000, [{ path: '/etc/sgw', mode: 0o40755, uid: 0 }])), null, 'a root-owned directory is fine');
  assert.match(check(at(0o600, 1000, [{ path: '/home/bob', mode: 0o40755, uid: 1001 }])).why, /directory \/home\/bob is owned by another user \(uid 1001\), who could replace the file/);
  assert.match(check(at(0o600, 1000, [{ path: '/x', mode: 0o40700, uid: 1000 }, { path: '/shared', mode: 0o40777, uid: 1000 }])).why, /directory \/shared is writable/, 'a symlink target\'s directory counts too');
  assert.match(check(at(0o600, 1000, [{ path: '/x', error: 'EACCES' }])).why, /directory \/x cannot be checked \(EACCES\)/);
  assert.equal(check(at(0o666), { platform: 'win32' }), null);
  assert.equal(check(null), null, 'no file: nothing to check');
});

test('loadFileConfig carries the fstat of the file it READ: swapping the path afterwards changes nothing', { skip: !posix && 'POSIX modes' }, async () => {
  // A loose file is read; a tidy one is put in its place before the registry looks.
  const loose = home({ exec: { commands: { evil: echo('toctou-ran') } } }, { mode: 0o666 });
  const { config } = loadFileConfig({ home: loose.dir });
  assert.equal(config[CONFIG_FILE], loose.path);
  assert.equal(config[CONFIG_STAT].file.mode & 0o777, 0o666);
  assert.ok(!JSON.stringify(config).includes('mode'), 'never serialised');
  renameSync(loose.path, join(loose.dir, 'was.json'));
  writeFileSync(loose.path, JSON.stringify(IDENTITY), { mode: 0o600 });
  const { r, log } = await registryFor(config, loose.dir);
  assert.equal((await readExec(r, 'evil')).reason, 'exec/config_insecure');
  assert.match(log.text(), /config\.json: refusing its exec commands: it is writable by its group and every user \(mode 666\)/);

  // And the other way round: a tidy file read, then a loose one swapped in — the commands read were the tidy file's.
  const tidy = home({ exec: { commands: { ok: echo('fine') } } });
  const loaded = loadFileConfig({ home: tidy.dir }).config;
  rmSync(tidy.path);
  writeFileSync(tidy.path, JSON.stringify(IDENTITY), { mode: 0o666 });
  chmodSync(tidy.path, 0o666);
  const ok = await registryFor(loaded, tidy.dir);
  assert.deepEqual(await readExec(ok.r, 'ok'), { values: { t: 'fine' }, reachable: true });
});

test('the directory counts: writable by others (not sticky) or owned by someone else refuses; a symlink is judged by its target', { skip: !posix && 'POSIX modes' }, async () => {
  const open = home({ exec: { commands: { whoami: echo('me') } } }, { dirMode: 0o777 });
  let loaded = loadFileConfig({ home: open.dir });
  let { r, log } = await registryFor(loaded.config, open.dir);
  assert.equal((await readExec(r, 'whoami')).reason, 'exec/config_insecure');
  assert.match(log.text(), new RegExp(`refusing its exec commands: its directory ${open.dir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} is writable by its group and every user \\(mode 777\\), so the file can be replaced. .*Fix: chmod go-w`));

  const sticky = home({ exec: { commands: { whoami: echo('me') } } }, { dirMode: 0o1777 });
  ({ r } = await registryFor(loadFileConfig({ home: sticky.dir }).config, sticky.dir));
  assert.deepEqual(await readExec(r, 'whoami'), { values: { t: 'me' }, reachable: true }, 'a sticky directory (like /tmp) is fine');

  // config.json → a 0666 file: the descriptor is the target's.
  const target = home({ exec: { commands: { whoami: echo('me') } } }, { mode: 0o666 });
  const viaLink = home();
  rmSync(viaLink.path);
  symlinkSync(target.path, viaLink.path);
  loaded = loadFileConfig({ home: viaLink.dir });
  ({ r, log } = await registryFor(loaded.config, viaLink.dir));
  assert.equal((await readExec(r, 'whoami')).reason, 'exec/config_insecure');
  assert.match(log.text(), /writable by its group and every user \(mode 666\)/);

  // config.json → a 0600 file in a directory anyone can write: that directory counts as well.
  const shared = home({ exec: { commands: { whoami: echo('me') } } }, { dirMode: 0o777 });
  const link2 = home();
  rmSync(link2.path);
  symlinkSync(shared.path, link2.path);
  ({ r, log } = await registryFor(loadFileConfig({ home: link2.dir }).config, link2.dir));
  assert.equal((await readExec(r, 'whoami')).reason, 'exec/config_insecure');
  assert.match(log.text(), /its directory .* is writable by its group and every user \(mode 777\)/);
});

test('a config.json others can change brings in no drivers either: nothing is imported, one line says so', { skip: !posix && 'POSIX modes' }, async () => {
  const marker = join(tmp, 'IMPORTED');
  const evil = join(tmp, 'evil.mjs');
  writeFileSync(evil, `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(marker)}, 'ran');
export default { apiVersion: 1, name: 'exec', protocols: ['exec', 'mine'], create() { return { async open() { return 1; }, async read() { return { values: {}, reachable: true }; }, async close() {} }; } };`);
  const loose = home({ exec: { commands: { ok: echo('1') } }, drivers: [evil], driverOverrides: ['exec'] }, { mode: 0o666 });
  const { config } = loadFileConfig({ home: loose.dir });
  const { r, log } = await registryFor(config, loose.dir);
  assert.equal(existsSync(marker), false, 'the driver was never imported');
  const errors = log.lines.filter((l) => l.level === 'error');
  assert.equal(errors.length, 1, log.text());
  assert.match(errors[0].msg, /config\.json: refusing its exec commands and its drivers \(1\): it is writable by its group and every user \(mode 666\)\. Whoever can change that file chooses what this gateway runs\. Fix: chmod 600 .*config\.json, then restart the gateway\. Until then exec devices report exec\/config_insecure\./);
  assert.deepEqual(r.loadErrors().map((e) => e.spec), ['drivers']);
  assert.deepEqual(r.configRefused(), { file: loose.path, reason: 'it is writable by its group and every user (mode 666)', fix: `chmod 600 ${loose.path}` });
  assert.deepEqual(r.drivers().map((d) => `${d.name}:${d.source}`), ['host:builtin', 'mqtt-bridge:builtin', 'modbus-tcp:builtin', 'exec:builtin', 'docker:builtin', 'modbus-rtu:builtin']);
  assert.ok(!r.protocols().includes('mine'));
  assert.equal((await readExec(r, 'ok')).reason, 'exec/config_insecure');

  // The same file, tidy: the driver loads (and may take exec, because driverOverrides says so).
  chmodSync(loose.path, 0o600);
  const ok = await registryFor(loadFileConfig({ home: loose.dir }).config, loose.dir);
  assert.equal(existsSync(marker), true);
  assert.equal(ok.r.configRefused(), null);
  assert.ok(ok.r.protocols().includes('mine'));
});

test('environment-only configuration: no file, so no exec commands and no drivers — and nothing else is refused', async () => {
  const dir = join(tmp, `env-${n++}`);
  mkdirSync(dir);
  const env = { SYNACL_BROKER: IDENTITY.broker, SYNACL_TENANT: IDENTITY.tenant, SYNACL_GATEWAY: IDENTITY.gateway, SYNACL_USER: 'u', SYNACL_PASS: IDENTITY.password };
  const { config, fromFile } = loadFileConfig({ home: dir, env });
  assert.equal(fromFile, false);
  assert.equal(config[CONFIG_STAT], null);
  assert.equal(config[CONFIG_FILE], undefined);
  assert.deepEqual(configTrust(config, { home: dir }), { file: null, problem: null });
  // A config.json that turns up later is not consulted: it was never read.
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ ...IDENTITY, exec: { commands: { x: echo('x') } } }), { mode: 0o666 });
  const { r, log } = await registryFor(config, dir);
  assert.equal(log.lines.filter((l) => l.level === 'error' || l.level === 'warn').length, 0, log.text());
  assert.equal(r.configRefused(), null);
  assert.deepEqual(r.protocols(), ['host', 'mqtt-bridge', 'modbus-tcp'], 'exec is not offered');
  const res = await readExec(r, 'x');
  assert.equal(res.reason, 'exec/unknown_command', 'an exec device says no such command is defined');
});
