#!/usr/bin/env node
// Live native CLI regressions for spec/driver_spec.lua Batch 3A & #1976/#1983/#1984/#2001-#2005:
// target validation ordering, --print-root symlink/.. normalization, folder __main vs flat executables,
// output-local staging inspection, single nested library pair (no .lua), ELF static provider rescan argv,
// TITAN_PATH_0_7 empty override + ;;/!/% expansion, real checkout stdlib layout, installed browser
// precedence, live C header ordering/diamond, incremental variant reselection, and browser tool certs.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync,
  readFileSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { runCases } from './compiler_cases.mjs';

const [outArg, driverArg, linuxPack, browserPack, llvmWorker, queryWorker, stdlibRoot, browserSdk] = process.argv.slice(2);
if (!outArg || !driverArg || !linuxPack || !browserPack || !llvmWorker || !queryWorker || !stdlibRoot || !browserSdk) {
  console.error('usage: check_driver_cli.mjs OUT DRIVER LINUX_PACK BROWSER_PACK LLVM_WORKER QUERY_WORKER STDLIB_ROOT BROWSER_SDK');
  process.exit(2);
}

const outRoot = resolve(outArg);
mkdirSync(outRoot, { recursive: true });
const root = mkdtempSync(join(outRoot, 'driver-cli-'));
const driver = resolve(driverArg);
const bindir = execFileSync('llvm-config', ['--bindir'], { encoding: 'utf8' }).trim();
const clang = join(bindir, 'clang');
const ar = join(bindir, 'llvm-ar');
let lld = join(bindir, 'ld.lld');
try { statSync(lld); } catch {
  lld = execFileSync('/bin/sh', ['-c', 'command -v ld.lld'], { encoding: 'utf8' }).trim();
}
const wasmOpt = process.env.WASM_OPT || execFileSync('/bin/sh', ['-c', 'command -v wasm-opt'], { encoding: 'utf8' }).trim();
const resources = execFileSync(clang, ['-print-resource-dir'], { encoding: 'utf8' }).trim();
const wasiClang = process.env.WASI_SDK_PATH ? join(process.env.WASI_SDK_PATH, 'bin', 'clang') : clang;
const wasiResources = execFileSync(wasiClang, ['-print-resource-dir'], { encoding: 'utf8' }).trim();
const hostTitanRoot = process.env.TITAN_ROOT || '';
const browserRun = join(resolve(browserSdk), 'titan-browser-run');

// When running a 0.6-built titanc-driver under a temporary TITAN_ROOT, expose
// the host 0.6 runtime DSO + Lua support library inside the test prefix without
// affecting 0.7 provider resolution.
function wireHostRuntime(prefix) {
  if (!hostTitanRoot) return;
  const stdSo = join(hostTitanRoot, 'lib/titan/0.6/titan.so');
  const luaSo = join(hostTitanRoot, 'lib/lua/5.5/titan.so');
  if (existsSync(stdSo)) {
    mkdirSync(join(prefix, 'lib/titan/0.6'), { recursive: true });
    copyFileSync(stdSo, join(prefix, 'lib/titan/0.6/titan.so'));
  }
  if (existsSync(luaSo)) {
    mkdirSync(join(prefix, 'lib/lua/5.5'), { recursive: true });
    copyFileSync(luaSo, join(prefix, 'lib/lua/5.5/titan.so'));
  }
}

function cleanEnv(extra = {}) {
  const env = {
    ...process.env,
    TITAN_LLVM_WORKER: resolve(llvmWorker),
    TITAN_CLANG_WORKER: resolve(queryWorker),
    TITAN_CLANG: clang,
    TITAN_LLD: lld,
    TITAN_AR: ar,
    WASM_OPT: wasmOpt,
    TITAN_CLANG_RESOURCES: resources,
    TITAN_BROWSER_SDK: resolve(browserSdk),
    ...extra,
  };
  for (const k of ['TITAN_TARGET', 'TITAN_TARGET_PACK', 'TITAN_PATH_0_7', 'TITAN_PATH',
    'TITAN_PATH_0_6', 'TITAN_EXTRA_CFLAGS', 'TITAN_EXTRA_LDFLAGS', 'TITAN_JOBS',
    'LIBRARY_PATH', 'COMPILER_PATH', 'LD_RUN_PATH', 'GCC_EXEC_PREFIX', 'CPATH', 'C_INCLUDE_PATH']) {
    if (!(k in extra)) delete env[k];
  }
  return env;
}

function write(rel, content) {
  const full = join(root, rel);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content);
  return full;
}

function webEnv(extra = {}) {
  return cleanEnv({
    TITAN_CLANG: wasiClang,
    TITAN_CLANG_RESOURCES: wasiResources,
    WASI_SDK_PATH: '',
    ...extra,
  });
}

function runRaw(args, expectedStatus, env, cwd = root, bin = driver) {
  const res = spawnSync(bin, args, { cwd, env, encoding: 'utf8' });
  if (res.error) throw res.error;
  assert.equal(res.status, expectedStatus,
    `expected ${expectedStatus}, got ${res.status} for ${args.join(' ')}\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`);
  return res;
}

function runExe(exe, expectedStatus, extraEnv = {}) {
  const res = spawnSync(exe, [], { cwd: root, env: { ...process.env, ...extraEnv }, encoding: 'utf8' });
  if (res.error) throw res.error;
  assert.equal(res.status, expectedStatus,
    `expected exit ${expectedStatus} from ${exe}, got ${res.status}\nstderr:\n${res.stderr}`);
  return res;
}

function runBrowser(mjs, expectedStatus) {
  const res = spawnSync(browserRun, [mjs], { cwd: root, env: process.env, encoding: 'utf8' });
  if (res.error) throw res.error;
  assert.equal(res.status, expectedStatus,
    `expected browser exit ${expectedStatus} from ${mjs}, got ${res.status}\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`);
  return res;
}

function walkFiles(dir) {
  const out = [];
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(p));
    else out.push(p);
  }
  return out;
}

const logPath = join(outRoot, 'driver-cli.log');

const usageHint = "Usage: titanc [options] <module>...\nTry 'titanc --help' for more information.\n";

await runCases(logPath, [
  ['cli.driver.test_help_version_and_usage_hints', () => {
    // #489: help and version answer on stdout with status 0 before the target,
    // the SDK or any later argument is examined.
    const broken = cleanEnv({ TITAN_TARGET: 'bogus', TITAN_ROOT: join(root, 'no-such-sdk'), TITAN_JOBS: 'zero' });
    const answer = (args, env = cleanEnv()) => {
      const res = runRaw(args, 0, env);
      assert.equal(res.stderr, '', args.join(' '));
      return res.stdout;
    };
    const help = answer(['--help']);
    assert(help.startsWith('Usage: titanc [options] <module>...\n'), help);
    for (const group of ['General', 'Build and link', 'Target and pack', 'C FFI', 'Test and coverage', 'Lint', 'Inspection']) {
      assert(help.includes(`\n\n${group}:\n`), `help lacks the '${group}' group`);
    }
    assert(help.split('\n').every(line => line.length <= 80), 'help must fit an 80-column terminal');

    const header = readFileSync(join(resolve(linuxPack), 'include/runtime/titan.h'), 'utf8');
    const [, abi, release] = [...header.matchAll(/^#define TITAN_ABI_VERSION "(\d+)"\n#define TITAN_VERSION "([^"]+)"$/gm)].at(-1);
    const version = answer(['--version']);
    assert.equal(version, `titanc ${release} (ABI ${abi})\n`);

    for (const args of [['-h'], ['-h', '--version'], ['app', '-o', 'out', '--help'], ['-q', '-v', '--help'],
      ['--no-such-option', '--help'], ['--lint', '--print-root', '--help'], ['--help', '--exe']]) {
      assert.equal(answer(args, broken), help, args.join(' '));
    }
    for (const args of [['-V'], ['-V', '--help'], ['app', '--version'], ['-v', '-V']]) {
      assert.equal(answer(args, broken), version, args.join(' '));
    }

    // The help lists exactly these options. One run per spelling recognizes them all and
    // consumes each documented value: only the first unknown option is ever reported.
    const documented = new Map();
    for (const line of help.split('\n')) {
      const entry = line.match(/^  (?:(-\w), )?(--[a-z-]+)(?: (\S+))?/);
      if (entry) documented.set(entry[2], { short: entry[1], value: entry[3] });
    }
    assert.deepEqual([...documented.keys()].sort(), [
      '--binary-root', '--c-source', '--check-provider', '--compile-only', '--coverage', '--coverage-format',
      '--coverage-module', '--coverage-output', '--coverage-root', '--define', '--emit-llvm', '--exe',
      '--export-framework', '--export-lib', '--extra-object', '--help', '--include-dir', '--incremental', '--jobs',
      '--ldflag', '--library-dir', '--link', '--lint', '--lint-allow', '--lint-deny', '--lint-enable', '--lint-format',
      '--no-opt', '--no-source-records', '--no-uv-bootstrap', '--opt', '--output', '--pack', '--planned-member', '--print-c-objects',
      '--print-root', '--provider-root', '--provider-support', '--quiet', '--source-first', '--static',
      '--support-only', '--target', '--target-pack', '--test', '--test-dir', '--test-exclude', '--tree', '--verbose',
      '--version',
    ]);
    for (const spelling of ['long', 'short']) {
      const args = [];
      for (const [long, { short, value }] of documented) {
        const name = spelling === 'long' ? long : short;
        if (!name || long === '--help' || long === '--version' || long === '--lint') continue;
        args.push(name);
        if (value) args.push(long === '--coverage-format' ? 'lcov' : long === '--coverage-module' ? '*' : '--not-consumed');
      }
      const res = runRaw([...args, '--no-such-option'], 2, cleanEnv());
      assert.equal(res.stderr, `titanc: unknown option: --no-such-option\n${usageHint}`, args.join(' '));
    }
    assert.equal(runRaw(['--output'], 2, cleanEnv()).stderr, `titanc: expected an argument for --output\n${usageHint}`);

    // A value or a module name that merely looks like the option is not the option.
    const literal = runRaw(['--target-pack', resolve(linuxPack), '-o', 'out-literal', '--', '--help', '--version'], 1, cleanEnv());
    assert.equal(literal.stdout, '');
    assert.match(literal.stderr, /invalid logical module name '--help'/);
    const consumed = runRaw(['--exe', '--help'], 1, cleanEnv());
    assert.equal(consumed.stdout, '');

    // Usage errors keep their status and message, then point at the help.
    for (const [args, status, message] of [
      [[], 1, 'at least one module name is required'],
      [['--no-such-option'], 2, 'unknown option: --no-such-option'],
      [['--lint', '--no-such-option'], 1, 'unknown option: --no-such-option'],
      [['-q', '-v', 'app'], 1, '-q/--quiet and -v/--verbose cannot be combined'],
      [['--print-c-objects', 'app'], 2, '--print-c-objects requires --compile-only'],
      [['--coverage', '-T', 'browser', '-o', 'out-usage', 'app'], 1, '--coverage is not supported for --target browser'],
    ]) {
      const res = runRaw(args, status, cleanEnv());
      assert.equal(res.stdout, '');
      assert.equal(res.stderr, `titanc: ${message}\n${usageHint}`);
    }

    // A failed build is not a usage error, and -v still means --verbose.
    write('usage-src/app.titan', 'function main(_: {string}): integer return 5 end\n');
    const absent = runRaw(['--target-pack', resolve(linuxPack), '-t', 'usage-src', '-o', 'out-usage', 'absent'], 1, cleanEnv());
    assert(!absent.stderr.includes('--help'), absent.stderr);
    for (const flag of ['-v', '--verbose']) {
      const built = runRaw(['--target-pack', resolve(linuxPack), '-t', 'usage-src', '-o', 'out-usage', flag, 'app'], 0, cleanEnv());
      assert.equal(built.stdout, '');
      assert.match(built.stderr, /^compiled app$/m);
    }
  }],

  ['cli.driver.test_target_validation_and_empty_roots', () => {
    // #1976 + #2001 + spec/driver_spec.lua L215/L2601/L2615/L2688:
    // Target validation runs before empty-roots refusal, supports -Tdarwin attached form,
    // normalizes -T / --target / --target= origin to '--target <val>', rejects native cross-compilation
    // and '--target browser' without --output before empty-roots, allows '-T windows --lint',
    // and normalizes TITAN_ROOT symlink/.. matching titan_path.c:346-381!
    const emptyRes = runRaw([], 1, cleanEnv({ TITAN_TARGET: '' }));
    assert.match(emptyRes.stderr, /at least one module name is required/);

    const bogusEnv = runRaw([], 1, cleanEnv({ TITAN_TARGET: 'bogus' }));
    assert.match(bogusEnv.stderr, /TITAN_TARGET=bogus: unknown target 'bogus': expected linux, darwin, windows or browser/);

    const bogusCli = runRaw(['-T', 'bogus'], 1, cleanEnv());
    assert.match(bogusCli.stderr, /--target bogus: unknown target 'bogus': expected linux, darwin, windows or browser/);

    const bogusEq = runRaw(['--target=bogus'], 1, cleanEnv());
    assert.match(bogusEq.stderr, /--target bogus: unknown target 'bogus': expected linux, darwin, windows or browser/);

    const bogusLint = runRaw(['--lint'], 1, cleanEnv({ TITAN_TARGET: 'bogus' }));
    assert.match(bogusLint.stderr, /TITAN_TARGET=bogus: unknown target/);

    const nativeEnv = runRaw([], 1, cleanEnv({ TITAN_TARGET: 'native' }));
    assert.match(nativeEnv.stderr, /TITAN_TARGET=native: 'native' selects source files for native hosts; it is not a compilation target/);
    const nativeCli = runRaw(['-T', 'native'], 1, cleanEnv());
    assert.match(nativeCli.stderr, /--target native: 'native' selects source files for native hosts; it is not a compilation target/);

    // Native cross-compilation rejected BEFORE empty-roots for both '-T darwin' and '-Tdarwin'!
    const crossSpace = runRaw(['-T', 'darwin'], 1, cleanEnv());
    assert.match(crossSpace.stderr, /--target darwin: native cross-compilation is not supported \(host is linux\)/);
    const crossTight = runRaw(['-Tdarwin'], 1, cleanEnv());
    assert.match(crossTight.stderr, /--target darwin: native cross-compilation is not supported \(host is linux\)/);
    const crossEnvEmpty = runRaw([], 1, cleanEnv({ TITAN_TARGET: 'darwin' }));
    assert.match(crossEnvEmpty.stderr, /TITAN_TARGET=darwin: native cross-compilation is not supported \(host is linux\)/);

    // '--target browser' without --output fails before empty-roots; '-T windows --lint' is allowed past target check!
    const browserNoOut = runRaw(['--target', 'browser'], 1, cleanEnv());
    assert.match(browserNoOut.stderr, /--target browser requires --output/);
    const winLint = runRaw(['-T', 'windows', '--lint'], 1, cleanEnv());
    assert.match(winLint.stderr, /at least one module name or test directory is required/);

    // Fake installed prefix with Linux target.tpk for explicit --target '' clear check.
    const fakePrefix = join(root, 'fake-prefix');
    mkdirSync(join(fakePrefix, 'lib/titan/0.7'), { recursive: true });
    wireHostRuntime(fakePrefix);
    symlinkSync(resolve(linuxPack, 'target.tpk'), join(fakePrefix, 'lib/titan/0.7/target.tpk'));
    symlinkSync(resolve(linuxPack, 'lib'), join(fakePrefix, 'lib/titan/0.7/lib'));
    symlinkSync(resolve(linuxPack, 'include'), join(fakePrefix, 'lib/titan/0.7/include'));
    write('src-tgt/app.titan', 'function main(_: {string}): integer return 17 end\n');

    const cross = runRaw(['-t', 'src-tgt', '-o', 'out-cross', 'app'], 1,
      cleanEnv({ TITAN_ROOT: fakePrefix, TITAN_TARGET: 'darwin' }));
    assert.match(cross.stderr, /TITAN_TARGET=darwin: native cross-compilation is not supported \(host is linux\)/);

    const clearOut = join(root, 'out-clear');
    const clearExe = join(clearOut, 'app');
    runRaw(['--target-pack', resolve(linuxPack), '--target', '', '-t', 'src-tgt',
      '-o', clearOut, '--exe', clearExe, 'app'], 0, cleanEnv({ TITAN_TARGET: 'bogus' }));
    runExe(clearExe, 17);

    // #1983/#1984/#2001 L2688: --print-root & --print-root -v / -q match titan_path.c:346-381:
    // preserve ordinary symlink alias spelling, realpath ONLY when '..' component is present,
    // and fall back lexically when realpath fails on a missing parent!
    const rootProbe = join(root, 'root-probe');
    mkdirSync(join(rootProbe, 'physical/nested'), { recursive: true });
    wireHostRuntime(rootProbe);
    wireHostRuntime(join(rootProbe, 'physical'));
    wireHostRuntime(join(rootProbe, 'physical/nested'));
    symlinkSync(join(rootProbe, 'physical/nested'), join(rootProbe, 'alias'));

    // Ordinary symlink alias spelling preserved (NOT realpath'd)!
    const prAlias = runRaw(['--print-root', '-v'], 0, cleanEnv({ TITAN_ROOT: 'alias' }), rootProbe);
    assert.equal(prAlias.stdout, `${join(rootProbe, 'alias')}\n`);
    assert.equal(prAlias.stderr, '');
    const prAliasPlain = runRaw(['--print-root'], 0, cleanEnv({ TITAN_ROOT: 'alias' }), rootProbe);
    assert.equal(prAliasPlain.stdout, `${join(rootProbe, 'alias')}\n`);

    // Symlink followed by '..' resolves through filesystem to physical/ (NOT rootProbe/) on BOTH!
    const prParent = runRaw(['--print-root'], 0, cleanEnv({ TITAN_ROOT: 'alias/..' }), rootProbe);
    assert.equal(prParent.stdout, `${join(rootProbe, 'physical')}\n`);
    const prParentV = runRaw(['--print-root', '-v'], 0, cleanEnv({ TITAN_ROOT: 'alias/..' }), rootProbe);
    assert.equal(prParentV.stdout, `${join(rootProbe, 'physical')}\n`);
    const prParentQ = runRaw(['-q', '--print-root', '--target', 'bogus'], 0, cleanEnv({ TITAN_ROOT: 'alias/..' }), rootProbe);
    assert.equal(prParentQ.stdout, `${join(rootProbe, 'physical')}\n`);

    // Missing path with '..' falls back lexically!
    const prMissing = runRaw(['--print-root', '-v'], 0, cleanEnv({ TITAN_ROOT: 'missing/..' }), rootProbe);
    assert.equal(prMissing.stdout, `${rootProbe}\n`);

    // Trailing slashes and unset TITAN_ROOT.
    const prV = runRaw(['--print-root', '-v'], 0, cleanEnv({ TITAN_ROOT: `${fakePrefix}//`, TITAN_TARGET: 'bogus' }));
    assert.equal(prV.stdout, `${fakePrefix}\n`);
    const prUnset = runRaw(['--print-root', '-v'], 0, cleanEnv({ TITAN_ROOT: '' }));
    assert.equal(prUnset.stdout, `${dirname(dirname(realpathSync(driver)))}\n`);

    // Invalid --print-root combinations.
    const prMod = runRaw(['--print-root', 'app'], 1, cleanEnv({ TITAN_ROOT: fakePrefix }));
    assert.equal(prMod.stdout, '');
    assert.match(prMod.stderr, /module name/);
    runRaw(['--print-root', '--lint'], 1, cleanEnv({ TITAN_ROOT: fakePrefix }));
    runRaw(['--print-root', '--print-c-objects'], 1, cleanEnv({ TITAN_ROOT: fakePrefix }));
    runRaw(['--print-root', '--check-provider'], 2, cleanEnv({ TITAN_ROOT: fakePrefix }));
    runRaw(['--print-root', '-q', '-v'], 1, cleanEnv({ TITAN_ROOT: fakePrefix }));
    runRaw(['--print-root', '--unknown-flag'], 2, cleanEnv({ TITAN_ROOT: fakePrefix }));
  }],

  ['cli.driver.test_output_folders_symlinks_and_ownership_conflicts', () => {
    // L1322 (folder pkg/mod__main vs flat pkg/flat on Linux & Browser),
    // L1341 (recursive relative -o & regular-file refusal),
    // L1364 + L3393 (output-local staging inside nearest existing destination ancestor, zero cross-fs renames),
    // L1387 (POSIX symlink+.. mkdir traversal), L4869 (symlinked output parent),
    // L5195 (single nested root pkg.app -> pkg/app.so & pkg/app.a, no pkg.so, no .lua),
    // L2865 (static link argv actually rescans providers after runtime!),
    // L215 (nonregular leaf / hierarchy conflicts).
    write('src-out/pkg/mod/mod.titan', 'function main(_: {string}): integer return 37 end\n');
    write('src-out/pkg/flat.titan', 'function main(_: {string}): integer return 41 end\n');
    write('src-out/pkg/app.titan', 'function answer(): integer return 42 end\n');
    write('src-out/util.titan', 'function main(_: {string}): integer return 23 end\n');

    // 1. L1322: folder module infers out/pkg/mod__main (object out/pkg/mod/mod.o; out/pkg/mod/mod absent!),
    // flat module infers out/pkg/flat (object out/pkg/flat.o), browser folder infers out-web/pkg/mod__main.mjs!
    const folderOut = join(root, 'out-folder-main');
    runRaw(['--target-pack', resolve(linuxPack), '-t', 'src-out', '-o', folderOut, 'pkg.mod'], 0, cleanEnv());
    assert(existsSync(join(folderOut, 'pkg/mod/mod.o')), 'folder object must live at pkg/mod/mod.o');
    assert(existsSync(join(folderOut, 'pkg/mod__main')), 'folder inferred exe must be pkg/mod__main');
    assert(!existsSync(join(folderOut, 'pkg/mod/mod')), 'folder exe must NOT collide at pkg/mod/mod');
    runExe(join(folderOut, 'pkg/mod__main'), 37);

    runRaw(['--target-pack', resolve(linuxPack), '-t', 'src-out', '-o', folderOut, 'pkg.flat'], 0, cleanEnv());
    assert(existsSync(join(folderOut, 'pkg/flat.o')));
    assert(existsSync(join(folderOut, 'pkg/flat')));
    runExe(join(folderOut, 'pkg/flat'), 41);

    const webFolderOut = join(root, 'out-web-folder');
    runRaw(['--target-pack', resolve(browserPack), '-T', 'browser', '-t', 'src-out', '-o', webFolderOut, 'pkg.mod'],
      0, webEnv());
    assert(existsSync(join(webFolderOut, 'pkg/mod__main.mjs')));
    assert(existsSync(join(webFolderOut, 'pkg/mod__main.wasm')));
    assert(existsSync(join(webFolderOut, 'pkg/mod__main.wasm.map')));
    assert(existsSync(join(webFolderOut, 'pkg/mod__main.wasm.trace.gz')));
    assert(!existsSync(join(webFolderOut, 'pkg/mod/mod.mjs')));
    runBrowser(join(webFolderOut, 'pkg/mod__main.mjs'), 37);

    // 2. L5195: single nested library root pkg.app creates pkg/app.{so,a}, NOT pkg.{so,a}, and ZERO .lua!
    const libOut = join(root, 'out-lib');
    runRaw(['--target-pack', resolve(linuxPack), '-t', 'src-out', '-o', libOut, 'pkg.app'], 0, cleanEnv());
    assert(existsSync(join(libOut, 'pkg/app.so')), 'single nested root must emit pkg/app.so');
    assert(existsSync(join(libOut, 'pkg/app.a')), 'single nested root must emit pkg/app.a');
    assert(!existsSync(join(libOut, 'pkg.so')), 'must NOT emit parent pkg.so');
    assert(!existsSync(join(libOut, 'pkg.a')), 'must NOT emit parent pkg.a');
    const libFiles = walkFiles(libOut);
    assert(libFiles.every(f => !f.endsWith('.lua')), `no .lua files allowed in library outputs: ${libFiles}`);

    // 3. L1364 + L3393 (Item 99 deferred destination parents): live tool wrapper proves scratch outputs live
    // inside <nearest_existing_ancestor>/.titan-stage-*/new (never /tmp), and zero .titan-stage-* remain after
    // commit. On a clean build (pkg/ absent) the anchor is staged-out/deep; once pkg/ exists, a non-incremental
    // rebuild stages directly inside staged-out/deep/pkg.
    const stageLog = join(root, 'stage-capture.log');
    const stageClang = join(root, 'stage-clang');
    writeFileSync(stageClang, `#!/bin/sh\nprev=""\nfor a in "$@"; do\n  if [ "$prev" = "-o" ]; then printf '%s\\n' "$a" >> '${stageLog}'; fi\n  prev="$a"\ndone\nexec '${clang}' "$@"\n`);
    chmodSync(stageClang, 0o755);
    const stageAr = join(root, 'stage-ar');
    writeFileSync(stageAr, `#!/bin/sh\nprintf 'AR:%s\\n' "$2" >> '${stageLog}'\nexec '${ar}' "$@"\n`);
    chmodSync(stageAr, 0o755);

    const stagedOut = join(root, 'staged-out/deep');
    runRaw(['--target-pack', resolve(linuxPack), '-t', 'src-out', '-o', 'staged-out/deep', 'pkg.app'],
      0, cleanEnv({ TITAN_CLANG: stageClang, TITAN_AR: stageAr }));
    const expectedAnchor = realpathSync(stagedOut);
    const expectedParent = join(expectedAnchor, 'pkg');
    const stageLines = readFileSync(stageLog, 'utf8').trim().split('\n');
    assert(stageLines.length >= 2, `expected live ar + cc stage paths, got ${stageLines}`);
    for (const line of stageLines) {
      const p = line.startsWith('AR:') ? line.slice(3) : line;
      assert.equal(dirname(dirname(p)), expectedAnchor, `clean scratch output ${p} must sit in existing ancestor ${expectedAnchor}`);
      assert.match(p, /\/\.titan-stage-[^/]+\/new$/, `expected .titan-stage-*/new, got ${p}`);
    }
    assert.equal(readdirSync(expectedAnchor).filter(n => n.startsWith('.titan-stage')).length, 0);
    assert.equal(readdirSync(expectedParent).filter(n => n.startsWith('.titan-stage')).length, 0);

    rmSync(stageLog, { force: true });
    runRaw(['--target-pack', resolve(linuxPack), '-t', 'src-out', '-o', 'staged-out/deep', 'pkg.app'],
      0, cleanEnv({ TITAN_CLANG: stageClang, TITAN_AR: stageAr }));
    const warmLines = readFileSync(stageLog, 'utf8').trim().split('\n');
    assert(warmLines.length >= 2, `expected live warm ar + cc stage paths, got ${warmLines}`);
    for (const line of warmLines) {
      const p = line.startsWith('AR:') ? line.slice(3) : line;
      assert.equal(dirname(dirname(p)), expectedParent, `warm scratch output ${p} must sit in target parent ${expectedParent}`);
      assert.match(p, /\/\.titan-stage-[^/]+\/new$/, `expected .titan-stage-*/new, got ${p}`);
    }
    assert.equal(readdirSync(expectedParent).filter(n => n.startsWith('.titan-stage')).length, 0);
    assert.equal(readdirSync(expectedAnchor).filter(n => n.startsWith('.titan-stage')).length, 0);

    // 4. L1341: recursive nested relative -o works; regular file as -o fails cleanly.
    const nestedRel = 'nested/deep/output';
    runRaw(['--target-pack', resolve(linuxPack), '-t', 'src-out', '-o', nestedRel, 'util'], 0, cleanEnv());
    runExe(join(root, nestedRel, 'util'), 23);
    const blocker = write('not-a-dir', 'plain file\n');
    runRaw(['--target-pack', resolve(linuxPack), '-t', 'src-out', '-o', blocker, 'util'], 1, cleanEnv());

    // 5. L1387 + L4869: POSIX symlink followed by '..' traverses physical parent; symlinked --exe parent works.
    const symBase = join(root, 'sym-out');
    mkdirSync(join(symBase, 'nested/target'), { recursive: true });
    symlinkSync(join(symBase, 'nested/target'), join(symBase, 'alias'));
    const viaParent = `${symBase}/alias/../actual`;
    runRaw(['--target-pack', resolve(linuxPack), '-t', 'src-out', '-o', viaParent, 'util'], 0, cleanEnv());
    assert(existsSync(join(symBase, 'nested/actual/util')), 'output must land under physical nested/actual');
    assert(!existsSync(join(symBase, 'actual')), 'must NOT collapse alias/.. lexically');
    runExe(join(symBase, 'nested/actual/util'), 23);

    const realBin = join(root, 'real-exe-dir');
    mkdirSync(realBin, { recursive: true });
    symlinkSync(realBin, join(root, 'link-exe-dir'));
    runRaw(['--target-pack', resolve(linuxPack), '-t', 'src-out', '-o', 'out-sym-exe',
      '--exe', 'link-exe-dir/util-run', 'util'], 0, cleanEnv());
    runExe(join(realBin, 'util-run'), 23);

    // 6. L215: directory leaf at executable target is rejected cleanly without mutating it.
    const conflictOut = join(root, 'out-conflict');
    mkdirSync(join(conflictOut, 'util'), { recursive: true });
    const dirLeaf = runRaw(['--target-pack', resolve(linuxPack), '-t', 'src-out', '-o', conflictOut, 'util'], 1, cleanEnv());
    assert.match(dirLeaf.stderr, /non-regular|directory/);

    // 7. L2865: real ELF --static executable link argv rescans selected provider archives around runtime!
    write('src-rescan/one.titan', 'function a(): integer return 19 end\n');
    write('src-rescan/two.titan', 'function b(): integer return 23 end\n');
    write('src-rescan/app.titan', 'local o = import "one"\nlocal t = import "two"\nfunction main(_: {string}): integer return o.a() + t.b() end\n');
    const provOne = join(root, 'prov-rescan/one');
    const provTwo = join(root, 'prov-rescan/two');
    runRaw(['--target-pack', resolve(linuxPack), '-t', 'src-rescan', '-o', provOne, 'one'], 0, cleanEnv());
    runRaw(['--target-pack', resolve(linuxPack), '-t', 'src-rescan', '-o', provTwo, 'two'], 0, cleanEnv());
    const binRescan = join(root, 'bin-rescan');
    mkdirSync(binRescan, { recursive: true });
    copyFileSync(join(provOne, 'one.a'), join(binRescan, 'one.a'));
    copyFileSync(join(provTwo, 'two.a'), join(binRescan, 'two.a'));
    const argvFile = join(root, 'rescan-argv.txt');
    const argvClang = join(root, 'argv-clang');
    writeFileSync(argvClang, `#!/bin/sh\nprintf '%s\\n' "$@" > '${argvFile}'\nexec '${clang}' "$@"\n`);
    chmodSync(argvClang, 0o755);
    const rescanExe = join(root, 'out-rescan/app');
    runRaw(['--target-pack', resolve(linuxPack), '-t', 'src-rescan', '--binary-root', binRescan,
      '--static', '-o', 'out-rescan', '--exe', rescanExe, 'app'], 0, cleanEnv({ TITAN_CLANG: argvClang }));
    runExe(rescanExe, 42);
    const argv = readFileSync(argvFile, 'utf8').trim().split('\n');
    const g1Start = argv.indexOf('-Wl,--start-group');
    const g1End = argv.indexOf('-Wl,--end-group', g1Start + 1);
    const g2Start = argv.indexOf('-Wl,--start-group', g1End + 1);
    const g2End = argv.indexOf('-Wl,--end-group', g2Start + 1);
    assert(g1Start >= 0 && g1End > g1Start && g2Start > g1End && g2End > g2Start,
      `expected two --start-group/--end-group rescans in argv:\n${argv.join('\n')}`);
    const g1 = argv.slice(g1Start + 1, g1End);
    const g2 = argv.slice(g2Start + 1, g2End);
    assert(g1.some(a => a.endsWith('/one.a')) && g1.some(a => a.endsWith('/two.a')), `first group must contain providers: ${g1}`);
    assert(g2.some(a => a.endsWith('.a') && !a.endsWith('/one.a') && !a.endsWith('/two.a')), `second group must contain runtime archive: ${g2}`);
    assert(g2.some(a => a.endsWith('/one.a')) && g2.some(a => a.endsWith('/two.a')), `second group must rescan providers after runtime: ${g2}`);
  }],

  ['cli.driver.test_titan_path_expansion_percent_and_bang', () => {
    // L2631 (present empty TITAN_PATH_0_7 overrides TITAN_PATH and default!),
    // L3326 (;; default expansion), L3336 (literal % and ! in default), L3347 (! exe dir).
    const sdkBang = join(root, 'sdk!%root');
    const sdkLib = join(sdkBang, 'lib/titan/0.7');
    const pctFirst = join(root, '100%/first');
    const pctLast = join(root, '50%/last');
    const privBin = join(root, 'priv-prefix/bin');
    const privProviders = join(privBin, 'providers');
    for (const d of [sdkLib, pctFirst, pctLast, privBin, privProviders]) mkdirSync(d, { recursive: true });
    wireHostRuntime(sdkBang);
    wireHostRuntime(join(root, 'priv-prefix'));
    const privDriver = join(privBin, 'titanc-driver');
    copyFileSync(driver, privDriver);

    write('src-prov/mod_pct1.titan', 'function v(): integer return 10 end\n');
    write('src-prov/mod_def.titan', 'function v(): integer return 20 end\n');
    write('src-prov/mod_pct2.titan', 'function v(): integer return 30 end\n');
    write('src-prov/mod_bang.titan', 'function v(): integer return 40 end\n');

    const buildProv = (mod, destDir) => {
      const stage = join(root, 'prov-build', mod);
      runRaw(['--target-pack', resolve(linuxPack), '-t', 'src-prov', '-o', stage, mod], 0, cleanEnv());
      for (const ext of ['.a', '.so']) copyFileSync(join(stage, `${mod}${ext}`), join(destDir, `${mod}${ext}`));
    };
    buildProv('mod_pct1', pctFirst);
    buildProv('mod_def', sdkLib);
    buildProv('mod_pct2', pctLast);
    buildProv('mod_bang', privProviders);

    // L2631 (#2002): present empty TITAN_PATH_0_7="" overrides TITAN_PATH and yields an empty binary list!
    // Pass TITAN_PATH_0_6 only when booting a 0.6-compiled driver (ignored by 0.7's TITAN_PATH_0_7 lookup).
    const host06 = hostTitanRoot ? { TITAN_PATH_0_6: join(hostTitanRoot, 'lib/titan/0.6') } : {};
    write('src-empty-path/use_probe.titan', 'local p = import "mod_pct1"\nfunction f(): integer return p.v() end\n');
    const emptyOverride = runRaw(['--target-pack', resolve(linuxPack), '-t', 'src-empty-path', '--lint', 'use_probe'],
      1, cleanEnv({ ...host06, TITAN_PATH_0_7: '', TITAN_PATH: pctFirst }));
    assert.match(emptyOverride.stderr, /module 'mod_pct1' not found/);
    const invalidOverride = runRaw(['--target-pack', resolve(linuxPack), '-t', 'src-empty-path', '--lint', 'use_probe'],
      1, cleanEnv({ ...host06, TITAN_PATH_0_7: join(root, 'no-such-dir'), TITAN_PATH: pctFirst }));
    assert.match(invalidOverride.stderr, /module 'mod_pct1' not found/);
    runRaw(['--target-pack', resolve(linuxPack), '-t', 'src-empty-path', '--lint', 'use_probe'],
      0, cleanEnv({ ...host06, TITAN_PATH_0_7: pctFirst }));

    // L3326 + L3336 + L3347: consumer imports all 4 binary providers via TITAN_PATH_0_7="!/providers;100%/first;;50%/last"!
    write('src-use/client.titan', [
      'local a = import "mod_pct1"',
      'local b = import "mod_def"',
      'local c = import "mod_pct2"',
      'local d = import "mod_bang"',
      'function main(_: {string}): integer return a.v() + b.v() + c.v() + d.v() end',
      '',
    ].join('\n'));
    const exe = join(root, 'out-path/client');
    runRaw(['--target-pack', resolve(linuxPack), '-t', 'src-use', '--static', '-o', 'out-path', '--exe', exe, 'client'],
      0, cleanEnv({
        TITAN_ROOT: sdkBang,
        TITAN_PATH_0_7: `!/providers;${pctFirst};;${pctLast}`,
      }), root, privDriver);
    runExe(exe, 100);
  }],

  ['cli.driver.test_real_stdlib_layout_and_installed_browser_precedence', () => {
    // L14331 (#2002): distinct signatures between authored-late and installed browser SDK!
    const instSdk = join(root, 'inst-sdk');
    mkdirSync(join(instSdk, 'lib/titan/0.7'), { recursive: true });
    wireHostRuntime(instSdk);
    writeFileSync(join(instSdk, 'lib/titan/0.7/choice.browser.titan'),
      'function sdk_pick(): integer return 11 end\n');
    writeFileSync(join(instSdk, 'lib/titan/0.7/choice.native.titan'),
      'function native_pick(): integer return 99 end\n');
    write('authored-late/choice.titan', 'function late_pick(): integer return 22 end\n');
    write('authored-app/use_late.titan', 'local c = import "choice"\nfunction f(): integer return c.late_pick() end\n');
    write('authored-app/use_sdk.titan', 'local c = import "choice"\nfunction f(): integer return c.sdk_pick() end\n');

    // With authored-late present, browser picks authored-late (late_pick succeeds, sdk_pick fails MissingMember).
    runRaw(['--target-pack', resolve(browserPack), '-T', 'browser', '-t', 'authored-app;authored-late',
      '--lint', 'use_late'], 0, cleanEnv({ TITAN_ROOT: instSdk }));
    const lateNoSdk = runRaw(['--target-pack', resolve(browserPack), '-T', 'browser', '-t', 'authored-app;authored-late',
      '--lint', 'use_sdk'], 1, cleanEnv({ TITAN_ROOT: instSdk }));
    assert.match(lateNoSdk.stderr, /member 'sdk_pick' not found/);

    // Removing authored-late falls back to installed choice.browser.titan (sdk_pick succeeds, late_pick fails!).
    rmSync(join(root, 'authored-late/choice.titan'));
    const sdkNoLate = runRaw(['--target-pack', resolve(browserPack), '-T', 'browser', '-t', 'authored-app;authored-late',
      '--lint', 'use_late'], 1, cleanEnv({ TITAN_ROOT: instSdk }));
    assert.match(sdkNoLate.stderr, /member 'late_pick' not found/);
    runRaw(['--target-pack', resolve(browserPack), '-T', 'browser', '-t', 'authored-app;authored-late',
      '--lint', 'use_sdk'], 0, cleanEnv({ TITAN_ROOT: instSdk }));

    // L14367..L14699 (#2004): check real shipped checkout titan/ stdlib inventory & MissingImport errors!
    const emptyBrSdk = join(root, 'empty-br-sdk');
    mkdirSync(emptyBrSdk, { recursive: true });
    const stdHost06 = hostTitanRoot ? { TITAN_PATH_0_6: join(hostTitanRoot, 'lib/titan/0.6') } : {};
    const stdEnv = (extra = {}) => cleanEnv({ ...stdHost06, TITAN_BROWSER_SDK: emptyBrSdk, TITAN_PATH_0_7: '', ...extra });
    const titanDir = join(resolve(stdlibRoot), 'titan');
    assert(existsSync(join(titanDir, 'net.native.titan')) && !existsSync(join(titanDir, 'net.browser.titan')));
    assert(existsSync(join(titanDir, 'ssl.native.titan')) && !existsSync(join(titanDir, 'ssl.browser.titan')));
    assert(existsSync(join(titanDir, 'uv/uv.native.titan')) && existsSync(join(titanDir, 'uv/tcp.titan')));
    assert(existsSync(join(titanDir, 'browser/browser.browser.titan')) && !existsSync(join(titanDir, 'browser/browser.native.titan')));
    assert(existsSync(join(titanDir, 'os/os.titan')) && existsSync(join(titanDir, 'os/process.browser.titan')) && existsSync(join(titanDir, 'os/process.native.titan')));
    assert(existsSync(join(titanDir, 'thread/thread.browser.titan')) && existsSync(join(titanDir, 'thread/thread.native.titan')));
    assert(existsSync(join(titanDir, 'sqlite3/sqlite3.browser.titan')) && existsSync(join(titanDir, 'sqlite3/sqlite3.native.titan')));

    write('std-check/use_net.titan', 'local n = import "titan.net"\nfunction f(): integer return 0 end\n');
    write('std-check/use_ssl.titan', 'local s = import "titan.ssl"\nfunction f(): integer return 0 end\n');
    write('std-check/use_uv.titan', 'local u = import "titan.uv"\nfunction f(): integer return 0 end\n');
    write('std-check/use_br.titan', 'local b = import "titan.browser"\nfunction f(): integer return 0 end\n');
    write('std-check/use_uv_tcp.titan', 'local t = import "titan.uv.tcp"\nfunction f(): integer return 0 end\n');

    for (const [m, mod, reason] of [['use_net', 'titan.net', 'requires native sockets'],
      ['use_ssl', 'titan.ssl', 'requires OpenSSL and native sockets'], ['use_uv', 'titan.uv', 'requires libuv']]) {
      const r = runRaw(['--target-pack', resolve(browserPack), '-T', 'browser',
        '-t', `std-check;${resolve(stdlibRoot)}`, '--lint', m], 1, stdEnv());
      assert(r.stderr.includes(`module '${mod}' is not available for target 'browser': ${reason}\n`), r.stderr);
    }
    const linBr = runRaw(['--target-pack', resolve(linuxPack),
      '-t', `std-check;${resolve(stdlibRoot)}`, '--lint', 'use_br'], 1, stdEnv());
    assert.match(linBr.stderr, /module 'titan\.browser' not found/);
    // Native-only folder contributor titan.uv.tcp is blocked on BOTH Linux and Browser!
    for (const extra of [[], ['-T', 'browser']]) {
      const pk = extra.length ? resolve(browserPack) : resolve(linuxPack);
      const blk = runRaw(['--target-pack', pk, ...extra, '-t', `std-check;${resolve(stdlibRoot)}`, '--lint', 'use_uv_tcp'], 1, stdEnv());
      assert.match(blk.stderr, /cannot be loaded directly: constituent/);
    }
    // Positive live --lint on real checkout stdlib modules needing only pack + vendor/lpeglabel headers.
    const lpegInc = ['-I', join(resolve(stdlibRoot), 'vendor/lpeglabel')];
    runRaw(['--target-pack', resolve(browserPack), '-T', 'browser', ...lpegInc, '-t', resolve(stdlibRoot), '--lint',
      'titan.browser', 'titan.io', 'titan.os', 'titan.fs', 'titan.async', 'titan.thread', 'titan.timer'],
      0, stdEnv({ TITAN_CLANG: wasiClang, TITAN_CLANG_RESOURCES: wasiResources, WASI_SDK_PATH: '' }));
    runRaw(['--target-pack', resolve(linuxPack), ...lpegInc, '-t', resolve(stdlibRoot), '--lint',
      'titan.math', 'titan.iteration', 'titan.path', 'titan.gc', 'titan.json', 'titan.url'],
      0, stdEnv());

    // L4304 + L4695 (#2004): own header BEFORE source imports AND own header AFTER source imports,
    // with leaf.h refusing duplicate inclusion (#ifdef SEEN_LEAF #error repeated leaf #endif)!
    // Note: ABI 3 preprocesses headers directly via Clang (level 1), retiring old 0.6 C-codegen depth 4.
    const leafH = write('diam-inc/leaf.h', [
      '#ifdef SEEN_LEAF',
      '#error repeated leaf',
      '#endif',
      '#define SEEN_LEAF 17',
      'enum { LEAF_TAG = 17 };',
      '',
    ].join('\n'));
    const oneH = write('diam-inc/one.h', [
      '#if !defined(SEEN_LEAF) || SEEN_LEAF != 17',
      '#error imported source env must precede authored one.h',
      '#endif',
      '#define SEEN_ONE 11',
      '',
    ].join('\n'));
    const twoH = write('diam-inc/two.h', [
      '#if !defined(SEEN_ONE) || SEEN_ONE != 11',
      '#error authored one.h must precede two.h',
      '#endif',
      'static inline int combined_result(void) { return SEEN_LEAF + SEEN_ONE + 20; }',
      '',
    ].join('\n'));
    write('diam-src/shared/leaf.titan', `foreign import "${leafH}"\nfunction leaf_ok(): integer return 1 end\n`);
    write('diam-src/branch/left.titan', 'local l = import "shared.leaf.titan"\nfunction ok(): integer return l.leaf_ok() end\n');
    write('diam-src/branch/right.titan', 'local l = import "shared.leaf.titan"\nfunction ok(): integer return l.leaf_ok() end\n');
    write('diam-src/app/main.titan', [
      `foreign import "${oneH}"`,
      'local left = import "branch.left.titan"',
      'local right = import "branch.right.titan"',
      `foreign import "${twoH}"`,
      'function main(_: {string}): integer return (ffi.combined_result() as integer) + left.ok() - right.ok() end',
      '',
    ].join('\n'));
    const diamExe = join(root, 'out-diam/diam');
    runRaw(['--target-pack', resolve(linuxPack), '-t', 'diam-src', '-o', 'out-diam', '--exe', diamExe, 'app.main'],
      0, cleanEnv());
    runExe(diamExe, 48);

    // L14857 (#2005): genuine cached incremental variant reselection!
    // Build cached.titan incrementally (exit 7), then add cached.linux.titan (exit 42),
    // re-run --incremental, and verify 'cached' is recompiled (not reused!) and exits 42!
    write('var-src/cached.titan', 'function main(_: {string}): integer return 7 end\n');
    const varOut = join(root, 'out-variant');
    runRaw(['--target-pack', resolve(linuxPack), '-t', 'var-src', '--incremental', '-v', '-o', varOut, 'cached'], 0, cleanEnv());
    runExe(join(varOut, 'cached'), 7);
    const warmHit = runRaw(['--target-pack', resolve(linuxPack), '-t', 'var-src', '--incremental', '-v', '-o', varOut, 'cached'], 0, cleanEnv());
    assert.match(warmHit.stderr, /reused cached/);
    write('var-src/cached.linux.titan', 'function main(_: {string}): integer return 42 end\n');
    const reselected = runRaw(['--target-pack', resolve(linuxPack), '-t', 'var-src', '--incremental', '-v', '-o', varOut, 'cached'], 0, cleanEnv());
    assert.match(reselected.stderr, /compiled cached/);
    assert.doesNotMatch(reselected.stderr, /reused cached/);
    runExe(join(varOut, 'cached'), 42);

    // L14939 (#2005): browser tool certification across all 3 output kinds (library, program, --test)!
    const arHits = join(root, 'br-ar-hits.log');
    const arWrap1 = join(root, 'br-ar-1');
    const arWrap2 = join(root, 'br-ar-2');
    writeFileSync(arWrap1, `#!/bin/sh\ncase "$1" in --version|-V) ;; *) echo 1 >> '${arHits}' ;; esac\nexec '${ar}' "$@"\n`);
    writeFileSync(arWrap2, `#!/bin/sh\ncase "$1" in --version|-V) ;; *) echo 2 >> '${arHits}' ;; esac\nexec '${ar}' "$@"\n`);
    chmodSync(arWrap1, 0o755); chmodSync(arWrap2, 0o755);

    const optHits = join(root, 'br-opt-hits.log');
    const optWrap1 = join(root, 'br-opt-1');
    const optWrap2 = join(root, 'br-opt-2');
    writeFileSync(optWrap1, `#!/bin/sh\ncase "$1" in --version|-V) ;; *) echo 1 >> '${optHits}' ;; esac\nexec '${wasmOpt}' "$@"\n`);
    writeFileSync(optWrap2, `#!/bin/sh\ncase "$1" in --version|-V) ;; *) echo 2 >> '${optHits}' ;; esac\nexec '${wasmOpt}' "$@"\n`);
    chmodSync(optWrap1, 0o755); chmodSync(optWrap2, 0o755);

    const hits = (f) => existsSync(f) ? readFileSync(f, 'utf8').trim().split('\n').filter(Boolean).length : 0;

    // (a) browser library: TITAN_AR certifies & invalidates on swap!
    write('br-tools/lib.titan', 'function f(): integer return 1 end\n');
    runRaw(['--target-pack', resolve(browserPack), '-T', 'browser', '-t', 'br-tools', '--incremental', '-o', 'out-br-lib', 'lib'],
      0, webEnv({ TITAN_AR: arWrap1 }));
    assert.equal(hits(arHits), 1);
    runRaw(['--target-pack', resolve(browserPack), '-T', 'browser', '-t', 'br-tools', '--incremental', '-o', 'out-br-lib', 'lib'],
      0, webEnv({ TITAN_AR: arWrap1 }));
    assert.equal(hits(arHits), 1, 'warm browser library must hit cert');
    runRaw(['--target-pack', resolve(browserPack), '-T', 'browser', '-t', 'br-tools', '--incremental', '-o', 'out-br-lib', 'lib'],
      0, webEnv({ TITAN_AR: arWrap2 }));
    assert.equal(hits(arHits), 2, 'swapping TITAN_AR must invalidate browser library cert');

    // (b) browser program: WASM_OPT certifies & invalidates on swap!
    write('br-tools/prog.titan', 'function main(_: {string}): integer return 13 end\n');
    runRaw(['--target-pack', resolve(browserPack), '-T', 'browser', '-t', 'br-tools', '--incremental', '-o', 'out-br-prog', 'prog'],
      0, webEnv({ WASM_OPT: optWrap1 }));
    assert.equal(hits(optHits), 1);
    runRaw(['--target-pack', resolve(browserPack), '-T', 'browser', '-t', 'br-tools', '--incremental', '-o', 'out-br-prog', 'prog'],
      0, webEnv({ WASM_OPT: optWrap1 }));
    assert.equal(hits(optHits), 1, 'warm browser program must hit cert');
    runRaw(['--target-pack', resolve(browserPack), '-T', 'browser', '-t', 'br-tools', '--incremental', '-o', 'out-br-prog', 'prog'],
      0, webEnv({ WASM_OPT: optWrap2 }));
    assert.equal(hits(optHits), 2, 'swapping WASM_OPT must invalidate browser program cert');

    // (c) browser --test: WASM_OPT certifies & invalidates on swap!
    write('br-test-lib/titan/test.titan', [
      'record Context end',
      'record Case const full_name: string const owner_module: string const body: function(Context) end',
      'function Case.new(full_name: string, owner_module: string, body: function(Context)): Case',
      '  return { full_name = full_name, owner_module = owner_module, body = body }',
      'end',
      'function run(_: {string}, cases: {Case}): integer',
      '  const c = Context()',
      '  for i = 1, #cases do cases[i].body(c) end',
      '  return #cases',
      'end',
      '',
    ].join('\n'));
    write('br-test/sample_test.titan', 'local t = import "titan.test"\nfunction test_one(_: t.Context) end\n');
    runRaw(['--target-pack', resolve(browserPack), '-T', 'browser', '-t', 'br-test-lib', '-o', 'out-br-testlib', 'titan.test'],
      0, webEnv());
    runRaw(['--target-pack', resolve(browserPack), '-T', 'browser', '-t', 'br-test', '--binary-root', join(root, 'out-br-testlib'),
      '--incremental', '--test', '-o', 'out-br-test', 'sample_test'], 0, webEnv({ WASM_OPT: optWrap1 }));
    assert.equal(hits(optHits), 3);
    runRaw(['--target-pack', resolve(browserPack), '-T', 'browser', '-t', 'br-test', '--binary-root', join(root, 'out-br-testlib'),
      '--incremental', '--test', '-o', 'out-br-test', 'sample_test'], 0, webEnv({ WASM_OPT: optWrap1 }));
    assert.equal(hits(optHits), 3, 'warm browser --test must hit cert');
    runRaw(['--target-pack', resolve(browserPack), '-T', 'browser', '-t', 'br-test', '--binary-root', join(root, 'out-br-testlib'),
      '--incremental', '--test', '-o', 'out-br-test', 'sample_test'], 0, webEnv({ WASM_OPT: optWrap2 }));
    assert.equal(hits(optHits), 4, 'swapping WASM_OPT must invalidate browser --test cert');
    runBrowser(join(root, 'out-br-test/sample_test.mjs'), 1);
  }],
  ['cli.driver.test_patch066_exe_missing_main_diagnostics_fresh_and_incremental', async () => {
    // Item 62 #5 (spec/coder/patch_066_spec.lua@512): specific --exe mismatch
    // reasons on both fresh and cached incremental object metadata.
    const src = 'exe-diag';
    write(`${src}/bad_sig.titan`, 'function main(): integer return 0 end\n');
    write(`${src}/opt_sig.titan`, 'function main(args: {string}?): integer return 0 end\n');
    write(`${src}/var_main.titan`, 'const main: integer = 1\n');
    write(`${src}/local_main.titan`, 'local function main(args: {string}): integer return #args end\n');
    write(`${src}/method_only.titan`, 'record R x: integer end\nfunction R:main() end\n');
    write(`${src}/local_foreign.titan`, 'local foreign function main(x: int): int return x end\n');
    write(`${src}/constopt.titan`, 'function main(x: (const {string})?): integer return x and #x or 0 end\n');
    write(`${src}/optmap.titan`, 'function main(x: {string: integer?}): integer return x["a"] or 0 end\n');
    write(`${src}/aliasarg.titan`, 'type X = integer\nfunction main(a: X): integer return a end\n');
    write(`${src}/ftype.titan`, 'function main(f: function (integer): integer): integer return f(1) end\n');
    write(`${src}/no_main.titan`, 'function helper(): integer return 1 end\n');
    write(`${src}/good_main.titan`, 'function main(_: {string}): integer return 0 end\n');
    const exe = join(root, 'exe-diag-out/app');

    const badSig = runRaw(['--target-pack', resolve(linuxPack), '-t', src, '-o', 'exe-o1', '--exe', exe, 'bad_sig'], 1, cleanEnv());
    assert.ok(badSig.stderr.includes("defines 'main' with signature '(): integer', expected '({string}): integer'"), badSig.stderr);

    const optSig = runRaw(['--target-pack', resolve(linuxPack), '-t', src, '-o', 'exe-o-opt', '--exe', exe, 'opt_sig'], 1, cleanEnv());
    assert.ok(optSig.stderr.includes("defines 'main' with signature '({string}?): integer', expected '({string}): integer'"), optSig.stderr);

    const locMain = runRaw(['--target-pack', resolve(linuxPack), '-t', src, '-o', 'exe-o-loc', '--exe', exe, 'local_main'], 1, cleanEnv());
    assert.ok(locMain.stderr.includes("defines 'main' as a local function with signature '({string}): integer'"), locMain.stderr);

    const methOnly = runRaw(['--target-pack', resolve(linuxPack), '-t', src, '-o', 'exe-o-meth', '--exe', exe, 'method_only'], 1, cleanEnv());
    assert.ok(methOnly.stderr.includes("module 'method_only' does not define 'main'"), methOnly.stderr);

    const locRaw = runRaw(['--target-pack', resolve(linuxPack), '-t', src, '-o', 'exe-o-lraw', '--exe', exe, 'local_foreign'], 1, cleanEnv());
    assert.ok(locRaw.stderr.includes("module 'local_foreign' defines 'main' as a foreign function, expected a function with signature '({string}): integer'"), locRaw.stderr);

    const constOpt = runRaw(['--target-pack', resolve(linuxPack), '-t', src, '-o', 'exe-o-copt', '--exe', exe, 'constopt'], 1, cleanEnv());
    assert.ok(constOpt.stderr.includes("defines 'main' with signature '((const {string})?): integer', expected '({string}): integer'"), constOpt.stderr);

    const optMap = runRaw(['--target-pack', resolve(linuxPack), '-t', src, '-o', 'exe-o-omap', '--exe', exe, 'optmap'], 1, cleanEnv());
    assert.ok(optMap.stderr.includes("defines 'main' with signature '({string: integer?}): integer', expected '({string}): integer'"), optMap.stderr);

    const aliasArg = runRaw(['--target-pack', resolve(linuxPack), '-t', src, '-o', 'exe-o-alias', '--exe', exe, 'aliasarg'], 1, cleanEnv());
    assert.ok(aliasArg.stderr.includes("defines 'main' with signature '(X): integer', expected '({string}): integer'"), aliasArg.stderr);

    const ftypeArg = runRaw(['--target-pack', resolve(linuxPack), '-t', src, '-o', 'exe-o-ftype', '--exe', exe, 'ftype'], 1, cleanEnv());
    assert.ok(ftypeArg.stderr.includes("defines 'main' with signature '(function (integer): integer): integer', expected '({string}): integer'"), ftypeArg.stderr);

    // Cached incremental objects: bad_sig and var_main still report exact reasons!
    runRaw(['--target-pack', resolve(linuxPack), '-t', src, '-o', 'exe-o2', '-c', '--incremental', 'bad_sig'], 0, cleanEnv());
    const incBad = runRaw(['--target-pack', resolve(linuxPack), '-t', src, '-o', 'exe-o2', '--incremental', '--exe', exe, 'bad_sig'], 1, cleanEnv());
    assert.ok(incBad.stderr.includes("defines 'main' with signature '(): integer', expected '({string}): integer'"), incBad.stderr);

    runRaw(['--target-pack', resolve(linuxPack), '-t', src, '-o', 'exe-o2v', '-c', '--incremental', 'var_main'], 0, cleanEnv());
    const incVar = runRaw(['--target-pack', resolve(linuxPack), '-t', src, '-o', 'exe-o2v', '--incremental', '--exe', exe, 'var_main'], 1, cleanEnv());
    assert.ok(incVar.stderr.includes("defines 'main' as a variable of type 'integer'"), incVar.stderr);

    // Multi-root with exactly one valid main succeeds with --exe!
    runRaw(['--target-pack', resolve(linuxPack), '-t', src, '-o', 'exe-o3', '--exe', exe, 'no_main', 'good_main'], 0, cleanEnv());
    assert.equal(spawnSync(exe, [], { encoding: 'utf8' }).status, 0);
  }],
]);

console.log('PASS: driver Batch 3A R2 CLI regressions (#1976/#1984/#2001-#2005)');
