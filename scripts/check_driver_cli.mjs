#!/usr/bin/env node
// Live native CLI regressions for spec/driver_spec.lua Batch 3A & #1976:
// target validation ordering, recursive/symlink output folders, ownership conflicts,
// TITAN_PATH_0_7 ;; / ! / % expansion, real stdlib target layout, installed browser
// precedence, and real C include nesting + diamonds.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync,
  readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { runCases } from './compiler_cases.mjs';

const [outArg, driverArg, linuxPack, browserPack, llvmWorker, queryWorker, stdlibRoot, browserSdk] = process.argv.slice(2);
if (!outArg || !driverArg || !linuxPack || !browserPack || !llvmWorker || !queryWorker || !stdlibRoot || !browserSdk) {
  console.error('usage: check_driver_cli.mjs OUT DRIVER LINUX_PACK BROWSER_PACK LLVM_WORKER QUERY_WORKER STDLIB_ROOT BROWSER_SDK');
  process.exit(2);
}

const outRoot = resolve(outArg);
mkdirSync(outRoot, { recursive: true });
const root = mkdtempSync(join(outRoot, 'driver-cli-'));
const driver = resolve(driverArg);
const bindir = execFileSync('llvm-config', ['--bindir'], { encoding: 'utf8' }).trim();
const clang = join(bindir, 'clang');
const ar = join(bindir, 'llvm-ar');
let lld = join(bindir, 'ld.lld');
try { statSync(lld); } catch {
  lld = execFileSync('/bin/sh', ['-c', 'command -v ld.lld'], { encoding: 'utf8' }).trim();
}
const resources = execFileSync(clang, ['-print-resource-dir'], { encoding: 'utf8' }).trim();
const hostTitanRoot = process.env.TITAN_ROOT || '';

// When running a 0.6-built titanc-driver under a temporary TITAN_ROOT, expose
// the host 0.6 runtime DSO + Lua support library inside the test prefix without
// affecting 0.7 provider resolution.
function wireHostRuntime(prefix) {
  if (!hostTitanRoot) return;
  const rt06 = join(hostTitanRoot, 'lib/titan/0.6');
  const lua55 = join(hostTitanRoot, 'lib/lua/5.5');
  if (existsSync(rt06) && !existsSync(join(prefix, 'lib/titan/0.6'))) {
    mkdirSync(join(prefix, 'lib/titan'), { recursive: true });
    symlinkSync(rt06, join(prefix, 'lib/titan/0.6'));
  }
  if (existsSync(lua55) && !existsSync(join(prefix, 'lib/lua/5.5'))) {
    mkdirSync(join(prefix, 'lib/lua'), { recursive: true });
    symlinkSync(lua55, join(prefix, 'lib/lua/5.5'));
  }
}

function cleanEnv(extra = {}) {
  const env = {
    ...process.env,
    TITAN_CLANG: clang,
    TITAN_CLANG_RESOURCES: resources,
    TITAN_LLD: lld,
    TITAN_AR: ar,
    TITAN_CLANG_WORKER: resolve(queryWorker),
    TITAN_LLVM_WORKER: resolve(llvmWorker),
    TITAN_BROWSER_SDK: resolve(browserSdk),
  };
  for (const k of ['TITAN_TARGET', 'TITAN_TARGET_PACK', 'TITAN_PATH_0_7', 'TITAN_PATH_0_6', 'TITAN_PATH',
    'LIBRARY_PATH', 'COMPILER_PATH', 'LD_RUN_PATH', 'GCC_EXEC_PREFIX',
    'DYLD_LIBRARY_PATH', 'DYLD_FRAMEWORK_PATH', 'DYLD_FALLBACK_LIBRARY_PATH']) {
    delete env[k];
  }
  Object.assign(env, extra);
  return env;
}

function write(rel, content) {
  const full = join(root, rel);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content);
  return full;
}

function runRaw(args, expectedStatus, env, cwd = root, bin = driver) {
  const res = spawnSync(bin, args, { cwd, env, encoding: 'utf8' });
  if (res.error) throw res.error;
  assert.equal(res.status, expectedStatus,
    `expected ${expectedStatus}, got ${res.status} for ${args.join(' ')}\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`);
  return res;
}

function runExe(exe, expectedStatus, extraEnv = {}) {
  const res = spawnSync(exe, [], { cwd: root, env: { ...process.env, ...extraEnv }, encoding: 'utf8' });
  if (res.error) throw res.error;
  assert.equal(res.status, expectedStatus,
    `expected exit ${expectedStatus} from ${exe}, got ${res.status}\nstderr:\n${res.stderr}`);
  return res;
}

const logPath = join(outRoot, 'driver-cli.log');

await runCases(logPath, [
  ['cli.driver.test_target_validation_and_empty_roots', () => {
    // #1976 + spec/driver_spec.lua L215: target validation runs before empty-roots refusal,
    // rejects 'native' and unknown targets with status 1, rejects cross-compilation on host pack,
    // and allows explicit empty --target '' to clear TITAN_TARGET.
    const emptyRes = runRaw([], 1, cleanEnv({ TITAN_TARGET: '' }));
    assert.match(emptyRes.stderr, /at least one module name is required/);

    const bogusEnv = runRaw([], 1, cleanEnv({ TITAN_TARGET: 'bogus' }));
    assert.match(bogusEnv.stderr, /TITAN_TARGET=bogus: unknown target/);

    const bogusCli = runRaw(['-T', 'bogus'], 1, cleanEnv());
    assert.match(bogusCli.stderr, /-T bogus: unknown target/);

    const bogusLint = runRaw(['--lint'], 1, cleanEnv({ TITAN_TARGET: 'bogus' }));
    assert.match(bogusLint.stderr, /TITAN_TARGET=bogus: unknown target/);

    const nativeEnv = runRaw([], 1, cleanEnv({ TITAN_TARGET: 'native' }));
    assert.match(nativeEnv.stderr, /'native' selects source files for native hosts; it is not a compilation target/);

    // Fake installed prefix with Linux target.tpk to exercise host cross-compilation refusal without --target-pack.
    const fakePrefix = join(root, 'fake-prefix');
    mkdirSync(join(fakePrefix, 'lib/titan/0.7'), { recursive: true });
    wireHostRuntime(fakePrefix);
    symlinkSync(resolve(linuxPack, 'target.tpk'), join(fakePrefix, 'lib/titan/0.7/target.tpk'));
    symlinkSync(resolve(linuxPack, 'lib'), join(fakePrefix, 'lib/titan/0.7/lib'));
    symlinkSync(resolve(linuxPack, 'include'), join(fakePrefix, 'lib/titan/0.7/include'));
    write('src-tgt/app.titan', 'function main(_: {string}): integer return 17 end\n');

    const cross = runRaw(['-t', 'src-tgt', '-o', 'out-cross', 'app'], 1,
      cleanEnv({ TITAN_ROOT: fakePrefix, TITAN_TARGET: 'darwin' }));
    assert.match(cross.stderr, /TITAN_TARGET=darwin: native cross-compilation is not supported \(host is linux\)/);

    // Explicit empty --target '' clears bogus TITAN_TARGET and compiles cleanly!
    const clearOut = join(root, 'out-clear');
    const clearExe = join(clearOut, 'app');
    runRaw(['--target-pack', resolve(linuxPack), '--target', '', '-t', 'src-tgt',
      '-o', clearOut, '--exe', clearExe, 'app'], 0, cleanEnv({ TITAN_TARGET: 'bogus' }));
    runExe(clearExe, 17);

    // #1983/#1984: --print-root -v and -q --print-root return 0 with active root (ignoring TITAN_TARGET/--target),
    // normalizing relative and trailing-slash TITAN_ROOT, while rejecting module names, --lint, --print-c-objects,
    // --check-provider, -q -v, and unknown options.
    const prV = runRaw(['--print-root', '-v'], 0, cleanEnv({ TITAN_ROOT: `${fakePrefix}//`, TITAN_TARGET: 'bogus' }));
    assert.equal(prV.stdout, `${fakePrefix}\n`);
    assert.equal(prV.stderr, '');
    const prQ = runRaw(['-q', '--print-root', '--target', 'bogus'], 0, cleanEnv({ TITAN_ROOT: 'fake-prefix' }));
    assert.equal(prQ.stdout, `${fakePrefix}\n`);
    assert.equal(prQ.stderr, '');
    const prUnset = runRaw(['--print-root', '-v'], 0, cleanEnv({ TITAN_ROOT: '' }));
    assert.equal(prUnset.stdout, `${dirname(dirname(realpathSync(driver)))}\n`);
    assert.equal(prUnset.stderr, '');

    const prMod = runRaw(['--print-root', 'app'], 1, cleanEnv({ TITAN_ROOT: fakePrefix }));
    assert.equal(prMod.stdout, '');
    assert.match(prMod.stderr, /module name/);
    runRaw(['--print-root', '--lint'], 1, cleanEnv({ TITAN_ROOT: fakePrefix }));
    runRaw(['--print-root', '--print-c-objects'], 1, cleanEnv({ TITAN_ROOT: fakePrefix }));
    runRaw(['--print-root', '--check-provider'], 2, cleanEnv({ TITAN_ROOT: fakePrefix }));
    runRaw(['--print-root', '-q', '-v'], 1, cleanEnv({ TITAN_ROOT: fakePrefix }));
    runRaw(['--print-root', '--unknown-flag'], 2, cleanEnv({ TITAN_ROOT: fakePrefix }));
  }],

  ['cli.driver.test_output_folders_symlinks_and_ownership_conflicts', () => {
    // L1341 (recursive relative -o & regular-file refusal), L1387 (symlink + .. mkdir semantics),
    // L4869 (symlinked directory parent), L215 (hierarchy & nonregular leaf conflicts), L1364/L3393 (atomic staging).
    write('src-out/app.titan', 'function main(_: {string}): integer return 23 end\n');
    write('src-out/suite/child.titan', 'function main(_: {string}): integer return 24 end\n');
    write('src-out/libpkg.titan', 'function val(): integer return 5 end\n');

    // 1. Recursive relative -o creates nested folder cleanly.
    runRaw(['--target-pack', resolve(linuxPack), '-t', 'src-out', '-o', './rel/nested/out',
      '--exe', './rel/nested/out/app', 'app'], 0, cleanEnv());
    runExe(join(root, 'rel/nested/out/app'), 23);

    // Regular file as -o fails cleanly.
    const regularFile = write('not-a-dir', 'hello');
    runRaw(['--target-pack', resolve(linuxPack), '-t', 'src-out', '-o', regularFile, 'app'], 1, cleanEnv());

    // 2. L1387: POSIX symlink followed by parent component resolves via physical target (nested/actual, NOT root/actual).
    mkdirSync(join(root, 'sym-out/nested/target'), { recursive: true });
    symlinkSync(join(root, 'sym-out/nested/target'), join(root, 'sym-out/alias'));
    runRaw(['--target-pack', resolve(linuxPack), '-t', 'src-out', '-o', `${join(root, 'sym-out')}/alias/../actual`,
      '--exe', `${join(root, 'sym-out')}/alias/../actual/app`, 'app'], 0, cleanEnv());
    assert(existsSync(join(root, 'sym-out/nested/actual/app')), 'output must land under physical nested/actual');
    assert(!existsSync(join(root, 'sym-out/actual')), 'must not collapse symlink lexically to sym-out/actual');
    runExe(join(root, 'sym-out/nested/actual/app'), 23);

    // 3. L4869: symlinked parent directory accepted and canonicalized.
    mkdirSync(join(root, 'phys-parent'), { recursive: true });
    symlinkSync(join(root, 'phys-parent'), join(root, 'link-parent'));
    runRaw(['--target-pack', resolve(linuxPack), '-t', 'src-out', '-o', join(root, 'link-parent'),
      '--exe', join(root, 'link-parent/app'), 'app'], 0, cleanEnv());
    assert(existsSync(join(root, 'phys-parent/app')));

    // 4. L215: hierarchy conflict (suite/child.o vs --exe out/suite) & directory at output leaf refused.
    runRaw(['--target-pack', resolve(linuxPack), '-t', 'src-out', '-o', 'out-hier',
      '--exe', 'out-hier/suite', 'suite.child'], 1, cleanEnv());
    mkdirSync(join(root, 'out-dirleaf/app'), { recursive: true });
    const dirLeaf = runRaw(['--target-pack', resolve(linuxPack), '-t', 'src-out', '-o', 'out-dirleaf',
      '--exe', 'out-dirleaf/app', 'app'], 1, cleanEnv());
    assert.match(dirLeaf.stderr, /non-regular|directory|cannot replace/);

    // 5. L1364 + L3393: atomic library staging leaves zero stage/tmp leftovers.
    runRaw(['--target-pack', resolve(linuxPack), '-t', 'src-out', '-o', 'out-lib', 'libpkg'], 0, cleanEnv());
    assert(existsSync(join(root, 'out-lib/libpkg.so')) && existsSync(join(root, 'out-lib/libpkg.a')));
    const leftovers = readdirSync(join(root, 'out-lib')).filter(n => n.includes('stage') || n.includes('.tmp'));
    assert.deepEqual(leftovers, []);
  }],

  ['cli.driver.test_titan_path_expansion_percent_and_bang', () => {
    // L3326 (;; default expansion), L3336 (literal % preserved), L3347 (! expands to driver exe dir;
    // literal ! inside default SDK root is NOT re-expanded).
    const sdkBang = join(root, 'sdk!%root');
    const sdkLib = join(sdkBang, 'lib/titan/0.7');
    mkdirSync(sdkLib, { recursive: true });
    wireHostRuntime(sdkBang);
    const pctFirst = join(root, '100%/first');
    const pctLast = join(root, '50%/last');
    mkdirSync(pctFirst, { recursive: true });
    mkdirSync(pctLast, { recursive: true });

    // Copy driver into a private bin/ dir with bin/providers/ for ! expansion!
    const privBin = join(root, 'priv-prefix/bin');
    const privProviders = join(privBin, 'providers');
    mkdirSync(privProviders, { recursive: true });
    const privDriver = join(privBin, 'titanc-driver');
    copyFileSync(driver, privDriver);
    chmodSync(privDriver, 0o755);
    wireHostRuntime(join(root, 'priv-prefix'));

    // Build 3 distinct binary providers in pctFirst (10), sdkLib (20), pctLast (30), and privProviders (40).
    write('src-p/mod_pct1.titan', 'function v(): integer return 10 end\n');
    write('src-p/mod_def.titan', 'function v(): integer return 20 end\n');
    write('src-p/mod_pct2.titan', 'function v(): integer return 30 end\n');
    write('src-p/mod_bang.titan', 'function v(): integer return 40 end\n');

    const buildProv = (mod, destDir) => {
      const stage = join(root, 'prov-build', mod);
      runRaw(['--target-pack', resolve(linuxPack), '-t', 'src-p', '-o', stage, mod], 0, cleanEnv());
      for (const ext of ['.a', '.so']) copyFileSync(join(stage, `${mod}${ext}`), join(destDir, `${mod}${ext}`));
    };
    buildProv('mod_pct1', pctFirst);
    buildProv('mod_def', sdkLib);
    buildProv('mod_pct2', pctLast);
    buildProv('mod_bang', privProviders);

    // Consumer imports all 4 binary providers via TITAN_PATH_0_7="!/providers;/.../100%/first;;/.../50%/last"!
    write('src-use/client.titan', [
      'local a = import "mod_pct1"',
      'local b = import "mod_def"',
      'local c = import "mod_pct2"',
      'local d = import "mod_bang"',
      'function main(_: {string}): integer return a.v() + b.v() + c.v() + d.v() end',
      '',
    ].join('\n'));
    const exe = join(root, 'out-path/client');
    runRaw(['--target-pack', resolve(linuxPack), '-t', 'src-use', '--static', '-o', 'out-path', '--exe', exe, 'client'],
      0, cleanEnv({
        TITAN_ROOT: sdkBang,
        TITAN_PATH_0_7: `!/providers;${pctFirst};;${pctLast}`,
      }), root, privDriver);
    runExe(exe, 100);
  }],

  ['cli.driver.test_real_stdlib_layout_and_installed_browser_precedence', () => {
    // L14331 (installed browser sources only after authored -t roots),
    // L14367/L14380/L14441 (real titan/ stdlib target layout),
    // L4695 (real C include nesting, diamonds, and dependency-first macro order).
    const instSdk = join(root, 'inst-sdk');
    mkdirSync(join(instSdk, 'lib/titan/0.7'), { recursive: true });
    wireHostRuntime(instSdk);
    writeFileSync(join(instSdk, 'lib/titan/0.7/choice.browser.titan'),
      'function pick(): integer return 11 end\n');
    writeFileSync(join(instSdk, 'lib/titan/0.7/choice.native.titan'),
      'function pick(): integer return 99 end\n');
    write('authored-late/choice.titan', 'function pick(): integer return 22 end\n');
    write('authored-app/app.titan', 'local c = import "choice"\nfunction main(_: {string}): integer return c.pick() end\n');

    // With authored-late present, browser picks authored-late (not installed SDK).
    runRaw(['--target-pack', resolve(browserPack), '-T', 'browser', '-t', 'authored-app;authored-late',
      '--lint', 'app'], 0, cleanEnv({ TITAN_ROOT: instSdk }));
    // Removing authored-late falls back to installed choice.browser.titan!
    rmSync(join(root, 'authored-late/choice.titan'));
    runRaw(['--target-pack', resolve(browserPack), '-T', 'browser', '-t', 'authored-app;authored-late',
      '--lint', 'app'], 0, cleanEnv({ TITAN_ROOT: instSdk }));

    // Real repo titan/ stdlib: browser rejects titan.net / titan.ssl / titan.uv and resolves titan.browser.
    write('std-check/use_net.titan', 'local n = import "net"\nfunction f(): integer return 0 end\n');
    write('std-check/use_ssl.titan', 'local s = import "ssl"\nfunction f(): integer return 0 end\n');
    write('std-check/use_uv.titan', 'local u = import "uv"\nfunction f(): integer return 0 end\n');
    write('std-check/use_br.titan', 'local b = import "browser"\nfunction f(): integer return 0 end\n');
    for (const m of ['use_net', 'use_ssl', 'use_uv']) {
      runRaw(['--target-pack', resolve(browserPack), '-T', 'browser',
        '-t', `std-check;${resolve(stdlibRoot)}`, '--lint', m], 1, cleanEnv());
    }
    runRaw(['--target-pack', resolve(linuxPack),
      '-t', `std-check;${resolve(stdlibRoot)}`, '--lint', 'use_br'], 1, cleanEnv());

    // L4695: real C include diamond + dependency-first macro state compiled and executed live!
    const leafH = write('diam-inc/leaf.h', '#ifndef LEAF_H\n#define LEAF_H\n#define BUNDLE_SEED 17\n#endif\n');
    const mainH = write('diam-inc/main_check.h', [
      '#if BUNDLE_SEED != 17',
      '#error source environments must precede own headers',
      '#endif',
      '#define BUNDLE_SELECTED 31',
      'static inline int combined_result(void) { return BUNDLE_SEED + BUNDLE_SELECTED; }',
      '',
    ].join('\n'));
    write('diam-src/shared/leaf.titan', `foreign import "${leafH}"\nfunction leaf_ok(): integer return 1 end\n`);
    write('diam-src/branch/left.titan', 'local l = import "shared.leaf.titan"\nfunction ok(): integer return l.leaf_ok() end\n');
    write('diam-src/branch/right.titan', 'local l = import "shared.leaf.titan"\nfunction ok(): integer return l.leaf_ok() end\n');
    write('diam-src/app/main.titan', [
      'local left = import "branch.left.titan"',
      'local right = import "branch.right.titan"',
      `foreign import "${mainH}"`,
      'function main(_: {string}): integer return (ffi.combined_result() as integer) + left.ok() - right.ok() end',
      '',
    ].join('\n'));
    const diamExe = join(root, 'out-diam/diam');
    runRaw(['--target-pack', resolve(linuxPack), '-t', 'diam-src', '-o', 'out-diam', '--exe', diamExe, 'app.main'],
      0, cleanEnv());
    runExe(diamExe, 48);
  }],
]);

console.log('PASS: driver Batch 3A CLI regressions (#1976 target ordering, output folders/symlinks/ownership, TITAN_PATH_0_7 ;;/!/%, stdlib & C header diamonds)');
