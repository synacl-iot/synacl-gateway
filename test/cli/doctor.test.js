import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createDoctorCommand } from '../../src/cli/doctor.js';
import { CONFIG_FILE, CONFIG_STAT } from '../../src/core/config-trust.js';
import {
  ACCESS_TOKEN, ACCOUNT_PASSWORD, BROKER_PASSWORD, CONN_SECRET, GATEWAY, GATEWAY_RECORD_PASSWORD, NOW,
  collectIO, doctorDeps, fileConfig, platformState,
} from '../_support/verify/doctor-fakes.js';

const SECRETS = [BROKER_PASSWORD, ACCOUNT_PASSWORD, GATEWAY_RECORD_PASSWORD, CONN_SECRET, ACCESS_TOKEN, 'refresh-token-DO-NOT-PRINT', 'accesskey-DO-NOT-PRINT'];

function assertNoSecrets(text) {
  for (const s of SECRETS) assert.ok(!text.includes(s), `output leaked a secret: ${s.slice(0, 12)}…`);
}

async function runDoctor(st, { argv = ['--email', 'a@example.test'], env = { SYNACL_PASSWORD: ACCOUNT_PASSWORD }, over = {}, tty = false } = {}) {
  const c = collectIO({ env, tty });
  const code = await createDoctorCommand(doctorDeps(st, over))(argv, c.io);
  return { code, out: c.stdout(), err: c.stderr() };
}

test('a healthy setup: every check ok, exit 0, no secrets printed', async () => {
  const st = platformState();
  const { code, out, err } = await runDoctor(st);
  assert.equal(code, 0, out);
  assert.match(out, /\[ok\] Node\.js 22\.9\.0/);
  assert.match(out, /\[ok\] config\.json is private \(mode 0600\)/);
  assert.match(out, /\[ok\] 7\/7 subscriptions granted/);
  assert.match(out, /\[ok\] synacl-gateway is running \(pid 4242\), connected, config current/);
  assert.match(out, /\[ok\] configuration current \(hash 111\)/);
  assert.match(out, /\[ok\] 64b7a10000000000000000d1 host "CPU": online/);
  assert.match(out, /recorded like any sign-in on the account/);
  assert.doesNotMatch(out, /\[!!\]/);
  assert.doesNotMatch(out, /Other gw/, 'devices of other gateways are not listed');
  assertNoSecrets(out + err);
  assert.equal(st.probeClientId, `${GATEWAY}-doctor-beef`, 'the broker probe uses its own client id');
  // Routes and shapes the platform actually serves.
  const paths = st.calls.map((c) => `${c.method} ${c.path}`);
  assert.ok(paths.includes('POST /auth/login'));
  assert.ok(paths.includes('GET /gateway/userid/64b7a1000000000000000001'));
  assert.ok(paths.includes('GET /platform/status'));
  assert.ok(paths.includes('GET /devices/user/64b7a1000000000000000001'));
  assert.ok(paths.includes('GET /devices/64b7a10000000000000000d1/status'));
  assert.ok(paths.includes('GET /devices/64b7a10000000000000000d1/rate-stats'));
  assert.ok(st.calls.filter((c) => c.path.startsWith('/events/user/')).length === 6);
  assert.equal(st.calls.find((c) => c.path === '/platform/status').query.sid, '64b7a1000000000000000001');
  assert.equal(st.calls.find((c) => c.path === '/platform/status').auth, false, 'platform status is public');
});

test('account features: exec, docker and rs485 (on a software gateway) are reported with the other protocol flags', async () => {
  const st = platformState();
  let { code, out } = await runDoctor(st);
  assert.equal(code, 0, out);
  assert.match(out, /enabled for this account: host, mqtt-bridge, modbus-tcp\b/);
  assert.match(out, /not enabled for this account: exec, docker, rs485 \(devices of these protocols cannot be added\)/);
  st.features = { ...st.features, protocol_exec: { enabled: true }, protocol_docker: { enabled: true }, protocol_rs485_software: { enabled: true } };
  ({ code, out } = await runDoctor(st));
  assert.equal(code, 0, out);
  assert.match(out, /enabled for this account: host, mqtt-bridge, modbus-tcp, exec, docker, rs485/);
  assert.doesNotMatch(out, /not enabled for this account/);
});

test('problems are reported with fixes and exit 5', async () => {
  const st = platformState();
  st.gateways[0].online = false;
  st.gateways[0].configCurrent = false;
  st.gateways[0].gatewayConfigHash = 99;
  st.rateById['64b7a10000000000000000d2'] = { violations24h: 25, suspended: true, suspendedUntil: '2026-09-26T13:00:00.000Z', banned: false, intervalMs: 5000 };
  st.events['gateway/config-too-large'] = [{ type: 'gateway/config-too-large', createdAt: new Date(NOW - 3_600_000).toISOString(), source: { kind: 'gateway', id: '64b7a10000000000000000a1' }, message: 'Configuration is 5000 bytes but …' }];
  st.events['quota/suspended'] = [{ type: 'quota/suspended', createdAt: new Date(NOW - 2 * 86_400_000).toISOString(), source: { kind: 'device', id: '64b7a10000000000000000d2' }, message: 'old' }];
  const { code, out } = await runDoctor(st);
  assert.equal(code, 5);
  assert.match(out, /\[!!\] the platform shows the gateway offline/);
  assert.match(out, /\[!!\] the gateway is not on the latest configuration \(gateway 99, platform 111\)/);
  assert.match(out, /→ Press Resend config/);
  assert.match(out, /\[!!\] 64b7a10000000000000000d2 mqtt-bridge "Plug": suspended for publishing too fast \(until 2026-09-26T13:00:00.000Z\)/);
  assert.match(out, /\[!!\] 1 config-too-large event\(s\) in 24 h/);
  assert.match(out, /\[ok\] no rate-limit events in 24 h/, 'events older than 24 h are ignored');
  assertNoSecrets(out);
});

test('a wrong password is a problem, and nothing else is fetched with auth', async () => {
  const st = platformState();
  const { code, out } = await runDoctor(st, { env: { SYNACL_PASSWORD: 'nope' } });
  assert.equal(code, 5);
  assert.match(out, /\[!!\] sign-in failed: POST \/auth\/login: wrong password/);
  assert.ok(!st.calls.some((c) => c.auth));
  assert.ok(!out.includes('nope'));
});

test('the account in config.json must be the one signed in to', async () => {
  const st = platformState();
  const other = platformState().loginBody;
  const payload = { _id: '64b7a10000000000000000ee', tenantId: '64b7a10000000000000000ee' };
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  other.tokens.access = `${b64({ alg: 'HS256' })}.${b64(payload)}.x`;
  st.loginBody = other;
  const { code, out } = await runDoctor(st, { over: {} });
  assert.equal(code, 5);
  assert.match(out, /\[!!\] you signed in to account 64b7a10000000000000000ee, but config\.json is for account 64b7a1000000000000000001/);
});

test('--skip-cloud and a missing e-mail never sign in', async () => {
  const st = platformState();
  const a = await runDoctor(st, { argv: ['--skip-cloud'] });
  assert.equal(a.code, 0);
  assert.match(a.out, /\[--\] skipped \(--skip-cloud\)/);
  const b = await runDoctor(st, { argv: [] });
  assert.equal(b.code, 0);
  assert.match(b.out, /skipped: pass --email/);
  assert.ok(!st.calls.some((c) => c.path === '/auth/login'));
});

test('the password is never a flag', async () => {
  const st = platformState();
  const r = await runDoctor(st, { argv: ['--email', 'a@example.test', '--password', 'x'] });
  assert.equal(r.code, 2);
  assert.match(r.err, /unknown option --password/);
});

test('the password prompt is used when SYNACL_PASSWORD is not set', async () => {
  const st = platformState();
  let asked = null;
  const r = await runDoctor(st, { env: {}, over: { promptHidden: async (q) => { asked = q; return ACCOUNT_PASSWORD; } } });
  assert.equal(r.code, 0, r.out);
  assert.match(asked, /Password for a@example\.test/);
});

test('local problems: world-readable config, broker refusing subscriptions, gateway not running', async () => {
  const st = platformState();
  const r = await runDoctor(st, {
    argv: ['--skip-cloud'],
    over: {
      stat: () => ({ mode: 0o100644 }),
      verifyConnection: async () => ({ ok: false, stage: 'suback', code: 128, grants: [128, 128, 128, 128, 128, 128, 128], deniedFilters: ['a'], message: 'the broker accepted the credentials but refused 7 of 7 subscriptions', hint: '--tenant and --gateway do not match' }),
      openState: async () => ({ lockHolder: () => null, readRuntime: () => null }),
      probeSkew: async () => 7_400,
    },
  });
  assert.equal(r.code, 5);
  assert.match(r.out, /\[!!\] .*config\.json is readable by other users \(mode 0644\)/);
  assert.match(r.out, /→ chmod 600/);
  assert.match(r.out, /\[!!\] clock is 7\.4 s ahead/);
  assert.match(r.out, /\[ok\] broker accepted the credentials \(CONNACK\)/);
  assert.match(r.out, /\[!!\] the broker accepted the credentials but refused 7 of 7 subscriptions/);
  assert.match(r.out, /\[--\] synacl-gateway is not running here/);
});

test('a config.json others can change is a problem: the gateway refuses its exec commands and drivers', async () => {
  const st = platformState();
  const path = '/home/pi/.synacl-gateway/config.json';
  const loaded = (dirMode) => () => ({
    config: { ...fileConfig(), [CONFIG_FILE]: path, [CONFIG_STAT]: { file: { mode: 0o100600, uid: process.getuid?.() ?? 1000 }, dirs: [{ path: '/home/pi/.synacl-gateway', mode: dirMode, uid: process.getuid?.() ?? 1000 }] } },
    path, fromFile: true, envKeys: [],
  });
  let r = await runDoctor(st, { argv: ['--skip-cloud'], over: { platform: 'linux', loadFileConfig: loaded(0o40777) } });
  assert.equal(r.code, 5);
  assert.match(r.out, /\[ok\] config\.json is private/);
  assert.match(r.out, /\[!!\] others can change \/home\/pi\/\.synacl-gateway\/config\.json \(its directory \/home\/pi\/\.synacl-gateway is writable by its group and every user \(mode 777\), so the file can be replaced\): the gateway refuses its exec commands and drivers/);
  assert.match(r.out, /→ chmod go-w \/home\/pi\/\.synacl-gateway, then restart the gateway\./);
  r = await runDoctor(st, { argv: ['--skip-cloud'], over: { platform: 'linux', loadFileConfig: loaded(0o40700) } });
  assert.equal(r.code, 0, r.out);
  assert.doesNotMatch(r.out, /others can change/);
});

test('no configuration is a problem with the init hint', async () => {
  const st = platformState();
  const err = Object.assign(new Error('no configuration at /x/config.json'), { hint: 'Copy the line from Gateways → Connection Info' });
  const r = await runDoctor(st, { over: { loadFileConfig: () => { throw err; } } });
  assert.equal(r.code, 5);
  assert.match(r.out, /\[!!\] no configuration at \/x\/config\.json/);
  assert.match(r.out, /→ Copy the line/);
});

test('--json: whitelisted fields only', async () => {
  const st = platformState();
  const r = await runDoctor(st, { argv: ['--email', 'a@example.test', '--json'] });
  assert.equal(r.code, 0);
  const doc = JSON.parse(r.out);
  assert.equal(doc.problems, 0);
  assert.deepEqual(Object.keys(doc.gateway).sort(), ['configCurrent', 'configHash', 'degraded', 'firmware', 'gatewayConfigHash', 'id', 'name', 'online', 'protocols', 'type', 'updating'].sort());
  assert.ok(doc.devices.every((x) => !('conn' in x)));
  assert.ok(doc.checks.every((c) => ['ok', 'problem', 'info'].includes(c.status)));
  assertNoSecrets(r.out);
});

test('--help prints usage and exits 0', async () => {
  const r = await runDoctor(platformState(), { argv: ['--help'] });
  assert.equal(r.code, 0);
  assert.match(r.out, /Usage: synacl-gateway doctor/);
  assert.match(r.out, /SYNACL_PASSWORD/);
  void fileConfig;
});

// ── serial ports ──

const withSerial = (ports) => () => ({ config: { ...fileConfig(), serial: { ports } }, path: '/home/pi/.synacl-gateway/config.json', fromFile: true, envKeys: [] });
const serialRun = (st, over) => runDoctor(st, { argv: ['--skip-cloud'], over });

test('serial: nothing is checked (and the library is not loaded) when no port is set up', async () => {
  let loaded = 0;
  const { code, out } = await serialRun(platformState(), { loadSerial: () => { loaded++; return {}; } });
  assert.equal(code, 0, out);
  assert.doesNotMatch(out, /serial/i);
  assert.equal(loaded, 0);
});

test('serial: the library loads and each port opens; a port the running gateway holds is fine', async () => {
  const opened = [];
  const { code, out } = await serialRun(platformState(), {
    loadFileConfig: withSerial({ main: { path: '/dev/ttyUSB0' }, aux: { path: '/dev/ttyUSB1' } }),
    loadSerial: () => ({}),
    checkSerialOpen: async (path) => { opened.push(path); return path.endsWith('0') ? { ok: true } : { ok: false, reason: 'serial/busy', detail: 'Cannot lock port' }; },
  });
  assert.equal(code, 0, out);
  assert.match(out, /\[ok\] the serial port library loads/);
  assert.match(out, /\[ok\] serial port "main" \(\/dev\/ttyUSB0\) opens/);
  assert.match(out, /\[ok\] serial port "aux" \(\/dev\/ttyUSB1\) is in use by the running gateway/);
  assert.deepEqual(opened, ['/dev/ttyUSB0', '/dev/ttyUSB1']);
});

test('serial: a missing library, a missing adapter, a busy port, the dialout group, a bad section', async () => {
  const stopped = { openState: async () => ({ lockHolder: () => null, readRuntime: () => null }) };
  let r = await serialRun(platformState(), {
    loadFileConfig: withSerial({ main: { path: '/dev/ttyUSB0' } }),
    loadSerial: () => { throw new Error('the serial port library did not load on this machine (No native build was found)'); },
  });
  assert.equal(r.code, 5);
  assert.match(r.out, /\[!!\] the serial port library did not load on this machine/);
  assert.match(r.out, /→ Reinstall synacl-gateway without --omit=optional/);
  assert.match(r.out, /\[--\] serial port "main" \(\/dev\/ttyUSB0\): not checked/);

  const reasons = { '/dev/ttyUSB0': 'serial/port_missing', '/dev/ttyUSB1': 'serial/busy', '/dev/ttyUSB2': 'serial/permission_denied', '/dev/ttyUSB3': 'serial/permission_denied', '/dev/ttyUSB4': 'serial/bad_settings' };
  r = await serialRun(platformState(), {
    ...stopped,
    loadFileConfig: withSerial({ a: { path: '/dev/ttyUSB0' }, b: { path: '/dev/ttyUSB1' }, c: { path: '/dev/ttyUSB2' }, d: { path: '/dev/ttyUSB3' }, e: { path: '/dev/ttyUSB4' }, 'Bad Name': { path: '/dev/ttyUSB5' } }),
    loadSerial: () => ({}),
    checkSerialOpen: async (path) => ({ ok: false, reason: reasons[path], detail: 'Error: the system said no' }),
    missingTtyGroup: (path) => (path === '/dev/ttyUSB2' ? { group: 'dialout', gid: 20 } : null),
  });
  assert.equal(r.code, 5);
  assert.match(r.out, /\[!!\] serial port "a" \(\/dev\/ttyUSB0\) is not there\n\s+→ Plug the adapter in/);
  assert.match(r.out, /\[!!\] serial port "b" \(\/dev\/ttyUSB1\): another program has \/dev\/ttyUSB1 open .*\(serial\/busy\)\n\s+→ Close the other program/);
  assert.match(r.out, /\[!!\] serial port "c" \(\/dev\/ttyUSB2\): this user may not open it\n\s+→ Add the user to the "dialout" group: sudo usermod -aG dialout \$USER/);
  assert.match(r.out, /\[!!\] serial port "d" \(\/dev\/ttyUSB3\): this user may not open it\n\s+→ Check who owns it: ls -l \/dev\/ttyUSB3/);
  assert.match(r.out, /\[!!\] serial port "e" \(\/dev\/ttyUSB4\): the adapter refused these bus settings.*\(serial\/bad_settings\)/);
  assert.match(r.out, /\[!!\] serial port name "Bad Name" is not usable/);
  assert.match(r.out, /6 problems found/);
});
