import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { EXIT } from '../../src/cli/args.js';
import { collectSecrets, main, programName, resolveHome } from '../../src/cli/main.js';
import { redactingStream } from '../../src/cli/output.js';
import { version } from '../../src/index.js';
import { ONE_LINER, PASSWORD, capture, makeIo, tmpHome } from '../_support/cli/helpers.js';

const BIN = fileURLToPath(new URL('../../bin/synacl-gateway.js', import.meta.url));

test('--version prints the package version', async (t) => {
  const io = makeIo({ home: tmpHome(t) });
  assert.equal(await main(['--version'], io), EXIT.OK);
  assert.equal(io.out(), `${version}\n`);
});

test('help, help <cmd>, no command and unknown commands', async (t) => {
  const home = tmpHome(t);
  let io = makeIo({ home });
  assert.equal(await main(['help'], io), EXIT.OK);
  assert.match(io.out(), /Usage: synacl-gateway <command>/);
  assert.match(io.out(), /SYNACL_PING_KEY\s+the monitor key for wrap, when neither --key nor --monitor is given/, 'the order wrap uses: --key, --monitor, then the environment');

  io = makeIo({ home });
  assert.equal(await main(['help', 'init'], io), EXIT.OK);
  assert.match(io.out(), /Usage: synacl-gateway init --broker/);

  io = makeIo({ home });
  assert.equal(await main([], io), EXIT.USAGE);
  assert.match(io.err(), /Usage:/);

  io = makeIo({ home });
  assert.equal(await main(['frobnicate'], io), EXIT.USAGE);
  assert.match(io.err(), /unknown command "frobnicate"/);

  io = makeIo({ home });
  assert.equal(await main([PASSWORD], io), EXIT.USAGE);
  assert.ok(!io.all().includes(PASSWORD), 'a password in the command position is not echoed');

  io = makeIo({ home });
  assert.equal(await main(['help', 'nope'], io), EXIT.USAGE);
});

test('the sgw alias: same entry file, and help names the program it was started as', async (t) => {
  const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
  assert.deepEqual(pkg.bin, { 'synacl-gateway': 'bin/synacl-gateway.js', sgw: 'bin/synacl-gateway.js' });

  assert.equal(programName('/usr/local/bin/sgw'), 'sgw');
  assert.equal(programName('/home/u/.npm-global/sgw.cmd'), 'sgw');
  assert.equal(programName('/usr/local/bin/synacl-gateway'), 'synacl-gateway');
  assert.equal(programName('/opt/x/bin/synacl-gateway.js'), 'synacl-gateway');
  assert.equal(programName('/tmp/evil name; rm -rf'), 'synacl-gateway', 'only the two known names are ever printed');
  assert.equal(programName(undefined), 'synacl-gateway');

  const home = tmpHome(t);
  let io = { ...makeIo({ home }), prog: 'sgw' };
  assert.equal(await main(['help'], io), EXIT.OK);
  assert.match(io.out(), /^sgw \d+\.\d+\.\d+/);
  assert.match(io.out(), /Usage: sgw <command>/);
  io = { ...makeIo({ home }), prog: 'sgw' };
  assert.equal(await main(['frobnicate'], io), EXIT.USAGE);
  assert.match(io.err(), /Usage: sgw <command>/);
  io = makeIo({ home });
  assert.equal(await main(['--help'], io), EXIT.OK);
  assert.match(io.out(), /Usage: synacl-gateway <command>/);
});

test('SYNACL_GATEWAY_ARGV0 (the installer\'s wrappers) names the program when it is exactly sgw or synacl-gateway', (t) => {
  const entry = '/home/u/.local/lib/synacl-gateway/lib/bin/synacl-gateway.js';
  assert.equal(programName(entry, { SYNACL_GATEWAY_ARGV0: 'sgw' }), 'sgw');
  assert.equal(programName('/usr/local/bin/sgw', { SYNACL_GATEWAY_ARGV0: 'synacl-gateway' }), 'synacl-gateway', 'the env var wins over the path');
  for (const other of ['SGW', 'sgw ', '/usr/local/bin/sgw', 'rm -rf /', '', undefined]) {
    assert.equal(programName(entry, { SYNACL_GATEWAY_ARGV0: other }), 'synacl-gateway', `ignored: ${JSON.stringify(other)}`);
    assert.equal(programName('/usr/local/bin/sgw', { SYNACL_GATEWAY_ARGV0: other }), 'sgw', `falls back to the path: ${JSON.stringify(other)}`);
  }

  // The real bin, started by its own path the way a wrapper does.
  const env = { ...process.env, SYNACL_GATEWAY_HOME: tmpHome(t), SYNACL_GATEWAY_ARGV0: 'sgw' };
  let r = spawnSync(process.execPath, [BIN, 'help'], { env, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /Usage: sgw <command>/);
  r = spawnSync(process.execPath, [BIN, 'help'], { env: { ...env, SYNACL_GATEWAY_ARGV0: 'evil' }, encoding: 'utf8' });
  assert.match(r.stdout, /Usage: synacl-gateway <command>/);
  assert.doesNotMatch(r.stdout, /evil/);
});

test('the real bin started through an sgw link says sgw', { skip: process.platform === 'win32' && 'symlinks', timeout: 30000 }, (t) => {
  const dir = tmpHome(t);
  const link = join(dir, 'sgw');
  symlinkSync(BIN, link);
  const r = spawnSync(process.execPath, [link, 'help'], { env: { ...process.env, SYNACL_GATEWAY_HOME: dir }, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /Usage: sgw <command>/);
});

test('dispatch hands argv after the subcommand and the io to the module', async (t) => {
  const home = tmpHome(t);
  const io = makeIo({ home });
  let got;
  const load = async (spec) => ({ default: async (argv, cio) => { got = { spec, argv, cio }; return 4; } });
  assert.equal(await main(['conformance', '--offline', '--json'], io, { load }), 4);
  assert.match(got.spec, /\/src\/cli\/conformance\.js$/);
  assert.deepEqual(got.argv, ['--offline', '--json']);
  assert.equal(got.cio, io);
});

test('a command module missing from the build exits 1 with a message', async (t) => {
  const io = makeIo({ home: tmpHome(t) });
  const load = async (spec) => { const e = new Error(`Cannot find module '${spec}'`); e.code = 'ERR_MODULE_NOT_FOUND'; throw e; };
  assert.equal(await main(['doctor'], io, { load }), EXIT.RUNTIME);
  assert.match(io.err(), /not available in this build/);
});

test('SYNACL_GATEWAY_HOME resolves, default ~/.synacl-gateway', () => {
  assert.match(resolveHome({}), /[\\/]\.synacl-gateway$/);
  assert.equal(resolveHome({ SYNACL_GATEWAY_HOME: '/data' }).replace(/^[A-Z]:/, '').replace(/\\/g, '/'), '/data');
});

test('the redaction net: --pass values and password env vars never reach the streams', () => {
  assert.deepEqual(collectSecrets(['init', '--pass', 'abcdefgh', '--pass=ijklmnop'], { SYNACL_PASS: 'qrstuvwx' }), ['abcdefgh', 'ijklmnop', 'qrstuvwx']);
  const sink = capture({ isTTY: true });
  const s = redactingStream(sink, ['abcdefgh', 'abc']);
  s.write('pw=abcdefgh and abc stays\n');
  assert.equal(sink.text(), 'pw=*** and abc stays\n');
  assert.equal(s.isTTY, true);
});

test('the redaction net also covers wrap\'s ping key, and secrets learned later', () => {
  assert.deepEqual(
    collectSecrets(['wrap', '--key', 'pk_aaaaaaaaaaaaaaaa', '--', 'cmd'], { SYNACL_PING_KEY: 'pk_bbbbbbbbbbbbbbbb' }),
    ['pk_aaaaaaaaaaaaaaaa', 'pk_bbbbbbbbbbbbbbbb'],
  );
  assert.deepEqual(collectSecrets(['wrap', '--key=pk_cccccccccccccccc']), ['pk_cccccccccccccccc']);
  const sink = capture();
  const s = redactingStream(sink, []);
  s.addSecret('pk_dddddddddddddddd');
  s.addSecret('pk_dddddddddddddddd');
  s.addSecret('abc');
  s.write('key pk_dddddddddddddddd, abc\n');
  assert.equal(sink.text(), 'key ***, abc\n');
});

test('the real bin: --version, an old-style one-liner failure, and no password on any stream', { timeout: 30000 }, (t) => {
  const home = tmpHome(t);
  const env = { ...process.env, SYNACL_GATEWAY_HOME: home };
  const v = spawnSync(process.execPath, [BIN, '--version'], { env, encoding: 'utf8' });
  assert.equal(v.status, 0);
  assert.equal(v.stdout.trim(), version);

  const argv = ONE_LINER.map((a) => (a === 'mqtts://mqtt.synacl.com:8883' ? 'mqtt://:1883' : a));
  const r = spawnSync(process.execPath, [BIN, ...argv], { env, encoding: 'utf8' });
  assert.equal(r.status, EXIT.USAGE);
  assert.match(r.stderr, /no public MQTT hostname — use --broker mqtt:\/\/<your-broker-host>:1883/);
  assert.ok(!(r.stdout + r.stderr).includes(PASSWORD));
});
