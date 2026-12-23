// From the source root: node scripts/target_pack.mjs OUTPUT_DIR linux|browser [validation|production]
// Probe with the host Clang libraries; never execute an object of the destination.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { accessSync, closeSync, constants, copyFileSync, cpSync, existsSync, fstatSync, mkdirSync, mkdtempSync,
  openSync, readFileSync, readdirSync, readSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseBrowserTargetPack } from '../titan-runtime/playground/llvm_worker.mjs';
import { resolveWasiSdk, resolveWasmOpt } from './compiler_link.mjs';
import { buildLayoutProbe } from './llvm_worker.mjs';

const word = n => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
const bytes = x => { const b = Buffer.from(x); return Buffer.concat([word(b.length), b]); };
const list = (items, encode = bytes) => Buffer.concat([word(items.length), ...items.map(encode)]);
const digest = data => createHash('sha256').update(data).digest();
const buildDigest = (abiKey, settings) => createHash('sha256').update(abiKey).update(settings).digest();

function publish(root, abi, settings) {
  const abiKey = digest(abi);
  const buildKey = buildDigest(abiKey, settings);
  const manifest = Buffer.concat([Buffer.from('TPK\x01'), abiKey, buildKey, bytes(abi), bytes(settings)]);
  assert(manifest.length <= 16 << 20, 'target pack exceeds byte limit');
  const path = join(root, 'target.tpk');
  const dir = mkdtempSync(join(root, '.target-'));
  try {
    const stage = join(dir, 'target.tpk');
    writeFileSync(stage, manifest);
    renameSync(stage, path);
  } finally { rmSync(dir, { recursive: true }); }
  return { path, abiKey, buildKey };
}

function readVerifiedPack(root) {
  const base = realpathSync(root);
  const pack = readFileSync(join(base, 'target.tpk'));
  assert(pack.length >= 72 && pack.length <= 16 << 20 && pack.toString('latin1', 0, 4) === 'TPK\x01',
    'invalid target pack');
  const abiKey = pack.subarray(4, 36);
  const abiLen = pack.readUInt32LE(68);
  const at = 72 + abiLen;
  assert(abiLen > 0 && at + 4 <= pack.length, 'damaged base pack');
  const abi = pack.subarray(72, at);
  const settingsLen = pack.readUInt32LE(at);
  assert(at + 4 + settingsLen === pack.length, 'damaged base pack');
  const settings = pack.subarray(at + 4);
  assert(digest(abi).equals(abiKey) && buildDigest(abiKey, settings).equals(pack.subarray(36, 68)),
    'damaged base pack');
  return { base, pack, abi, abiKey, settings };
}

// Seal an already validated base pack only after all of its providers have
// been built and inspected. The producer and installed SDK share ABI facts,
// not build inputs. Copy the opaque recipe around its empty providers list.
export function sealProviders(root, names) {
  assert(Array.isArray(names) && names.length && names.length <= 65535, 'invalid provider count');
  const { base, abi, settings } = readVerifiedPack(root);
  let cursor = 0;
  const next = () => {
    const n = settings.readUInt32LE(cursor);
    cursor += 4;
    return n;
  };
  const skip = () => { const length = next(); cursor += length; };
  const skipList = extra => {
    const count = next();
    assert(count <= 65535, 'invalid target pack list');
    for (let i = 0; i < count; ++i) { skip(); cursor += extra; }
  };
  skip(); skip(); skip();       // profile, tool identity, sysroot
  skipList(0); skipList(0);    // includes, defines
  skipList(32); skipList(32);  // startup, runtime
  const before = cursor;
  assert.equal(next(), 0, 'target pack already has providers');
  const after = cursor;
  skipList(0);                 // link inputs, followed by the header digest
  assert.equal(cursor + 32, settings.length, 'invalid target recipe');

  const seen = new Set();
  const buffer = Buffer.allocUnsafe(65536);
  const providers = list(names, name => {
    assert(typeof name === 'string' && !/[\\:\0]/.test(name) &&
      name.split('/').every(part => part && part !== '.' && part !== '..') &&
      name !== 'target.tpk' && !seen.has(name), 'invalid or duplicate provider name');
    seen.add(name);
    const path = join(base, name);
    assert.equal(realpathSync(path), path, 'provider must be a regular pack asset');
    const fd = openSync(path, 'r');
    try {
      const stat = fstatSync(fd);
      assert(stat.isFile() && stat.size > 0, 'missing provider bytes');
      const hash = createHash('sha256');
      for (;;) {
        const n = readSync(fd, buffer);
        if (!n) break;
        hash.update(buffer.subarray(0, n));
      }
      return Buffer.concat([bytes(name), hash.digest()]);
    } finally { closeSync(fd); }
  });
  return publish(base, abi, Buffer.concat([settings.subarray(0, before), providers, settings.subarray(after)]));
}

function executable(tool) {
  const candidates = process.platform === 'win32' && !/\.exe$/i.test(tool) ? [tool, `${tool}.exe`] : [tool];
  if (tool.includes('/') || tool.includes('\\')) {
    for (const item of candidates) if (existsSync(item)) return realpathSync(item);
    return realpathSync(tool);
  }
  for (const path of process.env.PATH.split(delimiter)) {
    for (const name of candidates) {
      const file = join(path, name);
      try {
        accessSync(file, process.platform === 'win32' ? constants.R_OK : constants.X_OK);
        return realpathSync(file);
      } catch (error) {
        if (error.code !== 'ENOENT' && error.code !== 'EACCES' && error.code !== 'ENOTDIR') throw error;
      }
    }
  }
  throw new Error(`executable not found: ${tool}`);
}

export function toolBanner(tool, platform = process.platform) {
  const firstLine = (primary, secondary) =>
    `${primary || ''}\n${secondary || ''}`.split(/\r?\n/).find(line => line.trim().length > 0);
  const first = spawnSync(tool, ['--version'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  if (first.error) throw first.error;
  if (first.status === 0) {
    const line = firstLine(first.stdout, first.stderr);
    if (line) return line;
  }
  // Apple ld reports its version with -v on stderr instead of --version.
  if (platform === 'darwin') {
    const alt = spawnSync(tool, ['-v'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    if (alt.error) throw alt.error;
    const line = firstLine(alt.stderr, alt.stdout);
    if (line) return line;
  }
  throw new Error(`cannot read version banner from tool: ${tool}`);
}

// Preserve argv[0] for multicall binaries like lld; only byte hashing is
// deduplicated by real path. No installation path enters the recipe.
function toolIdentity(tools) {
  const digests = new Map();
  return list(tools, tool => {
    const file = executable(tool);
    if (!digests.has(file)) digests.set(file, digest(readFileSync(file)));
    const banner = toolBanner(tool);
    return Buffer.concat([bytes(banner), digests.get(file)]);
  });
}

function inventory(path, entries, prefix) {
  for (const item of readdirSync(path, { withFileTypes: true }).sort((a, b) => Buffer.compare(Buffer.from(a.name), Buffer.from(b.name)))) {
    const file = join(path, item.name), relative = `${prefix}/${item.name}`;
    if (item.isDirectory()) inventory(file, entries, relative);
    else entries.push(bytes(relative), digest(readFileSync(file)));
  }
}

// Keep compatibility facts separate from profile/tool/asset identity. Records and
// scalar widths, signedness, rank, offsets and alignment come directly from Clang.
export function writePack(root, facts, build) {
  const abi = Buffer.concat([
    word(3), bytes(facts.label), bytes(facts.cpu), list(facts.features), bytes(facts.luaConfig),
    bytes(facts.crt), bytes(facts.osMinimum), bytes(facts.callABI), bytes(facts.unwindABI),
    bytes(facts.loaderABI), facts.layout,
  ]);
  const assets = paths => list(paths, path => Buffer.concat([bytes(path), digest(readFileSync(join(root, path)))]));
  const settings = Buffer.concat([
    bytes(build.profile), bytes(build.identity), bytes(build.sysroot), list(build.includes), list(build.defines),
    assets(build.startup), assets(build.runtime), assets(build.providers), list(build.linkInputs),
    digest(build.headers),
  ]);
  return publish(root, abi, settings);
}

const hostSpecs = {
  linux: {
    check: () => process.platform === 'linux' && process.arch === 'x64',
    triple: 'x86_64-unknown-linux-gnu', cpu: 'x86-64',
    crt: 'glibc', osMinimum: 'linux-gnu', callABI: 'sysv64', unwindABI: 'dwarf', loaderABI: 'elf',
    defines: ['_GNU_SOURCE', 'LUA_USE_LINUX'],
    flags: ['-fPIC', '-march=x86-64', '-gdwarf-4'],
    linkInputs: ['-lm', '-ldl', '-pthread'],
  },
  darwin: {
    check: () => process.platform === 'darwin' && process.arch === 'arm64',
    triple: 'arm64-apple-macosx14.0.0', cpu: 'apple-m1',
    crt: 'libSystem', osMinimum: 'macosx14.0', callABI: 'aapcs64-darwin', unwindABI: 'compact-unwind', loaderABI: 'macho',
    defines: ['_DARWIN_C_SOURCE', 'LUA_USE_MACOSX'],
    flags: ['-fPIC', '-gdwarf-4'],
    linkInputs: ['-lm', '-pthread'],
  },
  windows: {
    check: () => process.platform === 'win32' && process.arch === 'x64',
    triple: 'x86_64-w64-windows-gnu', cpu: 'x86-64',
    crt: 'ucrt', osMinimum: 'windows10', callABI: 'win64', unwindABI: 'seh', loaderABI: 'coff',
    defines: ['LUA_BUILD_AS_DLL', 'LUAI_FUNC=__declspec(dllimport) extern',
      'LUAI_DDEC(dec)=__declspec(dllimport) extern dec', 'LUAI_DDEF=', 'USING_UV_SHARED=1'],
    flags: ['-march=x86-64', '-gdwarf-4'],
    linkInputs: ['-static-libgcc', '-lm', '-lws2_32', '-ladvapi32', '-ldbghelp', '-lole32', '-lshell32',
      '-luserenv', '-lpsapi', '-liphlpapi', '-lcrypt32', '-lbcrypt'],
  },
};

// The default manifest of every Windows program that Titan links. An object
// yields to a caller's manifest in a .res file as well as in an object.
export function windowsManifest(bin, root) {
  const relative = 'lib/titan-app-manifest.o';
  const exe = process.platform === 'win32' ? '.exe' : '';
  execFileSync(join(bin, `llvm-windres${exe}`), ['-F', 'pe-x86-64', '-O', 'coff', 'titan-app.rc', join(root, relative)],
    { cwd: resolve('vendor/windows-compiler') });
  return relative;
}

export function createTargetPack(root, label, profile, probe, runtimeDir = resolve('titan-runtime'), basePrefix) {
  const { LIBBT_DIR = 'libbacktrace' } = process.env;
  // Component tests may borrow their base from S0. An ABI 3 staging job
  // supplies its complete prefix; never mix the two inventories.
  const sdk = basePrefix === undefined ? process.env.TITAN_S0_PREFIX : basePrefix;
  const wasm = label === 'browser';
  const wasi = wasm ? resolveWasiSdk() : null;
  const linux = label === 'linux';
  const darwin = label === 'darwin';
  const windows = label === 'windows';
  const host = hostSpecs[label];
  assert(wasm || (host && host.check()),
    'this builder requires browser or the matching native host (linux x64, darwin arm64, or windows x64)');
  assert(profile === 'validation' || profile === 'production', 'unknown pack profile');
  assert(sdk && (!wasm || wasi), 'set TITAN_S0_PREFIX and, for browser, WASI_SDK_PATH or wasi-sdk 34 on PATH');
  const exe = process.platform === 'win32' ? '.exe' : '';
  const triple = wasm ? 'wasm32-unknown-wasip1' : host.triple;
  const cpu = wasm ? 'generic' : host.cpu;
  let features = [];
  const bin = execFileSync(process.env.LLVM_CONFIG || 'llvm-config', ['--bindir'], { encoding: 'utf8' }).trim();
  const driver = join(bin, `clang${exe}`);
  const cc = wasm ? join(wasi, `bin/clang${exe}`) : driver;
  const ar = wasm ? join(wasi, `bin/llvm-ar${exe}`) : join(bin, `llvm-ar${exe}`);
  const sealedNative = !wasm && basePrefix === undefined &&
    existsSync(join(sdk, 'lib/titan/0.7/include/lua/lua.h')) &&
    existsSync(join(sdk, 'lib/titan/0.7/lib', windows ? 'liblua55.a' : 'liblua.a')) &&
    existsSync(join(sdk, 'lib/titan/0.7/lib/libbacktrace.a')) &&
    existsSync(join(sdk, 'lib/titan/0.7/include/deps/backtrace.h'));
  const sealedBrowser = wasm && basePrefix === undefined &&
    existsSync(join(sdk, 'lib/titan-browser/0.7/include/lua/lua.h')) &&
    existsSync(join(sdk, 'lib/titan-browser/0.7/lib/liblua.a'));
  const source = wasm
    ? (sealedBrowser ? join(sdk, 'lib/titan-browser/0.7/include/lua') : join(sdk, 'lib/browser/include'))
    : (sealedNative ? join(sdk, 'lib/titan/0.7/include/lua') : join(sdk, 'src/lua-5.5.1'));
  const lib = wasm
    ? (sealedBrowser ? join(sdk, 'lib/titan-browser/0.7/lib') : join(sdk, 'lib/browser'))
    : (sealedNative ? join(sdk, 'lib/titan/0.7/lib') : join(sdk, 'lib'));
  const sysroot = wasm ? 'sysroot' : '';
  const headers = [];
  const copy = (from, relative) => {
    const to = join(root, relative);
    mkdirSync(dirname(to), { recursive: true });
    copyFileSync(from, to);
    if (relative.endsWith('.h')) headers.push(bytes(relative), digest(readFileSync(to)));
    return relative;
  };
  for (const name of readdirSync(source).filter(n => n.endsWith('.h')).sort()) {
    copy(join(source, name), `include/lua/${name}`);
  }
  for (const name of ['titan.h', 'abi3_entry.h', 'abi3_values.h', 'minicoro.h', 'transfer.h',
                      'titan/ffi.h', 'titan/scope.h', 'titan/browser.h']) {
    copy(join(runtimeDir, name), `include/runtime/${name}`);
  }
  const includes = ['include/runtime', 'include/lua'];
  if (basePrefix !== undefined) {
    const deps = ['titan_lpeglabel.h'];
    if (!wasm) deps.push('backtrace.h', 'backtrace-supported.h', 'uv.h', 'llhttp.h', 'sqlite3.h');
    for (const name of deps) copy(join(basePrefix, 'include', name), `include/deps/${name}`);
    if (!wasm) {
      const uv = join(root, 'include/deps/uv');
      cpSync(join(basePrefix, 'include/uv'), uv, { recursive: true });
      inventory(uv, headers, 'include/deps/uv');
      const sslInc = join(basePrefix, 'include/openssl');
      if ((darwin || windows) && existsSync(sslInc)) {
        const dst = join(root, 'include/deps/openssl');
        cpSync(sslInc, dst, { recursive: true });
        inventory(dst, headers, 'include/deps/openssl');
      }
    }
    includes.push('include/deps');
  }
  const defines = ['TITAN_BUILD_ABI3'];
  const flags = ['-std=c99', '-ffunction-sections', '-fdata-sections', profile === 'validation' ? '-O0' : '-O2'];
  let luaConfig = 'lua-5.5.1;bf74ad6ef643eba5b7c9724ffc5378d295a5edef;integer=long long;number=double';
  if (wasm) {
    if (sealedBrowser) {
      features = parseBrowserTargetPack(readVerifiedPack(join(sdk, 'lib/titan-browser/0.7')).pack)
        .features.split(',').filter(Boolean);
      defines.push('LUA_USE_BROWSER', 'LUAI_MAXCCALLS=100', 'LUA_USE_OFF_T', 'l_signalT=int',
        'TITAN_TARGET_BROWSER=1', 'TITAN_COROUTINE_STACK_SIZE=262144');
    } else {
      const config = readFileSync(join(lib, 'liblua-config.txt'), 'utf8');
      assert.match(config, /^sjlj=wasm-exnref$/m);
      assert.match(config, /^wasi_sdk_version=34$/m);
      assert.match(config, /^fork_revision=bf74ad6ef643eba5b7c9724ffc5378d295a5edef$/m);
      features = config.match(/^wasm_features=(.*)$/m)[1].split(' ');
      const luaDefines = config.match(/^lua_defines=(.*)$/m)[1].split(' ').map(flag => flag.slice(2));
      assert(luaDefines.includes('LUAI_MAXCCALLS=100'));
      defines.push(...luaDefines, 'TITAN_TARGET_BROWSER=1', 'TITAN_COROUTINE_STACK_SIZE=262144');
    }
    luaConfig += ';wasi-sdk=34;sjlj=wasm-exnref;LUAI_MAXCCALLS=100';
    for (const kind of ['include', 'lib']) {
      const directory = join(kind, 'wasm32-wasip1');
      cpSync(join(wasi, 'share/wasi-sysroot', directory), join(root, sysroot, directory), {
        recursive: true, dereference: true, filter: file => !file.endsWith('/c++'),
      });
    }
    inventory(join(root, sysroot), headers, sysroot);
    includes.push('sysroot/include/wasm32-wasip1');
    flags.push(`--sysroot=${join(root, sysroot)}`, '-mexception-handling', '-gdwarf-4', '-gline-tables-only');
  } else {
    defines.push(...host.defines);
    if (basePrefix !== undefined) defines.push('OPENSSL_API_COMPAT=30000');
    flags.push(...host.flags);
    if (darwin) {
      const sdkRoot = process.env.SDKROOT || execFileSync('xcrun', ['--show-sdk-path'], { encoding: 'utf8' }).trim();
      if (sdkRoot) flags.push('-isysroot', sdkRoot);
    }
    if (basePrefix === undefined) {
      const btInclude = sealedNative && process.env.LIBBT_DIR === undefined &&
        existsSync(join(sdk, 'lib/titan/0.7/include/deps/backtrace.h'))
        ? join(sdk, 'lib/titan/0.7/include/deps') : resolve(LIBBT_DIR);
      flags.push(`-I${btInclude}`);
    }
  }
  flags.push(...defines.map(d => `-D${d}`), ...includes.map(dir => `-I${join(root, dir)}`));
  const layout = execFileSync(probe, [driver, triple, ...flags]);
  const facts = {
    label, cpu, features, luaConfig, layout,
    crt: wasm ? 'wasi-libc' : host.crt, osMinimum: wasm ? 'wasip1' : host.osMinimum,
    callABI: wasm ? 'wasm32' : host.callABI, unwindABI: wasm ? 'wasm-exnref' : host.unwindABI,
    loaderABI: wasm ? 'reactor' : host.loaderABI,
  };
  const runtime = ['lib/titan-runtime.a'];
  mkdirSync(join(root, 'lib'), { recursive: true });
  const scratch = mkdtempSync(join(tmpdir(), 'titan-runtime-'));
  try {
    const objects = [];
    for (const name of ['titan', 'titan_path', 'abi3_entry', 'abi3_values', 'abi3_codecs', 'minicoro',
        ...(wasm ? ['ltitanlib'] : [])]) {
      const object = join(scratch, `${name}.o`);
      execFileSync(cc, ['-target', triple, `-I${runtimeDir}`, ...flags,
        ...(wasm ? ['-mllvm', '-wasm-enable-sjlj', '-mllvm', '-wasm-use-legacy-eh=false'] : []),
        `-ffile-prefix-map=${runtimeDir}=titan-runtime`, `-ffile-prefix-map=${root}=.`,
        '-fdebug-compilation-dir=.', '-c', join(runtimeDir, `${name}.c`), '-o', object]);
      objects.push(object);
    }
    const archive = join(scratch, 'titan-runtime.a');
    execFileSync(ar, ['rcsD', archive, ...objects]);
    copy(archive, runtime[0]);
  } finally { rmSync(scratch, { recursive: true }); }
  const luaArchive = windows ? 'liblua55.a' : 'liblua.a';
  runtime.push(copy(join(lib, luaArchive), `lib/${luaArchive}`));
  if (!wasm) {
    const backtrace = 'lib/libbacktrace.a';
    if (linux) {
      // S0's GCC archive may use ELFCOMPRESS_ZLIB. A WebAssembly-only SDK's
      // sibling ld.lld lacks zlib; retain all native DWARF uncompressed.
      execFileSync(join(bin, 'llvm-objcopy'), ['--decompress-debug-sections',
        join(lib, 'libbacktrace.a'), join(root, backtrace)]);
      runtime.push(backtrace);
    } else {
      runtime.push(copy(join(lib, 'libbacktrace.a'), backtrace));
    }
    if (windows && basePrefix !== undefined) {
      for (const imp of ['libuv.dll.a', 'libllhttp.dll.a', 'libsqlite3.dll.a', 'libssl.dll.a', 'libcrypto.dll.a']) {
        runtime.push(copy(join(lib, imp), `lib/${imp}`));
      }
    }
  }
  const startup = windows ? [windowsManifest(bin, root)] : [];
  const linker = wasm ? join(wasi, `bin/wasm-ld${exe}`)
    : darwin ? execFileSync('xcrun', ['-f', 'ld'], { encoding: 'utf8' }).trim()
    : windows ? (process.env.LD_LLD || join(bin, 'ld.lld.exe'))
    : (process.env.LD_LLD || 'ld.lld');
  const tools = [driver, cc, ar, linker,
    wasm ? resolveWasmOpt() : join(bin, `llvm-objcopy${exe}`)];
  const identity = toolIdentity(tools);
  return writePack(root, facts, {
    profile, identity, sysroot, includes, defines, startup, runtime, providers: [], headers: Buffer.concat(headers),
    linkInputs: wasm ? ['-lc-printscan-long-double', '-lsetjmp', '-lwasi-emulated-process-clocks'] : host.linkInputs,
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [, , dir, label, profile = 'validation'] = process.argv;
  assert(dir && label, 'usage: node scripts/target_pack.mjs OUTPUT_DIR linux|darwin|windows|browser [validation|production]');
  const root = resolve(dir);
  const scratch = mkdtempSync(join(tmpdir(), 'titan-probe-'));
  try {
    const probe = buildLayoutProbe(scratch);
    console.log(createTargetPack(root, label, profile, probe).path);
  } finally { rmSync(scratch, { recursive: true }); }
}
