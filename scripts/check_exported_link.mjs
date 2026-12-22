// Linux host qualification: inspect Clang's own driver trace and execute the
// results. No wrapper linker, simulated library or ABI 2 metadata is involved.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { openSeed } from './compiler_seed.mjs';

const [webRoot, cli, worker, query, linux, wasm, seed] = process.argv.slice(2);
assert(webRoot && cli && worker && query && linux && wasm && seed,
  'usage: check_exported_link.mjs OUT DRIVER LLVM_WORKER CLANG_QUERY LINUX_PACK WASM_PACK S1_IMAGE');
mkdirSync(webRoot, { recursive: true });
const root = mkdtempSync(join(resolve(webRoot), 'export streams '));
const tool = resolve(cli), pack = resolve(linux);
const bindir = execFileSync('llvm-config', ['--bindir'], { encoding: 'utf8' }).trim();
const clang = join(bindir, 'clang');
const resources = execFileSync(clang, ['-print-resource-dir'], { encoding: 'utf8' }).trim();
const trace = join(root, 'clang.args');
const lib = join(root, 'native');
mkdirSync(lib);
const src = join(root, 'src');
for (const name of ['aa', 'zz', 'third']) mkdirSync(join(src, name), { recursive: true });
const define = (name, body) => writeFileSync(join(src, name + '.titan'), body);
const nativeLib = (name, ...sources) => {
  const objects = sources.map((input, index) => {
    const object = join(lib, `${name}-${index}.o`);
    execFileSync(clang, ['-x', 'c', '-c', '-fPIC', '-o', object, '-'], { input });
    return object;
  });
  execFileSync(join(bindir, 'llvm-ar'), ['rcsD', join(lib, `lib${name}.a`), ...objects]);
};
nativeLib('pkgfirst', 'int from_c(void) { return 37; }');
nativeLib('pkgsecond', 'int other_c(void) { return 5; }');
const env = { ...process.env, TITAN_CLANG: clang, TITAN_CLANG_RESOURCES: resources,
  TITAN_CLANG_WORKER: resolve(query), TITAN_LLVM_WORKER: resolve(worker), LIBRARY_PATH: lib,
  CC_PRINT_OPTIONS: '1', CC_PRINT_OPTIONS_FILE: trace };
function build(args, expected = 0, destination = pack) {
  writeFileSync(trace, '');
  const run = spawnSync(tool, ['--target-pack', destination, '-v', '-t', src, ...args],
    { cwd: root, env, encoding: 'utf8' });
  if (run.error) throw run.error;
  assert.equal(run.status, expected, run.stderr);
  const log = readFileSync(trace, 'utf8');
  const stream = [...log.matchAll(/"-l(pkg(?:first|second))"/g)].map(m => m[1]);
  return { log, stream, stderr: run.stderr };
}
const first = ['pkgfirst', 'pkgsecond', 'pkgfirst'];
const settings = ['--export-lib', first[0], '--export-lib=pkgsecond', '--export-lib', first[2]];
const output = join(root, 'lib');
writeFileSync(join(src, 'aa', 'symbols.h'), 'int from_c(void);\n');
define('aa/core', 'foreign import "symbols.h"\nfunction value_of():integer return ffi.from_c() as integer end');
define('aa/unused', 'function unused():integer return 1 end');
const api = ['--incremental', '-o', output, ...settings, 'aa.core', 'aa.unused'];
assert.deepEqual(build(api).stream, first);
const once = readFileSync(join(output, 'aa.a'));
assert.match(build(api).stderr, /reused aa\.core/);
assert.deepEqual(readFileSync(join(output, 'aa.a')), once);
const alternate = ['--incremental', '-o', output, '--export-lib', 'pkgfirst', 'aa.core', 'aa.unused'];
assert.match(build(alternate).stderr, /compiled aa\.core/);
assert.notDeepEqual(readFileSync(join(output, 'aa.a')), once);
assert.deepEqual(build(api).stream, first);
assert.deepEqual(readFileSync(join(output, 'aa.a')), once);
// `zz` depends on `aa` despite the opposite bytewise order. `third` has
// the same stream as `zz` but must retain a separate producer identity.
writeFileSync(join(src, 'zz', 'symbols.h'), 'int other_c(void);\n');
define('zz/core', 'local a=import "aa.core" foreign import "symbols.h"\nfunction total():integer return a.value_of()+(ffi.other_c() as integer) end');
define('zz/extra', 'function zero():integer return 0 end');
const second = ['--export-lib', 'pkgsecond'];
assert.deepEqual(build(['-o', output, '--binary-root', output, ...second, 'zz.core', 'zz.extra']).stream, ['pkgsecond']);
define('third/check', 'function zero():integer return 0 end');
assert.deepEqual(build(['-o', output, ...second, 'third.check']).stream, ['pkgsecond']);
const main = 'local z=import "zz.core" local y=import "zz.extra" local t=import "third.check"\n' +
             'function main(_: {string}):integer return z.total()+y.zero()+t.zero() end';
define('app', main);
for (const name of ['aa','zz','third']) renameSync(join(src, name), join(root, `hidden-${name}`));
const program = ['-o', 'client', '--binary-root', output, '--exe', 'client/run', 'app'];
const staticClient = build(['--static', ...program]);
assert.deepEqual(staticClient.stream, ['pkgsecond', 'pkgsecond', ...first]);
assert.match(staticClient.log, /"--start-group"/);
assert.equal(spawnSync(join(root, 'client/run'), []).status, 42);
const dynamic = build(program);
assert.deepEqual(dynamic.stream, []);
assert.equal(spawnSync(join(root, 'client/run'), [], { env: { ...env, TITAN_PATH_0_7: output } }).status, 42);
// zz.a -> mid (source or DSO) -> aa.a. Only one pass over the exported
// C archives can satisfy the reference from pkgsecond into a separate member
// of pkgfirst. LLD's lazy extraction alone would mask the reversed stream.
nativeLib('pkgfirst', 'int from_c(void) { return 37; }', 'int helper_from_first(void) { return 5; }');
nativeLib('pkgsecond', 'extern int helper_from_first(void); int other_c(void) { return helper_from_first(); }');
writeFileSync(join(src, 'mixed.h'), 'int from_c(void); int other_c(void);\n');
define('aa', 'foreign import "mixed.h" function read():integer return ffi.from_c() as integer end');
define('mid', 'local a=import "aa" function read():integer return a.read() end');
define('zz', 'local m=import "mid" foreign import "mixed.h" function total():integer return m.read()+(ffi.other_c() as integer) end');
define('mixed', 'local z=import "zz" function main(_: {string}):integer return z.total() end');
const mixed = join(root, 'intermediaries');
const carrier = ['-o', mixed, '--binary-root', mixed];
build([...carrier, '--export-lib', 'pkgfirst', 'aa']);
build([...carrier, '--export-lib', 'pkgfirst', 'mid']);
build([...carrier, '--export-lib', 'pkgsecond', 'zz']);
for (const name of ['aa.so', 'zz.so', 'mid.a']) renameSync(join(mixed, name), join(root, name + '.saved'));
const previousLinker = env.TITAN_LLD;
env.TITAN_LLD = '/usr/bin/ld.bfd';
for (const [mode, flags] of [['source', ['--static']], ['shared', []]]) {
  const exe = join(root, mode, 'run');
  const linked = build([...flags, '--binary-root', mixed, '-o', mode, '--exe', exe, 'mixed']);
  assert.deepEqual(linked.stream, ['pkgsecond', 'pkgfirst']);
  assert.equal(/^compiled mid$/m.test(linked.stderr), mode === 'source');
  assert.equal(spawnSync(exe, [], { env: { ...env, TITAN_PATH_0_7: mixed } }).status, 42);
}
if (previousLinker === undefined) delete env.TITAN_LLD; else env.TITAN_LLD = previousLinker;
define('bad', 'function value_of():integer return 14 end');
for (const args of [['--export-lib', '../bad'], ['--export-lib', '-evil'], ['--export-lib='],
  ['--export-framework', 'CoreFoundation'], ['--export-lib', 'a'.repeat(65)],
  Array(65).fill('--export-lib=m')]) {
  const bad = build(['-o', 'negative', ...args, 'bad'], 1);
  assert.match(bad.stderr, /exported|link input/i);
}
build(['-c', '--export-lib', 'foo', '-o', 'negative', 'bad'], 2);
build(['--export-lib', 'foo', '-o', 'negative', 'bad'], 1, resolve(wasm));
build(['--export-lib', 'foo', '-o', 'negative', '--binary-root', output, 'app'], 1);
// A certified hit has to match its public test declarations, including
// unrestricted results but excluding private and wrong-signature functions.
mkdirSync(join(src, 'titan'));
define('titan/test', 'record Context name:string end');
define('cases', `local test=import \"test\"
  function test_z(_:test.Context):integer return 1 end
  local function test_x(_:test.Context) end
  function test_a(_:test.Context) end
  function test_y() end`);
const scan = ['--incremental', '-c', '-o', 'tests', 'cases'];
assert.match(build(scan).stderr, /compiled cases/);
assert.match(build(scan).stderr, /reused cases/);
// The sealed compiler uses its typed link host, not a guest command line.
const runSeed = await openSeed(resolve(seed), resolve(worker));
const request = { pack, inputs: new Map([['/src/bad.titan', Buffer.from('function value_of():integer return 14 end')]]),
  args: ['-t', '/src', ...settings, 'bad'] };
const saved = process.env.LIBRARY_PATH;
process.env.LIBRARY_PATH = lib;
let images;
try { images = await runSeed(request); }
finally { if (saved === undefined) delete process.env.LIBRARY_PATH; else process.env.LIBRARY_PATH = saved; }
assert(images.has('/out/bad.a') && images.has('/out/bad.so'));
console.log('PASS: repeated groups, source and shared intermediaries under ld.bfd, static/shared execution, seed and target policy');
