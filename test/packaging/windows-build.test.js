// The Windows build's pieces in scripts/build-dist.js and packaging/: the zip writer (read back
// by a reader written here, and by unzip where there is one), install.ps1 and the cmd launcher.
// The full build and install.ps1 itself run in CI (test.yml windows-dist, scripts/dist-smoke.ps1).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inflateRawSync } from 'node:zlib';
import { checkPrebuilds, cmdLauncher, renderInstallPs1, renderInstallSh, writeZip } from '../../scripts/build-dist.js';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const VERSION = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version;
const RUNTIME = JSON.parse(readFileSync(join(ROOT, 'packaging/node-runtime.json'), 'utf8')).targets;
const HASH = 'ab'.repeat(32);

function tmp(t) {
  const dir = mkdtempSync(join(tmpdir(), 'sgw-zip-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) {
    c ^= b;
    for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0xedb88320 : c >>> 1;
  }
  return (c ^ 0xffffffff) >>> 0;
}

/** Every entry of a zip, from its central directory, checked against its local header. */
function readZip(buf) {
  const eocd = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  assert.ok(eocd > 0, 'end of central directory');
  const count = buf.readUInt16LE(eocd + 10);
  assert.equal(buf.readUInt16LE(eocd + 8), count);
  let p = buf.readUInt32LE(eocd + 16);
  assert.equal(p + buf.readUInt32LE(eocd + 12), eocd, 'central directory size');
  const entries = [];
  for (let i = 0; i < count; i++) {
    assert.equal(buf.readUInt32LE(p), 0x02014b50);
    const nameLen = buf.readUInt16LE(p + 28);
    const e = {
      madeBy: buf.readUInt16LE(p + 4),
      flags: buf.readUInt16LE(p + 8),
      method: buf.readUInt16LE(p + 10),
      time: buf.readUInt16LE(p + 12),
      date: buf.readUInt16LE(p + 14),
      crc: buf.readUInt32LE(p + 16),
      size: buf.readUInt32LE(p + 24),
      attrs: buf.readUInt32LE(p + 38),
      name: buf.toString('utf8', p + 46, p + 46 + nameLen),
    };
    const csize = buf.readUInt32LE(p + 20);
    const off = buf.readUInt32LE(p + 42);
    assert.equal(buf.readUInt32LE(off), 0x04034b50);
    assert.deepEqual(buf.subarray(off + 4, off + 30), buf.subarray(p + 6, p + 32), `${e.name}: local header`);
    assert.equal(buf.toString('utf8', off + 30, off + 30 + nameLen), e.name);
    const start = off + 30 + nameLen + buf.readUInt16LE(off + 28);
    const body = buf.subarray(start, start + csize);
    e.data = e.method === 8 ? inflateRawSync(body) : Buffer.from(body);
    entries.push(e);
    p += 46 + nameLen + buf.readUInt16LE(p + 30) + buf.readUInt16LE(p + 32);
  }
  return entries;
}

test('writeZip: entries in order, data deflated or stored, CRC, sizes, UTF-8 names, DOS attributes and time', (t) => {
  const dir = tmp(t);
  const big = Buffer.from('synacl-gateway '.repeat(4000));
  const noise = randomBytes(5000);
  writeFileSync(join(dir, 'big.txt'), big);
  writeFileSync(join(dir, 'noise.bin'), noise);
  const entries = [
    { name: 'top/', type: 'dir' },
    { name: 'top/bin/', type: 'dir' },
    { name: 'top/bin/big.txt', type: 'file', src: join(dir, 'big.txt') },
    { name: 'top/bin/empty', type: 'file', data: Buffer.alloc(0) },
    { name: 'top/bin/noise.bin', type: 'file', src: join(dir, 'noise.bin') },
    { name: 'top/lib/café.js', type: 'file', data: Buffer.from('export {};\n') },
  ];
  const mtime = Date.UTC(2026, 11, 14, 8, 16, 41) / 1000;
  const file = join(dir, 'out.zip');
  writeZip(file, entries, mtime);
  const got = readZip(readFileSync(file));
  assert.deepEqual(got.map((e) => e.name), entries.map((e) => e.name));
  const want = { 'top/bin/big.txt': big, 'top/bin/empty': Buffer.alloc(0), 'top/bin/noise.bin': noise, 'top/lib/café.js': Buffer.from('export {};\n') };
  for (const e of got) {
    assert.equal(e.madeBy, 20, e.name);
    assert.equal(e.flags, 0x0800, e.name);
    assert.equal(e.time, (8 << 11) | (16 << 5) | 20, `${e.name}: 08:16:40 (2 s steps)`);
    assert.equal(e.date, ((2026 - 1980) << 9) | (12 << 5) | 14, `${e.name}: 2026-12-14`);
    if (e.name.endsWith('/')) {
      assert.equal(e.attrs, 0x10, e.name);
      assert.equal(e.data.length, 0);
      continue;
    }
    assert.equal(e.attrs, 0, e.name);
    assert.deepEqual(e.data, want[e.name], e.name);
    assert.equal(e.size, want[e.name].length);
    assert.equal(e.crc, crc32(want[e.name]), `${e.name}: crc`);
  }
  assert.equal(got.find((e) => e.name === 'top/bin/big.txt').method, 8, 'text is deflated');
  assert.equal(got.find((e) => e.name === 'top/bin/noise.bin').method, 0, 'noise is stored');

  // The same input gives the same bytes; a second implementation agrees where there is one.
  const again = join(dir, 'again.zip');
  writeZip(again, entries, mtime);
  assert.deepEqual(readFileSync(again), readFileSync(file));
  const unzip = spawnSync('unzip', ['-tq', file], { encoding: 'utf8' });
  if (!unzip.error) assert.equal(unzip.status, 0, unzip.stdout + unzip.stderr);
});

test('writeZip refuses a symlink and leaves no partial file', (t) => {
  const dir = tmp(t);
  const file = join(dir, 'out.zip');
  assert.throws(() => writeZip(file, [{ name: 'top/', type: 'dir' }, { name: 'top/link', type: 'symlink', linkname: 'x' }], 0), /symlink/);
  assert.equal(existsSync(file), false);
  assert.equal(existsSync(`${file}.part`), false);
});

test('install.ps1: the version and the zip checksums baked in, nothing else changed', () => {
  const template = readFileSync(join(ROOT, 'packaging/install.ps1'), 'utf8');
  const out = renderInstallPs1({ 'win-x64': HASH });
  assert.match(out, new RegExp(`^ {2}\\$version = '${VERSION.replace(/\./g, '\\.')}'$`, 'm'));
  assert.match(out, new RegExp(`^ {2}\\$assets = @\\{\\n {4}'win-x64' = '${HASH}'\\n {2}\\}$`, 'm'));
  assert.doesNotMatch(out, /@SGW_/);
  assert.equal(out.split('\n').length, template.split('\n').length);
  assert.throws(() => renderInstallPs1({ 'win-x64': "x'; Remove-Item" }), /not a target and sha256/);
  assert.match(renderInstallSh({ 'linux-x64': HASH }), new RegExp(`^ {4}linux-x64\\) asset_sha256=${HASH}; asset_glibc=2\\.28; asset_macos= ;;$`, 'm'));
});

test('install.ps1 template: ASCII, everything inside one function called on the last line, no prompts', () => {
  const text = readFileSync(join(ROOT, 'packaging/install.ps1'), 'utf8');
  assert.doesNotMatch(text, /[^\x09\x0a\x0d\x20-\x7e]/, 'Windows PowerShell reads a BOM-less script in the system code page');
  // Top level: comments, the param block, the function, and the call. A download cut short
  // anywhere before the last line then runs nothing.
  const top = text.split('\n').filter((l) => l !== '' && !/^[ #]/.test(l));
  assert.deepEqual(top, ['param(', ')', 'function Install-SynaclGateway {', '}', 'Install-SynaclGateway -Uninstall:$Uninstall -Purge:$Purge']);
  assert.ok(text.endsWith('Install-SynaclGateway -Uninstall:$Uninstall -Purge:$Purge\n'));
  // `exit` would close the PowerShell window it was pasted into (irm | iex); only a script file exits.
  assert.deepEqual(text.match(/^.*\bexit\b.*$/gm).filter((l) => !/^\s*#/.test(l)), ['    if ($fromFile) { exit 1 }']);
  assert.doesNotMatch(text, /Read-Host|-Confirm(?!:`?\$false)|\$host\.UI\.Prompt/i);
  assert.match(text, /\$env:LOCALAPPDATA 'synacl-gateway'/);
  assert.match(text, /'runtime\\node\.exe', 'bin\\sgw\.cmd', 'bin\\synacl-gateway\.cmd'/, 'node.exe is checked in runtime\\, not bin\\');
  assert.doesNotMatch(text, /bin\\node\.exe/);
  assert.match(text, /\[Microsoft\.Win32\.Registry\]::CurrentUser/, 'the user PATH, never the machine PATH');
  assert.doesNotMatch(text, /LocalMachine|'Machine'|HKLM:\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment'\s*-Name\s+Path/);
});

test('cmd launcher: CRLF line endings, ASCII, runs runtime\\node.exe (off PATH) on lib\\bin\\synacl-gateway.js', () => {
  const buf = cmdLauncher();
  const text = buf.toString('latin1');
  assert.doesNotMatch(text, /[^\x09\x0a\x0d\x20-\x7e]/);
  assert.doesNotMatch(text, /(?<!\r)\n/, 'every line ends in CRLF');
  assert.ok(text.endsWith('\r\n'));
  assert.match(text, /^@echo off\r\n/);
  assert.match(text, /^setlocal\r\ncall :find_self\r\nset "SYNACL_GATEWAY_ARGV0=%name%"\r\n"%dp0%\.\.\\runtime\\node\.exe" "%dp0%\.\.\\lib\\bin\\synacl-gateway\.js" %\*\r\nexit \/b %ERRORLEVEL%\r\n/m);
  assert.match(text, /^:find_self\r\nset "dp0=%~dp0"\r\nset "name=%~n0"\r\nexit \/b\r\n$/m);
  assert.doesNotMatch(text, /^(?!rem ).*\btitle\b/m, 'the console title is left alone');
});

test('node-runtime.json: win-x64 is the official Windows zip of the same Node.js, and every target has a serial port prebuild', () => {
  assert.deepEqual(RUNTIME['win-x64'], {
    node: RUNTIME['linux-x64'].node,
    file: `node-v${RUNTIME['linux-x64'].node}-win-x64.zip`,
    sha256: RUNTIME['win-x64'].sha256,
  });
  assert.match(RUNTIME['win-x64'].sha256, /^[0-9a-f]{64}$/);
  if (!existsSync(join(ROOT, 'node_modules/@serialport/bindings-cpp/prebuilds'))) return; // optional dependency not installed
  for (const target of Object.keys(RUNTIME)) assert.ok(checkPrebuilds(ROOT, target).length, target);
});
