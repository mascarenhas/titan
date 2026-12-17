#!/usr/bin/env node
// Live ABI 3 CLI regressions for Item 37 terminal progress reporting
// (porting spec/coder/titanc_progress_spec.lua and CLI env/TTY behavior).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { runCases } from './compiler_cases.mjs';

const [, , outRoot, driverPath, sdkRoot, workerPath, queryPath] = process.argv;
if (!outRoot || !driverPath || !sdkRoot || !workerPath || !queryPath) {
  console.error('usage: check_progress_cli.mjs <out-dir> <titanc-driver> <val-sdk> <llvm-worker> <clang-query>');
  process.exit(2);
}

mkdirSync(resolve(outRoot), { recursive: true });
const root = mkdtempSync(join(resolve(outRoot), 'prog-'));
const driver = resolve(driverPath);
const sdkPack = join(resolve(sdkRoot), 'lib', 'titan', '0.7');
const worker = resolve(workerPath);
const query = resolve(queryPath);

function writeFiles(base, map) {
  for (const [rel, body] of Object.entries(map)) {
    const full = join(base, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, body);
  }
}

function cleanEnv(extra = {}) {
  const env = { ...process.env };
  for (const k of [
    'NO_COLOR', 'MAKEFLAGS', 'MFLAGS', 'MAKELEVEL', 'TERM', 'COLUMNS',
    'LC_ALL', 'LC_CTYPE', 'LANG', 'TITAN_TARGET', 'TITAN_TARGET_PACK',
    'TITAN_PATH', 'TITAN_PATH_0_7', 'TITAN_CLANG', 'TITAN_AR', 'TITAN_LLD',
    'TITAN_JOBS', 'TITAN_SYSTEM_INCLUDES',
    'LIBRARY_PATH', 'COMPILER_PATH', 'LD_RUN_PATH', 'GCC_EXEC_PREFIX',
    'DYLD_LIBRARY_PATH', 'DYLD_FRAMEWORK_PATH', 'DYLD_FALLBACK_LIBRARY_PATH',
  ]) {
    delete env[k];
  }
  return {
    ...env,
    LC_ALL: 'C',
    LANG: 'C',
    TITAN_LLVM_WORKER: worker,
    TITAN_CLANG_WORKER: query,
    TITAN_PATH_0_7: sdkPack,
    TITAN_SYSTEM_INCLUDES: '/usr/local/include;/usr/include/x86_64-linux-gnu;/usr/include',
    ...extra,
  };
}

function runTitanc(args, extraEnv = {}, cwd = root) {
  return spawnSync(driver, args, { cwd, env: cleanEnv(extraEnv), encoding: 'utf8' });
}

function shQuote(s) {
  return "'" + String(s).replace(/'/g, "'\\''") + "'";
}

function scriptSupportsCommandForm() {
  const probeFile = join(root, 'script-probe.ts');
  const res = spawnSync('script', ['-qfec', 'printf titan-script-probe', probeFile], { encoding: 'utf8' });
  try { rmSync(probeFile, { force: true }); } catch {}
  return res.status === 0 && (res.stdout || '').includes('titan-script-probe');
}

// VT100 terminal screen emulator matching spec/support/terminal_screen.lua.
function renderScreen(transcript) {
  const rows = [''];
  let row = 0;
  let col = 0;
  for (let i = 0; i < transcript.length; ) {
    const code = transcript.charCodeAt(i);
    if (code === 27 && transcript[i + 1] === '[') {
      let j = i + 2;
      while (j < transcript.length && ((transcript.charCodeAt(j) >= 48 && transcript.charCodeAt(j) <= 57) || transcript[j] === ';' || transcript[j] === '?')) j++;
      if (j < transcript.length) {
        const cmd = transcript[j];
        const param = transcript.slice(i + 2, j);
        if (cmd === 'J') {
          rows[row] = (rows[row] || '').slice(0, col);
          rows.length = row + 1;
        } else if (cmd === 'A') {
          const delta = parseInt(param, 10) || 1;
          row = Math.max(0, row - delta);
        } else if (cmd === 'K') {
          rows[row] = (rows[row] || '').slice(0, col);
        }
        i = j + 1;
        continue;
      }
    }
    if (code === 13) {
      col = 0;
      i++;
    } else if (code === 10) {
      row++;
      col = 0;
      if (rows[row] === undefined) rows[row] = '';
      i++;
    } else {
      const cur = rows[row] || '';
      const ch = transcript[i];
      if (col >= cur.length) {
        rows[row] = cur + ' '.repeat(col - cur.length) + ch;
      } else {
        rows[row] = cur.slice(0, col) + ch + cur.slice(col + 1);
      }
      col++;
      i++;
    }
  }
  while (rows.length > 0 && rows[rows.length - 1] === '') rows.pop();
  return rows;
}

function runPty(args, extraEnv = {}) {
  const tsFile = join(root, `pty-${Math.random().toString(36).slice(2)}.ts`);
  const env = cleanEnv(extraEnv);
  const envAssign = [];
  for (const k of [
    'TITAN_ROOT', 'TITAN_PATH_0_6', 'TITAN_PATH_0_7', 'TITAN_LLVM_WORKER',
    'TITAN_CLANG_WORKER', 'TITAN_SYSTEM_INCLUDES', 'TITAN_CLANG', 'TERM',
    'LC_ALL', 'LANG', 'NO_COLOR', 'MAKEFLAGS', 'COLUMNS',
  ]) {
    if (env[k] !== undefined) envAssign.push(`${k}=${shQuote(env[k])}`);
  }
  const cmd = `env -u NO_COLOR -u MAKEFLAGS -u MFLAGS -u MAKELEVEL ${envAssign.join(' ')} ${shQuote(driver)} ${args.map(shQuote).join(' ')}`;
  const res = spawnSync('script', ['-qfec', cmd, tsFile], { cwd: root, env, encoding: 'utf8' });
  const transcript = existsSync(tsFile) ? readFileSync(tsFile, 'utf8') : (res.stdout || '');
  try { rmSync(tsFile, { force: true }); } catch {}
  return { status: res.status, transcript, screen: renderScreen(transcript) };
}

const src = join(root, 'src');
writeFiles(src, {
  'app/one.titan': 'function greet(): string\n  return "one"\nend\n',
  'app/two.titan': 'local one = import "app.one"\nfunction twice(): string\n  return one.greet() .. one.greet()\nend\n',
  'bad.titan': 'function broken(): integer\n  return "not an integer"\nend\n',
  'app_main.titan': 'function main(_: {string}): integer\n  return 0\nend\n',
});
writeFiles(root, {
  'helper.c': 'int titanc_progress_helper(void) { return 7; }\n',
  'missing_header.c': '#include "no_such_header_322.h"\nint missing(void) { return 0; }\n',
  'broken.c': 'int broken(void) { return }\n',
});

const cases = [
  ['cli.progress.test_plain_phases_incremental_hits_quiet_and_conflicts', () => {
    // L275: cold build reports module phases and link step on stderr
    const coldOut = join(root, 'out-cold');
    const cold = runTitanc(['--target-pack', sdkPack, '-t', src, '-o', coldOut, 'app.one', 'app.two']);
    assert.equal(cold.status, 0, cold.stderr);
    assert.equal(cold.stdout, '');
    for (const mod of ['app.one', 'app.two']) {
      const esc = mod.replace(/\./g, '\\.');
      const lowM = cold.stderr.match(new RegExp(`^${esc} \\.+ lowering$`, 'm'));
      const cmpM = cold.stderr.match(new RegExp(`^${esc} \\.+ compiling$`, 'm'));
      const doneM = cold.stderr.match(new RegExp(`^${esc} \\.+ done \\d+\\.\\ds$`, 'm'));
      assert(lowM && cmpM && doneM, `missing phases for ${mod}:\n${cold.stderr}`);
      assert(lowM.index < cmpM.index && cmpM.index < doneM.index, `wrong phase order for ${mod}:\n${cold.stderr}`);
    }
    const linkM = cold.stderr.match(/^app\.so \.+ linking$/m);
    const linkDoneM = cold.stderr.match(/^app\.so \.+ done \d+\.\ds$/m);
    const finM = cold.stderr.match(/^Finished in .*: 2 compiled, linked app\.so$/m);
    assert(linkM && linkDoneM && finM, cold.stderr);
    assert(!cold.stderr.includes('gcc') && !cold.stderr.includes(' -c '), cold.stderr);
    for (const mod of ['app.one', 'app.two']) {
      const donePos = cold.stderr.match(new RegExp(`^${mod.replace(/\./g, '\\.')} \\.+ done`, 'm')).index;
      assert(donePos < linkM.index, `module done must precede link:\n${cold.stderr}`);
    }

    // L312: warm --incremental reports up-to-date modules and link certificate hit without "linked" or "compiling"
    const hitOut = join(root, 'out-hit');
    const seed = runTitanc(['--target-pack', sdkPack, '-t', src, '-o', hitOut, '--incremental', 'app.one', 'app.two']);
    assert.equal(seed.status, 0, seed.stderr);
    assert.match(seed.stderr, /^Finished in .*: 2 compiled, linked app\.so$/m);
    const warm = runTitanc(['--target-pack', sdkPack, '-t', src, '-o', hitOut, '--incremental', 'app.one', 'app.two']);
    assert.equal(warm.status, 0, warm.stderr);
    assert.equal(warm.stdout, '');
    assert.match(warm.stderr, /^2 modules up to date$/m);
    assert.match(warm.stderr, /^app\.so \.+ up to date$/m);
    assert.match(warm.stderr, /^Finished in .*: 2 up to date, app\.so up to date$/m);
    assert(!warm.stderr.includes('linked'), warm.stderr);
    assert(!warm.stderr.includes('compiling') && !warm.stderr.includes('lowering'), warm.stderr);

    // L341: quiet mode prints nothing at all
    const qOut = join(root, 'out-quiet');
    const quiet = runTitanc(['-q', '--target-pack', sdkPack, '-t', src, '-o', qOut, 'app.one', 'app.two']);
    assert.equal(quiet.status, 0, quiet.stderr);
    assert.equal(quiet.stdout, '');
    assert.equal(quiet.stderr, '');

    // L386: retains real archive-write diagnostics in quiet mode
    const denyAr = join(root, 'deny_ar.sh');
    writeFileSync(denyAr, '#!/bin/sh\necho "actual archive write denied" >&2\nexit 1\n');
    chmodSync(denyAr, 0o755);
    const arFail = runTitanc(['-q', '--target-pack', sdkPack, '-t', src, '-o', join(root, 'out-ar-fail'), 'app.one', 'app.two'], {
      TITAN_AR: denyAr,
    });
    assert.notEqual(arFail.status, 0);
    assert.equal(arFail.stdout, '');
    assert(arFail.stderr.includes('actual archive write denied'), arFail.stderr);
    assert(!arFail.stderr.includes('Failed after') && !arFail.stderr.includes('linking'), arFail.stderr);

    // L398: -q together with -v refused naming both switches
    const conflict = runTitanc(['-q', '-v', '--target-pack', sdkPack, '-t', src, '-o', coldOut, 'app.one']);
    assert.notEqual(conflict.status, 0);
    assert.equal(conflict.stdout, '');
    assert.match(conflict.stderr, /-q\/--quiet and -v\/--verbose cannot be combined/);

    // L407: failed module reports failure and summary before its diagnostics
    const bad = runTitanc(['--target-pack', sdkPack, '-t', src, '-o', join(root, 'out-bad'), 'bad']);
    assert.notEqual(bad.status, 0);
    assert.equal(bad.stdout, '');
    const failM = bad.stderr.match(/^bad \.+ failed$/m);
    const sumM = bad.stderr.match(/^Failed after \d+\.\ds$/m);
    const diagM = bad.stderr.match(/type error/);
    assert(failM && sumM && diagM, bad.stderr);
    assert(failM.index < sumM.index && sumM.index < diagM.index, bad.stderr);

    // L420: -q failure keeps stderr strictly to diagnostics
    const badQ = runTitanc(['-q', '--target-pack', sdkPack, '-t', src, '-o', join(root, 'out-bad-q'), 'bad']);
    assert.notEqual(badQ.status, 0);
    assert.equal(badQ.stdout, '');
    const qLines = badQ.stderr.trim().split('\n');
    assert.equal(qLines.length, 1, badQ.stderr);
    assert(qLines[0].includes('type error') && qLines[0].includes('bad.titan:2:10:'), badQ.stderr);
  }],
  ['cli.progress.test_c_sources_print_c_objects_and_failures', () => {
    // L732: C source failing during -E preprocess reports no step and no Failed after
    const miss = runTitanc(['--target-pack', sdkPack, '-c', '-o', join(root, 'out-miss-c'), '--c-source', join(root, 'missing_header.c')]);
    assert.notEqual(miss.status, 0);
    assert.equal(miss.stdout, '');
    assert(miss.stderr.includes('no_such_header_322.h'), miss.stderr);
    assert(!/compiling C source/.test(miss.stderr), miss.stderr);
    assert(!/Failed after/.test(miss.stderr), miss.stderr);

    // L752: C source failing during -c compile reports step -> failed -> summary -> diagnostic
    const brk = runTitanc(['--target-pack', sdkPack, '-c', '-o', join(root, 'out-brk-c'), '--c-source', join(root, 'broken.c')]);
    assert.notEqual(brk.status, 0);
    assert.equal(brk.stdout, '');
    const begM = brk.stderr.match(/broken\.c \.+ compiling C source$/m);
    const failM = brk.stderr.match(/broken\.c \.+ failed$/m);
    const sumM = brk.stderr.match(/^Failed after \d+\.\ds$/m);
    const errM = brk.stderr.match(/error:/);
    assert(begM && failM && sumM && errM, brk.stderr);
    assert(begM.index < failM.index && failM.index < sumM.index && sumM.index < errM.index, brk.stderr);

    // L773: --print-c-objects keeps stdout strictly to certified paths while progress goes to stderr
    const natOut = join(root, 'out-nat-c');
    const cArgs = ['--target-pack', sdkPack, '-c', '--incremental', '--print-c-objects', '-o', natOut, '--c-source', join(root, 'helper.c')];
    const c1 = runTitanc(cArgs);
    assert.equal(c1.status, 0, c1.stderr);
    const paths1 = c1.stdout.trim().split('\n');
    assert.equal(paths1.length, 1, c1.stdout);
    assert(paths1[0].startsWith('/') && paths1[0].endsWith('.o'), paths1[0]);
    assert.match(c1.stderr, /helper\.c \.+ compiling C source$/m);
    assert.match(c1.stderr, /helper\.c \.+ done \d+\.\ds$/m);

    const c2 = runTitanc(cArgs);
    assert.equal(c2.status, 0, c2.stderr);
    assert.equal(c2.stdout, c1.stdout);
    assert(!c2.stderr.includes('compiling C source'), c2.stderr);
    assert.match(c2.stderr, /^Finished in .*: 1 C source up to date$/m);
  }],
  ['cli.progress.test_live_pty_spinner_program_link_and_failure_diagnostics', () => {
    assert(scriptSupportsCommandForm(), 'util-linux script -qfec is required on Linux');

    // L551: slow provider link draws multiple spinner frames in live TTY region
    const slowLink = join(root, 'slow_clang.sh');
    writeFileSync(slowLink, '#!/bin/sh\nfor a in "$@"; do\n  if [ "$a" = "-shared" ]; then sleep 0.35; break; fi\ndone\nexec clang "$@"\n');
    chmodSync(slowLink, 0o755);
    const liveOut = join(root, 'out-live-slow');
    const slowRes = runPty(['--target-pack', sdkPack, '-t', src, '-o', liveOut, 'app.one', 'app.two'], {
      TERM: 'xterm-256color', LC_ALL: 'C', LANG: 'C', TITAN_CLANG: slowLink,
    });
    assert.equal(slowRes.status, 0, slowRes.screen.join('\n'));
    assert(slowRes.transcript.includes('\x1b[J'), 'missing live erase escape \\27[J');
    // At least two distinct ASCII spinner characters drawn during the 350ms slow link!
    const framesSeen = ['-', '\\', '|', '/'].filter((ch) => slowRes.transcript.includes(`  \x1b[36m${ch}\x1b[0m `));
    assert(framesSeen.length >= 2, `expected >=2 spinner frames, saw ${JSON.stringify(framesSeen)}`);
    const slowScreen = slowRes.screen.join('\n');
    assert(slowScreen.includes('ok app.so'), slowScreen);
    assert(slowScreen.includes('Finished in') && slowScreen.includes('2 compiled, linked app.so'), slowScreen);
    assert(!slowScreen.includes('running'), `stale footer on final screen:\n${slowScreen}`);

    // L481: failed provider link diagnostic (no trailing newline) survives live redraw
    const denyShared = join(root, 'deny_shared.sh');
    writeFileSync(denyShared, '#!/bin/sh\nfor a in "$@"; do\n  if [ "$a" = "-shared" ]; then printf "provider link denied" >&2; exit 1; fi\ndone\nexec clang "$@"\n');
    chmodSync(denyShared, 0o755);
    const failLib = runPty(['--target-pack', sdkPack, '-t', src, '-o', join(root, 'out-fail-lib'), 'app.one', 'app.two'], {
      TERM: 'xterm-256color', LC_ALL: 'C', LANG: 'C', TITAN_CLANG: denyShared,
    });
    assert.notEqual(failLib.status, 0);
    assert(failLib.transcript.includes('\x1b[J'));
    const failLibScreen = failLib.screen.join('\n');
    assert(failLibScreen.includes('provider link denied'), failLibScreen);
    assert(failLibScreen.includes('FAILED app.so'), failLibScreen);
    assert(failLibScreen.includes('Failed after'), failLibScreen);

    // L620: standalone program link in live region
    const exePath = join(root, 'app-main');
    const liveExe = runPty(['--target-pack', sdkPack, '-t', src, '-o', join(root, 'out-live-exe'), '--exe', exePath, 'app_main'], {
      TERM: 'xterm-256color', LC_ALL: 'C', LANG: 'C',
    });
    assert.equal(liveExe.status, 0, liveExe.screen.join('\n'));
    assert(liveExe.transcript.includes('\x1b[J'));
    const liveExeScreen = liveExe.screen.join('\n');
    assert(liveExeScreen.includes('linked app-main'), liveExeScreen);
    assert(existsSync(exePath), 'expected executable app-main');

    // L663: failed standalone program link diagnostic (no trailing newline) survives live redraw, and -q stays quiet
    const denyProg = join(root, 'deny_prog.sh');
    writeFileSync(denyProg, '#!/bin/sh\nprintf "program link denied" >&2\nexit 1\n');
    chmodSync(denyProg, 0o755);
    const failExePath = join(root, 'app-fail');
    const failProg = runPty(['--target-pack', sdkPack, '-t', src, '-o', join(root, 'out-fail-prog'), '--exe', failExePath, 'app_main'], {
      TERM: 'xterm-256color', LC_ALL: 'C', LANG: 'C', TITAN_CLANG: denyProg,
    });
    assert.notEqual(failProg.status, 0);
    assert(failProg.transcript.includes('\x1b[J'));
    const failProgScreen = failProg.screen.join('\n');
    assert(failProgScreen.includes('program link denied'), failProgScreen);
    assert(failProgScreen.includes('FAILED app-fail'), failProgScreen);
    assert(failProgScreen.includes('Failed after'), failProgScreen);
    assert(!existsSync(failExePath));

    const failProgQ = runTitanc(['-q', '--target-pack', sdkPack, '-t', src, '-o', join(root, 'out-fail-prog-q'), '--exe', join(root, 'app-fail-q'), 'app_main'], {
      TITAN_CLANG: denyProg,
    });
    assert.notEqual(failProgQ.status, 0);
    assert(failProgQ.stderr.includes('program link denied'), failProgQ.stderr);
    assert(!failProgQ.stderr.includes('Failed after') && !failProgQ.stderr.includes('compiling'), failProgQ.stderr);

    // NO_COLOR disables ANSI colour in live PTY without disabling live redraw; TERM=dumb & MAKEFLAGS select plain
    const noColor = runPty(['--target-pack', sdkPack, '-t', src, '-o', join(root, 'out-live-nc'), 'app.one'], {
      TERM: 'xterm-256color', LC_ALL: 'C', LANG: 'C', NO_COLOR: '1',
    });
    assert.equal(noColor.status, 0, noColor.screen.join('\n'));
    assert(noColor.transcript.includes('\x1b[J'));
    assert(!noColor.transcript.includes('\x1b[36m') && !noColor.transcript.includes('\x1b[1m'), noColor.transcript);

    const dumb = runPty(['--target-pack', sdkPack, '-t', src, '-o', join(root, 'out-live-dumb'), 'app.one'], {
      TERM: 'dumb', LC_ALL: 'C', LANG: 'C',
    });
    assert.equal(dumb.status, 0, dumb.screen.join('\n'));
    assert(!dumb.transcript.includes('\x1b[J'), 'TERM=dumb must use plain renderer');

    const jsrv = runPty(['--target-pack', sdkPack, '-t', src, '-o', join(root, 'out-live-jsrv'), 'app.one'], {
      TERM: 'xterm-256color', LC_ALL: 'C', LANG: 'C', MAKEFLAGS: '-j4 --jobserver-auth=3,4',
    });
    assert.equal(jsrv.status, 0, jsrv.screen.join('\n'));
    assert(!jsrv.transcript.includes('\x1b[J'), 'MAKEFLAGS jobserver must use plain renderer');
  }],
];

await runCases(join(resolve(outRoot), 'progress-cli.log'), cases);
console.log('PASS: Item 37 terminal progress CLI regressions');
