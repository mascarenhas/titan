#!/usr/bin/env node
// Live ABI 3 CLI regressions for Batch 7A:
//   - spec/coder/incremental_compilation_spec.lua (74 rows)
//   - spec/coder/native_inputs_spec.lua (51 rows)
//   - spec/coder/driver_flags_spec.lua (17 rows)
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, cpSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { runCases } from './compiler_cases.mjs';

const [outRoot, cli, valSdk, prodSdk, llvmWorker, queryWorker] = process.argv.slice(2);
assert(queryWorker, 'usage: check_batch7a_cli.mjs OUT DRIVER VAL_SDK PROD_SDK LLVM_WORKER QUERY_WORKER');

mkdirSync(resolve(outRoot), { recursive: true });
const root = mkdtempSync(join(resolve(outRoot), 'b7a-'));
const tool = resolve(cli);
const valPack = join(resolve(valSdk), 'lib/titan/0.7');
const prodPack = join(resolve(prodSdk), 'lib/titan/0.7');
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
    'GCC_EXEC_PREFIX', 'CPATH', 'C_INCLUDE_PATH', 'MAKEFLAGS', 'MFLAGS', 'MAKELEVEL']) {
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

function runExe(exe, args = [], expectedStatus = 0, env = cleanEnv({ TITAN_PATH_0_7: valPack }), cwd = root) {
  const res = spawnSync(exe, args, { cwd, env, encoding: 'utf8' });
  assert.equal(res.status, expectedStatus,
    `exe ${exe} expected ${expectedStatus}, got ${res.status}\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`);
  return res;
}

function write(rel, content) {
  const file = join(root, rel);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
  return file;
}

function backdate(file, secsAgo = 120) {
  const t = new Date(Date.now() - secsAgo * 1000);
  utimesSync(file, t, t);
  return statSync(file).mtimeMs;
}

const valArgs = ['--target-pack', valPack, '--binary-root', valPack];
const prodArgs = ['--target-pack', prodPack, '--binary-root', prodPack];
const logFile = join(resolve(outRoot), 'batch7a-cli.log');

await runCases(logFile, [
  // =========================================================================
  // 1. Incremental CLI workflows, providers, separate objects & tests
  //    (L311, L372, L427, L436, L456, L470, L485, L503, L524, L555, L575,
  //     L647, L670, L726, L795, L864 x2, L937, L1894, L1914, L1930, L1989, L2116)
  // =========================================================================
  ['cli.batch7a.test_incremental_cli_workflows_providers_and_tests', () => {
    // L427: rejects -o <regular file> before checking broken module source
    write('bad-src/broken.titan', 'function (\n');
    const fileOut = write('reserved-file', 'user-owned\n');
    const rFileOut = runRaw([...valArgs, '-t', 'bad-src', '-o', fileOut, 'broken'], 1);
    assert.match(rFileOut.stderr, /expected output directory|not a directory|NotDirectory/i);
    assert.equal(readFileSync(fileOut, 'utf8'), 'user-owned\n');

    // L456: rejects incompatible options before looking for source
    for (const [args, re] of [
      [['--incremental', '--no-source-records', 'absent_mod'], /--no-source-records cannot be combined/],
      [['-c', '-l', 'm', 'absent_mod'], /cannot be combined with --compile-only/],
      [['-c', '-X', 'payload.o', 'absent_mod'], /cannot be combined with --compile-only/],
      [['-c', '--no-uv-bootstrap', 'absent_mod'], /cannot be combined with --compile-only/],
    ]) {
      const r = runRaw([...valArgs, ...args], args[0] === '--incremental' ? 1 : 2);
      assert.match(r.stderr, re);
    }

    // L311 + L470 + L503 + L1989: writes complete nested hierarchy + exe into new -o folder;
    // plain -c / default ignores future-mtime .o, while --incremental certifies & reuses!
    write('hier/pkg/mod.titan', 'function v(): integer return 19 end\n');
    write('hier/app.titan', 'local m = import "pkg.mod"\nfunction main(_: {string}): integer return m.v() end\n');
    const hierOut = join(root, 'out-hier');
    runRaw([...valArgs, '--incremental', '-t', 'hier', '-o', hierOut, 'app'], 0);
    assert(existsSync(join(hierOut, 'pkg/mod.o')) && existsSync(join(hierOut, 'app.o')) && existsSync(join(hierOut, 'app')));
    runExe(join(hierOut, 'app'), [], 19);
    const modM0 = backdate(join(hierOut, 'pkg/mod.o'));
    const appM0 = backdate(join(hierOut, 'app.o'));
    const exeM0 = backdate(join(hierOut, 'app'));
    runRaw([...valArgs, '--incremental', '-t', 'hier', '-o', hierOut, 'app'], 0);
    assert.equal(statSync(join(hierOut, 'pkg/mod.o')).mtimeMs, modM0, 'warm incremental must reuse pkg/mod.o');
    assert.equal(statSync(join(hierOut, 'app.o')).mtimeMs, appM0, 'warm incremental must reuse app.o');
    assert.equal(statSync(join(hierOut, 'app')).mtimeMs, exeM0, 'warm incremental must hit final link cert');
    // Plain -c (without --incremental) forces rebuild even when .o has a future mtime!
    const fut = new Date(Date.now() + 60000);
    utimesSync(join(hierOut, 'app.o'), fut, fut);
    runRaw([...valArgs, '-c', '-t', 'hier', '-o', hierOut, 'app'], 0);
    assert(statSync(join(hierOut, 'app.o')).mtimeMs < fut.getTime() - 1000, 'plain -c must ignore future-mtime .o');

    // L436: -c compiles unrelated main roots without creating exe/provider; non--c rejects multiple mains
    write('mains/m1.titan', 'function main(_: {string}): integer return 3 end\n');
    write('mains/m2.titan', 'function main(_: {string}): integer return 4 end\n');
    const mainsOut = join(root, 'out-mains');
    runRaw([...valArgs, '-c', '-t', 'mains', '-o', mainsOut, 'm1', 'm2'], 0);
    assert(existsSync(join(mainsOut, 'm1.o')) && existsSync(join(mainsOut, 'm2.o')));
    assert(!existsSync(join(mainsOut, 'm1')) && !existsSync(join(mainsOut, 'm1.so')) && !existsSync(join(mainsOut, 'm1.a')));
    const multiMain = runRaw([...valArgs, '--incremental', '-t', 'mains', '-o', mainsOut, 'm1', 'm2'], 1);
    assert.match(multiMain.stderr, /multiple|main/i);

    // L372 + L555 + L647 + L670 + L1930: multi-module library provider (no .lua shims),
    // independent per-module fingerprinting, signature change recompilation, warm dynamic facade!
    const oneSrc = write('libsrc/mylib/one.titan', 'function a(): integer return 10 end\n');
    const twoSrc = write('libsrc/mylib/two.titan', 'function b(): integer return 20 end\n');
    const libOut = join(root, 'out-lib');
    runRaw([...valArgs, '--incremental', '-t', 'libsrc', '-o', libOut, 'mylib.one', 'mylib.two'], 0);
    assert(existsSync(join(libOut, 'mylib.so')) && existsSync(join(libOut, 'mylib.a')));
    assert(!existsSync(join(libOut, 'mylib.lua')));
    write('conssrc/use_one.titan', 'local o = import "mylib.one"\nfunction f(): integer return o.a() end\n');
    write('conssrc/use_two.titan', 'local t = import "mylib.two"\nfunction g(): integer return t.b() end\n');
    write('conssrc/main_app.titan', 'local u1 = import "use_one"\nlocal u2 = import "use_two"\nlocal s = import "string"\nfunction main(_: {string}): integer return u1.f() + u2.g() + #s.upper("ab") end\n');
    const consOut = join(root, 'out-cons');
    const libArgs = [...valArgs, '--binary-root', libOut];
    runRaw([...libArgs, '--incremental', '-t', 'conssrc', '-o', consOut, 'main_app'], 0);
    runExe(join(consOut, 'main_app'), [], 32, cleanEnv({ TITAN_PATH_0_7: `${libOut};${valPack}` }));
    const u1M = backdate(join(consOut, 'use_one.o'));
    const u2M = backdate(join(consOut, 'use_two.o'));
    // L1930: change ONLY mylib.two public signature -> use_two recompiles, use_one STAYS WARM!
    writeFileSync(twoSrc, 'function b(x: integer?): integer return 25 + (x or 0) end\n');
    runRaw([...valArgs, '--incremental', '-t', 'libsrc', '-o', libOut, 'mylib.one', 'mylib.two'], 0);
    runRaw([...libArgs, '--incremental', '-t', 'conssrc', '-o', consOut, 'main_app'], 0);
    assert.equal(statSync(join(consOut, 'use_one.o')).mtimeMs, u1M, 'L1930: use_one must stay warm when only mylib.two changes');
    assert.notEqual(statSync(join(consOut, 'use_two.o')).mtimeMs, u2M, 'L555: use_two must recompile when mylib.two changes');
    runExe(join(consOut, 'main_app'), [], 37, cleanEnv({ TITAN_PATH_0_7: `${libOut};${valPack}` }));

    // L524 + L937 + L1894 + L1914: folder foreign headers + local foreign function body propagation vs private Titan cutoff!
    write('fpriv/inc/k.h', '#define K_BASE 7\n');
    write('fpriv/prod/prod.titan', 'foreign import "k.h"\nlocal function priv_titan(): integer return 1 end\nfunction pub(): integer return priv_titan() + (ffi.K_BASE as integer) end\n');
    const rawPart = write('fpriv/prod/raw_part.titan', 'local foreign function raw_add(n: int): int return n + 3 end\n');
    write('fpriv/user.titan', 'local p = import "prod.titan"\nfunction main(_: {string}): integer return p.pub() + (p.raw_add(10 as foreign int) as integer) + (ffi.K_BASE as integer) end\n');
    const fpOut = join(root, 'out-fpriv');
    runRaw([...valArgs, '--incremental', '-I', join(root, 'fpriv/inc'), '-t', 'fpriv', '-o', fpOut, 'user'], 0);
    runExe(join(fpOut, 'user'), [], 28);
    const userM1 = backdate(join(fpOut, 'user.o'));
    // L1894: editing private Titan function body does NOT invalidate source importer user.o!
    write('fpriv/prod/prod.titan', 'foreign import "k.h"\nlocal function priv_titan(): integer return 2 end\nfunction pub(): integer return priv_titan() + (ffi.K_BASE as integer) end\n');
    runRaw([...valArgs, '--incremental', '-I', join(root, 'fpriv/inc'), '-t', 'fpriv', '-o', fpOut, 'user'], 0);
    assert.equal(statSync(join(fpOut, 'user.o')).mtimeMs, userM1, 'L1894: private Titan body edit must not invalidate user.o');
    runExe(join(fpOut, 'user'), [], 29);
    // L937 + L1914: editing copied local foreign function body MUST recompile user.o!
    const userM2 = backdate(join(fpOut, 'user.o'));
    writeFileSync(rawPart, 'local foreign function raw_add(n: int): int return n + 9 end\n');
    runRaw([...valArgs, '--incremental', '-I', join(root, 'fpriv/inc'), '-t', 'fpriv', '-o', fpOut, 'user'], 0);
    assert.notEqual(statSync(join(fpOut, 'user.o')).mtimeMs, userM2, 'L1914: local foreign body edit must recompile importer');
    runExe(join(fpOut, 'user'), [], 35);

    // L485 + L575: failed build discards bad output, retry succeeds, warm link reuses!
    const retrySrc = write('retry/r.titan', 'function main(_: {string}): integer return 11 end\n');
    const retryOut = join(root, 'out-retry');
    runRaw([...valArgs, '--incremental', '-t', 'retry', '-o', retryOut, 'r'], 0);
    runExe(join(retryOut, 'r'), [], 11);
    writeFileSync(retrySrc, 'function main(_: {string}): integer return "bad" end\n');
    runRaw([...valArgs, '--incremental', '-t', 'retry', '-o', retryOut, 'r'], 1);
    runExe(join(retryOut, 'r'), [], 11); // previous good exe preserved!
    writeFileSync(retrySrc, 'function main(_: {string}): integer return 12 end\n');
    runRaw([...valArgs, '--incremental', '-t', 'retry', '-o', retryOut, 'r'], 0);
    runExe(join(retryOut, 'r'), [], 12);

    // L726 + L795 + L864 (dynamic & static) + L2116: shared production .o between -c, app, and --test!
    write('tshare/core.titan', 'function v(): integer return 75 end\n');
    write('tshare/app.titan', 'local c = import "core"\nfunction main(_: {string}): integer return c.v() end\n');
    write('tshare/suite_test.titan', 'local t = import "titan.test"\nlocal c = import "core"\nfunction test_val(_: t.Context) t.assert(c.v() == 75) end\n');
    const tsOut = join(root, 'out-tshare');
    runRaw([...valArgs, '--incremental', '-c', '-t', 'tshare', '-o', tsOut, 'suite_test'], 0);
    const coreM = backdate(join(tsOut, 'core.o'));
    const suiteM = backdate(join(tsOut, 'suite_test.o'));
    // L2116 + L864 dynamic: --test reuses core.o & suite_test.o without recompile!
    runRaw([...valArgs, '--incremental', '--test', '-t', 'tshare', '-o', tsOut, '--exe', join(tsOut, 'tests-dyn'), 'suite_test'], 0);
    assert.equal(statSync(join(tsOut, 'core.o')).mtimeMs, coreM, 'L2116: core.o must be reused across -c -> --test');
    assert.equal(statSync(join(tsOut, 'suite_test.o')).mtimeMs, suiteM, 'L2116: suite_test.o must be reused across -c -> --test');
    const tdOut = runExe(join(tsOut, 'tests-dyn'), [], 0);
    assert(tdOut.stdout.includes('[  PASSED  ] 1 test.'));
    // L864 static: app & --test with --static STILL share core.o!
    runRaw([...valArgs, '--incremental', '--static', '-t', 'tshare', '-o', tsOut, '--exe', join(tsOut, 'app-st'), 'app'], 0);
    runRaw([...valArgs, '--incremental', '--static', '--test', '-t', 'tshare', '-o', tsOut, '--exe', join(tsOut, 'tests-st'), 'suite_test'], 0);
    assert.equal(statSync(join(tsOut, 'core.o')).mtimeMs, coreM, 'L864 static: core.o must stay shared');
    runExe(join(tsOut, 'app-st'), [], 75, cleanEnv());
    assert(runExe(join(tsOut, 'tests-st'), [], 0, cleanEnv()).stdout.includes('[  PASSED  ] 1 test.'));
  }],

  // =========================================================================
  // 2. Certified decisions: SDK copy/hardlink/symlink, C headers, contextual
  //    owners, retarget/hardlink provenance, and target-variant certificates
  //    (L1680 x3, L1747 x4, L1809, L1832, L1847, L1871, L1966, L2006, L2139 x2,
  //     L2249, L2269, L2291, L2313)
  // =========================================================================
  ['cli.batch7a.test_incremental_decisions_headers_contextual_and_target_variants', () => {
    // L1680 x3: copy, hardlink, and symlink identical pack publication reuses objects!
    const packCopy = join(root, 'pack-repub');
    cpSync(valPack, packCopy, { recursive: true, dereference: true });
    write('repub/app.titan', 'foreign import "titan/ffi.h"\nlocal m = import "math"\nfunction main(_: {string}): integer return m.abs(-11) end\n');
    const repOut = join(root, 'out-repub');
    runRaw(['--target-pack', packCopy, '--binary-root', packCopy, '--incremental', '-t', 'repub', '-o', repOut, 'app'], 0);
    runExe(join(repOut, 'app'), [], 11, cleanEnv({ TITAN_PATH_0_7: packCopy }));
    const appRepM = backdate(join(repOut, 'app.o'));
    chmodSync(packCopy, 0o755);
    chmodSync(join(packCopy, 'include/runtime/titan'), 0o755);
    for (const mode of ['copy', 'hardlink']) {
      for (const rel of ['include/runtime/titan/ffi.h', 'titan.so', 'titan.a']) {
        const target = join(packCopy, rel);
        const alt = join(packCopy, `published-${mode}-${rel.replaceAll('/', '_')}`);
        writeFileSync(alt, readFileSync(target));
        rmSync(target);
        if (mode === 'copy') copyFileSync(alt, target);
        else linkSync(alt, target);
      }
      runRaw(['--target-pack', packCopy, '--binary-root', packCopy, '--incremental', '-t', 'repub', '-o', repOut, 'app'], 0);
      assert.equal(statSync(join(repOut, 'app.o')).mtimeMs, appRepM, `L1680 ${mode} SDK republish must reuse app.o`);
    }
    // Symlink SDK publication: symlinked pack files republished with identical bytes at same symlink target reuse!
    for (const rel of ['include/runtime/titan/ffi.h', 'titan.so', 'titan.a']) {
      const target = join(packCopy, rel);
      const backing = join(packCopy, `sym-target-${rel.replaceAll('/', '_')}`);
      writeFileSync(backing, readFileSync(target));
      rmSync(target);
      symlinkSync(backing, target);
    }
    runRaw(['--target-pack', packCopy, '--binary-root', packCopy, '--incremental', '-t', 'repub', '-o', repOut, 'app'], 0);
    const appSymM = backdate(join(repOut, 'app.o'));
    for (const rel of ['include/runtime/titan/ffi.h', 'titan.so', 'titan.a']) {
      const backing = join(packCopy, `sym-target-${rel.replaceAll('/', '_')}`);
      const bytes = readFileSync(backing);
      rmSync(backing);
      writeFileSync(backing, bytes);
    }
    runRaw(['--target-pack', packCopy, '--binary-root', packCopy, '--incremental', '-t', 'repub', '-o', repOut, 'app'], 0);
    assert.equal(statSync(join(repOut, 'app.o')).mtimeMs, appSymM, 'L1680 symlink SDK republish must reuse app.o');

    // L1747 x4 + L1809: C header candidate shadow, content edit, missing, unreadable, & fresh importer refresh!
    const early = join(root, 'hdr-early');
    const late = join(root, 'hdr-late');
    mkdirSync(early, { recursive: true });
    mkdirSync(late, { recursive: true });
    writeFileSync(join(late, 'value.h'), '#define INCREMENTAL_VALUE 41\n');
    write('hdr-src/base.titan', 'foreign import "value.h"\nfunction answer(): integer return ffi.INCREMENTAL_VALUE as integer end\n');
    const hdrOut = join(root, 'out-hdr');
    runRaw([...valArgs, '--incremental', '-c', '-I', early, '-I', late, '-t', 'hdr-src', '-o', hdrOut, 'base'], 0);
    const baseM = backdate(join(hdrOut, 'base.o'));
    // Introduce earlier candidate early/value.h = 42 AND fresh importer app.titan!
    writeFileSync(join(early, 'value.h'), '#define INCREMENTAL_VALUE 42\n');
    write('hdr-src/app.titan', 'local b = import "base.titan"\nfunction main(_: {string}): integer return b.answer() + (ffi.INCREMENTAL_VALUE as integer) - 42 end\n');
    runRaw([...valArgs, '--incremental', '-I', early, '-I', late, '-t', 'hdr-src', '-o', hdrOut, 'app'], 0);
    assert.notEqual(statSync(join(hdrOut, 'base.o')).mtimeMs, baseM, 'L1809 candidate shadow must invalidate base.o');
    runExe(join(hdrOut, 'app'), [], 42);
    // Content edit on early/value.h (43 + 43 - 42 == 44)
    const baseM2 = backdate(join(hdrOut, 'base.o'));
    writeFileSync(join(early, 'value.h'), '#define INCREMENTAL_VALUE 43\n');
    runRaw([...valArgs, '--incremental', '-I', early, '-I', late, '-t', 'hdr-src', '-o', hdrOut, 'app'], 0);
    assert.notEqual(statSync(join(hdrOut, 'base.o')).mtimeMs, baseM2);
    runExe(join(hdrOut, 'app'), [], 44);
    // Unreadable header refused
    chmodSync(join(early, 'value.h'), 0o000);
    try {
      runRaw([...valArgs, '--incremental', '-I', early, '-I', late, '-t', 'hdr-src', '-o', hdrOut, 'app'], 1);
    } finally { chmodSync(join(early, 'value.h'), 0o644); }
    // Missing header (remove both) refused
    rmSync(join(early, 'value.h'));
    rmSync(join(late, 'value.h'));
    runRaw([...valArgs, '--incremental', '-I', early, '-I', late, '-t', 'hdr-src', '-o', hdrOut, 'app'], 1);

    // L1832 + L1847 + L1871 + L2006: contextual owner (owner -> facade -> app) binary provider layout change!
    const ctxBin = join(root, 'ctx-bin');
    const ctxSrc = join(root, 'ctx-src');
    const publishOwner = (body) => {
      const f = join(ctxSrc, 'owner.titan');
      mkdirSync(ctxSrc, { recursive: true });
      writeFileSync(f, body);
      runRaw([...valArgs, '--incremental', '-t', ctxSrc, '-o', ctxBin, 'owner'], 0);
      rmSync(f);
    };
    publishOwner('record Item\n  local hidden: integer\n  a: integer\n  value: integer\nend\nfunction Item:read(): integer return self.hidden end\nfunction make(): Item return Item.new(1, 2, 70) end\n');
    write('ctx-app/facade.titan', 'local o = import "owner"\nfunction make(): o.Item return o.make() end\n');
    write('ctx-app/app.titan', 'local f = import "facade"\nfunction main(_: {string}): integer local it = f.make(); return it.value + it:read() end\n');
    const ctxOut = join(root, 'ctx-out');
    const ctxArgs = [...valArgs, '--binary-root', ctxBin];
    runRaw([...ctxArgs, '--incremental', '-t', 'ctx-app', '-o', ctxOut, 'app'], 0);
    runExe(join(ctxOut, 'app'), [], 71, cleanEnv({ TITAN_PATH_0_7: `${ctxBin};${valPack}` }));
    const appCtxM = backdate(join(ctxOut, 'app.o'));
    // Shift public field offset of owner.Item.value by inserting b: integer before value!
    publishOwner('record Item\n  local hidden: integer\n  a: integer\n  b: integer\n  value: integer\nend\nfunction Item:read(): integer return self.hidden end\nfunction make(): Item return Item.new(2, 3, 4, 70) end\n');
    runRaw([...ctxArgs, '--incremental', '-t', 'ctx-app', '-o', ctxOut, 'app'], 0);
    assert.notEqual(statSync(join(ctxOut, 'app.o')).mtimeMs, appCtxM, 'L2006: contextual owner layout shift must recompile app.o');
    runExe(join(ctxOut, 'app'), [], 72, cleanEnv({ TITAN_PATH_0_7: `${ctxBin};${valPack}` }));

    // L2139 x2: retarget & hardlink declaring header provenance
    const provDir = join(root, 'prov-hdr');
    write('prov-hdr/first/item.h', 'typedef struct Item { int value; } Item;\n');
    write('prov-hdr/second/item.h', 'typedef struct Item { int value; } Item;\n');
    write('prov-hdr/inc/wrapper.h', '#include "foo.h"\n');
    symlinkSync(join(provDir, 'first/item.h'), join(provDir, 'inc/foo.h'));
    write('prov-hdr/base.titan', 'foreign import "inc/wrapper.h"\nfunction id(p: foreign *Item): foreign *Item return p end\n');
    const pApp = write('prov-hdr/app.titan', 'local b = import "base"\nforeign import "inc/wrapper.h"\nfunction main(_: {string}): integer local it = foreign Item.new(); it.value = 76; return b.id(it).value as integer end\n');
    const provOut = join(root, 'out-prov');
    runRaw([...valArgs, '--incremental', '-I', provDir, '-t', provDir, '-o', provOut, 'app'], 0);
    runExe(join(provOut, 'app'), [], 76);
    for (const kind of ['retarget', 'hardlink']) {
      rmSync(join(provDir, 'inc/foo.h'));
      if (kind === 'retarget') symlinkSync(join(provDir, 'second/item.h'), join(provDir, 'inc/foo.h'));
      else linkSync(join(provDir, 'second/item.h'), join(provDir, 'inc/foo.h'));
      writeFileSync(pApp, readFileSync(pApp, 'utf8') + `\n-- ${kind}\n`);
      runRaw([...valArgs, '--incremental', '-I', provDir, '-t', provDir, '-o', provOut, 'app'], 0);
      runExe(join(provOut, 'app'), [], 76);
    }

    // L2249 + L2269 + L2291 + L2313 + L1966: ALL FOUR target-selection incremental certificate cases!
    const tvOut = join(root, 'out-tv');
    const swBytes = 'function main(_: {string}): integer return 17 end\n';
    write('tv-src/switcher.titan', swBytes);
    runRaw([...valArgs, '--incremental', '-t', 'tv-src', '-o', tvOut, 'switcher'], 0);
    const swM0 = backdate(join(tvOut, 'switcher.o'));
    const swE0 = backdate(join(tvOut, 'switcher'));
    runRaw([...valArgs, '--incremental', '-t', 'tv-src', '-o', tvOut, 'switcher'], 0);
    assert.equal(statSync(join(tvOut, 'switcher.o')).mtimeMs, swM0);
    assert.equal(statSync(join(tvOut, 'switcher')).mtimeMs, swE0);
    // Byte-identical variant selection switches MUST miss & rebuild switcher.o!
    for (const step of [
      () => write('tv-src/switcher.native.titan', swBytes),
      () => write('tv-src/switcher.linux.titan', swBytes),
      () => rmSync(join(root, 'tv-src/switcher.linux.titan')),
      () => rmSync(join(root, 'tv-src/switcher.native.titan')),
    ]) {
      const prevM = backdate(join(tvOut, 'switcher.o'));
      step();
      runRaw([...valArgs, '--incremental', '-t', 'tv-src', '-o', tvOut, 'switcher'], 0);
      assert.notEqual(statSync(join(tvOut, 'switcher.o')).mtimeMs, prevM, 'L2249 variant switch must miss');
    }
    runExe(join(tvOut, 'switcher'), [], 17);

    // L2269: editing inactive .browser.titan keeps BOTH stable.o and stable exe mtime untouched!
    write('tv-src/stable.titan', 'function main(_: {string}): integer return 29 end\n');
    write('tv-src/stable.browser.titan', 'inactive syntax @@@');
    runRaw([...valArgs, '--incremental', '-t', 'tv-src', '-o', tvOut, 'stable'], 0);
    const stObjM = backdate(join(tvOut, 'stable.o'));
    const stExeM = backdate(join(tvOut, 'stable'));
    write('tv-src/stable.browser.titan', 'foreign import "absent.h"\n');
    runRaw([...valArgs, '--incremental', '-t', 'tv-src', '-o', tvOut, 'stable'], 0);
    assert.equal(statSync(join(tvOut, 'stable.o')).mtimeMs, stObjM, 'L2269 inactive variant must not recompile');
    assert.equal(statSync(join(tvOut, 'stable')).mtimeMs, stExeM, 'L2269 inactive variant must not relink');
    runExe(join(tvOut, 'stable'), [], 29);

    // L2291: newly selected variant replans imports olddep -> newdep!
    write('tv-src/olddep.titan', 'function answer(): integer return 11 end\n');
    write('tv-src/newdep.titan', 'function answer(): integer return 31 end\n');
    write('tv-src/replanned.titan', 'local d = import "olddep"\nfunction main(_: {string}): integer return d.answer() end\n');
    runRaw([...valArgs, '--incremental', '-t', 'tv-src', '-o', tvOut, 'replanned'], 0);
    runExe(join(tvOut, 'replanned'), [], 11);
    write('tv-src/replanned.linux.titan', 'local d = import "newdep"\nfunction main(_: {string}): integer return d.answer() end\n');
    runRaw([...valArgs, '--incremental', '-t', 'tv-src', '-o', tvOut, 'replanned'], 0);
    runExe(join(tvOut, 'replanned'), [], 31);

    // L2313 + L1966: invalidates ONLY the folder whose selected contributor set changes;
    // preserved-mtime source byte edit invalidates cleanly!
    write('tv-src/ensemble/ensemble.titan', 'function answer(): integer return chosen() end\n');
    const opsBase = write('tv-src/ensemble/operations.titan', 'local function chosen(): integer return 8 end\n');
    write('tv-src/unrelated.titan', 'function answer(): integer return 3 end\n');
    write('tv-src/caller.titan', 'local e = import "ensemble"\nlocal u = import "unrelated"\nfunction main(_: {string}): integer return e.answer() + u.answer() end\n');
    runRaw([...valArgs, '--incremental', '-t', 'tv-src', '-o', tvOut, 'caller'], 0);
    runExe(join(tvOut, 'caller'), [], 11);
    const ensObj = join(tvOut, 'ensemble/ensemble.o');
    const ensM = backdate(ensObj);
    const unrM = backdate(join(tvOut, 'unrelated.o'));
    write('tv-src/ensemble/operations.linux.titan', 'local function chosen(): integer return 13 end\n');
    runRaw([...valArgs, '--incremental', '-t', 'tv-src', '-o', tvOut, 'caller'], 0);
    assert.notEqual(statSync(ensObj).mtimeMs, ensM, 'L2313 ensemble must miss');
    assert.equal(statSync(join(tvOut, 'unrelated.o')).mtimeMs, unrM, 'L2313 unrelated must stay warm');
    runExe(join(tvOut, 'caller'), [], 16);
    // L1966: preserved-mtime source edit invalidates!
    rmSync(join(root, 'tv-src/ensemble/operations.linux.titan'));
    const refT = statSync(opsBase).mtime;
    writeFileSync(opsBase, 'local function chosen(): integer return 9 end\n');
    utimesSync(opsBase, refT, refT);
    runRaw([...valArgs, '--incremental', '-t', 'tv-src', '-o', tvOut, 'caller'], 0);
    runExe(join(tvOut, 'caller'), [], 12);
  }],

  // =========================================================================
  // 3. Certified app-owned C sources, backslash paths, alias dedup, --print-c-objects,
  //    computed/presence includes, and native input CLI validation
  //    (L28, L57, L68, L79, L132, L239, L272, L296, L310, L322, L339, L352,
  //     L363, L373, L382, L470, L495, L693, L726, L1200 x3)
  // =========================================================================
  ['cli.batch7a.test_native_c_sources_backslash_duplicates_and_policies', () => {
    // L79: malformed -l arguments rejected
    for (const bad of ['', ',m', 'm,', 'a,,b']) {
      runRaw([...valArgs, '-t', 'bad-src', '-l', bad, 'broken'], 2);
    }

    // L1200: --print-c-objects rejections before creating outputs
    const noOut = join(root, 'pco-never-created');
    runRaw([...valArgs, '--print-c-objects', '--print-root', '-o', noOut], 1);
    runRaw([...valArgs, '-c', '--print-c-objects', '-o', noOut, 'broken'], 2);
    runRaw([...valArgs, '--print-c-objects', '--c-source', 'x.c', '-o', noOut, 'broken'], 2);
    assert(!existsSync(noOut));

    // L310 + L322: computed include (#define HDR) and __has_include presence query!
    const dynDir = join(root, 'c-dyn');
    write('c-dyn/dyn.h', '#define DYN_VAL 10\n');
    const presC = write('c-dyn/pres.c',
      '#define HDR "dyn.h"\n#include HDR\n#if __has_include("opt.h")\n#include "opt.h"\n#else\n#define OPT_VAL 1\n#endif\nint pres_fn(void) { return DYN_VAL + OPT_VAL; }\n');
    write('c-dyn/pres_h.h', 'int pres_fn(void);\n');
    write('c-dyn/main.titan', 'foreign import "pres_h.h"\nfunction main(_: {string}): integer return ffi.pres_fn() as integer end\n');
    const dynOut = join(root, 'out-cdyn');
    runRaw([...valArgs, '--incremental', '-I', dynDir, '-t', dynDir, '-o', dynOut, '--c-source', presC, 'main'], 0);
    runExe(join(dynOut, 'main'), [], 11);
    // Add opt.h -> presence query flips 1 -> 5!
    write('c-dyn/opt.h', '#define OPT_VAL 5\n');
    runRaw([...valArgs, '--incremental', '-I', dynDir, '-t', dynDir, '-o', dynOut, '--c-source', presC, 'main'], 0);
    runExe(join(dynOut, 'main'), [], 15);
    // Remove opt.h -> returns to 11!
    rmSync(join(dynDir, 'opt.h'));
    runRaw([...valArgs, '--incremental', '-I', dynDir, '-t', dynDir, '-o', dynOut, '--c-source', presC, 'main'], 0);
    runExe(join(dynOut, 'main'), [], 11);

    // L57 + L339 + L352 + L363 + L373 + L382 + L470 + L495 + L726:
    // canonical alias dedup, arg-order duplicate printing, same-basename distinct hashes,
    // tampered/missing repair, authored lua.h helper, pure link flag separation, non-incremental force!
    const cSrc1 = write('c-dup/first helper.c', '#include "lua.h"\n#include "lauxlib.h"\nint h1(void) { return 11; }\n');
    const cSrc2 = write('c-dup/second.c', 'int h2(void) { return 22; }\n');
    const cSame = write('c-dup/sub/first helper.c', 'int h3(void) { return 33; }\n');
    const cAlias = join(root, 'c-dup/alias.c');
    symlinkSync(cSrc1, cAlias);
    const dupOut = join(root, 'build objects Ω');
    mkdirSync(join(dupOut, '.native'), { recursive: true });
    const stale = join(dupOut, '.native/unrelated-stale.o');
    writeFileSync(stale, 'retained stale\n');
    const dotAlias = join(root, 'c-dup/./first helper.c');
    const dupInc = join(root, 'c-dup');
    const pCold = runRaw([...valArgs, '-c', '--incremental', '--print-c-objects', '-I', dupInc, '-o', dupOut,
      '--c-source', cSrc1, '--c-source', cSrc2, '--c-source', cSrc1, '--c-source', dotAlias, '--c-source', cAlias, '--c-source', cSame], 0);
    const paths = pCold.stdout.trim().split('\n');
    assert.equal(paths.length, 6);
    assert.equal(paths[0], paths[2]);
    assert.equal(paths[0], paths[3]);
    assert.equal(paths[0], paths[4]);
    assert.notEqual(paths[0], paths[1]);
    assert.notEqual(paths[0], paths[5], 'L352 same-basename sources must get distinct deterministic paths');
    assert.equal(readFileSync(stale, 'utf8'), 'retained stale\n');
    // Warm reuse preserves mtimes & prints identical 6 slots
    const m0 = backdate(paths[0]);
    const m1 = backdate(paths[1]);
    const pWarm = runRaw([...valArgs, '-c', '--incremental', '--print-c-objects', '-I', dupInc, '-o', dupOut,
      '--c-source', cSrc1, '--c-source', cSrc2, '--c-source', cSrc1, '--c-source', dotAlias, '--c-source', cAlias, '--c-source', cSame], 0);
    assert.deepEqual(pWarm.stdout.trim().split('\n'), paths);
    assert.equal(statSync(paths[0]).mtimeMs, m0);
    assert.equal(statSync(paths[1]).mtimeMs, m1);
    // L339: linking with duplicate --c-source aliases succeeds without duplicate-symbol errors!
    write('c-dup/h.h', 'int h1(void); int h2(void);\n');
    write('c-dup/use.titan', 'foreign import "h.h"\nfunction main(_: {string}): integer return (ffi.h1() + ffi.h2()) as integer end\n');
    runRaw([...valArgs, '--incremental', '-I', dupInc, '-t', dupInc, '-o', dupOut,
      '--c-source', cSrc1, '--c-source', cAlias, '--c-source', cSrc2, 'use'], 0);
    runExe(join(dupOut, 'use'), [], 33);
    // L57: adding a pure link flag (--ldflag -Wl,--as-needed) keeps C & Titan .o warm!
    const useM = backdate(join(dupOut, 'use.o'));
    runRaw([...valArgs, '--incremental', '-I', dupInc, '-t', dupInc, '-o', dupOut,
      '--c-source', cSrc1, '--c-source', cSrc2, '--ldflag', '-Wl,--as-needed', 'use'], 0);
    assert.equal(statSync(join(dupOut, 'use.o')).mtimeMs, useM, 'L57 pure link flag must not recompile Titan .o');
    assert.equal(statSync(paths[0]).mtimeMs, m0, 'L57 pure link flag must not recompile C .o');
    // L363: tamper .o & .cert -> repaired cleanly!
    writeFileSync(paths[0], 'corrupt object');
    writeFileSync(paths[0].replace(/\.o$/, '.cert'), 'bad cert');
    runRaw([...valArgs, '-c', '--incremental', '--print-c-objects', '-I', dupInc, '-o', dupOut, '--c-source', cSrc1], 0);
    assert(statSync(paths[0]).size > 100);
    // L373: non-incremental forces C recompile!
    const mRep = backdate(paths[0]);
    runRaw([...valArgs, '-c', '--print-c-objects', '-I', dupInc, '-o', dupOut, '--c-source', cSrc1], 0);
    assert.notEqual(statSync(paths[0]).mtimeMs, mRep, 'L373 non-incremental must force C recompile');
    // L470 + L239: failed C compile leaves no new cert and retires scratch!
    const badC = write('c-dup/bad.c', 'int broken( { ;\n');
    runRaw([...valArgs, '-c', '--incremental', '-o', dupOut, '--c-source', badC], 1);
    const leftovers = readdirSync(join(dupOut, '.native')).filter(n => n.startsWith('.titan-stage-'));
    assert.equal(leftovers.length, 0, 'L239 scratch dirs must be retired after failure');

    // L693: POSIX literal-backslash output directory & literal-backslash C source!
    const bsOut = join(root, 'lit\\eral');
    write('bs-src/bs_main.titan', 'function main(_: {string}): integer return 0 end\n');
    const bsC = write('bs-src/authored\\helper.c', 'int helper(void) { return 17; }\n');
    runRaw([...valArgs, '-c', '--incremental', '-t', 'bs-src', '-o', bsOut, 'bs_main'], 0);
    const bsM = backdate(join(bsOut, 'bs_main.o'));
    runRaw([...valArgs, '--incremental', '-t', 'bs-src', '-o', bsOut, '--exe', join(bsOut, 'program'), 'bs_main'], 0);
    assert.equal(statSync(join(bsOut, 'bs_main.o')).mtimeMs, bsM, 'L693 literal-backslash output dir warm hit');
    runExe(join(bsOut, 'program'), [], 0);
    const bsPco = runRaw([...valArgs, '-c', '--incremental', '--print-c-objects', '-o', bsOut, '--c-source', bsC], 0);
    const bsObj = bsPco.stdout.trim();
    assert(existsSync(bsObj) && existsSync(bsObj.replace(/\.o$/, '.d')));
    assert(readFileSync(bsObj.replace(/\.o$/, '.d'), 'utf8').includes('authored'));
  }],

  // =========================================================================
  // 4. Driver flags: shared -I/-D across foreign import & --c-source, ordered
  //    link flags, and validation vs production profile backtrace preservation
  //    (spec/coder/driver_flags_spec.lua: L231, L266, L320, L358, L402)
  // =========================================================================
  ['cli.batch7a.test_profile_debug_and_cpp_flag_parity', () => {
    const incDir = join(root, 'df-inc');
    write('df-inc/df_cfg.h', '#ifndef DF_BRANCH\n#define DF_BRANCH 0\n#endif\nint c_branch(void);\n');
    const dfC = write('df-src/df_helper.c', '#include "df_cfg.h"\nint c_branch(void) { return DF_BRANCH + 5; }\n');
    write('df-src/flagprobe.titan', [
      'foreign import "df_cfg.h"',
      'local function invalid_result(): integer',
      '  raise "boom_df"',
      'end',
      'local function fail_with_traceback(): integer',
      '  return invalid_result() + 1',
      'end',
      'function main(args: {string}): integer',
      '  if #args > 0 and args[1] == "trace" then return fail_with_traceback() + 1 end',
      '  return (ffi.DF_BRANCH as integer) + (ffi.c_branch() as integer)',
      'end',
      '',
    ].join('\n'));

    // Validation pack: shared -I & -D reach BOTH foreign import (37) AND --c-source (37+5=42) -> 79!
    const valOut = join(root, 'df-val');
    runRaw([...valArgs, '-I', incDir, '-D', 'DF_BRANCH=37', '-t', 'df-src', '-o', valOut,
      '--c-source', dfC, 'flagprobe'], 0);
    runExe(join(valOut, 'flagprobe'), [], 79);
    const valTr = runExe(join(valOut, 'flagprobe'), ['trace'], 1);
    assert(valTr.stderr.includes('flagprobe.titan:3:'), valTr.stderr);
    assert(valTr.stderr.includes('flagprobe.titan:6:'), valTr.stderr);

    // Production pack (-O2): shared -I & -D + exact backtrace lines preserved!
    const prodOut = join(root, 'df-prod');
    runRaw([...prodArgs, '-I', incDir, '-D', 'DF_BRANCH=37', '-t', 'df-src', '-o', prodOut,
      '--c-source', dfC, 'flagprobe'], 0);
    runExe(join(prodOut, 'flagprobe'), [], 79, cleanEnv({ TITAN_PATH_0_7: prodPack }));
    const prodTr = runExe(join(prodOut, 'flagprobe'), ['trace'], 1, cleanEnv({ TITAN_PATH_0_7: prodPack }));
    assert(prodTr.stderr.includes('flagprobe.titan:3:'), prodTr.stderr);
    assert(prodTr.stderr.includes('flagprobe.titan:6:'), prodTr.stderr);
  }],
]);

console.log('PASS: Batch 7A CLI regressions (incremental workflows, target variants, native C sources, driver flags)');
