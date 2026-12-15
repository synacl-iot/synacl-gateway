// The pure parts under the modbus-rtu driver: RTU framing, the `serial` config section, bus
// settings from a device's conn, what the system's refusals mean, and finding adapters.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { crc16, findReply, frameGapMs, readRequest, replyBits, replyLength, replyWords, writeRequest } from '../../src/drivers/modbus-rtu-frame.js';
import {
  busSettings, findSerialPorts, isSerialPath, loadSerialLibrary, missingTtyGroup, readSerialSection, scanLinuxPorts,
  serialErrorReason, settingsLabel, shown, SERIAL_REASONS,
} from '../../src/drivers/serial-port.js';
import { DriverError } from '../../src/drivers/api.js';

const libCrc16 = createRequire(import.meta.url)('modbus-serial/utils/crc16');
const hex = (b) => Buffer.from(b).toString('hex');

test('crc16 and the request frames match the Modbus specification and modbus-serial', () => {
  // The textbook frame: read 2 holding registers at 0 from unit 1.
  assert.equal(hex(readRequest(1, 3, 0, 2)), '010300000002c40b');
  assert.equal(hex(readRequest(17, 4, 8, 1)), '11040008000' + '1b298');
  assert.equal(hex(writeRequest(1, 5, 0x00ac, true)), '010500acff004c1b');
  assert.equal(hex(writeRequest(1, 5, 0x00ac, false)).slice(0, 12), '010500ac0000');
  assert.equal(hex(writeRequest(1, 6, 1, 3)), '010600010003980b');
  assert.equal(hex(writeRequest(1, 6, 1, 0x1ffff)).slice(8, 12), 'ffff', 'a register is 16 bits');
  let seed = 7;
  for (let i = 0; i < 200; i++) {
    const bytes = Buffer.from(Array.from({ length: 1 + (i % 40) }, () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed & 0xff; }));
    assert.equal(crc16(bytes), libCrc16(bytes));
  }
});

test('replyLength, replyWords, replyBits, frameGapMs', () => {
  assert.equal(replyLength(readRequest(1, 3, 0, 2)), 9);
  assert.equal(replyLength(readRequest(1, 4, 0, 1)), 7);
  assert.equal(replyLength(readRequest(1, 1, 0, 1)), 6);
  assert.equal(replyLength(readRequest(1, 2, 0, 9)), 7);
  assert.equal(replyLength(writeRequest(1, 6, 0, 1)), 8);
  assert.deepEqual(replyWords(Buffer.from('0103044366800000' + '00', 'hex')), [0x4366, 0x8000]);
  assert.deepEqual(replyBits(Buffer.from('010101050000', 'hex'), 3), [1, 0, 1]);
  assert.equal(frameGapMs(9600), 5);
  assert.equal(frameGapMs(19200), 3);
  assert.equal(frameGapMs(115200), 2);
  assert.equal(frameGapMs(1200), 33);
});

test('findReply: only a frame for THIS request counts', () => {
  const seal = (body) => { const b = Buffer.alloc(body.length + 2); Buffer.from(body).copy(b); b.writeUInt16LE(libCrc16(b.subarray(0, body.length)), body.length); return b; };
  const req = readRequest(5, 3, 10, 2);
  const good = seal([5, 3, 4, 0x12, 0x34, 0x56, 0x78]);
  assert.deepEqual(findReply(good, req), { kind: 'reply', frame: good, end: 9 });
  assert.deepEqual(findReply(good.subarray(0, 8), req), { kind: 'pending', damaged: false }, 'not all there yet');
  assert.deepEqual(findReply(Buffer.alloc(0), req), { kind: 'pending', damaged: false });
  // Stray bytes ahead of the frame, as a line turning around delivers them.
  const noisy = Buffer.concat([Buffer.from([0x00, 0x05, 0xff]), good]);
  assert.equal(findReply(noisy, req).kind, 'reply');
  assert.equal(findReply(noisy, req).end, 12);
  // A flipped bit.
  const bad = Buffer.from(good); bad[4] ^= 1;
  assert.deepEqual(findReply(bad, req), { kind: 'pending', damaged: true });
  // Another unit's reply, another function's, another length: not ours, and not "damaged" either.
  assert.deepEqual(findReply(seal([6, 3, 4, 1, 2, 3, 4]), req), { kind: 'pending', damaged: false });
  assert.deepEqual(findReply(seal([5, 4, 4, 1, 2, 3, 4]), req), { kind: 'pending', damaged: false });
  assert.deepEqual(findReply(seal([5, 3, 2, 1, 2]), req), { kind: 'pending', damaged: false }, 'one register when two were asked for');
  // The unit refuses.
  assert.deepEqual(findReply(seal([5, 0x83, 2]), req), { kind: 'exception', code: 2, end: 5 });
  assert.deepEqual(findReply(Buffer.from([5, 0x83, 2, 0, 0]), req), { kind: 'pending', damaged: false }, 'an exception with a bad CRC is not one');
  // A write is acknowledged by its echo.
  const w = writeRequest(5, 6, 1, 7);
  assert.equal(findReply(w, w).kind, 'reply');
  assert.equal(findReply(writeRequest(5, 6, 1, 7).subarray(0, 7), w).kind, 'pending');
});

test('readSerialSection: names, paths, timeouts, file order', () => {
  assert.deepEqual(readSerialSection(undefined), { ports: [], problems: [], notes: [] });
  assert.deepEqual(readSerialSection({ ports: {} }), { ports: [], problems: [], notes: [] });
  assert.equal(readSerialSection({ ports: [] }).problems.length, 1);
  const r = readSerialSection({
    ports: {
      main: { path: '/dev/serial/by-id/usb-FTDI_x-if00-port0' },
      'aux_2-b': { path: '/dev/ttyUSB1', timeoutMs: 2500 },
      UPPER: { path: '/dev/ttyUSB2' },
      'has space': { path: '/dev/ttyUSB2' },
      [`${'x'.repeat(33)}`]: { path: '/dev/ttyUSB2' },
      relative: { path: 'ttyUSB0' },
      nopath: {},
      notobject: '/dev/ttyUSB0',
      slow: { path: '/dev/ttyUSB3', timeoutMs: 20000 },
      fast: { path: '/dev/ttyUSB4', timeoutMs: '500' },
      twin: { path: '/dev/ttyUSB1' },
    },
  }, { platform: 'linux' });
  assert.deepEqual(r.ports, [
    { name: 'main', path: '/dev/serial/by-id/usb-FTDI_x-if00-port0', timeoutMs: 1000 },
    { name: 'aux_2-b', path: '/dev/ttyUSB1', timeoutMs: 2500 },
    { name: 'slow', path: '/dev/ttyUSB3', timeoutMs: 1000 },
    { name: 'fast', path: '/dev/ttyUSB4', timeoutMs: 1000 },
    { name: 'twin', path: '/dev/ttyUSB1', timeoutMs: 1000 },
  ]);
  assert.equal(r.problems.length, 6);
  assert.equal(r.notes.length, 3);
  assert.match(r.notes.join('\n'), /"aux_2-b" and "twin" name the same path/);
});

test('isSerialPath: absolute on POSIX, COMn on Windows', () => {
  assert.equal(isSerialPath('/dev/ttyUSB0', 'linux'), true);
  assert.equal(isSerialPath('/dev/cu.usbserial-A50285BI', 'darwin'), true);
  assert.equal(isSerialPath('ttyUSB0', 'linux'), false);
  assert.equal(isSerialPath('COM3', 'linux'), false);
  assert.equal(isSerialPath('', 'linux'), false);
  assert.equal(isSerialPath('/dev/tty\nUSB0', 'linux'), false);
  assert.equal(isSerialPath(7, 'linux'), false);
  assert.equal(isSerialPath('COM3', 'win32'), true);
  assert.equal(isSerialPath('com12', 'win32'), true);
  assert.equal(isSerialPath('\\\\.\\COM12', 'win32'), true);
  assert.equal(isSerialPath('COM0', 'win32'), false);
  assert.equal(isSerialPath('C:\\Windows\\notepad.exe', 'win32'), false);
  assert.equal(isSerialPath('/dev/ttyUSB0', 'win32'), false);
});

test('busSettings: the platform\'s conn, verbatim', () => {
  assert.deepEqual(busSettings({}), { ok: true, settings: { baudRate: 9600, dataBits: 8, stopBits: 1, parity: 'none' } });
  assert.deepEqual(busSettings(undefined).ok, true);
  assert.deepEqual(busSettings({ baudRate: '19200', dataBits: '7', stopBits: '2', parity: '2' }).settings, { baudRate: 19200, dataBits: 7, stopBits: 2, parity: 'odd' });
  assert.deepEqual(busSettings({ baudRate: 115200, parity: 1 }).settings, { baudRate: 115200, dataBits: 8, stopBits: 1, parity: 'even' });
  assert.deepEqual(busSettings({ baudRate: '', dataBits: null, parity: '' }).settings, { baudRate: 9600, dataBits: 8, stopBits: 1, parity: 'none' });
  assert.equal(busSettings({ parity: 'E' }).settings.parity, 'even');
  // `port` is a TCP port left over from the shared form: it must never matter.
  assert.deepEqual(busSettings({ port: 502, ip: '', baudRate: 9600 }), busSettings({ baudRate: 9600 }));
  for (const conn of [{ stopBits: 1.5 }, { stopBits: '1.5' }, { stopBits: 3 }, { baudRate: 'abc' }, { baudRate: -9600 }, { baudRate: 9600.5 }, { baudRate: 10 },
    { baudRate: 99999999 }, { dataBits: 4 }, { dataBits: '8.5' }, { parity: 3 }, { parity: 'mark' }, { baudRate: {} }, { baudRate: true }]) {
    const r = busSettings(conn);
    assert.equal(r.ok, false, JSON.stringify(conn));
    assert.ok(r.why.length < 100);
  }
  assert.equal(settingsLabel({ baudRate: 19200, dataBits: 8, stopBits: 1, parity: 'even' }), '19200 8E1');
});

test('busSettings: nothing the platform can send reaches a lookup table\'s prototype or passes as a number', () => {
  const big = 'x'.repeat(200_000);
  for (const conn of [{ parity: 'constructor' }, { parity: '__proto__' }, { parity: 'toString' }, { parity: 'hasOwnProperty' }, { parity: [1] }, { parity: ['even'] },
    { parity: {} }, { parity: true }, { parity: big }, { baudRate: '9600.0' }, { baudRate: '9.6e3' }, { baudRate: '0x2580' }, { baudRate: [9600] }, { baudRate: big },
    { baudRate: { a: big } }, { baudRate: '1234567890123' }, { dataBits: [8] }, { dataBits: '8.0' }, { stopBits: [1] }, { stopBits: true }, { stopBits: '1.0' }]) {
    const r = busSettings(conn);
    assert.equal(r.ok, false, JSON.stringify(conn).slice(0, 60));
    assert.ok(r.why.length < 120, `${JSON.stringify(conn).slice(0, 40)}: a reason of ${r.why.length} characters`);
  }
  assert.deepEqual(busSettings({ baudRate: ' 19200 ', parity: ' E ' }).settings, { baudRate: 19200, dataBits: 8, stopBits: 1, parity: 'even' });
});

test('shown: any value, as JSON, never longer than asked', () => {
  assert.equal(shown('abc'), '"abc"');
  assert.equal(shown(5), '5');
  assert.equal(shown(null), 'null');
  assert.equal(shown(undefined), 'undefined');
  assert.equal(shown([1, 2]), '[1,2]');
  assert.equal(shown('x'.repeat(100), 8), '"xxxxxxxx"…');
  assert.equal(shown({ a: 'y'.repeat(100_000) }, 10), '{"a":"yyyy…');
  assert.equal(shown(['z'.repeat(100_000)], 10).length, 11);
  const loop = {};
  loop.self = loop;
  assert.equal(shown(loop), '[object Object]');
  assert.equal(shown(10n), '10');
});

test('serialErrorReason: the binding\'s words on each system', () => {
  const R = SERIAL_REASONS;
  const cases = [
    ['Error: No such file or directory, cannot open /dev/ttyUSB0', 'linux', R.portMissing],
    ['Error: No such device, cannot open /dev/ttyUSB0', 'linux', R.portMissing],
    ['Error: Device not configured, cannot open /dev/cu.usbserial-1', 'darwin', R.portMissing],
    ['Opening COM3: File not found', 'win32', R.portMissing],
    ['Error: Permission denied, cannot open /dev/ttyUSB0', 'linux', R.permissionDenied],
    ['Opening COM3: Access denied', 'win32', R.busy],
    ['Error Resource temporarily unavailable Cannot lock port', 'linux', R.busy],
    ['Error: Resource busy, cannot open /dev/cu.usbserial-1', 'darwin', R.busy],
    ['Error: Device or resource busy, cannot open /dev/ttyUSB0', 'linux', R.busy],
    ['Error: Invalid argument setting custom baud rate of 1234567', 'linux', R.badSettings],
    ['Error baud rate of 7 is not supported on your platform', 'darwin', R.badSettings],
    ['Invalid stop bits setting 3', 'linux', R.badSettings],
    ['Open (SetCommState): The parameter is incorrect', 'win32', R.badSettings],
    ['Error: Inappropriate ioctl for device, cannot open /etc/hosts', 'linux', R.badSettings],
    ['something nobody has seen', 'linux', R.error],
    ['Opening COM3: Unknown error code 31', 'win32', R.error],
  ];
  for (const [message, platform, want] of cases) assert.equal(serialErrorReason(new Error(message), platform), want, message);
  assert.equal(serialErrorReason(Object.assign(new Error('open failed'), { code: 'EACCES' }), 'linux'), R.permissionDenied);
});

test('loadSerialLibrary: the library, or serial/unavailable — never another error', () => {
  try {
    const lib = loadSerialLibrary();
    assert.equal(typeof lib.SerialPort, 'function');
    assert.equal(typeof lib.SerialPort.list, 'function');
    assert.equal(loadSerialLibrary(), lib, 'loaded once');
  } catch (err) {
    assert.ok(err instanceof DriverError);
    assert.equal(err.reason, 'serial/unavailable');
  }
});

/** A pretend /dev and /sys. `links` maps a path to what it resolves to; `files` to its text. */
function fakeFs({ dirs = {}, links = {}, files = {}, denied = [] }) {
  const enoent = (p) => Object.assign(new Error(`ENOENT: ${p}`), { code: 'ENOENT' });
  return {
    readdirSync: (d) => { if (!dirs[d]) throw enoent(d); return [...dirs[d]]; },
    realpathSync: (p) => { if (links[p]) return links[p]; throw enoent(p); },
    existsSync: (p) => p in links || p in files,
    readFileSync: (p) => { if (p in files) return files[p]; throw enoent(p); },
    accessSync: (p) => { if (denied.includes(p)) throw Object.assign(new Error('EACCES'), { code: 'EACCES' }); },
  };
}
const PI_FS = {
  dirs: {
    '/dev/serial/by-id': ['usb-FTDI_FT232R_USB_UART_A50285BI-if00-port0', 'usb-1a86_USB_Serial-if00-port0', 'usb-dangling'],
    '/dev': ['null', 'tty', 'ttyS0', 'ttyUSB0', 'ttyUSB1', 'ttyACM0', 'ttyUSB1x'],
  },
  links: {
    '/dev/serial/by-id/usb-FTDI_FT232R_USB_UART_A50285BI-if00-port0': '/dev/ttyUSB0',
    '/dev/serial/by-id/usb-1a86_USB_Serial-if00-port0': '/dev/ttyUSB1',
    '/sys/class/tty/ttyUSB0/device': '/sys/devices/platform/usb1/1-1/1-1.2/1-1.2:1.0/ttyUSB0',
    '/sys/class/tty/ttyACM0/device': '/sys/devices/platform/usb1/1-1/1-1.3/1-1.3:1.0',
  },
  files: {
    '/sys/devices/platform/usb1/1-1/1-1.2/idVendor': '0403\n',
    '/sys/devices/platform/usb1/1-1/1-1.2/idProduct': '6001\n',
    '/sys/devices/platform/usb1/1-1/1-1.2/manufacturer': 'FTDI\n',
    '/sys/devices/platform/usb1/1-1/1-1.2/serial': 'A50285BI\n',
    '/sys/devices/platform/usb1/1-1/1-1.3/idVendor': '2341\n',
    '/sys/devices/platform/usb1/1-1/1-1.3/idProduct': '0043\n',
  },
  denied: ['/dev/ttyUSB1'],
};

test('scanLinuxPorts: /dev/serial/by-id first, then ttyUSB* and ttyACM*, with USB ids from sysfs', () => {
  assert.deepEqual(scanLinuxPorts({ fs: fakeFs(PI_FS) }), [
    { path: '/dev/ttyACM0', vendorId: '2341', productId: '0043', canOpen: true },
    { path: '/dev/serial/by-id/usb-FTDI_FT232R_USB_UART_A50285BI-if00-port0', device: '/dev/ttyUSB0', vendorId: '0403', productId: '6001', manufacturer: 'FTDI', serialNumber: 'A50285BI', canOpen: true },
    { path: '/dev/serial/by-id/usb-1a86_USB_Serial-if00-port0', device: '/dev/ttyUSB1', canOpen: false },
  ]);
  assert.deepEqual(scanLinuxPorts({ fs: fakeFs({}) }), [], 'no /dev at all');
});

test('findSerialPorts: the library\'s list with stable paths; the scan when udevadm is missing', async () => {
  const fs = fakeFs(PI_FS);
  const list = async () => [
    { path: '/dev/ttyS0' },
    { path: '/dev/ttyUSB0', manufacturer: 'FTDI', vendorId: '0403', productId: '6001', serialNumber: 'A50285BI', pnpId: 'usb-FTDI_FT232R_USB_UART_A50285BI-if00-port0' },
  ];
  const viaLib = await findSerialPorts({ platform: 'linux', fs, load: () => ({ SerialPort: { list } }) });
  assert.equal(viaLib.source, 'library');
  assert.deepEqual(viaLib.ports.map((p) => p.path), [
    '/dev/serial/by-id/usb-FTDI_FT232R_USB_UART_A50285BI-if00-port0',
    '/dev/ttyACM0', // udevadm did not report these two: found by looking
    '/dev/serial/by-id/usb-1a86_USB_Serial-if00-port0',
  ]);
  assert.equal(viaLib.ports[0].device, '/dev/ttyUSB0');

  const noUdev = await findSerialPorts({ platform: 'linux', fs, load: () => ({ SerialPort: { list: async () => { throw Object.assign(new Error('spawn udevadm ENOENT'), { code: 'ENOENT' }); } } }) });
  assert.equal(noUdev.source, 'scan');
  assert.equal(noUdev.ports.length, 3);
  assert.match(noUdev.note, /udevadm ENOENT/);

  const noLib = await findSerialPorts({ platform: 'linux', fs, load: () => { throw new DriverError('the serial port library did not load on this machine (x)', { reason: 'serial/unavailable' }); } });
  assert.equal(noLib.source, 'scan');
  assert.equal(noLib.ports.length, 3, 'adapters can be listed even without the library');

  const win = await findSerialPorts({ platform: 'win32', fs, load: () => ({ SerialPort: { list: async () => [{ path: 'COM3', manufacturer: 'FTDI', vendorId: '0403', productId: '6001' }] } }) });
  assert.deepEqual(win.ports, [{ path: 'COM3', manufacturer: 'FTDI', vendorId: '0403', productId: '6001', canOpen: null }]);
  const mac = await findSerialPorts({ platform: 'darwin', fs, load: () => { throw new Error('boom'); } });
  assert.deepEqual(mac.ports, []);
  assert.match(mac.note, /boom/);
});

test('missingTtyGroup: the group to join, or null when that is not the problem', () => {
  const stat = (mode, uid = 0, gid = 20) => () => ({ mode, uid, gid });
  const readFile = () => 'root:x:0:\ndialout:x:20:pi\nuucp:x:986:\n';
  assert.deepEqual(missingTtyGroup('/dev/ttyUSB0', { stat: stat(0o20660), groups: () => [1000], uid: () => 1000, readFile }), { group: 'dialout', gid: 20 });
  assert.deepEqual(missingTtyGroup('/dev/ttyUSB0', { stat: stat(0o20660, 0, 986), groups: () => [1000], uid: () => 1000, readFile }), { group: 'uucp', gid: 986 });
  assert.equal(missingTtyGroup('/dev/ttyUSB0', { stat: stat(0o20660), groups: () => [1000, 20], uid: () => 1000, readFile }), null, 'already a member');
  assert.equal(missingTtyGroup('/dev/ttyUSB0', { stat: stat(0o20660, 1000), groups: () => [1000], uid: () => 1000, readFile }), null, 'owns it');
  assert.equal(missingTtyGroup('/dev/ttyUSB0', { stat: stat(0o20666), groups: () => [1000], uid: () => 1000, readFile }), null, 'open to all');
  assert.equal(missingTtyGroup('/dev/ttyUSB0', { stat: stat(0o20660), groups: () => [], uid: () => 0, readFile }), null, 'root');
  assert.equal(missingTtyGroup('/dev/ttyUSB0', { stat: () => { throw new Error('ENOENT'); }, readFile }), null);
  assert.deepEqual(missingTtyGroup('/dev/ttyUSB0', { stat: stat(0o20660, 0, 77), groups: () => [], uid: () => 1000, readFile: () => { throw new Error('no'); } }), { group: 'dialout', gid: 77 });
});
