#!/usr/bin/env node
// Live ABI 3 native CLI & Lua runtime regressions for Batch 7B (139 rows across 10 specs):
//   - spec/coder/multi_module_libraries_spec.lua (35)
//   - spec/coder/multi_module_grouping_spec.lua (4)
//   - spec/coder/multi_module_path_runtime_spec.lua (19)
//   - spec/coder/multi_module_path_stdlib_spec.lua (2)
//   - spec/coder/linked_provider_composition_spec.lua (22)
//   - spec/coder/provider_link_pipeline_spec.lua (7)
//   - spec/coder/static_compiled_modules_spec.lua (20)
//   - spec/coder/static_dynamic_facade_spec.lua (1)
//   - spec/coder/static_protocol_mismatch_spec.lua (3)
//   - spec/coder/so_import_spec.lua (26)
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync,
  readdirSync, readFileSync, realpathSync, renameSync, rmSync,
  statSync, symlinkSync, utimesSync, writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { runCases } from './compiler_cases.mjs';

const [outRoot, cli, abi3Sdk, llvmWorker, queryWorker] = process.argv.slice(2);
assert(queryWorker, 'usage: check_batch7b_cli.mjs OUT DRIVER ABI3_SDK LLVM_WORKER QUERY_WORKER');

mkdirSync(resolve(outRoot), { recursive: true });
const root = mkdtempSync(join(resolve(outRoot), 'b7b-'));
const tool = resolve(cli);
const sdk = resolve(abi3Sdk);
const sdkPack = join(sdk, 'lib/titan/0.7');
const luaBin = join(sdk, 'bin/lua');
const luaCpath = join(sdk, 'lib/lua/5.5/?.so');
const bindir = execFileSync('llvm-config', ['--bindir'], { encoding: 'utf8' }).trim();
const clang = join(bindir, 'clang');
const ar = join(bindir, 'llvm-ar');
const nm = join(bindir, 'llvm-nm');
const resources = execFileSync(clang, ['-print-resource-dir'], { encoding: 'utf8' }).trim();
const lld = existsSync(join(bindir, 'ld.lld'))
  ? join(bindir, 'ld.lld')
  : execFileSync('sh', ['-c', 'command -v ld.lld'], { encoding: 'utf8' }).trim();

function stripAmbient(env, extra) {
  for (const k of [
    'LIBRARY_PATH', 'COMPILER_PATH', 'LD_RUN_PATH', 'GCC_EXEC_PREFIX',
    'DYLD_LIBRARY_PATH', 'DYLD_FRAMEWORK_PATH', 'DYLD_FALLBACK_LIBRARY_PATH',
    'CPATH', 'C_INCLUDE_PATH', 'CPLUS_INCLUDE_PATH', 'OBJC_INCLUDE_PATH',
    'TITAN_EXTRA_CFLAGS', 'TITAN_EXTRA_LDFLAGS', 'TITAN_EXTRA_CPPFLAGS',
    'TITAN_JOBS', 'TITAN_TARGET', 'TITAN_BROWSER_SDK', 'LUA_INIT', 'LUA_INIT_5_5',
    'TITAN_PATH', 'TITAN_PATH_0_6', 'TITAN_PATH_0_7',
  ]) {
    if (!(k in extra)) delete env[k];
  }
  return env;
}

function cliEnv(extra = {}) {
  const env = {
    ...process.env,
    TITAN_CLANG: clang,
    TITAN_CLANG_RESOURCES: resources,
    TITAN_AR: ar,
    TITAN_LLD: lld,
    TITAN_LLVM_WORKER: resolve(llvmWorker),
    TITAN_CLANG_WORKER: resolve(queryWorker),
    TITAN_PATH_0_7: sdkPack,
    ...extra,
  };
  return stripAmbient(env, { TITAN_PATH_0_7: true, ...extra });
}

function runtimeEnv(extra = {}) {
  const env = {
    ...process.env,
    TITAN_PATH_0_7: sdkPack,
    LUA_CPATH_5_5: luaCpath,
    LUA_CPATH: '',
    LUA_PATH_5_5: '',
    LUA_PATH: '',
    ...extra,
  };
  return stripAmbient(env, { TITAN_PATH_0_7: true, ...extra });
}

const packArgs = ['--target-pack', sdkPack, '--binary-root', sdkPack];

function write(rel, content) {
  const file = join(root, rel);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
  return file;
}

function runCli(args, expected = 0, extraEnv = {}, cwd = root) {
  const res = spawnSync(tool, [...packArgs, ...args], {
    cwd,
    env: cliEnv(extraEnv),
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  });
  if (expected !== null) {
    assert.equal(res.status, expected,
      `expected ${expected}, got ${res.status} for ${args.join(' ')}\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`);
  }
  return res;
}

function runExe(exe, args = [], expected = 0, extraEnv = {}, cwd = root) {
  const res = spawnSync(exe, args, {
    cwd,
    env: runtimeEnv(extraEnv),
    encoding: 'utf8',
  });
  if (expected !== null) {
    assert.equal(res.status, expected,
      `exe ${exe} expected ${expected}, got ${res.status}\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`);
  }
  return res;
}

function runLua(code, titanPath, extraEnv = {}, cwd = root, luaExe = luaBin) {
  const env = runtimeEnv({
    TITAN_PATH_0_7: titanPath === undefined ? sdkPack : titanPath,
    ...extraEnv,
  });
  if (titanPath === null) delete env.TITAN_PATH_0_7;
  const res = spawnSync(luaExe, ['-e', `local titan = require "titan"\n${code}`], {
    cwd,
    env,
    encoding: 'utf8',
  });
  return res;
}

function assertLua(code, titanPath, extraEnv = {}, cwd = root, luaExe = luaBin) {
  const res = runLua(code, titanPath, extraEnv, cwd, luaExe);
  assert.equal(res.status, 0, `lua failed (rc ${res.status}):\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`);
  return res;
}

function backdate(file, msAgo = 60_000) {
  const t = new Date(Date.now() - msAgo);
  utimesSync(file, t, t);
  return statSync(file).mtimeMs;
}

function compileC(relSrc, relOut, extraArgs = []) {
  const src = join(root, relSrc);
  const out = join(root, relOut);
  mkdirSync(dirname(out), { recursive: true });
  execFileSync(clang, ['-fPIC', '-c', src, '-o', out, ...extraArgs], { stdio: 'pipe' });
  return out;
}

function compileSharedC(relSrc, relOut, extraArgs = []) {
  const src = join(root, relSrc);
  const out = join(root, relOut);
  mkdirSync(dirname(out), { recursive: true });
  execFileSync(clang, ['-fPIC', '-shared', src, '-o', out, ...extraArgs], { stdio: 'pipe' });
  return out;
}

function makeArchive(relArc, objs) {
  const arc = join(root, relArc);
  mkdirSync(dirname(arc), { recursive: true });
  rmSync(arc, { force: true });
  execFileSync(ar, ['rcsD', arc, ...objs], { stdio: 'pipe' });
  return arc;
}

function buildStaticCLib(dir, name, sources) {
  mkdirSync(dir, { recursive: true });
  const objs = [];
  for (let i = 0; i < sources.length; i++) {
    const c = join(dir, `${name}_${i}.c`);
    const o = join(dir, `${name}_${i}.o`);
    writeFileSync(c, sources[i]);
    execFileSync(clang, ['-fPIC', '-c', c, '-o', o], { stdio: 'pipe' });
    objs.push(o);
  }
  const lib = join(dir, `lib${name}.a`);
  rmSync(lib, { force: true });
  execFileSync(ar, ['rcsD', lib, ...objs], { stdio: 'pipe' });
  return lib;
}

function collectExt(dir, ext) {
  const found = [];
  if (!existsSync(dir)) return found;
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) found.push(...collectExt(p, ext));
    else if (e.name.endsWith(ext)) found.push(p);
  }
  return found;
}

await runCases(join(resolve(outRoot), 'batch7b-cli.log'), [
  // =========================================================================
  // 1. Multi-module grouping, libraries, preflight, pipeline, and static-dynamic facade
  // =========================================================================
  ['cli.batch7b.test_multi_module_libraries_grouping_and_preflight', () => {
    // --- multi_module_grouping_spec L222, L269, L303, L344 ---
    write('grp/single/item.titan', 'function answer(): integer return 17 end\n');
    const g1Out = join(root, 'out-g1');
    runCli(['-t', 'grp', '-o', g1Out, 'single.item', 'single.item'], 0);
    assert(existsSync(join(g1Out, 'single/item.so')) && existsSync(join(g1Out, 'single/item.a')));
    assert(!existsSync(join(g1Out, 'single.so')));
    assert.deepEqual(collectExt(g1Out, '.lua'), []);
    assertLua('local item = require "single.item"; assert(item.answer() == 17); assert(require("single.item") == item)', g1Out);

    // L269: root + descendant -> group.so/group.a, no group/child.so
    write('grp/group.titan', 'function base_value(): integer return 40 end\n');
    write('grp/group/child.titan', 'local parent = import "group"\nfunction child_value(): integer return parent.base_value() + 2 end\n');
    const g2Out = join(root, 'out-g2');
    runCli(['-t', 'grp', '-o', g2Out, 'group', 'group.child'], 0);
    assert(existsSync(join(g2Out, 'group.so')) && existsSync(join(g2Out, 'group.a')));
    assert(!existsSync(join(g2Out, 'group/child.so')));
    assert.deepEqual(collectExt(g2Out, '.lua'), []);
    assertLua('assert(require("group.child").child_value() == 42 and require("group").base_value() == 40)', g2Out);

    // L303: folder module -> no .lua loader, no contributor .o/.so
    write('grp/folder/unit/unit.titan', 'function answer(): integer return contributor_answer() end\n');
    write('grp/folder/unit/part.titan', 'local function contributor_answer(): integer return 42 end\n');
    const g3Out = join(root, 'out-g3');
    runCli(['-t', 'grp', '-o', g3Out, 'folder.unit'], 0);
    assert(existsSync(join(g3Out, 'folder/unit.so')) && existsSync(join(g3Out, 'folder/unit/unit.o')));
    assert(!existsSync(join(g3Out, 'folder/unit/part.o')) && !existsSync(join(g3Out, 'folder/unit/part.so')));
    assert.deepEqual(collectExt(g3Out, '.lua'), []);
    assertLua('assert(require("folder.unit").answer() == 42)', g3Out);

    // L344: standalone preloads initialized source imports
    write('grp/library/leaf.titan', 'local initialized = 0\nfunction answer(): integer return 15 end\nfunction initializations(): integer return initialized end\ndo initialized = initialized + 1 end\n');
    write('grp/library.titan', 'local leaf = import "library.leaf"\nlocal initialized = 0\nfunction answer(): integer return leaf.answer() + 12 end\nfunction initializations(): integer return initialized end\nfunction leaf_initializations(): integer return leaf.initializations() end\ndo initialized = initialized + 1 end\n');
    write('grp/application.titan', [
      'local library = import "library"',
      'local tlua = import "lua"',
      'function main(_: {string}): integer',
      '  if library.initializations() ~= 1 or library.leaf_initializations() ~= 1 then return 1 end',
      '  local ok = tlua.load("return require(\\"library\\").answer() == 27 and require(\\"library.leaf\\").answer() == 15")()',
      '  if not (ok as boolean) then return 2 end',
      '  return 0',
      'end',
      '',
    ].join('\n'));
    const g4Out = join(root, 'out-g4');
    runCli(['-t', 'grp', '-o', g4Out, 'application'], 0);
    runExe(join(g4Out, 'application'), [], 0);

    // --- multi_module_libraries_spec L501, L578, L601, L961, L975, L1016, L1055, L1123, L1179 ---
    write('mm/pkg/left.titan', 'local count = 0\nfunction bump(): integer count = count + 1 return count end\nfunction shared_push(a: {integer}, v: integer): integer a[#a + 1] = v return #a end\nfunction boom_left(): integer raise "left_trace_boom" end\n');
    write('mm/pkg/right.titan', 'local left = import "pkg.left"\nlocal count = 10\nfunction bump(): integer count = count + 1 return count end\nfunction relay_array(): integer local a: {integer} = {1}; left.shared_push(a, 2); return a[1] + a[2] + #a end\nfunction trigger_trace(): integer return left.boom_left() + 1 end\n');
    write('mm/pkg/fold/fold.titan', 'local state = 0\nfunction bump(): integer state = state + 1 return state end\nfunction both(): integer return bump() + part_bump() end\n');
    write('mm/pkg/fold/part.titan', 'local function part_bump(): integer return bump() end\n');

    const mm1 = join(root, 'out-mm1');
    const mm2 = join(root, 'out-mm2');
    runCli(['--incremental', '-t', 'mm', '-o', mm1, 'pkg.left', 'pkg.right', 'pkg.fold'], 0);
    runCli(['-t', 'mm', '-o', mm2, 'pkg.left', 'pkg.right', 'pkg.fold'], 0);
    assert(existsSync(join(mm1, 'pkg.so')) && existsSync(join(mm1, 'pkg.a')));
    assert.deepEqual(collectExt(mm1, '.lua'), []);
    // L578: deterministic archive bytes across separate builds
    assert.deepEqual(readFileSync(join(mm1, 'pkg.a')), readFileSync(join(mm2, 'pkg.a')), 'L578 deterministic archive bytes');
    // L601: warm rerun preserves provider mtimes
    const soM = backdate(join(mm1, 'pkg.so'));
    const aM = backdate(join(mm1, 'pkg.a'));
    runCli(['--incremental', '-t', 'mm', '-o', mm1, 'pkg.left', 'pkg.right', 'pkg.fold'], 0);
    assert.equal(statSync(join(mm1, 'pkg.so')).mtimeMs, soM, 'L601 warm pkg.so mtime');
    assert.equal(statSync(join(mm1, 'pkg.a')).mtimeMs, aM, 'L601 warm pkg.a mtime');

    // L961, L975, L1123, L1179: independent state, folder contributor alias, shared Array, cross-object trace
    assertLua([
      'local l = require "pkg.left"',
      'local r = require "pkg.right"',
      'local f = require "pkg.fold"',
      'assert(l.bump() == 1 and r.bump() == 11 and l.bump() == 2 and r.bump() == 12)',
      'assert(f.both() == 3 and f.bump() == 3)',
      'assert(r.relay_array() == 5)',
      'local ok, err = pcall(r.trigger_trace)',
      'assert(not ok and tostring(err):find("left_trace_boom", 1, true), tostring(err))',
    ].join('\n'), `${mm1};${sdkPack}`);

    // L1016 + L1055: binary-only external consumer + signature mismatch abort
    write('mm-ext/ext_use.titan', 'local l = import "pkg.left"\nfunction call_it(): integer return l.bump() end\n');
    const extOut = join(root, 'out-mm-ext');
    runCli(['--binary-root', mm1, '-t', 'mm-ext', '-o', extOut, 'ext_use'], 0);
    assertLua('assert(require("ext_use").call_it() == 1)', `${extOut};${mm1};${sdkPack}`);
    write('mm-bad/pkg/left.titan', 'function bump(x: string): string return x end\n');
    write('mm-bad/pkg/right.titan', 'function ok(): integer return 1 end\n');
    const mmBad = join(root, 'out-mm-bad');
    runCli(['-t', 'mm-bad', '-o', mmBad, 'pkg.left', 'pkg.right'], 0);
    assertLua('local ok, err = pcall(require, "ext_use"); assert(not ok and tostring(err):find("Titan module \'pkg.left\' has incompatible member \'bump\'", 1, true), tostring(err))', `${extOut};${mmBad};${sdkPack}`);

    // L1324 + L1467 + L1569 + L1674: 4-module Interface topology (dynamic + static + archive fallback + hidden DSO)
    write('iface/itop/iface.titan', 'interface Counter\n  function step(delta: integer): integer\nend\n');
    write('iface/itop/impl.titan', 'local i = import "itop.iface"\nrecord Box\n  n: integer\nend\nfunction Box:step(delta: integer): integer self.n = self.n + delta return self.n end\nfunction make(n: integer): i.Counter return Box.new(n) end\n');
    write('iface/itop/mid.titan', 'local i = import "itop.iface"\nfunction advance(c: i.Counter): integer return c:step(5) end\n');
    write('iface/itop/use.titan', 'local impl = import "itop.impl"\nlocal mid = import "itop.mid"\nfunction run(): integer return mid.advance(impl.make(37)) end\n');
    const ifOut = join(root, 'out-iface');
    runCli(['-t', 'iface', '-o', ifOut, 'itop.iface', 'itop.impl', 'itop.mid', 'itop.use'], 0);
    assertLua('assert(require("itop.use").run() == 42)', `${ifOut};${sdkPack}`);

    // Static 4-module bridge + separate provider memberships + hidden DSO
    write('iface-app/main.titan', 'local u = import "itop.use"\nfunction main(_: {string}): integer return u.run() end\n');
    const ifStatic = join(root, 'out-iface-static');
    runCli(['--static', '--binary-root', ifOut, '-t', 'iface-app', '-o', ifStatic, 'main'], 0);
    runExe(join(ifStatic, 'main'), [], 42, { TITAN_PATH_0_7: '' });
    // Default archive fallback when DSO is hidden
    const ifArcOnly = join(root, 'out-iface-arconly');
    mkdirSync(ifArcOnly, { recursive: true });
    copyFileSync(join(ifOut, 'itop.a'), join(ifArcOnly, 'itop.a'));
    const ifFall = join(root, 'out-iface-fall');
    runCli(['--binary-root', ifArcOnly, '-t', 'iface-app', '-o', ifFall, 'main'], 0);
    runExe(join(ifFall, 'main'), [], 42, { TITAN_PATH_0_7: '' });

    // L2030 + L2097: unused archive members unextracted & -X payload into providers + metadata refusal
    write('xpay/live.c', 'int x_live_val(void) { return 39; }\n');
    write('xpay/dead.c', 'extern int missing_never_called_sym(void);\nint x_dead_fn(void) { return missing_never_called_sym(); }\n');
    write('xpay/x.h', 'int x_live_val(void);\n');
    const liveO = compileC('xpay/live.c', 'xpay/live.o');
    const deadO = compileC('xpay/dead.c', 'xpay/dead.o');
    const payArc = makeArchive('xpay/libpay.a', [liveO, deadO]);
    write('xpay/mod.titan', 'foreign import "x.h"\nfunction val(): integer return (ffi.x_live_val() as integer) + 3 end\n');
    write('xpay/app.titan', 'local m = import "mod"\nfunction main(_: {string}): integer return m.val() end\n');
    const xOut = join(root, 'out-xpay');
    runCli(['-I', join(root, 'xpay'), '-t', 'xpay', '-o', xOut, 'mod', '-X', liveO], 0);
    assertLua('assert(require("mod").val() == 42)', `${xOut};${sdkPack}`);
    const xApp = join(root, 'out-xpay-app');
    runCli(['--static', '-I', join(root, 'xpay'), '-t', 'xpay', '-o', xApp, 'app', '-X', payArc], 0);
    runExe(join(xApp, 'app'), [], 42, { TITAN_PATH_0_7: '' });
    // -X rejects Titan metadata-bearing .o (private .titan.source) and .a (public .titan.meta)
    const metaRejO = runCli(['-t', 'grp', '-o', join(root, 'out-xmeta-o'), 'single.item', '-X', join(g1Out, 'single/item.o')], 1);
    assert.match(metaRejO.stderr, /private metadata in a published provider/);
    const metaRejA = runCli(['--static', '-I', join(root, 'xpay'), '-t', 'xpay', '-o', join(root, 'out-xmeta-a'), 'app', '-X', join(g1Out, 'single/item.a')], 1);
    assert.match(metaRejA.stderr, /Titan metadata in support-only carrier/);

    // L2193, L2214, L2246, L2658 x2: preflight rejections BEFORE producing any .o artifacts!
    write('pre/alpha.titan', 'function probe(): integer return 1 end\n');
    write('pre/beta.titan', 'function probe(): integer return 2 end\n');
    const pUnrel = join(root, 'out-pre-unrel');
    const rUnrel = runCli(['-t', 'pre', '-o', pUnrel, 'alpha', 'beta'], 1);
    assert.match(rUnrel.stderr, /common module prefix/);
    assert(!existsSync(join(pUnrel, 'alpha.o')) && !existsSync(join(pUnrel, 'beta.o')));

    // L2214: replacing a selected dynamic input provider foo.so before codegen
    write('pre2/foo/dep.titan', 'function get(): integer return 1 end\n');
    write('pre2/foo/seed.titan', 'function get(): integer return 2 end\n');
    const pDyn = join(root, 'out-pre-dyn');
    runCli(['-t', 'pre2', '-o', pDyn, 'foo.dep', 'foo.seed'], 0);
    const oldFooBytes = readFileSync(join(pDyn, 'foo.so'));
    write('pre2/foo/left.titan', 'local d = import "foo.dep"\nfunction get(): integer return d.get() end\n');
    write('pre2/foo/right.titan', 'local d = import "foo.dep"\nfunction get(): integer return d.get() + 1 end\n');
    const rRep = runCli(['--binary-root', pDyn, '-t', 'pre2', '-o', pDyn, 'foo.left', 'foo.right'], 1);
    assert.match(rRep.stderr, /overlaps a provider/);
    assert.deepEqual(readFileSync(join(pDyn, 'foo.so')), oldFooBytes);
    assert(!existsSync(join(pDyn, 'foo/left.o')) && !existsSync(join(pDyn, 'foo/right.o')));

    // L2246: mangled symbol collision before codegen
    write('pre3/clash/a-b.titan', 'function p(): integer return 1 end\n');
    write('pre3/clash/a/b.titan', 'function p(): integer return 2 end\n');
    const pClash = join(root, 'out-pre-clash');
    const rClash = runCli(['-t', 'pre3', '-o', pClash, 'clash.a-b', 'clash.a.b'], 1);
    assert.match(rClash.stderr, /same native symbol/);
    assert(!existsSync(join(pClash, 'clash/a-b.o')) && !existsSync(join(pClash, 'clash/a/b.o')));

    // L2658 x2: cross-family protocol symbol collisions (abi & abi_value) before codegen
    write('pre4/luaopen/bundle/foo.titan', 'function probe(): integer return 2 end\n');
    write('pre4/bundle/left.titan', 'local other = import "luaopen.bundle.foo"\nfunction probe(): integer return other.probe() end\n');
    write('pre4/bundle/foo_abi.titan', 'function probe(): integer return 1 end\n');
    write('pre4/bundle/foo_abi_value.titan', 'function probe(): integer return 1 end\n');
    for (const suf of ['abi', 'abi_value']) {
      const pX = join(root, `out-pre-${suf}`);
      const rX = runCli(['-t', 'pre4', '-o', pX, 'bundle.left', `bundle.foo_${suf}`], 1);
      assert.match(rX.stderr, new RegExp(`luaopen_bundle_foo_${suf}`));
      assert(!existsSync(join(pX, 'bundle/left.o')) && !existsSync(join(pX, 'luaopen/bundle/foo.o')));
    }

    // L2263 + L2312: source foreign functions & inherited macro environment
    write('fsrc/types.h', 'typedef int ffi_int;\n');
    write('fsrc/headers/provider.titan', 'foreign import "types.h"\nforeign function increment(input: ffi_int): ffi_int return input + 1 end\n');
    write('fsrc/headers/consumer.titan', 'foreign import "types.h"\nlocal provider = import "headers.provider.titan"\nforeign function twice(input: ffi_int): ffi_int return provider.increment(provider.increment(input)) end\nfunction run(): integer return twice(4 as foreign ffi_int) as integer end\n');
    const fsOut = join(root, 'out-fsrc');
    runCli(['-I', join(root, 'fsrc'), '-t', 'fsrc', '-o', fsOut, 'headers.consumer'], 0);
    assertLua('assert(require("headers.consumer").run() == 6)', `${fsOut};${sdkPack}`);

    write('msrc/provider.h', '#define TITAN_SOURCE_COLLISION 2\ntypedef int ffi_int;\n');
    write('msrc/consumer.h', '#define TITAN_SOURCE_COLLISION 1\n');
    write('msrc/macro/provider.titan', 'foreign import "provider.h"\nforeign function identity(input: ffi_int): ffi_int return input end\n');
    write('msrc/macro/consumer.titan', 'foreign import "consumer.h"\nlocal provider = import "macro.provider.titan"\nfunction collision(): integer return ffi.TITAN_SOURCE_COLLISION as integer end\n');
    const msOut = join(root, 'out-msrc');
    runCli(['-I', join(root, 'msrc'), '-t', 'msrc', '-o', msOut, 'macro.consumer'], 0);
    assertLua('assert(require("macro.consumer").collision() == 1)', `${msOut};${sdkPack}`);

    // L2388, L2411, L2430, L2473, L2544: injective symbols across module/member/nominal/Interface boundaries
    write('inj/b/root.titan', 'local function child_leaf(): integer return 1 end\nfunction child_pub(): integer return 11 end\nrecord child_Thing n: integer end\nfunction child_Thing:run(): integer return self.n + 1 end\ninterface child_Stream function read(): integer end\nfunction expose(): integer local t = child_Thing.new(10); return child_leaf() + child_pub() + t:run() end\n');
    write('inj/b/root/child.titan', 'local function leaf(): integer return 2 end\nfunction pub(): integer return 22 end\nrecord Thing n: integer end\nfunction Thing:run(): integer return self.n + 2 end\ninterface Stream function read(): integer end\nfunction expose(): integer local t = Thing.new(20); return leaf() + pub() + t:run() end\n');
    const injOut = join(root, 'out-inj');
    runCli(['-t', 'inj', '-o', injOut, 'b.root', 'b.root.child'], 0);
    assertLua('assert(require("b.root").expose() == 23 and require("b.root.child").expose() == 46)', `${injOut};${sdkPack}`);

    // L2430: contextual producer-dynamic owner symbol preflight
    write('ctx/a.titan', 'record R n: integer end\nfunction b_c(): integer return 1 end\n');
    const ctxOut = join(root, 'out-ctx');
    runCli(['-t', 'ctx', '-o', ctxOut, 'a'], 0);
    write('ctx/facade/api.titan', 'local owner = import "a"\ntype R = owner.R\n');
    runCli(['--binary-root', ctxOut, '-t', 'ctx', '-o', ctxOut, 'facade.api'], 0);
    write('ctx/a_b.titan', 'function c(): integer return 2 end\n');
    write('ctx/app.titan', 'local facade = import "facade.api"\nlocal peer = import "a_b"\nfunction main(_: {string}): integer return peer.c() == 2 and 0 or 1 end\n');
    runCli(['--static', '--binary-root', ctxOut, '-t', 'ctx', '-o', ctxOut, 'app', 'a_b'], 0);
    runExe(join(ctxOut, 'app'), [], 0, { TITAN_PATH_0_7: '' });

    // L2685 + L2699: leaves authored .lua beside provider; publishes titan.so without luaopen_titan
    const ownedOut = join(root, 'out-owned');
    write('owned/item.titan', 'function probe(): integer return 1 end\n');
    mkdirSync(join(ownedOut, 'owned'), { recursive: true });
    writeFileSync(join(ownedOut, 'owned/item.lua'), "return 'user file'\n");
    runCli(['-t', 'owned', '-o', ownedOut, 'item'], 0);
    assert.equal(readFileSync(join(ownedOut, 'owned/item.lua'), 'utf8'), "return 'user file'\n");

    write('tp/titan/one.titan', 'local init = 0\nfunction probe(): integer return init end\ndo init = init + 1 end\n');
    write('tp/titan/two.titan', 'function probe(): integer return 2 end\n');
    const tpOut = join(root, 'out-tp');
    runCli(['-t', 'tp', '-o', tpOut, 'titan.one', 'titan.two'], 0);
    assertLua(`assert(package.loadlib(${JSON.stringify(join(tpOut, 'titan.so'))}, "luaopen_titan") == nil)\nassert(require("titan.one").probe() == 1 and require("titan.two").probe() == 2)`, `${tpOut};${sdkPack}`);

    // --- provider_link_pipeline_spec L369 & L460 ---
    write('pipe/pkg/left.titan', 'function answer(): integer return 10 end\n');
    write('pipe/pkg/b-c.titan', 'function answer(): integer return 42 end\n');
    const pipeOut = join(root, 'out-pipe');
    runCli(['--incremental', '-t', 'pipe', '-o', pipeOut, 'pkg.left', 'pkg.b-c'], 0);
    assertLua([
      `local file = ${JSON.stringify(join(pipeOut, 'pkg.so'))}`,
      'local open = assert(package.loadlib(file, "luaopen_pkg_b_c"))',
      'local opened, err = pcall(open, "pkg.b_c", file)',
      'assert(not opened and tostring(err):find("module name mismatch", 1, true), tostring(err))',
      'assert(debug.getregistry()["Titan module pkg.b-c"] == nil)',
      'package.preload["pkg.b-c_alias"] = open',
      'local aliased = require("pkg.b-c_alias")',
      'assert(aliased.answer() == 42)',
      'assert(open("pkg.b-c", file) == aliased and open() == aliased)',
    ].join('\n'), `${pipeOut};${sdkPack}`);

    // L2699: publishes a physical titan provider (titan.so / titan.a) without luaopen_titan support module
    write('tprov/titan/custom_a.titan', 'function val(): integer return 20 end\n');
    write('tprov/titan/custom_b.titan', 'local a = import "titan.custom_a"\nfunction val(): integer return a.val() + 22 end\n');
    const titanProvOut = join(root, 'out-tprov');
    runCli(['-t', 'tprov', '-o', titanProvOut, 'titan.custom_a', 'titan.custom_b'], 0);
    assert(existsSync(join(titanProvOut, 'titan.so')) && existsSync(join(titanProvOut, 'titan.a')));
    const tpSyms = execFileSync(nm, ['-D', '--defined-only', join(titanProvOut, 'titan.so')], { encoding: 'utf8' });
    assert(!/\bluaopen_titan\b/.test(tpSyms), 'L2699 must not emit luaopen_titan support entry');
    assertLua('assert(require("titan.custom_b").val() == 42)', `${titanProvOut};${sdkPack}`);

    // L460: failed ar/link preserves prior pkg.so/pkg.a and leaves no stage dirs
    const pSoBytes = readFileSync(join(pipeOut, 'pkg.so'));
    const pABytes = readFileSync(join(pipeOut, 'pkg.a'));
    const failAr = join(root, 'fail-ar.sh');
    writeFileSync(failAr, '#!/bin/sh\nexit 86\n');
    chmodSync(failAr, 0o755);
    write('pipe/pkg/left.titan', 'function answer(): integer return 99 end\n');
    runCli(['-t', 'pipe', '-o', pipeOut, 'pkg.left', 'pkg.b-c'], 1, { TITAN_AR: failAr });
    assert.deepEqual(readFileSync(join(pipeOut, 'pkg.so')), pSoBytes);
    assert.deepEqual(readFileSync(join(pipeOut, 'pkg.a')), pABytes);
    assert.deepEqual(readdirSync(pipeOut).filter(n => n.startsWith('.titan-stage-')), []);

    // --- static_dynamic_facade_spec L147 ---
    write('sdf/dynamic/owner.titan', 'record Box n: integer end\nfunction Box.make(n: integer): Box return Box.new(n) end\nfunction Box:add(d: integer): integer return self.n + d end\n');
    const sdfOut = join(root, 'out-sdf');
    runCli(['-t', 'sdf', '-o', sdfOut, 'dynamic.owner'], 0);
    const savedOwnerA = readFileSync(join(sdfOut, 'dynamic/owner.a'));
    rmSync(join(sdfOut, 'dynamic/owner.a'));
    write('sdf/dynamic/facade.titan', 'local owner = import "dynamic.owner"\ntype Box = owner.Box\nfunction make(n: integer): Box return Box.make(n) end\n');
    runCli(['--binary-root', sdfOut, '-t', 'sdf', '-o', sdfOut, 'dynamic.facade'], 0);
    write('sdf-app/app.titan', 'local f = import "dynamic.facade"\nfunction main(_: {string}): integer return f.make(35):add(7) end\n');
    const sdfAppDyn = join(root, 'out-sdf-dyn');
    runCli(['--binary-root', sdfOut, '-t', 'sdf-app', '-o', sdfAppDyn, 'app'], 0);
    runExe(join(sdfAppDyn, 'app'), [], 42, { TITAN_PATH_0_7: `${sdfOut};${sdkPack}` });
    // Strict static requires owner.a; once restored, static app runs with no DSOs!
    runCli(['--static', '--binary-root', sdfOut, '-t', 'sdf-app', '-o', join(root, 'out-sdf-stat-fail'), 'app'], 1);
    writeFileSync(join(sdfOut, 'dynamic/owner.a'), savedOwnerA);
    const sdfAppStat = join(root, 'out-sdf-stat');
    runCli(['--static', '--binary-root', sdfOut, '-t', 'sdf-app', '-o', sdfAppStat, 'app'], 0);
    runExe(join(sdfAppStat, 'app'), [], 42, { TITAN_PATH_0_7: '' });
  }],

  // =========================================================================
  // 2. Runtime searcher, TITAN_PATH_0_7, SDK fallback, & stdlib independent/thread preloads
  //    (multi_module_path_runtime_spec 19/19 + multi_module_path_stdlib_spec 2/2)
  // =========================================================================
  ['cli.batch7b.test_runtime_searcher_titan_path_and_stdlib_preloads', () => {
    const itemSrc = (n) => [
      'local hits = 0',
      `function origin(): integer return ${n} end`,
      'function bump(): integer hits = hits + 1 return hits end',
      'function push_val(a: {integer}): integer a[#a + 1] = origin() return #a end',
      'union Wrap box(v: function(integer): integer) end',
      'function wrap(delta: integer): Wrap return Wrap.box(function(x: integer): integer return x + delta + origin() end) end',
      '',
    ].join('\n');

    write('p1/search/item.titan', itemSrc(1));
    const exact1 = join(root, 'p-exact1');
    runCli(['-t', 'p1', '-o', exact1, 'search.item'], 0);

    write('p2/search/item.titan', itemSrc(2));
    const exact2 = join(root, 'p-exact2');
    runCli(['-t', 'p2', '-o', exact2, 'search.item'], 0);

    write('p3/search/item.titan', itemSrc(3));
    write('p3/search/peer.titan', 'function marker(): integer return 33 end\n');
    const bundle = join(root, 'p-bundle');
    runCli(['-t', 'p3', '-o', bundle, 'search.item', 'search.peer'], 0);

    write('p4/search/other.titan', 'function marker(): integer return 44 end\n');
    write('p4/search/other2.titan', 'function marker(): integer return 45 end\n');
    const other = join(root, 'p-other');
    runCli(['-t', 'p4', '-o', other, 'search.other', 'search.other2'], 0);

    // L135, L160, L207, L272, L365: compile-time & runtime provider selection, dense arrays, native/strict, union closures
    write('pcons/search_consumer.titan', [
      'local item = import "search.item"',
      'function origin(): integer return item.origin() end',
      'function bump_item(): integer return item.bump() end',
      'function arr_check(): integer local a: {integer} = {10}; item.push_val(a); return a[1] + a[2] end',
      'function union_check(): integer',
      '  local w = item.wrap(5)',
      '  case w when box(fn) then return fn(10) end',
      'end',
      '',
    ].join('\n'));
    const cons1 = join(root, 'p-cons1');
    runCli(['--binary-root', exact1, '--binary-root', exact2, '-t', 'pcons', '-o', cons1, 'search_consumer'], 0);
    assertLua('local c = require "search_consumer"; assert(c.origin() == 1 and c.arr_check() == 11 and c.union_check() == 16)', `${cons1};${exact1};${exact2};${sdkPack}`);
    const consBundle = join(root, 'p-cons-b');
    runCli(['--binary-root', bundle, '--binary-root', exact2, '-t', 'pcons', '-o', consBundle, 'search_consumer'], 0);
    assertLua('local c = require "search_consumer"; assert(c.origin() == 3 and c.arr_check() == 13 and c.union_check() == 18)', `${consBundle};${bundle};${sdkPack}`);
    const consShadow = join(root, 'p-cons-shadow');
    runCli(['--binary-root', other, '--binary-root', bundle, '--binary-root', exact1, '-t', 'pcons', '-o', consShadow, 'search_consumer'], 0);
    assertLua('local c = require "search_consumer"; assert(c.origin() == 1)', `${consShadow};${other};${bundle};${exact1};${sdkPack}`);

    // L615: root-major, shallow-to-exact, occupancy, empty entries
    const both = join(root, 'p-both');
    mkdirSync(join(both, 'search'), { recursive: true });
    copyFileSync(join(bundle, 'search.so'), join(both, 'search.so'));
    copyFileSync(join(exact2, 'search/item.so'), join(both, 'search/item.so'));
    assertLua('assert(require("search.item").origin() == 2)', `${exact2};${exact1}`);
    assertLua('assert(require("search.item").origin() == 1)', `${exact1};${exact2}`);
    assertLua('assert(require("search.item").origin() == 1)', `${exact1};${bundle}`);
    assertLua('assert(require("search.item").origin() == 3)', `${bundle};${exact1}`);
    assertLua('assert(require("search.item").origin() == 3)', both);
    assertLua('assert(require("search.item").origin() == 1)', `${other};${bundle};${exact1}`);
    assertLua('assert(require("search.item").origin() == 1)', `;${exact1};`);

    // L652: clean miss, broken provider, dangling symlink, markerless, partial claim, ABI mismatch
    assertLua('local ok, m = pcall(require, "search.missing"); assert(not ok and m:find("not found", 1, true) and m:find("search/missing.so", 1, true))', exact1);
    const junk = join(root, 'p-junk');
    mkdirSync(join(junk, 'search'), { recursive: true });
    writeFileSync(join(junk, 'search/item.so'), 'not a native image\n');
    assertLua('local ok, m = pcall(require, "search.item"); assert(not ok and m:find("cannot load Titan provider", 1, true) and not m:find("not found", 1, true), m)', `${junk};${exact1}`);
    const dang = join(root, 'p-dang');
    mkdirSync(join(dang, 'search'), { recursive: true });
    symlinkSync(join(root, 'absent-target.so'), join(dang, 'search/item.so'));
    assertLua('local ok, m = pcall(require, "search.item"); assert(not ok and m:find("cannot load Titan provider", 1, true), m)', `${dang};${exact1}`);
    const markerless = join(root, 'p-markerless');
    mkdirSync(join(markerless, 'search'), { recursive: true });
    copyFileSync(join(other, 'search.so'), join(markerless, 'search/item.so'));
    assertLua('local ok, m = pcall(require, "search.item"); assert(not ok and m:find("does not define module \'search.item\'", 1, true), m)', `${markerless};${exact1}`);
    write('fab/fab.c', 'typedef struct lua_State lua_State;\nextern const char *lua_pushstring(lua_State *L, const char *s);\nint search_item_abi(lua_State *L) { lua_pushstring(L, "0"); return 1; }\n#ifdef WITH_TYPES\nint search_item_types(lua_State *L) { lua_pushstring(L, ""); return 1; }\n#endif\n');
    const partDir = join(root, 'p-partial');
    compileSharedC('fab/fab.c', 'p-partial/search/item.so');
    assertLua('local ok, m = pcall(require, "search.item"); assert(not ok and m:find("missing metadata symbol \'search_item_types\'", 1, true), m)', `${partDir};${exact1}`);
    const incompDir = join(root, 'p-incomp');
    compileSharedC('fab/fab.c', 'p-incomp/search/item.so', ['-DWITH_TYPES']);
    assertLua('local ok, m = pcall(require, "search.item"); assert(not ok and m:find("ABI mismatch: expected 3 but found 0", 1, true), m)', `${incompDir};${exact1}`);

    // L730: require-first & import-first canonical reuse even after file moved
    assertLua('local i = require "search.item"; assert(i.bump() == 1); local c = require "search_consumer"; assert(c.bump_item() == 2 and i.bump() == 3)', `${cons1};${exact1};${sdkPack}`);
    const moved = join(root, 'p-moved');
    mkdirSync(join(moved, 'search'), { recursive: true });
    copyFileSync(join(exact1, 'search/item.so'), join(moved, 'search/item.so'));
    assertLua(`local c = require "search_consumer"; assert(c.bump_item() == 1); assert(os.rename(${JSON.stringify(join(moved, 'search/item.so'))}, ${JSON.stringify(join(moved, 'search/item.so.gone'))})); local i = require "search.item"; assert(i.bump() == 2); local l, d = package.searchers[#package.searchers]("search.item"); assert(d == nil and rawequal(l("search.item"), i))`, `${cons1};${moved};${sdkPack}`);

    // L767: rejects claim whose mangled name belongs to another logical module
    write('pguard/guard/b-c.titan', 'function val(): integer return 7 end\n');
    write('pguard/guard/peer.titan', 'function ok(): integer return 1 end\n');
    const guardOut = join(root, 'p-guard');
    runCli(['-t', 'pguard', '-o', guardOut, 'guard.b-c', 'guard.peer'], 0);
    assertLua('local ok, m = pcall(require, "guard.b_c"); assert(not ok and m:find("module name mismatch", 1, true), m); assert(debug.getregistry()["Titan module guard.b-c"] == nil); assert(require("guard.b-c").val() == 7)', guardOut);

    // L782, L861, L874, L890, L919, L965, L1021, L1090, L1175, L1240:
    // ;; and ! expansion, empty path stays empty, no CWD search, TITAN_ROOT fallback without probing titanc,
    // verbatim registry path, TITAN_ROOT .. realpath/lexical, lazy single titanc probe, compiled TITANC,
    // PATH-only titanc lookup, LUA_INIT stripped from probe, cleared env survival!
    const fakeSdk = join(root, 'p-fake-sdk');
    mkdirSync(join(fakeSdk, 'lib/titan/0.7/search'), { recursive: true });
    copyFileSync(join(exact2, 'search/item.so'), join(fakeSdk, 'lib/titan/0.7/search/item.so'));
    const emptySdk = join(root, 'p-empty-sdk');
    mkdirSync(emptySdk, { recursive: true });

    const makeShim = (dir, logFile, outRootDir) => {
      mkdirSync(dir, { recursive: true });
      const p = join(dir, 'titanc');
      writeFileSync(p, `#!/bin/sh\necho "probe:$*" >> '${logFile}'\nif [ -n "$LUA_INIT" ] || [ -n "$LUA_INIT_5_5" ]; then echo "LEAKED_LUA_INIT" >&2; exit 9; fi\necho '${outRootDir}'\n`);
      chmodSync(p, 0o755);
      return p;
    };

    // L861: does not search current directory at runtime
    const cwdDir = join(root, 'p-cwd');
    mkdirSync(join(cwdDir, 'search'), { recursive: true });
    copyFileSync(join(exact1, 'search/item.so'), join(cwdDir, 'search/item.so'));
    assertLua('local ok, m = pcall(require, "search.item"); assert(not ok and m:find("not found", 1, true) and not m:find("no file \'./", 1, true), m)',
      null, { TITAN_ROOT: emptySdk }, cwdDir);

    // L874: TITAN_ROOT fallback without launching titanc
    const rootLog = join(root, 'probe-root.log');
    const rootShim = makeShim(join(root, 'shim-root'), rootLog, emptySdk);
    assertLua('local item, prov = require "search.item"; assert(item.origin() == 2 and prov:find("lib/titan/0.7", 1, true), prov)',
      null, { TITAN_ROOT: fakeSdk, TITANC: rootShim });
    assert(!existsSync(rootLog), 'L874 must not probe titanc when TITAN_ROOT is set');

    // L782: ;; expansion, ! expansion, empty path stays empty
    const appHostDir = join(root, 'p-host-app');
    mkdirSync(join(appHostDir, 'bin/search'), { recursive: true });
    mkdirSync(join(appHostDir, 'lib/titan/0.7/search'), { recursive: true });
    const hostLua = join(appHostDir, 'bin/lua');
    copyFileSync(luaBin, hostLua);
    chmodSync(hostLua, 0o755);
    copyFileSync(join(exact1, 'search/item.so'), join(appHostDir, 'bin/search/item.so'));
    assertLua('assert(require("search.item").origin() == 1)', null, { TITAN_ROOT: emptySdk }, root, hostLua);
    assertLua('local ok = pcall(require, "search.item"); assert(not ok)', '', { TITAN_ROOT: fakeSdk }, root, hostLua);
    assertLua('assert(require("search.item").origin() == 1)', `${other};;`, { TITAN_ROOT: fakeSdk }, root, hostLua);
    assertLua('assert(require("search.item").origin() == 2)', `${other};;`, { TITAN_ROOT: fakeSdk }, root, luaBin);
    assertLua('assert(require("search.item").origin() == 1)', '!', { TITAN_ROOT: fakeSdk }, root, hostLua);

    // L890: verbatim TITAN_PATH_KEY without expansion or fallback
    const verbLog = join(root, 'probe-verb.log');
    const verbShim = makeShim(join(root, 'shim-verb'), verbLog, fakeSdk);
    assertLua('debug.getregistry()["ec10e486-d8fd-11e7-87f4-e7e9581a929c"] = "!/providers;;"; local ok, m = pcall(require, "search.item"); assert(not ok and m:find("!/providers/search.so", 1, true), m)',
      null, { TITANC: verbShim }, root, hostLua);
    assert(!existsSync(verbLog));

    // L919: TITAN_ROOT with .. resolved through realpath, else lexically
    const ddBase = join(root, 'p-dotdot');
    mkdirSync(join(ddBase, 'real/sub'), { recursive: true });
    mkdirSync(join(ddBase, 'real/sdk/lib/titan/0.7/search'), { recursive: true });
    copyFileSync(join(exact2, 'search/item.so'), join(ddBase, 'real/sdk/lib/titan/0.7/search/item.so'));
    symlinkSync(join(ddBase, 'real/sub'), join(ddBase, 'link'));
    symlinkSync(join(ddBase, 'loop'), join(ddBase, 'loop'));
    assertLua(`assert(titan._compiler_root() == ${JSON.stringify(realpathSync(join(ddBase, 'real/sdk')))})`,
      null, { TITAN_ROOT: `${ddBase}/link/../sdk` });
    assertLua(`assert(titan._compiler_root() == ${JSON.stringify(join(ddBase, 'missing'))})`,
      null, { TITAN_ROOT: `${ddBase}/link/../missing` });
    assertLua(`assert(titan._compiler_root() == ${JSON.stringify(join(ddBase, 'sdk'))})`,
      null, { TITAN_ROOT: `${ddBase}/loop/../sdk` });
    assertLua('assert(require("search.item").origin() == 2)', `${other};;`, { TITAN_ROOT: `${ddBase}/link/../sdk` });

    // L965 + L1021 + L1090 + L1175: lazy single probe via PATH / compiled TITANC, no LUA_INIT leak
    const probeLog = join(root, 'probe-lazy.log');
    const shimDir = join(root, 'shim-lazy');
    makeShim(shimDir, probeLog, fakeSdk);
    const probePath = `${shimDir}:${process.env.PATH || '/usr/bin:/bin'}`;
    assertLua('assert(require("search.item").origin() == 1)', `${exact1};;`, { PATH: probePath, TITAN_ROOT: '' });
    assert(!existsSync(probeLog), 'L965 must not probe after earlier hit');
    const probeRes = spawnSync(luaBin, ['-E', '-e', `package.cpath = ${JSON.stringify(luaCpath)}; require "titan"; assert(require("search.item").origin() == 2); assert(not pcall(require, "search.missing")); assert(not pcall(require, "search.missing2"))`], {
      cwd: root,
      env: runtimeEnv({ TITAN_PATH_0_7: `${other};;`, PATH: probePath, TITAN_ROOT: '', LUA_INIT: 'error("bad")', LUA_INIT_5_5: 'error("bad")' }),
      encoding: 'utf8',
    });
    assert.equal(probeRes.status, 0, `L965/L1175 probe failed: ${probeRes.stderr}`);
    assert.equal(readFileSync(probeLog, 'utf8').trim().split('\n').length, 1, 'L965 must probe at most once per state');
    // L1021: broken TITANC reported cleanly
    assertLua('local ok, m = pcall(require, "search.missing"); assert(not ok)',
      `${other};;`, { TITANC: join(root, 'does-not-exist-titanc'), TITAN_ROOT: '' });
    // L1090: CWD titanc is NOT executed if not in PATH
    const cwdTrapDir = join(root, 'cwd-trap');
    const cwdTrapLog = join(root, 'cwd-trap.log');
    makeShim(cwdTrapDir, cwdTrapLog, fakeSdk);
    assertLua('local ok = pcall(require, "search.missing"); assert(not ok)', `${other};;`, { PATH: '/usr/bin:/bin', TITAN_ROOT: '' }, cwdTrapDir);
    assert(!existsSync(cwdTrapLog), 'L1090 must resolve titanc via PATH only');

    // L1240: cleared environment survival (env -i)
    const cleared = spawnSync(luaBin, ['-e', `package.cpath = ${JSON.stringify(luaCpath)}; require "titan"; local ok = pcall(require, "search.missing"); assert(not ok)`], {
      cwd: root,
      env: {},
      encoding: 'utf8',
    });
    assert.equal(cleared.status, 0, `L1240 cleared env failed: ${cleared.stderr}`);

    // --- multi_module_path_stdlib_spec L128 & L153 ---
    write('pstd/statecheck.titan', [
      'local async = import "async"',
      'local tlua = import "lua"',
      'local thread = import "thread"',
      'local count_chunk = "return #package.searchers"',
      'local function to_int(r: async.TransferValue?): integer',
      '  if not r then raise "nil transfer" end',
      '  case r when is_integer(n) then return n else raise "not integer" end',
      'end',
      'function independent(cpath: string): (integer, integer, integer)',
      '  local st = tlua.new()',
      '  defer st:close()',
      '  local before = to_int(st:run(count_chunk))',
      '  local after = to_int(st:run("package.cpath = ...; require(\'titan\'); return #package.searchers", nil, async.TransferValue.is_string(cpath)))',
      '  local orig = to_int(st:run("return require(\'search.item\').origin()"))',
      '  return before, after, orig',
      'end',
      'function in_new_state(chunk: string): integer',
      '  local st = tlua.new()',
      '  defer st:close()',
      '  return to_int(st:run(chunk))',
      'end',
      'function in_thread(cpath: string): integer',
      '  local out = 0',
      '  async.run<|nil, value|>(function(): nil',
      '    local child = thread.spawn(function(): integer',
      '      local before = tlua.load(count_chunk)() as integer',
      '      tlua.load("package.cpath = ...; require(\'titan\')")(cpath)',
      '      local after = tlua.load(count_chunk)() as integer',
      '      if before ~= after then raise "duplicate searcher" end',
      '      return tlua.load("return require(\'search.item\').origin()")() as integer',
      '    end)',
      '    case child:join() when succeeded(v) then out = v when failed(e) then e:raise() else raise "cancelled" end',
      '    return nil',
      '  end)',
      '  async.loop()',
      '  return out',
      'end',
      '',
    ].join('\n'));
    const stdOut = join(root, 'p-stdcheck');
    runCli(['-t', 'pstd', '-o', stdOut, 'statecheck'], 0);
    const stdLog = join(root, 'probe-std.log');
    const stdShim = makeShim(join(root, 'shim-std'), stdLog, emptySdk);
    assertLua([
      'local count = #package.searchers',
      'package.loaded.titan = nil; require "titan"',
      'assert(#package.searchers == count)',
      'local sc = require "statecheck"',
      'local b, a, o = sc.independent(package.cpath)',
      'assert(b == a and o == 1, b .. " " .. a .. " " .. o)',
      'assert(sc.in_thread(package.cpath) == 1)',
    ].join('\n'), `${stdOut};${exact1};${sdkPack}`, { TITANC: stdShim, TITAN_ROOT: sdk });
    assert(!existsSync(stdLog));

    // L153: native preload preferred over file hit, falls through when loader replaced or descriptor absent
    const storedPath = `${stdOut};${exact2};${sdkPack}`;
    assertLua([
      `debug.getregistry()["ec10e486-d8fd-11e7-87f4-e7e9581a929c"] = ${JSON.stringify(storedPath)}`,
      'local sc = require "statecheck"',
      'assert(require("search.item").origin() == 2)',
      'assert(sc.in_new_state("local l, d = package.searchers[#package.searchers](\'search.item\'); assert(d == \':preload:\' and rawequal(l, package.preload[\'search.item\'])); return l(\'search.item\').origin()") == 2)',
      'assert(sc.in_new_state("package.preload[\'search.item\'] = string.len; local l, d = package.searchers[#package.searchers](\'search.item\'); assert(d ~= \':preload:\' and d:find(\'p-exact1/search/item.so\', 1, true)); return 1") == 1)',
      'package.preload["search.item"] = string.len',
      'assert(sc.in_new_state("local l, d = package.searchers[#package.searchers](\'search.item\'); assert(d ~= \':preload:\' and d:find(\'p-exact1/search/item.so\', 1, true)); return 1") == 1)',
    ].join('\n'), `${exact1};${sdkPack}`);
  }],

  // =========================================================================
  // 3. Linked provider composition & --export-lib streams
  //    (spec/coder/linked_provider_composition_spec.lua)
  // =========================================================================
  ['cli.batch7b.test_linked_provider_composition_and_export_streams', () => {
    const ownerSrc = (start) => [
      `local count = ${start}`,
      'record Item serial: integer end',
      'function Item:code(): integer return self.serial + 39 end',
      'function next(): Item count = count + 1 return Item.new(count) end',
      '',
    ].join('\n');
    const facadeSrc = 'local owner = import "dep.owner"\nfunction make(): owner.Item return owner.next() end\n';

    // L171: shares first compatible DSO owner across both import orders (facade_first & owner_first)
    write('lpc/dep/owner.titan', ownerSrc(1));
    const pkgDir = join(root, 'lpc-pkg');
    runCli(['-t', 'lpc', '-o', pkgDir, 'dep.owner'], 0);
    write('lpc-f/facade.titan', facadeSrc);
    runCli(['--binary-root', pkgDir, '-t', 'lpc-f', '-o', pkgDir, 'facade'], 0);
    write('lpc-rep/dep/owner.titan', ownerSrc(10));
    write('lpc-rep/dep/sibling.titan', 'const unused = 1\n');
    runCli(['-t', 'lpc-rep', '-o', pkgDir, 'dep.owner', 'dep.sibling'], 0);
    // In 0.7 ABI 3, facade emits no hardcoded relative DSO path; the consuming
    // application's launcher catalog elects the canonical dep.so (count=10)
    // consistently across BOTH import orders (facade_first and owner_first).
    for (const [mode, first, imports] of [
      ['facade_first', 11, 'local facade = import "facade"\nlocal owner = import "dep.owner"\n'],
      ['owner_first', 11, 'local owner = import "dep.owner"\nlocal facade = import "facade"\n'],
    ]) {
      write(`lpc-app/${mode}.titan`, `${imports}function main(_: {string}): integer\n  local a = facade.make()\n  if a.serial ~= ${first} or a:code() ~= ${first + 39} then return 1 end\n  local b = owner.next()\n  if b.serial ~= ${first + 1} or b:code() ~= ${first + 40} then return 2 end\n  return 0\nend\n`);
      const appOut = join(root, `lpc-out-${mode}`);
      runCli(['--binary-root', pkgDir, '-t', 'lpc-app', '-o', appOut, mode], 0);
      runExe(join(appOut, mode), [], 0, { TITAN_PATH_0_7: `${pkgDir};${sdkPack}` });
    }

    // L214 + L266 + L313 + L832: shared standard nominal owner (string.Regex), default + --test + --static private stdlib
    write('lpc-rx/rx.titan', 'local strings = import "string"\nfunction digits(): strings.Regex return strings.compile_regex("[0-9]+") end\n');
    const rxPkg = join(root, 'lpc-rx-pkg');
    runCli(['-t', 'lpc-rx', '-o', rxPkg, 'rx'], 0);
    write('lpc-rx-app/check.titan', 'local rx = import "rx"\nlocal strings = import "string"\nfunction main(_: {string}): integer\n  local f? = rx.digits():match("ab42")\n  if not f then return 1 end\n  return strings.rep("42", 1) == f:whole() and 0 or 2\nend\n');
    const rxDyn = join(root, 'lpc-rx-dyn');
    runCli(['--binary-root', rxPkg, '-t', 'lpc-rx-app', '-o', rxDyn, 'check'], 0);
    runExe(join(rxDyn, 'check'), [], 0, { TITAN_PATH_0_7: `${rxPkg};${sdkPack}` });
    // L214 --test runner sharing rx + stdlib Regex
    write('lpc-rx-app/rx_test.titan', 'local rx = import "rx"\nlocal test = import "test"\nfunction test_comp(_: test.Context) local f? = rx.digits():match("ab42"); if not f then raise "no match" end test.assert(f:whole() == "42") end\n');
    const rxTest = join(root, 'lpc-rx-test');
    runCli(['--binary-root', rxPkg, '--test', '-t', 'lpc-rx-app', '-o', rxTest, 'rx_test'], 0);
    runExe(join(rxTest, 'rx_test'), [], 0, { TITAN_PATH_0_7: `${rxPkg};${sdkPack}` });
    // L266 + L313: --static private stdlib without app importing string directly or DSO at runtime
    write('lpc-rx-app/priv_stat.titan', 'local rx = import "rx"\nfunction main(_: {string}): integer local f? = rx.digits():match("x99"); if not f then return 1 end return f:whole() == "99" and 0 or 2 end\n');
    const rxStat = join(root, 'lpc-rx-stat');
    runCli(['--static', '--binary-root', rxPkg, '-t', 'lpc-rx-app', '-o', rxStat, 'priv_stat'], 0);
    runExe(join(rxStat, 'priv_stat'), [], 0, { TITAN_PATH_0_7: '' });

    // Note: L343 (runtime plugin .so + shared dep inside a --static executable)
    // is left honestly pending (#2168) while titan_path.c gates disk search on !has_catalog.

    // L374 + L440 + L477 + L502 + L524 + L606 + L641 + L673 + L903:
    // private archive chain, dormant sibling, archive cycle refusal, carried nominal, incompatible owner, --static library refusal
    write('chain-l/leaf.titan', 'function answer(): integer return 41 end\n');
    const chPkg = join(root, 'lpc-chain-pkg');
    runCli(['-t', 'chain-l', '-o', chPkg, 'leaf'], 0);
    write('chain-b/bridge.titan', 'local leaf = import "leaf"\nfunction answer(): integer return leaf.answer() + 1 end\n');
    runCli(['--binary-root', chPkg, '-t', 'chain-b', '-o', chPkg, 'bridge'], 0);
    write('chain-u/use.titan', 'local b = import "bridge"\nfunction main(_: {string}): integer return b.answer() end\n');
    const chOut = join(root, 'lpc-chain-out');
    runCli(['--static', '--incremental', '--binary-root', chPkg, '-t', 'chain-u', '-o', chOut, 'use'], 0);
    runExe(join(chOut, 'use'), [], 42, { TITAN_PATH_0_7: '' });
    // Deep miss preserves existing exe
    const chExeBytes = readFileSync(join(chOut, 'use'));
    renameSync(join(chPkg, 'leaf.a'), join(chPkg, 'leaf.a.bak'));
    runCli(['--static', '--incremental', '--binary-root', chPkg, '-t', 'chain-u', '-o', chOut, 'use'], 1);
    assert.deepEqual(readFileSync(join(chOut, 'use')), chExeBytes);
    renameSync(join(chPkg, 'leaf.a.bak'), join(chPkg, 'leaf.a'));
    // L440: default archive fallback for bridge.a while leaf stays DSO-only
    renameSync(join(chPkg, 'bridge.so'), join(chPkg, 'bridge.so.bak'));
    renameSync(join(chPkg, 'leaf.a'), join(chPkg, 'leaf.a.bak'));
    const chMixOut = join(root, 'lpc-chain-mix');
    runCli(['--binary-root', chPkg, '-t', 'chain-u', '-o', chMixOut, 'use'], 0);
    runExe(join(chMixOut, 'use'), [], 42, { TITAN_PATH_0_7: `${chPkg};${sdkPack}` });
    renameSync(join(chPkg, 'bridge.so.bak'), join(chPkg, 'bridge.so'));
    renameSync(join(chPkg, 'leaf.a.bak'), join(chPkg, 'leaf.a'));
    // L673: --static library mode refused & missing paired .so refused for library build
    const statLib = runCli(['--static', '--binary-root', chPkg, '-t', 'chain-b', '-o', join(root, 'lpc-statlib'), 'bridge'], 1);
    assert.match(statLib.stderr, /--static is not a library-production mode/);
    renameSync(join(chPkg, 'leaf.so'), join(chPkg, 'leaf.so.bak'));
    const noDsoLib = runCli(['--binary-root', chPkg, '-t', 'chain-b', '-o', join(root, 'lpc-nodso'), 'bridge'], 1);
    assert.match(noDsoLib.stderr, /needs a shared provider/);
    renameSync(join(chPkg, 'leaf.so.bak'), join(chPkg, 'leaf.so'));

    // L477: dormant archive sibling unneeded
    write('dorm/d/used.titan', 'function val(): integer return 42 end\n');
    write('dorm/d/dormant.titan', 'function unused(): integer return 1 end\n');
    const dormPkg = join(root, 'lpc-dorm');
    runCli(['-t', 'dorm', '-o', dormPkg, 'd.used', 'd.dormant'], 0);
    write('dorm-app/app.titan', 'local u = import "d.used"\nfunction main(_: {string}): integer return u.val() end\n');
    const dormOut = join(root, 'lpc-dorm-out');
    runCli(['--static', '--binary-root', dormPkg, '-t', 'dorm-app', '-o', dormOut, 'app'], 0);
    runExe(join(dormOut, 'app'), [], 42, { TITAN_PATH_0_7: '' });

    // L502: cycle formed by separately updated archives refused
    write('cyc-a/ca.titan', 'function val(): integer return 1 end\n');
    const cycPkg = join(root, 'lpc-cyc');
    runCli(['-t', 'cyc-a', '-o', cycPkg, 'ca'], 0);
    write('cyc-b/cb.titan', 'local ca = import "ca"\nfunction val(): integer return ca.val() + 1 end\n');
    runCli(['--binary-root', cycPkg, '-t', 'cyc-b', '-o', cycPkg, 'cb'], 0);
    write('cyc-stub/cb.titan', 'function val(): integer return 1 end\n');
    const cycStub = join(root, 'lpc-cyc-stub');
    runCli(['-t', 'cyc-stub', '-o', cycStub, 'cb'], 0);
    write('cyc2/ca.titan', 'local cb = import "cb"\nfunction val(): integer return cb.val() + 1 end\n');
    const cyc2 = join(root, 'lpc-cyc2');
    runCli(['--binary-root', cycStub, '-t', 'cyc2', '-o', cyc2, 'ca'], 0);
    copyFileSync(join(cyc2, 'ca.a'), join(cycPkg, 'ca.a'));
    copyFileSync(join(cyc2, 'ca.so'), join(cycPkg, 'ca.so'));
    write('cyc-app/app.titan', 'local cb = import "cb"\nfunction main(_: {string}): integer return cb.val() end\n');
    runCli(['--static', '--binary-root', cycPkg, '-t', 'cyc-app', '-o', join(root, 'lpc-cyc-out'), 'app'], 1);

    // L524 + L903 + L641: carried nominal owner across multi-hop facade + incompatible separately linked owner rejected
    write('car-co/co.titan', ownerSrc(1));
    const carPkg = join(root, 'lpc-car-pkg');
    runCli(['-t', 'car-co', '-o', carPkg, 'co'], 0);
    write('car-f1/f1.titan', 'local co = import "co"\nfunction make(): co.Item return co.next() end\n');
    runCli(['--binary-root', carPkg, '-t', 'car-f1', '-o', carPkg, 'f1'], 0);
    write('car-f2/f2.titan', 'local f1 = import "f1"\nfunction make2(): integer return f1.make():code() end\n');
    runCli(['--binary-root', carPkg, '-t', 'car-f2', '-o', carPkg, 'f2'], 0);
    write('car-app/app.titan', 'local f2 = import "f2"\nfunction main(_: {string}): integer return f2.make2() end\n');
    const carOut = join(root, 'lpc-car-out');
    runCli(['--static', '--incremental', '--binary-root', carPkg, '-t', 'car-app', '-o', carOut, 'app'], 0);
    runExe(join(carOut, 'app'), [], 41, { TITAN_PATH_0_7: '' });
    // Replace co.a with incompatible signature -> runtime compatibility check aborts before init
    write('car-bad/co.titan', 'record Item serial: integer end\nfunction Item:code(): integer return self.serial end\nfunction next(label: string): Item return Item.new(#label) end\ndo raise "incompatible_init_ran" end\n');
    const carBad = join(root, 'lpc-car-bad');
    runCli(['-t', 'car-bad', '-o', carBad, 'co'], 0);
    copyFileSync(join(carBad, 'co.a'), join(carPkg, 'co.a'));
    runCli(['--static', '--incremental', '--binary-root', carPkg, '-t', 'car-app', '-o', carOut, 'app'], 0);
    const badRes = runExe(join(carOut, 'app'), [], null, { TITAN_PATH_0_7: '' });
    assert.notEqual(badRes.status, 0);
    assert.match(badRes.stderr + badRes.stdout, /Titan module 'co' has incompatible member 'next'/);
    assert(!`${badRes.stderr}${badRes.stdout}`.includes('incompatible_init_ran'));
    // L606: incompatible canonical module already loaded refuses direct source import before binding
    write('dir-own/direct_o.titan', 'function val(): integer return 42 end\n');
    write('dir-own/direct_c.titan', 'local o = import "direct_o.titan"\nfunction run(): integer return o.val() end\n');
    const dirOwnOut = join(root, 'lpc-dir-own');
    runCli(['-t', 'dir-own', '-o', dirOwnOut, 'direct_c'], 0);
    write('dir-alt/direct_o.titan', 'function val(): integer return 99 end\n');
    const dirAltOut = join(root, 'lpc-dir-alt');
    runCli(['-t', 'dir-alt', '-o', dirAltOut, 'direct_o'], 0);
    assertLua('assert(require("direct_c").run() == 42)', `${dirOwnOut};${sdkPack}`);
    assertLua('assert(require("direct_o").val() == 99); local ok, e = pcall(require, "direct_c"); assert(not ok and tostring(e):find("different physical provider", 1, true), tostring(e))',
      `${dirAltOut};${dirOwnOut};${sdkPack}`);

    // L1085 + L1151 + L1270 + L1339 + L1454: ordered repeated --export-lib (xa, xb, xa), dependency order, rejections
    const clib = join(root, 'exp-clib');
    buildStaticCLib(clib, 'xa', [
      'int xb_mid(void);\nint xa_top(void) { return xb_mid() + 1; }\n',
      'int xa_leaf(void) { return 40; }\n',
    ]);
    buildStaticCLib(clib, 'xb', ['int xa_leaf(void);\nint xb_mid(void) { return xa_leaf() + 1; }\n']);
    write('exp-clib/x.h', 'int xa_top(void);\n');
    write('exp-src/cui.titan', 'foreign import "x.h"\nfunction answer(): integer return ffi.xa_top() as integer end\n');
    const expPkg = join(root, 'exp-pkg');
    runCli(['-I', clib, '-L', clib, '--export-lib', 'xa', '--export-lib', 'xb', '--export-lib', 'xa',
      '-t', 'exp-src', '-o', expPkg, 'cui'], 0);
    write('exp-app/demo.titan', 'local cui = import "cui"\nfunction main(_: {string}): integer return cui.answer() end\n');
    const expStat = join(root, 'exp-stat');
    runCli(['--static', '--binary-root', expPkg, '-L', clib, '-t', 'exp-app', '-o', expStat, 'demo'], 0);
    runExe(join(expStat, 'demo'), [], 42, { TITAN_PATH_0_7: '' });
    // Dependency-ordered chain zc -> zb -> za
    buildStaticCLib(clib, 'x1', ['int x1(void) { return 14; }\n']);
    buildStaticCLib(clib, 'x2', ['int x2(void) { return 14; }\n']);
    buildStaticCLib(clib, 'x3', ['int x3(void) { return 14; }\n']);
    write('exp-clib/xs.h', 'int x1(void); int x2(void); int x3(void);\n');
    write('exp-za/za.titan', 'foreign import "xs.h"\nfunction val(): integer return ffi.x1() as integer end\n');
    write('exp-zb/zb.titan', 'foreign import "xs.h"\nlocal za = import "za"\nfunction val(): integer return za.val() + (ffi.x2() as integer) end\n');
    write('exp-zc/zc.titan', 'foreign import "xs.h"\nlocal zb = import "zb"\nfunction val(): integer return zb.val() + (ffi.x3() as integer) end\n');
    const chExp = join(root, 'exp-ch-pkg');
    runCli(['-I', clib, '-L', clib, '--export-lib', 'x1', '-t', 'exp-za', '-o', chExp, 'za'], 0);
    runCli(['-I', clib, '-L', clib, '--binary-root', chExp, '--export-lib', 'x2', '-t', 'exp-zb', '-o', chExp, 'zb'], 0);
    runCli(['-I', clib, '-L', clib, '--binary-root', chExp, '--export-lib', 'x3', '-t', 'exp-zc', '-o', chExp, 'zc'], 0);
    write('exp-ch-u/app.titan', 'local zc = import "zc"\nfunction main(_: {string}): integer return zc.val() end\n');
    const chExpApp = join(root, 'exp-ch-app');
    runCli(['--static', '--binary-root', chExp, '-L', clib, '-t', 'exp-ch-u', '-o', chExpApp, 'app'], 0);
    runExe(join(chExpApp, 'app'), [], 42, { TITAN_PATH_0_7: '' });
    // L1270 + L1454: reject --export-framework on Linux, reject --export-lib on -c / --exe / --test
    runCli(['--export-framework', 'Cocoa', '-I', clib, '-t', 'exp-za', '-o', join(root, 'exp-fw-bad'), 'za'], 1);
    runCli(['-c', '--export-lib', 'm', '-I', clib, '-t', 'exp-za', '-o', join(root, 'exp-c-bad'), 'za'], 2);
    runCli(['--test', '--export-lib', 'm', '-I', clib, '-t', 'exp-za', '-o', join(root, 'exp-t-bad'), 'za'], 2);
  }],

  // =========================================================================
  // 4. Static compiled modules & selected-archive protocol mismatches
  //    (static_compiled_modules_spec L320 + static_protocol_mismatch_spec L252/L402)
  // =========================================================================
  ['cli.batch7b.test_static_compiled_modules_and_protocol_mismatches', () => {
    // Public foreign entries from an archive without source or DSO + callable views over archive-selected source
    write('scm/f.h', 'typedef int scm_int;\n');
    write('scm/pubf.titan', 'foreign import "f.h"\nforeign function add1(x: scm_int): scm_int return x + 1 end\nfunction inc(n: integer): integer return n + 1 end\nfunction source(): function(integer): integer return inc end\n');
    const scmPkg = join(root, 'scm-pkg');
    runCli(['-I', join(root, 'scm'), '-t', 'scm', '-o', scmPkg, 'pubf'], 0);
    rmSync(join(scmPkg, 'pubf.so'));
    write('scm-use/app.titan', [
      'foreign import "f.h"',
      'local p = import "pubf"',
      'function main(_: {string}): integer',
      '  local fn = p.source()',
      '  return (p.add1(20 as foreign scm_int) as integer) + fn(20)',
      'end',
      '',
    ].join('\n'));
    const scmOut = join(root, 'scm-out');
    runCli(['--static', '-I', join(root, 'scm'), '--binary-root', scmPkg, '-t', 'scm-use', '-o', scmOut, 'app'], 0);
    runExe(join(scmOut, 'app'), [], 42, { TITAN_PATH_0_7: '' });

    // Rejects raw, DSO, thin, nested, and metadata-bearing -X payloads
    write('scm-x/raw.c', 'int raw_fn(void) { return 1; }\n');
    const rawSo = compileSharedC('scm-x/raw.c', 'scm-x/libraw.so');
    const rawO = compileC('scm-x/raw.c', 'scm-x/raw.o');
    const thinA = join(root, 'scm-x/thin.a');
    execFileSync(ar, ['rcsT', thinA, rawO], { stdio: 'pipe' });
    const innerA = makeArchive('scm-x/inner.a', [rawO]);
    const nestedA = makeArchive('scm-x/nested.a', [innerA]);
    const rawText = write('scm-x/notobj.o', 'not an object\n');
    write('scm-x/ok.titan', 'function main(_: {string}): integer return 0 end\n');
    for (const bad of [rawSo, thinA, nestedA, rawText]) {
      runCli(['-t', 'scm-x', '-o', join(root, 'scm-x-bad'), 'ok', '-X', bad], 1);
    }

    // Duplicate leaf C basenames flattened cleanly into one provider archive + nonregular destination rejected
    write('scm-dup/a/leaf.c', 'int dup_a(void) { return 20; }\n');
    write('scm-dup/b/leaf.c', 'int dup_b(void) { return 22; }\n');
    write('scm-dup/dup.h', 'int dup_a(void); int dup_b(void);\n');
    write('scm-dup/dmod.titan', 'foreign import "dup.h"\nfunction sum(): integer return (ffi.dup_a() as integer) + (ffi.dup_b() as integer) end\n');
    const dupA = compileC('scm-dup/a/leaf.c', 'scm-dup/a/leaf.o');
    const dupB = compileC('scm-dup/b/leaf.c', 'scm-dup/b/leaf.o');
    const dupPkg = join(root, 'scm-dup-pkg');
    runCli(['-I', join(root, 'scm-dup'), '-t', 'scm-dup', '-o', dupPkg, 'dmod', '-X', dupA, dupB], 0);
    assertLua('assert(require("dmod").sum() == 42)', `${dupPkg};${sdkPack}`);
    const nonRegOut = join(root, 'scm-nonreg');
    mkdirSync(join(nonRegOut, 'dmod.so'), { recursive: true });
    runCli(['-I', join(root, 'scm-dup'), '-t', 'scm-dup', '-o', nonRegOut, 'dmod', '-X', dupA, dupB], 1);

    // Rejects raw GNU/ELF object disguised as a Titan archive provider (no metadata)
    const rawProv = join(root, 'scm-raw-prov');
    makeArchive('scm-raw-prov/fakeprov.a', [rawO]);
    write('scm-raw-use/app.titan', 'local f = import "fakeprov"\nfunction main(_: {string}): integer return 0 end\n');
    runCli(['--static', '--binary-root', rawProv, '-t', 'scm-raw-use', '-o', join(root, 'scm-raw-out'), 'app'], 1);

    // static_protocol_mismatch_spec L252 + L402: mismatched/incomplete archive protocol rejected before exe publication
    write('spm/protocol/api.titan', 'function stable(n: integer): integer return n end\n');
    const spmPkg = join(root, 'spm-pkg');
    runCli(['-t', 'spm', '-o', spmPkg, 'protocol.api'], 0);
    // Forge missing protocol symbol in archive (raw C stub defining only _abi, missing _types/_layouts/_init/luaopen_)
    write('spm/forged.c', 'const char *protocol_api_abi_value(void) { return "3"; }\n');
    const forgedO = compileC('spm/forged.c', 'spm/forged.o');
    const spmBad = join(root, 'spm-bad');
    makeArchive('spm-bad/protocol/api.a', [forgedO]);
    write('spm-app/app.titan', 'local api = import "protocol.api"\nfunction main(_: {string}): integer return api.stable(0) end\n');
    const spmOut = join(root, 'spm-out');
    runCli(['--static', '--binary-root', spmBad, '-t', 'spm-app', '-o', spmOut, 'app'], 1);
    assert(!existsSync(join(spmOut, 'app')), 'L402 must not publish executable on broken archive protocol');
    // Check --check-provider rejects forged archive and tampered metadata bytes
    const runCheckProvider = (file, expected = 1) => {
      const res = spawnSync(tool, ['--target-pack', sdkPack, '--check-provider', file], {
        cwd: root,
        env: cliEnv(),
        encoding: 'utf8',
      });
      assert.equal(res.status, expected, `--check-provider ${file} expected ${expected}, got ${res.status}\n${res.stderr}`);
      return res;
    };
    const badChk = runCheckProvider(join(spmBad, 'protocol/api.a'), 1);
    assert(badChk.stderr.length > 0);
    const tamperedA = join(root, 'spm-tampered.a');
    const origBytes = Buffer.from(readFileSync(join(spmPkg, 'protocol/api.a')));
    const idx = origBytes.indexOf(Buffer.from('TTMD'));
    assert(idx > 0, 'expected TTMD marker in valid archive');
    origBytes[idx + 24] ^= 0xff;
    writeFileSync(tamperedA, origBytes);
    runCheckProvider(tamperedA, 1);
    const spmTampDir = join(root, 'spm-tamp-dir');
    mkdirSync(join(spmTampDir, 'protocol'), { recursive: true });
    copyFileSync(tamperedA, join(spmTampDir, 'protocol/api.a'));
    const spmOut2 = join(root, 'spm-out2');
    runCli(['--static', '--binary-root', spmTampDir, '-t', 'spm-app', '-o', spmOut2, 'app'], 1);
    assert(!existsSync(join(spmOut2, 'app')), 'L252 must not publish executable on tampered archive metadata');
  }],

  // =========================================================================
  // 5. Full .so-only cross-module import boundary (all 26/26 rows of so_import_spec.lua)
  // =========================================================================
  ['cli.batch7b.test_so_import_full_abi3_boundary', () => {
    const soDir = join(root, 'so-bin');
    mkdirSync(soDir, { recursive: true });
    const buildSo = (name, src, extraSources = {}) => {
      const sdir = join(root, `so-src-${name}`);
      write(`so-src-${name}/${name.replaceAll('.', '/')}.titan`, src);
      for (const [k, v] of Object.entries(extraSources)) write(`so-src-${name}/${k}`, v);
      runCli(['--binary-root', soDir, '-t', sdir, '-o', soDir, name], 0);
      rmSync(join(soDir, `${name.replaceAll('.', '/')}.a`), { force: true });
      rmSync(sdir, { recursive: true, force: true });
    };

    // L75 x2: keyword-named public record method & static function
    buildSo('kw_prov', 'record Slot n: integer end\nfunction Slot:end(): integer return self.n end\nfunction Slot.for(s: Slot): integer return s.n + 1 end\n');
    buildSo('kw_cons', 'local p = import "kw_prov"\nfunction run(): (integer, integer) local s = p.Slot(41); return s:end(), p.Slot.for(s) end\n');
    assertLua('local a, b = require("kw_cons").run(); assert(a == 41 and b == 42)', `${soDir};${sdkPack}`);

    // L97 + L113 + L513 + L549 + L645 + L708 + L742 + L797 + L1200:
    // basic .so call, callable views, public vars vs local state, const values, const? Arrays,
    // record construct/local members/returned method, Lua-facing record param
    buildSo('core_prov', [
      'local hidden = 100',
      'pub_var: integer = 5',
      'const PI_INT: integer = 314',
      'const FIXED: const {integer} = {10, 20, 30}',
      'record Rec',
      '  local secret: integer',
      '  x: integer',
      '  y: string',
      'end',
      'function Rec:sum(): integer return self.secret + self.x end',
      'function make_rec(s: integer, x: integer, y: string): Rec return Rec.new(s, x, y) end',
      'function bump_local(): integer hidden = hidden + 1 return hidden end',
      'function inc(n: integer): integer return n + 1 end',
      'function get_fn(): function(integer): integer return inc end',
      'function sum_maybe(a: const? {integer}): integer local s = 0 for i = 1, #a do s = s + a[i] end return s end',
      'function named_sub(left: integer, right: integer): integer return left - right end',
      '',
    ].join('\n'));
    buildSo('core_cons', [
      'local p = import "core_prov"',
      'function test_all(): integer',
      '  local f = p.get_fn()',
      '  p.pub_var = p.pub_var + 2',
      '  local r = p.make_rec(10, 32, "ok")',
      '  local s1 = p.sum_maybe(p.FIXED)',
      '  local mut: {integer} = {1, 2, 3}',
      '  local s2 = p.sum_maybe(mut)',
      '  local n = p.named_sub { right = 7, left = 49 }',
      '  if f(41) ~= 42 then return 1 end',
      '  if p.pub_var ~= 7 or p.bump_local() ~= 101 then return 2 end',
      '  if p.PI_INT ~= 314 or r:sum() ~= 42 or r.x ~= 32 or r.y ~= "ok" then return 3 end',
      '  if s1 ~= 60 or s2 ~= 6 or n ~= 42 then return 4 end',
      '  return 0',
      'end',
      'function accept_lua_rec(r: p.Rec): integer return r:sum() end',
      '',
    ].join('\n'));
    assertLua([
      'local c = require "core_cons"',
      'local p = require "core_prov"',
      'assert(c.test_all() == 0)',
      'assert(p.PI_INT == 314 and p.pub_var == 7)',
      'local r = p.make_rec(2, 40, "lua")',
      'assert(c.accept_lua_rec(r) == 42)',
    ].join('\n'), `${soDir};${sdkPack}`);

    // L184: 4-module exact and adjusted Interfaces across .so
    buildSo('if4_a', 'interface Op function apply(x: integer): integer end\ninterface Wide function apply(x: value): value end\n');
    buildSo('if4_b', 'local a = import "if4_a"\nrecord Adder k: integer end\nfunction Adder:apply(x: integer): integer return x + self.k end\nfunction make(k: integer): a.Op return Adder.new(k) end\nfunction make_wide(k: integer): a.Wide return Adder.new(k) end\n');
    buildSo('if4_c', 'local a = import "if4_a"\nfunction run_exact(o: a.Op, x: integer): integer return o:apply(x) end\nfunction run_wide(w: a.Wide, x: value): value return w:apply(x) end\n');
    buildSo('if4_d', 'local b = import "if4_b"\nlocal c = import "if4_c"\nfunction check(): integer return c.run_exact(b.make(2), 20) + (c.run_wide(b.make_wide(5), 15 as value) as integer) end\n');
    assertLua('assert(require("if4_d").check() == 42)', `${soDir};${sdkPack}`);

    // L334 + L383: dense Array sharing & module-local imported-nominal Array writers across .so
    buildSo('arr_owner', 'record Tag v: integer end\nfunction push_int(a: {integer}, x: integer) a[#a + 1] = x end\n');
    buildSo('arr_use', 'local o = import "arr_owner"\nfunction make_tags(): {o.Tag} return {o.Tag.new(19), o.Tag.new(23)} end\nfunction check(): integer local a: {integer} = {40}; o.push_int(a, 2); return a[1] + a[2] end\n');
    assertLua('local u = require "arr_use"; assert(u.check() == 42); local ts = u.make_tags(); assert(ts[1].v + ts[2].v == 42)', `${soDir};${sdkPack}`);

    // L826 + L871: transitive .so chain (bar -> baz -> foo) & re-exported record alias without reopening owner
    buildSo('tr_foo', 'record Leaf v: integer end\nfunction Leaf:get(): integer return self.v end\nfunction mk(v: integer): Leaf return Leaf.new(v) end\n');
    buildSo('tr_baz', 'local foo = import "tr_foo"\ntype Alias = foo.Leaf\nfunction wrap(v: integer): Alias return foo.mk(v) end\n');
    buildSo('tr_bar', 'local baz = import "tr_baz"\nfunction run(): integer local a: baz.Alias = baz.wrap(42); return a:get() end\n');
    assertLua('assert(require("tr_bar").run() == 42)', `${soDir};${sdkPack}`);

    // L995 + L1025 + L1062 + L1122: first-class functions, exact fast path, non-exact strict vs Lua coercive, flexible string returns
    buildSo('fn_prov', [
      'function add1(x: integer): integer return x + 1 end',
      'function strict_fn(f: function(integer): integer, x: integer): integer return f(x) end',
      'function flex_strings(n: integer): (string, ...: string)',
      '  if n == 1 then return "a" end',
      '  return "a", "b", "c"',
      'end',
      '',
    ].join('\n'));
    buildSo('fn_cons', [
      'local p = import "fn_prov"',
      'function check(): integer',
      '  local f: function(integer): integer = p.add1',
      '  local r1 = p.strict_fn(f, 41)',
      '  local a, b?, c? = p.flex_strings(2)',
      '  if r1 ~= 42 or a ~= "a" or b ~= "b" or c ~= "c" then return 1 end',
      '  local all: {string} = {p.flex_strings(2)}',
      '  if #all ~= 3 or all[1] .. all[2] .. all[3] ~= "abc" then return 2 end',
      '  return 0',
      'end',
      '',
    ].join('\n'));
    assertLua('local c = require "fn_cons"; local p = require "fn_prov"; assert(c.check() == 0); assert(p.add1(41) == 42); local ok = pcall(p.add1, "bad"); assert(not ok)', `${soDir};${sdkPack}`);

    // L1228 + L1271 + L1314: variadic integer, ...: string under GC, ...: R and variadic method across .so
    buildSo('var_prov', [
      'record Acc base: integer end',
      'record Num v: integer end',
      'function sum_ints(...: integer): integer local s = 0 for i = 1, #... do s = s + ...[i] end return s end',
      'function join_strs(...: string): string local out = "" for i = 1, #... do out = out .. ...[i] end return out end',
      'function Acc:sumv(...: Num): integer local s = self.base for i = 1, #... do s = s + ...[i].v end return s end',
      '',
    ].join('\n'));
    buildSo('var_cons', [
      'local p = import "var_prov"',
      'function check(): integer',
      '  local s = p.sum_ints(10, 20, 12)',
      '  local j = p.join_strs("ti", "tan", "07")',
      '  local a = p.Acc.new(10)',
      '  local r = a:sumv(p.Num.new(12), p.Num.new(20))',
      '  return (s == 42 and j == "titan07" and r == 42) and 0 or 1',
      'end',
      '',
    ].join('\n'));
    assertLua([
      'collectgarbage("generational")',
      'local p = require "var_prov"',
      'local c = require "var_cons"',
      'assert(c.check() == 0)',
      'assert(p.sum_ints(1, 2, 3, 4) == 10)',
      'assert(p.join_strs("a", "b", "c") == "abc")',
      'local a = p.Acc.new(5)',
      'assert(a:sumv(p.Num.new(10), p.Num.new(27)) == 42 and a:sumv() == 5)',
    ].join('\n'), `${soDir};${sdkPack}`);

    // L1365 + L1398: incompatible used signature abort & missing compatibility symbol abort
    buildSo('compat_p', 'function get(): integer return 42 end\n');
    buildSo('compat_c', 'local p = import "compat_p"\nfunction run(): integer return p.get() end\n');
    assertLua('assert(require("compat_c").run() == 42)', `${soDir};${sdkPack}`);
    buildSo('compat_p', 'function get(): string return "changed" end\n');
    assertLua('local ok, e = pcall(require, "compat_c"); assert(not ok and tostring(e):find("Titan module \'compat_p\' has incompatible member \'get\'", 1, true), tostring(e))', `${soDir};${sdkPack}`);

    write('notype/notype_p.c', 'typedef struct lua_State lua_State;\nextern const char *lua_pushstring(lua_State *L, const char *s);\nconst char *compat_p_abi_value(void) { return "3"; }\nint compat_p_abi(lua_State *L) { lua_pushstring(L, "3"); return 1; }\n');
    compileSharedC('notype/notype_p.c', 'so-bin/compat_p.so');
    assertLua('local ok, e = pcall(require, "compat_c"); assert(not ok)', `${soDir};${sdkPack}`);
  }],
]);

console.log('PASS: Batch 7B CLI & ABI 3 runtime regressions (multi-module libraries, grouping, runtime searcher, provider composition, static containers, .so imports)');
