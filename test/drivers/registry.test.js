// Driver registry: built-ins, packages from the drivers directory, overrides (only where
// config.json allows them), refusal of other API versions, and the contract guard around every
// instance.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDriverRegistry, BUILTIN_DRIVERS, DISCOVER_TIMEOUT_MS } from '../../src/drivers/index.js';
import { defineDriver } from '../../src/drivers/api.js';
import { createCaptureLog, createFakeClock, makeDevice, realClock, waitFor } from '../_support/drivers/helpers.js';
import { startBroker } from '../_support/drivers/servers.js';

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
let tmp;
let home;
let driverDir;

const pkg = (dir, json, files) => {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'package.json'), JSON.stringify(json));
  for (const [name, body] of Object.entries(files)) writeFileSync(join(dir, name), body);
};
const plainDriverSource = (name, protocol, apiVersion = 1) => `
export default {
  apiVersion: ${apiVersion}, name: ${JSON.stringify(name)}, protocols: [${JSON.stringify(protocol)}],
  capabilities: { sensorModels: { i2c: ['BME280'] } },
  create(ctx) {
    return {
      async open(device) { return device.id; },
      async read(h, tags) { return { values: { [tags[0].name]: 7 }, reachable: true }; },
      async close() {},
    };
  },
};
`;

before(() => {
  tmp = mkdtempSync(join(tmpdir(), 'synacl-drivers-'));
  home = join(tmp, 'home');
  driverDir = join(home, 'drivers');
  const nm = join(driverDir, 'node_modules');
  pkg(driverDir, { private: true }, {});
  pkg(join(nm, 'synacl-driver-plain'), { name: 'synacl-driver-plain', type: 'module', main: 'index.js' }, { 'index.js': plainDriverSource('plain', 'plain') });
  // ESM-only: exports offers only the "import" condition, which a require-based resolve can't see.
  pkg(join(nm, 'synacl-driver-esm-only'), { name: 'synacl-driver-esm-only', type: 'module', exports: { '.': { import: './main.js' } } }, { 'main.js': plainDriverSource('esm-only', 'esm') });
  // The shipped example, installed the way a user would, able to import 'synacl-gateway/driver'.
  const ex = join(nm, 'synacl-driver-example');
  cpSync(join(repoRoot, 'examples/drivers/synacl-driver-example'), ex, { recursive: true, filter: (src) => !src.includes('node_modules') });
  symlinkSync(repoRoot, join(nm, 'synacl-gateway'), 'junction');
  writeFileSync(join(tmp, 'v2-driver.mjs'), plainDriverSource('from-the-future', 'future', 2));
  // Node < 22 loads a .js file outside a "type": "module" package as CommonJS.
  writeFileSync(join(tmp, 'esm-in-cjs.js'), plainDriverSource('confused', 'confused'));
  // A driver whose synacl-gateway peer is missing (installed with peers omitted).
  const lonely = join(tmp, 'lonely');
  pkg(lonely, { name: 'lonely', type: 'module', main: 'index.js' }, { 'index.js': "import { defineDriver } from 'synacl-gateway/driver';\nexport default defineDriver({});\n" });
  writeFileSync(join(tmp, 'overrides-host.mjs'), plainDriverSource('my-host', 'host'));
  writeFileSync(join(tmp, 'host-and-more.mjs'), plainDriverSource('two-way', 'host').replace('protocols: ["host"]', 'protocols: ["host", "more"]'));
  writeFileSync(join(tmp, 'other-host.mjs'), plainDriverSource('other-host', 'host'));
});
after(() => rmSync(tmp, { recursive: true, force: true }));

const registry = (config = {}, extra = []) => {
  const log = createCaptureLog();
  return createDriverRegistry({ config: { gateway: 'gw-test-1', ...config }, home, log, clock: realClock, signal: new AbortController().signal, extra }).then((r) => ({ r, log }));
};

test('built-ins: host, mqtt-bridge, modbus-tcp (exec, docker and rs485 only when switched on in config.json); merged capabilities', async () => {
  const { r, log } = await registry();
  assert.deepEqual(r.protocols(), ['host', 'mqtt-bridge', 'modbus-tcp']);
  assert.deepEqual(r.capabilities(), { modbusFormats: true, sensorModels: {} });
  assert.equal(r.forProtocol('i2c'), null);
  for (const p of r.protocols()) {
    const inst = r.forProtocol(p);
    assert.equal(typeof inst.open, 'function');
    assert.equal(typeof inst.read, 'function');
    assert.equal(typeof inst.close, 'function');
  }
  assert.equal(typeof r.forProtocol('modbus-tcp').write, 'function');
  assert.equal(typeof r.forProtocol('mqtt-bridge').status, 'function');
  assert.equal(r.forProtocol('host').write, undefined, 'optional methods stay absent');
  assert.equal(r.forProtocol('host').status, undefined);
  assert.equal(typeof r.forProtocol('exec').read, 'function', 'exec still serves its protocol unlisted, so a leftover device says why');
  assert.equal(typeof r.forProtocol('docker').read, 'function', 'so does docker');
  assert.equal(typeof r.forProtocol('rs485').read, 'function', 'and modbus-rtu, with no serial port set up');
  assert.equal(typeof r.forProtocol('rs485').write, 'function');
  assert.deepEqual(r.drivers().map((d) => d.name), ['host', 'mqtt-bridge', 'modbus-tcp', 'exec', 'docker', 'modbus-rtu']);
  assert.equal(log.lines.filter((l) => l.level !== 'debug').length, 0);
  assert.equal(BUILTIN_DRIVERS.length, 6);
});

test('packages from the drivers directory load after the built-ins (incl. ESM-only and the shipped example)', async () => {
  const { r, log } = await registry({ drivers: ['synacl-driver-plain', 'synacl-driver-esm-only', 'synacl-driver-example'] });
  assert.equal(log.lines.filter((l) => l.level === 'error').length, 0, log.text());
  assert.deepEqual(r.protocols(), ['host', 'mqtt-bridge', 'modbus-tcp', 'plain', 'esm', 'http']);
  assert.deepEqual(r.capabilities(), { modbusFormats: true, sensorModels: { i2c: ['BME280'] } });
  const inst = r.forProtocol('plain');
  const h = await inst.open(makeDevice({ protocol: 'plain', tags: [{ name: 't' }] }));
  assert.deepEqual(await inst.read(h, [{ name: 't' }], { reason: 'interval' }), { values: { t: 7 }, reachable: true });
  assert.equal(r.drivers().find((d) => d.name === 'synacl-driver-example').source, 'synacl-driver-example');
});

test('a package does not take a built-in\'s protocol unless driverOverrides lists it', async () => {
  const { r, log } = await registry({ drivers: [join(tmp, 'overrides-host.mjs')] });
  const errs = log.lines.filter((l) => l.level === 'error');
  assert.equal(errs.length, 1);
  assert.match(errs[0].msg, /driver "my-host" \(.*overrides-host\.mjs\) not used for protocol "host": the built-in driver "host" serves it\. To let the package take it over, add "host" to "driverOverrides" in config\.json/);
  assert.equal(r.loadErrors().length, 1);
  assert.deepEqual(r.drivers().map((d) => `${d.name}:${d.source}`), ['host:builtin', 'mqtt-bridge:builtin', 'modbus-tcp:builtin', 'exec:builtin', 'docker:builtin', 'modbus-rtu:builtin'], 'the built-in keeps it');
  assert.deepEqual(r.protocols(), ['host', 'mqtt-bridge', 'modbus-tcp']);
});

test('driverOverrides: a path entry takes the listed built-in protocol, with a warning; other built-ins stay', async () => {
  const { r, log } = await registry({ drivers: [join(tmp, 'overrides-host.mjs')], driverOverrides: ['host', 7] });
  assert.equal(log.lines.filter((l) => l.level === 'error').length, 0, log.text());
  const warns = log.lines.filter((l) => l.level === 'warn');
  assert.equal(warns.length, 1);
  assert.match(warns[0].msg, /"my-host".*replaces "host".*"host"/);
  const inst = r.forProtocol('host');
  const h = await inst.open(makeDevice({ protocol: 'host', tags: [{ name: 'x' }] }));
  assert.deepEqual((await inst.read(h, [{ name: 'x' }], { reason: 'interval' })).values, { x: 7 });
  assert.deepEqual(r.drivers().map((d) => d.name), ['mqtt-bridge', 'modbus-tcp', 'exec', 'docker', 'modbus-rtu', 'my-host']);
});

test('a package serving a built-in protocol and another serves only the other; packages may replace each other', async () => {
  const { r, log } = await registry({ drivers: [join(tmp, 'host-and-more.mjs')] });
  assert.equal(log.lines.filter((l) => l.level === 'error').length, 1);
  assert.ok(r.protocols().includes('more'));
  assert.deepEqual(r.drivers().find((d) => d.name === 'two-way').protocols, ['more']);
  assert.equal(r.drivers().find((d) => d.protocols.includes('host')).name, 'host');

  // Between packages the later one wins, with a warning (no built-in involved).
  const two = await registry({ drivers: [join(tmp, 'overrides-host.mjs'), join(tmp, 'other-host.mjs')], driverOverrides: ['host'] });
  assert.equal(two.r.drivers().find((d) => d.protocols.includes('host')).name, 'other-host');
  assert.match(two.log.lines.filter((l) => l.level === 'warn').at(-1).msg, /"other-host".*replaces "my-host"/);

  // Programmatic `extra` definitions (tests, conformance --driver) are code the caller chose.
  const extra = defineDriver({ apiVersion: 1, name: 'extra-host', protocols: ['host'], create: () => ({ async open() { return 1; }, async read() { return { values: {}, reachable: true }; }, async close() {} }) });
  const ex = await registry({}, [extra]);
  assert.equal(ex.r.drivers().find((d) => d.protocols.includes('host')).name, 'extra-host');
  assert.equal(ex.log.lines.filter((l) => l.level === 'error').length, 0);
});

test('apiVersion other than 1 is refused; a missing package is reported with the install hint', async () => {
  const { r, log } = await registry({ drivers: [join(tmp, 'v2-driver.mjs'), 'synacl-driver-not-installed', '', join(tmp, 'lonely')] });
  assert.equal(r.protocols().includes('future'), false);
  const errs = r.loadErrors();
  assert.equal(errs.length, 4);
  assert.match(errs[0].error, /refused: apiVersion must be 1 \(got 2\)/);
  assert.match(errs[1].error, /npm i --prefix .*drivers synacl-driver-not-installed/);
  assert.match(errs[3].error, /imports synacl-gateway, which is not installed next to it/);
  assert.equal(log.lines.filter((l) => l.level === 'error').length, 4);
  assert.deepEqual(r.protocols(), ['host', 'mqtt-bridge', 'modbus-tcp'], 'the gateway still runs with what loaded');
});

test('an ES-module .js driver outside a "type": "module" package loads, or says how to fix it', async () => {
  const { r } = await registry({ drivers: [join(tmp, 'esm-in-cjs.js')] });
  // Node 22+ detects ES-module syntax by itself; older Node loads the file as CommonJS.
  if (!r.protocols().includes('confused')) {
    assert.match(r.loadErrors()[0].error, /is an ES module: name it \.mjs or add "type": "module"/);
  }
});

test('ctx: gateway id, per-driver data dir, the config section as options, a scoped logger', async () => {
  let seen;
  const probe = defineDriver({
    apiVersion: 1,
    name: 'probe',
    protocols: ['probe'],
    create(ctx) {
      seen = ctx;
      return { async open() { return 1; }, async read() { return { values: {}, reachable: true }; }, async close() {} };
    },
  });
  const { r } = await registry({ host: { diskPath: '/data' }, driverOptions: { probe: { a: 1 } } }, [probe]);
  assert.equal(seen, undefined, 'instances are created on first use');
  r.forProtocol('probe');
  assert.equal(seen.gatewayId, 'gw-test-1');
  assert.deepEqual(seen.options, { a: 1 });
  assert.ok(statSync(seen.dataDir).isDirectory());
  assert.equal(seen.dataDir, join(home, 'driver-data', 'probe'));
  assert.equal(typeof seen.log.redact, 'function');
  assert.equal(typeof seen.clock.now, 'function');
  assert.ok(seen.signal instanceof AbortSignal);
});

test('the guard keeps a sloppy driver inside the contract', async () => {
  const closes = [];
  const sloppy = defineDriver({
    apiVersion: 1,
    name: 'sloppy',
    protocols: ['sloppy'],
    create() {
      return {
        async open(device) { return device.tags.length ? undefined : null; }, // same primitive for every device
        async read(h, tags) {
          if (tags[0].name === 'throw') throw new Error('x'.repeat(500));
          return { values: { ok: 1, nan: NaN, inf: Infinity, nul: null, obj: {}, str: 's', bool: false, extra: 5 }, reachable: 'yes', reason: 'r'.repeat(300), errors: { nan: 'bad', junk: 5 } };
        },
        async write() { throw new Error('bus on fire'); },
        status() { throw new Error('status broke'); },
        async close(h) { closes.push(h); },
      };
    },
  });
  const { r } = await registry({}, [sloppy]);
  const inst = r.forProtocol('sloppy');
  const names = ['ok', 'nan', 'inf', 'nul', 'obj', 'str', 'bool'].map((name) => ({ name }));
  const h1 = await inst.open(makeDevice({ protocol: 'sloppy', tags: [{ name: 'a' }] }));
  const h2 = await inst.open(makeDevice({ protocol: 'sloppy', tags: [{ name: 'b' }] }));
  assert.notEqual(h1, h2, 'distinct handles even when the driver returns the same primitive');
  const res = await inst.read(h1, names, { reason: 'interval' });
  assert.deepEqual(res.values, { ok: 1, str: 's', bool: false }, 'non-finite, null, objects and unrequested keys dropped');
  assert.equal(res.reachable, true);
  assert.equal(res.reason.length, 128);
  assert.deepEqual(res.errors, { nan: 'bad' });
  const thrown = await inst.read(h1, [{ name: 'throw' }], { reason: 'interval' });
  assert.equal(thrown.reachable, false);
  assert.equal(thrown.reason.length, 128);
  assert.deepEqual(await inst.write(h1, { kind: 'modbus', registerType: 'coil', address: 0, value: 1 }), { ok: false, error: 'bus on fire' });
  assert.deepEqual(inst.status(h1), { reachable: false, reason: 'status broke' });
  await r.closeAll();
  assert.equal(closes.length, 2);
  await inst.close(h1); // already closed by closeAll: a no-op
  assert.equal(closes.length, 2);
});

test('the guard keeps readings inside the data schema: strings ≤1024, tag names ≤128, ≤256 values', async () => {
  let reply;
  const wide = defineDriver({
    apiVersion: 1,
    name: 'wide',
    protocols: ['wide'],
    create() {
      return { async open(d) { return d.id; }, async read() { return reply; }, async close() {} };
    },
  });
  const { r, log } = await registry({}, [wide]);
  const inst = r.forProtocol('wide');
  const named = (names) => names.map((name) => ({ name }));
  const h1 = await inst.open(makeDevice({ protocol: 'wide', tags: [{ name: 'a' }] }));
  const h2 = await inst.open(makeDevice({ protocol: 'wide', tags: [{ name: 'a' }] }));

  // Strings: cut to 1024 characters, never through a surrogate pair; exactly 1024 stays whole.
  const emoji = `${'a'.repeat(1023)}😀tail`;
  reply = { values: { long: 'x'.repeat(5000), exact: 'y'.repeat(1024), emoji, n: 1 }, reachable: true };
  const s = await inst.read(h1, named(['long', 'exact', 'emoji', 'n']), { reason: 'interval' });
  assert.equal(s.values.long, 'x'.repeat(1024));
  assert.equal(s.values.exact.length, 1024);
  assert.equal(s.values.emoji, 'a'.repeat(1023), 'half a surrogate pair is dropped, not published');
  assert.equal(s.values.n, 1);

  // Tag names: 128 is fine, 129 is left out with a per-tag error (the rest of the reading goes out).
  const ok = 't'.repeat(128);
  const tooLong = 'u'.repeat(129);
  reply = { values: { [ok]: 1, [tooLong]: 2, short: 3 }, errors: { short: 'driver note' }, reachable: true };
  const t = await inst.read(h1, named([ok, tooLong, 'short']), { reason: 'interval' });
  assert.deepEqual(t.values, { [ok]: 1, short: 3 });
  assert.match(t.errors[tooLong], /tag name longer than 128 characters/);
  assert.equal(t.errors.short, 'driver note');

  // Count: the first 256 values are kept; logged once per device.
  const many = Array.from({ length: 300 }, (_, i) => `v${i}`);
  reply = { values: Object.fromEntries(many.map((k, i) => [k, i])), reachable: true };
  const m1 = await inst.read(h1, named(many), { reason: 'interval' });
  assert.deepEqual(Object.keys(m1.values), many.slice(0, 256));
  await inst.read(h1, named(many), { reason: 'interval' });
  await inst.read(h2, named(many), { reason: 'interval' });
  const warns = log.lines.filter((l) => l.level === 'warn' && /returned 300 values in one reading.*at most 256/.test(l.msg));
  assert.equal(warns.length, 2, 'once per device');
  assert.ok(warns[0].msg.includes(h1.deviceId) && warns[1].msg.includes(h2.deviceId));
  reply = { values: Object.fromEntries(many.slice(0, 256).map((k) => [k, 1])), reachable: true };
  assert.equal(Object.keys((await inst.read(h1, named(many), { reason: 'interval' })).values).length, 256, 'exactly 256 passes untouched');
});

test('closeAll releases the built-ins\' pooled connections', async () => {
  const broker = await startBroker();
  try {
    const { r } = await registry();
    const inst = r.forProtocol('mqtt-bridge');
    await inst.open(makeDevice({ protocol: 'mqtt-bridge', conn: { brokerUrl: broker.url }, tags: [{ name: 'v', topic: 't' }] }));
    await waitFor(() => broker.clients() === 1, { what: 'the bridge to connect' });
    await r.closeAll();
    await waitFor(() => broker.clients() === 0, { what: 'closeAll to disconnect it' });
  } finally {
    await broker.close();
  }
});

// ─── asynchronous discovery (a built-in's `discover` from fromConfig) ───────────────────────

/** A built-in serving `disc` whose fromConfig hands the registry `discover`. */
const discoverer = (discover, { advertise = true } = {}) => defineDriver({
  apiVersion: 1,
  name: 'disc',
  protocols: ['disc'],
  fromConfig: () => ({ advertise, capabilities: { sensorModels: { base: ['x'] } }, discover }),
  create: () => ({ async open() { return 1; }, async read() { return { values: {}, reachable: true }; }, async close() {} }),
});
const discoveryRegistry = (def, { clock = realClock, signal = new AbortController().signal } = {}) => {
  const log = createCaptureLog();
  return createDriverRegistry({ config: { gateway: 'gw-test-1' }, home, log, clock, signal, builtins: [BUILTIN_DRIVERS[0], def] }).then((r) => ({ r, log }));
};
const tick = () => new Promise((r) => setImmediate(r));

test('discover: merged into capabilities() by refreshCapabilities, which says whether they changed; a failure keeps the last', async () => {
  const answers = [
    { sensorModels: { found: ['a', 'b'] } },
    { sensorModels: { found: ['a', 'b'] } },
    new Error('engine down'),
    { sensorModels: { found: ['c', 7], base: ['y'] }, modbusFormats: true, junk: 1 },
  ];
  let calls = 0;
  const { r } = await discoveryRegistry(discoverer(async ({ signal }) => {
    assert.ok(signal instanceof AbortSignal);
    const a = answers[calls++];
    if (a instanceof Error) throw a;
    return a;
  }));
  assert.equal(calls, 0, 'never run while the registry is built');
  assert.deepEqual(r.capabilities().sensorModels, { base: ['x'] }, 'fromConfig\'s until something is found');
  assert.equal(await r.refreshCapabilities(), true);
  assert.deepEqual(r.capabilities().sensorModels, { base: ['x'], found: ['a', 'b'] });
  assert.equal(await r.refreshCapabilities(), false, 'the same answer is no change');
  assert.equal(await r.refreshCapabilities(), false, 'a failure is no change ...');
  assert.deepEqual(r.capabilities().sensorModels, { base: ['x'], found: ['a', 'b'] }, '... and keeps what was found');
  assert.equal(await r.refreshCapabilities(), true);
  assert.deepEqual(r.capabilities(), { modbusFormats: false, sensorModels: { base: ['y'], found: ['c'] } },
    'sensorModels only, strings only: anything else a discover step returns is ignored');
  assert.equal(calls, 4);
});

test('discover: one run at a time, only for the protocols asked about, never for an unlisted driver; nothing to discover is no I/O', async () => {
  let calls = 0;
  let release;
  const { r } = await discoveryRegistry(discoverer(() => { calls++; return new Promise((res) => { release = () => res({ sensorModels: { found: ['a'] } }); }); }));
  const a = r.refreshCapabilities();
  const b = r.refreshCapabilities({ protocols: new Set(['disc']) });
  await tick();
  assert.equal(calls, 1, 'the second caller shares the run in flight');
  release();
  assert.deepEqual(await Promise.all([a, b]), [true, true]);
  assert.equal(await r.refreshCapabilities({ protocols: new Set(['host']) }), false);
  assert.equal(calls, 1, 'no device of its protocol: not run');

  let unlistedCalls = 0;
  const unlisted = await discoveryRegistry(discoverer(async () => { unlistedCalls++; return { sensorModels: { found: ['a'] } }; }, { advertise: false }));
  assert.equal(await unlisted.r.refreshCapabilities(), false);
  assert.equal(unlistedCalls, 0, 'a driver left out of the report discovers nothing');
  assert.deepEqual(unlisted.r.capabilities().sensorModels, {});

  const plain = await registry();
  assert.equal(await plain.r.refreshCapabilities(), false);
});

test('discover: bounded by DISCOVER_TIMEOUT_MS (its signal is aborted), and stopped with the registry', async () => {
  assert.equal(DISCOVER_TIMEOUT_MS, 2000);
  const clock = createFakeClock();
  const signals = [];
  const { r } = await discoveryRegistry(discoverer(({ signal }) => { signals.push(signal); return new Promise(() => {}); }), { clock });
  let settled = false;
  const p = r.refreshCapabilities().then((v) => { settled = true; return v; });
  await tick();
  clock.advance(DISCOVER_TIMEOUT_MS - 1);
  await tick();
  assert.equal(settled, false);
  clock.advance(1);
  assert.equal(await p, false);
  assert.equal(signals[0].aborted, true, 'the hung step is told to stop');
  assert.deepEqual(r.capabilities().sensorModels, { base: ['x'] });
  assert.equal(clock.pending(), 0);

  const stop = new AbortController();
  const stopped = await discoveryRegistry(discoverer(({ signal }) => { signals.push(signal); return new Promise(() => {}); }), { clock, signal: stop.signal });
  const q = stopped.r.refreshCapabilities();
  await tick();
  stop.abort();
  assert.equal(signals[1].aborted, true, 'the gateway stopping stops it');
  assert.equal(await q, false, 'at once, without waiting for the time limit');
  assert.equal(clock.pending(), 0);
});
