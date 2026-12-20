// Live native CLI migration regressions for spec/browser_isolation_spec.lua (Batch 4A):
//   - L1049, L1063, L1072, L1083, L1104: .titan-target browser output-root ownership
//   - L388, L422, L355: ambient flag immunity, lazy header-only browser FFI check, missing pack header
//   - L1150, L1196: browser archive tools-only policy, cross-profile link cert refusal,
//                   and fixed-path preserved-mtime physical tool identity for wasm-ld & wasm-opt
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync, copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync,
  readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { runCases } from './compiler_cases.mjs';

const [
  outRoot, cli, linuxPack, browserValPack, browserProdPack, llvmWorker, queryWorker, browserSdk,
] = process.argv.slice(2);
assert(browserSdk,
  'usage: check_browser_isolation.mjs OUT DRIVER LINUX_PACK BROWSER_VAL_PACK BROWSER_PROD_PACK LLVM_WORKER QUERY_WORKER BROWSER_SDK');

mkdirSync(resolve(outRoot), { recursive: true });
const root = mkdtempSync(join(resolve(outRoot), 'browser-iso-'));
const tool = resolve(cli);
const bindir = execFileSync('llvm-config', ['--bindir'], { encoding: 'utf8' }).trim();
const clang = join(bindir, 'clang');
const ar = join(bindir, 'llvm-ar');
const resources = execFileSync(clang, ['-print-resource-dir'], { encoding: 'utf8' }).trim();
const wasiSdk = process.env.WASI_SDK_PATH;
assert(wasiSdk, 'WASI_SDK_PATH must be set');
const wasiClang = join(wasiSdk, 'bin/clang');
const wasiLd = join(wasiSdk, 'bin/wasm-ld');
const wasiResources = execFileSync(wasiClang, ['-print-resource-dir'], { encoding: 'utf8' }).trim();
const wasmOpt = process.env.WASM_OPT || 'wasm-opt';

function cleanEnv(extra = {}) {
  const env = {
    ...process.env,
    TITAN_CLANG: clang,
    TITAN_CLANG_RESOURCES: resources,
    TITAN_AR: ar,
    TITAN_LLVM_WORKER: resolve(llvmWorker),
    TITAN_CLANG_WORKER: resolve(queryWorker),
    TITAN_BROWSER_SDK: resolve(browserSdk),
    WASM_OPT: wasmOpt,
    ...extra,
  };
  for (const k of ['TITAN_TARGET', 'TITAN_TARGET_PACK', 'TITAN_PATH_0_7', 'TITAN_PATH',
    'TITAN_PATH_0_6', 'TITAN_EXTRA_CPPFLAGS', 'TITAN_EXTRA_CFLAGS', 'TITAN_EXTRA_LDFLAGS',
    'TITAN_JOBS', 'LIBRARY_PATH', 'COMPILER_PATH', 'LD_RUN_PATH', 'GCC_EXEC_PREFIX',
    'CPATH', 'C_INCLUDE_PATH']) {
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

const logFile = join(resolve(outRoot), 'browser-isolation-cli.log');

await runCases(logFile, [
  ['cli.browser_iso.test_output_root_target_marker_ownership', () => {
    write('src/mod.titan', 'function main(_: {string}): integer return 11 end\n');

    // L1049: fresh browser root writes .titan-target ("browser\n"), warm root preserves mtime,
    // and Linux builds reject browser-marked roots both as -o and as --exe parent!
    const brOut = join(root, 'br-out');
    runRaw(['--target-pack', resolve(browserValPack), '-T', 'browser', '-t', 'src', '-c', '-o', brOut, 'mod'],
      0, webEnv());
    const marker = join(brOut, '.titan-target');
    assert.equal(readFileSync(marker, 'utf8'), 'browser\n');
    const past = new Date(Date.now() - 120_000);
    utimesSync(marker, past, past);
    const savedMtime = statSync(marker).mtimeMs;
    runRaw(['--target-pack', resolve(browserValPack), '-T', 'browser', '-t', 'src', '-c', '-o', brOut, 'mod'],
      0, webEnv());
    assert.equal(statSync(marker).mtimeMs, savedMtime, 'warm browser root must not rewrite .titan-target');
    const linIntoBr = runRaw(['--target-pack', resolve(linuxPack), '-t', 'src', '-c', '-o', brOut, 'mod'],
      1, cleanEnv());
    assert.match(linIntoBr.stderr, /output root '.*br-out' belongs to target 'browser', not 'linux'; use a separate --output directory/);
    const linExeIntoBr = runRaw(['--target-pack', resolve(linuxPack), '-t', 'src', '-o', join(root, 'lin-sep'),
      '--exe', join(brOut, 'prog'), 'mod'], 1, cleanEnv());
    assert.match(linExeIntoBr.stderr, /output root '.*br-out' belongs to target 'browser', not 'linux'; use a separate --output directory/);

    // L1063: unmarked nonempty root allowed for Linux (creates no marker), refused for browser without touching files!
    const nonEmpty = join(root, 'nonempty');
    mkdirSync(nonEmpty, { recursive: true });
    writeFileSync(join(nonEmpty, 'keep.o'), 'native object');
    runRaw(['--target-pack', resolve(linuxPack), '-t', 'src', '-c', '-o', nonEmpty, 'mod'], 0, cleanEnv());
    assert(!existsSync(join(nonEmpty, '.titan-target')), 'host build must not create .titan-target');
    const brIntoNonEmpty = runRaw(['--target-pack', resolve(browserValPack), '-T', 'browser', '-t', 'src', '-c',
      '-o', nonEmpty, 'mod'], 1, webEnv());
    assert.match(brIntoNonEmpty.stderr, /nonempty browser output directory has no target marker/);
    assert.equal(readFileSync(join(nonEmpty, 'keep.o'), 'utf8'), 'native object');

    // L1072: explicit "linux\n" host marker accepted by Linux, rejected by browser, separate root works alongside!
    const linMarked = join(root, 'lin-marked');
    mkdirSync(linMarked, { recursive: true });
    writeFileSync(join(linMarked, '.titan-target'), 'linux\n');
    runRaw(['--target-pack', resolve(linuxPack), '-t', 'src', '-c', '-o', linMarked, 'mod'], 0, cleanEnv());
    const brIntoLin = runRaw(['--target-pack', resolve(browserValPack), '-T', 'browser', '-t', 'src', '-c',
      '-o', linMarked, 'mod'], 1, webEnv());
    assert.match(brIntoLin.stderr, /output root '.*lin-marked' belongs to target 'linux', not 'browser'; use a separate --output directory/);
    const sepBr = join(root, 'sep-browser');
    runRaw(['--target-pack', resolve(browserValPack), '-T', 'browser', '-t', 'src', '-c', '-o', sepBr, 'mod'],
      0, webEnv());
    assert.equal(readFileSync(join(linMarked, '.titan-target'), 'utf8'), 'linux\n');
    assert.equal(readFileSync(join(sepBr, '.titan-target'), 'utf8'), 'browser\n');

    // L1083: malformed, directory, symlink, and unreadable markers rejected without relabeling!
    const badDir = join(root, 'bad-markers');
    mkdirSync(badDir, { recursive: true });
    const badMark = join(badDir, '.titan-target');
    for (const content of ['', 'browser', 'Browser\n', 'browser\nlinux\n', 'unknown\n', 'browser\r\n', 'x'.repeat(17)]) {
      writeFileSync(badMark, content);
      const r = runRaw(['--target-pack', resolve(browserValPack), '-T', 'browser', '-t', 'src', '-c',
        '-o', badDir, 'mod'], 1, webEnv());
      assert.match(r.stderr, /cannot read target marker '.*\.titan-target': invalid target marker/);
      assert.equal(readFileSync(badMark, 'utf8'), content, 'malformed marker must not be relabeled');
    }
    rmSync(badMark);
    mkdirSync(badMark);
    assert.match(runRaw(['--target-pack', resolve(browserValPack), '-T', 'browser', '-t', 'src', '-c',
      '-o', badDir, 'mod'], 1, webEnv()).stderr, /cannot read target marker '.*\.titan-target': invalid target marker/);
    assert(lstatSync(badMark).isDirectory());
    rmSync(badMark, { recursive: true });
    const symTarget = join(root, 'real-marker.txt');
    writeFileSync(symTarget, 'browser\n');
    symlinkSync(symTarget, badMark);
    assert.match(runRaw(['--target-pack', resolve(browserValPack), '-T', 'browser', '-t', 'src', '-c',
      '-o', badDir, 'mod'], 1, webEnv()).stderr, /cannot read target marker '.*\.titan-target': invalid target marker/);
    assert(lstatSync(badMark).isSymbolicLink());
    rmSync(badMark);

    // Unreadable valid-length marker (chmod 0000) + unwritable directory with pre-existing writable
    // .titan-build.lock so locking succeeds and target_marker genuinely fails writing .titan-target (L1083 + L1104)!
    if (process.getuid && process.getuid() !== 0) {
      writeFileSync(badMark, 'browser\n');
      chmodSync(badMark, 0o000);
      try {
        const unread = runRaw(['--target-pack', resolve(browserValPack), '-T', 'browser', '-t', 'src', '-c',
          '-o', badDir, 'mod'], 1, webEnv());
        assert.match(unread.stderr, /cannot read target marker '.*\.titan-target': EACCES/);
      } finally {
        chmodSync(badMark, 0o644);
      }
      const roDir = join(root, 'ro-out');
      mkdirSync(roDir, { recursive: true });
      writeFileSync(join(roDir, '.titan-build.lock'), '');
      chmodSync(join(roDir, '.titan-build.lock'), 0o644);
      chmodSync(roDir, 0o555);
      try {
        const unwrit = runRaw(['--target-pack', resolve(browserValPack), '-T', 'browser', '-t', 'src', '-c',
          '-o', roDir, 'mod'], 1, webEnv());
        assert.match(unwrit.stderr, /cannot write target marker '.*ro-out\/\.titan-target': EACCES/);
      } finally {
        chmodSync(roDir, 0o755);
      }
    }
  }],

  ['cli.browser_iso.test_lazy_foreign_headers_and_ambient_flags', () => {
    // Build a header-only browser pack: copy target.tpk + include/ + sysroot/include ONLY
    // (zero lib/ and zero sysroot/lib/: no liblua.a, no titan-runtime.a, no libc.a)!
    const hdrPack = join(root, 'header-only-pack');
    mkdirSync(hdrPack, { recursive: true });
    copyFileSync(join(resolve(browserValPack), 'target.tpk'), join(hdrPack, 'target.tpk'));
    cpSync(join(resolve(browserValPack), 'include'), join(hdrPack, 'include'), { recursive: true, dereference: true });
    cpSync(join(resolve(browserValPack), 'sysroot/include'), join(hdrPack, 'sysroot/include'), { recursive: true, dereference: true });
    assert(!existsSync(join(hdrPack, 'lib')) && !existsSync(join(hdrPack, 'sysroot/lib')),
      'header-only pack must have no browser Lua or runtime archives');

    const qHits = join(root, 'query-hits.log');
    const qWrap = join(root, 'query-wrap.sh');
    writeFileSync(qWrap, `#!/bin/sh\necho 1 >> '${qHits}'\nexec '${resolve(queryWorker)}' "$@"\n`);
    chmodSync(qWrap, 0o755);
    const hits = () => existsSync(qHits) ? readFileSync(qHits, 'utf8').trim().split('\n').filter(Boolean).length : 0;

    write('hdr-src/pure_web.titan', 'function answer(): integer return 42 end\n');
    write('hdr-src/for_browser.h', [
      '#if !defined(__wasi__) || !defined(TITAN_TARGET_BROWSER) || __SIZEOF_POINTER__ != 4',
      '#error browser-only header used with the wrong target',
      '#endif',
      '#if !defined(USER_DEF) || USER_DEF != 7',
      '#error explicit -D flag missing',
      '#endif',
      '#include <titan/ffi.h>',
      'typedef unsigned long test_browser_long;',
      '',
    ].join('\n'));
    write('hdr-src/uses_header.titan', [
      'foreign import "for_browser.h"',
      'function narrow(x: foreign test_browser_long): integer return x as integer end',
      '',
    ].join('\n'));

    // L422 lazy: pure browser module runs ZERO query worker invocations!
    // L388: malformed ambient TITAN_EXTRA_CPPFLAGS='"' / TITAN_EXTRA_CFLAGS='"' are ignored!
    const qEnv = webEnv({
      TITAN_CLANG_WORKER: qWrap,
      TITAN_EXTRA_CPPFLAGS: '"',
      TITAN_EXTRA_CFLAGS: '"',
    });
    runRaw(['--target-pack', hdrPack, '-T', 'browser', '-t', 'hdr-src', '--lint', 'pure_web'], 0, qEnv);
    assert.equal(hits(), 0, 'pure browser module must not spawn Clang query worker');

    // L422 + L388: foreign header checks lazily against header-only pack with explicit -DUSER_DEF=7!
    runRaw(['--target-pack', hdrPack, '-T', 'browser', '-DUSER_DEF=7', '-t', 'hdr-src', '--lint', 'uses_header'],
      0, qEnv);
    assert(hits() > 0, 'foreign import must invoke Clang query worker');

    // L422 + L355: removing a required SDK header from the pack fails with exact header diagnostic!
    const ffiH = join(hdrPack, 'include/runtime/titan/ffi.h');
    assert(existsSync(ffiH), `expected ${ffiH}`);
    chmodSync(dirname(ffiH), 0o755);
    rmSync(ffiH);
    const missingHdr = runRaw(['--target-pack', hdrPack, '-T', 'browser', '-DUSER_DEF=7', '-t', 'hdr-src', '--lint',
      'uses_header'], 1, qEnv);
    assert.match(missingHdr.stderr, /titan\/ffi\.h.*not found/);
  }],

  ['cli.browser_iso.test_browser_link_cert_tools_and_fixed_path_swap', () => {
    // L1150: browser library build uses TITAN_AR only (zero clang/wasm-opt calls), hits warm cert,
    // and switching browser profile (validation -> production) invalidates the warm link cert!
    const arHits = join(root, 'lib-ar.log');
    const arWrap = join(root, 'lib-ar-wrap');
    writeFileSync(arWrap, `#!/bin/sh\ncase "$1" in --version|-V) ;; *) echo 1 >> '${arHits}' ;; esac\nexec '${ar}' "$@"\n`);
    chmodSync(arWrap, 0o755);
    const forbidWrap = join(root, 'forbid-tool');
    writeFileSync(forbidWrap, '#!/bin/sh\necho "FORBIDDEN_TOOL_INVOKED" >&2\nexit 99\n');
    chmodSync(forbidWrap, 0o755);
    const count = (f) => existsSync(f) ? readFileSync(f, 'utf8').trim().split('\n').filter(Boolean).length : 0;

    write('cert-src/lib.titan', 'function f(): integer return 9 end\n');
    const libOut = join(root, 'br-lib');
    const libEnv = webEnv({ TITAN_AR: arWrap, TITAN_CLANG: forbidWrap, WASM_OPT: forbidWrap });
    runRaw(['--target-pack', resolve(browserValPack), '-T', 'browser', '-t', 'cert-src', '--incremental',
      '-o', libOut, 'lib'], 0, libEnv);
    assert.equal(count(arHits), 1);
    runRaw(['--target-pack', resolve(browserValPack), '-T', 'browser', '-t', 'cert-src', '--incremental',
      '-o', libOut, 'lib'], 0, libEnv);
    assert.equal(count(arHits), 1, 'warm browser archive must hit cert without calling clang or wasm-opt');
    // Switching validation -> production invalidates the link cert!
    runRaw(['--target-pack', resolve(browserProdPack), '-T', 'browser', '-t', 'cert-src', '--incremental',
      '-o', libOut, 'lib'], 0, libEnv);
    assert.equal(count(arHits), 2, 'switching browser profile must invalidate warm link cert');

    // L1196: certify sibling wasm-ld and wasm-opt by physical file identity at FIXED paths (preserved mtime)!
    const toolDir = join(root, 'fixed-wasi-bin');
    mkdirSync(toolDir, { recursive: true });
    const fixedCc = join(toolDir, 'clang');
    const fixedLd = join(toolDir, 'wasm-ld');
    const fixedOpt = join(toolDir, 'wasm-opt');
    const ldHits = join(root, 'fixed-ld.log');
    const optHits = join(root, 'fixed-opt.log');

    // Real clang wrapper that points -B at toolDir so clang invokes sibling fixedLd,
    // while link_cert.native.titan resolves sibling path.join(dirname(cc), "wasm-ld") == fixedLd!
    writeFileSync(fixedCc, `#!/bin/sh\nexec '${wasiClang}' -B'${toolDir}' "$@"\n`);
    chmodSync(fixedCc, 0o755);
    const writeLd = (tag) => {
      writeFileSync(fixedLd, `#!/bin/sh\n# ${tag}\ncase "$1" in --version|-V) ;; *) echo ${tag} >> '${ldHits}' ;; esac\nexec '${wasiLd}' "$@"\n`);
      chmodSync(fixedLd, 0o755);
    };
    const writeOpt = (tag) => {
      writeFileSync(fixedOpt, `#!/bin/sh\n# ${tag}\ncase "$1" in --version|-V) ;; *) echo ${tag} >> '${optHits}' ;; esac\nexec '${wasmOpt}' "$@"\n`);
      chmodSync(fixedOpt, 0o755);
    };
    writeLd('v1');
    writeOpt('v1');
    const fixedTime = new Date(Date.now() - 60_000);
    utimesSync(fixedLd, fixedTime, fixedTime);
    utimesSync(fixedOpt, fixedTime, fixedTime);

    write('cert-src/prog.titan', 'function main(_: {string}): integer return 17 end\n');
    const progOut = join(root, 'br-prog');
    const fixedEnv = webEnv({ TITAN_CLANG: fixedCc, WASM_OPT: fixedOpt });
    runRaw(['--target-pack', resolve(browserValPack), '-T', 'browser', '-t', 'cert-src', '--incremental',
      '-o', progOut, 'prog'], 0, fixedEnv);
    assert.equal(count(ldHits), 1, 'cold browser program must invoke sibling wasm-ld');
    assert.equal(count(optHits), 1, 'cold browser program must invoke wasm-opt');

    // Warm hit: zero wasm-ld and zero wasm-opt!
    runRaw(['--target-pack', resolve(browserValPack), '-T', 'browser', '-t', 'cert-src', '--incremental',
      '-o', progOut, 'prog'], 0, fixedEnv);
    assert.equal(count(ldHits), 1, 'warm browser program must hit cert (wasm-ld)');
    assert.equal(count(optHits), 1, 'warm browser program must hit cert (wasm-opt)');

    // Replace wasm-opt IN-PLACE at same fixed path with SAME mtime!
    writeOpt('v2-same-path');
    utimesSync(fixedOpt, fixedTime, fixedTime);
    runRaw(['--target-pack', resolve(browserValPack), '-T', 'browser', '-t', 'cert-src', '--incremental',
      '-o', progOut, 'prog'], 0, fixedEnv);
    assert.equal(count(optHits), 2, 'in-place wasm-opt replacement at fixed path/mtime must invalidate cert');
    assert.equal(count(ldHits), 2);

    // Replace sibling wasm-ld IN-PLACE at same fixed path with SAME mtime!
    writeLd('v2-same-path');
    utimesSync(fixedLd, fixedTime, fixedTime);
    runRaw(['--target-pack', resolve(browserValPack), '-T', 'browser', '-t', 'cert-src', '--incremental',
      '-o', progOut, 'prog'], 0, fixedEnv);
    assert.equal(count(ldHits), 3, 'in-place sibling wasm-ld replacement at fixed path/mtime must invalidate cert');
    assert.equal(count(optHits), 3);
  }],
]);

console.log('PASS: browser_isolation Batch 4A CLI regressions (output-root .titan-target, lazy header-only pack, ambient flags, fixed-path wasm-ld/wasm-opt certs)');
