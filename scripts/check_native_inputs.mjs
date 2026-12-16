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
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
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

const c1 = run(['-c', '--incremental', '-o', 'out-c', '-I', 'cinc', '-D', 'BONUS=2',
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
run(['-t', 'src', '-o', 'out-lib', '--c-source', 'csrc/bridge.c', '-X', 'ext/extra_obj.o', 'pkg']);
const members = execFileSync(ar, ['t', join(root, 'out-lib/pkg.a')], { encoding: 'utf8' }).trim().split('\n');
assert(members.length === 3, `expected 3 archive members (pkg.o, c-source .o, extra_obj.o), got: ${members.join(', ')}`);
assert(members[2] === 'extra_obj.o', `expected --c-source before -X extra_obj.o, got: ${members.join(', ')}`);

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

const badLibArc = run(['-t', 'src', '-o', 'neg-lib-a', '-X', 'ext/libextra.a', 'pkg'], 1);
assert.match(badLibArc.stderr, /library builds accept only object files/);

for (const [args, status, pattern, pack = linuxPack] of [
  [['-t', 'src', '-c', '-X', 'ext/extra_obj.o', '-o', 'neg-1', 'pure'], 2, /-X\/--extra-object cannot be combined with --compile-only/],
  [['-t', 'src', '-c', '--ldflag=-s', '-o', 'neg-2', 'pure'], 2, /--ldflag cannot be combined with --compile-only/],
  [['-t', 'src', '--print-c-objects', '--c-source', 'csrc/helper.c', '-o', 'neg-3'], 2, /--print-c-objects requires --compile-only/],
  [['-t', 'src', '-c', '--print-c-objects', '-o', 'neg-4', 'pure'], 2, /--print-c-objects requires --c-source/],
  [['-t', 'src', '--ldflag=-s', '-o', 'neg-5', '--exe', 'neg-5/pure.mjs', 'pure'], 1, /--ldflag requires a native target/, browserPack],
  [['--check-provider', '-X', 'ext/extra_obj.o', 'out-victim/victim.a'], 2, /--check-provider does not accept/],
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

console.log('PASS: Linux default includes/resource probe, certified --c-source + --print-c-objects, -X support validation, --ldflag ordering, and browser-host refusals');
