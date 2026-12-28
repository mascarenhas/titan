#!/usr/bin/env node
// Live ABI 3 Linux CLI, runtime, and Makefile.win regressions for Batch 9A:
//   - spec/coder/linked_provider_composition_spec.lua@343 (static exe loading runtime plugin.so + plugin_dep.so)
//   - spec/coder/lto_spec.lua@107 (separate modules -> providers + source-free archive consumer)
//   - spec/libuv_build_spec.lua@1062 x2 (source titan.io & titan.async composed with compiled-only public producers)
//   - spec/coder/compiler_build_scenarios_spec.lua@683, @883, @1412, @1929, @2583
//   - spec/coder/build_coordination_spec.lua@900 (killed final-link coordinator cannot overwrite external successor)
//   - spec/coder/provider_link_pipeline_spec.lua@576 (SIGTERM during library link leaves no partial outputs/stages)
//   - spec/rockspec_spec.lua@658, @1827, @2608, @2788, @3478, @3579 (Linux-runnable source-rock & Makefile.win checks)
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import {
  chmodSync, copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync,
  readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { runCases } from './compiler_cases.mjs';
import { sourceFiles } from './bootstrap_sdk.mjs';

const [outRoot, cli, abi3Sdk, llvmWorker, queryWorker, repoRoot] = process.argv.slice(2);
assert(repoRoot, 'usage: check_batch9a_cli.mjs OUT DRIVER ABI3_SDK LLVM_WORKER QUERY_WORKER REPO_ROOT');

mkdirSync(resolve(outRoot), { recursive: true });
const root = mkdtempSync(join(resolve(outRoot), 'b9a-'));
const tool = resolve(cli);
const sdk = resolve(abi3Sdk);
const sdkPack = join(sdk, 'lib/titan/0.7');
const luaBin = join(sdk, 'bin/lua');
const luaCpath = join(sdk, 'lib/lua/5.5/?.so');
const repo = resolve(repoRoot);
const bindir = execFileSync('llvm-config', ['--bindir'], { encoding: 'utf8' }).trim();
const clang = join(bindir, 'clang');
const ar = join(bindir, 'llvm-ar');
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
    'TITAN_JOBS', 'TITAN_TARGET', 'TITAN_TARGET_PACK', 'TITAN_BROWSER_SDK',
    'LUA_INIT', 'LUA_INIT_5_5', 'LUA_PATH', 'LUA_PATH_5_5', 'LUA_CPATH', 'LUA_CPATH_5_5',
    'TITAN_PATH', 'TITAN_PATH_0_6', 'TITAN_PATH_0_7', 'MAKEFLAGS', 'MFLAGS', 'MAKELEVEL',
    'MAKEOVERRIDES', 'GNUMAKEFLAGS',
  ]) {
    if (!(k in extra)) delete env[k];
  }
  return env;
}

const hostDriverPath06 = process.env.TITAN_HOST_DRIVER_PATH_0_6 || '';

function cliEnv(extra = {}) {
  const base = {
    ...process.env,
    TITAN_ROOT: sdk,
    TITAN_CLANG: clang,
    TITAN_CLANG_RESOURCES: resources,
    TITAN_AR: ar,
    TITAN_LLD: lld,
    TITAN_LLVM_WORKER: resolve(llvmWorker),
    TITAN_CLANG_WORKER: resolve(queryWorker),
    TITAN_PATH_0_7: sdkPack,
    ...(hostDriverPath06 ? { TITAN_PATH_0_6: hostDriverPath06 } : {}),
    ...extra,
  };
  return stripAmbient(base, {
    TITAN_ROOT: true,
    TITAN_PATH_0_7: true,
    ...(hostDriverPath06 ? { TITAN_PATH_0_6: true } : {}),
    ...extra,
  });
}

function runtimeEnv(extra = {}) {
  const env = {
    ...process.env,
    TITAN_ROOT: sdk,
    TITAN_PATH_0_7: sdkPack,
    LUA_CPATH_5_5: luaCpath,
    ...extra,
  };
  return stripAmbient(env, { TITAN_ROOT: true, TITAN_PATH_0_7: true, LUA_CPATH_5_5: true, ...extra });
}

function write(rel, content) {
  const file = rel.startsWith('/') ? rel : join(root, rel);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
  return file;
}

function runRaw(args, expectedStatus, env = cliEnv(), cwd = root) {
  const res = spawnSync(tool, args, { cwd, env, encoding: 'utf8' });
  if (expectedStatus !== null) {
    assert.equal(res.status, expectedStatus,
      `expected status ${expectedStatus}, got ${res.status} for ${args.join(' ')}\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`);
  }
  return res;
}

function spawnAsync(cmd, args, env, cwd = root) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(cmd, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    child.stdout.on('data', d => { stdout += d; });
    child.stderr.on('data', d => { stderr += d; });
    child.on('error', rejectPromise);
    child.on('close', (code, signal) => resolvePromise({ status: code, signal, stdout, stderr }));
  });
}

function runExe(exe, args = [], expectedStatus = 0, env = runtimeEnv(), cwd = root) {
  const res = spawnSync(exe, args, { cwd, env, encoding: 'utf8' });
  assert.equal(res.status, expectedStatus,
    `exe ${exe} expected ${expectedStatus}, got ${res.status}\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`);
  return res;
}

function makeIsolatedSdk(name) {
  const dir = join(root, name);
  const libDir = join(dir, 'lib/titan/0.7');
  mkdirSync(libDir, { recursive: true });
  for (const entry of readdirSync(sdkPack)) {
    const src = join(sdkPack, entry);
    const dst = join(libDir, entry);
    if (lstatSync(src).isDirectory()) {
      symlinkSync(realpathSync(src), dst);
    } else {
      copyFileSync(src, dst);
    }
  }
  if (existsSync(join(sdk, 'lib/lua'))) {
    mkdirSync(join(dir, 'lib'), { recursive: true });
    symlinkSync(realpathSync(join(sdk, 'lib/lua')), join(dir, 'lib/lua'));
  }
  return { sdkDir: dir, libDir };
}

const logFile = join(resolve(outRoot), 'batch9a-cli.log');

await runCases(logFile, [
  // =========================================================================
  // 1. linked_provider_composition@343, lto@107, libuv_build@1062 (async & io)
  // =========================================================================
  ['cli.batch9a.test_static_plugin_lto_and_source_stdlib_composition', async () => {
    // 1a. linked_provider_composition@343: static exe loads runtime plugin.so + plugin_dep.so
    const pDir = join(root, 'plugin343');
    const provs = join(pDir, 'package');
    const out = join(pDir, 'linked');
    write(join(pDir, 'dep/plugin_dep.titan'), 'function answer(): integer return 42 end\n');
    runRaw(['-t', join(pDir, 'dep'), '-o', provs, 'plugin_dep'], 0);
    write(join(pDir, 'plugin/plugin.titan'),
      'local dep = import "plugin_dep"\nfunction answer(): integer return dep.answer() end\n');
    runRaw(['-t', join(pDir, 'plugin'), '-o', provs, '--binary-root', provs, 'plugin'], 0);
    rmSync(join(provs, 'plugin.a'));
    rmSync(join(provs, 'plugin_dep.a'));
    assert(existsSync(join(provs, 'plugin.so')) && existsSync(join(provs, 'plugin_dep.so')));

    write(join(pDir, 'app/host.titan'), [
      'local lua = import "lua"',
      'function main(_: {string}): integer',
      '  lua.load([[assert(require("plugin").answer() == 42)]])()',
      '  return 0',
      'end',
      '',
    ].join('\n'));
    runRaw(['-t', join(pDir, 'app'), '-o', out, '--binary-root', provs, '--static', 'host'], 0);
    // Run with clean env and ONLY TITAN_PATH_0_7 pointing to provs (no compiler, no .a files).
    const pRun = spawnSync(join(out, 'host'), [], {
      cwd: pDir,
      env: {
        PATH: '/usr/bin:/bin',
        TITANC: join(pDir, 'no-compiler'),
        TITAN_ROOT: pDir,
        TITAN_PATH_0_7: provs,
      },
      encoding: 'utf8',
    });
    assert.equal(pRun.status, 0, `static host failed:\n${pRun.stdout}\n${pRun.stderr}`);

    // 1b. lto@107: separate modules -> providers + direct incremental exe + plain Lua + source-free archive consumer
    const lDir = join(root, 'lto107');
    const lSrc = join(lDir, 'src');
    const lOut = join(lDir, 'out');
    write(join(lSrc, 'oracle.h'), 'void titan_lto_dead_sentinel(void);\n');
    write(join(lSrc, 'lto_fixture/base.titan'), [
      'local foreign function answer(): int',
      '  local total = 0',
      '  while total < 42 do total = total + 1 end',
      '  return total',
      'end',
      '',
    ].join('\n'));
    write(join(lSrc, 'lto_fixture/facade.titan'), [
      'local base = import "lto_fixture.base.titan"',
      `foreign import "${join(lSrc, 'oracle.h')}"`,
      'function answer(): integer',
      '  local result = base.answer()',
      '  if result ~= 42 then ffi.titan_lto_dead_sentinel() end',
      '  return result as integer',
      'end',
      '',
    ].join('\n'));
    write(join(lSrc, 'direct_app.titan'), [
      'local facade = import "lto_fixture.facade.titan"',
      'function main(_: {string}): integer return facade.answer() - 42 end',
      '',
    ].join('\n'));
    write(join(lSrc, 'sentinel.c'), 'void titan_lto_dead_sentinel(void) {}\n');

    runRaw(['-t', lSrc, '-o', lOut, '-c', '--incremental', 'lto_fixture.base'], 0);
    runRaw(['-t', lSrc, '-o', lOut, '-c', '--incremental', 'lto_fixture.facade'], 0);
    runRaw(['-t', lSrc, '-o', lOut, '-c', '--incremental', 'direct_app'], 0);
    const dirLink = runRaw(['-t', lSrc, '-o', lOut, '--incremental', '-v',
      '--c-source', join(lSrc, 'sentinel.c'), 'direct_app'], 0);
    assert(dirLink.stderr.includes('reused lto_fixture.facade'), dirLink.stderr);
    runExe(join(lOut, 'direct_app'), [], 0);

    // Build provider pair lto_fixture.{so,a} and open from plain Lua via TITAN_PATH_0_7
    const lProv = join(lDir, 'prov');
    runRaw(['-t', lSrc, '-o', lProv, '--incremental', '--c-source', join(lSrc, 'sentinel.c'),
      'lto_fixture.base', 'lto_fixture.facade'], 0);
    assert(existsSync(join(lProv, 'lto_fixture.so')) && existsSync(join(lProv, 'lto_fixture.a')));
    const luaCheck = spawnSync(luaBin, [
      '-E', '-e', 'require "titan"; assert(require("lto_fixture.facade").answer() == 42)',
    ], {
      cwd: lDir,
      env: runtimeEnv({ TITAN_PATH_0_7: `${lProv};${sdkPack}` }),
      encoding: 'utf8',
    });
    assert.equal(luaCheck.status, 0, `lua provider check failed:\n${luaCheck.stdout}\n${luaCheck.stderr}`);

    // Source-free archive-only static consumer (remove .so and sources!)
    const archiveOnly = join(lDir, 'archive-only');
    mkdirSync(archiveOnly, { recursive: true });
    copyFileSync(join(lProv, 'lto_fixture.a'), join(archiveOnly, 'lto_fixture.a'));
    const consSrc = join(lDir, 'consumer-src');
    const consOut = join(lDir, 'consumer-out');
    write(join(consSrc, 'use_archive.titan'), [
      'local facade = import "lto_fixture.facade"',
      'function main(_: {string}): integer return facade.answer() - 42 end',
      '',
    ].join('\n'));
    runRaw(['-t', consSrc, '-o', consOut, '--binary-root', archiveOnly, '--static', 'use_archive'], 0);
    runExe(join(consOut, 'use_archive'), [], 0);

    // 1c. libuv_build@1062 x2: compose source titan.io and source titan.async with compiled-only public producers
    for (const consumer of ['io', 'async']) {
      const cDir = join(root, `stdlib-${consumer}`);
      const cTree = join(cDir, 'tree');
      const cOut = join(cDir, 'out');
      mkdirSync(join(cTree, 'titan'), { recursive: true });
      if (consumer === 'io') {
        copyFileSync(join(repo, 'titan/io.titan'), join(cTree, 'titan/io.titan'));
        write(join(cTree, 'producer_composition_app.titan'), [
          'local io = import "io"',
          'function main(_: {string}): integer',
          '  io.print("compiled-only OS")',
          '  return 0',
          'end',
          '',
        ].join('\n'));
      } else {
        mkdirSync(join(cTree, 'titan/async'), { recursive: true });
        for (const f of readdirSync(join(repo, 'titan/async'))) {
          if (f.endsWith('.titan') || f.endsWith('.h')) {
            copyFileSync(join(repo, 'titan/async', f), join(cTree, 'titan/async', f));
          }
        }
        copyFileSync(join(repo, 'titan/transfer_native.h'), join(cTree, 'titan/transfer_native.h'));
        write(join(cTree, 'producer_composition_app.titan'), [
          'local async = import "async"',
          'function main(_: {string}): integer',
          '  local task = async.run<|integer, value|>(function (): integer',
          '    async.yield()',
          '    return 42',
          '  end)',
          '  async.loop()',
          '  local succeeded, result? = task:status():has_succeeded()',
          '  if succeeded and result == 42 then return 0 end',
          '  return 1',
          'end',
          '',
        ].join('\n'));
      }
      const producer = consumer === 'async' ? 'coroutine' : 'os';
      assert(!existsSync(join(cTree, `titan/${producer}.titan`)));
      const args = ['--tree', cTree, '--output', cOut, '--source-first', '-D_GNU_SOURCE'];
      if (consumer === 'async') args.push('--no-uv-bootstrap');
      args.push(`titan.${consumer}`, 'producer_composition_app');
      runRaw(args, 0);
      const compiledObj = consumer === 'async' ? 'titan/async/async.o' : 'titan/io.o';
      assert(existsSync(join(cOut, compiledObj)), `missing ${compiledObj}`);
      assert(!existsSync(join(cOut, `titan/${producer}.o`)), `unexpected source compile of titan.${producer}`);
      const ran = runExe(join(cOut, 'producer_composition_app'), [], 0);
      if (consumer === 'io') assert.equal(ran.stdout, 'compiled-only OS\n');
    }
  }],

  // =========================================================================
  // 2. compiler_build_scenarios@683, @883, @1412 (installed SDK sources)
  // =========================================================================
  ['cli.batch9a.test_installed_sdk_sources_nominal_owners_and_shared_libraries', async () => {
    // 2a. @683: installed SDK source module rules
    const { sdkDir, libDir } = makeIsolatedSdk('sdk683');
    write(join(libDir, 'fruit/pick/pick.titan'), 'function answer(): integer return add(40) end\n');
    write(join(libDir, 'fruit/pick/internal.titan'), 'local function add(n: integer): integer return n + 2 end\n');
    write(join(libDir, 'sdk_test.titan'), 'this must not be discovered\n');
    write(join(libDir, 'sdk_entry.titan'), 'function main(_: {string}): integer return 0 end\n');

    const sDir = join(root, 's683/src');
    const bDir = join(root, 's683/build');
    write(join(sDir, 'consumer.titan'),
      'local pick = import "fruit.pick"\nfunction main(_: {string}): integer return pick.answer() - 42 end\n');
    write(join(sDir, 'private_consumer.titan'),
      'local pick = import "fruit.pick.titan"\nfunction main(_: {string}): integer return pick.add(40) - 42 end\n');
    write(join(sDir, 'plain.titan'), 'function answer(): integer return 42 end\n');
    write(join(sDir, 'fixture_test.titan'), [
      'local test = import "test"',
      'local pick = import "fruit.pick"',
      'function test_installed(_: test.Context) test.assert(pick.answer() == 42) end',
      '',
    ].join('\n'));
    write(join(sDir, 'uses_sdk.titan'),
      'local pick = import "fruit.pick"\nfunction answer(): integer return pick.answer() end\n');
    write(join(sDir, 'private_library.titan'),
      'local pick = import "fruit.pick.titan"\nfunction answer(): integer return pick.add(40) end\n');

    const env683 = cliEnv({ TITAN_ROOT: sdkDir, TITAN_PATH_0_7: libDir });
    // Source-adjacent import of installed source requires --output
    const adjFail = runRaw(['--incremental', 'consumer'], 1, env683, sDir);
    assert(adjFail.stderr.includes("installed source 'fruit.pick' requires --output DIR"), adjFail.stderr);
    // Authored -c works without creating lock in SDK
    runRaw(['-c', '--incremental', 'plain'], 0, env683, sDir);
    assert(existsSync(join(sDir, 'plain.o')));
    assert(!existsSync(join(libDir, '.titan-build.lock')));
    // --test-dir pointing at SDK is rejected
    const tdFail = runRaw(['--tree', sDir, '--test', '--test-dir', libDir, '-o', bDir], 1, env683, root);
    assert(tdFail.stderr.includes('is outside every --tree source root'), tdFail.stderr);
    // Every positional mode naming an installed SDK source fails InstalledRoot before creating objects
    const badInvocations = [
      ['fruit.pick'],
      ['-c', 'fruit.pick'],
      ['--test', 'fruit.pick'],
      ['--exe', join(root, 's683/not-authored'), 'sdk_entry'],
      ['consumer', 'fruit.pick'],
      ['--lint', 'fruit.pick'],
    ];
    for (let idx = 0; idx < badInvocations.length; idx++) {
      const rejOut = join(root, `s683/rej-${idx}`);
      const args = badInvocations[idx][0] === '--lint'
        ? badInvocations[idx]
        : ['-o', rejOut, ...badInvocations[idx]];
      const r = runRaw(args, 1, env683, sDir);
      assert(r.stderr.includes('is installed in the SDK; titanc builds only authored roots'), r.stderr);
      assert(r.stderr.includes('pass --tree to a checkout of it'), r.stderr);
      assert(!existsSync(join(rejOut, 'fruit')));
      assert(!existsSync(join(rejOut, 'consumer.o')));
      assert(!existsSync(join(rejOut, 'sdk_entry.o')));
    }
    // Consumer: cold build compiles installed source fruit.pick, warm hit reuses both, editing installed source misses and recompiles fruit.pick.
    const c683a = runRaw(['-o', bDir, '--incremental', '-v', 'consumer'], 0, env683, sDir);
    assert(c683a.stderr.includes('compiled consumer'), c683a.stderr);
    assert(existsSync(join(bDir, 'fruit/pick/pick.o')), 'expected installed source fruit/pick/pick.o in program output');
    runExe(join(bDir, 'consumer'), [], 0, runtimeEnv({ TITAN_ROOT: sdkDir, TITAN_PATH_0_7: libDir }));
    const c683w = runRaw(['-o', bDir, '--incremental', '-v', 'consumer'], 0, env683, sDir);
    assert(c683w.stderr.includes('reused consumer'), c683w.stderr);
    assert(c683w.stderr.includes('reused fruit.pick'), c683w.stderr);
    assert(!c683w.stderr.includes('compiled '), c683w.stderr);
    write(join(libDir, 'fruit/pick/internal.titan'), 'local function add(n: integer): integer return n + 3 end\n');
    const c683m = runRaw(['-o', bDir, '--incremental', '-v', 'consumer'], 0, env683, sDir);
    assert(c683m.stderr.includes('compiled fruit.pick'), c683m.stderr);
    runExe(join(bDir, 'consumer'), [], 1, runtimeEnv({ TITAN_ROOT: sdkDir, TITAN_PATH_0_7: libDir }));
    write(join(libDir, 'fruit/pick/internal.titan'), 'local function add(n: integer): integer return n + 2 end\n');
    runRaw(['-o', bDir, '--incremental', 'consumer'], 0, env683, sDir);
    runExe(join(bDir, 'consumer'), [], 0, runtimeEnv({ TITAN_ROOT: sdkDir, TITAN_PATH_0_7: libDir }));

    // Refused -c -o dir fruit.pick must leave a pre-existing object untouched.
    const keepDir = join(root, 's683/keep-build');
    const keptObj = join(keepDir, 'fruit/pick/pick.o');
    write(keptObj, 'keep-existing-fruit-pick-object');
    const refKeep = runRaw(['-c', '-o', keepDir, 'fruit.pick'], 1, env683, sDir);
    assert(refKeep.stderr.includes('is installed in the SDK; titanc builds only authored roots'), refKeep.stderr);
    assert.equal(readFileSync(keptObj, 'utf8'), 'keep-existing-fruit-pick-object');

    // Authored --tree containing fruit/pick overrides the installed SDK source cleanly.
    const ovDir = join(root, 's683/override');
    const ovOut = join(root, 's683/ov-out');
    write(join(ovDir, 'fruit/pick.titan'), 'function answer(): integer return 99 end\n');
    runRaw(['-t', ovDir, '-o', ovOut, '-c', 'fruit.pick'], 0, env683, sDir);
    assert(existsSync(join(ovOut, 'fruit/pick.o')));

    // Compiled provider case emits zero fruit/ objects in the consumer build tree.
    const ovProv = join(root, 's683/ov-prov');
    const provOut = join(root, 's683/prov-out');
    runRaw(['-t', ovDir, '-o', ovProv, 'fruit.pick'], 0, env683, sDir);
    runRaw(['-t', sDir, '--binary-root', ovProv, '-o', provOut, 'consumer'], 0,
      cliEnv({ TITAN_ROOT: sdkDir, TITAN_PATH_0_7: `${ovProv};${libDir}` }), sDir);
    assert(!existsSync(join(provOut, 'fruit')), 'compiled provider consumer must not emit fruit/ objects');
    runExe(join(provOut, 'consumer'), [], 57,
      runtimeEnv({ TITAN_ROOT: sdkDir, TITAN_PATH_0_7: `${ovProv};${libDir}` }));

    // private_consumer and --test work cleanly with -o.
    runRaw(['-o', bDir, '--incremental', 'private_consumer'], 0, env683, sDir);
    runExe(join(bDir, 'private_consumer'), [], 0, runtimeEnv({ TITAN_ROOT: sdkDir, TITAN_PATH_0_7: libDir }));
    runRaw(['-o', bDir, '--incremental', '--test', 'fixture_test'], 0, env683, sDir);
    const t683 = runExe(join(bDir, 'fixture_test'), [], 0, runtimeEnv({ TITAN_ROOT: sdkDir, TITAN_PATH_0_7: libDir }));
    assert(t683.stdout.includes('fixture_test.test_installed'), t683.stdout);
    // Library using installed source via public import succeeds; private import fails InstalledCollaboration.
    const libOut = join(bDir, 'lib');
    runRaw(['-o', libOut, '--incremental', 'uses_sdk'], 0, env683, sDir);
    assert(existsSync(join(libOut, 'uses_sdk.so')) && existsSync(join(libOut, 'uses_sdk.a')));
    const privLibFail = runRaw(['-o', join(bDir, 'privlib'), '--incremental', 'private_library'], 1, env683, sDir);
    assert(privLibFail.stderr.includes("explicit source import 'fruit.pick.titan' crosses an installed package boundary"),
      privLibFail.stderr);
    assert(!existsSync(join(libDir, '.titan-build.lock')));

    // 2b. @883: compiled nominal owners exposed by an installed source without linking them into a library
    const { sdkDir: sdk883, libDir: lib883 } = makeIsolatedSdk('sdk883');
    const t883 = join(root, 's883');
    write(join(t883, 'owner/model.h'), 'typedef struct cell { int unused; } cell;\n');
    write(join(t883, 'owner/model.titan'), [
      'foreign import "model.h"',
      'record Cell serial: integer; local data: foreign cell end',
      'function Cell.new(serial: integer): Cell local data = foreign cell.new(); return { serial = serial, data = data } end',
      '',
    ].join('\n'));
    write(join(lib883, 'units.h'), 'typedef struct quantity { int unused; } quantity;\n');
    write(join(lib883, 'units.titan'), [
      'foreign import "units.h"',
      'record Quantity count: integer; local data: foreign quantity end',
      'function Quantity.new(count: integer): Quantity local data = foreign quantity.new(); return { count = count, data = data } end',
      '',
    ].join('\n'));
    write(join(lib883, 'instruments/meter.titan'), [
      'local strings = import "string"',
      'local model = import "model"',
      'local units = import "units"',
      'type Quantity = units.Quantity',
      'function measure(): Quantity return units.Quantity(7) end',
      'function cell(): model.Cell return model.Cell(42) end',
      'function writer(): strings.StringWriter return strings.writer() end',
      '',
    ].join('\n'));
    write(join(t883, 'library/via.titan'), [
      'local meter = import "instruments.meter"',
      'type Quantity = meter.Quantity',
      'function measure(): Quantity return meter.measure() end',
      'function text(): string',
      '  local writer = meter.writer()',
      '  writer:write("shared")',
      '  return writer:drain() .. ":" .. meter.cell().serial',
      'end',
      '',
    ].join('\n'));
    write(join(t883, 'app/nominal.titan'), [
      'local via = import "via"',
      'function main(_: {string}): integer',
      '  if via.text() ~= "shared:42" or via.measure().count ~= 7 then return 1 end',
      '  return 0',
      'end',
      '',
    ].join('\n'));
    write(join(t883, 'app/model_only.titan'), [
      'local model = import "model"',
      'function main(_: {string}): integer return model.Cell(42).serial - 42 end',
      '',
    ].join('\n'));

    const env883 = cliEnv({ TITAN_ROOT: sdk883, TITAN_PATH_0_7: lib883 });
    // Build compiled owner `model` into sdk lib883
    runRaw(['-t', join(t883, 'owner'), '-o', lib883, 'model'], 0, env883);
    // Build library `via` using installed source `instruments.meter` (which uses compiled `model` and installed `units`)
    const viaOut = join(t883, 'via-out');
    runRaw(['-t', join(t883, 'library'), '-o', viaOut, 'via'], 0, env883);
    assert(existsSync(join(viaOut, 'via.so')) && existsSync(join(viaOut, 'via.a')));
    // Build and run apps consuming `via` and `model`
    const appOut883 = join(t883, 'app-out');
    const bin883 = `${viaOut};${lib883}`;
    runRaw(['-t', join(t883, 'app'), '-o', appOut883, '--binary-root', viaOut, 'nominal'], 0,
      cliEnv({ TITAN_ROOT: sdk883, TITAN_PATH_0_7: bin883 }));
    runExe(join(appOut883, 'nominal'), [], 0, runtimeEnv({ TITAN_ROOT: sdk883, TITAN_PATH_0_7: bin883 }));
    runRaw(['-t', join(t883, 'app'), '-o', appOut883, 'model_only'], 0, env883);
    runExe(join(appOut883, 'model_only'), [], 0, runtimeEnv({ TITAN_ROOT: sdk883, TITAN_PATH_0_7: lib883 }));

    // 2c. @1412: two libraries sharing one application-owned installed source (`shared.counter` + `shared.seed`)
    const { sdkDir: sdk1412, libDir: lib1412 } = makeIsolatedSdk('sdk1412');
    const t1412 = join(root, 's1412');
    write(join(lib1412, 'shared/seed.titan'), [
      'local initializations = 0',
      'function start(): integer initializations = initializations + 1; return 40 end',
      'function started(): integer return initializations end',
      '',
    ].join('\n'));
    write(join(lib1412, 'shared/counter.h'), 'typedef struct counter_private { int unused; } counter_private;\n');
    write(join(lib1412, 'shared/counter.titan'), [
      'local seed = import "shared.seed"',
      'foreign import "counter.h"',
      'record Ticket serial: integer; local storage: foreign counter_private end',
      'function Ticket.new(serial: integer): Ticket local storage = foreign counter_private.new(); return { serial = serial, storage = storage } end',
      'function Ticket:code(): integer return self.serial + 100 end',
      'serial = 0',
      'function next(): Ticket serial = serial + 1; return Ticket(serial) end',
      'function started(): integer return seed.started() end',
      'foreign function initial_serial(): int return 40 end',
      'do serial = seed.start() end',
      '',
    ].join('\n'));
    write(join(t1412, 'left/left/live.titan'), [
      'local counter = import "shared.counter"',
      'type Ticket = counter.Ticket',
      'function next(): Ticket return counter.next() end',
      'function started(): integer return counter.started() end',
      '',
    ].join('\n'));
    write(join(t1412, 'right/right/live.titan'), [
      'local counter = import "shared.counter"',
      'type Ticket = counter.Ticket',
      'function next(): Ticket return counter.next() end',
      'function started(): integer return counter.started() end',
      '',
    ].join('\n'));
    write(join(t1412, 'app/host.titan'), [
      'local left = import "left.live"',
      'local right = import "right.live"',
      'function main(_: {string}): integer',
      '  const a = left.next()',
      '  const b = right.next()',
      '  if a:code() ~= 141 or b:code() ~= 142 then return 1 end',
      '  if left.started() ~= 1 or right.started() ~= 1 then return 2 end',
      '  return 0',
      'end',
      '',
    ].join('\n'));

    const env1412 = cliEnv({ TITAN_ROOT: sdk1412, TITAN_PATH_0_7: lib1412 });
    const lOut1412 = join(t1412, 'left-out');
    const rOut1412 = join(t1412, 'right-out');
    const aOut1412 = join(t1412, 'app-out');
    runRaw(['-t', join(t1412, 'left'), '-o', lOut1412, 'left.live'], 0, env1412);
    runRaw(['-t', join(t1412, 'right'), '-o', rOut1412, 'right.live'], 0, env1412);
    const allProvs = `${lOut1412};${rOut1412};${lib1412}`;
    runRaw(['-t', join(t1412, 'app'), '-o', aOut1412, '--binary-root', `${lOut1412};${rOut1412}`, 'host'], 0,
      cliEnv({ TITAN_ROOT: sdk1412, TITAN_PATH_0_7: allProvs }));
    runExe(join(aOut1412, 'host'), [], 0, runtimeEnv({ TITAN_ROOT: sdk1412, TITAN_PATH_0_7: allProvs }));
  }],

  // =========================================================================
  // 3. compiler_build_scenarios@1929 & @2583, build_coordination@900,
  //    provider_link_pipeline@576
  // =========================================================================
  ['cli.batch9a.test_incremental_server_scenarios_recovery_concurrency_and_signals', async () => {
    // 3a. @1929: incremental server app + --test, header/define invalidation, injected link fail recovery, truncated .o
    const s1929 = join(root, 's1929');
    const src = join(s1929, 'src');
    const out = join(s1929, 'build');
    const appExe = join(s1929, 'bin/titan-language-server');
    const testExe = join(s1929, 'bin/server-tests');
    const failMarker = join(s1929, 'fail-next-link');

    write(join(src, 'cfg.h'), '#ifndef CFG_VAL\n#define CFG_VAL 10\n#endif\nstatic inline int cfg_val(void) { return CFG_VAL; }\n');
    write(join(src, 'fixture/app.titan'), [
      'foreign import "cfg.h"',
      'function score(): integer return ffi.cfg_val() as integer end',
      '',
    ].join('\n'));
    write(join(src, 'fixture/unrelated.titan'), 'function tag(): integer return 7 end\n');
    write(join(src, 'titan_language_server.titan'), [
      'local app = import "fixture.app"',
      'local un = import "fixture.unrelated"',
      'function main(_: {string}): integer return app.score() + un.tag() end',
      '',
    ].join('\n'));
    write(join(src, 'fixture/app_test.titan'), [
      'local test = import "test"',
      'local app = import "fixture.app"',
      'function test_initial(_: test.Context) test.assert(app.score() >= 10) end',
      '',
    ].join('\n'));

    const ccWrap = write(join(s1929, 'cc-wrap.sh'), [
      '#!/bin/sh',
      `if [ -f "${failMarker}" ]; then`,
      '  is_comp=no; out=""; prev=""',
      '  for a in "$@"; do',
      '    case "$a" in -c|-E|-###|-print-*|*--version*) is_comp=yes ;; esac',
      '    if [ "$prev" = "-o" ]; then out="$a"; fi',
      '    prev="$a"',
      '  done',
      '  if [ "$is_comp" = no ]; then',
      `    rm -f "${failMarker}"`,
      '    : > "$out"',
      '    printf "injected linker failure after creating empty output\\n" >&2',
      '    exit 91',
      '  fi',
      'fi',
      `exec "${clang}" "$@"`,
      '',
    ].join('\n'));
    chmodSync(ccWrap, 0o755);
    const envWrap = cliEnv({ TITAN_CLANG: ccWrap });

    // Cold app, warm no-op app, & test build
    runRaw(['--incremental', '-v', '-I', src, '-t', src, '-o', out, '--static', '--exe', appExe, 'titan_language_server'], 0, envWrap);
    runExe(appExe, [], 17);
    const warmApp = runRaw(['--incremental', '-v', '-I', src, '-t', src, '-o', out, '--static', '--exe', appExe, 'titan_language_server'], 0, envWrap);
    assert(!warmApp.stderr.includes('compiled '), warmApp.stderr);
    assert(warmApp.stderr.includes('reused fixture.app'), warmApp.stderr);
    assert(warmApp.stderr.includes('reused titan_language_server'), warmApp.stderr);
    runRaw(['--incremental', '-v', '-I', src, '-t', src, '-o', out, '--static', '--test', '--test-dir', join(src, 'fixture'),
      '--exe', testExe], 0, envWrap);
    const tRun1 = runExe(testExe, [], 0);
    assert(tRun1.stdout.includes('fixture.app_test.test_initial'), tRun1.stdout);

    // Header change triggers incremental rebuild, then inject link failure leaving empty staged output
    write(join(src, 'cfg.h'), '#ifndef CFG_VAL\n#define CFG_VAL 15\n#endif\nstatic inline int cfg_val(void) { return CFG_VAL; }\n');
    writeFileSync(failMarker, 'fail');
    const failRes = runRaw(['--incremental', '-v', '-I', src, '-t', src, '-o', out, '--static', '--exe', appExe, 'titan_language_server'], 1, envWrap);
    assert(failRes.stderr.includes('injected linker failure'), failRes.stderr);
    // Previous executable preserved intact!
    runExe(appExe, [], 17);
    // Immediate retry succeeds cleanly (reusing objects) and produces updated exit code 22!
    const retryRes = runRaw(['--incremental', '-v', '-I', src, '-t', src, '-o', out, '--static', '--exe', appExe, 'titan_language_server'], 0, envWrap);
    assert(retryRes.stderr.includes('reused fixture.unrelated'), retryRes.stderr);
    runExe(appExe, [], 22);

    // Truncated primary .o recovers by rebuilding ONLY fixture.unrelated while reusing fixture.app!
    writeFileSync(join(out, 'fixture/unrelated.o'), 'truncated');
    const recRes = runRaw(['--incremental', '-v', '-I', src, '-t', src, '-o', out, '--static', '--exe', appExe, 'titan_language_server'], 0, envWrap);
    assert(recRes.stderr.includes('compiled fixture.unrelated'), recRes.stderr);
    assert(recRes.stderr.includes('reused fixture.app'), recRes.stderr);
    runExe(appExe, [], 22);

    // 3b. @2583: concurrent application and --test titanc invocations sharing one output tree
    const shared2583 = join(root, 's2583-out');
    const [concApp, concTest] = await Promise.all([
      spawnAsync(tool, ['--incremental', '-I', src, '-t', src, '-o', shared2583, '--static', '--exe', join(s1929, 'bin/c-app'), 'titan_language_server'], cliEnv()),
      spawnAsync(tool, ['--incremental', '-I', src, '-t', src, '-o', shared2583, '--static', '--test', '--test-dir', join(src, 'fixture'), '--exe', join(s1929, 'bin/c-test')], cliEnv()),
    ]);
    assert.equal(concApp.status, 0, concApp.stderr);
    assert.equal(concTest.status, 0, concTest.stderr);
    runExe(join(s1929, 'bin/c-app'), [], 22);
    runExe(join(s1929, 'bin/c-test'), [], 0);

    // 3c. build_coordination@900: killed final-link coordinator cannot overwrite an external successor
    const s900 = join(root, 's900');
    write(join(s900, 'first/app.titan'), 'function main(_: {string}): integer return 11 end\n');
    write(join(s900, 'second/app.titan'), 'function main(_: {string}): integer return 22 end\n');
    const firstOut = join(s900, 'out-1');
    const secondOut = join(s900, 'out-2');
    const sharedExe = join(s900, 'delivery/shared-image');
    const stageMarker = join(s900, 'first-link-started');
    const releaseFile = join(s900, 'release-first');
    const doneMarker = join(s900, 'first-link-done');
    const holdCc = write(join(s900, 'hold-cc.sh'), [
      '#!/bin/sh',
      'is_link=yes; out=""; prev=""',
      'for a in "$@"; do',
      '  case "$a" in -c|-E|-fsyntax-only|-print-*) is_link=no ;; esac',
      '  if [ "$prev" = "-o" ]; then out="$a"; fi',
      '  prev="$a"',
      'done',
      'if [ "$is_link" = yes ] && [ -n "$out" ]; then',
      `  printf '%s' "$out" > "${stageMarker}"`,
      `  n=0; while [ ! -e "${releaseFile}" ] && [ "$n" -lt 400 ]; do sleep 0.05; n=$((n+1)); done`,
      `  "${clang}" "$@"`,
      '  rc=$?',
      `  printf '%s' "$rc" > "${doneMarker}"`,
      '  exit "$rc"',
      'fi',
      `exec "${clang}" "$@"`,
      '',
    ].join('\n'));
    chmodSync(holdCc, 0o755);
    const firstProc = spawn(tool, ['-t', join(s900, 'first'), '-o', firstOut, '--exe', sharedExe, 'app'], {
      cwd: s900,
      env: cliEnv({ TITAN_CLANG: holdCc }),
      stdio: 'ignore',
    });
    const waitStart = Date.now() + 15000;
    while (!existsSync(stageMarker) && Date.now() < waitStart) {
      await new Promise(r => setTimeout(r, 50));
    }
    assert(existsSync(stageMarker), 'first link wrapper never paused');
    // Verify the first linker is writing to a private staged path, NOT directly to sharedExe!
    const stagedTarget = readFileSync(stageMarker, 'utf8').trim();
    assert.notEqual(stagedTarget, sharedExe, 'linker must write to staged path, not final executable');
    // SIGKILL the first coordinator while its linker child is still alive!
    firstProc.kill('SIGKILL');
    const [killCode, killSig] = await new Promise(r => firstProc.once('close', (c, s) => r([c, s])));
    assert.equal(killCode, null, 'killed coordinator must terminate by signal');
    assert.equal(killSig, 'SIGKILL', 'killed coordinator must die by SIGKILL');
    // External successor compiles & publishes sharedExe returning 22.
    runRaw(['-t', join(s900, 'second'), '-o', secondOut, '--exe', sharedExe, 'app'], 0, cliEnv(), s900);
    runExe(sharedExe, [], 22);
    // It also reclaimed the killed coordinator's staging directory, so the orphaned linker,
    // once released, has nowhere to write. Nothing reads its exit status.
    assert(!existsSync(dirname(stagedTarget)), 'successor must reclaim the killed coordinator\'s staging directory');
    writeFileSync(releaseFile, 'go');
    const waitDone = Date.now() + 10000;
    while (!existsSync(doneMarker) && Date.now() < waitDone) {
      await new Promise(r => setTimeout(r, 50));
    }
    assert(existsSync(doneMarker), 'orphaned linker child did not finish');
    assert(!existsSync(dirname(stagedTarget)), 'orphaned linker child must not bring the staging directory back');
    // Successor's executable MUST remain intact (exit 22, never overwritten by exit 11)!
    runExe(sharedExe, [], 22);

    // 3d. provider_link_pipeline@576 (Item 68): TERM/HUP/INT kill & reap the active linker,
    // remove all .titan-stage-* dirs, leave zero published outputs, and exit 143/129/130.
    for (const [sigName, wantCode] of [['SIGTERM', 143], ['SIGHUP', 129], ['SIGINT', 130]]) {
      const s576 = join(root, `s576-${sigName}`);
      write(join(s576, 'src/pkg/left.titan'), 'function a(): integer return 1 end\n');
      write(join(s576, 'src/pkg/right.titan'), 'function b(): integer return 2 end\n');
      const out576 = join(s576, 'out');
      const start576 = join(s576, 'link-started');
      const rel576 = join(s576, 'link-release');
      const done576 = join(s576, 'link-done');
      const cc576 = write(join(s576, 'cc576.sh'), [
        '#!/bin/sh',
        'for a in "$@"; do',
        '  if [ "$a" = "-shared" ]; then',
        `    printf '%s' "$$" > "${start576}"`,
        `    n=0; while [ ! -e "${rel576}" ] && [ "$n" -lt 200 ]; do sleep 0.05; n=$((n+1)); done`,
        `    "${clang}" "$@"`,
        '    rc=$?',
        `    printf '%s' "$rc" > "${done576}"`,
        '    exit "$rc"',
        '  fi',
        'done',
        `exec "${clang}" "$@"`,
        '',
      ].join('\n'));
      chmodSync(cc576, 0o755);
      const sigChild = spawn(tool, ['-t', join(s576, 'src'), '-o', out576, 'pkg.left', 'pkg.right'], {
        cwd: s576,
        env: cliEnv({ TITAN_CLANG: cc576 }),
        stdio: 'ignore',
      });
      try {
        const w576 = Date.now() + 15000;
        while (!existsSync(start576) && Date.now() < w576) {
          await new Promise(r => setTimeout(r, 50));
        }
        assert(existsSync(start576), `${sigName}: shared link never started`);
        const linkerPid = Number(readFileSync(start576, 'utf8').trim());
        assert(Number.isInteger(linkerPid) && linkerPid > 0, `${sigName}: invalid linker pid`);
        sigChild.kill(sigName);
        const [sigCode, sigSignal] = await new Promise(r => sigChild.once('close', (c, s) => r([c, s])));
        assert.equal(sigCode, wantCode, `${sigName}: expected exit ${wantCode}, got code=${sigCode} sig=${sigSignal}`);
        assert.equal(sigSignal, null, `${sigName}: expected graceful signal exit status, not raw signal ${sigSignal}`);
        let alive = false;
        try { process.kill(linkerPid, 0); alive = true; } catch (e) { assert.equal(e.code, 'ESRCH'); }
        assert.equal(alive, false, `${sigName}: linker child pid ${linkerPid} still alive after titanc exited`);
        assert(!existsSync(done576), `${sigName}: linker child ran to completion after signal`);
        assert(!existsSync(join(out576, 'pkg.so')), `${sigName}: interrupted build must not publish pkg.so`);
        assert(!existsSync(join(out576, 'pkg.a')), `${sigName}: interrupted build must not publish pkg.a`);
        const leftoverStages = existsSync(out576)
          ? readdirSync(out576).filter(name => name.startsWith('.titan-stage-'))
          : [];
        assert.deepEqual(leftoverStages, [], `${sigName}: leftover staging dirs: ${leftoverStages.join(', ')}`);
      } finally {
        writeFileSync(rel576, 'go');
      }
    }
  }],

  // =========================================================================
  // 4. Linux-runnable rockspec_spec rows (@658, @1827, @2608, @2788, @3478, @3579)
  // =========================================================================
  ['cli.batch9a.test_linux_makefile_win_openssl_observation_and_source_rock', async () => {
    const cleanMakeEnv = (extra = {}) => stripAmbient({ ...process.env, ...extra }, extra);

    // 4a. rockspec@2608: Makefile.win preserves Windows Lua linker options unsplit & first
    const w2608 = join(root, 'mwin-2608');
    const r2608 = spawnSync('make', [
      '--no-print-directory', '-n', '-f', join(repo, 'Makefile.win'),
      `WINDOWS_BUILD_ROOT=${w2608}`,
      'MAKE=printf \'<%s>\\n\'',
      'LUA_LDFLAGS=-Lsentinel -Wl,--as-needed',
      `--old-file=${w2608}/lua-5.5.1/src/lua-windows.res`,
      'lua-build',
    ], { cwd: repo, env: cleanMakeEnv(), encoding: 'utf8' });
    assert.equal(r2608.status, 0, r2608.stderr);
    for (const v of ['MYLDFLAGS', 'MYDLLFLAGS']) {
      const m = r2608.stdout.match(new RegExp(`${v}='([^']+)'`));
      assert(m, `missing ${v} in:\n${r2608.stdout}`);
      assert(m[1].startsWith('-Lsentinel -Wl,--as-needed'), `${v}=${m[1]}`);
    }
    assert(!existsSync(w2608));

    // 4b. rockspec@2788: build_windows_native.sh installs Windows OpenSSL headers as writable files (bundled & system)
    const w2788 = join(root, 'mwin-2788');
    const tools = join(w2788, 'tools');
    mkdirSync(tools, { recursive: true });
    write(join(tools, 'cmake'), '#!/bin/sh\nexit 0\n');
    write(join(tools, 'cygpath'), '#!/bin/sh\nset -eu\ntest "$1" = -u\nprintf \'%s\\n\' "$2"\n');
    write(join(tools, 'llvm-dlltool'), [
      '#!/bin/sh', 'set -eu',
      'case "$3" in',
      '  */libcrypto.dll.a) printf "libcrypto-4-x64.dll\\n" ;;',
      '  */libssl.dll.a) printf "libssl-4-x64.dll\\n" ;;',
      '  *) exit 2 ;;',
      'esac', '',
    ].join('\n'));
    write(join(tools, 'perl'), '#!/bin/sh\nset -eu\ntest -d apps/include\n: > Makefile\n');
    write(join(tools, 'make'), [
      '#!/bin/sh', 'set -eu', 'dir="$2"',
      'mkdir -p "$dir/include/openssl"',
      'printf "generated\\n" > "$dir/include/openssl/asn1.h"',
      'chmod 0444 "$dir/include/openssl/asn1.h"',
      'for n in libcrypto-4-x64.dll libssl-4-x64.dll libcrypto.dll.a libssl.dll.a; do printf "%s\\n" "$n" > "$dir/$n"; done',
      '',
    ].join('\n'));
    for (const f of ['cmake', 'cygpath', 'llvm-dlltool', 'perl', 'make']) chmodSync(join(tools, f), 0o755);
    const fakePath = `${tools}:${process.env.PATH || '/usr/bin:/bin'}`;

    const bBuild = join(w2788, 'bundled-build');
    const bPref = join(w2788, 'bundled-prefix');
    mkdirSync(join(bPref, 'bin'), { recursive: true });
    mkdirSync(join(bPref, 'lib'), { recursive: true });
    mkdirSync(join(bPref, 'include'), { recursive: true });
    const srcSsl = write(join(bBuild, 'native-src/openssl-4.1.0/include/openssl/ssl.h'), 'source\n');
    chmodSync(srcSsl, 0o444);
    const rb = spawnSync('bash', [join(repo, 'scripts/build_windows_native.sh'), bBuild, bPref], {
      cwd: repo,
      env: cleanMakeEnv({ MSYSTEM: 'CLANG64', OPENSSL_MODE: 'bundled', PATH: fakePath }),
      encoding: 'utf8',
    });
    assert.equal(rb.status, 0, rb.stdout + rb.stderr);
    for (const h of ['asn1.h', 'ssl.h']) {
      const st = statSync(join(bPref, 'include/openssl', h));
      assert.equal(st.mode & 0o600, 0o600, `${h} not owner-writable`);
    }

    const sBuild = join(w2788, 'sys-build');
    const sPref = join(w2788, 'sys-prefix');
    mkdirSync(join(sPref, 'bin'), { recursive: true });
    mkdirSync(join(sPref, 'lib'), { recursive: true });
    mkdirSync(join(sPref, 'include'), { recursive: true });
    const sOssl = join(w2788, 'sys-openssl');
    for (const d of ['libcrypto-4-x64.dll', 'libssl-4-x64.dll']) write(join(sOssl, 'bin', d), d + '\n');
    for (const l of ['libcrypto.dll.a', 'libssl.dll.a']) write(join(sOssl, 'lib', l), l + '\n');
    const sysAsn = write(join(sOssl, 'include/openssl/asn1.h'), 'system\n');
    chmodSync(sysAsn, 0o444);
    const rs = spawnSync('bash', [join(repo, 'scripts/build_windows_native.sh'), sBuild, sPref], {
      cwd: repo,
      env: cleanMakeEnv({ MSYSTEM: 'CLANG64', OPENSSL_MODE: 'system', OPENSSL_PREFIX: sOssl, PATH: fakePath }),
      encoding: 'utf8',
    });
    assert.equal(rs.status, 0, rs.stdout + rs.stderr);
    assert.equal(statSync(join(sPref, 'include/openssl/asn1.h')).mode & 0o600, 0o600);

    // 4c. rockspec@3478: Makefile.win does not launch wrappers under -n/-q/-t observation modes
    const w3478 = join(root, 'mwin-3478');
    const t3478 = join(w3478, 'tools');
    mkdirSync(t3478, { recursive: true });
    for (const mode of ['-n', '-q', '-t']) {
      for (const target of ['titan-stdlib-test-build', 'titan-native-coverage-build', 'rock-test']) {
        const marker = join(w3478, `ran-${mode}-${target}`);
        const fakeBash = write(join(t3478, 'bash'), `#!/bin/sh\n: > "${marker}"\nexit 93\n`);
        chmodSync(fakeBash, 0o755);
        const r = spawnSync('make', [
          '--no-print-directory', mode, '-f', join(repo, 'Makefile.win'),
          `PREFIX=${join(w3478, 'absent SDK')}`,
          `WINDOWS_BUILD_ROOT=${join(w3478, 'absent outputs')}`,
          'SHELL=/bin/bash', target,
        ], {
          cwd: repo,
          env: cleanMakeEnv({ PATH: `${t3478}:${process.env.PATH || '/usr/bin:/bin'}` }),
          encoding: 'utf8',
        });
        assert.equal(r.status === 0, mode !== '-q', `${mode} ${target}: ${r.stdout}${r.stderr}`);
        assert(!existsSync(marker), `wrapper launched under ${mode} ${target}`);
        assert(!existsSync(join(w3478, 'absent SDK')));
        assert(!existsSync(join(w3478, 'absent outputs')));
      }
    }

    // 4d. rockspec@3579: Makefile.win reuses prebuilt Windows lua.exe & luarocks.exe without source/build tools
    const w3579 = join(root, 'mwin-3579');
    const pref3579 = join(w3579, 'prepared prefix');
    const build3579 = join(w3579, 'windows build');
    write(join(pref3579, 'bin/lua.exe'), 'prebuilt lua\n');
    write(join(pref3579, 'bin/luarocks.exe'), 'prebuilt luarocks\n');
    const r3579 = spawnSync('make', [
      '--no-print-directory', '-f', join(repo, 'Makefile.win'),
      `PREFIX=${pref3579}`, `WINDOWS_BUILD_ROOT=${build3579}`,
      `LUA_DIR=${join(w3579, 'missing-lua')}`, 'CC=false', 'RC=false',
      'lua', 'luarocks',
    ], { cwd: repo, env: cleanMakeEnv(), encoding: 'utf8' });
    assert.equal(r3579.status, 0, r3579.stdout + r3579.stderr);
    assert.equal(readFileSync(join(pref3579, 'bin/lua.exe'), 'utf8'), 'prebuilt lua\n');
    assert.equal(readFileSync(join(pref3579, 'bin/luarocks.exe'), 'utf8'), 'prebuilt luarocks\n');
    assert(!existsSync(build3579));
    assert(!existsSync(join(pref3579, 'etc')));

    // 4e. rockspec@658 & @1827: ABI 3 source-rock file inventory completeness & rockspec hook lifecycle
    const prevCwd = process.cwd();
    process.chdir(repo);
    let srcInventory;
    try {
      srcInventory = sourceFiles();
    } finally {
      process.chdir(prevCwd);
    }
    assert(srcInventory.includes('src/titan-compiler/driver.titan'));
    assert(srcInventory.includes('titan/math.titan'));
    assert(srcInventory.includes('titan-runtime/titan.c'));
    assert(srcInventory.includes('scripts/abi3.mk'));
    assert(srcInventory.includes('scripts/titan_install.lua'));
    assert(srcInventory.includes('vendor/libbacktrace/dependencies.tsv'));
    assert(srcInventory.includes('vendor/windows-native/dependencies.tsv'));
    for (const rsName of ['titan-0.7.4-1.rockspec', 'titan-browser-0.7.4-1.rockspec']) {
      const checkLua = spawnSync(luaBin, [
        '-E', '-e',
        `local env = {}; assert(loadfile(${JSON.stringify(join(repo, rsName))}, "t", env))(); ` +
        'assert(env.rockspec_format == "3.0" and env.version == "0.7.4-1" and env.hooks.post_install:find("titan_install.lua", 1, true))',
      ], { cwd: repo, env: cleanMakeEnv(), encoding: 'utf8' });
      assert.equal(checkLua.status, 0, checkLua.stderr);
    }
    // Live titan_install.lua publish & uninstall preserves unrelated tree files and removes only Titan files
    const lc = join(root, 'lifecycle-1827');
    const rockPriv = join(lc, 'rocks/titan/0.7.4-1');
    const treePref = join(lc, 'tree');
    write(join(rockPriv, 'titan-sdk/include/titan.h'), 'hdr\n');
    write(join(rockPriv, 'titan-sdk/lib/titan/0.7/target.tpk'), 'tpk\n');
    write(join(rockPriv, 'titan-sdk/share/titan/LICENSE'), 'MIT\n');
    mkdirSync(join(rockPriv, 'titan-sdk/bin'), {recursive: true});
    copyFileSync(join(sdk, 'bin/titan-installer'), join(rockPriv, 'titan-sdk/bin/titan-installer'));
    write(join(treePref, 'include/unrelated.h'), 'keep\n');
    const pubRes = spawnSync(luaBin, [
      join(repo, 'scripts/titan_install.lua'), 'publish',
      rockPriv, treePref, treePref, 'unused-luarocks',
    ], { cwd: repo, env: runtimeEnv(), encoding: 'utf8' });
    assert.equal(pubRes.status, 0, pubRes.stdout + pubRes.stderr);
    assert.equal(readFileSync(join(treePref, 'include/titan.h'), 'utf8'), 'hdr\n');
    assert.equal(readFileSync(join(treePref, 'include/unrelated.h'), 'utf8'), 'keep\n');
    assert(existsSync(join(treePref, 'lib/titan/0.7/target.tpk')));
  }],
]);

rmSync(root, { recursive: true, force: true });
console.log('PASS: Batch 9A live ABI 3 CLI, runtime, and Makefile.win regressions');
