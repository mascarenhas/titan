// End-to-end CLI qualification for ordinary --test / --test-dir / --test-exclude
// builds across Linux and browser (validation + production), plus browser host.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { openCompiler } from './compiler_seed.mjs';

const [
  outRoot, cli, worker, query, linuxVal, browserVal, browserProd, browserSdk, bundle, manifest, lock,
] = process.argv.slice(2);
assert(lock, 'usage: check_test_cli.mjs OUT DRIVER LLVM_WORKER CLANG_QUERY LINUX_VAL BROWSER_VAL BROWSER_PROD BROWSER_SDK BUNDLE MANIFEST LOCK');

mkdirSync(resolve(outRoot), { recursive: true });
const root = mkdtempSync(join(resolve(outRoot), 'test-cli-'));
const tool = resolve(cli);
const bindir = execFileSync('llvm-config', ['--bindir'], { encoding: 'utf8' }).trim();
const clang = join(bindir, 'clang');
const resources = execFileSync(clang, ['-print-resource-dir'], { encoding: 'utf8' }).trim();
const realWasmOpt = process.env.WASM_OPT || 'wasm-opt';
const optLog = join(root, 'wasm-opt.args');
const optWrapper = join(root, 'wasm-opt-wrap.sh');
writeFileSync(optWrapper, `#!/bin/sh\nprintf '%s\\n' "$*" >> "${optLog}"\nexec "${realWasmOpt}" "$@"\n`);
chmodSync(optWrapper, 0o755);

const baseEnv = {
  ...process.env,
  TITAN_CLANG: clang,
  TITAN_CLANG_RESOURCES: resources,
  TITAN_CLANG_WORKER: resolve(query),
  TITAN_LLVM_WORKER: resolve(worker),
  TITAN_BROWSER_SDK: resolve(browserSdk),
  WASM_OPT: optWrapper,
};
delete baseEnv.TITAN_JOBS;

// Minimal binary-provider titan.test matching the public titan.test contract,
// returning count * 2 + tag (tag=0 for binary provider, tag=1 for source override)
// and using a deterministic checksum of executed case order via exit status.
const makeTestApi = tag => `
record Context
  hits: integer
end
record Case
  const full_name: string
  const owner_module: string
  const body: function(Context)
end
function Case.new(full_name: string, owner_module: string, body: function(Context)): Case
  return { full_name = full_name, owner_module = owner_module, body = body }
end
function run(_: {string}, cases: {Case}): integer
  const ctx = Context(0)
  for i = 1, #cases do
    if i > 1 and cases[i - 1].full_name >= cases[i].full_name then return 99 end
    cases[i].body(ctx)
  end
  if #cases == 0 then return ${tag} end
  return #cases + ctx.hits + ${tag}
end
`;

const provSrc = join(root, 'prov-src');
mkdirSync(join(provSrc, 'titan'), { recursive: true });
writeFileSync(join(provSrc, 'titan/test.titan'), makeTestApi(0));
writeFileSync(join(provSrc, 'bin_tests.titan'),
  'local test = import "test"\nfunction test_from_binary(c: test.Context) c.hits = c.hits + 100 end\n');

function runCli(args, expected = 0, pack = linuxVal, extraEnv = {}) {
  const result = spawnSync(tool, ['--target-pack', resolve(pack), ...args],
    { cwd: root, env: { ...baseEnv, ...extraEnv }, encoding: 'utf8' });
  if (result.error) throw result.error;
  assert.equal(result.status, expected, `${args.join(' ')}: ${result.stderr}`);
  return result;
}

async function execProduct(exe, isBrowser, expectedStatus) {
  if (isBrowser) {
    const { default: create } = await import(pathToFileURL(exe));
    const app = create({ requireTrace: true });
    try {
      const res = await app.run([]);
      assert.equal(res.kind, 'returned', Buffer.from(res.bytes).toString());
      assert.equal(res.status, expectedStatus);
      assert.equal(app.trace.state, 'ready');
    } finally { await app.dispose(); }
  } else {
    const res = spawnSync(exe, [], { encoding: 'utf8' });
    if (res.error) throw res.error;
    assert.equal(res.status, expectedStatus, res.stderr);
  }
}

// Build binary providers for Linux and browser (validation + production).
for (const [tag, pack] of [['linux-val', linuxVal], ['browser-val', browserVal], ['browser-prod', browserProd]]) {
  const dir = join(root, 'bin', tag);
  runCli(['-t', provSrc, '-o', dir, 'titan.test'], 0, pack);
  runCli(['-t', provSrc, '--binary-root', dir, '-o', dir, 'bin_tests'], 0, pack);
}

// Author test fixtures.
const src = join(root, 'src');
for (const d of ['suite/folder_test', 'discover/sub', 'override/titan']) mkdirSync(join(src, d), { recursive: true });
writeFileSync(join(src, 'helper.titan'), `
local test = import "test"
local _ = import "bin_tests"
function test_helper(c: test.Context): integer c.hits = c.hits + 1 return 7 end
local function test_private(c: test.Context) c.hits = c.hits + 50 end
function test_wrong_arity() end
function test_generic<|T|>(c: test.Context) c.hits = c.hits + 1 end
record Box end
function Box:test_method(c: test.Context) c.hits = c.hits + 50 end
`);
writeFileSync(join(src, 'suite/folder_test/folder_test.titan'), `
local test = import "test"
local _ = import "helper"
function test_z(c: test.Context) c.hits = c.hits + 1 end
function main(_: {string}): integer return 88 end
`);
writeFileSync(join(src, 'suite/folder_test/extra.titan'), `
function test_a(c: test.Context) c.hits = c.hits + 1 end
`);
writeFileSync(join(src, 'other_main_test.titan'), `
local test = import "test"
function test_m(c: test.Context) c.hits = c.hits + 1 end
function main(_: {string}): integer return 77 end
`);
// 70 cases to exercise >64 registration batch splitting.
const manyLines = ['local test = import "test"'];
for (let i = 1; i <= 70; i++) {
  manyLines.push(`function test_case_${String(i).padStart(2, '0')}(c: test.Context) c.hits = c.hits + 1 end`);
}
writeFileSync(join(src, 'many_test.titan'), manyLines.join('\n') + '\n');
// Empty suite with no import of titan.test at all.
writeFileSync(join(src, 'empty_suite.titan'), 'function plain(): integer return 1 end\n');
// Ordinary app for production program control.
writeFileSync(join(src, 'plain_app.titan'), 'function main(_: {string}): integer return 19 end\n');
// Target-variant discovery fixtures.
writeFileSync(join(src, 'discover/alpha_test.titan'), 'local test = import "test"\nfunction test_alpha(c: test.Context) c.hits = c.hits + 1 end\n');
writeFileSync(join(src, 'discover/beta_test.titan'), 'local test = import "test"\nfunction test_beta(c: test.Context) c.hits = c.hits + 1 end\n');
writeFileSync(join(src, 'discover/sub/plat_test.linux.titan'), 'local test = import "test"\nfunction test_linux(c: test.Context) c.hits = c.hits + 1 end\n');
writeFileSync(join(src, 'discover/sub/plat_test.browser.titan'),
  'local test = import "test"\nfunction test_b1(c: test.Context) c.hits = c.hits + 1 end\nfunction test_b2(c: test.Context) c.hits = c.hits + 1 end\n');

// Clean browser JS asset dir (without any ambient ABI 2 titan.a) for installed-source fallback test.
const cleanWebSdk = join(root, 'clean-web-sdk');
mkdirSync(cleanWebSdk, { recursive: true });
for (const entry of readdirSync(resolve(browserSdk))) {
  if (entry.endsWith('.mjs')) copyFileSync(join(resolve(browserSdk), entry), join(cleanWebSdk, entry));
}
// Reserved shorthand test owner negative.
writeFileSync(join(src, 'math.titan'), 'local test = import "test"\nfunction test_bad(_: test.Context) end\n');
// Source-first override tree.
writeFileSync(join(src, 'override/titan/test.titan'), makeTestApi(3));

for (const [label, pack, binTag, isBrowser] of [
  ['linux-val', linuxVal, 'linux-val', false],
  ['browser-val', browserVal, 'browser-val', true],
]) {
  const binDir = join(root, 'bin', binTag);
  const staticFlags = isBrowser ? [] : ['--static'];
  const ext = isBrowser ? '.mjs' : '';

  // 1. Multi-root + folder + helper + non-void + generic test + ignored user mains + binary provider non-discovery.
  // Cases: helper.test_generic, helper.test_helper, other_main_test.test_m, suite.folder_test.test_a, suite.folder_test.test_z -> 5 cases, 5 hits = 10.
  const multiDir = join(root, `multi-${label}`);
  const multiExe = join(multiDir, `runner${ext}`);
  runCli(['-t', src, '--binary-root', binDir, '--test', ...staticFlags, '-o', multiDir, '--exe', multiExe,
    'suite.folder_test', 'other_main_test'], 0, pack);
  assert(!existsSync(join(multiDir, 'titan/test/runner.o')), 'synthetic runner leaked loose .o');
  await execProduct(multiExe, isBrowser, 10);

  // 2. >64 cases (70 cases + 70 hits = 140) + incremental reuse + -j1 vs -j4 byte parity.
  const manyJ1 = join(root, `many-j1-${label}`);
  const manyJ4 = join(root, `many-j4-${label}`);
  runCli(['-t', src, '--binary-root', binDir, '--test', ...staticFlags, '-j', '1', '-o', manyJ1, 'many_test'], 0, pack);
  runCli(['-t', src, '--binary-root', binDir, '--test', ...staticFlags, '-j', '4', '-o', manyJ4, 'many_test'], 0, pack);
  const defaultExeJ1 = join(manyJ1, `many_test${ext}`);
  const defaultExeJ4 = join(manyJ4, `many_test${ext}`);
  assert(readFileSync(join(manyJ1, 'many_test.o')).equals(readFileSync(join(manyJ4, 'many_test.o'))));
  assert(readFileSync(defaultExeJ1).equals(readFileSync(defaultExeJ4)));
  if (isBrowser) assert(readFileSync(join(manyJ1, 'many_test.wasm')).equals(readFileSync(join(manyJ4, 'many_test.wasm'))));
  await execProduct(defaultExeJ4, isBrowser, 140);

  // Incremental reuse of user .o (no compiled lines, reused many_test).
  const inc = runCli(['-v', '-t', src, '--binary-root', binDir, '--test', '--incremental', ...staticFlags,
    '-o', manyJ4, 'many_test'], 0, pack);
  assert(!/^compiled /m.test(inc.stderr), inc.stderr);
  assert(/^reused many_test$/m.test(inc.stderr), inc.stderr);
  assert(!existsSync(join(manyJ4, 'titan/test/runner.o')));
  await execProduct(defaultExeJ4, isBrowser, 140);

  // 3. Empty suite with zero import of titan.test (returns 0).
  const emptyDir = join(root, `empty-${label}`);
  runCli(['-t', src, '--binary-root', binDir, '--test', ...staticFlags, '-o', emptyDir, 'empty_suite'], 0, pack);
  await execProduct(join(emptyDir, `empty_suite${ext}`), isBrowser, 0);

  // 4. Precedence under --test: authored --tree (tag=3) > binary provider (tag=0) > installed SDK source (tag=5).
  const overDir = join(root, `override-${label}`);
  runCli(['-t', `${src};${join(src, 'override')}`, '--binary-root', binDir, '--test', ...staticFlags,
    '-o', overDir, 'empty_suite'], 0, pack);
  await execProduct(join(overDir, `empty_suite${ext}`), isBrowser, 3);

  const fakeSdk = join(root, `fake-sdk-${label}`);
  mkdirSync(join(fakeSdk, 'lib/titan/0.7/titan'), { recursive: true });
  mkdirSync(join(fakeSdk, 'lib/lua/5.5'), { recursive: true });
  mkdirSync(join(fakeSdk, 'lib/titan/0.6'), { recursive: true });
  const luaSupport = [
    join(dirname(dirname(tool)), 'lib/lua/5.5/titan.so'),
    process.env.TITAN_ROOT ? join(process.env.TITAN_ROOT, 'lib/lua/5.5/titan.so') : '',
  ].find(p => p && existsSync(p));
  if (luaSupport) copyFileSync(luaSupport, join(fakeSdk, 'lib/lua/5.5/titan.so'));
  const stdlibSo = process.env.TITAN_ROOT ? join(process.env.TITAN_ROOT, 'lib/titan/0.6/titan.so') : '';
  if (stdlibSo && existsSync(stdlibSo)) copyFileSync(stdlibSo, join(fakeSdk, 'lib/titan/0.6/titan.so'));
  const fakeSdkEnv = { TITAN_ROOT: fakeSdk, LUA_CPATH_5_5: join(fakeSdk, 'lib/lua/5.5/?.so') };
  writeFileSync(join(fakeSdk, 'lib/titan/0.7/titan/test.titan'), makeTestApi(5));
  const instDir = join(root, `inst-fallback-${label}`);
  runCli(['-t', src, '--binary-root', binDir, '--test', ...staticFlags, '-o', instDir, 'empty_suite'],
    0, pack, fakeSdkEnv);
  await execProduct(join(instDir, `empty_suite${ext}`), isBrowser, 0);

  const instOnly = join(root, `inst-only-${label}`);
  const emptyBin = join(root, `empty-bin-${label}`);
  mkdirSync(emptyBin, { recursive: true });
  runCli(['-t', src, '--binary-root', emptyBin, '--test', ...staticFlags, '-o', instOnly, 'empty_suite'],
    0, pack, { ...fakeSdkEnv, TITAN_PATH_0_7: emptyBin, TITAN_BROWSER_SDK: cleanWebSdk });
  await execProduct(join(instOnly, `empty_suite${ext}`), isBrowser, 5);

  // 5. --test-dir + --test-exclude + target variants + default exe from bytewise-first discovered root.
  // Linux: alpha_test(1) + sub.plat_test(1) = 2 cases + 2 hits = 4 (beta excluded).
  // Browser: alpha_test(1) + sub.plat_test(2) = 3 cases + 3 hits = 6 (beta excluded).
  const discDir = join(root, `disc-${label}`);
  runCli(['-t', src, '--binary-root', binDir, '--test', ...staticFlags, '-o', discDir,
    '--test-dir', join(src, 'discover'), '--test-exclude', 'discover.beta_test'], 0, pack);
  await execProduct(join(discDir, `discover/alpha_test${ext}`), isBrowser, isBrowser ? 6 : 4);

  // Explicit positional root overrides --test-exclude, and becomes roots[1] for default exe.
  const discOver = join(root, `disc-over-${label}`);
  runCli(['-t', src, '--binary-root', binDir, '--test', ...staticFlags, '-o', discOver,
    '--test-dir', join(src, 'discover'), '--test-exclude', 'discover.beta_test', 'discover.beta_test'], 0, pack);
  await execProduct(join(discOver, `discover/beta_test${ext}`), isBrowser, isBrowser ? 8 : 6);

  // 5b. Native --test without -o (source-adjacent default output in cwd) works with binary provider.
  if (!isBrowser) {
    const adjDir = join(root, 'adj-linux');
    mkdirSync(adjDir, { recursive: true });
    const adj = spawnSync(tool, ['--target-pack', resolve(pack), '-t', src, '--binary-root', binDir,
      '--test', '--static', 'empty_suite'], { cwd: adjDir, env: { ...baseEnv, ...fakeSdkEnv }, encoding: 'utf8' });
    if (adj.error) throw adj.error;
    assert.equal(adj.status, 0, adj.stderr);
    assert(existsSync(join(adjDir, 'empty_suite.o')));
    assert(!existsSync(join(adjDir, 'titan/test/runner.o')));
    await execProduct(join(adjDir, 'empty_suite'), false, 0);
  }

  // 6. -c --test compiles objects only, creates no executable and no synthetic runner .o.
  const objDir = join(root, `obj-${label}`);
  runCli(['-t', src, '--binary-root', binDir, '-c', '--test', '-o', objDir,
    '--test-dir', join(src, 'discover'), '--test-exclude', 'discover.beta_test'], 0, pack);
  assert(existsSync(join(objDir, 'discover/alpha_test.o')));
  assert(!existsSync(join(objDir, `discover/alpha_test${ext}`)));
  assert(!existsSync(join(objDir, 'titan/test/runner.o')));
}

// 7. Browser production test image vs production program vs validation test image wasm-opt flags.
const prodBin = join(root, 'bin/browser-prod');
writeFileSync(optLog, '');
const prodProgDir = join(root, 'prod-prog');
runCli(['-t', src, '--binary-root', prodBin, '-o', prodProgDir, '--exe', join(prodProgDir, 'app.mjs'), 'plain_app'], 0, browserProd);
const progOpt = readFileSync(optLog, 'utf8');
assert(progOpt.includes('-O2'), progOpt);
assert(!progOpt.includes('--skip-pass=inlining-optimizing'), progOpt);
assert(!progOpt.includes('--skip-pass=duplicate-function-elimination'), progOpt);
assert(!progOpt.includes('--coalesce-locals'), progOpt);
await execProduct(join(prodProgDir, 'app.mjs'), true, 19);

writeFileSync(optLog, '');
const prodTestDir = join(root, 'prod-test');
runCli(['-t', src, '--binary-root', prodBin, '--test', '-o', prodTestDir, 'suite.folder_test', 'other_main_test'], 0, browserProd);
const prodTestOpt = readFileSync(optLog, 'utf8');
assert(prodTestOpt.includes('-O2'), prodTestOpt);
assert(prodTestOpt.includes('--skip-pass=inlining-optimizing'), prodTestOpt);
assert(prodTestOpt.includes('--skip-pass=duplicate-function-elimination'), prodTestOpt);
await execProduct(join(prodTestDir, 'suite/folder_test__main.mjs'), true, 10);

writeFileSync(optLog, '');
const valTestDir = join(root, 'val-test-check');
const valTest = runCli(['-t', src, '--binary-root', join(root, 'bin/browser-val'), '--test', '-o', valTestDir, 'empty_suite'], 0, browserVal);
const valTestOpt = readFileSync(optLog, 'utf8');
assert(!valTestOpt.includes('-O2'), valTestOpt);
assert(!valTestOpt.includes('--skip-pass='), valTestOpt);
assert(valTestOpt.includes('--coalesce-locals'), valTestOpt);
// Binaryen warns that this pass loses variable locations, which titanc never reads.
assert(!valTest.stderr.includes('DWARF'), valTest.stderr);

// 7b. Authored titan.test as a positional test root stays valid (matching S0),
//     while transitive demand for titan.test.runner via titan.test is refused.
const selfApiDir = join(root, 'self-api');
runCli(['-t', provSrc, '--test', '--static', '-o', selfApiDir, 'titan.test'], 0, linuxVal);
await execProduct(join(selfApiDir, 'titan/test'), false, 0);

const shadowSrc = join(root, 'shadow-src');
mkdirSync(join(shadowSrc, 'titan/test'), { recursive: true });
writeFileSync(join(shadowSrc, 'empty.titan'), 'function plain(): integer return 1 end\n');
writeFileSync(join(shadowSrc, 'titan/test.titan'), 'local _ = import "titan.test.runner"\n');
writeFileSync(join(shadowSrc, 'titan/test/runner.titan'), 'function main(_: {string}): integer return 42 end\n');
const shadowOut = join(root, 'shadow-out');

// 8. Refusals.
for (const [args, status, pattern, pack = linuxVal] of [
  [['-t', src, '--test', '-o', 'neg', 'titan.test.runner'], 1, /reserved by --test/],
  [['-t', shadowSrc, '--test', '-o', shadowOut, 'empty'], 1, /reserved by --test/],
  [['-t', shadowSrc, '--test', '-o', join(root, 'shadow-browser'), 'empty'], 1, /reserved by --test/, browserVal],
  [['-t', src, '--binary-root', join(root, 'bin/linux-val'), '--test', '-o', 'neg', 'math'], 1, /reserved by standard-library import shorthand/],
  [['-t', src, '--test', '--export-lib', 'm', '-o', 'neg', 'empty_suite'], 2, /cannot be combined with --test/],
  [['-t', src, '--test', '--export-framework', 'CoreFoundation', '-o', 'neg', 'empty_suite'], 2, /cannot be combined with --test/],
  [['-t', src, '--test', '--provider-support', 'x.tps', '-o', 'neg', 'empty_suite'], 2, /cannot be combined with --test/],
  [['--check-provider', '--test', 'x.o'], 2, /--check-provider does not accept/],
  [['-t', src, '--test-dir', join(src, 'discover')], 1, /--test-dir and --test-exclude require --test/],
  [['-t', src, '--test', '--test-exclude', 'a', 'empty_suite'], 1, /--test-exclude requires --test-dir/],
  [['-t', src, '--test'], 1, /at least one module name or test directory is required/],
  [['-t', src, '--binary-root', join(root, 'bin/browser-val'), '--test', '-o', 'neg-b', '--exe', 'neg-b/bad', 'empty_suite'], 1, /must end in \.mjs/, browserVal],
]) {
  const res = runCli(args, status, pack);
  assert.match(res.stderr, pattern);
}
assert(!existsSync(join(shadowOut, 'empty')), 'shadowed test build published executable');

// 9. Browser compiler host: validation --test works (zero TLK2 churn), production browser --test refused.
const ordinary = await openCompiler(bundle, manifest, lock, resolve(worker));
const webInputs = new Map([
  ['/src/titan/test.titan', makeTestApi(0)],
  ['/src/sample_test.titan', 'local test = import "test"\nfunction test_one(c: test.Context) c.hits = c.hits + 1 end\n'],
]);
const webOut = await ordinary({
  pack: resolve(browserVal),
  sdk: resolve(browserSdk),
  inputs: webInputs,
  args: ['-t', 'src', '--test', 'sample_test'],
});
const webDir = join(root, 'web-host-out');
mkdirSync(webDir, { recursive: true });
for (const [name, bytes] of webOut) {
  if (name.startsWith('/out/sample_test.')) writeFileSync(join(webDir, name.slice('/out/'.length)), bytes);
}
await execProduct(join(webDir, 'sample_test.mjs'), true, 2);
await assert.rejects(ordinary({
  pack: resolve(browserProd),
  sdk: resolve(browserSdk),
  inputs: webInputs,
  args: ['-t', 'src', '--test', 'sample_test'],
}), { kind: 'returned', status: 1 });

console.log('PASS: --test / --test-dir / --test-exclude native & browser (val + prod skip-pass), empty/batch/source-first/-c/incremental/-j parity & browser host');
