import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EXIT } from '../../src/cli/args.js';
import { main } from '../../src/cli/main.js';
import { createUpgradeCommand, detectInstall } from '../../src/cli/upgrade.js';
import { makeIo, tmpHome } from '../_support/cli/helpers.js';

const MARKER = 'tarball\ntarget=linux-arm64\nnode=24.24.0\n';

/** A fake filesystem: path → file text. */
const fs = (files) => ({ exists: (p) => Object.hasOwn(files, p.replace(/\\/g, '/')), read: (p) => files[p.replace(/\\/g, '/')] });

async function run(t, deps) {
  const io = makeIo({ home: tmpHome(t) });
  const code = await createUpgradeCommand({ platform: 'linux', isRoot: false, writable: () => false, ...deps })([], io);
  return { code, out: io.out() };
}

test('install.sh, for a user: the plain install line', async (t) => {
  const root = '/home/pi/.local/lib/synacl-gateway/lib';
  const { code, out } = await run(t, { root, ...fs({ '/home/pi/.local/lib/synacl-gateway/install-method': MARKER }) });
  assert.equal(code, EXIT.OK);
  assert.match(out, /installed by install\.sh in \/home\/pi\/\.local\/lib\/synacl-gateway \(linux-arm64, Node\.js 24\.24\.0\)/);
  assert.match(out, /^ {2}curl -fsSL https:\/\/synacl\.com\/install \| sh$/m);
});

test('install.sh, system-wide: sudo sh, or --system when /opt is writable, or plain as root', async (t) => {
  const root = '/opt/synacl-gateway/lib';
  const files = fs({ '/opt/synacl-gateway/install-method': MARKER });
  assert.match((await run(t, { root, ...files })).out, /^ {2}curl -fsSL https:\/\/synacl\.com\/install \| sudo sh$/m);
  assert.match((await run(t, { root, ...files, writable: () => true })).out, /^ {2}curl -fsSL https:\/\/synacl\.com\/install \| sh -s -- --system$/m);
  assert.match((await run(t, { root, ...files, isRoot: true })).out, /^ {2}curl -fsSL https:\/\/synacl\.com\/install \| sh$/m);
  const userCopyAsRoot = await run(t, { root: '/home/pi/.local/lib/synacl-gateway/lib', ...fs({ '/home/pi/.local/lib/synacl-gateway/install-method': MARKER }), isRoot: true });
  assert.match(userCopyAsRoot.out, /as the user who owns \/home\/pi\/\.local\/lib\/synacl-gateway, not as root/);
});

test('npm -g: npm i -g synacl-gateway@latest, with sudo when the package is not writable', async (t) => {
  const root = '/usr/lib/node_modules/synacl-gateway';
  assert.match((await run(t, { root, ...fs({}) })).out, /^ {2}sudo npm i -g synacl-gateway@latest$/m);
  const nvm = await run(t, { root: '/home/pi/.nvm/versions/node/v22.9.0/lib/node_modules/synacl-gateway', ...fs({}), writable: () => true });
  assert.match(nvm.out, /^ {2}npm i -g synacl-gateway@latest$/m);
  assert.match(nvm.out, /sudo systemctl restart synacl-gateway/);
  assert.equal(detectInstall({ root: 'C:\\Users\\pi\\AppData\\Roaming\\npm\\node_modules\\synacl-gateway', platform: 'win32', ...fs({}) }).method, 'npm-global');
});

test('npx, a project dependency, the Docker image, a git checkout', async (t) => {
  assert.match((await run(t, { root: '/home/pi/.npm/_npx/9f86d081/node_modules/synacl-gateway', ...fs({}) })).out, /npx cache[\s\S]*always runs the newest release/);
  assert.match((await run(t, { root: '/srv/app/node_modules/synacl-gateway', ...fs({}) })).out, /^ {2}cd \/srv\/app && npm i synacl-gateway@latest$/m);
  assert.match((await run(t, { root: '/app', ...fs({ '/.dockerenv': '' }) })).out, /^ {2}docker pull ghcr\.io\/synacl-iot\/synacl-gateway:latest$/m);
  assert.match((await run(t, { root: '/home/pi/src/synacl-gateway', ...fs({ '/home/pi/src/synacl-gateway/.git': '' }) })).out, /git pull/);
  assert.match((await run(t, { root: '/somewhere/else', ...fs({}) })).out, /Upgrade it the way it was installed/);
});

test('registered with the CLI; help; an unknown flag is a usage error', async (t) => {
  const io = makeIo({ home: tmpHome(t) });
  assert.equal(await main(['upgrade', '--help'], io), EXIT.OK);
  assert.match(io.out(), /^Usage: synacl-gateway upgrade/);
  const bad = makeIo({ home: tmpHome(t) });
  assert.equal(await main(['upgrade', '--now'], bad), EXIT.USAGE);
  const real = makeIo({ home: tmpHome(t) });
  assert.equal(await main(['upgrade'], real), EXIT.OK);
  assert.match(real.out(), /^synacl-gateway \d+\.\d+\.\d+/);
});
