// Serial ports for the `modbus-rtu` driver and `sgw serial`: the local config section, the bus
// settings a device asks for, the serial library (loaded on first use), and what the operating
// system's refusals mean.
//
// config.json:  "serial": { "ports": { "main": { "path": "/dev/serial/by-id/usb-…", "timeoutMs": 1000 } } }
//
// A port is named HERE, on the machine, and nowhere else: a device's settings from the platform
// can pick one of these names (`conn.serialPort`) and never a path.

import { accessSync, constants as fsConstants, existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { isAbsolute, posix } from 'node:path';
import { DriverError } from './api.js';

/** A port name, as the platform validates `conn.serialPort`. */
export const SERIAL_PORT_NAME_RE = /^[a-z0-9_-]{1,32}$/;
export const SERIAL_REASONS = Object.freeze({
  noPort: 'serial/no_port',
  portMissing: 'serial/port_missing',
  permissionDenied: 'serial/permission_denied',
  busy: 'serial/busy',
  badSettings: 'serial/bad_settings',
  unavailable: 'serial/unavailable',
  error: 'serial/error',
});
export const SERIAL_TIMEOUT = Object.freeze({ min: 100, max: 10_000, default: 1000 });
/** Bus settings when a device's conn leaves one out — the reference firmware's. */
export const SERIAL_DEFAULTS = Object.freeze({ baudRate: 9600, dataBits: 8, stopBits: 1, parity: 'none' });

const R = SERIAL_REASONS;
// A Map: the key comes from the platform, and an object would answer `constructor` too.
const PARITY = new Map([['0', 'none'], ['1', 'even'], ['2', 'odd'], ['none', 'none'], ['even', 'even'], ['odd', 'odd'], ['n', 'none'], ['e', 'even'], ['o', 'odd']]);
const WINDOWS_PORT_RE = /^(?:\\\\\.\\)?COM[1-9][0-9]{0,2}$/i;
const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/**
 * A value that came from outside (the platform, config.json), written for a log line or a
 * reason: as JSON, and never longer than `n` characters of it — whatever its type or size.
 * @param {unknown} v
 * @param {number} [n]
 * @returns {string}
 */
export function shown(v, n = 48) {
  if (typeof v === 'string') return v.length > n ? `${JSON.stringify(v.slice(0, n))}…` : JSON.stringify(v);
  let s;
  try { s = JSON.stringify(v); } catch { s = undefined; }
  s = s === undefined ? String(v) : s;
  return s.length > n ? `${s.slice(0, n)}…` : s;
}
const quote = shown;

/** True when `path` could name a serial port on `platform`: absolute, or `COM3` on Windows. */
export function isSerialPath(path, platform = process.platform) {
  if (typeof path !== 'string' || path === '' || path.length > 512 || /[\0\r\n]/.test(path)) return false;
  return platform === 'win32' ? WINDOWS_PORT_RE.test(path) : isAbsolute(path);
}

/**
 * Read config.json's `serial` section.
 * @param {unknown} options  The section (anything: it is checked).
 * @param {{platform?: string}} [deps]
 * @returns {{ports: Array<{name: string, path: string, timeoutMs: number}>, problems: string[], notes: string[]}}
 *   `ports` in file order, usable ones only. `problems` are entries left out; `notes` are
 *   entries used with a correction.
 */
export function readSerialSection(options, { platform = process.platform } = {}) {
  const ports = [];
  const problems = [];
  const notes = [];
  const section = isPlainObject(options) ? options : {};
  if (section.ports === undefined || section.ports === null) return { ports, problems, notes };
  if (!isPlainObject(section.ports)) {
    problems.push('"serial.ports" in config.json must be an object of {name: {path}}');
    return { ports, problems, notes };
  }
  const byPath = new Map();
  for (const [name, entry] of Object.entries(section.ports)) {
    if (!SERIAL_PORT_NAME_RE.test(name)) {
      problems.push(`serial port name ${quote(name)} is not usable: 1-32 of a-z, 0-9, _ and -`);
      continue;
    }
    const path = isPlainObject(entry) ? entry.path : undefined;
    if (!isSerialPath(path, platform)) {
      problems.push(`serial port "${name}": "path" must be ${platform === 'win32' ? 'a COM port, e.g. COM3' : 'an absolute device path, e.g. /dev/ttyUSB0'}`);
      continue;
    }
    let timeoutMs = SERIAL_TIMEOUT.default;
    if (entry.timeoutMs !== undefined && entry.timeoutMs !== null) {
      const t = entry.timeoutMs;
      if (typeof t === 'number' && Number.isInteger(t) && t >= SERIAL_TIMEOUT.min && t <= SERIAL_TIMEOUT.max) timeoutMs = t;
      else notes.push(`serial port "${name}": "timeoutMs" must be a whole number from ${SERIAL_TIMEOUT.min} to ${SERIAL_TIMEOUT.max}; using ${SERIAL_TIMEOUT.default}`);
    }
    if (byPath.has(path)) notes.push(`serial ports "${byPath.get(path)}" and "${name}" name the same path; they share one bus`);
    else byPath.set(path, name);
    ports.push({ name, path, timeoutMs });
  }
  return { ports, problems, notes };
}

/**
 * The bus settings a device asks for, from its `conn` exactly as the platform sent it. Numbers
 * may arrive as strings of digits ("19200"); keys this driver does not know (`port`, `ip`, pins) are never
 * looked at. Parity is the platform's number: 0 none, 1 even, 2 odd.
 * @param {Object} conn
 * @returns {{ok: true, settings: {baudRate: number, dataBits: number, stopBits: number, parity: 'none'|'even'|'odd'}}
 *   | {ok: false, why: string}}
 */
export function busSettings(conn) {
  const c = isPlainObject(conn) ? conn : {};
  const num = (v, fallback) => {
    if (v === undefined || v === null || v === '') return fallback;
    if (typeof v === 'number') return v;
    return typeof v === 'string' && /^\s*\d{1,9}\s*$/.test(v) ? Number(v) : NaN;
  };
  const baudRate = num(c.baudRate, SERIAL_DEFAULTS.baudRate);
  if (!Number.isInteger(baudRate) || baudRate < 50 || baudRate > 4_000_000) return { ok: false, why: `baud rate ${quote(c.baudRate)} is not usable` };
  const dataBits = num(c.dataBits, SERIAL_DEFAULTS.dataBits);
  if (![5, 6, 7, 8].includes(dataBits)) return { ok: false, why: `data bits ${quote(c.dataBits)} is not 5, 6, 7 or 8` };
  const stopBits = num(c.stopBits, SERIAL_DEFAULTS.stopBits);
  // 1.5 stop bits exists only with 5 data bits on a PC UART; no USB adapter does it for 8.
  if (stopBits !== 1 && stopBits !== 2) return { ok: false, why: `stop bits ${quote(c.stopBits)} is not 1 or 2` };
  const given = c.parity;
  const p = given === undefined || given === null || given === '' ? 'none'
    : typeof given === 'number' || typeof given === 'string' ? PARITY.get(String(given).trim().toLowerCase()) : undefined;
  if (!p) return { ok: false, why: `parity ${quote(c.parity)} is not 0 (none), 1 (even) or 2 (odd)` };
  return { ok: true, settings: { baudRate, dataBits, stopBits, parity: p } };
}

/** `9600 8N1` — how bus settings are written in logs and by `sgw serial`. */
export function settingsLabel(s) {
  return `${s.baudRate} ${s.dataBits}${s.parity[0].toUpperCase()}${s.stopBits}`;
}

const req = createRequire(import.meta.url);
let cached;

/**
 * The serial library. It is an optional dependency of `modbus-serial` with a native part, so it
 * can be missing (an install with `--omit=optional`, a platform without a prebuilt binding):
 * that must cost a clear reason on serial devices, never the gateway's start-up. Loaded on first
 * use and only then.
 * @returns {{SerialPort: any}}
 * @throws {DriverError} reason `serial/unavailable`
 */
export function loadSerialLibrary() {
  if (cached) return cached;
  let lastErr;
  const tries = [() => req('serialport')];
  // A strict layout (pnpm) keeps it beside modbus-serial rather than beside this package.
  tries.push(() => createRequire(req.resolve('modbus-serial'))('serialport'));
  for (const attempt of tries) {
    try {
      const mod = attempt();
      if (typeof mod?.SerialPort !== 'function') throw new Error('the serialport package has no SerialPort export');
      // The native binding loads with the bindings module, not with `serialport` itself.
      if (typeof mod.SerialPort.binding?.open !== 'function') throw new Error('the serial binding did not load');
      cached = { SerialPort: mod.SerialPort };
      return cached;
    } catch (err) {
      lastErr = err;
    }
  }
  const detail = String(lastErr?.message ?? lastErr).split('\n')[0].slice(0, 200);
  throw new DriverError(`the serial port library did not load on this machine (${detail})`, { reason: R.unavailable, code: 'unavailable', cause: lastErr });
}

/**
 * What a failed open (or a failed write on an open port) means. The binding reports text, not
 * codes, and words it differently on Windows.
 * @param {unknown} err
 * @param {string} [platform]
 * @returns {string}  One of SERIAL_REASONS.
 */
export function serialErrorReason(err, platform = process.platform) {
  const text = `${/** @type {any} */ (err)?.code ?? ''} ${/** @type {any} */ (err)?.message ?? err}`;
  if (/cannot lock port|resource busy|device or resource busy|temporarily unavailable|\bEBUSY\b|\bEAGAIN\b/i.test(text)) return R.busy;
  // Windows has no device permissions: "Access denied" there means another program has the port.
  if (/access denied/i.test(text)) return platform === 'win32' ? R.busy : R.permissionDenied;
  if (/permission denied|operation not permitted|\bEACCES\b|\bEPERM\b/i.test(text)) return R.permissionDenied;
  if (/no such file|no such device|not configured|file not found|does not exist|invalid handle|\bENOENT\b|\bENODEV\b|\bENXIO\b/i.test(text)) return R.portMissing;
  if (/baud|data ?bits|stop ?bits|parity|invalid argument|parameter is incorrect|inappropriate ioctl|not supported|not a typewriter|\bEINVAL\b|\bENOTTY\b/i.test(text)) return R.badSettings;
  // A refusal that is none of the above: said as such, with the system's own words in the log.
  return R.error;
}

/** One sentence per reason, for `sgw serial`, `doctor` and the log. */
export function serialReasonHelp(reason, { platform = process.platform, path = '' } = {}) {
  switch (reason) {
    case R.portMissing: return `${path || 'the port'} is not there: is the adapter plugged in?`;
    case R.permissionDenied:
      return platform === 'linux'
        ? `this user may not open ${path || 'the port'}: add it to the port's group (usually dialout) and log in again`
        : `this user may not open ${path || 'the port'}`;
    case R.busy: return `another program has ${path || 'the port'} open (only one can use a serial port)`;
    case R.badSettings: return 'the adapter refused these bus settings (baud rate, data bits, stop bits, parity)';
    case R.unavailable: return 'the serial port library did not load on this machine';
    case R.error: return `the system refused to open ${path || 'the port'} for a reason this gateway does not know; the gateway log has its words`;
    case R.noPort: return 'no serial port is set up: run "sgw serial add <path>"';
    default: return String(reason);
  }
}

/**
 * Can this port be opened right now? Opens it and closes it again; nothing is sent.
 * @param {string} path
 * @param {{load?: typeof loadSerialLibrary, platform?: string, timeoutMs?: number}} [deps]
 * @returns {Promise<{ok: true} | {ok: false, reason: string, detail: string}>}
 */
export async function checkSerialOpen(path, { load = loadSerialLibrary, platform = process.platform, timeoutMs = 3000 } = {}) {
  let port;
  try {
    const { SerialPort } = load();
    port = new SerialPort({ path, baudRate: SERIAL_DEFAULTS.baudRate, autoOpen: false });
    port.on?.('error', () => {});
  } catch (err) {
    const reason = err instanceof DriverError ? err.reason : serialErrorReason(err, platform);
    return { ok: false, reason, detail: String(err?.message ?? err).split('\n')[0].slice(0, 160) };
  }
  return new Promise((resolve) => {
    let settled = false;
    const done = (r) => { if (!settled) { settled = true; clearTimeout(timer); resolve(r); } };
    const timer = setTimeout(() => {
      try { port.close(() => {}); } catch { /* never opened */ }
      done({ ok: false, reason: R.error, detail: `opening it did not finish within ${timeoutMs} ms` });
    }, timeoutMs);
    try {
      port.open((err) => {
        if (err) { done({ ok: false, reason: serialErrorReason(err, platform), detail: String(err.message ?? err).split('\n')[0].slice(0, 160) }); return; }
        if (settled) { try { port.close(() => {}); } catch { /* gone */ } return; }
        try { port.close(() => done({ ok: true })); } catch { done({ ok: true }); }
      });
    } catch (err) {
      done({ ok: false, reason: serialErrorReason(err, platform), detail: String(err?.message ?? err).slice(0, 160) });
    }
  });
}

// ─── Finding adapters ────────────────────────────────────────────────────────────────────

/**
 * @typedef {Object} FoundPort
 * @property {string} path  The path to configure: `/dev/serial/by-id/…` when the system has one.
 * @property {string} [device]  The kernel's name for it (`/dev/ttyUSB0`), when `path` is a stable alias.
 * @property {string} [manufacturer]
 * @property {string} [vendorId]
 * @property {string} [productId]
 * @property {string} [serialNumber]
 * @property {boolean|null} canOpen  Read and write permission for this user; null when unknown (Windows).
 */

const BY_ID = '/dev/serial/by-id';
const fsDeps = { readdirSync, realpathSync, existsSync, readFileSync, accessSync };

/** `/dev/ttyUSB0` → its `/dev/serial/by-id/…` alias, for every alias the system has. */
function stableAliases(fs) {
  /** @type {Map<string, string>} */
  const out = new Map();
  let names = [];
  try { names = fs.readdirSync(BY_ID).sort(); } catch { return out; }
  for (const n of names) {
    const link = `${BY_ID}/${n}`;
    try {
      const real = fs.realpathSync(link);
      if (!out.has(real)) out.set(real, link);
    } catch { /* a dangling link: the adapter just went */ }
  }
  return out;
}

/** USB ids of a tty from sysfs: they sit one or two levels above the tty's device node. */
function sysfsUsbIds(tty, fs) {
  let dir;
  // sysfs paths are Linux paths whatever machine runs this (the tests run it on Windows too).
  try { dir = fs.realpathSync(`/sys/class/tty/${posix.basename(tty)}/device`); } catch { return {}; }
  for (let i = 0; i < 4 && dir && dir !== '/'; i++, dir = posix.dirname(dir)) {
    try {
      const vendorId = String(fs.readFileSync(posix.join(dir, 'idVendor'), 'utf8')).trim();
      const productId = String(fs.readFileSync(posix.join(dir, 'idProduct'), 'utf8')).trim();
      const read = (f) => { try { return String(fs.readFileSync(posix.join(dir, f), 'utf8')).trim() || undefined; } catch { return undefined; } };
      return { vendorId, productId, manufacturer: read('manufacturer'), serialNumber: read('serial') };
    } catch { /* not this level */ }
  }
  return {};
}

function canOpenPath(path, platform, fs) {
  if (platform === 'win32') return null;
  try {
    fs.accessSync(path, fsConstants.R_OK | fsConstants.W_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * USB serial adapters on a Linux machine, straight from /dev and sysfs. This is what
 * `sgw serial list` uses when the library's own listing cannot run: it shells out to `udevadm`,
 * which a container or a minimal image does not have.
 * @param {{fs?: typeof fsDeps}} [deps]
 * @returns {FoundPort[]}
 */
export function scanLinuxPorts({ fs = fsDeps } = {}) {
  const aliases = stableAliases(fs);
  const ttys = new Set(aliases.keys());
  try {
    for (const n of fs.readdirSync('/dev')) if (/^tty(USB|ACM)\d+$/.test(n)) ttys.add(`/dev/${n}`);
  } catch { /* no /dev: nothing to list */ }
  return [...ttys].sort().map((tty) => {
    const alias = aliases.get(tty);
    const ids = sysfsUsbIds(tty, fs);
    const found = { path: alias ?? tty, ...(alias ? { device: tty } : {}), ...ids, canOpen: canOpenPath(tty, 'linux', fs) };
    for (const k of Object.keys(found)) if (found[k] === undefined) delete found[k];
    return /** @type {FoundPort} */ (found);
  });
}

/**
 * The serial ports on this machine, stable path first.
 * @param {{platform?: string, load?: typeof loadSerialLibrary, fs?: typeof fsDeps}} [deps]
 * @returns {Promise<{ports: FoundPort[], source: 'library'|'scan', note?: string}>}
 */
export async function findSerialPorts({ platform = process.platform, load = loadSerialLibrary, fs = fsDeps } = {}) {
  let listed = null;
  let note;
  try {
    listed = await load().SerialPort.list();
  } catch (err) {
    note = err instanceof DriverError ? err.message : `the port listing failed (${String(err?.message ?? err).slice(0, 120)})`;
  }
  if (!Array.isArray(listed)) {
    if (platform !== 'linux') return { ports: [], source: 'library', note };
    return { ports: scanLinuxPorts({ fs }), source: 'scan', note };
  }
  const aliases = platform === 'linux' ? stableAliases(fs) : new Map();
  const ports = [];
  for (const p of listed) {
    if (typeof p?.path !== 'string' || !p.path) continue;
    // Not adapters: macOS always lists its Bluetooth and debug pseudo-ports.
    if (platform === 'darwin' && /\/(tty|cu)\.(Bluetooth-Incoming-Port|debug-console|wlan-debug)$/.test(p.path)) continue;
    // Linux lists every ttyS* the kernel reserves; only show those with something behind them.
    if (platform === 'linux' && /\/ttyS\d+$/.test(p.path) && !p.vendorId && !p.pnpId) continue;
    const byId = platform === 'linux' ? (p.pnpId && fs.existsSync(`${BY_ID}/${p.pnpId}`) ? `${BY_ID}/${p.pnpId}` : aliases.get(p.path)) : undefined;
    const found = {
      path: byId ?? p.path,
      ...(byId ? { device: p.path } : {}),
      manufacturer: p.manufacturer || undefined,
      vendorId: p.vendorId || undefined,
      productId: p.productId || undefined,
      serialNumber: p.serialNumber || undefined,
      canOpen: canOpenPath(p.path, platform, fs),
    };
    for (const k of Object.keys(found)) if (found[k] === undefined) delete found[k];
    ports.push(/** @type {FoundPort} */ (found));
  }
  // udevadm can be present and still see nothing (a container with --device): look ourselves too.
  if (platform === 'linux') {
    const seen = new Set(ports.flatMap((p) => [p.path, p.device]));
    for (const extra of scanLinuxPorts({ fs })) if (!seen.has(extra.path) && !seen.has(extra.device ?? extra.path)) ports.push(extra);
  }
  return { ports, source: 'library', ...(note ? { note } : {}) };
}

/**
 * Why this Linux user cannot open a tty, as the group to join — or null when that is not the
 * cause (the user owns it, is already in the group, or the file is not there).
 * @param {string} path
 * @param {{stat?: typeof statSync, groups?: () => number[], uid?: () => number, readFile?: typeof readFileSync}} [deps]
 * @returns {{group: string, gid: number} | null}
 */
export function missingTtyGroup(path, { stat = statSync, groups = () => process.getgroups?.() ?? [], uid = () => process.getuid?.() ?? -1, readFile = readFileSync } = {}) {
  let st;
  try { st = stat(path); } catch { return null; }
  const me = uid();
  if (me === 0 || st.uid === me) return null;
  if ((st.mode & 0o006) === 0o006) return null; // open to everyone
  if (groups().includes(st.gid)) return null;
  let group = 'dialout';
  try {
    for (const line of String(readFile('/etc/group', 'utf8')).split('\n')) {
      const [name, , gid] = line.split(':');
      if (Number(gid) === st.gid && name) { group = name; break; }
    }
  } catch { /* keep the usual name */ }
  return { group, gid: st.gid };
}
