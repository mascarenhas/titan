#!/usr/bin/env node
// Live native CLI incremental certification checks for --c-source PATH tool
// selection, execute-only identity, symlink traversal, slash-twin depfiles,
// and fail-closed depfile/preprocess errors.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync,
  rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { runCases } from './compiler_cases.mjs';

const args = process.argv.slice(2);
if (args.length !== 5) {
  console.error('usage: check_incremental_cli.mjs OUT DRIVER LINUX_PACK LLVM_WORKER QUERY_WORKER');
  process.exit(2);
}

const [outArg, driverArg, linuxPackArg, workerArg, queryArg] = args;
const outRoot = resolve(outArg);
const driver = resolve(driverArg);
const linuxPack = resolve(linuxPackArg);
const worker = resolve(workerArg);
const query = resolve(queryArg);
mkdirSync(outRoot, { recursive: true });

const llvmBin = execFileSync('llvm-config', ['--bindir'], { encoding: 'utf8' }).trim();
const realClang = join(llvmBin, 'clang');
const clangRes = execFileSync(realClang, ['-print-resource-dir'], { encoding: 'utf8' }).trim();
const titanRoot = process.env.TITAN_ROOT || dirname(dirname(driver));

function sha256File(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

function baseEnv(extra = {}) {
  const env = {
    ...process.env,
    TITAN_LLVM_WORKER: worker,
    TITAN_CLANG_WORKER: query,
    TITAN_CLANG_RESOURCES: clangRes,
    TITAN_SYSTEM_INCLUDES: '/usr/include',
    LUA_CPATH_5_5: join(titanRoot, 'lib/lua/5.5/?.so'),
    ...extra,
  };
  for (const [k, v] of Object.entries(extra)) {
    if (v === undefined) delete env[k];
  }
  return env;
}

function compileC(cwd, outDir, cSource, envExtra, expectedStatus = 0, extraFlags = []) {
  const res = spawnSync(driver, [
    '--target-pack', linuxPack,
    '--incremental', '-c',
    '-o', outDir,
    '--c-source', cSource,
    '--print-c-objects',
    ...extraFlags,
  ], {
    cwd,
    env: baseEnv(envExtra),
    encoding: 'utf8',
  });
  assert.equal(
    res.status, expectedStatus,
    `titanc exit ${res.status} != ${expectedStatus} for ${cSource}\nstdout: ${res.stdout}\nstderr: ${res.stderr}`,
  );
  return res;
}

function writeWrapper(file, body, mode = 0o755) {
  mkdirSync(dirname(file), { recursive: true });
  if (existsSync(file)) chmodSync(file, 0o644);
  writeFileSync(file, body, { mode });
  chmodSync(file, mode);
}

function nativeCerts(outDir) {
  const dir = join(outDir, '.native');
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((f) => f.endsWith('.cert'));
}

function nativeTemps(outDir) {
  const dirs = [outDir, join(outDir, '.native')];
  const found = [];
  for (const dir of dirs) {
    if (!existsSync(dir)) continue;
    for (const f of readdirSync(dir)) {
      if (f.startsWith('.titan-stage-')) found.push(join(dir, f));
    }
  }
  return found;
}

function nativePublished(outDir) {
  const dir = join(outDir, '.native');
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((f) => f.endsWith('.o') || f.endsWith('.cert') || f.endsWith('.d'));
}

function countLines(file) {
  if (!existsSync(file)) return 0;
  const text = readFileSync(file, 'utf8').trim();
  return text === '' ? 0 : text.split('\n').length;
}

const work = mkdtempSync(join(outRoot, 'inc-cli-'));
const logPath = join(outRoot, 'incremental-cli.log');

await runCases(logPath, [
  ['cli.incremental.test_optimizer_policy_separates_objects', () => {
    const cwd = mkdtempSync(join(outRoot, 'policy-'));
    writeFileSync(join(cwd, 'folded.titan'), 'function answer(): integer return 2 + 3 * 4 end\n');
    const profile = readFileSync(join(linuxPack, 'build-profile'), 'utf8').trim();
    const reuses = (...flags) => {
      const res = spawnSync(driver, ['--target-pack', linuxPack, '--incremental', '-c', '-v', '-o', 'out', '-t', '.', ...flags, 'folded'],
        { cwd, env: baseEnv(), encoding: 'utf8' });
      assert.equal(res.status, 0, res.stderr);
      return (res.stdout + res.stderr).includes('reused folded');
    };
    assert.equal(reuses('--no-opt'), false);
    assert.equal(reuses('--no-opt'), true);
    assert.equal(reuses('--opt'), false, 'an unoptimized object satisfied --opt');
    assert.equal(reuses('--opt'), true);
    assert.equal(reuses('--no-opt', '--opt'), true, 'the last flag must win');
    // Only a production build optimizes by default.
    assert.equal(reuses(), profile === 'production');
  }],
  ['cli.incremental.test_c_source_ineligible_shadows_and_errors', () => {
    const dir = join(work, 'shadows');
    const shadow = join(dir, 'shadow');
    const dirShadow = join(dir, 'dirshadow');
    const chosen = join(dir, 'chosen');
    const locked = join(dir, 'locked');
    mkdirSync(shadow, { recursive: true });
    mkdirSync(join(dirShadow, 'myclang'), { recursive: true });
    mkdirSync(chosen, { recursive: true });
    mkdirSync(locked, { recursive: true });
    const src = join(dir, 'probe.c');
    writeFileSync(src, 'int f(void) { return 5; }\n');

    // Mode 0644, 0401 (other +x only, 33025), 0654 (group +x only, 33196), plus directory shadow.
    const chosenCC = join(chosen, 'myclang');
    const shadowCC = join(shadow, 'myclang');
    const countFile = join(dir, 'chosen.count');
    const countingWrapper = (extraFlag = '') => `#!/bin/sh
for a in "$@"; do
  if [ "$a" = "-c" ]; then echo c >> "${countFile}"; break; fi
done
exec "${realClang}" ${extraFlag} "$@"
`;

    for (const mode of [0o644, 0o401, 0o654]) {
      const outDir = join(dir, `out-${mode.toString(8)}`);
      const cleanDir = join(dir, `clean-${mode.toString(8)}`);
      writeWrapper(shadowCC, '#!/bin/sh\necho "shadow must not run" >&2\nexit 99\n', mode);
      const env = { TITAN_CLANG: 'myclang', PATH: `${dirShadow}:${shadow}:${chosen}:${process.env.PATH}` };

      writeWrapper(chosenCC, countingWrapper(), 0o755);
      const beforeCold = countLines(countFile);
      const cold = compileC(dir, outDir, src, env);
      assert.equal(countLines(countFile), beforeCold + 1, `mode ${mode.toString(8)}: cold must invoke -c once`);
      const coldObj = cold.stdout.trim();
      const coldHash = sha256File(coldObj);
      assert.equal(nativeCerts(outDir).length, 1, 'certified build must emit .cert');

      // Editing ineligible shadow leaves warm cache intact AND skips -c completely.
      writeWrapper(shadowCC, '#!/bin/sh\n# edited while still ineligible\nexit 98\n', mode);
      const beforeWarm = countLines(countFile);
      const warmSame = compileC(dir, outDir, src, env);
      assert.equal(countLines(countFile), beforeWarm, `mode ${mode.toString(8)}: warm hit must skip -c`);
      assert.equal(sha256File(warmSame.stdout.trim()), coldHash);

      // Replacing actual executable with -fno-ident MUST invalidate cached object and invoke -c.
      writeWrapper(chosenCC, countingWrapper('-fno-ident'), 0o755);
      const beforeReplace = countLines(countFile);
      const warmReplaced = compileC(dir, outDir, src, env);
      assert.equal(countLines(countFile), beforeReplace + 1, `mode ${mode.toString(8)}: replaced tool must invoke -c`);
      const cleanReplaced = compileC(dir, cleanDir, src, env);
      const warmHash = sha256File(warmReplaced.stdout.trim());
      const cleanHash = sha256File(cleanReplaced.stdout.trim());
      assert.equal(warmHash, cleanHash, `mode ${mode.toString(8)}: warm must match clean after tool edit`);
      assert.notEqual(warmHash, coldHash, `mode ${mode.toString(8)}: -fno-ident must change object bytes`);
    }

    // Promoting an earlier ineligible shadow to executable invalidates and switches tool.
    const promOut = join(dir, 'out-promote');
    writeWrapper(shadowCC, '#!/bin/sh\nexit 97\n', 0o644);
    writeWrapper(chosenCC, `#!/bin/sh\nexec "${realClang}" "$@"\n`, 0o755);
    const promEnv = { TITAN_CLANG: 'myclang', PATH: `${shadow}:${chosen}:${process.env.PATH}` };
    const beforeProm = sha256File(compileC(dir, promOut, src, promEnv).stdout.trim());
    writeWrapper(shadowCC, `#!/bin/sh\nexec "${realClang}" -fno-ident "$@"\n`, 0o755);
    const afterProm = sha256File(compileC(dir, promOut, src, promEnv).stdout.trim());
    assert.notEqual(afterProm, beforeProm, 'making earlier shadow executable must invalidate cache');

    // Unreadable PATH directory ahead of chosen (EACCES): fails closed to uncertified
    // (zero .cert written, never caches stale object when chosen changes).
    const eaccesOut = join(dir, 'out-eacces');
    const eaccesClean = join(dir, 'clean-eacces');
    chmodSync(locked, 0o000);
    try {
      const eaccesEnv = { TITAN_CLANG: 'myclang', PATH: `${locked}:${chosen}:${process.env.PATH}` };
      writeWrapper(chosenCC, `#!/bin/sh\nexec "${realClang}" "$@"\n`, 0o755);
      const r1 = compileC(dir, eaccesOut, src, eaccesEnv);
      const h1 = sha256File(r1.stdout.trim());
      assert.equal(nativeCerts(eaccesOut).length, 0, 'uncertain PATH EACCES must compile uncertified');

      writeWrapper(chosenCC, `#!/bin/sh\nexec "${realClang}" -fno-ident "$@"\n`, 0o755);
      const r2 = compileC(dir, eaccesOut, src, eaccesEnv);
      const rc = compileC(dir, eaccesClean, src, eaccesEnv);
      assert.equal(sha256File(r2.stdout.trim()), sha256File(rc.stdout.trim()));
      assert.notEqual(sha256File(r2.stdout.trim()), h1);
    } finally {
      chmodSync(locked, 0o755);
    }

    // No executable entry on PATH: fails closed and publishes nothing.
    const noExecOut = join(dir, 'out-noexec');
    writeWrapper(shadowCC, '#!/bin/sh\nexit 99\n', 0o644);
    compileC(dir, noExecOut, src, { TITAN_CLANG: 'myclang', PATH: shadow }, 1);
    assert.equal(nativePublished(noExecOut).length, 0);
    assert.equal(nativeTemps(noExecOut).length, 0);

    // Mid-build selected tool symlink retarget (during -E) must abort with ChangedInput
    // on BOTH cold misses (publishing nothing) and warm hits (preserving prior valid object).
    const rtDir = join(dir, 'retarget');
    mkdirSync(rtDir, { recursive: true });
    const rtSrc = join(rtDir, 'tool.c');
    writeFileSync(rtSrc, 'int rt(void) { return 7; }\n');
    const flip = join(rtDir, 'flip');
    const rtCount = join(rtDir, 'rt.count');
    const rtLink = join(rtDir, 'compiler');
    const rtFirst = join(rtDir, 'first');
    const rtSecond = join(rtDir, 'second');
    writeWrapper(rtFirst, `#!/bin/sh
for opt in "$@"; do
  if [ "$opt" = "-E" ] && [ -f "${flip}" ]; then
    ln -sfn "${rtSecond}" "${rtLink}"
  elif [ "$opt" = "-c" ]; then
    echo c >> "${rtCount}"
  fi
done
exec "${realClang}" "$@"
`, 0o755);
    writeWrapper(rtSecond, `#!/bin/sh\nexec "${realClang}" -fno-ident "$@"\n`, 0o755);
    symlinkSync(rtFirst, rtLink);
    writeFileSync(flip, '1');

    // (a) Cold miss retarget: fails ChangedInput, cleans up .titan-stage-*, publishes zero .o/.cert/.d.
    const rtColdOut = join(rtDir, 'out-cold');
    const rtColdRes = compileC(rtDir, rtColdOut, rtSrc, { TITAN_CLANG: rtLink }, 1);
    assert.match(rtColdRes.stderr, /C compiler tool changed during build/);
    assert.equal(nativePublished(rtColdOut).length, 0, 'aborted retarget must publish no .o/.cert/.d');
    assert.equal(nativeTemps(rtColdOut).length, 0, 'aborted retarget must remove .titan-stage-*');

    // (b) Clean certified build with symlink pointing to first, then retarget during warm hit:
    // warm hit must abort with ChangedInput and keep original valid object intact.
    rmSync(flip);
    rmSync(rtLink);
    symlinkSync(rtFirst, rtLink);
    const rtWarmOut = join(rtDir, 'out-warm');
    const rtGoodObj = compileC(rtDir, rtWarmOut, rtSrc, { TITAN_CLANG: rtLink }, 0).stdout.trim();
    const rtGoodHash = sha256File(rtGoodObj);
    const rtCountAfterCold = countLines(rtCount);

    writeFileSync(flip, '1');
    const rtWarmDrift = compileC(rtDir, rtWarmOut, rtSrc, { TITAN_CLANG: rtLink }, 1);
    assert.match(rtWarmDrift.stderr, /C compiler tool changed during build/);
    assert.equal(nativeTemps(rtWarmOut).length, 0, 'aborted warm retarget must remove .titan-stage-*');
    assert.equal(sha256File(rtGoodObj), rtGoodHash, 'aborted warm retarget must keep prior object');

    // Restoring symlink to first without flip reuses cleanly with ZERO -c invocations.
    rmSync(flip);
    rmSync(rtLink);
    symlinkSync(rtFirst, rtLink);
    const rtReuse = compileC(rtDir, rtWarmOut, rtSrc, { TITAN_CLANG: rtLink }, 0);
    assert.equal(sha256File(rtReuse.stdout.trim()), rtGoodHash);
    assert.equal(countLines(rtCount), rtCountAfterCold, 'restored warm hit must skip -c');
  }],

  ['cli.incremental.test_c_source_path_special_names_and_empty_entries', () => {
    const dir = join(work, 'special');
    const bin = join(dir, 'bin');
    const later = join(dir, 'later');
    mkdirSync(bin, { recursive: true });
    mkdirSync(later, { recursive: true });
    const src = join(dir, 'probe.c');
    writeFileSync(src, 'int g(void) { return 7; }\n');

    // POSIX slash-free names with literal backslash and literal colon MUST search PATH.
    for (const toolName of ['cc\\name', 'cc:name']) {
      const safe = toolName.replace(/[^a-z]/g, '_');
      const outDir = join(dir, `out-${safe}`);
      const cleanDir = join(dir, `clean-${safe}`);
      const toolPath = join(bin, toolName);
      writeWrapper(toolPath, `#!/bin/sh\nexec "${realClang}" "$@"\n`, 0o755);
      const env = { TITAN_CLANG: toolName, PATH: `${bin}:${process.env.PATH}` };

      const h1 = sha256File(compileC(dir, outDir, src, env).stdout.trim());
      assert.equal(nativeCerts(outDir).length, 1);
      assert.equal(sha256File(compileC(dir, outDir, src, env).stdout.trim()), h1);

      writeWrapper(toolPath, `#!/bin/sh\nexec "${realClang}" -fno-ident "$@"\n`, 0o755);
      const h2 = sha256File(compileC(dir, outDir, src, env).stdout.trim());
      const hc = sha256File(compileC(dir, cleanDir, src, env).stdout.trim());
      assert.equal(h2, hc);
      assert.notEqual(h2, h1);
    }

    // Ambient empty PATH="" and explicit empty PATH component ":/later" search CWD.
    const cwdTool = join(dir, 'cwdcc');
    const laterTool = join(later, 'cwdcc');
    writeWrapper(laterTool, '#!/bin/sh\necho "later must not win" >&2\nexit 95\n', 0o755);

    for (const [label, pathVal] of [['ambient-empty', ''], ['explicit-leading', `:${later}`]]) {
      const outDir = join(dir, `out-${label}`);
      const cleanDir = join(dir, `clean-${label}`);
      writeWrapper(cwdTool, `#!/bin/sh\nexec "${realClang}" "$@"\n`, 0o755);
      const env = { TITAN_CLANG: 'cwdcc', PATH: pathVal };
      const h1 = sha256File(compileC(dir, outDir, src, env).stdout.trim());
      assert.equal(nativeCerts(outDir).length, 1);
      // Editing later tool does NOT invalidate CWD winner.
      writeWrapper(laterTool, '#!/bin/sh\n# still shadowed by CWD\nexit 94\n', 0o755);
      assert.equal(sha256File(compileC(dir, outDir, src, env).stdout.trim()), h1);

      // Replacing CWD tool invalidates cleanly.
      writeWrapper(cwdTool, `#!/bin/sh\nexec "${realClang}" -fno-ident "$@"\n`, 0o755);
      const h2 = sha256File(compileC(dir, outDir, src, env).stdout.trim());
      const hc = sha256File(compileC(dir, cleanDir, src, env).stdout.trim());
      assert.equal(h2, hc);
      assert.notEqual(h2, h1);
    }
  }],

  ['cli.incremental.test_c_source_unset_path_and_explicit_paths', () => {
    const dir = join(work, 'unset');
    mkdirSync(dir, { recursive: true });
    const src = join(dir, 'probe.c');
    writeFileSync(src, 'int h(void) { return 9; }\n');

    // Bare name with unset PATH must NEVER guess CWD ./myclang.
    const cwdTrap = join(dir, 'only_in_cwd_cc');
    writeWrapper(cwdTrap, `#!/bin/sh\nexec "${realClang}" "$@"\n`, 0o755);
    const failOut = join(dir, 'out-unset-bare');
    compileC(dir, failOut, src, { TITAN_CLANG: 'only_in_cwd_cc', PATH: undefined }, 1);
    assert.equal(nativeCerts(failOut).length, 0);

    // If /usr/bin/clang exists, unset PATH compiles uncertified via OS default path
    // (writes zero .cert and never runs CWD trap). If only /usr/bin/cc (GCC) exists,
    // verify OS default /usr/bin/cc runs (NOT CWD trap) and writes zero .cert.
    if (existsSync('/usr/bin/clang')) {
      const sysTrap = join(dir, 'clang');
      writeWrapper(sysTrap, '#!/bin/sh\necho "CWD trap must not run when PATH unset" >&2\nexit 93\n', 0o755);
      const uncertOut = join(dir, 'out-unset-sys');
      const r = compileC(dir, uncertOut, src, { TITAN_CLANG: 'clang', PATH: undefined }, 0);
      assert.ok(existsSync(r.stdout.trim()));
      assert.doesNotMatch(r.stderr, /CWD trap must not run/);
      assert.equal(nativeCerts(uncertOut).length, 0, 'unset PATH bare tool must stay uncertified');
    } else if (existsSync('/usr/bin/cc')) {
      const sysTrap = join(dir, 'cc');
      writeWrapper(sysTrap, '#!/bin/sh\necho "CWD trap must not run when PATH unset" >&2\nexit 93\n', 0o755);
      const uncertOut = join(dir, 'out-unset-sys');
      const r = compileC(dir, uncertOut, src, { TITAN_CLANG: 'cc', PATH: undefined }, 1);
      assert.doesNotMatch(r.stderr, /CWD trap must not run/);
      assert.equal(nativeCerts(uncertOut).length, 0, 'unset PATH bare tool must stay uncertified');
    }

    // Explicit POSIX paths (both absolute and relative ./tool) certify cleanly with PATH unset.
    const relTool = join(dir, 'explicit_cc');
    for (const [label, spec] of [['abs', relTool], ['rel', './explicit_cc']]) {
      const outDir = join(dir, `out-${label}`);
      const cleanDir = join(dir, `clean-${label}`);
      writeWrapper(relTool, `#!/bin/sh\nexec "${realClang}" "$@"\n`, 0o755);
      const env = { TITAN_CLANG: spec, PATH: undefined };
      const h1 = sha256File(compileC(dir, outDir, src, env).stdout.trim());
      assert.equal(nativeCerts(outDir).length, 1);
      assert.equal(sha256File(compileC(dir, outDir, src, env).stdout.trim()), h1);

      writeWrapper(relTool, `#!/bin/sh\nexec "${realClang}" -fno-ident "$@"\n`, 0o755);
      const h2 = sha256File(compileC(dir, outDir, src, env).stdout.trim());
      const hc = sha256File(compileC(dir, cleanDir, src, env).stdout.trim());
      assert.equal(h2, hc);
      assert.notEqual(h2, h1);
    }
  }],

  ['cli.incremental.test_c_source_symlink_spelling_and_traversal', () => {
    const dir = join(work, 'symlinks');
    const realDir = join(dir, 'real');
    const binDir = join(dir, 'bin');
    mkdirSync(realDir, { recursive: true });
    mkdirSync(binDir, { recursive: true });
    const src = join(dir, 'probe.c');
    writeFileSync(src, 'int s(void) { return 11; }\n');

    // (1) Selected symlink spelling preserved as argv[0] separately from canonical identity.
    const argvLog = join(dir, 'argv0.log');
    const realTool = join(realDir, 'multicall.sh');
    const symTool = join(binDir, 'alias_cc');
    writeWrapper(realTool, `#!/bin/sh\nprintf '%s\\n' "$0" >> "${argvLog}"\nexec "${realClang}" "$@"\n`, 0o755);
    symlinkSync(realTool, symTool);

    const symOut = join(dir, 'out-sym');
    const symClean = join(dir, 'clean-sym');
    const symEnv = { TITAN_CLANG: 'alias_cc', PATH: `${binDir}:${process.env.PATH}` };
    const h1 = sha256File(compileC(dir, symOut, src, symEnv).stdout.trim());
    const logged = readFileSync(argvLog, 'utf8').trim().split('\n');
    assert.ok(logged.length >= 2, 'expected version/preprocess/compile calls');
    for (const entry of logged) {
      assert.ok(entry.endsWith('/alias_cc'), `selected spelling lost: ${entry}`);
    }

    // Editing canonical target invalidates cache cleanly.
    writeWrapper(realTool, `#!/bin/sh\nexec "${realClang}" -fno-ident "$@"\n`, 0o755);
    const h2 = sha256File(compileC(dir, symOut, src, symEnv).stdout.trim());
    const hc = sha256File(compileC(dir, symClean, src, symEnv).stdout.trim());
    assert.equal(h2, hc);
    assert.notEqual(h2, h1);

    // (2) Symlink-directory traversal in POSIX PATH preserves physical link/.. resolution.
    const route = join(dir, 'route');
    const physical = join(dir, 'physical');
    mkdirSync(join(route, 'bin'), { recursive: true });
    mkdirSync(join(physical, 'inner'), { recursive: true });
    mkdirSync(join(physical, 'bin'), { recursive: true });
    symlinkSync(join(physical, 'inner'), join(route, 'link'));

    const physCC = join(physical, 'bin', 'travcc');
    const routeCC = join(route, 'bin', 'travcc');
    writeWrapper(physCC, `#!/bin/sh\nexec "${realClang}" "$@"\n`, 0o755);
    writeWrapper(routeCC, '#!/bin/sh\necho "lexically collapsed route/bin must not win" >&2\nexit 92\n', 0o755);

    const travOut = join(dir, 'out-trav');
    const travClean = join(dir, 'clean-trav');
    const travEnv = { TITAN_CLANG: 'travcc', PATH: `${route}/link/../bin:${route}/bin:${process.env.PATH}` };
    const th1 = sha256File(compileC(dir, travOut, src, travEnv).stdout.trim());
    assert.equal(nativeCerts(travOut).length, 1);

    // Editing route/bin/travcc (not selected) keeps warm hit.
    writeWrapper(routeCC, '#!/bin/sh\n# edited non-winning entry\nexit 91\n', 0o755);
    assert.equal(sha256File(compileC(dir, travOut, src, travEnv).stdout.trim()), th1);

    // Editing physical/bin/travcc invalidates cleanly.
    writeWrapper(physCC, `#!/bin/sh\nexec "${realClang}" -fno-ident "$@"\n`, 0o755);
    const th2 = sha256File(compileC(dir, travOut, src, travEnv).stdout.trim());
    const thc = sha256File(compileC(dir, travClean, src, travEnv).stdout.trim());
    assert.equal(th2, thc);
    assert.notEqual(th2, th1);
  }],

  ['cli.incremental.test_c_source_execute_only_and_tool_replacement', () => {
    const dir = join(work, 'xonly');
    const shadow = join(dir, 'shadow');
    const first = join(dir, 'first');
    const later = join(dir, 'later');
    mkdirSync(shadow, { recursive: true });
    mkdirSync(first, { recursive: true });
    mkdirSync(later, { recursive: true });
    const src = join(dir, 'probe.c');
    writeFileSync(src, 'int x(void) { return 13; }\n');

    // Build two real ELF wrappers so chmod 0111 (execute-only, zero read bits) runs natively.
    const makeElfWrapper = (dest, extraFlag) => {
      const cFile = `${dest}.c`;
      const extraInit = extraFlag
        ? `out[n++] = "${extraFlag}";\n`
        : '';
      writeFileSync(cFile, `#include <stdlib.h>
#include <unistd.h>
int main(int argc, char **argv) {
  char **out = malloc((size_t)(argc + 3) * sizeof(char *));
  if (!out) return 2;
  int n = 0;
  out[n++] = "${realClang}";
  ${extraInit}
  for (int i = 1; i < argc; i++) out[n++] = argv[i];
  out[n] = NULL;
  execv("${realClang}", out);
  return 127;
}
`);
      if (existsSync(dest)) chmodSync(dest, 0o755);
      execFileSync(realClang, ['-O2', cFile, '-o', dest]);
      chmodSync(dest, 0o111);
    };

    const shadowTool = join(shadow, 'xtool');
    const xonlyTool = join(first, 'xtool');
    const laterTool = join(later, 'xtool');
    writeWrapper(shadowTool, '#!/bin/sh\nexit 99\n', 0o644);
    writeWrapper(laterTool, '#!/bin/sh\necho "later must not win over execute-only" >&2\nexit 90\n', 0o755);
    makeElfWrapper(xonlyTool, null);

    try {
      const outDir = join(dir, 'out');
      const cleanDir = join(dir, 'clean');
      const env = { TITAN_CLANG: 'xtool', PATH: `${shadow}:${first}:${later}:${process.env.PATH}` };

      const h1 = sha256File(compileC(dir, outDir, src, env).stdout.trim());
      assert.equal(nativeCerts(outDir).length, 1, 'execute-only ELF tool must certify via physical stat');
      assert.equal(sha256File(compileC(dir, outDir, src, env).stdout.trim()), h1);

      // Replace the execute-only binary (different inode/mtime/size, still 0111) with -fno-ident.
      rmSync(xonlyTool);
      makeElfWrapper(xonlyTool, '-fno-ident');
      const h2 = sha256File(compileC(dir, outDir, src, env).stdout.trim());
      const hc = sha256File(compileC(dir, cleanDir, src, env).stdout.trim());
      assert.equal(h2, hc, 'replaced execute-only tool must invalidate and match clean');
      assert.notEqual(h2, h1);
    } finally {
      if (existsSync(xonlyTool)) chmodSync(xonlyTool, 0o755);
    }
  }],

  ['cli.incremental.test_c_source_slash_twin_and_depfile_errors', () => {
    const dir = join(work, 'depfiles');
    const slashTwinDir = join(dir, 'twin\\dir');
    const regularTwinDir = join(dir, 'twin/dir');
    mkdirSync(slashTwinDir, { recursive: true });
    mkdirSync(regularTwinDir, { recursive: true });

    const twinHeader = join(regularTwinDir, 't.c');
    const mainSource = join(slashTwinDir, 't.c');
    writeFileSync(twinHeader, 'int twin_val(void) { return 21; }\n');
    writeFileSync(mainSource, `#include "${twinHeader}"\nint main_val(void) { return twin_val() + 1; }\n`);

    // (1) Genuine slash twin: certifies both twin\dir/t.c and twin/dir/t.c, reuses warm,
    // and invalidates when ONLY the included slash twin changes.
    const twinOut = join(dir, 'out-twin');
    const twinEnv = { TITAN_CLANG: realClang };
    const r1 = compileC(dir, twinOut, mainSource, twinEnv);
    const objPath = r1.stdout.trim();
    const h1 = sha256File(objPath);
    const depFile = objPath.replace(/\.o$/, '.d');
    const depText = readFileSync(depFile, 'utf8');
    assert.ok(depText.includes('twin\\\\dir/t.c'), `expected backslash main in .d: ${depText}`);
    assert.ok(depText.includes('twin/dir/t.c'), `expected slash twin in .d: ${depText}`);

    // Warm reuse.
    assert.equal(sha256File(compileC(dir, twinOut, mainSource, twinEnv).stdout.trim()), h1);

    // Edit ONLY the included slash twin: object MUST recompile and change bytes.
    writeFileSync(twinHeader, 'int twin_val(void) { return 42; }\n');
    const h2 = sha256File(compileC(dir, twinOut, mainSource, twinEnv).stdout.trim());
    assert.notEqual(h2, h1, 'editing included slash twin must invalidate cached object');

    // (2) Wrapper injecting missing, unreadable, incomplete, ambiguous, and missing-dep reports.
    const depBin = join(dir, 'depbin');
    mkdirSync(depBin, { recursive: true });
    const badCC = join(depBin, 'baddepcc');
    writeWrapper(badCC, `#!/bin/sh
mode="$TITAN_DEP_MODE"
mf=""
out=""
prev=""
for a in "$@"; do
  if [ "$prev" = "-MF" ]; then mf="$a"; prev=""
  elif [ "$prev" = "-o" ]; then out="$a"; prev=""
  elif [ "$a" = "-MF" ] || [ "$a" = "-o" ]; then prev="$a"
  fi
done
if [ -n "$mf" ]; then
  printf 'int ok(void) { return 1; }\\n' > "$out"
  case "$mode" in
    missing-d) exit 0 ;;
    unreadable-d) printf 'titan-native: %s\\n' "${twinHeader}" > "$mf"; chmod 000 "$mf"; exit 0 ;;
    incomplete) printf 'titan-native: %s %s\\n' "${twinHeader}" "${dir}/extra.h" > "$mf"; exit 0 ;;
    ambiguous) printf 'titan-native: %s twin.h twin.h\\ntwin.h:\\ntwin.h:\\n' "${twinHeader}" > "$mf"; exit 0 ;;
    missing-dep) printf 'titan-native: %s %s\\n%s:\\n' "${twinHeader}" "${dir}/absent.h" "${dir}/absent.h" > "$mf"; exit 0 ;;
  esac
fi
exec "${realClang}" "$@"
`, 0o755);

    const cases = [
      ['missing-d', /FileAccess|cannot|regular file|missing/i],
      ['unreadable-d', /FileAccess|permission|EACCES/i],
      ['incomplete', /incomplete phony dependency inventory/],
      ['ambiguous', /ambiguous dependency spelling: twin\.h/],
      ['missing-dep', /missing C dependency: .*absent\.h/],
    ];
    for (const [mode, pattern] of cases) {
      const badOut = join(dir, `out-${mode}`);
      const res = compileC(dir, badOut, mainSource, {
        TITAN_CLANG: badCC,
        TITAN_DEP_MODE: mode,
      }, 1);
      assert.match(res.stderr, pattern, `mode ${mode}: unexpected stderr: ${res.stderr}`);
      assert.equal(nativePublished(badOut).length, 0, `mode ${mode} must not publish .o/.cert/.d`);
      assert.equal(nativeTemps(badOut).length, 0, `mode ${mode} must clean up .titan-stage-*`);
    }

    // (3) Failing preprocess probe cleans up scratch files and publishes no .o/.cert/.d.
    const brokenSrc = join(dir, 'broken.c');
    writeFileSync(brokenSrc, '#error intentional preprocess failure\n');
    const brokenOut = join(dir, 'out-broken');
    const brokenRes = compileC(dir, brokenOut, brokenSrc, twinEnv, 1);
    assert.match(brokenRes.stderr, /intentional preprocess failure/);
    assert.equal(nativePublished(brokenOut).length, 0);
    assert.equal(nativeTemps(brokenOut).length, 0);
  }],
]);

console.log('PASS: --c-source PATH tool selection, execute-only identity, symlink traversal, slash-twin & depfile controls');
