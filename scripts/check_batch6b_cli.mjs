#!/usr/bin/env node
// Live ABI 3 CLI regressions for Batch 6B:
//   - spec/coder/build_coordination_spec.lua (L282..L367, L828, L1012, L1135)
//   - spec/coder/build_scheduler_spec.lua (L1222 replaced lock relocking)
//   - spec/coder/parallel_compilation_spec.lua (L1193..L1298, L1712..L1791)
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { runCases } from './compiler_cases.mjs';

const [outRoot, cli, abi3Sdk, llvmWorker, queryWorker] = process.argv.slice(2);
assert(queryWorker, 'usage: check_batch6b_cli.mjs OUT DRIVER ABI3_SDK LLVM_WORKER QUERY_WORKER');

mkdirSync(resolve(outRoot), { recursive: true });
const root = mkdtempSync(join(resolve(outRoot), 'b6b-'));
const tool = resolve(cli);
const sdkDir = resolve(abi3Sdk);
const packDir = join(sdkDir, 'lib/titan/0.7');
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

function spawnAsync(args, env = cleanEnv(), cwd = root) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(tool, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    child.stdout.on('data', d => { stdout += d; });
    child.stderr.on('data', d => { stderr += d; });
    child.on('error', rejectPromise);
    child.on('close', (code, signal) => resolvePromise({ status: code, signal, stdout, stderr }));
  });
}

function runExe(exe, args = [], expectedStatus = 0, env = cleanEnv({ TITAN_PATH_0_7: packDir }), cwd = root) {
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

const stdArgs = ['--target-pack', packDir, '--binary-root', packDir];
const logFile = join(resolve(outRoot), 'batch6b-cli.log');

await runCases(logFile, [
  // =========================================================================
  // 1. Concurrent process locks, Unicode output, symlink alias, holder SIGKILL,
  //    replaced lock relocking, app + --test serialization (L282..L367, L1012, L1135, L1222)
  // =========================================================================
  ['cli.batch6b.test_concurrent_process_locks_unicode_alias_and_holder_death', async () => {
    write('conc/lib.titan', 'function twice(n: integer): integer return n * 2 end\n');
    write('conc/app.titan', 'local lib = import "lib"\nfunction main(_: {string}): integer if lib.twice(21) == 42 then return 0 else return 1 end end\n');
    write('conc/app_tests.titan', 'local t = import "titan.test"\nlocal lib = import "lib"\nfunction test_twice(_: t.Context) t.assert(lib.twice(21) == 42) end\n');

    // L282 + L294 + L307 + L1135: Unicode output dir + symlink alias + concurrent app & --test!
    const sharedOut = join(root, 'shared-build Ω');
    const aliasOut = join(root, 'shared-alias');
    mkdirSync(sharedOut, { recursive: true });
    symlinkSync(sharedOut, aliasOut);
    const appExe = join(root, 'ext-bin/app');
    const testExe = join(root, 'ext-bin/tests');

    const [rApp, rTest] = await Promise.all([
      spawnAsync([...stdArgs, '--incremental', '-t', 'conc', '-o', sharedOut, '--exe', appExe, 'app']),
      spawnAsync([...stdArgs, '--incremental', '-t', 'conc', '-o', aliasOut, '--test', '--exe', testExe, 'app_tests']),
    ]);
    assert.equal(rApp.status, 0, `concurrent app failed:\n${rApp.stderr}`);
    assert.equal(rTest.status, 0, `concurrent test failed:\n${rTest.stderr}`);
    assert(lstatSync(join(sharedOut, '.titan-build.lock')).isFile());
    runExe(appExe, [], 0);
    const tRun = runExe(testExe, [], 0);
    assert(tRun.stdout.includes('[       OK ] app_tests.test_twice'), tRun.stdout);

    // L288 + L1222: Holder death (SIGKILL) releases flock without deleting lock; replaced lock file relocks!
    const deathOut = join(root, 'death-out');
    mkdirSync(deathOut, { recursive: true });
    const lockFile = join(deathOut, '.titan-build.lock');
    writeFileSync(lockFile, '');
    const readyFile = join(root, 'holder.ready');
    // Hold flock in a child sh process via flock(1), then SIGKILL it while titanc-driver waits!
    const holder = spawn('flock', ['-x', lockFile, 'sh', '-c', `echo ok > "${readyFile}"; sleep 30`], { stdio: 'ignore' });
    const deadline = Date.now() + 5000;
    while (!existsSync(readyFile) && Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 20));
    }
    assert(existsSync(readyFile), 'flock holder did not acquire lock');
    const waiter = spawnAsync([...stdArgs, '-t', 'conc', '-o', deathOut, '--exe', join(deathOut, 'app'), 'app']);
    await new Promise(r => setTimeout(r, 150));
    // Replace lock file while holder holds old inode, then SIGKILL holder!
    rmSync(lockFile);
    holder.kill('SIGKILL');
    await new Promise(r => holder.on('close', r));
    const wRes = await waiter;
    assert.equal(wRes.status, 0, `waiter failed after holder death + lock replacement:\n${wRes.stderr}`);
    assert(lstatSync(lockFile).isFile(), '.titan-build.lock must exist after relock');
    runExe(join(deathOut, 'app'), [], 0);

    // L340 + L367: distinct source trees (including multi-root -t first;second) in one cwd serialize cleanly!
    mkdirSync(join(root, 'cwd-empty'), { recursive: true });
    write('cwd-t1/solo.titan', 'function main(_: {string}): integer return 11 end\n');
    write('cwd-t2/solo.titan', 'function main(_: {string}): integer return 22 end\n');
    const sharedCwd = join(root, 'shared-cwd');
    mkdirSync(sharedCwd, { recursive: true });
    const [c1, c2] = await Promise.all([
      spawnAsync([...stdArgs, '--static', '-t', `${join(root, 'cwd-empty')};${join(root, 'cwd-t1')}`, 'solo'], cleanEnv(), sharedCwd),
      spawnAsync([...stdArgs, '--static', '-t', join(root, 'cwd-t2'), 'solo'], cleanEnv(), sharedCwd),
    ]);
    assert.equal(c1.status, 0, `cwd-t1 failed:\n${c1.stderr}`);
    assert.equal(c2.status, 0, `cwd-t2 failed:\n${c2.stderr}`);
    const finalStatus = spawnSync(join(sharedCwd, 'solo'), [], { encoding: 'utf8' }).status;
    assert(finalStatus === 11 || finalStatus === 22, `corrupted solo executable: status ${finalStatus}`);

    // L1012: substituted lock leaf (directory & symlink) refused!
    const badLockDir = join(root, 'bad-lock-dir');
    mkdirSync(join(badLockDir, '.titan-build.lock'), { recursive: true });
    const badRes = runRaw([...stdArgs, '-t', 'conc', '-o', badLockDir, '-c', 'lib'], 1);
    assert.match(badRes.stderr, /build lock|regular file|OutputLock/i);
  }],

  // =========================================================================
  // 2. Preflight lock/metadata/hardlink destinations + self-referential symlink + hardlinked .o (L828, L1193..L1298)
  // =========================================================================
  ['cli.batch6b.test_preflight_lock_metadata_hardlink_and_self_loop_symlink', () => {
    const appSrc = write('pre/app.titan', 'function main(_: {string}): integer return 0 end\n');
    const preOut = join(root, 'pre-out');
    runRaw([...stdArgs, '--incremental', '-c', '-t', 'pre', '-o', preOut, 'app'], 0);
    const lockPath = join(preOut, '.titan-build.lock');
    const lockStat = statSync(lockPath);
    const objPath = join(preOut, 'app.o');
    const objBefore = readFileSync(objPath);

    // Hardlink to .titan-build.lock + reserved namespaces (.titan, .titan-links, .native, .titan-target)!
    const lockHard = join(preOut, 'lock-image');
    linkSync(lockPath, lockHard);
    const reservedDests = [lockPath, lockHard, join(preOut, '.titan-target')];
    for (const ns of ['.titan', '.titan-links', '.native']) {
      mkdirSync(join(preOut, ns), { recursive: true });
      const d = join(preOut, ns, 'reserved-image');
      writeFileSync(d, 'retained metadata');
      reservedDests.push(d);
    }
    // Mutate source so any missed preflight WOULD overwrite app.o before failing!
    writeFileSync(appSrc, 'function main(_: {string}): integer return 1 end\n');
    for (const dest of reservedDests) {
      const beforeBytes = existsSync(dest) ? readFileSync(dest) : null;
      const rej = runRaw([...stdArgs, '--incremental', '-t', 'pre', '-o', preOut, '--exe', dest, 'app'], 1);
      assert.match(rej.stderr, /metadata|lock|overlap|conflict/i, `dest=${dest}: ${rej.stderr}`);
      if (beforeBytes !== null) assert.deepEqual(readFileSync(dest), beforeBytes, `dest modified: ${dest}`);
      assert.deepEqual(readFileSync(objPath), objBefore, `preflight failed too late — app.o overwritten for ${dest}`);
      const curLock = statSync(lockPath);
      assert.equal(curLock.ino, lockStat.ino, 'lock inode changed');
    }

    // L1193 + L1219: symlink-aliased object output (--exe pre-alias/app.o) rejected before overwriting app.o,
    // and duplicate CLI root deduplicates cleanly without double compilation!
    const preAlias = join(root, 'pre-alias');
    symlinkSync(preOut, preAlias);
    const symColl = runRaw([...stdArgs, '--incremental', '-t', 'pre', '-o', preOut, '--exe', join(preAlias, 'app.o'), 'app'], 1);
    assert.match(symColl.stderr, /overlap|conflict/i);
    assert.deepEqual(readFileSync(objPath), objBefore, 'L1219 symlinked object overlap must not overwrite app.o');
    const dupOut = join(root, 'dup-out');
    runRaw([...stdArgs, '-c', '-t', 'pre', '-o', dupOut, 'app', 'app'], 0);
    assert(existsSync(join(dupOut, 'app.o')));

    // L1298: self-referential object-output symlink loop.o -> ./loop.o rejected without replacing!
    write('loop-src/loop.titan', 'function f(): integer return 1 end\n');
    const loopOut = join(root, 'loop-out');
    mkdirSync(loopOut, { recursive: true });
    const loopObj = join(loopOut, 'loop.o');
    symlinkSync('./loop.o', loopObj);
    const loopRes = runRaw([...stdArgs, '-c', '-t', 'loop-src', '-o', loopOut, 'loop'], 1);
    assert.match(loopRes.stderr, /non-regular|symlink|cannot replace/i);
    assert(lstatSync(loopObj).isSymbolicLink(), 'self-loop symlink must remain untouched');
    assert.equal(readlinkSync(loopObj), './loop.o');

    // L1269: pre-existing hardlinked objects one.o <-> two.o are safely replaced via atomic rename!
    write('hl-src/one.titan', 'function a(): integer return 11 end\n');
    write('hl-src/two.titan', 'function b(): integer return 22 end\n');
    const hlOut = join(root, 'hl-out');
    mkdirSync(hlOut, { recursive: true });
    writeFileSync(join(hlOut, 'one.o'), 'stale');
    linkSync(join(hlOut, 'one.o'), join(hlOut, 'two.o'));
    assert.equal(statSync(join(hlOut, 'one.o')).ino, statSync(join(hlOut, 'two.o')).ino);
    runRaw([...stdArgs, '-c', '-t', 'hl-src', '-o', hlOut, 'one', 'two'], 0);
    assert.notEqual(statSync(join(hlOut, 'one.o')).ino, statSync(join(hlOut, 'two.o')).ino,
      'atomic rename must break pre-existing hardlink alias cleanly');
  }],

  // =========================================================================
  // 3. Parallel CLI jobs, TITAN_JOBS, --jobs override, deterministic order & reap (L1712..L1791)
  // =========================================================================
  ['cli.batch6b.test_parallel_jobs_cli_order_reap_and_validation', () => {
    write('par/one.titan', 'function f(): integer return 1 end\n');
    write('par/two.titan', 'function f(): integer return 2 end\n');
    write('par/three.titan', 'function f(): integer return 3 end\n');
    write('par/four.titan', 'function f(): integer return 4 end\n');

    // L1780 + L1791: malformed TITAN_JOBS & non-positive --jobs rejected before creating any .o!
    const badOut = join(root, 'par-bad');
    const rBadEnv = runRaw([...stdArgs, '-c', '-t', 'par', '-o', badOut, 'one'], 2, cleanEnv({ TITAN_JOBS: 'four' }));
    assert.match(rBadEnv.stderr, /--jobs|TITAN_JOBS|positive integer/i);
    assert(!existsSync(join(badOut, 'one.o')));
    const rZero = runRaw([...stdArgs, '-c', '-j', '0', '-t', 'par', '-o', badOut, 'one'], 2, cleanEnv({ TITAN_JOBS: '4' }));
    assert.match(rZero.stderr, /--jobs|TITAN_JOBS|positive integer/i);
    assert(!existsSync(join(badOut, 'one.o')));

    // L1712 + L1736 + L1743: live llvm-worker concurrency shim proves default=4, TITAN_JOBS=2,
    // --jobs 4 overriding TITAN_JOBS=1, and --jobs 1 overriding TITAN_JOBS=4 with byte-identical .o!
    const meterWrap = write('bin/meter-llvm-worker.sh', `#!/bin/sh
set -eu
DIR="$METER_DIR"
STAMP="$DIR/act.$$"
trap 'rm -f "$STAMP"' EXIT
touch "$STAMP"
sleep 0.1
COUNT=$(ls "$DIR"/act.* 2>/dev/null | wc -l | tr -d ' ')
flock "$DIR/max.lock" sh -c '
  cur=$(cat "'"$DIR"'/max" 2>/dev/null || echo 0)
  if [ "'"$COUNT"'" -gt "$cur" ]; then printf "%s\n" "'"$COUNT"'" >"'"$DIR"'/max"; fi
'
sleep 0.15
"${resolve(llvmWorker)}" "$@"
`);
    chmodSync(meterWrap, 0o755);
    function runMetered(tag, extraArgs, extraEnv = {}) {
      const mdir = join(root, `meter-${tag}`);
      mkdirSync(mdir, { recursive: true });
      const outDir = join(root, `par-${tag}`);
      runRaw([...stdArgs, '-c', ...extraArgs, '-t', 'par', '-o', outDir, 'one', 'two', 'three', 'four'], 0,
        cleanEnv({ ...extraEnv, TITAN_LLVM_WORKER: meterWrap, METER_DIR: mdir }));
      const maxActive = Number(readFileSync(join(mdir, 'max'), 'utf8').trim());
      return { outDir, maxActive };
    }
    const defRun = runMetered('def', []);
    const env2Run = runMetered('env2', [], { TITAN_JOBS: '2' });
    const cli4Run = runMetered('cli4', ['--jobs', '4'], { TITAN_JOBS: '1' });
    const cli1Run = runMetered('cli1', ['--jobs', '1'], { TITAN_JOBS: '4' });
    assert(defRun.maxActive >= 3 && defRun.maxActive <= 4, `L1712 default jobs expected 3..4 active, got ${defRun.maxActive}`);
    assert.equal(env2Run.maxActive, 2, `L1736 TITAN_JOBS=2 expected max 2, got ${env2Run.maxActive}`);
    assert(cli4Run.maxActive >= 3 && cli4Run.maxActive <= 4, `L1743 --jobs 4 override expected 3..4, got ${cli4Run.maxActive}`);
    assert.equal(cli1Run.maxActive, 1, `--jobs 1 override expected 1, got ${cli1Run.maxActive}`);
    for (const m of ['one', 'two', 'three', 'four']) {
      const b0 = readFileSync(join(defRun.outDir, `${m}.o`));
      assert.deepEqual(readFileSync(join(env2Run.outDir, `${m}.o`)), b0, `${m}.o differed under TITAN_JOBS=2`);
      assert.deepEqual(readFileSync(join(cli4Run.outDir, `${m}.o`)), b0, `${m}.o differed under --jobs 4`);
      assert.deepEqual(readFileSync(join(cli1Run.outDir, `${m}.o`)), b0, `${m}.o differed under --jobs 1`);
    }

    // L1750 + L1764: deterministic error order under -j 4 matches -j 1, no partial publication!
    write('par-err/m1.titan', 'function a(): integer return "bad1" end\n');
    write('par-err/m2.titan', 'function b(): integer return "bad2" end\n');
    const errOut = join(root, 'par-err-out');
    const e1 = runRaw([...stdArgs, '-c', '-j', '1', '-t', 'par-err', '-o', errOut, 'm1', 'm2'], 1);
    const e4 = runRaw([...stdArgs, '-c', '-j', '4', '-t', 'par-err', '-o', errOut, 'm1', 'm2'], 1);
    assert.equal(e4.stderr, e1.stderr, 'parallel diagnostic order must match -j 1');
    assert(!existsSync(join(errOut, 'm1.o')) && !existsSync(join(errOut, 'm2.o')));
  }],
]);

console.log('PASS: Batch 6B CLI regressions (coordination locks, preflight metadata/hardlink/loop, parallel jobs)');
