// Live ABI 3 native Linux + Browser JSPI + Windows-grammar lexical path suite
// for spec/path_spec.lua (Batch 5A, all 325 baseline registrations):
//   1. Unmodified spec/stdlib/titan/path/tests.titan + path_mode (separator == "/")
//      compiled & run on native Linux ABI 3 -> path-posix-native.log (173 tests)
//   2. Same unmodified tests + path_mode compiled & run on Browser Node 26 JSPI
//      -> path-posix-browser.log (173 tests, exact ID parity with Linux)
//   3. Verbatim titan/path.titan staged with TITAN_PATH_WINDOWS=1 + unmodified edges
//      from spec/stdlib/titan/path/tests.titan + unconditional win_mode check
//      (separator == "\\", from_slash, volume, C:foo) -> path-windows-grammar.log (173 tests)
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';

const [
  outRoot, cli, linuxSdkDir, browserSdkDir, llvmWorker, queryWorker, repoRoot,
] = process.argv.slice(2);
assert(repoRoot,
  'usage: check_path_grammar.mjs OUT DRIVER LINUX_SDK_DIR BROWSER_SDK_DIR LLVM_WORKER QUERY_WORKER REPO_ROOT');

mkdirSync(resolve(outRoot), { recursive: true });
const work = mkdtempSync(join(resolve(outRoot), 'path-grammar-'));
const tool = resolve(cli);
const bindir = execFileSync('llvm-config', ['--bindir'], { encoding: 'utf8' }).trim();
const clang = join(bindir, 'clang');
const ar = join(bindir, 'llvm-ar');
const resources = execFileSync(clang, ['-print-resource-dir'], { encoding: 'utf8' }).trim();
const wasiSdk = process.env.WASI_SDK_PATH || '/var/home/mascarenhas/.local/wasi-sdk-34.0';
const wasiClang = join(wasiSdk, 'bin/clang');
const wasiResources = execFileSync(wasiClang, ['-print-resource-dir'], { encoding: 'utf8' }).trim();
const realWasmOpt = execFileSync('which', [process.env.WASM_OPT || 'wasm-opt'], { encoding: 'utf8' }).trim();

function cleanEnv(extra = {}) {
  const env = {
    ...process.env,
    TITAN_CLANG: clang,
    TITAN_CLANG_RESOURCES: resources,
    TITAN_AR: ar,
    TITAN_LLVM_WORKER: resolve(llvmWorker),
    TITAN_CLANG_WORKER: resolve(queryWorker),
    TITAN_BROWSER_SDK: resolve(browserSdkDir),
    WASM_OPT: realWasmOpt,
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

const webEnv = (extra = {}) => cleanEnv({
  TITAN_CLANG: wasiClang,
  TITAN_CLANG_RESOURCES: wasiResources,
  WASI_SDK_PATH: '',
  ...extra,
});

function run(cmd, args, env, cwd = work) {
  const res = spawnSync(cmd, args, { cwd, env, encoding: 'utf8' });
  assert.equal(res.status, 0,
    `command failed (${res.status}): ${cmd} ${args.join(' ')}\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`);
  return res;
}

function write(rel, content) {
  const file = join(work, rel);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
  return file;
}

function parsePassedIds(logText) {
  const ids = [];
  for (const line of logText.split('\n')) {
    const m = line.match(/^\[\s+OK\s+\]\s+(\S+)/);
    if (m) ids.push(m[1]);
  }
  return ids.sort();
}

// 1. Stage unmodified spec/stdlib/titan/path/tests.titan + unconditional POSIX mode discriminator
const pathTestsSrc = readFileSync(join(resolve(repoRoot), 'spec/stdlib/titan/path/tests.titan'), 'utf8');
const pathImplSrc = readFileSync(join(resolve(repoRoot), 'titan/path.titan'), 'utf8');

write('posix-tree/path/tests.titan', pathTestsSrc);
write('posix-tree/path_mode.titan', [
  'local test = import "test"',
  'local path = import "path"',
  'function test_posix_host_separator_is_slash(_: test.Context)',
  '  test.assert(path.separator == "/", "POSIX separator must be /")',
  '  test.assert(path.from_slash("a/b") == "a/b" and path.volume("C:/a") == "")',
  '  test.assert(path.normalize("a/../C:foo") == "C:foo")',
  'end',
  '',
].join('\n'));

// 1a. Native Linux POSIX run (173 tests = 161 edges + 11 suites + path_mode)
const posixNatOut = join(work, 'out-posix-native');
run(tool, [
  '--target-pack', resolve(linuxSdkDir),
  '-t', 'posix-tree',
  '--binary-root', resolve(linuxSdkDir),
  '--static', '--test',
  '-o', posixNatOut, '--exe', join(posixNatOut, 'path-posix-native'),
  'path.tests', 'path_mode',
], cleanEnv());
const posixNatRun = run(join(posixNatOut, 'path-posix-native'), ['-v'], cleanEnv());
const posixNatLog = join(resolve(outRoot), 'path-posix-native.log');
writeFileSync(posixNatLog, posixNatRun.stdout);
const posixNatIds = parsePassedIds(posixNatRun.stdout);
assert.equal(posixNatIds.length, 173, `expected 173 POSIX native tests, got ${posixNatIds.length}`);

// 1b. Browser Node 26 JSPI POSIX run (173 tests, exact ID parity)
const posixBrOut = join(work, 'out-posix-browser');
run(tool, [
  '--target-pack', resolve(browserSdkDir),
  '-T', 'browser',
  '-t', 'posix-tree',
  '--binary-root', resolve(browserSdkDir),
  '--test',
  '-o', posixBrOut, '--exe', join(posixBrOut, 'path-posix-browser.mjs'),
  'path.tests', 'path_mode',
], webEnv());
const posixBrRun = run(join(resolve(browserSdkDir), 'titan-browser-run'),
  [join(posixBrOut, 'path-posix-browser.mjs'), '--', '-v'], cleanEnv());
const posixBrLog = join(resolve(outRoot), 'path-posix-browser.log');
writeFileSync(posixBrLog, posixBrRun.stdout);
const posixBrIds = parsePassedIds(posixBrRun.stdout);
assert.deepEqual(posixBrIds, posixNatIds, 'POSIX native and Browser JSPI path test IDs must match identically');

// 2. Stage verbatim unmodified titan/path.titan as winpath.titan beside TITAN_PATH_WINDOWS=1
//    and run all 161 exact Windows edges + unconditional Windows-mode assertions!
write('win-tree/path_platform.h', [
  '#ifndef TITAN_PATH_PLATFORM_H',
  '#define TITAN_PATH_PLATFORM_H',
  '#define TITAN_PATH_WINDOWS 1',
  '#endif',
  '',
].join('\n'));
write('win-tree/winpath.titan', pathImplSrc);
const winTestsSrc = pathTestsSrc.replace('local path = import "path"', 'local path = import "winpath"');
assert.notEqual(winTestsSrc, pathTestsSrc, 'failed to bind win_path.tests to winpath');
write('win-tree/win_path/tests.titan', winTestsSrc);
write('win-tree/win_mode.titan', [
  'local test = import "test"',
  'local winpath = import "winpath"',
  'function test_windows_grammar_separator_is_backslash(_: test.Context)',
  '  test.assert(winpath.separator == "\\\\", "Windows grammar separator must be backslash")',
  '  test.assert(winpath.from_slash("a/b") == "a\\\\b", "Windows from_slash must convert / to backslash")',
  '  test.assert(winpath.volume("C:/a") == "C:", "Windows volume must detect drive letter")',
  '  test.assert(winpath.normalize("a/../C:foo") == ".\\\\C:foo", "Windows normalize must guard drive-like component")',
  'end',
  '',
].join('\n'));

const winOut = join(work, 'out-windows-grammar');
run(tool, [
  '--target-pack', resolve(linuxSdkDir),
  '-t', 'win-tree',
  '--binary-root', resolve(linuxSdkDir),
  '--static', '--test',
  '-o', winOut, '--exe', join(winOut, 'path-windows-grammar'),
  'win_path.tests', 'win_mode',
], cleanEnv());
const winRun = run(join(winOut, 'path-windows-grammar'), ['-v'], cleanEnv());
const winLog = join(resolve(outRoot), 'path-windows-grammar.log');
writeFileSync(winLog, winRun.stdout);
const winIds = parsePassedIds(winRun.stdout);
assert.equal(winIds.length, 173, `expected 173 Windows-grammar tests, got ${winIds.length}`);

// Verify every edge 1..161 passed in all 3 logs!
for (let i = 1; i <= 161; i++) {
  assert(posixNatIds.some(id => id.endsWith(`.edge_${i}`)), `missing POSIX native edge_${i}`);
  assert(posixBrIds.some(id => id.endsWith(`.edge_${i}`)), `missing POSIX browser edge_${i}`);
  assert(winIds.some(id => id.endsWith(`.edge_${i}`)), `missing Windows grammar edge_${i}`);
}

console.log('PASS: all 161 POSIX edges (native + Browser JSPI) and all 161 Windows grammar edges (TITAN_PATH_WINDOWS=1) passed on unmodified titan/path.titan');
