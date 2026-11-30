// `make playground-sdk`'s last check: the bundled compiler, through its
// adapter, opens over its own catalog; checks, describes, completes and emits
// a program; recovers from refused requests; and refuses work once disposed.
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';

const bundle = process.argv[2];
const asset = name => readFile(join(bundle, name)).then(bytes => new Uint8Array(bytes));
const {openCompiler} = await import(pathToFileURL(join(bundle, 'titanc.mjs')).href);
const assets = {wasm: await asset('titanc.wasm'), catalog: await asset('stdlib_catalog.bin'),
  analysisTarget: await asset('analysis-target'), absentModules: await asset('absent-modules')};

// A damaged catalog fails the open itself.
const damaged = assets.catalog.slice();
damaged[damaged.length - 1] ^= 0xff;
await assert.rejects(openCompiler({...assets, catalog: damaged}), /catalog/);

const compiler = await openCompiler(assets);
// Non-ASCII text before every position exercises the UTF-16/UTF-8 conversion.
const main = `local io = import "io"
local moons = import "moons"

function main(args: {string}): integer
  io.print("Titan — ☾ " .. moons.count() .. " neighbours")
  return 0
end
`;
const files = {'main.titan': main, 'moons.titan': 'function count(): integer\n  return 146\nend\n'};
assert.deepEqual(compiler.check(files), []);

const broken = compiler.check({...files, 'moons.titan': 'function count(): integer\n  return "many"\nend\n'});
assert.equal(broken.length, 1);
assert.deepEqual(broken[0].at, {path: 'moons.titan', from: 35, to: 35});
assert.match(broken[0].message, /expected integer but found string/);

const count = main.indexOf('count()');
const hover = compiler.hover(files, {path: 'main.titan', offset: count + 1});
assert.equal(hover.signature, 'count: function (): integer');
assert.deepEqual(hover.at, {path: 'main.titan', from: count, to: count + 5});

const partial = main.replace('io.print(', 'io.pr(');
const completion = compiler.complete({...files, 'main.titan': partial},
  {path: 'main.titan', offset: partial.indexOf('io.pr(') + 5});
assert.ok(completion.items.some(item => item.label === 'print' && item.kind === 'function'));

const importing = main.replace('import "moons"', 'import ""');
const caret = importing.indexOf('""') + 1;
const modules = compiler.complete({...files, 'main.titan': importing}, {path: 'main.titan', offset: caret});
assert.deepEqual(modules.replace, {path: 'main.titan', from: caret, to: caret});
const labels = new Set(modules.items.map(item => item.label));
for (const label of ['moons', 'moons.titan', 'json', 'titan.json', 'io']) assert.ok(labels.has(label), label);
assert.ok(!labels.has('main'));

const emitted = compiler.emit_c(files, '0123456789abcdef'.repeat(4));
assert.deepEqual(emitted.diagnostics, []);
assert.deepEqual(emitted.units, ['main.c', 'moons.c']);
assert.equal(emitted.entry, '.titan-links/main/synthetic/main__entrypoint.c');
assert.ok(emitted.files[emitted.entry].includes('0123456789abcdef'));
assert.ok(!emitted.files['main.c'].includes('titan_source'));

// A unit importing titan.lua retains the filesystem runtime's marker; a pure
// program does not. The bundle carries the storage runtime build_trace embeds.
assert.ok(!emitted.files['main.c'].includes('titan_browser_vfs_linked'));
const storage = compiler.emit_c({'main.titan': 'local lua = import "lua"\n\nfunction main(args: {string}): integer\n' +
  '  local state = lua.new()\n  state:close()\n  return 0\nend\n'}, 'fedcba9876543210'.repeat(4));
assert.deepEqual(storage.diagnostics, []);
assert.ok(storage.files['main.c'].includes('(void)titan_browser_vfs_linked();'));
assert.ok(storage.files['main.c'].includes('(void)titan_browser_process_linked();'));
for (const name of ['titan-browser-vfs.mjs', 'titan-browser-sql.mjs', 'titan-storage-worker.mjs',
  'titan-sqlite3-service.wasm', 'titan-browser-process.mjs', 'titan-browser-thread.mjs']) {
  assert.ok((await asset(name)).length > 0, name);
}

// Exercise the real titanc.mjs -> titanc.wasm -> playground.lua build_trace
// gating path across process, threads, storage, and combined sources.
const enc = new TextEncoder();
const wasmSection = (id, body) => [id, body.length, ...body];
const wasmStr = s => { const b = [...enc.encode(s)]; return [b.length, ...b]; };
const minimalWasm = ({withProcess = false, withThread = false} = {}) => {
  const imps = [];
  if (withProcess) imps.push([...wasmStr('env'), ...wasmStr('titan_browser_process_linked'), 0, 1]);
  if (withThread) imps.push([...wasmStr('env'), ...wasmStr('titan_browser_thread_channel_is_closed'), 0, 2]);
  return new Uint8Array([
    0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
    ...wasmSection(1, [3, 0x60, 0, 0, 0x60, 0, 1, 0x7f, 0x60, 1, 0x7f, 1, 0x7f]),
    ...(imps.length ? wasmSection(2, [imps.length, ...imps.flat()]) : []),
    ...wasmSection(3, [1, 0]),
    ...wasmSection(10, [1, 2, 0, 0x0b]),
    ...wasmSection(0, wasmStr('.debug_line')),
  ]);
};
const factorySrc = await asset('titan-wasm-factory.mjs');
const loaderSrc = await asset('titan-browser.mjs');
const processSrc = await asset('titan-browser-process.mjs');
const threadSrc = await asset('titan-browser-thread.mjs');
const vfsSrc = await asset('titan-browser-vfs.mjs');
const sqlSrc = await asset('titan-browser-sql.mjs');
const workerSrc = await asset('titan-storage-worker.mjs');
const sqliteSrc = await asset('titan-sqlite3-service.wasm');
const smokeId = '0123456789abcdef'.repeat(4);
const plainTrace = compiler.build_trace({linked: minimalWasm(), identity: smokeId,
  factory: factorySrc, loader: loaderSrc, process: processSrc, threads: threadSrc});
assert.deepEqual(plainTrace.companions, {});
assert.ok(!plainTrace.mjs.includes('titanBrowserProcess'));
assert.ok(!plainTrace.mjs.includes('titanBrowserThreads'));
assert.ok(!plainTrace.mjs.includes('moduleUrl'));
// Tag-valued unused storage payloads ("threads" / "process" / "storage") must not collide with section tags (INT-1).
const tagValuedPlain = compiler.build_trace({linked: minimalWasm(), identity: smokeId,
  factory: factorySrc, loader: loaderSrc, vfs: 'threads', sql: '', worker: '', sqlite: ''});
assert.deepEqual(tagValuedPlain.companions, {});
assert.ok(!tagValuedPlain.mjs.includes('titanBrowserStorage'));
assert.ok(!tagValuedPlain.mjs.includes('titanBrowserThreads'));
const tagValuedAll = compiler.build_trace({linked: minimalWasm(), identity: smokeId,
  factory: factorySrc, loader: loaderSrc, vfs: 'process', sql: 'storage', worker: 'threads',
  sqlite: '', process: 'threads', threads: 'storage'});
assert.deepEqual(tagValuedAll.companions, {});
assert.ok(!tagValuedAll.mjs.includes('titanBrowserStorage'));
assert.ok(!tagValuedAll.mjs.includes('titanBrowserProcess'));
assert.ok(!tagValuedAll.mjs.includes('titanBrowserThreads'));
const processWasm = minimalWasm({withProcess: true});
assert.throws(() => compiler.build_trace({linked: processWasm, identity: smokeId,
  factory: factorySrc, loader: loaderSrc}), /browser process runtime/);
const processOnlyTrace = compiler.build_trace({linked: processWasm, identity: smokeId,
  factory: factorySrc, loader: loaderSrc, process: processSrc});
assert.deepEqual(processOnlyTrace.companions, {});
assert.ok(processOnlyTrace.mjs.includes('\nfunction titanBrowserProcess('));
assert.ok(processOnlyTrace.mjs.includes('process: titanBrowserProcess, moduleUrl: import.meta.url'));
assert.ok(!processOnlyTrace.mjs.includes('titanBrowserThreads'));
const threadWasm = minimalWasm({withThread: true});
assert.throws(() => compiler.build_trace({linked: threadWasm, identity: smokeId,
  factory: factorySrc, loader: loaderSrc}), /browser thread runtime/);
const threadOnlyTrace = compiler.build_trace({linked: threadWasm, identity: smokeId,
  factory: factorySrc, loader: loaderSrc, threads: threadSrc});
assert.deepEqual(threadOnlyTrace.companions, {});
assert.ok(threadOnlyTrace.mjs.includes('\nfunction titanBrowserThreads(owner, image)'));
assert.ok(threadOnlyTrace.mjs.includes('threads: titanBrowserThreads, moduleUrl: import.meta.url'));
assert.ok(threadOnlyTrace.mjs.includes('titanBrowserThreads.boot?.(create);\n'));
assert.ok(!threadOnlyTrace.mjs.includes('titanBrowserProcess'));
const bothWasm = minimalWasm({withProcess: true, withThread: true});
const bothTrace = compiler.build_trace({linked: bothWasm, identity: smokeId,
  factory: factorySrc, loader: loaderSrc, process: processSrc, threads: threadSrc});
assert.deepEqual(bothTrace.companions, {});
assert.ok(bothTrace.mjs.includes('\nfunction titanBrowserProcess('));
assert.ok(bothTrace.mjs.includes('\nfunction titanBrowserThreads(owner, image)'));
assert.ok(bothTrace.mjs.includes('process: titanBrowserProcess,\n    threads: titanBrowserThreads, moduleUrl: import.meta.url'));
const allWithStorageArgs = compiler.build_trace({linked: bothWasm, identity: smokeId,
  factory: factorySrc, loader: loaderSrc, vfs: vfsSrc, sql: sqlSrc, worker: workerSrc,
  sqlite: sqliteSrc, process: processSrc, threads: threadSrc});
assert.deepEqual(allWithStorageArgs.companions, {});
assert.ok(allWithStorageArgs.mjs.includes('\nfunction titanBrowserProcess('));
assert.ok(allWithStorageArgs.mjs.includes('\nfunction titanBrowserThreads(owner, image)'));
assert.ok(!allWithStorageArgs.mjs.includes('titanBrowserStorage'));

// Refused requests leave the compiler usable.
assert.throws(() => compiler.check({'../main.titan': ''}), /invalid project path/);
assert.throws(() => compiler.hover(files, {path: 'absent.titan', offset: 0}), TypeError);
assert.throws(() => compiler.check({'main.titan': 7}), TypeError);
// A partial storage tuple is refused before it reaches the compiler, even without vfs.
assert.throws(() => compiler.build_trace({linked: new Uint8Array(), identity: '0'.repeat(64), factory: '',
  loader: '', sql: '', worker: '', sqlite: new Uint8Array()}), TypeError);
// Non-string/bytes process or threads sources are refused before they reach the compiler.
assert.throws(() => compiler.build_trace({linked: new Uint8Array(), identity: '0'.repeat(64), factory: '',
  loader: '', process: 7}), TypeError);
assert.throws(() => compiler.build_trace({linked: new Uint8Array(), identity: '0'.repeat(64), factory: '',
  loader: '', threads: 7}), TypeError);
assert.deepEqual(compiler.check(files), []);

// A second compiler is independent; disposal is idempotent and final.
const second = await openCompiler(assets);
compiler.dispose();
compiler.dispose();
assert.throws(() => compiler.check(files), /disposed/);
assert.deepEqual(second.check(files), []);
second.dispose();
