// pack_source_rocks.mjs pack OUT VERIFIED PROOF_SHA256 DISTFILES LUA_PREFIX MIRROR
// `rehearse` accepts a locked metered compiler instead of a completed proof.
// Its two miniature providers are built and executed in the disposable test
// prefix only. No bootstrap candidate or release receipt is produced by it.
import assert from 'node:assert/strict';
import {execFileSync, spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {closeSync, copyFileSync, cpSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync,
  realpathSync, renameSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {basename, dirname, join, resolve} from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {Destination, compareTrees, files, runBrowser, sha, sourceDigest, sourceFiles} from './bootstrap_sdk.mjs';
import {external, verifyProof} from './bootstrap_stage.mjs';
import {verifySeed} from './seed_integrity.mjs';

const version = '0.7.0-1';
const packages = ['titan', 'titan-browser'];
const dir = path => { mkdirSync(path, {recursive: true}); return path; };
const copy = (from, to) => { dir(dirname(to)); copyFileSync(from, to); };
const write = (path, bytes) => { dir(dirname(path)); writeFileSync(path, bytes, {flag: 'wx'}); };
const tarball = pkg => `${pkg}-${version}.tar.gz`;
const spec = pkg => `${pkg}-${version}.rockspec`;
const rock = pkg => `${pkg}-${version}.src.rock`;
const stageMake = rehearsal => (rehearsal ? 'ABI3_BUILDER := scripts/pack_source_rocks.mjs\n' : '') + 'include scripts/abi3.mk\n';

function pins() {
  const result = new Map();
  for (const lock of ['vendor/libbacktrace/dependencies.tsv', 'vendor/windows-native/dependencies.tsv']) {
    for (const row of readFileSync(lock, 'utf8').trimEnd().split(/\r?\n/)) {
      const [name, directory, file, hash] = row.split('\t');
      if (!['libbacktrace', 'libuv', 'llhttp', 'sqlite3'].includes(name)) continue;
      assert.equal(file, directory + '.tar.gz');
      assert.match(file, /^[\w.-]+$/);
      assert(!result.has(file));
      result.set(file, hash);
    }
  }
  assert.equal(result.size, 4, 'incomplete target C input lock');
  return result;
}

// LuaRocks supports source.md5. The independent release record contains the
// SHA-256 of the entire source tar and rock; the seed lock in the rockspec is
// also SHA-256 and must be checked before the first import of the loader.
function rockspec(pkg, archive, lock, url) {
  const template = readFileSync(spec(pkg), 'utf8');
  const sum = createHash('md5').update(archive).digest('hex');
  const source = `url = "file://${tarball(pkg)}",`;
  const prefix = 'PREFIX = "$(LUA_DIR)",';
  assert(template.includes(source) && template.includes(prefix), 'unexpected source rock template');
  assert.equal(basename(fileURLToPath(url)), tarball(pkg));
  assert.equal(pathToFileURL(fileURLToPath(url)).href, url, 'expected a canonical local archive URL');
  return template.replace(source, () => `url = "${url}",\n   md5 = "${sum}",`)
    .replace(prefix, `${prefix}\n      SEED_SHA256 = "${lock}",`);
}

function materialize(root, seed, distfiles, rehearsal) {
  for (const name of sourceFiles()) copy(name, join(root, name));
  for (const [name, digest] of pins()) {
    const path = join(distfiles, name);
    assert(lstatSync(path).isFile(), 'expected a regular distfile: ' + name);
    const bytes = readFileSync(path);
    assert.equal(sha(bytes), digest, 'distfile digest mismatch: ' + name);
    write(join(root, 'distfiles', name), bytes);
  }
  const dest = join(root, 'bootstrap/verified');
  cpSync(join(seed, 'bundle'), join(dest, 'bundle'), {recursive: true});
  copy(join(seed, 'manifest.json'), join(dest, 'manifest.json'));
  if (!rehearsal) copy(join(seed, 'proof.json'), join(dest, 'proof.json'));
  write(join(root, 'Makefile'), stageMake(rehearsal));
}

function checkedTree(root, seed, lock, rehearsal) {
  const data = join(root, 'bootstrap/verified');
  verifySeed(join(data, 'bundle'), join(data, 'manifest.json'), lock);
  compareTrees(join(seed, 'bundle'), join(data, 'bundle'));
  const expected = sourceFiles();
  for (const name of expected) {
    assert(readFileSync(join(root, name)).equals(readFileSync(name)), 'wrong release source: ' + name);
  }
  for (const [name, digest] of pins()) {
    const path = 'distfiles/' + name;
    assert.equal(sha(readFileSync(join(root, path))), digest, 'wrong C input: ' + name);
    expected.push(path);
  }
  if (!rehearsal) {
    const name = 'bootstrap/verified/proof.json';
    assert(readFileSync(join(root, name)).equals(readFileSync(join(seed, 'proof.json'))), 'wrong bootstrap proof');
    expected.push(name);
  }
  assert.equal(readFileSync(join(root, 'Makefile'), 'utf8'), stageMake(rehearsal));
  expected.push('Makefile', 'bootstrap/verified/manifest.json', ...files(join(seed, 'bundle')).map(name => 'bootstrap/verified/bundle/' + name));
  assert.deepEqual(files(root), expected.sort(), 'unexpected source rock payload');
}

// Check each member from the package, not the staging copy the pack command
// read. Reject special files and escaping or duplicate names before extraction.
export function auditRocks(rocks, seed, lock, rehearsal = false) {
  const rows = [];
  const work = mkdtempSync(join(tmpdir(), 'titan-verify-rock-'));
  try {
    for (const pkg of packages) {
      const archive = resolve(rocks, rock(pkg));
      const run = (tool, args, options) => execFileSync(tool, args, {cwd: work, maxBuffer: 256 << 20, ...options});
      const members = run('unzip', ['-Z1', archive]).toString().trimEnd().split('\n');
      assert.deepEqual(members.sort(), [spec(pkg), tarball(pkg)].sort());
      const filename = tarball(pkg), folder = `${pkg}-${version}`;
      const contents = run('unzip', ['-p', archive, filename]);
      const text = run('unzip', ['-p', archive, spec(pkg)]).toString();
      const url = text.match(/^   url = "(file:\/\/\/[^"\\\r\n]+)",$/m)?.[1];
      assert(url && text === rockspec(pkg, contents, lock, url), 'unexpected staged rockspec');
      const source = join(work, filename);
      write(source, contents);
      const names = run('tar', ['-tzf', source]).toString().trimEnd().split('\n');
      assert.equal(names.length, new Set(names).size, 'duplicate source archive member');
      assert(names.every(name => name.startsWith(folder + '/') && !/[\\\0]/.test(name) &&
        name.replace(/\/$/, '').split('/').every(part => part && part !== '.' && part !== '..')), 'invalid source archive path');
      const types = run('tar', ['-tvzf', source]).toString().trimEnd().split('\n');
      assert.equal(types.length, names.length);
      assert(types.every(line => /^[-d]/.test(line)), 'non-regular source archive member');
      run('tar', ['--no-same-owner', '-xzf', source]);
      checkedTree(join(work, folder), seed, lock, rehearsal);
      rows.push({name: pkg, seed: lock, rock: sha(readFileSync(archive)), tarball: sha(contents), spec: sha(text)});
    }
    return rows;
  } finally { rmSync(work, {recursive: true, force: true}); }
}

function rockTools(root, prefix, mirror) {
  const win = process.platform === 'win32';
  const exe = win ? '.exe' : '';
  const sep = win ? ';' : ':';
  const home = dir(join(root, 'home'));
  const tmp = dir(join(root, 'tmp'));
  const lua = join(prefix, `bin/lua${exe}`);
  const env = {HOME: home, TMPDIR: tmp, XDG_CACHE_HOME: dir(join(home, 'cache')),
    PATH: `${join(prefix, 'bin')}${sep}${process.env.BOOTSTRAP_PATH || (win ? process.env.PATH : '/usr/bin:/bin')}`,
    TZ: 'UTC', LC_ALL: 'C',
    SOURCE_DATE_EPOCH: process.env.SOURCE_DATE_EPOCH || '0', TITAN_JOBS: process.env.TITAN_JOBS || '4',
    TITAN_BUILD_PROFILE: process.env.TITAN_BUILD_PROFILE || 'production', TITAN_NODE: process.execPath,
    GIT_ALLOW_PROTOCOL: 'file', GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0'};
  for (const name of ['LD_LLD', 'OPENSSL_PKG_CONFIG', 'LLVM_CONFIG', 'SDKROOT']) {
    if (process.env[name]) env[name] = resolve(process.env[name]);
  }
  if (win) {
    env.TEMP = tmp;
    env.TMP = tmp;
    for (const name of ['SystemRoot', 'WINDIR', 'COMSPEC', 'PATHEXT', 'USERPROFILE',
      'MSYSTEM', 'MINGW_PREFIX', 'OPENSSL_PREFIX']) {
      if (process.env[name]) env[name] = process.env[name];
    }
  }
  const browser = {...env};
  for (const name of ['WASI_SDK_PATH', 'WASM_OPT', 'BINARYEN_ROOT']) if (process.env[name]) browser[name] = resolve(process.env[name]);
  const invoke = (args, cwd, portable = false) => {
    const fd = openSync(join(root, 'luarocks.log'), 'a');
    try {
      writeFileSync(fd, JSON.stringify({cwd, args}) + '\n');
      execFileSync(join(prefix, `bin/luarocks${exe}`), ['--lua-version', '5.5', '--lua-dir', prefix, '--tree', prefix,
        '--only-server', pathToFileURL(mirror).href, ...args], {cwd, env: portable ? browser : env, stdio: ['ignore', fd, fd]});
    } finally { closeSync(fd); }
  };
  return {env, invoke, lua};
}

function installBoth(output, prefix, tools, rows, rehearsal) {
  for (const pkg of packages) {
    const browser = pkg === 'titan-browser';
    const file = join(output, rock(pkg));
    const row = rows.find(entry => entry.name === pkg);
    assert.equal(sha(readFileSync(file)), row.rock, 'source rock changed before installation');
    tools.invoke(['install', file, '--deps-mode=one', '--no-doc'], tools.env.TMPDIR, browser);
    const sdk = join(prefix, 'lib', pkg, '0.7');
    const list = readFileSync(join(sdk, 'sdk-files'), 'utf8').trimEnd().split('\n');
    assert.deepEqual(list, [...new Set(list)].sort());
    const win = process.platform === 'win32';
    const expectedAssets = browser
      ? ['target.tpk', 'lib/titan-runtime.a', 'lib/liblua.a', 'titan.a', 'titan-compiler.a',
        'titan-browser-run', 'titan-sqlite3-service.wasm']
      : win
      ? ['target.tpk', 'lib/titan-runtime.a', 'lib/liblua55.a', 'titan.dll', 'titan-compiler.dll']
      : ['target.tpk', 'lib/titan-runtime.a', 'lib/liblua.a', 'titan.a', 'titan-compiler.a',
        'titan.so', 'titan-compiler.so'];
    for (const name of expectedAssets) {
      assert(list.includes(`lib/${pkg}/0.7/${name}`), 'unowned SDK asset: ' + name);
    }
    const payload = join(prefix, 'lib/luarocks/rocks-5.5', pkg, version, 'titan-sdk');
    for (const name of list) {
      assert(readFileSync(join(payload, name)).equals(readFileSync(join(prefix, name))), 'post-install changed ' + name);
    }
    if (!browser) {
      const ext = win ? 'dll' : 'so';
      const check = rehearsal ? `assert(require('titan-compiler.scanner').digit(53) == 5)` :
        `assert(type(require('titan-compiler.driver').open) == 'function')`;
      const runPath = win ? join(prefix, 'bin') : '/usr/bin:/bin';
      execFileSync(tools.lua, ['-E', '-', prefix], {cwd: tools.env.TMPDIR, env: {HOME: tools.env.HOME, PATH: runPath,
        TITAN_PATH_0_7: sdk}, input: `package.path=''; package.cpath=arg[1]..'/lib/lua/5.5/?.${ext}'; require 'titan'; ${check}`});
      if (!rehearsal) {
        const root = execFileSync(join(prefix, win ? 'bin/titanc.exe' : 'bin/titanc'), ['--print-root'],
          {env: {PATH: win ? join(prefix, 'bin') : ''}, encoding: 'utf8'});
        assert.equal(realpathSync(root.trim()), prefix);
      }
    } else {
      const ver = execFileSync(join(prefix, 'bin/titan-dts-gen'), ['--version'], {
        env: {HOME: tools.env.HOME, PATH: '/usr/bin:/bin'}, encoding: 'utf8',
      });
      assert.equal(ver.trim(), 'titan-dts-gen 0.7.0');
    }
    row.installed = list.length;
    console.log(`${pkg}: ${list.length} installed files verified against the private rock payload`);
  }
}

async function pack(output, seed, lock, distfiles, prefix, mirror, rehearsal) {
  const proof = rehearsal ? undefined : lock;
  if (rehearsal) verifySeed(join(seed, 'bundle'), join(seed, 'manifest.json'), lock);
  else lock = (await verifyProof(seed, proof)).manifest;
  const win = process.platform === 'win32';
  for (const path of [win ? 'bin/titanc.exe' : 'bin/titanc', `lib/lua/5.5/titan.${win ? 'dll' : 'so'}`,
    'lib/titan', 'lib/titan-browser']) {
    assert(!lstatSync(join(prefix, path), {throwIfNoEntry: false}), `use a fresh LuaRocks prefix: ${path} already exists`);
  }
  mkdirSync(output, {mode: 0o700});
  const tools = rockTools(output, prefix, mirror);
  const source = sourceDigest();
  for (const pkg of packages) {
    const stage = dir(join(output, 'staging', pkg)), folder = `${pkg}-${version}`;
    const tree = join(stage, folder);
    materialize(tree, seed, distfiles, rehearsal);
    checkedTree(tree, seed, lock, rehearsal);
    const archive = join(stage, tarball(pkg));
    execFileSync('tar', ['--sort=name', '--format=gnu', '--owner=0', '--group=0', '--numeric-owner',
      '--mode=u+rwX,go+rX,go-w', `--mtime=@${tools.env.SOURCE_DATE_EPOCH}`, '-czf', archive, folder], {cwd: stage, env: tools.env});
    write(join(stage, spec(pkg)), rockspec(pkg, readFileSync(archive), lock, pathToFileURL(archive).href));
    tools.invoke(['pack', spec(pkg)], stage);
    renameSync(join(stage, rock(pkg)), join(output, rock(pkg)));
    // The install command cannot fall back to the original tarball or tree.
    rmSync(stage, {recursive: true});
  }
  const rows = auditRocks(output, seed, lock, rehearsal);
  for (const pkg of packages) {
    const unpack = dir(join(output, 'unpacked', pkg));
    tools.invoke(['unpack', join(output, rock(pkg))], unpack);
    const tree = join(unpack, `${pkg}-${version}`, `${pkg}-${version}`);
    compareTrees(join(seed, 'bundle'), join(tree, 'bootstrap/verified/bundle'));
    verifySeed(join(tree, 'bootstrap/verified/bundle'), join(tree, 'bootstrap/verified/manifest.json'), lock);
  }
  installBoth(output, prefix, tools, rows, rehearsal);
  assert.equal(sourceDigest(), source, 'source changed during packing');
  write(join(output, rehearsal ? 'rehearsal.json' : 'release.json'),
    JSON.stringify({proof, source, manifest: lock, rows}, null, 2) + '\n');
}

// The rehearsal uses the same fresh C bases, owner-bound TPS, TCQ6/TLE2,
// compiler transports, provider checks, pack sealing and actual install hooks.
// Two identically named adjacent headers exercise physical VFS roots. Its
// executable is only a client, never an installed substitute for titanc.
async function miniature(target, root, lock) {
  assert.equal(readFileSync('Makefile', 'utf8'), stageMake(true), 'not a rehearsal source tree');
  mkdirSync(root, {recursive: true});
  const seed = resolve('bootstrap/verified');
  const stage = new Destination(root, target, process.env.TITAN_BUILD_PROFILE || 'production', {seed, lock});
  await stage.open(resolve('distfiles'));
  const lib = join(root, 'fixture/stdlib'), compiler = join(root, 'fixture/compiler');
  write(join(lib, 'peg/native.h'), 'static inline int from_ascii(int c) { return c >= 48 && c <= 57 ? c - 48 : -1; }\n');
  write(join(lib, 'peg/peg.titan'), 'foreign import "native.h" function digit(c:integer):integer return ffi.from_ascii(c as foreign int) as integer end\n');
  write(join(lib, 'decimal/native.h'), 'static inline int decimal_pair(int hi, int lo) { return hi * 10 + lo; }\n');
  write(join(lib, 'decimal/decimal.titan'), 'foreign import "native.h" function pair(a:integer,b:integer):integer return ffi.decimal_pair(a as foreign int,b as foreign int) as integer end\n');
  const owners = ['titan.peg', 'titan.decimal'];
  if (!stage.browser) {
    write(join(lib, 'versions.h'), 'unsigned int uv_version(void); int sqlite3_libversion_number(void); const char *llhttp_method_name(int);\n');
    write(join(lib, 'uv.titan'), 'foreign import "versions.h" function version():integer return ffi.uv_version() as integer end\n');
    write(join(lib, 'sqlite3.titan'), 'foreign import "versions.h" function version():integer return ffi.sqlite3_libversion_number() as integer end\n');
    write(join(lib, 'http.titan'), 'foreign import "versions.h" function get():string return ffi.llhttp_method_name(1 as foreign int) as string end\n');
    owners.push('titan.uv', 'titan.http', 'titan.sqlite3');
  }
  await stage.library('titan', owners, true, lib);
  write(join(compiler, 'scanner.titan'), 'local p=import "peg" function digit(c:integer):integer return p.digit(c) end\n');
  write(join(compiler, 'decimal.titan'), 'local n=import "titan.decimal" function value(a:integer,b:integer):integer return n.pair(a,b) end\n');
  await stage.library('titan-compiler', ['titan-compiler.scanner', 'titan-compiler.decimal'], false, compiler);
  const app = join(root, 'fixture/app.titan');
  write(app, `local s=import "titan-compiler.scanner" local d=import "titan-compiler.decimal"
${stage.browser ? '' : 'local uv=import "uv" local sql=import "sqlite3" local http=import "http"'}
function main(_: {string}):integer
  ${stage.browser ? '' : 'if uv.version() ~= 0x013500 or sql.version() ~= 3054001 or http.get() ~= "GET" then return 2 end'}
  return d.value(s.digit(51),s.digit(55))
end\n`);
  const exeName = stage.browser ? 'run.mjs' : stage.windows ? 'run.exe' : 'run';
  const exe = await stage.program('consumer', [['app.titan', app]], 'app', exeName);
  if (stage.browser) await runBrowser(exe, 37);
  else if (stage.windows) {
    const winEnv = {PATH: `${join(stage.prefix, 'bin')};${join(stage.base.base, 'bin')}`, TITAN_PATH_0_7: stage.providers};
    assert.equal(spawnSync(exe, [], {env: winEnv, stdio: 'inherit'}).status, 37);
  } else {
    assert.equal(spawnSync(exe, [], {env: {PATH: ''}, stdio: 'inherit'}).status, 37);
    const dynamic = await stage.program('dynamic', [['app.titan', app]], 'app', 'run', true);
    assert.equal(spawnSync(dynamic, [], {env: {PATH: '', TITAN_PATH_0_7: stage.providers}, stdio: 'inherit'}).status, 37);
  }
  write(join(root, 'receipt.json'), JSON.stringify(stage.finish()) + '\n');
  console.log(`${target}: source-free rehearsal client returned 37`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [mode, out, seed, lock, inputs, prefix, mirror, ...extra] = process.argv.slice(2);
  if (mode === 'build') await miniature(out, resolve(seed), lock);
  else {
    assert((mode === 'pack' || mode === 'rehearse') && mirror && !extra.length,
      'usage: pack_source_rocks.mjs pack|rehearse OUT VERIFIED PROOF_OR_REHEARSAL_DIGEST DISTFILES LUA_PREFIX MIRROR');
    await pack(external(out), realpathSync(seed), lock, realpathSync(inputs), realpathSync(prefix), realpathSync(mirror), mode === 'rehearse');
  }
}
