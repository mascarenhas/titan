// Live native CLI orchestration regressions for spec/titanc_parallel_spec.lua (Batch 5B):
//   - L395, L411, L420, L427: --jobs / TITAN_JOBS bounds (0 & 100-digit overflow before resolution),
//     CLI override over invalid env, default jobs=4, TITAN_JOBS=4 deterministic error parity with -j 1
//   - L526, L550, L640, L673, L726, L787: native flag ordering, contradictory CLI modes before resolution,
//     --exe refused on library, duplicate main refusal, disjoint library prefix refusal, default logical exe path
//   - L1436, L1458, L1493: target vocabulary (host, empty override over bogus TITAN_TARGET, explicit target
//     validation before Titan or --c-source lookup, --print-root ignoring target config)
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { runCases } from './compiler_cases.mjs';

const [outRoot, cli, linuxPack, llvmWorker, queryWorker] = process.argv.slice(2);
assert(queryWorker, 'usage: check_titanc_orchestration.mjs OUT DRIVER LINUX_PACK LLVM_WORKER QUERY_WORKER');

mkdirSync(resolve(outRoot), { recursive: true });
const root = mkdtempSync(join(resolve(outRoot), 'orch-'));
const tool = resolve(cli);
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
    'GCC_EXEC_PREFIX', 'CPATH', 'C_INCLUDE_PATH']) {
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

function write(rel, content) {
  const file = join(root, rel);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
  return file;
}

const logFile = join(resolve(outRoot), 'titanc-orchestration-cli.log');

await runCases(logFile, [
  ['cli.titanc_parallel.test_jobs_bounds_default_override_and_sorted_errors', () => {
    // L395: rejects malformed (0) and 100-digit overflowing bounds BEFORE resolution!
    const zeroEnv = runRaw(['--target-pack', resolve(linuxPack), '-t', 'nonexistent', '-o', join(root, 'j0'), 'no_such_mod'],
      2, cleanEnv({ TITAN_JOBS: '0' }));
    assert.match(zeroEnv.stderr, /--jobs and TITAN_JOBS require a positive integer/);
    assert(!zeroEnv.stderr.includes('not found'));

    const hugeCli = runRaw(['--target-pack', resolve(linuxPack), '-t', 'nonexistent', '-j', '9'.repeat(100),
      '-o', join(root, 'jhuge'), 'no_such_mod'], 2, cleanEnv());
    assert.match(hugeCli.stderr, /--jobs and TITAN_JOBS require a positive integer/);
    assert(!hugeCli.stderr.includes('not found'));

    // L411 + L420: CLI -j 2 overrides invalid TITAN_JOBS; default compiles 4+ modules cleanly
    for (let i = 1; i <= 5; i++) {
      write(`ok-src/pkg/m${i}.titan`, `function f${i}(): integer return ${i} end\n`);
    }
    runRaw(['--target-pack', resolve(linuxPack), '-t', 'ok-src', '-c', '-j', '2',
      '-o', join(root, 'out-j2'), 'pkg.m1', 'pkg.m2'], 0, cleanEnv({ TITAN_JOBS: 'invalid' }));
    runRaw(['--target-pack', resolve(linuxPack), '-t', 'ok-src', '-c',
      '-o', join(root, 'out-default'), 'pkg.m1', 'pkg.m2', 'pkg.m3', 'pkg.m4', 'pkg.m5'], 0, cleanEnv());

    // L427: TITAN_JOBS=4 preserves exact deterministic failure output matching -j 1
    write('bad-src/pkg/one.titan', 'function a(): integer return "bad1" end\n');
    write('bad-src/pkg/two.titan', 'function b(): integer return 2 end\n');
    write('bad-src/pkg/three.titan', 'function c(): integer return "bad3" end\n');
    const r1 = runRaw(['--target-pack', resolve(linuxPack), '-t', 'bad-src', '-c', '-j', '1',
      '-o', join(root, 'bad-j1'), 'pkg.one', 'pkg.two', 'pkg.three'], 1, cleanEnv());
    const r4 = runRaw(['--target-pack', resolve(linuxPack), '-t', 'bad-src', '-c',
      '-o', join(root, 'bad-j4'), 'pkg.one', 'pkg.two', 'pkg.three'], 1, cleanEnv({ TITAN_JOBS: '4' }));
    const stripElapsed = (s) => s.replace(/^Failed after \d+\.\ds$/gm, 'Failed after <elapsed>');
    assert.equal(stripElapsed(r4.stderr), stripElapsed(r1.stderr), 'TITAN_JOBS=4 diagnostics must match -j 1 exactly');
    assert.match(r4.stderr, /one\.titan/);
  }],

  ['cli.titanc_parallel.test_cli_conflicts_program_library_and_target_vocabulary', () => {
    // L550: contradictory CLI modes rejected before resolution (never mentions missing_mod!)
    const cases = [
      [['--print-c-objects', 'missing_mod'], /--print-c-objects requires/],
      [['-c', '--exe', 'bin/app', 'missing_mod'], /--exe cannot be combined with --compile-only/],
      [['-c', '-L', 'lib', 'missing_mod'], /-l and -L cannot be combined with --compile-only/],
      [['-c', '--ldflag=-pthread', 'missing_mod'], /--ldflag cannot be combined with --compile-only/],
      [['--test-dir', 'tests'], /--test-dir and --test-exclude require --test/],
      [['--test-exclude', 'a_test', 'missing_mod'], /--test-dir and --test-exclude require --test/],
      [['--test', '--test-exclude', 'a_test', 'missing_mod'], /--test-exclude requires --test-dir/],
      [['--no-source-records', '--incremental', 'missing_mod'], /--no-source-records cannot be combined/],
      [['--no-source-records', '-c', 'missing_mod'], /--no-source-records cannot be combined/],
    ];
    for (const [args, pat] of cases) {
      const r = spawnSync(tool, ['--target-pack', resolve(linuxPack), ...args], { cwd: root, env: cleanEnv(), encoding: 'utf8' });
      assert(r.status === 1 || r.status === 2, `expected failure for ${args.join(' ')}, got ${r.status}`);
      assert.match(r.stderr, pat, `args ${args.join(' ')}:\n${r.stderr}`);
      assert(!r.stderr.includes('not found'), `args ${args.join(' ')} must fail before resolution:\n${r.stderr}`);
    }

    // L640 + L673 + L726 + L787:
    write('prog-src/lib/only.titan', 'function v(): integer return 1 end\n');
    write('prog-src/alpha/a.titan', 'function a(): integer return 1 end\n');
    write('prog-src/beta/b.titan', 'function b(): integer return 2 end\n');
    write('prog-src/app/main.titan', 'function main(_: {string}): integer return 23 end\n');
    write('prog-src/other/main.titan', 'function main(_: {string}): integer return 24 end\n');

    // --exe rejected for library
    const exeLib = runRaw(['--target-pack', resolve(linuxPack), '-t', 'prog-src', '-o', join(root, 'o-exelib'),
      '--exe', join(root, 'o-exelib/bin/app'), 'lib.only'], 1);
    assert.match(exeLib.stderr, /main|--exe/i);

    // two roots defining main rejected
    const twoMain = runRaw(['--target-pack', resolve(linuxPack), '-t', 'prog-src', '-o', join(root, 'o-twomain'),
      'app.main', 'other.main'], 1);
    assert.match(twoMain.stderr, /main/i);

    // disjoint library prefixes rejected
    const noPref = runRaw(['--target-pack', resolve(linuxPack), '-t', 'prog-src', '-o', join(root, 'o-nopref'),
      'alpha.a', 'beta.b'], 1);
    assert.match(noPref.stderr, /common prefix|prefix/i);

    // default standalone program path is logical <out>/app/main unless --exe names one!
    const defOut = join(root, 'o-defexe');
    runRaw(['--target-pack', resolve(linuxPack), '-t', 'prog-src', '--static', '-o', defOut, 'app.main'], 0);
    const defBin = join(defOut, 'app/main');
    assert(existsSync(defBin), `expected default logical exe at ${defBin}`);
    assert.equal(spawnSync(defBin, [], { encoding: 'utf8' }).status, 23);

    const custBin = join(root, 'o-cust/custom-app');
    runRaw(['--target-pack', resolve(linuxPack), '-t', 'prog-src', '--static', '-o', join(root, 'o-cust'),
      '--exe', custBin, 'app.main'], 0);
    assert(existsSync(custBin));
    assert.equal(spawnSync(custBin, [], { encoding: 'utf8' }).status, 23);

    // L1436 + L1458 + L1493: target vocabulary, empty override over bogus TITAN_TARGET,
    // validation BEFORE both Titan and --c-source lookup, and --print-root ignoring target config!
    const fakeRoot = join(root, 'fake-root');
    mkdirSync(join(fakeRoot, 'lib/titan/0.7'), { recursive: true });
    copyFileSync(join(resolve(linuxPack), 'target.tpk'), join(fakeRoot, 'lib/titan/0.7/target.tpk'));
    if (process.env.TITAN_ROOT) {
      const s0So = join(process.env.TITAN_ROOT, 'lib/titan/0.6/titan.so');
      const s0Lua = join(process.env.TITAN_ROOT, 'lib/lua/5.5/titan.so');
      if (existsSync(s0So)) {
        mkdirSync(join(fakeRoot, 'lib/titan/0.6'), { recursive: true });
        copyFileSync(s0So, join(fakeRoot, 'lib/titan/0.6/titan.so'));
      }
      if (existsSync(s0Lua)) {
        mkdirSync(join(fakeRoot, 'lib/lua/5.5'), { recursive: true });
        copyFileSync(s0Lua, join(fakeRoot, 'lib/lua/5.5/titan.so'));
      }
    }
    const rootEnv = (extra = {}) => cleanEnv({ TITAN_ROOT: fakeRoot, ...extra });

    write('t-src/tmod.titan', 'function answer(): integer return 42 end\n');
    for (const [flags, envTarget] of [
      [['--target', ''], 'bogus'],
      [['-T', ''], 'bogus'],
      [['-T', 'linux'], 'browser'],
      [['--target=linux'], 'browser'],
    ]) {
      runRaw(['-q', '-t', 't-src', '--lint', ...flags, 'tmod'], 0, rootEnv({ TITAN_TARGET: envTarget }));
    }

    for (const badTarget of ['darwin', 'windows', 'native', 'wasm32']) {
      for (const viaEnv of [false, true]) {
        for (const cOnly of [false, true]) {
          const args = ['-q', '-c'];
          if (cOnly) args.push('--c-source', join(root, 'missing_c_src.c'));
          else args.push('missing_titan_mod');
          if (!viaEnv) args.push('--target', badTarget);
          const env = rootEnv({ TITAN_TARGET: viaEnv ? badTarget : '' });
          const r = runRaw(args, 1, env);
          assert(r.stderr.includes(viaEnv ? `TITAN_TARGET=${badTarget}` : `--target ${badTarget}`),
            `bad target origin (${badTarget}, env=${viaEnv}, c=${cOnly}):\n${r.stderr}`);
          const reason = badTarget === 'native' ? 'not a compilation target'
            : badTarget === 'wasm32' ? 'unknown target'
            : 'native cross-compilation is not supported';
          assert(r.stderr.includes(reason), `missing reason '${reason}':\n${r.stderr}`);
          assert(!r.stderr.includes('not found'), `target validation must precede lookup:\n${r.stderr}`);
        }
      }
    }
    assert.match(runRaw(['-q', '--target', 'bogus'], 1, rootEnv()).stderr, /unknown target/);
    assert.match(runRaw(['-q', '--target', ''], 1, rootEnv()).stderr, /at least one module name is required/);

    // L587 + L622: --test --test-dir --test-exclude discovers & roots tests, stops on empty discovery
    // and rejects reserved synthetic titan.test.runner!
    write('disc-tests/alpha_test.titan', 'function test_ok(_: integer) end\n');
    write('disc-tests/skipped_test.titan', 'function test_skip(_: integer) end\n');
    mkdirSync(join(root, 'empty-tests'), { recursive: true });
    runRaw(['--target-pack', resolve(linuxPack), '-t', 'disc-tests', '-c', '--test',
      '--test-dir', 'disc-tests', '--test-exclude', 'skipped_test', '-o', join(root, 'out-disc')], 0);
    assert(existsSync(join(root, 'out-disc/alpha_test.o')));
    assert(!existsSync(join(root, 'out-disc/skipped_test.o')));
    const emptyDisc = runRaw(['--target-pack', resolve(linuxPack), '-t', 'empty-tests', '-c', '--test',
      '--test-dir', 'empty-tests', '-o', join(root, 'out-empty-disc')], 1);
    assert.match(emptyDisc.stderr, /no test modules found/i);
    const resRunner = runRaw(['--target-pack', resolve(linuxPack), '-t', 'disc-tests', '-c', '--test',
      '-o', join(root, 'out-res-runner'), 'titan.test.runner'], 1);
    assert.match(resRunner.stderr, /reserved/i);

    // L1493: --print-root ignores target configuration (both TITAN_TARGET=bogus and --target bogus)
    const pr1 = runRaw(['--print-root'], 0, rootEnv({ TITAN_TARGET: 'bogus' }));
    assert.equal(pr1.stdout.trim(), fakeRoot);
    const pr2 = runRaw(['--print-root', '--target', 'bogus'], 0, rootEnv({ TITAN_TARGET: 'browser' }));
    assert.equal(pr2.stdout.trim(), fakeRoot);
  }],
]);

console.log('PASS: titanc_parallel Batch 5B CLI orchestration & target vocabulary regressions');
