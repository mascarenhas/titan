#!/usr/bin/env node
// End-to-end live gate for m4-final-link-cert (#1925, #1928, #1929, #1931, #1932):
//  1. Zero-link & zero-LLVM no-op reuse on Linux executables, Linux libraries,
//     --test executables (skipping synthetic runner), Browser JSPI executables,
//     and physical-parent symlink aliases (L163, L173, L675, L710).
//  2. Output integrity invalidation: modified/deleted outputs & companions,
//     stripped execute bit, leaf symlink refusal, malformed/unreadable certs,
//     read-only .titan-links rollback, local tool replacement, and opaque flags.
//  3. Linked-input drift refusal (#1925 B1 / probe.sh): mid-link mutation of
//     warm .native/<sha>.o, staged stripped app.o, and linker symlink retarget
//     abort with ChangedInput preserving prior executable; unchanged touch commits.
//  4. Path-independent embedded browser image_key (#1931, #1932): byte-identical
//     .wasm + .wasm.trace.gz across two distinct source/output roots for BOTH
//     pure Titan and --c-source browser builds.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync, copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync,
  readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { runCases } from './compiler_cases.mjs';

const [outArg, driverArg, linuxPackArg, browserPackArg, llvmWorkerArg, queryWorkerArg, browserSdkArg] =
  process.argv.slice(2);
assert(browserSdkArg,
  'usage: check_final_link_cert.mjs OUT DRIVER LINUX_PACK BROWSER_PACK LLVM_WORKER QUERY_WORKER BROWSER_SDK');

const outRoot = resolve(outArg);
mkdirSync(outRoot, { recursive: true });
const root = mkdtempSync(join(outRoot, 'final-link-'));
const driver = resolve(driverArg);
const linuxPack = resolve(linuxPackArg);
const browserPack = resolve(browserPackArg);
const realLlvm = resolve(llvmWorkerArg);
const queryWorker = resolve(queryWorkerArg);
const browserSdk = resolve(browserSdkArg);

const bindir = execFileSync('llvm-config', ['--bindir'], { encoding: 'utf8' }).trim();
const realClang = join(bindir, 'clang');
const realAr = join(bindir, 'llvm-ar');
const realLld = existsSync(join(bindir, 'ld.lld'))
  ? join(bindir, 'ld.lld')
  : execFileSync('sh', ['-c', 'command -v ld.lld'], { encoding: 'utf8' }).trim();
const realOpt = execFileSync('sh', ['-c', 'command -v wasm-opt'], { encoding: 'utf8' }).trim();
const resources = execFileSync(realClang, ['-print-resource-dir'], { encoding: 'utf8' }).trim();
const wasiClang = process.env.WASI_SDK_PATH ? join(process.env.WASI_SDK_PATH, 'bin', 'clang') : realClang;
const wasiResources = execFileSync(wasiClang, ['-print-resource-dir'], { encoding: 'utf8' }).trim();

function write(rel, content) {
  const full = join(root, rel);
  mkdirSync(join(full, '..'), { recursive: true });
  writeFileSync(full, content);
  return full;
}

function writeExec(rel, content) {
  const full = write(rel, content);
  chmodSync(full, 0o755);
  return full;
}

function countLines(file) {
  if (!existsSync(file)) return 0;
  const text = readFileSync(file, 'utf8').trim();
  return text === '' ? 0 : text.split('\n').length;
}

function certFiles(outDir) {
  const dir = join(outDir, '.titan-links');
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter(f => f.endsWith('.cert')).map(f => join(dir, f));
}

function stageDirs(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter(f => f.startsWith('.titan-stage-'));
}

function runCli(args, status = 0, pack = linuxPack, extraEnv = {}, cwd = root) {
  const env = {
    ...process.env,
    TITAN_CLANG: realClang,
    TITAN_CLANG_RESOURCES: resources,
    TITAN_LLD: realLld,
    TITAN_AR: realAr,
    TITAN_CLANG_WORKER: queryWorker,
    TITAN_LLVM_WORKER: realLlvm,
    TITAN_BROWSER_SDK: browserSdk,
  };
  for (const k of ['LIBRARY_PATH', 'COMPILER_PATH', 'LD_RUN_PATH', 'GCC_EXEC_PREFIX',
    'DYLD_LIBRARY_PATH', 'DYLD_FRAMEWORK_PATH', 'DYLD_FALLBACK_LIBRARY_PATH']) {
    delete env[k];
  }
  Object.assign(env, extraEnv);
  const res = spawnSync(driver, ['--target-pack', pack, ...args], { cwd, env, encoding: 'utf8' });
  if (res.error) throw res.error;
  assert.equal(res.status, status, `${args.join(' ')}: ${res.stderr || res.stdout}`);
  return res;
}

function runExe(exe, expected, extraEnv = {}) {
  const res = spawnSync(exe, [], { cwd: root, env: { ...process.env, ...extraEnv }, encoding: 'utf8' });
  if (res.error) throw res.error;
  assert.equal(res.status, expected, `${exe}: ${res.stderr || res.stdout}`);
}

async function runBrowser(mjsPath) {
  const { default: create } = await import(`${pathToFileURL(mjsPath).href}?t=${Date.now()}-${Math.random()}`);
  const app = create({ requireTrace: true });
  try {
    const res = await app.run([]);
    assert.equal(app.trace.state, 'ready');
    return res;
  } finally {
    await app.dispose();
  }
}

// Shared counting tool wrappers (pass --version / -E / -c transparently, count link/ar/llvm calls).
const ccCount = join(root, 'counts/cc-link.log');
const arCount = join(root, 'counts/ar.log');
const llvmCount = join(root, 'counts/llvm.log');
mkdirSync(join(root, 'counts'), { recursive: true });

const countCC = writeExec('bin/count-cc', `#!/usr/bin/env bash
set -eu
for a in "$@"; do
  case "$a" in -E|-c|--version|-print-resource-dir) exec "${realClang}" "$@" ;; esac
done
echo link >> "${ccCount}"
exec "${realClang}" "$@"
`);
const countWasiCC = writeExec('bin/count-wasi-cc', `#!/usr/bin/env bash
set -eu
for a in "$@"; do
  case "$a" in -E|-c|--version|-print-resource-dir) exec "${wasiClang}" "$@" ;; esac
done
echo link >> "${ccCount}"
exec "${wasiClang}" "$@"
`);
const countAr = writeExec('bin/count-ar', `#!/usr/bin/env bash
set -eu
for a in "$@"; do
  case "$a" in --version) exec "${realAr}" "$@" ;; esac
done
echo ar >> "${arCount}"
exec "${realAr}" "$@"
`);
const countLlvm = writeExec('bin/count-llvm', `#!/usr/bin/env bash
set -eu
echo llvm >> "${llvmCount}"
exec "${realLlvm}" "$@"
`);

const logPath = join(outRoot, 'final-link-cert.log');

await runCases(logPath, [
  ['cli.final_link.test_zero_link_noop_reuse_and_parent_alias', async () => {
    // 1. Linux executable + parent-directory symlink alias + relative cwd spelling (L163, L173, L675).
    write('src-noop/app.titan', 'function main(_: {string}): integer return 42 end\n');
    const srcNoop = join(root, 'src-noop');
    const outDir = join(root, 'out-noop');
    const exe = join(outDir, 'app');
    const env = { TITAN_CLANG: countCC, TITAN_AR: countAr, TITAN_LLVM_WORKER: countLlvm };

    const c0 = countLines(ccCount);
    const l0 = countLines(llvmCount);
    runCli(['-t', srcNoop, '--incremental', '-o', outDir, '--exe', exe, 'app'], 0, linuxPack, env);
    assert.equal(countLines(ccCount), c0 + 1, 'cold exe must link once');
    assert(countLines(llvmCount) > l0, 'cold exe must run LLVM');
    assert.equal(certFiles(outDir).length, 1, 'must write one .titan-links/*.cert');
    runExe(exe, 42);

    const [exeCert] = certFiles(outDir);
    const past = new Date(Date.now() - 60_000);
    utimesSync(exe, past, past);
    utimesSync(exeCert, past, past);
    const savedMtime = statSync(exe).mtimeMs;
    const savedCertMtime = statSync(exeCert).mtimeMs;

    // Warm repeat: ZERO link jobs, ZERO LLVM jobs, executable AND cert mtime untouched (L163)!
    const c1 = countLines(ccCount);
    const l1 = countLines(llvmCount);
    runCli(['-t', srcNoop, '--incremental', '-o', outDir, '--exe', exe, 'app'], 0, linuxPack, env);
    assert.equal(countLines(ccCount), c1, 'warm hit must run ZERO link jobs');
    assert.equal(countLines(llvmCount), l1, 'warm hit must run ZERO LLVM jobs');
    assert.equal(statSync(exe).mtimeMs, savedMtime, 'warm hit must not rewrite executable');
    assert.equal(statSync(exeCert).mtimeMs, savedCertMtime, 'warm hit must not rewrite final link cert');

    // Physical-parent symlink alias AND relative cwd spelling reuse exact same final link cert (L173)!
    const aliasDir = join(root, 'out-noop-alias');
    symlinkSync(outDir, aliasDir);
    runCli(['-t', srcNoop, '--incremental', '-o', aliasDir, '--exe', join(aliasDir, 'app'), 'app'], 0, linuxPack, env);
    assert.equal(countLines(ccCount), c1, 'parent-symlink alias must hit final link cert');
    assert.equal(countLines(llvmCount), l1, 'parent-symlink alias must run ZERO LLVM jobs');
    assert.equal(statSync(exe).mtimeMs, savedMtime);
    assert.equal(statSync(exeCert).mtimeMs, savedCertMtime);

    runCli(['-t', srcNoop, '--incremental', '-o', '.', '--exe', './app', 'app'], 0, linuxPack, env, outDir);
    assert.equal(countLines(ccCount), c1, 'relative working-directory spelling must hit final link cert');
    assert.equal(countLines(llvmCount), l1, 'relative working-directory spelling must run ZERO LLVM jobs');
    assert.equal(statSync(exe).mtimeMs, savedMtime);
    assert.equal(statSync(exeCert).mtimeMs, savedCertMtime);

    // 2. Linux library (.a + .so) zero-link & zero-archiver no-op reuse.
    write('src-noop/libmod.titan', 'function val(): integer return 9 end\n');
    const libOut = join(root, 'out-lib');
    const a0 = countLines(arCount);
    const lc0 = countLines(ccCount);
    runCli(['-t', 'src-noop', '--incremental', '-o', libOut, 'libmod'], 0, linuxPack, env);
    assert.equal(countLines(arCount), a0 + 1);
    assert.equal(countLines(ccCount), lc0 + 1);
    const libA = join(libOut, 'libmod.a');
    const libSo = join(libOut, 'libmod.so');
    utimesSync(libA, past, past);
    utimesSync(libSo, past, past);
    const aMtime = statSync(libA).mtimeMs;
    const soMtime = statSync(libSo).mtimeMs;

    const a1 = countLines(arCount);
    const lc1 = countLines(ccCount);
    const ll1 = countLines(llvmCount);
    runCli(['-t', 'src-noop', '--incremental', '-o', libOut, 'libmod'], 0, linuxPack, env);
    assert.equal(countLines(arCount), a1, 'warm library hit must skip archiver');
    assert.equal(countLines(ccCount), lc1, 'warm library hit must skip shared linker');
    assert.equal(countLines(llvmCount), ll1, 'warm library hit must skip LLVM');
    assert.equal(statSync(libA).mtimeMs, aMtime);
    assert.equal(statSync(libSo).mtimeMs, soMtime);

    // Deleting .so alone invalidates library cert and rebuilds cleanly from reused .o!
    rmSync(libSo);
    runCli(['-t', 'src-noop', '--incremental', '-o', libOut, 'libmod'], 0, linuxPack, env);
    assert(existsSync(libSo), 'missing library output must be restored');
    assert.equal(countLines(arCount), a1 + 1);
    assert.equal(countLines(ccCount), lc1 + 1);

    // L2369 (ar PATH swap): same TITAN_AR=myar selecting another PATH binary invalidates library cert!
    const arDir1 = join(root, 'ar-path-1');
    const arDir2 = join(root, 'ar-path-2');
    mkdirSync(arDir1, { recursive: true });
    mkdirSync(arDir2, { recursive: true });
    writeExec('ar-path-1/myar', `#!/usr/bin/env bash
set -eu
for a in "$@"; do case "$a" in --version) exec "${realAr}" "$@" ;; esac; done
echo ar >> "${arCount}"
exec "${realAr}" "$@"
`);
    writeExec('ar-path-2/myar', `#!/usr/bin/env bash
set -eu
# second distinct archiver wrapper
for a in "$@"; do case "$a" in --version) exec "${realAr}" "$@" ;; esac; done
echo ar >> "${arCount}"
exec "${realAr}" "$@"
`);
    const arEnv1 = { ...env, TITAN_AR: 'myar', PATH: `${arDir1}:${process.env.PATH}` };
    const arEnv2 = { ...env, TITAN_AR: 'myar', PATH: `${arDir2}:${process.env.PATH}` };
    runCli(['-t', 'src-noop', '--incremental', '-o', libOut, 'libmod'], 0, linuxPack, arEnv1);
    const a2 = countLines(arCount);
    runCli(['-t', 'src-noop', '--incremental', '-o', libOut, 'libmod'], 0, linuxPack, arEnv1);
    assert.equal(countLines(arCount), a2, 'unchanged PATH ar must hit library cert');
    runCli(['-t', 'src-noop', '--incremental', '-o', libOut, 'libmod'], 0, linuxPack, arEnv2);
    assert.equal(countLines(arCount), a2 + 1, 'swapped PATH ar must invalidate library cert');

    // 3. --test executable skips synthetic runner LLVM + link on repeat, keeps separate targets (L710).
    write('src-test/titan/test.titan', [
      'record Context hits: integer end',
      'record Case const name: string const owner: string const fn: function(Context) end',
      'function Case.new(o: string, n: string, f: function(Context)): Case return { name = n, owner = o, fn = f } end',
      'function run(_: {string}, cases: {Case}): integer',
      '  const c = Context(0)',
      '  for i = 1, #cases do cases[i].fn(c) end',
      '  return c.hits',
      'end',
      '',
    ].join('\n'));
    write('src-test/suite_test.titan', 'local t = import "test"\nfunction test_one(c: t.Context) c.hits = c.hits + 7 end\n');
    const testOut = join(root, 'out-test');
    const testExe1 = join(testOut, 'runner1');
    const testExe2 = join(testOut, 'runner2');
    runCli(['-t', 'src-test', '--incremental', '--test', '-o', testOut, '--exe', testExe1, 'suite_test'], 0, linuxPack, env);
    runExe(testExe1, 7);
    utimesSync(testExe1, past, past);
    const tMtime = statSync(testExe1).mtimeMs;

    const tc1 = countLines(ccCount);
    const tl1 = countLines(llvmCount);
    runCli(['-t', 'src-test', '--incremental', '--test', '-o', testOut, '--exe', testExe1, 'suite_test'], 0, linuxPack, env);
    assert.equal(countLines(ccCount), tc1, 'warm --test hit must run ZERO link jobs');
    assert.equal(countLines(llvmCount), tl1, 'warm --test hit must skip titan.test.runner & launcher LLVM');
    assert.equal(statSync(testExe1).mtimeMs, tMtime);

    // Separate --exe target reuses suite_test.o and links runner2 without clobbering runner1's cert!
    runCli(['-t', 'src-test', '--incremental', '--test', '-o', testOut, '--exe', testExe2, 'suite_test'], 0, linuxPack, env);
    assert.equal(countLines(ccCount), tc1 + 1);
    assert.equal(certFiles(testOut).length, 2, 'two test targets must hold two distinct certs');
    runExe(testExe2, 7);
    // runner1 STILL hits its own cert!
    const tc2 = countLines(ccCount);
    runCli(['-t', 'src-test', '--incremental', '--test', '-o', testOut, '--exe', testExe1, 'suite_test'], 0, linuxPack, env);
    assert.equal(countLines(ccCount), tc2, 'runner1 cert must remain intact after runner2 build');

    // 4. Browser executable zero-link no-op reuse + companion invalidation.
    const webOut = join(root, 'out-web');
    const webMjs = join(webOut, 'app.mjs');
    const webEnv = {
      TITAN_CLANG: countWasiCC,
      TITAN_CLANG_RESOURCES: wasiResources,
      TITAN_LLVM_WORKER: countLlvm,
      WASI_SDK_PATH: '',
    };
    const wc0 = countLines(ccCount);
    runCli(['-T', 'browser', '-t', 'src-noop', '--incremental', '-o', webOut, '--exe', webMjs, 'app'], 0, browserPack, webEnv);
    assert.equal(countLines(ccCount), wc0 + 1);
    const wRes = await runBrowser(webMjs);
    assert.equal(wRes.kind, 'returned');
    assert.equal(wRes.status, 42);

    const wc1 = countLines(ccCount);
    const wl1 = countLines(llvmCount);
    runCli(['-T', 'browser', '-t', 'src-noop', '--incremental', '-o', webOut, '--exe', webMjs, 'app'], 0, browserPack, webEnv);
    assert.equal(countLines(ccCount), wc1, 'warm browser hit must skip wasm link');
    assert.equal(countLines(llvmCount), wl1, 'warm browser hit must skip LLVM');

    // Removing companion .wasm.trace.gz invalidates browser cert and restores it!
    const traceGz = join(webOut, 'app.wasm.trace.gz');
    rmSync(traceGz);
    runCli(['-T', 'browser', '-t', 'src-noop', '--incremental', '-o', webOut, '--exe', webMjs, 'app'], 0, browserPack, webEnv);
    assert(existsSync(traceGz), 'missing browser trace companion must trigger relink');
    assert.equal(countLines(ccCount), wc1 + 1);

    // L353: multi-output browser cert paths are strictly bytewise sorted AND cert bytes stay identical
    // across explicit LC_ALL=C vs LC_ALL=C.UTF-8!
    const [webCert] = certFiles(webOut);
    rmSync(webCert);
    runCli(['-T', 'browser', '-t', 'src-noop', '--incremental', '-o', webOut, '--exe', webMjs, 'app'],
      0, browserPack, { ...webEnv, LC_ALL: 'C' });
    const certBytesC = readFileSync(webCert);
    assert.equal(certBytesC.subarray(0, 4).toString('latin1'), 'TLC\x01');
    const rowCount = certBytesC.readUInt32LE(36);
    assert(rowCount >= 4, `expected >= 4 browser output rows, got ${rowCount}`);
    const decodedPaths = [];
    let pos = 40;
    for (let i = 0; i < rowCount; i++) {
      const plen = certBytesC.readUInt32LE(pos);
      pos += 4;
      decodedPaths.push(certBytesC.subarray(pos, pos + plen).toString('utf8'));
      pos += plen + 1 + 32;
    }
    for (let i = 1; i < decodedPaths.length; i++) {
      assert(Buffer.compare(Buffer.from(decodedPaths[i - 1]), Buffer.from(decodedPaths[i])) < 0,
        `cert rows not strictly bytewise ascending: ${decodedPaths.join(', ')}`);
    }
    rmSync(webCert);
    runCli(['-T', 'browser', '-t', 'src-noop', '--incremental', '-o', webOut, '--exe', webMjs, 'app'],
      0, browserPack, { ...webEnv, LC_ALL: 'C.UTF-8' });
    assert(readFileSync(webCert).equals(certBytesC), 'cert output-set ordering must be locale-independent');

    // #1960: output basenames matching capability identifiers must still hit warm zero-link cert!
    for (const stem of ['titanBrowserStorage', 'titanBrowserSql']) {
      const mjsNamed = join(webOut, `${stem}.mjs`);
      runCli(['-T', 'browser', '-t', 'src-noop', '--incremental', '-o', webOut, '--exe', mjsNamed, 'app'], 0, browserPack, webEnv);
      utimesSync(mjsNamed, past, past);
      const savedNamed = statSync(mjsNamed).mtimeMs;
      const wcNamed = countLines(ccCount);
      runCli(['-T', 'browser', '-t', 'src-noop', '--incremental', '-o', webOut, '--exe', mjsNamed, 'app'], 0, browserPack, webEnv);
      assert.equal(countLines(ccCount), wcNamed, `warm ${stem}.mjs must run ZERO link jobs`);
      assert.equal(statSync(mjsNamed).mtimeMs, savedNamed, `warm ${stem}.mjs must preserve mtime`);
    }
  }],

  ['cli.final_link.test_invalidation_certs_rollback_and_tools', () => {
    write('src-inv/app.titan', 'function main(_: {string}): integer return 19 end\n');
    const outDir = join(root, 'out-inv');
    const exe = join(outDir, 'app');
    const env = { TITAN_CLANG: countCC, TITAN_LLVM_WORKER: countLlvm };

    runCli(['-t', 'src-inv', '--incremental', '-o', outDir, '--exe', exe, 'app'], 0, linuxPack, env);
    runExe(exe, 19);
    const [certPath] = certFiles(outDir);
    assert(certPath, 'expected cert file');

    // (a) Same-length, preserved-mtime single-byte tampered output -> miss + exact SHA restore (L317/L1441).
    const shaHex = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');
    const origExeSha = shaHex(exe);
    const origExeBytes = readFileSync(exe);
    const origExeMtime = statSync(exe).mtime;
    const fixedTime = new Date(1200000000 * 1000);
    const tamperedBytes = Buffer.from(origExeBytes);
    tamperedBytes[0] = tamperedBytes[0] ^ 0x55;
    writeFileSync(exe, tamperedBytes);
    chmodSync(exe, 0o755);
    utimesSync(exe, origExeMtime, origExeMtime);
    assert.equal(statSync(exe).size, origExeBytes.length, 'tampered exe must preserve exact byte size');
    const c1 = countLines(ccCount);
    runCli(['-t', 'src-inv', '--incremental', '-o', outDir, '--exe', exe, 'app'], 0, linuxPack, env);
    assert.equal(countLines(ccCount), c1 + 1, 'same-size preserved-mtime single-byte tamper must miss cert');
    assert.equal(shaHex(exe), origExeSha, 'relink must restore exact original executable bytes');
    runExe(exe, 19);

    // (b) Stripped execute bit (chmod 0644) -> miss + restore 0755 (L333).
    chmodSync(exe, 0o644);
    const c2 = countLines(ccCount);
    runCli(['-t', 'src-inv', '--incremental', '-o', outDir, '--exe', exe, 'app'], 0, linuxPack, env);
    assert.equal(countLines(ccCount), c2 + 1);
    assert.notEqual(statSync(exe).mode & 0o111, 0);
    runExe(exe, 19);

    // (c) Leaf symlink substitution -> miss & publish refuses non-regular leaf (L272/L325).
    const orig = join(outDir, 'orig-app');
    renameSync(exe, orig);
    symlinkSync(orig, exe);
    const symBad = runCli(['-t', 'src-inv', '--incremental', '-o', outDir, '--exe', exe, 'app'], 1, linuxPack, env);
    assert.match(symBad.stderr, /cannot replace non-regular output/);
    assert(lstatSync(exe).isSymbolicLink());
    rmSync(exe);
    renameSync(orig, exe);
    // Re-establish clean cert.
    runCli(['-t', 'src-inv', '--incremental', '-o', outDir, '--exe', exe, 'app'], 0, linuxPack, env);

    // (d) Malformed/extended schema cert AND invalid output kind/flag byte -> clean miss + rewrite (L506, L541).
    const validCert = readFileSync(certPath);
    writeFileSync(certPath, Buffer.concat([validCert, Buffer.from('extra')]));
    const c3 = countLines(ccCount);
    runCli(['-t', 'src-inv', '--incremental', '-o', outDir, '--exe', exe, 'app'], 0, linuxPack, env);
    assert.equal(countLines(ccCount), c3 + 1);
    assert.equal(readFileSync(certPath).length, validCert.length);

    // L541: valid checksum trailer but unknown output mode/kind flag byte (2) -> miss + rewrite.
    const badKindPayload = Buffer.from(validCert.subarray(0, -32));
    const plenK = badKindPayload.readUInt32LE(40);
    badKindPayload[44 + plenK] = 2;
    writeFileSync(certPath, Buffer.concat([badKindPayload, createHash('sha256').update(badKindPayload).digest()]));
    const c3b = countLines(ccCount);
    runCli(['-t', 'src-inv', '--incremental', '-o', outDir, '--exe', exe, 'app'], 0, linuxPack, env);
    assert.equal(countLines(ccCount), c3b + 1, 'unknown output kind/flag in cert must miss');

    // (e) Unreadable cert (chmod 000) -> explicit error, NOT silent ignore (L551).
    chmodSync(certPath, 0o000);
    try {
      const unreadable = runCli(['-t', 'src-inv', '--incremental', '-o', outDir, '--exe', exe, 'app'], 1, linuxPack, env);
      assert.match(unreadable.stderr, /EACCES|Permission denied|BuildIO/);
    } finally {
      chmodSync(certPath, 0o644);
    }

    // (f) Read-only .titan-links dir during cert publication -> rollback preserves prior exe (#1929)!
    write('src-inv/app.titan', 'function main(_: {string}): integer return 23 end\n');
    const linksDir = join(outDir, '.titan-links');
    chmodSync(linksDir, 0o555);
    try {
      runCli(['-t', 'src-inv', '--incremental', '-o', outDir, '--exe', exe, 'app'], 1, linuxPack, env);
      // Prior executable (19) MUST still be intact!
      runExe(exe, 19);
    } finally {
      chmodSync(linksDir, 0o755);
    }
    // Restoring permissions lets 23 succeed cleanly.
    runCli(['-t', 'src-inv', '--incremental', '-o', outDir, '--exe', exe, 'app'], 0, linuxPack, env);
    runExe(exe, 23);

    // (g) Local linker tool replacement (both different path AND same-path in-place replacement)
    // with identical pack.build_key invalidates cert (L305 toolchain, L1922 native)!
    const mutCC = writeExec('bin/mut-cc', `#!/usr/bin/env bash
set -eu
for a in "$@"; do
  case "$a" in -E|-c|--version|-print-resource-dir) exec "${realClang}" "$@" ;; esac
done
echo link >> "${ccCount}"
exec "${realClang}" "$@"
`);
    const c4a = countLines(ccCount);
    runCli(['-t', 'src-inv', '--incremental', '-o', outDir, '--exe', exe, 'app'], 0, linuxPack, {
      TITAN_CLANG: mutCC,
      TITAN_LLVM_WORKER: countLlvm,
    });
    assert.equal(countLines(ccCount), c4a + 1, 'distinct local linker path must invalidate final link cert');
    const c4b = countLines(ccCount);
    runCli(['-t', 'src-inv', '--incremental', '-o', outDir, '--exe', exe, 'app'], 0, linuxPack, {
      TITAN_CLANG: mutCC,
      TITAN_LLVM_WORKER: countLlvm,
    });
    assert.equal(countLines(ccCount), c4b, 'unchanged local linker must hit final link cert');

    // Same-path replacement of BOTH clang AND the separately recorded TITAN_LLD linker at fixed mtime (L1922 native).
    const lldCount = join(root, 'mut-lld.count');
    const mutLld = writeExec('bin/mut-lld', `#!/usr/bin/env bash
set -eu
case "\${1:-}" in --version) ;; *) echo lld >> "${lldCount}" ;; esac
exec "${realLld}" "$@"
`);
    utimesSync(mutLld, fixedTime, fixedTime);
    const lldEnv = { TITAN_CLANG: mutCC, TITAN_LLD: mutLld, TITAN_LLVM_WORKER: countLlvm };
    runCli(['-t', 'src-inv', '--incremental', '-o', outDir, '--exe', exe, 'app'], 0, linuxPack, lldEnv);
    assert.equal(countLines(lldCount), 1);
    runCli(['-t', 'src-inv', '--incremental', '-o', outDir, '--exe', exe, 'app'], 0, linuxPack, lldEnv);
    assert.equal(countLines(lldCount), 1, 'unchanged TITAN_LLD must hit final link cert');
    writeFileSync(mutLld, `${readFileSync(mutLld, 'utf8')}\n# replaced-lld-in-place\n`);
    chmodSync(mutLld, 0o755);
    utimesSync(mutLld, fixedTime, fixedTime);
    runCli(['-t', 'src-inv', '--incremental', '-o', outDir, '--exe', exe, 'app'], 0, linuxPack, lldEnv);
    assert.equal(countLines(lldCount), 2, 'same-path preserved-mtime TITAN_LLD replacement must invalidate final link cert');

    const ccMtime = statSync(mutCC).mtime;
    writeFileSync(mutCC, `#!/usr/bin/env bash
set -eu
# replaced in-place with same path
for a in "$@"; do
  case "$a" in -E|-c|--version|-print-resource-dir) exec "${realClang}" "$@" ;; esac
done
echo link >> "${ccCount}"
exec "${realClang}" -Wl,--build-id=none "$@"
`);
    chmodSync(mutCC, 0o755);
    utimesSync(mutCC, ccMtime, ccMtime);
    const c4c = countLines(ccCount);
    runCli(['-t', 'src-inv', '--incremental', '-o', outDir, '--exe', exe, 'app'], 0, linuxPack, lldEnv);
    assert.equal(countLines(ccCount), c4c + 1, 'same-path local clang replacement must invalidate final link cert');

    // (h) Opaque native link flag (--ldflag) bypasses final link cert and removes stale cert (#1928, L468).
    const c5 = countLines(ccCount);
    runCli(['-t', 'src-inv', '--incremental', '--ldflag=-Wl,--as-needed', '-o', outDir, '--exe', exe, 'app'],
      0, linuxPack, { TITAN_CLANG: mutCC, TITAN_LLVM_WORKER: countLlvm });
    assert.equal(countLines(ccCount), c5 + 1);
    assert.equal(certFiles(outDir).length, 0, 'opaque native flag must remove stale final link cert');

    // (h2) L560: uncertified opaque C tool (--version fails on --c-source) disables final link cert,
    // removes any prior cert, and recompiles + relinks every repeat while still succeeding (exit 23).
    write('src-inv/opaque_help.c', 'int help_opaque(void) { return 3; }\n');
    const opaqueOut = join(root, 'out-opaque-c');
    const opaqueExe = join(opaqueOut, 'app');
    const opaqueLog = join(root, 'opaque-c.invocations');
    const opaqueCC = writeExec('bin/opaque-cc', `#!/usr/bin/env bash
set -eu
case "\${1:-}" in --version) exit 1 ;; esac
echo "$*" >> "${opaqueLog}"
exec "${realClang}" "$@"
`);
    runCli(['-t', 'src-inv', '--incremental', '--c-source', 'src-inv/opaque_help.c',
      '-o', opaqueOut, '--exe', opaqueExe, 'app'], 0, linuxPack, { TITAN_LLVM_WORKER: countLlvm });
    assert.equal(certFiles(opaqueOut).length, 1, 'ordinary --c-source must write 1 final link cert');
    for (let rep = 0; rep < 2; rep++) {
      runCli(['-t', 'src-inv', '--incremental', '--c-source', 'src-inv/opaque_help.c',
        '-o', opaqueOut, '--exe', opaqueExe, 'app'], 0, linuxPack, {
        TITAN_CLANG: opaqueCC,
        TITAN_LLVM_WORKER: countLlvm,
      });
      runExe(opaqueExe, 23);
      assert.equal(certFiles(opaqueOut).length, 0, 'uncertified opaque C tool must remove stale final link cert');
    }
    const opaqueLines = readFileSync(opaqueLog, 'utf8').trim().split('\n').filter(Boolean);
    const opaqueCompiles = opaqueLines.filter(l => l.includes(' -c ') && l.includes('opaque_help.c')).length;
    const opaqueLinks = opaqueLines.filter(l => l.includes('--ld-path=')).length;
    assert.equal(opaqueCompiles, 2, `expected 2 uncertified C compiles, got ${opaqueCompiles}`);
    assert.equal(opaqueLinks, 2, `expected 2 uncertified links, got ${opaqueLinks}`);

    // (i) Non-incremental build removes stale cert on commit (L487).
    runCli(['-t', 'src-inv', '--incremental', '-o', outDir, '--exe', exe, 'app'], 0, linuxPack, {
      TITAN_CLANG: mutCC,
      TITAN_LLVM_WORKER: countLlvm,
    });
    assert.equal(certFiles(outDir).length, 1);
    runCli(['-t', 'src-inv', '-o', outDir, '--exe', exe, 'app'], 0, linuxPack, {
      TITAN_CLANG: mutCC,
      TITAN_LLVM_WORKER: countLlvm,
    });
    assert.equal(certFiles(outDir).length, 0, 'non-incremental build must remove stale final link cert');
  }],

  ['cli.final_link.test_linked_object_drift_and_touch_revalidation', () => {
    // Exact #1925 B1 / probe.sh reproduction: warm .native/<sha>.o mutation,
    // staged stripped app.o mutation, linker retarget, and unchanged touch (L498/L1536/L1483).
    write('src-drift/val.h', 'int get_val(void);\n');
    const helperC = write('src-drift/helper.c', 'int get_val(void) { return 11; }\n');
    write('src-drift/app.titan', 'foreign import "val.h"\nfunction main(_: {string}): integer return ffi.get_val() as integer end\n');

    const altObj = join(root, 'src-drift/alternate.o');
    execFileSync(realClang, ['-x', 'c', '-c', '-fPIC', '-o', altObj, '-'], {
      input: 'int get_val(void) { return 29; }\n',
    });

    const flagNative = join(root, 'src-drift/flag-native');
    const flagMain = join(root, 'src-drift/flag-main');
    const flagTouch = join(root, 'src-drift/flag-touch');
    const flagRetarget = join(root, 'src-drift/flag-retarget');
    const linkLink = join(root, 'bin/drift-link');
    const driftCC2 = writeExec('bin/drift-cc-2', `#!/usr/bin/env bash
exec "${realClang}" -fno-ident "$@"
`);
    const driftCC1 = writeExec('bin/drift-cc-1', `#!/usr/bin/env bash
set -eu
for a in "$@"; do
  case "$a" in -E|-c|--version|-print-resource-dir) exec "${realClang}" "$@" ;; esac
done
for a in "$@"; do
  case "$a" in
    */.native/*.o)
      if [ -f "${flagNative}" ]; then cp "${altObj}" "$a"; fi
      if [ -f "${flagTouch}" ]; then touch "$a"; fi
      ;;
    */.titan-stage-*/app.o)
      if [ -f "${flagMain}" ]; then printf 'corrupt' >> "$a"; fi
      ;;
  esac
done
if [ -f "${flagRetarget}" ]; then ln -sfn "${driftCC2}" "${linkLink}"; fi
exec "${realClang}" "$@"
`);
    symlinkSync(driftCC1, linkLink);

    const outDir = join(root, 'out-drift');
    const exe = join(outDir, 'app');
    const env = { TITAN_CLANG: linkLink };

    // Initial clean build -> exit 11.
    runCli(['-t', 'src-drift', '-I', 'src-drift', '--incremental', '--c-source', helperC,
      '-o', outDir, '--exe', exe, 'app'], 0, linuxPack, env);
    runExe(exe, 11);

    // Force a link miss by removing the final link cert while keeping warm .native/*.o and app.o!
    for (const c of certFiles(outDir)) rmSync(c);

    // (a) Mid-link replacement of warm .native/<sha>.o with alternate.o (29): MUST fail ChangedInput & keep 11!
    writeFileSync(flagNative, '1');
    const badNative = runCli(['-t', 'src-drift', '-I', 'src-drift', '--incremental', '--c-source', helperC,
      '-o', outDir, '--exe', exe, 'app'], 1, linuxPack, env);
    rmSync(flagNative);
    assert.match(badNative.stderr, /linked input changed during build/);
    assert.equal(stageDirs(outDir).length, 0);
    runExe(exe, 11);

    // Restore clean warm .native/*.o by removing corrupted one and rebuilding cleanly -> 11.
    rmSync(join(outDir, '.native'), { recursive: true, force: true });
    runCli(['-t', 'src-drift', '-I', 'src-drift', '--incremental', '--c-source', helperC,
      '-o', outDir, '--exe', exe, 'app'], 0, linuxPack, env);
    runExe(exe, 11);

    // (b) Mid-link mutation of staged stripped app.o: MUST fail ChangedInput & keep 11!
    for (const c of certFiles(outDir)) rmSync(c);
    writeFileSync(flagMain, '1');
    const badMain = runCli(['-t', 'src-drift', '-I', 'src-drift', '--incremental', '--c-source', helperC,
      '-o', outDir, '--exe', exe, 'app'], 1, linuxPack, env);
    rmSync(flagMain);
    assert.match(badMain.stderr, /linked input changed during build/);
    assert.equal(stageDirs(outDir).length, 0);
    runExe(exe, 11);

    // (c) Mid-link linker symlink retarget: MUST fail ChangedInput & keep 11!
    for (const c of certFiles(outDir)) rmSync(c);
    writeFileSync(flagRetarget, '1');
    const badTool = runCli(['-t', 'src-drift', '-I', 'src-drift', '--incremental', '--c-source', helperC,
      '-o', outDir, '--exe', exe, 'app'], 1, linuxPack, env);
    rmSync(flagRetarget);
    rmSync(linkLink);
    symlinkSync(driftCC1, linkLink);
    assert.match(badTool.stderr, /C compiler tool changed during build/);
    runExe(exe, 11);

    // (d) Mid-link touch (mtime only, unchanged bytes) of warm .native/<sha>.o: MUST commit cleanly (L1483)!
    for (const c of certFiles(outDir)) rmSync(c);
    writeFileSync(flagTouch, '1');
    runCli(['-t', 'src-drift', '-I', 'src-drift', '--incremental', '--c-source', helperC,
      '-o', outDir, '--exe', exe, 'app'], 0, linuxPack, env);
    rmSync(flagTouch);
    runExe(exe, 11);
  }],

  ['cli.final_link.test_browser_image_key_is_path_independent', async () => {
    // #1931 & #1932: identical pure Titan AND --c-source browser images compiled under
    // two completely separate source/output directory trees MUST emit byte-identical
    // .wasm (including embedded titan_browser_trace_identity) and .wasm.trace.gz!
    const webEnv = {
      TITAN_CLANG: wasiClang,
      TITAN_CLANG_RESOURCES: wasiResources,
      WASI_SDK_PATH: '',
    };
    const pureSrc = 'function main(_: {string}): integer return 37 end\n';
    const hdrSrc = 'int c_reloc(void);\n';
    const cSrc = '#include "reloc.h"\nint c_reloc(void) { return 37; }\n';
    const titanCSrc = 'foreign import "reloc.h"\nfunction main(_: {string}): integer return ffi.c_reloc() as integer end\n';

    for (const tag of ['alpha-tree-one', 'beta-tree-two-longer']) {
      write(`${tag}/src/pure.titan`, pureSrc);
      write(`${tag}/src/reloc.h`, hdrSrc);
      write(`${tag}/csrc/reloc.c`, cSrc);
      write(`${tag}/src/with_c.titan`, titanCSrc);

      const pDir = join(root, tag);
      runCli(['-T', 'browser', '-t', 'src', '--incremental', '-o', 'out-pure', '--exe', 'out-pure/pure.mjs', 'pure'],
        0, browserPack, webEnv, pDir);
      runCli(['-T', 'browser', '-t', 'src', '-I', 'src', '--incremental', '--c-source', 'csrc/reloc.c',
        '-o', 'out-c', '--exe', 'out-c/with_c.mjs', 'with_c'],
        0, browserPack, webEnv, pDir);
    }

    const a = join(root, 'alpha-tree-one');
    const b = join(root, 'beta-tree-two-longer');
    for (const rel of ['out-pure/pure.wasm', 'out-pure/pure.wasm.trace.gz', 'out-c/with_c.wasm', 'out-c/with_c.wasm.trace.gz']) {
      assert(readFileSync(join(a, rel)).equals(readFileSync(join(b, rel))),
        `path leakage detected in ${rel}`);
    }
    const r = await runBrowser(join(a, 'out-c/with_c.mjs'));
    assert.equal(r.kind, 'returned');
    assert.equal(r.status, 37);
  }],

  ['cli.final_link.test_r2_soundness_exported_authority_protection_and_archives', () => {
    // Regression suite for all #1952 B1-B4 and #1956 probes (cases.sh, libs.sh, collision.sh, aliased.sh).

    // B1a: --export-lib producer + --static consumer + LIBRARY_PATH swap -> must NOT serve stale 11 (must return 29).
    const b1 = join(root, 'r2-b1');
    mkdirSync(join(b1, 'lib'), { recursive: true });
    write('r2-b1/src/pkg.h', 'int answer_b1(void);\n');
    write('r2-b1/src/pkg.titan', 'foreign import "pkg.h"\nfunction n(): integer return ffi.answer_b1() as integer end\n');
    write('r2-b1/src/app.titan', 'local p = import "pkg"\nfunction main(_: {string}): integer return p.n() end\n');
    const makeCustomLib = (val) => {
      const obj = join(b1, 'lib/get.o');
      const arc = join(b1, 'lib/libficustom.a');
      rmSync(arc, { force: true });
      execFileSync(realClang, ['-x', 'c', '-fPIC', '-c', '-o', obj, '-'], {
        input: `int answer_b1(void) { return ${val}; }\n`,
      });
      execFileSync(realAr, ['rcsD', arc, obj]);
    };
    const b1Env = { LIBRARY_PATH: join(b1, 'lib') };
    makeCustomLib(11);
    runCli(['-t', 'src', '-I', 'src', '--export-lib', 'ficustom', '--incremental', '-o', 'prov', 'pkg'], 0, linuxPack, b1Env, b1);
    rmSync(join(b1, 'src/pkg.titan'));
    runCli(['-t', 'src', '--binary-root', 'prov', '--static', '--incremental', '-o', 'dest', '--exe', 'dest/app', 'app'],
      0, linuxPack, b1Env, b1);
    runExe(join(b1, 'dest/app'), 11);
    assert.equal(certFiles(join(b1, 'dest')).length, 0, 'exported link flags / LIBRARY_PATH must not write link cert');
    makeCustomLib(29);
    runCli(['-t', 'src', '--binary-root', 'prov', '--static', '--incremental', '-o', 'dest', '--exe', 'dest/app', 'app'],
      0, linuxPack, b1Env, b1);
    runExe(join(b1, 'dest/app'), 29);

    // B1a-2: --export-lib WITHOUT LIBRARY_PATH also disables final-link caching.
    write('r2-b1/src/math_prov.titan', 'function m(): integer return 3 end\n');
    runCli(['-t', 'src', '--export-lib', 'm', '--incremental', '-o', 'prov-m', 'math_prov'], 0, linuxPack, {}, b1);
    assert.equal(certFiles(join(b1, 'prov-m')).length, 0, '--export-lib alone must not write link cert');

    // B1a-3: Ambient LIBRARY_PATH alone on a plain program bypasses and clears stale final-link cert.
    const lpOut = join(root, 'r2-b1-lp');
    write('r2-b1-lp-src/plain.titan', 'function main(_: {string}): integer return 5 end\n');
    runCli(['-t', 'r2-b1-lp-src', '--incremental', '-o', lpOut, '--exe', join(lpOut, 'plain'), 'plain'], 0, linuxPack);
    assert.equal(certFiles(lpOut).length, 1);
    runCli(['-t', 'r2-b1-lp-src', '--incremental', '-o', lpOut, '--exe', join(lpOut, 'plain'), 'plain'],
      0, linuxPack, { LIBRARY_PATH: join(b1, 'lib') });
    assert.equal(certFiles(lpOut).length, 0, 'ambient LIBRARY_PATH must clear stale final link cert');

    // B1b: Mutated pack/lib/titan-runtime.a fails PackChanged on warm hit too (not just clean build).
    const packCopy = join(root, 'r2-pack-copy');
    cpSync(linuxPack, packCopy, { recursive: true, dereference: true });
    write('r2-pack-src/app.titan', 'function main(_: {string}): integer return 37 end\n');
    const packOut = join(root, 'r2-pack-out');
    runCli(['-t', 'r2-pack-src', '--incremental', '-o', packOut, '--exe', join(packOut, 'app'), 'app'], 0, packCopy);
    runExe(join(packOut, 'app'), 37);
    const rtArchive = join(packCopy, 'lib/titan-runtime.a');
    chmodSync(join(packCopy, 'lib'), 0o755);
    chmodSync(rtArchive, 0o644);
    writeFileSync(rtArchive, Buffer.concat([readFileSync(rtArchive), Buffer.from('mutated')]));
    const packWarmBad = runCli(['-t', 'r2-pack-src', '--incremental', '-o', packOut, '--exe', join(packOut, 'app'), 'app'],
      1, packCopy);
    assert.match(packWarmBad.stderr, /pack asset digest does not match/);

    // B2a: Forged cert pointing at out/copy instead of requested out/prog MUST miss and recreate out/prog.
    const b2p = join(root, 'r2-b2-prog');
    write('r2-b2-prog/src/app.titan', 'function main(_: {string}): integer return 37 end\n');
    runCli(['-t', 'src', '--incremental', '-o', 'out', '--exe', 'out/prog', 'app'], 0, linuxPack, {}, b2p);
    {
      const [cf] = certFiles(join(b2p, 'out'));
      const raw = readFileSync(cf);
      const plen = raw.readUInt32LE(40);
      const orig = raw.subarray(44, 44 + plen).toString('utf8');
      const moved = `${orig.slice(0, -4)}copy`;
      renameSync(orig, moved);
      const payload = Buffer.from(raw.subarray(0, -32));
      payload.write(moved, 44);
      writeFileSync(cf, Buffer.concat([payload, createHash('sha256').update(payload).digest()]));
    }
    runCli(['-t', 'src', '--incremental', '-o', 'out', '--exe', 'out/prog', 'app'], 0, linuxPack, {}, b2p);
    assert(existsSync(join(b2p, 'out/prog')), 'forged cert path must miss and recreate out/prog');
    runExe(join(b2p, 'out/prog'), 37);

    // B2b: Forged library cert trimmed to 1 row (omitting .so) MUST miss and recreate out/pkg.so.
    const b2l = join(root, 'r2-b2-lib');
    write('r2-b2-lib/src/pkg.titan', 'function n(): integer return 22 end\n');
    runCli(['-t', 'src', '--incremental', '-o', 'out', 'pkg'], 0, linuxPack, {}, b2l);
    {
      const [cf] = certFiles(join(b2l, 'out'));
      const raw = readFileSync(cf);
      const plen = raw.readUInt32LE(40);
      const payload = Buffer.from(raw.subarray(0, 44 + plen + 33));
      payload.writeUInt32LE(1, 36);
      writeFileSync(cf, Buffer.concat([payload, createHash('sha256').update(payload).digest()]));
      rmSync(join(b2l, 'out/pkg.so'));
    }
    runCli(['-t', 'src', '--incremental', '-o', 'out', 'pkg'], 0, linuxPack, {}, b2l);
    assert(existsSync(join(b2l, 'out/pkg.so')), 'trimmed library cert must miss and recreate out/pkg.so');

    // B3a: Protected #include pointing at .titan-links/<hash>.cert must NEVER be overwritten OR deleted.
    const b3 = join(root, 'r2-b3-col');
    write('r2-b3-col/src/app.titan', 'function main(_: {string}): integer return 37 end\n');
    runCli(['-t', 'src', '--incremental', '-o', 'out', '--exe', 'out/app', 'app'], 0, linuxPack, {}, b3);
    const [colCert] = certFiles(join(b3, 'out'));
    const hdrText = 'int from_fixture(void) { return 31; }\n';
    writeFileSync(colCert, hdrText);
    const useC = write('r2-b3-col/use.c', `#include "${colCert}"\n`);
    const incCol = runCli(['-t', 'src', '--incremental', '-o', 'out', '--exe', 'out/app', '--c-source', useC, 'app'],
      1, linuxPack, {}, b3);
    assert.match(incCol.stderr, /link certificate path overlaps a protected input/);
    assert.equal(readFileSync(colCert, 'utf8'), hdrText, 'incremental build must not clobber protected cert header');
    const nonIncCol = runCli(['-t', 'src', '-o', 'out', '--exe', 'out/app', '--c-source', useC, 'app'],
      1, linuxPack, {}, b3);
    assert.match(nonIncCol.stderr, /link certificate path overlaps a protected input/);
    assert.equal(readFileSync(colCert, 'utf8'), hdrText, 'non-incremental build must not delete protected cert header');

    // B3b (#1956 aliased.sh): --exe pointing at pack/lib/titan-runtime.a must fail OutputCollision without clobbering it.
    const packCopy2 = join(root, 'r2-pack-alias');
    cpSync(linuxPack, packCopy2, { recursive: true, dereference: true });
    const rtTarget = join(packCopy2, 'lib/titan-runtime.a');
    chmodSync(join(packCopy2, 'lib'), 0o755);
    chmodSync(rtTarget, 0o644);
    const rtBefore = readFileSync(rtTarget);
    const aliasBad = runCli(['-t', 'r2-pack-src', '--incremental', '-o', join(root, 'r2-alias-out'),
      '--exe', rtTarget, 'app'], 1, packCopy2);
    assert.match(aliasBad.stderr, /output path overlaps a protected input/);
    assert(readFileSync(rtTarget).equals(rtBefore), 'aliased --exe must not overwrite pack/lib/titan-runtime.a');

    // B4: Moving C source directory into shared --output library MUST rebuild archive with new <sha>.o member name.
    const b4 = join(root, 'r2-b4-arc');
    write('r2-b4-arc/a/mod.titan', 'function val(): integer return 42 end\n');
    write('r2-b4-arc/a/same.c', 'int cfoo(void) { return 1; }\n');
    write('r2-b4-arc/b/mod.titan', 'function val(): integer return 42 end\n');
    write('r2-b4-arc/b/same.c', 'int cfoo(void) { return 1; }\n');
    runCli(['-t', '.', '--incremental', '-o', '../out', '--c-source', 'same.c', 'mod'], 0, linuxPack, {}, join(b4, 'a'));
    runCli(['-t', '.', '--incremental', '-o', '../out', '--c-source', 'same.c', 'mod'], 0, linuxPack, {}, join(b4, 'b'));
    runCli(['-t', '.', '--incremental', '-o', '../clean', '--c-source', 'same.c', 'mod'], 0, linuxPack, {}, join(b4, 'b'));
    assert(readFileSync(join(b4, 'out/mod.a')).equals(readFileSync(join(b4, 'clean/mod.a'))),
      'moved C source library archive must match clean build byte-for-byte');
  }],
]);

console.log('PASS: final link certification (zero-link reuse, invalidation/rollback, #1925 B1 drift, #1931/#1932 path-free browser image_key, #1952/#1956 B1-B4)');
