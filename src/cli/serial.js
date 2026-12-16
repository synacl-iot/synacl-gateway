// `synacl-gateway serial` — set up the serial ports RS-485 devices are read through, and test a
// device on one before adding it in the app.
//
//   serial list                  the adapters on this machine, by their stable path
//   serial add <path> [--name]   name a port in config.json (the only place a path ever lives)
//   serial remove <name>
//   serial probe …               one Modbus RTU read, printed raw and decoded
//
// `probe` takes the flags the web Modbus RTU tester copies out ("Copy as sgw command"), so a
// reading that worked in the browser can be repeated here unchanged. It opens the port itself:
// stop the gateway first if it is using that port (one program per serial port).

/** @typedef {import('../core/types.js').CliIO} CliIO */

import { existsSync } from 'node:fs';
import { EXIT, UsageError, configPathFor, parseCommandArgs, readConfigFile } from './args.js';
import { createOutput, table } from './output.js';
import { realClock } from '../core/clock.js';
import { decodeWords, exceptionName, registerLabel } from '../drivers/modbus-codec.js';
import { readRequest, replyBits, replyWords, RTU_MAX_COUNT } from '../drivers/modbus-rtu-frame.js';
import {
  busSettings, findSerialPorts, isSerialPath, loadSerialLibrary, missingTtyGroup, readSerialSection, serialReasonHelp,
  settingsLabel, SERIAL_PORT_NAME_RE, SERIAL_REASONS, SERIAL_TIMEOUT,
} from '../drivers/serial-port.js';

export const USAGE = `Usage: synacl-gateway serial <list | add | remove | probe> [options]

Serial ports for RS-485 (Modbus RTU) devices, read through a USB-RS485 adapter.

  serial list
      The serial adapters on this machine, the path to use for each, and whether this user
      may open it.

  serial add <path> [--name <name>]
      Name a port in config.json (default name: main). Devices in the app are attached to a
      port by this name; the path stays on this machine. Restart the gateway afterwards.

  serial remove <name>
      Take a port out of config.json.

  serial probe [--port <name|path>] [--id 1] [--baud 9600] [--parity N] [--data-bits 8]
               [--stop-bits 1] [--fc 3] [--addr 0] [--count 1] [--timeout <ms>]
      Send one read to a device and print the reply, raw and decoded.
        --port       a name from config.json or a device path; may be left out when exactly
                     one port is set up, or exactly one adapter is plugged in
        --id         the device's unit id, 1-247
        --parity     N (none), E (even) or O (odd)
        --fc         1 coils · 2 discrete inputs · 3 holding registers · 4 input registers
        --addr       the 0-based protocol address (40001 in a manual is usually 0 here)
        --count      how many registers or bits
      Exit codes: 0 the device replied · 1 no reply, an exception, or the port could not be
      opened · 2 bad arguments

Options:
  --json              machine-readable output
  --config <path>     a config.json other than $SYNACL_GATEWAY_HOME/config.json
  -h, --help          show this help
`;

const R = SERIAL_REASONS;
const FC_TABLE = { 1: 'coil', 2: 'discrete', 3: 'holding', 4: 'input' };
const FC_NOUN = { 1: 'coil', 2: 'discrete input', 3: 'holding register', 4: 'input register' };
const hexBytes = (buf) => [...buf].map((b) => b.toString(16).padStart(2, '0').toUpperCase()).join(' ');
const plural = (n, noun) => `${n} ${noun}${n === 1 ? '' : 's'}`;

/** A whole number from a flag (decimal or 0x hex), or a UsageError naming the flag. */
function intFlag(values, flag, fallback, min, max) {
  const raw = values[flag];
  if (raw === undefined) return fallback;
  const n = /^\s*(0x[0-9a-f]+|\d+)\s*$/i.test(raw) ? Number(raw) : NaN;
  if (!Number.isInteger(n) || n < min || n > max) throw new UsageError(`--${flag} must be a whole number from ${min} to ${max}`);
  return n;
}

/**
 * @param {{load?: typeof loadSerialLibrary, platform?: string, clock?: import('../core/types.js').Clock,
 *   findPorts?: typeof findSerialPorts, exists?: (path: string) => boolean,
 *   missingGroup?: (path: string) => ({group: string} | null),
 *   writeConfig?: (path: string, doc: Object, opts: {home: string}) => void,
 *   createBus?: Function}} [deps]
 */
export function createSerialCommand(deps = {}) {
  const d = {
    load: loadSerialLibrary,
    platform: process.platform,
    clock: realClock,
    exists: existsSync,
    missingGroup: (path) => missingTtyGroup(path),
    writeConfig: async (path, doc, opts) => (await import('./init.js')).writeConfigAtomic(path, doc, opts),
    createBus: async (opts) => (await import('../drivers/modbus-rtu.js')).createRtuBus(opts),
    ...deps,
  };
  const findPorts = d.findPorts ?? (() => findSerialPorts({ platform: d.platform, load: d.load }));

  /** The ports config.json names (usable ones), or [] with no file. Never needs the identity. */
  function configured(io, configFlag) {
    const path = configPathFor(io.home, configFlag);
    const doc = readConfigFile(path);
    return { path, doc, ports: readSerialSection(doc?.serial, { platform: d.platform }).ports };
  }

  const accessHint = (path) => {
    if (d.platform !== 'linux') return 'this user may not open it';
    const g = d.missingGroup(path);
    return g ? `this user is not in the "${g.group}" group: sudo usermod -aG ${g.group} $USER, then log out and in again` : 'this user may not open it';
  };

  // ── list ──
  async function list(values, io, out) {
    const { ports: named } = configured(io, values.config);
    const found = await findPorts();
    const nameOf = (p) => named.find((n) => n.path === p.path || (p.device && n.path === p.device))?.name;
    if (out.json) {
      out.data({ ports: found.ports.map((p) => ({ ...p, ...(nameOf(p) ? { name: nameOf(p) } : {}) })), configured: named, ...(found.note ? { note: found.note } : {}) });
      return EXIT.OK;
    }
    if (!found.ports.length) {
      out.line('No serial adapters found.');
      if (found.note) out.line(`  (${found.note})`);
      out.line(d.platform === 'linux'
        ? 'Plug in the USB-RS485 adapter and run this again; `dmesg | tail` shows whether the system saw it.'
        : 'Plug in the USB-RS485 adapter (and install its driver if the system asks) and run this again.');
    } else {
      out.line(table([
        ['PATH', 'USB ID', 'ADAPTER', 'ACCESS', 'SET UP AS'],
        ...found.ports.map((p) => [
          p.path,
          p.vendorId && p.productId ? `${p.vendorId}:${p.productId}`.toLowerCase() : '—',
          [p.manufacturer, p.serialNumber].filter(Boolean).join(' ') || '—',
          p.canOpen === null ? 'not checked' : p.canOpen ? 'yes' : 'NO',
          nameOf(p) ?? '—',
        ]),
      ]));
      for (const p of found.ports) {
        if (p.device) out.line(`\n${p.path}\n  is ${p.device} today; this path stays the same when it is unplugged or the machine restarts.`);
        if (p.canOpen === false) out.line(`\n${p.device ?? p.path}: ${accessHint(p.device ?? p.path)}.`);
      }
      if (found.source === 'scan') out.line('\n(Found by looking in /dev: the system\'s own listing was not available.)');
      const free = found.ports.filter((p) => !nameOf(p));
      if (free.length) out.line(`\nTo use one: ${io.prog ?? 'synacl-gateway'} serial add ${free[0].path}`);
    }
    const gone = named.filter((n) => !found.ports.some((p) => p.path === n.path || p.device === n.path));
    for (const n of gone) out.line(`\nSet up as "${n.name}" but not found now: ${n.path}`);
    return EXIT.OK;
  }

  // ── add ──
  async function add(values, positionals, io, out) {
    if (positionals.length !== 1) throw new UsageError('serial add takes one path, e.g. serial add /dev/ttyUSB0 (see "serial list")');
    let path = positionals[0];
    const name = values.name ?? 'main';
    if (!SERIAL_PORT_NAME_RE.test(name)) throw new UsageError('--name must be 1-32 characters of a-z, 0-9, _ and - (lower case)');
    if (!isSerialPath(path, d.platform)) {
      throw new UsageError(d.platform === 'win32' ? 'the path must be a COM port, e.g. COM3 (see "serial list")' : 'the path must be absolute, e.g. /dev/ttyUSB0 (see "serial list")');
    }
    if (d.platform === 'win32') path = path.toUpperCase();

    // Store the path that stays the same across replugs and restarts, when the system has one.
    let via = null;
    if (d.platform === 'linux' && !path.startsWith('/dev/serial/')) {
      const stable = (await findPorts()).ports.find((p) => p.device === path);
      if (stable) { via = path; path = stable.path; }
    }

    const cfgPath = configPathFor(io.home, values.config);
    let doc = readConfigFile(cfgPath);
    if (!doc) {
      // A container configured by environment variables has no file yet: start one that holds
      // only this section. Anywhere else a missing file means the gateway was never set up.
      if (!io.env?.SYNACL_BROKER) {
        out.error(`no configuration at ${cfgPath}`, `Set the gateway up first: ${io.prog ?? 'synacl-gateway'} login (or init with the line from Gateways → Connection Info).`);
        return EXIT.RUNTIME;
      }
      doc = { schema: 1 };
    }
    const section = doc.serial && typeof doc.serial === 'object' && !Array.isArray(doc.serial) ? doc.serial : {};
    const ports = section.ports && typeof section.ports === 'object' && !Array.isArray(section.ports) ? section.ports : {};
    // The name is the user's: `constructor` must find a port of that name or nothing.
    const existing = Object.hasOwn(ports, name) ? ports[name] : undefined;
    if (existing && existing.path === path) {
      out.line(`Serial port "${name}" is already set to ${path}. Nothing changed.`);
      return EXIT.OK;
    }
    if (existing) {
      out.error(`serial port "${name}" is already set to ${String(existing.path).slice(0, 200)}`, `Remove it first (serial remove ${name}) or pick another --name.`);
      return EXIT.RUNTIME;
    }
    const other = Object.entries(ports).find(([, v]) => v && v.path === path);
    if (other) {
      out.error(`${path} is already set up as "${other[0]}"`, 'One adapter is one port: attach devices to that name.');
      return EXIT.RUNTIME;
    }
    const next = { ...doc, serial: { ...section, ports: { ...ports, [name]: { path } } } };
    try {
      await d.writeConfig(cfgPath, next, { home: io.home });
    } catch (err) {
      out.error(`cannot write ${cfgPath} (${err?.code ?? 'error'})`);
      return EXIT.RUNTIME;
    }

    const warnings = [];
    if (d.platform !== 'win32') {
      if (!d.exists(path)) warnings.push(`${path} is not there right now: is the adapter plugged in?`);
      else if (d.platform === 'linux' && d.missingGroup(path)) warnings.push(`${accessHint(path)}. Until then RS-485 devices report ${R.permissionDenied}.`);
    }
    const names = Object.keys(next.serial.ports);
    if (out.json) {
      out.data({ name, path, ...(via ? { given: via } : {}), ports: names, config: cfgPath, warnings });
    } else {
      out.line(`Saved serial port "${name}" → ${path}`);
      if (via) out.line(`  (${via} today: the saved path stays the same when the adapter is unplugged or the machine restarts)`);
      out.line(`  in ${cfgPath}`);
      if (d.platform === 'linux') {
        out.line('\nRestart the gateway to use it:');
        out.line('  systemctl --user restart synacl-gateway   (set up with `sgw service install --user`)');
        out.line('  sudo systemctl restart synacl-gateway     (set up with `sgw service install`)');
        out.line('  or stop and start `sgw run`.');
      } else {
        out.line('\nRestart the gateway to use it: stop `sgw run` and start it again.');
      }
      out.line(names.length > 1
        ? `This gateway now has ${names.length} serial ports (${names.join(', ')}): each RS-485 device in the app says which one it is on.`
        : 'RS-485 devices added to this gateway in the app are read through it.');
      out.line(`Test a device first: ${io.prog ?? 'synacl-gateway'} serial probe --id 1 --baud 9600 --fc 3 --addr 0 --count 2`);
    }
    for (const w of warnings) out.warn(w);
    return EXIT.OK;
  }

  // ── remove ──
  async function remove(values, positionals, io, out) {
    if (positionals.length !== 1) throw new UsageError('serial remove takes one port name');
    const name = positionals[0];
    const cfgPath = configPathFor(io.home, values.config);
    const doc = readConfigFile(cfgPath);
    const ports = doc?.serial?.ports && typeof doc.serial.ports === 'object' && !Array.isArray(doc.serial.ports) ? doc.serial.ports : {};
    if (!Object.hasOwn(ports, name)) {
      const names = Object.keys(ports);
      // Only repeat something shaped like a port name.
      out.error(`no serial port ${SERIAL_PORT_NAME_RE.test(name) ? `"${name}" ` : ''}is set up`, names.length ? `Set up: ${names.join(', ')}` : 'None are set up.');
      return EXIT.RUNTIME;
    }
    const rest = { ...ports };
    delete rest[name];
    try {
      await d.writeConfig(cfgPath, { ...doc, serial: { ...doc.serial, ports: rest } }, { home: io.home });
    } catch (err) {
      out.error(`cannot write ${cfgPath} (${err?.code ?? 'error'})`);
      return EXIT.RUNTIME;
    }
    if (out.json) out.data({ removed: name, ports: Object.keys(rest), config: cfgPath });
    else {
      out.line(`Removed serial port "${name}" from ${cfgPath}.`);
      out.line('Restart the gateway. RS-485 devices that were on it report serial/no_port until they are moved or removed in the app.');
    }
    return EXIT.OK;
  }

  // ── probe ──
  async function resolveProbePort(values, io) {
    const { ports: named } = configured(io, values.config);
    const wanted = values.port;
    if (wanted !== undefined) {
      const byName = named.find((p) => p.name === wanted);
      if (byName) return byName;
      if (isSerialPath(wanted, d.platform)) return { name: '', path: d.platform === 'win32' ? wanted.toUpperCase() : wanted, timeoutMs: SERIAL_TIMEOUT.default };
      throw new UsageError(`--port is neither a serial port set up here${named.length ? ` (${named.map((p) => p.name).join(', ')})` : ''} nor a device path`);
    }
    if (named.length === 1) return named[0];
    if (named.length > 1) throw new UsageError(`this gateway has ${named.length} serial ports: say which with --port (${named.map((p) => p.name).join(', ')})`);
    const found = (await findPorts()).ports;
    if (found.length === 1) return { name: '', path: found[0].path, timeoutMs: SERIAL_TIMEOUT.default };
    if (!found.length) throw new UsageError('no serial port is set up and no adapter was found: plug one in, or name the port with --port <path>');
    throw new UsageError(`${found.length} adapters are plugged in: say which with --port (${found.map((p) => p.path).join(', ')})`);
  }

  async function probe(values, positionals, io, out) {
    if (positionals.length) throw new UsageError('serial probe takes only --flags');
    const unit = intFlag(values, 'id', 1, 1, 247);
    const fc = intFlag(values, 'fc', 3, 1, 4);
    const address = intFlag(values, 'addr', 0, 0, 65535);
    const count = intFlag(values, 'count', 1, 1, RTU_MAX_COUNT[fc]);
    if (address + count > 65536) throw new UsageError('--addr plus --count runs past address 65535');
    const parity = String(values.parity ?? 'N').trim().toUpperCase();
    if (!['N', 'E', 'O'].includes(parity)) throw new UsageError('--parity must be N (none), E (even) or O (odd)');
    const s = busSettings({ baudRate: values.baud, dataBits: values['data-bits'], stopBits: values['stop-bits'], parity });
    if (!s.ok) throw new UsageError(`${s.why} (--baud, --data-bits 5-8, --stop-bits 1 or 2)`);
    const port = await resolveProbePort(values, io);
    const timeoutMs = intFlag(values, 'timeout', port.timeoutMs, SERIAL_TIMEOUT.min, SERIAL_TIMEOUT.max);

    const request = readRequest(unit, fc, address, count);
    const what = `${plural(count, FC_NOUN[fc])} from address ${address} (FC0${fc})`;
    const head = { port: port.path, ...(port.name ? { name: port.name } : {}), settings: settingsLabel(s.settings), unit, fc, address, count, timeoutMs, request: hexBytes(request) };
    out.line(`Port ${port.name ? `"${port.name}" (${port.path})` : port.path} at ${settingsLabel(s.settings)}, unit ${unit}: read ${what}`);
    out.line(`Request  ${hexBytes(request)}`);

    // `showPath`: what this prints stays on this machine, so errors may name the device path.
    const bus = await d.createBus({ path: port.path, name: port.name, showPath: true, timeoutMs, clock: d.clock, load: d.load, platform: d.platform });
    let frame;
    let started;
    try {
      // Open the port first, so the time printed is the device's reply time and not the adapter's.
      await bus.request({ settings: s.settings });
      started = d.clock.now();
      frame = await bus.request({ settings: s.settings, request });
    } catch (err) {
      await bus.close();
      const result = { ok: false, ...head };
      let hint;
      if (err?.modbusCode !== undefined) {
        result.exception = err.modbusCode;
        result.error = `the device answered with exception ${err.modbusCode} (${exceptionName(err.modbusCode)})`;
        hint = err.modbusCode === 2 ? 'It is there and listening, but has nothing at this address: check --addr (0-based) and --fc against its register map.'
          : err.modbusCode === 1 ? 'It is there and listening, but does not support this function: try another --fc.' : 'It is there and listening, but refused this request.';
      } else if (err?.code === 'timeout') {
        result.reason = 'modbus/timeout';
        result.error = `no reply from unit ${unit} within ${timeoutMs} ms`;
        hint = 'Check the wiring (A and B swapped is the usual cause), the unit id, and that baud rate and parity match the device.';
      } else if (err?.code === 'crc') {
        result.reason = 'modbus/crc';
        result.error = 'a reply arrived damaged';
        hint = 'Usually the wrong baud rate or parity; on a long line, missing termination or two devices with the same unit id.';
      } else {
        result.reason = err?.reason ?? R.error;
        result.error = String(err?.message ?? err);
        hint = serialReasonHelp(result.reason, { platform: d.platform, path: port.path });
        if (result.reason === R.busy) hint += '. If the gateway is running, stop it for the test.';
        if (result.reason === R.permissionDenied && d.platform === 'linux') hint = `${accessHint(port.path)}.`;
      }
      if (out.json) out.data(result);
      else out.error(`${result.error}${result.reason ? ` (${result.reason})` : ''}`, hint);
      return EXIT.RUNTIME;
    }
    const ms = d.clock.now() - started;
    await bus.close();

    const result = { ok: true, ...head, reply: hexBytes(frame), ms };
    out.line(`Reply    ${hexBytes(frame)}   (${ms} ms)\n`);
    if (fc <= 2) {
      const bits = replyBits(frame, count);
      result.bits = bits;
      out.line(table([['ADDRESS', 'VALUE'], ...bits.map((b, i) => [registerLabel(FC_TABLE[fc], address + i), String(b)])]));
    } else {
      const words = replyWords(frame);
      result.words = words;
      out.line(table([
        ['ADDRESS', 'HEX', 'u16', 's16'],
        ...words.map((w, i) => [registerLabel(FC_TABLE[fc], address + i), `0x${w.toString(16).padStart(4, '0').toUpperCase()}`, String(w), String(decodeWords(w, 0, 's16', 'big'))]),
      ]));
      if (words.length >= 2) {
        const pairs = [];
        for (let i = 0; i + 1 < words.length; i += 2) {
          const dec = (format, order) => decodeWords(words[i], words[i + 1], format, order);
          const show = (v) => (v === undefined ? 'not a number' : String(v));
          pairs.push({ address: address + i, u32: dec('u32', 'big'), s32: dec('s32', 'big'), f32: dec('f32', 'big') ?? null, u32Little: dec('u32', 'little'), s32Little: dec('s32', 'little'), f32Little: dec('f32', 'little') ?? null });
          out.line(`\nAs one 32-bit value at ${registerLabel(FC_TABLE[fc], address + i)}:`);
          out.line(table([
            ['WORD ORDER', 'u32', 's32', 'f32'],
            ['big', show(dec('u32', 'big')), show(dec('s32', 'big')), show(dec('f32', 'big'))],
            ['little', show(dec('u32', 'little')), show(dec('s32', 'little')), show(dec('f32', 'little'))],
          ], { indent: '  ' }));
        }
        result.pairs = pairs;
      }
      out.line('\nThese are raw values: a tag\'s scale factor and offset are applied by the platform.');
    }
    if (out.json) out.data(result);
    return EXIT.OK;
  }

  /**
   * @param {string[]} argv
   * @param {CliIO} io
   */
  return async function serial(argv, io) {
    let parsed;
    try {
      parsed = parseCommandArgs(argv, {
        json: { type: 'boolean' },
        config: { type: 'string' },
        name: { type: 'string' },
        port: { type: 'string' },
        id: { type: 'string' },
        baud: { type: 'string' },
        parity: { type: 'string' },
        'data-bits': { type: 'string' },
        'stop-bits': { type: 'string' },
        fc: { type: 'string' },
        addr: { type: 'string' },
        count: { type: 'string' },
        timeout: { type: 'string' },
      }, { positionals: true });
    } catch (err) {
      createOutput(io).error(err.message, 'Run "synacl-gateway serial --help" for the options.');
      return EXIT.USAGE;
    }
    const { values, positionals } = parsed;
    if (values.help) { io.stdout.write(USAGE); return EXIT.OK; }
    const out = createOutput(io, { json: Boolean(values.json) });
    const [sub, ...rest] = positionals;
    try {
      switch (sub) {
        case 'list':
          if (rest.length) throw new UsageError('serial list takes no arguments');
          return await list(values, io, out);
        case 'add': return await add(values, rest, io, out);
        case 'remove': return await remove(values, rest, io, out);
        case 'probe': return await probe(values, rest, io, out);
        case undefined: throw new UsageError('say what to do: serial list, serial add <path>, serial remove <name> or serial probe');
        default: throw new UsageError('unknown serial command (list, add, remove, probe)');
      }
    } catch (err) {
      if (err instanceof UsageError) {
        out.error(err.message, err.hint ?? 'Run "synacl-gateway serial --help" for the options.');
        return EXIT.USAGE;
      }
      out.error(`serial ${sub} failed: ${String(err?.message ?? err).slice(0, 300)}`);
      return EXIT.RUNTIME;
    }
  };
}

export default createSerialCommand();
