#!/usr/bin/env node
// Live ABI 3 CLI & runtime regressions for M6 Native Source Coverage (--coverage).
// Covers native_coverage_spec.lua (16 ported rows), browser_target_spec.lua:2016
// (8 browser coverage refusal rows), coverage_runtime_spec.lua, titanc_parallel:657,
// standalone --coverage main, and multi-threaded relaxed-atomic counter proof (#2347).
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync, copyFileSync, cpSync, existsSync, linkSync, mkdirSync, mkdtempSync,
  readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { runCases } from './compiler_cases.mjs';

const [, , outRoot, driverBin, llvmWorker, queryWorker, valSdk] = process.argv;
assert(outRoot && driverBin && llvmWorker && queryWorker && valSdk,
  'usage: node scripts/check_coverage_cli.mjs OUT_DIR DRIVER LLVM_WORKER QUERY_WORKER VAL_SDK');

const outDir = resolve(outRoot);
const driver = resolve(driverBin);
const worker = resolve(llvmWorker);
const query = resolve(queryWorker);
const sdk = resolve(valSdk);
const sdkPack = join(sdk, 'lib/titan/0.7');
const hostRoot = process.env.TITAN_HOST_ROOT || process.env.TITAN_ROOT;
assert(hostRoot, 'TITAN_HOST_ROOT or TITAN_ROOT must be set');

mkdirSync(outDir, { recursive: true });
const workRoot = mkdtempSync(join(outDir, 'cov-'));

const PRODUCTION = `function twice(number: integer): integer
  return number * 2
end
local function uncalled(): integer
  return 90
end
function other(): integer
  return 17
end
`;

const CHECKS = `local test = import "test"
local calc = import "calc"
local mixed = import "mixed"
function test_twice(_context: test.Context)
  test.assert(calc.twice(21) == 42)
  test.assert(mixed.result() == 3)
end
function test_other(_context: test.Context)
  test.assert(calc.other() == 17)
end
`;

const MIXED = `local test = import "test"
function result(): integer return 3 end
function test_mixed(_context: test.Context) test.assert(true) end
`;

function write(file, text) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
}

function cliEnv(extra = {}) {
  const env = { ...process.env };
  for (const k of [
    'TITAN_TARGET', 'TITAN_PATH', 'TITAN_PATH_0_7', 'TITAN_TARGET_PACK',
    'TITAN_BROWSER_SDK', 'TITAN_SYSTEM_INCLUDES', 'TITAN_JOBS',
    'CPATH', 'C_INCLUDE_PATH', 'LIBRARY_PATH', 'COMPILER_PATH',
    'LD_RUN_PATH', 'GCC_EXEC_PREFIX', 'DYLD_LIBRARY_PATH',
  ]) delete env[k];
  env.TITAN_ROOT = hostRoot;
  const host06 = join(hostRoot, 'lib/titan/0.6');
  if (existsSync(host06)) env.TITAN_PATH_0_6 = host06;
  else delete env.TITAN_PATH_0_6;
  env.TITAN_LLVM_WORKER = worker;
  env.TITAN_CLANG_WORKER = query;
  env.TITAN_PATH_0_7 = sdkPack;
  return { ...env, ...extra };
}

function runCli(args, { cwd, env = {}, usePack = true } = {}) {
  const full = usePack ? ['--target-pack', sdkPack, ...args] : [...args];
  const res = spawnSync(driver, full, {
    cwd,
    env: cliEnv(env),
    encoding: 'utf8',
    maxBuffer: 32 << 20,
  });
  return {
    status: res.status ?? -1,
    stdout: res.stdout || '',
    stderr: res.stderr || '',
    out: (res.stdout || '') + (res.stderr || ''),
  };
}

function runExe(exe, args = [], { cwd, env = {} } = {}) {
  const clean = { ...process.env };
  delete clean.TITAN_PATH;
  delete clean.TITAN_PATH_0_6;
  clean.TITAN_ROOT = sdk;
  clean.TITAN_PATH_0_7 = sdkPack;
  const res = spawnSync(exe, args, {
    cwd,
    env: { ...clean, ...env },
    encoding: 'utf8',
    maxBuffer: 32 << 20,
  });
  return {
    status: res.status ?? -1,
    stdout: res.stdout || '',
    stderr: res.stderr || '',
    out: (res.stdout || '') + (res.stderr || ''),
  };
}

function lineCount(report, sourcePath, lineNo) {
  let active = false;
  let total = null;
  const want = resolve(sourcePath).replace(/\\/g, '/');
  for (const row of report.split(/\r?\n/)) {
    const srcMatch = row.match(/^\s*[^:]+:\s*0:Source:(.*)$/);
    if (srcMatch) {
      active = resolve(srcMatch[1].trim()).replace(/\\/g, '/') === want;
      continue;
    }
    const lineMatch = row.match(/^\s*([^:]+):\s*(\d+):/);
    if (active && lineMatch && Number(lineMatch[2]) === lineNo) {
      const c = lineMatch[1].trim();
      const n = /^\d+$/.test(c) ? Number(c) : 0;
      total = (total ?? 0) + n;
    }
  }
  return total;
}

const cases = [
  [
    'cli.coverage.test_auto_selection_formats_resets_foreign_and_failures',
    async () => {
      const ws = join(workRoot, 'auto');
      write(join(ws, 'calc.titan'), PRODUCTION);
      write(join(ws, 'checks.titan'), CHECKS);
      write(join(ws, 'mixed.titan'), MIXED);
      const repDir = join(ws, 'report');

      // 1. Automatic selection excludes mixed and checks; retains zero-hit uncalled() line 5.
      let r = runCli(['-q', '--test', '--coverage', '--coverage-root', ws, '--coverage-output', repDir,
        '--coverage-format', 'html', '--coverage-format', 'lcov', '--coverage-format', 'cobertura',
        '-t', ws, 'checks'], { cwd: ws });
      assert.equal(r.status, 0, r.out);
      assert.ok(existsSync(join(ws, '.coverage/calc.o')));
      assert.ok(existsSync(join(ws, '.coverage/checks.o')));
      assert.ok(existsSync(repDir));

      let run = runExe(join(ws, 'checks'), [], { cwd: ws });
      assert.equal(run.status, 0, run.out);
      assert.match(run.stdout, /Titan executable lines: 2\/3 \(66\.7%\)/);
      assert.match(run.stdout, /Coverage report: .*coverage\.gcov/);
      const gcov = readFileSync(join(repDir, 'coverage.gcov'), 'utf8');
      assert.ok((lineCount(gcov, join(ws, 'calc.titan'), 2) ?? 0) > 0, gcov);
      assert.equal(lineCount(gcov, join(ws, 'calc.titan'), 5), 0, gcov);
      assert.ok((lineCount(gcov, join(ws, 'calc.titan'), 8) ?? 0) > 0, gcov);
      assert.equal(lineCount(gcov, join(ws, 'mixed.titan'), 2), null, 'mixed must be excluded');
      assert.equal(lineCount(gcov, join(ws, 'checks.titan'), 5), null, 'checks must be excluded');

      // Rich reports: LCOV (line-only, no FN/BR/,None), Cobertura XML, static HTML.
      const lcov = readFileSync(join(repDir, 'coverage.info'), 'utf8');
      assert.ok(lcov.includes('SF:calc.titan\n'), lcov);
      assert.ok(lcov.includes('DA:5,0\n'), lcov);
      assert.ok(!/\nFN/.test(lcov) && !/\nBR/.test(lcov) && !lcov.includes(',None'), lcov);
      assert.ok(!lcov.includes('mixed.titan') && !lcov.includes('checks.titan'), lcov);

      const xml = readFileSync(join(repDir, 'coverage.xml'), 'utf8');
      assert.ok(xml.includes('filename="calc.titan"'), xml);
      assert.ok(xml.includes('<line number="5" hits="0"/>'), xml);
      assert.ok(!xml.includes('mixed.titan'), xml);

      const html = readFileSync(join(repDir, 'coverage.html'), 'utf8');
      assert.ok(html.includes('Titan executable-line coverage'), html);
      assert.ok(html.includes('Executable lines'), html);
      assert.ok(!html.includes('class="listOfFunctions"') && !html.includes('>Branches<'), html);

      // 2. Direct re-execution starts fresh with zero stale counters.
      run = runExe(join(ws, 'checks'), ['-f', 'test_other'], { cwd: ws });
      assert.equal(run.status, 0, run.out);
      assert.match(run.stdout, /Titan executable lines: 1\/3 \(33\.3%\)/);
      let g = readFileSync(join(repDir, 'coverage.gcov'), 'utf8');
      assert.equal(lineCount(g, join(ws, 'calc.titan'), 2), 0, g);
      assert.equal(lineCount(g, join(ws, 'calc.titan'), 5), 0, g);
      assert.ok((lineCount(g, join(ws, 'calc.titan'), 8) ?? 0) > 0, g);

      run = runExe(join(ws, 'checks'), ['-f', 'test_twice'], { cwd: ws });
      assert.equal(run.status, 0, run.out);
      assert.match(run.stdout, /Titan executable lines: 1\/3 \(33\.3%\)/);
      g = readFileSync(join(repDir, 'coverage.gcov'), 'utf8');
      assert.ok((lineCount(g, join(ws, 'calc.titan'), 2) ?? 0) > 0, g);
      assert.equal(lineCount(g, join(ws, 'calc.titan'), 8), 0, g);

      // 3. Repeated glob union (execute and check both inclusion and test_* exclusion) & empty selection refusal.
      write(join(ws, 'extra.titan'), 'function bonus(n: integer): integer\n  return n + 3\nend\n');
      write(join(ws, 'checks_union.titan'), `local test = import "test"
local calc = import "calc"
local extra = import "extra"
local mixed = import "mixed"
function test_union(_c: test.Context)
  test.assert(calc.twice(21) == 42)
  test.assert(extra.bonus(4) == 7)
  test.assert(mixed.result() == 3)
end
`);
      const globRep1 = join(ws, 'glob-rep-1');
      r = runCli(['-q', '--test', '--coverage', '--coverage-module', 'ca?c', '--coverage-module', 'mix*',
        '--coverage-format', 'lcov', '--coverage-root', ws, '--coverage-output', globRep1, '-t', ws, 'checks_union'], { cwd: ws });
      assert.equal(r.status, 0, r.out);
      run = runExe(join(ws, 'checks_union'), [], { cwd: ws });
      assert.equal(run.status, 0, run.out);
      const gl1 = readFileSync(join(globRep1, 'coverage.info'), 'utf8');
      assert.ok(gl1.includes('SF:calc.titan\n'), gl1);
      assert.ok(gl1.includes('DA:2,1\n'), gl1);
      assert.ok(!gl1.includes('mixed.titan'), `test_* module mixed must stay excluded:\n${gl1}`);
      assert.ok(!gl1.includes('extra.titan'), `unselected extra must stay excluded:\n${gl1}`);

      const globRep2 = join(ws, 'glob-rep-2');
      r = runCli(['-q', '--test', '--coverage', '--coverage-module', 'ca?c', '--coverage-module', 'ext*',
        '--coverage-format', 'lcov', '--coverage-root', ws, '--coverage-output', globRep2, '-t', ws, 'checks_union'], { cwd: ws });
      assert.equal(r.status, 0, r.out);
      run = runExe(join(ws, 'checks_union'), [], { cwd: ws });
      assert.equal(run.status, 0, run.out);
      const gl2 = readFileSync(join(globRep2, 'coverage.info'), 'utf8');
      assert.ok(gl2.includes('SF:calc.titan\n') && gl2.includes('SF:extra.titan\n'), gl2);
      assert.ok(!gl2.includes('mixed.titan'), gl2);

      r = runCli(['-q', '--test', '--coverage', '--coverage-module', 'absent.*',
        '--coverage-output', repDir, '-t', ws, 'checks'], { cwd: ws });
      assert.notEqual(r.status, 0);
      assert.match(r.out, /coverage selection is empty/);

      // 4. Foreign elseif & repeat..until decision line attribution.
      const fws = join(workRoot, 'foreign-dec');
      write(join(fws, 'calc.titan'), `foreign function decisions(input: int): int
  if input == 1 then
    return 10
  elseif input == 2 then
    return 20
  end
  repeat
    input = input - 1
  until input == 0
  return input
end
function choose(input: integer): integer
  return decisions(input)
end
`);
      write(join(fws, 'checks.titan'), `local test = import "test"
local calc = import "calc"
function test_early(_context: test.Context)
  test.assert(calc.choose(1) == 10)
end
function test_later(_context: test.Context)
  test.assert(calc.choose(2) == 20)
  test.assert(calc.choose(3) == 0)
end
`);
      const frep = join(fws, 'rep');
      r = runCli(['-q', '--test', '--coverage', '--coverage-module', 'calc', '--coverage-output', frep,
        '-t', fws, 'checks'], { cwd: fws });
      assert.equal(r.status, 0, r.out);
      for (const tc of [
        { filter: 'test_early', covered: [2, 3, 13], zero: [4, 5, 8, 9, 10] },
        { filter: 'test_later', covered: [2, 4, 5, 8, 9, 10, 13], zero: [3] },
      ]) {
        run = runExe(join(fws, 'checks'), ['-f', tc.filter], { cwd: fws });
        assert.equal(run.status, 0, run.out);
        assert.ok(run.stdout.includes(`Titan executable lines: ${tc.covered.length}/8`), run.stdout);
        const fg = readFileSync(join(frep, 'coverage.gcov'), 'utf8');
        for (const ln of tc.covered) assert.ok((lineCount(fg, join(fws, 'calc.titan'), ln) ?? 0) > 0, `expected hit line ${ln}:\n${fg}`);
        for (const ln of tc.zero) assert.equal(lineCount(fg, join(fws, 'calc.titan'), ln), 0, `expected zero line ${ln}:\n${fg}`);
      }

      // 5. Failing tests stay failed without producing a success report.
      const failWs = join(workRoot, 'fail-case');
      write(join(failWs, 'calc.titan'), PRODUCTION);
      write(join(failWs, 'checks.titan'), CHECKS.replace('== 42', '== 41'));
      write(join(failWs, 'mixed.titan'), MIXED);
      const failRep = join(failWs, 'rep');
      r = runCli(['-q', '--test', '--coverage', '--coverage-module', 'calc', '--coverage-output', failRep,
        '-t', failWs, 'checks'], { cwd: failWs });
      assert.equal(r.status, 0, r.out);
      run = runExe(join(failWs, 'checks'), ['-f', 'test_twice'], { cwd: failWs });
      assert.notEqual(run.status, 0);
      assert.match(run.out, /FAILED/);
      assert.ok(!existsSync(join(failRep, 'coverage.gcov')), 'failed test must not emit coverage.gcov');

      // 6. Unwritable report dir returns non-zero with clear error diagnostic.
      const roRep = join(ws, 'ro-rep');
      r = runCli(['-q', '--test', '--coverage', '--coverage-module', 'calc', '--coverage-output', roRep,
        '-t', ws, 'checks'], { cwd: ws });
      assert.equal(r.status, 0, r.out);
      chmodSync(roRep, 0o555);
      try {
        run = runExe(join(ws, 'checks'), ['-f', 'test_twice'], { cwd: ws });
        assert.notEqual(run.status, 0);
        assert.match(run.stderr, /coverage:.*coverage\.gcov/);
      } finally {
        chmodSync(roRep, 0o755);
      }

      // 7. Rich-report write failure after basic report preserves coverage.gcov + diagnostics (coverage_runtime_spec:127).
      const richFailRep = join(ws, 'rich-fail-rep');
      mkdirSync(join(richFailRep, 'coverage.xml'), { recursive: true });
      r = runCli(['-q', '--test', '--coverage', '--coverage-module', 'calc',
        '--coverage-format', 'lcov', '--coverage-format', 'cobertura',
        '--coverage-root', ws, '--coverage-output', richFailRep, '-t', ws, 'checks'], { cwd: ws });
      assert.equal(r.status, 0, r.out);
      run = runExe(join(ws, 'checks'), ['-f', 'test_twice'], { cwd: ws });
      assert.notEqual(run.status, 0);
      assert.match(run.stderr, /coverage:.*coverage\.xml/);
      assert.ok(existsSync(join(richFailRep, 'coverage.gcov')), 'basic coverage.gcov must be retained on rich write failure');
      assert.ok((lineCount(readFileSync(join(richFailRep, 'coverage.gcov'), 'utf8'), join(ws, 'calc.titan'), 2) ?? 0) > 0);
      assert.ok(existsSync(join(richFailRep, 'coverage.info')), 'prior coverage.info must be retained');

      // 8. Live single-implementation XML/HTML/LCOV/gcov escaping on special-char path + source + --no-uv-bootstrap!
      const escWs = join(workRoot, 'esc-live');
      const trickyRel = 'q"a<1>&2\'dir';
      const trickyTree = join(escWs, trickyRel);
      const trickyFile = join(trickyTree, 'esc_mod.titan');
      write(trickyFile, `function cmp(a: integer, b: integer): boolean
  -- keep <>&"' in source line below
  return (a < b and b > 0) or ("a&b'c" == "x")
end
function cold(): integer
  return 0
end
`);
      write(join(trickyTree, 'esc_checks.titan'), `local test = import "test"
local esc_mod = import "esc_mod"
function test_esc(_c: test.Context)
  test.assert(esc_mod.cmp(1, 2))
end
`);
      const escRep = join(escWs, 'rep');
      r = runCli(['-q', '--test', '--no-uv-bootstrap', '--coverage', '--coverage-module', 'esc_mod',
        '--coverage-format', 'lcov', '--coverage-format', 'cobertura', '--coverage-format', 'html',
        '--coverage-root', escWs, '--coverage-output', escRep, '-t', trickyTree, 'esc_checks'], { cwd: escWs });
      assert.equal(r.status, 0, r.out);
      run = runExe(join(escWs, 'esc_checks'), [], { cwd: escWs });
      assert.equal(run.status, 0, run.out);
      assert.match(run.stdout, /Titan executable lines: 1\/2 \(50\.0%\)/);
      const escLcov = readFileSync(join(escRep, 'coverage.info'), 'utf8');
      assert.equal(escLcov, `TN:\nSF:${trickyRel}/esc_mod.titan\nDA:3,1\nDA:6,0\nLF:2\nLH:1\nend_of_record\n`);
      const escXml = readFileSync(join(escRep, 'coverage.xml'), 'utf8');
      assert.ok(escXml.includes('filename="q&quot;a&lt;1&gt;&amp;2&apos;dir/esc_mod.titan"'), escXml);
      assert.ok(escXml.includes('<line number="3" hits="1"/>') && escXml.includes('<line number="6" hits="0"/>'), escXml);
      const escHtml = readFileSync(join(escRep, 'coverage.html'), 'utf8');
      assert.ok(escHtml.includes('q&quot;a&lt;1&gt;&amp;2&apos;dir/esc_mod.titan'), escHtml);
      assert.ok(escHtml.includes('(a &lt; b and b &gt; 0) or (&quot;a&amp;b&apos;c&quot; == &quot;x&quot;)'), escHtml);
    },
  ],

  [
    'cli.coverage.test_output_isolation_variants_installed_sdk_incremental_and_library_refusal',
    async () => {
      // 1. Output tree isolation (with spaces) & default <out>/.coverage/report.
      const ws = join(workRoot, 'iso');
      write(join(ws, 'calc.titan'), PRODUCTION);
      write(join(ws, 'checks.titan'), CHECKS);
      write(join(ws, 'mixed.titan'), MIXED);
      const outNested = join(ws, 'build output/nested');
      let r = runCli(['-q', '--test', '--coverage', '--coverage-root', ws, '-o', outNested, '-t', ws, 'checks'], { cwd: ws });
      assert.equal(r.status, 0, r.out);
      assert.ok(existsSync(join(outNested, '.coverage/calc.o')));
      assert.ok(!existsSync(join(ws, '.coverage')));
      let run = runExe(join(outNested, 'checks'), [], { cwd: ws });
      assert.equal(run.status, 0, run.out);
      const nestedGcov = readFileSync(join(outNested, '.coverage/report/coverage.gcov'), 'utf8');
      assert.ok((lineCount(nestedGcov, join(ws, 'calc.titan'), 2) ?? 0) > 0, nestedGcov);

      // 2. Target variants (flat/folder x beside-sources/under --output): logical stems + selected variant reported.
      for (const folder of [false, true]) {
        for (const relocated of [false, true]) {
          const vws = join(workRoot, `var-${folder ? 'f' : 'p'}-${relocated ? 'o' : 's'}`);
          const base = folder ? join(vws, 'calc/calc') : join(vws, 'calc');
          const selected = `${base}.linux.titan`;
          write(selected, PRODUCTION);
          write(`${base}.browser.titan`, 'foreign import "missing-inactive.h"\n');
          write(join(vws, 'checks.titan'), CHECKS);
          write(join(vws, 'mixed.titan'), MIXED);
          const vout = relocated ? join(vws, 'build') : vws;
          const vrep = join(vws, 'rep');
          const args = ['-q', '--test', '--coverage', '--coverage-module', 'calc', '--coverage-output', vrep, '-t', vws];
          if (relocated) args.push('-o', vout);
          args.push('checks');
          r = runCli(args, { cwd: vws });
          assert.equal(r.status, 0, r.out);
          const stem = join(vout, folder ? 'calc/.coverage/calc' : '.coverage/calc');
          assert.ok(existsSync(`${stem}.o`), `missing ${stem}.o`);
          assert.ok(!existsSync(`${stem}.linux.o`), `must not create ${stem}.linux.o`);
          run = runExe(join(vout, 'checks'), [], { cwd: vws });
          assert.equal(run.status, 0, run.out);
          const vg = readFileSync(join(vrep, 'coverage.gcov'), 'utf8');
          assert.ok((lineCount(vg, selected, 2) ?? 0) > 0, vg);
        }
      }

      // 3. Installed source exclusion by default and explicit inclusion with incremental reuse + clean SDK prefix.
      const iws = join(workRoot, 'installed');
      const fakeSdk = join(iws, 'sdk');
      const fakeLib = join(fakeSdk, 'lib/titan/0.7');
      mkdirSync(fakeLib, { recursive: true });
      cpSync(sdkPack, fakeLib, { recursive: true, dereference: true });
      const installedSrc = join(fakeLib, 'sdk_cov.titan');
      write(installedSrc, 'function double(n: integer): integer\n  return n * 2\nend\n');
      write(join(iws, 'calc.titan'), 'local sdk = import "sdk_cov"\nfunction answer(): integer\n  return sdk.double(21)\nend\n');
      write(join(iws, 'checks.titan'), 'local test = import "test"\nlocal calc = import "calc"\nfunction test_answer(_c: test.Context)\n  test.assert(calc.answer() == 42)\nend\n');
      const ibuild = join(iws, 'build');
      const irep = join(iws, 'rep');

      // Stage an isolated SDK root copying host lib/titan/0.6 (when present) and the 0.7 validation pack for installed source lookup.
      const instRoot = join(iws, 'host-sdk');
      mkdirSync(join(instRoot, 'lib/titan'), { recursive: true });
      const host06 = join(hostRoot, 'lib/titan/0.6');
      const hasHost06 = existsSync(host06);
      if (hasHost06) cpSync(host06, join(instRoot, 'lib/titan/0.6'), { recursive: true });
      cpSync(fakeLib, join(instRoot, 'lib/titan/0.7'), { recursive: true });
      const instSrcInRoot = join(instRoot, 'lib/titan/0.7/sdk_cov.titan');
      const runWithInst = (extra) => spawnSync(driver, [
        '--target-pack', join(instRoot, 'lib/titan/0.7'), '--test', '--coverage', '-v', '-o', ibuild, '--incremental',
        '--coverage-output', irep, '-t', iws, ...extra, 'checks',
      ], {
        cwd: iws,
        env: cliEnv({ TITAN_ROOT: instRoot, ...(hasHost06 ? { TITAN_PATH_0_6: host06 } : {}), TITAN_PATH_0_7: join(instRoot, 'lib/titan/0.7') }),
        encoding: 'utf8',
        maxBuffer: 32 << 20,
      });

      let ir = runWithInst([]);
      assert.equal(ir.status, 0, ir.stdout + ir.stderr);
      run = runExe(join(ibuild, 'checks'), [], { cwd: iws });
      assert.equal(run.status, 0, run.out);
      assert.match(run.stdout, /Titan executable lines: 1\/1/);
      assert.equal(lineCount(readFileSync(join(irep, 'coverage.gcov'), 'utf8'), instSrcInRoot, 2), null);

      ir = runWithInst(['--coverage-module', 'calc', '--coverage-module', 'sdk_cov']);
      assert.equal(ir.status, 0, ir.stdout + ir.stderr);
      run = runExe(join(ibuild, 'checks'), [], { cwd: iws });
      assert.equal(run.status, 0, run.out);
      assert.match(run.stdout, /Titan executable lines: 2\/2/);
      assert.ok((lineCount(readFileSync(join(irep, 'coverage.gcov'), 'utf8'), instSrcInRoot, 2) ?? 0) > 0);
      assert.ok(existsSync(join(ibuild, '.coverage/sdk_cov.o')));
      assert.ok(!existsSync(join(instRoot, 'lib/titan/0.7/.coverage')));

      ir = runWithInst(['--coverage-module', 'calc', '--coverage-module', 'sdk_cov']);
      assert.equal(ir.status, 0, ir.stdout + ir.stderr);
      assert.match(ir.stderr, /reused sdk_cov/);

      // 4. Incremental -c reuse, selective rebuild on --coverage-module switch, and release/coverage separation.
      const inc = join(workRoot, 'inc');
      write(join(inc, 'calc.titan'), PRODUCTION);
      write(join(inc, 'helper.titan'), 'foreign function raw(): int\n  return 11\nend\n');
      write(join(inc, 'mixed.titan'), MIXED);
      write(join(inc, 'checks.titan'),
        'local helper = import "helper.titan"\n' +
        CHECKS.replace('test.assert(calc.twice(21) == 42)',
          'test.assert(calc.twice(21) == 42)\n  test.assert(helper.raw() == 11)'));
      const incRep = join(inc, 'rep');

      // -c coverage object reused verbatim (-v reused calc) by executable build and executed live before switching.
      r = runCli(['-q', '--coverage', '--incremental', '-c', '-t', inc, 'calc'], { cwd: inc });
      assert.equal(r.status, 0, r.out);
      const calcCovObj = readFileSync(join(inc, '.coverage/calc.o'));
      r = runCli(['-v', '--test', '--coverage', '--incremental', '--coverage-module', 'calc',
        '--coverage-output', incRep, '-t', inc, 'checks'], { cwd: inc });
      assert.equal(r.status, 0, r.out);
      assert.match(r.stderr, /reused calc/, `expected -v reused calc, got:\n${r.stderr}`);
      assert.ok(calcCovObj.equals(readFileSync(join(inc, '.coverage/calc.o'))), '-c coverage .o must be reused');
      run = runExe(join(inc, 'checks'), ['-f', 'test_twice'], { cwd: inc });
      assert.equal(run.status, 0, run.out);
      assert.match(run.stdout, /Titan executable lines: 1\/3 \(33\.3%\)/);
      assert.ok((lineCount(readFileSync(join(incRep, 'coverage.gcov'), 'utf8'), join(inc, 'calc.titan'), 2) ?? 0) > 0);
      const checksCovObj = readFileSync(join(inc, '.coverage/checks.o'));
      const helperUnmeasured = readFileSync(join(inc, '.coverage/helper.o'));

      // Switching --coverage-module calc -> helper rebuilds calc & helper, reuses checks byte-for-byte!
      r = runCli(['-q', '--test', '--coverage', '--incremental', '--coverage-module', 'helper',
        '--coverage-output', incRep, '-t', inc, 'checks'], { cwd: inc });
      assert.equal(r.status, 0, r.out);
      assert.ok(checksCovObj.equals(readFileSync(join(inc, '.coverage/checks.o'))), 'checks.o must stay identical');
      assert.ok(!calcCovObj.equals(readFileSync(join(inc, '.coverage/calc.o'))), 'calc.o must rebuild unmeasured');
      assert.ok(!helperUnmeasured.equals(readFileSync(join(inc, '.coverage/helper.o'))), 'helper.o must rebuild measured');
      run = runExe(join(inc, 'checks'), ['-f', 'test_twice'], { cwd: inc });
      assert.equal(run.status, 0, run.out);
      let ig = readFileSync(join(incRep, 'coverage.gcov'), 'utf8');
      assert.ok((lineCount(ig, join(inc, 'helper.titan'), 2) ?? 0) > 0, ig);
      assert.equal(lineCount(ig, join(inc, 'calc.titan'), 2), null, ig);

      // Switching back helper -> calc restores calc measurement.
      r = runCli(['-q', '--test', '--coverage', '--incremental', '--coverage-module', 'calc',
        '--coverage-output', incRep, '-t', inc, 'checks'], { cwd: inc });
      assert.equal(r.status, 0, r.out);
      run = runExe(join(inc, 'checks'), ['-f', 'test_twice'], { cwd: inc });
      assert.equal(run.status, 0, run.out);
      ig = readFileSync(join(incRep, 'coverage.gcov'), 'utf8');
      assert.ok((lineCount(ig, join(inc, 'calc.titan'), 2) ?? 0) > 0, ig);

      // Ordinary build stays separate from .coverage/calc.o.
      r = runCli(['-q', '-c', '-t', inc, 'calc'], { cwd: inc });
      assert.equal(r.status, 0, r.out);
      const ordObj = readFileSync(join(inc, 'calc.o'));
      const covObj = readFileSync(join(inc, '.coverage/calc.o'));
      assert.ok(!ordObj.equals(covObj), 'ordinary and coverage .o must differ');
      rmSync(join(inc, 'calc.o'));
      write(join(inc, 'release.titan'), 'local calc = import "calc"\nfunction main(_args: {string}): integer\n  return calc.twice(21) - 42\nend\n');
      r = runCli(['-q', '--incremental', '-t', inc, 'release'], { cwd: inc });
      assert.equal(r.status, 0, r.out);
      assert.ok(covObj.equals(readFileSync(join(inc, '.coverage/calc.o'))));
      assert.ok(!covObj.equals(readFileSync(join(inc, 'calc.o'))));
      run = runExe(join(inc, 'release'), [], { cwd: inc });
      assert.equal(run.status, 0, run.out);

      // 5. Library build refusal preserves ordinary provider byte-for-byte.
      const libWs = join(workRoot, 'lib-refuse');
      write(join(libWs, 'calc.titan'), PRODUCTION);
      r = runCli(['-q', '--coverage', '-t', libWs, 'calc'], { cwd: libWs });
      assert.notEqual(r.status, 0);
      assert.match(r.out, /--coverage requires a test or standalone executable; use -c for coverage objects/);
      assert.ok(!existsSync(join(libWs, 'calc.so')) && !existsSync(join(libWs, 'calc.a')));
      r = runCli(['-q', '-t', libWs, 'calc'], { cwd: libWs });
      assert.equal(r.status, 0, r.out);
      const origSo = readFileSync(join(libWs, 'calc.so'));
      const origA = readFileSync(join(libWs, 'calc.a'));
      r = runCli(['-q', '--coverage', '-t', libWs, 'calc'], { cwd: libWs });
      assert.notEqual(r.status, 0);
      assert.match(r.out, /--coverage requires a test or standalone executable/);
      assert.ok(origSo.equals(readFileSync(join(libWs, 'calc.so'))));
      assert.ok(origA.equals(readFileSync(join(libWs, 'calc.a'))));
    },
  ],

  [
    'cli.coverage.test_standalone_main_multithread_relaxed_atomics_and_browser_refusal',
    async () => {
      // 1. Standalone --coverage main + 4 concurrent titan.thread workers x 10,000 hits = exact 40,000!
      const tws = join(workRoot, 'atomic');
      write(join(tws, 'hot.titan'), `function bump(n: integer): integer
  local acc = 0
  for i = 1, n do
    acc = acc + 1
  end
  return acc
end
function untouched(): integer
  return -1
end
`);
      write(join(tws, 'app.titan'), `local thread = import "titan.thread"
local hot = import "hot"
local lua = import "titan.lua"
function main(_args: {string}): integer
  -- Verify in-process relaxed-atomic reset() zeroes prior hits cleanly.
  local warmup = hot.bump(5)
  if warmup ~= 5 then return 2 end
  const readers: {integer: function(boolean?): value} = lua.require("titan:coverage/native")
  local ri = 1
  while true do
    const rd? = readers[ri]
    if not rd then break end
    rd(true)
    ri = ri + 1
  end
  local workers: {thread.Thread<|integer|>} = {}
  for w = 1, 4 do
    workers[w] = thread.spawn<|integer|>(function(): integer
      return hot.bump(10000)
    end)
  end
  for w = 1, 4 do
    case workers[w]:join()
    when succeeded(sum) then if sum ~= 10000 then return 3 end
    else return 4 end
  end
  return 0
end
`);
      const trep = join(tws, 'rep');
      const tout = join(tws, 'out');
      // First verify --emit-llvm produces genuine monotonic atomicrmw / atomic load / atomic store.
      let r = runCli(['-q', '--coverage', '--coverage-module', 'hot', '--emit-llvm', '-c', '-o', tout, '-t', tws, 'hot'], { cwd: tws });
      assert.equal(r.status, 0, r.out);
      const ir = readFileSync(join(tout, '.coverage/hot.ll'), 'utf8');
      assert.match(ir, /atomicrmw add ptr.*i64 1 monotonic, align 8/);
      assert.match(ir, /load atomic i64, ptr.*monotonic, align 8/);
      assert.match(ir, /store atomic i64 0, ptr.*monotonic, align 8/);

      // Compile & run standalone --coverage app (inferred executable out/app).
      r = runCli(['-q', '--coverage', '--coverage-module', 'hot', '--coverage-output', trep,
        '--coverage-format', 'lcov', '-o', tout, '-t', tws, 'app'], { cwd: tws });
      assert.equal(r.status, 0, r.out);
      assert.ok(existsSync(join(tout, 'app')), 'inferred standalone coverage executable must be out/app');
      const run = runExe(join(tout, 'app'), [], { cwd: tws });
      assert.equal(run.status, 0, run.out);
      assert.match(run.stdout, /Titan executable lines: 4\/5 \(80\.0%\)/);
      const g = readFileSync(join(trep, 'coverage.gcov'), 'utf8');
      // Line 4 (`acc = acc + 1`) executed 4 threads * 10,000 iterations = EXACTLY 40000 after reset()!
      assert.equal(lineCount(g, join(tws, 'hot.titan'), 4), 40000, `atomic counter lost increments!\n${g}`);
      // Line 2 (`local acc = 0`) executed exactly 4 times after reset() (warmup 1x was zeroed!).
      assert.equal(lineCount(g, join(tws, 'hot.titan'), 2), 4, `atomic reset failed!\n${g}`);
      // Line 9 (`return -1` in untouched()) stayed 0.
      assert.equal(lineCount(g, join(tws, 'hot.titan'), 9), 0, g);

      // 2. Reject browser coverage BEFORE tool discovery across all 8 (CLI/env x objects/library/tests/C-only) cells!
      const bws = join(workRoot, 'browser-refuse');
      write(join(bws, 'never_compiled.c'), 'int x(void) { return 0; }\n');
      for (const selection of ['CLI', 'environment']) {
        for (const mode of ['objects', 'library', 'tests', 'C-only']) {
          const bout = join(bws, `out-${selection}-${mode}`);
          const args = ['-q', '--coverage', '--output', bout];
          if (selection === 'CLI') args.push('--target=browser');
          if (mode === 'objects' || mode === 'C-only') args.push('-c');
          else if (mode === 'tests') args.push('--test');
          if (mode === 'C-only') args.push('--c-source', join(bws, 'never_compiled.c'));
          else args.push('never_compiled');
          const br = runCli(args, {
            cwd: bws,
            usePack: false,
            env: {
              TITAN_TARGET: selection === 'environment' ? 'browser' : '',
              WASI_SDK_PATH: '/nonexistent-wasi-sdk',
              TITAN_CLANG: '/nonexistent-clang',
              TITAN_LLVM_WORKER: '/nonexistent-llvm-worker',
              TITAN_TARGET_PACK: '/nonexistent-pack/target.tpk',
            },
          });
          assert.equal(br.status, 1, `expected status 1 for ${selection}/${mode}: ${br.out}`);
          assert.ok(br.out.includes('--coverage is not supported for --target browser'),
            `wrong diagnostic for ${selection}/${mode}: ${br.out}`);
          assert.ok(!br.out.includes('stack traceback'), br.out);
          assert.ok(!existsSync(join(bout, '.titan-target')), `must not write .titan-target for ${selection}/${mode}`);
        }
      }

      // 3. Reject --lint + --coverage and coverage sub-options without --coverage.
      const lintConflict = runCli(['--lint', '--coverage', 'hot'], { cwd: tws, usePack: false });
      assert.equal(lintConflict.status, 1, lintConflict.out);
      assert.match(lintConflict.out, /--lint cannot be combined with --coverage/);
      const subOnly = runCli(['--coverage-module', 'hot', 'hot'], { cwd: tws, usePack: false });
      assert.equal(subOnly.status, 1, subOnly.out);
      assert.match(subOnly.out, /coverage options require --coverage/);

      // 4. B3: Copied local foreign helper called via explicit .titan source import attributes strictly to owner!
      const lws = join(workRoot, 'cov-local');
      write(join(lws, 'owner.titan'), `local foreign function helper(x: int): int
  return x + 1
end
function untouched(): integer
  return 0
end
`);
      write(join(lws, 'client.titan'), `local owner = import "owner.titan"
function run_client(n: integer): integer
  return owner.helper(n as foreign int) as integer
end
`);
      write(join(lws, 'entry.titan'), `local client = import "client"
function main(_args: {string}): integer
  return client.run_client(41) - 42
end
`);
      write(join(lws, 'checks.titan'), `local test = import "test"
local client = import "client"
function test_local_foreign(_c: test.Context)
  test.assert(client.run_client(41) == 42)
end
`);
      for (const target of ['entry', 'checks']) {
        const extraFlags = target === 'checks' ? ['--test'] : [];
        for (const sel of ['owner', 'client', '*']) {
          const lrep = join(lws, `rep-${target}-${sel === '*' ? 'all' : sel}`);
          const lout = join(lws, 'out');
          const lr = runCli(['-q', '--coverage', '--coverage-format', 'lcov', '--incremental',
            '--coverage-module', sel, ...extraFlags, '--coverage-root', lws, '--coverage-output', lrep,
            '-o', lout, '-t', lws, target], { cwd: lws });
          assert.equal(lr.status, 0, `cov-local ${target}/${sel}: ${lr.out}`);
          const lrun = runExe(join(lout, target), [], { cwd: lws });
          assert.equal(lrun.status, 0, `cov-local run ${target}/${sel}: ${lrun.out}`);
          const linfo = readFileSync(join(lrep, 'coverage.info'), 'utf8');
          if (sel === 'owner') {
            assert.ok(linfo.includes('SF:owner.titan\nDA:2,1\nDA:5,0\nLF:2\nLH:1\n'), `owner miss ${target}:\n${linfo}`);
            assert.ok(!linfo.includes('SF:client.titan'), linfo);
          } else if (sel === 'client') {
            assert.ok(linfo.includes('SF:client.titan\nDA:3,1\nLF:1\nLH:1\n'), `client miss ${target}:\n${linfo}`);
            assert.ok(!linfo.includes('SF:owner.titan'), `client must not absorb owner.titan:\n${linfo}`);
          } else {
            assert.ok(linfo.includes('SF:owner.titan\nDA:2,1\nDA:5,0\nLF:2\nLH:1\n'), `all owner miss ${target}:\n${linfo}`);
            assert.ok(linfo.includes('SF:client.titan\nDA:3,1\nLF:1\nLH:1\n'), `all client miss ${target}:\n${linfo}`);
          }
        }
      }

      // 5. B4 + B5: User module named __titan_coverage_native + --coverage-output . -o measured sibling exe!
      const cws = join(workRoot, 'cov-collision');
      write(join(cws, '__titan_coverage_native.titan'), `function bump(n: integer): integer
  return n + 1
end
`);
      write(join(cws, 'entry.titan'), `local m = import "__titan_coverage_native"
function main(_args: {string}): integer
  return m.bump(41) - 42
end
`);
      const cr = runCli(['-q', '--coverage', '--coverage-output', '.', '--coverage-format', 'lcov',
        '--coverage-root', cws, '-o', 'measured', '-t', '.', 'entry'], { cwd: cws });
      assert.equal(cr.status, 0, `cov-collision build: ${cr.out}`);
      const crun = runExe(join(cws, 'measured/entry'), [], { cwd: cws });
      assert.equal(crun.status, 0, `cov-collision run: ${crun.out}`);
      const cinfo = readFileSync(join(cws, 'coverage.info'), 'utf8');
      assert.ok(cinfo.includes('SF:__titan_coverage_native.titan\nDA:2,1\n'), cinfo);
      assert.ok(cinfo.includes('SF:entry.titan\nDA:3,1\n'), cinfo);

      // Direct report-file and directory-as-file collisions remain refused before compile.
      const ov1 = runCli(['-q', '--coverage', '--coverage-output', 'overlap', '--coverage-format', 'lcov',
        '--exe', 'overlap/coverage.info', '-t', '.', 'entry'], { cwd: cws });
      assert.notEqual(ov1.status, 0);
      assert.match(ov1.out, /overlaps coverage output/);
      const ov2 = runCli(['-q', '--coverage', '--coverage-output', 'overlap/sub',
        '--exe', 'overlap', '-t', '.', 'entry'], { cwd: cws });
      assert.notEqual(ov2.status, 0);
      assert.match(ov2.out, /overlaps coverage output/);

      // R3 B4: existing symlink and hardlink aliases from selected report leaf to the executable are refused pre-compile.
      const repAlias = join(cws, 'rep-alias');
      mkdirSync(repAlias, { recursive: true });
      symlinkSync('../measured/entry', join(repAlias, 'coverage.info'));
      const ovSym = runCli(['-q', '--coverage', '--coverage-output', 'rep-alias', '--coverage-format', 'lcov',
        '-o', 'measured', '-t', '.', 'entry'], { cwd: cws });
      assert.notEqual(ovSym.status, 0, `symlink report leaf must fail pre-compile: ${ovSym.out}`);
      assert.match(ovSym.out, /symlink|overlaps coverage output/);

      // Dangling symlink report leaf is also refused pre-compile before destination exists.
      const repDang = join(cws, 'rep-dangling');
      mkdirSync(repDang, { recursive: true });
      symlinkSync('../fresh-out/entry', join(repDang, 'coverage.info'));
      const ovDang = runCli(['-q', '--coverage', '--coverage-output', 'rep-dangling', '--coverage-format', 'lcov',
        '-o', 'fresh-out', '-t', '.', 'entry'], { cwd: cws });
      assert.notEqual(ovDang.status, 0, `dangling symlink report leaf must fail pre-compile: ${ovDang.out}`);
      assert.match(ovDang.out, /symlink|overlaps coverage output/);

      // Hardlink alias from selected report leaf to existing destination executable is refused pre-compile.
      const repHard = join(cws, 'rep-hardlink');
      mkdirSync(repHard, { recursive: true });
      linkSync(join(cws, 'measured/entry'), join(repHard, 'coverage.info'));
      const ovHard = runCli(['-q', '--coverage', '--coverage-output', 'rep-hardlink', '--coverage-format', 'lcov',
        '-o', 'measured', '-t', '.', 'entry'], { cwd: cws });
      assert.notEqual(ovHard.status, 0, `hardlink report leaf must fail pre-compile: ${ovHard.out}`);
      assert.match(ovHard.out, /overlaps coverage output/);
    },
  ],
];

function makeWritable(dir) {
  if (!existsSync(dir)) return;
  chmodSync(dir, 0o700);
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) continue;
    const p = join(dir, entry.name);
    if (entry.isDirectory()) makeWritable(p);
    else chmodSync(p, 0o600);
  }
}

try {
  await runCases(join(outDir, 'coverage-cli.log'), cases);
  console.log('PASS: M6 Native Source Coverage CLI & atomic runtime regressions');
} finally {
  makeWritable(workRoot);
  rmSync(workRoot, { recursive: true, force: true });
}
