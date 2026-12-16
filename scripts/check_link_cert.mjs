#!/usr/bin/env node
// Live CLI link-certification regressions ported from spec/coder/link_certification_spec.lua
// (L272, L284, L325, L333, L477, L665, L710, L764, L792 POSIX/CLI, L921 POSIX, L986,
//  L1117, L1128, L1144, L1246).
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync,
  renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { runCases } from './compiler_cases.mjs';

const [outArg, driverArg, linuxPack, llvmWorker, queryWorker] = process.argv.slice(2);
if (!outArg || !driverArg || !linuxPack || !llvmWorker || !queryWorker) {
  console.error('usage: check_link_cert.mjs OUT DRIVER LINUX_PACK LLVM_WORKER QUERY_WORKER');
  process.exit(2);
}

const outRoot = resolve(outArg);
mkdirSync(outRoot, { recursive: true });
const root = mkdtempSync(join(outRoot, 'link-cert-'));
const cli = resolve(driverArg);
const bindir = execFileSync('llvm-config', ['--bindir'], { encoding: 'utf8' }).trim();
const clang = join(bindir, 'clang');
const ar = join(bindir, 'llvm-ar');
let lld = join(bindir, 'ld.lld');
try { statSync(lld); } catch {
  lld = execFileSync('/bin/sh', ['-c', 'command -v ld.lld'], { encoding: 'utf8' }).trim();
}
const resources = execFileSync(clang, ['-print-resource-dir'], { encoding: 'utf8' }).trim();

const baseEnv = {
  PATH: `${bindir}:${process.env.PATH || '/usr/bin:/bin'}`,
  TITAN_ROOT: process.env.TITAN_ROOT,
  TITAN_LLVM_WORKER: resolve(llvmWorker),
  TITAN_CLANG_WORKER: resolve(queryWorker),
  TITAN_CLANG: clang,
  TITAN_CLANG_RESOURCES: resources,
  TITAN_AR: ar,
  TITAN_LLD: lld,
  TITAN_SYSTEM_INCLUDES: '/usr/include',
};

function write(rel, content) {
  const full = join(root, rel);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content);
  return full;
}

function writeExec(rel, content) {
  const full = write(rel, content);
  chmodSync(full, 0o755);
  return full;
}

function run(args, status = 0, env = baseEnv) {
  const res = spawnSync(cli, ['--target-pack', resolve(linuxPack), ...args],
    { cwd: root, env, encoding: 'utf8' });
  if (res.error) throw res.error;
  assert.equal(res.status, status, `${args.join(' ')}: ${res.stderr || res.stdout || res.signal}`);
  return res;
}

function runExe(exe, expectedStatus, extraEnv = {}) {
  const res = spawnSync(exe, [], { cwd: root, env: { ...process.env, ...extraEnv }, encoding: 'utf8' });
  if (res.error) throw res.error;
  assert.equal(res.status, expectedStatus, `${exe}: ${res.stderr || res.stdout}`);
  return res;
}

function buildArchive(workRel, cCode, outRel) {
  const src = write(`${workRel}.c`, cCode);
  const obj = join(root, `${workRel}.o`);
  const lib = join(root, outRel);
  mkdirSync(dirname(lib), { recursive: true });
  rmSync(lib, { force: true });
  execFileSync(clang, ['-O0', '-fno-lto', '-fPIC', '-c', src, '-o', obj]);
  execFileSync(ar, ['rcsD', lib, obj]);
  return lib;
}

function buildShared(workRel, cCode, outRel) {
  const src = write(`${workRel}.c`, cCode);
  const lib = join(root, outRel);
  mkdirSync(dirname(lib), { recursive: true });
  execFileSync(clang, ['-O0', '-fno-lto', '-fPIC', '-shared', src, '-o', lib]);
  return lib;
}

function buildObject(workRel, cCode) {
  const src = write(`${workRel}.c`, cCode);
  const obj = join(root, `${workRel}.o`);
  execFileSync(clang, ['-O0', '-fno-lto', '-fPIC', '-c', src, '-o', obj]);
  return obj;
}

function sha(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

const logPath = join(outRoot, 'link-cert-linux.log');

await runCases(logPath, [
  ['cli.link_cert.test_path_override_preserved_in_compiler', () => {
    // L665: real linker wrapper observes the exact custom space/Unicode PATH override
    // forwarded by the compiler process, and the linked executable exits 7.
    const extraDir = join(root, 'native PATH \u03a9');
    mkdirSync(extraDir, { recursive: true });
    const capturedPath = join(root, 'path-probe/captured.path');
    mkdirSync(dirname(capturedPath), { recursive: true });
    const pathCC = writeExec('bin/path-cc', `#!/usr/bin/env bash
set -eu
for a in "$@"; do
  case "$a" in -E|-c|--version|-print-resource-dir) exec "${clang}" "$@" ;; esac
done
printf '%s' "$PATH" > "${capturedPath}"
exec "${clang}" "$@"
`);
    write('src/path_ok.titan', 'function main(_: {string}): integer return 7 end\n');
    const expectedPath = `${extraDir}:${baseEnv.PATH}`;
    const customEnv = { ...baseEnv, TITAN_CLANG: pathCC, PATH: expectedPath };
    const exe = join(root, 'out-path/prog \u03a9');
    run(['-t', 'src', '-o', 'out-path', '--exe', exe, 'path_ok'], 0, customEnv);
    assert.equal(readFileSync(capturedPath, 'utf8'), expectedPath, 'compiler must preserve exact Unicode PATH in linker');
    runExe(exe, 7);
  }],

  ['cli.link_cert.test_c_helpers_and_ordered_native_inputs_reuse_titan', () => {
    // L764 + L284 (c_objects, archives, direct .o payloads with preserved mtime) + L1246:
    // edit ONLY helper.c, ONLY strong.a, ONLY weak.o, and swap -X order without rebuilding consumer.o!
    write('inc/helpers.h', 'int from_c(void);\nint pick_val(void);\n');
    const helperC = write('csrc/helper.c', 'int from_c(void) { return 10; }\n');
    write('src/consumer.titan', [
      'foreign import "helpers.h"',
      'function main(_: {string}): integer return (ffi.from_c() + ffi.pick_val()) as integer end',
      '',
    ].join('\n'));
    const strongA = buildArchive('ord/strong', 'int pick_val(void) { return 31; }\n', 'ord/strong.a');
    const weakO = buildObject('ord/weak', '__attribute__((weak)) int pick_val(void) { return 7; }\n');

    const exe = join(root, 'out-c/app');
    const first = run(['-v', '-t', 'src', '-I', 'inc', '--incremental', '-o', 'out-c',
      '--c-source', 'csrc/helper.c', '-X', strongA, weakO, '--exe', exe, 'consumer']);
    assert.match(first.stderr, /compiled consumer/);
    runExe(exe, 41); // 10 + 31

    const objPath = join(root, 'out-c/consumer.o');
    const origObjHash = sha(objPath);

    // 1. Edit ONLY helper.c (10 -> 20) with preserved mtime and IDENTICAL CLI args (L764 + L284 c_objects).
    const helperMtime = statSync(helperC).mtime;
    writeFileSync(helperC, 'int from_c(void) { return 20; }\n');
    utimesSync(helperC, helperMtime, helperMtime);
    const afterC = run(['-v', '-t', 'src', '-I', 'inc', '--incremental', '-o', 'out-c',
      '--c-source', 'csrc/helper.c', '-X', strongA, weakO, '--exe', exe, 'consumer']);
    assert.match(afterC.stderr, /reused consumer/);
    assert.equal(sha(objPath), origObjHash);
    runExe(exe, 51); // 20 + 31

    // 2. Edit ONLY -X archive strong.a (31 -> 13) with preserved mtime and IDENTICAL CLI args (L284 archives).
    const strongMtime = statSync(strongA).mtime;
    buildArchive('ord/strong-v2', 'int pick_val(void) { return 13; }\n', 'ord/strong.a');
    utimesSync(strongA, strongMtime, strongMtime);
    const afterArc = run(['-v', '-t', 'src', '-I', 'inc', '--incremental', '-o', 'out-c',
      '--c-source', 'csrc/helper.c', '-X', strongA, weakO, '--exe', exe, 'consumer']);
    assert.match(afterArc.stderr, /reused consumer/);
    assert.equal(sha(objPath), origObjHash);
    runExe(exe, 33); // 20 + 13

    // 3. Reverse -X order (weak.o before strong.a) -> weak.o resolves pick_val (7), consumer reused (L1246).
    const revExe = join(root, 'out-c/rev');
    const rev1 = run(['-v', '-t', 'src', '-I', 'inc', '--incremental', '-o', 'out-c',
      '--c-source', 'csrc/helper.c', '-X', weakO, strongA, '--exe', revExe, 'consumer']);
    assert.match(rev1.stderr, /reused consumer/);
    assert.equal(sha(objPath), origObjHash);
    runExe(revExe, 27); // 20 + 7

    // 4. Edit ONLY direct .o payload weak.o (7 -> 9) with preserved mtime and IDENTICAL CLI args (L284 payloads).
    const weakMtime = statSync(weakO).mtime;
    buildObject('ord/weak', '__attribute__((weak)) int pick_val(void) { return 9; }\n');
    utimesSync(weakO, weakMtime, weakMtime);
    const rev2 = run(['-v', '-t', 'src', '-I', 'inc', '--incremental', '-o', 'out-c',
      '--c-source', 'csrc/helper.c', '-X', weakO, strongA, '--exe', revExe, 'consumer']);
    assert.match(rev2.stderr, /reused consumer/);
    assert.equal(sha(objPath), origObjHash);
    runExe(revExe, 29); // 20 + 9
  }],

  ['cli.link_cert.test_relink_after_preserved_mtime_archive_replacement', () => {
    // L792 (POSIX -L traversal + raw CLI --ldflag=) + L1144:
    // route/link -> physical/inner so route/link/../lib resolves to physical/lib,
    // competing with lexical route/lib! Preserved-mtime archive swap must relink (17 -> 29).
    write('inc/extlib.h', 'int ext_value(void);\n');
    write('src/ext_app.titan', [
      'foreign import "extlib.h"',
      'function main(_: {string}): integer return ffi.ext_value() as integer end',
      '',
    ].join('\n'));
    const route = join(root, 'route');
    const physical = join(root, 'physical');
    mkdirSync(join(route, 'lib'), { recursive: true });
    mkdirSync(join(physical, 'inner'), { recursive: true });
    mkdirSync(join(physical, 'lib'), { recursive: true });
    symlinkSync(join(physical, 'inner'), join(route, 'link'));

    // Lexical competitor returns 71; real traversed physical/lib returns 17 then 29.
    buildArchive('trav/lex', 'int ext_value(void) { return 71; }\n', 'route/lib/libhelper.a');
    const physLib = buildArchive('trav/v1', 'int ext_value(void) { return 17; }\n', 'physical/lib/libhelper.a');
    const savedMtime = statSync(physLib).mtime;

    // Pass raw uncollapsed traversal string (path.join would collapse link/.. lexically!).
    const travDir = `${route}/link/../lib`;
    const exeTrav = join(root, 'out-trav/app');
    run(['-v', '-t', 'src', '-I', 'inc', '--incremental', '-o', 'out-trav',
      '-L', travDir, '-l', 'helper', '--exe', exeTrav, 'ext_app']);
    runExe(exeTrav, 17);

    // Replace physical/lib/libhelper.a in place with preserved mtime (17 -> 29).
    buildArchive('trav/v2', 'int ext_value(void) { return 29; }\n', 'physical/lib/libhelper.a');
    utimesSync(physLib, savedMtime, savedMtime);

    const relinkTrav = run(['-v', '-t', 'src', '-I', 'inc', '--incremental', '-o', 'out-trav',
      '-L', travDir, '-l', 'helper', '--exe', exeTrav, 'ext_app']);
    assert.match(relinkTrav.stderr, /reused ext_app/);
    runExe(exeTrav, 29);

    // Raw CLI --ldflag= path with preserved-mtime swap (29 -> 43).
    const exeRaw = join(root, 'out-raw/app');
    run(['-v', '-t', 'src', '-I', 'inc', '--incremental', '-o', 'out-raw',
      `--ldflag=-L${join(physical, 'lib')}`, '--ldflag=-lhelper', '--exe', exeRaw, 'ext_app']);
    runExe(exeRaw, 29);

    const savedMtime2 = statSync(physLib).mtime;
    buildArchive('trav/v3', 'int ext_value(void) { return 43; }\n', 'physical/lib/libhelper.a');
    utimesSync(physLib, savedMtime2, savedMtime2);

    const relinkRaw = run(['-v', '-t', 'src', '-I', 'inc', '--incremental', '-o', 'out-raw',
      `--ldflag=-L${join(physical, 'lib')}`, '--ldflag=-lhelper', '--exe', exeRaw, 'ext_app']);
    assert.match(relinkRaw.stderr, /reused ext_app/);
    runExe(exeRaw, 43);
  }],

  ['cli.link_cert.test_static_dynamic_flags_and_separated_l_search_order', () => {
    // L1117 + L1128: real -Wl,-Bstatic / -Wl,-Bdynamic selection and separated -L / -l search order,
    // verifying BOTH exact linker argv order AND live executable results.
    write('inc/choice.h', 'int choose_val(void);\n');
    write('src/choice_app.titan', [
      'foreign import "choice.h"',
      'function main(_: {string}): integer return ffi.choose_val() as integer end',
      '',
    ].join('\n'));

    const d1 = join(root, 'search/d1');
    const d2 = join(root, 'search/d2');
    const mix = join(root, 'search/mix');
    buildArchive('choice/d1', 'int choose_val(void) { return 17; }\n', 'search/d1/libpick.a');
    buildArchive('choice/d2', 'int choose_val(void) { return 29; }\n', 'search/d2/libpick.a');
    // Same directory has BOTH static libpick.a (23) and shared libpick.so (47).
    buildArchive('choice/mix-a', 'int choose_val(void) { return 23; }\n', 'search/mix/libpick.a');
    buildShared('choice/mix-so', 'int choose_val(void) { return 47; }\n', 'search/mix/libpick.so');

    const argvLog = join(root, 'search/linker.argv');
    const argvCC = writeExec('bin/argv-cc', `#!/usr/bin/env bash
set -eu
for a in "$@"; do
  case "$a" in -E|-c|--version|-print-resource-dir) exec "${clang}" "$@" ;; esac
done
printf '%s\\n' "$@" > "${argvLog}"
exec "${clang}" "$@"
`);
    const env = { ...baseEnv, TITAN_CLANG: argvCC };

    // 1. Separated -L d1 -L d2 -l pick selects d1 (17); reversed -L d2 -L d1 -l pick selects d2 (29).
    const exe1 = join(root, 'out-choice/first');
    run(['-t', 'src', '-I', 'inc', '-o', 'out-choice', '-L', d1, '-L', d2, '-l', 'pick', '--exe', exe1, 'choice_app'], 0, env);
    const args1 = readFileSync(argvLog, 'utf8').trim().split('\n');
    const iD1 = args1.indexOf(`-L${d1}`);
    const iD2 = args1.indexOf(`-L${d2}`);
    const iPick = args1.indexOf('-lpick');
    assert(iD1 >= 0 && iD2 > iD1 && iPick > iD2, `unexpected search argv order: ${args1.join(' ')}`);
    runExe(exe1, 17);

    const exe2 = join(root, 'out-choice/second');
    run(['-t', 'src', '-I', 'inc', '-o', 'out-choice', '-L', d2, '-L', d1, '-l', 'pick', '--exe', exe2, 'choice_app'], 0, env);
    runExe(exe2, 29);

    // 2. Real -Wl,-Bstatic -l pick -Wl,-Bdynamic picks static libpick.a (23) over libpick.so (47),
    // while dynamic default picks libpick.so (47).
    const exeStat = join(root, 'out-choice/static_pick');
    run(['-t', 'src', '-I', 'inc', '-o', 'out-choice', '-L', mix,
      '--ldflag=-Wl,-Bstatic', '-l', 'pick', '--ldflag=-Wl,-Bdynamic', '--exe', exeStat, 'choice_app'], 0, env);
    const argsStat = readFileSync(argvLog, 'utf8').trim().split('\n');
    const iBs = argsStat.indexOf('-Wl,-Bstatic');
    const iLp = argsStat.indexOf('-lpick');
    const iBd = argsStat.indexOf('-Wl,-Bdynamic');
    assert(iBs >= 0 && iLp > iBs && iBd > iLp, `unexpected static/dynamic argv order: ${argsStat.join(' ')}`);
    runExe(exeStat, 23);

    const exeDyn = join(root, 'out-choice/dyn_pick');
    run(['-t', 'src', '-I', 'inc', '-o', 'out-choice', '-L', mix,
      `--ldflag=-Wl,-rpath,${mix}`, '-l', 'pick', '--exe', exeDyn, 'choice_app'], 0, env);
    runExe(exeDyn, 47);
  }],

  ['cli.link_cert.test_failed_link_preserves_previous_executable_and_retries_with_reused_objects', () => {
    // L921 (real partial output written at linker -o + exit 86 -> rollback & stage removal;
    // Darwin .dSYM companion preservation is platform-gated for macOS lane) + L986 (missing -l retry).
    write('src/retry_app.titan', 'function main(_: {string}): integer return 11 end\n');
    const flagPartial = join(root, 'out-retry-flag');
    const partialOutLog = join(root, 'partial-out.path');
    const retryLinkCount = join(root, 'retry-links.count');
    const countRetryLinks = () => existsSync(retryLinkCount) ? readFileSync(retryLinkCount, 'utf8').trim().split('\n').filter(Boolean).length : 0;
    const partialCC = writeExec('bin/partial-cc', `#!/usr/bin/env bash
set -eu
for a in "$@"; do
  case "$a" in -E|-c|--version|-print-resource-dir) exec "${clang}" "$@" ;; esac
done
echo link >> "${retryLinkCount}"
if [ -f "${flagPartial}" ]; then
  for ((i=1; i<$#; i++)); do
    if [[ \${!i} == -o ]]; then
      ((i++))
      printf '%s' "\${!i}" > "${partialOutLog}"
      printf 'partial failed native image' > "\${!i}"
      exit 86
    fi
  done
fi
exec "${clang}" "$@"
`);
    const env = { ...baseEnv, TITAN_CLANG: partialCC };

    const exe = join(root, 'out-retry/app');
    run(['-v', '-t', 'src', '--incremental', '-o', 'out-retry', '--exe', exe, 'retry_app'], 0, env);
    runExe(exe, 11);
    assert.equal(countRetryLinks(), 1);

    const objPath = join(root, 'out-retry/retry_app.o');
    const prevHash = sha(exe);
    const prevObjHash = sha(objPath);
    const past = new Date(Date.now() - 60_000);
    utimesSync(exe, past, past);
    const prevMtime = statSync(exe).mtimeMs;
    const linksDir = join(root, 'out-retry/.titan-links');
    const certsBefore = readdirSync(linksDir).filter(f => f.endsWith('.cert'));
    assert.equal(certsBefore.length, 1);
    const certPath = join(linksDir, certsBefore[0]);
    const prevCertHash = sha(certPath);

    // 1. L921: edit app to return 22, force linker to write partial bytes into -o <staged> and exit 86.
    write('src/retry_app.titan', 'function main(_: {string}): integer return 22 end\n');
    writeFileSync(flagPartial, '1');
    run(['-v', '-t', 'src', '--incremental', '-o', 'out-retry', '--exe', exe, 'retry_app'], 1, env);
    rmSync(flagPartial);

    const stagedOut = readFileSync(partialOutLog, 'utf8');
    assert(stagedOut.length > 0 && stagedOut !== exe, `expected staged -o path, got ${stagedOut}`);
    assert(!existsSync(stagedOut), `partial staged output must be removed: ${stagedOut}`);
    assert.equal(sha(exe), prevHash, 'partial failed link must preserve prior executable bytes');
    assert.equal(statSync(exe).mtimeMs, prevMtime, 'partial failed link must preserve prior executable mtime');
    assert.equal(sha(certPath), prevCertHash, 'partial failed link must preserve prior cert hash');
    assert.equal(sha(objPath), prevObjHash, 'failed link must not commit partial retry_app.o');
    runExe(exe, 11);
    const leftovers1 = readdirSync(join(root, 'out-retry')).filter(n => n.includes('stage') || n.includes('.tmp'));
    assert.deepEqual(leftovers1, [], `unexpected staging leftovers: ${leftovers1.join(', ')}`);

    // 2. L986: restore source to 11 AND force a cert miss by removing the saved cert before the missing-lib
    // failure so the valid retry MUST actually execute one link on reused retry_app.o (not hit a surviving cert),
    // and then the subsequent identical repeat hits the newly written cert with 0 links!
    write('src/retry_app.titan', 'function main(_: {string}): integer return 11 end\n');
    rmSync(certPath);
    run(['-v', '-t', 'src', '--incremental', '-o', 'out-retry',
      '--ldflag=-lmissing_titan_link_fixture_303', '--exe', exe, 'retry_app'], 1, env);
    assert.equal(sha(exe), prevHash);
    assert.equal(statSync(exe).mtimeMs, prevMtime);

    const beforeRetryLinks = countRetryLinks();
    const retry = run(['-v', '-t', 'src', '--incremental', '-o', 'out-retry', '--exe', exe, 'retry_app'], 0, env);
    assert.match(retry.stderr, /reused retry_app/);
    assert.equal(countRetryLinks(), beforeRetryLinks + 1, 'retry after forced miss must link once');
    assert.equal(sha(objPath), prevObjHash);
    runExe(exe, 11);

    const afterRetryLinks = countRetryLinks();
    const repeat = run(['-v', '-t', 'src', '--incremental', '-o', 'out-retry', '--exe', exe, 'retry_app'], 0, env);
    assert.match(repeat.stderr, /reused retry_app/);
    assert.equal(countRetryLinks(), afterRetryLinks, 'next identical repeat must hit new cert with 0 links');
  }],

  ['cli.link_cert.test_separate_test_targets_reuse_compiled_objects', () => {
    // L477 + L710: separate --test executables sharing one test root reuse compiled test .o cleanly
    // and keep separate final link certificates.
    write('prov/titan/test.titan', [
      'record Context hits: integer end',
      'record Case const name: string const owner: string const run: function(Context) end',
      'function Case.new(owner: string, name: string, fn: function(Context)): Case',
      '  return { name = name, owner = owner, run = fn }',
      'end',
      'function run(_: {string}, cases: {Case}): integer',
      '  const ctx = Context(0)',
      '  for i = 1, #cases do cases[i].run(ctx) end',
      '  return #cases + ctx.hits',
      'end',
      '',
    ].join('\n'));
    run(['-t', 'prov', '-o', 'bin-test', 'titan.test']);

    write('src/checks.titan', [
      'local test = import "test"',
      'function test_alpha(c: test.Context) c.hits = c.hits + 1 end',
      'function test_beta(c: test.Context) c.hits = c.hits + 2 end',
      'function main(_: {string}): integer return 99 end',
      '',
    ].join('\n'));

    const testEnv = { TITAN_PATH_0_7: join(root, 'bin-test') };
    const t1 = run(['-v', '-t', 'src', '--binary-root', 'bin-test', '--incremental', '--test',
      '-o', 'out-test', '--exe', 'out-test/tests-one', 'checks']);
    assert.match(t1.stderr, /compiled checks/);
    runExe(join(root, 'out-test/tests-one'), 5, testEnv); // 2 cases + 3 hits

    const t2 = run(['-v', '-t', 'src', '--binary-root', 'bin-test', '--incremental', '--test',
      '-o', 'out-test', '--exe', 'out-test/tests-two', 'checks']);
    assert.match(t2.stderr, /reused checks/);
    runExe(join(root, 'out-test/tests-two'), 5, testEnv);

    // Ordinary executable sharing the same first root ("checks") stays distinct and reuses checks.o!
    const norm = run(['-v', '-t', 'src', '--binary-root', 'bin-test', '--incremental',
      '-o', 'out-test', '--exe', 'out-test/app-main', 'checks']);
    assert.match(norm.stderr, /reused checks/);
    runExe(join(root, 'out-test/app-main'), 99, testEnv);

    const certs = readdirSync(join(root, 'out-test/.titan-links')).filter(f => f.endsWith('.cert'));
    assert.equal(certs.length, 3, 'three distinct targets must keep three distinct link certs');
  }],

  ['cli.link_cert.test_output_symlink_refusal_and_mode_restore', () => {
    // L272, L325, L333: refuse to overwrite symlinked output leaf and restore execute bits on relink.
    write('src/leaf.titan', 'function main(_: {string}): integer return 42 end\n');
    const exe = join(root, 'out-leaf/app');
    run(['-v', '-t', 'src', '--incremental', '-o', 'out-leaf', '--exe', exe, 'leaf']);
    assert.notEqual(statSync(exe).mode & 0o111, 0, 'linked executable must have execute bits');
    runExe(exe, 42);

    // Replace executable with symlink to preserved copy; publish must refuse non-regular leaf.
    const saved = join(root, 'out-leaf/original-app');
    renameSync(exe, saved);
    symlinkSync(saved, exe);
    const bad = run(['-t', 'src', '--incremental', '-o', 'out-leaf', '--exe', exe, 'leaf'], 1);
    assert.match(bad.stderr, /cannot replace non-regular output/);
    assert(lstatSync(exe).isSymbolicLink(), 'refused publish must leave symlink intact');
    assert(readFileSync(saved).length > 0);

    // Restore regular file, strip execute bits -> cert misses, relinks, and restores execute bits.
    rmSync(exe);
    renameSync(saved, exe);
    chmodSync(exe, 0o644);
    assert.equal(statSync(exe).mode & 0o111, 0);

    const warm = run(['-v', '-t', 'src', '--incremental', '-o', 'out-leaf', '--exe', exe, 'leaf']);
    assert.match(warm.stderr, /reused leaf/);
    assert.notEqual(statSync(exe).mode & 0o111, 0, 'relinked executable must restore execute bits');
    runExe(exe, 42);
  }],
]);

console.log('PASS: link certification CLI regressions (Unicode PATH capture, C/payload/archive mtime edits, -L traversal, -Wl,-Bstatic/-Bdynamic & separated -l order, partial-link rollback, separate --test certs)');
