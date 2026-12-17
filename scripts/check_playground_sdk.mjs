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
  existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync,
  symlinkSync, writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { runCases } from './compiler_cases.mjs';
import { parsePrintedCObjects, validRelativeArchive, within } from './playground_sdk.mjs';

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

function runSdk(args, envExtra = {}, cwd = REPO_ROOT) {
  const res = spawnSync(process.execPath, [join(REPO_ROOT, 'scripts', 'playground_sdk.mjs'), ...args], {
    cwd,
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

      // B4: hardlinked file in marked bundle output is refused before mutating unrelated inode!
      const hlBundle = join(ws, 'hl-bundle');
      const unrelatedBundle = join(ws, 'unrelated-bundle.txt');
      writeFile(unrelatedBundle, 'do not touch bundle');
      writeFile(join(hlBundle, '.playground-bundle'), '');
      linkSync(unrelatedBundle, join(hlBundle, 'link-plan.json'));
      const rHLB = runBundle(join(ws, 'build-unused'), hlBundle);
      assert.notEqual(rHLB.status, 0);
      assert.match(rHLB.out, /hardlinked/);
      assert.equal(readFileSync(unrelatedBundle, 'utf8'), 'do not touch bundle');

      // B6: --skip-smoke MUST audit BOTH --llvm-worker AND --playground-runner and reject 8-byte empty Wasm!
      const emptyWasm = join(ws, 'empty.wasm');
      writeFileSync(emptyWasm, Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]));
      const badWorkerOut = join(ws, 'bad-worker-out');
      const rBadW = runSdk([
        '--build-dir', join(ws, 'bad-worker-build'), '--out', badWorkerOut,
        '--sdk', sdkDir, '--repo', REPO_ROOT, '--titanc', titanc, '--skip-smoke',
        '--llvm-worker', emptyWasm,
        ...(prebuiltRunner ? ['--playground-runner', prebuiltRunner] : []),
        'titan.math',
      ]);
      assert.notEqual(rBadW.status, 0);
      assert.match(rBadW.out, /missing required Wasm worker export/);
      assert.equal(existsSync(join(badWorkerOut, 'link-plan.json')), false);

      const badRunnerDir = join(ws, 'bad-runner');
      writeFile(join(badRunnerDir, 'titanc.runner.mjs'), 'export default function create() {}\n');
      writeFile(join(badRunnerDir, 'titanc.runner.wasm'), Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]));
      const badRunnerOut = join(ws, 'bad-runner-out');
      const rBadR = runSdk([
        '--build-dir', join(ws, 'bad-runner-build'), '--out', badRunnerOut,
        '--sdk', sdkDir, '--repo', REPO_ROOT, '--titanc', titanc, '--skip-smoke',
        '--playground-runner', badRunnerDir,
        'titan.math',
      ]);
      assert.notEqual(rBadR.status, 0);
      assert.match(rBadR.out, /missing required export 'memory'/);
      assert.equal(existsSync(join(badRunnerOut, 'link-plan.json')), false);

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

      // B3: validRelativeArchive matches catalog.titan:101-131 rules strictly!
      assert.equal(validRelativeArchive('demo.a'), 'demo');
      assert.equal(validRelativeArchive('pkg/sub.a'), 'pkg.sub');
      assert.equal(validRelativeArchive('TITAN.a'), 'TITAN');
      for (const bad of ['1bad.a', 'demo.v2.a', 'titan.a', 'titan/json.a', 'pkg/titan.a', 'a//b.a', '/demo.a', '../demo.a']) {
        assert.equal(validRelativeArchive(bad), null, `expected null for ${bad}`);
      }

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

      // B4 + B7 (L2598): lexically disjoint symlink-then-`..` controls using literal `${...}/..`
      // (never Node `path.join` which collapses `..` before the CLI sees it)!
      const disjointWs = join(ws, 'disjoint');
      const realDir = join(disjointWs, 'real');
      const viaDir = join(disjointWs, 'via');
      mkdirSync(join(realDir, 'sub'), { recursive: true });
      mkdirSync(viaDir, { recursive: true });
      writeFile(join(realDir, 'demo.titan'), 'function answer(): integer return 42 end\n');
      const linkSub = join(viaDir, 'link');
      symlinkSync(join(realDir, 'sub'), linkSub);
      // 1. Absolute literal `${linkSub}/..` overlapping `real/build`
      const r7 = runProv(join(realDir, 'build'), join(ws, 'out-phys'), bundle, `${linkSub}/..`);
      assert.notEqual(r7.status, 0);
      assert.match(r7.out, /overlaps the provider source tree/);
      // 2. Relative literal `via/link/..` and `via/link/../b-symlink` from disjointWs!
      const r7Rel1 = runSdk([
        '--provider', bundle, '--build-dir', 'real/b-raw', '--out', 'rel-raw', '--sdk', sdkDir,
        '--repo', REPO_ROOT, '--titanc', titanc, '--name', 'demo.a', '--tree', 'via/link/..', 'demo',
      ], {}, disjointWs);
      assert.notEqual(r7Rel1.status, 0);
      assert.match(r7Rel1.out, /overlaps the provider source tree/);
      assert.equal(existsSync(join(realDir, 'b-raw')), false);
      const r7Rel2 = runSdk([
        '--provider', bundle, '--build-dir', 'via/link/../b-symlink', '--out', 'symlinked', '--sdk', sdkDir,
        '--repo', REPO_ROOT, '--titanc', titanc, '--name', 'demo.a', '--tree', 'real', 'demo',
      ], {}, disjointWs);
      assert.notEqual(r7Rel2.status, 0);
      assert.match(r7Rel2.out, /overlaps the provider source tree/);
      assert.equal(existsSync(join(realDir, 'b-symlink')), false);
      assert.equal(existsSync(join(viaDir, 'b-symlink')), false);

      // B3: invalid archive names and wrong-prefix root are refused BEFORE claiming directories!
      for (const [badName, pat] of [
        ['1bad.a', /invalid provider archive name/],
        ['demo.v2.a', /invalid provider archive name/],
        ['other.a', /does not belong to archive prefix/],
      ]) {
        const badOut = join(ws, `bad-out-${badName}`);
        const rBadName = runSdk([
          '--provider', bundle, '--build-dir', join(ws, 'b-unused'), '--out', badOut,
          '--sdk', sdkDir, '--repo', REPO_ROOT, '--titanc', titanc, '--name', badName,
          '--tree', tree, 'demo',
        ]);
        assert.notEqual(rBadName.status, 0);
        assert.match(rBadName.out, pat);
        assert.equal(existsSync(badOut), false);
      }

      // B4: hardlinked demo.lock.json in marked provider output is refused without touching unrelated.txt!
      const hlOut = join(ws, 'hard-prov');
      const unrelated = join(ws, 'unrelated.txt');
      writeFile(unrelated, 'unrelated files must not be overwritten');
      writeFile(join(hlOut, '.playground-provider'), '');
      linkSync(unrelated, join(hlOut, 'demo.lock.json'));
      const rHL = runProv(join(ws, 'b-unused'), hlOut, bundle, tree);
      assert.notEqual(rHL.status, 0);
      assert.match(rHL.out, /hardlinked/);
      assert.equal(readFileSync(unrelated, 'utf8'), 'unrelated files must not be overwritten');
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

      // B2: published titan.a.gz must contain ZERO host build-directory paths!
      const rawTitanA = gunzipSync(readFileSync(join(oDir, 'titan.a.gz')));
      assert.equal(rawTitanA.includes(Buffer.from(bDir, 'utf8')), false, `titan.a.gz leaked build dir '${bDir}'`);
      assert.equal(rawTitanA.includes(Buffer.from(workRoot, 'utf8')), false, `titan.a.gz leaked work root '${workRoot}'`);

      // B2 + B3: standalone `--provider` with literal "TTMD ordinary data" in BOTH Titan and C objects,
      // relative `--build-dir`/`--out`/`--tree`, AND two-root byte-for-byte reproducibility!
      const provTree = join(workRoot, 'ext-demo');
      writeFile(join(provTree, 'demo_c.h'), 'int demo_c_val(void); const char *demo_ttmd(void);\n');
      writeFile(join(provTree, 'demo_c.c'),
        '#include "demo_c.h"\nint demo_c_val(void) { return 77; }\n' +
        'const char *demo_ttmd(void) { return "TTMD ordinary data"; }\n');
      writeFile(join(provTree, 'demo.titan'),
        'foreign import "demo_c.h"\n' +
        'function marker(): string return "TTMD ordinary data" end\n' +
        'function val(): integer return ffi.demo_c_val() as integer end\n');

      // Run 1: relative `--build-dir`, `--out`, `--tree` from a scratch cwd (`rel-cwd`).
      const relCwd = join(workRoot, 'rel-cwd');
      mkdirSync(relCwd, { recursive: true });
      const provRes1 = runSdk([
        '--provider', oDir, '--build-dir', 'b-rel', '--out', 'out-rel', '--sdk', sdkDir,
        '--repo', REPO_ROOT, '--titanc', titanc, '--name', 'demo.a', '--tree', '../ext-demo',
        '--c-source', 'demo_c.c', 'demo',
      ], {}, relCwd);
      assert.equal(provRes1.status, 0, `relative --provider failed:\n${provRes1.out}`);
      assert.match(provRes1.out, /playground-provider: wrote/);

      // Run 2: completely distinct absolute build & output root!
      const absBuild2 = join(workRoot, 'completely-different-build-root-2');
      const absOut2 = join(workRoot, 'completely-different-out-root-2');
      const provRes2 = runSdk([
        '--provider', oDir, '--build-dir', absBuild2, '--out', absOut2, '--sdk', sdkDir,
        '--repo', REPO_ROOT, '--titanc', titanc, '--name', 'demo.a', '--tree', provTree,
        '--c-source', 'demo_c.c', 'demo',
      ]);
      assert.equal(provRes2.status, 0, `second-root --provider failed:\n${provRes2.out}`);

      // Byte-for-byte identity across the two distinct roots + zero host build-path leakage!
      for (const leaf of ['demo.a.gz', 'demo_catalog.bin', 'demo.lock.json']) {
        const b1 = readFileSync(join(relCwd, 'out-rel', leaf));
        const b2 = readFileSync(join(absOut2, leaf));
        assert.equal(Buffer.compare(b1, b2), 0, `two-root mismatch on ${leaf}`);
      }
      const rawDemoA = gunzipSync(readFileSync(join(absOut2, 'demo.a.gz')));
      assert.equal(rawDemoA.includes(Buffer.from(absBuild2, 'utf8')), false, `demo.a.gz leaked '${absBuild2}'`);
      assert.equal(rawDemoA.includes(Buffer.from(workRoot, 'utf8')), false, `demo.a.gz leaked '${workRoot}'`);

      // B4: relative `--out via/link/../sentinel` resolves physically to `real/sentinel` without
      // touching unmarked unrelated `via/sentinel/demo.lock.json`!
      const relSentWs = join(workRoot, 'rel-sentinel');
      mkdirSync(join(relSentWs, 'via', 'sentinel'), { recursive: true });
      mkdirSync(join(relSentWs, 'real', 'sub'), { recursive: true });
      symlinkSync(join(relSentWs, 'real', 'sub'), join(relSentWs, 'via', 'link'));
      writeFile(join(relSentWs, 'via', 'sentinel', 'demo.lock.json'), 'unrelated original\n');
      const rSent = runSdk([
        '--provider', oDir, '--build-dir', 'b-sent', '--out', 'via/link/../sentinel', '--sdk', sdkDir,
        '--repo', REPO_ROOT, '--titanc', titanc, '--name', 'demo.a', '--tree', provTree,
        '--c-source', 'demo_c.c', 'demo',
      ], {}, relSentWs);
      assert.equal(rSent.status, 0, `relative symlink --out failed:\n${rSent.out}`);
      assert.equal(readFileSync(join(relSentWs, 'via', 'sentinel', 'demo.lock.json'), 'utf8'), 'unrelated original\n');
      assert.ok(lstatSync(join(relSentWs, 'real', 'sentinel', 'demo.lock.json')).isFile());

      // B3: Object.prototype property names (`constructor`, `toString`, `hasOwnProperty`, `__proto__`)
      // succeed as ordinary Titan module names in `extractEnvelopesFromArchive`!
      for (const protoMod of ['constructor', 'toString', 'hasOwnProperty', '__proto__']) {
        const pTree = join(workRoot, `proto-${protoMod}`);
        writeFile(join(pTree, `${protoMod}.titan`), 'function val(): integer return 19 end\n');
        const pOut = join(workRoot, `proto-out-${protoMod}`);
        const pRes = runSdk([
          '--provider', oDir, '--build-dir', join(workRoot, `proto-b-${protoMod}`), '--out', pOut,
          '--sdk', sdkDir, '--repo', REPO_ROOT, '--titanc', titanc, '--name', `${protoMod}.a`,
          '--tree', pTree, protoMod,
        ]);
        assert.equal(pRes.status, 0, `Object.prototype module '${protoMod}' failed:\n${pRes.out}`);
        assert.ok(lstatSync(join(pOut, `${protoMod}.lock.json`)).isFile());
      }
    },
  ],
];

try {
  await runCases(join(outDir, 'playground-sdk.log'), cases);
  console.log('PASS: Stage M6-C Slice C3 playground_sdk.mjs & smoke gate');
} finally {
  rmSync(workRoot, { recursive: true, force: true });
}
