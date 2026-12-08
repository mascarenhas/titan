// `make playground-sdk`'s last check: the bundled compiler, through its
// adapter, opens over its own catalog; checks, describes, completes and emits
// a program; recovers from refused requests; and refuses work once disposed.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {access, readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {gunzipSync} from 'node:zlib';
const bundle = process.argv[2];
const asset = name => readFile(join(bundle, name)).then(bytes => new Uint8Array(bytes));
const {openCompiler} = await import(pathToFileURL(join(bundle, 'titanc.mjs')).href);
const assets = {wasm: await asset('titanc.wasm'), catalog: await asset('stdlib_catalog.bin'),
  analysisTarget: await asset('analysis-target'), absentModules: await asset('absent-modules')};

// Canonical titan.a.gz replaces raw titan.a, stays under 25 MiB, uses a
// normalized RFC 1952 header, and binds its decoded SHA-256 to link-plan.json
// and analysis-target.
await assert.rejects(access(join(bundle, 'titan.a')));
await assert.rejects(access(join(bundle, '.titan.a.gz.stage')));
const providerGz = await asset('titan.a.gz');
assert.ok(providerGz.length > 0 && providerGz.length < 25 * 1024 * 1024);
assert.equal(providerGz[0], 0x1f);
assert.equal(providerGz[1], 0x8b);
assert.equal(providerGz[2], 8);
assert.equal(providerGz[3], 0);
assert.deepEqual([...providerGz.subarray(4, 8)], [0, 0, 0, 0]);
assert.equal(providerGz[9], 0xff);
const providerRaw = gunzipSync(providerGz);
const providerSha = createHash('sha256').update(providerRaw).digest('hex');
const linkPlan = JSON.parse(new TextDecoder().decode(await asset('link-plan.json')));
assert.deepEqual(linkPlan.provider_archive, {
  path: 'titan.a.gz', encoding: 'gzip', bytes: providerRaw.length, sha256: providerSha,
});
assert.deepEqual(linkPlan.providers, [
  {name: 'titan.a', path: 'titan.a.gz', encoding: 'gzip', bytes: providerRaw.length, sha256: providerSha},
]);
assert.ok(Buffer.from(assets.analysisTarget).includes(Buffer.from(providerSha, 'utf8')));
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
assert.deepEqual(compiler.generate_dts(files), {
  files: {},
  bindings: {},
  combined_bindings: null,
  imports: [],
  requested_roots: [],
  requested_global_anchors: [],
  diagnostics: [],
});

const broken = compiler.check({...files, 'moons.titan': 'function count(): integer\n  return "many"\nend\n'});
assert.equal(broken.length, 1);
assert.deepEqual(broken[0].at, {path: 'moons.titan', from: 35, to: 35});
assert.match(broken[0].message, /expected integer but found string/);
// Exercise definite-assignment analysis packed into titanc.wasm (PR #464).
assert.deepEqual(compiler.check({'main.titan':
  'function pick(flag: boolean): integer\n  local x: integer\n  if flag then x = 1 else x = 2 end\n  return x\nend\n' +
  'function main(_args: {string}): integer\n  return pick(true)\nend\n'}), []);
const unassigned = compiler.check({'main.titan':
  'function pick(flag: boolean): integer\n  local x: integer\n  if flag then x = 1 end\n  return x\nend\n'});
assert.equal(unassigned.length, 1);
assert.match(unassigned[0].message, /may be uninitialized when used/);

const count = main.indexOf('count()');
const hover = compiler.hover(files, {path: 'main.titan', offset: count + 1});
assert.equal(hover.signature, 'moons.count(): integer');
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
assert.deepEqual(emitted.providers, [{name: 'titan.a', archiveSha256: providerSha}]);

// Exercise Tier-1 virtual .d.ts compilation through generate_dts, check,
// hover, complete, and emit_c (including cursor inside .d.ts returning null
// and broken .d.ts diagnostics mapped to UTF-16 editor offsets).
const dtsDom = `/** A browser widget handle. */
interface Widget {
  readonly title: string;
  /** Compute a greeting for the given name. */
  greet(name: string): string;
}
/** @titan-root roots.widget */
declare const widget: Widget;
`;
const dtsScene = `import * as THREE from "three";
declare namespace THREE {
  class Scene {
    constructor();
  }
}
`;
const dtsMain = `local dom = import "dom"

function main(_args: {string}): integer
  const w = dom.widget()
  defer w:close()
  const msg = w:greet("Titan")
  if #msg == 0 then return 1 end
  return 0
end
`;
const dtsFiles = {'dom.d.ts': dtsDom, 'scene.d.ts': dtsScene, 'main.titan': dtsMain};
const dtsGen = compiler.generate_dts(dtsFiles);
assert.deepEqual(dtsGen.diagnostics, []);
assert.ok(typeof dtsGen.files['dom.browser.titan'] === 'string' && dtsGen.files['dom.browser.titan'].includes('record Widget'));
assert.ok(typeof dtsGen.bindings['dom.bindings.mjs'] === 'string' && dtsGen.bindings['dom.bindings.mjs'].includes('createGenerated'));
assert.ok(typeof dtsGen.combined_bindings === 'string' && dtsGen.combined_bindings.includes('composeBindings'));
assert.deepEqual(dtsGen.imports, ['three']);
assert.ok(Array.isArray(dtsGen.requested_roots) && dtsGen.requested_roots.some(r => r === 'widget' || r === 'roots.widget'));
assert.ok(dtsGen.requested_global_anchors.includes('Widget'));
assert.deepEqual(compiler.check(dtsFiles), []);

const greetAt = dtsMain.indexOf('greet("Titan")');
const dtsHover = compiler.hover(dtsFiles, {path: 'main.titan', offset: greetAt + 1});
assert.equal(dtsHover && dtsHover.signature, 'dom.Widget:greet(name: string): string');
assert.ok(dtsHover.summary && dtsHover.summary.includes('Compute a greeting'));
assert.ok(dtsHover.description && dtsHover.description.includes('Widget#greet(name: string): string') && dtsHover.description.includes('dom.d.ts:5'));
assert.deepEqual(dtsHover.origin, {path: 'dom.d.ts', line: 5, col: 3, endCol: 8});
assert.equal(dtsHover.declaration, undefined);
assert.equal(compiler.hover(dtsFiles, {path: 'dom.d.ts', offset: 10}), null);

const dtsPartial = dtsMain.replace('w:greet("Titan")', 'w:gr("Titan")');
const dtsComp = compiler.complete({...dtsFiles, 'main.titan': dtsPartial},
  {path: 'main.titan', offset: dtsPartial.indexOf('w:gr(') + 4});
assert.ok(dtsComp && dtsComp.items.some(item => item.label === 'greet' && item.kind === 'method'));
const dtsImp = dtsMain.replace('import "dom"', 'import ""');
const dtsImpCaret = dtsImp.indexOf('""') + 1;
const dtsImpComp = compiler.complete({...dtsFiles, 'main.titan': dtsImp},
  {path: 'main.titan', offset: dtsImpCaret});
assert.ok(dtsImpComp && dtsImpComp.items.some(item => item.label === 'dom'));
assert.equal(compiler.complete(dtsFiles, {path: 'dom.d.ts', offset: 10}), null);

const dtsEmitted = compiler.emit_c(dtsFiles, '0123456789abcdef'.repeat(4));
assert.deepEqual(dtsEmitted.diagnostics, []);
assert.ok(dtsEmitted.units.includes('main.c') && dtsEmitted.units.includes('dom.c'));
assert.equal(dtsEmitted.entry, '.titan-links/main/synthetic/main__entrypoint.c');
assert.ok(typeof dtsEmitted.files['dom.c'] === 'string' && dtsEmitted.files['dom.c'].length > 0);

const brokenDtsDom = dtsDom + 'interface Bad { onClick(cb: (x: number) => void): void; }\n';
const brokenDtsFiles = {'dom.d.ts': brokenDtsDom, 'main.titan': dtsMain};
const brokenDtsCheck = compiler.check(brokenDtsFiles);
assert.ok(brokenDtsCheck.some(d => d.at?.path === 'dom.d.ts' && d.severity === 'error'));
const brokenDtsEmit = compiler.emit_c(brokenDtsFiles, '0123456789abcdef'.repeat(4));
assert.deepEqual(brokenDtsEmit.units, []);
assert.equal(brokenDtsEmit.entry, '');
assert.ok(brokenDtsEmit.diagnostics.some(d => d.at?.path === 'dom.d.ts' && d.severity === 'error'));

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

// Exercise the real titanc.mjs -> titanc.wasm -> playground.lua prepare_trace
// and build_trace gating paths across storage, process, threads, and map args.
const enc = new TextEncoder();
const uleb = n => {
  const out = [];
  do {
    let b = n & 0x7f;
    n >>>= 7;
    if (n) b |= 0x80;
    out.push(b);
  } while (n);
  return out;
};
const wasmSection = (id, body) => [id, ...uleb(body.length), ...body];
const wasmStr = s => { const b = [...enc.encode(s)]; return [b.length, ...b]; };
const minimalWasm = ({withVfs = false, withSql = false, withProcess = false, withThread = false, withDebug = true} = {}) => {
  const imps = [];
  if (withVfs) imps.push([...wasmStr('env'), ...wasmStr('titan_browser_vfs_linked'), 0, 1]);
  if (withSql) imps.push([...wasmStr('env'), ...wasmStr('titan_browser_sql_retire_sync'), 0, 0]);
  if (withProcess) imps.push([...wasmStr('env'), ...wasmStr('titan_browser_process_linked'), 0, 1]);
  if (withThread) imps.push([...wasmStr('env'), ...wasmStr('titan_browser_thread_channel_is_closed'), 0, 2]);
  return new Uint8Array([
    0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
    ...wasmSection(1, [3, 0x60, 0, 0, 0x60, 0, 1, 0x7f, 0x60, 1, 0x7f, 1, 0x7f]),
    ...(imps.length ? wasmSection(2, [imps.length, ...imps.flat()]) : []),
    ...wasmSection(3, [1, 0]),
    ...wasmSection(10, [1, 2, 0, 0x0b]),
    ...(withDebug ? wasmSection(0, wasmStr('.debug_line')) : []),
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
assert.deepEqual(plainTrace.capabilities, {storage: null, process: false, threads: false});
assert.ok(!plainTrace.mjs.includes('titanBrowserProcess'));
assert.ok(!plainTrace.mjs.includes('titanBrowserThreads'));
assert.ok(!plainTrace.mjs.includes('moduleUrl'));
// prepare_trace strips .debug_* and reports authoritative capabilities, and
// build_trace accepts the precomputed map while refusing unstripped DWARF.
const plainPrep = compiler.prepare_trace(minimalWasm());
assert.deepEqual(plainPrep.capabilities, {storage: null, process: false, threads: false});
assert.deepEqual(JSON.parse(new TextDecoder().decode(plainPrep.map)),
  {version: 3, sources: [], names: [], mappings: ''});
const plainMapped = compiler.build_trace({linked: plainPrep.wasm, map: plainPrep.map, identity: smokeId,
  factory: factorySrc, loader: loaderSrc});
assert.deepEqual(plainMapped.capabilities, plainPrep.capabilities);
assert.deepEqual(plainMapped.companions, {});
assert.deepEqual(plainMapped.wasm, plainTrace.wasm);
assert.deepEqual(plainMapped.trace, plainTrace.trace);
assert.equal(plainMapped.map, plainTrace.map);
assert.throws(() => compiler.build_trace({linked: minimalWasm(), map: plainPrep.map, identity: smokeId,
  factory: factorySrc, loader: loaderSrc}), /unstripped DWARF section in pre-mapped image/);
// Exercise non-empty DWARF .debug_line extraction + TTRC encoding inside titanc.wasm.
const dwarfUnit = (() => {
  const fileName = [...enc.encode('smoke.titan'), 0, 0, 0, 0, 0];
  const opLens = [0, 1, 1, 1, 1, 0, 0, 0, 1, 0, 0, 1];
  const hdr = [1, 1, 1, 0xfb, 14, 13, ...opLens, 0, ...fileName];
  const prog = [
    0, 5, 2, 2, 0, 0, 0, // DW_LNE_set_address(2)
    3, 6,                // DW_LNS_advance_line(+6 -> line 7)
    1,                   // DW_LNS_copy
    2, 2,                // DW_LNS_advance_pc(+2)
    0, 1, 1,             // DW_LNE_end_sequence
  ];
  const u32 = n => [n & 0xff, (n >> 8) & 0xff, (n >> 16) & 0xff, (n >> 24) & 0xff];
  const body = [4, 0, ...u32(hdr.length), ...hdr, ...prog];
  return [...u32(body.length), ...body];
})();
const dwarfWasm = new Uint8Array([
  0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
  ...wasmSection(1, [1, 0x60, 0, 0]),
  ...wasmSection(3, [1, 0]),
  ...wasmSection(10, [1, 2, 0, 0x0b]),
  ...wasmSection(0, [...wasmStr('name'), 1, ...uleb(1 + 1 + 1 + 4), 1, 0, ...wasmStr('main')]),
  ...wasmSection(0, [...wasmStr('.debug_line'), ...dwarfUnit]),
]);
const dwarfPrep = compiler.prepare_trace(dwarfWasm);
const dwarfMapObj = JSON.parse(new TextDecoder().decode(dwarfPrep.map));
assert.deepEqual(dwarfMapObj.sources, ['smoke.titan']);
assert.ok(dwarfMapObj.mappings.length > 0);
const dwarfBuilt = compiler.build_trace({linked: dwarfPrep.wasm, map: dwarfPrep.map, identity: smokeId,
  factory: factorySrc, loader: loaderSrc});
assert.equal(new TextDecoder().decode(dwarfBuilt.trace.subarray(0, 4)), 'TTRC');
assert.ok(new TextDecoder().decode(dwarfBuilt.trace).includes('smoke.titan'));
assert.deepEqual(compiler.prepare_trace(minimalWasm({withVfs: true})).capabilities,
  {storage: 'vfs', process: false, threads: false});
assert.deepEqual(compiler.prepare_trace(minimalWasm({withSql: true})).capabilities,
  {storage: 'sql', process: false, threads: false});
const allPrep = compiler.prepare_trace(minimalWasm({withVfs: true, withSql: true, withProcess: true, withThread: true}));
assert.deepEqual(allPrep.capabilities, {storage: 'sql', process: true, threads: true});
const allMapped = compiler.build_trace({linked: allPrep.wasm, map: allPrep.map, identity: smokeId,
  factory: factorySrc, loader: loaderSrc, vfs: vfsSrc, sql: sqlSrc, worker: workerSrc, sqlite: sqliteSrc,
  process: processSrc, threads: threadSrc});
assert.deepEqual(allMapped.capabilities, allPrep.capabilities);
assert.deepEqual(Object.keys(allMapped.companions), ['app.worker.mjs', 'app.sqlite3.wasm']);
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
assert.deepEqual(processOnlyTrace.capabilities, {storage: null, process: true, threads: false});
assert.ok(processOnlyTrace.mjs.includes('\nfunction titanBrowserProcess('));
assert.ok(processOnlyTrace.mjs.includes('process: titanBrowserProcess, moduleUrl: import.meta.url'));
assert.ok(!processOnlyTrace.mjs.includes('titanBrowserThreads'));
const threadWasm = minimalWasm({withThread: true});
assert.throws(() => compiler.build_trace({linked: threadWasm, identity: smokeId,
  factory: factorySrc, loader: loaderSrc}), /browser thread runtime/);
const threadOnlyTrace = compiler.build_trace({linked: threadWasm, identity: smokeId,
  factory: factorySrc, loader: loaderSrc, threads: threadSrc});
assert.deepEqual(threadOnlyTrace.companions, {});
assert.deepEqual(threadOnlyTrace.capabilities, {storage: null, process: false, threads: true});
assert.ok(threadOnlyTrace.mjs.includes('\nfunction titanBrowserThreads(owner, image)'));
assert.ok(threadOnlyTrace.mjs.includes('threads: titanBrowserThreads, moduleUrl: import.meta.url'));
assert.ok(threadOnlyTrace.mjs.includes('titanBrowserThreads.boot?.(create);\n'));
assert.ok(!threadOnlyTrace.mjs.includes('titanBrowserProcess'));
const bothWasm = minimalWasm({withProcess: true, withThread: true});
const bothTrace = compiler.build_trace({linked: bothWasm, identity: smokeId,
  factory: factorySrc, loader: loaderSrc, process: processSrc, threads: threadSrc});
assert.deepEqual(bothTrace.companions, {});
assert.deepEqual(bothTrace.capabilities, {storage: null, process: true, threads: true});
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
assert.throws(() => compiler.generate_dts({'dom.d.ts': 7}), TypeError);
// A partial storage tuple is refused before it reaches the compiler, even without vfs.
assert.throws(() => compiler.build_trace({linked: new Uint8Array(), identity: '0'.repeat(64), factory: '',
  loader: '', sql: '', worker: '', sqlite: new Uint8Array()}), TypeError);
// Non-string/bytes process or threads sources are refused before they reach the compiler.
assert.throws(() => compiler.build_trace({linked: new Uint8Array(), identity: '0'.repeat(64), factory: '',
  loader: '', process: 7}), TypeError);
assert.throws(() => compiler.build_trace({linked: new Uint8Array(), identity: '0'.repeat(64), factory: '',
  loader: '', threads: 7}), TypeError);
assert.throws(() => compiler.build_trace({linked: new Uint8Array(), map: 7, identity: '0'.repeat(64), factory: '',
  loader: ''}), TypeError);
assert.throws(() => compiler.prepare_trace('not bytes'), TypeError);
assert.throws(() => compiler.prepare_trace(new Uint8Array([1, 2, 3])), /invalid Wasm header/);
assert.deepEqual(compiler.check(files), []);

// Extra providers packaged by `make playground-provider`: `zb` imports `za`,
// so the link order [zb.a, za.a, titan.a] is the reverse of the sorted names.
const packages = process.argv[3];
if (packages) {
  const packaged = async stem => {
    const manifest = JSON.parse(new TextDecoder().decode(await readFile(join(packages, `${stem}.lock.json`))));
    const archive = gunzipSync(await readFile(join(packages, manifest.archive.path)));
    assert.equal(archive.length, manifest.archive.bytes);
    return {lock: manifest.lock, archive,
      catalog: new Uint8Array(await readFile(join(packages, manifest.catalog.path)))};
  };
  const za = await packaged('za');
  const zb = await packaged('zb');
  assert.deepEqual(Object.keys(za.lock).sort(), ['abi', 'archive_sha256', 'build_profile', 'catalog_sha256',
    'name', 'release', 'series', 'target_fingerprint_sha256']);
  assert.equal(za.lock.build_profile, 'validation');
  assert.match(za.lock.release, /^0\.6\.\d+$/);
  assert.equal(za.lock.series, '0.6');
  const withProviders = await openCompiler({...assets,
    providers: [{lock: zb.lock, catalog: zb.catalog}, {lock: za.lock, catalog: za.catalog}]});
  const app = {'main.titan': `local io = import "io"
local zb = import "zb"

function main(args: {string}): integer
  local parts = zb.pair()
  io.print(zb.total(parts))
  return 0
end
`};
  assert.deepEqual(withProviders.check(app), []);
  const pairAt = app['main.titan'].indexOf('pair()');
  assert.equal(withProviders.hover(app, {path: 'main.titan', offset: pairAt + 1}).signature, 'zb.pair(): zb.Pair');
  const memberSource = app['main.titan'].replace('zb.total(parts)', 'zb.to(parts)');
  const members = withProviders.complete({'main.titan': memberSource},
    {path: 'main.titan', offset: memberSource.indexOf('zb.to(') + 5});
  assert.ok(members.items.some(item => item.label === 'total' && item.kind === 'function'));
  const importSource = app['main.titan'].replace('import "zb"', 'import ""');
  const importCaret = importSource.indexOf('""') + 1;
  const importable = new Set(withProviders.complete({'main.titan': importSource},
    {path: 'main.titan', offset: importCaret}).items.map(item => item.label));
  for (const label of ['za', 'zb', 'io']) assert.ok(importable.has(label), label);
  const linked = withProviders.emit_c(app, '0123456789abcdef'.repeat(4));
  assert.deepEqual(linked.diagnostics, []);
  assert.deepEqual(linked.units, ['main.c']);
  assert.deepEqual(linked.providers, [
    {name: 'zb.a', archiveSha256: zb.lock.archive_sha256},
    {name: 'za.a', archiveSha256: za.lock.archive_sha256},
    {name: 'titan.a', archiveSha256: providerSha},
  ]);
  // The linker's duty: every fetched archive matches the digest emit_c names.
  const fetched = {'zb.a': zb.archive, 'za.a': za.archive, 'titan.a': providerRaw};
  for (const {name, archiveSha256} of linked.providers) {
    assert.equal(createHash('sha256').update(fetched[name]).digest('hex'), archiveSha256, name);
  }
  // A project module may not take a package's name.
  assert.throws(() => withProviders.check({...app, 'za.titan': 'function base(): integer return 1 end\n'}),
    /shadows package 'za'/);
  withProviders.dispose();

  const refused = async (providers, pattern) =>
    assert.rejects(openCompiler({...assets, providers}), pattern);
  const flipped = zb.catalog.slice();
  flipped[flipped.length - 1] ^= 0xff;
  await refused([{lock: zb.lock, catalog: flipped}], /provider 'zb\.a': catalog digest does not match its lock/);
  await refused([{lock: zb.lock, catalog: za.catalog}], /provider 'zb\.a': catalog digest does not match its lock/);
  await refused([{lock: {...zb.lock, build_profile: 'production'}, catalog: zb.catalog}],
    /provider 'zb\.a': catalog does not match its lock \(build_profile\)/);
  await refused([{lock: {...zb.lock, release: '0.6.0'}, catalog: zb.catalog}],
    /provider 'zb\.a': catalog does not match its lock \(release\)/);
  await refused([{lock: {...zb.lock, series: '0.5'}, catalog: zb.catalog}],
    /provider 'zb\.a': lock does not match the SDK analysis-target \(series\)/);
  await refused([{lock: za.lock, catalog: za.catalog}, {lock: za.lock, catalog: za.catalog}],
    /browser providers name 'za\.a' twice/);
}

// A second compiler is independent; disposal is idempotent and final.
const second = await openCompiler(assets);
compiler.dispose();
compiler.dispose();
assert.throws(() => compiler.check(files), /disposed/);
assert.throws(() => compiler.generate_dts(files), /disposed/);
assert.deepEqual(second.check(files), []);
second.dispose();
