// A real driver, its matching TLE worker, target packs, and Clang query
// service. Each mutation runs incrementally, then independently from empty.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { openSeed } from './compiler_seed.mjs';
import { runCases } from './compiler_cases.mjs';

const [, , output, executable, worker, query, native, browser, seed] = process.argv;
assert(output && executable && worker && query && native && browser && seed,
  'usage: check_compiler_cache.mjs OUT DRIVER LLVM_WORKER CLANG_QUERY LINUX_PACK BROWSER_PACK S1_IMAGE');
const runner = await openSeed(resolve(seed), resolve(worker));
const cli = resolve(executable);
const clang = join(execFileSync('llvm-config', ['--bindir'], { encoding: 'utf8' }).trim(), 'clang');
const resources = execFileSync(clang, ['-print-resource-dir'], { encoding: 'utf8' }).trim();
const root = resolve(output);
mkdirSync(root, { recursive: true });
const text = (path, data) => writeFileSync(path, data);
const symbols = (text, name) => [...text.matchAll(new RegExp(`^${name} (.+)$`, 'gm'))].map(m => m[1]).sort();

let generation = 0;
async function runImage(file, wasm, expected) {
  if (!wasm) {
    const child = spawnSync(file, [], { stdio: 'inherit' });
    assert.equal(child.status, expected, `${file} failed`);
    return;
  }
  const url = pathToFileURL(file);
  url.searchParams.set('generation', String(++generation));
  const { default: create } = await import(url);
  const app = create({ requireTrace: true });
  try {
    const result = await app.run([]);
    assert.equal(result.kind, 'returned', Buffer.from(result.bytes).toString());
    assert.equal(result.status, expected);
    assert.equal(app.trace.state, 'ready');
  } finally { await app.dispose(); }
}

for (const [label, pack] of [['linux', native], ['browser', browser]]) {
  const wasm = label === 'browser';
  const cwd = mkdtempSync(join(root, `${label}-`));
  const prefix = join(cwd, 'installed');
  const sdk = join(prefix, 'lib/titan/0.7');
  const src = join(cwd, 'authored');
  mkdirSync(join(src, 'pkg'), { recursive: true });
  mkdirSync(sdk, { recursive: true });
  // The host was built by 0.6.7, but the resolver under test must see only
  // the miniature 0.7 installation. Do not redirect both SDKs with TITAN_ROOT.
  const env = { ...process.env, TITAN_ROOT: prefix, TITAN_PATH_0_6: join(process.env.TITAN_ROOT, 'lib/titan/0.6'),
    TITAN_LLVM_WORKER: resolve(worker),
    TITAN_CLANG_WORKER: resolve(query), TITAN_CLANG_RESOURCES: resources, TITAN_CLANG: clang,
    TITAN_BROWSER_SDK: join(process.env.TITAN_ROOT, 'lib/titan-browser/0.6') };
  const call = (dir, args, incremental = true, status = 0) => {
    const run = spawnSync(cli, ['-v', '-o', dir, '--target-pack', resolve(pack), '-t', 'authored',
      ...(incremental ? ['--incremental'] : []), ...args], { cwd, env, encoding: 'utf8' });
    if (run.error) throw run.error;
    assert.equal(run.status, status, run.stderr);
    return run.stderr;
  };
  const compare = (left, right, file) => assert.equal(Buffer.compare(readFileSync(join(cwd, left, file)),
    readFileSync(join(cwd, right, file))), 0, `stale or nondeterministic ${file}`);
  const check = (name, compiled, reused, checked) => {
    const args = ['pkg.api'];
    const log = call('library', args);
    assert.deepEqual(symbols(log, 'compiled'), compiled, log);
    assert.deepEqual(symbols(log, 'reused'), reused, log);
    assert.deepEqual(symbols(log, 'checked'), checked, log);
    const clean = `clean-${name}`;
    call(clean, args, false);
    for (const file of ['pkg/api.o', 'pkg/helper.o', 'pkg/api.a']) compare('library', clean, file);
    if (!wasm) compare('library', clean, 'pkg/api.so');
    assert(!existsSync(join(cwd, 'library/exta.o')) && !existsSync(join(cwd, 'library/extb.o')));
    assert(!existsSync(join(sdk, '.titan-build.lock')));
  };
  await runCases(join(root, `cache-${label}.log`), [['cli.cache.test_generic_source_reload', () => {
    const owner = join(src, 'owner.titan');
    const producer = join(src, 'producer.titan');
    const consumer = join(src, 'consumer.titan');
    const api = `interface Show function render(): string end
      record Printer text: string end`;
    const full = `${api}\nlocal function Printer:render(): string return self.text end`;
    const implementation = `local owner = import "owner.titan"
      record Box<|T: owner.Show|> item: T end
      record Application local box: Box<|owner.Printer|> end
      function create(): Application return { box = Box<|owner.Printer|>(owner.Printer("hello")) } end`;
    const ordinary = `local public = import "owner"
      function expose(item: public.Printer): public.Printer return item end`;
    const direct = `local producer = import "producer.titan"
      function answer(): string return producer.create().box.item.text end`;
    const args = ['-c', '--binary-root', 'binaries', 'consumer'];
    const build = (compiled, reused) => {
      const log = call('reload', args);
      assert.deepEqual(symbols(log, 'compiled'), compiled, log);
      assert.deepEqual(symbols(log, 'reused'), reused, log);
    };

    // The elected binary supplies only public evidence. A later .titan
    // edge must replace it with source without upgrading ordinary aliases.
    text(owner, api);
    call('binaries', ['owner'], false);
    text(owner, full);
    text(consumer, ordinary);
    build(['consumer'], []);
    assert(!existsSync(join(cwd, 'reload/owner.o')));
    text(consumer, `${ordinary}\nfunction hidden(p: public.Printer): string return p:render() end`);
    assert.match(call('reload', args, true, 1), /method 'render' not found in type 'owner\.Printer'/);
    text(producer, implementation);
    text(consumer, `${ordinary}\n${direct}`);
    build(['consumer', 'owner', 'producer'], []);
    build([], ['consumer', 'owner', 'producer']);
    text(consumer, `${ordinary}\n${direct.replace('item.text', 'item:render()')}`);
    assert.match(call('reload', args, true, 1), /method 'owner\.Printer:render' is local to module 'owner'/);

    // Restore two retained producers. Outer sees the public owner first;
    // the private constraint belongs to producer's own direct source edge.
    text(join(src, 'outer.titan'), `local owner = import "owner"
      local producer = import "producer.titan"
      function expose(item: owner.Printer): owner.Printer return item end
      record Shell local app: producer.Application end
      function create(): Shell return { app = producer.create() } end`);
    text(consumer, `local outer = import "outer.titan"
      function probe() local app = outer.create() end`);
    build(['consumer', 'outer'], ['owner', 'producer']);
    const all = ['consumer', 'outer', 'owner', 'producer'];
    build([], all);
    call('clean-reload', args, false);
    for (const name of all) compare('reload', 'clean-reload', `${name}.o`);
    text(owner, api);
    assert.match(call('reload', args, true, 1), /does not satisfy constraint 'owner\.Show'/);
    text(owner, `${full}\nfunction added() end`);
    assert.match(call('reload', args, true, 1), /source module 'owner' does not match a compiled interface/);
    text(owner, full);
    text(producer, `${implementation}\nfunction leak(item: Box<|owner.Printer|>) end`);
    assert.match(call('reload', args, true, 1), /public module interface is not recoverable: .*does not satisfy constraint 'owner\.Show'/);
    text(producer, implementation);
    build([], all);
  }]]);

  const packets = join(src, 'packets.titan');
  const create = x => `union Packet<|T|> moved(x:T,text:string) empty() end
function create():Packet<|integer|>
    return Packet<|integer|>.moved{x=${x},text="ready"}
end`;
  const packetArgs = ['-c', 'packets'];
  await runCases(join(root, `analysis-${label}.log`), [
    ['cli.cache.test_invalid_generic_recheck', () => {
      text(packets, create('"wrong"'));
      const analysis = spawnSync(cli, ['--lint', '--target-pack', resolve(pack), '-t', 'authored', 'packets'],
        { cwd, env, encoding: 'utf8' });
      assert.equal(analysis.status, 1, analysis.stderr);
      assert.equal(analysis.stdout, '');
      const failed = call('invalid', packetArgs, true, 1);
      assert.match(failed, /packets\.titan:3:36: .*expected integer but found string/);
      assert.equal(failed, analysis.stderr);
      assert(!existsSync(join(cwd, 'invalid/packets.o')));
      unlinkSync(packets);
      assert.match(call('invalid', packetArgs, true, 1), /source module 'packets' not found/);
      text(packets, create('"wrong"'));
      assert.equal(call('invalid', packetArgs, true, 1), failed);
      text(packets, create(1));
      assert.deepEqual(symbols(call('invalid', packetArgs), 'compiled'), ['packets']);
      assert.deepEqual(symbols(call('invalid', packetArgs), 'reused'), ['packets']);
    }],
    ['cli.cache.test_valid_generic_recheck', () => {
      text(packets, create(1));
      assert.deepEqual(symbols(call('valid', packetArgs), 'compiled'), ['packets']);
      const object = join(cwd, 'valid/packets.o');
      const original = readFileSync(object);
      unlinkSync(packets);
      assert.match(call('valid', packetArgs, true, 1), /source module 'packets' not found/);
      text(packets, create('"wrong"'));
      assert.match(call('valid', packetArgs, true, 1), /expected integer but found string/);
      assert(readFileSync(object).equals(original));
      text(packets, create(2));
      assert.deepEqual(symbols(call('valid', packetArgs), 'compiled'), ['packets']);
      assert(!readFileSync(object).equals(original));
      call('clean-packets', packetArgs, false);
      compare('valid', 'clean-packets', 'packets.o');
    }],
  ]);

  const privateBody = n => `local function local_value(): integer return ${n} end`;
  const helper = (owner, n) => `local data = import '${owner}'\n${privateBody(n)}\nfunction answer(): integer return data.answer() end`;
  const primary = join(src, 'pkg/api.titan');
  const member = join(src, 'pkg/helper.titan');
  const installed = n => `function answer(): integer return ${n} end`;
  text(join(sdk, 'exta.titan'), installed(27));
  text(join(sdk, 'extb.titan'), installed(31));
  text(primary, 'local h = import "pkg.helper" function fetch(): integer return h.answer() end');
  text(member, helper('exta', 7));
  check('first', ['pkg.api', 'pkg.helper'], [], ['exta']);
  const original = readFileSync(join(cwd, 'library/pkg/api.o'));
  text(member, helper('exta', 9));
  check('private', ['pkg.helper'], ['pkg.api'], ['exta']);
  assert(original.equals(readFileSync(join(cwd, 'library/pkg/api.o'))));
  const prior = readFileSync(join(cwd, 'library/pkg/api.a'));
  text(join(sdk, 'exta.titan'), installed(28));
  check('external', [], ['pkg.api', 'pkg.helper'], ['exta']);
  assert(prior.equals(readFileSync(join(cwd, 'library/pkg/api.a'))));
  text(member, helper('extb', 9));
  check('obligation', ['pkg.api', 'pkg.helper'], [], ['extb']);
  assert(!original.equals(readFileSync(join(cwd, 'library/pkg/api.o'))));
  text(member, helper('exta.titan', 9));
  assert.match(call('library', ['pkg.api'], true, 1), /crosses an installed package boundary/);
  assert.match(call('root', ['exta'], true, 1), /not found|authored/);
  assert.deepEqual(readdirSync(sdk).sort(), ['exta.titan', 'extb.titan']);
  const client = join(cwd, 'client');
  mkdirSync(client);
  text(join(client, 'main.titan'), 'local lib = import "pkg.api" function main(args: {string}): integer return lib.fetch() end');
  const destination = wasm ? 'run.mjs' : 'run';
  const command = ['--binary-root', 'library', '--exe', `client-out/${destination}`, ...(wasm ? [] : ['--static']), 'main'];
  const linked = spawnSync(cli, ['--target-pack', resolve(pack), '-v', '-o', 'client-out', '-t', 'client', ...command],
    { cwd, env, encoding: 'utf8' });
  assert.equal(linked.status, 0, linked.stderr);
  assert.deepEqual(symbols(linked.stderr, 'compiled'), ['extb', 'main']);
  await runImage(join(cwd, 'client-out', destination), wasm, 31);
  console.log(`${label}: unchanged public projection, external check-only boundary, folded obligation switch and source-free relink passed`);

  // This host-only header is never an authored or package include. A browser
  // target must not find it, even when the compiler itself runs on Linux.
  const system = join(cwd, 'system include');
  mkdirSync(system);
  text(join(system, 'titan_host_only.h'), 'static inline int host_value(void) { return 41; }\n');
  text(join(src, 'isolated.titan'), 'foreign import "titan_host_only.h"\nfunction read(): integer return ffi.host_value() as integer end');
  env.TITAN_SYSTEM_INCLUDES = system;
  const separated = call('isolation', ['-c', 'isolated'], false, wasm ? 1 : 0);
  if (wasm) assert.match(separated, /titan_host_only.h/);
  else assert.deepEqual(symbols(separated, 'compiled'), ['isolated']);

  // Source-only inline C helpers are reached by body copy only on direct
  // calls. An address-only client keeps the same activated owner across edits.
  const helperSource = fn => `foreign import "sample.h"\nlocal foreign function next_value(): int return ffi.${fn}() end`;
  const systemHeader = wasm ? '#include <stddef.h>\n#include <math.h>\n' : '#include <stddef.h>\n#include <titan_host_only.h>\n';
  text(join(src, 'sample.h'), systemHeader + `static inline int first(void) { return ${wasm ? '41' : 'host_value()'}; }\nstatic inline int other(void) { return 43; }\n`);
  text(join(src, 'owner.titan'), helperSource('first'));
  text(join(src, 'direct.titan'), `local d = import "owner.titan" function main(args: {string}): integer return d.next_value() as integer end`);
  text(join(src, 'address.titan'), `local d = import "owner.titan" function main(args: {string}): integer
    local call: foreign function (): int = d.next_value return call() as integer end`);
  const helperCase = async (owner, phase, value, shouldCompile) => {
    const main = join(cwd, owner, destination);
    const args = ['--exe', main, owner];
    const receipt = call(owner, args);
    assert.deepEqual(symbols(receipt, 'compiled'), shouldCompile ? [owner, 'owner'].sort() : ['owner'], receipt);
    if (!shouldCompile) assert.deepEqual(symbols(receipt, 'reused'), [owner]);
    const clean = `clean-${owner}-${phase}`;
    call(clean, ['--exe', `${clean}/${destination}`, owner], false);
    compare(owner, clean, `${owner}.o`);
    compare(owner, clean, 'owner.o');
    await runImage(main, wasm, value);
    await runImage(join(cwd, clean, destination), wasm, value);
    // Clang opens the same approved host headers. The sealed image receives
    // only the two authored Titan inputs and the selected manifest.
    const inputs = new Map([owner, 'owner'].map(name => {
      const filename = join(src, `${name}.titan`);
      return [filename, readFileSync(filename)];
    }));
    const products = await runner({ pack, inputs, args: ['-t', src, '--exe', `/out/${destination}`, owner],
      sdk: wasm && env.TITAN_BROWSER_SDK, query: resolve(query), clang, resources, systemIncludes: [system] });
    const seedDir = join(cwd, `s1-${owner}-${phase}`);
    mkdirSync(seedDir);
    for (const [name, bytes] of products) {
      const file = basename(name);
      if (file === destination || file.startsWith('run.wasm')) writeFileSync(join(seedDir, file), bytes);
    }
    const binary = join(seedDir, destination);
    if (!wasm) chmodSync(binary, 0o755);
    await runImage(binary, wasm, value);
  };
  for (const name of ['direct', 'address']) await helperCase(name, 'first', 41, true);
  text(join(src, 'owner.titan'), helperSource('other'));
  for (const name of ['direct', 'address']) await helperCase(name, 'other', 43, name === 'direct');
  text(join(src, 'sample.h'), systemHeader + 'static inline int first(void) { return 41; }\nstatic inline int other(void) { return 44; }\n');
  for (const name of ['direct', 'address']) await helperCase(name, 'header', 44, true);
  console.log(`${label}: direct-copy, canonical address and observed C header edits matched clean execution`);
}
