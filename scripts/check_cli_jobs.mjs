// End-to-end CLI qualification for -l/--link, -L/--library-dir, -j/--jobs
// (TITAN_JOBS), and -q/-v mutual exclusion across native and browser hosts.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { openCompiler } from './compiler_seed.mjs';

const [outRoot, cli, worker, query, linuxPack, browserPack, browserSdk, bundle, manifest, lock] = process.argv.slice(2);
assert(lock, 'usage: check_cli_jobs.mjs OUT DRIVER LLVM_WORKER CLANG_QUERY LINUX_PACK BROWSER_PACK BROWSER_SDK BUNDLE MANIFEST LOCK');

mkdirSync(resolve(outRoot), { recursive: true });
const root = mkdtempSync(join(resolve(outRoot), 'cli-jobs-'));
const tool = resolve(cli);
const bindir = execFileSync('llvm-config', ['--bindir'], { encoding: 'utf8' }).trim();
const clang = join(bindir, 'clang');
const ar = join(bindir, 'llvm-ar');
const resources = execFileSync(clang, ['-print-resource-dir'], { encoding: 'utf8' }).trim();
const trace = join(root, 'clang.args');
const baseEnv = {
  ...process.env,
  TITAN_CLANG: clang,
  TITAN_CLANG_RESOURCES: resources,
  TITAN_CLANG_WORKER: resolve(query),
  TITAN_LLVM_WORKER: resolve(worker),
  TITAN_BROWSER_SDK: resolve(browserSdk),
  CC_PRINT_OPTIONS: '1',
  CC_PRINT_OPTIONS_FILE: trace,
};
delete baseEnv.TITAN_JOBS;

const src = join(root, 'src');
const dirA = join(root, 'lib a');
const dirB = join(root, 'lib b');
mkdirSync(src, { recursive: true });
mkdirSync(dirA, { recursive: true });
mkdirSync(dirB, { recursive: true });

function makeArchive(dir, name, code) {
  const obj = join(dir, `${name}.o`);
  execFileSync(clang, ['-x', 'c', '-c', '-fPIC', '-o', obj, '-'], { input: code });
  execFileSync(ar, ['rcsD', join(dir, `lib${name}.a`), obj]);
}

// Single-pass archive dependency: alpha -> beta -> sin(0.0) in -lm.
makeArchive(dirA, 'alpha', '#include <math.h>\nextern int beta_val(void);\nint alpha_val(void) { return beta_val() + (int)sin(0.0); }\n');
makeArchive(dirB, 'beta', 'int beta_val(void) { return 42; }\n');
writeFileSync(join(src, 'native.h'), 'int alpha_val(void);\n');
writeFileSync(join(src, 'm1.titan'), 'function v(): integer return 1 end\n');
writeFileSync(join(src, 'm2.titan'), 'function v(): integer return 2 end\n');
writeFileSync(join(src, 'm3.titan'), 'function v(): integer return 3 end\n');
writeFileSync(join(src, 'm4.titan'), 'function v(): integer return 4 end\n');
writeFileSync(join(src, 'm5.titan'), 'function v(): integer return 5 end\n');
writeFileSync(join(src, 'sum.titan'),
  'local a = import "m1"\nlocal b = import "m2"\nlocal c = import "m3"\nlocal d = import "m4"\nlocal e = import "m5"\n' +
  'function main(_: {string}): integer return a.v() + b.v() + c.v() + d.v() + e.v() end\n');
writeFileSync(join(src, 'linked.titan'),
  'foreign import "native.h"\nfunction main(_: {string}): integer return ffi.alpha_val() as integer end\n');
writeFileSync(join(src, 'libwrap.titan'),
  'foreign import "native.h"\nfunction get(): integer return ffi.alpha_val() as integer end\n');
writeFileSync(join(src, 'caller.titan'),
  'local w = import "libwrap"\nfunction main(_: {string}): integer return w.get() end\n');

function run(args, expected = 0, pack = linuxPack, extraEnv = {}) {
  writeFileSync(trace, '');
  const env = { ...baseEnv, ...extraEnv };
  const result = spawnSync(tool, ['--target-pack', resolve(pack), '-t', src, ...args],
    { cwd: root, env, encoding: 'utf8' });
  if (result.error) throw result.error;
  assert.equal(result.status, expected, `${args.join(' ')}: ${result.stderr}`);
  return { stderr: result.stderr, stdout: result.stdout, trace: readFileSync(trace, 'utf8') };
}

const compiledLines = text => [...text.matchAll(/^compiled (.+)$/gm)].map(m => m[1]);
const reusedLines = text => [...text.matchAll(/^reused (.+)$/gm)].map(m => m[1]);

// 1. -j 1 vs -j 4 vs TITAN_JOBS=4 byte-identical outputs on Linux and browser.
const expectedOrder = ['m1', 'm2', 'm3', 'm4', 'm5', 'sum'];
for (const [label, pack] of [['linux', linuxPack], ['browser', browserPack]]) {
  const wasm = label === 'browser';
  const exe = wasm ? 'sum.mjs' : 'sum';
  const r1 = run(['-v', '-j', '1', '-o', `${label}-j1`, '--exe', `${label}-j1/${exe}`, 'sum'], 0, pack);
  const r4 = run(['-v', '-j4', '-o', `${label}-j4`, '--exe', `${label}-j4/${exe}`, 'sum'], 0, pack);
  const re = run(['-v', '-o', `${label}-env`, '--exe', `${label}-env/${exe}`, 'sum'], 0, pack, { TITAN_JOBS: '4' });
  assert.deepEqual(compiledLines(r1.stderr), expectedOrder);
  assert.deepEqual(compiledLines(r4.stderr), expectedOrder);
  assert.deepEqual(compiledLines(re.stderr), expectedOrder);
  for (const mod of expectedOrder) {
    const base = readFileSync(join(root, `${label}-j1`, `${mod}.o`));
    assert(base.equals(readFileSync(join(root, `${label}-j4`, `${mod}.o`))), `${label} ${mod}.o differs under -j4`);
    assert(base.equals(readFileSync(join(root, `${label}-env`, `${mod}.o`))), `${label} ${mod}.o differs under TITAN_JOBS=4`);
  }
  const products = wasm ? ['sum.mjs', 'sum.wasm', 'sum.wasm.trace.gz'] : ['sum'];
  for (const file of products) {
    const base = readFileSync(join(root, `${label}-j1`, file));
    assert(base.equals(readFileSync(join(root, `${label}-j4`, file))), `${label} ${file} differs under -j4`);
    assert(base.equals(readFileSync(join(root, `${label}-env`, file))), `${label} ${file} differs under TITAN_JOBS=4`);
  }
  if (wasm) {
    const { default: create } = await import(pathToFileURL(join(root, `${label}-j4/sum.mjs`)));
    const app = create({ requireTrace: true });
    try {
      const res = await app.run([]);
      assert.equal(res.kind, 'returned', Buffer.from(res.bytes).toString());
      assert.equal(res.status, 15);
      assert.equal(app.trace.state, 'ready');
    } finally { await app.dispose(); }
  } else {
    assert.equal(spawnSync(join(root, `${label}-j4/sum`), []).status, 15);
  }
}

// 2. Real -L / -l linking (comma lists, repetition, order preservation) under ld.bfd and lld.
for (const [tag, linker] of [['lld', undefined], ['bfd', '/usr/bin/ld.bfd']]) {
  const extraEnv = linker ? { TITAN_LLD: linker } : {};
  const exe = join(root, `link-${tag}`, 'run');
  const linked = run(['-v', '--incremental', '-o', `link-${tag}`, '--exe', exe,
    `-L${dirA}`, `--library-dir=${dirB}`, '-l', 'alpha,beta', '--link=alpha', 'linked'], 0, linuxPack, extraEnv);
  const flags = [...linked.trace.matchAll(/"(-[Ll][^"]+)"/g)].map(m => m[1]);
  assert.deepEqual(flags.filter(f => f === '-lalpha' || f === '-lbeta'), ['-lalpha', '-lbeta', '-lalpha']);
  assert(flags.includes(`-L${dirA}`) && flags.includes(`-L${dirB}`));
  assert.equal(spawnSync(exe, []).status, 42);
  // Changing only -l/-L reuses cached .o without recompiling.
  const relink = run(['-v', '--incremental', '-o', `link-${tag}`, '--exe', exe,
    '-L', dirA, '-L', dirB, '-lalpha,beta', 'linked'], 0, linuxPack, extraEnv);
  assert.deepEqual(compiledLines(relink.stderr), []);
  assert.deepEqual(reusedLines(relink.stderr), ['linked']);
  assert.equal(spawnSync(exe, []).status, 42);
}

// Shared provider build with -L/-l, then dynamic consumer execution.
const sharedOut = join(root, 'shared-lib');
run(['-o', sharedOut, '-L', dirA, '-L', dirB, '-l', 'alpha,beta', 'libwrap'], 0, linuxPack);
const dynExe = join(root, 'shared-client', 'run');
run(['-o', 'shared-client', '--binary-root', sharedOut, '--exe', dynExe, 'caller'], 0, linuxPack);
assert.equal(spawnSync(dynExe, [], { env: { ...baseEnv, TITAN_PATH_0_7: sharedOut } }).status, 42);

// 3. CLI option refusals.
for (const [args, status, pattern, pack = linuxPack, extraEnv = {}] of [
  [['-c', '-l', 'm', '-o', 'neg', 'm1'], 2, /-l and -L cannot be combined with --compile-only/],
  [['-c', '-L', dirA, '-o', 'neg', 'm1'], 2, /-l and -L cannot be combined with --compile-only/],
  [['-l', ',alpha', '-o', 'neg', 'm1'], 2, /library list contains an empty name/],
  [['-l', 'alpha,', '-o', 'neg', 'm1'], 2, /library list contains an empty name/],
  [['-l', 'alpha,,beta', '-o', 'neg', 'm1'], 2, /library list contains an empty name/],
  [['--link=', '-o', 'neg', 'm1'], 2, /library list contains an empty name/],
  [['--library-dir=', '-o', 'neg', 'm1'], 2, /expected an argument for --library-dir/],
  [['-l', 'm', '-o', 'neg-web', '--exe', 'neg-web/sum.mjs', 'sum'], 1, /-l and -L require a native target/, browserPack],
  [['-L', dirA, '-o', 'neg-web', '--exe', 'neg-web/sum.mjs', 'sum'], 1, /-l and -L require a native target/, browserPack],
  [['-j', '0', '-o', 'neg', 'm1'], 2, /--jobs and TITAN_JOBS require a positive integer/],
  [['-j', '-1', '-o', 'neg', 'm1'], 2, /--jobs and TITAN_JOBS require a positive integer/],
  [['-j', 'abc', '-o', 'neg', 'm1'], 2, /--jobs and TITAN_JOBS require a positive integer/],
  [['--jobs=', '-o', 'neg', 'm1'], 2, /--jobs and TITAN_JOBS require a positive integer/],
  [['-o', 'neg', 'm1'], 2, /--jobs and TITAN_JOBS require a positive integer/, linuxPack, { TITAN_JOBS: '0' }],
  [['-q', '-v', '-o', 'neg', 'm1'], 1, /-q\/--quiet and -v\/--verbose cannot be combined/],
  [['--check-provider', '-j', '2', 'm1.o'], 2, /--check-provider does not accept/],
  [['--check-provider', '-l', 'm', 'm1.o'], 2, /--check-provider does not accept/],
]) {
  const res = run(args, status, pack, extraEnv);
  assert.match(res.stderr, pattern);
}

// 4. Browser-hosted compiler stays sequential with -j 4 (byte-identical to -j 1)
//    and refuses -l / -L without touching TLK2.
const ordinary = await openCompiler(bundle, manifest, lock, resolve(worker));
const inputs = new Map([
  ['/src/m1.titan', 'function v(): integer return 1 end\n'],
  ['/src/m2.titan', 'function v(): integer return 2 end\n'],
  ['/src/m3.titan', 'function v(): integer return 3 end\n'],
  ['/src/sum.titan', 'local a = import "m1"\nlocal b = import "m2"\nlocal c = import "m3"\nfunction main(_: {string}): integer return a.v() + b.v() + c.v() end\n'],
]);
const webJ1 = await ordinary({ pack: resolve(linuxPack), inputs, args: ['-t', 'src', '-j', '1', '--exe', '/out/sum', 'sum'] });
const webJ4 = await ordinary({ pack: resolve(linuxPack), inputs, args: ['-t', 'src', '-j', '4', '--exe', '/out/sum', 'sum'] });
assert(webJ1.get('/out/sum').equals(webJ4.get('/out/sum')), 'browser host -j1 vs -j4 binary mismatch');
await assert.rejects(ordinary({ pack: resolve(linuxPack), inputs, args: ['-t', 'src', '-l', 'm', '--exe', '/out/sum', 'sum'] }),
  { kind: 'returned', status: 1 });
await assert.rejects(ordinary({ pack: resolve(linuxPack), inputs, args: ['-t', 'src', '-L', '/lib', '--exe', '/out/sum', 'sum'] }),
  { kind: 'returned', status: 1 });

console.log('PASS: -j 1/4/TITAN_JOBS parity, real -L/-l ld.bfd/lld + shared + incremental reuse, -q/-v & browser host controls');
