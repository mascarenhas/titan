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
const objcopy = join(bindir, 'llvm-objcopy');
const resources = execFileSync(clang, ['-print-resource-dir'], { encoding: 'utf8' }).trim();
const DEPTH_PROBE = [
  'local function depth()',
  '  local n = 2',
  '  while debug.getinfo(n) do n = n + 1 end',
  '  return n',
  'end',
  'local slow_g = function(q) local r = q() return r end',
  '',
].join('\n');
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

function compileCExe(relSrc, relOut, extraArgs = []) {
  const src = join(root, relSrc);
  const out = join(root, relOut);
  mkdirSync(dirname(out), { recursive: true });
  execFileSync(clang, [src, '-o', out, ...extraArgs], { stdio: 'pipe' });
  return out;
}

function makeArgLogger(relScript, realTool, logFile, failOnMatch = null) {
  const script = join(root, relScript);
  mkdirSync(dirname(script), { recursive: true });
  const failBlock = failOnMatch
    ? `case "$*" in *${failOnMatch}*) exit 86 ;; esac\n`
    : '';
  writeFileSync(script, [
    '#!/bin/sh',
    `printf '%s\\n' "$*" >> ${JSON.stringify(logFile)}`,
    failBlock + `exec ${JSON.stringify(realTool)} "$@"`,
    '',
  ].join('\n'));
  chmodSync(script, 0o755);
  return script;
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

    // L961, L975, L1123: independent state, folder contributor alias, shared Array
    assertLua([
      'local l = require "pkg.left"',
      'local r = require "pkg.right"',
      'local f = require "pkg.fold"',
      'assert(l.bump() == 1 and r.bump() == 11 and l.bump() == 2 and r.bump() == 12)',
      'assert(f.both() == 3 and f.bump() == 3)',
      'assert(r.relay_array() == 5)',
    ].join('\n'), `${mm1};${sdkPack}`);

    // L1179: backtrace after loading warmup DSO, then loading a new multi-module DSO
    write('warm/warmup.titan', 'function boom(): integer raise "warm" end\n');
    write('warm/probe/right.titan', 'function boom(): integer raise "boom" end\n');
    write('warm/probe/left.titan', 'local r = import "probe.right"\nfunction run(): integer return r.boom() + 1 end\n');
    const warmOut = join(root, 'out-warm');
    runCli(['-t', 'warm', '-o', warmOut, 'warmup'], 0);
    runCli(['-t', 'warm', '-o', warmOut, 'probe.left', 'probe.right'], 0);
    assertLua([
      'local ok1, e1 = pcall(require("warmup").boom)',
      'assert(not ok1 and e1 == "warm", tostring(e1))',
      'local first = titan.backtrace()',
      'assert(first:find("in warmup.boom", 1, true), first)',
      'local ok2, e2 = pcall(require("probe.left").run)',
      'assert(not ok2 and e2 == "boom", tostring(e2))',
      'local second = titan.backtrace()',
      'assert(second:find("right.titan:%d+: in probe.right.boom"), second)',
      'assert(second:find("left.titan:%d+: in probe.left.run"), second)',
      'assert(not second:find("warmup", 1, true), second)',
    ].join('\n'), `${warmOut};${sdkPack}`);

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

    // L1324: rich APIs and four-module exact + adjusted Interface topology in one provider (dynamic + static)
    write('shape/shape/api.titan', [
      'interface Incrementer function add(delta: integer): integer end',
      'interface Dynamic function convert(input: value): value end',
      '',
    ].join('\n'));
    write('shape/shape/provider.titan', [
      'record Foo n: integer end',
      'function Foo.make(n: integer): Foo return Foo.new(n) end',
      'function Foo:plus(d: integer): integer return self.n + d end',
      'function Foo:add(d: integer): integer return self.n + d end',
      'function Foo:convert(input: integer): integer return self.n + input end',
      '',
    ].join('\n'));
    write('shape/shape/consumer.titan', [
      'local api = import "shape.api"',
      'function run_exact(inc: api.Incrementer, d: integer): integer return inc:add(d) end',
      'function run_adjusted(dyn: api.Dynamic, v: value): integer return dyn:convert(v) as integer end',
      '',
    ].join('\n'));
    write('shape/shape/facade.titan', [
      'local prov = import "shape.provider"',
      'local cons = import "shape.consumer"',
      'type Foo = prov.Foo',
      'function make(n: integer): Foo return prov.Foo.make(n) end',
      'function interface_exact(n: integer): integer return cons.run_exact(make(n), 2) end',
      'function interface_adjusted(n: integer): integer return cons.run_adjusted(make(n), 20 as value) end',
      '',
    ].join('\n'));
    const shapeOut = join(root, 'out-shape');
    runCli(['-t', 'shape', '-o', shapeOut, 'shape.api', 'shape.consumer', 'shape.provider', 'shape.facade'], 0);
    assert(existsSync(join(shapeOut, 'shape.so')) && existsSync(join(shapeOut, 'shape.a')));
    assert(!existsSync(join(shapeOut, 'shape/facade.so')) && !existsSync(join(shapeOut, 'shape/provider.a')));
    write('shape-cons/consumer.titan', [
      'local facade = import "shape.facade"',
      'function run(): integer',
      '  local foo: facade.Foo = facade.make(40)',
      '  local plus: function(integer): integer = foo:plus',
      '  return foo:plus(1) + plus(2) + facade.interface_exact(40) + facade.interface_adjusted(20)',
      'end',
      '',
    ].join('\n'));
    const shapeConsOut = join(root, 'out-shape-cons');
    runCli(['--binary-root', shapeOut, '-t', 'shape-cons', '-o', shapeConsOut, 'consumer'], 0);
    assertLua('assert(require("consumer").run() == 165 and require("shape.facade").interface_exact(40) == 42 and require("shape.facade").interface_adjusted(20) == 40)', `${shapeConsOut};${shapeOut};${sdkPack}`);
    write('shape-app/shape_app.titan', 'local f = import "shape.facade"\nfunction main(_: {string}): integer return (f.interface_exact(40) == 42 and f.interface_adjusted(20) == 40) and 0 or 1 end\n');
    const shapeStatOut = join(root, 'out-shape-stat');
    runCli(['--static', '--binary-root', shapeOut, '-t', 'shape-app', '-o', shapeStatOut, 'shape_app'], 0);
    runExe(join(shapeStatOut, 'shape_app'), [], 0, { TITAN_PATH_0_7: '' });

    // L1467: exact + adjusted 4-module Interface across SEPARATE exact providers (api.a, provider.a, consumer.a, bridge)
    write('sep-if/exact_iface/api.titan', 'interface Incrementer function add(delta: integer): integer end\ninterface Dynamic function convert(input: value): value end\n');
    write('sep-if/exact_iface/provider.titan', 'record Box n: integer end\nfunction Box:add(d: integer): integer return self.n + d end\nfunction Box:convert(input: integer): integer return self.n + input end\n');
    const sepIfOut = join(root, 'out-sep-if');
    runCli(['-t', 'sep-if', '-o', sepIfOut, 'exact_iface.api'], 0);
    runCli(['-t', 'sep-if', '-o', sepIfOut, 'exact_iface.provider'], 0);
    write('sep-if-c/exact_iface/consumer.titan', 'local api = import "exact_iface.api"\nfunction apply(i: api.Incrementer, d: api.Dynamic): integer return i:add(2) + (d:convert(10 as value) as integer) end\n');
    runCli(['--binary-root', sepIfOut, '-t', 'sep-if-c', '-o', sepIfOut, 'exact_iface.consumer'], 0);
    write('sep-if-b/exact_iface/bridge.titan', 'local p = import "exact_iface.provider"\nlocal c = import "exact_iface.consumer"\nfunction main(_: {string}): integer local b = p.Box.new(15); return c.apply(b, b) end\n');
    const sepBridgeOut = join(root, 'out-sep-bridge');
    runCli(['--static', '--binary-root', sepIfOut, '-t', 'sep-if-b', '-o', sepBridgeOut, 'exact_iface.bridge'], 0);
    runExe(join(sepBridgeOut, 'exact_iface/bridge'), [], 42, { TITAN_PATH_0_7: '' });

    // L1569: distinguishable DSO (11) vs archive (22) vs source fallback (33), strict --static refusal on DSO-only, hidden-DSO
    write('ch-dyn/choice/api.titan', 'function get(): integer return 11 end\n');
    write('ch-stat/choice/api.titan', 'function get(): integer return 22 end\n');
    const chDyn = join(root, 'out-ch-dyn');
    const chStat = join(root, 'out-ch-stat');
    runCli(['-t', 'ch-dyn', '-o', chDyn, 'choice.api'], 0);
    runCli(['-t', 'ch-stat', '-o', chStat, 'choice.api'], 0);
    const chMix = join(root, 'out-ch-mix');
    mkdirSync(join(chMix, 'choice'), { recursive: true });
    copyFileSync(join(chDyn, 'choice/api.so'), join(chMix, 'choice/api.so'));
    copyFileSync(join(chStat, 'choice/api.a'), join(chMix, 'choice/api.a'));
    write('ch-app/check.titan', 'local dep = import "choice.api"\nfunction main(_: {string}): integer return dep.get() end\n');
    const chDef = join(root, 'out-ch-def');
    runCli(['--binary-root', chMix, '-t', 'ch-app', '-o', chDef, 'check'], 0);
    runExe(join(chDef, 'check'), [], 11, { TITAN_PATH_0_7: `${chMix};${sdkPack}` });
    const chSt = join(root, 'out-ch-st');
    runCli(['--static', '--binary-root', chMix, '-t', 'ch-app', '-o', chSt, 'check'], 0);
    rmSync(join(chMix, 'choice/api.so'));
    runExe(join(chSt, 'check'), [], 22, { TITAN_PATH_0_7: '' });
    // Strict static refuses DSO-only
    copyFileSync(join(chDyn, 'choice/api.so'), join(chMix, 'choice/api.so'));
    rmSync(join(chMix, 'choice/api.a'));
    const chStFail = runCli(['--static', '--binary-root', chMix, '-t', 'ch-app', '-o', join(root, 'out-ch-stfail'), 'check'], 1);
    assert.match(chStFail.stderr, /choice\.api/);
    // Default falls back to archive when DSO absent
    copyFileSync(join(chStat, 'choice/api.a'), join(chMix, 'choice/api.a'));
    rmSync(join(chMix, 'choice/api.so'));
    const chArcFall = join(root, 'out-ch-arcfall');
    runCli(['--binary-root', chMix, '-t', 'ch-app', '-o', chArcFall, 'check'], 0);
    runExe(join(chArcFall, 'check'), [], 22, { TITAN_PATH_0_7: '' });
    // Source fallback (33) when both native formats absent
    rmSync(join(chMix, 'choice/api.a'));
    write('ch-app/choice/api.titan', 'function get(): integer return 33 end\n');
    const chSrcFall = join(root, 'out-ch-srcfall');
    runCli(['--binary-root', chMix, '-t', 'ch-app', '-o', chSrcFall, 'check'], 0);
    runExe(join(chSrcFall, 'check'), [], 33, { TITAN_PATH_0_7: '' });

    // L1674: separate provider memberships (base.so/a + bundle.so/a) consumed statically with hidden DSOs
    write('pm-a/base/owner.titan', 'record Box n: integer end\nfunction make(n: integer): Box return Box.new(n) end\n');
    write('pm-a/base/facade.titan', 'local o = import "base.owner"\ntype Box = o.Box\nfunction get(): integer local mk: function(integer): Box = Box.new; return mk(40).n end\n');
    const pmA = join(root, 'out-pm-a');
    runCli(['-t', 'pm-a', '-o', pmA, 'base.owner', 'base.facade'], 0);
    write('pm-b/bundle/impl.titan', 'local f = import "base.facade"\ntype Box = f.Box\nfunction get(): integer return f.get() + 2 end\n');
    write('pm-b/bundle/peer.titan', 'function peer(): integer return 1 end\n');
    const pmB = join(root, 'out-pm-b');
    runCli(['--binary-root', pmA, '-t', 'pm-b', '-o', pmB, 'bundle.impl', 'bundle.peer'], 0);
    write('pm-app/app.titan', 'local b = import "bundle.impl"\nfunction main(_: {string}): integer return b.get() end\n');
    const pmApp = join(root, 'out-pm-app');
    runCli(['--static', '--binary-root', pmB, '--binary-root', pmA, '-t', 'pm-app', '-o', pmApp, 'app'], 0);
    runExe(join(pmApp, 'app'), [], 42, { TITAN_PATH_0_7: '' });

    // L2030 + L2097: unused archive members unextracted; ordered leading-dash + direct -X in library;
    // leading-dash + direct + archive -X in program; -X archive refused on libraries; metadata refusal
    write('xpay/live.c', 'int x_live_val(void) { return 17; }\n');
    write('xpay/-leading.c', 'int x_leading_val(void) { return 23; }\n');
    write('xpay/archived.c', 'int x_archived_val(void) { return 2; }\n');
    write('xpay/dead.c', 'extern int missing_never_called_sym(void);\nint x_dead_fn(void) { return missing_never_called_sym(); }\n');
    write('xpay/x.h', 'int x_live_val(void); int x_leading_val(void); int x_archived_val(void);\n');
    const liveO = compileC('xpay/live.c', 'xpay/live.o');
    const leadO = compileC('xpay/-leading.c', 'xpay/-leading.o');
    const archO = compileC('xpay/archived.c', 'xpay/archived.o');
    const deadO = compileC('xpay/dead.c', 'xpay/dead.o');
    const payArc = makeArchive('xpay/libpay.a', [archO, deadO]);
    write('xpay/mod.titan', 'foreign import "x.h"\nfunction val(): integer return (ffi.x_live_val() as integer) + (ffi.x_leading_val() as integer) end\n');
    write('xpay/app.titan', 'foreign import "x.h"\nlocal m = import "mod"\nfunction main(_: {string}): integer return m.val() + (ffi.x_archived_val() as integer) end\n');
    const xLog = join(root, 'xpay-link.log');
    const xClang = makeArgLogger('xpay-clang.sh', clang, xLog);
    const xOut = join(root, 'out-xpay');
    runCli(['-I', join(root, 'xpay'), '-t', '.', '-o', xOut, 'mod', '--extra-object=-leading.o', liveO], 0, { TITAN_CLANG: xClang }, join(root, 'xpay'));
    const xLinkLine = readFileSync(xLog, 'utf8').split('\n').find((l) => l.includes('-shared'));
    assert(xLinkLine, 'expected library link line');
    assert(xLinkLine.indexOf('-leading.o') > 0 && xLinkLine.indexOf('-leading.o') < xLinkLine.indexOf('live.o'), xLinkLine);
    for (const outBin of [join(xOut, 'mod.so'), join(xOut, 'mod.a')]) {
      const syms = execFileSync(nm, ['--defined-only', outBin], { encoding: 'utf8' });
      assert(syms.includes('x_leading_val') && syms.includes('x_live_val'), syms);
    }
    assertLua('assert(require("mod").val() == 40)', `${xOut};${sdkPack}`);
    // 0.7 library builds reject -X .a (archives require --provider-support)
    const libArcRej = runCli(['-I', join(root, 'xpay'), '-t', 'xpay', '-o', join(root, 'out-xpay-libarc'), 'mod', '-X', payArc], 1);
    assert.match(libArcRej.stderr, /library builds accept only object files/);
    // Program builds accept leading-dash + direct + archive -X in exact user order without extracting unused dead.o
    const xAppLog = join(root, 'xpay-app-link.log');
    const xAppClang = makeArgLogger('xpay-app-clang.sh', clang, xAppLog);
    const xApp = join(root, 'out-xpay-app');
    runCli(['--static', '-I', join(root, 'xpay'), '-t', '.', '-o', xApp, 'app', '--extra-object=-leading.o', liveO, payArc], 0, { TITAN_CLANG: xAppClang }, join(root, 'xpay'));
    const appLinkLine = readFileSync(xAppLog, 'utf8').split('\n').find((l) => l.includes('live.o')) || '';
    const pLead = appLinkLine.indexOf('-leading.o');
    const pLive = appLinkLine.indexOf('live.o');
    const pArc = appLinkLine.indexOf('libpay.a');
    assert(pLead > 0 && pLead < pLive && pLive < pArc, appLinkLine);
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

    // L2658 + B1: cross-family linked symbol collisions (abi, abi_value, source_owner, ttmd) before worker emission
    write('pre4/luaopen/bundle/foo.titan', 'function probe(): integer return 2 end\n');
    write('pre4/bundle/left.titan', 'local other = import "luaopen.bundle.foo"\nfunction probe(): integer return other.probe() end\n');
    for (const suf of ['abi', 'abi_value', 'source_owner', 'ttmd']) {
      write(`pre4/bundle/foo_${suf}.titan`, 'function probe(): integer return 1 end\n');
    }
    const preWorkerLog = join(root, 'pre-worker.log');
    const preWorker = makeArgLogger('pre-worker.sh', resolve(llvmWorker), preWorkerLog);
    for (const suf of ['abi', 'abi_value', 'source_owner', 'ttmd']) {
      const pX = join(root, `out-pre-${suf}`);
      const rX = runCli(['-t', 'pre4', '-o', pX, 'bundle.left', `bundle.foo_${suf}`], 1, { TITAN_LLVM_WORKER: preWorker });
      assert.match(rX.stderr, new RegExp(`luaopen_bundle_foo_${suf}`));
      assert(!existsSync(join(pX, 'bundle/left.o')) && !existsSync(join(pX, 'luaopen/bundle/foo.o')));
    }
    assert(!existsSync(preWorkerLog), 'preflight collision must reject before spawning llvm-worker');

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

    // L2685 + L2699: leaves authored .lua ADJACENT to published owned/item.so; publishes titan.so without luaopen_titan
    const ownedOut = join(root, 'out-owned');
    write('owned-src/owned/item.titan', 'function probe(): integer return 1 end\n');
    mkdirSync(join(ownedOut, 'owned'), { recursive: true });
    writeFileSync(join(ownedOut, 'owned/item.lua'), "return 'user file'\n");
    runCli(['-t', 'owned-src', '-o', ownedOut, 'owned.item'], 0);
    assert(existsSync(join(ownedOut, 'owned/item.so')) && existsSync(join(ownedOut, 'owned/item.a')));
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

    // L460: failed ar AND failed DSO link (after ar succeeds) preserve prior pkg.so/pkg.a bytes + backdated mtimes & leave zero stage dirs
    const pSoBytes = readFileSync(join(pipeOut, 'pkg.so'));
    const pABytes = readFileSync(join(pipeOut, 'pkg.a'));
    const pSoM = backdate(join(pipeOut, 'pkg.so'));
    const pAM = backdate(join(pipeOut, 'pkg.a'));
    const failAr = join(root, 'fail-ar.sh');
    writeFileSync(failAr, '#!/bin/sh\nexit 86\n');
    chmodSync(failAr, 0o755);
    write('pipe/pkg/left.titan', 'function answer(): integer return 99 end\n');
    const arFailRes = runCli(['-t', 'pipe', '-o', pipeOut, 'pkg.left', 'pkg.b-c'], 1, { TITAN_AR: failAr });
    assert.match(arFailRes.stderr, /status 86|failed/);
    assert.deepEqual(readFileSync(join(pipeOut, 'pkg.so')), pSoBytes);
    assert.deepEqual(readFileSync(join(pipeOut, 'pkg.a')), pABytes);
    assert.equal(statSync(join(pipeOut, 'pkg.so')).mtimeMs, pSoM);
    assert.equal(statSync(join(pipeOut, 'pkg.a')).mtimeMs, pAM);
    assert.deepEqual(readdirSync(pipeOut).filter(n => n.startsWith('.titan-stage-')), []);

    // Now let ar SUCCEED and fail the subsequent DSO clang link (exit 86)
    const arRanLog = join(root, 'pipe-ar-ran.log');
    const logAr = makeArgLogger('pipe-log-ar.sh', ar, arRanLog);
    const failDsoClang = makeArgLogger('pipe-fail-dso.sh', clang, join(root, 'pipe-dso-ran.log'), '-shared');
    const dsoFailRes = runCli(['-t', 'pipe', '-o', pipeOut, 'pkg.left', 'pkg.b-c'], 1, { TITAN_AR: logAr, TITAN_CLANG: failDsoClang });
    assert(existsSync(arRanLog) && readFileSync(arRanLog, 'utf8').includes('rcsD'), 'expected ar to succeed before DSO link failed');
    assert.match(dsoFailRes.stderr, /status 86|failed/);
    assert.deepEqual(readFileSync(join(pipeOut, 'pkg.so')), pSoBytes);
    assert.deepEqual(readFileSync(join(pipeOut, 'pkg.a')), pABytes);
    assert.equal(statSync(join(pipeOut, 'pkg.so')).mtimeMs, pSoM);
    assert.equal(statSync(join(pipeOut, 'pkg.a')).mtimeMs, pAM);
    assert.deepEqual(readdirSync(pipeOut).filter(n => n.startsWith('.titan-stage-')), []);

    // Publication boundary rollback: replace pkg.so with a directory after link succeeds so Transaction:publish
    // installs pkg/left.o + pkg.a, hits OutputKind on pkg.so, and rolls back pkg.a + pkg/left.o cleanly!
    const rbOut = join(root, 'out-pipe-rb');
    write('pipe/pkg/left.titan', 'function answer(): integer return 10 end\n');
    runCli(['-t', 'pipe', '-o', rbOut, 'pkg.left', 'pkg.b-c'], 0);
    const rbABytes = readFileSync(join(rbOut, 'pkg.a'));
    const rbObjBytes = readFileSync(join(rbOut, 'pkg/left.o'));
    const rbSoDir = join(rbOut, 'pkg.so');
    const flipClang = join(root, 'pipe-flip-so.sh');
    writeFileSync(flipClang, [
      '#!/bin/sh',
      `${JSON.stringify(clang)} "$@"`,
      'rc=$?',
      `case "$*" in *-shared*) rm -f ${JSON.stringify(rbSoDir)} && mkdir -p ${JSON.stringify(rbSoDir)} ;; esac`,
      'exit $rc',
      '',
    ].join('\n'));
    chmodSync(flipClang, 0o755);
    write('pipe/pkg/left.titan', 'function answer(): integer return 77 end\n');
    const rbRes = runCli(['-t', 'pipe', '-o', rbOut, 'pkg.left', 'pkg.b-c'], 1, { TITAN_CLANG: flipClang });
    assert.match(rbRes.stderr, /cannot replace non-regular output/);
    assert.deepEqual(readFileSync(join(rbOut, 'pkg.a')), rbABytes, 'publish rollback must restore prior pkg.a');
    assert.deepEqual(readFileSync(join(rbOut, 'pkg/left.o')), rbObjBytes, 'publish rollback must restore prior pkg/left.o');
    assert.deepEqual(readdirSync(rbOut).filter(n => n.startsWith('.titan-stage-')), []);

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
    const itemSrc = (n, uniqueMember = '') => [
      'local hits = 0',
      `function origin(): integer return ${n} end`,
      'function bump(): integer hits = hits + 1 return hits end',
      'function push_val(a: {integer}): integer a[#a + 1] = origin() return #a end',
      uniqueMember,
      '',
    ].join('\n');

    write('p1/search/item.titan', itemSrc(1, 'function only_exact1(): integer return 101 end'));
    const exact1 = join(root, 'p-exact1');
    runCli(['-t', 'p1', '-o', exact1, 'search.item'], 0);

    write('p2/search/item.titan', itemSrc(2, 'function only_exact2(): integer return 202 end'));
    const exact2 = join(root, 'p-exact2');
    runCli(['-t', 'p2', '-o', exact2, 'search.item'], 0);

    write('p3/search/item.titan', itemSrc(3, 'function only_bundle(): integer return 303 end'));
    write('p3/search/peer.titan', 'function marker(): integer return 33 end\n');
    const bundle = join(root, 'p-bundle');
    runCli(['-t', 'p3', '-o', bundle, 'search.item', 'search.peer'], 0);

    write('p4/search/other.titan', 'function marker(): integer return 44 end\n');
    write('p4/search/other2.titan', 'function marker(): integer return 45 end\n');
    const other = join(root, 'p-other');
    runCli(['-t', 'p4', '-o', other, 'search.other', 'search.other2'], 0);

    // L135, L160, L207: compile-time provider selection proved via provider-unique members!
    write('pcons/search_consumer.titan', [
      'local item = import "search.item"',
      'function origin(): integer return item.origin() end',
      'function bump_item(): integer return item.bump() end',
      'function arr_check(): integer local a: {integer} = {10}; item.push_val(a); return a[1] + a[2] end',
      'function tag(): integer return item.only_exact1() end',
      '',
    ].join('\n'));
    const cons1 = join(root, 'p-cons1');
    runCli(['--binary-root', exact1, '--binary-root', exact2, '-t', 'pcons', '-o', cons1, 'search_consumer'], 0);
    // Negative control: reversing root order fails compile because exact2 lacks only_exact1!
    runCli(['--binary-root', exact2, '--binary-root', exact1, '-t', 'pcons', '-o', join(root, 'p-cons1-neg'), 'search_consumer'], 1);
    assertLua('local c = require "search_consumer"; assert(c.origin() == 1 and c.tag() == 101 and c.arr_check() == 11)', `${cons1};${exact1};${exact2};${sdkPack}`);

    write('pcons-b/search_bundle_consumer.titan', 'local item = import "search.item"\nfunction tag(): integer return item.only_bundle() + item.origin() end\n');
    const consBundle = join(root, 'p-cons-b');
    runCli(['--binary-root', bundle, '--binary-root', exact2, '-t', 'pcons-b', '-o', consBundle, 'search_bundle_consumer'], 0);
    // Negative control: exact2 before bundle lacks only_bundle -> compile refusal
    runCli(['--binary-root', exact2, '--binary-root', bundle, '-t', 'pcons-b', '-o', join(root, 'p-cons-b-neg'), 'search_bundle_consumer'], 1);
    assertLua('assert(require("search_bundle_consumer").tag() == 306)', `${consBundle};${bundle};${sdkPack}`);

    // L160: occupancy skips root holding unrelated search.so (other) and finds exact1 (with only_exact1)
    const consShadow = join(root, 'p-cons-shadow');
    runCli(['--binary-root', other, '--binary-root', exact1, '-t', 'pcons', '-o', consShadow, 'search_consumer'], 0);
    assertLua('local c = require "search_consumer"; assert(c.origin() == 1 and c.tag() == 101)', `${consShadow};${other};${exact1};${sdkPack}`);

    // L272: native and strict entries from a selected provider (DEPTH_PROBE + 2.0 coercive Lua vs strict Titan)
    write('p272/staticentry/api.titan', [
      'function probe(p: function(): integer): integer return p() end',
      'function boundary(x: integer): value if x == 3 then return 2.0 end return x end',
      '',
    ].join('\n'));
    const p272Out = join(root, 'p-272');
    runCli(['-t', 'p272', '-o', p272Out, 'staticentry.api'], 0);
    write('p272-c/static_entry_consumer.titan', [
      'local provider = import "staticentry.api"',
      'function direct_depth(p: function(): integer): integer return provider.probe(p) end',
      'function exact_depth(p: function(): integer): integer local f: function(function(): integer): integer = provider.probe; return f(p) end',
      'function strict_result(): integer local f: function(integer): integer = provider.boundary; return f(3) end',
      'function strict_argument(x: value): value local f: function(value): value = provider.boundary; return f(x) end',
      'function boundary_function(): function(integer): value return provider.boundary end',
      '',
    ].join('\n'));
    const p272Cons = join(root, 'p-272-cons');
    runCli(['--binary-root', p272Out, '-t', 'p272-c', '-o', p272Cons, 'static_entry_consumer'], 0);
    assertLua(DEPTH_PROBE + [
      'local consumer = require "static_entry_consumer"',
      'local dd = consumer.direct_depth(depth)',
      'local ed = consumer.exact_depth(depth)',
      'assert(dd == ed, ("direct=%s exact=%s"):format(dd, ed))',
      'local b = consumer.boundary_function()',
      'assert(b == consumer.boundary_function())',
      'assert(math.type(b(2.0)) == "integer" and b(2.0) == 2)',
      'local ok1, e1 = pcall(consumer.strict_result)',
      'assert(not ok1 and tostring(e1):find("expected integer", 1, true), tostring(e1))',
      'local ok2, e2 = pcall(consumer.strict_argument, 2.0)',
      'assert(not ok2 and tostring(e2):find("expected integer", 1, true), tostring(e2))',
    ].join('\n'), `${p272Cons};${p272Out};${sdkPack}`);

    // L365: union closure slots interleaved with private variant across a prefix provider
    write('p365/prefix/messages.titan', [
      'record Delta x: float; y: float end',
      'union Message quit() local hidden(integer) move(Delta) end',
      'function Message:total(): float',
      '  case self',
      '  when move(delta) then return delta.x + delta.y',
      '  when quit() then return 0.0',
      '  else return -1.0',
      '  end',
      'end',
      'function hidden_message(): Message return Message.hidden(7) end',
      '',
    ].join('\n'));
    write('p365/prefix/peer.titan', 'function ok(): integer return 1 end\n');
    const p365Out = join(root, 'p-365');
    runCli(['-t', 'p365', '-o', p365Out, 'prefix.messages', 'prefix.peer'], 0);
    assert(existsSync(join(p365Out, 'prefix.so')));
    write('p365-c/union_prefix_consumer.titan', [
      'local msg = import "prefix.messages"',
      'function check(): integer',
      '  local m1 = msg.Message.move(msg.Delta.new(12.5, 29.5))',
      '  local m2 = msg.Message.quit()',
      '  local m3 = msg.hidden_message()',
      '  local mv: function(msg.Delta): msg.Message = msg.Message.move',
      '  local qt: function(): msg.Message = msg.Message.quit',
      '  local m4 = mv(msg.Delta.new(1.0, 2.0))',
      '  local m5 = qt()',
      '  if m1:total() ~= 42.0 or m2:total() ~= 0.0 or m3:total() ~= -1.0 or m4:total() ~= 3.0 or m5:total() ~= 0.0 then return 1 end',
      '  return 0',
      'end',
      '',
    ].join('\n'));
    const p365Cons = join(root, 'p-365-cons');
    runCli(['--binary-root', p365Out, '-t', 'p365-c', '-o', p365Cons, 'union_prefix_consumer'], 0);
    assertLua('assert(require("union_prefix_consumer").check() == 0)', `${p365Cons};${p365Out};${sdkPack}`);

    // L615: root-major, shallow-to-exact, occupancy, empty entries — verify BOTH value AND loader data path!
    const both = join(root, 'p-both');
    mkdirSync(join(both, 'search'), { recursive: true });
    copyFileSync(join(bundle, 'search.so'), join(both, 'search.so'));
    copyFileSync(join(exact2, 'search/item.so'), join(both, 'search/item.so'));
    assertLua('local m, p = require("search.item"); assert(m.origin() == 2 and p:find("p-exact2/search/item.so", 1, true), tostring(p))', `${exact2};${exact1}`);
    assertLua('local m, p = require("search.item"); assert(m.origin() == 1 and p:find("p-exact1/search/item.so", 1, true), tostring(p))', `${exact1};${exact2}`);
    assertLua('local m, p = require("search.item"); assert(m.origin() == 1 and p:find("p-exact1/search/item.so", 1, true), tostring(p))', `${exact1};${bundle}`);
    assertLua('local m, p = require("search.item"); assert(m.origin() == 3 and p:find("p-bundle/search.so", 1, true), tostring(p))', `${bundle};${exact1}`);
    assertLua('local m, p = require("search.item"); assert(m.origin() == 3 and p:find("p-both/search.so", 1, true), tostring(p))', both);
    assertLua('local m, p = require("search.item"); assert(m.origin() == 1 and p:find("p-exact1/search/item.so", 1, true), tostring(p))', `${other};${bundle};${exact1}`);
    assertLua('local m, p = require("search.item"); assert(m.origin() == 1 and p:find("p-exact1/search/item.so", 1, true), tostring(p))', `;${exact1};`);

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
    // L1021: compiled native C TITANC binary probed once per state, plus cannot-start error distinct from ordinary miss
    const probeCSrc = [
      '#include <stdio.h>',
      '#include <stdlib.h>',
      '#include <string.h>',
      'int main(int argc, char **argv) {',
      '  const char *log = getenv("TITAN_PROBE_LOG");',
      '  const char *root = getenv("TITAN_PROBE_ROOT");',
      '  if (argc != 2 || strcmp(argv[1], "--print-root") != 0) return 2;',
      '  if (!log || !root) return 3;',
      '  FILE *f = fopen(log, "ab");',
      '  if (!f) return 4;',
      '  fputs("probe\\n", f); fclose(f);',
      '  printf("%s\\n", root);',
      '  return 0;',
      '}',
      '',
    ].join('\n');
    write('probe-bin/probe.c', probeCSrc);
    const nativeProbeBin = compileCExe('probe-bin/probe.c', 'probe-bin/titanc-probe');
    const nativeProbeLog = join(root, 'probe-bin/program-probe.log');
    assertLua([
      'local item, prov = require "search.item"',
      'assert(item.origin() == 2 and prov:find("lib/titan/0.7", 1, true), tostring(prov))',
      'assert(not pcall(require, "search.missing"))',
      'local ok, msg = pcall(require, "search.other_missing")',
      'assert(not ok and not tostring(msg):find("no Titan SDK fallback", 1, true), tostring(msg))',
    ].join('\n'), `${other};;`, { TITANC: nativeProbeBin, TITAN_PROBE_LOG: nativeProbeLog, TITAN_PROBE_ROOT: fakeSdk, TITAN_ROOT: '' });
    assert.equal(readFileSync(nativeProbeLog, 'utf8').trim().split('\n').length, 1, 'L1021 compiled TITANC must be probed once');
    const notAProg = write('probe-bin/not-a-program', 'not a program\n');
    assertLua(`local ok, msg = pcall(require, "search.item"); assert(not ok and tostring(msg):find("no Titan SDK fallback: cannot start " .. "'" .. ${JSON.stringify(notAProg)}, 1, true), tostring(msg))`,
      `${other};;`, { TITANC: notAProg, TITAN_ROOT: '' });

    // L1090: resolves default titanc AND bare TITANC through PATH entries only (never CWD)
    const pathProbeDir = join(root, 'path-probe-bin');
    compileCExe('probe-bin/probe.c', 'path-probe-bin/titanc');
    compileCExe('probe-bin/probe.c', 'path-probe-bin/titanc-path-probe');
    const pathLog1 = join(root, 'path-probe-1.log');
    const pathLog2 = join(root, 'path-probe-2.log');
    assertLua('local item = require "search.item"; assert(item.origin() == 2)', `${other};;`, {
      PATH: `${pathProbeDir}:/usr/bin:/bin`, TITAN_PROBE_LOG: pathLog1, TITAN_PROBE_ROOT: fakeSdk, TITAN_ROOT: '',
    });
    assert.equal(readFileSync(pathLog1, 'utf8').trim().split('\n').length, 1);
    assertLua('local item = require "search.item"; assert(item.origin() == 2)', `${other};;`, {
      PATH: `${pathProbeDir}:/usr/bin:/bin`, TITANC: 'titanc-path-probe', TITAN_PROBE_LOG: pathLog2, TITAN_PROBE_ROOT: fakeSdk, TITAN_ROOT: '',
    });
    assert.equal(readFileSync(pathLog2, 'utf8').trim().split('\n').length, 1);
    const cwdTrapLog = join(root, 'cwd-trap.log');
    assertLua('local ok = pcall(require, "search.missing"); assert(not ok)', `${other};;`, {
      PATH: '/usr/bin:/bin', TITANC: 'titanc-path-probe', TITAN_PROBE_LOG: cwdTrapLog, TITAN_PROBE_ROOT: fakeSdk, TITAN_ROOT: '',
    }, pathProbeDir);
    assert(!existsSync(cwdTrapLog), 'L1090 must resolve bare TITANC via PATH only, never CWD');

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
    // L214 --test runner sharing rx + stdlib Regex (assert test_comp actually ran!)
    write('lpc-rx-app/rx_test.titan', 'local rx = import "rx"\nlocal test = import "test"\nfunction test_comp(_: test.Context) local f? = rx.digits():match("ab42"); if not f then raise "no match" end test.assert(f:whole() == "42") end\n');
    const rxTest = join(root, 'lpc-rx-test');
    runCli(['--binary-root', rxPkg, '--test', '-t', 'lpc-rx-app', '-o', rxTest, 'rx_test'], 0);
    const rxTestRun = runExe(join(rxTest, 'rx_test'), ['-v'], 0, { TITAN_PATH_0_7: `${rxPkg};${sdkPack}` });
    assert(rxTestRun.stdout.includes('[       OK ] rx_test.test_comp'), rxTestRun.stdout);
    assert(rxTestRun.stdout.includes('[  PASSED  ] 1 test.'), rxTestRun.stdout);
    // L266 + L313: --static private stdlib without app importing string directly or DSO at runtime
    write('lpc-rx-app/priv_stat.titan', 'local rx = import "rx"\nfunction main(_: {string}): integer local f? = rx.digits():match("x99"); if not f then return 1 end return f:whole() == "99" and 0 or 2 end\n');
    const rxStat = join(root, 'lpc-rx-stat');
    runCli(['--static', '--binary-root', rxPkg, '-t', 'lpc-rx-app', '-o', rxStat, 'priv_stat'], 0);
    runExe(join(rxStat, 'priv_stat'), [], 0, { TITAN_PATH_0_7: '' });

    // L832: library re-exposing json/reflect SDK owners to BOTH a module-level callback consumer and a direct consumer
    write('lpc-web/web.titan', [
      'local json = import "json"',
      'record Context label: string; option: json.DecodeOption? end',
      'type Handler = function(Context)',
      'local handlers: {Handler} = {}',
      'function register(handler: Handler) handlers[#handlers + 1] = handler end',
      'function dispatch(label: string): string',
      '  local ctx = Context(label, nil)',
      '  for i = 1, #handlers do handlers[i](ctx) end',
      '  return ctx.label',
      'end',
      '',
    ].join('\n'));
    const webPkg = join(root, 'lpc-web-pkg');
    runCli(['--incremental', '-t', 'lpc-web', '-o', webPkg, 'web'], 0);
    const webObjM = backdate(join(webPkg, 'web.o'));
    runCli(['--incremental', '-t', 'lpc-web', '-o', webPkg, 'web'], 0);
    assert.equal(statSync(join(webPkg, 'web.o')).mtimeMs, webObjM, 'L832 web.o warm hit');
    write('lpc-web-app/app_modfn.titan', [
      'local web = import "web"',
      'local function hello(ctx: web.Context) ctx.label = ctx.label .. "!" end',
      'function main(_: {string}): integer web.register(hello); return web.dispatch("hi") == "hi!" and 0 or 1 end',
      '',
    ].join('\n'));
    write('lpc-web-app/app_json.titan', [
      'local json = import "json"',
      'local web = import "web"',
      'function main(_: {string}): integer',
      '  local ctx = web.Context("ok", json.DecodeOption.max_depth(32))',
      '  return (ctx.label == "ok" and ctx.option ~= nil) and 0 or 1',
      'end',
      '',
    ].join('\n'));
    const webModOut = join(root, 'lpc-web-modfn');
    runCli(['--binary-root', webPkg, '-t', 'lpc-web-app', '-o', webModOut, 'app_modfn'], 0);
    runExe(join(webModOut, 'app_modfn'), [], 0, { TITAN_PATH_0_7: `${webPkg};${sdkPack}` });
    const webJsonOut = join(root, 'lpc-web-json');
    runCli(['--binary-root', webPkg, '-t', 'lpc-web-app', '-o', webJsonOut, 'app_json'], 0);
    runExe(join(webJsonOut, 'app_json'), [], 0, { TITAN_PATH_0_7: `${webPkg};${sdkPack}` });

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
    // L440: non-overlapping default DSO fallback, split-brain DuplicateOwner refusal, and strict --static archive (41)
    write('l440-a/bundle/leaf.titan', 'function answer(): integer return 41 end\n');
    const l440Pkg = join(root, 'lpc-l440');
    runCli(['-t', 'l440-a', '-o', l440Pkg, 'bundle.leaf'], 0);
    write('l440-b/bridge.titan', 'local leaf = import "bundle.leaf"\nfunction answer(): integer return leaf.answer() end\n');
    runCli(['--binary-root', l440Pkg, '-t', 'l440-b', '-o', l440Pkg, 'bridge'], 0);
    write('l440-a2/bundle/leaf.titan', 'function answer(): integer return 42 end\n');
    write('l440-a2/bundle/live.titan', 'const offset = 1\n');
    runCli(['-t', 'l440-a2', '-o', l440Pkg, 'bundle.leaf', 'bundle.live'], 0);
    rmSync(join(l440Pkg, 'bridge.so'));
    rmSync(join(l440Pkg, 'bundle.so'));
    write('l440-app/check.titan', 'local bridge = import "bridge"\nlocal live = import "bundle.live"\nfunction main(_: {string}): integer return bridge.answer() - live.offset end\n');
    // Non-overlapping default DSO fallback: bridge.a imports leaf.so when bridge.so and leaf.a are absent -> exit 42
    renameSync(join(chPkg, 'bridge.so'), join(chPkg, 'bridge.so.bak'));
    renameSync(join(chPkg, 'leaf.a'), join(chPkg, 'leaf.a.bak'));
    const chMixOut = join(root, 'lpc-chain-mix');
    runCli(['--binary-root', chPkg, '-t', 'chain-u', '-o', chMixOut, 'use'], 0);
    runExe(join(chMixOut, 'use'), [], 42, { TITAN_PATH_0_7: `${chPkg};${sdkPack}` });
    renameSync(join(chPkg, 'bridge.so.bak'), join(chPkg, 'bridge.so'));
    renameSync(join(chPkg, 'leaf.a.bak'), join(chPkg, 'leaf.a'));
    // L440 split-brain case: 0.7 Providers:validate rejects independent DSO bundle/leaf.so colliding with selected bundle.a,
    // while --static resolves both bundle.live and bundle.leaf from bundle.a cleanly -> exit 41
    const l440Def = join(root, 'lpc-l440-def');
    const l440DefRes = runCli(['--binary-root', l440Pkg, '-t', 'l440-app', '-o', l440Def, 'check'], 1);
    assert.match(l440DefRes.stderr, /archive contains independently selected module 'bundle\.leaf'/);
    const l440Stat = join(root, 'lpc-l440-stat');
    runCli(['--static', '--binary-root', l440Pkg, '-t', 'l440-app', '-o', l440Stat, 'check'], 0);
    runExe(join(l440Stat, 'check'), [], 41, { TITAN_PATH_0_7: '' });

    // L673: --static library mode refused & missing paired .so refused for library build
    const statLib = runCli(['--static', '--binary-root', chPkg, '-t', 'chain-b', '-o', join(root, 'lpc-statlib'), 'bridge'], 1);
    assert.match(statLib.stderr, /--static is not a library-production mode/);
    renameSync(join(chPkg, 'leaf.so'), join(chPkg, 'leaf.so.bak'));
    const noDsoLib = runCli(['--binary-root', chPkg, '-t', 'chain-b', '-o', join(root, 'lpc-nodso'), 'bridge'], 1);
    assert.match(noDsoLib.stderr, /needs a shared provider/);
    renameSync(join(chPkg, 'leaf.so.bak'), join(chPkg, 'leaf.so'));

    // L477: dormant archive sibling whose exposed nominal owner is DELETED stays completely unneeded and unlinked
    write('dorm-own/d_own/owner.titan', ownerSrc(1));
    const dormPkg = join(root, 'lpc-dorm');
    runCli(['-t', 'dorm-own', '-o', dormPkg, 'd_own.owner'], 0);
    write('dorm/d/used.titan', 'function val(): integer return 42 end\n');
    write('dorm/d/dormant.titan', 'local o = import "d_own.owner"\nfunction make(): o.Item return o.next() end\n');
    runCli(['--binary-root', dormPkg, '-t', 'dorm', '-o', dormPkg, 'd.used', 'd.dormant'], 0);
    rmSync(join(dormPkg, 'd_own/owner.a'));
    rmSync(join(dormPkg, 'd_own/owner.so'));
    rmSync(join(dormPkg, 'd.so'));
    write('dorm-app/app.titan', 'local u = import "d.used"\nfunction main(_: {string}): integer return u.val() end\n');
    const dormOut = join(root, 'lpc-dorm-out');
    runCli(['--static', '--binary-root', dormPkg, '-t', 'dorm-app', '-o', dormOut, 'app'], 0);
    const dormSyms = execFileSync(nm, ['--defined-only', join(dormOut, 'app')], { encoding: 'utf8' });
    assert(!dormSyms.includes('d_dormant_init') && !dormSyms.includes('d_own_owner_init'), dormSyms);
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

    // L524: carried nominal owner in a grouped archive (dep.a = dep.owner + dep.api) shared across BOTH import orders
    // without app importing dep.owner directly, plus warm final-link-cert hit and separate unit contextual recovery
    write('c524-d/cdep/owner.titan', ownerSrc(1));
    write('c524-d/cdep/api.titan', 'local owner = import "cdep.owner"\nfunction next(): owner.Item return owner.next() end\n');
    const c524Pkg = join(root, 'lpc-c524-pkg');
    runCli(['-t', 'c524-d', '-o', c524Pkg, 'cdep.api', 'cdep.owner'], 0);
    write('c524-f/cfac.titan', 'local owner = import "cdep.owner"\nfunction make(): owner.Item return owner.next() end\n');
    runCli(['--binary-root', c524Pkg, '-t', 'c524-f', '-o', c524Pkg, 'cfac'], 0);
    for (const [mode, imports] of [
      ['facade_first', 'local facade = import "cfac"\nlocal api = import "cdep.api"\n'],
      ['owner_first', 'local api = import "cdep.api"\nlocal facade = import "cfac"\n'],
    ]) {
      write(`c524-app/${mode}.titan`, [
        imports,
        'function main(_: {string}): integer',
        '  local a = facade.make()',
        '  local b = api.next()',
        '  return (a.serial == 2 and a:code() == 41 and b.serial == 3 and b:code() == 42) and 0 or 1',
        'end',
        '',
      ].join('\n'));
      const outDir = join(root, `lpc-c524-${mode}`);
      runCli(['--static', '--incremental', '--binary-root', c524Pkg, '-t', 'c524-app', '-o', outDir, mode], 0);
      const exeM = backdate(join(outDir, mode));
      runCli(['--static', '--incremental', '--binary-root', c524Pkg, '-t', 'c524-app', '-o', outDir, mode], 0);
      assert.equal(statSync(join(outDir, mode)).mtimeMs, exeM, `L524 warm link hit for ${mode}`);
      runExe(join(outDir, mode), [], 0, { TITAN_PATH_0_7: '' });
    }
    write('c524-app/consume.titan', 'local facade = import "cfac"\nfunction check(): integer return facade.make():code() end\n');
    write('c524-app/separate.titan', 'local consume = import "consume"\nlocal api = import "cdep.api"\nfunction main(_: {string}): integer return (consume.check() == 41 and api.next().serial == 3) and 0 or 1 end\n');
    const c524Sep = join(root, 'lpc-c524-sep');
    runCli(['--static', '--incremental', '--binary-root', c524Pkg, '-t', 'c524-app', '-o', c524Sep, 'separate'], 0);
    const sepM = backdate(join(c524Sep, 'separate'));
    runCli(['--static', '--incremental', '--binary-root', c524Pkg, '-t', 'c524-app', '-o', c524Sep, 'separate'], 0);
    assert.equal(statSync(join(c524Sep, 'separate')).mtimeMs, sepM, 'L524 separate warm hit');
    runExe(join(c524Sep, 'separate'), [], 0, { TITAN_PATH_0_7: '' });

    // L903 + L641: carried owner across multi-hop facades (NO direct import of owner, grouped in multi-module archive),
    // warm proof certified, plus incompatible separately linked owner rejected before init
    write('car-co/co/owner.titan', ownerSrc(1));
    write('car-co/co/peer.titan', 'const peer = 1\n');
    const carPkg = join(root, 'lpc-car-pkg');
    runCli(['-t', 'car-co', '-o', carPkg, 'co.owner', 'co.peer'], 0);
    write('car-f1/f1.titan', 'local co = import "co.owner"\nfunction make(): co.Item return co.next() end\n');
    runCli(['--binary-root', carPkg, '-t', 'car-f1', '-o', carPkg, 'f1'], 0);
    write('car-f2/f2.titan', 'local f1 = import "f1"\nfunction make2(): integer return f1.make():code() end\n');
    runCli(['--binary-root', carPkg, '-t', 'car-f2', '-o', carPkg, 'f2'], 0);
    write('car-app/app.titan', 'local f2 = import "f2"\nfunction main(_: {string}): integer return f2.make2() end\n');
    const carOut = join(root, 'lpc-car-out');
    runCli(['--static', '--incremental', '--binary-root', carPkg, '-t', 'car-app', '-o', carOut, 'app'], 0);
    const carExeM = backdate(join(carOut, 'app'));
    runCli(['--static', '--incremental', '--binary-root', carPkg, '-t', 'car-app', '-o', carOut, 'app'], 0);
    assert.equal(statSync(join(carOut, 'app')).mtimeMs, carExeM, 'L903 warm link hit for carried multi-hop owner');
    runExe(join(carOut, 'app'), [], 41, { TITAN_PATH_0_7: '' });
    // L641: replace co.a with incompatible signature -> runtime compatibility check aborts before init
    write('car-bad/co/owner.titan', 'record Item serial: integer end\nfunction Item:code(): integer return self.serial end\nfunction next(label: string): Item return Item.new(#label) end\ndo raise "incompatible_init_ran" end\n');
    write('car-bad/co/peer.titan', 'const peer = 1\n');
    const carBad = join(root, 'lpc-car-bad');
    runCli(['-t', 'car-bad', '-o', carBad, 'co.owner', 'co.peer'], 0);
    copyFileSync(join(carBad, 'co.a'), join(carPkg, 'co.a'));
    runCli(['--static', '--incremental', '--binary-root', carPkg, '-t', 'car-app', '-o', carOut, 'app'], 0);
    const badRes = runExe(join(carOut, 'app'), [], null, { TITAN_PATH_0_7: '' });
    assert.notEqual(badRes.status, 0);
    assert.match(badRes.stderr + badRes.stdout, /Titan module 'co\.owner' has incompatible member 'next'/);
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

    // L1085 + L1151 + L1270 + L1339 + L1454: capture ACTUAL linker command args via forwarding clang wrapper!
    const clib = join(root, 'exp-clib');
    buildStaticCLib(clib, 'xa', [
      'int xb_mid(void);\nint xa_top(void) { return xb_mid() + 1; }\n',
      'int xa_leaf(void) { return 40; }\n',
    ]);
    buildStaticCLib(clib, 'xb', ['int xa_leaf(void);\nint xb_mid(void) { return xa_leaf() + 1; }\n']);
    write('exp-clib/x.h', 'int xa_top(void);\n');
    write('exp-src/cui.titan', 'foreign import "x.h"\nfunction answer(): integer return ffi.xa_top() as integer end\n');
    const expPkg = join(root, 'exp-pkg');
    const expLog1 = join(root, 'exp-l1085-dso.log');
    const expClang1 = makeArgLogger('exp-clang-1.sh', clang, expLog1);
    runCli(['-I', clib, '-L', clib, '--export-lib', 'xa', '--export-lib', 'xb', '--export-lib', 'xa',
      '-t', 'exp-src', '-o', expPkg, 'cui'], 0, { TITAN_CLANG: expClang1 });
    const dsoArgs1 = readFileSync(expLog1, 'utf8');
    const d1 = dsoArgs1.indexOf('-lxa');
    const d2 = dsoArgs1.indexOf('-lxb', d1 + 1);
    const d3 = dsoArgs1.indexOf('-lxa', d2 + 1);
    assert(d1 > 0 && d2 > d1 && d3 > d2, `L1085 DSO must repeat -lxa -lxb -lxa: ${dsoArgs1}`);
    write('exp-app/demo.titan', 'local cui = import "cui"\nfunction main(_: {string}): integer return cui.answer() end\n');
    const expStat = join(root, 'exp-stat');
    const expLog2 = join(root, 'exp-l1085-stat.log');
    const expClang2 = makeArgLogger('exp-clang-2.sh', clang, expLog2);
    runCli(['--static', '--binary-root', expPkg, '-L', clib, '-t', 'exp-app', '-o', expStat, 'demo'], 0, { TITAN_CLANG: expClang2 });
    const statArgs2 = readFileSync(expLog2, 'utf8');
    const s1 = statArgs2.indexOf('-lxa');
    const s2 = statArgs2.indexOf('-lxb', s1 + 1);
    const s3 = statArgs2.indexOf('-lxa', s2 + 1);
    assert(s1 > 0 && s2 > s1 && s3 > s2, `L1085 static exe must repeat -lxa -lxb -lxa: ${statArgs2}`);
    runExe(join(expStat, 'demo'), [], 42, { TITAN_PATH_0_7: '' });

    // L1151 + L1270: true dependency chain x3 -> x2 -> x1 AND verify -lx3 appears before -lx2 before -lx1 in linker args!
    buildStaticCLib(clib, 'x1', ['int x1_leaf(void) { return 40; }\n']);
    buildStaticCLib(clib, 'x2', ['int x1_leaf(void);\nint x2_mid(void) { return x1_leaf() + 1; }\n']);
    buildStaticCLib(clib, 'x3', ['int x2_mid(void);\nint x3_top(void) { return x2_mid() + 1; }\n']);
    write('exp-clib/xs.h', 'int x1_leaf(void); int x2_mid(void); int x3_top(void);\n');
    write('exp-za/za.titan', 'foreign import "xs.h"\nfunction val(): integer return ffi.x1_leaf() as integer end\n');
    write('exp-zb/zb.titan', 'foreign import "xs.h"\nlocal za = import "za"\nfunction val(): integer return ffi.x2_mid() as integer end\n');
    write('exp-zc/zc.titan', 'foreign import "xs.h"\nlocal zb = import "zb"\nfunction val(): integer return ffi.x3_top() as integer end\n');
    const chExp = join(root, 'exp-ch-pkg');
    runCli(['-I', clib, '-L', clib, '--export-lib', 'x1', '-t', 'exp-za', '-o', chExp, 'za'], 0);
    runCli(['-I', clib, '-L', clib, '--binary-root', chExp, '--export-lib', 'x2', '-t', 'exp-zb', '-o', chExp, 'zb'], 0);
    runCli(['-I', clib, '-L', clib, '--binary-root', chExp, '--export-lib', 'x3', '-t', 'exp-zc', '-o', chExp, 'zc'], 0);
    write('exp-ch-u/app.titan', 'local zc = import "zc"\nfunction main(_: {string}): integer return zc.val() end\n');
    const chExpApp = join(root, 'exp-ch-app');
    const expLog3 = join(root, 'exp-l1151-order.log');
    const expClang3 = makeArgLogger('exp-clang-3.sh', clang, expLog3);
    runCli(['--static', '--binary-root', chExp, '-L', clib, '-t', 'exp-ch-u', '-o', chExpApp, 'app'], 0, { TITAN_CLANG: expClang3 });
    const ordArgs = readFileSync(expLog3, 'utf8');
    const p3 = ordArgs.indexOf('-lx3');
    const p2 = ordArgs.indexOf('-lx2');
    const p1 = ordArgs.indexOf('-lx1');
    assert(p3 > 0 && p2 > p3 && p1 > p2, `L1151/L1270 must order -lx3 before -lx2 before -lx1: ${ordArgs}`);
    runExe(join(chExpApp, 'app'), [], 42, { TITAN_PATH_0_7: '' });

    // L1339: archive-only dependency (dep.so removed!) whose second archive member dep1_extra is called by mid2
    buildStaticCLib(clib, 'dep1', [
      'int dep1_fn(void) { return 19; }\n',
      'int dep1_extra(void) { return 4; }\n',
    ]);
    buildStaticCLib(clib, 'mid2', ['int dep1_extra(void);\nint mid2_fn(void) { return 19 + dep1_extra(); }\n']);
    write('exp-clib/deps.h', 'int dep1_fn(void);\nint mid2_fn(void);\n');
    write('exp-d1/dep.titan', 'foreign import "deps.h"\nfunction base(): integer return ffi.dep1_fn() as integer end\n');
    const dep1Pkg = join(root, 'exp-dep1-pkg');
    runCli(['-I', clib, '-L', clib, '--export-lib', 'dep1', '-t', 'exp-d1', '-o', dep1Pkg, 'dep'], 0);
    write('exp-m2/mid_both.titan', 'foreign import "deps.h"\nlocal dep = import "dep"\nfunction total(): integer return dep.base() + (ffi.mid2_fn() as integer) end\n');
    const mid2Pkg = join(root, 'exp-mid2-pkg');
    runCli(['-I', clib, '-L', clib, '--binary-root', dep1Pkg, '--export-lib', 'mid2', '-t', 'exp-m2', '-o', mid2Pkg, 'mid_both'], 0);
    // Remove dep.so so dep.a is strictly archive-only, then link static consumer via mid_both.a + dep.a!
    rmSync(join(dep1Pkg, 'dep.so'));
    write('exp-d1-app/app.titan', 'local m = import "mid_both"\nfunction main(_: {string}): integer return m.total() end\n');
    const d1App = join(root, 'exp-d1-app-out');
    const expLog4 = join(root, 'exp-l1339-order.log');
    const expClang4 = makeArgLogger('exp-clang-4.sh', clang, expLog4);
    runCli(['--static', '--binary-root', mid2Pkg, '--binary-root', dep1Pkg, '-L', clib, '-t', 'exp-d1-app', '-o', d1App, 'app'], 0, { TITAN_CLANG: expClang4 });
    const l1339Args = readFileSync(expLog4, 'utf8');
    const pm2 = l1339Args.indexOf('-lmid2');
    const pd1 = l1339Args.indexOf('-ldep1');
    assert(pm2 > 0 && pd1 > pm2, `L1339 must place -lmid2 before -ldep1: ${l1339Args}`);
    runExe(join(d1App, 'app'), [], 42, { TITAN_PATH_0_7: '' });

    // L1270 + L1454: reject --export-framework on Linux, reject --export-lib on -c / --exe / --test
    runCli(['--export-framework', 'Cocoa', '-I', clib, '-t', 'exp-za', '-o', join(root, 'exp-fw-bad'), 'za'], 1);
    runCli(['-c', '--export-lib', 'm', '-I', clib, '-t', 'exp-za', '-o', join(root, 'exp-c-bad'), 'za'], 2);
    runCli(['--exe', join(root, 'exp-exe-bad/app'), '--export-lib', 'm', '-I', clib, '-t', 'exp-za', '-o', join(root, 'exp-exe-bad'), 'za'], 2);
    runCli(['--test', '--export-lib', 'm', '-I', clib, '-t', 'exp-za', '-o', join(root, 'exp-t-bad'), 'za'], 2);
  }],

  // =========================================================================
  // 4. Static compiled modules & selected-archive protocol mismatches
  //    (static_compiled_modules_spec L320 + static_protocol_mismatch_spec L252/L402)
  // =========================================================================
  ['cli.batch7b.test_static_compiled_modules_and_protocol_mismatches', () => {
    const runCheckProvider = (extraArgs, expected = 0) => {
      const res = spawnSync(tool, ['--target-pack', sdkPack, '--check-provider', ...extraArgs], {
        cwd: root,
        env: cliEnv(),
        encoding: 'utf8',
      });
      assert.equal(res.status, expected, `--check-provider ${extraArgs.join(' ')} expected ${expected}, got ${res.status}\n${res.stderr}`);
      return res;
    };

    // 1. Rich fixture.target archive: Interface, const values, const? Arrays, consumer-local callable views over archive-only source,
    //    static archive validation (--check-provider), Lua const enforcement on DSO, and pre-package preload C harness!
    write('scm-fix/fixture/target.titan', [
      'interface Dynamic function convert(input: value): value end',
      'interface SnapshotView label: string; function total(): integer end',
      'record Box n: integer end',
      'record Snapshot const label: string; count: integer end',
      'record NumberView items: const? {integer} end',
      'const frozen_answer = 42',
      'function Box:convert(input: integer): integer return self.n + input end',
      'function Snapshot:total(): integer return self.count end',
      'function answer(): integer local d: Dynamic = Box.new(20); return d:convert(22 as value) as integer end',
      'function increment(v: integer): integer return v + 1 end',
      'function callable(): function(integer): integer return increment end',
      'function identity(v: value): value return v end',
      'function snapshot(): Snapshot return Snapshot.new("fixed", 3) end',
      'function snapshot_view(s: Snapshot): SnapshotView return s end',
      'function immutable_numbers(): const {integer} return {10, 20} end',
      'function number_view(items: const? {integer}): NumberView return NumberView.new(items) end',
      'function readonly_numbers(items: const? {integer}): const? {integer} return items end',
      '',
    ].join('\n'));
    const scmFixPkg = join(root, 'scm-fix-pkg');
    runCli(['-t', 'scm-fix', '-o', scmFixPkg, 'fixture.target'], 0);
    runCheckProvider([join(scmFixPkg, 'fixture/target.a')], 0);
    runCheckProvider([join(scmFixPkg, 'fixture/target.so')], 0);
    // Verify Lua const/Interface/const? Array enforcement on DSO via package.loadlib
    assertLua([
      `local open = assert(package.loadlib(${JSON.stringify(join(scmFixPkg, 'fixture/target.so'))}, "luaopen_fixture_target"))`,
      'local t = open()',
      'assert(package.loaded["fixture.target"] == nil and type(package.preload["fixture.target"]) == "function")',
      'assert(require("fixture.target") == t and t.answer() == 42 and t.frozen_answer == 42)',
      'assert(not pcall(function() t.frozen_answer = 0 end))',
      'local s = t.snapshot(); assert(s.label == "fixed" and s.count == 3); s.count = 4',
      'assert(not pcall(function() s.label = "changed" end))',
      'local v = t.snapshot_view(t.snapshot()); assert(v.label == "fixed" and v:total() == 3)',
      'assert(not pcall(function() v.label = "changed" end))',
      'local nums = t.immutable_numbers(); assert(#nums == 2 and nums[2] == 20)',
      'assert(not pcall(function() nums[1] = 99 end))',
      'local nv = t.number_view(nums); assert(nv.items == nums and t.readonly_numbers(nv.items) == nums)',
    ].join('\n'), sdkPack);

    // Pre-package preload C harness: luaopen_fixture_target BEFORE luaopen_package!
    write('scm-fix/preload_before_pkg.c', [
      '#include <assert.h>',
      '#include "lua.h"',
      '#include "lauxlib.h"',
      '#include "lualib.h"',
      '#include "titan.h"',
      '#include "titan/ffi.h"',
      'extern int luaopen_fixture_target(lua_State *L);',
      'int main(void) {',
      '  lua_State *L = luaL_newstate();',
      '  assert(L != NULL);',
      '  int base = lua_gettop(L);',
      '  assert(luaopen_fixture_target(L) == 1);',
      '  assert(lua_gettop(L) == base + 1);',
      '  lua_pop(L, 1);',
      '  lua_getfield(L, LUA_REGISTRYINDEX, LUA_PRELOAD_TABLE);',
      '  assert(lua_istable(L, -1));',
      '  lua_getfield(L, -1, "fixture.target");',
      '  assert(lua_iscfunction(L, -1) && lua_tocfunction(L, -1) == luaopen_fixture_target);',
      '  lua_pop(L, 2);',
      '  assert(lua_gettop(L) == base);',
      '  TitanModuleSymbols syms = titan_module_preload_symbols(L, "fixture.target", sizeof("fixture.target") - 1, luaopen_fixture_target);',
      '  assert(syms != NULL && lua_gettop(L) == base);',
      '  lua_State *child = luaL_newstate();',
      '  assert(child != NULL);',
      '  titan_module_preload(child, "fixture.target", sizeof("fixture.target") - 1, luaopen_fixture_target, syms);',
      '  TitanModuleProvider inherited = titan_module_provider(child, "fixture.target", "missing-provider.so");',
      '  assert(inherited.handle == NULL && inherited.symbols == syms && lua_gettop(child) == 0);',
      '  lua_getfield(child, LUA_REGISTRYINDEX, "Titan module fixture.target");',
      '  assert(lua_isnil(child, -1));',
      '  lua_close(child);',
      '  luaL_requiref(L, LUA_LOADLIBNAME, luaopen_package, 1);',
      '  lua_pop(L, 1);',
      '  lua_getglobal(L, "package"); lua_getfield(L, -1, "preload");',
      '  lua_getfield(L, LUA_REGISTRYINDEX, LUA_PRELOAD_TABLE);',
      '  assert(lua_rawequal(L, -1, -2)); lua_pop(L, 3);',
      '  lua_getglobal(L, "require"); lua_pushliteral(L, "fixture.target"); lua_call(L, 1, 1);',
      '  lua_getfield(L, LUA_REGISTRYINDEX, "Titan module fixture.target");',
      '  assert(lua_rawequal(L, -1, -2)); lua_pop(L, 2);',
      '  lua_close(L);',
      '  return 0;',
      '}',
      '',
    ].join('\n'));
    const preloadExe = compileCExe('scm-fix/preload_before_pkg.c', 'scm-fix/preload_before_pkg', [
      '-std=c99', '-O0', '-DTITAN_BUILD_ABI3', `-I${join(sdkPack, 'include/runtime')}`, `-I${join(sdkPack, 'include/lua')}`,
      join(scmFixPkg, 'fixture/target.o'),
      join(sdkPack, 'lib/titan-runtime.a'),
      join(sdkPack, 'lib/libbacktrace.a'),
      join(sdkPack, 'lib/liblua.a'),
      '-lm', '-pthread', '-ldl',
    ]);
    runExe(preloadExe, [], 0);

    // Consumer-local callable views over ARCHIVE-SELECTED source (delete fixture/target.so!)
    const scmFixArcOnly = join(root, 'scm-fix-arconly');
    mkdirSync(join(scmFixArcOnly, 'fixture'), { recursive: true });
    copyFileSync(join(scmFixPkg, 'fixture/target.a'), join(scmFixArcOnly, 'fixture/target.a'));
    write('scm-fix-cons/fixture/consumer.titan', [
      'local provider = import "fixture.target"',
      'record Box n: integer end',
      'function main(_: {string}): integer',
      '  local adjusted: function(integer, value): value = provider.increment',
      '  if (adjusted(40, "ignored") as integer) ~= 41 then return 1 end',
      '  local erased: value = adjusted',
      '  local wider: function(integer, value, value): value = erased',
      '  if (wider(41, "a", "b") as integer) ~= 42 then return 2 end',
      '  local from_result: function(integer, value): value = provider.callable()',
      '  if (from_result(42, "ignored") as integer) ~= 43 then return 3 end',
      '  local broad: function(value): value = provider.identity',
      '  local narrowed: function(Box): Box = broad',
      '  local dynamic: value = narrowed',
      '  local nominal: function(Box, value): Box = dynamic',
      '  if nominal(Box.new(44), "ignored").n ~= 44 then return 4 end',
      '  local s = provider.snapshot()',
      '  local v = provider.snapshot_view(s)',
      '  local nums = provider.immutable_numbers()',
      '  if provider.frozen_answer ~= 42 or s.label ~= "fixed" or v.label ~= "fixed" or v:total() ~= 3 or nums[2] ~= 20 then return 5 end',
      '  local mut: {integer} = {4, 5}',
      '  local mv = provider.number_view(mut)',
      '  local cv = provider.number_view(nums)',
      '  if provider.readonly_numbers(mv.items)[1] ~= 4 or provider.readonly_numbers(cv.items)[2] ~= 20 then return 6 end',
      '  mut[1] = 6',
      '  if mv.items[1] ~= 6 then return 7 end',
      '  return 0',
      'end',
      '',
    ].join('\n'));
    const scmFixConsOut = join(root, 'scm-fix-cons-out');
    runCli(['--static', '--binary-root', scmFixArcOnly, '-t', 'scm-fix-cons', '-o', scmFixConsOut, 'fixture.consumer'], 0);
    runExe(join(scmFixConsOut, 'fixture/consumer'), [], 0, { TITAN_PATH_0_7: '' });

    // 2. Public foreign entries from an archive without source or DSO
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

    // 3. Classifies ordered metadata-free -X objects and archives (including duplicate member names in archive!)
    write('scm-ord/plain.c', 'int ord_plain(void) { return 10; }\n');
    write('scm-ord/d1/duplicate.c', 'int ord_dup1(void) { return 15; }\n');
    write('scm-ord/d2/duplicate.c', 'int ord_dup2(void) { return 17; }\n');
    write('scm-ord/ord.h', 'int ord_plain(void); int ord_dup1(void); int ord_dup2(void);\n');
    const ordPlainO = compileC('scm-ord/plain.c', 'scm-ord/plain.o');
    const ordDup1 = compileC('scm-ord/d1/duplicate.c', 'scm-ord/d1/duplicate.o');
    const ordDup2 = compileC('scm-ord/d2/duplicate.c', 'scm-ord/d2/duplicate.o');
    const ordArc = makeArchive('scm-ord/input.a', [ordDup1, ordDup2]);
    const ordArcMembers = execFileSync(ar, ['t', ordArc], { encoding: 'utf8' }).trim().split('\n');
    assert.deepEqual(ordArcMembers, ['duplicate.o', 'duplicate.o']);
    runCheckProvider(['--support-only', ordPlainO, ordArc], 0);
    write('scm-ord/app.titan', 'foreign import "ord.h"\nfunction main(_: {string}): integer return (ffi.ord_plain() as integer) + (ffi.ord_dup1() as integer) + (ffi.ord_dup2() as integer) end\n');
    const ordAppOut = join(root, 'scm-ord-out');
    runCli(['--static', '-I', join(root, 'scm-ord'), '-t', 'scm-ord', '-o', ordAppOut, 'app', '-X', ordPlainO, ordArc], 0);
    runExe(join(ordAppOut, 'app'), [], 42, { TITAN_PATH_0_7: '' });

    // 4. Rejects metadata-bearing, raw, DSO, thin, nested, and WRONG-TARGET -X payloads
    write('scm-x/raw.c', 'int raw_fn(void) { return 1; }\n');
    const rawSo = compileSharedC('scm-x/raw.c', 'scm-x/libraw.so');
    const rawO = compileC('scm-x/raw.c', 'scm-x/raw.o');
    const wrongTargetBytes = Buffer.from(readFileSync(rawO));
    wrongTargetBytes.writeUInt16LE(183, 18); // patch ELF64 e_machine x86_64 (62) -> EM_AARCH64 (183)
    const wrongTargetO = join(root, 'scm-x/wrong-target.o');
    writeFileSync(wrongTargetO, wrongTargetBytes);
    const thinA = join(root, 'scm-x/thin.a');
    execFileSync(ar, ['rcsT', thinA, rawO], { stdio: 'pipe' });
    const innerA = makeArchive('scm-x/inner.a', [rawO]);
    const nestedA = makeArchive('scm-x/nested.a', [innerA]);
    const rawText = write('scm-x/notobj.o', 'not an object\n');
    write('scm-x/ok.titan', 'function main(_: {string}): integer return 0 end\n');
    for (const [bad, label] of [
      [rawSo, 'dso'], [thinA, 'thin'], [nestedA, 'nested'], [rawText, 'raw'],
      [wrongTargetO, 'wrong-target'], [join(scmFixPkg, 'fixture/target.o'), 'meta-o'],
      [join(scmFixPkg, 'fixture/target.a'), 'meta-a'],
    ]) {
      const r = runCli(['-t', 'scm-x', '-o', join(root, `scm-x-bad-${label}`), 'ok', '-X', bad], 1);
      assert(r.stderr.length > 0, `expected diagnostic for ${label}`);
    }
    // Authoritative target pack check: wrong-target object rejected by --check-provider --support-only
    const wtChk = runCheckProvider(['--support-only', wrongTargetO], 1);
    assert.match(wtChk.stderr, /target|architecture|machine|ELF/i);

    // 5. Flattened ordered archive with duplicate leaf names (check llvm-ar t AND static archive execution without .so!)
    write('scm-dup/a/leaf.c', 'int dup_a(void) { return 20; }\n');
    write('scm-dup/b/leaf.c', 'int dup_b(void) { return 22; }\n');
    write('scm-dup/dup.h', 'int dup_a(void); int dup_b(void);\n');
    write('scm-dup/dmod.titan', 'foreign import "dup.h"\nfunction sum(): integer return (ffi.dup_a() as integer) + (ffi.dup_b() as integer) end\n');
    const dupA = compileC('scm-dup/a/leaf.c', 'scm-dup/a/leaf.o');
    const dupB = compileC('scm-dup/b/leaf.c', 'scm-dup/b/leaf.o');
    const dupPkg = join(root, 'scm-dup-pkg');
    runCli(['-I', join(root, 'scm-dup'), '-t', 'scm-dup', '-o', dupPkg, 'dmod', '-X', dupA, dupB], 0);
    const dupMembers = execFileSync(ar, ['t', join(dupPkg, 'dmod.a')], { encoding: 'utf8' }).trim().split('\n');
    assert.equal(dupMembers.filter((m) => m === 'leaf.o').length, 2, `expected 2 ordered leaf.o members in dmod.a: ${dupMembers}`);
    assertLua('assert(require("dmod").sum() == 42)', `${dupPkg};${sdkPack}`);
    const payload = execFileSync(ar, ['p', join(dupPkg, 'dmod.a')]);
    const expected = Buffer.concat([readFileSync(dupA), readFileSync(dupB)]);
    assert.deepEqual(payload.subarray(-expected.length), expected);
    const dupArcOnly = join(root, 'scm-dup-arconly');
    mkdirSync(dupArcOnly, { recursive: true });
    copyFileSync(join(dupPkg, 'dmod.a'), join(dupArcOnly, 'dmod.a'));
    write('scm-dup-app/app.titan', 'local d = import "dmod"\nfunction main(_: {string}): integer return d.sum() end\n');
    const dupApp = join(root, 'scm-dup-app-out');
    runCli(['--static', '--binary-root', dupArcOnly, '-t', 'scm-dup-app', '-o', dupApp, 'app'], 0);
    runExe(join(dupApp, 'app'), [], 42, { TITAN_PATH_0_7: '' });

    // Nonregular destination AND native input alias (direct + symlink-parent ..) rejected
    const nonRegOut = join(root, 'scm-nonreg');
    mkdirSync(join(nonRegOut, 'dmod.so'), { recursive: true });
    runCli(['-I', join(root, 'scm-dup'), '-t', 'scm-dup', '-o', nonRegOut, 'dmod', '-X', dupA, dupB], 1);
    const aliasBase = join(root, 'scm-alias');
    mkdirSync(join(aliasBase, 'real/sub'), { recursive: true });
    copyFileSync(dupA, join(aliasBase, 'real/dmod.o'));
    symlinkSync(join(aliasBase, 'real/sub'), join(aliasBase, 'link'));
    const savedAliasBytes = readFileSync(join(aliasBase, 'real/dmod.o'));
    // Symlink-parent alias via valid metadata-free -X .o overlapping output dmod.o rejected without clobbering input
    const aliasRes = runCli(['-I', join(root, 'scm-dup'), '-t', 'scm-dup', '-o', join(aliasBase, 'real'), 'dmod', '-X', `${aliasBase}/link/../dmod.o`, dupB], 1);
    assert.match(aliasRes.stderr, /overlap|collide|conflict|protected/i);
    assert.deepEqual(readFileSync(join(aliasBase, 'real/dmod.o')), savedAliasBytes);

    // 6. Rejects raw GNU/ELF object disguised as a Titan archive provider (no metadata)
    const rawProv = join(root, 'scm-raw-prov');
    makeArchive('scm-raw-prov/fakeprov.a', [rawO]);
    write('scm-raw-use/app.titan', 'local f = import "fakeprov"\nfunction main(_: {string}): integer return 0 end\n');
    runCli(['--static', '--binary-root', rawProv, '-t', 'scm-raw-use', '-o', join(root, 'scm-raw-out'), 'app'], 1);

    // 7. static_protocol_mismatch_spec L402: isolate EACH missing selected-archive symbol via llvm-objcopy --redefine-sym!
    write('spm/protocol/api.titan', 'function stable(n: integer): integer return n end\n');
    const spmPkg = join(root, 'spm-pkg');
    runCli(['-t', 'spm', '-o', spmPkg, 'protocol.api'], 0);
    const realMemberO = join(root, 'spm-real.o');
    writeFileSync(realMemberO, execFileSync(ar, ['p', join(spmPkg, 'protocol/api.a')]));
    write('spm-app/app.titan', 'local api = import "protocol.api"\nfunction main(_: {string}): integer return api.stable(0) end\n');
    for (const sym of ['protocol_api_abi', 'protocol_api_types', 'protocol_api_init', 'luaopen_protocol_api']) {
      const withoutO = join(root, `spm-without-${sym}.o`);
      execFileSync(objcopy, ['--redefine-sym', `${sym}=hidden_${sym}`, realMemberO, withoutO], { stdio: 'pipe' });
      const badDir = join(root, `spm-bad-${sym}`);
      makeArchive(`spm-bad-${sym}/protocol/api.a`, [withoutO]);
      const outDir = join(root, `spm-out-${sym}`);
      const r = runCli(['--static', '--binary-root', badDir, '-t', 'spm-app', '-o', outDir, 'app'], 1);
      assert(r.stderr.includes(sym), `L402 omitting ${sym} must name missing symbol: ${r.stderr}`);
      assert(!existsSync(join(outDir, 'app')), `L402 omitting ${sym} must not publish executable`);
      const chk = runCheckProvider([join(badDir, 'protocol/api.a')], 1);
      assert(chk.stderr.includes(sym), `--check-provider omitting ${sym}: ${chk.stderr}`);
    }

    // 8. static_protocol_mismatch_spec L252: tampered TTMD AND valid TTMD for a mismatched logical module name rejected before exe publication
    const tamperedA = join(root, 'spm-tampered.a');
    const origBytes = Buffer.from(readFileSync(join(spmPkg, 'protocol/api.a')));
    const idx = origBytes.indexOf(Buffer.from('TTMD'));
    assert(idx > 0, 'expected TTMD marker in valid archive');
    origBytes[idx + 24] ^= 0xff;
    writeFileSync(tamperedA, origBytes);
    runCheckProvider([tamperedA], 1);
    const spmTampDir = join(root, 'spm-tamp-dir');
    mkdirSync(join(spmTampDir, 'protocol'), { recursive: true });
    copyFileSync(tamperedA, join(spmTampDir, 'protocol/api.a'));
    const spmOut2 = join(root, 'spm-out2');
    runCli(['--static', '--binary-root', spmTampDir, '-t', 'spm-app', '-o', spmOut2, 'app'], 1);
    assert(!existsSync(join(spmOut2, 'app')), 'L252 must not publish executable on tampered archive metadata');
    // Valid signed archive defining protocol.other placed at protocol/api.a -> refused cleanly
    write('spm-other/protocol/other.titan', 'function stable(n: integer): integer return n end\n');
    const spmOtherPkg = join(root, 'spm-other-pkg');
    runCli(['-t', 'spm-other', '-o', spmOtherPkg, 'protocol.other'], 0);
    const spmWrongMod = join(root, 'spm-wrongmod');
    mkdirSync(join(spmWrongMod, 'protocol'), { recursive: true });
    copyFileSync(join(spmOtherPkg, 'protocol/other.a'), join(spmWrongMod, 'protocol/api.a'));
    const wrong = runCheckProvider(['--provider-root', spmWrongMod, join(spmWrongMod, 'protocol/api.a')], 1);
    assert(wrong.stderr.includes('no module matches installed prefix protocol.api'));
    write('spm-rename/protocol/api.titan', 'function stable(renamed: integer): integer return renamed end\n');
    const spmPair = join(root, 'spm-pair');
    runCli(['-t', 'spm-rename', '-o', spmPair, 'protocol.api'], 0);
    const pairArgs = [join(spmPair, 'protocol/api.a'), join(spmPair, 'protocol/api.so')];
    runCheckProvider(pairArgs, 0);
    copyFileSync(join(spmPkg, 'protocol/api.so'), pairArgs[1]);
    assert(runCheckProvider(pairArgs, 1).stderr.includes('provider pair mismatch: protocol.api'));
    const spmOut3 = join(root, 'spm-out3');
    runCli(['--static', '--binary-root', spmWrongMod, '-t', 'spm-app', '-o', spmOut3, 'app'], 1);
    assert(!existsSync(join(spmOut3, 'app')), 'L252 must not publish executable on mismatched provider module');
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

    // L97 + L457 + L513 + L645 + L708 + L742 + L797:
    // basic .so call, named calls, public vars vs local state, const? Arrays, record construct/local members/returned method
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
      '',
    ].join('\n'));
    assertLua('local c = require "core_cons"; local p = require "core_prov"; assert(c.test_all() == 0 and p.PI_INT == 314 and p.pub_var == 7)', `${soDir};${sdkPack}`);

    // L113: consumer-local, nested/relayed, and nominal-adapted callable views over .so-only provider
    buildSo('callable_so_provider', [
      'function increment(v: integer): integer return v + 1 end',
      'function source(): function(integer): integer return increment end',
      'function identity(v: value): value return v end',
      '',
    ].join('\n'));
    buildSo('callable_so_consumer', [
      'local provider = import "callable_so_provider"',
      'record Box n: integer end',
      'function direct(): integer local adj: function(integer, value): value = provider.increment; return adj(41, "ignored") as integer end',
      'function relayed(): integer local adj: function(integer, value): value = provider.increment; local e: value = adj; local w: function(integer, value, value): value = e; return w(41, "a", "b") as integer end',
      'function source(): function(integer): integer return provider.source() end',
      'function view(): function(value): value local adj: function(value): value = provider.source(); return adj end',
      'function nominal_relayed(): integer local b: function(value): value = provider.identity; local n: function(Box): Box = b; local e: value = n; local w: function(Box, value): Box = e; return w(Box.new(42), "ignored").n end',
      '',
    ].join('\n'));
    assertLua([
      'local c = require "callable_so_consumer"',
      'assert(c.direct() == 42 and c.relayed() == 42 and c.nominal_relayed() == 42)',
      'local src = c.source(); local f1 = c.view(); local f2 = c.view()',
      'assert(not rawequal(f1, src) and not rawequal(f1, f2))',
      'assert(f1(41.0) == 42)',
    ].join('\n'), `${soDir};${sdkPack}`);

    // L549: const values & attempted const writes refused through Lua (while mutable field succeeds)
    buildSo('const_so_owner', [
      'const answer = 42',
      'record Box local hidden: integer; const label: string; count: integer end',
      'interface View label: string; function total(): integer end',
      'function Box:total(): integer return self.count end',
      'function make(): Box return Box.new(99, "fixed", 3) end',
      'function view(box: Box): View return box end',
      'function numbers(): const {integer} return {10, 20} end',
      '',
    ].join('\n'));
    assertLua([
      'local o = require "const_so_owner"',
      'assert(o.answer == 42)',
      'assert(not pcall(function() o.answer = 0 end))',
      'local b = o.make(); assert(b.label == "fixed" and b.count == 3)',
      'b.count = 4; assert(b.count == 4)',
      'assert(not pcall(function() b.label = "changed" end))',
      'assert(b.label == "fixed")',
      'local v = o.view(b); assert(v.label == "fixed" and v:total() == 4)',
      'assert(not pcall(function() v.label = "changed" end))',
      'local nums = o.numbers(); assert(#nums == 2 and nums[2] == 20)',
      'assert(not pcall(function() nums[1] = 99 end))',
      'assert(nums[1] == 10)',
    ].join('\n'), `${soDir};${sdkPack}`);

    // L1200: consumer using imported record ONLY as a Lua-facing parameter + non-record rejection
    buildSo('ppfoo', 'record Point x: integer end\nfunction make(n: integer): Point return { x = n } end\n');
    buildSo('ppbar', 'local foo = import "ppfoo"\nfunction px(p: foo.Point): integer return p.x end\n');
    assertLua([
      'local foo = require "ppfoo"; local bar = require "ppbar"',
      'assert(bar.px(foo.make(7)) == 7)',
      'local ok, err = pcall(bar.px, bar)',
      'assert(not ok and tostring(err):find("but found", 1, true), tostring(err))',
    ].join('\n'), `${soDir};${sdkPack}`);

    // L184: 4-module exact and adjusted Interfaces across .so
    buildSo('if4_a', 'interface Op function apply(x: integer): integer end\ninterface Wide function apply(x: value): value end\n');
    buildSo('if4_b', 'local a = import "if4_a"\nrecord Adder k: integer end\nfunction Adder:apply(x: integer): integer return x + self.k end\nfunction make(k: integer): a.Op return Adder.new(k) end\nfunction make_wide(k: integer): a.Wide return Adder.new(k) end\n');
    buildSo('if4_c', 'local a = import "if4_a"\nfunction run_exact(o: a.Op, x: integer): integer return o:apply(x) end\nfunction run_wide(w: a.Wide, x: value): value return w:apply(x) end\n');
    buildSo('if4_d', 'local b = import "if4_b"\nlocal c = import "if4_c"\nfunction check(): integer return c.run_exact(b.make(2), 20) + (c.run_wide(b.make_wide(5), 15 as value) as integer) end\n');
    assertLua('assert(require("if4_d").check() == 42)', `${soDir};${sdkPack}`);

    // L334: dense Array sharing across .so
    buildSo('arr_owner', 'function push_int(a: {integer}, x: integer) a[#a + 1] = x end\n');
    buildSo('arr_use', 'local o = import "arr_owner"\nfunction check(): integer local a: {integer} = {40}; o.push_int(a, 2); return a[1] + a[2] end\n');
    assertLua('assert(require("arr_use").check() == 42)', `${soDir};${sdkPack}`);

    // L383: TWO module-local imported-nominal Array writers across .so files, distinct captures, GC survival, bad write refusal
    buildSo('arraywriterowner', 'record Item number: integer end\nfunction Item.make(n: integer): Item return Item.new(n) end\n');
    buildSo('arraywritera', 'local owner = import "arraywriterowner"\nfunction make(): {owner.Item} return {owner.Item.make(1)} end\nfunction read(items: {owner.Item}): integer return items[1].number end\n');
    buildSo('arraywriterb', 'local owner = import "arraywriterowner"\nfunction make(): {owner.Item} return {owner.Item.make(2)} end\nfunction read(items: {owner.Item}): integer return items[1].number end\n');
    assertLua([
      'local owner = require "arraywriterowner"',
      'local ma = require "arraywritera"; local mb = require "arraywriterb"',
      'local ia = ma.make(); local ib = mb.make()',
      'local wa = debug.getuservalue(ia, 2); local wb = debug.getuservalue(ib, 2)',
      'assert(type(wa) == "function" and type(wb) == "function" and wa ~= wb)',
      'local _, ca = debug.getupvalue(wa, 1); local _, cb = debug.getupvalue(wb, 1)',
      'assert(ca == ma and cb == mb)',
      'wa, wb, ca, cb = nil, nil, nil, nil',
      'collectgarbage("collect")',
      'local ok, err = pcall(function() ia[2] = "wrong" end)',
      'assert(not ok and tostring(err):find("expected arraywriterowner.Item", 1, true), tostring(err))',
      'assert(#ia == 1 and ia[2] == nil)',
      'ia[1] = owner.Item.make(21); ib[1] = owner.Item.make(22)',
      'assert(ma.read(ia) == 21 and mb.read(ib) == 22)',
    ].join('\n'), `${soDir};${sdkPack}`);

    // L826 + L871: transitive .so chain (bar -> baz -> foo) & re-exported record alias without reopening owner
    buildSo('tr_foo', 'record Leaf v: integer end\nfunction Leaf:get(): integer return self.v end\nfunction mk(v: integer): Leaf return Leaf.new(v) end\n');
    buildSo('tr_baz', 'local foo = import "tr_foo"\ntype Alias = foo.Leaf\nfunction wrap(v: integer): Alias return foo.mk(v) end\n');
    buildSo('tr_bar', 'local baz = import "tr_baz"\nfunction run(): integer local a: baz.Alias = baz.wrap(42); return a:get() end\n');
    assertLua('assert(require("tr_bar").run() == 42)', `${soDir};${sdkPack}`);

    // L995 + L1025: first-class functions & exact-type fast-path depth comparison across .so
    buildSo('fpa', 'function inner(p: function(): integer): integer return p() end\n');
    buildSo('fpb', [
      'local a = import "fpa"',
      'function outer(g: function(function(): integer): integer, p: function(): integer): integer return g(p) end',
      'function run_direct(p: function(): integer): integer return a.inner(p) end',
      'function run_fast(p: function(): integer): integer return outer(a.inner, p) end',
      'function run_slow(p: function(): integer, g: function(function(): integer): integer): integer return outer(g, p) end',
      '',
    ].join('\n'));
    assertLua(DEPTH_PROBE + [
      'local fpb = require "fpb"',
      'local dd = fpb.run_direct(depth); local fd = fpb.run_fast(depth); local sd = fpb.run_slow(depth, slow_g)',
      'assert(dd == fd, ("direct=%s exact=%s"):format(dd, fd))',
      'assert(sd > fd, ("fast=%s slow=%s"):format(fd, sd))',
    ].join('\n'), `${soDir};${sdkPack}`);

    // L1062: non-exact provider values stay strict while Lua uses their coercive entry + canonical identity
    buildSo('entrysoa', 'function boundary(x: integer): value if x == 3 then return 2.0 end return x end\n');
    buildSo('entrysob', [
      'local provider = import "entrysoa"',
      'function strict_result(): integer local f: function(integer): integer = provider.boundary; return f(3) end',
      'function strict_argument(x: value): value local f: function(value): value = provider.boundary; return f(x) end',
      'function boundary_function(): function(integer): value return provider.boundary end',
      '',
    ].join('\n'));
    assertLua([
      'local p = require "entrysoa"; local c = require "entrysob"',
      'local b = c.boundary_function()',
      'assert(b == p.boundary and b == c.boundary_function())',
      'assert(math.type(b(2.0)) == "integer" and b(2.0) == 2)',
      'for _, fn in ipairs({ c.strict_result, c.strict_argument }) do',
      '  local ok, err = pcall(fn, 2.0)',
      '  assert(not ok and tostring(err):find("expected integer", 1, true), tostring(err))',
      'end',
    ].join('\n'), `${soDir};${sdkPack}`);

    // L1122: flexible string returns on direct, exact function-value, and generic narrower calls under GC
    buildSo('flexsoa', [
      'function values(probe: value, force: function(), prefix: string): (integer, ...: string)',
      '  local p: function(): integer = probe',
      '  local a = prefix .. "-one"',
      '  local b = prefix .. "-two"',
      '  force()',
      '  return p(), a, b',
      'end',
      '',
    ].join('\n'));
    buildSo('flexsob', [
      'local a = import "flexsoa"',
      'function direct(probe: function(): integer, force: function(), prefix: string): (integer, ...: string) return a.values(probe, force, prefix) end',
      'function exact(probe: function(): integer, force: function(), prefix: string): (integer, ...: string)',
      '  local f: function(value, function(), string): (integer, ...: string) = a.values',
      '  return f(probe, force, prefix)',
      'end',
      'function generic(probe: function(): integer, force: function(), prefix: string): (integer, ...: string)',
      '  local v: value = a.values',
      '  local f: function(function(): integer, function(), string): (integer, ...: string) = v',
      '  return f(probe, force, prefix)',
      'end',
      '',
    ].join('\n'));
    assertLua(DEPTH_PROBE + [
      'collectgarbage("generational")',
      'local b = require "flexsob"',
      'local prefix = ("fresh-"):rep(20) .. tostring({})',
      'local collections = 0',
      'local function gc_force()',
      '  collections = collections + 1',
      '  local junk = {}',
      '  for i = 1, 2000 do junk[i] = { i, tostring(i) } end',
      '  collectgarbage("collect")',
      'end',
      'local function check(callable)',
      '  local d, a, c = callable(depth, gc_force, prefix)',
      '  collectgarbage("collect")',
      '  assert(a == prefix .. "-one" and c == prefix .. "-two")',
      '  return d',
      'end',
      'local dd = check(b.direct)',
      'local ed = check(b.exact)',
      'local gd = check(b.generic)',
      'assert(dd == ed, ("direct=%s exact=%s"):format(dd, ed))',
      'assert(gd > ed, ("exact=%s generic=%s"):format(ed, gd))',
      'assert(collections == 3)',
    ].join('\n'), `${soDir};${sdkPack}`);

    // L1228 + L1271 + L1314: variadic integer, ...: string under generational GC with nonconstant strings, ...: R & variadic method
    buildSo('var_prov', [
      'record Acc base: integer end',
      'record Num v: integer end',
      'function sum_ints(...: integer): integer local s = 0 for i = 1, #... do s = s + ...[i] end return s end',
      'function totallen(...: string): integer',
      '  local junk: {integer} = {}',
      '  for k = 1, 300 do junk = { k } end',
      '  local s = 0 for i = 1, #... do s = s + #(...[i]) end',
      '  return s',
      'end',
      'function Acc:sumv(...: Num): integer local s = self.base for i = 1, #... do s = s + ...[i].v end return s end',
      '',
    ].join('\n'));
    buildSo('var_cons', [
      'local p = import "var_prov"',
      'function check(a: string, b: string): integer',
      '  local s = p.sum_ints(10, 20, 12)',
      '  local f: function(...: integer): integer = p.sum_ints',
      '  local t = p.totallen(a .. "-x", b .. "-y", "lit3")',
      '  local acc = p.Acc.new(10)',
      '  local r = acc:sumv(p.Num.new(12), p.Num.new(20))',
      '  return (s == 42 and f(10, 20) == 30 and p.sum_ints() == 0 and t == (#a + 2 + #b + 2 + 4) and r == 42) and 0 or 1',
      'end',
      '',
    ].join('\n'));
    assertLua([
      'collectgarbage("generational")',
      'local p = require "var_prov"; local c = require "var_cons"',
      'assert(c.check(string.rep("a", 5), string.rep("b", 7)) == 0)',
      'assert(p.sum_ints(1, 2, 3, 4) == 10 and p.sum_ints() == 0)',
      'assert(p.totallen(string.rep("c", 4), string.rep("d", 6)) == 10)',
      'local a = p.Acc.new(5)',
      'assert(a:sumv(p.Num.new(10), p.Num.new(27)) == 42 and a:sumv() == 5)',
    ].join('\n'), `${soDir};${sdkPack}`);

    // L1365 + L1398: incompatible used signature abort & isolated missing metadata / runtime compatibility symbol aborts
    buildSo('compat_p', 'function get(): integer return 42 end\n');
    buildSo('compat_c', 'local p = import "compat_p"\nfunction run(): integer return p.get() end\n');
    assertLua('assert(require("compat_c").run() == 42)', `${soDir};${sdkPack}`);
    buildSo('compat_p', 'function get(): string return "changed" end\n');
    assertLua('local ok, e = pcall(require, "compat_c"); assert(not ok and tostring(e):find("Titan module \'compat_p\' has incompatible member \'get\'", 1, true), tostring(e))', `${soDir};${sdkPack}`);

    // L1398a: missing metadata symbol _types isolated from real ABI 3 marker
    write('notype/notype_p.c', 'typedef struct lua_State lua_State;\nextern const char *lua_pushstring(lua_State *L, const char *s);\nconst char *compat_p_abi_value(void) { return "3"; }\nint compat_p_abi(lua_State *L) { lua_pushstring(L, "3"); return 1; }\n');
    compileSharedC('notype/notype_p.c', 'so-bin/compat_p.so');
    assertLua('local ok, e = pcall(require, "compat_c"); assert(not ok and tostring(e):find("missing metadata symbol \'compat_p_types\'", 1, true), tostring(e))', `${soDir};${sdkPack}`);

    // L1398b: has valid _abi + _types + luaopen_ but is missing ABI 3 runtime compatibility descriptor _runtime
    write('norun/norun_p.c', [
      'typedef struct lua_State lua_State;',
      'extern const char *lua_pushstring(lua_State *L, const char *s);',
      'extern void lua_createtable(lua_State *L, int narr, int nrec);',
      'const char *compat_p_abi_value(void) { return "3"; }',
      'int compat_p_abi(lua_State *L) { lua_pushstring(L, "3"); return 1; }',
      'int compat_p_types(lua_State *L) { lua_pushstring(L, ""); return 1; }',
      'int luaopen_compat_p(lua_State *L) { lua_createtable(L, 0, 0); return 1; }',
      '',
    ].join('\n'));
    compileSharedC('norun/norun_p.c', 'so-bin/compat_p.so');
    assertLua('local ok, e = pcall(require, "compat_c"); assert(not ok and tostring(e):find("compat_p_runtime", 1, true), tostring(e))', `${soDir};${sdkPack}`);
  }],
]);

console.log('PASS: Batch 7B CLI & ABI 3 runtime regressions (multi-module libraries, grouping, runtime searcher, provider composition, static containers, .so imports)');
