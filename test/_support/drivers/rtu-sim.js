// A simulated RS-485 line for the modbus-rtu tests: serial ports that exist or not, and Modbus
// RTU units behind them. `sim.load()` stands in for the serial library, so the driver opens,
// writes to, flushes and closes these ports exactly as it does real ones.
//
// The units build their replies with modbus-serial's CRC routine, not the driver's own, so the
// two sides of a test never share a framing mistake.
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';

const libCrc16 = createRequire(import.meta.url)('modbus-serial/utils/crc16');

/** Append the CRC (low byte first), computed by modbus-serial. */
export function sealFrame(body) {
  const out = Buffer.alloc(body.length + 2);
  Buffer.from(body).copy(out);
  out.writeUInt16LE(libCrc16(out.subarray(0, body.length)), body.length);
  return out;
}

/**
 * One unit on the line.
 * @param {{holding?: Object<number, number>, input?: Object<number, number>, coils?: Object<number, boolean>,
 *   discrete?: Object<number, boolean>, exceptions?: Object<string, number>, delayMs?: number,
 *   settings?: {baudRate?: number, dataBits?: number, stopBits?: number, parity?: string}}} [opts]
 *   `exceptions` maps "<fc>:<address>" to an exception code. `settings` are the bus settings the
 *   unit understands (any when omitted): asked at others, it hears noise and stays silent.
 */
export function createUnit({ holding = {}, input = {}, coils = {}, discrete = {}, exceptions = {}, delayMs = 0, settings } = {}) {
  const unit = {
    holding: { ...holding },
    input: { ...input },
    coils: { ...coils },
    discrete: { ...discrete },
    exceptions: { ...exceptions },
    delayMs,
    settings,
    /** Stay silent for this many requests (Infinity = dead). */
    silent: 0,
    /** Send this many replies with a wrong CRC. */
    corrupt: 0,
    /** Bytes sent ahead of the next reply (a line turning around). */
    noise: null,
    /** Cut each reply into chunks of this many bytes. */
    chunk: 0,
    requests: [],
    writes: [],
    /** The reply body (no unit, no CRC) for a request, or an exception code. */
    answer(fc, addr, n) {
      const ex = unit.exceptions[`${fc}:${addr}`];
      if (ex) return { exception: ex };
      if (fc === 1 || fc === 2) {
        const table = fc === 1 ? unit.coils : unit.discrete;
        const bytes = Buffer.alloc(Math.ceil(n / 8));
        for (let i = 0; i < n; i++) if (table[addr + i]) bytes[i >> 3] |= 1 << (i & 7);
        return { body: [fc, bytes.length, ...bytes] };
      }
      if (fc === 3 || fc === 4) {
        const table = fc === 3 ? unit.holding : unit.input;
        const out = [];
        for (let i = 0; i < n; i++) {
          if (table[addr + i] === undefined) return { exception: 2 };
          out.push((table[addr + i] >> 8) & 0xff, table[addr + i] & 0xff);
        }
        return { body: [fc, out.length, ...out] };
      }
      if (fc === 5) {
        unit.coils[addr] = n === 0xff00;
        unit.writes.push({ fc, addr, value: n === 0xff00 });
        return { body: [fc, addr >> 8, addr & 0xff, n >> 8, n & 0xff] };
      }
      if (fc === 6) {
        unit.holding[addr] = n;
        unit.writes.push({ fc, addr, value: n });
        return { body: [fc, addr >> 8, addr & 0xff, n >> 8, n & 0xff] };
      }
      return { exception: 1 };
    },
  };
  return unit;
}

const sameSettings = (want, got) => !want || Object.entries(want).every(([k, v]) => got[k] === v);

/** The simulated machine: its ports, and the library the driver loads. */
export function createRtuSim() {
  /** @type {Map<string, any>} */
  const ports = new Map();

  class SimSerialPort extends EventEmitter {
    constructor(options) {
      super();
      if (!options || typeof options.path !== 'string') throw new TypeError('"path" is not defined');
      this.settings = { baudRate: options.baudRate, dataBits: options.dataBits, stopBits: options.stopBits, parity: options.parity };
      this.path = options.path;
      this.isOpen = false;
    }

    open(cb) {
      const line = ports.get(this.path);
      setImmediate(() => {
        if (!line || !line.present) return cb(new Error(`Error: No such file or directory, cannot open ${this.path}`));
        if (line.openError) return cb(new Error(line.openError));
        if (line.holder) return cb(new Error('Error Resource temporarily unavailable Cannot lock port'));
        if (line.refuse?.(this.settings)) return cb(new Error(`Error: Invalid argument setting custom baud rate of ${this.settings.baudRate}`));
        line.holder = this;
        line.opens.push({ ...this.settings });
        this.isOpen = true;
        cb(null);
      });
    }

    close(cb) {
      const line = ports.get(this.path);
      if (!this.isOpen) return void setImmediate(() => cb?.(new Error('Port is not open')));
      this.isOpen = false;
      if (line?.holder === this) line.holder = null;
      setImmediate(() => { this.emit('close', null); cb?.(null); });
    }

    // tcflush: bytes the system holds and has not handed over yet are gone.
    flush(cb) {
      const line = ports.get(this.path);
      if (line) line.pendingRx = [];
      setImmediate(() => cb?.(null));
    }

    write(data, cb) {
      const line = ports.get(this.path);
      if (!this.isOpen || !line || line.holder !== this) return void setImmediate(() => cb?.(new Error('Port is not open')));
      if (line.writeError) return void setImmediate(() => cb?.(new Error(line.writeError)));
      const bytes = Buffer.from(data);
      // The line is busy from a request until its reply has been delivered (or a unit's delay
      // has passed in silence): a second request inside that window is a collision.
      if (line.busy) line.collisions++;
      const now = performance.now();
      // `idleMs`: how long the line had been silent, in both directions, when this went out.
      line.sent.push({ bytes, settings: { ...this.settings }, at: Date.now(), idleMs: line.lastByteAt === null ? Infinity : now - line.lastByteAt });
      line.lastByteAt = now;
      setImmediate(() => cb?.(null));
      const deliver = (buf) => {
        line.lastByteAt = performance.now();
        if (this.isOpen && line.holder === this) this.emit('data', buf);
      };
      // Bytes that were waiting in the system's buffer are read ahead of anything newer. A
      // driver that did not flush before asking gets them as if they were the reply.
      if (line.pendingRx.length) {
        const stale = Buffer.concat(line.pendingRx);
        line.pendingRx = [];
        setImmediate(() => deliver(stale));
      }
      if (line.echo) setImmediate(() => deliver(line.echoNoise ? Buffer.concat([Buffer.from(line.echoNoise), bytes]) : bytes));
      const unit = line.units.get(bytes[0]);
      if (!unit) return;
      const fc = bytes[1];
      const addr = bytes.readUInt16BE(2);
      const n = bytes.readUInt16BE(4);
      line.busy = true;
      const free = () => { line.busy = false; };
      if (!sameSettings(unit.settings, this.settings)) { setTimeout(free, unit.delayMs); return; }
      if (libCrc16(bytes.subarray(0, bytes.length - 2)) !== bytes.readUInt16LE(bytes.length - 2)) { setTimeout(free, unit.delayMs); return; }
      unit.requests.push({ fc, addr, n });
      if (unit.silent > 0) { unit.silent--; setTimeout(free, unit.delayMs); return; }
      const a = unit.answer(fc, addr, n);
      let frame = sealFrame(a.exception ? [bytes[0], fc | 0x80, a.exception] : [bytes[0], ...a.body]);
      if (unit.corrupt > 0) { unit.corrupt--; frame[frame.length - 1] ^= 0xff; }
      if (unit.noise) { frame = Buffer.concat([Buffer.from(unit.noise), frame]); unit.noise = null; }
      setTimeout(() => {
        free();
        if (unit.chunk > 0) for (let i = 0; i < frame.length; i += unit.chunk) deliver(frame.subarray(i, i + unit.chunk));
        else deliver(frame);
      }, unit.delayMs);
    }
  }

  const sim = {
    SimSerialPort,
    ports,
    /** How many times the library was asked for. */
    loads: 0,
    /**
     * Plug in a port.
     * @param {string} path
     * @param {Object<number, ReturnType<typeof createUnit>>} [units]  By unit id.
     */
    addPort(path, units = {}) {
      const line = {
        path, present: true, holder: null, openError: null, writeError: null, refuse: null, busy: false,
        /** The adapter hears itself: every request comes back, `echoNoise` bytes ahead of it. */
        echo: false, echoNoise: null,
        units: new Map(Object.entries(units).map(([id, u]) => [Number(id), u])),
        opens: [], sent: [], collisions: 0, lastByteAt: null,
        /** Received bytes the system holds that nobody has read: see `inject`. */
        pendingRx: [],
        /** Leave bytes in the system's receive buffer, as a reply that came when nobody listened. */
        inject(bytes) { line.pendingRx.push(Buffer.from(bytes)); },
      };
      ports.set(path, line);
      return line;
    },
    /** Pull the adapter out: the open port closes with a disconnect, and the path is gone. */
    unplug(path) {
      const line = ports.get(path);
      line.present = false;
      const held = line.holder;
      line.holder = null;
      line.busy = false;
      if (held) {
        held.isOpen = false;
        const err = new Error('Port disconnected');
        /** @type {any} */ (err).disconnected = true;
        held.emit('close', err);
      }
    },
    replug(path) { ports.get(path).present = true; },
    /** What the driver loads in place of `serialport`. */
    load: () => { sim.loads++; return { SerialPort: SimSerialPort }; },
  };
  return sim;
}
