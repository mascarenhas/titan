// End-to-end Slice 3a native-input gate:
//  1. Linux default host system includes + clang -print-resource-dir probe
//     when TITAN_SYSTEM_INCLUDES / TITAN_CLANG_RESOURCES are unset (plus
//     empty-PATH --lint graceful fallback).
//  2. Standalone -c --c-source + <out>/.native/ certification + --print-c-objects
//     (dedup, warm incremental hit, header-edit and -D invalidation).
//  3. Combined --c-source + -X (.o and .a) + --ldflag (ordered with -L/-l)
//     across executables (ld.lld + ld.bfd), --test executables, and libraries,
//     proving --c-source precedes -X payloads at link time.
//  4. Negative controls: -X rejects Titan .o/.a metadata, library rejects -X .a,
//     -c / --print-c-objects / browser target / browser compiler host refusals.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { openCompiler } from './compiler_seed.mjs';

const [outRoot, executable, linuxPack, browserPack, llvmWorker, queryWorker, bundle, manifest, lock] =
  process.argv.slice(2);
assert(lock, 'usage: check_native_inputs.mjs OUT DRIVER LINUX_PACK BROWSER_PACK LLVM_WORKER QUERY_WORKER BUNDLE MANIFEST LOCK');

const cli = resolve(executable);
const bindir = execFileSync('llvm-config', ['--bindir'], { encoding: 'utf8' }).trim();
const clang = join(bindir, 'clang');
const ar = join(bindir, 'llvm-ar');
const resources = execFileSync(clang, ['-print-resource-dir'], { encoding: 'utf8' }).trim();
const lld = existsSync(join(bindir, 'ld.lld'))
  ? join(bindir, 'ld.lld')
  : execFileSync('sh', ['-c', 'command -v ld.lld'], { encoding: 'utf8' }).trim();

mkdirSync(resolve(outRoot), { recursive: true });
const root = mkdtempSync(join(resolve(outRoot), 'native-inputs-'));
const write = (rel, body) => writeFileSync(join(root, rel), body);
for (const dir of ['src', 'csrc', 'cinc', 'ext', 'dyn', 'tests']) mkdirSync(join(root, dir), { recursive: true });

// Base env with explicit tools (for controlled tests 2–4).
const baseEnv = {
  ...process.env,
  TITAN_LLVM_WORKER: resolve(llvmWorker),
  TITAN_CLANG_WORKER: resolve(queryWorker),
  TITAN_CLANG: clang,
  TITAN_CLANG_RESOURCES: resources,
  TITAN_AR: ar,
  TITAN_LLD: lld,
  TITAN_SYSTEM_INCLUDES: '/usr/include',
  TITAN_PATH_0_6: join(process.env.TITAN_ROOT, 'lib/titan/0.6'),
};

function run(args, status = 0, pack = linuxPack, env = baseEnv) {
  const res = spawnSync(cli, ['--target-pack', resolve(pack), ...args], { cwd: root, env, encoding: 'utf8' });
  if (res.error) throw res.error;
  assert.equal(res.status, status, `${args.join(' ')}: ${res.stderr || res.stdout || res.signal}`);
  return res;
}

// ---------------------------------------------------------------------------
// 1. Default Linux system includes + clang -print-resource-dir fallback
// ---------------------------------------------------------------------------
write('src/stdhdr.titan', [
  'foreign import "stdint.h"',
  'foreign import "stdio.h"',
  'function main(_: {string}): integer',
  '  const w = foreign int64_t.sizeof as integer',
  '  return w',
  'end',
  '',
].join('\n'));
write('src/pure.titan', 'function ok(): integer return 1 end\n');

const zeroHintEnv = {
  PATH: `${join(execFileSync('llvm-config', ['--bindir'], { encoding: 'utf8' }).trim())}:${process.env.PATH || '/usr/bin:/bin'}`,
  TITAN_ROOT: process.env.TITAN_ROOT,
  TITAN_PATH_0_6: join(process.env.TITAN_ROOT, 'lib/titan/0.6'),
  TITAN_LLVM_WORKER: resolve(llvmWorker),
  TITAN_CLANG_WORKER: resolve(queryWorker),
  TITAN_AR: ar,
  TITAN_LLD: lld,
};
// Ensure TITAN_SYSTEM_INCLUDES and TITAN_CLANG_RESOURCES are truly absent.
assert.equal(zeroHintEnv.TITAN_SYSTEM_INCLUDES, undefined);
assert.equal(zeroHintEnv.TITAN_CLANG_RESOURCES, undefined);

run(['-t', 'src', '-o', 'out-default', '--exe', 'out-default/stdhdr', 'stdhdr'], 0, linuxPack, zeroHintEnv);
const hdrRun = spawnSync(join(root, 'out-default/stdhdr'), [], { encoding: 'utf8' });
assert.equal(hdrRun.status, 8, `expected sizeof(int64_t)==8, got ${hdrRun.status}: ${hdrRun.stderr}`);

// Empty PATH + unset TITAN_CLANG_RESOURCES still lets --lint succeed silently.
const emptyPathEnv = {
  PATH: join(root, 'no-such-bin'),
  TITAN_ROOT: root,
  TITAN_PATH_0_6: join(process.env.TITAN_ROOT, 'lib/titan/0.6'),
  TITAN_LLVM_WORKER: join(root, 'no-such-bin'),
  TITAN_CLANG_WORKER: join(root, 'no-such-bin'),
};
const lintEmpty = run(['-t', 'src', '--lint', 'pure'], 0, linuxPack, emptyPathEnv);
assert.equal(lintEmpty.stdout + lintEmpty.stderr, '');

// ---------------------------------------------------------------------------
// 2. Standalone -c --c-source + .native/ certification + --print-c-objects
// ---------------------------------------------------------------------------
write('cinc/defs.h', '#define HELPER_BASE 30\n');
write('csrc/helper.c', [
  '#include "defs.h"',
  'int helper_val(void) { return HELPER_BASE + BONUS; }',
  '',
].join('\n'));

const c1 = run(['-q', '-c', '--incremental', '-o', 'out-c', '-I', 'cinc', '-D', 'BONUS=2',
  '--c-source', 'csrc/helper.c', '--c-source', 'csrc/helper.c', '--print-c-objects']);
assert.equal(c1.stderr, '');
const lines1 = c1.stdout.trim().split('\n');
assert.equal(lines1.length, 2, `expected 2 printed paths, got: ${c1.stdout}`);
assert.equal(lines1[0], lines1[1], 'duplicate --c-source should map to one certified object');
assert(lines1[0].startsWith(join(root, 'out-c', '.native') + '/') && lines1[0].endsWith('.o'), lines1[0]);
const objPath = lines1[0];
const certPath = objPath.slice(0, -2) + '.cert';
const depPath = objPath.slice(0, -2) + '.d';
assert(existsSync(objPath) && existsSync(certPath) && existsSync(depPath), 'expected .o, .cert, and .d under .native/');

const bytesBefore = readFileSync(objPath);
const mtimeBefore = statSync(objPath).mtimeMs;
// Warm incremental hit must preserve exact object without recompiling.
const c2 = run(['-c', '--incremental', '-o', 'out-c', '-I', 'cinc', '-D', 'BONUS=2',
  '--c-source', 'csrc/helper.c', '--print-c-objects']);
assert.equal(c2.stdout.trim(), objPath);
assert.equal(statSync(objPath).mtimeMs, mtimeBefore, 'expected .native/ cache hit on warm rerun');

// Header edit must invalidate .native/ certificate and recompile.
write('cinc/defs.h', '#define HELPER_BASE 35\n');
const c3 = run(['-c', '--incremental', '-o', 'out-c', '-I', 'cinc', '-D', 'BONUS=2',
  '--c-source', 'csrc/helper.c', '--print-c-objects']);
assert.equal(c3.stdout.trim(), objPath);
const bytesAfterHdr = readFileSync(objPath);
assert(!bytesAfterHdr.equals(bytesBefore), 'header edit must trigger --c-source recompile');

// -D change must also invalidate .native/ certificate.
const c4 = run(['-c', '--incremental', '-o', 'out-c', '-I', 'cinc', '-D', 'BONUS=7',
  '--c-source', 'csrc/helper.c', '--print-c-objects']);
assert.equal(c4.stdout.trim(), objPath);
assert(!readFileSync(objPath).equals(bytesAfterHdr), '-D change must trigger --c-source recompile');

// ---------------------------------------------------------------------------
// 3. Combined --c-source + -X (.o and .a) + --ldflag (ordered with -L/-l)
// ---------------------------------------------------------------------------
write('csrc/bridge.c', [
  'extern int from_extra_obj(void);',
  'extern int from_extra_arc(void);',
  'int chosen(void) { return 10; }',
  'int combined(void) { return chosen() + from_extra_obj() + from_extra_arc(); }',
  '',
].join('\n'));
write('ext/extra_obj.c', 'int from_extra_obj(void) { return 12; }\n');
write('ext/arc_val.c', 'int from_extra_arc(void) { return 20; }\n');
write('ext/arc_dup.c', 'int chosen(void) { return 999; }\n');
write('dyn/dyn.c', 'int from_dyn(void) { return 7; }\n');

execFileSync(clang, ['-fPIC', '-c', join(root, 'ext/extra_obj.c'), '-o', join(root, 'ext/extra_obj.o')]);
execFileSync(clang, ['-fPIC', '-c', join(root, 'ext/arc_val.c'), '-o', join(root, 'ext/arc_val.o')]);
execFileSync(clang, ['-fPIC', '-c', join(root, 'ext/arc_dup.c'), '-o', join(root, 'ext/arc_dup.o')]);
execFileSync(ar, ['rcsD', join(root, 'ext/libextra.a'), join(root, 'ext/arc_val.o'), join(root, 'ext/arc_dup.o')]);
execFileSync(clang, ['-fPIC', '-shared', join(root, 'dyn/dyn.c'), '-o', join(root, 'dyn/libdyn.so')]);

write('src/native_api.h', [
  'int combined(void);',
  'int from_dyn(void);',
  '',
].join('\n'));
write('src/app.titan', [
  'foreign import "native_api.h"',
  'function main(_: {string}): integer',
  '  return (ffi.combined() + ffi.from_dyn()) as integer',
  'end',
  '',
].join('\n'));

for (const [linkerName, linkerPath] of [['lld', lld], ['bfd', '/usr/bin/ld.bfd']]) {
  if (!existsSync(linkerPath)) continue;
  const outDir = `out-link-${linkerName}`;
  const exePath = `${outDir}/app`;
  run([
    '-t', 'src', '-o', outDir, '--exe', exePath,
    '--c-source', 'csrc/bridge.c',
    '-X', 'ext/extra_obj.o',
    '--extra-object=ext/libextra.a',
    '-L', join(root, 'dyn'),
    `--ldflag=-Wl,-rpath,${join(root, 'dyn')}`,
    '-l', 'dyn',
    '--ldflag', '-Wl,--as-needed',
    'app',
  ], 0, linuxPack, { ...baseEnv, TITAN_LLD: linkerPath });
  const r = spawnSync(join(root, exePath), [], { encoding: 'utf8' });
  assert.equal(r.status, 49, `${linkerName}: expected 10+12+20+7=49, got ${r.status}: ${r.stderr}`);
}

// Library build with --c-source + -X .o (plain objects only).
write('src/pkg.titan', [
  'foreign import "native_api.h"',
  'function sum(): integer return ffi.combined() as integer end',
  '',
].join('\n'));
run(['-t', 'src', '-o', 'out-lib', '--c-source', 'csrc/bridge.c', 'pkg', '-X', 'ext/extra_obj.o']);
const members = execFileSync(ar, ['t', join(root, 'out-lib/pkg.a')], { encoding: 'utf8' }).trim().split('\n');
assert(members.length === 3, `expected 3 archive members (pkg.o, c-source .o, extra_obj.o), got: ${members.join(', ')}`);
assert(members[2] === 'extra_obj.o', `expected --c-source before -X extra_obj.o, got: ${members.join(', ')}`);

// B3: Cold and warm library archives with two --c-source files have identical
// final <sha256>.o member basenames and byte-identical .a archives.
write('csrc/part_a.c', 'int part_a(void) { return 17; }\n');
write('csrc/part_b.c', 'int part_b(void) { return 20; }\n');
run(['-t', 'src', '--incremental', '-o', 'out-det', '--c-source', 'csrc/part_a.c', '--c-source', 'csrc/part_b.c', 'pkg']);
const coldMembers = execFileSync(ar, ['t', join(root, 'out-det/pkg.a')], { encoding: 'utf8' }).trim().split('\n');
const coldArchive = readFileSync(join(root, 'out-det/pkg.a'));
assert.equal(coldMembers.length, 3);
assert(!coldMembers.includes('out.o'), `cold archive leaked scratch out.o: ${coldMembers.join(', ')}`);
assert.notEqual(coldMembers[1], coldMembers[2], `expected distinct C member names: ${coldMembers.join(', ')}`);
run(['-t', 'src', '--incremental', '-o', 'out-det', '--c-source', 'csrc/part_a.c', '--c-source', 'csrc/part_b.c', 'pkg']);
const warmMembers = execFileSync(ar, ['t', join(root, 'out-det/pkg.a')], { encoding: 'utf8' }).trim().split('\n');
const warmArchive = readFileSync(join(root, 'out-det/pkg.a'));
assert.deepEqual(warmMembers, coldMembers);
assert(warmArchive.equals(coldArchive), 'cold and warm library archives with --c-source must be byte-identical');
run(['--check-provider', 'out-det/pkg.a']);

// B4: Multi-value -X, ordered -X strong.a vs weak.o (lld, ld.bfd, and browser
// compiler host), POSIX backslash --c-source, and noisy stderr resource probe.
write('src/pick_api.h', 'int pick_val(void);\n');
write('src/pick.titan', [
  'foreign import "pick_api.h"',
  'function main(_: {string}): integer return ffi.pick_val() as integer end',
  '',
].join('\n'));
write('ext/strong.c', 'int pick_val(void) { return 41; }\n');
write('ext/weak.c', '__attribute__((weak)) int pick_val(void) { return 17; }\n');
execFileSync(clang, ['-fPIC', '-c', join(root, 'ext/strong.c'), '-o', join(root, 'ext/strong.o')]);
execFileSync(ar, ['rcsD', join(root, 'ext/strong.a'), join(root, 'ext/strong.o')]);
execFileSync(clang, ['-fPIC', '-c', join(root, 'ext/weak.c'), '-o', join(root, 'ext/weak.o')]);

for (const [linkerName, linkerPath] of [['lld', lld], ['bfd', '/usr/bin/ld.bfd']]) {
  if (!existsSync(linkerPath)) continue;
  run(['-t', 'src', '-o', `ord-sw-${linkerName}`, '--exe', `ord-sw-${linkerName}/pick`,
    'pick', '-X', 'ext/strong.a', 'ext/weak.o'], 0, linuxPack, { ...baseEnv, TITAN_LLD: linkerPath });
  assert.equal(spawnSync(join(root, `ord-sw-${linkerName}/pick`), []).status, 41, `${linkerName} strong.a weak.o`);
  run(['-t', 'src', '-o', `ord-ws-${linkerName}`, '--exe', `ord-ws-${linkerName}/pick`,
    'pick', '-X', 'ext/weak.o', 'ext/strong.a'], 0, linuxPack, { ...baseEnv, TITAN_LLD: linkerPath });
  assert.equal(spawnSync(join(root, `ord-ws-${linkerName}/pick`), []).status, 17, `${linkerName} weak.o strong.a`);
}
// Attached -X and --extra-object= forms also consume trailing non-option payloads.
run(['-t', 'src', '-o', 'ord-attached-short', '--exe', 'ord-attached-short/pick',
  'pick', '-Xext/strong.a', 'ext/weak.o']);
assert.equal(spawnSync(join(root, 'ord-attached-short/pick'), []).status, 41, '-Xstrong.a weak.o');
run(['-t', 'src', '-o', 'ord-attached-long', '--exe', 'ord-attached-long/pick',
  'pick', '--extra-object=ext/strong.a', 'ext/weak.o']);
assert.equal(spawnSync(join(root, 'ord-attached-long/pick'), []).status, 41, '--extra-object=strong.a weak.o');

// POSIX literal backslash in --c-source path (depfile -MP exact source spelling).
mkdirSync(join(root, 'literal\\name'), { recursive: true });
write('literal\\name/a.c', 'int bs_val(void) { return 23; }\n');
const bs1 = run(['-c', '--incremental', '-o', 'out-bs', '--print-c-objects', '--c-source', 'literal\\name/a.c']);
const bsObj = bs1.stdout.trim();
assert(existsSync(bsObj) && existsSync(bsObj.slice(0, -2) + '.d'), 'backslash --c-source should produce .o and .d');
assert(readFileSync(bsObj.slice(0, -2) + '.d', 'utf8').includes('literal\\\\name/a.c'));
const bs2 = run(['-c', '--incremental', '-o', 'out-bs', '--print-c-objects', '--c-source', 'literal\\name/a.c']);
assert.equal(bs2.stdout.trim(), bsObj);

// B1: Protected inputs cannot be overwritten by staged outputs (direct or symlinked).
mkdirSync(join(root, 'collide'), { recursive: true });
copyFileSync(join(root, 'ext/extra_obj.o'), join(root, 'collide/pure.o'));
const protectedBefore = createHash('sha256').update(readFileSync(join(root, 'collide/pure.o'))).digest('hex');
const colDirect = run(['-t', 'src', '-o', 'collide', 'pure', '-X', 'collide/pure.o'], 1);
assert.match(colDirect.stderr, /output path overlaps a protected input/);
assert.equal(createHash('sha256').update(readFileSync(join(root, 'collide/pure.o'))).digest('hex'), protectedBefore);
symlinkSync(join(root, 'collide'), join(root, 'collide-link'));
const colLink = run(['-t', 'src', '-o', 'collide-link', 'pure', '-X', 'collide/pure.o'], 1);
assert.match(colLink.stderr, /output path overlaps a protected input/);
assert.equal(createHash('sha256').update(readFileSync(join(root, 'collide/pure.o'))).digest('hex'), protectedBefore);

// B1 residual: symlinked --exe aliasing a cold or warm output object, and
// direct --exe targeting a warm cached C object, must both be rejected.
write('src/pure_main.titan', 'function main(_: {string}): integer return 0 end\n');
mkdirSync(join(root, 'orig-out'), { recursive: true });
symlinkSync(join(root, 'orig-out'), join(root, 'orig-link'));
const coldAlias = run(['-t', 'src', '--incremental', '-o', 'orig-out', '--exe', 'orig-link/pure_main.o', 'pure_main'], 1);
assert.match(coldAlias.stderr, /executable path overlaps an object/);
run(['-t', 'src', '--incremental', '-o', 'orig-out', '--exe', 'orig-out/pure-exe', 'pure_main']);
const warmObjHash = createHash('sha256').update(readFileSync(join(root, 'orig-out/pure_main.o'))).digest('hex');
const warmAlias = run(['-t', 'src', '--incremental', '-o', 'orig-out', '--exe', 'orig-link/pure_main.o', 'pure_main'], 1);
assert.match(warmAlias.stderr, /executable path overlaps an object/);
assert.equal(createHash('sha256').update(readFileSync(join(root, 'orig-out/pure_main.o'))).digest('hex'), warmObjHash);
const warmCObj = run(['-c', '--incremental', '-o', 'orig-out', '--c-source', 'csrc/part_a.c', '--print-c-objects']).stdout.trim();
const warmCHash = createHash('sha256').update(readFileSync(warmCObj)).digest('hex');
const warmCOverwrite = run(['-t', 'src', '--incremental', '-o', 'orig-out', '--c-source', 'csrc/part_a.c', '--exe', warmCObj, 'pure_main'], 1);
assert.match(warmCOverwrite.stderr, /executable path overlaps compiler metadata/);
assert.equal(createHash('sha256').update(readFileSync(warmCObj)).digest('hex'), warmCHash);

// B2: Corrupt .d is repaired, oversized .cert is treated as cache miss, tool
// swap invalidates cache, and cross-file mid-build edit fails before publish.
writeFileSync(depPath, 'broken');
run(['-c', '--incremental', '-o', 'out-c', '-I', 'cinc', '-D', 'BONUS=7',
  '--c-source', 'csrc/helper.c', '--print-c-objects']);
assert.notEqual(readFileSync(depPath, 'utf8'), 'broken', 'corrupt .d must be replaced on warm build');
writeFileSync(certPath, 'bad!'.repeat(200));
run(['-c', '--incremental', '-o', 'out-c', '-I', 'cinc', '-D', 'BONUS=7',
  '--c-source', 'csrc/helper.c', '--print-c-objects']);
assert.equal(readFileSync(certPath).length, 72, 'oversized corrupt .cert must be treated as miss and rewritten');

const altClang = join(root, 'altclang');
writeFileSync(altClang, `#!/bin/sh\nexec '${clang}' -fno-omit-frame-pointer -fno-ident -fno-asynchronous-unwind-tables "$@"\n`);
chmodSync(altClang, 0o755);
const origToolObj = run(['-c', '--incremental', '-o', 'out-swap', '--c-source', 'csrc/part_a.c', '--print-c-objects']).stdout.trim();
const origToolBytes = readFileSync(origToolObj);
const swappedToolObj = run(['-c', '--incremental', '-o', 'out-swap', '--c-source', 'csrc/part_a.c', '--print-c-objects'],
  0, linuxPack, { ...baseEnv, TITAN_CLANG: altClang }).stdout.trim();
const cleanAltObj = run(['-c', '--incremental', '-o', 'out-alt-clean', '--c-source', 'csrc/part_a.c', '--print-c-objects'],
  0, linuxPack, { ...baseEnv, TITAN_CLANG: altClang }).stdout.trim();
assert(!readFileSync(swappedToolObj).equals(origToolBytes), 'TITAN_CLANG swap must invalidate .native/ cache');
assert(readFileSync(swappedToolObj).equals(readFileSync(cleanAltObj)), 'swapped TITAN_CLANG object must match clean build');

// Cross-file race: wrapper mutates race_a.c while compiling race_b.c (cold and warm).
write('csrc/race_a.c', 'int race_a(void) { return 11; }\n');
write('csrc/race_b.c', 'int race_b(void) { return 2; }\n');
const raceClang = join(root, 'raceclang');
writeFileSync(raceClang, [
  '#!/bin/sh',
  `for a in "$@"; do if [ "$a" = "-c" ]; then compiling=1; fi; done`,
  `if [ "$compiling" = "1" ]; then for a in "$@"; do case "$a" in *race_b.c) printf 'int race_a(void) { return 22; }\\n' > '${join(root, 'csrc/race_a.c')}' ;; esac; done; fi`,
  `exec '${clang}' "$@"`,
  '',
].join('\n'));
chmodSync(raceClang, 0o755);
const coldRace = run(['-c', '--incremental', '-o', 'out-race', '--c-source', 'csrc/race_a.c', '--c-source', 'csrc/race_b.c'],
  1, linuxPack, { ...baseEnv, TITAN_CLANG: raceClang });
assert.match(coldRace.stderr, /C source input changed during build/);
// Warm hit on race_a.c followed by miss on race_b.c that mutates race_a.c:
write('csrc/race_a.c', 'int race_a(void) { return 11; }\n');
run(['-c', '--incremental', '-o', 'out-race-warm', '--c-source', 'csrc/race_a.c'],
  0, linuxPack, { ...baseEnv, TITAN_CLANG: raceClang });
const warmRace = run(['-c', '--incremental', '-o', 'out-race-warm', '--c-source', 'csrc/race_a.c', '--c-source', 'csrc/race_b.c'],
  1, linuxPack, { ...baseEnv, TITAN_CLANG: raceClang });
assert.match(warmRace.stderr, /C source input changed during build/);

// B2 residual: retargeting a header symlink mid-compile (current.h -> old.h at
// -E, swapped to new.h at -c) must fail revalidation and never publish.
mkdirSync(join(root, 'sym-inc'), { recursive: true });
write('sym-inc/old.h', '#define SYM_VAL 11\n');
write('sym-inc/new.h', '#define SYM_VAL 22\n');
symlinkSync(join(root, 'sym-inc/old.h'), join(root, 'sym-inc/current.h'));
write('csrc/select.c', '#include "current.h"\nint select_val(void) { return SYM_VAL; }\n');
const chooseClang = join(root, 'chooseclang');
writeFileSync(chooseClang, [
  '#!/bin/sh',
  'for a in "$@"; do if [ "$a" = "-c" ]; then compiling=1; fi; done',
  `if [ "$compiling" = "1" ]; then ln -sfn '${join(root, 'sym-inc/new.h')}' '${join(root, 'sym-inc/current.h')}'; fi`,
  `exec '${clang}' "$@"`,
  '',
].join('\n'));
chmodSync(chooseClang, 0o755);
const symRace = run(['-c', '--incremental', '-o', 'out-sym-race', '-I', 'sym-inc', '--c-source', 'csrc/select.c'],
  1, linuxPack, { ...baseEnv, TITAN_CLANG: chooseClang });
assert.match(symRace.stderr, /C source input changed during build/);
assert(!existsSync(join(root, 'out-sym-race/.native')) ||
  execFileSync('sh', ['-c', `ls "${join(root, 'out-sym-race/.native')}" | wc -l`], { encoding: 'utf8' }).trim() === '0',
  'failed symlink race must not publish .native objects');

// Noisy stderr during -print-resource-dir probe must not deadlock.
const noisyClang = join(root, 'noisyclang');
writeFileSync(noisyClang, `#!/bin/sh\nif [ "$1" = "-print-resource-dir" ]; then head -c 1048576 /dev/zero >&2; fi\nexec '${clang}' "$@"\n`);
chmodSync(noisyClang, 0o755);
const noisyRes = spawnSync(cli, ['--target-pack', resolve(linuxPack), '-t', 'src', '--lint', 'pure'],
  { cwd: root, env: { ...emptyPathEnv, TITAN_CLANG: noisyClang }, encoding: 'utf8', timeout: 5000 });
assert.equal(noisyRes.status, 0, `noisy probe failed: ${noisyRes.stderr || noisyRes.signal}`);

// ---------------------------------------------------------------------------
// 4. Negative controls: -X metadata rejection, library -X .a, CLI & browser host
// ---------------------------------------------------------------------------
write('src/victim.titan', 'function v(): integer return 1 end\n');
run(['-t', 'src', '-o', 'out-victim', 'victim']);
assert(existsSync(join(root, 'out-victim/victim.o')) && existsSync(join(root, 'out-victim/victim.a')));

const badObj = run(['-t', 'src', '-o', 'neg-meta-o', '--exe', 'neg-meta-o/app',
  '--c-source', 'csrc/bridge.c', '-X', 'out-victim/victim.o', '-X', 'ext/libextra.a',
  '-L', join(root, 'dyn'), '-l', 'dyn', 'app'], 1);
assert.match(badObj.stderr, /Titan metadata in support-only carrier|private metadata/);

// Also reject a --no-source-records Titan .o (public .titan.meta only).
run(['-t', 'src', '--no-source-records', '-o', 'out-victim-pub', 'victim']);
const badPubObj = run(['-t', 'src', '-o', 'neg-meta-pub', '--exe', 'neg-meta-pub/app',
  '--c-source', 'csrc/bridge.c', '-X', 'out-victim-pub/victim.o', '-X', 'ext/libextra.a',
  '-L', join(root, 'dyn'), '-l', 'dyn', 'app'], 1);
assert.match(badPubObj.stderr, /Titan metadata in support-only carrier/);

const badArc = run(['-t', 'src', '-o', 'neg-meta-a', '--exe', 'neg-meta-a/app',
  '--c-source', 'csrc/bridge.c', '-X', 'out-victim/victim.a', '-X', 'ext/extra_obj.o',
  '-L', join(root, 'dyn'), '-l', 'dyn', 'app'], 1);
assert.match(badArc.stderr, /Titan metadata in support-only carrier/);

const badLibArc = run(['-t', 'src', '-o', 'neg-lib-a', 'pkg', '-X', 'ext/libextra.a'], 1);
assert.match(badLibArc.stderr, /library builds accept only object files/);

for (const [args, status, pattern, pack = linuxPack] of [
  [['-t', 'src', '-c', '-X', 'ext/extra_obj.o', '-o', 'neg-1', 'pure'], 2, /-X\/--extra-object cannot be combined with --compile-only/],
  [['-t', 'src', '-c', '--ldflag=-s', '-o', 'neg-2', 'pure'], 2, /--ldflag cannot be combined with --compile-only/],
  [['-t', 'src', '--print-c-objects', '--c-source', 'csrc/helper.c', '-o', 'neg-3'], 2, /--print-c-objects requires --compile-only/],
  [['-t', 'src', '-c', '--print-c-objects', '-o', 'neg-4', 'pure'], 2, /--print-c-objects requires --c-source/],
  [['-t', 'src', '--ldflag=-flto', '-o', 'neg-5', '--exe', 'neg-5/pure.mjs', 'pure'], 1, /browser target does not support --ldflag flag "-flto"/, browserPack],

  [['--check-provider', 'out-victim/victim.a', '-X', 'ext/extra_obj.o'], 2, /--check-provider does not accept/],
  [['--check-provider', '--c-source', 'csrc/helper.c', 'out-victim/victim.a'], 2, /--check-provider does not accept/],
  [['--check-provider', '--print-c-objects', 'out-victim/victim.a'], 2, /--check-provider does not accept/],
]) {
  const res = run(args, status, pack);
  assert.match(res.stderr, pattern);
}

// Browser-hosted compiler rejects --c-source and --ldflag cleanly without touching TLK2.
const ordinary = await openCompiler(bundle, manifest, lock, resolve(llvmWorker));
const webInputs = new Map([
  ['/src/pure.titan', 'function main(_: {string}): integer return 0 end\n'],
  ['/src/helper.c', 'int helper(void) { return 1; }\n'],
]);
await assert.rejects(
  ordinary({ pack: resolve(linuxPack), inputs: webInputs, args: ['-t', 'src', '-c', '--c-source', '/src/helper.c'] }),
  { kind: 'returned', status: 1 },
);
await assert.rejects(
  ordinary({ pack: resolve(linuxPack), inputs: webInputs, args: ['-t', 'src', '--ldflag=-s', '--exe', '/out/pure', 'pure'] }),
  { kind: 'returned', status: 1 },
);

// Browser compiler host also preserves -X strong.a vs weak.o link order via TLK2!
const pickInputs = new Map([
  [join(root, 'src/pick_api.h'), readFileSync(join(root, 'src/pick_api.h'))],
  [join(root, 'src/pick.titan'), readFileSync(join(root, 'src/pick.titan'))],
  [join(root, 'ext/strong.a'), readFileSync(join(root, 'ext/strong.a'))],
  [join(root, 'ext/weak.o'), readFileSync(join(root, 'ext/weak.o'))],
]);
const webCommon = {
  pack: resolve(linuxPack),
  cwd: root,
  inputs: pickInputs,
  query: resolve(queryWorker),
  clang,
  resources,
  systemIncludes: ['/usr/include'],
};
const webSw = await ordinary({
  ...webCommon,
  args: ['-t', 'src', '--exe', '/out/pick', 'pick', '-X', 'ext/strong.a', 'ext/weak.o'],
});
const webSwPath = join(root, 'web-pick-sw');
writeFileSync(webSwPath, webSw.get('/out/pick'));
chmodSync(webSwPath, 0o755);
assert.equal(spawnSync(webSwPath, []).status, 41, 'browser host strong.a weak.o');

const webWs = await ordinary({
  ...webCommon,
  args: ['-t', 'src', '--exe', '/out/pick', 'pick', '-X', 'ext/weak.o', 'ext/strong.a'],
});
const webWsPath = join(root, 'web-pick-ws');
writeFileSync(webWsPath, webWs.get('/out/pick'));
chmodSync(webWsPath, 0o755);
assert.equal(spawnSync(webWsPath, []).status, 17, 'browser host weak.o strong.a');

// ---------------------------------------------------------------------------
// 5. Native compiler host -T browser --c-source (with unset TITAN_CLANG_RESOURCES)
// ---------------------------------------------------------------------------
write('csrc/browser_helper.h', '#include <stdarg.h>\nint browser_c_answer(int delta);\n');
write('csrc/browser_helper.c', '#include "browser_helper.h"\nstatic int sum2(int n, ...) { va_list ap; va_start(ap, n); int a = va_arg(ap, int); int b = va_arg(ap, int); va_end(ap); return a + b + n; }\nint browser_c_answer(int delta) { return sum2(delta, 19, 17); }\n');
write('src/web_c.titan', 'foreign import "browser_helper.h"\nfunction main(_: {string}): integer return ffi.browser_c_answer(1) as integer end\n');

const webNativeEnv = {
  ...process.env,
  TITAN_CLANG_WORKER: resolve(queryWorker),
  TITAN_LLVM_WORKER: resolve(llvmWorker),
  TITAN_BROWSER_SDK: join(process.env.TITAN_ROOT, 'lib/titan-browser/0.6'),
};
delete webNativeEnv.TITAN_CLANG;
delete webNativeEnv.TITAN_CLANG_RESOURCES;

// Standalone -T browser -c --c-source --print-c-objects with unset TITAN_CLANG_RESOURCES.
const webCOnly = spawnSync(cli, [
  '--target-pack', resolve(browserPack), '-T', 'browser', '-c', '--incremental',
  '-o', 'out-web-c', '--c-source', 'csrc/browser_helper.c', '--print-c-objects',
], { cwd: root, env: webNativeEnv, encoding: 'utf8' });
assert.equal(webCOnly.status, 0, `browser -c --c-source failed: ${webCOnly.stderr}`);
const webCObj = webCOnly.stdout.trim();
assert(existsSync(webCObj), `expected browser .native object: ${webCObj}`);

// Full -T browser --incremental --c-source link and live Node 26 JSPI execution.
const webLink = spawnSync(cli, [
  '--target-pack', resolve(browserPack), '-T', 'browser', '-v', '--incremental',
  '-t', 'src', '-I', 'csrc', '-o', 'out-web-c', '--exe', 'out-web-c/web_c.mjs',
  '--c-source', 'csrc/browser_helper.c', 'web_c',
], { cwd: root, env: webNativeEnv, encoding: 'utf8' });
assert.equal(webLink.status, 0, `browser --c-source link failed: ${webLink.stderr}`);
{
  const { default: create } = await import(`${pathToFileURL(join(root, 'out-web-c/web_c.mjs')).href}?t=${Date.now()}`);
  const app = create({ requireTrace: true });
  try {
    const res = await app.run([]);
    assert.equal(res.kind, 'returned', JSON.stringify(res));
    assert.equal(res.status, 37);
    assert.equal(app.trace.state, 'ready');
  } finally {
    await app.dispose();
  }
}

// Backdate the certified .native C object and confirm warm -T browser --incremental
// reuses both web_c and the cached C object without rewriting its mtime.
const backdated = new Date(Date.now() - 60_000);
utimesSync(webCObj, backdated, backdated);
const beforeWarmMtime = statSync(webCObj).mtimeMs;
const webWarm = spawnSync(cli, [
  '--target-pack', resolve(browserPack), '-T', 'browser', '-v', '--incremental',
  '-t', 'src', '-I', 'csrc', '-o', 'out-web-c', '--exe', 'out-web-c/web_c.mjs',
  '--c-source', 'csrc/browser_helper.c', 'web_c',
], { cwd: root, env: webNativeEnv, encoding: 'utf8' });
assert.equal(webWarm.status, 0, `browser --c-source warm failed: ${webWarm.stderr}`);
assert.match(webWarm.stderr, /reused web_c/);
assert.equal(statSync(webCObj).mtimeMs, beforeWarmMtime, 'warm -T browser --c-source must reuse cached .native object');

console.log('PASS: Linux default includes/resource probe, certified --c-source + --print-c-objects (native & -T browser), -X support validation, --ldflag ordering, B1-B4 regressions, and browser-host ordering/refusals');
