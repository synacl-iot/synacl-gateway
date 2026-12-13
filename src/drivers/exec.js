// `exec` driver — publishes what commands defined in the LOCAL config.json print.
//
// conn: {sampleIntervalMs}   tag: {metric: a command name, jsonPath?}
// config.json:
//   "exec": {"commands": {"<name>": {"argv": ["/abs/path", "arg"], "timeoutMs": 10000,
//            "parse": "number|json|exit|text", "minIntervalMs": 5000}}}
//
// The security model is the point of this driver. The platform can only NAME a command: what
// runs — argv, environment, working directory, stdin — comes from config.json and from this file,
// never from a pushed device configuration. A command runs without a shell, from an absolute
// path, with a fixed minimal environment (PATH, HOME, LANG; plus SystemRoot on Windows), stdin
// closed, stdout capped at 64 KB and stderr discarded; on timeout its whole process group is
// killed. The section is refused (`exec/config_insecure`) when config.json could be changed by
// someone else — the file group- or world-writable or owned by another user, or its directory
// writable by others or owned by another user — because whoever can write it chooses what this
// process runs (src/core/config-trust.js; the driver registry decides once, at start). Command
// output and argv are never logged: log lines can reach the platform through the live log tail.
//
// One run per command at a time; the tags of a read (and of other devices) that name the same
// command share it, and a command runs at most once per `minIntervalMs` (never below 5 s): reads
// inside that window get the last result again, so a burst of "Read now" cannot spawn a burst of
// processes. A failure is a per-tag error and the value is left out — never published as 0.

import { spawn as defaultSpawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { constants as osConstants } from 'node:os';
import { isAbsolute, parse as parsePath } from 'node:path';
import { defineDriver } from './api.js';
import { CONFIG_FILE, CONFIG_TRUST, configTrust } from '../core/config-trust.js';
import { walkPath } from './json-path.js';
import { normalizeValue } from './mqtt-bridge.js';

/** @typedef {import('../core/types.js').DriverContext} DriverContext */
/** @typedef {import('../core/types.js').TagSpec} TagSpec */
/** @typedef {import('../core/types.js').ReadResult} ReadResult */

/**
 * @typedef {Object} ExecCommand
 * @property {string} name
 * @property {readonly string[]} argv  argv[0] is an absolute path.
 * @property {'number'|'json'|'exit'|'text'} parse
 * @property {number} timeoutMs
 * @property {number} minIntervalMs  ≥ 5000.
 *
 * @typedef {{code: number, stdout: string, json?: {ok: boolean, value?: unknown}}} RunOk
 * @typedef {{reason: string, detail?: string, log: string}} RunFailed
 * @typedef {RunOk|RunFailed} RunResult
 */

/** A command name: the metric charset the platform accepts for a tag. */
export const EXEC_COMMAND_NAME_RE = /^[a-z0-9_.]{1,64}$/;
export const EXEC_PARSE_MODES = Object.freeze(['number', 'json', 'exit', 'text']);
export const EXEC_LIMITS = Object.freeze({
  defaultTimeoutMs: 10_000,
  minTimeoutMs: 100,
  maxTimeoutMs: 300_000,
  minIntervalFloorMs: 5_000,
  maxIntervalMs: 86_400_000,
  maxStdoutBytes: 64 * 1024,
  maxTextChars: 256,
});
export const EXEC_REASONS = Object.freeze({
  unknownCommand: 'exec/unknown_command',
  timeout: 'exec/timeout',
  parse: 'exec/parse',
  configInsecure: 'exec/config_insecure',
});
/** `exec/exit_<n>`: the command exited with n (128 + signal number when a signal ended it). */
export const exitReason = (code) => `exec/exit_${code}`;

/**
 * The path config.json was read from. `loadFileConfig` (src/cli/args.js) sets it on the config it
 * returns and the driver registry passes it on in the built-ins' options, with its verdict on the
 * file (CONFIG_TRUST). Symbols, so neither a config.json nor a pushed configuration can set them.
 */
export { CONFIG_FILE, CONFIG_TRUST };

/** At most this many distinct "unknown command" / "ignored path" warnings are remembered (the names come from the cloud). */
export const WARN_ONCE_MAX = 100;

/** The checked commands, handed from `fromConfig` to `create` (module-private). */
const CHECKED = Symbol('exec: checked section');

/** The only variables a command inherits. Everything else in the gateway's environment — SYNACL_PASS included — stays out. */
export const EXEC_ENV_KEYS = Object.freeze(['PATH', 'HOME', 'LANG']);
// Windows programs (Node among them) cannot start without SystemRoot.
const WINDOWS_ENV_KEYS = Object.freeze(['SystemRoot']);

const COMMAND_KEYS = new Set(['argv', 'timeoutMs', 'parse', 'minIntervalMs']);
const NUMBER_RE = /[-+]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][-+]?\d+)?/;
const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const quote = (s, n = 64) => JSON.stringify(String(s).slice(0, n));

/**
 * The environment a command runs with.
 * @param {Object<string, string|undefined>} [env]
 * @param {string} [platform]
 */
export function commandEnv(env = process.env, platform = process.platform) {
  const keys = platform === 'win32' ? [...EXEC_ENV_KEYS, ...WINDOWS_ENV_KEYS] : EXEC_ENV_KEYS;
  /** @type {Object<string, string>} */
  const out = {};
  for (const k of keys) if (typeof env[k] === 'string') out[k] = env[k];
  return out;
}

function numberSetting(v, { def, min, max }, label, problems) {
  if (v === undefined || v === null) return def;
  if (typeof v !== 'number' || !Number.isFinite(v)) {
    problems.push(`${label} must be a number of milliseconds; using ${def}`);
    return def;
  }
  if (v < min) {
    problems.push(`${label} ${v} is below ${min}; using ${min}`);
    return min;
  }
  if (v > max) {
    problems.push(`${label} ${v} is above ${max}; using ${max}`);
    return max;
  }
  return Math.round(v);
}

/**
 * Check config.json's `exec` section. Pure: an invalid command is left out and described in
 * `problems`; the valid ones still work.
 * @param {unknown} section
 * @returns {{commands: Map<string, ExecCommand>, problems: string[]}}
 */
export function checkExecSection(section) {
  /** @type {Map<string, ExecCommand>} */
  const commands = new Map();
  const problems = [];
  if (section === undefined || section === null) return { commands, problems };
  if (!isPlainObject(section)) {
    problems.push('"exec" in config.json must be an object: {"commands": {"<name>": {"argv": [...]}}}');
    return { commands, problems };
  }
  for (const k of Object.keys(section)) if (k !== 'commands') problems.push(`"exec.${k}" is not a setting; ignored`);
  const list = section.commands;
  if (list === undefined || list === null) return { commands, problems };
  if (!isPlainObject(list)) {
    problems.push('"exec.commands" must be an object: {"<name>": {"argv": ["/absolute/path", "arg"]}}');
    return { commands, problems };
  }
  for (const [name, c] of Object.entries(list)) {
    const where = `exec command ${quote(name)}`;
    const refuse = (why) => problems.push(`${where} is not usable: ${why}`);
    if (!EXEC_COMMAND_NAME_RE.test(name)) { refuse('a name is 1-64 characters: lowercase letters, digits, "_" and "."'); continue; }
    if (!isPlainObject(c)) { refuse('it must be an object with "argv"'); continue; }
    const { argv } = c;
    if (!Array.isArray(argv) || argv.length === 0 || argv.some((a) => typeof a !== 'string')) { refuse('"argv" must be a non-empty array of strings'); continue; }
    if (argv.some((a) => a.includes('\0'))) { refuse('"argv" must not contain NUL characters'); continue; }
    if (!isAbsolute(argv[0])) { refuse('"argv[0]" must be the absolute path of the program (commands run without a shell and without a PATH lookup)'); continue; }
    const parse = c.parse ?? 'number';
    if (!EXEC_PARSE_MODES.includes(parse)) { refuse(`"parse" must be one of ${EXEC_PARSE_MODES.join(', ')}`); continue; }
    const timeoutMs = numberSetting(c.timeoutMs, { def: EXEC_LIMITS.defaultTimeoutMs, min: EXEC_LIMITS.minTimeoutMs, max: EXEC_LIMITS.maxTimeoutMs }, `${where}: "timeoutMs"`, problems);
    const minIntervalMs = numberSetting(c.minIntervalMs, { def: EXEC_LIMITS.minIntervalFloorMs, min: EXEC_LIMITS.minIntervalFloorMs, max: EXEC_LIMITS.maxIntervalMs }, `${where}: "minIntervalMs"`, problems);
    for (const k of Object.keys(c)) {
      if (!COMMAND_KEYS.has(k)) problems.push(`${where}: "${k}" is not supported and is ignored (commands run with a fixed environment and working directory, no shell and no stdin)`);
    }
    commands.set(name, Object.freeze({ name, argv: Object.freeze([...argv]), parse, timeoutMs, minIntervalMs }));
  }
  return { commands, problems };
}

/**
 * Check the section and the file it came from, and log what is wrong (once — at gateway start
 * when the registry calls it, else when the driver is created).
 *
 * The verdict on the file normally comes from the driver registry (CONFIG_TRUST in the options):
 * it judged the file once, from what loadFileConfig saw when it read it, and logged a refusal in
 * one line for exec and drivers together. A driver created on its own judges the file named by
 * CONFIG_FILE itself, and logs the refusal here.
 * @param {Object} options  The `exec` section, with CONFIG_FILE / CONFIG_TRUST when it came from a file.
 * @param {{log?: import('../core/types.js').Logger, platform?: string, uid?: number}} deps
 * @returns {{commands: Map<string, ExecCommand>, refused: string|null}}
 */
export function prepareExec(options, { log, platform, uid } = {}) {
  const { commands, problems } = checkExecSection(options);
  for (const p of problems) log?.warn(`exec: ${p}`);
  if (commands.size === 0) return { commands, refused: null };
  let verdict = options?.[CONFIG_TRUST];
  if (!verdict) {
    const file = options?.[CONFIG_FILE] ?? null;
    verdict = file ? configTrust({ [CONFIG_FILE]: file }, { home: '', platform, uid }) : { file: null, problem: null };
    if (verdict.problem) {
      log?.error(`exec: refusing every command in ${verdict.file}: ${verdict.problem.why}. Whoever can write that file chooses what this gateway runs. `
        + `Fix: ${verdict.problem.fix}, then restart the gateway. Until then exec devices report ${EXEC_REASONS.configInsecure}.`);
    }
  }
  if (verdict.problem) return { commands: new Map(), refused: verdict.problem.why };
  log?.info(`exec: ${commands.size} command${commands.size === 1 ? '' : 's'} available: ${[...commands.keys()].join(', ')}`);
  return { commands, refused: null };
}

/** Exit code a shell would report for a signal death: 128 + the signal's number. */
function signalCode(signal) {
  const n = signal ? osConstants.signals[signal] : undefined;
  return typeof n === 'number' ? 128 + n : 128;
}

/**
 * Run one command once. Never rejects. `track(stop)` registers a stop function for shutdown and
 * returns its unregister function.
 * @param {ExecCommand} cmd
 * @param {{spawn?: Function, platform?: string, env: Object, cwd: string,
 *   clock: import('../core/types.js').Clock, track?: (stop: () => void) => (() => void)}} deps
 * @returns {Promise<RunResult>}
 */
export function runCommand(cmd, { spawn = defaultSpawn, platform = process.platform, env, cwd, clock, track }) {
  return new Promise((resolve) => {
    const wantOutput = cmd.parse !== 'exit';
    const posix = platform !== 'win32';
    let child;
    let done = false;
    let stopped = null; // 'timeout' | 'overflow' | 'cancelled'
    let timer = null;
    let untrack = null;
    const chunks = [];
    let bytes = 0;

    const cannotStart = (err) => {
      const notFound = err?.code === 'ENOENT';
      const code = notFound ? 127 : 126;
      return {
        reason: exitReason(code),
        detail: notFound ? 'program not found' : `the program cannot be run (${err?.code ?? 'error'})`,
        log: `cannot start ${cmd.argv[0]} (${err?.code ?? err?.message ?? 'error'})`,
      };
    };
    const finish = (result) => {
      if (done) return;
      done = true;
      if (timer !== null) clock.clearTimeout(timer);
      untrack?.();
      resolve(result);
    };
    // The command runs in its own process group (detached → setsid), so one signal reaches
    // everything it started. On Windows only the process itself can be killed.
    const killGroup = () => {
      if (posix && child?.pid) {
        try {
          process.kill(-child.pid, 'SIGKILL');
          return;
        } catch { /* the group is gone already */ }
      }
      try { child?.kill('SIGKILL'); } catch { /* already exited */ }
    };
    const stop = (why) => {
      stopped ??= why;
      killGroup();
    };

    try {
      child = spawn(cmd.argv[0], cmd.argv.slice(1), {
        shell: false,
        cwd,
        env,
        stdio: ['ignore', wantOutput ? 'pipe' : 'ignore', 'ignore'],
        detached: posix,
        windowsHide: true,
      });
    } catch (err) {
      finish(cannotStart(err));
      return;
    }
    timer = clock.setTimeout(() => stop('timeout'), cmd.timeoutMs);
    untrack = track?.(() => stop('cancelled')) ?? null;

    child.stdout?.on('data', (chunk) => {
      if (stopped) return;
      bytes += chunk.length;
      if (bytes > EXEC_LIMITS.maxStdoutBytes) {
        chunks.length = 0;
        stop('overflow');
        return;
      }
      chunks.push(chunk);
    });
    child.stdout?.on('error', () => { /* the pipe closes with the process; 'close' reports */ });
    // A persistent listener: an 'error' without one (a failed kill, say) would crash the gateway.
    child.on('error', (err) => {
      // Emitted when the program could not be started (no pid); other errors end in 'close'.
      if (!child.pid) finish(cannotStart(err));
    });
    // When the command itself exits, whatever it left running in its group goes with it, so
    // nothing outlives a run and no straggler holds the output pipe open.
    child.once('exit', () => killGroup());
    child.once('close', (code, signal) => {
      if (stopped === 'timeout') return finish({ reason: EXEC_REASONS.timeout, detail: `killed after ${cmd.timeoutMs} ms`, log: `did not finish within ${cmd.timeoutMs} ms and was killed` });
      if (stopped === 'overflow') return finish({ reason: EXEC_REASONS.parse, detail: `output over ${EXEC_LIMITS.maxStdoutBytes / 1024} KB`, log: `printed more than ${EXEC_LIMITS.maxStdoutBytes / 1024} KB and was killed` });
      if (stopped === 'cancelled') return finish({ reason: EXEC_REASONS.timeout, detail: 'stopped: the gateway is shutting down', log: 'stopped because the gateway is shutting down' });
      const exit = typeof code === 'number' ? code : signalCode(signal);
      finish({ code: exit, stdout: wantOutput ? Buffer.concat(chunks).toString('utf8') : '' });
    });
  });
}

/** Cut a string to `n` characters without leaving half a surrogate pair. */
function clip(s, n) {
  if (s.length <= n) return s;
  let cut = s.slice(0, n);
  if (/[\uD800-\uDBFF]$/.test(cut)) cut = cut.slice(0, -1);
  return cut;
}

/**
 * The value a tag gets from a run, or why it gets none.
 * @param {ExecCommand} cmd
 * @param {RunResult} run
 * @param {string} jsonPath
 * @returns {{value: number|string} | {error: {reason: string, detail?: string}}}
 */
export function valueFromRun(cmd, run, jsonPath = '') {
  if ('reason' in run) return { error: { reason: run.reason, detail: run.detail } };
  if (cmd.parse === 'exit') return { value: run.code };
  if (run.code !== 0) return { error: { reason: exitReason(run.code) } };
  const bad = (detail) => ({ error: { reason: EXEC_REASONS.parse, detail } });
  if (cmd.parse === 'number') {
    const m = NUMBER_RE.exec(run.stdout);
    const n = m ? Number(m[0]) : NaN;
    return Number.isFinite(n) ? { value: n } : bad('no number in the output');
  }
  if (cmd.parse === 'text') {
    const t = clip(run.stdout.trim(), EXEC_LIMITS.maxTextChars);
    return t ? { value: t } : bad('no output');
  }
  // json: parsed once per run, however many tags pick from it.
  if (!run.json) {
    try {
      run.json = { ok: true, value: JSON.parse(run.stdout) };
    } catch {
      run.json = { ok: false };
    }
  }
  if (!run.json.ok) return bad('the output is not JSON');
  const path = typeof jsonPath === 'string' ? jsonPath.trim() : '';
  const raw = path ? walkPath(run.json.value, path) : run.json.value;
  if (raw === undefined) return bad(`nothing at ${quote(path)}`);
  const v = normalizeValue(raw);
  if (v !== undefined) return { value: v };
  return bad(path ? `${quote(path)} is not a number, string or boolean` : 'the output is not a single value: set a JSON path');
}

const formatError = (e) => (e.detail ? `${e.reason}: ${e.detail}` : e.reason);
const ABORTED = Symbol('aborted');

function untilAborted(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) return Promise.resolve(ABORTED);
  return new Promise((resolve) => {
    const onAbort = () => resolve(ABORTED);
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then((v) => {
      signal.removeEventListener('abort', onAbort);
      resolve(v);
    });
  });
}

/**
 * Build the exec driver. Everything that touches the system is injectable for tests.
 * @param {{spawn?: Function, platform?: string, env?: Object<string, string|undefined>, uid?: number}} [deps]
 */
export function createExecDriver({ spawn = defaultSpawn, platform = process.platform, env = process.env, uid } = {}) {
  const fileDeps = () => ({ platform, uid: uid ?? process.geteuid?.() });
  return defineDriver({
    apiVersion: 1,
    name: 'exec',
    protocols: ['exec'],
    capabilities: {},

    /**
     * Called by the driver registry at gateway start (built-ins only): `exec` is listed in the
     * capability report only when at least one usable command is configured, and the command
     * names go in `sensorModels.exec` so the app can offer them.
     * @param {Object} options  The `exec` section (with CONFIG_FILE).
     * @param {{log?: import('../core/types.js').Logger}} [opts]
     */
    fromConfig(options, { log } = {}) {
      const setup = prepareExec(options, { log, ...fileDeps() });
      const names = [...setup.commands.keys()];
      return {
        advertise: names.length > 0,
        capabilities: names.length > 0 ? { sensorModels: { exec: names } } : {},
        options: { ...options, [CHECKED]: setup },
      };
    },

    /** @param {DriverContext} ctx */
    create(ctx) {
      const setup = ctx.options?.[CHECKED] ?? prepareExec(ctx.options ?? {}, { log: ctx.log, ...fileDeps() });
      // A fixed working directory: the driver's own data directory, else the filesystem root.
      const cwd = ctx.dataDir && existsSync(ctx.dataDir) ? ctx.dataDir : parsePath(process.cwd()).root;
      const childEnv = commandEnv(env, platform);
      /** @type {Map<string, {inflight: Promise<RunResult>|null, last: {at: number, result: RunResult}|null, state: string|null}>} */
      const states = new Map();
      /** Stop functions of the runs in flight, for shutdown. */
      const running = new Set();
      const track = (stopRun) => {
        running.add(stopRun);
        return () => running.delete(stopRun);
      };
      ctx.signal?.addEventListener('abort', () => { for (const stopRun of [...running]) stopRun(); }, { once: true });

      // Keyed by names a pushed configuration chooses: bounded, so a stream of new names cannot
      // grow it without end. Once full, further new names are not warned about (their tags still
      // report the reason).
      const warned = new Set();
      const warnOnce = (key, msg) => {
        if (warned.has(key) || warned.size >= WARN_ONCE_MAX) return;
        warned.add(key);
        ctx.log.warn(warned.size === WARN_ONCE_MAX ? `${msg} (further warnings like this are not logged until the gateway restarts)` : msg);
      };

      // Logged on change only: a failing command says so once, and once more when it works again.
      const noteOutcome = (cmd, st, result) => {
        const failed = 'reason' in result ? result : cmd.parse !== 'exit' && result.code !== 0 ? { reason: exitReason(result.code), log: `exited with code ${result.code}` } : null;
        const state = failed ? failed.reason : 'ok';
        if (state === st.state) return;
        const was = st.state;
        st.state = state;
        if (failed) ctx.log.warn(`exec: command "${cmd.name}" ${failed.log} (${failed.reason})`);
        else if (was) ctx.log.info(`exec: command "${cmd.name}" works again`);
      };

      /** The result of the command's current or last run, starting a run only when due. */
      const resultFor = (cmd) => {
        let st = states.get(cmd.name);
        if (!st) states.set(cmd.name, (st = { inflight: null, last: null, state: null }));
        if (st.inflight) return st.inflight;
        if (st.last && ctx.clock.now() - st.last.at < cmd.minIntervalMs) return Promise.resolve(st.last.result);
        if (ctx.signal?.aborted) return Promise.resolve({ reason: EXEC_REASONS.timeout, detail: 'stopped: the gateway is shutting down', log: 'not started: the gateway is shutting down' });
        const s = st;
        s.inflight = runCommand(cmd, { spawn, platform, env: childEnv, cwd, clock: ctx.clock, track }).then((result) => {
          s.last = { at: ctx.clock.now(), result };
          s.inflight = null;
          noteOutcome(cmd, s, result);
          return result;
        });
        return s.inflight;
      };

      return {
        async open(device) {
          return { deviceId: device.id };
        },

        /**
         * @param {{deviceId: string}} handle
         * @param {TagSpec[]} tags
         * @param {{signal?: AbortSignal}} [opts]
         * @returns {Promise<ReadResult>}
         */
        async read(handle, tags, { signal } = {}) {
          /** @type {Object<string, number|string>} */
          const values = {};
          /** @type {Object<string, {reason: string, detail?: string}>} */
          const failed = {};
          /** @type {Map<string, ExecCommand>} */
          const wanted = new Map();
          for (const tag of tags) {
            const name = (tag.metric || '').trim();
            if (setup.refused) {
              failed[tag.name] = { reason: EXEC_REASONS.configInsecure };
              continue;
            }
            const cmd = setup.commands.get(name);
            if (!cmd) {
              failed[tag.name] = { reason: EXEC_REASONS.unknownCommand, detail: name ? `no command ${quote(name)} in this gateway's config.json` : 'the tag names no command' };
              warnOnce(`unknown:${name}`, `exec: tag "${tag.name}" (device ${handle.deviceId}) names ${name ? `command ${quote(name)}` : 'no command'}, which is not in config.json — known: ${[...setup.commands.keys()].join(', ') || 'none'}`);
              continue;
            }
            if (cmd.parse !== 'json' && (tag.jsonPath || '').trim()) {
              warnOnce(`path:${tag.name}:${name}`, `exec: tag "${tag.name}" has a JSON path, but command "${name}" is parsed as ${cmd.parse}; the path is ignored`);
            }
            wanted.set(name, cmd);
          }

          const names = [...wanted.keys()];
          const runs = await untilAborted(Promise.all(names.map((n) => resultFor(/** @type {ExecCommand} */ (wanted.get(n))))), signal);
          if (runs === ABORTED) {
            // The command keeps running to its own timeout; a later read picks its result up.
            for (const tag of tags) failed[tag.name] ??= { reason: EXEC_REASONS.timeout, detail: 'the read was cancelled before the command finished' };
          } else {
            const byName = new Map(names.map((n, i) => [n, runs[i]]));
            for (const tag of tags) {
              if (failed[tag.name]) continue;
              const name = tag.metric.trim();
              const out = valueFromRun(/** @type {ExecCommand} */ (wanted.get(name)), byName.get(name), tag.jsonPath);
              if ('value' in out) values[tag.name] = out.value;
              else failed[tag.name] = out.error;
            }
          }

          /** @type {ReadResult} */
          const result = { values, reachable: true };
          const failures = Object.entries(failed);
          if (failures.length) result.errors = Object.fromEntries(failures.map(([k, e]) => [k, formatError(e)]));
          if (Object.keys(values).length === 0 && failures.length) {
            result.reachable = false;
            result.reason = failures[0][1].reason;
          }
          return result;
        },

        async close() {
          // Nothing per device: runs are shared by command and end on their own timeout.
        },
      };
    },
  });
}

/** The built-in exec driver. */
export const execDriver = createExecDriver();
export default execDriver;
