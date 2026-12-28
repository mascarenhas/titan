#!/usr/bin/env node
// `make playground-sdk` ABI 3 end-to-end verification suite:
// Exercises the published playground bundle (`titanc.mjs`, `titanc.runner.mjs`,
// `titanc.wasm.gz`, `llvm-worker.wasm.gz`, `llvm_worker.mjs`, `target.tpk`,
// `stdlib_catalog.bin`, `dts-bundle.lua`, `titan.a.gz`, link-only runtime/sysroot
// archives, and optional extra providers `za.a`/`zb.a`) completely in-memory,
// plus live Node 26 JSPI execution and DWARF trace/stack-check verification.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { access, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { runCases } from './compiler_cases.mjs';

const rawArgs = process.argv.slice(2);
let logFile = null;
const posArgs = [];
for (let i = 0; i < rawArgs.length; i++) {
  if (rawArgs[i] === '--log') {
    logFile = resolve(rawArgs[++i]);
  } else {
    posArgs.push(rawArgs[i]);
  }
}
const bundle = resolve(posArgs[0] || '');
const packages = posArgs[1] ? resolve(posArgs[1]) : null;
assert(posArgs[0], 'usage: node scripts/playground_smoke.mjs BUNDLE_DIR [PROVIDERS_DIR] [--log LOG_FILE]');
const wasmOpt = process.env.WASM_OPT || 'wasm-opt';

const asset = (name) => readFile(join(bundle, name)).then((bytes) => new Uint8Array(bytes));
const assetText = (name) => readFile(join(bundle, name), 'utf8');
const sha256Hex = (bytes) => createHash('sha256').update(bytes).digest('hex');

const { openCompiler } = await import(pathToFileURL(join(bundle, 'titanc.mjs')).href);
const { default: runnerCreate } = await import(pathToFileURL(join(bundle, 'titanc.runner.mjs')).href);
const { openLlvmWorker } = await import(pathToFileURL(join(bundle, 'llvm_worker.mjs')).href);

const workDir = mkdtempSync(join(tmpdir(), 'titan-pg-smoke-'));
let sharedAssets;
let sharedCompiler;
let sharedWorker;
let linkPlan;
let providerRaw;
let providerSha;
let sdkSources;

function checkCanonicalGzip(gzBytes, expectedRaw, expectedSha) {
  assert.ok(gzBytes.length > 0 && gzBytes.length < 25 * 1024 * 1024);
  assert.equal(gzBytes[0], 0x1f);
  assert.equal(gzBytes[1], 0x8b);
  assert.equal(gzBytes[2], 8);
  assert.equal(gzBytes[3], 0);
  assert.deepEqual([...gzBytes.subarray(4, 8)], [0, 0, 0, 0]);
  assert.equal(gzBytes[9], 0xff);
  const decoded = gunzipSync(gzBytes);
  if (expectedRaw) assert.ok(Buffer.from(decoded).equals(Buffer.from(expectedRaw)));
  if (expectedSha) assert.equal(sha256Hex(decoded), expectedSha);
  return new Uint8Array(decoded);
}

function optimizeMapped(rawWasm, prepWasm, prepMap, dir, optLevel = '-O2', extraFlags = []) {
  mkdirSync(dir, { recursive: true });
  const flags = [optLevel, ...linkPlan.optimizer_flags, ...extraFlags];
  const inWasm = join(dir, 'in.wasm');
  const inMap = join(dir, 'in.map');
  const outWasm = join(dir, 'out.wasm');
  const outMap = join(dir, 'out.map');
  writeFileSync(inWasm, prepWasm);
  writeFileSync(inMap, prepMap);
  execFileSync(wasmOpt, [
    ...flags, inWasm, '-ism', inMap, '-osm', outMap, '-osu', 'app.wasm.map', '-o', outWasm,
  ], { stdio: 'pipe' });
  const mapped = { wasm: new Uint8Array(readFileSync(outWasm)), map: readFileSync(outMap, 'utf8') };

  if (rawWasm) {
    const rawIn = join(dir, 'raw.wasm');
    const rawOut = join(dir, 'raw-opt.wasm');
    writeFileSync(rawIn, rawWasm);
    execFileSync(wasmOpt, [...flags, rawIn, '-o', rawOut], { stdio: 'pipe' });
    mapped.postOptDwarf = new Uint8Array(readFileSync(rawOut));
  }
  return mapped;
}

async function emitAndLink(compiler, worker, files, identity, extraMounted = {}, extraProviderArchives = []) {
  const emitted = await compiler.emit(files, identity);
  assert.deepEqual(emitted.diagnostics, [], `unexpected emit diagnostics: ${JSON.stringify(emitted.diagnostics)}`);
  const target = linkPlan.target;
  const linkFiles = { ...extraMounted };
  const unitPaths = [];
  const launcherObj = worker.emitObject({
    triple: target.triple,
    cpu: target.cpu,
    features: target.features,
    dataLayout: target.data_layout,
    optimized: false,
    commands: emitted.launcher.payload,
  });
  linkFiles['/work/launcher.o'] = launcherObj;
  unitPaths.push('/work/launcher.o');
  for (let i = 0; i < emitted.units.length; i++) {
    const u = emitted.units[i];
    const obj = worker.emitObject({
      triple: target.triple,
      cpu: target.cpu,
      features: target.features,
      dataLayout: target.data_layout,
      optimized: false,
      commands: u.payload,
    });
    const p = `/work/u_${i}.o`;
    linkFiles[p] = obj;
    unitPaths.push(p);
  }
  const args = [
    'wasm-ld',
    ...linkPlan.link_flags,
    '/sdk/crt1-reactor.o',
    ...unitPaths,
    ...extraProviderArchives,
    '/sdk/titan.a',
    '/sdk/titan-runtime.a',
    '/sdk/liblua.a',
    '/sdk/libsetjmp.a',
    '/sdk/libwasi-emulated-getpid.a',
    '/sdk/libwasi-emulated-signal.a',
    '/sdk/libwasi-emulated-process-clocks.a',
    '/sdk/libc.a',
    '/sdk/libclang_rt.builtins.a',
    '-o', '/out/app.wasm',
  ];
  const linked = worker.link({ files: linkFiles, args });
  return { emitted, linked };
}

async function runBuiltImage(built, dir, args = []) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'app.mjs'), built.mjs);
  writeFileSync(join(dir, 'app.wasm'), built.wasm);
  writeFileSync(join(dir, 'app.wasm.trace.gz'), built.trace);
  writeFileSync(join(dir, 'app.wasm.map'), built.map);
  for (const [name, bytes] of Object.entries(built.companions || {})) {
    writeFileSync(join(dir, name), bytes);
  }
  execFileSync(process.execPath, ['--check', join(dir, 'app.mjs')], { stdio: 'pipe' });
  const mod = await import(`${pathToFileURL(join(dir, 'app.mjs')).href}?t=${Date.now()}-${Math.random()}`);
  const stdout = [];
  const stderr = [];
  const inst = await mod.default({
    requireTrace: true,
    stdout(chunk) { stdout.push(Buffer.from(chunk).toString('utf8')); },
    stderr(chunk) { stderr.push(Buffer.from(chunk).toString('utf8')); },
  });
  try {
    const res = await inst.run(args);
    return { status: res.status, error: res.error, stdout: stdout.join(''), stderr: stderr.join('') };
  } catch (err) {
    return { status: 1, error: err, stdout: stdout.join(''), stderr: stderr.join('') };
  } finally {
    await inst.dispose();
  }
}

const cases = [
  [
    'cli.playground_smoke.test_bundle_assets_canonical_gzip_and_refused_inputs',
    async () => {
      // Canonical titan.a.gz replaces raw titan.a, stays < 25 MiB, zero leftover staging files.
      await assert.rejects(access(join(bundle, 'titan.a')));
      await assert.rejects(access(join(bundle, '.titan.a.gz.stage')));
      await assert.rejects(access(join(bundle, 'headers.tar')));

      linkPlan = JSON.parse(await assetText('link-plan.json'));
      assert.equal(linkPlan.abi, 3);
      const providerGz = await asset('titan.a.gz');
      providerRaw = checkCanonicalGzip(providerGz, null, linkPlan.provider_archive.sha256);
      providerSha = linkPlan.provider_archive.sha256;
      assert.deepEqual(linkPlan.provider_archive, {
        bytes: providerRaw.length,
        encoding: 'gzip',
        path: 'titan.a.gz',
        sha256: providerSha,
      });
      assert.deepEqual(linkPlan.providers, [
        { bytes: providerRaw.length, encoding: 'gzip', name: 'titan.a', path: 'titan.a.gz', sha256: providerSha },
      ]);

      const compilerWasm = checkCanonicalGzip(await asset('titanc.wasm.gz'), null, linkPlan.compiler_wasm.sha256);
      const llvmWasm = checkCanonicalGzip(await asset('llvm-worker.wasm.gz'), null, linkPlan.llvm_worker.sha256);
      const targetPack = await asset('target.tpk');
      const catalog = await asset('stdlib_catalog.bin');
      const absentModules = await assetText('absent-modules');
      const dtsBundle = await assetText('dts-bundle.lua');
      assert.equal(sha256Hex(Buffer.from(dtsBundle, 'utf8')), linkPlan.dts_bundle.sha256);

      sharedAssets = {
        wasm: await WebAssembly.compile(compilerWasm),
        runner: runnerCreate,
        targetPack,
        catalog,
        sdkSha256: providerSha,
        absentModules,
        dtsBundle,
      };
      sdkSources = {
        factory: await assetText('titan-wasm-factory.mjs'),
        loader: await assetText('titan-browser.mjs'),
        vfs: await assetText('titan-browser-vfs.mjs'),
        sql: await assetText('titan-browser-sql.mjs'),
        worker: await assetText('titan-storage-worker.mjs'),
        sqlite: await asset('titan-sqlite3-service.wasm'),
        process: await assetText('titan-browser-process.mjs'),
        threads: await assetText('titan-browser-thread.mjs'),
      };

      // B6: self-contained runner assets (every referenced runner worker exists in bundle) & no unsupported requireTrace.
      const runnerText = await assetText('titanc.runner.mjs');
      if (/"titanc\.runner\.worker\.mjs"/.test(runnerText)) {
        assert.equal(linkPlan.compiler_wasm.worker, 'titanc.runner.worker.mjs');
        const workerText = await assetText('titanc.runner.worker.mjs');
        assert.ok(workerText.length > 0);
      }
      await assert.rejects(openCompiler({ ...sharedAssets, requireTrace: true }), TypeError);

      // L2343: incomplete / malformed / tampered assets are refused before running.
      await assert.rejects(openCompiler(null), TypeError);
      await assert.rejects(openCompiler({}), TypeError);
      await assert.rejects(openCompiler({ ...sharedAssets, targetPack: new Uint8Array([1, 2, 3]) }), /./);
      const damaged = catalog.slice();
      damaged[damaged.length - 1] ^= 0xff;
      await assert.rejects(openCompiler({ ...sharedAssets, catalog: damaged }), /catalog/i);
      // B1: binary Lua bytecode is rejected by text-only ("t") dts loader.
      await assert.rejects(openCompiler({ ...sharedAssets, dtsBundle: new Uint8Array([0x1b, 0x4c, 0x75, 0x61, 0x55]) }), /./);

      sharedCompiler = await openCompiler(sharedAssets);
      sharedWorker = await openLlvmWorker({ wasm: llvmWasm });
      const mounts = { '/sdk/titan.a': providerRaw };
      for (const name of linkPlan.runtime_inputs) mounts[`/sdk/${name}`] = await asset(name);
      sharedWorker.mountFiles(mounts);

      // L2343: refused requests and invalid Wasm leave compiler live and usable!
      await assert.rejects(sharedCompiler.check({ '../main.titan': '' }), /invalid project path/);
      await assert.rejects(sharedCompiler.hover({ 'main.titan': '' }, { path: 'absent.titan', offset: 0 }), TypeError);
      await assert.rejects(sharedCompiler.check({ 'main.titan': 7 }), TypeError);
      await assert.rejects(sharedCompiler.generate_dts({ 'dom.d.ts': 7 }), TypeError);
      await assert.rejects(sharedCompiler.prepare_trace('not bytes'), TypeError);
      await assert.rejects(sharedCompiler.prepare_trace(new Uint8Array([1, 2, 3])), /invalid Wasm image/);
      await assert.rejects(sharedCompiler.build_trace({
        linked: new Uint8Array([1, 2, 3]), identity: '0'.repeat(64), factory: '', loader: '',
      }), /./);
      await assert.rejects(sharedCompiler.build_trace({
        linked: new Uint8Array(), identity: '0'.repeat(64), factory: '', loader: '',
        sql: '', worker: '', sqlite: new Uint8Array(),
      }), TypeError);
      await assert.rejects(sharedCompiler.build_trace({
        linked: new Uint8Array(), identity: '0'.repeat(64), factory: '', loader: '', process: 7,
      }), TypeError);
      await assert.rejects(sharedCompiler.build_trace({
        linked: new Uint8Array(), identity: '0'.repeat(64), factory: '', loader: '', threads: 7,
      }), TypeError);
      await assert.rejects(sharedCompiler.build_trace({
        linked: new Uint8Array(), map: 7, identity: '0'.repeat(64), factory: '', loader: '',
      }), TypeError);
    },
  ],
  [
    'cli.playground_smoke.test_utf16_editor_and_live_link_trace_frames',
    async () => {
      // UTF-16/UTF-8 check, definite assignment, hover, complete, and L887 live trace frames!
      const main = `local io = import "io"
local moons = import "moons"
local fmt = import "lib.fmt.titan"

function main(args: {string}): integer
  if #args > 0 then raise "boom" end
  io.print("Titan — ☾ " .. fmt.line(moons.count()))
  return 0
end
`;
      const moons = 'function count(): integer\n  return 274\nend\n';
      const fmt = 'local function line(count: integer): string\n  return "Saturn has " .. count .. " moons"\nend\n';
      const files = { 'main.titan': main, 'moons.titan': moons, 'lib/fmt.titan': fmt };
      assert.deepEqual(await sharedCompiler.check(files), []);
      assert.deepEqual(await sharedCompiler.generate_dts(files), {
        files: {}, bindings: {}, combined_bindings: null,
        imports: [], requested_roots: [], requested_global_anchors: [], diagnostics: [],
      });

      const broken = await sharedCompiler.check({ ...files, 'moons.titan': 'function count(): integer\n  return "many"\nend\n' });
      assert.equal(broken.length, 1);
      assert.deepEqual(broken[0].at, { path: 'moons.titan', from: 35, to: 35 });
      assert.match(broken[0].message, /expected integer but found string/);

      const unassigned = await sharedCompiler.check({
        'main.titan': 'function pick(flag: boolean): integer\n  local x: integer\n  if flag then x = 1 end\n  return x\nend\n',
      });
      assert.equal(unassigned.length, 1);
      assert.match(unassigned[0].message, /may be uninitialized when used/);

      const countAt = main.indexOf('count()');
      const hv = await sharedCompiler.hover(files, { path: 'main.titan', offset: countAt + 1 });
      assert.equal(hv.signature, 'moons.count(): integer');
      assert.deepEqual(hv.at, { path: 'main.titan', from: countAt, to: countAt + 5 });

      const partial = main.replace('io.print(', 'io.pr(');
      const comp = await sharedCompiler.complete({ ...files, 'main.titan': partial },
        { path: 'main.titan', offset: partial.indexOf('io.pr(') + 5 });
      assert.ok(comp.items.some((i) => i.label === 'print' && i.kind === 'function'));

      // L887: Emit TLB -> LLVM .o -> LLD link -> prepare_trace -> wasm-opt -> build_trace -> live JSPI run + boom traceback!
      const id = 'fedcba9876543210'.repeat(4);
      const { linked } = await emitAndLink(sharedCompiler, sharedWorker, files, id);
      const prep = await sharedCompiler.prepare_trace(linked);
      assert.deepEqual(prep.capabilities, { storage: null, process: false, threads: false });
      const opt = optimizeMapped(null, prep.wasm, prep.map, join(workDir, 'l887-opt'));
      const built = await sharedCompiler.build_trace({
        linked: opt.wasm, map: opt.map, identity: id, factory: sdkSources.factory, loader: sdkSources.loader,
      });
      assert.deepEqual(built.companions, {});
      assert.ok(!built.mjs.includes('titanBrowserStorage'));
      assert.ok(!built.mjs.includes('titanBrowserThreads'));

      const okRun = await runBuiltImage(built, join(workDir, 'l887-app'));
      assert.equal(okRun.status, 0, okRun.stderr);
      assert.equal(okRun.stdout, 'Titan — ☾ Saturn has 274 moons\n');

      const boomRun = await runBuiltImage(built, join(workDir, 'l887-boom'), ['fail']);
      assert.notEqual(boomRun.status, 0);
      const boomDiag = boomRun.stderr + String(boomRun.error || '');
      assert.ok(boomDiag.includes('boom'), boomDiag);
      assert.ok(boomDiag.includes('main.titan:6: in main.main'), boomDiag);

      // Non-BMP UTF-16 offset conversion (`-- α 👀`) maps accurately to UTF-8 byte offsets.
      const uniText = '-- α 👀\nlocal n = import "io"\nfunction main(_: {string}): integer\n  n.print("x")\n  return 0\nend\n';
      const uniOffset = uniText.indexOf('print');
      const hUni = await sharedCompiler.hover({ 'main.titan': uniText }, { path: 'main.titan', offset: uniOffset + 1 });
      assert.ok(hUni && hUni.at.from === uniOffset && hUni.at.to === uniOffset + 5, JSON.stringify(hUni));
      assert.ok(hUni.signature.includes('titan.io.print'), hUni.signature);
    },
  ],
  [
    'cli.playground_smoke.test_inspect_tir_graphs_spans_and_generated_modules',
    async () => {
      const main = `-- α 👀
local io = import "io"
local api = import "api"
local moons = import "moons"

function main(args: {string}): integer
  defer io.print("bye\\nfunc main.fake entry b1")
  if #args > 0 then raise "é" end
  for i = 1, 3 do io.print("☾ " .. api.scale(1.0) .. moons.count(i)) end
  return 0
end
`;
      const moons = 'function count(n: integer): integer\n  return n + 274\nend\n';
      const files = {
        'api.d.ts': 'declare function scale(x: number): number;\n', 'main.titan': main, 'moons.titan': moons,
      };
      assert.deepEqual(await sharedCompiler.check(files), []);
      const seen = await sharedCompiler.inspect_tir(files);
      assert.deepEqual(seen.diagnostics, []);
      assert.equal(seen.module_name, 'main');
      assert.deepEqual(seen.modules, [
        { name: 'api', paths: ['api.browser.titan'] },
        { name: 'main', paths: ['main.titan'] },
        { name: 'moons', paths: ['moons.titan'] },
      ]);
      for (const functions of [seen.semantic, seen.physical]) {
        const fn = functions.find((f) => f.name === 'main');
        assert.equal(fn.role, 'body');
        assert.equal(fn.dump, fn.dump.slice(0, fn.dump.indexOf('\n') + 1) + fn.blocks.map((b) => b.dump).join(''));
        assert.ok(fn.blocks.every((b, at) => b.id === at + 1) && fn.regions > 0 && fn.homes.total > 0);
        for (const kind of ['normal', 'true', 'false', 'error', 'cleanup']) {
          assert.ok(fn.edges.some((e) => e.kind === kind), `main has no ${kind} edge`);
        }
        // Spans arrive as UTF-16 offsets although multibyte text precedes and fills the function.
        assert.equal(main.slice(fn.span.from, fn.span.to), main.slice(main.indexOf('function main'), main.lastIndexOf('end') + 3));
        assert.deepEqual([fn.span.path, fn.span.line, fn.span.col], ['main.titan', 6, 1]);
        const raised = fn.blocks.find((b) => b.span && main.slice(b.span.from, b.span.to) === 'raise "é"');
        assert.ok(raised && raised.span.line === 8 && raised.span.col === 21, JSON.stringify(fn.blocks.map((b) => b.span)));
      }
      const { units } = await sharedCompiler.emit(files, '0'.repeat(64));
      const payload = units.find((unit) => unit.name === 'main').payload;
      // `emit` optimizes exactly when the bundle is a production one.
      const optimized = await sharedCompiler.inspect_tir_opt(files);
      const plain = await sharedCompiler.inspect_tir_opt(files, '', false);
      assert.deepEqual([optimized.optimized, plain.optimized], [true, false]);
      assert.deepEqual([plain.semantic, plain.physical, plain.tlb], [seen.semantic, seen.physical, seen.tlb]);
      assert.deepEqual(optimized.opt_stats.map((stat) => stat.name), plain.opt_stats.map((stat) => stat.name));
      const emitted = [optimized, plain].find((view) => view.tlb.sha256 === sha256Hex(payload));
      assert.ok(emitted, 'emit matches neither view');
      assert.equal(emitted.tlb.bytes, payload.length);
      const arithmetic = { 'main.titan': 'function main(_: {string}): integer\n  return 2 + 3 * 4 - 14\nend\n' };
      const folded = await sharedCompiler.inspect_tir_opt(arithmetic);
      assert.ok(folded.opt_stats.find((stat) => stat.name === 'const_folded').count > 0);
      assert.ok(folded.semantic[0].inst_total < (await sharedCompiler.inspect_tir(arithmetic)).semantic[0].inst_total);
      await assert.rejects(sharedCompiler.inspect_tir_opt(files, '', 1), TypeError);
      assert.ok(seen.timings.llvm_ms > 0 && seen.timings.total_ms >= seen.timings.llvm_ms);

      // A generated source is not in `files`, so its spans carry no editor offsets.
      const api = await sharedCompiler.inspect_tir(files, 'api');
      const generated = api.semantic.find((fn) => fn.name === 'scale').span;
      assert.deepEqual(Object.keys(generated), ['path', 'line', 'col']);
      assert.equal(generated.path, 'api.browser.titan');

      const unknown = await sharedCompiler.inspect_tir(files, 'nope');
      assert.deepEqual(unknown.diagnostics, [{ message: "unknown project module 'nope'", severity: 'error' }]);
      assert.deepEqual([unknown.modules, unknown.semantic, unknown.physical, unknown.tlb], [seen.modules, [], [], null]);
      const broken = { ...files, 'moons.titan': moons.replace('n + 274', '"many"') };
      const failed = await sharedCompiler.inspect_tir(broken, 'moons');
      assert.equal(failed.module_name, 'moons');
      assert.deepEqual([failed.diagnostics[0].at.path, failed.semantic], ['moons.titan', []]);
      await assert.rejects(sharedCompiler.inspect_tir(files, null), TypeError);
      await assert.rejects(sharedCompiler.inspect_tir({ '../main.titan': '' }), /invalid project path/);
    },
  ],
  [
    'cli.playground_smoke.test_storage_and_thread_runtime_companions',
    async () => {
      // L924: VFS + Process (via titan.lua) and SQLite3 companions; L976: Threads alone and alongside storage!
      const id = '0123456789abcdef'.repeat(4);

      // 1. VFS + Process via titan.lua
      const luaApp = {
        'main.titan': 'local io = import "io"\nlocal lua = import "lua"\n' +
          'function main(_args: {string}): integer\n  local state = lua.new()\n  state:close()\n' +
          '  io.print("vfs-ok")\n  return 0\nend\n',
      };
      const { linked: luaLinked } = await emitAndLink(sharedCompiler, sharedWorker, luaApp, id);
      const luaPrep = await sharedCompiler.prepare_trace(luaLinked);
      assert.deepEqual(luaPrep.capabilities, { storage: 'vfs', process: true, threads: false });
      const luaOpt = optimizeMapped(null, luaPrep.wasm, luaPrep.map, join(workDir, 'l924-lua'));
      await assert.rejects(sharedCompiler.build_trace({
        linked: luaOpt.wasm, map: luaOpt.map, identity: id, factory: sdkSources.factory, loader: sdkSources.loader,
      }), /missing browser storage sources/);
      // B7 (L976): supplying `threads` source when app does not link threads must NOT embed titanBrowserThreads.
      const luaBuilt = await sharedCompiler.build_trace({
        linked: luaOpt.wasm, map: luaOpt.map, identity: id,
        factory: sdkSources.factory, loader: sdkSources.loader,
        vfs: sdkSources.vfs, sql: sdkSources.sql, worker: sdkSources.worker, sqlite: sdkSources.sqlite,
        process: sdkSources.process, threads: sdkSources.threads,
      });
      assert.deepEqual(Object.keys(luaBuilt.companions), ['app.worker.mjs']);
      assert.ok(luaBuilt.mjs.includes('titanBrowserStorage'));
      assert.ok(luaBuilt.mjs.includes('titanBrowserProcess'));
      assert.ok(!luaBuilt.mjs.includes('titanBrowserSql'));
      assert.ok(!luaBuilt.mjs.includes('titanBrowserThreads'));
      const luaRun = await runBuiltImage(luaBuilt, join(workDir, 'l924-lua-run'));
      assert.equal(luaRun.status, 0, luaRun.stderr);
      assert.equal(luaRun.stdout, 'vfs-ok\n');

      // 2. SQLite3 -> storage = 'sql' publishing BOTH app.worker.mjs and exact app.sqlite3.wasm + embedded SHA-256.
      const sqliteSha = sha256Hex(sdkSources.sqlite);
      const sqlApp = {
        'main.titan': 'local sqlite3 = import "sqlite3"\n' +
          'function main(_args: {string}): integer\n  const db = sqlite3.connect(":memory:")\n  db:close()\n  return 0\nend\n',
      };
      const { linked: sqlLinked } = await emitAndLink(sharedCompiler, sharedWorker, sqlApp, id);
      const sqlPrep = await sharedCompiler.prepare_trace(sqlLinked);
      assert.equal(sqlPrep.capabilities.storage, 'sql');
      const sqlOpt = optimizeMapped(null, sqlPrep.wasm, sqlPrep.map, join(workDir, 'l924-sql'));
      const sqlBuilt = await sharedCompiler.build_trace({
        linked: sqlOpt.wasm, map: sqlOpt.map, identity: id,
        factory: sdkSources.factory, loader: sdkSources.loader,
        vfs: sdkSources.vfs, sql: sdkSources.sql, worker: sdkSources.worker, sqlite: sdkSources.sqlite,
        process: sdkSources.process, threads: sdkSources.threads,
      });
      assert.deepEqual(Object.keys(sqlBuilt.companions).sort(), ['app.sqlite3.wasm', 'app.worker.mjs']);
      assert.equal(Buffer.compare(Buffer.from(sqlBuilt.companions['app.sqlite3.wasm']), Buffer.from(sdkSources.sqlite)), 0);
      assert.ok(sqlBuilt.mjs.includes('titanBrowserSql'));
      assert.ok(sqlBuilt.mjs.includes(`sha256: "${sqliteSha}"`), 'missing embedded sqlite3 SHA-256');
      assert.ok(!sqlBuilt.mjs.includes('titanBrowserThreads'));

      // 3. L976: Thread runtime alone (no storage)
      const thrApp = {
        'main.titan': 'local thread = import "thread"\n' +
          'function main(_args: {string}): integer\n  const tx, rx = thread.channel<|integer|>(1)\n  tx:close()\n  rx:close()\n  return 0\nend\n',
      };
      const { linked: thrLinked } = await emitAndLink(sharedCompiler, sharedWorker, thrApp, id);
      const thrPrep = await sharedCompiler.prepare_trace(thrLinked);
      assert.deepEqual(thrPrep.capabilities, { storage: null, process: false, threads: true });
      const thrOpt = optimizeMapped(null, thrPrep.wasm, thrPrep.map, join(workDir, 'l976-thr'));
      await assert.rejects(sharedCompiler.build_trace({
        linked: thrOpt.wasm, map: thrOpt.map, identity: id, factory: sdkSources.factory, loader: sdkSources.loader,
      }), /missing browser thread source/);
      const thrBuilt = await sharedCompiler.build_trace({
        linked: thrOpt.wasm, map: thrOpt.map, identity: id,
        factory: sdkSources.factory, loader: sdkSources.loader, threads: sdkSources.threads,
      });
      assert.deepEqual(thrBuilt.companions, {});
      assert.ok(thrBuilt.mjs.includes('titanBrowserThreads'));
      assert.ok(thrBuilt.mjs.includes('titanBrowserThreads.boot?.(create);\n'));
      assert.ok(!thrBuilt.mjs.includes('titanBrowserStorage'));
      writeFileSync(join(workDir, 'l976-thr-app.mjs'), thrBuilt.mjs);
      execFileSync(process.execPath, ['--check', join(workDir, 'l976-thr-app.mjs')], { stdio: 'pipe' });

      // 4. L976: Thread + SQLite3 storage together
      const bothApp = {
        'main.titan': 'local thread = import "thread"\nlocal sqlite3 = import "sqlite3"\n' +
          'function main(_args: {string}): integer\n  const tx, rx = thread.channel<|integer|>(1)\n' +
          '  tx:close()\n  rx:close()\n  const db = sqlite3.connect(":memory:")\n  db:close()\n  return 0\nend\n',
      };
      const { linked: bothLinked } = await emitAndLink(sharedCompiler, sharedWorker, bothApp, id);
      const bothPrep = await sharedCompiler.prepare_trace(bothLinked);
      assert.equal(bothPrep.capabilities.storage, 'sql');
      assert.equal(bothPrep.capabilities.threads, true);
      const bothOpt = optimizeMapped(null, bothPrep.wasm, bothPrep.map, join(workDir, 'l976-both'));
      await assert.rejects(sharedCompiler.build_trace({
        linked: bothOpt.wasm, map: bothOpt.map, identity: id,
        factory: sdkSources.factory, loader: sdkSources.loader,
        vfs: sdkSources.vfs, sql: sdkSources.sql, worker: sdkSources.worker, sqlite: sdkSources.sqlite,
      }), /missing browser thread source/);
      await assert.rejects(sharedCompiler.build_trace({
        linked: bothOpt.wasm, map: bothOpt.map, identity: id,
        factory: sdkSources.factory, loader: sdkSources.loader, threads: sdkSources.threads,
      }), /missing browser storage sources/);
      const bothBuilt = await sharedCompiler.build_trace({
        linked: bothOpt.wasm, map: bothOpt.map, identity: id,
        factory: sdkSources.factory, loader: sdkSources.loader,
        vfs: sdkSources.vfs, sql: sdkSources.sql, worker: sdkSources.worker, sqlite: sdkSources.sqlite,
        process: sdkSources.process, threads: sdkSources.threads,
      });
      assert.deepEqual(Object.keys(bothBuilt.companions).sort(), ['app.sqlite3.wasm', 'app.worker.mjs']);
      assert.equal(Buffer.compare(Buffer.from(bothBuilt.companions['app.sqlite3.wasm']), Buffer.from(sdkSources.sqlite)), 0);
      assert.ok(bothBuilt.mjs.includes(`sha256: "${sqliteSha}"`));
      assert.ok(bothBuilt.mjs.includes('titanBrowserStorage'));
      assert.ok(bothBuilt.mjs.includes('titanBrowserSql'));
      assert.ok(bothBuilt.mjs.includes('titanBrowserThreads'));
      writeFileSync(join(workDir, 'l976-both-app.mjs'), bothBuilt.mjs);
      execFileSync(process.execPath, ['--check', join(workDir, 'l976-both-app.mjs')], { stdio: 'pipe' });
    },
  ],
  [
    'cli.playground_smoke.test_post_opt_trace_parity_and_stack_trap',
    async () => {
      // L1045: multi-frame json.decode post-opt DWARF parity + unstripped guard + 256 KiB stack trap!
      const id = 'fedcba9876543210'.repeat(4);
      const jsonProg = 'local json = import "json"\n' +
        'local function bad_json(): integer\n' +
        '  local v = json.decode("{unclosed")\n' +
        '  if v ~= nil then return 1 end\n  return 0\nend\n' +
        'local function middle_frame(): integer\n  return bad_json()\nend\n' +
        'function main(_args: {string}): integer\n  return middle_frame()\nend\n';
      const { linked: rawLinked } = await emitAndLink(sharedCompiler, sharedWorker, { 'main.titan': jsonProg }, id);
      const prep = await sharedCompiler.prepare_trace(rawLinked);
      // Binaryen skips inlining-optimizing and duplicate-function-elimination
      // when DWARF is present (P3), while running both on DWARF-stripped
      // pre-mapped images (P4). Match build/link.titan's frame-preserving skip
      // flags for frame-policy parity (P3 === P4), then also verify unmodified
      // production -O2 P4 symbolization below.
      const framePolicyFlags = [
        '--skip-pass=inlining-optimizing',
        '--skip-pass=duplicate-function-elimination',
      ];
      const opt = optimizeMapped(rawLinked, prep.wasm, prep.map, join(workDir, 'l1045-json'), '-O2', framePolicyFlags);
      const p3 = await sharedCompiler.build_trace({
        linked: opt.postOptDwarf, identity: id, factory: sdkSources.factory, loader: sdkSources.loader,
      });
      const p4 = await sharedCompiler.build_trace({
        linked: opt.wasm, map: opt.map, identity: id, factory: sdkSources.factory, loader: sdkSources.loader,
      });
      assert.deepEqual(prep.capabilities, p4.capabilities);
      // B7 (L1045): p3 and p4 compiled Wasm modules must expose identical import and export inventories.
      const p3Mod = await WebAssembly.compile(p3.wasm);
      const p4Mod = await WebAssembly.compile(p4.wasm);
      assert.deepEqual(WebAssembly.Module.imports(p3Mod), WebAssembly.Module.imports(p4Mod));
      assert.deepEqual(WebAssembly.Module.exports(p3Mod), WebAssembly.Module.exports(p4Mod));
      // Unstripped DWARF refused when precomputed map is supplied!
      await assert.rejects(sharedCompiler.build_trace({
        linked: rawLinked, map: opt.map, identity: id, factory: sdkSources.factory, loader: sdkSources.loader,
      }), /unstripped DWARF section in pre-mapped image/);

      const r3 = await runBuiltImage(p3, join(workDir, 'l1045-p3'));
      const r4 = await runBuiltImage(p4, join(workDir, 'l1045-p4'));
      assert.notEqual(r3.status, 0);
      assert.notEqual(r4.status, 0);
      const d3 = r3.stderr + String(r3.error || '');
      const d4 = r4.stderr + String(r4.error || '');
      assert.equal(d3, d4, `p3 vs p4 trace mismatch:\n--- P3 ---\n${d3}\n--- P4 ---\n${d4}`);
      assert.ok(d4.includes('json.titan:') && d4.includes('in titan.json.decode'), d4);
      assert.ok(d4.includes('parser.titan:') && d4.includes('in titan.json.parse_document'), d4);
      assert.ok(d4.includes('main.titan:3: in main.bad_json'), d4);
      assert.ok(d4.includes('main.titan:8: in main.middle_frame'), d4);
      assert.ok(d4.includes('main.titan:11: in main.main'), d4);

      // Production -O2 P4 (unmodified linkPlan.optimizer_flags): keep full
      // Binaryen optimization enabled and verify module inventory plus ordered
      // symbolized frames, allowing an inlined callee location on titan.json.decode.
      const prodOpt = optimizeMapped(null, prep.wasm, prep.map, join(workDir, 'l1045-json-prod'));
      const prodP4 = await sharedCompiler.build_trace({
        linked: prodOpt.wasm, map: prodOpt.map, identity: id, factory: sdkSources.factory, loader: sdkSources.loader,
      });
      assert.deepEqual(prep.capabilities, prodP4.capabilities);
      const prodMod = await WebAssembly.compile(prodP4.wasm);
      assert.deepEqual(WebAssembly.Module.imports(prodMod), WebAssembly.Module.imports(p3Mod));
      assert.deepEqual(WebAssembly.Module.exports(prodMod), WebAssembly.Module.exports(p3Mod));
      await assert.rejects(sharedCompiler.build_trace({
        linked: rawLinked, map: prodOpt.map, identity: id, factory: sdkSources.factory, loader: sdkSources.loader,
      }), /unstripped DWARF section in pre-mapped image/);
      const prodRun = await runBuiltImage(prodP4, join(workDir, 'l1045-p4-prod'));
      assert.notEqual(prodRun.status, 0);
      const dProd = prodRun.stderr + String(prodRun.error || '');
      const parityLines = d4.trimEnd().split('\n');
      const prodLines = dProd.trimEnd().split('\n');
      assert.equal(prodLines.length, parityLines.length, `production -O2 trace line count mismatch:\n--- PARITY ---\n${d4}\n--- PROD ---\n${dProd}`);
      for (let i = 0; i < parityLines.length; i++) {
        if (parityLines[i].includes(': in titan.json.decode')) {
          assert.match(prodLines[i], /^\t[^\s:]+:[1-9]\d*: in titan\.json\.decode$/, `unexpected decode frame in production -O2 trace:\n${dProd}`);
        } else {
          assert.equal(prodLines[i], parityLines[i], `production -O2 trace line ${i + 1} mismatch:\n--- PARITY ---\n${d4}\n--- PROD ---\n${dProd}`);
        }
      }

      // Coroutine 256 KiB stack-check oracle: shallow (16) -> SUM=16; deep (2000) -> unreachable trap!
      const makeRec = (depth) => 'local async = import "async"\nlocal io = import "io"\n' +
        'local function recurse(n: integer): integer\n  if n <= 0 then return 0 end\n' +
        '  do\n    return recurse(n - 1) + 1\n  catch\n    raise\n  end\nend\n' +
        'function main(_args: {string}): integer\n' +
        '  local t = async.run<|integer, value|>(function(): integer\n' +
        `    return recurse(${depth})\n  end)\n` +
        '  case async.join(t)\n  when succeeded(v) then\n    io.print("SUM=" .. v)\n    return 0\n' +
        '  when failed(err) then\n    raise err\n  else\n    return 2\n  end\nend\n';

      const { linked: shRaw } = await emitAndLink(sharedCompiler, sharedWorker, { 'main.titan': makeRec(16) }, id);
      const shPrep = await sharedCompiler.prepare_trace(shRaw);
      const shOpt = optimizeMapped(null, shPrep.wasm, shPrep.map, join(workDir, 'l1045-sh'));
      const shBuilt = await sharedCompiler.build_trace({
        linked: shOpt.wasm, map: shOpt.map, identity: id, factory: sdkSources.factory, loader: sdkSources.loader,
      });
      const shRun = await runBuiltImage(shBuilt, join(workDir, 'l1045-sh-run'));
      assert.equal(shRun.status, 0, shRun.stderr);
      assert.equal(shRun.stdout, 'SUM=16\n');

      const { linked: dpRaw } = await emitAndLink(sharedCompiler, sharedWorker, { 'main.titan': makeRec(2000) }, id);
      const rawExports = new Set(WebAssembly.Module.exports(await WebAssembly.compile(dpRaw)).map((e) => e.name));
      assert.equal(rawExports.has('__set_stack_limits'), false);
      const dpPrep = await sharedCompiler.prepare_trace(dpRaw);
      const dpOpt = optimizeMapped(null, dpPrep.wasm, dpPrep.map, join(workDir, 'l1045-dp'));
      const optExports = new Set(WebAssembly.Module.exports(await WebAssembly.compile(dpOpt.wasm)).map((e) => e.name));
      assert.equal(optExports.has('__set_stack_limits'), true);
      const dpBuilt = await sharedCompiler.build_trace({
        linked: dpOpt.wasm, map: dpOpt.map, identity: id, factory: sdkSources.factory, loader: sdkSources.loader,
      });
      const dpRun = await runBuiltImage(dpBuilt, join(workDir, 'l1045-dp-run'));
      assert.notEqual(dpRun.status, 0);
      assert.match(dpRun.stderr + String(dpRun.error || ''), /unreachable/i);
    },
  ],
  [
    'cli.playground_smoke.test_virtual_dts_bindgen_provenance_incremental_and_pg8',
    async () => {
      // L1449: multi-file virtual .d.ts (dom.d.ts + three.d.ts + main.titan) across all 5 ops!
      const DOM_DTS = `interface HTMLElement {}
interface HTMLCanvasElement extends HTMLElement {
    width: TitanInt;
    height: TitanInt;
}
interface Document {
    /**
     * Create a fresh canvas element.
     * @titan-rename create_canvas
     */
    createElement(tag: "canvas"): HTMLCanvasElement;
}
/** @titan-root globalThis.document */
declare const doc: Document;
`;
      const THREE_DTS = `import * as THREE from "three";
/** @titan-options */
interface RendererParams {
    canvas?: HTMLCanvasElement;
    antialias?: boolean;
}
declare namespace THREE {
    class WebGLRenderer {
        constructor(params?: RendererParams);
        /** Resize the WebGL drawing buffer. */
        setSize(w: TitanInt, h: TitanInt): void;
    }
}
`;
      const APP_MAIN = `local dom = import "dom"
local three = import "three"

function main(_: {string}): integer
  const d = dom.doc()
  defer d:close()
  const c = d:create_canvas()
  defer c:close()
  const r = three.WebGLRenderer.new(three.RendererParams { canvas = c, antialias = true })
  defer r:close()
  r:set_size(640, 400)
  return 0
end
`;
      const project = { 'dom.d.ts': DOM_DTS, 'three.d.ts': THREE_DTS, 'main.titan': APP_MAIN };
      const gen = await sharedCompiler.generate_dts(project);
      assert.deepEqual(gen.diagnostics, []);
      assert.ok(gen.files['dom.browser.titan'].includes('-- Generated by titan-dts-gen'));
      assert.ok(gen.files['three.browser.titan'].includes('-- Generated by titan-dts-gen'));
      assert.ok(gen.bindings['dom.bindings.mjs'].includes('// Generated by titan-dts-gen'));
      assert.ok(gen.bindings['three.bindings.mjs'].includes('// Generated by titan-dts-gen'));
      assert.ok(typeof gen.combined_bindings === 'string' && gen.combined_bindings.includes('// Generated by titan-dts-gen'));
      assert.deepEqual(gen.imports, ['three']);
      assert.ok(gen.requested_roots.includes('globalThis.document'), JSON.stringify(gen.requested_roots));
      assert.ok(gen.requested_global_anchors.includes('Document'), JSON.stringify(gen.requested_global_anchors));
      assert.ok(gen.requested_global_anchors.includes('HTMLCanvasElement'), JSON.stringify(gen.requested_global_anchors));
      assert.deepEqual(await sharedCompiler.check(project), []);
      // B7 (L1449): hover on set_size shows signature + JSDoc summary and omits declaration span.
      const hSize = await sharedCompiler.hover(project, { path: 'main.titan', offset: APP_MAIN.indexOf('set_size') + 2 });
      assert.ok(hSize && hSize.signature.includes('set_size'), JSON.stringify(hSize));
      assert.ok(hSize.summary && hSize.summary.includes('Resize the WebGL drawing buffer'), hSize.summary);
      assert.equal(hSize.declaration, undefined);
      const hCreate = await sharedCompiler.hover(project, { path: 'main.titan', offset: APP_MAIN.indexOf('create_canvas') + 2 });
      assert.ok(hCreate && hCreate.signature.includes('create_canvas'));

      // B7 (L1449): cursors inside *.d.ts return null on hover & complete, AFTER project validation!
      assert.equal(await sharedCompiler.hover(project, { path: 'dom.d.ts', offset: 0 }), null);
      assert.equal(await sharedCompiler.complete(project, { path: 'dom.d.ts', offset: 0 }), null);
      assert.equal(await sharedCompiler.complete(project, { path: 'three.d.ts', offset: 20 }), null);
      for (const badExtra of [
        { '../escape.titan': 'function x(): integer return 0 end\n' },
        { 'titan/reserved.titan': 'function x(): integer return 0 end\n' },
      ]) {
        const badProj = { 'dom.d.ts': DOM_DTS, ...badExtra };
        await assert.rejects(sharedCompiler.hover(badProj, { path: 'dom.d.ts', offset: 0 }), /invalid project path|reserved titan\/ mount|shadows/i);
        await assert.rejects(sharedCompiler.complete(badProj, { path: 'dom.d.ts', offset: 0 }), /invalid project path|reserved titan\/ mount|shadows/i);
      }

      // B7 (L1449): import completion and member completion offer generated .d.ts modules & methods.
      const impSrc = 'local t = import "th"\nfunction main(_: {string}): integer return 0 end\n';
      const impComp = await sharedCompiler.complete(
        { 'dom.d.ts': DOM_DTS, 'three.d.ts': THREE_DTS, 'main.titan': impSrc },
        { path: 'main.titan', offset: impSrc.indexOf('"th"') + 3 },
      );
      assert.ok(impComp && impComp.items.some((i) => i.label === 'three') && impComp.items.some((i) => i.label === 'dom'),
        JSON.stringify(impComp));
      const compDts = await sharedCompiler.complete(
        { ...project, 'main.titan': APP_MAIN.replace('r:set_size(640, 400)', 'r:set_(640, 400)') },
        { path: 'main.titan', offset: APP_MAIN.indexOf('r:set_size') + 6 },
      );
      assert.ok(compDts && compDts.items.some((i) => i.label === 'set_size'));
      const emDts = await sharedCompiler.emit(project, '1122334455667788'.repeat(4));
      assert.deepEqual(emDts.diagnostics, []);
      assert.deepEqual(emDts.units.map((u) => u.name), ['dom', 'main', 'three']);

      // B7 (L1449): broken .d.ts + dependent isolation alongside unrelated healthy audio.d.ts!
      const isoProj = {
        'dom.d.ts': 'interface HTMLCanvasElement { bad(x: unknown): void; }\n',
        'three.d.ts': 'interface Renderer { mount(c: HTMLCanvasElement): void; }\n',
        'audio.d.ts': '/** @titan-nominal */ interface AudioCtx { readonly sampleRate: number; }\n',
        'main.titan': 'local a = import "audio"\nfunction f(c: a.AudioCtx): float return c:sample_rate() end\n' +
          'function main(_: {string}): integer return 0 end\n',
      };
      const isoGen = await sharedCompiler.generate_dts(isoProj);
      assert.ok(isoGen.diagnostics.length >= 2, JSON.stringify(isoGen.diagnostics));
      assert.equal(isoGen.files['dom.browser.titan'], undefined);
      assert.equal(isoGen.files['three.browser.titan'], undefined);
      assert.equal(typeof isoGen.files['audio.browser.titan'], 'string');
      const isoChk = await sharedCompiler.check(isoProj);
      assert.ok(isoChk.some((d) => d.at?.path === 'dom.d.ts'), JSON.stringify(isoChk));
      assert.ok(!isoChk.some((d) => d.at?.path === 'main.titan'), JSON.stringify(isoChk));
      const isoEmit = await sharedCompiler.emit(isoProj, '1122334455667788'.repeat(4));
      assert.deepEqual(isoEmit.units, []);
      assert.ok(isoEmit.diagnostics.length >= 2);

      // B7 (L1449): all 4 user-file collisions (flat, variant, folder, .bindings.mjs).
      for (const [k, v] of [
        ['dom.titan', 'function x(): integer return 1 end\n'],
        ['dom.browser.titan', 'function x(): integer return 1 end\n'],
        ['dom/dom.titan', 'function x(): integer return 1 end\n'],
        ['dom.bindings.mjs', 'export default () => ({});\n'],
      ]) {
        const colProj = { 'dom.d.ts': DOM_DTS, 'main.titan': 'function main(_: {string}): integer return 0 end\n', [k]: v };
        const colGen = await sharedCompiler.generate_dts(colProj);
        assert.ok(colGen.diagnostics.length > 0, `expected collision diagnostic for ${k}`);
        const colEmit = await sharedCompiler.emit(colProj, '1122334455667788'.repeat(4));
        assert.deepEqual(colEmit.units, []);
        assert.ok(colEmit.diagnostics.length > 0);
      }

      // B7 (L1449): adversarial depth-72 nesting & malformed symbol/namespace/return sinks beside healthy module.
      const deepGen = await sharedCompiler.generate_dts({
        'deep.d.ts': `type Deep = ${'('.repeat(72)}number${')'.repeat(72)};\n`,
      });
      assert.ok(deepGen.diagnostics.length >= 1 && deepGen.diagnostics[0].at?.path === 'deep.d.ts', JSON.stringify(deepGen.diagnostics));
      const c12Proj = {
        'bad_sym.d.ts': '/** @titan-rename 123bad */\ninterface BadName { x: number; }\n/** @titan-sync */\ntype BadCb = (a: BadName) => void;\n',
        'bad_ns.d.ts': 'import * as M from "pkg-a";\n/** @titan-module pkg-b */\ndeclare namespace M {\n  class Item { ping(): void; }\n  function make(): Item;\n}\n',
        'bad_ret.d.ts': 'declare function status(): "ok";\n/** @titan-nominal */ interface S { tag(): "ok"; none(): null; deep(): Promise<Promise<number>>; }\n',
        'healthy.d.ts': '/** @titan-nominal */ interface OkSvc { readonly ready: boolean; }\n',
        'main.titan': 'local h = import "healthy"\nfunction ok(s: h.OkSvc): boolean return s:ready() end\nfunction main(_: {string}): integer return 0 end\n',
      };
      const c12Gen = await sharedCompiler.generate_dts(c12Proj);
      assert.equal(c12Gen.files['bad_sym.browser.titan'], undefined);
      assert.equal(c12Gen.files['bad_ns.browser.titan'], undefined);
      assert.equal(c12Gen.files['bad_ret.browser.titan'], undefined);
      assert.equal(typeof c12Gen.files['healthy.browser.titan'], 'string');
      for (const badPath of ['bad_sym.d.ts', 'bad_ns.d.ts', 'bad_ret.d.ts']) {
        assert.ok(c12Gen.diagnostics.some((d) => d.at?.path === badPath), `missing diagnostic for ${badPath}`);
      }
      assert.ok((await sharedCompiler.check(c12Proj)).length >= 3);

      // Traversal @dts_origin outside project root is discarded (origin == undefined).
      const handDoc = '--- probe\n-- @dts_origin ../outside.d.ts:1:2:5\nfunction foo(): integer return 10 end\n';
      const handMain = 'local b = import "api"\nfunction main(_: {string}): integer return b.foo() end\n';
      const hTrav = await sharedCompiler.hover(
        { 'api.titan': handDoc, 'main.titan': handMain },
        { path: 'main.titan', offset: handMain.indexOf('foo()') + 1 },
      );
      assert.ok(hTrav && hTrav.signature === 'api.foo(): integer' && hTrav.origin === undefined && hTrav.declaration,
        JSON.stringify(hTrav));

      // L1707: nested gfx/scene.d.ts named-param hover + @titan-path prose + nested origin provenance (no @dts_origin in tags)
      const NESTED_DTS = `/** A 3D scene node. */
class Node3D {
    constructor(label: string);
    /**
     * @titan-path call rotation.set
     * @titan-rename set_rotation
     */
    setRotation(x: number, y: number, z: number): void;
    readonly rotation: Vec3;
}
interface Vec3 {
    set(x: number, y: number, z: number): void;
}
`;
      const NESTED_MAIN = `local g = import "gfx.scene"

local function orient(node: g.Node3D): ()
    node:set_rotation(1.0, 2.0, 3.0)
end

function main(_args: {string}): integer
    const n = g.Node3D("probe")
    defer n:close()
    orient(n)
    return 0
end
`;
      const nestedProj = { 'gfx/scene.d.ts': NESTED_DTS, 'main.titan': NESTED_MAIN };
      assert.deepEqual(await sharedCompiler.check(nestedProj), []);
      const hRot = await sharedCompiler.hover(nestedProj, { path: 'main.titan', offset: NESTED_MAIN.indexOf('set_rotation(') + 2 });
      assert.ok(hRot, 'expected hover on set_rotation');
      assert.equal(hRot.signature, 'gfx.scene.Node3D:set_rotation(x: float, y: float, z: float): ()');
      assert.ok(hRot.summary && hRot.summary.includes('Node3D#setRotation(x: number, y: number, z: number): void'), hRot.summary);
      assert.ok(hRot.summary.includes('gfx/scene.d.ts:8') && hRot.summary.includes('rotation.set') && hRot.summary.includes('@titan-path'), hRot.summary);
      assert.deepEqual(hRot.origin, { path: 'gfx/scene.d.ts', line: 8, col: 5, endCol: 16 });
      assert.ok(!hRot.tags || !hRot.tags.some((t) => t.name === 'dts_origin'));
      // Qualified type annotation (`node: g.Node3D`) hovers record with Functions (`new` first), Methods, and origin.
      const typeAt = NESTED_MAIN.indexOf('g.Node3D');
      const hType = await sharedCompiler.hover(nestedProj, { path: 'main.titan', offset: typeAt + 3 });
      assert.ok(hType, 'expected hover on g.Node3D');
      assert.equal(hType.signature, 'record gfx.scene.Node3D');
      assert.equal(hType.summary, 'A 3D scene node.');
      assert.deepEqual(hType.origin, { path: 'gfx/scene.d.ts', line: 2, col: 7, endCol: 13 });
      const byHead = Object.fromEntries((hType.sections || []).map((s) => [s.heading, s.lines]));
      assert.ok(Array.isArray(byHead.Functions) && byHead.Functions[0] === 'gfx.scene.Node3D.new(label: string): gfx.scene.Node3D', JSON.stringify(byHead));
      assert.ok(Array.isArray(byHead.Methods) && byHead.Methods.includes('gfx.scene.Node3D:set_rotation(x: float, y: float, z: float): ()'), JSON.stringify(byHead));
      // Module qualifier (`g` in `g.Node3D`) hovers `module gfx.scene` with `Members`.
      const hMod = await sharedCompiler.hover(nestedProj, { path: 'main.titan', offset: typeAt });
      assert.ok(hMod && hMod.signature === 'module gfx.scene' && hMod.sections?.[0]?.heading === 'Members', JSON.stringify(hMod));

      // L1781: incremental edits, transitive .d.ts invalidation, error recovery, and emit isolation!
      const BASE_DTS = 'declare function scale(x: number): number;\n';
      const LIB_OK = 'local api = import "api"\nfunction calc(n: float): float\n  return api.scale(n)\nend\n';
      const MAIN_OK = 'local lib = import "lib"\nfunction main(_args: {string}): integer\n  const _ = lib.calc(2.0)\n  return 0\nend\n';
      const incProj = { 'api.d.ts': BASE_DTS, 'lib.titan': LIB_OK, 'main.titan': MAIN_OK };
      assert.deepEqual(await sharedCompiler.check(incProj), []);
      const editedMain = {
        ...incProj,
        'main.titan': MAIN_OK + '\nlocal function extra_probe(k: integer): integer\n  return k + 1\nend\n',
      };
      assert.deepEqual(await sharedCompiler.check(editedMain), []);
      const hEp = await sharedCompiler.hover(editedMain, { path: 'main.titan', offset: editedMain['main.titan'].indexOf('extra_probe(') + 2 });
      assert.equal(hEp.signature, 'main.extra_probe(k: integer): integer');
      // Edit api.d.ts -> transitive invalidation flags lib.titan!
      const brokenDts = { ...incProj, 'api.d.ts': 'declare function scale(x: number, y: number): number;\n' };
      const dtsDiags = await sharedCompiler.check(brokenDts);
      assert.ok(dtsDiags.length > 0 && dtsDiags[0].at?.path === 'lib.titan', JSON.stringify(dtsDiags));
      // Syntax/semantic error in api.d.ts -> flagged on api.d.ts, then clean recovery!
      const badDts = { ...incProj, 'api.d.ts': 'interface Broken {\n    fn(): unknown_bad_type;\n}\n' };
      const badDiags = await sharedCompiler.check(badDts);
      assert.ok(badDiags.length > 0 && badDiags[0].at?.path === 'api.d.ts', JSON.stringify(badDiags));
      assert.deepEqual(await sharedCompiler.check(incProj), []);
      // File deletion -> failure; restore -> clean; emit isolated.
      assert.ok((await sharedCompiler.check({ 'api.d.ts': BASE_DTS, 'main.titan': MAIN_OK })).length > 0);
      assert.deepEqual(await sharedCompiler.check(incProj), []);
      const incEmit = await sharedCompiler.emit(incProj, '2233445566778899'.repeat(4));
      assert.deepEqual(incEmit.diagnostics, []);
      assert.deepEqual(incEmit.units.map((u) => u.name), ['api', 'lib', 'main']);

      // L1949 (PG-8): accurate hover docs for imported/inferred/explicit roots and documented options fields!
      const PG8_DTS = `import * as THREE from "three";
/** @titan-options */
interface Cfg {
    /**
     * Enable shadows.
     * Uses soft PCF filtering.
     */
    shadows?: boolean;
}
interface Stage {
    ping(): void;
}
/** @titan-root globalThis.appStage */
declare const explicitRoot: Stage;
/** @titan-root THREE.Scene */
declare const importRoot: Stage;
declare const inferredRoot: Stage;
`;
      const PG8_MAIN = `local api = import "api"
function main(_args: {string}): integer
    const c: api.Cfg = { shadows = true }
    const _s = c.shadows
    const a = api.explicit_root()
    defer a:close()
    const b = api.import_root()
    defer b:close()
    const d = api.inferred_root()
    defer d:close()
    return 0
end
`;
      const pg8Proj = { 'api.d.ts': PG8_DTS, 'main.titan': PG8_MAIN };
      assert.deepEqual(await sharedCompiler.check(pg8Proj), []);
      const hExp = await sharedCompiler.hover(pg8Proj, { path: 'main.titan', offset: PG8_MAIN.indexOf('explicit_root(') + 2 });
      assert.ok(hExp && hExp.summary.includes('reads root `globalThis.appStage` via `@titan-root`'), hExp?.summary);
      const hImp = await sharedCompiler.hover(pg8Proj, { path: 'main.titan', offset: PG8_MAIN.indexOf('import_root(') + 2 });
      assert.ok(hImp && hImp.summary.includes('reads root `three#Scene` via `@titan-root`'), hImp?.summary);
      const hInf = await sharedCompiler.hover(pg8Proj, { path: 'main.titan', offset: PG8_MAIN.indexOf('inferred_root(') + 2 });
      assert.ok(hInf && hInf.summary.includes('reads root `roots.inferredRoot`.'), hInf?.summary);
      assert.ok(!hInf.summary.includes('@titan-root'));
      const hField = await sharedCompiler.hover(pg8Proj, { path: 'main.titan', offset: PG8_MAIN.indexOf('c.shadows') + 3 });
      assert.ok(hField, 'expected hover on c.shadows');
      assert.equal(hField.summary, 'Enable shadows.');
      assert.ok(hField.description && hField.description.includes('Uses soft PCF filtering.'), hField.description);
      assert.ok(hField.description.includes('Corresponds to `Cfg#shadows?: boolean` from `api.d.ts:8`.'), hField.description);
      assert.deepEqual(hField.origin, { path: 'api.d.ts', line: 8, col: 5, endCol: 12 });
    },
  ],
  [
    'cli.playground_smoke.test_extra_providers_live_link_and_disposal',
    async () => {
      if (packages) {
        const readPkg = async (stem) => {
          const manifest = JSON.parse(await readFile(join(packages, `${stem}.lock.json`), 'utf8'));
          const archiveGz = new Uint8Array(await readFile(join(packages, manifest.archive.path)));
          const archive = checkCanonicalGzip(archiveGz, null, manifest.lock.archive_sha256);
          assert.equal(archive.length, manifest.archive.bytes);
          return {
            lock: manifest.lock,
            archive,
            catalog: new Uint8Array(await readFile(join(packages, manifest.catalog.path))),
          };
        };
        const za = await readPkg('za');
        const zb = await readPkg('zb');
        assert.deepEqual(Object.keys(za.lock).sort(), [
          'abi_key', 'archive_sha256', 'catalog_sha256', 'format', 'members_sha256', 'name', 'sdk_sha256',
        ]);
        assert.equal(za.lock.format, '2');

        const withProv = await openCompiler({
          ...sharedAssets,
          providers: [{ lock: zb.lock, catalog: zb.catalog }, { lock: za.lock, catalog: za.catalog }],
        });
        try {
          const app = {
            'main.titan': `local io = import "io"
local zb = import "zb"

function main(_args: {string}): integer
  local parts = zb.pair()
  io.print(zb.total(parts))
  return zb.total(parts)
end
`,
          };
          assert.deepEqual(await withProv.check(app), []);
          const pairAt = app['main.titan'].indexOf('pair()');
          assert.equal((await withProv.hover(app, { path: 'main.titan', offset: pairAt + 1 })).signature, 'zb.pair(): zb.Pair');
          const memSrc = app['main.titan'].replace('zb.total(parts)', 'zb.to(parts)');
          const memComp = await withProv.complete({ 'main.titan': memSrc }, { path: 'main.titan', offset: memSrc.indexOf('zb.to(') + 5 });
          assert.ok(memComp.items.some((i) => i.label === 'total' && i.kind === 'function'));

          const id = 'aabbccddeeff0011'.repeat(4);
          const { emitted, linked } = await emitAndLink(
            withProv,
            sharedWorker,
            app,
            id,
            { '/work/zb.a': zb.archive, '/work/za.a': za.archive },
            ['/work/zb.a', '/work/za.a'],
          );
          assert.deepEqual(emitted.units.map((u) => u.name), ['main']);
          assert.deepEqual(emitted.providers, [
            { name: 'zb.a', archiveSha256: zb.lock.archive_sha256 },
            { name: 'za.a', archiveSha256: za.lock.archive_sha256 },
            { name: 'titan.a', archiveSha256: providerSha },
          ]);
          // Run the live linked app exercising zb -> za -> za_native.c (40 + 2 = 42)!
          const prep = await withProv.prepare_trace(linked);
          const opt = optimizeMapped(null, prep.wasm, prep.map, join(workDir, 'prov-opt'));
          const built = await withProv.build_trace({
            linked: opt.wasm, map: opt.map, identity: id, factory: sdkSources.factory, loader: sdkSources.loader,
          });
          const runRes = await runBuiltImage(built, join(workDir, 'prov-run'));
          assert.equal(runRes.status, 42, runRes.stderr);
          assert.equal(runRes.stdout, '42\n');

          // Shadowing a provider package is rejected for user .titan AND generated .d.ts outputs consistently (B5)!
          await assert.rejects(withProv.check({ ...app, 'za.titan': 'function base(): integer return 1 end\n' }), /shadows package 'za'/);
          for (const shadowMain of [
            'local z = import "za"\nfunction main(_: {string}): integer return z.base() end\n',
            'local z = import "za"\nfunction main(_: {string}): integer return z.other() end\n',
          ]) {
            const dtsShadow = { 'za.d.ts': 'declare function other(): number;\n', 'main.titan': shadowMain };
            await assert.rejects(withProv.generate_dts(dtsShadow), /shadows package 'za'/);
            await assert.rejects(withProv.check(dtsShadow), /shadows package 'za'/);
            await assert.rejects(withProv.emit(dtsShadow, id), /shadows package 'za'/);
          }
        } finally {
          await withProv.dispose();
        }

        // Format-2 lock tamper rejections!
        const flipped = zb.catalog.slice();
        flipped[flipped.length - 1] ^= 0xff;
        await assert.rejects(openCompiler({ ...sharedAssets, providers: [{ lock: zb.lock, catalog: flipped }] }), /catalog/i);
        await assert.rejects(openCompiler({ ...sharedAssets, providers: [{ lock: zb.lock, catalog: za.catalog }] }), /catalog/i);
        await assert.rejects(
          openCompiler({ ...sharedAssets, providers: [{ lock: { ...zb.lock, format: '1' }, catalog: zb.catalog }] }),
          /format/i,
        );
        await assert.rejects(
          openCompiler({ ...sharedAssets, providers: [{ lock: za.lock, catalog: za.catalog }, { lock: za.lock, catalog: za.catalog }] }),
          /duplicate|twice/i,
        );
      }

      // Independent second compiler & idempotent final disposal.
      const second = await openCompiler(sharedAssets);
      await sharedCompiler.dispose();
      await sharedCompiler.dispose();
      await assert.rejects(sharedCompiler.check({ 'main.titan': '' }), /disposed/);
      await assert.rejects(sharedCompiler.generate_dts({ 'main.titan': '' }), /disposed/);
      assert.deepEqual(await second.check({ 'main.titan': 'function main(_: {string}): integer return 0 end\n' }), []);
      await second.dispose();
      sharedWorker.dispose();
    },
  ],
];

try {
  await runCases(logFile || join(workDir, 'playground-smoke.log'), cases);
  console.log('PASS: ABI 3 playground smoke suite');
} finally {
  if (sharedCompiler) { try { await sharedCompiler.dispose(); } catch {} }
  if (sharedWorker) { try { sharedWorker.dispose(); } catch {} }
  rmSync(workDir, { recursive: true, force: true });
}
