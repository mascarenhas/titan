// From the source root: node scripts/target_pack.mjs OUTPUT_DIR linux|browser [validation|production]
// Probe with the host Clang libraries; never execute an object of the destination.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { accessSync, closeSync, constants, copyFileSync, cpSync, fstatSync, mkdirSync, mkdtempSync,
  openSync, readFileSync, readdirSync, readSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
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

// Seal an already validated base pack only after all of its providers have
// been built and inspected. The producer and installed SDK share ABI facts,
// not build inputs. Copy the opaque recipe around its empty providers list.
export function sealProviders(root, names) {
  assert(Array.isArray(names) && names.length && names.length <= 65535, 'invalid provider count');
  const base = realpathSync(root);
  const pack = readFileSync(join(base, 'target.tpk'));
  assert(pack.length <= 16 << 20 && pack.toString('latin1', 0, 4) === 'TPK\x01', 'invalid target pack');
  const abiKey = pack.subarray(4, 36);
  const at = 72 + pack.readUInt32LE(68);
  const abi = pack.subarray(72, at);
  const settings = pack.subarray(at + 4);
  assert(pack.readUInt32LE(at) === settings.length && digest(abi).equals(abiKey) &&
    buildDigest(abiKey, settings).equals(pack.subarray(36, 68)), 'damaged base pack');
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
  if (tool.includes('/') || tool.includes('\\')) return realpathSync(tool);
  for (const path of process.env.PATH.split(delimiter)) {
    const file = join(path, tool);
    try {
      accessSync(file, constants.X_OK);
      return realpathSync(file);
    } catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'EACCES' && error.code !== 'ENOTDIR') throw error;
    }
  }
  throw new Error(`executable not found: ${tool}`);
}

// Preserve argv[0] for multicall binaries like lld; only byte hashing is
// deduplicated by real path. No installation path enters the recipe.
function toolIdentity(tools) {
  const digests = new Map();
  return list(tools, tool => {
    const file = executable(tool);
    if (!digests.has(file)) digests.set(file, digest(readFileSync(file)));
    const banner = execFileSync(tool, ['--version'], { encoding: 'utf8' }).split('\n')[0];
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

export function createTargetPack(root, label, profile, probe, runtimeDir = resolve('titan-runtime'), basePrefix) {
  const { WASI_SDK_PATH: wasi, LIBBT_DIR = 'libbacktrace' } = process.env;
  // Component tests may borrow their base from S0. An ABI 3 staging job
  // supplies its complete prefix; never mix the two inventories.
  const sdk = basePrefix === undefined ? process.env.TITAN_S0_PREFIX : basePrefix;
  const wasm = label === 'browser';
  assert(wasm || (label === 'linux' && process.platform === 'linux' && process.arch === 'x64'),
    'this builder requires the Linux x64 base or the browser base');
  assert(profile === 'validation' || profile === 'production', 'unknown pack profile');
  assert(sdk && (!wasm || wasi), 'set TITAN_S0_PREFIX and, for browser, WASI_SDK_PATH');
  const triple = wasm ? 'wasm32-unknown-wasip1' : 'x86_64-unknown-linux-gnu';
  const cpu = wasm ? 'generic' : 'x86-64';
  let features = [];
  const bin = execFileSync('llvm-config', ['--bindir'], { encoding: 'utf8' }).trim();
  const driver = join(bin, 'clang');
  const cc = wasm ? join(wasi, 'bin/clang') : driver;
  const ar = wasm ? join(wasi, 'bin/llvm-ar') : join(bin, 'llvm-ar');
  const source = wasm ? join(sdk, 'lib/browser/include') : join(sdk, 'src/lua-5.5.1');
  const lib = wasm ? join(sdk, 'lib/browser') : join(sdk, 'lib');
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
    }
    includes.push('include/deps');
  }
  const defines = ['TITAN_BUILD_ABI3'];
  const flags = ['-std=c99', '-ffunction-sections', '-fdata-sections', profile === 'validation' ? '-O0' : '-O2'];
  let luaConfig = 'lua-5.5.1;bf74ad6ef643eba5b7c9724ffc5378d295a5edef;integer=long long;number=double';
  if (wasm) {
    const config = readFileSync(join(lib, 'liblua-config.txt'), 'utf8');
    assert.match(config, /^sjlj=wasm-exnref$/m);
    assert.match(config, /^wasi_sdk_version=34$/m);
    assert.match(config, /^fork_revision=bf74ad6ef643eba5b7c9724ffc5378d295a5edef$/m);
    features = config.match(/^wasm_features=(.*)$/m)[1].split(' ');
    const luaDefines = config.match(/^lua_defines=(.*)$/m)[1].split(' ').map(flag => flag.slice(2));
    assert(luaDefines.includes('LUAI_MAXCCALLS=100'));
    defines.push(...luaDefines, 'TITAN_TARGET_BROWSER=1', 'TITAN_COROUTINE_STACK_SIZE=262144');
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
    defines.push('_GNU_SOURCE', 'LUA_USE_LINUX');
    if (basePrefix !== undefined) defines.push('OPENSSL_API_COMPAT=30000');
    flags.push('-fPIC', '-march=x86-64', '-gdwarf-4');
    if (basePrefix === undefined) flags.push(`-I${resolve(LIBBT_DIR)}`);
  }
  flags.push(...defines.map(d => `-D${d}`), ...includes.map(dir => `-I${join(root, dir)}`));
  const layout = execFileSync(probe, [driver, triple, ...flags]);
  const facts = {
    label, cpu, features, luaConfig, layout,
    crt: wasm ? 'wasi-libc' : 'glibc', osMinimum: wasm ? 'wasip1' : 'linux-gnu',
    callABI: wasm ? 'wasm32' : 'sysv64', unwindABI: wasm ? 'wasm-exnref' : 'dwarf',
    loaderABI: wasm ? 'reactor' : 'elf',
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
  runtime.push(copy(join(lib, 'liblua.a'), 'lib/liblua.a'));
  if (!wasm) {
    // S0's GCC archive may use ELFCOMPRESS_ZLIB. A WebAssembly-only SDK's
    // sibling ld.lld lacks zlib; retain all native DWARF uncompressed.
    const backtrace = 'lib/libbacktrace.a';
    execFileSync(join(bin, 'llvm-objcopy'), ['--decompress-debug-sections',
      join(lib, 'libbacktrace.a'), join(root, backtrace)]);
    runtime.push(backtrace);
  }
  const linker = wasm ? join(wasi, 'bin/wasm-ld') : (process.env.LD_LLD || 'ld.lld');
  const tools = [driver, cc, ar, linker, wasm ? (process.env.WASM_OPT || 'wasm-opt') : join(bin, 'llvm-objcopy')];
  const identity = toolIdentity(tools);
  return writePack(root, facts, {
    profile, identity, sysroot, includes, defines, startup: [], runtime, providers: [], headers: Buffer.concat(headers),
    linkInputs: wasm ? ['-lc-printscan-long-double', '-lsetjmp', '-lwasi-emulated-process-clocks'] : ['-lm', '-ldl', '-pthread'],
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [, , dir, label, profile = 'validation'] = process.argv;
  assert(dir && label, 'usage: node scripts/target_pack.mjs OUTPUT_DIR linux|browser [validation|production]');
  const root = resolve(dir);
  const scratch = mkdtempSync(join(tmpdir(), 'titan-probe-'));
  try {
    const probe = buildLayoutProbe(scratch);
    console.log(createTargetPack(root, label, profile, probe).path);
  } finally { rmSync(scratch, { recursive: true }); }
}
