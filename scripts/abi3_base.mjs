// From the source root: node scripts/abi3_base.mjs NEW_DIR linux|darwin|windows|browser validation|production DISTFILES [LAYOUT_PROBE]
// Build the target's C inputs first, seal the empty-provider pack, then bind
// the private stdlib members to its build key. No compiler SDK is an input.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {closeSync, copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync,
  readdirSync, realpathSync, renameSync, rmSync, unlinkSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, join, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {step} from './bootstrap_progress.mjs';
import {findToolchain} from './browser_toolchain.mjs';
import {buildLayoutProbe} from './llvm_worker.mjs';
import {providerSupport} from './provider_support.mjs';
import {createTargetPack} from './target_pack.mjs';

const fork = 'bf74ad6ef643eba5b7c9724ffc5378d295a5edef';
const sha256 = data => createHash('sha256').update(data).digest('hex');
const mkdir = path => mkdirSync(path, {recursive: true});
const copy = (source, path) => { mkdir(dirname(path)); copyFileSync(source, path); };
// MSYS2 tools (perl/FindBin, bash, tar) need POSIX /c/... paths; mixed C:/...
// forward slashes satisfy both MSYS2 sh and native Win32 tools (mingw32-make).
export const slash = path => (process.platform === 'win32' ? path.replace(/\\/g, '/') : path);
export function posixPath(path) {
  if (process.platform !== 'win32') return path;
  return execFileSync('cygpath', ['-u', path], {encoding: 'utf8'}).trim();
}
const read = path => {
  assert(lstatSync(path).isFile(), `expected a regular file: ${path}`);
  return readFileSync(path);
};

// Digest the sorted sha256sum inventory of just the fork inputs below. This
// also checks a source-rock checkout without .git. Never inherit objects,
// archives, generated files or a warmed install from the source tree.
function stageLua(work) {
  const lua = join(work, 'lua-5.5.1');
  mkdir(join(lua, 'src'));
  mkdir(join(lua, 'tools'));
  const files = ['Makefile', 'src/Makefile', 'tools/install-browser.sh', 'tools/wasm-target-features.awk'];
  for (const name of readdirSync('lua-5.5.1/src')) if (/\.[ch]$/.test(name)) files.push(`src/${name}`);
  const inventory = createHash('sha256');
  for (const file of files.sort()) {
    const data = read(join('lua-5.5.1', file));
    inventory.update(`${sha256(data)}  ${file}\n`);
    writeFileSync(join(lua, file), data);
  }
  assert.equal(inventory.digest('hex'), 'a6c1735efed6fb30c7e79b2ed618121aca6372d774156c032232f402b41cd275',
    `Lua source does not match fork ${fork}`);
  return lua;
}

function sources(ctx, names) {
  const dirs = {};
  for (const lock of ['vendor/libbacktrace/dependencies.tsv', 'vendor/windows-native/dependencies.tsv']) {
    for (const line of readFileSync(lock, 'utf8').trimEnd().split(/\r?\n/)) {
      const [name, directory, file, expected] = line.split('\t');
      if (!names.includes(name)) continue;
      assert(!dirs[name] && /^[\w.-]+$/.test(directory) && file === `${directory}.tar.gz`, `bad pin: ${name}`);
      const archive = read(join(ctx.distfiles, file));
      assert.equal(sha256(archive), expected, `distfile digest mismatch: ${file}`);
      // Extract the bytes just checked via a regular file fd (not a second open
      // of the user's path, and avoiding nodejs/node#67280 >64 KiB pipe EOF hang).
      const staged = join(ctx.work, `${directory}.tar.gz`);
      writeFileSync(staged, archive, {flag: 'wx'});
      let fd;
      try {
        fd = openSync(staged, 'r');
        ctx.run('tar', ['-xzf', '-', '-C', posixPath(ctx.work)],
          {stdio: [fd, 'pipe', 'pipe'], env: {TMPDIR: posixPath(ctx.work)}});
      } finally {
        if (fd !== undefined) closeSync(fd);
        unlinkSync(staged);
      }
      dirs[name] = join(ctx.work, directory);
      assert(lstatSync(dirs[name]).isDirectory(), `missing source directory: ${directory}`);
    }
  }
  for (const name of names) assert(dirs[name], `missing source pin: ${name}`);
  return dirs;
}

function nativeLua(ctx, lua) {
  const {base, bin, cc, jobs, run, ld, darwin, windows, exe} = ctx;
  const src = join(lua, 'src');
  const headers = join(base, 'src/lua-5.5.1');
  step('Lua 5.5.1');
  if (windows) {
    const res = join(src, 'lua-windows.res');
    run(join(bin, `llvm-rc${exe}`), ['/FO', res, resolve('vendor/lua/lua-5.5.1-windows.rc')],
      {cwd: resolve('vendor/lua')});
    // Match Makefile.win: lua-5.5.1's `mingw` target uses AR as the DLL linker
    // rule, so never override AR/RANLIB on the Make command line.
    run(process.env.MAKE || 'mingw32-make', ['-j1', '-C', src, 'mingw', `CC=${cc} -std=c99`,
      'MYCFLAGS=-DLUA_BUILD_AS_DLL -fno-lto -ffunction-sections -fdata-sections -fdebug-compilation-dir=.',
      'MYLDFLAGS=-Xlinker --no-insert-timestamp', 'MYDLLFLAGS=-Xlinker --no-insert-timestamp',
      'LUA_IMPLIB=liblua55.a', 'MYLUAOBJS=lua-windows.res', 'MINGW_STRIP=']);
    for (const name of readdirSync(src)) if (name.endsWith('.h')) copy(join(src, name), join(headers, name));
    copy(join(src, 'liblua55.a'), join(base, 'lib/liblua55.a'));
    copy(join(src, 'lua55.dll'), join(base, 'bin/lua55.dll'));
    const module = join(base, 'lib/lua/5.5/titan.dll');
    mkdir(dirname(module));
    const def = join(ctx.work, 'titan-support.def');
    writeFileSync(def, 'EXPORTS\n  luaopen_titan\n');
    run(cc, [...ctx.flags, '-std=c99', '-DLUA_BUILD_AS_DLL', '-DLUAI_FUNC=__declspec(dllimport) extern',
      '-DLUAI_DDEC(dec)=__declspec(dllimport) extern dec', '-DLUAI_DDEF=', '-DTITAN_BUILD_ABI3',
      '-Ititan-runtime', `-I${headers}`, '-shared', '-Wl,--exclude-all-symbols,--no-insert-timestamp',
      'titan-runtime/ltitanlib.c', 'titan-runtime/titan_path.c', def, join(base, 'lib/liblua55.a'), '-static-libgcc', '-o', module]);
    return headers;
  }
  run('make', ['-C', src, `-j${jobs}`, darwin ? 'macosx' : 'linux', 'ALL=liblua.a', `CC=${cc} -std=gnu99`,
    `AR=${bin}/llvm-ar rcsD`, `RANLIB=${bin}/llvm-ranlib`,
    'MYCFLAGS=-fno-lto -ffunction-sections -fdata-sections -fdebug-compilation-dir=.']);
  for (const name of readdirSync(src)) if (name.endsWith('.h')) copy(join(src, name), join(headers, name));
  copy(join(src, 'liblua.a'), join(base, 'lib/liblua.a'));

  // A plain Lua module, not the provider DSO. Resolve Lua from its host, and
  // export only its opener; do not interpose another copy of titan_path.
  const module = join(base, 'lib/lua/5.5/titan.so');
  mkdir(dirname(module));
  if (darwin) {
    run(cc, [...ctx.flags, '-std=c99', '-D_DARWIN_C_SOURCE', '-DLUA_USE_MACOSX', '-DTITAN_BUILD_ABI3',
      '-Ititan-runtime', `-I${headers}`, '-bundle', '-undefined', 'dynamic_lookup',
      '-Wl,-exported_symbol,_luaopen_titan', 'titan-runtime/ltitanlib.c', 'titan-runtime/titan_path.c', '-o', module]);
  } else {
    run(cc, [...ctx.flags, '-std=c99', '-D_GNU_SOURCE', '-DLUA_USE_LINUX', '-DTITAN_BUILD_ABI3',
      '-Ititan-runtime', `-I${headers}`, '-shared', ld, '-Wl,--version-script=scripts/titan_support_exports.map',
      'titan-runtime/ltitanlib.c', 'titan-runtime/titan_path.c', '-ldl', '-o', module]);
  }
  return headers;
}

function backtrace(ctx, cwd) {
  const {base, bin, cc, jobs, run, ld, darwin} = ctx;
  const ldFlags = darwin ? [] : [`LDFLAGS=${ld}`];
  step('libbacktrace');
  run('./configure', ['--disable-shared', '--enable-static', `CC=${cc}`, `AR=${bin}/llvm-ar`,
    `RANLIB=${bin}/llvm-ranlib`, `CFLAGS=${ctx.nativeFlags.join(' ')}`, ...ldFlags], {cwd});
  run('make', [`-j${jobs}`, 'libbacktrace.la'], {cwd});
  copy(join(cwd, '.libs/libbacktrace.a'), join(base, 'lib/libbacktrace.a'));
  for (const name of ['backtrace.h', 'backtrace-supported.h']) copy(join(cwd, name), join(base, 'include', name));
}

// Apply the one reviewed Unix hunk without requiring Git in a source rock.
// The upstream line numbers have drifted; all context must still match once.
function patchSpawn(uv) {
  const patch = readFileSync('vendor/libuv/libuv-1.53.0-spawn-close.patch', 'utf8');
  const hunk = /^--- a\/src\/unix\/process\.c\n\+\+\+ b\/src\/unix\/process\.c\n@@ [^\n]+ @@\n((?:[ +\-].*\n)+)$/.exec(patch);
  assert(hunk, 'expected one libuv spawn-close hunk');
  const lines = hunk[1].match(/.+\n/g);
  const side = omit => lines.filter(line => !line.startsWith(omit)).map(line => line.slice(1)).join('');
  const path = join(uv, 'src/unix/process.c'), source = readFileSync(path, 'utf8');
  const before = side('+'), after = side('-');
  assert(source.includes(before) && source.indexOf(before) === source.lastIndexOf(before), 'libuv patch context mismatch');
  writeFileSync(path, source.replace(before, () => after));
}

function libuv(ctx, src) {
  const {base, bin, cc, jobs, run, work, ld, darwin} = ctx;
  step('libuv');
  patchSpawn(src);
  const out = join(work, 'uv-build');
  // Keep internal uv__* symbols hidden while preserving uv.h's UV_EXTERN
  // default visibility so titan.so exports public uv_* APIs (installation.md).
  const flags = [...ctx.nativeFlags, '-fno-strict-aliasing', '-fvisibility=hidden'];
  const linkArg = darwin ? [] : [`-DCMAKE_EXE_LINKER_FLAGS=${ld}`];
  run('cmake', ['-S', src, '-B', out, `-DCMAKE_C_COMPILER=${cc}`, `-DCMAKE_AR=${bin}/llvm-ar`,
    `-DCMAKE_RANLIB=${bin}/llvm-ranlib`, ...linkArg, '-DLIBUV_BUILD_SHARED=OFF',
    '-DBUILD_TESTING=OFF', '-DCMAKE_POSITION_INDEPENDENT_CODE=ON', `-DCMAKE_C_FLAGS=${flags.join(' ')}`,
    `-DCMAKE_BUILD_TYPE=${ctx.profile === 'validation' ? 'Debug' : 'Release'}`,
    '-DCMAKE_C_FLAGS_DEBUG=', '-DCMAKE_C_FLAGS_RELEASE=-DNDEBUG']);
  run('cmake', ['--build', out, '--target', 'uv_a', '--parallel', jobs]);
  cpSync(join(src, 'include'), join(base, 'include'), {recursive: true});
  return join(out, 'libuv.a');
}

function windowsNativeSdk(ctx) {
  const {base, work, run, profile, jobs, distfiles} = ctx;
  step('native libraries');
  const winDist = join(work, 'win-dist');
  const winBuild = join(work, 'win-build');
  const winSrc = join(winBuild, 'native-src');
  mkdir(winDist);
  mkdir(winBuild);
  for (const lock of ['vendor/libbacktrace/dependencies.tsv', 'vendor/windows-native/dependencies.tsv']) {
    for (const line of readFileSync(lock, 'utf8').trimEnd().split(/\r?\n/)) {
      const [name, , file, expected] = line.split('\t');
      if (!['libbacktrace', 'libuv', 'llhttp', 'sqlite3'].includes(name)) continue;
      const bytes = read(join(distfiles, file));
      assert.equal(sha256(bytes), expected, `distfile digest mismatch: ${file}`);
      writeFileSync(join(winDist, file), bytes, {flag: 'wx'});
    }
  }
  const winEnv = {TITAN_BUILD_PROFILE: profile, TITAN_JOBS: jobs, OPENSSL_MODE: 'system',
    TMPDIR: posixPath(work),
    MSYSTEM: process.env.MSYSTEM || 'CLANG64',
    MAKE: process.env.MAKE || 'mingw32-make'};
  for (const lock of ['vendor/windows-native/dependencies.tsv', 'vendor/libbacktrace/dependencies.tsv']) {
    run('perl', [posixPath(resolve('scripts/prepare_windows_native.pl')), posixPath(winSrc),
      posixPath(resolve(lock)), 'system'], {cwd: winDist, env: winEnv});
  }
  run('bash', [posixPath(resolve('scripts/build_windows_native.sh')), posixPath(winBuild), posixPath(base)],
    {env: winEnv});
  const btDir = readdirSync(winSrc).find(name => name.startsWith('libbacktrace-'));
  assert(btDir, 'missing prepared Windows libbacktrace source');
  run('bash', [posixPath(resolve('scripts/build_windows_libbacktrace.sh')),
    posixPath(join(winSrc, btDir)), posixPath(join(winBuild, 'bt')), posixPath(base)], {env: winEnv});
  const dlls = readFileSync(join(winBuild, 'native/openssl-dlls'), 'utf8').trim().split(/\s+/);
  assert.equal(dlls.length, 2, 'expected libcrypto and libssl DLL names');
  return {mode: 'system', dlls};
}

function openssl(ctx) {
  step('OpenSSL');
  const pkg = flag => ctx.run(process.env.OPENSSL_PKG_CONFIG || 'pkg-config', [flag, 'openssl']).trim();
  pkg('--atleast-version=3.0.0');
  const version = pkg('--modversion');
  const flags = option => (pkg(option).match(/(?:\\.|[^\s\\])+/g) || []).map(word => word.replace(/\\(.)/g, '$1'));
  const cflags = [...flags('--cflags'), '-DOPENSSL_API_COMPAT=30000'];
  const libs = flags('--libs');
  const probeInput = `#include <openssl/ssl.h>
#if OPENSSL_VERSION_MAJOR < 3 || OPENSSL_API_LEVEL != 30000
#error incompatible OpenSSL API
#endif
int main(void) { return !TLS_method() || OpenSSL_version_num() != OPENSSL_VERSION_NUMBER; }
`;
  if (ctx.darwin) {
    const trace = ctx.run(ctx.cc, [...cflags, '-Wl,-t', '-x', 'c', '-', ...libs,
      '-o', join(ctx.work, 'openssl-probe')], {input: probeInput});
    const paths = trace.trim().split(/\r?\n/).filter(p => /\/lib(?:ssl|crypto)(?:\.[\d.]+)?\.dylib$/.test(p));
    assert.equal(paths.length, 2, 'expected the macOS OpenSSL dynamic libraries');
    const incDir = pkg('--variable=includedir');
    assert(incDir && existsSync(join(incDir, 'openssl/ssl.h')), 'missing macOS OpenSSL headers');
    cpSync(join(incDir, 'openssl'), join(ctx.base, 'include/openssl'), {recursive: true});
    const libDirs = libs.filter(flag => flag.startsWith('-L'));
    return {version, cflags, libs, libDirs, libraries: paths.map(p => realpathSync(p))};
  }
  // The stdlib records only ssl, crypto and rt, never a machine-local -L
  // path. Refuse a pkg-config installation the ordinary link cannot find.
  const resolveLibs = inputs => {
    const trace = ctx.run(ctx.cc, [ctx.ld, ...cflags, '-Wl,-t', '-x', 'c', '-', ...inputs,
      '-o', join(ctx.work, 'openssl-probe')], {input: probeInput});
    const paths = trace.trim().split(/\r?\n/).filter(path => /\/lib(?:ssl|crypto)\.so(?:\.[\d.]+)?$/.test(path));
    assert.equal(paths.length, 2, 'expected the system OpenSSL shared libraries');
    return paths.map(path => realpathSync(path));
  };
  const libraries = resolveLibs(libs);
  if (libs.join(' ') !== '-lssl -lcrypto') {
    assert.deepEqual(libraries, resolveLibs(['-lssl', '-lcrypto']), 'OpenSSL pkg-config and system link disagree');
  }
  return {version, cflags, libs, libraries};
}

function browserLua(ctx, lua) {
  const {base, run, jobs} = ctx;
  step('Lua 5.5.1');
  run('sh', ['scripts/lua_browser.sh'], {env: {PREFIX: slash(base), LUA_DIR: slash(lua), FORK_REVISION: fork,
    WASI_SDK_PATH: slash(ctx.wasi), MAKEFLAGS: `-j${jobs}`, TMPDIR: posixPath(ctx.work),
    LUA_BROWSER_MYCFLAGS: '-fdebug-compilation-dir=. -ffunction-sections -fdata-sections'}});
  const root = join(base, 'lib/browser');
  const record = readFileSync(join(root, 'liblua-config.txt'), 'utf8');
  assert(record.includes(`\nfork_revision=${fork}\n`));
  assert.match(record, /^wasi_sdk_version=34$/m);
  assert.match(record, /^sjlj=wasm-exnref$/m);
  const defines = record.match(/^lua_defines=(.*)$/m)[1].split(' ');
  assert(defines.includes('-DLUAI_MAXCCALLS=100'));
  ctx.flags.push(...defines, '-DTITAN_TARGET_BROWSER=1', '-DTITAN_COROUTINE_STACK_SIZE=262144',
    '-mexception-handling', '-mllvm', '-wasm-enable-sjlj', '-mllvm', '-wasm-use-legacy-eh=false');
  return join(root, 'include');
}

// Node 26 can read function types without running the service or importing
// the old Lua compiler's object reader. Keep the V8 flag local to this probe.
export function checkSqliteService(file) {
  const expected = execFileSync(process.env.LUA || 'lua', ['-E', '-e', `
    for _, row in ipairs(dofile('scripts/browser_imports.lua').imports) do
      if row[1] == 'service:sqlite3' then print(row[2], row[3], row[4]) end
    end`], {encoding: 'utf8'}).trim().split(/\r?\n/).sort();
  const [imports, exports] = JSON.parse(execFileSync(process.execPath, ['--experimental-wasm-type-reflection', '-e', `
    const m = new WebAssembly.Module(require('node:fs').readFileSync(process.argv[1]));
    console.log(JSON.stringify([WebAssembly.Module.imports(m), WebAssembly.Module.exports(m)]));`, file]));
  const signature = ({kind, type}) => kind === 'function' ? `(${type.parameters})->(${type.results})` : kind;
  assert.deepEqual(imports.map(i => `${i.module}\t${i.name}\t${signature(i)}`).sort(), expected,
    'SQLite service import ABI mismatch');
  assert.deepEqual(exports.map(e => `${e.name} ${signature(e)}`).sort(), [
    '_initialize ()->()', 'memory memory', 'titan_sql_svc_alloc (i32)->(i32)',
    'titan_sql_svc_dispatch (i32,i32)->(i32)', 'titan_sql_svc_free (i32)->()',
  ], 'SQLite service export ABI mismatch');
}

function sqliteService(ctx, sqlite) {
  const {cc, base, bin, run, work} = ctx;
  const objects = [];
  step('SQLite service');
  for (const source of ['titan-runtime/browser/sqlite3_service.c', join(sqlite, 'sqlite3.c')]) {
    const obj = join(work, `service-${objects.length}.o`);
    run(cc, ['--target=wasm32-wasip1', '-O2', '-std=c99', '-DSQLITE_THREADSAFE=0',
      '-DSQLITE_OMIT_LOAD_EXTENSION=1', '-DSQLITE_TEMP_STORE=3', `-I${sqlite}`,
      `-ffile-prefix-map=${resolve('.')}=.`, `-ffile-prefix-map=${sqlite}=sqlite3`, '-c', source, '-o', obj]);
    const undefinedSymbols = run(join(bin, `llvm-nm${ctx.exe}`), ['--undefined-only', '-j', obj]).replace(/\r/g, '');
    assert.doesNotMatch(undefinedSymbols, /^(?:dlopen|dlsym|dlclose|dlerror|getentropy|__wasi_random_get|lua[L_].*)$/m);
    objects.push(obj);
  }
  const out = join(base, 'lib/titan-browser/0.7/titan-sqlite3-service.wasm');
  mkdir(dirname(out));
  run(cc, ['--target=wasm32-wasip1', '-mexec-model=reactor', '-Wl,--gc-sections', '-Wl,--strip-all', ...objects, '-o', out]);
  checkSqliteService(out);
}

function supportInputs(ctx, dirs, headers) {
  const {base, cc, work, run} = ctx;
  const groups = [];
  const compile = (owner, source, ...extra) => {
    const file = join(work, `${owner}.${groups.length + 1}.o`);
    const vis = ctx.windows ? [] : ['-fvisibility=hidden'];
    run(cc, [...ctx.flags, '-std=c99', ...vis, ...extra, '-c', source, '-o', file]);
    groups.push({owner, file});
  };
  step('LPegLabel');
  copy('vendor/lpeglabel/titan_lpeglabel.h', join(base, 'include/titan_lpeglabel.h'));
  for (const name of ['lplcap', 'lplcode', 'lplprint', 'lpltree', 'lplvm']) {
    compile('titan.peg', `vendor/lpeglabel/${name}.c`, `-I${headers}`, '-Ivendor/lpeglabel');
  }
  // Browser confines SQLite to its reactor and omits native UV/HTTP; Windows
  // links its 5-DLL native SDK (libuv-1, libllhttp-9.4, libsqlite3-0, SSL).
  if (ctx.wasi || ctx.windows) return groups;
  groups.push({owner: 'titan.uv', file: libuv(ctx, dirs.libuv)});
  step('llhttp');
  copy(join(dirs.llhttp, 'include/llhttp.h'), join(base, 'include/llhttp.h'));
  for (const name of ['llhttp', 'http', 'api']) {
    compile('titan.http', join(dirs.llhttp, `src/${name}.c`), `-I${dirs.llhttp}/include`);
  }
  step('SQLite');
  copy(join(dirs.sqlite3, 'sqlite3.h'), join(base, 'include/sqlite3.h'));
  compile('titan.sqlite3', join(dirs.sqlite3, 'sqlite3.c'), '-DSQLITE_THREADSAFE=1');
  return groups;
}

// `toolchain` is what findToolchain returns, for the browser.
export function createAbi3Base(root, label, profile, distfiles, probe,
  toolchain = label === 'browser' ? findToolchain() : undefined) {
  const okHost = label === 'browser' ||
    (label === 'linux' && process.platform === 'linux' && process.arch === 'x64') ||
    (label === 'darwin' && process.platform === 'darwin' && process.arch === 'arm64') ||
    (label === 'windows' && process.platform === 'win32' && process.arch === 'x64');
  assert(okHost, 'expected browser or the matching native host (linux x64, darwin arm64, or windows x64)');
  assert(profile === 'validation' || profile === 'production', 'invalid base profile');
  const jobs = process.env.TITAN_JOBS || '4';
  assert.match(jobs, /^[1-9]\d*$/);
  const wasi = toolchain?.wasi;
  const darwin = label === 'darwin';
  const windows = label === 'windows';
  const exe = process.platform === 'win32' ? '.exe' : '';
  root = resolve(root);
  assert(!lstatSync(root, {throwIfNoEntry: false}), `base destination exists: ${root}`);
  const stage = mkdtempSync(`${root}.stage-`);
  const base = join(stage, 'base'), pack = join(stage, 'pack'), support = join(stage, 'support');
  let work;
  try {
    work = mkdtempSync(join(tmpdir(), 'titan-base-'));
    const env = {PATH: process.env.PATH, TZ: 'UTC', LC_ALL: 'C', HOME: work, TMPDIR: work,
      SOURCE_DATE_EPOCH: process.env.SOURCE_DATE_EPOCH || '0'};
    if (process.platform === 'win32') {
      env.TEMP = work;
      env.TMP = work;
      env.OS = process.env.OS || 'Windows_NT';
      env.MAKE = process.env.MAKE || 'mingw32-make';
      for (const key of ['SystemRoot', 'WINDIR', 'COMSPEC', 'PATHEXT', 'USERPROFILE',
        'MSYSTEM', 'MINGW_PREFIX', 'OPENSSL_PREFIX']) {
        if (process.env[key]) env[key] = process.env[key];
      }
    }
    if (darwin) {
      const sdkRoot = process.env.SDKROOT || (process.platform === 'darwin'
        ? execFileSync('xcrun', ['--show-sdk-path'], {encoding: 'utf8'}).trim() : '');
      if (sdkRoot) env.SDKROOT = sdkRoot;
      if (process.env.OPENSSL_PREFIX) {
        env.OPENSSL_PREFIX = process.env.OPENSSL_PREFIX;
        const sslPkg = join(process.env.OPENSSL_PREFIX, 'lib/pkgconfig');
        env.PKG_CONFIG_PATH = process.env.PKG_CONFIG_PATH ? `${sslPkg}:${process.env.PKG_CONFIG_PATH}` : sslPkg;
      } else if (process.env.PKG_CONFIG_PATH) {
        env.PKG_CONFIG_PATH = process.env.PKG_CONFIG_PATH;
      }
    }
    const run = (tool, args, options = {}) => execFileSync(tool, args, {encoding: 'utf8',
      maxBuffer: 16 << 20, ...options, env: {...env, ...options.env}});
    const bin = wasi ? join(wasi, 'bin') : run(process.env.LLVM_CONFIG || 'llvm-config', ['--bindir']).trim();
    const cc = join(bin, `clang${exe}`);
    const ld = process.env.LD_LLD ? `--ld-path=${process.env.LD_LLD}` : '-fuse-ld=lld';
    const archFlags = darwin ? ['-fPIC'] : windows ? ['-march=x86-64'] : ['-fPIC', '-march=x86-64'];
    const nativeFlags = [...archFlags, '-fno-lto', '-gdwarf-4', '-fdebug-compilation-dir=.',
      '-ffunction-sections', '-fdata-sections', profile === 'validation' ? '-O0' : '-O2', `-ffile-prefix-map=${work}=.`];
    const flags = wasi ? ['--target=wasm32-wasip1', '-gdwarf-4', '-gline-tables-only', '-fdebug-compilation-dir=.',
      '-ffunction-sections', '-fdata-sections', profile === 'validation' ? '-O0' : '-O2'] : [...nativeFlags];
    flags.push(`-ffile-prefix-map=${resolve('.')}=.`, `-ffile-prefix-map=${base}=.`);
    const ctx = {base, work, run, jobs, profile, bin, cc, ld, wasi, darwin, windows, exe,
      flags, nativeFlags, distfiles: resolve(distfiles)};
    const lua = stageLua(work);
    const dirs = windows ? {} : sources(ctx, wasi ? ['sqlite3'] : ['libbacktrace', 'libuv', 'llhttp', 'sqlite3']);
    const headers = wasi ? browserLua(ctx, lua) : nativeLua(ctx, lua);
    if (wasi) sqliteService(ctx, dirs.sqlite3);
    else if (windows) {
      writeFileSync(join(stage, 'openssl.json'), JSON.stringify(windowsNativeSdk(ctx)) + '\n');
    } else {
      backtrace(ctx, dirs.libbacktrace);
      // Local provenance only: machine paths are not part of the sealed pack.
      writeFileSync(join(stage, 'openssl.json'), JSON.stringify(openssl(ctx)) + '\n');
    }
    const groups = supportInputs(ctx, dirs, headers);
    step('Titan runtime');
    const layout = probe ? resolve(probe) : buildLayoutProbe(join(work, 'probe'));
    const {abiKey, buildKey} = createTargetPack(pack, label, profile, layout, resolve('titan-runtime'), base, toolchain);
    const members = providerSupport(pack, groups, join(bin, `llvm-ar${exe}`));
    mkdir(support);
    for (const [name, bytes] of members) writeFileSync(join(support, name), bytes, {flag: 'wx'});
    renameSync(stage, root);
    return {base: join(root, 'base'), pack: join(root, 'pack'), support: join(root, 'support'), abiKey, buildKey};
  } finally {
    if (work) rmSync(work, {recursive: true, force: true});
    rmSync(stage, {recursive: true, force: true});
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [, , root, label, profile, distfiles, probe] = process.argv;
  assert(distfiles && process.argv.length <= 7,
    'usage: node scripts/abi3_base.mjs NEW_DIR linux|darwin|windows|browser validation|production DISTFILES [LAYOUT_PROBE]');
  const result = createAbi3Base(root, label, profile, distfiles, probe);
  console.log(join(result.pack, 'target.tpk'));
  console.log(join(result.support, 'provider.tps'));
}
