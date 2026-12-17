// From the checkout: node scripts/check_llvm_emission.mjs OUTPUT_DIR
// The first job compiles a provider; the second sees only its newly emitted,
// independently hashed public envelope. No shared-cache input is admitted.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { create as createApp } from '../titan-runtime/browser/titan-browser.mjs';
import instantiate from '../titan-runtime/browser/titan-wasm-factory.mjs';
import { buildWorker, buildLayoutProbe } from './llvm_worker.mjs';
import { createTargetPack } from './target_pack.mjs';
import { reactorToolchain } from './runtime_reactor.mjs';

const root = resolve(process.argv[2]);
const { TITAN_S0_PREFIX: sdk, WASI_SDK_PATH: wasi } = process.env;
const toolchain = reactorToolchain(sdk, wasi);
const maxBuffer = (256 << 20) + 4;
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
// The envelope's independent checksum is unique to this public interface and
// is never a runtime key. Check these actual bytes, not a symbol-table name.
function publicEnvelope(object) {
  const start = object.indexOf(Buffer.from('TTMD\x01\x02\x03\x00'));
  assert(start >= 0);
  const end = start + object.readUInt32LE(start + 8);
  assert(end <= object.length && end > start + 48);
  const marker = object.subarray(start + 16, start + 48);
  const sum = createHash('sha256').update(object.subarray(start, start + 16))
    .update(object.subarray(start + 48, end)).digest();
  assert.deepEqual(sum, marker);
  assert.equal(object.indexOf(marker, start + 48), -1, 'public metadata duplicated');
  return { marker, envelope: object.subarray(start, end) };
}
const source = readFileSync('spec/backend/fixture.titan');
const consumer = Buffer.from(`local calc = import "fixture"
function decode(token: calc.Token): integer
  case token
  when label(text,n) then return n + #text
  when lit(n) then return n
  when empty() then return 0
  else return 9 end
end
function increment(n: integer): integer return n + 1 end
function score(c: calc.Cell): integer return c.count end
function main(args: {string}): integer
  -- Owned metatable slots are discovered after the import plan. They must
  -- not overwrite the payload bindings for calls, globals or nominal shapes.
  local bytes: owned unsigned char[] = foreign unsigned char.new_array(3)
  local ints: owned int[] = foreign int.new_array(2)
  if calc.byte_count(bytes) ~= 3 or #ints ~= 2 then return 91 end
  local hidden = calc.hidden("abc", 20)
  local cell = calc.Cell("def", 2)
  local copy: calc.Cell = { text = cell.text, count = hidden.count }
  cell.count = score(copy)
  local n = decode(calc.Token.label("abc", 5))
  local secret = decode(calc.Token.make(30))
  local instance = calc.Offset.fixed()
  local bound = instance:add
  instance:tune(1)
  local method = bound(0)
  local generic = calc.identity(calc.Crate(19):get())
  calc.current = calc.current + 1
  local wrapper:calc.View = calc.Row("other", 6)
  local read = wrapper:read
  local v:calc.Counter = calc.Row("same-name", 7)
  local n0 = calc.Counter + v:read(1)
  local back = wrapper as calc.Row
  return increment(calc.adjust(cell.count)) + #calc.label(copy) - #hidden.text + n + secret + method + generic + read(7) + calc.state() + n0 + back.n - 180
end
`);
const word = n => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
const field = b => Buffer.concat([word(b.length), b]);
const cmd = (bin, args) => execFileSync(bin, args, { stdio: 'inherit' });
const exports = ['titan_browser_trace_identity', 'titan_browser_initialize', 'titan_browser_entry',
  'titan_browser_close', '__stack_pointer', '__stack_low', '__stack_high', 'titan_browser_export_malloc', 'titan_browser_export_free'];

function producer(kind) {
  const browser = kind === 'browser';
  const out = join(root, kind);
  const exe = join(out, browser ? 'emit.mjs' : 'emit');
  const args = ['-q', '-t', 'bootstrap/s1;src;spec/backend', ...(browser ? ['-T', 'browser'] : [])];
  cmd('titanc', [...args, '--lint', '--lint-enable=all', '--lint-deny=warnings', '--lint-deny=hints',
    'titan-compiler.llvm', 'titan-compiler.backend', 'emit_check']);
  cmd('titanc', [...args, '-j4', '--incremental', '-o', out, '--exe', exe, 'emit_check']);
  return exe;
}

function transcript(bytes) {
  let at = 0;
  function take() {
    const size = bytes.readUInt32LE(at);
    at += 4;
    const data = bytes.subarray(at, at + size);
    assert.equal(data.length, size);
    at += size;
    return data;
  }
  const object = take(), launcher = take(), ir = take().toString();
  assert.equal(bytes.length - at, 32);
  return { object, launcher, ir, identity: bytes.subarray(at).toString('hex') };
}

async function browserProduce(create, bundle, worker, input, name) {
  const output = [];
  let claims = 0, used = false;
  const instance = create({ ...bundle, requireTrace: true,
    stdin: () => { if (used) return null; used = true; return input; },
    stdout: bytes => { output.push(Buffer.from(bytes)); }, stderr: bytes => { process.stderr.write(bytes); },
    bindings: { 'compiler.llvm': bytes => {
      assert(bytes instanceof Uint8Array);
      claims++;
      return new Uint8Array(execFileSync(worker, [], { input: bytes, maxBuffer }));
    } },
  });
  try {
    const run = await instance.run(['not-an-executable', name]);
    assert.equal(run.kind, 'returned');
    assert.equal(run.status, 0);
    assert.equal(claims, 3, 'worker called on cancellation, a target mismatch or a closed emitter');
    return Buffer.concat(output);
  } finally { await instance.dispose(); }
}

function linkNative(dir, provider, launcher, marker, imported) {
  const client = join(dir, 'client'), program = join(dir, 'program');
  const flags = ['-std=c99', '-Wall', '-Wextra', '-Werror', '-fuse-ld=lld', '-Wl,--gc-sections',
    '-D_GNU_SOURCE', '-DLUA_USE_LINUX', '-DTITAN_BUILD_ABI3', `-I${dir}/include/runtime`, `-I${dir}/include/lua`];
  const libs = [provider, `${dir}/lib/titan-runtime.a`, `${dir}/lib/liblua.a`,
    `${dir}/lib/libbacktrace.a`, '-lm', '-ldl', '-pthread'];
  cmd('clang', [...flags, '-O2', 'spec/backend/emit_client.c', 'spec/backend/emit_protection.c', ...libs, '-o', client]);
  cmd(client, []);
  cmd('clang', [...flags, launcher, ...imported, ...libs, '-o', program]);
  assert(readFileSync(client).includes(marker));
  assert(!readFileSync(program).includes(marker), 'native program retained compiler metadata');
  const run = spawnSync(program, ['one', '', 'three with spaces'], { stdio: 'inherit' });
  assert.equal(run.status, imported.length ? 14 : 63);
}

async function linkBrowser(dir, provider, launcher, identity, marker, imported) {
  const { cc, flags } = toolchain;
  const clients = ['emit_client', 'emit_protection'].map(name => {
    const object = join(dir, `${name}.o`);
    cmd(cc, [...flags, '-DTITAN_BUILD_ABI3', '-Wall', '-Wextra', '-Werror', '-c', `spec/backend/${name}.c`, '-o', object]);
    return object;
  });
  for (const test of [true, false]) {
    const wasm = join(dir, test ? 'with-client.wasm' : 'program.wasm');
    cmd(cc, [launcher, ...imported, ...(test ? [...clients, '-Wl,--export=check'] : []), provider,
      `${dir}/lib/titan-runtime.a`, `${dir}/lib/liblua.a`, '-mexec-model=reactor', '-mexception-handling',
      '-Wl,--gc-sections,--stack-first,-z,stack-size=1048576,--export-table',
      ...exports.map(name => `-Wl,--export=${name}`),
      '-lc-printscan-long-double', '-lsetjmp', '-lwasi-emulated-process-clocks', '-o', `${wasm}.in`]);
    assert.equal(readFileSync(`${wasm}.in`).includes(marker), test);
    cmd(process.env.WASM_OPT || 'wasm-opt', [`${wasm}.in`, '-o', wasm, '--debuginfo', '--stack-check',
      '--enable-exception-handling', '--enable-multivalue', '--enable-bulk-memory', '--enable-mutable-globals',
      '--enable-sign-ext', '--enable-nontrapping-float-to-int', '--enable-reference-types']);
    const bytes = readFileSync(wasm);
    assert.equal(bytes.includes(marker), test, 'wrong TTMD retention after Binaryen');
    let context, continuations;
    const image = createApp(async bridge => {
      context = await instantiate(bridge);
      continuations = bridge.backend;
      return context;
    },
      { wasmModule: await WebAssembly.compile(bytes), traceBytes: null, requireTrace: false,
        stderr: bytes => { process.stderr.write(bytes); } }, { identity, wasm });
    try {
      await image.initialize();
      assert.equal(typeof context.exports.titan_browser_invoke, 'function');
      assert.equal(typeof context.exports.titan_browser_release_callable, 'function');
      assert.equal(typeof context.exports.titan_browser_call_sync, 'function');
      assert.equal(context.exports.titan_browser_initialize_thread, undefined);
      assert.equal(context.exports.titan_browser_thread_entry, undefined);
      assert.equal(context.exports.titan_browser_release_callable(0, 0, 0), 3);
      assert.equal(context.exports.titan_browser_call_sync(0, 0, 0, 0), 3);
      // The client can park/resume a real minicoro through JSPI.
      if (test) {
        const check = WebAssembly.promising(context.exports.check);
        assert.equal(await continuations.enter(check, 0n, 0), 0);
        assert.equal(continuations.hasParkedContexts(), false);
      }
      const run = await image.run(test ? [] : ['one', '', '\0three']);
      assert.equal(run.status, imported.length ? 14 : 63);
      assert.equal(run.kind, 'returned');
      await assert.rejects(image.run([]), { code: 'TITAN_BROWSER_STATE' });
    } finally { await image.dispose(); }
  }
}

export async function checkEmission(native, image, worker, buildPack) {
  const { default: create, compile } = await import(pathToFileURL(image));
  const bundle = await compile();
  for (const label of ['linux', 'browser']) {
    let key;
    for (const profile of ['validation', 'production']) {
      const dir = join(root, `${label}-${profile}`);
      buildPack(dir, label, profile);
      const manifest = readFileSync(join(dir, 'target.tpk'));
      if (key) assert.deepEqual(key, manifest.subarray(4, 36), 'profile entered compatibility key');
      key = manifest.subarray(4, 36);
      const input = Buffer.concat([field(manifest), field(source)]);
      const result = execFileSync(native, [worker], { input, maxBuffer });
      const browserResult = await browserProduce(create, bundle, worker, input, 'fixture');
      assert.deepEqual(browserResult, result, 'different native/Node object, IR, launcher or key');
      const { object, launcher, ir, identity } = transcript(result);
      assert.match(ir, /!DISubprogram\(name: "fixture.adjust"/);
      assert.match(ir, /!DISubprogram\(name: "fixture\.View:read", linkageName: "[^"]+View\.read_titan"/);
      assert.match(ir, /call .*@titan_interface_method\(/);
      assert.match(ir, /call .*@titan_interface_witness\(/);
      assert.match(ir, /call .*@titan_transfer_restore_bound\(/);
      assert.match(ir, /call .*@titan_transfer_restore_adapter\(/);
      assert.match(ir, /call .*@titan_lambda_project\(/);
      assert.match(ir, /call .*@titan_lambda_restore\(/);
      assert.match(ir, /!DISubprogram\(name: "<immediate>"/);
      assert.match(ir, /!DILocation\([^\n]+inlinedAt:/);
      assert.match(ir, /!DISubprogram\(name: "fixture\.ordered", linkageName: "[^"]+_titan__protected_2"/);
      assert.match(ir, /define internal .*@".*ordered_titan__protected_1".*\(ptr/);
      assert.match(ir, /"disable-tail-calls"="true"/);
      assert.match(ir, /call .*@titan_protect_close\(/);
      assert.match(ir, /call .*@titan_protect_snapshot\(/);
      assert.match(ir, /call .*@titan_unwind_close\(/);
      assert.match(ir, /!DILocation\(line: \d+, column: \d+/);
      if (profile === 'validation') assert.match(ir, /phi i64/);
      const { marker, envelope } = publicEnvelope(object);
      assert(!launcher.includes(marker));
      const provider = join(dir, 'fixture.o'), main = join(dir, 'launcher.o');
      writeFileSync(provider, object);
      writeFileSync(main, launcher);
      writeFileSync(join(dir, 'fixture.ll'), ir);
      const dwarf = execFileSync('llvm-dwarfdump', ['--debug-info', '--debug-line', provider], {maxBuffer}).toString();
      assert.match(dwarf, /fixture\.titan/);
      assert.match(dwarf, /fixture\.adjust/);
      assert.match(dwarf, /ordered_titan__protected_2/);
      if (label === 'linux') linkNative(dir, provider, main, marker, []);
      else await linkBrowser(dir, provider, main, identity, marker, []);

      const request = Buffer.concat([field(manifest), field(consumer), field(envelope), marker]);
      const second = execFileSync(native, [worker, 'demo.client'], { input: request, maxBuffer });
      assert.deepEqual(await browserProduce(create, bundle, worker, request, 'demo.client'), second);
      const imported = transcript(second);
      assert.match(imported.ir, /@titan_runtime_import[(]/);
      assert.match(imported.ir, /call i64 %[0-9]+[(]ptr [^,]+, ptr [^,]+, ptr null, i64 /);
      assert.match(imported.ir, /@titan_value_payload[(]/);
      const consumerObject = join(dir, 'consumer.o'), consumerLauncher = join(dir, 'consumer-launcher.o');
      writeFileSync(consumerObject, imported.object);
      writeFileSync(consumerLauncher, imported.launcher);
      const consumerWire = publicEnvelope(imported.object);
      if (label === 'linux') linkNative(dir, provider, consumerLauncher, marker, [consumerObject]);
      else await linkBrowser(dir, provider, consumerLauncher, imported.identity, marker, [consumerObject]);
      const final = readFileSync(join(dir, label === 'linux' ? 'program' : 'program.wasm'));
      assert(!final.includes(consumerWire.marker), 'program retained the consumer metadata');
      console.log(`${label} ${profile}: ${object.length} B ${hash(object)}; native/Node parity, DWARF, Lua/strict, ` +
                  'union tags, Interface snapshots and dispatch, generic guards and callable transfer, ' +
                  'protected returns, OOM, replacement, abandonment, binary import and section GC');
    }
  }
}

if (import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  mkdirSync(root, { recursive: true });
  const worker = buildWorker(join(root, 'host'));
  const probe = buildLayoutProbe(join(root, 'host'));
  await checkEmission(producer('native'), producer('browser'), worker, (dir, label, profile) => {
    createTargetPack(dir, label, profile, probe);
  });
}
