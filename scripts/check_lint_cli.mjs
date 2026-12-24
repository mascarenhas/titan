// End-to-end analysis without an emitter, linker, output directory or tool
// search path. The actual CLI must keep compiler errors out of lint reports.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { runCases } from './compiler_cases.mjs';

const [out, executable, linux, browser, query, worker] = process.argv.slice(2);
assert(worker, 'usage: check_lint_cli.mjs OUT DRIVER LINUX_PACK WASM_PACK QUERY_WORKER LLVM_WORKER');
const cli = resolve(executable);
mkdirSync(out, { recursive: true });
const root = mkdtempSync(join(resolve(out), 'lint smoke '));
const empty = join(root, 'no tool can run');
const host06 = process.env.TITAN_ROOT ? join(process.env.TITAN_ROOT, 'lib/titan/0.6') : '';
const env = { PATH: empty, TITAN_ROOT: root, ...(host06 && existsSync(host06) ? { TITAN_PATH_0_6: host06 } : {}),
  TITAN_LLVM_WORKER: empty, TITAN_CLANG_WORKER: empty, TITAN_CLANG: empty };
const text = (file, source) => writeFileSync(join(root, file), source);
const clang = join(execFileSync('llvm-config', ['--bindir'], { encoding: 'utf8' }).trim(), 'clang');
const foreign = { ...env, TITAN_CLANG: clang, TITAN_CLANG_WORKER: resolve(query),
  TITAN_CLANG_RESOURCES: execFileSync(clang, ['-print-resource-dir'], { encoding: 'utf8' }).trim() };
for (const dir of ['src/ui', 'src/specs/checks_test', 'src/ignored', 'src/nested/titan', 'src/app/tests', 'other/specs', 'include']) {
  mkdirSync(join(root, dir), { recursive: true });
}
text('src/ui/ui.titan', 'local dep=import "dep"\nfunction answer():integer return dep.val() end\n');
text('src/ui/panel.titan', 'function panel()\n  local unused = 5\nend\n');
text('src/dep.titan', 'function val():integer local internal=0 return 40 end\n');
text('src/quiet.titan', 'function read():integer\n local x=2\n return x end');
text('src/invalid.titan', 'function wrong():integer return "bad" end');
const warning = 'function f(): integer\n  local unused = 1\n  return 2\nend\n';
text('src/report.titan', warning);
text('src/allowed.titan', warning.replace(' = 1', ' = 1 -- titan-lint: allow(unused-local-binding): kept for the test'));
text('src/bad.titan', 'function f(): integer\n  return 2 -- titan-lint: allow(all)\nend\n');
text('src/app/app.titan', 'foreign import "lint_fixture.h"\nfunction width():integer return foreign lint_fixture_t.sizeof as integer end');
text('src/app/tests/one_test.titan', warning);
text('src/app/tests/two_test.titan', warning);
text('src/suppress.titan', 'function quiet()\n-- titan-lint: allow(unused-local-binding)\nlocal dead=2 end');
text('src/bad_allow.titan', '-- titan-lint: allow(misspelled)\nfunction f() end');
text('src/specs/checks_test/checks_test.titan', 'function nested() local dead=2 end');
text('src/specs/checks_test/contributor_test.titan', 'function nested_other() end');
text('src/specs/one_test.linux.titan', 'function leaf() local dead=2 end');
text('src/specs/one_test.browser.titan', 'function leaf() end');
text('src/specs/ignored.titan', 'not a program');
text('src/specs/.debug_test.titan', 'not a program');
text('src/ignored/two_test.titan', 'function unrelated() local ignored=2 end');
text('other/specs/one_test.titan', 'function shadow() end');
text('src/nested/titan/library_test.titan', 'function leaf() local dead=1 end');
text('include/lint_fixture.h', '#ifdef LINT_FIXTURE\ntypedef int lint_fixture_t;\n#endif\n');
text('src/foreign_size.titan', 'foreign import "lint_fixture.h"\nfunction width():integer return foreign lint_fixture_t.sizeof as integer end');
if (process.platform !== 'win32') {
  symlinkSync('.', join(root, 'src/specs/ring'), 'dir');
  symlinkSync('src/specs', join(root, 'test-alias'), 'dir');
}
const metadata = readdirSync(root, { recursive: true }).sort();
function run(pack, status, args, lint = true, environment = env) {
  const child = spawnSync(cli, ['--target-pack', resolve(pack), '-t', 'src', ...(lint ? ['--lint'] : []), ...args],
    { cwd: root, env: environment, encoding: 'utf8' });
  if (child.error) throw child.error;
  assert.equal(child.status, status, `${args.join(' ')}: ${child.stderr || child.stdout || child.signal}`);
  return child;
}
for (const [label, pack] of [['linux', linux], ['browser', browser]]) {
  const include = join(root, 'include');
  await runCases(join(out, `${label}.log`), [
    ['cli.lint.test_option_conflicts', () => {
      for (const [flag, param, display = flag] of [
        ['-o', 'forbidden', '-o/--output'], ['--exe', 'app'], ['-c', null, '-c/--compile-only'],
        ['--static'], ['--source-first'], ['--incremental'], ['--no-source-records'],
        ['--no-uv-bootstrap'], ['--opt'], ['--no-opt'], ['--emit-llvm'], ['--export-lib', 'm'], ['--export-framework', 'CoreFoundation'],
        ['-l', 'm', '-l/--link'], ['-L', 'lib', '-L/--library-dir'], ['--ldflag', '-s', '--ldflag'],
        ['-X', 'x.o', '-X/--extra-object'], ['--c-source', 'x.c', '--c-source'],
        ['--print-c-objects'], ['-j', '2', '-j/--jobs'],
        ['--check-provider'], ['--provider-root', 'src'], ['--planned-member', 'app.o'],
        ['--provider-support', 'app.tps'], ['--support-only'], ['--print-root'],
        ['--coverage'], ['--coverage-module', 'x', '--coverage'],
        ['--coverage-format', 'lcov', '--coverage'], ['--coverage-root', '.', '--coverage'],
        ['--coverage-output', 'cov', '--coverage'],
      ]) {
        const result = run(pack, 1, ['report', flag, ...(param ? [param] : [])]);
        assert.equal(result.stdout, '');
        assert(result.stderr.includes(`--lint cannot be combined with ${display}`), result.stderr);
      }
      for (const args of [
        ['--cflag=-O2'], ['--c-parts', '2'],
        ['--pretty-print'], ['--no-line-directives'], ['--print-ast'],
        ['--coverage-backend', 'gcov'], ['--coverage-gcov', 'gcov'], ['--coverage-gcovr', 'gcovr'],
      ]) {
        const result = run(pack, 1, ['report', ...args]);
        assert.equal(result.stdout, '');
        assert(result.stderr.includes(`unknown option: ${args[0]}`), result.stderr);
      }
      for (const [args, diagnostic] of [
        [[], 'at least one module name or test directory is required'],
        [['--lint-format=xml', 'ui'], '--lint-format must be human or json'],
        [['--lint-deny=bogus', 'ui'], "unknown lint rule 'bogus'"],
        [['--test-dir', 'src/specs'], '--test-dir and --test-exclude require --test'],
        [['--test', '--test-exclude', 'ui', 'ui'], '--test-exclude requires --test-dir'],
        [['-q', '-v', 'ui'], '-q/--quiet and -v/--verbose cannot be combined'],
      ]) assert(run(pack, 1, args).stderr.includes(diagnostic));
      assert.equal(run(pack, 0, ['quiet'], true, { ...env, TITAN_JOBS: '0' }).stdout, '');
      assert.match(run(pack, 1, ['--lint-enable=all', 'ui'], false).stderr, /require --lint/);
    }],
    ['cli.lint.test_human_json_and_failure', () => {
      const human = run(pack, 0, ['report']);
      assert.equal(human.stderr, '');
      assert.match(human.stdout, /report\.titan:2:9: warning\[unused-local-binding\]: local 'unused' is never used/);
      const deny = run(pack, 1, ['--lint-deny=unused-local-binding', '--lint-format=json', 'report']);
      assert.equal(deny.stderr, '');
      const message = human.stdout.trimEnd().split('warning[unused-local-binding]: ')[1];
      assert.equal(deny.stdout, JSON.stringify({ version: 1, diagnostics: [{
        file: join('src', 'report.titan'), line: 2, col: 9, severity: 'warning',
        rule: 'unused-local-binding', message, denied: true,
      }] }) + '\n');
      const allowed = run(pack, 0, ['--lint-deny=warnings', '--lint-allow=unused-local-binding', 'report']);
      assert.equal(allowed.stdout + allowed.stderr, '');
      const errors = run(pack, 1, ['report', 'invalid']);
      assert.match(errors.stderr, /type error/);
      assert.doesNotMatch(errors.stderr, /unused-local-binding/);
      assert.equal(errors.stdout, '');
    }],
    ['cli.lint.test_ffi_and_directory_roots', () => {
      const scan = run(pack, 0, ['-I', include, '-D', 'LINT_FIXTURE', '--lint-enable=all', '--test',
        '--test-dir', join(root, 'src/app'), '--test-exclude', 'app.tests.two_test', 'app'], true, foreign);
      assert.equal(scan.stderr, '');
      assert.match(scan.stdout, /one_test\.titan:2:9: warning\[unused-local-binding\]/);
      assert.doesNotMatch(scan.stdout, /two_test/);
      const missing = run(pack, 1, ['-I', include, 'app'], true, foreign);
      assert.match(missing.stderr, /lint_fixture_t/);
      assert.equal(missing.stdout, '');
    }],
    ['cli.lint.test_inline_directives', () => {
      const ok = run(pack, 0, ['--lint-enable=all', '--lint-deny=warnings', '--lint-deny=hints', 'allowed']);
      assert.equal(ok.stdout + ok.stderr, '');
      const bad = run(pack, 1, ['bad']);
      assert.equal(bad.stdout, '');
      assert(bad.stderr.includes("bad.titan:2:12: invalid titan-lint directive: 'allow(all)' is not supported: name each rule it allows"));
    }],
    ['cli.lint.test_ordinary_build_ignores_lint_directives', () => {
      assert.match(run(pack, 1, [], false).stderr, /at least one module name is required/);
      const product = mkdtempSync(join(resolve(out), `${label} nonlint `));
      const built = run(pack, 0, ['-q', '-c', '-o', product, 'bad'], false, { ...env, TITAN_LLVM_WORKER: resolve(worker) });
      assert.equal(built.stdout + built.stderr, '');
      assert(existsSync(join(product, 'bad.o')));
      assert.match(run(pack, 1, ['bad']).stderr, /invalid titan-lint directive/);
    }],
  ]);
  const normal = run(pack, 0, ['ui']);
  assert.equal(normal.stderr, '');
  assert.equal(normal.stdout.trim().split('\n').length, 1);
  assert.match(normal.stdout, /ui[\\/]panel\.titan:2:\d+: warning\[unused-local-binding\]/);
  const deny = run(pack, 1, ['--lint-deny=warnings', '--lint-format=json', 'ui', 'ui']);
  const report = JSON.parse(deny.stdout);
  assert.equal(report.version, 1);
  assert.equal(report.diagnostics.length, 1);
  assert(report.diagnostics[0].denied);
  assert.equal(run(pack, 0, ['--lint-deny=warnings', '--lint-allow', 'unused-local-binding', 'ui']).stdout, '');
  assert.equal(run(pack, 0, ['--lint-deny=warnings', 'suppress']).stdout, '');
  const allow = run(pack, 0, ['--lint-deny=hints', '--lint-enable=prefer-const-local', '--lint-format', 'json', 'quiet']);
  assert.deepEqual(JSON.parse(allow.stdout).diagnostics.map(x => [x.rule,x.denied]), [['prefer-const-local',false]]);
  assert.match(run(pack, 1, ['--lint-enable=all', '--lint-deny=hints', 'quiet']).stdout, /hint\[prefer-const-local\]/);
  for (const bad of [['--lint-format=json', 'ui', 'invalid'], ['--lint-deny=missing', 'ui'], ['bad_allow']]) {
    const failure = run(pack, 1, bad);
    assert.equal(failure.stdout, '');
    assert(failure.stderr.trim());
  }
  const clean = run(pack, 0, ['-I', include, '-DLINT_FIXTURE', 'foreign_size'], true, foreign);
  assert.equal(clean.stdout + clean.stderr, '');
  const scan = ['--lint-format=json', '--test', '--test-dir', 'src/specs'];
  const reports = args => JSON.parse(run(pack, 0, args).stdout).diagnostics.map(item => item.file.replaceAll('\\','/'));
  const names = ['src/specs/checks_test/checks_test.titan'];
  if (pack === linux) names.push('src/specs/one_test.linux.titan');
  assert.deepEqual(reports([...scan, '--test-dir', 'src/specs/checks_test']), names);
  assert.deepEqual(reports(['--lint-format=json', '--test', '--test-dir', 'src/nested']),
    ['src/nested/titan/library_test.titan']);
  assert.match(run(pack, 1, [...scan, '--test-exclude', 'specs.checks_test',
    '--test-exclude', 'specs.one_test']).stderr, /no test modules found/);
  assert.deepEqual(reports([...scan, '--test-exclude', 'specs.checks_test']), names.slice(1));
  assert.deepEqual(reports([...scan, '--test-exclude', 'specs.checks_test', 'specs.checks_test']), names);
  assert.match(run(pack, 1, ['--test','--test-dir','other/specs']).stderr, /outside/);
  if (process.platform !== 'win32') {
    assert.deepEqual(reports(['--lint-format=json','--test','--test-dir','test-alias']), names);
  }
}
assert.deepEqual(readdirSync(root, { recursive: true }).sort(), metadata);
console.log('PASS: root-only human/JSON lint, ordered directives, discovery, exclusions, Clang -I/-D and no outputs');
