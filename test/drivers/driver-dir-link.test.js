// A driver kept in the drivers directory can import 'synacl-gateway/driver' even when nothing
// installed synacl-gateway there (a copied-in driver next to a gateway from install.sh or
// npm -g): the registry links <driverDir>/node_modules/synacl-gateway to the running package.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDriverRegistry, linkPackageIntoDriverDir } from '../../src/drivers/index.js';
import { createCaptureLog, realClock } from '../_support/drivers/helpers.js';

const repoRoot = realpathSync(fileURLToPath(new URL('../..', import.meta.url)));
const tmp = mkdtempSync(join(tmpdir(), 'synacl-driver-link-'));
after(() => rmSync(tmp, { recursive: true, force: true }));

let n = 0;
/** A gateway home whose drivers directory holds one copied-in driver that imports synacl-gateway/driver. */
function homeWithDriver() {
  const home = join(tmp, `home${++n}`);
  const dir = join(home, 'drivers', 'my-driver');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'my-driver', type: 'module', main: 'index.js' }));
  writeFileSync(join(dir, 'index.js'), `import { defineDriver } from 'synacl-gateway/driver';
export default defineDriver({
  apiVersion: 1, name: 'mine', protocols: ['mine'],
  create() { return { async open(d) { return d.id; }, async read() { return { values: {}, reachable: true }; }, async close() {} }; },
});
`);
  return { home, driverDir: join(home, 'drivers'), link: join(home, 'drivers', 'node_modules', 'synacl-gateway') };
}

const registry = (home, config) => createDriverRegistry({ config: { gateway: 'gw-test-1', ...config }, home, log: createCaptureLog(), clock: realClock });

test('a copied-in driver loads: the drivers directory gets a link to the running package', async () => {
  const { home, link } = homeWithDriver();
  const r = await registry(home, { drivers: ['./drivers/my-driver'] });
  assert.deepEqual(r.loadErrors(), []);
  assert.ok(r.protocols().includes('mine'));
  assert.ok(lstatSync(link).isSymbolicLink());
  assert.equal(realpathSync(link), repoRoot);
});

test('no drivers configured: nothing is created', async () => {
  const { home, driverDir } = homeWithDriver();
  await registry(home, {});
  assert.equal(existsSync(join(driverDir, 'node_modules')), false);
});

test('an installed synacl-gateway or a working link is left alone; a dangling link is replaced', () => {
  const real = homeWithDriver();
  mkdirSync(real.link, { recursive: true });
  writeFileSync(join(real.link, 'package.json'), '{"name":"synacl-gateway"}');
  assert.equal(linkPackageIntoDriverDir(real.driverDir).action, 'present');
  assert.ok(lstatSync(real.link).isDirectory());

  const other = homeWithDriver();
  const elsewhere = join(tmp, 'another-copy');
  mkdirSync(elsewhere, { recursive: true });
  mkdirSync(join(other.driverDir, 'node_modules'), { recursive: true });
  symlinkSync(elsewhere, other.link, 'junction');
  assert.equal(linkPackageIntoDriverDir(other.driverDir).action, 'present');
  assert.equal(realpathSync(other.link), realpathSync(elsewhere));

  const dangling = homeWithDriver();
  mkdirSync(join(dangling.driverDir, 'node_modules'), { recursive: true });
  symlinkSync(join(tmp, 'gone'), dangling.link, 'junction');
  assert.equal(linkPackageIntoDriverDir(dangling.driverDir).action, 'linked');
  assert.equal(realpathSync(dangling.link), repoRoot);
  assert.notEqual(readlinkSync(dangling.link), join(tmp, 'gone'));
});

test('no drivers directory: skipped; a link that cannot be made is not fatal', async () => {
  assert.equal(linkPackageIntoDriverDir(join(tmp, 'nowhere', 'drivers')).action, 'skipped');
  assert.equal(existsSync(join(tmp, 'nowhere')), false);

  const { home, driverDir } = homeWithDriver();
  writeFileSync(join(driverDir, 'node_modules'), 'not a directory');
  assert.equal(linkPackageIntoDriverDir(driverDir).action, 'failed');
  const r = await registry(home, { drivers: ['./drivers/my-driver'] });
  assert.ok(r.protocols().includes('host'), 'the built-ins still load');
  assert.equal(r.protocols().includes('mine'), false);
  assert.match(r.loadErrors()[0].error, /imports synacl-gateway, which is not installed next to it \(keep the driver under /);
});
