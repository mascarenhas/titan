// Live native CLI + Linux/JSPI execution regressions for spec/browser_target_spec.lua (Batch 4B):
//   - L1026, L1055, L1084, L1231, L1363, L1969, L1997: WASM_OPT > BINARYEN_ROOT > PATH,
//     WASI_SDK_PATH tool selection, missing/failing tool and pack diagnostics without traceback
//   - L215, L657, L672, L732, L843, L1544, L1750: pack asset integrity (PackChanged),
//     relative & symlink-parent -I FFI resolution, native vs browser SDK path isolation,
//     validation vs production wasm-opt profile flags
//   - L2070, L2107: live Linux & Browser JSPI verification of TITAN_COROUTINE_STACK_SIZE
//     (2 MiB native vs 256 KiB browser) and TITAN_CODEC_DEPTH_LIMIT (128 on both)
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync, cpSync, copyFileSync, existsSync, mkdirSync, mkdtempSync,
  readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { findTools } from './browser_toolchain.mjs';
import { copyPackDir, runCases } from './compiler_cases.mjs';

const [
  outRoot, cli, linuxPack, browserValPack, browserProdPack, llvmWorker, queryWorker, browserSdk, repoRoot,
] = process.argv.slice(2);
assert(repoRoot,
  'usage: check_browser_target.mjs OUT DRIVER LINUX_PACK BROWSER_VAL_PACK BROWSER_PROD_PACK LLVM_WORKER QUERY_WORKER BROWSER_SDK REPO_ROOT');

mkdirSync(resolve(outRoot), { recursive: true });
const root = mkdtempSync(join(resolve(outRoot), 'browser-target-'));
const tool = resolve(cli);
const bindir = execFileSync('llvm-config', ['--bindir'], { encoding: 'utf8' }).trim();
const clang = join(bindir, 'clang');
const ar = join(bindir, 'llvm-ar');
const resources = execFileSync(clang, ['-print-resource-dir'], { encoding: 'utf8' }).trim();
const wasiSdk = process.env.WASI_SDK_PATH;
assert(wasiSdk, 'WASI_SDK_PATH must be set');
const wasiClang = join(wasiSdk, 'bin/clang');
const wasiLd = join(wasiSdk, 'bin/wasm-ld');
const wasiAr = join(wasiSdk, 'bin/llvm-ar');
const wasiResources = execFileSync(wasiClang, ['-print-resource-dir'], { encoding: 'utf8' }).trim();
const realWasmOpt = execFileSync('which', [process.env.WASM_OPT || 'wasm-opt'], { encoding: 'utf8' }).trim();

function cleanEnv(extra = {}) {
  const env = {
    ...process.env,
    TITAN_CLANG: clang,
    TITAN_CLANG_RESOURCES: resources,
    TITAN_AR: ar,
    TITAN_LLVM_WORKER: resolve(llvmWorker),
    TITAN_CLANG_WORKER: resolve(queryWorker),
    TITAN_BROWSER_SDK: resolve(browserSdk),
    WASM_OPT: realWasmOpt,
    ...extra,
  };
  for (const k of ['TITAN_TARGET', 'TITAN_TARGET_PACK', 'TITAN_PATH_0_7', 'TITAN_PATH',
    'TITAN_PATH_0_6', 'TITAN_EXTRA_CPPFLAGS', 'TITAN_EXTRA_CFLAGS', 'TITAN_EXTRA_LDFLAGS',
    'TITAN_JOBS', 'BINARYEN_ROOT', 'LIBRARY_PATH', 'COMPILER_PATH', 'LD_RUN_PATH',
    'GCC_EXEC_PREFIX', 'CPATH', 'C_INCLUDE_PATH']) {
    if (!(k in extra)) delete env[k];
  }
  return env;
}

const webEnv = (extra = {}) => cleanEnv({
  TITAN_CLANG: wasiClang,
  TITAN_CLANG_RESOURCES: wasiResources,
  WASI_SDK_PATH: '',
  ...extra,
});

function runRaw(args, expectedStatus, env, cwd = root) {
  const res = spawnSync(tool, args, { cwd, env, encoding: 'utf8' });
  assert.equal(res.status, expectedStatus,
    `expected ${expectedStatus}, got ${res.status} for ${args.join(' ')}\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`);
  return res;
}

function write(rel, content) {
  const file = join(root, rel);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
  return file;
}

async function runBrowserImage(mjsPath) {
  const mod = await import(`${pathToFileURL(mjsPath).href}?t=${Date.now()}-${Math.random()}`);
  const inst = await mod.default({ requireTrace: true });
  try {
    const res = await inst.run();
    assert.equal(res.kind, 'returned', `unexpected browser outcome: ${JSON.stringify(res)}`);
    return { code: res.status, trace: inst.trace };
  } finally {
    await inst.dispose();
  }
}

const hits = (file) => existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').filter(Boolean) : [];
const logFile = join(resolve(outRoot), 'browser-target-cli.log');

await runCases(logFile, [
  ['cli.browser_target.test_tool_selection_binaryen_root_and_missing_diagnostics', async () => {
    write('tool-src/prog.titan', 'function main(_: {string}): integer return 19 end\n');
    write('tool-src/lib.titan', 'function f(): integer return 2 end\n');

    // L1084: WASM_OPT > BINARYEN_ROOT > PATH, and explicit missing WASM_OPT never falls back!
    const optExpLog = join(root, 'opt-exp.log');
    const optBinLog = join(root, 'opt-bin.log');
    const optPathLog = join(root, 'opt-path.log');
    const makeOptWrap = (dir, log) => {
      mkdirSync(dir, { recursive: true });
      const p = join(dir, 'wasm-opt');
      writeFileSync(p, `#!/bin/sh\ncase "$1" in --version|-V) ;; *) echo "$@" >> '${log}' ;; esac\nexec '${realWasmOpt}' "$@"\n`);
      chmodSync(p, 0o755);
      return p;
    };
    const optExplicit = makeOptWrap(join(root, 'opt-explicit'), optExpLog);
    const binaryenRoot = join(root, 'binaryen-root');
    makeOptWrap(join(binaryenRoot, 'bin'), optBinLog);
    const pathOptDir = join(root, 'path-opt-bin');
    makeOptWrap(pathOptDir, optPathLog);

    // 1a. WASM_OPT wins over BINARYEN_ROOT and PATH
    runRaw(['--target-pack', resolve(browserValPack), '-T', 'browser', '-t', 'tool-src',
      '-o', join(root, 'out-opt-1'), 'prog'], 0,
      webEnv({ WASM_OPT: optExplicit, BINARYEN_ROOT: binaryenRoot, PATH: `${pathOptDir}:${process.env.PATH}` }));
    assert.equal(hits(optExpLog).length, 1);
    assert.equal(hits(optBinLog).length, 0);
    assert.equal(hits(optPathLog).length, 0);

    // 1b. Unset/empty WASM_OPT -> BINARYEN_ROOT/bin/wasm-opt wins over PATH
    runRaw(['--target-pack', resolve(browserValPack), '-T', 'browser', '-t', 'tool-src',
      '-o', join(root, 'out-opt-2'), 'prog'], 0,
      webEnv({ WASM_OPT: '', BINARYEN_ROOT: binaryenRoot, PATH: `${pathOptDir}:${process.env.PATH}` }));
    assert.equal(hits(optBinLog).length, 1);
    assert.equal(hits(optPathLog).length, 0);

    // 1c. Unset/empty WASM_OPT and BINARYEN_ROOT -> PATH wasm-opt selected, unless
    // installing the browser SDK downloaded one. The SDK under test may have its own.
    const bareSdk = join(root, 'bare-sdk');
    cpSync(resolve(browserSdk), bareSdk, { recursive: true, filter: (path) => path !== join(resolve(browserSdk), 'toolchain') });
    const fakeOldOpt = () => {
      const file = join(root, 'path-old/wasm-opt');
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, '#!/bin/sh\necho "wasm-opt version 133 (version_133)"\n');
      chmodSync(file, 0o755);
      return file;
    };
    const unset = webEnv({ WASM_OPT: '', BINARYEN_ROOT: '', TITAN_BROWSER_SDK: bareSdk, TITAN_ROOT: join(root, 'no-tools'),
      PATH: `${pathOptDir}:${process.env.PATH}` });
    runRaw(['--target-pack', resolve(browserValPack), '-T', 'browser', '-t', 'tool-src',
      '-o', join(root, 'out-opt-3'), 'prog'], 0, unset);
    assert.equal(hits(optPathLog).length, 1);
    // An SDK build must accept only what titanc then uses: the first one on PATH,
    // even if a better one is behind it.
    const mixedOptEnv = { ...unset, PATH: `${dirname(fakeOldOpt())}:${unset.PATH}` };
    assert.throws(() => findTools(['binaryen'], bareSdk, mixedOptEnv), /version 133/);
    assert.match(runRaw(['--target-pack', resolve(browserValPack), '-T', 'browser', '-t', 'tool-src',
      '-o', join(root, 'out-opt-mixed'), 'prog'], 1, mixedOptEnv).stderr, /Binaryen 134.*version 133/);
    const optManagedLog = join(root, 'opt-managed.log');
    makeOptWrap(join(bareSdk, 'toolchain/binaryen-134/bin'), optManagedLog);
    runRaw(['--target-pack', resolve(browserValPack), '-T', 'browser', '-t', 'tool-src',
      '-o', join(root, 'out-opt-4'), 'prog'], 0, unset);
    assert.equal(hits(optManagedLog).length, 1);
    assert.equal(findTools(['binaryen'], bareSdk, mixedOptEnv).binaryen, join(bareSdk, 'toolchain/binaryen-134/bin/wasm-opt'));
    runRaw(['--target-pack', resolve(browserValPack), '-T', 'browser', '-t', 'tool-src',
      '-o', join(root, 'out-opt-5'), 'prog'], 0, mixedOptEnv);
    assert.equal(hits(optManagedLog).length, 2);
    assert.equal(hits(optPathLog).length, 1);

    // 1d. Explicit missing WASM_OPT fails cleanly naming the missing tool (never the output dir!) without fallback
    const missingOptPath = join(root, 'no-such/wasm-opt');
    const missOpt = runRaw(['--target-pack', resolve(browserValPack), '-T', 'browser', '-t', 'tool-src',
      '-o', join(root, 'out-opt-miss'), 'prog'], 1,
      webEnv({ WASM_OPT: missingOptPath, BINARYEN_ROOT: binaryenRoot,
        PATH: `${pathOptDir}:${process.env.PATH}` }));
    assert.equal(hits(optBinLog).length, 1, 'missing explicit WASM_OPT must not fall back to BINARYEN_ROOT');
    assert.equal(hits(optPathLog).length, 1, 'missing explicit WASM_OPT must not fall back to PATH');
    assert(missOpt.stderr.includes(missingOptPath), `missing wasm-opt must name tool path:\n${missOpt.stderr}`);
    assert.match(missOpt.stderr, /cannot run '.*no-such\/wasm-opt'/);
    assert(!missOpt.stderr.includes('out-opt-miss'), `must not blame output dir:\n${missOpt.stderr}`);
    assert(!missOpt.stderr.includes('stack traceback'));

    // 1e. L215 + L1026 Binaryen 134 version pin: reject different release (133) and unrecognized banner!
    const oldOpt = join(root, 'wasm-opt-133');
    writeFileSync(oldOpt, `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "wasm-opt version 133 (version_133)"; exit 0; fi\nexec '${realWasmOpt}' "$@"\n`);
    chmodSync(oldOpt, 0o755);
    const oldRes = runRaw(['--target-pack', resolve(browserValPack), '-T', 'browser', '-t', 'tool-src',
      '-o', join(root, 'out-opt-133'), 'prog'], 1, webEnv({ WASM_OPT: oldOpt }));
    assert(oldRes.stderr.includes(oldOpt), `old wasm-opt must name tool path:\n${oldRes.stderr}`);
    assert.match(oldRes.stderr, /Binaryen 134.*version 133/);
    assert(!existsSync(join(root, 'out-opt-133/prog.mjs')), 'rejected Binaryen 133 must not publish output');

    const badOpt = join(root, 'wasm-opt-garbage');
    writeFileSync(badOpt, '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "weird-tool-banner"; exit 0; fi\nexit 0\n');
    chmodSync(badOpt, 0o755);
    const badRes = runRaw(['--target-pack', resolve(browserValPack), '-T', 'browser', '-t', 'tool-src',
      '-o', join(root, 'out-opt-bad'), 'prog'], 1, webEnv({ WASM_OPT: badOpt }));
    assert(badRes.stderr.includes(badOpt), `unrecognized wasm-opt must name tool path:\n${badRes.stderr}`);
    assert.match(badRes.stderr, /Binaryen 134.*weird-tool-banner/);

    // L1055: WASI_SDK_PATH selects <sdk>/bin/{clang,wasm-ld,llvm-ar} when TITAN_AR unset;
    // empty WASI_SDK_PATH falls back to TITAN_CLANG/TITAN_AR!
    const fakeWasi = join(root, 'fake-wasi');
    mkdirSync(join(fakeWasi, 'bin'), { recursive: true });
    const wasiCcLog = join(root, 'wasi-cc.log');
    const wasiArLog = join(root, 'wasi-ar.log');
    writeFileSync(join(fakeWasi, 'bin/clang'),
      `#!/bin/sh\ncase "$1" in -print-resource-dir|--version) ;; *) echo 1 >> '${wasiCcLog}' ;; esac\nexec '${wasiClang}' "$@"\n`);
    writeFileSync(join(fakeWasi, 'bin/wasm-ld'), `#!/bin/sh\nexec '${wasiLd}' "$@"\n`);
    writeFileSync(join(fakeWasi, 'bin/llvm-ar'),
      `#!/bin/sh\ncase "$1" in --version|-V) ;; *) echo 1 >> '${wasiArLog}' ;; esac\nexec '${wasiAr}' "$@"\n`);
    chmodSync(join(fakeWasi, 'bin/clang'), 0o755);
    chmodSync(join(fakeWasi, 'bin/wasm-ld'), 0o755);
    chmodSync(join(fakeWasi, 'bin/llvm-ar'), 0o755);

    const wasiEnv = cleanEnv({ WASI_SDK_PATH: fakeWasi, TITAN_CLANG_RESOURCES: wasiResources });
    delete wasiEnv.TITAN_CLANG;
    delete wasiEnv.TITAN_AR;
    runRaw(['--target-pack', resolve(browserValPack), '-T', 'browser', '-t', 'tool-src',
      '-o', join(root, 'out-wasi-lib'), 'lib'], 0, wasiEnv);
    assert.equal(hits(wasiArLog).length, 1, 'WASI_SDK_PATH must select <sdk>/bin/llvm-ar for browser archives');
    runRaw(['--target-pack', resolve(browserValPack), '-T', 'browser', '-t', 'tool-src',
      '-o', join(root, 'out-wasi-prog'), 'prog'], 0, wasiEnv);
    assert.equal(hits(wasiCcLog).length, 1, 'WASI_SDK_PATH must select <sdk>/bin/clang for browser link');

    // WD-M1: With WASI_SDK_PATH, TITAN_CLANG, TITAN_AR, TITAN_CLANG_RESOURCES all unset and
    // host LLVM first on PATH, fakeWasi33 second (skipped), fakeWasi (real 90-byte VERSION) third:
    // browser builds select fakeWasi, native builds use host LLVM, and explicit TITAN_CLANG wins.
    copyFileSync(join(wasiSdk, 'VERSION'), join(fakeWasi, 'VERSION'));
    const fakeWasi33 = join(root, 'fake-wasi-33');
    const wasi33Log = join(root, 'wasi33.log');
    mkdirSync(join(fakeWasi33, 'bin'), { recursive: true });
    writeFileSync(join(fakeWasi33, 'VERSION'), '33.0\n');
    for (const name of ['clang', 'wasm-ld', 'llvm-ar']) {
      writeFileSync(join(fakeWasi33, 'bin', name), `#!/bin/sh\necho '${name}' >> '${wasi33Log}'\nexit 99\n`);
      chmodSync(join(fakeWasi33, 'bin', name), 0o755);
    }
    const mixedPath = [bindir, join(fakeWasi33, 'bin'), join(fakeWasi, 'bin'), '/usr/bin', '/bin'].join(':');
    const pathOnlyEnv = cleanEnv({ PATH: mixedPath });
    delete pathOnlyEnv.WASI_SDK_PATH;
    delete pathOnlyEnv.TITAN_CLANG;
    delete pathOnlyEnv.TITAN_AR;
    delete pathOnlyEnv.TITAN_CLANG_RESOURCES;
    const pathWebEnv = { ...pathOnlyEnv, TITAN_BROWSER_SDK: bareSdk, TITAN_ROOT: join(root, 'no-tools') };

    runRaw(['--target-pack', resolve(browserValPack), '-T', 'browser', '-t', 'tool-src',
      '-o', join(root, 'out-path-wasi-lib'), 'lib'], 0, pathWebEnv);
    assert.equal(hits(wasiArLog).length, 2, 'PATH wasi-sdk 34 must supply llvm-ar for browser archives');
    assert.equal(hits(wasi33Log).length, 0, 'PATH scan must skip wasi-sdk 33');

    const pathWasiProgOut = join(root, 'out-path-wasi-prog');
    runRaw(['--target-pack', resolve(browserValPack), '-T', 'browser', '-t', 'tool-src',
      '-o', pathWasiProgOut, 'prog'], 0, pathWebEnv);
    assert.equal(hits(wasiCcLog).length, 2, 'PATH wasi-sdk 34 must supply clang for browser link');
    assert.equal(hits(wasi33Log).length, 0, 'PATH scan must skip wasi-sdk 33');
    const pathWasiRes = await runBrowserImage(join(pathWasiProgOut, 'prog.mjs'));
    assert.equal(pathWasiRes.code, 19);

    const nativeOut = join(root, 'out-path-native-prog');
    const nativeExe = join(nativeOut, 'prog');
    runRaw(['--target-pack', resolve(linuxPack), '-t', 'tool-src',
      '-o', nativeOut, '--exe', nativeExe, 'prog'], 0, pathOnlyEnv);
    assert.equal(hits(wasiCcLog).length, 2, 'native build must keep host LLVM first on PATH');
    assert.equal(hits(wasi33Log).length, 0);
    const nativeRes = spawnSync(nativeExe, [], { encoding: 'utf8' });
    assert.equal(nativeRes.status, 19, `native prog exited ${nativeRes.status}: ${nativeRes.stderr}`);

    const overrideEnv = cleanEnv({ PATH: mixedPath, TITAN_CLANG: wasiClang, TITAN_CLANG_RESOURCES: wasiResources });
    delete overrideEnv.WASI_SDK_PATH;
    delete overrideEnv.TITAN_AR;
    runRaw(['--target-pack', resolve(browserValPack), '-T', 'browser', '-t', 'tool-src',
      '-o', join(root, 'out-path-override-prog'), 'prog'], 0, overrideEnv);
    assert.equal(hits(wasiCcLog).length, 2, 'explicit TITAN_CLANG must win over PATH wasi-sdk 34');
    assert.equal(hits(wasi33Log).length, 0);

    // L1026 + L1231 + L1363 + L1969 + L1997: missing/failing tools and missing target.tpk exit 1 with zero traceback!
    const failTool = join(root, 'fail-tool');
    writeFileSync(failTool, '#!/bin/sh\necho "fixture tool failure" >&2\nexit 42\n');
    chmodSync(failTool, 0o755);
    const noLdWasi = join(root, 'no-ld-wasi');
    mkdirSync(join(noLdWasi, 'bin'), { recursive: true });
    writeFileSync(join(noLdWasi, 'bin/clang'),
      `#!/bin/sh\nexec '${wasiClang}' -fuse-ld='${join(noLdWasi, 'bin/no-such-wasm-ld')}' "$@"\n`);
    chmodSync(join(noLdWasi, 'bin/clang'), 0o755);
    for (const [label, args, env, pat, forbid] of [
      ['missing clang', ['--target-pack', resolve(browserValPack), '-T', 'browser', '-t', 'tool-src', '-o', join(root, 'out-miss-cc'), 'prog'], webEnv({ TITAN_CLANG: join(root, 'no-such/clang') }), /cannot run '.*no-such\/clang'/, 'out-miss-cc'],
      ['missing llvm-ar', ['--target-pack', resolve(browserValPack), '-T', 'browser', '-t', 'tool-src', '-o', join(root, 'out-miss-ar'), 'lib'], webEnv({ TITAN_AR: join(root, 'no-such/llvm-ar') }), /cannot run '.*no-such\/llvm-ar'/, 'out-miss-ar'],
      ['missing wasm-ld', ['--target-pack', resolve(browserValPack), '-T', 'browser', '-t', 'tool-src', '-o', join(root, 'm-ld'), 'prog'], webEnv({ TITAN_CLANG: join(noLdWasi, 'bin/clang') }), /no-such-wasm-ld|tool failed/, null],
      ['failing wasm-opt', ['--target-pack', resolve(browserValPack), '-T', 'browser', '-t', 'tool-src', '-o', join(root, 'f-opt'), 'prog'], webEnv({ WASM_OPT: failTool }), /fail-tool.*tool failed \(status 42/, null],
      ['failing clang', ['--target-pack', resolve(browserValPack), '-T', 'browser', '-t', 'tool-src', '-o', join(root, 'f-cc'), 'prog'], webEnv({ TITAN_CLANG: failTool }), /fail-tool.*tool failed \(status 42/, null],
      ['failing llvm-ar', ['--target-pack', resolve(browserValPack), '-T', 'browser', '-t', 'tool-src', '-o', join(root, 'f-ar'), 'lib'], webEnv({ TITAN_AR: failTool }), /fail-tool.*tool failed \(status 42/, null],
      ['missing target.tpk', ['--target-pack', join(root, 'empty-pack'), '-T', 'browser', '-t', 'tool-src', '-o', join(root, 'f-pk'), 'lib'], webEnv(), /empty-pack\/target\.tpk/, null],
    ]) {
      const r = runRaw(args, 1, env);
      assert.match(r.stderr, pat, `${label}: unexpected stderr:\n${r.stderr}`);
      if (forbid) assert(!r.stderr.includes(forbid), `${label}: must not blame output dir '${forbid}':\n${r.stderr}`);
      assert(!r.stderr.includes('stack traceback'), `${label}: unexpected traceback:\n${r.stderr}`);
    }
  }],

  ['cli.browser_target.test_pack_asset_integrity_includes_and_sdk_paths', async () => {
    // L1544: tampering with lib/liblua.a or lib/titan-runtime.a inside a pack is rejected (PackChanged)!
    write('pk-src/prog.titan', 'function main(_: {string}): integer return 11 end\n');
    const tamperedPack = join(root, 'tampered-pack');
    copyPackDir(resolve(browserValPack), tamperedPack);
    chmodSync(join(tamperedPack, 'lib/liblua.a'), 0o644);
    writeFileSync(join(tamperedPack, 'lib/liblua.a'), 'tampered archive bytes');
    const rTamperLua = runRaw(['--target-pack', tamperedPack, '-T', 'browser', '-t', 'pk-src',
      '-o', join(root, 'out-tamper-lua'), 'prog'], 1, webEnv());
    assert.match(rTamperLua.stderr, /modified|digest|target pack|PackChanged/i);

    const tamperedRt = join(root, 'tampered-rt-pack');
    copyPackDir(resolve(browserValPack), tamperedRt);
    chmodSync(join(tamperedRt, 'lib/titan-runtime.a'), 0o644);
    writeFileSync(join(tamperedRt, 'lib/titan-runtime.a'), 'tampered runtime bytes');
    const rTamperRt = runRaw(['--target-pack', tamperedRt, '-T', 'browser', '-t', 'pk-src',
      '-o', join(root, 'out-tamper-rt'), 'prog'], 1, webEnv());
    assert.match(rTamperRt.stderr, /modified|digest|target pack|PackChanged/i);

    // L657 + L672 + L732: relative -I, absolute -I, and symlink-parent -I (sym/link/../real-inc -> physical 27 vs lexical 99)
    // plus missing -I tolerated when unused!
    write('rel-inc/rel_hdr.h', '#define REL_BASE 10\n');
    const absIncDir = join(root, 'abs-inc');
    write('abs-inc/abs_hdr.h', '#define ABS_ADD 5\n');
    write('physical/real-inc/sym_hdr.h', '#define SYM_DELTA 27\n');
    mkdirSync(join(root, 'physical/sub'), { recursive: true });
    write('sym-route/real-inc/sym_hdr.h', '#define SYM_DELTA 99\n');
    symlinkSync(join(root, 'physical/sub'), join(root, 'sym-route/link'));
    write('inc-src/app.titan', [
      'foreign import "rel_hdr.h"',
      'foreign import "abs_hdr.h"',
      'foreign import "sym_hdr.h"',
      'function main(_: {string}): integer return (ffi.REL_BASE + ffi.ABS_ADD + ffi.SYM_DELTA) as integer end',
      '',
    ].join('\n'));
    const incOut = join(root, 'out-inc');
    runRaw(['--target-pack', resolve(browserValPack), '-T', 'browser', '-t', 'inc-src',
      '-I', 'rel-inc', '-I', absIncDir, '-I', 'sym-route/link/../real-inc', '-I', 'nonexistent-inc',
      '-o', incOut, 'app'], 0, webEnv());
    const incRes = await runBrowserImage(join(incOut, 'app.mjs'));
    assert.equal(incRes.code, 42, 'relative + absolute + symlink-parent -I must resolve physically (10+5+27=42, not lexical 114)');
    assert.equal(incRes.trace.state, 'ready');

    // L1598 + L1613: every target/profile-owned browser --ldflag spelling (LTO, SJLJ/EH, target/sysroot,
    // response/config files, -O*/-g*) is refused with S0 diagnostic, while safe --ldflag (such as
    // -Wl,--wrap=...) links and executes cleanly on Node 26 JSPI!
    for (const flag of [
      '-flto', '-flto=full', '-flto=thin', '-ffat-lto-objects',
      '-mllvm', '-mllvm=-wasm-enable-sjlj', '-mexception-handling', '-mno-exception-handling',
      '-mlegacy-exception-handling', '-fwasm-exceptions', '--target=wasm32-unknown-wasip1',
      '-target', '--sysroot=/tmp', '-mexec-model=command', '-Xclang',
      '--config=browser.cfg', '@browser.rsp', '-O2', '-g', '-fno-inline',
    ]) {
      const rFlag = runRaw(['--target-pack', resolve(browserValPack), '-T', 'browser', '-t', 'pk-src',
        `--ldflag=${flag}`, '-o', join(root, 'out-bad-ldflag'), 'prog'], 1, webEnv());
      assert.match(rFlag.stderr, /browser target does not support --ldflag flag/, `flag ${flag} stderr:\n${rFlag.stderr}`);
    }
    const wrapC = write('wrap-src/wrap.c', [
      'int wrapped_target(void) { return 11; }',
      'int __real_wrapped_target(void);',
      'int __wrap_wrapped_target(void) { return __real_wrapped_target() + 31; }',
      'int call_wrapped(void) { return wrapped_target(); }',
      '',
    ].join('\n'));
    write('wrap-src/wrap.h', 'int call_wrapped(void);\n');
    write('wrap-src/wrap_app.titan', [
      'foreign import "wrap.h"',
      'function main(_: {string}): integer return ffi.call_wrapped() as integer end',
      '',
    ].join('\n'));
    const wrapOut = join(root, 'out-wrap-ldflag');
    runRaw(['--target-pack', resolve(browserValPack), '-T', 'browser', '-t', 'wrap-src',
      '-I', join(root, 'wrap-src'), '--c-source', wrapC, '--ldflag=-Wl,--wrap=wrapped_target',
      '-o', wrapOut, 'wrap_app'], 0, webEnv());
    const wrapRes = await runBrowserImage(join(wrapOut, 'wrap_app.mjs'));
    assert.equal(wrapRes.code, 42, 'safe browser --ldflag=-Wl,--wrap=... must wrap C symbol (11+31=42)');
    assert.equal(wrapRes.trace.state, 'ready');

    // Item 40 #3 (browser_toolchain_spec L110): ambient Clang env vars are unset across
    // browser query, --c-source (with exnref SJLJ setjmp/longjmp), and link spawns!
    const poisonedInc = join(root, 'poisoned-include');
    mkdirSync(poisonedInc, { recursive: true });
    writeFileSync(join(poisonedInc, 'setjmp.h'), '#error ambient C_INCLUDE_PATH reached the browser compiler\n');
    write('amb-src/ambient.h', [
      '#ifdef TITAN_AMBIENT_OVERRIDE',
      '#error ambient CCC_OVERRIDE_OPTIONS reached the browser compiler',
      '#endif',
      '#include <setjmp.h>',
      'int ambient_helper(void);',
      '',
    ].join('\n'));
    const ambC = write('amb-src/ambient.c', [
      '#include <setjmp.h>',
      '#include "ambient.h"',
      'int ambient_helper(void) {',
      '  jmp_buf saved;',
      '  if (setjmp(saved) == 0) longjmp(saved, 7);',
      '  return 7;',
      '}',
      '',
    ].join('\n'));
    write('amb-src/ambient.titan', [
      'foreign import "ambient.h"',
      'function main(_: {string}): integer',
      '  local r: integer = ffi.ambient_helper() as integer',
      '  if r ~= 7 then return 1 end',
      '  raise "ambient caught"',
      'catch',
      '  return 0',
      'end',
      '',
    ].join('\n'));
    const ambOut = join(root, 'out-ambient-scrub');
    const ambEnv = webEnv({
      CCC_OVERRIDE_OPTIONS: '# +-DTITAN_AMBIENT_OVERRIDE=1',
      C_INCLUDE_PATH: poisonedInc,
      CPATH: poisonedInc,
      CPLUS_INCLUDE_PATH: poisonedInc,
      OBJC_INCLUDE_PATH: poisonedInc,
      OBJCPLUS_INCLUDE_PATH: poisonedInc,
      LIBRARY_PATH: poisonedInc,
      COMPILER_PATH: poisonedInc,
      TITAN_CLANG_RESOURCES: '',
    });
    const ambBuild = runRaw(['--target-pack', resolve(browserValPack), '-T', 'browser',
      '--incremental', '-j', '2', '-t', 'amb-src', '-I', join(root, 'amb-src'),
      '--c-source', ambC, '-o', ambOut, 'ambient'], 0, ambEnv);
    assert(!ambBuild.stderr.includes('### CCC_OVERRIDE_OPTIONS'), `CCC banner leaked: ${ambBuild.stderr}`);
    const objdump = join(wasiSdk, 'bin/llvm-objdump');
    const disasm = execFileSync(objdump, ['-d', join(ambOut, 'ambient.wasm')], {
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    });
    assert(disasm.includes('try_table'), 'browser --c-source SJLJ must emit exnref try_table');
    assert(!/\t(try|delegate|rethrow)\b/.test(disasm), 'legacy Wasm EH opcode must not appear');
    const ambMod = new WebAssembly.Module(readFileSync(join(ambOut, 'ambient.wasm')));
    for (const imp of WebAssembly.Module.imports(ambMod)) {
      assert(!imp.name.startsWith('invoke_'), `unexpected JS SJLJ import ${imp.name}`);
    }
    const ambRes = await runBrowserImage(join(ambOut, 'ambient.mjs'));
    assert.equal(ambRes.code, 0, 'ambient-scrubbed browser image with setjmp/longjmp + catch must return 0');
    assert.equal(ambRes.trace.state, 'ready');


    // L1750: browser build searches TITAN_BROWSER_SDK (lib/titan-browser/0.7) and does NOT read lib/titan/0.7!
    write('sdk-src/web_mod.titan', 'function val(): integer return 37 end\n');
    write('sdk-src/nat_mod.titan', 'function val(): integer return 99 end\n');
    const sdkIso = join(root, 'sdk-iso-prefix');
    mkdirSync(join(sdkIso, 'lib/titan/0.7'), { recursive: true });
    mkdirSync(join(sdkIso, 'lib/titan-browser/0.7'), { recursive: true });
    // Copy runtime files for the 0.6-compiled host driver to run cleanly if needed, keep 0.7 clean
    const natBuild = join(root, 'nat-mod-out');
    runRaw(['--target-pack', resolve(linuxPack), '-t', 'sdk-src', '-o', natBuild, 'nat_mod'], 0, cleanEnv());
    copyFileSync(join(natBuild, 'nat_mod.a'), join(sdkIso, 'lib/titan/0.7/nat_mod.a'));
    const webBuild = join(root, 'web-mod-out');
    runRaw(['--target-pack', resolve(browserValPack), '-T', 'browser', '-t', 'sdk-src', '-o', webBuild, 'web_mod'],
      0, webEnv());
    copyFileSync(join(webBuild, 'web_mod.a'), join(sdkIso, 'lib/titan-browser/0.7/web_mod.a'));
    for (const leaf of readdirSync(resolve(browserSdk))) {
      if (leaf.endsWith('.mjs')) {
        copyFileSync(join(resolve(browserSdk), leaf), join(sdkIso, 'lib/titan-browser/0.7', leaf));
      }
    }
    write('sdk-app/use_web.titan', 'local w = import "web_mod"\nfunction main(_: {string}): integer return w.val() end\n');
    write('sdk-app/use_nat.titan', 'local n = import "nat_mod"\nfunction main(_: {string}): integer return n.val() end\n');
    const isoWebEnv = webEnv({ TITAN_BROWSER_SDK: join(sdkIso, 'lib/titan-browser/0.7') });
    const isoWebOut = join(root, 'out-iso-web');
    runRaw(['--target-pack', resolve(browserValPack), '-T', 'browser', '-t', 'sdk-app',
      '-o', isoWebOut, 'use_web'], 0, isoWebEnv);
    assert.equal((await runBrowserImage(join(isoWebOut, 'use_web.mjs'))).code, 37);
    const isoNatFail = runRaw(['--target-pack', resolve(browserValPack), '-T', 'browser', '-t', 'sdk-app',
      '-o', join(root, 'out-iso-nat'), 'use_nat'], 1, isoWebEnv);
    assert.match(isoNatFail.stderr, /nat_mod|not found/i);

    // L215 + L843: validation vs production profile drives wasm-opt flags (-O3 vs -g), both execute cleanly!
    const profLogVal = join(root, 'opt-val-args.log');
    const profLogProd = join(root, 'opt-prod-args.log');
    const makeArgWrap = (name, log) => {
      const p = join(root, name);
      writeFileSync(p, `#!/bin/sh\ncase "$1" in --version|-V) ;; *) echo "$@" >> '${log}' ;; esac\nexec '${realWasmOpt}' "$@"\n`);
      chmodSync(p, 0o755);
      return p;
    };
    const outVal = join(root, 'out-prof-val');
    const outProd = join(root, 'out-prof-prod');
    const valRes = runRaw(['--target-pack', resolve(browserValPack), '-T', 'browser', '-t', 'pk-src',
      '-o', outVal, 'prog'], 0, webEnv({ WASM_OPT: makeArgWrap('opt-val', profLogVal) }));
    runRaw(['--target-pack', resolve(browserProdPack), '-T', 'browser', '-t', 'pk-src',
      '-o', outProd, 'prog'], 0, webEnv({ WASM_OPT: makeArgWrap('opt-prod', profLogProd) }));
    const valArgs = readFileSync(profLogVal, 'utf8');
    const prodArgs = readFileSync(profLogProd, 'utf8');
    assert(!valArgs.includes('-O3'), `validation profile should not pass -O3: ${valArgs}`);
    assert(prodArgs.includes('-O3') || prodArgs.includes('-O2') || prodArgs.includes('-Oz'),
      `production profile must optimize via wasm-opt: ${prodArgs}`);
    assert(valArgs.includes('--coalesce-locals'), `validation profile must share Wasm locals: ${valArgs}`);
    assert(!prodArgs.includes('--coalesce-locals'), `production profile needs no extra pass: ${prodArgs}`);
    // Binaryen warns that the pass loses variable locations, which titanc never reads.
    assert(!valRes.stderr.includes('DWARF'), `unexpected wasm-opt warning:\n${valRes.stderr}`);
    assert.equal((await runBrowserImage(join(outVal, 'prog.mjs'))).code, 11);
    assert.equal((await runBrowserImage(join(outProd, 'prog.mjs'))).code, 11);
  }],

  ['cli.browser_target.test_stack_size_and_codec_depth_macros_on_linux_and_browser', async () => {
    // L2070 + L2107: verify live C macro values on BOTH Linux ELF and Browser Node 26 JSPI!
    write('macro-src/check_linux.titan', [
      'foreign import "titan.h"',
      'foreign import "transfer.h"',
      'function main(_: {string}): integer',
      '  if ffi.TITAN_COROUTINE_STACK_SIZE ~= 2097152 then return 1 end',
      '  if ffi.TITAN_CODEC_DEPTH_LIMIT ~= 128 then return 2 end',
      '  return 37',
      'end',
      '',
    ].join('\n'));
    write('macro-src/check_browser.titan', [
      'foreign import "titan.h"',
      'foreign import "transfer.h"',
      'function main(_: {string}): integer',
      '  if ffi.TITAN_COROUTINE_STACK_SIZE ~= 262144 then return 1 end',
      '  if ffi.TITAN_CODEC_DEPTH_LIMIT ~= 128 then return 2 end',
      '  return 37',
      'end',
      '',
    ].join('\n'));

    const linOut = join(root, 'out-macro-linux');
    runRaw(['--target-pack', resolve(linuxPack), '-t', 'macro-src', '--static',
      '-o', linOut, '--exe', join(linOut, 'check_linux'), 'check_linux'], 0, cleanEnv());
    const linRes = spawnSync(join(linOut, 'check_linux'), [], { encoding: 'utf8' });
    assert.equal(linRes.status, 37, `Linux stack/codec macro check failed: status=${linRes.status}\n${linRes.stderr}`);

    const brOut = join(root, 'out-macro-browser');
    runRaw(['--target-pack', resolve(browserValPack), '-T', 'browser', '-t', 'macro-src',
      '-o', brOut, 'check_browser'], 0, webEnv());
    const brRes = await runBrowserImage(join(brOut, 'check_browser.mjs'));
    assert.equal(brRes.code, 37, `Browser stack/codec macro check failed: code=${brRes.code}`);
    assert.equal(brRes.trace.state, 'ready');

    // Header & stdlib invariants from L2070 / L2107
    const mco = readFileSync(join(resolve(repoRoot), 'titan-runtime/minicoro.h'), 'utf8');
    assert(mco.includes('#ifndef MCO_MIN_STACK_SIZE\n#define MCO_MIN_STACK_SIZE 32768'),
      'minicoro.h must pin MCO_MIN_STACK_SIZE = 32768');
    const titanH = readFileSync(join(resolve(repoRoot), 'titan-runtime/titan.h'), 'utf8');
    assert(!titanH.includes('MCO_DEFAULT_STACK_SIZE') && !titanH.includes('MCO_MIN_STACK_SIZE'),
      'titan.h must not define MCO stack macros directly');
    assert(!titanH.includes('TITAN_JSON_WRITER_DEPTH_LIMIT'),
      'titan.h must not impose a target JSON writer depth cap');
    const coro = readFileSync(join(resolve(repoRoot), 'titan/coroutine.titan'), 'utf8');
    assert(coro.includes('foreign import "titan.h"') && coro.includes('ffi.TITAN_COROUTINE_STACK_SIZE') &&
      !coro.includes('local STACK_SIZE ='), 'titan/coroutine.titan must consume ffi.TITAN_COROUTINE_STACK_SIZE');
  }],
]);

console.log('PASS: browser_target Batch 4B CLI & live Linux/JSPI regressions');
