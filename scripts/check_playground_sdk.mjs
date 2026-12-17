#!/usr/bin/env node
// Live verification gate for Stage M6-C Slice C3 `scripts/playground_sdk.mjs`:
// - L2441: directory ownership preflight (overlaps, symlinks, unowned dirs,
//          reused build symlinks, foreign files in marked bundles, legacy titan.a
//          & interrupted .titan.a.gz.stage recovery before publication).
// - L2598: --provider input overlap & symlink refusals + platform
//          parsePrintedCObjects / within helpers + live --provider packaging.
// - Full end-to-end `playground_sdk.mjs` bundle build + `playground_smoke.mjs`!
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync,
  symlinkSync, writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runCases } from './compiler_cases.mjs';
import { parsePrintedCObjects, within } from './playground_sdk.mjs';

const [, , outRoot, browserSdkDir, titancBin, llvmWorkerFile, wasiSdkDir, prebuiltRunnerDir] = process.argv;
assert(outRoot && browserSdkDir && titancBin && llvmWorkerFile && wasiSdkDir,
  'usage: node scripts/check_playground_sdk.mjs OUT_DIR BROWSER_SDK TITANC_BIN LLVM_WORKER WASI_SDK [PREBUILT_RUNNER_DIR]');

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const outDir = resolve(outRoot);
const sdkDir = resolve(browserSdkDir);
const titanc = resolve(titancBin);
const llvmWorker = resolve(llvmWorkerFile);
const wasiSdk = resolve(wasiSdkDir);
const prebuiltRunner = prebuiltRunnerDir ? resolve(prebuiltRunnerDir) : null;

mkdirSync(outDir, { recursive: true });
const workRoot = mkdtempSync(join(outDir, 'pg-sdk-gate-'));

const BROWSER_STDLIB_ROOTS = [
  'titan.async', 'titan.browser', 'titan.coroutine', 'titan.fs', 'titan.gc',
  'titan.http', 'titan.io', 'titan.iteration', 'titan.json', 'titan.lua',
  'titan.math', 'titan.os', 'titan.path', 'titan.peg', 'titan.protobuf',
  'titan.reflect', 'titan.sqlite3', 'titan.string', 'titan.test',
  'titan.thread', 'titan.timer', 'titan.transfer', 'titan.url', 'titan.websocket',
];

function runSdk(args, envExtra = {}) {
  const res = spawnSync(process.execPath, [join(REPO_ROOT, 'scripts', 'playground_sdk.mjs'), ...args], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    env: {
      ...process.env,
      WASI_SDK_PATH: wasiSdk,
      TITAN_WASM_LLVM_WORKER: llvmWorker,
      ...envExtra,
    },
    maxBuffer: 32 * 1024 * 1024,
  });
  return { status: res.status ?? 1, stdout: res.stdout || '', stderr: res.stderr || '', out: `${res.stdout || ''}${res.stderr || ''}` };
}

function writeFile(p, text) {
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, text);
}

const cases = [
  [
    'cli.playground_sdk.test_directory_ownership_markers_symlinks_and_stage_recovery',
    async () => {
      const ws = join(workRoot, 'own');
      mkdirSync(ws, { recursive: true });
      const freshOut = join(ws, 'fresh-out');
      const runBundle = (bDir, oDir, extra = []) => runSdk([
        '--build-dir', bDir, '--out', oDir, '--sdk', sdkDir, '--repo', REPO_ROOT,
        '--titanc', titanc, '--skip-smoke', ...extra, 'titan.math',
      ]);

      // 1. Overlapping build/out, titan/, sdk, wasi-sdk are all refused before creating anything!
      const ov1 = runBundle(join(ws, 'same'), join(ws, 'same', 'sub'));
      assert.notEqual(ov1.status, 0);
      assert.match(ov1.out, /overlap/);

      const ovTitan = runBundle(join(REPO_ROOT, 'titan', 'pg-tmp-should-not-exist'), freshOut);
      assert.notEqual(ovTitan.status, 0);
      assert.match(ovTitan.out, /overlaps the library sources/);

      const ovSdk = runBundle(join(ws, 'build-ok'), sdkDir);
      assert.notEqual(ovSdk.status, 0);
      assert.match(ovSdk.out, /overlaps/);

      // 2. Unowned non-empty build dir and unowned non-empty output dir are refused!
      const unownedBuild = join(ws, 'unowned-build');
      writeFile(join(unownedBuild, 'keep.txt'), 'mine');
      const rUB = runBundle(unownedBuild, freshOut);
      assert.notEqual(rUB.status, 0);
      assert.match(rUB.out, /holds files playground-sdk did not create/);
      assert.equal(readFileSync(join(unownedBuild, 'keep.txt'), 'utf8'), 'mine');

      const unownedOut = join(ws, 'unowned-out');
      writeFile(join(unownedOut, 'notes.txt'), 'keep');
      const rUO = runBundle(join(ws, 'build-unused'), unownedOut);
      assert.notEqual(rUO.status, 0);
      assert.match(rUO.out, /is not empty and is not an earlier playground bundle/);
      assert.equal(readFileSync(join(unownedOut, 'notes.txt'), 'utf8'), 'keep');

      // 3. Unmarked output holding .titan.a.gz.stage is refused!
      const stageUnmarked = join(ws, 'stage-unmarked');
      writeFile(join(stageUnmarked, '.titan.a.gz.stage'), 'partial');
      const rSU = runBundle(join(ws, 'build-unused'), stageUnmarked);
      assert.notEqual(rSU.status, 0);
      assert.match(rSU.out, /is not empty and is not an earlier playground bundle/);

      // 4. Symlinked build dir, symlinked out dir, and symlink inside reused build dir are refused!
      const realTarget = join(ws, 'real-dir');
      mkdirSync(realTarget, { recursive: true });
      const symOut = join(ws, 'sym-out');
      symlinkSync(realTarget, symOut);
      const rSO = runBundle(join(ws, 'build-unused'), symOut);
      assert.notEqual(rSO.status, 0);
      assert.match(rSO.out, /is a symbolic link/);

      const reusedBuild = join(ws, 'reused-build');
      writeFile(join(reusedBuild, '.playground-build'), '');
      mkdirSync(join(reusedBuild, 'nested'), { recursive: true });
      symlinkSync(realTarget, join(reusedBuild, 'nested', 'escape'));
      const rRB = runBundle(reusedBuild, freshOut);
      assert.notEqual(rRB.status, 0);
      assert.match(rRB.out, /contains symbolic link/);

      // 5. Marked output with symlinked .titan.a.gz.stage or mixed foreign file is refused!
      const stageSym = join(ws, 'stage-sym');
      writeFile(join(stageSym, '.playground-bundle'), '');
      symlinkSync(join(ws, 'unowned-out', 'notes.txt'), join(stageSym, '.titan.a.gz.stage'));
      const rSS = runBundle(join(ws, 'build-unused'), stageSym);
      assert.notEqual(rSS.status, 0);
      assert.match(rSS.out, /holds '\.titan\.a\.gz\.stage', which is not a bundle file/);

      const stageMixed = join(ws, 'stage-mixed');
      writeFile(join(stageMixed, '.playground-bundle'), '');
      writeFile(join(stageMixed, '.titan.a.gz.stage'), 'partial');
      writeFile(join(stageMixed, 'notes.txt'), 'user notes');
      const rSM = runBundle(join(ws, 'build-unused'), stageMixed);
      assert.notEqual(rSM.status, 0);
      assert.match(rSM.out, /holds 'notes\.txt', which is not a bundle file/);
      assert.equal(readFileSync(join(stageMixed, '.titan.a.gz.stage'), 'utf8'), 'partial');

      // 6. Marked output left with regular .titan.a.gz.stage + legacy titan.a passes preflight,
      //    reclaims stale stage, and preserves legacy titan.a if retry fails before publishing!
      const recBuild = join(ws, 'recover-build');
      const recOut = join(ws, 'recover-out');
      writeFile(join(recOut, '.playground-bundle'), '');
      writeFile(join(recOut, 'titan.a'), 'legacy provider');
      writeFile(join(recOut, '.titan.a.gz.stage'), 'interrupted bytes');
      // Pass a nonexistent root module so titanc fails right after preflight & stage reclaim.
      const rRec = runSdk([
        '--build-dir', recBuild, '--out', recOut, '--sdk', sdkDir, '--repo', REPO_ROOT,
        '--titanc', titanc, '--skip-smoke', 'titan.no_such_module_for_recovery',
      ]);
      assert.notEqual(rRec.status, 0);
      assert.equal(existsSync(join(recOut, '.titan.a.gz.stage')), false, 'stale .stage must be reclaimed');
      assert.equal(readFileSync(join(recOut, 'titan.a'), 'utf8'), 'legacy provider', 'legacy titan.a must survive failed retry');

      // Confirm preflight refusals never created unused build/out directories!
      assert.equal(existsSync(join(ws, 'build-unused')), false);
      assert.equal(existsSync(freshOut), false);
    },
  ],
  [
    'cli.playground_sdk.test_provider_ownership_and_platform_helpers',
    async () => {
      // L2598: platform --print-c-objects parser & within() helpers (POSIX + Windows).
      const okParsed = parsePrintedCObjects('C:/work/.native/a.o\r\nD:\\work\\.native\\b.o\n/tmp/c.o\n', 3, 'demo.a');
      assert.equal(okParsed.ok, true);
      assert.deepEqual(okParsed.objects, ['C:/work/.native/a.o', 'D:\\work\\.native\\b.o', '/tmp/c.o']);

      const badCount = parsePrintedCObjects('C:/work/.native/a.o\n', 2, 'demo.a');
      assert.equal(badCount.ok, false);
      assert.ok(badCount.error.includes('expected 2 --print-c-objects path(s), got 1'), badCount.error);

      const badRel = parsePrintedCObjects('relative/a.o\n', 1, 'demo.a');
      assert.equal(badRel.ok, false);
      assert.ok(badRel.error.includes('unexpected --print-c-objects output'), badRel.error);

      assert.equal(within('C:\\Work\\Out\\a', 'c:/work/out', true), true);
      assert.equal(within('C:\\Work\\Out2\\a', 'c:/work/out', true), false);
      assert.equal(within('/tmp/a/b', '/tmp/a', false), true);
      assert.equal(within('/tmp/ab', '/tmp/a', false), false);

      // L2598: --provider overlap and symlink refusals!
      const ws = join(workRoot, 'prov-own');
      const bundle = join(ws, 'bundle');
      writeFile(join(bundle, '.playground-bundle'), '');
      const tree = join(ws, 'project');
      writeFile(join(tree, 'demo.titan'), 'function answer(): integer return 42 end\n');
      const freshOut = join(ws, 'out');

      const runProv = (bDir, oDir, bndl, tr, extra = []) => runSdk([
        '--provider', bndl, '--build-dir', bDir, '--out', oDir, '--sdk', sdkDir,
        '--repo', REPO_ROOT, '--titanc', titanc, '--name', 'demo.a', '--tree', tr,
        ...extra, 'demo',
      ]);

      // Build dir inside PROVIDER_TREE refused without mutating tree.
      const r1 = runProv(join(tree, 'build'), freshOut, bundle, tree);
      assert.notEqual(r1.status, 0);
      assert.match(r1.out, /overlaps the provider source tree/);
      assert.equal(readFileSync(join(tree, 'demo.titan'), 'utf8'), 'function answer(): integer return 42 end\n');

      // PROVIDER_TREE inside marked build dir refused without deleting nested tree.
      const markedBuild = join(ws, 'marked-build');
      writeFile(join(markedBuild, '.playground-build'), '');
      const nestedTree = join(markedBuild, 'providers', 'demo');
      writeFile(join(nestedTree, 'demo.titan'), 'keep me\n');
      const r2 = runProv(markedBuild, freshOut, bundle, nestedTree);
      assert.notEqual(r2.status, 0);
      assert.match(r2.out, /overlaps the provider source tree/);
      assert.equal(readFileSync(join(nestedTree, 'demo.titan'), 'utf8'), 'keep me\n');

      // Symlinked PROVIDER_TREE and symlink inside PROVIDER_TREE refused.
      const symTree = join(ws, 'sym-tree');
      symlinkSync(tree, symTree);
      const r3 = runProv(join(ws, 'b-unused'), freshOut, bundle, symTree);
      assert.notEqual(r3.status, 0);
      assert.match(r3.out, /provider source tree.*is a symbolic link/);

      const treeWithSym = join(ws, 'tree-with-sym');
      writeFile(join(treeWithSym, 'demo.titan'), 'function answer(): integer return 42 end\n');
      symlinkSync(join(tree, 'demo.titan'), join(treeWithSym, 'link.titan'));
      const r4 = runProv(join(ws, 'b-unused'), freshOut, bundle, treeWithSym);
      assert.notEqual(r4.status, 0);
      assert.match(r4.out, /provider source tree.*contains symbolic link/);

      // Output overlapping input bundle or dependency --provider-path refused.
      const r5 = runProv(join(ws, 'b-unused'), bundle, bundle, tree);
      assert.notEqual(r5.status, 0);
      assert.match(r5.out, /overlaps the input playground bundle/);

      const depDir = join(ws, 'dep-dir');
      mkdirSync(depDir, { recursive: true });
      const r6 = runProv(join(ws, 'b-unused'), depDir, bundle, tree, ['--provider-path', depDir]);
      assert.notEqual(r6.status, 0);
      assert.match(r6.out, /overlaps a dependency provider directory/);
    },
  ],
  [
    'cli.playground_sdk.test_full_bundle_build_provider_packaging_and_smoke',
    async () => {
      const bDir = join(workRoot, 'full-build');
      const oDir = join(workRoot, 'full-bundle');
      const extraArgs = prebuiltRunner ? ['--playground-runner', prebuiltRunner] : [];
      const res = runSdk([
        '--build-dir', bDir, '--out', oDir, '--sdk', sdkDir, '--repo', REPO_ROOT,
        '--titanc', titanc, '--llvm-worker', llvmWorker, '--jobs', '4',
        ...extraArgs,
        ...BROWSER_STDLIB_ROOTS,
      ]);
      assert.equal(res.status, 0, `full playground-sdk build failed:\n${res.out}`);
      assert.match(res.out, /PASS: ABI 3 playground smoke suite/);
      assert.match(res.out, /playground-sdk: wrote/);

      // Re-run standalone playground_smoke.mjs with explicit --log to capture every smoke test ID!
      const smokeLog = join(outDir, 'playground-smoke.log');
      const smokeRes = spawnSync(process.execPath, [
        join(REPO_ROOT, 'scripts', 'playground_smoke.mjs'),
        oDir,
        join(bDir, 'smoke-providers'),
        '--log', smokeLog,
      ], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
      assert.equal(smokeRes.status, 0, `standalone playground_smoke failed:\n${smokeRes.stdout}${smokeRes.stderr}`);

      // Also exercise standalone `--provider` mode packaging an external `demo.a` with C payload!
      const provTree = join(workRoot, 'ext-demo');
      writeFile(join(provTree, 'demo_c.h'), 'int demo_c_val(void);\n');
      writeFile(join(provTree, 'demo_c.c'), '#include "demo_c.h"\nint demo_c_val(void) { return 77; }\n');
      writeFile(join(provTree, 'demo.titan'), 'foreign import "demo_c.h"\nfunction val(): integer return ffi.demo_c_val() as integer end\n');
      const provOut = join(workRoot, 'ext-prov-out');
      const provRes = runSdk([
        '--provider', oDir, '--build-dir', bDir, '--out', provOut, '--sdk', sdkDir,
        '--repo', REPO_ROOT, '--titanc', titanc, '--name', 'demo.a', '--tree', provTree,
        '--c-source', 'demo_c.c', 'demo',
      ]);
      assert.equal(provRes.status, 0, `standalone --provider failed:\n${provRes.out}`);
      assert.match(provRes.out, /playground-provider: wrote/);
      assert.ok(lstatSync(join(provOut, 'demo.a.gz')).isFile());
      assert.ok(lstatSync(join(provOut, 'demo_catalog.bin')).isFile());
      assert.ok(lstatSync(join(provOut, 'demo.lock.json')).isFile());
    },
  ],
];

try {
  await runCases(join(outDir, 'playground-sdk.log'), cases);
  console.log('PASS: Stage M6-C Slice C3 playground_sdk.mjs & smoke gate');
} finally {
  rmSync(workRoot, { recursive: true, force: true });
}
