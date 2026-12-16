// modbus-rtu driver against a simulated RS-485 line (test/_support/drivers/rtu-sim.js), and once
// against serialport's own stream class over its mock binding.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { createModbusRtuDriver, createRtuBus, modbusRtuDriver } from '../../src/drivers/modbus-rtu.js';
import { createDriverRegistry, DriverError } from '../../src/drivers/index.js';
import { encodeWords } from '../../src/drivers/modbus-codec.js';
import { readRequest } from '../../src/drivers/modbus-rtu-frame.js';
import { assertDriver } from '../../src/conformance/driver-harness.js';
import { createCaptureLog, createFakeClock, makeCtx, makeDevice, realClock, sleep, waitFor } from '../_support/drivers/helpers.js';
import { createRtuSim, createUnit, sealFrame } from '../_support/drivers/rtu-sim.js';

const PATH = '/dev/ttySIM0';
const regs = (addr, words) => Object.fromEntries(words.map((w, i) => [addr + i, w]));
const meter = (over = {}) => createUnit({
  holding: {
    0: 0xfffe,
    ...regs(10, [0x0001, 0x0002]), // u32 big → 65538
    ...regs(12, [0x0002, 0x0001]), // u32 little → 65538
    ...regs(20, [0xffff, 0xfffe]), // s32 big → -2
    ...regs(22, [0xfffe, 0xffff]), // s32 little → -2
    ...regs(30, [0x4366, 0x8000]), // f32 big → 230.5
    ...regs(32, [0x8000, 0x4366]), // f32 little → 230.5
    ...regs(40, [0x7fc0, 0x0000]), // f32 NaN
    ...regs(50, encodeWords(-12.25, 'f32', 'big')),
  },
  input: { 5: 1234, ...regs(6, [0x4366, 0x8000]) },
  coils: { 3: true, 4: false },
  discrete: { 7: true },
  exceptions: { '3:100': 2 },
  ...over,
});

/** A driver instance over a simulated machine with one port named `main`. */
function setup({ units = { 1: meter() }, ports, timeoutMs = 100, log = createCaptureLog(), clock = realClock, load, platform = 'linux', deps = {} } = {}) {
  const sim = createRtuSim();
  const line = sim.addPort(PATH, units);
  const def = createModbusRtuDriver({ load: load ?? sim.load, platform, ...deps });
  const options = { ports: ports ?? { main: { path: PATH, timeoutMs } } };
  const drv = def.create(makeCtx({ log, clock, options }));
  return { sim, line, def, drv, log, options };
}
const dev = (tags, conn = {}) => makeDevice({ protocol: 'rs485', conn: { modbusId: 1, baudRate: 115200, tickDuration: 10000, ...conn }, tags });
/** A unit left alone for this long after an unanswered request, with the 100 ms test timeout: 5 × it, and a margin. */
const QUARANTINE = 560;
const HR = (address, value) => ({ kind: 'modbus', registerType: 'holding', address, value });
const fcs = (line, from = 0) => line.sent.slice(from).map((x) => x.bytes[1]);
const read = (drv, h, device, opts = {}) => drv.read(h, device.tags, { reason: 'interval', signal: new AbortController().signal, ...opts });

test('all four tables and every format, both word orders; raw values', async () => {
  const { drv, line } = setup();
  const device = dev([
    { name: 'u16', mbAddress: 0 },
    { name: 's16', mbAddress: 0, mbFormat: 's16' },
    { name: 'u32b', mbAddress: 10, mbFormat: 'u32' },
    { name: 'u32l', mbAddress: 12, mbFormat: 'u32', mbWordOrder: 'little' },
    { name: 's32b', mbAddress: 20, mbFormat: 's32' },
    { name: 's32l', mbAddress: 22, mbFormat: 's32', mbWordOrder: 'little' },
    { name: 'f32b', mbAddress: 30, mbFormat: 'f32' },
    { name: 'f32l', mbAddress: 32, mbFormat: 'f32', mbWordOrder: 'little' },
    { name: 'neg', mbAddress: 50, mbFormat: 'f32', scaleFactor: 10, offset: 5 },
    { name: 'ir', mbAddress: 5, registerType: 'input' },
    { name: 'irf', mbAddress: 6, registerType: 'input', mbFormat: 'f32' },
    { name: 'coilOn', mbAddress: 3, registerType: 'coil' },
    { name: 'coilOff', mbAddress: 4, registerType: 'coil' },
    { name: 'di', mbAddress: 7, registerType: 'discrete' },
  ]);
  const h = await drv.open(device);
  const r = await read(drv, h, device);
  assert.equal(r.reachable, true);
  assert.equal(r.reason, undefined);
  assert.deepEqual(r.values, {
    u16: 65534, s16: -2, u32b: 65538, u32l: 65538, s32b: -2, s32l: -2, f32b: 230.5, f32l: 230.5,
    neg: -12.25, // raw: scale/offset are the platform's job
    ir: 1234, irf: 230.5, coilOn: 1, coilOff: 0, di: 1,
  });
  // One request per tag: no batching.
  assert.equal(line.sent.length, device.tags.length);
  assert.deepEqual([...line.sent[2].bytes], [...sealFrame([1, 3, 0, 10, 0, 2])], 'u32 at hr10 is FC03, address 10, two registers');
  assert.deepEqual([...line.sent[11].bytes], [...sealFrame([1, 1, 0, 3, 0, 1])], 'a coil is FC01, one bit');
  assert.deepEqual(line.opens, [{ baudRate: 115200, dataBits: 8, stopBits: 1, parity: 'none' }], 'opened once, defaults 8N1');
  await drv.close(h);
  assert.equal(line.holder, null, 'the port is released with the last device');
});

test('a NaN float is omitted (never published), the rest of the device still reads', async () => {
  const { drv } = setup();
  const device = dev([{ name: 'nan', mbAddress: 40, mbFormat: 'f32' }, { name: 'ok', mbAddress: 0 }]);
  const h = await drv.open(device);
  const r = await read(drv, h, device);
  assert.deepEqual(r.values, { ok: 65534 });
  assert.match(r.errors.nan, /not a finite number/);
  assert.equal(r.reachable, true);
  await drv.close(h);
});

test('an exception reply names the register (the modbus-tcp wording); it is not retried and the rest reads', async () => {
  const { drv, line } = setup();
  const device = dev([{ name: 'bad', mbAddress: 100 }, { name: 'ok', mbAddress: 0 }]);
  const h = await drv.open(device);
  const r = await read(drv, h, device);
  assert.deepEqual(r.values, { ok: 65534 });
  assert.equal(r.errors.bad, 'modbus exception 2 (illegal data address) at hr100');
  assert.equal(line.sent.length, 2, 'an exception is an answer: no retry');

  const only = dev([{ name: 'bad', mbAddress: 100 }]);
  const r2 = await drv.read(h, only.tags, { reason: 'interval' });
  assert.deepEqual(r2.values, {});
  assert.equal(r2.reachable, false);
  assert.equal(r2.reason, 'modbus exception 2 (illegal data address) at hr100');
  await drv.close(h);
});

test('conn from the platform: numeric strings are numbers, parity is 0|1|2, junk keys are never read', async () => {
  const { drv, line } = setup({ units: { 7: meter() } });
  const device = dev([{ name: 'v', mbAddress: 0 }], {
    modbusId: '7', baudRate: '19200', dataBits: '8', stopBits: '2', parity: '1',
    port: 502, ip: '', sdaPin: 21, sclPin: 22, rxPin: 16, txPin: 17, dePin: 4, // the shared form's leftovers
  });
  const h = await drv.open(device);
  const r = await read(drv, h, device);
  assert.deepEqual(r.values, { v: 65534 });
  assert.deepEqual(line.opens, [{ baudRate: 19200, dataBits: 8, stopBits: 2, parity: 'even' }]);
  assert.equal(line.sent[0].bytes[0], 7);
  await drv.close(h);

  const odd = dev([{ name: 'v', mbAddress: 0 }], { modbusId: 7, parity: 2 });
  const h2 = await drv.open(odd);
  await read(drv, h2, odd);
  assert.equal(line.opens.at(-1).parity, 'odd');
  await drv.close(h2);
});

test('stop bits 1.5, an unknown parity or a bad baud rate: serial/bad_settings, and nothing is sent', async () => {
  const { drv, line, log } = setup();
  for (const conn of [{ stopBits: 1.5 }, { stopBits: '1.5' }, { parity: 3 }, { baudRate: 'fast' }, { baudRate: 0 }, { dataBits: 9 }]) {
    const device = dev([{ name: 'v', mbAddress: 0 }], conn);
    const h = await drv.open(device);
    const r = await read(drv, h, device);
    assert.equal(r.reachable, false, JSON.stringify(conn));
    assert.equal(r.reason, 'serial/bad_settings', JSON.stringify(conn));
    assert.deepEqual(r.values, {});
    assert.deepEqual(await drv.write(h, { kind: 'modbus', registerType: 'holding', address: 0, value: 1 }).then((w) => w.ok), false);
    await drv.close(h);
  }
  assert.equal(line.sent.length, 0);
  assert.equal(line.opens.length, 0);
  assert.match(log.text(), /stop bits 1\.5 is not 1 or 2 \(serial\/bad_settings\)/);
});

test('settings the adapter refuses at open are serial/bad_settings too', async () => {
  const { drv, line } = setup();
  line.refuse = (s) => s.baudRate === 250000;
  const device = dev([{ name: 'v', mbAddress: 0 }], { baudRate: 250000 });
  const h = await drv.open(device);
  const r = await read(drv, h, device);
  assert.equal(r.reason, 'serial/bad_settings');
  await drv.close(h);
});

test('unit id 0 (broadcast) and ids above 247 are refused before anything is sent', async () => {
  const { drv, line } = setup();
  for (const modbusId of [0, 248, 'x', 1.5]) {
    const device = dev([{ name: 'v', mbAddress: 0 }], { modbusId });
    const h = await drv.open(device);
    const r = await read(drv, h, device);
    assert.equal(r.reachable, false);
    assert.match(r.reason, /is not a unit id \(1\.\.247\)/);
    const w = await drv.write(h, { kind: 'modbus', registerType: 'coil', address: 0, value: 1 });
    assert.equal(w.ok, false);
    await drv.close(h);
  }
  assert.equal(line.sent.length, 0);
});

test('no port set up: serial/no_port, the library is never loaded', async () => {
  const { drv, sim, log } = setup({ ports: {} });
  const device = dev([{ name: 'v', mbAddress: 0 }]);
  const h = await drv.open(device);
  const r = await read(drv, h, device);
  assert.deepEqual(r, { values: {}, reachable: false, reason: 'serial/no_port', errors: { v: 'serial/no_port' } });
  await read(drv, h, device);
  assert.equal(log.lines.filter((l) => l.level === 'warn').length, 1, 'logged on change only');
  assert.match(log.text(), /no serial port is set up on this gateway/);
  const w = await drv.write(h, { kind: 'modbus', registerType: 'holding', address: 0, value: 1 });
  assert.equal(w.ok, false);
  assert.match(w.error, /^serial\/no_port/);
  assert.equal(sim.loads, 0);
  await drv.close(h);
});

test('serialPort picks a port by name; an unknown name, or none with two ports, is serial/no_port', async () => {
  const sim = createRtuSim();
  const a = sim.addPort('/dev/ttySIM0', { 1: createUnit({ holding: { 0: 11 } }) });
  const b = sim.addPort('/dev/ttySIM1', { 1: createUnit({ holding: { 0: 22 } }) });
  const log = createCaptureLog();
  const drv = createModbusRtuDriver({ load: sim.load, platform: 'linux' }).create(makeCtx({ log, options: { ports: { main: { path: '/dev/ttySIM0' }, aux: { path: '/dev/ttySIM1' } } } }));
  const results = {};
  for (const serialPort of ['main', 'aux', 'nope', undefined, '/dev/ttySIM1', '../etc']) {
    const device = dev([{ name: 'v', mbAddress: 0 }], serialPort === undefined ? {} : { serialPort });
    const h = await drv.open(device);
    const r = await read(drv, h, device);
    results[String(serialPort)] = r.reachable ? r.values.v : r.reason;
    await drv.close(h);
  }
  assert.deepEqual(results, { main: 11, aux: 22, nope: 'serial/no_port', undefined: 'serial/no_port', '/dev/ttySIM1': 'serial/no_port', '../etc': 'serial/no_port' });
  assert.equal(a.sent.length, 1);
  assert.equal(b.sent.length, 1, 'a path from the platform opens nothing');
  assert.match(log.text(), /asks for serial port "nope", which is not set up here \(set up: main, aux\)/);
  assert.match(log.text(), /has 2 serial ports \(main, aux\) and the device does not say which/);
  assert.doesNotMatch(log.text(), /\.\.\/etc|\/dev\/ttySIM1"/, 'a name that is not shaped like one is not repeated');
});

test('the serial library missing: serial/unavailable on every read, never a throw', async () => {
  const load = () => { throw new DriverError('the serial port library did not load on this machine (Cannot find module serialport)', { reason: 'serial/unavailable', code: 'unavailable' }); };
  const log = createCaptureLog();
  const def = createModbusRtuDriver({ load, platform: 'linux' });
  const cfg = def.fromConfig({ ports: { main: { path: PATH } } }, { log });
  assert.equal(cfg.advertise, false, 'not offered when the binding is absent');
  assert.match(log.text(), /error modbus-rtu: the serial port library did not load.*RS-485 devices report serial\/unavailable/);
  const drv = def.create(makeCtx({ log, options: cfg.options }));
  const device = dev([{ name: 'a', mbAddress: 0 }, { name: 'b', mbAddress: 1 }]);
  const h = await drv.open(device);
  const r = await read(drv, h, device);
  assert.deepEqual(r, { values: {}, reachable: false, reason: 'serial/unavailable', errors: { a: 'serial/unavailable', b: 'serial/unavailable' } });
  const w = await drv.write(h, { kind: 'modbus', registerType: 'holding', address: 0, value: 1 });
  assert.match(w.error, /^serial\/unavailable/);
  await drv.close(h);
});

test('fromConfig: rs485 is offered only with a usable port; names are sensorModels.rs485 in file order', async () => {
  const sim = createRtuSim();
  const def = createModbusRtuDriver({ load: sim.load, platform: 'linux' });
  const log = createCaptureLog();
  assert.equal(def.fromConfig({}, { log }).advertise, false);
  assert.equal(def.fromConfig({ ports: {} }, { log }).advertise, false);
  assert.equal(sim.loads, 0, 'the library is not loaded when no port is set up');
  assert.equal(log.lines.length, 0, 'switched off is not a problem');

  const two = def.fromConfig({ ports: { zeta: { path: '/dev/ttyUSB1' }, alpha: { path: '/dev/ttyUSB0', timeoutMs: 250 } } }, { log });
  assert.equal(two.advertise, true);
  assert.deepEqual(two.capabilities, { modbusFormats: true, sensorModels: { rs485: ['zeta', 'alpha'] } });
  assert.match(log.text(), /info modbus-rtu: serial ports set up: zeta, alpha\s*$/m);
  assert.doesNotMatch(log.text(), /\/dev\//, 'the log can be read from the platform: names, never paths');

  const bad = createCaptureLog();
  const r = def.fromConfig({ ports: { 'Bad Name': { path: '/dev/ttyUSB0' }, rel: { path: 'ttyUSB0' }, ok: { path: '/dev/ttyUSB2', timeoutMs: 5 } } }, { log: bad });
  assert.deepEqual(r.capabilities.sensorModels, { rs485: ['ok'] });
  assert.equal(bad.lines.filter((l) => l.level === 'error').length, 2);
  assert.match(bad.text(), /warn modbus-rtu: serial port "ok": "timeoutMs" must be a whole number from 100 to 10000; using 1000/);
});

test('the registry lists rs485 and its port names when config.json sets a port up, and not otherwise', async () => {
  const sim = createRtuSim();
  sim.addPort(PATH, { 1: meter() });
  const builtins = [createModbusRtuDriver({ load: sim.load, platform: 'linux' })];
  const make = (config) => createDriverRegistry({ config: { gateway: 'gw-test-1', ...config }, home: '/nonexistent-home', log: createCaptureLog(), clock: realClock, builtins });
  const off = await make({ serial: { ports: {} } });
  assert.deepEqual(off.protocols(), []);
  assert.deepEqual(off.capabilities(), { modbusFormats: false, sensorModels: {} });
  assert.equal(typeof off.forProtocol('rs485').read, 'function', 'a device configured earlier still gets its reason');

  const on = await make({ serial: { ports: { main: { path: PATH, timeoutMs: 100 } } } });
  assert.deepEqual(on.protocols(), ['rs485']);
  assert.deepEqual(on.capabilities(), { modbusFormats: true, sensorModels: { rs485: ['main'] } });
  const inst = on.forProtocol('rs485');
  const device = dev([{ name: 'v', mbAddress: 0 }]);
  const h = await inst.open(device);
  assert.deepEqual(await inst.read(h, device.tags, { reason: 'interval' }), { values: { v: 65534 }, reachable: true });
  await on.closeAll();
  assert.equal(sim.ports.get(PATH).holder, null);
});

test('the built-in loads the real serial library only when a port is set up', async () => {
  const log = createCaptureLog();
  assert.equal(modbusRtuDriver.fromConfig({ ports: {} }, { log }).advertise, false);
  // With a port set up it asks for the binding: present on every platform the gateway ships for.
  const r = modbusRtuDriver.fromConfig({ ports: { main: { path: process.platform === 'win32' ? 'COM250' : '/dev/ttyDOESNOTEXIST0' } } }, { log });
  if (r.advertise) assert.deepEqual(r.capabilities.sensorModels, { rs485: ['main'] });
  else assert.match(log.text(), /serial\/unavailable/);
});

test('a silent unit: modbus/timeout after one retry, then nothing is asked of it until its quarantine is over, then one attempt', async () => {
  const dead = createUnit({ holding: { 0: 1, 1: 2, 2: 3 } });
  dead.silent = Infinity;
  const { drv, line, log } = setup({ units: { 1: dead } });
  const device = dev([{ name: 'a', mbAddress: 0 }, { name: 'b', mbAddress: 1 }, { name: 'c', mbAddress: 2 }]);
  const h = await drv.open(device);
  const r = await read(drv, h, device);
  assert.deepEqual(r.values, {});
  assert.equal(r.reachable, false);
  assert.equal(r.reason, 'modbus/timeout');
  assert.deepEqual(r.errors, { a: 'modbus/timeout', b: 'modbus/timeout', c: 'modbus/timeout' });
  assert.equal(line.sent.length, 2, 'tag a twice, b and c not at all');
  assert.equal(line.opens.length, 1, 'a timeout does not close the port');

  // Its replies may still be on their way: nothing more is asked, and the round costs no time.
  const t0 = Date.now();
  const r2 = await read(drv, h, device);
  assert.equal(r2.reason, 'modbus/timeout');
  assert.equal(r2.reachable, false);
  assert.equal(line.sent.length, 2);
  assert.ok(Date.now() - t0 < 60, 'a quarantined unit fails at once');

  await sleep(QUARANTINE);
  const r3 = await read(drv, h, device);
  assert.equal(r3.reason, 'modbus/timeout');
  assert.equal(line.sent.length, 3, 'a unit that stayed silent gets one attempt, not two');
  assert.equal(log.lines.filter((l) => l.level === 'warn').length, 1, 'logged on change only');

  // It comes back: values again, and the retry is restored.
  dead.silent = 0;
  await sleep(QUARANTINE);
  const r4 = await read(drv, h, device);
  assert.deepEqual(r4.values, { a: 1, b: 2, c: 3 });
  assert.equal(r4.reachable, true);
  assert.match(log.text(), /info modbus-rtu: .*all 3 tags read again/);
  dead.silent = 1;
  const r5 = await read(drv, h, device);
  assert.deepEqual(r5.values, { a: 1 }, 'one lost reply is retried; a second reply may still come, so the other tags wait for the next round');
  assert.equal(r5.reachable, true);
  assert.equal(line.opens.length, 1);
  assert.doesNotMatch(log.text(), /answered after the reply timeout/, 'a lost reply is not a slow unit');
  await drv.close(h);
});

test('a damaged reply: retried once, then modbus/crc; one bad tag does not hide the next, two end the round', async () => {
  const unit = createUnit({ holding: { 0: 77, 1: 78, 2: 79 } });
  const { drv, line } = setup({ units: { 1: unit }, timeoutMs: 2000 });
  const device = dev([{ name: 'a', mbAddress: 0 }, { name: 'b', mbAddress: 1 }, { name: 'c', mbAddress: 2 }]);
  const h = await drv.open(device);

  unit.corrupt = 1;
  const t0 = Date.now();
  const r = await read(drv, h, device);
  assert.deepEqual(r.values, { a: 77, b: 78, c: 79 }, 'one bad CRC is retried');
  assert.ok(Date.now() - t0 < 1500, 'a complete frame with a bad CRC fails early, not after the full timeout');
  assert.equal(line.sent.length, 4);

  unit.corrupt = 2;
  const r2 = await read(drv, h, device);
  assert.deepEqual(r2.values, { b: 78, c: 79 }, 'the tags after the damaged one are still read');
  assert.equal(r2.reachable, true);
  assert.deepEqual(r2.errors, { a: 'modbus/crc' });

  unit.corrupt = 3;
  const before = line.sent.length;
  const r3 = await read(drv, h, device);
  assert.deepEqual(r3.values, {});
  assert.equal(r3.reachable, false);
  assert.equal(r3.reason, 'modbus/crc');
  assert.equal(r3.errors.a, 'modbus/crc');
  assert.equal(r3.errors.b, 'modbus/crc');
  assert.match(r3.errors.c, /^skipped/);
  assert.equal(line.sent.length - before, 3, 'a twice, b once (no retry after another tag failed), c not at all');

  const r4 = await read(drv, h, device);
  assert.deepEqual(r4.values, { a: 77, b: 78, c: 79 }, 'a damaged reply HAS arrived: nothing is owed, the next round reads');
  assert.equal(line.opens.length, 1, 'never reopened');
  await drv.close(h);
});

test('a reply cut short is modbus/crc; stray bytes ahead of a frame and a reply in pieces are fine', async () => {
  const unit = createUnit({ holding: { 0: 5, 1: 6 } });
  const { drv, line } = setup({ units: { 1: unit } });
  const device = dev([{ name: 'a', mbAddress: 0 }]);
  const h = await drv.open(device);

  unit.noise = [0x00, 0xff];
  unit.chunk = 2;
  assert.deepEqual((await read(drv, h, device)).values, { a: 5 });

  // Half a frame, then silence.
  unit.chunk = 0;
  const port = line.holder;
  const emit = port.emit.bind(port);
  port.emit = (ev, buf) => (ev === 'data' ? emit('data', buf.subarray(0, 4)) : emit(ev, buf));
  const r = await read(drv, h, device);
  assert.equal(r.reachable, false);
  assert.equal(r.reason, 'modbus/crc', 'bytes arrived, no whole reply');
  port.emit = emit;
  // Half a reply is not a reply: the rest may still come, so the unit is left alone for a while.
  assert.deepEqual((await read(drv, h, device)).errors, { a: 'modbus/timeout' });
  await sleep(QUARANTINE);
  assert.deepEqual((await read(drv, h, device)).values, { a: 5 });
  await drv.close(h);
});

test('two units on one line, one dead: the live one keeps reporting, round after round', async () => {
  const live = createUnit({ holding: { 0: 100, 1: 101, 2: 102, 3: 103 } });
  const dead = createUnit();
  dead.silent = Infinity;
  const { drv, line } = setup({ units: { 1: live, 2: dead }, timeoutMs: 300 });
  const good = dev([0, 1, 2, 3].map((a) => ({ name: `r${a}`, mbAddress: a })), { modbusId: 1 });
  const bad = dev([0, 1, 2, 3].map((a) => ({ name: `r${a}`, mbAddress: a })), { modbusId: 2 });
  const hg = await drv.open(good);
  const hb = await drv.open(bad);
  for (let round = 0; round < 3; round++) {
    const t0 = Date.now();
    // The scheduler reads every device at once.
    const [rb, rg] = await Promise.all([read(drv, hb, bad), read(drv, hg, good)]);
    assert.deepEqual(rg.values, { r0: 100, r1: 101, r2: 102, r3: 103 }, `round ${round}`);
    assert.equal(rg.reachable, true);
    assert.equal(rb.reachable, false);
    assert.equal(rb.reason, 'modbus/timeout');
    // The dead unit costs the line two timeouts in the first round and nothing while it is left alone.
    assert.ok(Date.now() - t0 < (round === 0 ? 2 * 300 : 0) + 280, `round ${round} took ${Date.now() - t0} ms`);
  }
  assert.equal(line.sent.filter((s) => s.bytes[0] === 2).length, 2, 'dead unit: 2 attempts, then left alone for 5 timeouts');
  assert.equal(line.collisions, 0);
  assert.equal(line.opens.length, 1);
  await drv.close(hg);
  await drv.close(hb);
});

test('one transaction in flight: concurrent reads of many devices never overlap on the line', async () => {
  const units = Object.fromEntries([1, 2, 3, 4, 5].map((id) => [id, createUnit({ holding: { 0: id, 1: id * 10, 2: id * 100 }, delayMs: 8 })]));
  const { sim, line, def, log } = setup({ units });
  const drv = def.create(makeCtx({ log, options: { ports: { main: { path: PATH, timeoutMs: 200 }, same: { path: PATH } } } }));
  // Two names for one path share the bus, too.
  const devices = [1, 2, 3, 4, 5].map((id) => dev([0, 1, 2].map((a) => ({ name: `r${a}`, mbAddress: a })), { modbusId: id, serialPort: id % 2 ? 'main' : 'same' }));
  const handles = await Promise.all(devices.map((d) => drv.open(d)));
  const results = await Promise.all(devices.map((d, i) => read(drv, handles[i], d)));
  results.forEach((r, i) => assert.deepEqual(r.values, { r0: i + 1, r1: (i + 1) * 10, r2: (i + 1) * 100 }));
  assert.equal(line.sent.length, 15);
  assert.equal(line.collisions, 0, 'no request was sent while another waited for its reply');
  assert.equal(line.opens.length, 1, 'one open port for both names');
  // Devices take turns tag by tag: nobody waits for another device's whole round.
  assert.deepEqual(line.sent.slice(0, 5).map((s) => s.bytes[0]), [1, 2, 3, 4, 5]);
  await Promise.all(handles.map((h) => drv.close(h)));
  assert.equal(sim.ports.get(PATH).holder, null);
});

test('devices asking for different bus settings: the port is reopened between them, warned about once', async () => {
  const slow = createUnit({ holding: { 0: 96 }, settings: { baudRate: 9600, parity: 'none' } });
  const fast = createUnit({ holding: { 0: 192 }, settings: { baudRate: 19200, parity: 'even' } });
  const { drv, line, log } = setup({ units: { 1: slow, 2: fast } });
  const a = dev([{ name: 'v', mbAddress: 0 }], { modbusId: 1, baudRate: 9600 });
  const b = dev([{ name: 'v', mbAddress: 0 }], { modbusId: 2, baudRate: 19200, parity: 1 });
  const ha = await drv.open(a);
  const hb = await drv.open(b);
  for (let i = 0; i < 2; i++) {
    assert.deepEqual((await read(drv, ha, a)).values, { v: 96 });
    assert.deepEqual((await read(drv, hb, b)).values, { v: 192 });
  }
  assert.deepEqual(line.opens.map((o) => `${o.baudRate}${o.parity[0]}`), ['9600n', '19200e', '9600n', '19200e']);
  assert.deepEqual(line.sent.map((s) => s.settings.baudRate), [9600, 19200, 9600, 19200], 'each request went out at its own device\'s settings');
  assert.equal(log.lines.filter((l) => /different bus settings \(9600 8N1 and 19200 8E1\)/.test(l.msg)).length, 1);

  // The wrong settings for a unit: it hears noise and says nothing.
  const wrong = dev([{ name: 'v', mbAddress: 0 }], { modbusId: 1, baudRate: 19200 });
  const hw = await drv.open(wrong);
  assert.equal((await read(drv, hw, wrong)).reason, 'modbus/timeout');
  for (const h of [ha, hb, hw]) await drv.close(h);
});

test('unplug: serial/port_missing, the open is retried every round, and replug reads again', async () => {
  const { drv, sim, line, log } = setup();
  const device = dev([{ name: 'a', mbAddress: 0 }, { name: 'b', mbAddress: 5, registerType: 'input' }]);
  const h = await drv.open(device);
  assert.deepEqual((await read(drv, h, device)).values, { a: 65534, b: 1234 });

  sim.unplug(PATH);
  const sentBefore = line.sent.length;
  for (let i = 0; i < 3; i++) {
    const r = await read(drv, h, device);
    assert.deepEqual(r.values, {});
    assert.equal(r.reachable, false);
    assert.equal(r.reason, 'serial/port_missing');
    assert.deepEqual(r.errors, { a: 'serial/port_missing', b: 'serial/port_missing' }, 'one open attempt per round, not one per tag');
  }
  assert.equal(line.sent.length, sentBefore);
  assert.equal(log.lines.filter((l) => l.level === 'warn' && /cannot open port "main"/.test(l.msg)).length, 1, 'logged once, not every round');
  assert.match(log.text(), /is the adapter plugged in\?/);

  sim.replug(PATH);
  assert.deepEqual((await read(drv, h, device)).values, { a: 65534, b: 1234 });
  assert.equal(line.opens.length, 2);
  assert.match(log.text(), /info modbus-rtu: port "main" is open again/);
  await drv.close(h);
});

test('unplugged in the middle of a request: that read fails at once with serial/port_missing', async () => {
  const unit = createUnit({ holding: { 0: 1 }, delayMs: 5000 });
  const { drv, sim } = setup({ units: { 1: unit }, timeoutMs: 5000 });
  const device = dev([{ name: 'a', mbAddress: 0 }]);
  const h = await drv.open(device);
  const p = read(drv, h, device);
  await waitFor(() => sim.ports.get(PATH).sent.length === 1);
  const t0 = Date.now();
  sim.unplug(PATH);
  const r = await p;
  assert.equal(r.reason, 'serial/port_missing');
  assert.ok(Date.now() - t0 < 1000);
  await drv.close(h);
});

test('open refusals: permission denied, busy, a write that fails', async () => {
  const { drv, line, log } = setup();
  const device = dev([{ name: 'a', mbAddress: 0 }]);
  const h = await drv.open(device);
  line.openError = `Error: Permission denied, cannot open ${PATH}`;
  assert.equal((await read(drv, h, device)).reason, 'serial/permission_denied');
  assert.match(log.text(), /add it to the port's group \(usually dialout\)/);
  line.openError = 'Error Resource temporarily unavailable Cannot lock port';
  assert.equal((await read(drv, h, device)).reason, 'serial/busy');
  // A refusal nobody has a name for: serial/error, with the system's words in the log.
  line.openError = 'Error: Input/output error, cannot open /dev/ttySIM0';
  assert.equal((await read(drv, h, device)).reason, 'serial/error');
  assert.match(log.text(), /warn modbus-rtu: cannot open port "main": Error: Input\/output error, cannot open port "main" \(serial\/error\)/);
  line.openError = null;
  assert.deepEqual((await read(drv, h, device)).values, { a: 65534 });
  // The adapter fails under us: the port is dropped and opened again next round.
  line.writeError = 'Error: Device not configured, cannot write';
  assert.equal((await read(drv, h, device)).reason, 'serial/port_missing');
  line.writeError = null;
  assert.deepEqual((await read(drv, h, device)).values, { a: 65534 });
  assert.equal(line.opens.length, 2);
  assert.doesNotMatch(log.text(), /ttySIM0/, 'the system names the path in its refusal; the log says the port name');
  await drv.close(h);
});

test('writes: FC05 for a coil, FC06 for a holding register, checked against the echo', async () => {
  const unit = meter();
  const { drv, line, log } = setup({ units: { 1: unit } });
  const device = dev([{ name: 'a', mbAddress: 0 }]);
  const h = await drv.open(device);
  assert.deepEqual(await drv.write(h, { kind: 'modbus', registerType: 'coil', address: 9, value: 1 }), { ok: true, value: 1 });
  assert.deepEqual([...line.sent.at(-1).bytes], [...sealFrame([1, 5, 0, 9, 0xff, 0x00])]);
  assert.deepEqual(await drv.write(h, { kind: 'modbus', registerType: 'coil', address: 9, value: 0 }), { ok: true, value: 0 });
  assert.deepEqual([...line.sent.at(-1).bytes], [...sealFrame([1, 5, 0, 9, 0x00, 0x00])]);
  assert.deepEqual(await drv.write(h, { kind: 'modbus', registerType: 'holding', address: 300, value: -2 }), { ok: true, value: -2 });
  assert.deepEqual([...line.sent.at(-1).bytes], [...sealFrame([1, 6, 0x01, 0x2c, 0xff, 0xfe])]);
  assert.deepEqual(unit.writes, [{ fc: 5, addr: 9, value: true }, { fc: 5, addr: 9, value: false }, { fc: 6, addr: 300, value: 0xfffe }]);
  assert.deepEqual(await drv.write(h, { kind: 'modbus', registerType: 'coil', address: 9, value: true }), { ok: true, value: 1 });
  assert.deepEqual(await drv.write(h, { kind: 'modbus', registerType: 'coil', address: 9, value: false }), { ok: true, value: 0 });
  assert.match(log.text(), /info modbus-rtu: wrote hr300=-2 to unit 1 on port "main" \(device /);

  // Refused before anything is sent.
  const sent = line.sent.length;
  for (const op of [
    { kind: 'modbus', registerType: 'input', address: 0, value: 1 },
    { kind: 'modbus', registerType: 'discrete', address: 0, value: 1 },
    { kind: 'modbus', registerType: 'holding', address: 0, value: 70000 },
    { kind: 'modbus', registerType: 'holding', address: 0, value: 1.5 },
    { kind: 'modbus', registerType: 'holding', address: 65536, value: 1 },
    { kind: 'modbus', registerType: 'coil', address: 0, value: 'on' },
    { kind: 'modbus', registerType: 'coil', address: 0, value: 0.0001 }, // "not zero" is not "on"
    { kind: 'modbus', registerType: 'coil', address: 0, value: 2 },
    { kind: 'modbus', registerType: 'coil', address: 0, value: -1 },
    { kind: 'modbus', registerType: 'coil', address: 0, value: '1' },
    { kind: 'modbus', registerType: 'coil', address: 0, value: null },
    { kind: 'modbus', registerType: 'holding', address: 0, value: '5' },
    { kind: 'modbus', registerType: 'holding', address: 0, value: [5] },
    { kind: 'modbus', registerType: 'constructor', address: 0, value: 1 },
    { kind: 'modbus', registerType: '__proto__', address: 0, value: 1 },
    { kind: 'modbus', address: 0, value: 1 },
    { kind: 'actuator', value: 1 },
  ]) assert.equal((await drv.write(h, op)).ok, false, JSON.stringify(op));
  assert.equal(line.sent.length, sent);
  await drv.close(h);
});

test('writes: an exception reply, a silent unit (sent once, never repeated), a wrong echo', async () => {
  const unit = meter({ exceptions: { '6:500': 3 } });
  const { drv, line } = setup({ units: { 1: unit } });
  const device = dev([{ name: 'a', mbAddress: 0 }]);
  const h = await drv.open(device);

  const ex = await drv.write(h, { kind: 'modbus', registerType: 'holding', address: 500, value: 1 });
  assert.deepEqual(ex, { ok: false, error: 'modbus exception 3 (illegal data value) at hr500' });

  unit.silent = Infinity;
  const before = line.sent.length;
  const silent = await drv.write(h, { kind: 'modbus', registerType: 'coil', address: 1, value: 1 });
  assert.equal(silent.ok, false);
  // Sent and not acknowledged: nobody can say whether the unit acted on it.
  assert.equal(silent.error, 'no reply from unit 1 on port "main" after writing co1 (modbus/timeout): the write may or may not have been carried out');
  assert.equal(line.sent.length - before, 1, 'a write is never retried');
  // Its acknowledgement may still come: the next write to that unit is held back, and says so.
  const next = await drv.write(h, { kind: 'modbus', registerType: 'coil', address: 2, value: 1 });
  assert.equal(next.error, 'unit 1 on port "main" has not answered earlier requests; co2=1 was not sent (modbus/timeout)');
  assert.equal(line.sent.length - before, 1);

  unit.silent = 0;
  await sleep(QUARANTINE);
  unit.answer = (fc, addr) => ({ body: [fc, addr >> 8, addr & 0xff, 0x12, 0x34] }); // acknowledges another value
  const wrong = await drv.write(h, { kind: 'modbus', registerType: 'holding', address: 2, value: 7 });
  assert.equal(wrong.ok, false);
  assert.match(wrong.error, /acknowledged something else than hr2=7/);
  await drv.close(h);
});

test('a write goes ahead of queued reads', async () => {
  const unit = createUnit({ holding: Object.fromEntries([...Array(8).keys()].map((a) => [a, a])), delayMs: 10 });
  const { drv, line } = setup({ units: { 1: unit }, timeoutMs: 300 });
  const devices = [0, 1, 2].map(() => dev([...Array(4).keys()].map((a) => ({ name: `r${a}`, mbAddress: a }))));
  const handles = await Promise.all(devices.map((d) => drv.open(d)));
  const reads = devices.map((d, i) => read(drv, handles[i], d));
  await waitFor(() => line.sent.length >= 1);
  const w = await drv.write(handles[0], { kind: 'modbus', registerType: 'holding', address: 7, value: 9 });
  assert.equal(w.ok, true);
  const at = line.sent.findIndex((s) => s.bytes[1] === 6);
  assert.ok(at >= 1 && at <= 2, `the write was request ${at + 1} of ${line.sent.length}, behind only what was already on the line`);
  for (const r of await Promise.all(reads)) assert.equal(r.reachable, true);
  assert.equal(line.collisions, 0);
  await Promise.all(handles.map((h) => drv.close(h)));
});

test('a unit that was off and is back: read again once its quarantine is over, no "slow unit" warning', async () => {
  const unit = createUnit({ holding: { 0: 5 } });
  unit.silent = Infinity;
  const { drv, log } = setup({ units: { 1: unit }, timeoutMs: 100 });
  const device = dev([{ name: 'a', mbAddress: 0 }]);
  const h = await drv.open(device);
  assert.equal((await read(drv, h, device)).reason, 'modbus/timeout');
  await sleep(QUARANTINE);
  unit.silent = 0;
  assert.deepEqual((await read(drv, h, device)).values, { a: 5 });
  assert.deepEqual((await read(drv, h, device)).values, { a: 5 });
  assert.doesNotMatch(log.text(), /answered after the reply timeout/);
  await drv.close(h);
});

test('abort: queued requests are dropped without touching the line; close settles everything', async () => {
  const unit = createUnit({ holding: { 0: 1, 1: 2, 2: 3 }, delayMs: 40 });
  const { drv, line } = setup({ units: { 1: unit }, timeoutMs: 500 });
  const device = dev([0, 1, 2].map((a) => ({ name: `r${a}`, mbAddress: a })));
  const h = await drv.open(device);
  const ac = new AbortController();
  const p = drv.read(h, device.tags, { reason: 'interval', signal: ac.signal });
  await waitFor(() => line.sent.length === 1);
  ac.abort();
  const r = await p;
  assert.equal(line.sent.length, 1, 'nothing more was sent after the abort');
  assert.deepEqual(r.values, { r0: 1 }, 'what was on the line finished');
  assert.equal(r.errors.r1, 'read cancelled');

  const p2 = read(drv, h, device);
  await waitFor(() => line.sent.length === 2);
  await drv.close(h);
  const r2 = await p2;
  assert.equal(r2.reachable, false);
  assert.equal(line.holder, null);
  assert.deepEqual(await read(drv, h, device), { values: {}, reachable: false, reason: 'device closed' });
  await drv.close(h); // idempotent
});

test('no tags: reachable when the port opens, the reason when it does not', async () => {
  const { drv, sim } = setup();
  const device = dev([]);
  const h = await drv.open(device);
  assert.deepEqual(await drv.read(h, [], { reason: 'interval' }), { values: {}, reachable: true });
  sim.unplug(PATH);
  assert.deepEqual(await drv.read(h, [], { reason: 'interval' }), { values: {}, reachable: false, reason: 'serial/port_missing' });
  await drv.close(h);
});

test('the reply timeout runs on the injected clock, and allows for the time the bytes take', async () => {
  const clock = createFakeClock();
  const sim = createRtuSim();
  const dead = createUnit();
  dead.silent = Infinity;
  const line = sim.addPort(PATH, { 1: dead });
  const bus = createRtuBus({ path: PATH, name: 'main', timeoutMs: 1000, clock, load: sim.load, platform: 'linux' });
  const settings = { baudRate: 300, dataBits: 8, stopBits: 1, parity: 'none' };
  let outcome = null;
  bus.request({ settings, request: readRequest(1, 3, 0, 1) }).then(() => { outcome = 'reply'; }, (err) => { outcome = err.code; });
  const settle = async () => { for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r)); };
  await settle();
  clock.advance(129); // the frame gap at 300 baud, then the request goes out
  await settle();
  assert.equal(line.sent.length, 1);
  // 8 + 7 bytes at 300 baud are on the wire for 550 ms: the timeout is 1000 ms of SILENCE after that.
  clock.advance(1500);
  await settle();
  assert.equal(outcome, null, 'not yet');
  clock.advance(100);
  await settle();
  assert.equal(outcome, 'timeout');
  assert.equal(bus.stats().maxInFlight, 1);
  await bus.close();
});

test('serialport\'s own stream class over the mock binding: open, flush, request, reply, close', async () => {
  const require = createRequire(import.meta.url);
  let SerialPortMock;
  let MockBinding;
  try {
    ({ SerialPortMock } = require('serialport'));
    ({ MockBinding } = require('@serialport/binding-mock'));
  } catch {
    return; // the optional serial library is not installed here: covered by the simulated line
  }
  const path = '/dev/ttyMOCK0';
  MockBinding.reset();
  MockBinding.createPort(path, { echo: false, record: true });
  // The stream is serialport's; only the far end is ours: answer each request through the binding.
  class Port extends SerialPortMock {
    write(data, cb) {
      const req = Buffer.from(data);
      const ok = super.write(data, cb);
      const body = req[1] === 3 ? [1, 3, 2, 0x12, 0x34] : [...req.subarray(0, 6)];
      setTimeout(() => this.port?.emitData(sealFrame(body)), 5);
      return ok;
    }
  }
  const log = createCaptureLog();
  const drv = createModbusRtuDriver({ load: () => ({ SerialPort: Port }), platform: 'linux' }).create(makeCtx({ log, options: { ports: { main: { path, timeoutMs: 500 } } } }));
  const device = dev([{ name: 'v', mbAddress: 0 }], { baudRate: 9600, parity: 1, stopBits: 2 });
  const h = await drv.open(device);
  assert.deepEqual(await read(drv, h, device), { values: { v: 0x1234 }, reachable: true });
  assert.deepEqual(await drv.write(h, { kind: 'modbus', registerType: 'holding', address: 1, value: 5 }), { ok: true, value: 5 });
  await drv.close(h);

  // A path the system does not have.
  const gone = createModbusRtuDriver({ load: () => ({ SerialPort: Port }), platform: 'linux' }).create(makeCtx({ log, options: { ports: { main: { path: '/dev/ttyMOCK9', timeoutMs: 200 } } } }));
  const h2 = await gone.open(device);
  assert.equal((await read(gone, h2, device)).reason, 'serial/port_missing');
  await gone.close(h2);
  MockBinding.reset();
});

test('the driver contract harness: with a port, with none, with the port gone', async () => {
  const sim = createRtuSim();
  sim.addPort(PATH, { 1: meter() });
  const def = createModbusRtuDriver({ load: sim.load, platform: 'linux' });
  const tags = [{ name: 'v', mbAddress: 0 }, { name: 'f', mbAddress: 30, mbFormat: 'f32' }, { name: 'c', mbAddress: 3, registerType: 'coil' }];
  await assertDriver(def, { device: { conn: { modbusId: 1, baudRate: 9600 }, tags }, options: { ports: { main: { path: PATH, timeoutMs: 100 } } }, write: { kind: 'modbus', registerType: 'holding', address: 60, value: 7 } });
  await assertDriver(def, { device: { conn: { modbusId: 1 }, tags }, options: {} });
  await assertDriver(def, { device: { conn: { modbusId: 9 }, tags }, options: { ports: { main: { path: PATH, timeoutMs: 100 } } } });
  await assertDriver(def, { device: { conn: { modbusId: 1 }, tags }, options: { ports: { main: { path: '/dev/ttyGONE', timeoutMs: 100 } } } });
  await assertDriver(modbusRtuDriver, { device: { conn: { modbusId: 1 }, tags }, options: {} });
});
