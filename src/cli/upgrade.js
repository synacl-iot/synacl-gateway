// `synacl-gateway upgrade` — prints the command that upgrades this copy, for the way it was
// installed. It runs nothing: install.sh, npm and Docker each own their upgrade, and an
// upgrade that needs sudo is the user's to type.

/** @typedef {import('../core/types.js').CliIO} CliIO */

import { accessSync, constants, existsSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { EXIT, parseCommandArgs } from './args.js';
import { createOutput } from './output.js';
import { version } from '../index.js';

const INSTALL_URL = 'https://synacl.com/install';
const IMAGE = 'ghcr.io/synacl-iot/synacl-gateway';

export const USAGE = `Usage: synacl-gateway upgrade

Prints the command that upgrades this copy of synacl-gateway to the latest release, for the
way it was installed (install.sh, npm or the Docker image). It runs nothing itself.

Options:
  -h, --help  show this help
`;

/**
 * How the package at `root` was installed. install.sh builds carry an `install-method` file
 * next to lib/ (the package); everything else is told apart by where the package lives.
 * install.sh puts a user's copy in ~/.local/lib/synacl-gateway and a system-wide one in /opt.
 * @param {{root: string, platform?: string, exists?: (p: string) => boolean, read?: (p: string) => string}} where
 * @returns {{method: 'tarball'|'npm-global'|'npm-local'|'npx'|'docker'|'source'|'unknown',
 *   root: string, prefix?: string, system?: boolean, target?: string, node?: string, project?: string}}
 */
export function detectInstall({ root, platform = process.platform, exists = existsSync, read = (p) => readFileSync(p, 'utf8') }) {
  const prefix = dirname(root);
  const marker = join(prefix, 'install-method');
  if (exists(marker)) {
    const [method, ...rest] = read(marker).split('\n').map((l) => l.trim());
    if (method === 'tarball') {
      const info = Object.fromEntries(rest.map((l) => l.split('=')).filter((kv) => kv.length === 2));
      const system = !/[\\/]\.local[\\/]lib[\\/]synacl-gateway$/.test(prefix);
      return { method: 'tarball', root, prefix, system, target: info.target, node: info.node };
    }
  }
  const parts = root.split(/[\\/]/).filter(Boolean);
  if (parts.includes('_npx')) return { method: 'npx', root };
  if (root === '/app' && (exists('/.dockerenv') || exists('/run/.containerenv'))) return { method: 'docker', root };
  if (parts.at(-2) === 'node_modules') {
    // <prefix>/lib/node_modules on Unix, %APPDATA%\npm\node_modules on Windows.
    const global = parts.at(-3) === 'lib' || (platform === 'win32' && parts.at(-3)?.toLowerCase() === 'npm');
    return global ? { method: 'npm-global', root } : { method: 'npm-local', root, project: dirname(dirname(root)) };
  }
  if (exists(join(root, '.git'))) return { method: 'source', root };
  return { method: 'unknown', root };
}

/**
 * The lines to print for an install.
 * @param {ReturnType<typeof detectInstall>} inst
 * @param {{writable: (p: string) => boolean, root: boolean}} env
 */
export function upgradeAdvice(inst, { writable, root }) {
  const sudo = (p) => (!root && !writable(p) ? 'sudo ' : '');
  switch (inst.method) {
    case 'tarball': {
      const built = [inst.target, inst.node && `Node.js ${inst.node}`].filter(Boolean).join(', ');
      let cmd = `curl -fsSL ${INSTALL_URL} | sh`;
      let who = '';
      if (inst.system && !root) cmd = writable(dirname(inst.prefix)) ? `${cmd} -s -- --system` : `curl -fsSL ${INSTALL_URL} | sudo sh`;
      else if (!inst.system && root) who = ` Run it as the user who owns ${inst.prefix}, not as root.`;
      return {
        about: `installed by install.sh in ${inst.prefix}${built ? ` (${built})` : ''}`,
        commands: [cmd],
        after: `It replaces this copy in place and restarts a running synacl-gateway service that uses it (or prints the line to do so).${who}`,
      };
    }
    case 'npm-global':
      return {
        about: `installed with npm i -g in ${inst.root}`,
        commands: [`${sudo(inst.root)}npm i -g synacl-gateway@latest`],
        after: 'Then, if it runs as a service: sudo systemctl restart synacl-gateway',
      };
    case 'npm-local':
      return {
        about: `a dependency of the project in ${inst.project}`,
        commands: [`cd ${inst.project} && npm i synacl-gateway@latest`],
      };
    case 'npx':
      return {
        about: 'running from the npx cache',
        commands: ['npx -y synacl-gateway@latest …'],
        after: `npx -y synacl-gateway@latest always runs the newest release. To install it for good: curl -fsSL ${INSTALL_URL} | sh (or npm i -g synacl-gateway)`,
      };
    case 'docker':
      return {
        about: `the Docker image ${IMAGE}`,
        commands: [`docker pull ${IMAGE}:latest`],
        after: 'Run this on the host, then recreate the container with the same docker run line (with Compose: docker compose pull && docker compose up -d).',
      };
    case 'source':
      return {
        about: `a git checkout in ${inst.root}`,
        commands: [`cd ${inst.root} && git pull && npm ci --omit=dev`],
      };
    default:
      return {
        about: `running from ${inst.root}`,
        commands: [],
        after: `Upgrade it the way it was installed. A fresh install: curl -fsSL ${INSTALL_URL} | sh (or npm i -g synacl-gateway@latest)`,
      };
  }
}

/**
 * @param {{root?: string, platform?: string, exists?: (p: string) => boolean,
 *   read?: (p: string) => string, writable?: (p: string) => boolean, isRoot?: boolean}} [deps]
 */
export function createUpgradeCommand(deps = {}) {
  /** @param {string[]} argv @param {CliIO} io */
  return async function upgrade(argv, io) {
    const out = createOutput(io);
    let values;
    try {
      ({ values } = parseCommandArgs(argv, {}));
    } catch (err) {
      out.error(err.message, 'Run "synacl-gateway upgrade --help" for details.');
      return EXIT.USAGE;
    }
    if (values.help) { io.stdout.write(USAGE); return EXIT.OK; }

    let root = deps.root ?? fileURLToPath(new URL('../..', import.meta.url));
    try { root = realpathSync(root); } catch { /* keep as given */ }
    const inst = detectInstall({ root, platform: deps.platform, exists: deps.exists, read: deps.read });
    const writable = deps.writable ?? ((p) => { try { accessSync(p, constants.W_OK); return true; } catch { return false; } });
    const isRoot = deps.isRoot ?? (typeof process.getuid === 'function' && process.getuid() === 0);
    const advice = upgradeAdvice(inst, { writable, root: isRoot });

    out.line(`synacl-gateway ${version}, ${advice.about}.`);
    if (advice.commands.length) {
      out.line();
      out.line('To upgrade to the latest release:');
      for (const c of advice.commands) out.line(`  ${c}`);
    }
    if (advice.after) {
      out.line();
      out.line(advice.after);
    }
    return EXIT.OK;
  };
}

export default createUpgradeCommand();
