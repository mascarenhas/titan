// node scripts/check_llvm_ffi.mjs OUT [QUERY LLVM NATIVE_PRODUCER BROWSER_PRODUCER]
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { buildLayoutProbe, buildQuery, buildWorker } from './llvm_worker.mjs';
import { createTargetPack } from './target_pack.mjs';
import { reactorToolchain } from './runtime_reactor.mjs';
import { create as createApp } from '../titan-runtime/browser/titan-browser.mjs';
import instantiate from '../titan-runtime/browser/titan-wasm-factory.mjs';

const [output, clangWorker, llvmWorker, nativeProducer, browserProducer] = process.argv.slice(2);
assert(output, 'pass an output directory');
const root = resolve(output);
const cmd = (bin, args) => execFileSync(bin, args, { stdio: 'inherit' });
const text = (bin, args) => execFileSync(bin, args, { encoding: 'utf8' }).trim();
const driver = join(text('llvm-config', ['--bindir']), 'clang');
const query = clangWorker || buildQuery(join(root, 'query'));
const worker = llvmWorker || buildWorker(join(root, 'host'));
const probe = llvmWorker ? undefined : buildLayoutProbe(join(root, 'probe'));
const maxBuffer = (256 << 20) + 4;
const wasi = reactorToolchain(process.env.TITAN_S0_PREFIX, process.env.WASI_SDK_PATH);
const exports = ['titan_browser_trace_identity', 'titan_browser_initialize', 'titan_browser_entry',
  'titan_browser_close', '__stack_pointer', '__stack_low', '__stack_high', 'titan_browser_export_malloc', 'titan_browser_export_free'];
const checks = resolve('spec/compiler/titan/compiler_tests/checker_ffi');
const cases = [
  ['ffi_fixture', resolve('spec/backend'), '', readFileSync('spec/backend/foreign_fixture.titan')],
  ['byte_reader', resolve('spec/backend'), '', `foreign import "ffi_values.h"
    foreign type LocalSharedPtr = SharedSamplePtr
    foreign type LocalSharedArr = SharedSampleArr
    function accept(bytes: owned unsigned char[]): integer
      return bytes[1] as integer
    end
    function accept_alias(bytes: owned Byte[]): integer
      return bytes[1] as integer
    end
    function accept_shared_ptr(v: value): integer
      const p: owned LocalSharedPtr = v
      return p.value as integer
    end
    function accept_shared_arr(v: value): integer
      const a: owned LocalSharedArr = v
      return a[1].value as integer
    end`],
  ['dep', checks, '', `foreign import "./counter.h"
    local foreign function increment(): int return ffi.next_val() end
    local record LocalBox item: integer end
    local function LocalBox:read(): integer return self.item end
    local union LocalToken hidden(integer) empty() end
    union Open local hidden(integer) visible() end
    local hidden_count = 3
    local function secret(n:integer):integer return hidden_count + n end
    function by_owner(): integer return increment() as integer end`],
  ['consumer', checks, 'dep', `local dep = import "dep.titan"
    function main(_: {string}): integer
      local first = dep.increment() as integer
      local second = dep.by_owner()
      return first * 10 + second
    end`],
  ['via_address', checks, 'dep', `local dep = import "dep.titan"
    function main(_: {string}): integer
      local fn: foreign function (): int = dep.increment
      local first = fn() as integer
      local second = dep.by_owner()
      return first * 10 + second
    end`],
  ['collaborator', checks, 'dep', `local dep = import "dep.titan"
    function main(_: {string}): integer
      dep.hidden_count = dep.hidden_count + 1
      local n = dep.LocalBox(21)
      local read = n:read
      local more: integer
      case dep.LocalToken.hidden(7) when hidden(i) then more=i when empty() then more=0 end
      case dep.Open.hidden(11)
      when hidden(i) then return dep.secret(i) + more + read()
      when visible() then return 0 end
    end`],
  ['c_api', checks, '', `foreign function exported(item: int): int return item end`],
  ['headerless', checks, '', `local foreign function nothing(x: int): int return x end
    function main(_: {string}): integer return nothing(39) as integer end`],
];
const publicClient = ['c_client', checks, 'c_api', `local api = import "c_api"
  function main(_: {string}): integer
    local fun: foreign function(int): int = api.exported
    local first = api.exported { item = 17 }
    return first as integer + fun(25) as integer
  end`];
const digest = data => createHash('sha256').update(data).digest();
function binaryInput(manifest, provider) {
  const start = provider.indexOf(Buffer.from('TTMD\x01\x02\x03\x00'));
  assert(start >= 0);
  const size = provider.readUInt32LE(start + 8);
  assert(size >= 48 && start + size <= provider.length);
  const envelope = provider.subarray(start, start + size);
  const marker = envelope.subarray(16,48);
  const sum = createHash('sha256').update(envelope.subarray(0,16)).update(envelope.subarray(48)).digest();
  assert.deepEqual(marker, sum);
  return Buffer.concat([field(manifest), word(1), ...publicClient.map(field), field(envelope), sum, digest(provider)]);
}
function word(n) { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; }
function field(value) { const b = Buffer.from(value); return Buffer.concat([word(b.length), b]); }
function producer(host) {
  const out = join(root, host);
  const browser = host === 'browser';
  const exe = join(out, browser ? 'emit.mjs' : 'emit');
  const args = ['-q', '-t', 'bootstrap/s1;src;spec/backend', ...(browser ? ['-T', 'browser'] : [])];
  cmd('titanc', [...args, '--lint', '--lint-enable=all', '--lint-deny=warnings', '--lint-deny=hints',
    'titan-compiler.llvm', 'titan-compiler.physical', 'ffi_emit']);
  cmd('titanc', [...args, '-j4', '--incremental', '-o', out, '--exe', exe, 'ffi_emit']);
  return exe;
}
const host = nativeProducer || producer('native');
const browser = browserProducer || producer('browser');
const factory = await import(pathToFileURL(browser));
const bundle = await factory.compile();
const invoke = (exe, args, input) => execFileSync(exe, args, { input, maxBuffer, stdio: ['pipe', 'pipe', 'inherit'] });
async function wasm(args, input) {
  const output = [];
  let sent = false;
  const app = factory.default({ ...bundle, requireTrace: true,
    stdin() { if (sent) return null; sent = true; return input; },
    stdout(bytes) { output.push(Buffer.from(bytes)); }, stderr(bytes) { process.stderr.write(bytes); },
    bindings: { 'compiler.llvm': frame => new Uint8Array(invoke(worker, [], frame)),
                'compiler.clang': frame => new Uint8Array(invoke(query, [], frame)) },
  });
  try {
    const run = await app.run(args);
    assert.equal(run.kind, 'returned');
    assert.equal(run.status, 0);
    return Buffer.concat(output);
  } finally { await app.dispose(); }
}
function decode(dir, bytes, modules, jobs) {
  let cursor = 0;
  const take = () => { const n = bytes.readUInt32LE(cursor); cursor += 4; const data = bytes.subarray(cursor, cursor + n);
    assert.equal(data.length, n); cursor += n; return data; };
  for (const [name] of modules) {
    assert.equal(take().toString(), name);
    const object = take(), ir = take().toString(), launcher = take();
    const key = bytes.subarray(cursor, cursor + 32).toString('hex'); cursor += 32;
    const stem = join(dir, name);
    writeFileSync(`${stem}.o`, object);
    writeFileSync(`${stem}.ll`, ir);
    writeFileSync(`${stem}-launcher.o`, launcher);
    jobs.set(name, { object: `${stem}.o`, launcher: `${stem}-launcher.o`, key, ir });
  }
  assert.equal(cursor, bytes.length);
}
function checkIR(jobs) {
  assert.match(jobs.get('consumer').ir, /titan_copy_/);
  assert.match(jobs.get('via_address').ir, /titan_bind_raw_checked/);
  assert.doesNotMatch(jobs.get('consumer').ir, /titan_bind_raw_checked/);
  assert.match(jobs.get('collaborator').ir, /titan_source_member/);
  assert.match(jobs.get('collaborator').ir, /call .*@dep_source_owner\(\)/);
  assert.match(jobs.get('dep').ir, /define hidden .*@dep_source_owner\(\)/);
  assert.match(jobs.get('c_api').ir, /i32 5, i32 0, i32 -1, ptr @"c_api_\\E2\\84\\B3_exported_titan"/);
  assert.doesNotMatch(jobs.get('c_api').ir, /exported_titanentry_|\.titan\.pending\./);
  assert.doesNotMatch(jobs.get('c_client').ir, /titan_copy_|titan_bind_raw_checked/);
  assert.match(jobs.get('c_client').ir, /titan_raw_address/);
}
function nativeLink(dir, jobs) {
  const flags = ['-std=c99', '-Werror', '-Wall', '-Wextra', '-fuse-ld=lld', '-Wl,--gc-sections', '-O2',
    '-DLUA_USE_LINUX', '-D_GNU_SOURCE', '-DTITAN_BUILD_ABI3', `-I${dir}/include/lua`, `-I${dir}/include/runtime`];
  const libs = [`${dir}/lib/titan-runtime.a`, `${dir}/lib/liblua.a`, `${dir}/lib/libbacktrace.a`, '-lm', '-ldl', '-pthread'];
  const client = join(dir, 'client');
  cmd(driver, [...flags, 'spec/backend/ffi_client.c', jobs.get('ffi_fixture').object, jobs.get('byte_reader').object,
    ...libs, '-o', client]);
  cmd(client, []);
  const dso = join(dir, 'copy.so'), authority = join(dir, 'election');
  cmd(driver, [...flags, '-shared', jobs.get('dep').object, ...libs, '-o', dso]);
  cmd(driver, [...flags, 'spec/backend/foreign_owner.c', jobs.get('dep').object, jobs.get('collaborator').object,
    ...libs, '-o', authority]);
  cmd(authority, [dso]);
  const publicEntry = join(dir, 'public-entry');
  cmd(driver, [...flags, 'spec/backend/public_entry.c', jobs.get('c_api').object, ...libs, '-o', publicEntry]);
  cmd(publicEntry, []);
  for (const [name, expected] of [['consumer',11], ['via_address',12], ['collaborator',43], ['headerless',39], ['c_client',42]]) {
    const current = jobs.get(name), exe = join(dir, name);
    const provider = name === 'c_client' ? 'c_api' : 'dep';
    cmd(driver, [...flags, current.launcher, current.object, ...(name === 'headerless' ? [] : [jobs.get(provider).object]), ...libs, '-o', exe]);
    const run = spawnSync(exe, [], {stdio:'inherit'});
    assert.equal(run.status, expected, name);
  }
}
async function browserLink(dir, jobs) {
  const client = join(dir, 'client.o');
  cmd(wasi.cc, [...wasi.flags, '-Wall', '-Wextra', '-Werror', '-DTITAN_BUILD_ABI3', '-c', 'spec/backend/ffi_client.c', '-o', client]);
  const publicEntry = join(dir, 'public-entry.o');
  cmd(wasi.cc, [...wasi.flags, '-Wall', '-Wextra', '-Werror', '-DTITAN_BUILD_ABI3', '-c', 'spec/backend/public_entry.c', '-o', publicEntry]);
  for (const [name, expected] of [['ffi_fixture',37], ['consumer',11], ['via_address',12], ['collaborator',43], ['headerless',39], ['c_client',42]]) {
    const current = jobs.get(name), wasm = join(dir, `${name}.wasm`);
    const extra = name === 'ffi_fixture' ? [client, jobs.get('byte_reader').object, '-Wl,--export=check'] :
      name === 'c_client' ? [publicEntry, jobs.get('c_api').object, '-Wl,--export=check_public_entry'] :
      name === 'headerless' ? [] : [jobs.get('dep').object];
    cmd(wasi.cc, [current.launcher, current.object, ...extra, `${dir}/lib/titan-runtime.a`, `${dir}/lib/liblua.a`,
      '-mexec-model=reactor', '-mexception-handling', '-Wl,--gc-sections,--stack-first,-z,stack-size=1048576,--export-table',
      ...exports.map(name => `-Wl,--export=${name}`), '-lc-printscan-long-double', '-lsetjmp', '-lwasi-emulated-process-clocks', '-o', `${wasm}.in`]);
    cmd(process.env.WASM_OPT || 'wasm-opt', [`${wasm}.in`, '-o', wasm, '--debuginfo', '--stack-check',
      '--enable-exception-handling', '--enable-multivalue', '--enable-bulk-memory', '--enable-mutable-globals',
      '--enable-sign-ext', '--enable-nontrapping-float-to-int', '--enable-reference-types']);
    let context;
    const app = createApp(async bridge => { context = await instantiate(bridge); return context; },
      {wasmModule:await WebAssembly.compile(readFileSync(wasm)), traceBytes:null, requireTrace:false,
       stderr: bytes => { process.stderr.write(bytes); }}, {identity:current.key, wasm});
    try {
      await app.initialize();
      if (name === 'ffi_fixture') assert.equal(context.exports.check(), 0);
      if (name === 'c_client') assert.equal(context.exports.check_public_entry(), 0);
      const result = await app.run([]);
      assert.equal(result.kind, 'returned');
      assert.equal(result.status, expected, name);
    } finally { await app.dispose(); }
  }
}
for (const label of ['linux', 'browser']) {
  for (const profile of ['validation', 'production']) {
    const dir = join(root, `${label}-${profile}`);
    mkdirSync(dir, {recursive:true});
    if (probe) createTargetPack(dir,label,profile,probe);
    const manifest = readFileSync(join(dir,'target.tpk'));
    const input = Buffer.concat([field(manifest), word(cases.length), ...cases.flatMap(row => row.map(field))]);
    const args = [dir, driver, query, text(driver,['-print-resource-dir']), text('llvm-config',['--version']), worker];
    const native = invoke(host,args,input);
    assert.deepEqual(await wasm(args,input), native, `${label} ${profile}: host parity`);
    const jobs = new Map();
    decode(dir, native, cases, jobs);
    const binary = binaryInput(manifest, readFileSync(jobs.get('c_api').object));
    const client = invoke(host, args, binary);
    assert.deepEqual(await wasm(args, binary), client, `${label} ${profile}: source-free raw import`);
    decode(dir, client, [publicClient], jobs);
    checkIR(jobs);
    if (label === 'linux') nativeLink(dir, jobs); else await browserLink(dir, jobs);
    console.log(`${label} ${profile}: ${native.length + client.length} bytes; native/JSPI parity; C and Lua calls, packed + variadic, ` +
                'aliased nonlocal transfer, public raw 42, private binding refusal, direct 11, address 12, collaborator 43, headerless 39');
  }
}
