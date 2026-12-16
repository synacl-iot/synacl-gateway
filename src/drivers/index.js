// The driver registry: which driver serves which protocol for a running gateway.
//
// Built-ins register first, then the packages listed in config.json `drivers`, then any
// `extra` definitions handed in programmatically (tests, `conformance --driver`). Third-party
// drivers are loaded in-process with full trust — they are code the operator chose to install —
// so two rules guard the choosing:
//   - config.json is judged ONCE, here (src/core/config-trust.js). When someone other than the
//     gateway's user could change it, neither its `drivers` nor its `exec` commands are used:
//     one error line says so, and loadErrors() / `status` / `doctor` report it.
//   - A package from `drivers` does not take a protocol a built-in serves unless config.json
//     lists that protocol in `driverOverrides`; without it the built-in keeps the protocol and the
//     package serves only its others. Between packages (and for `extra`), a later driver for a
//     protocol replaces an earlier one, with a warning.
//
// Every instance handed out is wrapped so the core can rely on the contract even when a
// third-party driver is sloppy: handles are tracked (closeAll works), read results are
// reduced to finite numbers/booleans/strings for the requested tags only and kept inside the
// platform's data schema (≤256 values, tag names ≤128 characters, strings ≤1024 — a message
// that breaks one is rejected whole, live and in backfill), reasons are capped at 128
// characters, and a throwing read/status/write becomes a failed result.

import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, statSync, symlinkSync, unlinkSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve as resolvePath } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { validateDriverDefinition } from './api.js';
import { hostDriver } from './host.js';
import { mqttBridgeDriver } from './mqtt-bridge.js';
import { modbusTcpDriver } from './modbus-tcp.js';
import { execDriver } from './exec.js';
import { CONFIG_FILE, CONFIG_TRUST, configTrust } from '../core/config-trust.js';
import { dockerDriver } from './docker.js';
import { modbusRtuDriver } from './modbus-rtu.js';

export { defineDriver, DriverError, apiVersion, validateDriverDefinition } from './api.js';
export { hostDriver, createHostDriver, describeHostMetrics, createHostSampler, HOST_METRICS } from './host.js';
export { mqttBridgeDriver, createMqttBridgeDriver } from './mqtt-bridge.js';
export { modbusTcpDriver, createModbusTcpDriver } from './modbus-tcp.js';
export { execDriver, createExecDriver, CONFIG_FILE } from './exec.js';
export { dockerDriver, createDockerDriver, pingDocker } from './docker.js';
export { modbusRtuDriver, createModbusRtuDriver } from './modbus-rtu.js';

/** @typedef {import('../core/types.js').DriverDefinition} DriverDefinition */
/** @typedef {import('../core/types.js').DriverInstance} DriverInstance */
/** @typedef {import('../core/types.js').DriverRegistry} DriverRegistry */
/** @typedef {import('../core/types.js').FileConfig} FileConfig */
/** @typedef {import('../core/types.js').Logger} Logger */
/** @typedef {import('../core/types.js').Clock} Clock */

/** The drivers every gateway has, in registration order. */
export const BUILTIN_DRIVERS = Object.freeze([hostDriver, mqttBridgeDriver, modbusTcpDriver, execDriver, dockerDriver, modbusRtuDriver]);

// Which FileConfig section each built-in receives as ctx.options.
const BUILTIN_OPTIONS = { host: 'host', 'mqtt-bridge': 'bridge', exec: 'exec', docker: 'docker', 'modbus-rtu': 'serial' };

const REASON_MAX = 128;
/** The longest a built-in's `discover` step may take before the registry gives up on it. */
export const DISCOVER_TIMEOUT_MS = 2000;
/** The platform's `data` / `data-backfill` schema limits: one value more and it rejects the whole message. */
export const DATA_LIMITS = Object.freeze({ maxValues: 256, maxTagName: 128, maxString: 1024 });
const cap = (s, n = REASON_MAX) => (typeof s === 'string' ? s : String(s ?? '')).slice(0, n);
/** Cut a string to `n` characters without leaving half a surrogate pair. */
const clipString = (s, n) => {
  if (s.length <= n) return s;
  const cut = s.slice(0, n);
  return /[\uD800-\uDBFF]$/.test(cut) ? cut.slice(0, -1) : cut;
};
const okValue = (v) => (typeof v === 'number' && Number.isFinite(v)) || typeof v === 'boolean' || typeof v === 'string';
const errMessage = (err) => err?.reason ?? err?.message ?? String(err);

/**
 * Resolve a package's ESM entry from its directory: exports (".", then the import/node/default
 * conditions), then main, then index.js. Enough for driver packages; not a full resolver.
 * @param {string} dir
 * @returns {string}
 */
function packageEntry(dir) {
  const pkgFile = join(dir, 'package.json');
  if (!existsSync(pkgFile)) {
    const idx = join(dir, 'index.js');
    if (existsSync(idx)) return idx;
    throw new Error(`no package.json or index.js in ${dir}`);
  }
  const pkg = JSON.parse(readFileSync(pkgFile, 'utf8'));
  const pick = (target) => {
    if (typeof target === 'string') return target;
    if (Array.isArray(target)) {
      for (const t of target) {
        const r = pick(t);
        if (r) return r;
      }
      return undefined;
    }
    if (target && typeof target === 'object') {
      if ('.' in target) return pick(target['.']);
      for (const cond of ['import', 'node', 'default', 'require']) if (cond in target) return pick(target[cond]);
    }
    return undefined;
  };
  const rel = pick(pkg.exports) ?? pkg.main ?? 'index.js';
  return join(dir, rel);
}

/**
 * Find the file to import for a `config.drivers` entry.
 * Paths (absolute, or ./ ../ relative to the gateway home) may name a file or a package
 * directory. Names are resolved from the drivers directory — `npm i --prefix <driverDir> <pkg>`
 * — because a globally installed gateway cannot see sibling global packages.
 * @param {string} spec
 * @param {{driverDir: string, home: string}} where
 * @returns {string} absolute file path
 */
export function resolveDriverSpec(spec, { driverDir, home }) {
  if (isAbsolute(spec) || spec.startsWith('./') || spec.startsWith('../')) {
    const p = resolvePath(home, spec);
    if (!existsSync(p)) throw new Error(`${p} does not exist`);
    return statSync(p).isDirectory() ? packageEntry(p) : p;
  }
  const req = createRequire(join(driverDir, 'package.json'));
  try {
    return req.resolve(spec);
  } catch (err) {
    // createRequire resolves with the "require" condition; an ESM-only package that exports
    // only "import" fails there, so look for the package directory ourselves.
    for (const base of req.resolve.paths(spec) ?? []) {
      const dir = join(base, spec);
      if (existsSync(join(dir, 'package.json'))) return packageEntry(dir);
    }
    throw new Error(`cannot find package "${spec}" under ${driverDir} (install it with: npm i --prefix ${driverDir} ${spec})`, { cause: err });
  }
}

/**
 * Import a driver package and return its definition (the default export, or `driver`).
 * @param {string} spec
 * @param {{driverDir: string, home: string}} where
 * @returns {Promise<{def: DriverDefinition, file: string}>}
 */
export async function loadDriverPackage(spec, where) {
  const file = resolveDriverSpec(spec, where);
  let mod;
  try {
    mod = await import(pathToFileURL(file).href);
  } catch (err) {
    // A driver resolves `synacl-gateway/driver` from where IT is installed, and a globally
    // installed gateway is not visible from there: npm installs it as the driver's peer
    // dependency, unless peers were omitted.
    if (err?.code === 'ERR_MODULE_NOT_FOUND' && /synacl-gateway/.test(err.message)) {
      throw new Error(`it imports synacl-gateway, which is not installed next to it (keep the driver under ${where.driverDir}, or run: npm i --prefix ${where.driverDir} synacl-gateway)`, { cause: err });
    }
    // Node before 22 reads a .js file as CommonJS unless its package says "type": "module".
    if (err instanceof SyntaxError && /\b(export|import)\b/.test(err.message) && file.endsWith('.js')) {
      throw new Error(`${err.message} — ${file} is an ES module: name it .mjs or add "type": "module" to its package.json`, { cause: err });
    }
    throw err;
  }
  const def = mod?.default ?? mod?.driver;
  return { def, file };
}

/**
 * Makes `synacl-gateway/driver` importable for drivers kept in the drivers directory when
 * nothing there provides it (a driver copied in by path, or installed with peers omitted, next
 * to a gateway installed by install.sh or npm -g): links `<driverDir>/node_modules/synacl-gateway`
 * to the running package. A real install or a working link is left alone; a link whose target
 * has gone is replaced. Best effort: a failure only means the driver's own import error later.
 * @param {string} driverDir
 * @param {string} [packageRoot]
 * @returns {{action: 'linked'|'present'|'skipped'|'failed', link: string, error?: string}}
 */
export function linkPackageIntoDriverDir(driverDir, packageRoot = fileURLToPath(new URL('../..', import.meta.url))) {
  const link = join(driverDir, 'node_modules', 'synacl-gateway');
  if (!existsSync(driverDir)) return { action: 'skipped', link };
  let st = null;
  try { st = lstatSync(link); } catch { /* missing */ }
  if (st && !(st.isSymbolicLink() && !existsSync(link))) return { action: 'present', link };
  try {
    if (st) unlinkSync(link);
    mkdirSync(dirname(link), { recursive: true });
    symlinkSync(realpathSync(packageRoot), link, 'junction');
    return { action: 'linked', link };
  } catch (err) {
    return { action: 'failed', link, error: err?.message ?? String(err) };
  }
}

/**
 * A built-in's capabilities from fromConfig with what its `discover` step found laid over them:
 * `sensorModels` per bus, arrays of strings only; anything else `found` holds is ignored.
 * @param {Object} base
 * @param {any} found
 * @returns {{sensorModels: Object<string, string[]>}}
 */
function withDiscovered(base, found) {
  const sensorModels = { ...(base?.sensorModels ?? {}) };
  const add = found && typeof found === 'object' && found.sensorModels && typeof found.sensorModels === 'object' ? found.sensorModels : {};
  for (const [bus, models] of Object.entries(add)) {
    if (Array.isArray(models)) sensorModels[bus] = models.filter((m) => typeof m === 'string');
  }
  return { ...base, sensorModels };
}

/** Category for a driver's log lines: Modbus drivers under `modbus`, everything else `sensors`. */
function categoryFor(def) {
  return def.protocols.some((p) => /modbus|rs485/i.test(p)) ? 'modbus' : 'sensors';
}

/**
 * Wrap a driver instance so the core can rely on the contract (see the header comment).
 * @param {string} name
 * @param {DriverInstance} inst
 * @param {Logger} log
 */
function guardInstance(name, inst, log) {
  /** @type {Map<object, unknown>} wrapper handle → the driver's own handle */
  const handles = new Map();

  /** Devices already warned about returning more values than one message may carry. */
  const tooManyWarned = new Set();

  const sanitizeRead = (res, tags, deviceId) => {
    const wanted = new Set(tags.map((t) => t.name));
    const values = {};
    const limitErrors = {};
    let kept = 0;
    let offered = 0;
    for (const [k, v] of Object.entries(res?.values ?? {})) {
      if (!wanted.has(k) || !okValue(v)) continue;
      if (k.length > DATA_LIMITS.maxTagName) {
        limitErrors[k] = `tag name longer than ${DATA_LIMITS.maxTagName} characters: the platform would reject the whole message, so the value is left out`;
        continue;
      }
      offered++;
      if (kept >= DATA_LIMITS.maxValues) continue;
      values[k] = typeof v === 'string' ? clipString(v, DATA_LIMITS.maxString) : v;
      kept++;
    }
    if (offered > DATA_LIMITS.maxValues && !tooManyWarned.has(deviceId)) {
      tooManyWarned.add(deviceId);
      log.warn(`driver ${name}: device ${deviceId} returned ${offered} values in one reading; a message carries at most ${DATA_LIMITS.maxValues}, so only the first ${DATA_LIMITS.maxValues} are published`);
    }
    /** @type {import('../core/types.js').ReadResult} */
    const out = { values, reachable: res?.reachable === undefined ? true : Boolean(res.reachable) };
    if (res?.reason !== undefined && res.reason !== null && res.reason !== '') out.reason = cap(res.reason);
    const errors = {};
    if (res?.errors && typeof res.errors === 'object') {
      for (const [k, v] of Object.entries(res.errors)) if (typeof v === 'string') errors[k] = cap(v, 256);
    }
    Object.assign(errors, limitErrors);
    if (Object.keys(errors).length) out.errors = errors;
    return out;
  };

  const own = (h) => {
    if (!handles.has(h)) throw new Error(`${name}: unknown or closed device handle`);
    return handles.get(h);
  };

  /** @type {DriverInstance & {closeAll: () => Promise<void>, openCount: () => number}} */
  const wrapped = {
    async open(device) {
      const inner = await inst.open(device);
      // Our own handle object: the driver's may be a primitive shared by several devices.
      const h = Object.freeze({ driver: name, deviceId: device.id });
      handles.set(h, inner);
      return h;
    },
    async read(h, tags, opts) {
      try {
        return sanitizeRead(await inst.read(own(h), tags, opts), tags, h.deviceId);
      } catch (err) {
        return { values: {}, reachable: false, reason: cap(errMessage(err)) };
      }
    },
    async close(h) {
      if (!handles.has(h)) return; // idempotent
      const inner = handles.get(h);
      handles.delete(h);
      try {
        await inst.close(inner);
      } catch (err) {
        log.warn(`driver ${name}: close failed: ${err?.message ?? err}`);
      }
    },
    async closeAll() {
      await Promise.allSettled([...handles.keys()].map((h) => wrapped.close(h)));
    },
    openCount: () => handles.size,
  };
  // Optional methods stay absent when the driver lacks them: the core tests for their presence
  // (no write() ⇒ "writes are not supported for protocol …", no status() ⇒ pull-style).
  if (typeof inst.write === 'function') {
    wrapped.write = async (h, op) => {
      try {
        const r = await inst.write(own(h), op);
        const out = { ok: Boolean(r?.ok) };
        if (typeof r?.value === 'number' && Number.isFinite(r.value)) out.value = r.value;
        if (r?.error !== undefined) out.error = cap(r.error, 256);
        else if (!out.ok) out.error = 'write failed';
        return out;
      } catch (err) {
        return { ok: false, error: cap(errMessage(err), 256) };
      }
    };
  }
  if (typeof inst.status === 'function') {
    wrapped.status = (h) => {
      try {
        const s = inst.status(own(h));
        const out = { reachable: Boolean(s?.reachable) };
        if (s?.reason) out.reason = cap(s.reason);
        return out;
      } catch (err) {
        return { reachable: false, reason: cap(errMessage(err)) };
      }
    };
  }
  return wrapped;
}

/**
 * Build the registry for a running gateway.
 * @param {{config?: Partial<FileConfig>, home?: string, log: Logger, clock: Clock, signal?: AbortSignal,
 *   builtins?: readonly DriverDefinition[], extra?: readonly DriverDefinition[]}} opts
 * @returns {Promise<DriverRegistry & {
 *   drivers: () => Array<{name: string, protocols: string[], source: string}>,
 *   loadErrors: () => Array<{spec: string, error: string}>,
 *   configRefused: () => ({file: string|null, reason: string, fix: string} | null)}>}
 */
export async function createDriverRegistry({ config = {}, home, log, clock, signal, builtins = BUILTIN_DRIVERS, extra = [] }) {
  const gatewayHome = home ?? join(homedir(), '.synacl-gateway');
  const driverDir = config.driverDir || join(gatewayHome, 'drivers');
  const baseLog = log;

  // The one verdict on config.json for this registry: what loadFileConfig saw when it read the
  // file (never a second look at the path), else — for a config built in code — the file it
  // names or the default one, checked now.
  const trust = configTrust(config, { home: gatewayHome });

  /** @type {Array<{def: DriverDefinition, source: string, instance: any, failed: boolean,
   *   advertise?: boolean, capabilities?: Object, options?: Object,
   *   discover?: (opts: {signal: AbortSignal}) => Promise<Object>, baseCapabilities?: Object, discovering?: Promise<boolean>|null}>} */
  const entries = [];
  /** @type {Map<string, (typeof entries)[number]>} */
  const byProtocol = new Map();
  const errors = [];

  // Protocols config.json lets a package from `drivers` take from a built-in.
  const overridable = new Set(Array.isArray(config.driverOverrides) ? config.driverOverrides.filter((p) => typeof p === 'string') : []);

  const register = (def, source, { fromConfig = false } = {}) => {
    const problems = validateDriverDefinition(def);
    if (problems.length) {
      const name = def && typeof def.name === 'string' ? `"${def.name}"` : `from ${source}`;
      const msg = `driver ${name} refused: ${problems.join('; ')}`;
      baseLog.error(msg);
      errors.push({ spec: source, error: msg });
      return;
    }
    const entry = { def, source, instance: null, failed: false };
    let serves = 0;
    for (const p of def.protocols) {
      const prev = byProtocol.get(p);
      if (fromConfig && prev?.source === 'builtin' && !overridable.has(p)) {
        const msg = `driver "${def.name}" (${source}) not used for protocol "${p}": the built-in driver "${prev.def.name}" serves it. `
          + `To let the package take it over, add "${p}" to "driverOverrides" in config.json`;
        baseLog.error(msg);
        errors.push({ spec: source, error: msg });
        continue;
      }
      if (prev && prev.def !== def) {
        baseLog.warn(`driver "${def.name}" (${source}) replaces "${prev.def.name}" (${prev.source}) for protocol "${p}"`);
      }
      byProtocol.set(p, entry);
      serves++;
    }
    if (serves) entries.push(entry);
  };

  for (const def of builtins) register(def, 'builtin');

  const configDrivers = Array.isArray(config.drivers) ? config.drivers : [];
  const execCommands = config.exec?.commands && typeof config.exec.commands === 'object' ? Object.keys(config.exec.commands).length : 0;
  if (trust.problem && (configDrivers.length || execCommands)) {
    const what = [execCommands ? 'its exec commands' : null, configDrivers.length ? `its drivers (${configDrivers.length})` : null].filter(Boolean).join(' and ');
    const msg = `${trust.file}: refusing ${what}: ${trust.problem.why}. Whoever can change that file chooses what this gateway runs. `
      + `Fix: ${trust.problem.fix}, then restart the gateway.${execCommands ? ' Until then exec devices report exec/config_insecure.' : ''}`;
    baseLog.error(msg);
    if (configDrivers.length) errors.push({ spec: 'drivers', error: msg });
  }
  const loadable = trust.problem ? [] : configDrivers;
  if (loadable.length) {
    const r = linkPackageIntoDriverDir(driverDir);
    if (r.action === 'linked') baseLog.debug(`linked ${r.link} to this synacl-gateway so drivers there can import synacl-gateway/driver`);
    else if (r.action === 'failed') baseLog.debug(`could not link ${r.link} to this synacl-gateway: ${r.error}`);
  }
  for (const spec of loadable) {
    if (typeof spec !== 'string' || spec.trim() === '') {
      errors.push({ spec: String(spec), error: 'driver entries must be package names or paths' });
      baseLog.error(`config.json drivers: ignoring ${JSON.stringify(spec)} (expected a package name or a path)`);
      continue;
    }
    try {
      const { def } = await loadDriverPackage(spec, { driverDir, home: gatewayHome });
      register(def, spec, { fromConfig: true });
    } catch (err) {
      const msg = `driver "${spec}" not loaded: ${err?.message ?? err}`;
      baseLog.error(msg);
      errors.push({ spec, error: msg });
    }
  }
  for (const def of extra) register(def, 'extra');

  const serving = () => entries.filter((e) => [...byProtocol.values()].includes(e));
  const scopedLog = (def) => (typeof baseLog.child === 'function' ? baseLog.child(categoryFor(def)) : baseLog);

  // Built-ins get the file and the verdict on it with their options (Symbols, which no file can
  // set): exec refuses commands from a file that someone else could change.
  const optionsFor = (entry) => {
    const { def } = entry;
    const optionsKey = entry.source === 'builtin' ? BUILTIN_OPTIONS[def.name] : undefined;
    const section = (optionsKey ? config[optionsKey] : config.driverOptions?.[def.name]) ?? {};
    if (entry.source !== 'builtin') return section;
    return { ...(typeof section === 'object' && !Array.isArray(section) ? section : {}), [CONFIG_FILE]: trust.file, [CONFIG_TRUST]: trust };
  };

  // A built-in whose place in the capability report depends on its config.json section has
  // `fromConfig(options, {log})` → {advertise, capabilities, options}: exec is listed only when a
  // usable command is configured, with the command names as sensorModels.exec; modbus-rtu (rs485)
  // only when a serial port is set up, with the port names as sensorModels.rs485. Unlisted, it still
  // serves its protocol, so a device configured earlier reports why it cannot run.
  // What can only be learned asynchronously comes from an optional `discover({signal})` →
  // Promise<capabilities> in that result (docker: the container names as sensorModels.docker). It is
  // never awaited here: refreshCapabilities() runs it, bounded by DISCOVER_TIMEOUT_MS, and until it
  // succeeds the entry reports what fromConfig returned.
  for (const entry of serving()) {
    if (entry.source !== 'builtin' || typeof entry.def.fromConfig !== 'function') continue;
    try {
      const r = entry.def.fromConfig(optionsFor(entry), { log: scopedLog(entry.def), clock }) ?? {};
      entry.advertise = r.advertise !== false;
      if (r.capabilities) entry.capabilities = r.capabilities;
      if (r.options) entry.options = r.options;
      if (entry.advertise && typeof r.discover === 'function') {
        entry.discover = r.discover;
        entry.baseCapabilities = entry.capabilities ?? entry.def.capabilities ?? {};
        entry.capabilities = withDiscovered(entry.baseCapabilities, null);
      }
    } catch (err) {
      entry.advertise = false;
      baseLog.error(`driver ${entry.def.name}: its config.json section could not be read: ${err?.message ?? err}`);
    }
  }
  const advertised = (e) => e.advertise !== false;

  // One discover run per entry at a time (a second caller shares it). Resolves to whether the
  // entry's capabilities changed; never rejects. A failure or timeout keeps what was reported.
  const discoverOne = (entry) => {
    if (entry.discovering) return entry.discovering;
    const run = async () => {
      if (signal?.aborted) return false;
      const ac = new AbortController();
      const onStop = () => ac.abort();
      signal?.addEventListener('abort', onStop, { once: true });
      let timer = null;
      try {
        const found = await Promise.race([
          Promise.resolve().then(() => entry.discover({ signal: ac.signal })),
          new Promise((_, reject) => {
            timer = clock.setTimeout(() => reject(new Error(`no answer within ${DISCOVER_TIMEOUT_MS} ms`)), DISCOVER_TIMEOUT_MS);
            ac.signal.addEventListener('abort', () => reject(new Error('stopped')), { once: true });
          }),
        ]);
        const next = withDiscovered(entry.baseCapabilities, found);
        const changed = JSON.stringify(next) !== JSON.stringify(entry.capabilities);
        entry.capabilities = next;
        return changed;
      } catch (err) {
        ac.abort();
        baseLog.debug(`driver ${entry.def.name}: discovery failed: ${err?.message ?? err}`);
        return false;
      } finally {
        if (timer !== null) clock.clearTimeout(timer);
        signal?.removeEventListener('abort', onStop);
      }
    };
    entry.discovering = run().finally(() => { entry.discovering = null; });
    return entry.discovering;
  };

  // Instances are created on first use, so a built-in that no configured device needs (or
  // that a package replaced) costs nothing.
  const instanceFor = (entry) => {
    if (entry.instance || entry.failed) return entry.instance;
    const { def } = entry;
    const scoped = scopedLog(def);
    const options = entry.options ?? optionsFor(entry);
    const dataDir = join(gatewayHome, 'driver-data', def.name.replace(/[^A-Za-z0-9._-]+/g, '_'));
    try {
      mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    } catch (err) {
      scoped.warn(`driver ${def.name}: cannot create its data directory ${dataDir}: ${err?.message ?? err}`);
    }
    try {
      const inst = def.create({
        log: scoped,
        clock,
        gatewayId: config.gateway ?? '',
        dataDir,
        signal: signal ?? new AbortController().signal,
        options: { ...options },
      });
      if (!inst || typeof inst.open !== 'function' || typeof inst.read !== 'function' || typeof inst.close !== 'function') {
        throw new Error('create() must return {open, read, close}');
      }
      entry.instance = guardInstance(def.name, inst, scoped);
    } catch (err) {
      entry.failed = true;
      const msg = `driver ${def.name}: create() failed: ${err?.message ?? err}`;
      baseLog.error(msg);
      errors.push({ spec: entry.source, error: msg });
    }
    return entry.instance;
  };

  return {
    protocols: () => [...byProtocol].filter(([, e]) => advertised(e)).map(([p]) => p),
    forProtocol(protocol) {
      const entry = byProtocol.get(protocol);
      return entry ? instanceFor(entry) : null;
    },
    capabilities() {
      let modbusFormats = false;
      /** @type {Object<string, string[]>} */
      const sensorModels = {};
      for (const entry of serving().filter(advertised)) {
        const caps = entry.capabilities ?? entry.def.capabilities;
        if (caps?.modbusFormats === true) modbusFormats = true;
        for (const [bus, models] of Object.entries(caps?.sensorModels ?? {})) {
          sensorModels[bus] = [...new Set([...(sensorModels[bus] ?? []), ...models])];
        }
      }
      return { modbusFormats, sensorModels };
    },
    /**
     * Run the `discover` step of the advertised built-ins that have one — only of those serving a
     * protocol in `protocols` when it is given — each bounded by DISCOVER_TIMEOUT_MS. Resolves to
     * true when capabilities() changed; never rejects. Nothing to discover: resolves at once, with
     * no I/O.
     * @param {{protocols?: Set<string>}} [opts]
     * @returns {Promise<boolean>}
     */
    async refreshCapabilities({ protocols } = {}) {
      const due = serving().filter((e) => e.discover && advertised(e)
        && (!protocols || e.def.protocols.some((p) => byProtocol.get(p) === e && protocols.has(p))));
      if (!due.length) return false;
      return (await Promise.all(due.map(discoverOne))).some(Boolean);
    },
    async closeAll() {
      await Promise.allSettled(entries.filter((e) => e.instance).map((e) => e.instance.closeAll()));
    },
    drivers: () => serving().map((e) => ({ name: e.def.name, protocols: e.def.protocols.filter((p) => byProtocol.get(p) === e), source: e.source })),
    loadErrors: () => errors.map((e) => ({ ...e })),
    /** Why config.json's exec commands and drivers are refused, or null (see src/core/config-trust.js). */
    configRefused: () => (trust.problem ? { file: trust.file, reason: trust.problem.why, fix: trust.problem.fix } : null),
  };
}

export default createDriverRegistry;
