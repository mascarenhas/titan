// Run from the checkout with a metered ordinary SDK and the immutable S0
// available as TITAN_S0_PREFIX. No compiler sources are used by the Lua client.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { openSeed, providerManifest } from './compiler_seed.mjs';
import { buildLayoutProbe, buildWorker } from './llvm_worker.mjs';
import { createTargetPack } from './target_pack.mjs';

const [, , output, driverPath, seedPath, workerPath, linuxPack, browserPack] = process.argv;
assert(output && ((!driverPath && !seedPath && !workerPath && !linuxPack && !browserPack) ||
  (driverPath && seedPath && workerPath && linuxPack && browserPack)),
  'usage: check_compiler_build.mjs OUT [DRIVER S1_IMAGE LLVM_WORKER LINUX_PACK BROWSER_PACK]');
const root = resolve(output);
const { TITAN_ROOT: sdk, TITAN_S0_PREFIX: s0 } = process.env;
assert(sdk && s0 && sdk !== s0, 'use separate metered and historical SDKs');
const browserSdk = join(sdk, 'lib/titan-browser/0.6');
const run = (file, args, options = {}) => execFileSync(file, args, { stdio: 'inherit', ...options });
const worker = workerPath || buildWorker(join(root, 'host'));
const probe = workerPath ? null : buildLayoutProbe(join(root, 'host'));
function pack(path, name) {
  if (path) return resolve(path);
  const folder = join(root, name);
  createTargetPack(folder, name, 'validation', probe);
  return folder;
}
function compiler(seed) {
  const bin = join(seed ? s0 : sdk, 'bin/titanc');
  const out = join(root, seed ? 'seed' : 'compiler', 'bin');
  const exe = join(out, seed ? 'compiler.mjs' : 'titanc-driver');
  const env = { ...process.env };
  if (seed) {
    delete env.TITAN_ROOT;
    env.PATH = `${s0}/bin:${env.PATH}`;
  }
  const args = ['-q', '-t', `${seed ? 'bootstrap/s1;' : ''}src;tools`, ...(seed ? ['-T', 'browser'] : [])];
  const module = seed ? 'titanc_seed' : 'titanc';
  run(bin, [...args, '--lint', '--lint-enable=all', '--lint-deny=warnings', '--lint-deny=hints',
    'titan-compiler.build', 'titan-compiler.driver', 'titanc_host', 'titanc', ...(seed ? [module] : [])], { env });
  run(bin, [...args, '-j4', '--incremental', '-o', out, '--exe', exe, module], { env });
  return exe;
}
const native = resolve(driverPath || compiler(false));
const seed = resolve(seedPath || compiler(true));
const support = join(dirname(dirname(native)), 'lib/lua/5.5');
if (!existsSync(join(support, 'titan.so'))) {
  assert(!driverPath, 'provided driver needs its support module in the adjacent SDK');
  mkdirSync(support, { recursive: true });
  copyFileSync(join(sdk, 'lib/lua/5.5/titan.so'), join(support, 'titan.so'));
}
mkdirSync(root, { recursive: true });
const workspace = mkdtempSync(join(root, 'products-'));
const calc = 'function adjust(x: integer): integer return x + 7 end';
const other = 'function minus(x: integer): integer return x - 7 end';
const program = 'local calc = import "pkg.calc"\nfunction main(args: {string}): integer return calc.adjust(20) end';
const runner = await openSeed(seed, worker);
const digest = b => createHash('sha256').update(b).digest('hex');
const client = join(workspace, 'provider-client');
function hostCheck(linux, dir) {
  run('clang', ['-std=c11', '-D_GNU_SOURCE', '-DLUA_USE_LINUX', '-DTITAN_BUILD_ABI3', '-Wall', '-Wextra', '-Werror',
    `-I${linux}/include/runtime`, `-I${linux}/include/lua`, '-fuse-ld=lld', 'spec/backend/provider_client.c',
    `${linux}/lib/titan-runtime.a`, `${linux}/lib/liblua.a`, `${linux}/lib/libbacktrace.a`, '-lm', '-ldl', '-pthread', '-o', client]);
  run(client, [], { cwd: workspace, env: { ...process.env, TITAN_PATH_0_7: dir } });
}
async function checkProgram(exe, browser, marker, env) {
  if (browser) {
    const wasm = exe.replace(/\.mjs$/, '.wasm');
    assert(!readFileSync(wasm).includes(marker), 'compiler-only TTMD reached Wasm');
    assert(readFileSync(`${wasm}.trace.gz`).subarray(0, 2).equals(Buffer.from([31, 139])));
    const image = await import(pathToFileURL(exe));
    const instance = image.default({ requireTrace: true });
    try {
      const run = await instance.run(['one', '', 'three']);
      assert.equal(run.kind, 'returned', Buffer.from(run.bytes).toString());
      assert.equal(run.status, 27);
      assert.equal(instance.trace.state, 'ready');
    } finally { await instance.dispose(); }
  } else {
    assert(!readFileSync(exe).includes(marker), 'compiler-only TTMD reached native program');
    assert.equal(spawnSync(exe, ['one', '', 'three'], { stdio: 'inherit', env }).status, 27);
  }
}
for (const [label, dir] of [['linux', pack(linuxPack, 'linux')], ['browser', pack(browserPack, 'browser')]]) {
  const browser = label === 'browser';
  const cwd = join(workspace, label), src = join(cwd, 'src'), lib = join(cwd, 'lib');
  mkdirSync(join(src, 'pkg'), { recursive: true });
  writeFileSync(join(src, 'pkg/calc.titan'), calc);
  writeFileSync(join(src, 'pkg/other.titan'), other);
  const env = { ...process.env, TITAN_LLVM_WORKER: worker, TITAN_BROWSER_SDK: browserSdk };
  const call = (args, status = 0) => {
    const result = spawnSync(native, ['--target-pack', dir, '-t', 'src', '-v', ...args], { cwd, env, encoding: 'utf8' });
    assert.equal(result.status, status, result.stderr);
    return result.stderr;
  };
  const first = ['-o', 'lib', 'pkg.calc', 'pkg.other', 'pkg.calc'];
  const messages = call(['--emit-llvm', ...first]);
  assert.equal(messages.match(/^compiled pkg\./gm)?.length, 2);
  assert.match(readFileSync(join(lib, 'pkg/calc.ll'), 'utf8'), /pkg\.calc\.adjust/);
  const archive = readFileSync(join(lib, 'pkg.a'));
  const checksums = providerManifest(archive);
  assert.equal(checksums.length, 2);
  assert(!archive.includes(Buffer.from('TTMD\x02\x04\x03\x00')));
  const sealed = readFileSync(join(lib, 'pkg/calc.o'));
  assert(sealed.includes(Buffer.from('TTMD\x02\x04\x03\x00')));
  const previous = statSync(join(lib, 'pkg/calc.o'), { bigint: true });
  const hit = call(['--incremental', ...first]);
  assert.equal(hit.match(/^reused pkg\./gm)?.length, 2, hit);
  assert.equal(statSync(join(lib, 'pkg/calc.o'), { bigint: true }).ino, previous.ino);
  assert.deepEqual(readFileSync(join(lib, 'pkg.a')), archive);
  writeFileSync(join(lib, 'pkg/calc.o'), 'broken cache');
  const miss = call(['--incremental', ...first]);
  assert.match(miss, /^compiled pkg\.calc$/m);
  assert.match(miss, /^reused pkg\.other$/m);
  assert.deepEqual(readFileSync(join(lib, 'pkg/calc.o')), sealed);
  // A late failure after primary and archive staging must roll back every
  // earlier rename and leave the collision itself untouched.
  if (!browser) {
    const shared = join(lib, 'pkg.so');
    renameSync(shared, shared + '.saved');
    mkdirSync(shared);
    writeFileSync(join(src, 'pkg/calc.titan'), calc.replace('+ 7', '+ 8'));
    assert.match(call(first, 1), /non-regular output/);
    assert.deepEqual(readFileSync(join(lib, 'pkg.a')), archive);
    assert.deepEqual(readFileSync(join(lib, 'pkg/calc.o')), sealed);
    assert.equal(statSync(shared).isDirectory(), true);
    renameSync(shared, shared + '.dir');
    renameSync(shared + '.saved', shared);
    writeFileSync(join(src, 'pkg/calc.titan'), calc);
  }
  // A failed invocation must not replace an earlier successful provider.
  writeFileSync(join(src, 'pkg/other.titan'), 'x = 1e');
  assert.match(call(first, 1), /number|numeral/i);
  assert.deepEqual(readFileSync(join(lib, 'pkg.a')), archive);
  renameSync(join(src, 'pkg'), join(cwd, 'hidden-provider-source'));
  writeFileSync(join(src, 'app.titan'), program);
  const exe = join(cwd, 'app', browser ? 'run.mjs' : 'run');
  assert.match(call(['-o', 'app', '--exe', join(src, 'app.titan'), 'app', '--binary-root', 'lib'], 1),
    browser ? /must end in .mjs/ : /overlaps an input/);
  assert.equal(readFileSync(join(src, 'app.titan'), 'utf8'), program);
  const application = ['-o', 'app', '--exe', exe, '--binary-root', 'lib', 'app'];
  call(browser ? application : ['--static', ...application]);
  await checkProgram(exe, browser, checksums[0], env);
  if (!browser) {
    hostCheck(dir, lib);
    renameSync(join(lib, 'pkg.a'), join(lib, 'pkg.hidden'));
    call(application);
    await checkProgram(exe, false, checksums[0], { ...env, TITAN_PATH_0_7: lib });
  }
  const inputs = new Map([['/src/pkg/calc.titan', calc], ['/src/pkg/other.titan', other]]);
  const published = await runner({ pack: dir, inputs, args: ['-t', 'src', 'pkg.calc', 'pkg.other'] });
  const seedArchive = published.get('/out/pkg.a');
  assert.equal(digest(seedArchive), digest(archive), 'native and Wasm producers disagree');
  const targetFile = browser ? 'run.mjs' : 'run';
  const consumer = new Map([['/lib/pkg.a', seedArchive], ['/src/app.titan', program]]);
  const args = ['-t', 'src', '--binary-root', '/lib', '--exe', `/out/${targetFile}`, 'app'];
  await assert.rejects(runner({ pack: dir, inputs: consumer, approved: [], args }), { kind: 'returned', status: 1 });
  const built = await runner({ pack: dir, inputs: consumer, approved: providerManifest(seedArchive), args, sdk: browser && browserSdk });
  const destination = join(cwd, 'seed-output');
  mkdirSync(destination);
  for (const [name, bytes] of built) {
    if (!name.startsWith('/out/run')) continue;
    writeFileSync(join(destination, name.slice(5)), bytes, { mode: 0o755 });
  }
  await checkProgram(join(destination, targetFile), browser, checksums[0], env);
  assert(!readdirSync(lib).some(name => name.startsWith('.titan-stage')));
  console.log(`${label}: native/Node S1 providers ${archive.length} bytes ${digest(archive)}, private seal/cache, source-free program exit 27`);
}
