// Real C members with identical original basenames. One references the other;
// dropping either during extraction, archive staging or DSO linking is fatal.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { openCompiler, openSeed, providerManifest } from './compiler_seed.mjs';
import { providerSupport } from './provider_support.mjs';

const [output, bin, seed, bundle, manifest, digest, worker, query, sdk, linux, browser] = process.argv.slice(2);
assert(browser, 'usage: check_provider_support.mjs OUT DRIVER S1_IMAGE BUNDLE MANIFEST LOCK WORKER QUERY SDK LINUX_PACK WASM_PACK');
const s1 = await openSeed(resolve(seed), resolve(worker));
const ordinary = await openCompiler(bundle, manifest, digest, resolve(worker));
const tool = resolve(bin);
const clang = join(execFileSync('llvm-config', ['--bindir'], { encoding: 'utf8' }).trim(), 'clang');
const resources = execFileSync(clang, ['-print-resource-dir'], { encoding: 'utf8' }).trim();
const env = { ...process.env, TITAN_LLVM_WORKER: resolve(worker), TITAN_CLANG_WORKER: resolve(query),
  TITAN_CLANG: clang, TITAN_CLANG_RESOURCES: resources, TITAN_BROWSER_SDK: resolve(sdk) };
const failed = { kind: 'returned', status: 1 };
mkdirSync(output, { recursive: true });
for (const selected of [linux, browser]) {
  const pack = resolve(selected);
  const wasm = selected === browser;
  const root = mkdtempSync(join(resolve(output), 'support '));
  const src = join(root, 'src'), included = join(root, 'include'), dir = join(root, 'payload');
  for (const part of [join(src, 'titan'), included, dir, join(root, 'a'), join(root, 'b')]) mkdirSync(part, { recursive: true });
  const object = (part, input) => {
    const file = join(root, part, 'unit.o');
    const compiler = wasm ? join(process.env.WASI_SDK_PATH, 'bin/clang') : clang;
    const flags = wasm ? ['-target', 'wasm32-unknown-wasip1', '-mexception-handling'] : ['-fPIC'];
    execFileSync(compiler, [...flags, '-fvisibility=hidden', '-x', 'c', '-c', '-', '-o', file], { input });
    return file;
  };
  const left = object('a', 'extern int other(void); int answer(void) { return 33 + other(); }');
  const right = object('b', 'int other(void) { return 9; }');
  const raw = join(root, 'both.a');
  execFileSync('llvm-ar', ['qcsD', raw, left, right]);
  const owner = 'titan.peg';
  const archive = join(root, 'lib/titan.a');
  const support = providerSupport(pack, [{ owner, file: raw }]);
  assert.deepEqual(support, providerSupport(pack, [{ owner, file: left }, { owner, file: right }]));
  const provider = join(dir, 'provider.tps');
  const source = new Map([[join(src, 'titan/peg.titan'), 'foreign import "values.h" function read():integer return ffi.answer() as integer end'],
    [join(src, 'titan/extra.titan'), 'function extra():integer return 14 end']]);
  for (const [file, data] of source) writeFileSync(file, data);
  writeFileSync(join(included, 'values.h'), 'int answer(void);\n');
  const inputs = new Map(source);
  for (const [name, data] of support) {
    const file = join(dir, name);
    writeFileSync(file, data);
    inputs.set(file, data);
  }
  const call = (args, status = 0) => {
    const result = spawnSync(tool, ['--target-pack', pack, '-v', ...args], { env, cwd: root, encoding: 'utf8' });
    if (result.error) throw result.error;
    assert.equal(result.status, status, result.stderr);
    return result.stderr;
  };
  const args = ['-t', src, '-I', included, '--provider-support', provider, owner, 'titan.extra'];
  const build = ['--incremental', '-o', 'lib', ...args];
  call(build);
  const bytes = readFileSync(archive);
  assert.match(call(build), /reused titan\.peg/);
  assert(bytes.equals(readFileSync(archive)));
  const modules = ['titan.extra', owner];
  const approved = providerManifest(bytes);
  const request = { pack, inputs, args, query: resolve(query), clang, resources };
  const staged = await s1.provider(request);
  const current = await ordinary.provider(request);
  const { planned, files } = staged;
  assert.deepEqual(current.planned, planned);
  assert(bytes.equals(files.get('/out/titan.a')) && bytes.equals(current.files.get('/out/titan.a')));
  const names = [...planned.keys()];
  assert(names.includes('titan_peg.o') && names.includes('titan_extra.o'));
  assert.deepEqual(names.slice(-2), ['support.titan.peg.1.o', 'support.titan.peg.2.o']);
  for (const name of names.slice(-2)) assert(planned.get(name).equals(support.get(name)));
  const installed = new Map([['/lib/titan.a', bytes]]);
  const audit = { pack, root: '/lib', inputs: installed, planned };
  assert.deepEqual((await s1.inspect({ ...audit, approved })).sort(), modules);
  assert.deepEqual((await ordinary.inspect(audit)).sort(), modules);
  const incomplete = new Map(planned);
  incomplete.delete(names.at(-1));
  await assert.rejects(ordinary.inspect({ ...audit, planned: incomplete }), failed);
  await assert.rejects(ordinary.inspect({ ...audit, planned: new Map([...planned].reverse()) }), failed);
  const changed = new Map(planned);
  const replacement = Buffer.from(changed.get(names.at(-1)));
  replacement[replacement.length - 1] ^= 1;
  changed.set(names.at(-1), replacement);
  await assert.rejects(ordinary.inspect({ ...audit, planned: changed }), failed);
  if (!wasm) {
    installed.set('/lib/titan.so', files.get('/out/titan.so'));
    assert.deepEqual((await ordinary.inspect({ pack, root: '/lib', inputs: installed })).sort(), modules);
  }
  const broken = new Map(inputs);
  broken.set(join(dir, names.at(-1)), replacement);
  await assert.rejects(ordinary.provider({ ...request, inputs: broken }), failed);
  writeFileSync(join(dir, names.at(-1)), replacement);
  assert.match(call(build, 1), /support object changed/);
  assert(bytes.equals(readFileSync(archive)), 'a refused build replaced its previous publication');
  writeFileSync(join(dir, names.at(-1)), support.get(names.at(-1)));
  const mismatched = providerSupport(resolve(wasm ? linux : browser), [{ owner, file: raw }]);
  writeFileSync(provider, mismatched.get('provider.tps'));
  assert.match(call(build, 1), /support target pack mismatch/);
  writeFileSync(provider, support.get('provider.tps'));
  assert.match(call(['-o', 'lib', '-t', src, '--provider-support', provider, 'titan.extra'], 1), /missing support owner/);
  assert.match(call(['-c', ...build], 2), /requires a library build/);
  const app = 'local p=import "peg" function main(_: {string}):integer return p.read() end';
  const consumer = new Map([['/lib/titan.a', bytes], ['/app/main.titan', app]]);
  const exe = wasm ? 'run.mjs' : 'run';
  const products = await ordinary({ pack, inputs: consumer, sdk: wasm && sdk,
    args: ['-t', 'app', '--binary-root', '/lib', '--exe', `/out/${exe}`, ...(wasm ? [] : ['--static']), 'main'] });
  for (const [name, data] of products) if (name.startsWith('/out/run')) {
    writeFileSync(join(root, basename(name)), data, { mode: 0o755 });
  }
  if (wasm) {
    const { default: create } = await import(pathToFileURL(join(root, exe)));
    const image = create({ requireTrace: true });
    try {
      const result = await image.run([]);
      assert.equal(result.kind, 'returned', Buffer.from(result.bytes).toString());
      assert.equal(result.status, 42);
      assert.equal(image.trace.state, 'ready');
    } finally { await image.dispose(); }
  } else {
    assert.equal(spawnSync(join(root, exe), [], { stdio: 'inherit' }).status, 42);
    mkdirSync(join(root, 'app'));
    writeFileSync(join(root, 'app/main.titan'), app);
    call(['-t', 'app', '--binary-root', 'lib', '-o', 'dynamic', '--exe', 'dynamic/run', 'main']);
    const shared = spawnSync(join(root, 'dynamic/run'), [], { stdio: 'inherit', env: { ...env, TITAN_PATH_0_7: join(root, 'lib') } });
    assert.equal(shared.status, 42);
  }
  console.log(`${wasm ? 'browser' : 'linux'}: ${planned.size} exact members, cold/warm native and S1/metered match, source-free exit 42`);
}
