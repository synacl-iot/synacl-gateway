// `sgw wrap` — run a job and report it to a Synacl heartbeat monitor:
//
//   sgw wrap [--key <k> | --monitor <name>] [--output failure|always|never] [-q] -- <command> [args…]
//
// `GET <base>/<key>/start` goes out as the job starts, `POST <base>/<key>/<exit code>` with
// `{duration_s, output?}` when it ends. Rules that run through this file:
//   - The exit code is ALWAYS the job's: 128+n after signal n, 127 when the command is not
//     found, 126 when it cannot be run. Nothing about the pings changes it, and a missing or
//     unreadable key does not stop the job either: it runs unreported, with one line saying why.
//   - The key is the whole credential. It is never printed, and neither is any ping URL. It
//     does not reach the job either: the job gets our environment without SYNACL_PING_KEY,
//     SYNACL_PASS and SYNACL_PASSWORD. A ping.json other users can read or change is not used.
//   - The job's output reaches our stdout/stderr byte for byte (the raw streams, not the
//     redacting ones), and only its last 256 characters, cleaned, ever leave the machine — by
//     default only when the job failed.
//   - No shell: the command and its arguments go to the OS exactly as given.

/** @typedef {import('../core/types.js').CliIO} CliIO */

import { spawn as spawnChild } from 'node:child_process';
import { closeSync, fstatSync, openSync, readFileSync } from 'node:fs';
import { constants as osConstants } from 'node:os';
import { join } from 'node:path';
import { EXIT, isLocalHost, parseCommandArgs } from './args.js';
import { version } from '../index.js';

export const DEFAULT_PING_URL = 'https://ping.synacl.com';
/** The monitor keeps at most this many characters of a string field (UTF-16 units, as JS counts). */
export const OUTPUT_MAX = 256;
/** What a ping key looks like (the platform issues `whsk_` + 48 hex or 20–64 of these). Never a `/`. */
export const KEY_RE = /^[A-Za-z0-9_-]{16,128}$/;
const OUTPUTS = ['failure', 'always', 'never'];
/** Secrets in our environment the job has no business with (SYNACL_PASS_FILE is only a path: it stays). */
export const CHILD_ENV_DROPPED = Object.freeze(['SYNACL_PING_KEY', 'SYNACL_PASS', 'SYNACL_PASSWORD']);
const FORWARDED = ['SIGINT', 'SIGTERM', 'SIGHUP'];
/** Raw bytes kept for the tail: generous, because colour codes and progress bars are stripped from it. */
const TAIL_BYTES = 64 * 1024;
/** After the job exits, how long its stdio may stay open (a background process it left holding it). */
const CLOSE_GRACE_MS = 2000;

const OPTIONS = {
  key: { type: 'string' },
  monitor: { type: 'string' },
  output: { type: 'string' },
  quiet: { type: 'boolean', short: 'q' },
};

export function usage(prog = 'synacl-gateway') {
  return `Usage: ${prog} wrap [--key <key> | --monitor <name>] [--output failure|always|never] [-q] -- <command> [args…]

Runs <command> and reports it to a Synacl heartbeat monitor: a start ping when it starts,
then its exit code and run time when it ends. The exit code of ${prog} wrap is always the
command's own. Everything after -- belongs to the command.

The key (from the monitor's ping URL) comes from --key, else --monitor <name> looked up in
$SYNACL_GATEWAY_HOME/ping.json ({"<name>": "<key>"}, mode 0600: a ping.json other users can
read is not used), else $SYNACL_PING_KEY. On a shared machine prefer ping.json or
SYNACL_PING_KEY: --key is visible to other users in the process list. The command does not
get SYNACL_PING_KEY, SYNACL_PASS or SYNACL_PASSWORD in its environment.

Options:
  --key <key>        the monitor's ping key
  --monitor <name>   look the key up in ping.json
  --output <when>    send the last 256 characters of the command's output (colours and
                     control characters removed): failure (default: only when the exit code
                     is not 0), always, or never
  -q, --quiet        no warning when the result could not be reported
  -h, --help         show this help

Environment:
  SYNACL_PING_KEY    the key, when neither --key nor --monitor is given
  SYNACL_PING_URL    the ping address (default ${DEFAULT_PING_URL})

The command's output passes through a pipe, so some programs print it without colours;
with --output never it goes straight to the terminal. No shell is involved: write
sh -c '…' to use pipes or variables.

Example (crontab):
  0 3 * * * ${prog} wrap --monitor nightly-backup -- /usr/local/bin/backup.sh
`;
}

/** The last `size` bytes written, in order. */
export class TailBuffer {
  constructor(size = TAIL_BYTES) {
    this.buf = Buffer.alloc(size);
    this.size = size;
    this.pos = 0;
    this.full = false;
  }

  /** @param {Buffer|string} chunk */
  push(chunk) {
    const c = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
    const n = c.length;
    if (n === 0) return;
    if (n >= this.size) {
      c.copy(this.buf, 0, n - this.size);
      this.pos = 0;
      this.full = true;
      return;
    }
    const room = this.size - this.pos;
    if (n < room) {
      c.copy(this.buf, this.pos);
      this.pos += n;
      return;
    }
    c.copy(this.buf, this.pos, 0, room);
    c.copy(this.buf, 0, room);
    this.pos = n - room;
    this.full = true;
  }

  bytes() {
    return this.full ? Buffer.concat([this.buf.subarray(this.pos), this.buf.subarray(0, this.pos)]) : Buffer.from(this.buf.subarray(0, this.pos));
  }

  /** The tail as text: a multi-byte character the window cut in half at the start is dropped. */
  text() {
    const b = this.bytes();
    let i = 0;
    if (this.full) while (i < 3 && i < b.length && (b[i] & 0xc0) === 0x80) i++;
    return new TextDecoder('utf-8').decode(b.subarray(i));
  }
}

// OSC (…BEL or ST), DCS/SOS/PM/APC (…ST), CSI (ESC [ or 0x9B, parameters, final byte), and
// the short ESC sequences (charset selection, save cursor, keypad modes …).
const ANSI_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?|\x1b[PX^_][^\x1b]*(?:\x1b\\)?|(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]|\x1b[ -/]*[0-~]?/g;
// Every C0/C1 control except the newline, DEL, and the bidirectional overrides (they reorder
// what a reader sees).
const CONTROL_RE = /[\x00-\x09\x0b-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

/**
 * The `output` field: the last OUTPUT_MAX characters of the text, ANSI sequences and control
 * characters removed (newlines kept, a carriage-return-overwritten line reduced to what a
 * terminal would show), never starting with half a surrogate pair. '' when nothing is left.
 * @param {string} text
 */
export function tailText(text, max = OUTPUT_MAX) {
  const lines = String(text).replace(ANSI_RE, '').replace(/\r\n/g, '\n').split('\n')
    .map((line) => line.slice(line.lastIndexOf('\r') + 1).replace(/\t/g, ' ').replace(CONTROL_RE, '').trimEnd());
  const clean = lines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
  if (clean.length <= max) return clean;
  let cut = clean.slice(clean.length - max);
  if (/^[\uDC00-\uDFFF]/.test(cut)) cut = cut.slice(1); // a pair the cut split: drop its second half
  return cut.trimStart();
}

/** 128+n for a signal, the code otherwise. */
export function exitCodeOf({ code, signal }) {
  if (signal) {
    const n = osConstants.signals[signal];
    return Number.isInteger(n) ? 128 + n : 128;
  }
  return Number.isInteger(code) ? code : 1;
}

/** Shell conventions: 127 not found, 126 found but not runnable. */
function spawnFailure(err) {
  const code = err?.code;
  if (code === 'ENOENT' || code === 'ENOTDIR') return { exit: 127, what: 'command not found' };
  return { exit: 126, what: `cannot run it (${typeof code === 'string' ? code : 'error'})` };
}

/** Only something shaped like a command name is repeated (never an argument). */
function commandLabel(file) {
  return String(file).replace(CONTROL_RE, '').replace(/[\r\n]/g, '').slice(0, 200);
}

/** Reads a file through one descriptor: its text and the mode of exactly that file. */
function readWithMode(path) {
  const fd = openSync(path, 'r');
  try {
    const text = readFileSync(fd, 'utf8');
    return { text, mode: fstatSync(fd).mode };
  } finally {
    closeSync(fd);
  }
}

/** The job's environment: ours, without the secrets it has no business with. */
export function childEnv(env) {
  const out = { ...env };
  for (const k of CHILD_ENV_DROPPED) delete out[k];
  return out;
}

/**
 * Where the key comes from: --key, else --monitor in ping.json, else SYNACL_PING_KEY — an
 * explicit flag always beats the environment. A ping.json other users can read (or change) is
 * refused, as the contract says 0600: its keys are credentials.
 * @returns {{key: string} | {problem: string}}
 */
function resolveKey(values, io, deps) {
  if (values.key !== undefined) return { key: values.key };
  if (values.monitor === undefined) {
    const fromEnv = io.env.SYNACL_PING_KEY;
    if (!fromEnv) return { problem: 'no ping key: pass --key <key> or --monitor <name>, or set SYNACL_PING_KEY' };
    return KEY_RE.test(fromEnv) ? { key: fromEnv } : { problem: 'SYNACL_PING_KEY does not look like a ping key (letters, digits, _ and -)' };
  }
  const file = join(io.home, 'ping.json');
  const name = values.monitor;
  const shown = /^[A-Za-z0-9 _.:@-]{1,64}$/.test(name) ? `"${name}"` : '(the name given)';
  let read;
  try {
    read = deps.readFileWithMode(file);
  } catch (err) {
    return {
      problem: err?.code === 'ENOENT' ? `no ${file}; create it as {"<name>": "<key>"} with mode 0600, or pass --key` : `cannot read ${file} (${err?.code ?? 'error'})`,
    };
  }
  if (deps.platform !== 'win32') {
    const mode = read.mode & 0o777;
    if (mode & 0o077) {
      return { problem: `${file} can be read or changed by other users (mode ${mode.toString(8).padStart(4, '0')}), so its keys are not used: chmod 600 ${file}` };
    }
  }
  let doc;
  try { doc = JSON.parse(read.text); } catch { return { problem: `${file} is not valid JSON (expected {"<name>": "<key>"})` }; }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return { problem: `${file} must contain a JSON object: {"<name>": "<key>"}` };
  if (!Object.hasOwn(doc, name)) return { problem: `no monitor ${shown} in ${file}` };
  const key = doc[name];
  if (typeof key !== 'string' || !KEY_RE.test(key)) return { problem: `the key for ${shown} in ${file} does not look like a ping key` };
  return { key };
}

/** The ping base from SYNACL_PING_URL: https, or http to a local address only (the key is in the path). */
function resolveBase(env) {
  const raw = env.SYNACL_PING_URL || DEFAULT_PING_URL;
  let u;
  try { u = new URL(raw); } catch { return { problem: 'SYNACL_PING_URL is not a valid URL' }; }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return { problem: 'SYNACL_PING_URL must be an https:// address' };
  if (u.protocol === 'http:' && !isLocalHost(u.hostname)) return { problem: 'SYNACL_PING_URL must use https:// (over http:// the key would cross the network in clear text)' };
  if (u.username || u.password) return { problem: 'SYNACL_PING_URL must not contain credentials' };
  return { base: `${u.origin}${u.pathname.replace(/\/+$/, '')}` };
}

/**
 * One HTTP request with a timeout. Never throws; the answer never includes the URL.
 * A ref'd timer, not AbortSignal.timeout(): the wait must keep the process alive.
 * @returns {Promise<{ok: true} | {ok: false, retry: boolean, reason: string}>}
 */
async function request(fetchImpl, url, init, timeoutMs) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, { ...init, signal: ctl.signal, redirect: 'error' });
    await res.arrayBuffer?.().catch(() => {}); // free the connection
    if (res.ok) return { ok: true };
    if (res.status === 404) return { ok: false, retry: false, reason: 'the ping address answered 404 — check the key or the monitor name' };
    return { ok: false, retry: res.status === 429 || res.status >= 500, reason: `HTTP ${res.status}` };
  } catch (err) {
    if (ctl.signal.aborted) return { ok: false, retry: true, reason: `no answer within ${Math.round(timeoutMs / 1000)} s` };
    const code = err?.cause?.code ?? err?.code;
    return { ok: false, retry: true, reason: `network error${typeof code === 'string' && /^[A-Z0-9_]{2,40}$/.test(code) ? ` (${code})` : ''}` };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Copies a child stream to `target` with backpressure, and into the tail. A target that
 * errors (a closed pipe, a vanished terminal) is dropped; the child is never left blocked.
 */
function tee(source, target, tail) {
  let broken = false;
  const resume = () => source.resume();
  target.on?.('error', () => { broken = true; resume(); });
  source.on('data', (chunk) => {
    tail?.push(chunk);
    if (broken) return;
    let ok = true;
    try { ok = target.write(chunk); } catch { broken = true; return; }
    if (!ok && typeof target.once === 'function') {
      source.pause();
      target.once('drain', resume);
    }
  });
}

/** Resolves when the child has exited and its stdio closed (or CLOSE_GRACE_MS after exit). */
function waitForChild(child) {
  return new Promise((resolve) => {
    let exited = null;
    let timer = null;
    let done = false;
    const finish = (r) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(r);
    };
    child.on('error', (err) => { if (child.pid === undefined) finish({ spawnError: err }); });
    child.once('exit', (code, signal) => {
      exited = { code, signal };
      timer = setTimeout(() => finish(exited), CLOSE_GRACE_MS);
    });
    child.once('close', (code, signal) => finish(exited ?? { code, signal }));
  });
}

/**
 * @param {{
 *   spawn?: typeof spawnChild, fetch?: typeof fetch, now?: () => number, sleep?: (ms: number) => Promise<void>,
 *   platform?: string, signals?: {on: Function, removeListener: Function},
 *   readFileWithMode?: (p: string) => {text: string, mode: number}, startTimeoutMs?: number, finishTimeoutMs?: number, retryWaitsMs?: number[],
 * }} [deps]  Injected in tests; defaults are the real ones.
 */
export function createWrapCommand(deps = {}) {
  const d = {
    spawn: spawnChild,
    fetch: globalThis.fetch,
    now: () => Date.now(),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    platform: process.platform,
    signals: process,
    readFileWithMode: readWithMode,
    // The whole report fits in ~20 s even against a host that accepts and never answers: the
    // finish waits for the start (≤ 5 s, usually long settled), then 3 tries: 4 + 1 + 4 + 2 + 4.
    startTimeoutMs: 5000,
    finishTimeoutMs: 4000,
    retryWaitsMs: [1000, 2000],
    ...deps,
  };

  /** @param {string[]} argv @param {CliIO} io */
  return async function wrap(argv, io) {
    const prog = io.prog ?? 'synacl-gateway';
    const say = (text) => io.stderr.write(`${prog} wrap: ${text}\n`);
    const usageError = (text) => {
      io.stderr.write(`error: ${text}\n  Run "${prog} wrap --help" for the usage.\n`);
      return EXIT.USAGE;
    };

    // Our flags end at the first `--`; everything after it is the command's, never ours.
    const sep = argv.indexOf('--');
    const ours = sep === -1 ? argv : argv.slice(0, sep);
    const command = sep === -1 ? [] : argv.slice(sep + 1);
    let values = null;
    let parseError = null;
    try {
      ({ values } = parseCommandArgs(ours, OPTIONS));
    } catch (err) {
      parseError = err;
    }
    if (values?.help) { io.stdout.write(usage(prog)); return EXIT.OK; }
    if (sep === -1) {
      return usageError(parseError && !/unexpected argument/.test(parseError.message)
        ? parseError.message
        : `put -- before the command, e.g. ${prog} wrap --monitor nightly-backup -- /usr/local/bin/backup.sh`);
    }
    if (parseError) return usageError(parseError.message);
    if (command.length === 0) return usageError('no command after --');
    if (values.key !== undefined && values.monitor !== undefined) return usageError('use --key or --monitor, not both');
    const output = values.output ?? 'failure';
    if (!OUTPUTS.includes(output)) return usageError('--output must be failure, always or never');
    if (values.key !== undefined && !KEY_RE.test(values.key)) {
      return usageError('--key does not look like a ping key (16–128 letters, digits, _ and -: the last part of the monitor\'s ping URL)');
    }
    if (values.monitor !== undefined && !values.monitor) return usageError('--monitor needs a name');

    // Key and address problems never stop the job: it runs, unreported, and we say why.
    const quiet = Boolean(values.quiet);
    const resolved = resolveKey(values, io, d);
    const where = resolveBase(io.env);
    let target = null;
    if ('problem' in resolved) say(`${resolved.problem} — running the command without reporting it`);
    else if (where.problem) say(`${where.problem} — running the command without reporting it`);
    else {
      target = { key: resolved.key, base: where.base };
      // Belt and braces: whatever we print, the key comes out as ***.
      io.stdout.addSecret?.(resolved.key);
      io.stderr.addSecret?.(resolved.key);
    }
    const headers = { 'user-agent': `synacl-gateway/${version} wrap` };
    const url = (signal) => `${target.base}/${encodeURIComponent(target.key)}/${signal}`;

    // ── The job ──
    const capture = output !== 'never';
    const tail = capture ? new TailBuffer() : null;
    const [file, ...args] = command;
    const startedAt = d.now();
    let child = null;
    let result;
    try {
      child = d.spawn(file, args, {
        stdio: capture ? ['inherit', 'pipe', 'pipe'] : 'inherit',
        env: childEnv(io.env),
        shell: false,
        windowsHide: false,
      });
    } catch (err) {
      result = { spawnError: err };
    }
    // Fired with the spawn, never awaited before it: the start ping must not delay the job.
    const started = target ? request(d.fetch, url('start'), { method: 'GET', headers }, d.startTimeoutMs) : Promise.resolve(null);

    // Forward the stop signals (Windows: the console already delivers Ctrl-C to the command,
    // and kill() there would end it at once — so we only stay alive to report).
    const forward = (sig) => () => {
      if (d.platform === 'win32' || !child || child.exitCode !== null || child.signalCode !== null) return;
      try { child.kill(sig); } catch { /* already gone */ }
    };
    const handlers = FORWARDED.map((sig) => [sig, forward(sig)]);
    for (const [sig, h] of handlers) d.signals.on(sig, h);
    try {
      if (child) {
        if (capture) {
          tee(child.stdout, io.rawStdout ?? io.stdout, tail);
          tee(child.stderr, io.rawStderr ?? io.stderr, tail);
        }
        result = await waitForChild(child);
      }
    } finally {
      for (const [sig, h] of handlers) d.signals.removeListener(sig, h);
    }
    const durationMs = Math.max(0, d.now() - startedAt);

    let code;
    if (result.spawnError) {
      const f = spawnFailure(result.spawnError);
      code = f.exit;
      const line = `${commandLabel(file)}: ${f.what}`;
      say(line);
      tail?.push(`${line}\n`);
      if (d.platform === 'win32' && result.spawnError.code === 'EINVAL') say('batch files (.bat, .cmd) need a shell on Windows: -- cmd /c <file>');
    } else {
      code = exitCodeOf(result);
    }

    // ── The report ──
    if (target) {
      const body = { duration_s: Math.round(durationMs) / 1000 };
      if (tail && (output === 'always' || (output === 'failure' && code !== 0))) {
        const text = tailText(tail.text());
        if (text) body.output = text;
      }
      // The platform takes 0–255; anything else (a Windows status code) is a plain failure.
      const signal = Number.isInteger(code) && code >= 0 && code <= 255 ? String(code) : 'fail';
      // The start goes first, or a fast job's finish could overtake it.
      await started;
      let last;
      for (let attempt = 0; attempt <= d.retryWaitsMs.length; attempt++) {
        if (attempt > 0) await d.sleep(d.retryWaitsMs[attempt - 1]);
        last = await request(d.fetch, url(signal), {
          method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify(body),
        }, d.finishTimeoutMs);
        if (last.ok || !last.retry) break;
      }
      if (!last.ok && !quiet) {
        const tries = last.retry ? ` after ${d.retryWaitsMs.length + 1} tries` : '';
        say(`could not report the result to the monitor (${last.reason}${tries}); the exit code (${code}) is the command's as always`);
      }
    }
    return code;
  };
}

export default createWrapCommand();
