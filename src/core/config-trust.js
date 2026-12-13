// Can config.json be trusted with what runs inside this process? Two of its settings decide that:
// `exec.commands` (whoever can write the file chooses what the gateway runs) and `drivers` (code
// imported into the gateway). Both are refused when someone other than this process's user (or
// root) could change the file, or could replace it in the directory that holds it.
//
// The facts are gathered ONCE, when the file is read (loadFileConfig in src/cli/args.js): the
// fstat of the very descriptor the bytes came from — so a file swapped in after the read cannot
// pass for the one that was read — and a stat of the directory holding it (and, for a symlink,
// of the directory holding its target). They travel with the config under a Symbol, which neither
// a config.json nor a pushed configuration can set, and the verdict is computed from them: the
// path is never statted again. Parent directories above that one are not checked.
// POSIX only: on Windows nothing is checked (the modes mean nothing there).

import { closeSync, existsSync, fstatSync, lstatSync, openSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';

/** The path config.json was read from (set by loadFileConfig; a Symbol, so no file can set it). */
export const CONFIG_FILE = Symbol.for('synacl-gateway.configFile');
/**
 * What loadFileConfig saw when it read the file: `{file: {mode, uid}, dirs: [{path, mode, uid} | {path, error}]}`,
 * or `null` when the configuration came from the environment alone (no file was read).
 */
export const CONFIG_STAT = Symbol.for('synacl-gateway.configStat');
/** The driver registry's verdict (a TrustVerdict), handed to the built-ins with their options. */
export const CONFIG_TRUST = Symbol.for('synacl-gateway.configTrust');

/**
 * @typedef {{mode: number, uid: number}} Owner
 * @typedef {{file: Owner, dirs: Array<{path: string, mode?: number, uid?: number, error?: string}>}} ConfigStat
 * @typedef {{why: string, fix: string}} TrustProblem
 * @typedef {{file: string|null, problem: TrustProblem|null}} TrustVerdict
 */

/**
 * The facts about an open file: fstat of the descriptor, and a stat of its directory (plus the
 * directory of the symlink's target when `path` is a symlink).
 * @param {number} fd
 * @param {string} path
 * @returns {ConfigStat}
 */
export function statOpenFile(fd, path) {
  const st = fstatSync(fd);
  const dirs = [dirname(path)];
  try {
    if (lstatSync(path).isSymbolicLink()) {
      const real = dirname(realpathSync(path));
      if (!dirs.includes(real)) dirs.push(real);
    }
  } catch { /* the directory checks below report what cannot be read */ }
  return {
    file: { mode: st.mode, uid: st.uid },
    dirs: dirs.map((d) => {
      try {
        const s = statSync(d);
        return { path: d, mode: s.mode, uid: s.uid };
      } catch (err) {
        return { path: d, error: err?.code ?? 'error' };
      }
    }),
  };
}

/**
 * Read a file through one descriptor: its text, and the facts about exactly that file.
 * Throws what openSync/readFileSync throw (ENOENT included).
 * @param {string} path
 * @returns {{text: string, stat: ConfigStat}}
 */
export function readFileWithStat(path) {
  const fd = openSync(path, 'r');
  try {
    const text = readFileSync(fd, 'utf8');
    return { text, stat: statOpenFile(fd, path) };
  } finally {
    closeSync(fd);
  }
}

const octal = (m) => m.toString(8).padStart(3, '0');
function writers(mode) {
  const who = [];
  if (mode & 0o020) who.push('its group');
  if (mode & 0o002) who.push('every user');
  return who.join(' and ');
}

/**
 * Why a file with these facts must not be trusted with commands or code, or null when it can be:
 * the file writable by its owner alone and owned by this user or root; its directory not writable
 * by group or others (unless sticky, as /tmp is) and owned by this user or root.
 * @param {ConfigStat|null|undefined} stat
 * @param {string} file  For the fix.
 * @param {{platform?: string, uid?: number}} [opts]
 * @returns {TrustProblem|null}
 */
export function configTrustProblem(stat, file, { platform = process.platform, uid = process.geteuid?.() } = {}) {
  if (!stat || platform === 'win32') return null;
  const ours = (owner) => typeof uid !== 'number' || owner === uid || owner === 0;
  const mode = stat.file.mode & 0o777;
  const w = writers(mode);
  if (w) return { why: `it is writable by ${w} (mode ${octal(mode)})`, fix: `chmod 600 ${file}` };
  if (!ours(stat.file.uid)) {
    return { why: `it is owned by another user (uid ${stat.file.uid}), who could change it`, fix: `make the gateway's user its owner: sudo chown <user> ${file}` };
  }
  for (const d of stat.dirs ?? []) {
    if (d.error) return { why: `the permissions of its directory ${d.path} cannot be checked (${d.error})`, fix: `make ${d.path} readable by the gateway's user` };
    const dmode = /** @type {number} */ (d.mode);
    const dw = writers(dmode & 0o777);
    if (dw && !(dmode & 0o1000)) {
      return { why: `its directory ${d.path} is writable by ${dw} (mode ${octal(dmode & 0o777)}), so the file can be replaced`, fix: `chmod go-w ${d.path}` };
    }
    if (!ours(/** @type {number} */ (d.uid))) {
      return { why: `its directory ${d.path} is owned by another user (uid ${d.uid}), who could replace the file`, fix: `keep config.json in a directory the gateway's user owns (or sudo chown <user> ${d.path})` };
    }
  }
  return null;
}

/**
 * The verdict for a config object, worked out once (the driver registry calls this when it is
 * created). From the facts loadFileConfig carried when it read the config; a config built in
 * code carries none, and then the file it names (CONFIG_FILE), else the default location when a
 * file is there, is opened and checked now. Configuration from the environment alone (no file):
 * nothing to check — and nothing from a file to trust, so no exec commands and no drivers.
 * @param {Object} config
 * @param {{home: string, platform?: string, uid?: number}} opts
 * @returns {TrustVerdict}
 */
export function configTrust(config, { home, platform, uid }) {
  const opts = { ...(platform !== undefined ? { platform } : {}), ...(uid !== undefined ? { uid } : {}) };
  if (config && Object.hasOwn(config, CONFIG_STAT)) {
    const file = config[CONFIG_FILE] ?? null;
    return { file, problem: file ? configTrustProblem(config[CONFIG_STAT], file, opts) : null };
  }
  const defaultFile = join(home, 'config.json');
  const file = config?.[CONFIG_FILE] ?? (existsSync(defaultFile) ? defaultFile : null);
  if (!file) return { file: null, problem: null };
  if ((platform ?? process.platform) === 'win32') return { file, problem: null };
  let stat;
  try {
    const fd = openSync(file, 'r');
    try { stat = statOpenFile(fd, file); } finally { closeSync(fd); }
  } catch (err) {
    return { file, problem: { why: `its permissions cannot be checked (${err?.code ?? 'error'})`, fix: `make ${file} readable by the gateway's user` } };
  }
  return { file, problem: configTrustProblem(stat, file, opts) };
}
