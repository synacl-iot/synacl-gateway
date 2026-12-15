#!/usr/bin/env node
// Builds the self-contained synacl-gateway tarballs, for machines without Node.js:
//
//   sgw-<version>-<os>-<arch>/
//     bin/node                 the official Node.js binary, unmodified (pinned in packaging/node-runtime.json)
//     bin/sgw                  sh launchers (packaging/launcher.sh): bundled node + lib/bin/synacl-gateway.js
//     bin/synacl-gateway
//     lib/                     this package exactly as `npm pack` publishes it + its production dependencies
//     install-method           marker read by `synacl-gateway upgrade`
//     node-LICENSE             Node.js's LICENSE file, from the same tarball as bin/node
//
// and, for win-x64, a zip of the same shape, except that node.exe is in runtime\ (bin\ goes on
// the user's PATH, and node should not) and the launchers are the cmd files bin\sgw.cmd and
// bin\synacl-gateway.cmd (packaging/launcher.cmd, written with CRLF line endings). Then SHA256SUMS, install.sh (packaging/install.sh with this version and the tarball
// hashes baked in) and install.ps1 (packaging/install.ps1, the same for the zips).
//
//   node scripts/build-dist.js                                   every target into dist/
//   node scripts/build-dist.js --target linux-x64 [--target …]   only these
//   --out <dir>     output directory (default dist/)
//   --cache <dir>   where Node.js downloads are kept (default ~/.cache/synacl-gateway-dist)
//
// SHA256SUMS, install.sh and install.ps1 cover every sgw-<version>-*.tar.gz / *.zip in the output
// directory, so targets can be built one at a time into the same directory. install.ps1 is
// written only when there is a zip to install.
//
// No dependencies: Node built-ins, npm, the system tar (only to unpack Node's tarballs) and
// unzip (only to unpack Node's Windows zip). The output is written by the small ustar and zip
// writers below — sorted entries, one fixed mtime (SOURCE_DATE_EPOCH, else the last commit's
// time), owner 0:0 and normalised modes in the tar — so one commit gives the same tar stream and
// the same zip entries on any build machine. The compressed bytes are the same for the same Node
// build (its zlib).

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync, createReadStream, createWriteStream, existsSync, lstatSync, mkdirSync, mkdtempSync,
  openSync, closeSync, readFileSync, readdirSync, readlinkSync, renameSync, rmSync, statSync, writeFileSync, writeSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import zlib, { createGzip, deflateRawSync } from 'node:zlib';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const RUNTIME = JSON.parse(readFileSync(join(ROOT, 'packaging/node-runtime.json'), 'utf8')).targets;
const TARGETS = Object.keys(RUNTIME);
const VERSION = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version;

// What node-gyp-build must find in lib/ for the optional serial port binding on each target.
const SERIALPORT_PREBUILDS = {
  'linux-x64': ['linux-x64', /glibc\.node$/],
  'linux-arm64': ['linux-arm64', /armv8\.glibc\.node$/],
  'linux-armv7l': ['linux-arm', /armv7\.glibc\.node$/],
  'darwin-arm64': ['darwin-x64+arm64', /\.node$/],
  'darwin-x64': ['darwin-x64+arm64', /\.node$/],
  'win-x64': ['win32-x64', /\.node$/],
};

const isWindows = (target) => target.startsWith('win-');

const USAGE = `Usage: node scripts/build-dist.js [--target <os-arch>]... [--out <dir>] [--cache <dir>]

Targets: ${TARGETS.join(', ')} (default: all)
`;

function fail(msg) {
  process.stderr.write(`build-dist: ${msg}\n`);
  process.exit(1);
}

function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], ...opts });
  if (r.error) throw new Error(`${cmd}: ${r.error.message}`);
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(' ')} exited with ${r.status}`);
  return r.stdout ?? '';
}

async function sha256File(file) {
  const h = createHash('sha256');
  for await (const chunk of createReadStream(file)) h.update(chunk);
  return h.digest('hex');
}

function sourceDateEpoch() {
  const env = process.env.SOURCE_DATE_EPOCH;
  if (env !== undefined && /^\d+$/.test(env)) return Number(env);
  const r = spawnSync('git', ['log', '-1', '--format=%ct'], { cwd: ROOT, encoding: 'utf8' });
  const t = Number(String(r.stdout ?? '').trim());
  return r.status === 0 && Number.isInteger(t) && t > 0 ? t : 0;
}

// ---------------------------------------------------------------------------------------------
// Node.js runtime

/** The pinned Node archive for a target, from the cache or nodejs.org, checked against its sha256. */
async function nodeArchive(target, cacheDir) {
  const { node, file, sha256 } = RUNTIME[target];
  mkdirSync(cacheDir, { recursive: true });
  const cached = join(cacheDir, file);
  if (existsSync(cached)) {
    if (await sha256File(cached) === sha256) return cached;
    process.stderr.write(`build-dist: ${file} in the cache does not match its sha256; downloading it again\n`);
    rmSync(cached, { force: true });
  }
  const url = `https://nodejs.org/dist/v${node}/${file}`;
  process.stderr.write(`build-dist: downloading ${url}\n`);
  const res = await fetch(url);
  if (!res.ok || !res.body) throw new Error(`${url}: HTTP ${res.status}`);
  const part = `${cached}.part-${process.pid}`;
  try {
    await pipeline(Readable.fromWeb(res.body), createWriteStream(part));
    const got = await sha256File(part);
    if (got !== sha256) throw new Error(`${file}: sha256 ${got} does not match the pinned ${sha256}`);
    renameSync(part, cached);
  } finally {
    rmSync(part, { force: true });
  }
  return cached;
}

/** Unpacks only the node binary and LICENSE from Node's tarball (or zip) into a new empty directory. */
function extractNode(archive, target, into) {
  const { file } = RUNTIME[target];
  if (file.endsWith('.zip')) {
    const top = file.slice(0, -'.zip'.length);
    try {
      run('unzip', ['-q', archive, `${top}/node.exe`, `${top}/LICENSE`, '-d', into]);
    } catch (err) {
      throw new Error(`could not unpack ${file} with unzip (${err.message}); the ${target} build needs the unzip tool`);
    }
    return { node: join(into, top, 'node.exe'), license: join(into, top, 'LICENSE') };
  }
  const top = file.replace(/\.tar\.gz$/, '');
  run('tar', ['-xzf', archive, '-C', into, `${top}/bin/node`, `${top}/LICENSE`]);
  return { node: join(into, top, 'bin/node'), license: join(into, top, 'LICENSE') };
}

/** The newest GLIBC_2.N symbol version named in an ELF binary (null when there is none). */
async function glibcNeeded(file) {
  let max = null;
  let carry = '';
  for await (const chunk of createReadStream(file, { highWaterMark: 4 << 20 })) {
    const text = carry + chunk.toString('latin1');
    for (const m of text.matchAll(/GLIBC_2\.(\d+)(?:\.(\d+))?/g)) {
      const v = [2, Number(m[1]), Number(m[2] ?? 0)];
      if (!max || compareVersions(v, max) > 0) max = v;
    }
    carry = text.slice(-16);
  }
  return max && `2.${max[1]}${max[2] ? `.${max[2]}` : ''}`;
}

function compareVersions(a, b) {
  const pa = Array.isArray(a) ? a : String(a).split('.').map(Number);
  const pb = Array.isArray(b) ? b : String(b).split('.').map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d) return d;
  }
  return 0;
}

// ---------------------------------------------------------------------------------------------
// lib/: the package + production dependencies (built once, the same for every target)

function buildLib(work) {
  const packDir = join(work, 'pack');
  mkdirSync(packDir);
  const packed = JSON.parse(run('npm', ['pack', '--ignore-scripts', '--json', '--pack-destination', packDir], { cwd: ROOT }));
  const tgz = join(packDir, packed[0].filename);
  run('tar', ['-xzf', tgz, '-C', packDir]);
  const lib = join(work, 'lib');
  renameSync(join(packDir, 'package'), lib);
  // The repository's lockfile pins exactly what CI tested; --ignore-scripts because nothing in
  // the tree needs a build step (the serial port binding ships prebuilt for every platform).
  copyFileSync(join(ROOT, 'package-lock.json'), join(lib, 'package-lock.json'));
  run('npm', ['ci', '--omit=dev', '--ignore-scripts', '--no-bin-links', '--no-audit', '--no-fund'], {
    cwd: lib,
    stdio: ['ignore', 'inherit', 'inherit'],
    env: { ...process.env, npm_config_update_notifier: 'false' },
  });
  for (const f of ['bin/synacl-gateway.js', 'src/cli/main.js', 'protocol/v1/schemas', 'node_modules/mqtt/package.json']) {
    if (!existsSync(join(lib, f))) throw new Error(`lib/${f} is missing after npm pack + npm ci`);
  }
  return lib;
}

export function checkPrebuilds(lib, target) {
  const [dir, re] = SERIALPORT_PREBUILDS[target];
  const p = join(lib, 'node_modules/@serialport/bindings-cpp/prebuilds', dir);
  const found = existsSync(p) ? readdirSync(p).filter((f) => re.test(f)) : [];
  if (!found.length) throw new Error(`lib/ has no serial port prebuild for ${target} (looked in ${p} for ${re})`);
  return found;
}

// ---------------------------------------------------------------------------------------------
// tar (ustar) writer

/** Every entry under `dir`, as tar entries named `${prefix}/…`, sorted by name. */
function walk(dir, prefix) {
  const out = [];
  const visit = (abs, rel) => {
    for (const name of readdirSync(abs).sort(byCodeUnit)) {
      const a = join(abs, name);
      const r = `${rel}/${name}`;
      const st = lstatSync(a);
      if (st.isSymbolicLink()) out.push({ name: r, type: 'symlink', linkname: readlinkSync(a) });
      else if (st.isDirectory()) { out.push({ name: `${r}/`, type: 'dir' }); visit(a, r); }
      else if (st.isFile()) out.push({ name: r, type: 'file', src: a, exec: (st.mode & 0o111) !== 0 });
      else throw new Error(`${a}: not a file, directory or symlink`);
    }
  };
  visit(dir, prefix);
  return out;
}

function byCodeUnit(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** ustar splits a long name into prefix (≤ 155 bytes) + name (≤ 100) at a "/". */
function splitName(name) {
  if (Buffer.byteLength(name) <= 100) return ['', name];
  for (let i = name.indexOf('/'); i !== -1; i = name.indexOf('/', i + 1)) {
    const prefix = name.slice(0, i);
    const rest = name.slice(i + 1);
    if (Buffer.byteLength(prefix) <= 155 && Buffer.byteLength(rest) <= 100 && rest !== '') return [prefix, rest];
  }
  throw new Error(`path too long for a plain ustar header: ${name}`);
}

function octal(buf, value, offset, length) {
  buf.write(`${value.toString(8).padStart(length - 1, '0')}\0`, offset, length, 'latin1');
}

function tarHeader({ name, type, size = 0, mode, linkname = '' }, mtime) {
  const h = Buffer.alloc(512);
  const [prefix, base] = splitName(name);
  h.write(base, 0, 100, 'utf8');
  octal(h, mode, 100, 8);
  octal(h, 0, 108, 8); // uid
  octal(h, 0, 116, 8); // gid
  octal(h, size, 124, 12);
  octal(h, mtime, 136, 12);
  h.fill(0x20, 148, 156); // checksum field counts as spaces
  h.write({ file: '0', symlink: '2', dir: '5' }[type], 156, 1, 'latin1');
  if (Buffer.byteLength(linkname) > 100) throw new Error(`symlink target too long: ${name}`);
  h.write(linkname, 157, 100, 'utf8');
  h.write('ustar\u000000', 257, 8, 'latin1');
  octal(h, 0, 329, 8); // devmajor
  octal(h, 0, 337, 8); // devminor
  h.write(prefix, 345, 155, 'utf8');
  let sum = 0;
  for (const b of h) sum += b;
  h.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'latin1');
  return h;
}

async function* tarStream(entries, mtime) {
  for (const e of entries) {
    if (e.type === 'dir') { yield tarHeader({ ...e, mode: 0o755 }, mtime); continue; }
    if (e.type === 'symlink') { yield tarHeader({ ...e, mode: 0o777 }, mtime); continue; }
    const data = e.data ?? null;
    const size = data ? data.length : statSync(e.src).size;
    yield tarHeader({ ...e, size, mode: e.exec ? 0o755 : 0o644 }, mtime);
    let written = 0;
    if (data) { yield data; written = data.length; } else {
      for await (const chunk of createReadStream(e.src)) { written += chunk.length; yield chunk; }
    }
    if (written !== size) throw new Error(`${e.src} changed while it was being packed`);
    if (size % 512) yield Buffer.alloc(512 - (size % 512));
  }
  yield Buffer.alloc(1024); // end of archive
}

async function writeTarGz(file, entries, mtime) {
  const part = `${file}.part`;
  await pipeline(Readable.from(tarStream(entries, mtime)), createGzip({ level: 9 }), createWriteStream(part));
  // zlib writes the build machine's OS code into the gzip header; make it "Unix" everywhere.
  const fd = openSync(part, 'r+');
  try { writeSync(fd, Buffer.from([3]), 0, 1, 9); } finally { closeSync(fd); }
  renameSync(part, file);
}

// ---------------------------------------------------------------------------------------------
// zip writer (the Windows build): local headers, deflated or stored data, central directory.
// Plain zip without zip64 (the build is far below 4 GiB and 65535 entries), names in UTF-8,
// MS-DOS attributes, one fixed time for every entry.

let crcTable;
function crc32(buf) {
  if (typeof zlib.crc32 === 'function') return zlib.crc32(buf); // Node 20.15 / 22.2 and newer
  crcTable ??= Int32Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c;
  });
  let c = -1;
  for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

/** A Unix time as MS-DOS date and time fields (UTC; zip has no time zone; 1980 at the earliest). */
function dosDateTime(epoch) {
  const d = new Date(Math.max(epoch, 315532800) * 1000);
  return {
    time: (d.getUTCHours() << 11) | (d.getUTCMinutes() << 5) | (d.getUTCSeconds() >> 1),
    date: ((d.getUTCFullYear() - 1980) << 9) | ((d.getUTCMonth() + 1) << 5) | d.getUTCDate(),
  };
}

/** Writes `entries` (as walk() makes them; files from `src` or `data`) to a zip at `file`. */
export function writeZip(file, entries, mtime) {
  if (entries.length > 0xffff) throw new Error(`${file}: ${entries.length} entries is more than a zip without zip64 holds`);
  const { time, date } = dosDateTime(mtime);
  const part = `${file}.part`;
  const fd = openSync(part, 'w');
  let offset = 0;
  const put = (buf) => {
    for (let done = 0; done < buf.length;) done += writeSync(fd, buf, done, buf.length - done);
    offset += buf.length;
  };
  const central = [];
  try {
    for (const e of entries) {
      if (e.type === 'symlink') throw new Error(`${e.name}: a zip for Windows cannot carry a symlink`);
      const name = Buffer.from(e.name, 'utf8');
      const raw = e.type === 'file' ? (e.data ?? readFileSync(e.src)) : Buffer.alloc(0);
      const deflated = raw.length ? deflateRawSync(raw, { level: 9 }) : raw;
      const [method, body] = deflated.length < raw.length ? [8, deflated] : [0, raw];
      const crc = raw.length ? crc32(raw) : 0;
      if (raw.length >= 0xffffffff || offset >= 0xffffffff) throw new Error(`${file}: too large for a zip without zip64`);
      // Fields shared by the local header (from offset 4) and the central directory entry (from 6).
      const common = Buffer.alloc(26);
      common.writeUInt16LE(20, 0); // version needed to extract: 2.0
      common.writeUInt16LE(0x0800, 2); // flags: the name is UTF-8
      common.writeUInt16LE(method, 4);
      common.writeUInt16LE(time, 6);
      common.writeUInt16LE(date, 8);
      common.writeUInt32LE(crc, 10);
      common.writeUInt32LE(body.length, 14);
      common.writeUInt32LE(raw.length, 18);
      common.writeUInt16LE(name.length, 22);
      // extra field length (24) stays 0
      const local = Buffer.alloc(4);
      local.writeUInt32LE(0x04034b50, 0);
      const cd = Buffer.alloc(46);
      cd.writeUInt32LE(0x02014b50, 0);
      cd.writeUInt16LE(20, 4); // made by: MS-DOS, zip 2.0, so the attributes below are DOS attributes
      common.copy(cd, 6);
      // comment length, disk number, internal attributes (32..37) stay 0
      cd.writeUInt32LE(e.type === 'dir' ? 0x10 : 0, 38); // FILE_ATTRIBUTE_DIRECTORY
      cd.writeUInt32LE(offset, 42);
      central.push(cd, name);
      put(local);
      put(common);
      put(name);
      if (body.length) put(body);
    }
    const start = offset;
    for (const b of central) put(b);
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(entries.length, 8);
    end.writeUInt16LE(entries.length, 10);
    end.writeUInt32LE(offset - start, 12);
    end.writeUInt32LE(start, 16);
    put(end);
  } catch (err) {
    closeSync(fd);
    rmSync(part, { force: true });
    throw err;
  }
  closeSync(fd);
  renameSync(part, file);
}

/** packaging/launcher.cmd with CRLF line endings: cmd.exe misreads labels in an LF-only batch file. */
export function cmdLauncher() {
  return Buffer.from(readFileSync(join(ROOT, 'packaging/launcher.cmd'), 'utf8').replace(/\r?\n/g, '\r\n'));
}

// ---------------------------------------------------------------------------------------------
// one target

async function buildTarget(target, { lib, libEntries, out, cache, work, mtime }) {
  const rt = RUNTIME[target];
  const archive = await nodeArchive(target, cache);
  const unpack = mkdtempSync(join(work, `node-${target}-`));
  const node = extractNode(archive, target, unpack);

  if (target.startsWith('linux-')) {
    const need = await glibcNeeded(node.node);
    if (!need) throw new Error(`${rt.file}: no GLIBC_ symbol versions found in bin/node`);
    if (compareVersions(need, rt.glibc) > 0) {
      throw new Error(`${rt.file}: bin/node needs glibc ${need}, but packaging/node-runtime.json declares ${rt.glibc} (install.sh would let older systems through)`);
    }
  }
  const prebuilds = checkPrebuilds(lib, target);

  const top = `sgw-${VERSION}-${target}`;
  const windows = isWindows(target);
  // install-method: "tarball" for install.sh's builds, "zip" for install.ps1's (sgw upgrade reads it).
  const marker = Buffer.from(`${windows ? 'zip' : 'tarball'}\ntarget=${target}\nnode=${rt.node}\n`);
  let bin;
  if (windows) {
    const launcher = cmdLauncher();
    bin = [
      { name: `${top}/bin/sgw.cmd`, type: 'file', data: launcher },
      { name: `${top}/bin/synacl-gateway.cmd`, type: 'file', data: launcher },
      { name: `${top}/runtime/`, type: 'dir' },
      { name: `${top}/runtime/node.exe`, type: 'file', src: node.node },
    ];
  } else {
    const launcher = readFileSync(join(ROOT, 'packaging/launcher.sh'));
    bin = [
      { name: `${top}/bin/node`, type: 'file', src: node.node, exec: true },
      { name: `${top}/bin/sgw`, type: 'file', data: launcher, exec: true },
      { name: `${top}/bin/synacl-gateway`, type: 'file', data: launcher, exec: true },
    ];
  }
  const entries = [
    { name: `${top}/`, type: 'dir' },
    { name: `${top}/bin/`, type: 'dir' },
    ...bin,
    { name: `${top}/install-method`, type: 'file', data: marker },
    { name: `${top}/lib/`, type: 'dir' },
    { name: `${top}/node-LICENSE`, type: 'file', src: node.license },
    ...libEntries.map((e) => ({ ...e, name: `${top}/lib/${e.name}` })),
  ].sort((a, b) => byCodeUnit(a.name, b.name));

  const file = join(out, `${top}.${windows ? 'zip' : 'tar.gz'}`);
  if (windows) writeZip(file, entries, mtime);
  else await writeTarGz(file, entries, mtime);
  rmSync(unpack, { recursive: true, force: true });
  return { file, node: rt.node, prebuilds };
}

// ---------------------------------------------------------------------------------------------
// install.sh + install.ps1 + SHA256SUMS

/** A packaging/ installer template with this version and one line per target filled in. */
function renderTemplate(rel, lines) {
  const template = readFileSync(join(ROOT, rel), 'utf8');
  const count = (s) => template.split(s).length - 1;
  if (count('@SGW_VERSION@') !== 1 || count('    # @SGW_ASSETS@\n') !== 1) {
    throw new Error(`${rel} must contain @SGW_VERSION@ and a "    # @SGW_ASSETS@" line exactly once`);
  }
  return template.replace('@SGW_VERSION@', () => VERSION).replace('    # @SGW_ASSETS@\n', () => lines.map((l) => `${l}\n`).join(''));
}

/** install.sh with the sha256 of each tarball (target → hash). */
export function renderInstallSh(hashes) {
  return renderTemplate('packaging/install.sh', Object.keys(hashes).sort(byCodeUnit).map((t) => {
    const rt = RUNTIME[t];
    return `    ${t}) asset_sha256=${hashes[t]}; asset_glibc=${rt.glibc ?? ''}; asset_macos=${rt.macos ?? ''} ;;`;
  }));
}

/** install.ps1 with the sha256 of each zip (target → hash). */
export function renderInstallPs1(hashes) {
  for (const [t, h] of Object.entries(hashes)) {
    if (!/^[a-z0-9-]+$/.test(t) || !/^[0-9a-f]{64}$/.test(h)) throw new Error(`not a target and sha256: ${t} ${h}`);
  }
  return renderTemplate('packaging/install.ps1', Object.keys(hashes).sort(byCodeUnit).map((t) => `    '${t}' = '${hashes[t]}'`));
}

async function main() {
  if (process.platform === 'win32') fail('build on Linux or macOS (the launchers and install.sh are sh scripts)');
  let values;
  try {
    ({ values } = parseArgs({
      options: { target: { type: 'string', multiple: true }, out: { type: 'string' }, cache: { type: 'string' }, help: { type: 'boolean', short: 'h' } },
      strict: true,
    }));
  } catch (err) {
    fail(`${err.message}\n\n${USAGE}`);
  }
  if (values.help) { process.stdout.write(USAGE); return; }
  const targets = (values.target ?? TARGETS).flatMap((t) => t.split(',')).filter(Boolean);
  for (const t of targets) if (!TARGETS.includes(t)) fail(`unknown target "${t}" — one of ${TARGETS.join(', ')}`);
  const out = resolve(values.out ?? join(ROOT, 'dist'));
  const cache = resolve(values.cache ?? join(process.env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'synacl-gateway-dist'));
  mkdirSync(out, { recursive: true });

  const mtime = sourceDateEpoch();
  const work = mkdtempSync(join(tmpdir(), 'synacl-dist-'));
  try {
    const lib = buildLib(work);
    const libEntries = walk(lib, '').map((e) => ({ ...e, name: e.name.slice(1) }));
    for (const target of targets) {
      const t0 = Date.now();
      const r = await buildTarget(target, { lib, libEntries, out, cache, work, mtime });
      process.stderr.write(`build-dist: ${target}: Node ${r.node}, serial port prebuild ${r.prebuilds.join(', ')} (${((Date.now() - t0) / 1000).toFixed(1)} s)\n`);
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }

  // Everything for this version in the output directory, also targets built by an earlier run:
  // tarballs for install.sh, zips (Windows) for install.ps1.
  const prefix = `sgw-${VERSION}-`;
  const tarballs = {};
  const zips = {};
  const sums = [];
  for (const f of readdirSync(out).filter((n) => n.startsWith(prefix)).sort(byCodeUnit)) {
    const m = /^(.+)\.(tar\.gz|zip)$/.exec(f.slice(prefix.length));
    if (!m || !TARGETS.includes(m[1]) || isWindows(m[1]) !== (m[2] === 'zip')) continue;
    const h = await sha256File(join(out, f));
    (m[2] === 'zip' ? zips : tarballs)[m[1]] = h;
    sums.push([h, f]);
  }
  writeFileSync(join(out, 'install.sh'), renderInstallSh(tarballs), { mode: 0o644 });
  sums.push([await sha256File(join(out, 'install.sh')), 'install.sh']);
  if (Object.keys(zips).length) {
    writeFileSync(join(out, 'install.ps1'), renderInstallPs1(zips), { mode: 0o644 });
    sums.push([await sha256File(join(out, 'install.ps1')), 'install.ps1']);
  } else {
    rmSync(join(out, 'install.ps1'), { force: true }); // an earlier version's, which SHA256SUMS would not list
  }
  sums.sort((a, b) => byCodeUnit(a[1], b[1]));
  writeFileSync(join(out, 'SHA256SUMS'), sums.map(([h, f]) => `${h}  ${f}\n`).join(''));

  for (const [h, f] of sums) {
    const mib = (statSync(join(out, f)).size / 1048576).toFixed(1).padStart(6);
    process.stdout.write(`${mib} MiB  ${h}  ${f}\n`);
  }
  process.stdout.write(`${join(out, 'SHA256SUMS')}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => fail(err?.message ?? String(err)));
}
