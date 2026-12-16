#!/usr/bin/env node
// Live ABI 3 CLI regressions for Batch 6A:
//   - spec/coder/test_root_discovery_spec.lua CLI rows (L1396..L1653)
//   - spec/coder/test_runner_spec.lua (L391..L1009)
//   - spec/coder/folder_modules_spec.lua (L322..L853)
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { runCases } from './compiler_cases.mjs';

const [outRoot, cli, abi3Sdk, llvmWorker, queryWorker] = process.argv.slice(2);
assert(queryWorker, 'usage: check_batch6a_cli.mjs OUT DRIVER ABI3_SDK LLVM_WORKER QUERY_WORKER');

mkdirSync(resolve(outRoot), { recursive: true });
const root = mkdtempSync(join(resolve(outRoot), 'b6a-'));
const tool = resolve(cli);
const sdkDir = resolve(abi3Sdk);
const packDir = join(sdkDir, 'lib/titan/0.7');
assert(existsSync(join(packDir, 'target.tpk')), `missing target.tpk in ${packDir}`);
assert(existsSync(join(packDir, 'titan.a')), `missing titan.a in ${packDir}`);
const bindir = execFileSync('llvm-config', ['--bindir'], { encoding: 'utf8' }).trim();
const clang = join(bindir, 'clang');
const ar = join(bindir, 'llvm-ar');
const resources = execFileSync(clang, ['-print-resource-dir'], { encoding: 'utf8' }).trim();

function cleanEnv(extra = {}) {
  const env = {
    ...process.env,
    TITAN_CLANG: clang,
    TITAN_CLANG_RESOURCES: resources,
    TITAN_AR: ar,
    TITAN_LLVM_WORKER: resolve(llvmWorker),
    TITAN_CLANG_WORKER: resolve(queryWorker),
    ...extra,
  };
  for (const k of ['TITAN_TARGET', 'TITAN_TARGET_PACK', 'TITAN_PATH_0_7', 'TITAN_PATH',
    'TITAN_PATH_0_6', 'TITAN_EXTRA_CPPFLAGS', 'TITAN_EXTRA_CFLAGS', 'TITAN_EXTRA_LDFLAGS',
    'TITAN_JOBS', 'BINARYEN_ROOT', 'LIBRARY_PATH', 'COMPILER_PATH', 'LD_RUN_PATH',
    'GCC_EXEC_PREFIX', 'CPATH', 'C_INCLUDE_PATH', 'TITAN_FILTER']) {
    if (!(k in extra)) delete env[k];
  }
  return env;
}

function runRaw(args, expectedStatus, env = cleanEnv(), cwd = root) {
  const res = spawnSync(tool, args, { cwd, env, encoding: 'utf8' });
  assert.equal(res.status, expectedStatus,
    `expected ${expectedStatus}, got ${res.status} for ${args.join(' ')}\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`);
  return res;
}

function runExe(exe, args = [], expectedStatus = 0, env = cleanEnv({ TITAN_PATH_0_7: packDir }), cwd = root) {
  const res = spawnSync(exe, args, { cwd, env, encoding: 'utf8' });
  assert.equal(res.status, expectedStatus,
    `exe ${exe} ${args.join(' ')} expected ${expectedStatus}, got ${res.status}\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`);
  return res;
}

function write(rel, content) {
  const file = join(root, rel);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
  return file;
}

function listCases(exe, extraArgs = [], env = cleanEnv({ TITAN_PATH_0_7: packDir })) {
  const r = runExe(exe, extraArgs, 0, env);
  const out = [];
  for (const line of r.stdout.split('\n')) {
    const m = /^\[       OK \] (\S+)/.exec(line);
    if (m) out.push(m[1]);
  }
  return out;
}

const stdArgs = ['--target-pack', packDir, '--binary-root', packDir];
const logFile = join(resolve(outRoot), 'batch6a-cli.log');

await runCases(logFile, [
  // =========================================================================
  // 1. spec/coder/test_root_discovery_spec.lua CLI rows (L1396..L1653)
  // =========================================================================
  ['cli.batch6a.test_discovery_cli_order_symlink_incremental_and_refresh', () => {
    // L1396: bytewise automatic order chooses A_tests as default executable owner
    write('ord/z_tests.titan', 'local t = import "titan.test"\nfunction test_pass(_: t.Context) end\n');
    write('ord/A_tests.titan', 'local t = import "titan.test"\nfunction test_pass(_: t.Context) end\n');
    const ordOut = join(root, 'out-ord');
    runRaw([...stdArgs, '-t', 'ord', '--test', '--test-dir', 'ord', '-o', ordOut], 0);
    assert(existsSync(join(ordOut, 'A_tests')));
    assert(!existsSync(join(ordOut, 'z_tests')));
    assert.deepEqual(listCases(join(ordOut, 'A_tests')), ['A_tests.test_pass', 'z_tests.test_pass']);

    // L1405: symlinked --test-dir parent hits incremental object & final link cert with zero recompilation!
    write('sym-phys/suite/alpha_tests.titan', 'local t = import "titan.test"\nfunction test_alias(_: t.Context) end\n');
    symlinkSync(join(root, 'sym-phys'), join(root, 'sym-alias'));
    const symOut = join(root, 'out-sym');
    const symExe = join(symOut, 'aliased-tests');
    runRaw([...stdArgs, '-t', 'sym-alias', '--test', '--test-dir', 'sym-phys/suite',
      '--incremental', '-o', symOut, '--exe', symExe], 0);
    assert.deepEqual(listCases(symExe), ['suite.alpha_tests.test_alias']);
    const before = new Date(Date.now() - 60000);
    utimesSync(symExe, before, before);
    const beforeMs = statSync(symExe).mtimeMs;
    const warmSym = runRaw([...stdArgs, '-v', '-t', 'sym-alias', '--test', '--test-dir', 'sym-alias/suite',
      '--incremental', '-o', symOut, '--exe', symExe], 0);
    assert.equal(statSync(symExe).mtimeMs, beforeMs, 'L1405 symlinked parent must hit final link cert');
    assert(!warmSym.stderr.includes('compiled suite.alpha_tests'), `L1405 must reuse:\n${warmSym.stderr}`);

    // L1426 + L1502: explicit owner first, --exe honored, dedup + nontransitive exclude
    write('exp/z_custom.titan', 'local t = import "titan.test"\nlocal h = import "excl_dep_tests"\nfunction test_z(_: t.Context) t.assert(h.val() == 1) end\n');
    write('exp/a_tests.titan', 'local t = import "titan.test"\nfunction test_a(_: t.Context) end\n');
    write('exp/excl_dep_tests.titan', 'local t = import "titan.test"\nfunction val(): integer return 1 end\nfunction test_dep(_: t.Context) end\n');
    const expOut = join(root, 'out-exp');
    const expExe = join(root, 'out-exp-bin/tests');
    runRaw([...stdArgs, '-t', 'exp', '--test', '--test-dir', 'exp',
      '--test-exclude', 'excl_dep_tests', '-o', expOut, '--exe', expExe, 'z_custom', 'z_custom'], 0);
    // Note: z_custom imports excl_dep_tests, so exclusions are nontransitive (dep's test runs via closure!)
    assert.deepEqual(listCases(expExe), ['a_tests.test_a', 'excl_dep_tests.test_dep', 'z_custom.test_z']);

    // L1436: semantic case signatures (transparent Context alias, discarding return, rejecting lookalikes)
    write('sig/signatures_tests.titan', [
      'local t = import "titan.test"',
      'type Context = t.Context',
      'record Lookalike end',
      'function test_valid(context: Context): integer t.assert(context:name() == "signatures_tests.test_valid") return 7 end',
      'local function test_local(_: t.Context) raise "local ran" end',
      'function test_no_param() raise "0-param ran" end',
      'function test_wrong(_: Lookalike) raise "lookalike ran" end',
      'function test_extra(_: t.Context, _: integer) raise "2-param ran" end',
      'function test_var(_: t.Context, ...: integer) raise "vararg ran" end',
      'function ordinary(_: t.Context) raise "ordinary ran" end',
      '',
    ].join('\n'));
    write('sig/empty_specs.titan', 'function helper(): integer return 1 end\n');
    const sigOut = join(root, 'out-sig');
    runRaw([...stdArgs, '-t', 'sig', '--test', '--test-dir', 'sig', '-o', sigOut], 0);
    const sigExe = join(sigOut, 'empty_specs');
    assert.deepEqual(listCases(sigExe), ['signatures_tests.test_valid']);
    runExe(sigExe, [], 0);

    // L1457 + L1474: ignores unrelated malformed source, diagnoses broken selected root & unreadable selected file
    write('mal/alpha_tests.titan', 'local t = import "titan.test"\nfunction test_ok(_: t.Context) end\n');
    write('mal/unused.titan', 'this is invalid Titan @@@\n');
    const malOut = join(root, 'out-mal');
    runRaw([...stdArgs, '-t', 'mal', '--test', '--test-dir', 'mal', '-o', malOut], 0);
    assert.deepEqual(listCases(join(malOut, 'alpha_tests')), ['alpha_tests.test_ok']);
    const badSel = write('mal/broken_specs.titan', 'this is invalid Titan @@@\n');
    runRaw([...stdArgs, '-t', 'mal', '--test', '--test-dir', 'mal', '-o', malOut], 1);
    rmSync(badSel);
    if (process.getuid && process.getuid() !== 0) {
      const unr = write('mal/unreadable_tests.titan', 'local t = import "titan.test"\nfunction test_u(_: t.Context) end\n');
      chmodSync(unr, 0o000);
      try {
        runRaw([...stdArgs, '-t', 'mal', '--test', '--test-dir', 'mal', '-o', malOut], 1);
      } finally {
        chmodSync(unr, 0o644);
        rmSync(unr);
      }
    }

    // L1523 + L1569 + L1590 + L1611 + L1623 + L1638 + L1653:
    // -c --test -> incremental final link -> warm hit (0 recompile/relink) -> preserved-mtime edit ->
    // add/remove/rename roots -> folder contributor add/remove -> failed edit retry -> runtime TITAN_FILTER!
    const rfSrc = join(root, 'rf');
    const rfA = write('rf/a_tests.titan', 'local t = import "titan.test"\nfunction test_a1(_: t.Context) end\n');
    write('rf/folder_tests/folder_tests.titan', 'local t = import "titan.test"\nfunction test_f1(_: t.Context) end\n');
    const rfOut = join(root, 'out-rf');
    const rfExe = join(rfOut, 'suite-bin');
    runRaw([...stdArgs, '-t', 'rf', '-c', '--test', '--test-dir', 'rf', '--incremental', '-o', rfOut], 0);
    assert(existsSync(join(rfOut, 'a_tests.o')));
    runRaw([...stdArgs, '-t', 'rf', '--test', '--test-dir', 'rf', '--incremental', '-o', rfOut, '--exe', rfExe], 0);
    assert.deepEqual(listCases(rfExe), ['a_tests.test_a1', 'folder_tests.test_f1']);

    // L1569 warm hit skips recompile & relink
    utimesSync(rfExe, before, before);
    const rfMtime = statSync(rfExe).mtimeMs;
    runRaw([...stdArgs, '-t', 'rf', '--test', '--test-dir', 'rf', '--incremental', '-o', rfOut, '--exe', rfExe], 0);
    assert.equal(statSync(rfExe).mtimeMs, rfMtime, 'L1569 warm test hit must not relink');

    // L1611 preserved-mtime source change invalidates saved cases!
    const aStat = statSync(rfA);
    writeFileSync(rfA, 'local t = import "titan.test"\nfunction test_a2(_: t.Context) end\n');
    utimesSync(rfA, aStat.atime, aStat.mtime);
    runRaw([...stdArgs, '-t', 'rf', '--test', '--test-dir', 'rf', '--incremental', '-o', rfOut, '--exe', rfExe], 0);
    assert.deepEqual(listCases(rfExe), ['a_tests.test_a2', 'folder_tests.test_f1']);

    // L1623 folder contributor addition & removal refreshes case inventory!
    const fPart = write('rf/folder_tests/part.titan', 'function test_f2(_: t.Context) end\n');
    runRaw([...stdArgs, '-t', 'rf', '--test', '--test-dir', 'rf', '--incremental', '-o', rfOut, '--exe', rfExe], 0);
    assert.deepEqual(listCases(rfExe), ['a_tests.test_a2', 'folder_tests.test_f1', 'folder_tests.test_f2']);
    rmSync(fPart);
    runRaw([...stdArgs, '-t', 'rf', '--test', '--test-dir', 'rf', '--incremental', '-o', rfOut, '--exe', rfExe], 0);
    assert.deepEqual(listCases(rfExe), ['a_tests.test_a2', 'folder_tests.test_f1']);

    // L1590 add & remove root
    const rfB = write('rf/b_tests.titan', 'local t = import "titan.test"\nfunction test_b1(_: t.Context) end\n');
    runRaw([...stdArgs, '-t', 'rf', '--test', '--test-dir', 'rf', '--incremental', '-o', rfOut, '--exe', rfExe], 0);
    assert.deepEqual(listCases(rfExe), ['a_tests.test_a2', 'b_tests.test_b1', 'folder_tests.test_f1']);
    rmSync(rfB);
    runRaw([...stdArgs, '-t', 'rf', '--test', '--test-dir', 'rf', '--incremental', '-o', rfOut, '--exe', rfExe], 0);
    assert.deepEqual(listCases(rfExe), ['a_tests.test_a2', 'folder_tests.test_f1']);

    // L1638 failed edit rejected without keeping stale cases, then fixed edit succeeds!
    writeFileSync(rfA, 'this is broken @@@\n');
    runRaw([...stdArgs, '-t', 'rf', '--test', '--test-dir', 'rf', '--incremental', '-o', rfOut, '--exe', rfExe], 1);
    writeFileSync(rfA, 'local t = import "titan.test"\nfunction test_a3(_: t.Context) end\n');
    runRaw([...stdArgs, '-t', 'rf', '--test', '--test-dir', 'rf', '--incremental', '-o', rfOut, '--exe', rfExe], 0);
    assert.deepEqual(listCases(rfExe), ['a_tests.test_a3', 'folder_tests.test_f1']);

    // L1653 runtime --filter independent of compiled inventory (warm rebuild still hits cert!)
    const filt = runExe(rfExe, ['--filter=folder_tests[.]test_f1$'], 0);
    assert(filt.stdout.includes('folder_tests.test_f1'));
    assert(!filt.stdout.includes('a_tests.test_a3'));
    assert.deepEqual(listCases(rfExe), ['a_tests.test_a3', 'folder_tests.test_f1']);
  }],

  // =========================================================================
  // 2. spec/coder/test_runner_spec.lua (L391..L1009)
  // =========================================================================
  ['cli.batch6a.test_runner_runtime_phases_filters_headers_and_layout', () => {
    write('tr/dep.titan', 'local t = import "titan.test"\nfunction test_dep(_: t.Context) t.assert(true) end\n');
    write('tr/suite.titan', [
      'local t = import "titan.test"',
      'local _dep = import "dep"',
      'local order: {string} = {}',
      'function main(_: {string}): integer raise "application main must be ignored by --test" end',
      'function test_cleanup(c: t.Context)',
      '  c:cleanup(function() order[#order + 1] = "first" end)',
      '  c:cleanup(function() order[#order + 1] = "second" end)',
      '  c:run("dup", function(_: t.Context) order[#order + 1] = "sub1" end)',
      '  c:run("dup", function(_: t.Context) order[#order + 1] = "sub2" end)',
      'end',
      'function test_fail_concise(_: t.Context)',
      '  local ok = false',
      '  do raise "swallowed" catch ok = true end',
      '  t.assert(ok)',
      '  raise "boom concise"',
      'end',
      'function test_raise_value(_: t.Context)',
      '  raise 12345',
      'end',
      'function test_discard(_: t.Context): (integer, string)',
      '  return 7, "ignored"',
      'end',
      'function test_verify_cleanup(_: t.Context)',
      '  t.assert(#order == 4 and order[1] == "sub1" and order[2] == "sub2" and order[3] == "second" and order[4] == "first")',
      'end',
      '',
    ].join('\n'));
    const trOut = join(root, 'out-tr');
    const trExe = join(trOut, 'suite');
    runRaw([...stdArgs, '--no-uv-bootstrap', '-t', 'tr', '--test', '-o', trOut, 'suite'], 0);
    assert(existsSync(trExe));
    // Full run: fails because test_fail_concise and test_raise_value fail, runs in deterministic order!
    const full = runExe(trExe, [], 1);
    const depIdx = full.stdout.indexOf('dep.test_dep');
    const cleanIdx = full.stdout.indexOf('suite.test_cleanup');
    const verIdx = full.stdout.indexOf('suite.test_verify_cleanup');
    assert(depIdx >= 0 && cleanIdx > depIdx && verIdx > cleanIdx, `order:\n${full.stdout}`);
    assert(full.stdout.includes('boom concise') && full.stdout.includes('suite.titan:'), full.stdout);
    assert(full.stdout.includes('12345'), full.stdout);
    assert(full.stdout.includes('[       OK ] suite.test_discard'), full.stdout);
    assert(full.stdout.includes('[       OK ] suite.test_verify_cleanup'), full.stdout);
    assert(!full.stdout.includes('application main must be ignored'), full.stdout);

    // Verbose vs concise + OR filter + duplicate subtests + help/error statuses (L498, L511, L529, L629)
    const verb = runExe(trExe, ['-v', '--filter=test_fail_concise'], 1);
    assert(verb.stdout.includes('stack traceback:') && verb.stdout.includes('suite.titan:'), verb.stdout);
    const orFilt = runExe(trExe, ['-f', 'dep[.]test_dep', '--filter=suite[.]test_discard'], 0);
    assert(orFilt.stdout.includes('dep.test_dep') && orFilt.stdout.includes('suite.test_discard'));
    assert(!orFilt.stdout.includes('test_fail_concise'));
    const helpRes = runExe(trExe, ['--help'], 0);
    assert(helpRes.stdout.includes('--filter') || helpRes.stdout.includes('Usage'), helpRes.stdout);
    runExe(trExe, ['--no-such-flag'], 2);

    // L670: 70 cases spanning 2 registration batches (64 + 6), discarding results
    const batchLines = ['local t = import "titan.test"'];
    for (let i = 1; i <= 70; i++) {
      batchLines.push(`function test_${String(i).padStart(3, '0')}(_: t.Context): integer return ${i} end`);
    }
    write('tr-batch/many_tests.titan', batchLines.join('\n') + '\n');
    const bOut = join(root, 'out-tr-batch');
    runRaw([...stdArgs, '-t', 'tr-batch', '--test', '-o', bOut, 'many_tests'], 0);
    assert.equal(listCases(join(bOut, 'many_tests')).length, 70);
    const bRun = runExe(join(bOut, 'many_tests'), [], 0);
    assert(bRun.stdout.includes('70 tests'));

    // L723: inherits source-owner C headers for exported native fields!
    write('tr-hdr/inc/owner_box.h', 'typedef struct OwnerBox { int v; } OwnerBox;\n');
    write('tr-hdr/hdr_tests.titan', [
      'foreign import "owner_box.h"',
      'local t = import "titan.test"',
      'record Wrap b: foreign OwnerBox end',
      'function test_native_field(_: t.Context)',
      '  const w = Wrap(foreign OwnerBox { v = 42 })',
      '  t.assert(w.b.v == 42)',
      'end',
      '',
    ].join('\n'));
    const hOut = join(root, 'out-tr-hdr');
    runRaw([...stdArgs, '-t', 'tr-hdr', '-I', join(root, 'tr-hdr/inc'), '--test', '-o', hOut, 'hdr_tests'], 0);
    runExe(join(hOut, 'hdr_tests'), [], 0);

    // L769: ignores an installed async bootstrap ONLY when --no-uv-bootstrap is passed!
    write('tr-boot/boot_probe.titan', [
      'foreign import "lua.h"',
      'foreign import "lauxlib.h"',
      'foreign import "titan/ffi.h"',
      'function main(args: {string}): integer',
      '  if #args ~= 2 or args[1] ~= "one" or args[2] ~= "two" then return 35 end',
      '  return 37',
      'end',
      'do',
      '  const st = ffi.luaL_loadstring(L, "return function() error(\'synthetic bootstrap invoked\') end")',
      '  if st ~= 0 then raise "load failed" end',
      '  ffi.lua_callk(L, 0, 1, 0, nil)',
      '  ffi.lua_setfield(L, ffi.LUA_REGISTRYINDEX, ffi.TITAN_MAIN_BOOTSTRAP_KEY)',
      'end',
      '',
    ].join('\n'));
    const bootDir = join(root, 'out-boot-direct');
    runRaw([...stdArgs, '--no-uv-bootstrap', '-t', 'tr-boot', '-o', bootDir, 'boot_probe'], 0);
    runExe(join(bootDir, 'boot_probe'), ['one', 'two'], 37);
    const bootDef = join(root, 'out-boot-default');
    runRaw([...stdArgs, '-t', 'tr-boot', '-o', bootDef, 'boot_probe'], 0);
    const bootRes = runExe(join(bootDef, 'boot_probe'), [], 1);
    assert((bootRes.stderr + bootRes.stdout).includes('synthetic bootstrap invoked'), bootRes.stderr + bootRes.stdout);

    // L803 + L821: rejects --exe on library/-c and --no-uv-bootstrap on library
    runRaw([...stdArgs, '-t', 'tr', '--exe', join(root, 'out-bad-exe'), '-o', join(root, 'out-bad-1'), 'dep'], 1);
    runRaw([...stdArgs, '-t', 'tr', '-c', '--exe', join(root, 'out-bad-exe'), '-o', join(root, 'out-bad-2'), 'dep'], 2);
    runRaw([...stdArgs, '-t', 'tr', '--no-uv-bootstrap', '-o', join(root, 'out-bad-3'), 'dep'], 1);

    // L834: explicit root titan.test stays source-required (no test-support override!)
    const srcReq = runRaw([...stdArgs, '--static', '-t', 'tr', '--test', '-o', join(root, 'out-bad-4'), 'titan.test'], 1);
    assert(srcReq.stderr.includes('titan.test'), srcReq.stderr);

    // L842: --static native test keeps selected static titan.a untouched and executes!
    const titanA = join(packDir, 'titan.a');
    const aMtimeBefore = statSync(titanA).mtimeMs;
    write('tr-stat/static_tests.titan', 'local t = import "titan.test"\nlocal m = import "titan.math"\nfunction test_static_provider(_: t.Context) t.assert(m.abs(-5) == 5) end\n');
    const statOut = join(root, 'out-stat');
    runRaw([...stdArgs, '--static', '-t', 'tr-stat', '--test', '-o', statOut, 'static_tests'], 0);
    assert.equal(statSync(titanA).mtimeMs, aMtimeBefore);
    assert.deepEqual(listCases(join(statOut, 'static_tests')), ['static_tests.test_static_provider']);

    // L870: isolates synthetic runner outputs from similarly named source module (<suite>__test_runner)
    write('tr-col/col_suite.titan', 'local t = import "titan.test"\nfunction test_collision(_: t.Context) t.assert(true) end\n');
    write('tr-col/col_suite__test_runner.titan', 'local marker: integer = 1\n');
    const colOut = join(root, 'out-col');
    runRaw([...stdArgs, '-t', 'tr-col', '--test', '-o', colOut, 'col_suite', 'col_suite__test_runner'], 0);
    assert(existsSync(join(colOut, 'col_suite__test_runner.o')));
    assert.deepEqual(listCases(join(colOut, 'col_suite')), ['col_suite.test_collision']);

    // L906: early hierarchy collision (root.titan + root/child.titan -> default exe root collides with root/)
    write('tr-hier/coll.titan', 'local t = import "titan.test"\nfunction test_r(_: t.Context) end\n');
    write('tr-hier/coll/child.titan', 'function helper(): integer return 1 end\n');
    const hierOut = join(root, 'out-hier');
    const hierRes = runRaw([...stdArgs, '--static', '-t', 'tr-hier', '--test', '-o', hierOut, 'coll', 'coll.child'], 1);
    assert.match(hierRes.stderr, /overlap|collide|conflict|directory/i);
    assert(!existsSync(join(hierOut, 'coll.o')));

    // L948: reserved shorthand owner 'url' refused cleanly without traceback
    write('tr-res/url.titan', 'local t = import "titan.test"\nfunction test_owner(_: t.Context) end\n');
    const resUrl = runRaw([...stdArgs, '--static', '-t', 'tr-res', '--test', '-o', join(root, 'out-res-url'), 'url'], 1);
    assert.match(resUrl.stderr, /test owner module 'url' is reserved/);
    assert(!resUrl.stderr.includes('stack traceback'));

    // L977: folder main retains logical program name (not __main) in uncaught error & uses collision-free __main exe!
    write('tr-prog/progname/progname.titan', 'function main(_: {string}): integer raise "folder program boom" end\n');
    const progOut = join(root, 'out-prog');
    runRaw([...stdArgs, '--static', '-t', 'tr-prog', '-o', progOut, 'progname'], 0);
    const progBin = join(progOut, 'progname__main');
    assert(existsSync(progBin), 'folder main must emit collision-free progname__main');
    const progRun = runExe(progBin, [], 1);
    assert(progRun.stderr.includes('folder program boom'), progRun.stderr);
    assert(!progRun.stderr.includes('progname__main: folder program boom'), progRun.stderr);

    // L1009: missing parent directories created without disturbing unrelated parent contents!
    const nestOut = join(root, 'out-nest');
    mkdirSync(join(nestOut, 'nested'), { recursive: true });
    writeFileSync(join(nestOut, 'nested/README'), 'unrelated parent content\n');
    write('tr-nest/nested/tests/tests.titan', 'local t = import "titan.test"\nfunction test_nested(_: t.Context) end\n');
    runRaw([...stdArgs, '-t', 'tr-nest', '--test', '-o', nestOut, 'nested.tests'], 0);
    runExe(join(nestOut, 'nested/tests__main'), [], 0);
    assert.equal(readFileSync(join(nestOut, 'nested/README'), 'utf8'), 'unrelated parent content\n');
  }],

  // =========================================================================
  // 3. spec/coder/folder_modules_spec.lua (L322..L853)
  // =========================================================================
  ['cli.batch6a.test_folder_modules_and_target_variants_end_to_end', () => {
    // L322, L362, L393, L424, L457, L518 (dynamic + static):
    // Folder module with shared state, cross-constituent Interface, exact cross-file & anonymous
    // lambda traceback attribution, and shared custom record constructor across contributors!
    write('fm/foldercase/foldercase.titan', [
      'interface Reader function read(): integer end',
      'record Box n: integer end',
      'function Box.new(n: integer): Box return { n = n + 10 } end',
      'function Box:read(): integer return self.n end',
      'local state: integer = 5',
      'function bump(d: integer): integer state = state + d return state end',
      'function read_state(): integer return state end',
      'function through_interface(v: integer): integer return read_via(Box(v)) end',
      'function explode(): integer return contributor_explode() + 1 end',
      '',
    ].join('\n'));
    write('fm/foldercase/a.titan', [
      'local function read_via(r: Reader): integer return r:read() end',
      'function from_part(v: integer): Box return Box(v) end',
      '',
    ].join('\n'));
    write('fm/foldercase/trace.titan', [
      'local function contributor_explode(): integer',
      '  const fail: function(): integer = function(): integer',
      '    raise "folder boom"',
      '  end',
      '  return fail() + 1',
      'end',
      '',
    ].join('\n'));
    write('fm/packages/dotted/dotted.titan', 'function answer(): integer return part_answer() end\n');
    write('fm/packages/dotted/part.titan', 'local function part_answer(): integer return 42 end\n');

    const fmLibOut = join(root, 'out-fmlib');
    runRaw([...stdArgs, '-t', 'fm', '-o', fmLibOut, 'foldercase'], 0);
    assert(existsSync(join(fmLibOut, 'foldercase.so')));
    assert(existsSync(join(fmLibOut, 'foldercase.a')));
    assert(existsSync(join(fmLibOut, 'foldercase/foldercase.o')));
    assert(!existsSync(join(fmLibOut, 'foldercase/a.o')));
    assert(!existsSync(join(fmLibOut, 'foldercase/trace.o')));

    const dotOut = join(root, 'out-dotlib');
    runRaw([...stdArgs, '-t', 'fm', '-o', dotOut, 'packages.dotted'], 0);
    assert(existsSync(join(dotOut, 'packages/dotted.so')));
    assert(existsSync(join(dotOut, 'packages/dotted/dotted.o')));
    assert(!existsSync(join(dotOut, 'packages/dotted/part.o')));

    write('fm-cons/use_fm.titan', [
      'local fc = import "foldercase"',
      'local dot = import "packages.dotted"',
      'local io = import "titan.io"',
      'function main(args: {string}): integer',
      '  if #args >= 1 and args[1] == "trace" then return fc.explode() end',
      '  if fc.read_state() ~= 5 then return 1 end',
      '  if fc.bump(4) ~= 9 then return 2 end',
      '  if fc.through_interface(32) ~= 42 then return 3 end',
      '  if fc.from_part(7).n ~= 17 then return 4 end',
      '  if dot.answer() ~= 42 then return 5 end',
      '  io.print("FM_OK")',
      '  return 0',
      'end',
      '',
    ].join('\n'));
    // Test against BOTH static and dynamic providers (L518)!
    const stConsOut = join(root, 'out-fm-static');
    runRaw([...stdArgs, '--static', '--binary-root', fmLibOut, '--binary-root', dotOut,
      '-t', 'fm-cons', '-o', stConsOut, 'use_fm'], 0);
    const stRun = runExe(join(stConsOut, 'use_fm'), [], 0);
    assert.equal(stRun.stdout.trim(), 'FM_OK');

    const dynConsOut = join(root, 'out-fm-dyn');
    runRaw([...stdArgs, '--binary-root', fmLibOut, '--binary-root', dotOut,
      '-t', 'fm-cons', '-o', dynConsOut, 'use_fm'], 0);
    const dynEnv = cleanEnv({ TITAN_PATH_0_7: `${fmLibOut};${dotOut};${packDir}` });
    const dynRun = runExe(join(dynConsOut, 'use_fm'), [], 0, dynEnv);
    assert.equal(dynRun.stdout.trim(), 'FM_OK');

    // L393: exact cross-file & anonymous frame attribution (trace.titan + foldercase.titan!)
    const trRun = runExe(join(stConsOut, 'use_fm'), ['trace'], 1);
    assert(trRun.stderr.includes('folder boom'), trRun.stderr);
    assert(trRun.stderr.includes('trace.titan:3:') && /<lambda|anonymous function/.test(trRun.stderr), trRun.stderr);
    assert(trRun.stderr.includes('trace.titan:') && trRun.stderr.includes('contributor_explode'), trRun.stderr);
    assert(trRun.stderr.includes('foldercase.titan:9:') && trRun.stderr.includes('foldercase.explode'), trRun.stderr);

    // L599 + L645: collision-free folderapp__main vs flat flatapp
    write('fm-app/programs/folderapp/folderapp.titan', 'local function ec(): integer return part_ec() end\n');
    write('fm-app/programs/folderapp/part.titan', 'local function part_ec(): integer return 17 end\nfunction main(_: {string}): integer return ec() end\n');
    write('fm-app/flatapp.titan', 'function main(_: {string}): integer return 19 end\n');
    const appOut = join(root, 'out-fmapp');
    runRaw([...stdArgs, '--static', '-t', 'fm-app', '-o', appOut, 'programs.folderapp'], 0);
    assert(existsSync(join(appOut, 'programs/folderapp__main')));
    runExe(join(appOut, 'programs/folderapp__main'), [], 17);
    runRaw([...stdArgs, '--static', '-t', 'fm-app', '-o', appOut, 'flatapp'], 0);
    assert(existsSync(join(appOut, 'flatapp')));
    assert(!existsSync(join(appOut, 'flatapp__main')));
    runExe(join(appOut, 'flatapp'), [], 19);

    // L689 + L715 + L742 + L794 + L829 + L853: target-selected variants linux > native > default,
    // logical artifacts beside sources & under --output, sequential const chains main -> a -> b,
    // source imports without importing variant file directly, and physical-file diagnostics/tracebacks!
    const tvLin = write('tv/host_label.linux.titan', 'function main(_: {string}): integer return 11 end\n');
    const tvNat = write('tv/host_label.native.titan', 'function main(_: {string}): integer return 22 end\n');
    write('tv/host_label.titan', 'function main(_: {string}): integer return 33 end\n');
    write('tv/host_label.browser.titan', 'invalid browser @@@\n');
    const tvOut = join(root, 'out-tv');
    runRaw([...stdArgs, '--static', '-t', 'tv', '-o', tvOut, 'host_label'], 0);
    assert(existsSync(join(tvOut, 'host_label.o')) && !existsSync(join(tvOut, 'host_label.linux.o')));
    runExe(join(tvOut, 'host_label'), [], 11);
    rmSync(tvLin);
    runRaw([...stdArgs, '--static', '-t', 'tv', '-o', tvOut, 'host_label'], 0);
    runExe(join(tvOut, 'host_label'), [], 22);
    rmSync(tvNat);
    runRaw([...stdArgs, '--static', '-t', 'tv', '-o', tvOut, 'host_label'], 0);
    runExe(join(tvOut, 'host_label'), [], 33);

    // L715 beside sources (no -o, cwd = source tree): logical artifacts for flat & folder variant mains
    write('tv-adj/flatvar.linux.titan', 'function main(_: {string}): integer return 15 end\n');
    write('tv-adj/foldvar/foldvar.linux.titan', 'function main(_: {string}): integer return 16 end\n');
    const adjDir = join(root, 'tv-adj');
    runRaw([...stdArgs, '--static', '-t', '.', 'flatvar'], 0, cleanEnv(), adjDir);
    assert(existsSync(join(adjDir, 'flatvar.o')) && !existsSync(join(adjDir, 'flatvar.linux.o')));
    runExe(join(adjDir, 'flatvar'), [], 15);
    runRaw([...stdArgs, '--static', '-t', '.', 'foldvar'], 0, cleanEnv(), adjDir);
    assert(existsSync(join(adjDir, 'foldvar/foldvar.o')) && !existsSync(join(adjDir, 'foldvar/foldvar.linux.o')));
    runExe(join(adjDir, 'foldvar__main'), [], 16);

    // L742 + L794: sequential cross-contributor const chain main -> a -> b + sole main initializer
    write('tv-chain/ens/ens.linux.titan', 'const FROM_MAIN: integer = 10\nfunction main(_: {string}): integer return FROM_B end\n');
    write('tv-chain/ens/a.native.titan', 'const FROM_A: integer = FROM_MAIN + 12\n');
    write('tv-chain/ens/b.titan', 'const FROM_B: integer = FROM_A + 20\n');
    const chOut = join(root, 'out-chain');
    runRaw([...stdArgs, '--static', '-t', 'tv-chain', '-o', chOut, 'ens'], 0);
    assert(existsSync(join(chOut, 'ens/ens.o')) && !existsSync(join(chOut, 'ens/ens.linux.o')));
    runExe(join(chOut, 'ens__main'), [], 42);

    // L829: source imports select composition; foo.linux.titan maps to foo/linux.titan, never variant
    write('tv-src/ens/ens.linux.titan', 'local function hidden(): integer return 19 end\n');
    write('tv-src/ens/extra.native.titan', 'function pub(): integer return hidden() end\n');
    write('tv-src/ens/bad.browser.titan', 'this is not Titan @@@\n');
    write('tv-src/foo/linux.titan', 'local function hidden(): integer return 23 end\n');
    write('tv-src/cons.titan', 'local s = import "ens.titan"\nlocal d = import "foo.linux.titan"\nfunction main(_: {string}): integer return s.hidden() + d.hidden() end\n');
    const tvSrcOut = join(root, 'out-tv-src');
    runRaw([...stdArgs, '--static', '-t', 'tv-src', '-o', tvSrcOut, 'cons'], 0);
    assert(existsSync(join(tvSrcOut, 'foo/linux.o')) && !existsSync(join(tvSrcOut, 'foo.linux.o')));
    runExe(join(tvSrcOut, 'cons'), [], 42);

    // L853: type diagnostic & native traceback attribute to selected physical file location.linux.titan!
    const locFile = write('tv-loc/location.linux.titan', 'function main(_: {string}): integer return false end\n');
    const locErr = runRaw([...stdArgs, '--static', '-t', 'tv-loc', '-o', join(root, 'out-loc'), 'location'], 1);
    assert(locErr.stderr.includes('location.linux.titan:1:'), locErr.stderr);
    writeFileSync(locFile, 'local function boom() raise "selected target traceback" end\nfunction main(_: {string}): integer boom() return 0 end\n');
    runRaw([...stdArgs, '--static', '-t', 'tv-loc', '-o', join(root, 'out-loc'), 'location'], 0);
    const locRun = runExe(join(root, 'out-loc/location'), [], 1);
    assert(locRun.stderr.includes('selected target traceback') && locRun.stderr.includes('location.linux.titan:'), locRun.stderr);
  }],
]);

console.log('PASS: Batch 6A CLI regressions (test_root_discovery, test_runner, folder_modules & target variants)');
