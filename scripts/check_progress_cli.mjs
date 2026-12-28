#!/usr/bin/env node
// Live ABI 3 CLI regressions for Item 37 terminal progress reporting
// (porting spec/coder/titanc_progress_spec.lua and CLI env/TTY behavior).
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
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

function stripAnsi(s) {
  return s.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');
}

function runPty(args, extraEnv = {}, sttySpec = null) {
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
  const sttyPrefix = sttySpec ? `stty ${sttySpec}; ` : '';
  const cmd = `${sttyPrefix}env -u NO_COLOR -u MAKEFLAGS -u MFLAGS -u MAKELEVEL ${envAssign.join(' ')} ${shQuote(driver)} ${args.map(shQuote).join(' ')}`;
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
  'missing_imp.titan': 'local nope = import "unavailable_module_37"\nfunction f(): integer return 1 end\n',
  'syntax_bad.titan': 'function broken( return 1 end\n',
});
writeFiles(root, {
  'helper.c': 'int titanc_progress_helper(void) { return 7; }\n',
  'missing_header.c': '#include "no_such_header_322.h"\nint missing(void) { return 0; }\n',
  'broken.c': 'int broken(void) { return }\n',
});

function busyModule(functions) {
  return Array.from({ length: functions }, (_, i) => `function f${i}(a: {integer}, b: {string: integer}): integer
  local s = ${i}
  for i = 1, #a do const v? = b["k" .. a[i]]; if v then s = s + v * a[i] else s = s - i end end
  return s
end\n`).join('');
}

const cases = [
  ['cli.progress.test_plain_phases_incremental_hits_quiet_and_conflicts', () => {
    // L275: cold build reports truthful checking, lowering, compiling, done, and link phases on stderr
    const coldOut = join(root, 'out-cold');
    const cold = runTitanc(['--target-pack', sdkPack, '-t', src, '-o', coldOut, 'app.one', 'app.two']);
    assert.equal(cold.status, 0, cold.stderr);
    assert.equal(cold.stdout, '');
    for (const mod of ['app.one', 'app.two']) {
      const esc = mod.replace(/\./g, '\\.');
      const chkM = cold.stderr.match(new RegExp(`^${esc} \\.+ checking$`, 'm'));
      const lowM = cold.stderr.match(new RegExp(`^${esc} \\.+ lowering$`, 'm'));
      const cmpM = cold.stderr.match(new RegExp(`^${esc} \\.+ compiling$`, 'm'));
      const doneM = cold.stderr.match(new RegExp(`^${esc} \\.+ done \\d+\\.\\ds$`, 'm'));
      assert(chkM && lowM && cmpM && doneM, `missing phases for ${mod}:\n${cold.stderr}`);
      assert(chkM.index < lowM.index && lowM.index < cmpM.index && cmpM.index < doneM.index,
        `wrong phase order for ${mod}:\n${cold.stderr}`);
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

    // #2375: failed-import edge reports checking -> failed -> Failed after -> diagnostic,
    // while bare syntax error stays diagnostic-only like S0.
    const missImp = runTitanc(['--target-pack', sdkPack, '-t', src, '-o', join(root, 'out-miss-imp'), 'missing_imp']);
    assert.notEqual(missImp.status, 0);
    assert.equal(missImp.stdout, '');
    const miChk = missImp.stderr.match(/^missing_imp \.+ checking$/m);
    const miFail = missImp.stderr.match(/^missing_imp \.+ failed$/m);
    const miSum = missImp.stderr.match(/^Failed after \d+\.\ds$/m);
    const miDiag = missImp.stderr.match(/unavailable_module_37/);
    assert(miChk && miFail && miSum && miDiag, missImp.stderr);
    assert(miChk.index < miFail.index && miFail.index < miSum.index && miSum.index < miDiag.index, missImp.stderr);

    const synBad = runTitanc(['--target-pack', sdkPack, '-t', src, '-o', join(root, 'out-syn-bad'), 'syntax_bad']);
    assert.notEqual(synBad.status, 0);
    assert.equal(synBad.stdout, '');
    assert(synBad.stderr.includes('syntax error'), synBad.stderr);
    assert(!synBad.stderr.includes('checking') && !synBad.stderr.includes('Failed after'), synBad.stderr);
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

    // B2 output-channel matrix across BOTH default and -q modes:
    //   msgs: noisy stdout must NEVER prefix --print-c-objects stdout;
    //   note: non-newline stderr must be delimited before "helper.c ... done";
    //   fail: noisy stdout on failure leaves stdout completely empty;
    //   dual: 240 KiB stdout + 240 KiB stderr drained cleanly without stdout leakage;
    //   flood: 1,100,000-byte flood + REAL_ERROR_NEAR_EOF preserves EOF error with explicit omission marker.
    const ccWrap = join(root, 'cc_channels.sh');
    writeFileSync(ccWrap, `#!/bin/sh
is_compile=0
for a in "$@"; do
  if [ "$a" = "-c" ]; then is_compile=1; break; fi
done
if [ "$is_compile" = "1" ]; then
  case "$SAMPLE" in
    msgs) printf 'TOOL-STDOUT' ;;
    note) printf 'TOOL-WARNING' >&2 ;;
    fail) printf 'TOOL-STDOUT'; printf 'REAL-FAIL-DIAG\\n' >&2; exit 1 ;;
    dual)
      head -c 245760 /dev/zero | tr '\\0' 'O'
      head -c 245760 /dev/zero | tr '\\0' 'E' >&2
      ;;
    flood)
      head -c 1100000 /dev/zero | tr '\\0' 'X' >&2
      printf '\\nREAL_ERROR_NEAR_EOF\\n' >&2
      exit 1
      ;;
  esac
fi
exec clang "$@"
`);
    chmodSync(ccWrap, 0o755);

    for (const mode of ['plain', 'quiet']) {
      const qFlag = mode === 'quiet' ? ['-q'] : [];
      const base = (tag) => [
        ...qFlag, '--target-pack', sdkPack, '-c', '-o', join(root, `out-ch-${tag}-${mode}`),
        '--c-source', join(root, 'helper.c'), '--print-c-objects',
      ];
      const rMsgs = runTitanc(base('msgs'), { TITAN_CLANG: ccWrap, SAMPLE: 'msgs' });
      assert.equal(rMsgs.status, 0, rMsgs.stderr);
      assert(!rMsgs.stdout.includes('TOOL-STDOUT'), `stdout polluted in ${mode}: ${rMsgs.stdout}`);
      assert(rMsgs.stdout.trim().startsWith('/') && rMsgs.stdout.trim().endsWith('.o'), rMsgs.stdout);
      assert(rMsgs.stderr.includes('TOOL-STDOUT'), rMsgs.stderr);

      const rNote = runTitanc(base('note'), { TITAN_CLANG: ccWrap, SAMPLE: 'note' });
      assert.equal(rNote.status, 0, rNote.stderr);
      if (mode === 'plain') {
        assert(rNote.stderr.includes('TOOL-WARNING\n'), `missing newline after TOOL-WARNING:\n${rNote.stderr}`);
        assert(!rNote.stderr.includes('TOOL-WARNINGhelper.c'), rNote.stderr);
      } else {
        assert(rNote.stderr.includes('TOOL-WARNING'), rNote.stderr);
      }

      const rFail = runTitanc(base('fail'), { TITAN_CLANG: ccWrap, SAMPLE: 'fail' });
      assert.notEqual(rFail.status, 0);
      assert.equal(rFail.stdout, '', `failed compile must keep stdout empty in ${mode}: ${rFail.stdout}`);
      assert(rFail.stderr.includes('REAL-FAIL-DIAG'), rFail.stderr);

      const rDual = runTitanc(base('dual'), { TITAN_CLANG: ccWrap, SAMPLE: 'dual' });
      assert.equal(rDual.status, 0, rDual.stderr);
      assert(!rDual.stdout.includes('OOOO'), `dual stdout leaked in ${mode}`);
      assert(rDual.stdout.trim().startsWith('/') && rDual.stdout.trim().endsWith('.o'), rDual.stdout);

      const rFlood = runTitanc(base('flood'), { TITAN_CLANG: ccWrap, SAMPLE: 'flood' });
      assert.notEqual(rFlood.status, 0);
      assert.equal(rFlood.stdout, '');
      assert(rFlood.stderr.includes('REAL_ERROR_NEAR_EOF'), `EOF error dropped in ${mode}`);
      assert.match(rFlood.stderr, /\.\.\. \[\d+ bytes omitted\] \.\.\./, `missing omission marker in ${mode}`);
    }

    // /dev/full advisory progress survival: redirecting stderr to /dev/full must not abort a clean default build.
    if (existsSync('/dev/full')) {
      const fullOut = join(root, 'out-dev-full');
      const fullRes = spawnSync('sh', ['-c', `${shQuote(driver)} --target-pack ${shQuote(sdkPack)} -t ${shQuote(src)} -c -o ${shQuote(fullOut)} app.one 2>/dev/full`], {
        cwd: root, env: cleanEnv(), encoding: 'utf8',
      });
      assert.equal(fullRes.status, 0, `build with stderr -> /dev/full must still succeed (rc=${fullRes.status})`);
      assert(existsSync(join(fullOut, 'app/one.o')), 'expected compiled object under /dev/full stderr');
    }
  }],
  ['cli.progress.test_live_pty_spinner_program_link_and_failure_diagnostics', () => {
    assert(scriptSupportsCommandForm(), 'util-linux script -qfec is required on Linux');

    // L551 & L821: slow provider link draws >=2 distinct spinner frames SPECIFICALLY on app.so linking rows!
    const slowLink = join(root, 'slow_clang.sh');
    writeFileSync(slowLink, '#!/bin/sh\nfor a in "$@"; do\n  if [ "$a" = "-shared" ]; then sleep 0.35; break; fi\ndone\nexec clang "$@"\n');
    chmodSync(slowLink, 0o755);
    const liveOut = join(root, 'out-live-slow');
    const slowRes = runPty(['--target-pack', sdkPack, '-t', src, '-o', liveOut, 'app.one', 'app.two'], {
      TERM: 'xterm-256color', LC_ALL: 'C', LANG: 'C', TITAN_CLANG: slowLink,
    });
    assert.equal(slowRes.status, 0, slowRes.screen.join('\n'));
    assert(slowRes.transcript.includes('\x1b[J'), 'missing live erase escape \\27[J');
    const linkSpinners = new Set();
    for (const rawLine of stripAnsi(slowRes.transcript).split(/\r\n|\r|\n/)) {
      const m = rawLine.match(/^\s+([-\\|/])\s+app\.so\s+linking\s+/);
      if (m) linkSpinners.add(m[1]);
    }
    assert(linkSpinners.size >= 2, `expected >=2 distinct spinner frames on app.so linking rows, saw ${JSON.stringify([...linkSpinners])}`);
    const slowScreen = slowRes.screen.join('\n');
    assert(slowScreen.includes('ok app.so'), slowScreen);
    assert(slowScreen.includes('Finished in') && slowScreen.includes('2 compiled, linked app.so'), slowScreen);
    assert(!slowScreen.includes('running'), `stale footer on final screen:\n${slowScreen}`);

    // L655: real private /dev/tty winsize (stty cols 16 rows 40) overrides COLUMNS=37 on transient rows!
    const sttyNarrow = runPty(['--target-pack', sdkPack, '-t', src, '-o', join(root, 'out-stty-16'), 'app.one'], {
      TERM: 'xterm-256color', LC_ALL: 'C', LANG: 'C', NO_COLOR: '1', COLUMNS: '37',
    }, 'cols 16 rows 40');
    assert.equal(sttyNarrow.status, 0, sttyNarrow.screen.join('\n'));
    let maxTransient16 = 0;
    for (const seg of sttyNarrow.transcript.split('\x1b[J').slice(1, -1)) {
      for (const row of stripAnsi(seg).split(/\r\n|\r|\n/)) {
        if (row.includes('running') || row.includes('app.one')) {
          if (row.length > maxTransient16) maxTransient16 = row.length;
        }
      }
    }
    assert(maxTransient16 > 0 && maxTransient16 <= 16, `expected transient live width <= 16 under stty cols 16 (COLUMNS=37), got ${maxTransient16}`);

    // B1 live PTY -j8 stress: 10 modules compiled in parallel across 3 runs with zero corrupted rows/stale suffixes!
    const parSrc = join(root, 'par-src');
    const parFiles = {};
    const parMods = [];
    for (let i = 1; i <= 10; i++) {
      parFiles[`mod${i}.titan`] = `function f(): integer return ${i} end\n`;
      parMods.push(`mod${i}`);
    }
    writeFiles(parSrc, parFiles);
    for (let runIdx = 1; runIdx <= 3; runIdx++) {
      const parOut = join(root, `out-par-${runIdx}`);
      const par = runPty(['-j8', '--target-pack', sdkPack, '-t', parSrc, '-c', '-o', parOut, ...parMods], {
        TERM: 'xterm-256color', LC_ALL: 'C', LANG: 'C', NO_COLOR: '1',
      }, 'cols 95 rows 40');
      assert.equal(par.status, 0, par.screen.join('\n'));
      const okRows = par.screen.filter((l) => /^\s+ok\s+/.test(l));
      assert.equal(okRows.length, 10, `run ${runIdx}: expected 10 ok rows:\n${par.screen.join('\n')}`);
      for (const row of okRows) {
        assert.match(row, /^\s+ok mod\d+\s+\d+\.\ds$/, `run ${runIdx}: corrupt completed row: ${JSON.stringify(row)}`);
      }
      assert(par.screen.some((l) => /^Finished in .*: 10 compiled$/.test(l)), par.screen.join('\n'));
      assert(!par.screen.join('\n').includes('running'), par.screen.join('\n'));
    }

    // L481: failed provider link emits BOTH stdout and stderr without trailing newlines; both survive live redraw!
    const denyShared = join(root, 'deny_shared.sh');
    writeFileSync(denyShared, '#!/bin/sh\nfor a in "$@"; do\n  if [ "$a" = "-shared" ]; then printf "provider link out"; printf "provider link denied" >&2; exit 1; fi\ndone\nexec clang "$@"\n');
    chmodSync(denyShared, 0o755);
    const failLib = runPty(['--target-pack', sdkPack, '-t', src, '-o', join(root, 'out-fail-lib'), 'app.one', 'app.two'], {
      TERM: 'xterm-256color', LC_ALL: 'C', LANG: 'C', TITAN_CLANG: denyShared,
    });
    assert.notEqual(failLib.status, 0);
    assert(failLib.transcript.includes('\x1b[J'));
    const failLibScreen = failLib.screen.join('\n');
    assert(failLibScreen.includes('provider link out'), failLibScreen);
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

    // The terminal says what the build does before it checks the first module.
    // That is no event: an early failure still prints only its diagnostic.
    assert(/reading libraries[\s\S]*app\.one/.test(stripAnsi(noColor.transcript)), noColor.transcript);
    const early = runPty(['--target-pack', sdkPack, '-t', src, '-o', join(root, 'out-live-early'), 'syntax_bad'], {
      TERM: 'xterm-256color', LC_ALL: 'C', LANG: 'C',
    });
    assert.notEqual(early.status, 0);
    const left = early.screen.filter((line) => line && !/^Script (?:started|done) /.test(line));
    assert(left.length === 1 && left[0].includes('syntax error'), early.transcript);
    assert(!early.transcript.includes('Failed after'), early.transcript);
  }],
  ['cli.progress.test_live_progress_never_changes_objects', () => {
    // Several modules copy the same functions of a library. Drawing between
    // their stages must not decide who reads its recipes, or what they contain.
    const names = ['a', 'b', 'c', 'd', 'e', 'f'];
    writeFiles(root, {
      'copied/lowest.titan': 'function low(a: integer, b: integer): integer if a < b then return a end return b end\n',
      ...Object.fromEntries(names.map((name, i) => [`copies/${name}.titan`, `local lowest = import "lowest"
function least(x: integer, y: integer): integer return lowest.low(x + ${i}, lowest.low(y, x)) end\n`])),
    });
    const libs = join(root, 'copied-libs');
    const lib = runTitanc(['-q', '--opt', '--target-pack', sdkPack, '-t', join(root, 'copied'), '-o', libs, 'lowest']);
    assert.equal(lib.status, 0, lib.stderr);
    assert(existsSync(join(libs, 'lowest.a.ttin')), 'expected recipes next to the library');
    const compile = (jobs) => {
      const out = join(root, `copies-j${jobs}`);
      const result = runPty(['--opt', '-c', '-j', String(jobs), '--target-pack', sdkPack, '-t', join(root, 'copies'),
        '--binary-root', libs, '-o', out, ...names], { TERM: 'xterm-256color', LC_ALL: 'C', LANG: 'C' });
      assert.equal(result.status, 0, result.screen.join('\n'));
      assert(result.transcript.includes('\x1b[J'), 'expected live progress');
      return names.map((name) => readFileSync(join(out, `${name}.o`)));
    };
    const alone = compile(1);
    compile(4).forEach((object, i) => assert(object.equals(alone[i]), `${names[i]}.o depends on -j`));
  }],
  ['cli.progress.test_bootstrap_output_forwards_what_it_does_not_know', () => {
    // The seed's stderr arrives in arbitrary pieces. Only titanc's own progress
    // may be condensed; every other byte is a diagnostic.
    const script = join(root, 'feed.mjs');
    const module = JSON.stringify(pathToFileURL(resolve('scripts/bootstrap_progress.mjs')).href);
    writeFileSync(script, `import {compilerOutput, note, startProgress, step} from ${module};
startProgress('host');
step('compiling app', 2);
for (const byte of Buffer.from(process.argv[2], 'base64')) compilerOutput([byte]);
compilerOutput();
note('between');
compilerOutput(Buffer.from('app.two ..... done 1m02s\\nlast words'));
compilerOutput();
process.exit(Number(process.argv[3]));
`);
    const unknown = Buffer.concat([Buffer.from('clang ..... warning: unknown target option\napp.one ..... done with errors\nna\u00efve \u2713\n'),
      Buffer.from([0xff, 0xfe, 10]), Buffer.from('app.one ..... failed\nunfinished')]);
    const fed = Buffer.concat([Buffer.from('app.one ..... checking\napp.one ..... done 0.5s\n'), unknown]).toString('base64');
    const log = spawnSync(process.execPath, [script, fed, '0'], { env: cleanEnv() });
    assert.equal(log.status, 0, log.stderr.toString());
    assert.equal(log.stdout.toString(), 'between\n');
    const text = log.stderr.toString('latin1').replace(/^\[\d+:\d\d\] /gm, '');
    assert.equal(text, Buffer.concat([Buffer.from('host: compiling app (2 modules)\n        app.one 0.5s\n'), unknown,
      Buffer.from('\n        app.two 1m02s\nlast words\nhost: done\n')]).toString('latin1'));
    // On a terminal, too, a diagnostic stays on the screen, and a failure ends the step.
    const args = [process.execPath, script, fed, '3'].map(shQuote).join(' ');
    const live = spawnSync('script', ['-qec', args, '/dev/null'], { env: cleanEnv({ TERM: 'xterm-256color', LC_ALL: 'C.UTF-8' }), encoding: 'latin1' });
    assert.equal(live.status, 3, live.stdout);
    for (const line of [...unknown.toString('latin1').split('\n'), 'between', 'last words']) {
      assert(live.stdout.includes(`\r\x1b[K${line}\r\n`), `missing ${JSON.stringify(line)} in ${JSON.stringify(live.stdout)}`);
    }
    assert(Buffer.from(live.stdout, 'latin1').toString().includes('\u2717 host: compiling app (2 modules)'), live.stdout);
  }],
  ['cli.progress.test_a_stopped_terminal_does_not_stop_the_build', async () => {
    // Nobody reads the terminal, as after Ctrl-S. Its buffer fills with frames
    // long before these modules are done.
    const names = Array.from({ length: 4 }, (_, i) => `a_module_with_quite_a_long_name_${i}`);
    writeFiles(root, Object.fromEntries(names.map((name) => [`stopped/${name}.titan`, busyModule(200)])));
    const out = join(root, 'stopped-out');
    const args = [driver, '--target-pack', sdkPack, '-j', '4', '-t', join(root, 'stopped'), '-c', '-o', out, ...names];
    const child = spawn('script', ['-qefc', args.map(shQuote).join(' '), '/dev/null'],
      { cwd: root, env: cleanEnv({ TERM: 'xterm-256color', COLUMNS: '200' }), stdio: ['ignore', 'pipe', 'inherit'] });
    let shown = '';
    const status = new Promise((done) => child.on('close', done));
    await new Promise((begun) => child.stdout.setEncoding('utf8').on('data', (text) => { shown += text; begun(); }));
    child.kill('SIGSTOP');
    try {
      const last = join(out, `${names.at(-1)}.o`);
      for (let i = 0; i < 600 && !existsSync(last); ++i) await new Promise((next) => setTimeout(next, 100));
      assert(existsSync(last), 'the build waited for the terminal');
    } finally { child.kill('SIGCONT'); }
    assert.equal(await status, 0, shown);
    // The terminal gets everything after all.
    for (const name of names) assert(stripAnsi(shown).includes(`ok ${name}`), name);
    assert(stripAnsi(shown).includes('Finished in'), shown);
  }],
  ['cli.progress.test_a_signal_stops_a_long_compilation', async () => {
    // One module keeps the compiler busy for seconds, away from the event loop.
    writeFiles(root, { 'busy/busy.titan': busyModule(1500) });
    const child = spawn(driver, ['--target-pack', sdkPack, '-t', join(root, 'busy'), '-c', '-o', join(root, 'busy-out'), 'busy'],
      { cwd: root, env: cleanEnv(), stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '', sent;
    child.stderr.setEncoding('utf8').on('data', (text) => {
      stderr += text;
      if (!sent && stderr.includes('lowering')) { sent = Date.now(); child.kill('SIGTERM'); }
    });
    const status = await new Promise((done) => child.on('close', done));
    assert.equal(status, 143, stderr);
    assert(!stderr.includes('compiling') && stderr.includes('Failed after'), stderr);
    assert(Date.now() - sent < 2000, `took ${Date.now() - sent}ms to stop`);
  }],
];

await runCases(join(resolve(outRoot), 'progress-cli.log'), cases);
console.log('PASS: Item 37 terminal progress CLI regressions');
