// End-to-end CLI qualification for --no-uv-bootstrap across standalone
// executables, --test executables, Linux native + Browser JSPI targets,
// CLI conflict refusals, and both native and browser compiler hosts.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { openCompiler } from './compiler_seed.mjs';

const [outRoot, cli, worker, query, linuxPack, browserPack, browserSdk, bundle, manifest, lock] = process.argv.slice(2);
assert(lock, 'usage: check_no_uv_bootstrap.mjs OUT DRIVER LLVM_WORKER CLANG_QUERY LINUX_PACK BROWSER_PACK BROWSER_SDK BUNDLE MANIFEST LOCK');

mkdirSync(resolve(outRoot), { recursive: true });
const root = mkdtempSync(join(resolve(outRoot), 'no-uv-'));
const tool = resolve(cli);
const bindir = execFileSync('llvm-config', ['--bindir'], { encoding: 'utf8' }).trim();
const clang = join(bindir, 'clang');
const resources = execFileSync(clang, ['-print-resource-dir'], { encoding: 'utf8' }).trim();
const systemIncludes = ['/usr/local/include', '/usr/include/x86_64-linux-gnu', '/usr/include'];

const baseEnv = {
  ...process.env,
  TITAN_CLANG: clang,
  TITAN_CLANG_RESOURCES: resources,
  TITAN_CLANG_WORKER: resolve(query),
  TITAN_LLVM_WORKER: resolve(worker),
  TITAN_BROWSER_SDK: resolve(browserSdk),
};

const src = join(root, 'src');
mkdirSync(join(src, 'titan'), { recursive: true });

const bootstrapDecls = `foreign import "lua.h"
foreign import "lauxlib.h"
foreign import "titan/ffi.h"

local function bootstrap_hook_is_installed(): boolean
  local top = ffi.lua_gettop(L)
  defer ffi.lua_settop(L, top)
  ffi.lua_getfield(L, ffi.LUA_REGISTRYINDEX, ffi.TITAN_MAIN_BOOTSTRAP_KEY)
  return ffi.lua_type(L, -1) == ffi.LUA_TFUNCTION
end
`;

const bootstrapInit = `do
  local status = ffi.luaL_loadstring(L, [==[
    return function(_main, _arguments)
      error("synthetic bootstrap invoked")
    end
  ]==])
  if status ~= 0 then raise "could not load synthetic bootstrap" end
  ffi.lua_callk(L, 0, 1, 0, nil)
  ffi.lua_setfield(L, ffi.LUA_REGISTRYINDEX, ffi.TITAN_MAIN_BOOTSTRAP_KEY)
end
`;

const appSource = `${bootstrapDecls}
function main(arguments: {string}): integer
  if not bootstrap_hook_is_installed() then return 34 end
  if #arguments ~= 2 then return 35 end
  if arguments[1] ~= "one" or arguments[2] ~= "two" then return 36 end
  return 37
end

${bootstrapInit}`;

const testApiSource = `record Context end
record Case
  const name: string
  const fn: function(Context)
end
function Case.new(mod: string, name: string, fn: function(Context)): Case
  return { name = mod .. "." .. name, fn = fn }
end
function run(_: {string}, cases: {Case}): integer
  if #cases ~= 1 then return 41 end
  const ctx = Context()
  cases[1].fn(ctx)
  return 0
end
`;

const suiteTestSource = `local t = import "test"
${bootstrapDecls}
function test_direct_bootstrap_bypass(_: t.Context)
  if not bootstrap_hook_is_installed() then raise "missing synthetic bootstrap" end
end

${bootstrapInit}`;

const libSource = 'function helper(): integer return 7 end\n';

writeFileSync(join(src, 'app.titan'), appSource);
writeFileSync(join(src, 'lib.titan'), libSource);
writeFileSync(join(src, 'titan/test.titan'), testApiSource);
writeFileSync(join(src, 'suite_test.titan'), suiteTestSource);

function runCli(args, status, pack = linuxPack) {
  const child = spawnSync(tool, ['--target-pack', resolve(pack), '-t', 'src', ...args], {
    cwd: root,
    env: baseEnv,
    encoding: 'utf8',
  });
  if (child.error) throw child.error;
  assert.equal(child.status, status, `${args.join(' ')}: ${child.stderr || child.stdout}`);
  return child;
}

async function runBrowser(mjsPath, args = []) {
  const { default: create } = await import(`${pathToFileURL(mjsPath).href}?t=${Date.now()}-${Math.random()}`);
  const app = create({ requireTrace: true });
  try {
    const res = await app.run(args);
    assert.equal(app.trace.state, 'ready');
    return res;
  } finally {
    await app.dispose();
  }
}

// 1. Native driver builds standalone app and --test suite on BOTH Linux and Browser targets.
for (const [label, pack, browser] of [['linux', linuxPack, false], ['browser', browserPack, true]]) {
  const ext = browser ? '.mjs' : '';

  // (a) Standalone executable: default triggers synthetic bootstrap; --no-uv-bootstrap bypasses it.
  const defOut = join(root, `${label}-def`);
  const skipOut = join(root, `${label}-skip`);
  const defExe = join(defOut, `app${ext}`);
  const skipExe = join(skipOut, `app${ext}`);
  runCli(['-o', defOut, '--exe', defExe, 'app'], 0, pack);
  runCli(['-o', skipOut, '--exe', skipExe, '--no-uv-bootstrap', 'app'], 0, pack);

  if (browser) {
    const defRes = await runBrowser(defExe, ['one', 'two']);
    assert.notEqual(defRes.kind, 'returned', 'default browser build must invoke synthetic bootstrap');
    assert.match(String(defRes.message || Buffer.from(defRes.bytes || []).toString()), /synthetic bootstrap invoked/);

    const skipRes = await runBrowser(skipExe, ['one', 'two']);
    assert.equal(skipRes.kind, 'returned', JSON.stringify(skipRes));
    assert.equal(skipRes.status, 37);

    // Browser image key & wasm bytes must differ between default and --no-uv-bootstrap.
    assert(!readFileSync(join(defOut, 'app.wasm')).equals(readFileSync(join(skipOut, 'app.wasm'))));
  } else {
    const defRun = spawnSync(defExe, ['one', 'two'], { encoding: 'utf8' });
    assert.notEqual(defRun.status, 0);
    assert.match(defRun.stderr, /synthetic bootstrap invoked/);

    const skipRun = spawnSync(skipExe, ['one', 'two'], { encoding: 'utf8' });
    assert.equal(skipRun.status, 37, skipRun.stderr);
  }

  // (b) --test executable: default triggers bootstrap; --test --no-uv-bootstrap bypasses it.
  const testDefOut = join(root, `${label}-test-def`);
  const testSkipOut = join(root, `${label}-test-skip`);
  const testDefExe = join(testDefOut, `suite${ext}`);
  const testSkipExe = join(testSkipOut, `suite${ext}`);
  runCli(['--test', '-o', testDefOut, '--exe', testDefExe, 'suite_test'], 0, pack);
  runCli(['--test', '--no-uv-bootstrap', '-o', testSkipOut, '--exe', testSkipExe, 'suite_test'], 0, pack);

  if (browser) {
    const tDef = await runBrowser(testDefExe, []);
    assert.notEqual(tDef.kind, 'returned', 'default --test browser build must invoke synthetic bootstrap');
    assert.match(String(tDef.message || Buffer.from(tDef.bytes || []).toString()), /synthetic bootstrap invoked/);

    const tSkip = await runBrowser(testSkipExe, []);
    assert.equal(tSkip.kind, 'returned', JSON.stringify(tSkip));
    assert.equal(tSkip.status, 0);
  } else {
    const tDef = spawnSync(testDefExe, [], { encoding: 'utf8' });
    assert.notEqual(tDef.status, 0);
    assert.match(tDef.stderr, /synthetic bootstrap invoked/);

    const tSkip = spawnSync(testSkipExe, [], { encoding: 'utf8' });
    assert.equal(tSkip.status, 0, tSkip.stderr);
  }
}

// 2. CLI conflict refusals.
for (const [args, status, pattern] of [
  [['-c', '--no-uv-bootstrap', '-o', 'neg', 'app'], 2, /--no-uv-bootstrap cannot be combined with --compile-only/],
  [['-c', '--test', '--no-uv-bootstrap', '-o', 'neg', 'suite_test'], 2, /--no-uv-bootstrap cannot be combined with --compile-only/],
  [['--no-uv-bootstrap', '-o', 'neg-lib', 'lib'], 1, /--no-uv-bootstrap is only valid when compiling a standalone executable/],
  [['--export-lib', 'm', '--no-uv-bootstrap', '-o', 'neg', 'lib'], 2, /--export-lib and --export-framework require a library build/],
  [['--provider-support', 'p.tps', '--no-uv-bootstrap', '-o', 'neg', 'lib'], 2, /--provider-support requires a library build/],
  [['--check-provider', '--no-uv-bootstrap', 'lib.o'], 2, /--check-provider does not accept build or search options/],
  [['--lint', '--no-uv-bootstrap', 'app'], 1, /--lint cannot be combined with --no-uv-bootstrap/],
]) {
  const res = runCli(args, status);
  assert.match(res.stderr, pattern);
}

// 3. Browser compiler host (titanc_runner) builds working --no-uv-bootstrap Linux & Browser images.
const ordinary = await openCompiler(bundle, manifest, lock, resolve(worker));
const vfsInputs = new Map([
  ['/src/app.titan', appSource],
  ['/src/lib.titan', libSource],
  ['/src/titan/test.titan', testApiSource],
  ['/src/suite_test.titan', suiteTestSource],
]);
const queryCfg = { query: resolve(query), clang, resources, systemIncludes };

// (a) Browser compiler -> Linux ELF standalone & --test.
const webLinuxApp = await ordinary({
  pack: resolve(linuxPack),
  inputs: vfsInputs,
  args: ['-t', 'src', '--no-uv-bootstrap', '--exe', '/out/app', 'app'],
  ...queryCfg,
});
const webElf = join(root, 'web-host-app');
writeFileSync(webElf, webLinuxApp.get('/out/app'));
chmodSync(webElf, 0o755);
assert.equal(spawnSync(webElf, ['one', 'two']).status, 37);

const webLinuxTest = await ordinary({
  pack: resolve(linuxPack),
  inputs: vfsInputs,
  args: ['-t', 'src', '--test', '--no-uv-bootstrap', '--exe', '/out/suite', 'suite_test'],
  ...queryCfg,
});
const webTestElf = join(root, 'web-host-suite');
writeFileSync(webTestElf, webLinuxTest.get('/out/suite'));
chmodSync(webTestElf, 0o755);
assert.equal(spawnSync(webTestElf, []).status, 0);

// (b) Browser compiler -> Browser JSPI standalone.
const webBrowserApp = await ordinary({
  pack: resolve(browserPack),
  sdk: resolve(browserSdk),
  inputs: vfsInputs,
  args: ['-t', 'src', '--no-uv-bootstrap', '--exe', '/out/app.mjs', 'app'],
  ...queryCfg,
});
const webOutDir = join(root, 'web-host-browser');
mkdirSync(webOutDir, { recursive: true });
for (const [name, bytes] of webBrowserApp) {
  if (name.startsWith('/out/')) {
    const rel = name.slice(5);
    if (!rel.includes('/')) writeFileSync(join(webOutDir, rel), bytes);
  }
}
const wbRes = await runBrowser(join(webOutDir, 'app.mjs'), ['one', 'two']);
assert.equal(wbRes.kind, 'returned', JSON.stringify(wbRes));
assert.equal(wbRes.status, 37);

// (c) Browser compiler host refuses -c --no-uv-bootstrap and library --no-uv-bootstrap.
await assert.rejects(ordinary({
  pack: resolve(linuxPack), inputs: vfsInputs,
  args: ['-t', 'src', '-c', '--no-uv-bootstrap', 'app'], ...queryCfg,
}), { kind: 'returned', status: 2 });
await assert.rejects(ordinary({
  pack: resolve(linuxPack), inputs: vfsInputs,
  args: ['-t', 'src', '--no-uv-bootstrap', 'lib'], ...queryCfg,
}), { kind: 'returned', status: 1 });

console.log('PASS: --no-uv-bootstrap Linux & Browser standalone + --test bypass, CLI refusals, and browser compiler host');
