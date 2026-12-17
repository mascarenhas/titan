#!/usr/bin/env node
// End-to-end live verification gate for Stage M6-C Slice C2:
//   Titan source -> playground_runner.mjs (TLB) -> llvm-worker.wasm (emit + lld link)
//   -> prepare_trace -> wasm-opt -> build_trace -> Node 26 JSPI execution (status 37 + DWARF traceback).
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { runCases } from './compiler_cases.mjs';
import { buildPlaygroundLlvmWorker } from './playground_llvm_worker.mjs';
import { openLlvmWorker, parseBrowserTargetPack } from '../titan-runtime/playground/llvm_worker.mjs';

const [, , outRoot, runnerMjs, browserSdkDir, llvmBuildDir, wasiSdkDir, wasmOptBin] = process.argv;
assert(outRoot && runnerMjs && browserSdkDir && llvmBuildDir && wasiSdkDir,
  'usage: node scripts/check_playground_llvm_worker.mjs OUT_DIR RUNNER_MJS BROWSER_SDK LLVM_BUILD WASI_SDK [WASM_OPT]');

const outDir = resolve(outRoot);
const runnerPath = resolve(runnerMjs);
const pw = resolve(browserSdkDir);
const llvmBuild = resolve(llvmBuildDir);
const wasiSdk = resolve(wasiSdkDir);
const wasmOpt = wasmOptBin || process.env.WASM_OPT || 'wasm-opt';

mkdirSync(outDir, { recursive: true });
const workRoot = mkdtempSync(join(outDir, 'pg-c2-'));

const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
const part = (b) => Buffer.concat([u32(Buffer.byteLength(b)), Buffer.from(b)]);
const frame = (ps) => Buffer.concat([u32(ps.length), ...ps.map(part)]);
const unpack = (b) => {
  let at = 4;
  return Array.from({ length: b.readUInt32LE(0) }, () => {
    const len = b.readUInt32LE(at);
    at += 4;
    return b.subarray(at, (at += len));
  });
};
const sha = (b) => createHash('sha256').update(b).digest();
const hex = (b) => sha(b).toString('hex');

function buildCatalog(envs, digest, abiKey) {
  const entries = Object.entries(envs).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const payload = Buffer.concat([
    Buffer.from('TPG\x01'), u32(3), abiKey, Buffer.from(digest), u32(entries.length),
    ...entries.flatMap(([n, b]) => [part(n), part(b)]),
  ]);
  return Buffer.concat([payload, sha(payload)]);
}

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function findClangBuiltins(wasiRoot) {
  const clangLib = join(wasiRoot, 'lib', 'clang');
  for (const ver of readdirSync(clangLib)) {
    for (const candidate of [
      join(clangLib, ver, 'lib', 'wasm32-unknown-wasip1', 'libclang_rt.builtins.a'),
      join(clangLib, ver, 'lib', 'wasi', 'libclang_rt.builtins-wasm32.a'),
    ]) {
      if (existsSync(candidate)) return candidate;
    }
  }
  throw new Error(`cannot locate libclang_rt.builtins.a under ${clangLib}`);
}

async function openCompilerRunner(packBytes) {
  const { default: createRunner } = await import(pathToFileURL(runnerPath).href);
  let waiting, resolveReply, remainder = Buffer.alloc(0);
  const queue = [];
  const image = createRunner({
    requireTrace: true,
    stdin() { return queue.length ? queue.shift() : new Promise((r) => { waiting = r; }); },
    stdout(chunk) {
      remainder = Buffer.concat([remainder, chunk]);
      if (remainder.length >= 4 && remainder.length >= remainder.readUInt32LE(0) + 4) {
        const len = remainder.readUInt32LE(0) + 4;
        const data = remainder.subarray(4, len);
        remainder = remainder.subarray(len);
        resolveReply(unpack(data));
      }
    },
    stderr(chunk) { process.stderr.write(chunk); },
  });
  const send = (b) => {
    if (waiting) { const w = waiting; waiting = null; w(b); } else queue.push(b);
  };
  const running = image.run([]);
  const request = async (b) => {
    const reply = new Promise((r) => { resolveReply = r; });
    send(part(b));
    return await Promise.race([reply, running.then((r) => { throw new Error('runner exited ' + JSON.stringify(r)); })]);
  };
  const boot = (await request(packBytes)).map(String);
  assert.deepEqual(boot, ['ok'], `runner boot failed: ${boot}`);
  return {
    call: (...args) => request(frame(args)),
    close: async () => {
      send(null);
      const r = await running;
      assert.equal(r.status, 0);
      await image.dispose();
    },
  };
}

function browserLinkArgs(unitPaths) {
  return [
    'wasm-ld',
    '-m', 'wasm32',
    '/sdk/crt1-reactor.o',
    '--entry', '_initialize',
    '--gc-sections',
    '--stack-first',
    '-z', 'stack-size=1048576',
    '--export-table',
    '--initial-heap=15728640',
    '--max-memory=2147483648',
    '--export=titan_browser_trace_identity',
    '--export=titan_browser_initialize',
    '--export=titan_browser_entry',
    '--export=titan_browser_close',
    '--export=__stack_pointer',
    '--export=__stack_low',
    '--export=__stack_high',
    '--export=titan_browser_export_malloc',
    '--export=titan_browser_export_free',
    ...unitPaths,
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
}

function optimizeWasm(prepWasm, prepMap, dir, optLevel = '-O2') {
  mkdirSync(dir, { recursive: true });
  const inWasm = join(dir, 'in.wasm');
  const inMap = join(dir, 'in.map');
  const outWasm = join(dir, 'out.wasm');
  const outMap = join(dir, 'out.map');
  writeFileSync(inWasm, prepWasm);
  writeFileSync(inMap, prepMap);
  execFileSync(wasmOpt, [
    optLevel, '--debuginfo', '--stack-check',
    '--enable-exception-handling', '--enable-multivalue', '--enable-bulk-memory',
    '--enable-mutable-globals', '--enable-sign-ext',
    '--enable-nontrapping-float-to-int', '--enable-reference-types',
    inWasm, '-ism', inMap, '-osm', outMap, '-osu', 'app.wasm.map', '-o', outWasm,
  ], { stdio: 'inherit' });
  return { wasm: readFileSync(outWasm), map: readFileSync(outMap, 'utf8') };
}

let builtWorkerPath = null;
let builtWorkerBytes = null;

const cases = [
  [
    'cli.playground_c2.test_build_and_audit_offline_wasm_llvm_lld_worker',
    async () => {
      builtWorkerPath = join(workRoot, 'llvm-worker.wasm');
      const gzPath = join(workRoot, 'llvm-worker.wasm.gz');
      const mapPath = join(workRoot, 'llvm-worker.map');
      const info = await buildPlaygroundLlvmWorker({
        out: builtWorkerPath,
        gzip: gzPath,
        map: mapPath,
        llvmBuild,
        llvmSrc: process.env.TITAN_WASM_LLVM_SRC || resolve(llvmBuild, '..', 'src', 'llvm-project-23.1.7.src'),
        wasiSdk,
        repo: REPO_ROOT,
      });
      assert.ok(info.rawBytes > 1024 * 1024, `worker too small: ${info.rawBytes}`);
      assert.ok(info.gzipBytes > 1024 * 1024 && info.gzipBytes < 25 * 1024 * 1024,
        `worker gzip size out of bounds: ${info.gzipBytes}`);
      assert.ok(info.importCount > 0 && info.exportCount >= 15);
      builtWorkerBytes = readFileSync(builtWorkerPath);
    },
  ],
  [
    'cli.playground_c2.test_end_to_end_tlb_emit_lld_link_determinism_errors_and_jspi_execution',
    async () => {
      const packBytes = readFileSync(join(pw, 'target.tpk'));
      const abiKey = packBytes.subarray(4, 36);
      const spec = parseBrowserTargetPack(packBytes);
      const titanArchive = readFileSync(join(pw, 'titan.a'));
      const sdkSha = hex(titanArchive);

      // Extract real 24 browser stdlib TTMD envelopes from titan.a.
      const arDir = join(workRoot, 'ar');
      mkdirSync(arDir, { recursive: true });
      execFileSync(join(wasiSdk, 'bin', 'llvm-ar'), ['x', join(pw, 'titan.a')], { cwd: arDir });
      const envs = {};
      for (const name of readdirSync(arDir)) {
        if (!/^titan_\w+\.o$/.test(name)) continue;
        const b = readFileSync(join(arDir, name));
        const at = b.indexOf('TTMD');
        assert.ok(at >= 0, `missing TTMD in ${name}`);
        const len = b.readUInt32LE(at + 8);
        envs[name.slice(0, -2).replaceAll('_', '.')] = b.subarray(at, at + len);
      }
      assert.equal(Object.keys(envs).length, 24);

      const runner = await openCompilerRunner(packBytes);
      const worker = await openLlvmWorker({ wasm: builtWorkerBytes });
      try {
        const sdkCat = buildCatalog(envs, sdkSha, abiKey);
        assert.deepEqual((await runner.call('open', sdkCat, sdkSha, '')).map(String), ['ok', 'true']);

        // Mount read-only browser runtime & sysroot link inputs in-memory.
        const syslib = join(pw, 'sysroot', 'lib', 'wasm32-wasip1');
        worker.mountFiles({
          '/sdk/crt1-reactor.o': readFileSync(join(syslib, 'crt1-reactor.o')),
          '/sdk/titan.a': titanArchive,
          '/sdk/titan-runtime.a': readFileSync(join(pw, 'lib', 'titan-runtime.a')),
          '/sdk/liblua.a': readFileSync(join(pw, 'lib', 'liblua.a')),
          '/sdk/libsetjmp.a': readFileSync(join(syslib, 'libsetjmp.a')),
          '/sdk/libwasi-emulated-getpid.a': readFileSync(join(syslib, 'libwasi-emulated-getpid.a')),
          '/sdk/libwasi-emulated-signal.a': readFileSync(join(syslib, 'libwasi-emulated-signal.a')),
          '/sdk/libwasi-emulated-process-clocks.a': readFileSync(join(syslib, 'libwasi-emulated-process-clocks.a')),
          '/sdk/libc.a': readFileSync(join(syslib, 'libc.a')),
          '/sdk/libclang_rt.builtins.a': readFileSync(findClangBuiltins(wasiSdk)),
        });

        // 1. Emit real multi-module program returning 37 and printing stdout.
        const id1 = 'a'.repeat(64);
        const calcSrc = 'function answer(base: integer): integer\n  return base + 30\nend\n';
        const mainSrc = 'local io = import "io"\nlocal calc = import "calc"\n' +
          'function main(args: {string}): integer\n  io.print("hello-playground-c2")\n' +
          '  return calc.answer(7) + #args\nend\n';
        const emitted = await runner.call('emit', id1, 'calc.titan', calcSrc, 'main.titan', mainSrc);
        assert.equal(emitted[0].toString(), 'ok', emitted[1].toString());
        const meta = JSON.parse(emitted[1].toString());
        assert.deepEqual(meta.diagnostics, []);
        assert.deepEqual(meta.units, ['calc', 'main']);
        const launcherTlb = emitted[2];
        const calcTlb = emitted[3];
        const mainTlb = emitted[4];

        // Emit determinism at both O0 and O2 + negative corrupt-TLB recovery.
        for (const optimized of [false, true]) {
          const a = worker.emitObject({ ...spec, optimized, commands: mainTlb });
          const b = worker.emitObject({ ...spec, optimized, commands: mainTlb });
          assert.ok(a.length > 256);
          assert.ok(Buffer.from(a).equals(Buffer.from(b)), `nondeterministic emitObject (optimized=${optimized})`);
        }
        assert.throws(() => worker.emitObject({ ...spec, optimized: false, commands: new Uint8Array([1, 2, 3]) }), /./);
        const launcherObj = worker.emitObject({ ...spec, optimized: true, commands: launcherTlb });
        const calcObj = worker.emitObject({ ...spec, optimized: true, commands: calcTlb });
        const mainObj = worker.emitObject({ ...spec, optimized: true, commands: mainTlb });

        // Negative link error recovery (missing calc.o -> undefined symbol), then clean deterministic link!
        assert.throws(() => worker.link({
          files: { '/work/launcher.o': launcherObj, '/work/main.o': mainObj },
          args: browserLinkArgs(['/work/launcher.o', '/work/main.o']),
        }), /undefined symbol/i);

        const linkFiles = { '/work/launcher.o': launcherObj, '/work/calc.o': calcObj, '/work/main.o': mainObj };
        const linkArgs = browserLinkArgs(['/work/launcher.o', '/work/calc.o', '/work/main.o']);
        const linked1 = worker.link({ files: linkFiles, args: linkArgs });
        const linked2 = worker.link({ files: linkFiles, args: linkArgs });
        assert.ok(Buffer.from(linked1).equals(Buffer.from(linked2)), 'nondeterministic in-memory lld link');

        const compiledRaw = await WebAssembly.compile(linked1);
        assert.equal(WebAssembly.Module.customSections(compiledRaw, 'name').length, 1, 'missing name section');
        assert.equal(WebAssembly.Module.customSections(compiledRaw, '.debug_line').length, 1, 'missing .debug_line section');

        // Prepare trace -> wasm-opt -> build_trace -> execute live in Node 26 JSPI!
        const prep1 = await runner.call('prepare_trace', linked1);
        assert.equal(prep1[0].toString(), 'ok', prep1[1].toString());
        const opt1 = optimizeWasm(prep1[2], prep1[3], join(workRoot, 'opt1'));
        const factorySrc = readFileSync(join(pw, 'titan-wasm-factory.mjs'));
        const browserSrc = readFileSync(join(pw, 'titan-browser.mjs'));
        const built1 = await runner.call('build_trace', opt1.wasm, id1, factorySrc, browserSrc, 'map', opt1.map);
        assert.equal(built1[0].toString(), 'ok', built1[1].toString());

        const appDir1 = join(workRoot, 'app1');
        mkdirSync(appDir1, { recursive: true });
        for (const [i, name] of ['app.mjs', 'app.wasm', 'app.wasm.trace.gz', 'app.wasm.map'].entries()) {
          writeFileSync(join(appDir1, name), built1[2 + i]);
        }
        const app1 = await import(pathToFileURL(join(appDir1, 'app.mjs')).href);
        const stdout1 = [];
        const inst1 = await app1.default({
          requireTrace: true,
          stdout(chunk) { stdout1.push(Buffer.from(chunk).toString('utf8')); },
        });
        try {
          const res1 = await inst1.run([]);
          assert.equal(res1.status, 37, `expected status 37, got ${res1.status}`);
          assert.equal(stdout1.join(''), 'hello-playground-c2\n');
        } finally {
          await inst1.dispose();
        }

        // 2. Traceback fidelity test: raise on main.titan line 3 survives llvm-worker -> wasm-opt -> build_trace!
        const id2 = 'b'.repeat(64);
        const boomSrc = 'local function explode(): integer\n  local x = 1\n  raise "boom-c2"\nend\n' +
          'function main(_args: {string}): integer\n  return explode()\nend\n';
        const em2 = await runner.call('emit', id2, 'main.titan', boomSrc);
        assert.equal(em2[0].toString(), 'ok', em2[1].toString());
        const boomLauncher = worker.emitObject({ ...spec, optimized: false, commands: em2[2] });
        const boomMain = worker.emitObject({ ...spec, optimized: false, commands: em2[3] });
        const linkedBoom = worker.link({
          files: { '/work/launcher.o': boomLauncher, '/work/main.o': boomMain },
          args: browserLinkArgs(['/work/launcher.o', '/work/main.o']),
        });
        const prep2 = await runner.call('prepare_trace', linkedBoom);
        assert.equal(prep2[0].toString(), 'ok', prep2[1].toString());
        const opt2 = optimizeWasm(prep2[2], prep2[3], join(workRoot, 'opt2'), '-O0');
        const built2 = await runner.call('build_trace', opt2.wasm, id2, factorySrc, browserSrc, 'map', opt2.map);
        assert.equal(built2[0].toString(), 'ok', built2[1].toString());
        const appDir2 = join(workRoot, 'app2');
        mkdirSync(appDir2, { recursive: true });
        for (const [i, name] of ['app.mjs', 'app.wasm', 'app.wasm.trace.gz', 'app.wasm.map'].entries()) {
          writeFileSync(join(appDir2, name), built2[2 + i]);
        }
        const app2 = await import(pathToFileURL(join(appDir2, 'app.mjs')).href);
        const stderr2 = [];
        const inst2 = await app2.default({
          requireTrace: true,
          stderr(chunk) { stderr2.push(Buffer.from(chunk).toString('utf8')); },
        });
        try {
          const res2 = await inst2.run([]);
          assert.notEqual(res2.status, 0);
          const diag = stderr2.join('') + String(res2.error || '');
          assert.match(diag, /boom-c2/);
          assert.match(diag, /main\.titan:3/);
        } finally {
          await inst2.dispose();
        }
      } finally {
        worker.dispose();
        await runner.close();
      }
    },
  ],
  [
    'cli.playground_c2.test_workspace_isolation_fatal_reactor_reboot_and_pack_framing',
    async () => {
      // Compile two tiny real relocatable Wasm objects returning 37 and 58.
      const cc = join(wasiSdk, 'bin', 'clang');
      const isoDir = join(workRoot, 'iso');
      mkdirSync(isoDir, { recursive: true });
      const mkObj = (name, val) => {
        const src = join(isoDir, `${name}.c`);
        const obj = join(isoDir, `${name}.o`);
        writeFileSync(src, `int constant(void) { return ${val}; }\n`);
        execFileSync(cc, ['--target=wasm32-wasip1', '-O2', '-c', src, '-o', obj], { stdio: 'inherit' });
        return readFileSync(obj);
      };
      const obj37 = mkObj('c37', 37);
      const obj58 = mkObj('c58', 58);
      const mod = new WebAssembly.Module(builtWorkerBytes);
      const ldArgs = (inp = '/sdk/main.o', out = '/out/app.wasm') => [
        'wasm-ld', '--no-entry', '--export=constant', inp, '-o', out,
      ];
      const runLinked = (w, opts = {}) => {
        const bytes = w.link({ args: ldArgs(), ...opts });
        return new WebAssembly.Instance(new WebAssembly.Module(bytes)).exports.constant();
      };

      // B1: Persistent read-only mount isolation across all 8 collision/cleanup scenarios.
      const b1Cases = [
        ['temp overlaps mount via ..', (w) => runLinked(w, { files: { '/work/../sdk/main.o': obj58 } })],
        ['temp overlaps mount on error', (w) => runLinked(w, { files: { '/sdk/main.o': obj58 }, args: ldArgs('/work/missing.o') })],
        ['outputPath overlaps mount', (w) => runLinked(w, { files: { '/work/main.o': obj58 }, args: ldArgs('/work/main.o', '/sdk/main.o'), outputPath: '/sdk/main.o' })],
        ['ld -o overlaps mount', (w) => runLinked(w, { files: { '/work/main.o': obj58 }, args: ldArgs('/work/main.o', '/sdk/main.o') })],
        ['staging exception discards partial files', (w) => runLinked(w, { files: { '/work/main.o': obj58, '/work/main.o/x': obj37 }, args: ldArgs('/work/main.o') })],
        ['alternate untracked -o discarded', (w) => runLinked(w, { args: ldArgs('/sdk/main.o', '/out/untracked.wasm') })],
        ['temp input collides with outputPath', (w) => runLinked(w, { files: { '/out/app.wasm': obj58 }, args: ldArgs('/sdk/main.o', '/out/elsewhere.wasm') })],
      ];
      for (const [label, op] of b1Cases) {
        const w = await openLlvmWorker({ module: mod });
        try {
          w.mountFiles({ '/sdk/main.o': obj37 });
          assert.equal(runLinked(w), 37, `baseline ${label}`);
          assert.throws(() => op(w), /./, `expected rejection for ${label}`);
          assert.equal(runLinked(w), 37, `reused mounted sdk after ${label}`);
          if (label === 'staging exception discards partial files') {
            assert.throws(() => runLinked(w, { args: ldArgs('/work/main.o') }), /cannot open|no such file/i);
          }
          if (label === 'alternate untracked -o discarded') {
            assert.throws(() => runLinked(w, { args: ldArgs('/out/untracked.wasm') }), /cannot open|no such file/i);
          }
        } finally {
          w.dispose();
        }
      }
      // Ephemeral workspace directories (`/work/sub`) are also discarded on return.
      {
        const w = await openLlvmWorker({ module: mod });
        try {
          w.mountFiles({ '/sdk/main.o': obj37 });
          assert.equal(runLinked(w, { files: { '/work/sub/other.o': obj58 }, args: ldArgs('/work/sub/other.o') }), 58);
          assert.equal(runLinked(w, { files: { '/work/sub': obj37 }, args: ldArgs('/work/sub') }), 37);
          assert.equal(runLinked(w), 37);
        } finally {
          w.dispose();
        }
      }

      // B2: Ordinary non-fatal link rc errors keep the fast warm reactor; proc_exit
      // on non-relocatable 8-byte Wasm reboots cleanly once and preserves mounted SDK!
      const origInstance = WebAssembly.Instance;
      let instCount = 0;
      WebAssembly.Instance = new Proxy(origInstance, {
        construct(target, argList) {
          instCount++;
          return Reflect.construct(target, argList);
        },
      });
      try {
        const w = await openLlvmWorker({ module: mod });
        try {
          w.mountFiles({ '/sdk/main.o': obj37 });
          const runConst = () => {
            const linked = w.link({ args: ldArgs('/sdk/main.o') });
            return new origInstance(new WebAssembly.Module(linked)).exports.constant();
          };
          assert.equal(runConst(), 37);
          assert.equal(instCount, 1);

          // Ordinary non-fatal errors do NOT re-instantiate the reactor.
          for (const opts of [
            { args: ldArgs('/not-there.o') },
            { files: { '/work/test.o': new Uint8Array([1, 2, 3]) }, args: ldArgs('/work/test.o') },
            { args: [...ldArgs('/sdk/main.o'), '-o', '/bad/name'] },
            { args: [...ldArgs('/sdk/main.o'), '--bad-option'] },
          ]) {
            assert.throws(() => w.link(opts), /./);
            assert.equal(runConst(), 37);
            assert.equal(instCount, 1, 'ordinary link error should reuse warm reactor');
          }

          // Fatal proc_exit (8-byte empty non-relocatable Wasm) abandons & reboots once!
          assert.throws(
            () => w.link({ files: { '/work/test.o': new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]) }, args: ldArgs('/work/test.o') }),
            /exited unexpectedly/i,
          );
          assert.equal(instCount, 2, 'fatal proc_exit must reboot reactor cleanly');
          assert.equal(runConst(), 37, 'mounted SDK must remain usable after reactor reboot');
          assert.equal(runConst(), 37);
          assert.equal(instCount, 2);
        } finally {
          w.dispose();
        }
      } finally {
        WebAssembly.Instance = origInstance;
      }

      // B3: parseBrowserTargetPack rejects truncated settings, unknown profile, and trailing bytes.
      const packBytes = readFileSync(join(pw, 'target.tpk'));
      assert.equal(parseBrowserTargetPack(packBytes).profile, 'validation');
      const factsEnd = 72 + packBytes.readUInt32LE(68);
      assert.throws(() => parseBrowserTargetPack(packBytes.subarray(0, factsEnd + 4)), /settings framing/i);
      assert.throws(() => parseBrowserTargetPack(Buffer.concat([packBytes, Buffer.from([0])])), /settings framing/i);
      const badProf = Buffer.from(packBytes);
      const profLen = badProf.readUInt32LE(factsEnd + 4);
      assert.equal(profLen, 'validation'.length);
      badProf.write('bad-format', factsEnd + 8, 'ascii');
      assert.throws(() => parseBrowserTargetPack(badProf), /unknown target pack profile/i);
    },
  ],
];

try {
  await runCases(join(outDir, 'playground-c2.log'), cases);
  console.log('PASS: Stage M6-C Slice C2 offline Wasm LLVM+LLD worker gate');
} finally {
  rmSync(workRoot, { recursive: true, force: true });
}
