// `modbus-rtu` driver — holding/input registers, coils and discrete inputs on serial Modbus RTU
// devices, through a USB-RS485 adapter. It serves the platform protocol `rs485`: the same device
// form, tags and catalog entries as on an ESP32 gateway.
//
// conn: {modbusId = 1, baudRate = 9600, dataBits = 8, stopBits = 1, parity = 0 (0 none · 1 even ·
//        2 odd), serialPort?, tickDuration (ms)}
// tag:  {mbAddress (0-based protocol address, used as-is), registerType, mbFormat, mbWordOrder}
// config.json: "serial": {"ports": {"main": {"path": "/dev/serial/by-id/usb-…", "timeoutMs": 1000}}}
//
// Which serial port is a LOCAL decision. config.json names the ports; a device can pick one of
// those names with `conn.serialPort` and otherwise gets the only one. Nothing the platform sends
// is ever used as a path, and `conn.port` (a TCP port left over from the shared form) is never read.
// With no port set up, `rs485` is left out of the capability report and a device configured
// earlier reads `serial/no_port`.
//
// One bus, one talker. A serial line carries one request at a time and RTU has no transaction
// id, so every port has ONE queue with one transaction in flight: the receive buffer is thrown
// away before each request, a reply is accepted only when unit, function, length and CRC match,
// and the 3.5-character silence between frames is kept. A unit that stays silent costs its
// device one reply timeout per round (two in the round it first goes silent), never the bus.
// A timeout or a damaged reply does not close the port; it is reopened only when it fails or
// disappears (retried on every read) or when the next device asks for other bus settings.
//
// Reads: holding → FC03, input → FC04, coil → FC01, discrete → FC02, one request per tag. Raw
// values are published; scale factor and offset are applied by the platform. A failed read
// leaves the value out. Writes: coil → FC05, holding → FC06, one item, never repeated on a
// timeout. There is no FC15/16, no broadcast (unit 0), no bus scan.
//
// Reasons: modbus/timeout · modbus/crc · modbus exception <n> (<name>) at <register> ·
//   serial/no_port · serial/port_missing · serial/permission_denied · serial/busy ·
//   serial/bad_settings · serial/unavailable · serial/error

import { defineDriver, DriverError } from './api.js';
import { wordCount, decodeWords, encodeRegisterWrite, exceptionName, registerLabel, READ_FUNCTION } from './modbus-codec.js';
import { findReply, frameGapMs, readRequest, replyBits, replyLength, replyWords, writeRequest } from './modbus-rtu-frame.js';
import { busSettings, loadSerialLibrary, readSerialSection, serialErrorReason, serialReasonHelp, settingsLabel, SERIAL_REASONS, SERIAL_TIMEOUT } from './serial-port.js';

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

const sameSettings = (a, b) => a && b && a.baudRate === b.baudRate && a.dataBits === b.dataBits && a.stopBits === b.stopBits && a.parity === b.parity;
const toInt = (v, fallback) => {
  if (v === undefined || v === null || v === '') return fallback;
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isInteger(n) ? n : NaN;
};

/**
 * One serial port as a Modbus RTU bus: a queue, one transaction in flight.
 *
 * `request()` resolves with the reply frame. It rejects with a DriverError whose `code` is
 * `timeout` (silence), `crc` (bytes arrived, no intact reply), `port` (the port could not be
 * opened or failed; `reason` is a `serial/…` one), `cancelled` or `closed` — or with an error
 * carrying `modbusCode` when the unit answered with an exception.
 *
 * @param {Object} o
 * @param {string} o.path  The device path, from config.json only.
 * @param {string} [o.name]  The port's configured name, for log lines.
 * @param {number} [o.timeoutMs]  Silence allowed after a request has gone out.
 * @param {import('../core/types.js').Clock} o.clock
 * @param {import('../core/types.js').Logger} [o.log]
 * @param {() => {SerialPort: any}} [o.load]  The serial library (tests pass a simulated one).
 * @param {string} [o.platform]
 */
export function createRtuBus({ path, name = '', timeoutMs = SERIAL_TIMEOUT.default, clock, log, load = loadSerialLibrary, platform = process.platform }) {
  const where = name ? `port "${name}" (${path})` : `port ${path}`;
  /** @type {Array<any>} */
  const queue = [];
  let running = false;
  let closed = false;
  /** @type {any} the open SerialPort, or null */
  let port = null;
  /** @type {BusSettings|null} */
  let openSettings = null;
  /** @type {{onData: (chunk: Buffer) => void, fail: (err: Error) => void} | null} */
  let current = null;
  let lastIoAt = 0;
  // An adapter that hears itself delivers every request back before the reply. Seen once on a
  // read (where the two cannot be confused), it is then expected on writes too — whose reply is
  // byte for byte the request, so without this a dead unit would look like it acknowledged.
  let echoes = false;
  let lastOpenProblem = '';
  let warnedMixed = false;
  // The request that last timed out, while it is still the latest thing sent. When the very
  // next transaction repeats it and is answered, the answer may be the LATE reply to the first
  // attempt — and then a second reply is still on its way, shaped exactly like the answer to
  // whatever is asked next. The line is held until that reply would have come and gone.
  // Only while that late reply could still come: one more timeout after the first ran out.
  /** @type {string|null} */
  let timedOutRequest = null;
  let timedOutAt = 0;
  let holdUntil = 0;
  const warnedSlow = new Set();
  const counters = { transactions: 0, opens: 0, maxInFlight: 0, inFlight: 0 };

  const portError = (err, what) => {
    if (err instanceof DriverError) return err;
    const reason = serialErrorReason(err, platform);
    const detail = String(err?.message ?? err).split('\n')[0].slice(0, 160);
    return new DriverError(`${what} ${where}: ${detail}`, { reason, code: 'port', cause: err });
  };
  const sleep = (ms) => new Promise((resolve) => { clock.setTimeout(resolve, ms); });

  /** Close `p` without waiting on a port that will not answer. */
  function drop(p) {
    if (!p) return Promise.resolve();
    if (port === p) { port = null; openSettings = null; echoes = false; }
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
      log?.debug(`modbus-rtu: ${where}: ${err?.message ?? err}`);
      const failed = portError(err, 'error on');
      drop(p);
      current?.fail(failed);
    });
    p.on('close', () => {
      if (port !== p) return; // we closed it ourselves
      port = null;
      openSettings = null;
      echoes = false;
      current?.fail(new DriverError(`${where} went away`, { reason: R.portMissing, code: 'port' }));
    });
    p.on('data', (chunk) => {
      if (port !== p) return;
      lastIoAt = clock.now();
      current?.onData(chunk); // bytes nobody asked for are dropped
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
    echoes = false;
    lastIoAt = clock.now();
    counters.opens++;
  }

  /** @param {BusSettings} settings */
  async function ensureOpen(settings) {
    if (closed) throw new DriverError(`${where} closed`, { code: 'closed' });
    if (port && port.isOpen !== false && sameSettings(openSettings, settings)) return port;
    if (port) {
      if (port.isOpen !== false && !sameSettings(openSettings, settings) && !warnedMixed) {
        warnedMixed = true;
        log?.warn(`modbus-rtu: devices on ${where} ask for different bus settings (${settingsLabel(/** @type {BusSettings} */ (openSettings))} and ${settingsLabel(settings)}); `
          + 'the port is reopened between them, which slows every read. Devices on one RS-485 line normally share one setting');
      }
      await drop(port);
    }
    try {
      await open(settings);
    } catch (err) {
      const reason = err?.reason ?? '';
      if (err?.code === 'port' && reason !== lastOpenProblem) {
        lastOpenProblem = reason;
        log?.warn(`modbus-rtu: ${err.message} (${reason}): ${serialReasonHelp(reason, { platform, path })}`);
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

  async function transact(job) {
    if (job.signal?.aborted) throw new DriverError('read cancelled', { code: 'cancelled' });
    const p = await ensureOpen(job.settings);
    if (!job.request) return undefined; // "can the port be opened" only
    const request = job.request;
    const held = holdUntil - clock.now();
    if (held > 0) await sleep(held);
    if (port !== p) throw new DriverError(`${where} went away`, { reason: R.portMissing, code: 'port' });
    await flush(p);
    const wait = frameGapMs(job.settings.baudRate) - (clock.now() - lastIoAt);
    if (wait > 0) await sleep(wait);
    if (port !== p) throw new DriverError(`${where} went away`, { reason: R.portMissing, code: 'port' });

    const isRead = request[1] <= 4;
    // The reply timeout counts silence, so the time the bytes themselves take is added: at 300
    // baud a request and its reply are on the wire for half a second.
    const wireMs = Math.ceil(((request.length + replyLength(request)) * 11 * 1000) / job.settings.baudRate);
    const quietMs = Math.max(20, frameGapMs(job.settings.baudRate) * 4);
    counters.transactions++;
    counters.inFlight++;
    counters.maxInFlight = Math.max(counters.maxInFlight, counters.inFlight);
    const repeatsTimedOut = timedOutRequest !== null && timedOutRequest === request.toString('hex') && clock.now() - timedOutAt <= timeoutMs + wireMs;
    timedOutRequest = null;
    try {
      const frame = await new Promise((resolve, reject) => {
        let rx = Buffer.alloc(0);
        let unread = 0; // bytes that are not our own echo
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
            rx = Buffer.concat([rx, chunk]);
            if (rx.length > RX_MAX) rx = rx.subarray(rx.length - RX_MAX);
            let view = rx;
            if (view.length >= request.length && view.subarray(0, request.length).equals(request)) {
              if (isRead) { echoes = true; view = view.subarray(request.length); } else if (echoes) view = view.subarray(request.length);
            } else if (echoes && request.subarray(0, view.length).equals(view)) {
              view = view.subarray(view.length); // the echo, still arriving
            }
            unread = view.length;
            const r = findReply(view, request);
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
          finish(reject, unread > 0 ? damaged() : new DriverError(`no reply on ${where}`, { reason: MODBUS_RTU_REASONS.timeout, code: 'timeout' }));
        }, timeoutMs + wireMs);
        try {
          p.write(request, (err) => {
            if (!err) return;
            const failed = portError(err, 'cannot write to');
            drop(p);
            finish(reject, failed);
          });
        } catch (err) {
          const failed = portError(err, 'cannot write to');
          drop(p);
          finish(reject, failed);
        }
      });
      if (repeatsTimedOut) {
        holdUntil = clock.now() + timeoutMs + wireMs + quietMs;
        if (!warnedSlow.has(request[0]) && warnedSlow.size < 64) {
          warnedSlow.add(request[0]);
          log?.warn(`modbus-rtu: unit ${request[0]} on ${where} answered only after a retry; if it is slower than the reply timeout (${timeoutMs} ms), `
            + `raise "timeoutMs" for this port in config.json. The line is held for one timeout after such a retry so a late reply cannot be taken for the next answer`);
        }
      }
      return frame;
    } catch (err) {
      if (err?.code === 'timeout') { timedOutRequest = request.toString('hex'); timedOutAt = clock.now(); }
      // Whatever is still arriving belongs to a request we have given up on.
      if ((err?.code === 'timeout' || err?.code === 'crc') && port === p) await flush(p);
      throw err;
    } finally {
      counters.inFlight--;
      lastIoAt = clock.now();
    }
  }

  async function pump() {
    if (running) return;
    running = true;
    while (queue.length) {
      const job = queue.shift();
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
    /**
     * Queue one transaction.
     * @param {{settings: BusSettings, request?: Buffer, signal?: AbortSignal, first?: boolean}} job
     *   Without `request` the port is only opened. `first` puts the job ahead of queued reads
     *   (writes: a command should not wait behind a round of polling).
     * @returns {Promise<Buffer|undefined>}
     */
    request(job) {
      if (closed) return Promise.reject(new DriverError(`${where} closed`, { code: 'closed' }));
      return new Promise((resolve, reject) => {
        const item = { ...job, resolve, reject };
        if (job.first) {
          const at = queue.findIndex((q) => !q.first);
          queue.splice(at === -1 ? queue.length : at, 0, item);
        } else queue.push(item);
        pump();
      });
    },
    /** For tests and `status`: how busy the bus has been. */
    stats: () => ({ ...counters, queued: queue.length, open: Boolean(port && port.isOpen !== false), settings: openSettings ? { ...openSettings } : null }),
    async close() {
      if (closed) return;
      closed = true;
      const gone = new DriverError(`${where} closed`, { code: 'closed' });
      for (const job of queue.splice(0)) job.reject(gone);
      current?.fail(gone);
      await drop(port);
    },
  };
}

/**
 * The `serial` section, checked, with what is wrong logged once — at gateway start when the
 * registry calls `fromConfig`, else when the driver is created.
 */
function checkSection(options, { log, load, platform }) {
  const section = readSerialSection(options, { platform });
  for (const p of section.problems) log?.error(`modbus-rtu: ${p}; that port is not used`);
  for (const n of section.notes) log?.warn(`modbus-rtu: ${n}`);
  let unavailable = null;
  if (section.ports.length) {
    try {
      load();
      log?.info(`modbus-rtu: serial port${section.ports.length === 1 ? '' : 's'} set up: ${section.ports.map((p) => `${p.name} (${p.path})`).join(', ')}`);
    } catch (err) {
      unavailable = err instanceof DriverError ? err : new DriverError(String(err?.message ?? err), { reason: R.unavailable, code: 'unavailable' });
      log?.error(`modbus-rtu: ${unavailable.message}: RS-485 devices report ${R.unavailable}. Reinstall synacl-gateway without --omit=optional, or use the installer from synacl.com`);
    }
  }
  return { ports: section.ports, unavailable };
}

/**
 * Build the modbus-rtu driver.
 * @param {{load?: () => {SerialPort: any}, platform?: string}} [deps]  `load` returns the serial
 *   library; tests pass one whose SerialPort is a simulated bus.
 */
export function createModbusRtuDriver({ load = loadSerialLibrary, platform = process.platform } = {}) {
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
        const wanted = typeof conn.serialPort === 'string' ? conn.serialPort.trim() : '';
        const names = checked.ports.map((p) => p.name);
        if (!checked.ports.length) return { problem: R.noPort, detail: 'no serial port is set up on this gateway (run "sgw serial add <path>")' };
        if (wanted) {
          const found = checked.ports.find((p) => p.name === wanted);
          // The name came from the platform: only repeat it when it is shaped like one.
          const shown = /^[a-z0-9_-]{1,32}$/.test(wanted) ? `"${wanted}"` : 'a name';
          return found ? { port: found } : { problem: R.noPort, detail: `it asks for serial port ${shown}, which is not set up here (set up: ${names.join(', ')})` };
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
        const fc = READ_FUNCTION[tag.registerType];
        if (!fc) throw new DriverError(`unknown register type "${String(tag.registerType).slice(0, 32)}"`, { code: 'config' });
        const bits = fc <= 2;
        const count = bits ? 1 : wordCount(tag.mbFormat);
        const addr = tag.mbAddress ?? 0;
        if (!Number.isInteger(addr) || addr < 0 || addr + count - 1 > 65535) {
          throw new DriverError(`address ${JSON.stringify(addr)} is outside 0..65535`, { code: 'config' });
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
          const h = { id: device.id, bus: null, unitId: 1, settings: null, problem: null, closed: false, lastSummary: '', silent: false };
          const fail = (reason, detail) => { h.problem = { reason: String(reason).slice(0, 128), detail }; return h; };

          // A device that cannot work still opens: every read then says why, in the device's
          // status, instead of the gateway retrying an open that can only fail the same way.
          const unitId = toInt(conn.modbusId, 1);
          // 0 is the broadcast address: every unit on the line would act on a write and none replies.
          if (!(unitId >= 1 && unitId <= 247)) return fail(`modbusId ${JSON.stringify(conn.modbusId ?? null).slice(0, 24)} is not a unit id (1..247)`, 'the unit id must be 1 to 247');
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
        async read(h, tags, { signal } = {}) {
          if (h.closed) return { values: {}, reachable: false, reason: 'device closed' };
          if (h.problem) {
            note(h, h.problem.reason, `${h.problem.detail} (${h.problem.reason})`, '');
            const errors = Object.fromEntries(tags.map((t) => [t.name, h.problem.reason]));
            return { values: {}, reachable: false, reason: h.problem.reason, ...(tags.length ? { errors } : {}) };
          }
          const values = {};
          const errors = {};
          let answered = 0;
          let portFailure = null;
          let gaveUp = null; // 'modbus/timeout' or 'modbus/crc' once a tag failed every attempt
          let firstException = null;
          let firstOther = null;

          if (tags.length === 0) {
            // Nothing to read, but reachability still means something: does the port open?
            try {
              await h.bus.request({ settings: h.settings, signal });
              return { values, reachable: true };
            } catch (err) {
              return { values, reachable: false, reason: classify(err, h.bus.where).reason };
            }
          }

          // A unit that said nothing at all last round gets one attempt per round, not two: it is
          // asked again every round anyway, and each attempt holds the line for a full timeout.
          const attempts = h.silent ? 1 : 2;
          for (const tag of tags) {
            if (signal?.aborted) { errors[tag.name] = 'read cancelled'; continue; }
            if (portFailure) { errors[tag.name] = portFailure; continue; }
            // A unit that let one tag fail twice will not answer the next: skipping keeps one
            // dead device from holding the shared line for tags × 2 × timeout.
            if (gaveUp) { errors[tag.name] = 'skipped: the device did not answer an earlier tag'; continue; }
            const label = registerLabel(tag.registerType, tag.mbAddress ?? 0);
            let lastErr;
            for (let attempt = 0; attempt < attempts; attempt++) {
              try {
                const v = await readTag(h, tag, signal);
                answered++;
                lastErr = undefined;
                if (v === undefined) errors[tag.name] = `${label}: ${tag.mbFormat} value is not a finite number (NaN or infinity)`;
                else values[tag.name] = v;
                break;
              } catch (err) {
                lastErr = err;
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
            if (c.kind === 'port') portFailure = c.reason;
            else if (c.kind === 'timeout' || c.kind === 'crc') gaveUp = c.reason;
            else if (c.kind === 'exception') firstException ??= c.reason;
            else if (c.kind !== 'cancelled') firstOther ??= c.reason;
          }

          const reachable = answered > 0;
          h.silent = !reachable && gaveUp === MODBUS_RTU_REASONS.timeout;
          /** @type {ReadResult} */
          const res = { values, reachable };
          if (!reachable) res.reason = portFailure ?? gaveUp ?? firstException ?? firstOther ?? 'no tag could be read';
          const failed = Object.keys(errors);
          if (failed.length) res.errors = errors;
          // A read cut short by its deadline says nothing about the device: do not log it as a change.
          if (!signal?.aborted) {
            const summary = failed.length ? `${failed.length}/${tags.length} tags failed (${errors[failed[0]]})` : 'ok';
            note(h, summary, failed.length ? summary : '', `all ${tags.length} tags read again`);
          }
          return res;
        },

        /**
         * @param {any} h
         * @param {WriteOp} op
         * @returns {Promise<WriteResult>}
         */
        async write(h, op) {
          if (h.closed) return { ok: false, error: 'device closed' };
          if (op?.kind !== 'modbus') return { ok: false, error: 'actuator writes are not supported for protocol "rs485"' };
          if (h.problem) return { ok: false, error: `${h.problem.reason}: ${h.problem.detail}`.slice(0, 256) };
          const addr = op.address;
          if (!Number.isInteger(addr) || addr < 0 || addr > 65535) return { ok: false, error: `address ${JSON.stringify(addr)} is outside 0..65535` };
          const label = registerLabel(op.registerType, addr);
          let request;
          let value;
          if (op.registerType === 'coil') {
            if (typeof op.value !== 'number' || !Number.isFinite(op.value)) return { ok: false, error: `value ${JSON.stringify(op.value)} is not a number` };
            value = op.value !== 0 ? 1 : 0;
            request = writeRequest(h.unitId, 5, addr, value === 1); // FC05
          } else if (op.registerType === 'holding') {
            const enc = encodeRegisterWrite(op.value);
            if (!enc.ok) return { ok: false, error: enc.error };
            value = op.value;
            request = writeRequest(h.unitId, 6, addr, enc.word); // FC06
          } else {
            return { ok: false, error: `${op.registerType} registers are read-only; only coil and holding can be written` };
          }
          const target = `${h.bus.where} unit ${h.unitId}`;
          try {
            // Sent once. A write that timed out may still have been carried out, so it is never
            // repeated here: the platform shows the failure and a person decides.
            const frame = await h.bus.request({ settings: h.settings, request, first: true });
            if (!frame.equals(request)) throw new DriverError(`the unit acknowledged something else than ${label}=${value}`, { code: 'mismatch' });
            log.info(`modbus-rtu: wrote ${label}=${value} on ${target} (device ${h.id})`);
            return { ok: true, value };
          } catch (err) {
            const c = classify(err, label);
            const error = c.kind === 'timeout' ? `no reply from ${target} writing ${label} (modbus/timeout)`
              : c.kind === 'crc' ? `a damaged reply from ${target} writing ${label} (modbus/crc): the write may or may not have been carried out`
                : c.kind === 'port' ? `${c.reason}: ${serialReasonHelp(c.reason, { platform, path: h.bus.path })}`
                  : c.kind === 'cancelled' ? 'the gateway is closing this device'
                    : c.reason;
            log.warn(`modbus-rtu: write ${label}=${value} on ${target} failed: ${error}`);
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
