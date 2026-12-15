import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { EXIT } from '../../src/cli/args.js';
import { main } from '../../src/cli/main.js';
import { createSerialCommand } from '../../src/cli/serial.js';
import { makeIo, sampleConfig, tmpHome } from '../_support/cli/helpers.js';
import { createRtuSim, createUnit } from '../_support/drivers/rtu-sim.js';

const posix = process.platform !== 'win32';
const BY_ID = '/dev/serial/by-id/usb-FTDI_FT232R_USB_UART_A50285BI-if00-port0';
const FTDI = { path: BY_ID, device: '/dev/ttyUSB0', manufacturer: 'FTDI', vendorId: '0403', productId: '6001', serialNumber: 'A50285BI', canOpen: true };
const CH340 = { path: '/dev/ttyUSB1', vendorId: '1A86', productId: '7523', canOpen: false };

function setup(t, { config = sampleConfig(), ports = [FTDI], platform = 'linux', env, over = {} } = {}) {
  const home = tmpHome(t);
  const file = join(home, 'config.json');
  if (config) writeFileSync(file, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  const sim = createRtuSim();
  const cmd = createSerialCommand({
    platform,
    load: sim.load,
    findPorts: async () => ({ ports, source: 'library' }),
    exists: (p) => p !== '/dev/ttyGONE',
    missingGroup: (p) => (p === '/dev/ttyUSB1' ? { group: 'dialout', gid: 20 } : null),
    ...over,
  });
  const run = async (...argv) => {
    const io = makeIo({ home, env });
    io.prog = 'sgw';
    const code = await cmd(argv, io);
    return { code, out: io.out(), err: io.err(), io };
  };
  const saved = () => JSON.parse(readFileSync(file, 'utf8'));
  return { home, file, sim, run, saved };
}

test('help, no subcommand, an unknown one; `serial` is a top-level command', async (t) => {
  const { run, home } = setup(t);
  let r = await run('--help');
  assert.equal(r.code, EXIT.OK);
  assert.match(r.out, /Usage: synacl-gateway serial <list \| add \| remove \| probe>/);
  r = await run();
  assert.equal(r.code, EXIT.USAGE);
  assert.match(r.err, /say what to do: serial list/);
  r = await run('scan');
  assert.equal(r.code, EXIT.USAGE);
  r = await run('probe', '--frobnicate');
  assert.equal(r.code, EXIT.USAGE);
  assert.match(r.err, /unknown option --frobnicate/);

  const io = makeIo({ home });
  assert.equal(await main(['help', 'serial'], io), EXIT.OK);
  assert.match(io.out(), /serial probe \[--port <name\|path>\]/);
  const top = makeIo({ home });
  await main(['help'], top);
  assert.match(top.out(), /serial\s+set up and test the serial ports for RS-485/);
});

test('list: the stable path, USB ids, access, and what is already set up', async (t) => {
  const { run } = setup(t, { config: sampleConfig({ serial: { ports: { main: { path: BY_ID }, old: { path: '/dev/ttyUSB9' } } } }), ports: [FTDI, CH340] });
  const r = await run('list');
  assert.equal(r.code, EXIT.OK);
  assert.match(r.out, /PATH\s+USB ID\s+ADAPTER\s+ACCESS\s+SET UP AS/);
  assert.match(r.out, new RegExp(`${BY_ID}\\s+0403:6001\\s+FTDI A50285BI\\s+yes\\s+main`));
  assert.match(r.out, /\/dev\/ttyUSB1\s+1a86:7523\s+—\s+NO\s+—/);
  assert.match(r.out, /is \/dev\/ttyUSB0 today; this path stays the same/);
  assert.match(r.out, /\/dev\/ttyUSB1: this user is not in the "dialout" group: sudo usermod -aG dialout \$USER/);
  assert.match(r.out, /To use one: sgw serial add \/dev\/ttyUSB1/);
  assert.match(r.out, /Set up as "old" but not found now: \/dev\/ttyUSB9/);

  const j = await run('list', '--json');
  const doc = JSON.parse(j.out);
  assert.equal(doc.ports[0].name, 'main');
  assert.equal(doc.ports[1].canOpen, false);
  assert.deepEqual(doc.configured.map((p) => p.name), ['main', 'old']);
});

test('list: nothing plugged in; works before the gateway is set up; says when it had to look in /dev itself', async (t) => {
  let s = setup(t, { config: null, ports: [] });
  let r = await s.run('list');
  assert.equal(r.code, EXIT.OK);
  assert.match(r.out, /No serial adapters found\./);
  s = setup(t, { config: null, over: { findPorts: async () => ({ ports: [CH340], source: 'scan', note: 'spawn udevadm ENOENT' }) } });
  r = await s.run('list');
  assert.match(r.out, /Found by looking in \/dev/);
  s = setup(t, { platform: 'win32', ports: [{ path: 'COM3', manufacturer: 'FTDI', vendorId: '0403', productId: '6001', canOpen: null }] });
  r = await s.run('list');
  assert.match(r.out, /COM3\s+0403:6001\s+FTDI\s+not checked/);
});

test('add: writes the port into config.json, keeps every other section, the mode and nothing else in the directory', { skip: !posix && 'POSIX modes' }, async (t) => {
  const before = sampleConfig({ exec: { commands: { up: { argv: ['/bin/true'] } } }, docker: { socketPath: '/var/run/docker.sock' }, custom: { keep: [1, 2] } });
  const { run, saved, file, home } = setup(t, { config: before });
  chmodSync(file, 0o600);
  const r = await run('add', '/dev/ttyUSB0');
  assert.equal(r.code, EXIT.OK, r.err);
  const after = saved();
  assert.deepEqual(after.serial, { ports: { main: { path: BY_ID } } }, 'the stable alias is what gets saved');
  assert.deepEqual({ ...after, serial: undefined }, { ...before, serial: undefined }, 'everything else is untouched');
  assert.deepEqual(Object.keys(after), [...Object.keys(before), 'serial']);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(readdirSync(home), ['config.json'], 'no temp file left behind');
  assert.match(r.out, new RegExp(`Saved serial port "main" → ${BY_ID}`));
  assert.match(r.out, /\/dev\/ttyUSB0 today: the saved path stays the same/);
  assert.match(r.out, /Restart the gateway to use it/);
  assert.match(r.out, /Test a device first: sgw serial probe --id 1/);
  assert.ok(!r.out.includes(before.password) && !r.err.includes(before.password));

  // Again: nothing to do. Another name for the same adapter, or the same name for another: refused.
  assert.match((await run('add', BY_ID)).out, /already set to .* Nothing changed/);
  let x = await run('add', BY_ID, '--name', 'second');
  assert.equal(x.code, EXIT.RUNTIME);
  assert.match(x.err, /is already set up as "main"/);
  x = await run('add', '/dev/ttyUSB1');
  assert.equal(x.code, EXIT.RUNTIME);
  assert.match(x.err, /serial port "main" is already set to/);

  // A second port, with a warning about the group.
  x = await run('add', '/dev/ttyUSB1', '--name', 'aux-2');
  assert.equal(x.code, EXIT.OK);
  assert.deepEqual(saved().serial.ports, { main: { path: BY_ID }, 'aux-2': { path: '/dev/ttyUSB1' } });
  assert.match(x.out, /now has 2 serial ports \(main, aux-2\): each RS-485 device in the app says which one/);
  assert.match(x.err, /warning: this user is not in the "dialout" group.*serial\/permission_denied/);
  x = await run('add', '/dev/ttyGONE', '--name', 'later', '--json');
  assert.equal(x.code, EXIT.OK);
  assert.deepEqual(JSON.parse(x.out).ports, ['main', 'aux-2', 'later']);
  assert.match(x.err, /warning: \/dev\/ttyGONE is not there right now/);
});

test('add: bad arguments change nothing; no config.json is an error unless the identity is in the environment', async (t) => {
  const { run, saved, file } = setup(t);
  const before = readFileSync(file, 'utf8');
  for (const argv of [['add'], ['add', 'ttyUSB0'], ['add', '/dev/ttyUSB0', '/dev/ttyUSB1'], ['add', '/dev/ttyUSB0', '--name', 'Main'], ['add', '/dev/ttyUSB0', '--name', 'a b'], ['add', '/dev/ttyUSB0', '--name', 'x'.repeat(33)]]) {
    assert.equal((await run(...argv)).code, EXIT.USAGE, argv.join(' '));
  }
  assert.equal(readFileSync(file, 'utf8'), before);
  assert.equal(saved().serial, undefined);

  const none = setup(t, { config: null });
  let r = await none.run('add', '/dev/ttyUSB1');
  assert.equal(r.code, EXIT.RUNTIME);
  assert.match(r.err, /no configuration at .*config\.json\n\s+Set the gateway up first: sgw login/);
  assert.equal(existsSync(none.file), false);

  const container = setup(t, { config: null, env: { SYNACL_BROKER: 'mqtts://mqtt.synacl.com:8883' } });
  r = await container.run('add', '/dev/ttyUSB1');
  assert.equal(r.code, EXIT.OK, r.err);
  assert.deepEqual(container.saved(), { schema: 1, serial: { ports: { main: { path: '/dev/ttyUSB1' } } } });

  const win = setup(t, { platform: 'win32' });
  assert.equal((await win.run('add', '/dev/ttyUSB0')).code, EXIT.USAGE);
  assert.equal((await win.run('add', 'com7')).code, EXIT.OK);
  assert.deepEqual(win.saved().serial.ports, { main: { path: 'COM7' } });
});

test('remove: takes the port out and nothing else; an unknown name is an error', async (t) => {
  const { run, saved } = setup(t, { config: sampleConfig({ serial: { ports: { main: { path: BY_ID, timeoutMs: 500 }, aux: { path: '/dev/ttyUSB1' } } }, docker: {} }) });
  let r = await run('remove', 'nope');
  assert.equal(r.code, EXIT.RUNTIME);
  assert.match(r.err, /no serial port "nope" is set up\n\s+Set up: main, aux/);
  r = await run('remove', '../../etc/passwd');
  assert.doesNotMatch(r.err, /passwd/);
  assert.equal((await run('remove')).code, EXIT.USAGE);
  r = await run('remove', 'aux');
  assert.equal(r.code, EXIT.OK);
  assert.deepEqual(saved().serial, { ports: { main: { path: BY_ID, timeoutMs: 500 } } });
  assert.deepEqual(saved().docker, {});
  assert.match(r.out, /Removed serial port "aux"/);
  assert.equal((await run('remove', 'main', '--json')).code, EXIT.OK);
  assert.deepEqual(saved().serial, { ports: {} });
});

test('add and remove: a name that is also a property of every object is just a name', async (t) => {
  const { run, saved } = setup(t);
  for (const name of ['constructor', 'tostring', '__proto__', 'hasownproperty']) {
    let r = await run('add', '/dev/ttyUSB1', '--name', name);
    assert.equal(r.code, EXIT.OK, `${name}: ${r.err}`);
    assert.doesNotMatch(r.out + r.err, /already set|undefined/);
    assert.deepEqual(Object.keys(saved().serial.ports), [name]);
    assert.deepEqual(saved().serial.ports[name], { path: '/dev/ttyUSB1' });
    r = await run('add', '/dev/ttyUSB1', '--name', name);
    assert.match(r.out, /is already set to \/dev\/ttyUSB1\. Nothing changed/);
    assert.equal((await run('remove', name)).code, EXIT.OK);
    assert.deepEqual(saved().serial.ports, {});
  }
  assert.equal((await run('remove', 'constructor')).code, EXIT.RUNTIME, 'not set up: not found, whatever objects inherit');
});

const meter = () => createUnit({ holding: { 0: 0x4366, 1: 0x8000, 2: 0xfffe }, input: { 0: 7 }, coils: { 0: true, 1: false, 2: true }, exceptions: { '3:99': 2 } });

test('probe: the line the web tester copies out reads the device and prints raw and decoded values', async (t) => {
  const { run, sim } = setup(t, { config: sampleConfig({ serial: { ports: { main: { path: '/dev/ttySIM0', timeoutMs: 150 } } } }) });
  const line = sim.addPort('/dev/ttySIM0', { 1: meter(), 17: meter() });
  const r = await run('probe', '--id', '1', '--baud', '9600', '--parity', 'N', '--data-bits', '8', '--stop-bits', '1', '--fc', '3', '--addr', '0', '--count', '2');
  assert.equal(r.code, EXIT.OK, r.err);
  assert.match(r.out, /Port "main" \(\/dev\/ttySIM0\) at 9600 8N1, unit 1: read 2 holding registers from address 0 \(FC03\)/);
  assert.match(r.out, /Request {2}01 03 00 00 00 02 C4 0B/);
  assert.match(r.out, /Reply {4}01 03 04 43 66 80 00 [0-9A-F]{2} [0-9A-F]{2} {3}\(\d+ ms\)/);
  assert.match(r.out, /hr0\s+0x4366\s+17254\s+17254/);
  assert.match(r.out, /hr1\s+0x8000\s+32768\s+-32768/);
  assert.match(r.out, /big\s+1130790912\s+1130790912\s+230\.5/);
  assert.match(r.out, /raw values/);
  assert.deepEqual(line.opens, [{ baudRate: 9600, dataBits: 8, stopBits: 1, parity: 'none' }]);
  assert.equal(line.holder, null, 'the port is released');
  assert.equal(line.sent.length, 1, 'one read, no retry');

  const j = await run('probe', '--id', '17', '--baud', '19200', '--parity', 'e', '--stop-bits', '2', '--fc', '1', '--addr', '0', '--count', '3', '--json');
  assert.equal(j.code, EXIT.OK);
  const doc = JSON.parse(j.out);
  assert.deepEqual(doc.bits, [1, 0, 1]);
  assert.equal(doc.settings, '19200 8E2');
  assert.equal(doc.ok, true);
  assert.deepEqual(line.opens.at(-1), { baudRate: 19200, dataBits: 8, stopBits: 2, parity: 'even' });
  const defaults = await run('probe', '--fc', '4');
  assert.match(defaults.out, /unit 1: read 1 input register from address 0 \(FC04\)/);
  assert.match(defaults.out, /ir0\s+0x0007\s+7\s+7/);
});

test('probe: exit 1 on no reply, a damaged reply, an exception, or a port that will not open', async (t) => {
  const { run, sim } = setup(t, { config: sampleConfig({ serial: { ports: { main: { path: '/dev/ttySIM0', timeoutMs: 100 } } } }) });
  const unit = meter();
  const line = sim.addPort('/dev/ttySIM0', { 1: unit });
  let r = await run('probe', '--id', '9');
  assert.equal(r.code, EXIT.RUNTIME);
  assert.match(r.err, /error: no reply from unit 9 within 100 ms \(modbus\/timeout\)\n\s+Check the wiring \(A and B swapped/);
  r = await run('probe', '--addr', '99');
  assert.equal(r.code, EXIT.RUNTIME);
  assert.match(r.err, /the device answered with exception 2 \(illegal data address\)\n\s+It is there and listening/);
  unit.corrupt = 1;
  r = await run('probe', '--json');
  assert.equal(r.code, EXIT.RUNTIME);
  assert.equal(JSON.parse(r.out).reason, 'modbus/crc');
  line.openError = 'Error Resource temporarily unavailable Cannot lock port';
  r = await run('probe');
  assert.equal(r.code, EXIT.RUNTIME);
  assert.match(r.err, /\(serial\/busy\)\n\s+another program has \/dev\/ttySIM0 open.*If the gateway is running, stop it for the test/);
  line.openError = null;
  // This output stays on the machine: here the path is said, and the system's words are untouched.
  line.openError = 'Error: Input/output error, cannot open /dev/ttySIM0';
  r = await run('probe');
  assert.match(r.err, /cannot open port "main" \(\/dev\/ttySIM0\): Error: Input\/output error, cannot open \/dev\/ttySIM0 \(serial\/error\)/);
  line.openError = null;
  r = await run('probe', '--timeout', '250', '--id', '9');
  assert.match(r.err, /within 250 ms/);
});

test('probe: which port. A name, a path, the only one set up, the only adapter plugged in', async (t) => {
  const two = setup(t, { config: sampleConfig({ serial: { ports: { main: { path: '/dev/ttySIM0' }, aux: { path: '/dev/ttySIM1' } } } }) });
  two.sim.addPort('/dev/ttySIM0', { 1: createUnit({ holding: { 0: 1 } }) });
  two.sim.addPort('/dev/ttySIM1', { 1: createUnit({ holding: { 0: 2 } }) });
  two.sim.addPort('/dev/ttySIM2', { 1: createUnit({ holding: { 0: 3 } }) });
  let r = await two.run('probe');
  assert.equal(r.code, EXIT.USAGE);
  assert.match(r.err, /has 2 serial ports: say which with --port \(main, aux\)/);
  assert.match((await two.run('probe', '--port', 'aux')).out, /hr0\s+0x0002/);
  assert.match((await two.run('probe', '--port', '/dev/ttySIM2')).out, /hr0\s+0x0003/);
  r = await two.run('probe', '--port', 'nope');
  assert.equal(r.code, EXIT.USAGE);
  assert.match(r.err, /--port is neither a serial port set up here \(main, aux\) nor a device path/);

  const one = setup(t, { config: null, ports: [{ path: '/dev/ttySIM0', canOpen: true }] });
  one.sim.addPort('/dev/ttySIM0', { 1: createUnit({ holding: { 0: 9 } }) });
  r = await one.run('probe');
  assert.equal(r.code, EXIT.OK, r.err);
  assert.match(r.out, /Port \/dev\/ttySIM0 at 9600 8N1/);
  assert.equal((await setup(t, { config: null, ports: [] }).run('probe')).code, EXIT.USAGE);
  r = await setup(t, { config: null, ports: [FTDI, CH340] }).run('probe');
  assert.equal(r.code, EXIT.USAGE);
  assert.match(r.err, /2 adapters are plugged in: say which with --port/);
});

test('probe: bad arguments exit 2 before the port is touched', async (t) => {
  const { run, sim } = setup(t, { config: sampleConfig({ serial: { ports: { main: { path: '/dev/ttySIM0' } } } }) });
  const line = sim.addPort('/dev/ttySIM0', { 1: meter() });
  for (const argv of [
    ['--id', '0'], ['--id', '248'], ['--id', 'x'], ['--fc', '5'], ['--fc', '16'], ['--fc', '0'], ['--addr', '65536'], ['--addr=-1'],
    ['--count', '0'], ['--count', '126'], ['--fc', '1', '--count', '2001'], ['--addr', '65535', '--count', '2'],
    ['--parity', 'X'], ['--parity', '1'], ['--stop-bits', '1.5'], ['--stop-bits', '3'], ['--data-bits', '9'], ['--baud', 'fast'], ['--baud', '0'],
    ['--timeout', '5'], ['extra'],
  ]) {
    const r = await run('probe', ...argv);
    assert.equal(r.code, EXIT.USAGE, argv.join(' '));
  }
  assert.equal(line.opens.length, 0);
  assert.equal((await run('probe', '--addr', '0x02', '--count', '1')).code, EXIT.OK, 'hex addresses are fine');
});
