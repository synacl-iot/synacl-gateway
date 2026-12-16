// `modbus-rtu` driver — holding/input registers, coils and discrete inputs on serial Modbus RTU
// devices, through a USB-RS485 adapter. It serves the platform protocol `rs485`: the same device
// form, tags and catalog entries as on an ESP32 gateway.
//
// conn: {modbusId = 1, baudRate = 9600, dataBits = 8, stopBits = 1, parity = 0 (0 none · 1 even ·
//        2 odd), serialPort?, tickDuration (ms)}
// tag:  {mbAddress (0-based protocol address, used as-is), registerType, mbFormat, mbWordOrder}
// config.json: "serial": {"ports": {"main": {"path": "/dev/serial/by-id/usb-…"}}}  (+ "timeoutMs")
//
// Which serial port is a LOCAL decision. config.json names the ports; a device can pick one of
// those names with `conn.serialPort` and otherwise gets the only one. Nothing the platform sends
// is ever used as a path, and `conn.port` (a TCP port left over from the shared form) is never read.
// With no port set up, `rs485` is left out of the capability report and a device configured
// earlier reads `serial/no_port`. The path goes the other way just as little: reasons, write
// results and log lines (the platform can read all three) say the port's NAME.
//
// One bus, one talker. A serial line carries one request at a time and RTU has no transaction
// id, so every port has ONE queue with one transaction in flight: the receive buffer is thrown
// away before each request, a reply is accepted only when unit, function, length and CRC match,
// and the 3.5-character silence between frames is kept. A unit that left a request unanswered is
// asked nothing else until its late reply has come and gone, or 5 × the timeout has passed — a
// late reply would look like the answer to the next request (see createRtuBus). A dead unit
// thus costs the line two timeouts when it goes silent and one per quarantine after that.
// A timeout or a damaged reply does not close the port; it is reopened only when it fails or
// disappears (retried on every read) or when the next device asks for other bus settings.
//
// Reads: holding → FC03, input → FC04, coil → FC01, discrete → FC02, one request per tag. Raw
// values are published; scale factor and offset are applied by the platform. A failed read
// leaves the value out. Writes: coil → FC05, holding → FC06, one item, never repeated; acked ok
// only on the unit's own reply (an adapter's echo of the request is told apart), and a failed
// one says whether it was not sent or may have been carried out. There is no FC15/16, no
// broadcast (unit 0), no bus scan.
//
// Reasons: modbus/timeout · modbus/crc · modbus exception <n> (<name>) at <register> ·
//   serial/no_port · serial/port_missing · serial/permission_denied · serial/busy ·
//   serial/bad_settings · serial/unavailable · serial/error

import { defineDriver, DriverError } from './api.js';
import { wordCount, decodeWords, encodeRegisterWrite, exceptionName, registerLabel } from './modbus-codec.js';
import { findReply, frameGapMs, readRequest, replyBits, replyLength, replyWords, writeRequest } from './modbus-rtu-frame.js';
import { busSettings, loadSerialLibrary, readSerialSection, serialErrorReason, serialReasonHelp, settingsLabel, shown, SERIAL_REASONS, SERIAL_TIMEOUT } from './serial-port.js';

/** @typedef {import('../core/types.js').DriverContext} DriverContext */
/** @typedef {import('../core/types.js').DeviceSpec} DeviceSpec */
/** @typedef {import('../core/types.js').TagSpec} TagSpec */
/** @typedef {import('../core/types.js').ReadResult} ReadResult */
/** @typedef {import('../core/types.js').WriteOp} WriteOp */
/** @typedef {import('../core/types.js').WriteResult} WriteResult */
/** @typedef {{baudRate: number, dataBits: number, stopBits: number, parity: 'none'|'even'|'odd'}} BusSettings */

const R = SERIAL_REASONS;
export const MODBUS_RTU_REASONS = Object.freeze({ timeout: 'modbus/timeout', crc: 'modbus/crc', ...SERIAL_REASONS });

/** The checked section, handed from `fromConfig` to `create` (module-private). */
const CHECKED = Symbol('modbus-rtu: checked section');

/** How long an open may take before the port is treated as unusable. */
const OPEN_TIMEOUT_MS = 5000;
/** Received bytes kept while waiting for one reply: the longest frame is 256. */
const RX_MAX = 512;

/** A write waits this long for the line at most, counted from when the driver got it. The core gives up at 10 s. */
/** The core gives a write up after this long (scheduler WRITE_TIMEOUT_MS). */
const CORE_WRITE_LIMIT_MS = 10_000;
/** A write (and the read made before one) waits at most this long for its reply, whatever "timeoutMs" says. */
const WRITE_REPLY_MAX_MS = 4000;
/** Kept between the last moment a write's reply can arrive and the core's limit. */
const WRITE_MARGIN_MS = 500;
/** Writes waiting on one port; one more is refused at once. */
const MAX_QUEUED_WRITES = 8;
/** A unit that left a request unanswered is asked nothing for 5 × the reply timeout, at most this. */
const QUARANTINE_MAX_MS = 10_000;
const EMPTY = Buffer.alloc(0);

const sameSettings = (a, b) => a && b && a.baudRate === b.baudRate && a.dataBits === b.dataBits && a.stopBits === b.stopBits && a.parity === b.parity;
/** A unit id from the platform: a whole number, or one written as plain decimal digits. */
const unitIdOf = (v) => {
  if (v === undefined || v === null || v === '') return 1;
  if (typeof v === 'number') return Number.isInteger(v) ? v : NaN;
  return typeof v === 'string' && /^\d{1,3}$/.test(v) ? Number(v) : NaN;
};
/** The register tables, looked up by a name the platform sent: a Map, so `constructor` finds nothing. */
const TABLES = new Map([
  ['coil', { read: 1, write: 5 }],
  ['discrete', { read: 2 }],
  ['holding', { read: 3, write: 6 }],
  ['input', { read: 4 }],
]);
/** `hr40`, for a reason or a log line — from values the platform sent, so never longer than a label. */
const labelOf = (registerType, address) => {
  const at = Number.isInteger(address) ? String(address) : shown(address, 12);
  return TABLES.has(registerType) ? registerLabel(registerType, at) : `register ${at}`;
};

/**
 * One serial port as a Modbus RTU bus: a queue, one transaction in flight.
 *
 * `request()` resolves with the reply frame. It rejects with a DriverError whose `code` is
 * `timeout` (silence), `crc` (bytes arrived, no intact reply), `port` (the port could not be
 * opened or failed; `reason` is a `serial/…` one), `busy` (too many writes waiting), `expired`
 * (a write whose deadline passed before it could be sent), `cancelled` or `closed` — or with an
 * error carrying `modbusCode` when the unit answered with an exception. `notSent` on the error
 * means the request never went onto the line.
 *
 * What RTU cannot do, and what is done about it:
 *
 * - A reply carries no id, so a LATE reply looks like the answer to whatever is asked next. A
 *   unit that left a request unanswered is therefore asked nothing else until that reply has
 *   arrived and been thrown away, or 5 × the timeout (10 s at most) has passed: requests for it
 *   fail at once as timeouts meanwhile, and the other units on the line are served as usual.
 *   The one exception is the same request again, straight away (the retry): either reply to it
 *   is a right answer, and the line then waits out the other one before asking that unit more.
 * - The acknowledgement of a write is byte for byte the request, and so is what an adapter that
 *   hears itself delivers. Whether this adapter does is learnt from reads, where the two differ.
 *   Until it is known, a write is preceded by a one-item read of the same register: no reply to
 *   that and the write is not sent. On an echoing adapter a write counts only when the frame
 *   comes back twice.
 *
 * @param {Object} o
 * @param {string} o.path  The device path, from config.json only.
 * @param {string} [o.name]  The port's configured name. Everything this bus logs or puts in an
 *   error says the name and not the path: log lines and write results can leave the machine.
 * @param {boolean} [o.showPath]  Say the path too (`sgw serial probe`, whose output stays local).
 * @param {number} [o.timeoutMs]  Silence allowed after a request has gone out.
 * @param {import('../core/types.js').Clock} o.clock
 * @param {import('../core/types.js').Logger} [o.log]
 * @param {() => {SerialPort: any}} [o.load]  The serial library (tests pass a simulated one).
 * @param {string} [o.platform]
 */
export function createRtuBus({ path, name = '', showPath = false, timeoutMs = SERIAL_TIMEOUT.default, clock, log, load = loadSerialLibrary, platform = process.platform }) {
  const local = showPath || !name;
  const where = !name ? `port ${path}` : showPath ? `port "${name}" (${path})` : `port "${name}"`;
  /** The system's own words name the path: say the port's name instead. */
  // Whatever the case, with or without Windows' \\.\ in front; and any other /dev/… name, since
  // the system may say the device a link points to.
  const bare = path.replace(/^\\\\\.\\/, '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // Whole names only: /dev/ttyUSB10 is not this port when the port is /dev/ttyUSB1.
  const pathRe = new RegExp(`(?:\\\\\\\\\\.\\\\)?${bare}(?![\\w.+-])`, 'gi');
  const scrub = (text) => (local ? String(text) : String(text).replace(pathRe, where).replace(/\/dev\/[^\s,;:()'"]+/g, 'its device'));
  /** A write's reply wait, and the latest a write may still be sent so its reply beats the core's limit. */
  const writeWaitMs = Math.min(timeoutMs, WRITE_REPLY_MAX_MS);
  const writeDeadlineMs = CORE_WRITE_LIMIT_MS - writeWaitMs - WRITE_MARGIN_MS;
  /** When each unit last sent an intact reply (clock time). */
  const heard = new Map();
  const quarantineMs = Math.min(5 * timeoutMs, QUARANTINE_MAX_MS);
  /** @type {Array<any>} */
  const queue = [];
  let running = false;
  let closed = false;
  let lastWasWrite = false;
  /** @type {(() => void) | null} wakes the queue while it waits for a unit to come free */
  let wakeFn = null;
  /** @type {any} the open SerialPort, or null */
  let port = null;
  /** @type {BusSettings|null} */
  let openSettings = null;
  /** @type {{onData: (chunk: Buffer) => void, fail: (err: Error) => void} | null} */
  let current = null;
  let lastIoAt = 0;
  // Does the adapter deliver our own requests back to us? null = not known. Learnt on every read
  // (a read's reply never equals its request), kept when the port is reopened for other bus
  // settings, forgotten when the port is lost: what is plugged in next may be another adapter.
  /** @type {boolean|null} */
  let echo = null;
  let lastOpenProblem = '';
  let warnedMixed = false;
  /**
   * Units that owe a reply. `out` are the requests they left unanswered; `soft` is set once the
   * immediate retry was answered and one more reply may still arrive (until `softUntil`).
   * @type {Map<number, {out: Array<{req: Buffer, sentAt: number, at: number, retried: boolean}>, soft: boolean, softUntil: number}>}
   */
  const owed = new Map();
  let idleRx = EMPTY;
  const warnedLate = new Set();
  const counters = { transactions: 0, opens: 0, maxInFlight: 0, inFlight: 0, lateDiscarded: 0 };

  const portError = (err, what) => {
    if (err instanceof DriverError) return err;
    const reason = serialErrorReason(err, platform);
    const detail = scrub(String(err?.message ?? err).split('\n')[0]).slice(0, 160); // scrubbed, THEN cut
    return new DriverError(`${what} ${where}: ${detail}`, { reason, code: 'port', cause: err });
  };
  const flagged = (err, flags) => Object.assign(err, flags);
  const goneError = () => new DriverError(`${where} went away`, { reason: R.portMissing, code: 'port' });
  const cancelledError = () => new DriverError('read cancelled', { code: 'cancelled' });
  const expiredError = () => flagged(new DriverError(`the line on ${where} was busy until the write was too old to send`, { code: 'expired' }), { notSent: true });
  const sleep = (ms) => new Promise((resolve) => { clock.setTimeout(resolve, ms); });
  const wake = () => { const f = wakeFn; wakeFn = null; f?.(); };
  /** Sleep, but wake when a job arrives or a unit comes free. */
  const nap = (ms) => new Promise((resolve) => {
    const done = () => { clock.clearTimeout(t); if (wakeFn === done) wakeFn = null; resolve(undefined); };
    const t = clock.setTimeout(done, ms);
    wakeFn = done;
  });

  /** What unit `unit` still owes, or null (forgetting it once its quarantine has run out). */
  function owing(unit, now) {
    const u = owed.get(unit);
    if (!u) return null;
    if (now >= freeAt(u)) { owed.delete(unit); return null; }
    return u;
  }
  /** The latest of: the wait for a second reply after an answered retry, and the quarantine of the last unanswered request. */
  const freeAt = (u) => Math.max(u.soft ? u.softUntil : 0, u.out.length ? u.out[u.out.length - 1].at + quarantineMs : 0);
  const isWriteFrame = (req) => req[1] === 5 || req[1] === 6;

  /** May `request` go out now? */
  function gate(request, now, isWrite) {
    const u = owing(request[0], now);
    if (!u) return { go: true };
    if (isWrite) {
      // A late reply to a READ has another function code than a write's acknowledgement and can
      // never be taken for it: only an owed WRITE reply keeps a write back. (A stop command must
      // not be refused because a poll was lost.) While the adapter's echo is not known the write
      // needs a read first, and that one does have to wait.
      if (u.out.some((o) => isWriteFrame(o.req))) return { refuse: true };
      return echo === null ? { waitUntil: freeAt(u) } : { go: true };
    }
    // Also after an answered retry: the unit's other tags fail at once for this round, so the
    // round returns with what it has instead of sitting in the queue past the core's deadline.
    if (u.soft) return { refuse: true };
    const only = u.out.length === 1 ? u.out[0] : null;
    if (only && !only.retried && only.req.equals(request) && now - only.at <= timeoutMs) return { go: true, retryOf: only };
    return { refuse: true };
  }

  function lateSeen(unit) {
    counters.lateDiscarded++;
    if (warnedLate.has(unit) || warnedLate.size >= 64) return;
    warnedLate.add(unit);
    log?.warn(`modbus-rtu: unit ${unit} on ${where} answered after the reply timeout (${timeoutMs} ms). A late reply is thrown away, and nothing else is asked of `
      + `that unit until it has passed, so its device reads ${MODBUS_RTU_REASONS.timeout} meanwhile. If the device is simply slow, raise "timeoutMs" for this port in config.json`);
  }

  /**
   * Take the late replies of quarantined units out of `buf`: each one settles a request that
   * unit owed. `skipUnit` is the unit being READ right now, whose frames are its answer;
   * `writingTo` is the unit a write is waiting on, whose late READ replies are still taken out.
   */
  function takeLate(buf, skipUnit, writingTo = -1) {
    if (!owed.size || buf.length < 5) return buf;
    let out = buf;
    for (const [unit, u] of owed) {
      if (unit === skipUnit) continue;
      for (let found = true; found && u.out.length;) {
        found = false;
        for (let i = 0; i < u.out.length; i++) {
          if (unit === writingTo && isWriteFrame(u.out[i].req)) continue;
          const r = findReply(out, u.out[i].req);
          if (r.kind === 'pending') continue;
          const len = r.kind === 'reply' ? r.frame.length : 5;
          out = Buffer.concat([out.subarray(0, r.end - len), out.subarray(r.end)]);
          u.out.splice(i, 1);
          lateSeen(unit);
          found = true;
          break;
        }
      }
      if (!u.out.length) { owed.delete(unit); wake(); }
    }
    return out;
  }

  /** Close `p` without waiting on a port that will not answer. `lost`: it failed under us. */
  function drop(p, lost = false) {
    if (!p) return Promise.resolve();
    if (port === p) { port = null; openSettings = null; if (lost) echo = null; }
    return new Promise((resolve) => {
      try {
        p.removeAllListeners?.('data');
        if (p.isOpen === false) { resolve(); return; }
        p.close(() => resolve());
      } catch {
        resolve();
      }
    });
  }

  /** @param {BusSettings} settings */
  async function open(settings) {
    let p;
    try {
      const { SerialPort } = load();
      p = new SerialPort({ path, baudRate: settings.baudRate, dataBits: settings.dataBits, stopBits: settings.stopBits, parity: settings.parity, autoOpen: false });
    } catch (err) {
      throw portError(err, 'cannot open');
    }
    p.on('error', (err) => {
      if (port !== p) return;
      log?.debug(`modbus-rtu: ${where}: ${scrub(String(err?.message ?? err).split('\n')[0]).slice(0, 160)}`);
      const failed = portError(err, 'error on');
      drop(p, true);
      current?.fail(failed);
    });
    p.on('close', () => {
      if (port !== p) return; // we closed it ourselves
      port = null;
      openSettings = null;
      echo = null;
      current?.fail(goneError());
    });
    p.on('data', (chunk) => {
      if (port !== p) return;
      lastIoAt = clock.now();
      if (current) { current.onData(chunk); return; }
      // Nobody is waiting: only a quarantined unit's late reply is of any interest.
      if (!owed.size) return;
      idleRx = Buffer.concat([idleRx, chunk]);
      if (idleRx.length > RX_MAX) idleRx = idleRx.subarray(idleRx.length - RX_MAX);
      idleRx = takeLate(idleRx, -1);
    });
    await new Promise((resolve, reject) => {
      let settled = false;
      const t = clock.setTimeout(() => {
        if (settled) return;
        settled = true;
        try { p.close(() => {}); } catch { /* never opened */ }
        reject(new DriverError(`opening ${where} did not finish within ${OPEN_TIMEOUT_MS} ms`, { reason: R.error, code: 'port' }));
      }, OPEN_TIMEOUT_MS);
      const done = (err) => {
        if (settled) {
          if (!err) try { p.close(() => {}); } catch { /* gone */ }
          return;
        }
        settled = true;
        clock.clearTimeout(t);
        if (err) reject(portError(err, 'cannot open'));
        else resolve(undefined);
      };
      try { p.open(done); } catch (err) { done(err); }
    });
    if (closed) {
      await drop(p);
      throw new DriverError(`${where} closed`, { code: 'closed' });
    }
    port = p;
    openSettings = settings;
    lastIoAt = clock.now();
    counters.opens++;
  }

  /** @param {BusSettings} settings */
  async function ensureOpen(settings) {
    if (closed) throw new DriverError(`${where} closed`, { code: 'closed' });
    if (port && port.isOpen !== false && sameSettings(openSettings, settings)) return port;
    if (port) {
      const ours = port.isOpen !== false;
      if (ours && !sameSettings(openSettings, settings) && !warnedMixed) {
        warnedMixed = true;
        log?.warn(`modbus-rtu: devices on ${where} ask for different bus settings (${settingsLabel(/** @type {BusSettings} */ (openSettings))} and ${settingsLabel(settings)}); `
          + 'the port is reopened between them, which slows every read. Devices on one RS-485 line normally share one setting');
      }
      await drop(port, !ours);
    }
    try {
      await open(settings);
    } catch (err) {
      echo = null;
      const reason = err?.reason ?? '';
      if (err?.code === 'port' && reason !== lastOpenProblem) {
        lastOpenProblem = reason;
        log?.warn(`modbus-rtu: ${err.message} (${reason}): ${serialReasonHelp(reason, { platform, path: where })}`);
      }
      throw err;
    }
    if (lastOpenProblem) {
      lastOpenProblem = '';
      log?.info(`modbus-rtu: ${where} is open again (${settingsLabel(settings)})`);
    } else {
      log?.debug(`modbus-rtu: opened ${where} at ${settingsLabel(settings)}`);
    }
    return port;
  }

  /** Throw away received bytes the system still holds (tcflush). Never fatal. */
  const flush = (p) => new Promise((resolve) => {
    if (typeof p.flush !== 'function') { resolve(undefined); return; }
    try { p.flush(() => resolve(undefined)); } catch { resolve(undefined); }
  });

  /**
   * One request and its reply on the open port.
   * @param {any} p
   * @param {any} job
   * @param {Buffer} request
   * @param {{req: Buffer, sentAt: number, at: number, retried: boolean}} [retryOf]  The unanswered
   *   request this one repeats.
   */
  async function exchange(p, job, request, retryOf, replyMs = timeoutMs) {
    const settings = job.settings;
    const unit = request[0];
    const isRead = request[1] <= 4;
    await flush(p);
    idleRx = EMPTY;
    const wait = frameGapMs(settings.baudRate) - (clock.now() - lastIoAt);
    if (wait > 0) await sleep(wait);
    if (port !== p) throw flagged(goneError(), { notSent: true });
    // The last moment a write can still be held back.
    if (!isRead && job.deadline !== undefined && clock.now() > job.deadline) throw expiredError();
    if (job.signal?.aborted) throw flagged(cancelledError(), { notSent: true });

    // The reply timeout counts silence, so the time the bytes themselves take is added: at 300
    // baud a request and its reply are on the wire for half a second.
    const wireMs = Math.ceil(((request.length + replyLength(request)) * 11 * 1000) / settings.baudRate);
    const quietMs = Math.max(20, frameGapMs(settings.baudRate) * 4);
    const sentAt = clock.now();
    if (retryOf) retryOf.retried = true;
    counters.transactions++;
    counters.inFlight++;
    counters.maxInFlight = Math.max(counters.maxInFlight, counters.inFlight);
    let sawEcho = false;
    /** The unit answered (a reply or an exception): what that says about echo and about what it owes. */
    const answered = (intact) => {
      // Seen once, an echo is this adapter's nature until the port is lost: one echo that came
      // back damaged must not make the next write trust a single copy. A read can say "it
      // echoes" at any time, and "it does not" only while nothing is known.
      if (isRead) { if (sawEcho) echo = true; else if (echo === null) echo = false; }
      if (intact) heard.set(unit, clock.now());
      const u = owed.get(unit);
      if (retryOf && u && u.out.includes(retryOf)) {
        // Two requests went out and one reply came back, so one may still be on its way — and
        // nothing says when: a slow unit is not evenly slow. The unit stays closed until that
        // reply has been seen (and thrown away) or a full quarantine has passed; its other
        // requests wait for that instead of failing.
        u.soft = true;
        u.softUntil = clock.now() + quarantineMs;
      }
    };
    try {
      const frame = await new Promise((resolve, reject) => {
        let rx = EMPTY;
        let unread = 0; // bytes that are neither our own echo nor another unit's late reply
        let done = false;
        let timer = null;
        let quiet = null;
        const finish = (fn, v) => {
          if (done) return;
          done = true;
          if (timer) clock.clearTimeout(timer);
          if (quiet) clock.clearTimeout(quiet);
          current = null;
          fn(v);
        };
        const damaged = () => new DriverError(`damaged reply on ${where}`, { reason: MODBUS_RTU_REASONS.crc, code: 'crc' });
        current = {
          onData(chunk) {
            rx = isRead ? takeLate(Buffer.concat([rx, chunk]), unit) : takeLate(Buffer.concat([rx, chunk]), -1, unit);
            if (rx.length > RX_MAX) rx = rx.subarray(rx.length - RX_MAX);
            const arriving = echo !== false && rx.length < request.length && request.subarray(0, rx.length).equals(rx);
            let r;
            if (isRead) {
              // Our own request, wherever it sits in what came back, is the adapter's echo.
              const at = rx.indexOf(request);
              if (at !== -1) sawEcho = true;
              const view = at === -1 ? rx : rx.subarray(at + request.length);
              unread = arriving ? 0 : view.length;
              r = findReply(view, request);
            } else if (echo === false) {
              unread = rx.length;
              r = findReply(rx, request);
            } else {
              // An echoing adapter: the first copy of the frame is our own, only a second one is
              // the unit's. An exception differs from the request and counts wherever it is.
              const first = findReply(rx, request);
              if (first.kind === 'reply') {
                const view = rx.subarray(first.end);
                unread = view.length;
                r = findReply(view, request);
              } else {
                unread = arriving ? 0 : rx.length;
                r = first.kind === 'exception' ? first : { kind: 'pending', damaged: false };
              }
            }
            if (r.kind === 'reply') { finish(resolve, r.frame); return; }
            if (r.kind === 'exception') {
              const err = new Error(`modbus exception ${r.code}`);
              /** @type {any} */ (err).modbusCode = r.code;
              finish(reject, err);
              return;
            }
            // A whole frame's worth arrived and its CRC is wrong: give the line a moment in case
            // the real frame follows, then say so, rather than sit out the full timeout.
            if (quiet) { clock.clearTimeout(quiet); quiet = null; }
            if (r.damaged) quiet = clock.setTimeout(() => finish(reject, damaged()), quietMs);
          },
          fail(err) { finish(reject, err); },
        };
        timer = clock.setTimeout(() => {
          const err = unread > 0 ? damaged() : new DriverError(`no reply on ${where}`, { reason: MODBUS_RTU_REASONS.timeout, code: 'timeout' });
          finish(reject, flagged(err, { unanswered: true }));
        }, replyMs + wireMs);
        try {
          p.write(request, (err) => {
            if (!err) return;
            const failed = portError(err, 'cannot write to');
            drop(p, true);
            finish(reject, failed);
          });
        } catch (err) {
          const failed = portError(err, 'cannot write to');
          drop(p, true);
          finish(reject, failed);
        }
      });
      answered(true);
      return frame;
    } catch (err) {
      if (err?.modbusCode !== undefined) answered(false);
      else if (err?.unanswered) {
        // The whole timeout passed without a reply: it may still come, shaped exactly like the
        // answer to this unit's next request.
        if (isRead && sawEcho) echo = true;
        const u = owed.get(unit) ?? { out: [], soft: false, softUntil: 0 };
        u.out.push({ req: request, sentAt, at: clock.now(), retried: false });
        owed.set(unit, u);
      }
      // Whatever is still arriving belongs to a request we have given up on.
      if ((err?.code === 'timeout' || err?.code === 'crc') && port === p) await flush(p);
      throw err;
    } finally {
      counters.inFlight--;
      lastIoAt = clock.now();
    }
  }

  async function transact(job) {
    if (job.signal?.aborted) throw flagged(cancelledError(), { notSent: true });
    if (job.deadline !== undefined && clock.now() > job.deadline) throw expiredError();
    const opened = () => ensureOpen(job.settings).catch((err) => { throw flagged(err, { notSent: true }); });
    let p = await opened();
    if (!job.request) return undefined; // "can the port be opened" only
    const request = job.request;
    const unit = request[0];
    let g = gate(request, clock.now(), job.write);
    while (g.waitUntil !== undefined) { // normally waited out in the queue; here only if it began meanwhile
      await nap(Math.max(1, Math.min(g.waitUntil, job.deadline ?? Infinity) - clock.now()));
      if (closed) throw new DriverError(`${where} closed`, { code: 'closed' });
      if (job.deadline !== undefined && clock.now() > job.deadline) throw expiredError();
      g = gate(request, clock.now(), job.write);
    }
    if (g.refuse) {
      throw flagged(new DriverError(`unit ${unit} on ${where} has not answered an earlier request`, { reason: MODBUS_RTU_REASONS.timeout, code: 'timeout' }), { quarantined: true, notSent: true });
    }
    if (port !== p) p = await opened();

    if (job.write && echo === null) {
      // The acknowledgement of a write is the request itself, and so is an adapter's echo: one
      // copy proves nothing while it is not known whether this adapter echoes. A read of the
      // same register settles it (its reply differs from the request) and shows the unit is there.
      const pre = readRequest(unit, request[1] === 5 ? 1 : 3, request.readUInt16BE(2), 1);
      try {
        await exchange(p, { settings: job.settings, signal: job.signal }, pre, undefined, writeWaitMs);
      } catch (err) {
        if (err?.modbusCode === undefined) {
          if (err?.code === 'timeout' || err?.code === 'crc') {
            throw flagged(new DriverError(`unit ${unit} on ${where} did not answer a read before the write`, { reason: err.reason, code: err.code }), { notSent: true });
          }
          throw flagged(err, { notSent: true });
        }
      }
      if (echo === null) throw flagged(new DriverError(`unit ${unit} on ${where} did not answer a read before the write`, { reason: MODBUS_RTU_REASONS.timeout, code: 'timeout' }), { notSent: true });
      if (port !== p) throw flagged(goneError(), { notSent: true });
    }
    return exchange(p, job, request, g.retryOf, job.write ? writeWaitMs : timeoutMs);
  }

  /** The next job to run: its index, or how long until one can. */
  function pick(now) {
    let firstWrite = -1;
    let firstRead = -1;
    let earliest = Infinity;
    for (const unit of [...owed.keys()]) owing(unit, now);
    for (let i = 0; i < queue.length; i++) {
      const j = queue[i];
      const overdue = j.deadline !== undefined && now > j.deadline;
      if (j.request && !j.signal?.aborted && !overdue) {
        // This unit's job has to wait for a reply that is still due: the rest of the line goes on.
        const g = owed.has(j.request[0]) ? gate(j.request, now, j.write) : null;
        if (g?.waitUntil !== undefined) {
          earliest = Math.min(earliest, g.waitUntil, j.deadline ?? Infinity);
          continue;
        }
      }
      if (j.write) { if (firstWrite === -1) firstWrite = i; } else if (firstRead === -1) firstRead = i;
    }
    // A write goes ahead of the reads that are waiting, but never two in a row past a read.
    if (firstWrite !== -1 && !(lastWasWrite && firstRead !== -1)) return { index: firstWrite };
    if (firstRead !== -1) return { index: firstRead };
    if (firstWrite !== -1) return { index: firstWrite };
    return { waitMs: Math.max(1, earliest - now) };
  }

  async function pump() {
    if (running) return;
    running = true;
    while (queue.length && !closed) {
      const next = pick(clock.now());
      if (next.index === undefined) { await nap(next.waitMs); continue; }
      const [job] = queue.splice(next.index, 1);
      lastWasWrite = Boolean(job.write);
      try {
        job.resolve(await transact(job));
      } catch (err) {
        job.reject(err);
      }
    }
    running = false;
  }

  return {
    path,
    name,
    where,
    timeoutMs,
    quarantineMs,
    /** How long after it was received a write may still be sent (see WRITE_REPLY_MAX_MS). */
    writeDeadlineMs,
    /** When `unit` last sent an intact reply on this bus (clock time), or undefined: shared by every device on that unit id. */
    heardAt: (unit) => heard.get(unit),
    /**
     * Queue one transaction.
     * @param {{settings: BusSettings, request?: Buffer, signal?: AbortSignal, write?: boolean, deadline?: number}} job
     *   Without `request` the port is only opened. `write` marks an FC05/06 request: it goes
     *   ahead of queued reads (a command should not wait behind a round of polling), is checked
     *   against `deadline` (clock time) just before it is sent, and is refused when
     *   MAX_QUEUED_WRITES are already waiting.
     * @returns {Promise<Buffer|undefined>}
     */
    request(job) {
      if (closed) return Promise.reject(new DriverError(`${where} closed`, { code: 'closed' }));
      if (job.write && queue.filter((q) => q.write).length >= MAX_QUEUED_WRITES) {
        return Promise.reject(flagged(new DriverError(`${MAX_QUEUED_WRITES} writes are already waiting on ${where}`, { code: 'busy' }), { notSent: true }));
      }
      return new Promise((resolve, reject) => {
        queue.push({ ...job, resolve, reject });
        // A job that waits for a unit is let go the moment it is aborted, not at the next wake-up.
        job.signal?.addEventListener?.('abort', wake, { once: true });
        wake();
        pump();
      });
    },
    /** For tests and `status`: how busy the bus has been. */
    stats: () => ({
      ...counters, queued: queue.length, open: Boolean(port && port.isOpen !== false), settings: openSettings ? { ...openSettings } : null,
      echo, quarantined: [...owed.keys()],
    }),
    async close() {
      if (closed) return;
      closed = true;
      const gone = new DriverError(`${where} closed`, { code: 'closed' });
      for (const job of queue.splice(0)) job.reject(gone);
      current?.fail(gone);
      wake();
      await drop(port);
    },
  };
}

/**
 * The `serial` section, checked, with what is wrong logged once — at gateway start when the
 * registry calls `fromConfig`, else when the driver is created. Log lines say port names only:
 * the gateway's log can be read from the platform (debug report, live tail), a path cannot.
 */
function checkSection(options, { log, load, platform }) {
  const section = readSerialSection(options, { platform });
  for (const p of section.problems) log?.error(`modbus-rtu: ${p}; that port is not used`);
  for (const n of section.notes) log?.warn(`modbus-rtu: ${n}`);
  let unavailable = null;
  if (section.ports.length) {
    try {
      load();
      log?.info(`modbus-rtu: serial port${section.ports.length === 1 ? '' : 's'} set up: ${section.ports.map((p) => p.name).join(', ')}`);
    } catch (err) {
      unavailable = err instanceof DriverError ? err : new DriverError(String(err?.message ?? err), { reason: R.unavailable, code: 'unavailable' });
      log?.error(`modbus-rtu: ${unavailable.message}: RS-485 devices report ${R.unavailable}. Reinstall synacl-gateway without --omit=optional, or use the installer from synacl.com`);
    }
  }
  return { ports: section.ports, unavailable };
}

/** A tag the unit ignores is asked again next round, then after a minute, then every five. */
const IGNORED_TAG_BACKOFF_MS = [0, 60_000, 300_000];

/**
 * Build the modbus-rtu driver.
 * @param {{load?: () => {SerialPort: any}, platform?: string, writeDeadlineMs?: number, ignoredTagBackoffMs?: number[]}} [deps]
 *   `load` returns the serial library; tests pass one whose SerialPort is a simulated bus, and
 *   shorten the two waits.
 */
export function createModbusRtuDriver({ load = loadSerialLibrary, platform = process.platform, writeDeadlineMs, ignoredTagBackoffMs = IGNORED_TAG_BACKOFF_MS } = {}) {
  return defineDriver({
    apiVersion: 1,
    name: 'modbus-rtu',
    protocols: ['rs485'],
    capabilities: { modbusFormats: true },

    /**
     * Called by the driver registry at gateway start (built-ins only): `rs485` is listed in the
     * capability report only when config.json names at least one serial port and the serial
     * library loads, with the port names as `sensorModels.rs485`.
     * @param {Object} options  The `serial` section.
     * @param {{log?: import('../core/types.js').Logger}} [opts]
     */
    fromConfig(options, { log } = {}) {
      const checked = checkSection(options, { log, load, platform });
      const advertise = checked.ports.length > 0 && !checked.unavailable;
      return {
        advertise,
        capabilities: advertise ? { modbusFormats: true, sensorModels: { rs485: checked.ports.map((p) => p.name) } } : { modbusFormats: true },
        options: { ...options, [CHECKED]: checked },
      };
    },

    /** @param {DriverContext} ctx */
    create(ctx) {
      const { log, clock } = ctx;
      const checked = ctx.options?.[CHECKED] ?? checkSection(ctx.options, { log, load, platform });
      /** @type {Map<string, {bus: ReturnType<typeof createRtuBus>, refs: number}>} by device path */
      const buses = new Map();

      function busFor(portCfg) {
        let entry = buses.get(portCfg.path);
        if (!entry) {
          entry = { bus: createRtuBus({ path: portCfg.path, name: portCfg.name, timeoutMs: portCfg.timeoutMs, clock, log, load, platform }), refs: 0 };
          buses.set(portCfg.path, entry);
        }
        entry.refs++;
        return entry.bus;
      }

      /** Which configured port a device means, or why none. */
      function resolvePort(conn) {
        const asked = conn.serialPort;
        const names = checked.ports.map((p) => p.name);
        if (!checked.ports.length) return { problem: R.noPort, detail: 'no serial port is set up on this gateway (run "sgw serial add <path>")' };
        if (asked !== undefined && asked !== null && asked !== '') {
          // The name came from the platform: only repeat it when it is shaped like one.
          const wanted = typeof asked === 'string' ? asked.trim() : null;
          const found = wanted === null ? undefined : checked.ports.find((p) => p.name === wanted);
          const said = wanted !== null && /^[a-z0-9_-]{1,32}$/.test(wanted) ? `"${wanted}"` : 'a name';
          return found ? { port: found } : { problem: R.noPort, detail: `it asks for serial port ${said}, which is not set up here (set up: ${names.join(', ')})` };
        }
        if (checked.ports.length === 1) return { port: checked.ports[0] };
        return { problem: R.noPort, detail: `this gateway has ${names.length} serial ports (${names.join(', ')}) and the device does not say which` };
      }

      /**
       * Describe a failed transaction.
       * @returns {{kind: 'exception'|'timeout'|'crc'|'port'|'cancelled'|'other', reason: string}}
       */
      function classify(err, label) {
        if (err?.modbusCode !== undefined) return { kind: 'exception', reason: `modbus exception ${err.modbusCode} (${exceptionName(err.modbusCode)}) at ${label}` };
        if (err instanceof DriverError) {
          if (err.code === 'timeout') return { kind: 'timeout', reason: MODBUS_RTU_REASONS.timeout };
          if (err.code === 'crc') return { kind: 'crc', reason: MODBUS_RTU_REASONS.crc };
          if (err.code === 'port' || err.code === 'unavailable') return { kind: 'port', reason: err.reason };
          if (err.code === 'cancelled' || err.code === 'closed') return { kind: 'cancelled', reason: 'read cancelled' };
        }
        return { kind: 'other', reason: `${label}: ${err?.message || String(err)}`.slice(0, 128) };
      }

      /** @param {any} h @param {TagSpec} tag @param {AbortSignal} [signal] */
      async function readTag(h, tag, signal) {
        const table = TABLES.get(tag.registerType);
        if (!table) throw new DriverError(`unknown register type ${shown(tag.registerType, 24)}`, { code: 'config' });
        const fc = table.read;
        const bits = fc <= 2;
        const count = bits ? 1 : wordCount(tag.mbFormat);
        const addr = tag.mbAddress ?? 0;
        if (!Number.isInteger(addr) || addr < 0 || addr + count - 1 > 65535) {
          throw new DriverError(`address ${shown(addr, 24)} is outside 0..65535`, { code: 'config' });
        }
        const frame = await h.bus.request({ settings: h.settings, request: readRequest(h.unitId, fc, addr, count), signal });
        if (bits) return replyBits(frame, 1)[0];
        const words = replyWords(frame);
        return decodeWords(words[0], words[1], tag.mbFormat, tag.mbWordOrder);
      }

      const who = (h) => `modbus-rtu: ${h.bus ? `${h.bus.where} unit ${h.unitId}` : 'no port'} (device ${h.id})`;
      /** Log on change only: a device that stays down must not write a line every interval. */
      function note(h, summary, failedMessage, okMessage) {
        if (summary === h.lastSummary) return;
        if (failedMessage) log.warn(`${who(h)}: ${failedMessage}`);
        else if (h.lastSummary) log.info(`${who(h)}: ${okMessage}`);
        h.lastSummary = summary;
      }

      return {
        /** @param {DeviceSpec} device */
        async open(device) {
          const conn = device.conn && typeof device.conn === 'object' ? device.conn : {};
          const h = {
            id: device.id, bus: null, unitId: 1, settings: null, problem: null, closed: false, lastSummary: '',
            /** The unit said nothing at all in the last round that asked it. */
            silent: false,
            /** Tags that got no answer while the unit answered others. @type {Map<string, {fails: number, nextAt: number}>} */
            ignored: new Map(),
          };
          const fail = (reason, detail) => { h.problem = { reason: String(reason).slice(0, 128), detail }; return h; };

          // A device that cannot work still opens: every read then says why, in the device's
          // status, instead of the gateway retrying an open that can only fail the same way.
          const unitId = unitIdOf(conn.modbusId);
          // 0 is the broadcast address: every unit on the line would act on a write and none replies.
          if (!(unitId >= 1 && unitId <= 247)) return fail(`modbusId ${shown(conn.modbusId ?? null, 24)} is not a unit id (1..247)`, 'the unit id must be a whole number from 1 to 247');
          h.unitId = unitId;
          const s = busSettings(conn);
          if (!s.ok) return fail(R.badSettings, s.why);
          h.settings = s.settings;
          const resolved = resolvePort(conn);
          if (!resolved.port) return fail(resolved.problem, resolved.detail);
          h.bus = busFor(resolved.port);
          return h;
        },

        /**
         * @param {any} h
         * @param {TagSpec[]} tags
         * @param {{reason?: 'interval'|'once', signal?: AbortSignal}} [opts]
         * @returns {Promise<ReadResult>}
         */
        async read(h, tags, { signal, reason: why } = {}) {
          if (h.closed) return { values: {}, reachable: false, reason: 'device closed' };
          if (h.problem) {
            note(h, h.problem.reason, `${h.problem.detail} (${h.problem.reason})`, '');
            const errors = Object.fromEntries(tags.map((t) => [t.name, h.problem.reason]));
            return { values: {}, reachable: false, reason: h.problem.reason, ...(tags.length ? { errors } : {}) };
          }
          const TIMEOUT = MODBUS_RTU_REASONS.timeout;
          const values = {};
          const errors = {};
          let answered = 0;
          /** Tags the unit refused with an exception: no value, but it is there. */
          let refused = 0;
          let portFailure = null;
          /** Tags that were asked and got no intact answer this round, and the reason of the first. */
          let unanswered = 0;
          let unansweredReason = null;
          /** The unit owes a late reply: nothing may be asked of it (the bus says so at once). */
          let quarantined = false;
          let firstException = null;
          let firstOther = null;
          const timedOut = [];
          const answeredTags = [];

          if (tags.length === 0) {
            // Nothing to read, but reachability still means something: does the port open?
            try {
              await h.bus.request({ settings: h.settings, signal });
              return { values, reachable: true };
            } catch (err) {
              return { values, reachable: false, reason: classify(err, h.bus.where).reason };
            }
          }

          // A tag the unit ignored before goes last and gets one attempt, and after two rounds
          // of that only now and then: every unanswered request closes the unit for a while.
          const startedAt = clock.now();
          // (A tag someone asked for by hand, "read now", is asked.)
          const first = [];
          const last = [];
          let notAsked = 0;
          for (const tag of tags) {
            const ig = h.ignored.get(tag.name);
            if (!ig) first.push(tag);
            else if (startedAt >= ig.nextAt || why === 'once') last.push(tag);
            else { errors[tag.name] = TIMEOUT; notAsked++; }
          }

          for (const tag of [...first, ...last]) {
            if (signal?.aborted) { errors[tag.name] = 'read cancelled'; continue; }
            if (portFailure) { errors[tag.name] = portFailure; continue; }
            if (quarantined) { errors[tag.name] = TIMEOUT; continue; }
            // Two tags without an answer: the unit is gone, not one register. Stop holding the line.
            if (unanswered >= 2) { errors[tag.name] = 'skipped: the device did not answer earlier tags'; continue; }
            const label = labelOf(tag.registerType, tag.mbAddress ?? 0);
            // One retry — but not for a unit that said nothing last round, not for a tag it
            // ignored before, and not once another tag went unanswered this round.
            const attempts = h.silent || h.ignored.has(tag.name) || unanswered > 0 ? 1 : 2;
            let lastErr;
            for (let attempt = 0; attempt < attempts; attempt++) {
              try {
                const v = await readTag(h, tag, signal);
                answered++;
                answeredTags.push(tag.name);
                lastErr = undefined;
                if (v === undefined) errors[tag.name] = `${label}: ${shown(tag.mbFormat, 12)} value is not a finite number (NaN or infinity)`;
                else values[tag.name] = v;
                break;
              } catch (err) {
                lastErr = err;
                if (err?.quarantined) break;
                const kind = err instanceof DriverError && err.code === 'config' ? 'config' : classify(err, label).kind;
                // One retry for silence or a damaged reply — not for answers that would repeat
                // themselves (an exception, bad config) or when the port itself failed.
                if (kind !== 'timeout' && kind !== 'crc' && kind !== 'other') break;
                if (signal?.aborted) break;
              }
            }
            if (lastErr === undefined) continue;
            if (lastErr instanceof DriverError && lastErr.code === 'config') {
              errors[tag.name] = `${label}: ${lastErr.message}`;
              firstOther ??= errors[tag.name];
              continue;
            }
            const c = classify(lastErr, label);
            errors[tag.name] = c.reason;
            if (lastErr.quarantined) quarantined = true;
            else if (c.kind === 'port') portFailure = c.reason;
            else if (c.kind === 'timeout' || c.kind === 'crc') {
              unanswered++;
              unansweredReason ??= c.reason;
              if (c.kind === 'timeout') timedOut.push(tag.name);
            } else if (c.kind === 'exception') {
              refused++;
              answeredTags.push(tag.name);
              firstException ??= c.reason;
            } else if (c.kind !== 'cancelled') firstOther ??= c.reason;
          }

          const heard = answered + refused;
          const asked = heard + unanswered > 0;
          if (asked && why === 'once') {
            // One tag read by hand says too little about the unit to change how it is polled.
            for (const name of answeredTags) h.ignored.delete(name);
          } else if (asked) {
            h.silent = heard === 0 && unansweredReason === TIMEOUT;
            for (const name of answeredTags) h.ignored.delete(name);
            if (heard === 0) h.ignored.clear(); // the unit is silent, not one register
            else {
              const now = clock.now();
              for (const name of timedOut) {
                const fails = (h.ignored.get(name)?.fails ?? 0) + 1;
                if (fails === 2) log.warn(`${who(h)}: tag ${shown(name, 48)} gets no answer while the unit answers its other tags. Its register may not exist on this device; it is asked again in a minute, then every five`);
                h.ignored.set(name, { fails, nextAt: now + ignoredTagBackoffMs[Math.min(fails, ignoredTagBackoffMs.length) - 1] });
              }
            }
          }
          // A round in which nothing could be asked because the unit owes a late reply says
          // nothing new about it: it stays as reachable as the last round that asked found it.
          const held = !asked && (quarantined || notAsked > 0) && !portFailure && !signal?.aborted;
          // What is known is the unit's, not this device's: another device on the same unit id may
          // be the one that asks. Heard within one quarantine (and the round that led to it): there.
          const heardAt = held ? h.bus.heardAt(h.unitId) : undefined;
          const reachable = held ? heardAt !== undefined && clock.now() - heardAt <= h.bus.quarantineMs + 3 * h.bus.timeoutMs : answered > 0;
          /** @type {ReadResult} */
          const res = { values, reachable };
          if (!reachable) res.reason = portFailure ?? unansweredReason ?? (quarantined || notAsked ? TIMEOUT : null) ?? firstException ?? firstOther ?? 'no tag could be read';
          const failed = Object.keys(errors);
          if (failed.length) res.errors = errors;
          // A read cut short by its deadline, or one that could not ask, says nothing about the
          // device: do not log it as a change.
          if (!signal?.aborted && !held) {
            const summary = failed.length ? `${failed.length}/${tags.length} tags failed (${errors[failed[0]]})` : 'ok';
            note(h, summary, failed.length ? summary : '', `all ${tags.length} tags read again`);
          }
          return res;
        },

        /**
         * @param {any} h
         * @param {WriteOp} op
         * @param {{signal?: AbortSignal}} [opts]  The core passes none today; honoured if it does.
         * @returns {Promise<WriteResult>}
         */
        async write(h, op, { signal } = {}) {
          const received = clock.now();
          if (h.closed) return { ok: false, error: 'device closed' };
          if (op?.kind !== 'modbus') return { ok: false, error: 'actuator writes are not supported for protocol "rs485"' };
          if (h.problem) return { ok: false, error: `${h.problem.reason}: ${h.problem.detail}`.slice(0, 256) };
          const addr = op.address;
          if (!Number.isInteger(addr) || addr < 0 || addr > 65535) return { ok: false, error: `address ${shown(addr, 24)} is outside 0..65535` };
          const table = TABLES.get(op.registerType);
          if (!table) return { ok: false, error: `register type ${shown(op.registerType, 24)} cannot be written; only coil and holding can` };
          if (!table.write) return { ok: false, error: `${op.registerType} registers are read-only; only coil and holding can be written` };
          const label = registerLabel(op.registerType, addr);
          let request;
          let value;
          if (table.write === 5) {
            // On or off, said exactly: "any non-zero number" would switch a coil on for 0.0001.
            if (op.value === 1 || op.value === true) value = 1;
            else if (op.value === 0 || op.value === false) value = 0;
            else return { ok: false, error: `value ${shown(op.value, 24)} cannot be written to a coil: it must be 0 or 1` };
            request = writeRequest(h.unitId, 5, addr, value === 1); // FC05
          } else {
            if (typeof op.value !== 'number') return { ok: false, error: `value ${shown(op.value, 24)} cannot be written to a holding register: it must be an integer from -32768 to 65535` };
            const enc = encodeRegisterWrite(op.value);
            if (!enc.ok) return { ok: false, error: enc.error };
            value = op.value;
            request = writeRequest(h.unitId, 6, addr, enc.word); // FC06
          }
          // The port's NAME: this text is the write's result on the platform.
          const target = `unit ${h.unitId} on ${h.bus.where}`;
          const unsure = 'the write may or may not have been carried out';
          const within = writeDeadlineMs ?? h.bus.writeDeadlineMs;
          try {
            // Sent once. A write that timed out may still have been carried out, so it is never
            // repeated here: the platform shows the failure and a person decides.
            const frame = await h.bus.request({ settings: h.settings, request, write: true, deadline: received + within, signal });
            if (!frame.equals(request)) throw new DriverError(`the unit acknowledged something else than ${label}=${value}: ${unsure}`, { code: 'mismatch' });
            log.info(`modbus-rtu: wrote ${label}=${value} to ${target} (device ${h.id})`);
            return { ok: true, value };
          } catch (err) {
            const c = classify(err, label);
            const notSent = `${label}=${value} was not sent`;
            let error;
            if (err?.code === 'busy') error = `bus busy: ${err.message}; ${notSent}`;
            else if (err?.code === 'expired') error = `bus busy: ${h.bus.where} was not free within ${within / 1000} s; ${notSent}`;
            else if (err?.quarantined) error = `${target} has not answered earlier requests; ${notSent} (${c.reason})`;
            else if (err?.notSent && (c.kind === 'timeout' || c.kind === 'crc')) error = `${c.kind === 'timeout' ? 'no reply' : 'a damaged reply'} from ${target} to a read of ${label} made first; ${notSent} (${c.reason})`;
            else if (c.kind === 'timeout') error = `no reply from ${target} after writing ${label} (${c.reason}): ${unsure}`;
            else if (c.kind === 'crc') error = `a damaged reply from ${target} after writing ${label} (${c.reason}): ${unsure}`;
            else if (c.kind === 'port') error = `${c.reason}: ${serialReasonHelp(c.reason, { platform, path: h.bus.where })}; ${err?.notSent ? notSent : unsure}`;
            else if (c.kind === 'cancelled') error = `the gateway is closing this device${err?.notSent ? `; ${notSent}` : ''}`;
            else error = c.reason;
            log.warn(`modbus-rtu: write ${label}=${value} to ${target} failed: ${error}`);
            return { ok: false, error };
          }
        },

        async close(h) {
          if (!h || h.closed) return;
          h.closed = true;
          if (!h.bus) return;
          const entry = buses.get(h.bus.path);
          if (!entry || entry.bus !== h.bus) return;
          entry.refs--;
          if (entry.refs <= 0) {
            buses.delete(h.bus.path);
            await entry.bus.close();
          }
        },
      };
    },
  });
}

/** The built-in modbus-rtu driver. */
export const modbusRtuDriver = createModbusRtuDriver();
export default modbusRtuDriver;
