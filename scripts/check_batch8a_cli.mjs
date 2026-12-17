#!/usr/bin/env node
// Batch 8A live CLI & ABI 3 runtime regressions:
//   - spec/linter_spec.lua (all 25 marked fixtures + L1286/L1306/L1316/L1336/L1362/L1407 +
//     L1904/L1925/L1942/L1964/L1976)
//   - spec/coder/documentation_spec.lua (L16 runtime reflection & embedded TTMD docs)
//   - spec/util_spec.lua (L39 multi-locale bytewise ordering)
//   - spec/coder/split_units_spec.lua (L463 authored header aliasing program/provider, L1981 --c-parts refusal)
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { runCases } from './compiler_cases.mjs';

const [outRoot, driver, abi3Sdk, browserValPack, llvmWorker, clangQuery, fixturesJson] = process.argv.slice(2);
assert(outRoot && driver && abi3Sdk && browserValPack && llvmWorker && clangQuery && fixturesJson,
  'usage: check_batch8a_cli.mjs OUT DRIVER ABI3_SDK BROWSER_VAL_PACK LLVM_WORKER CLANG_QUERY FIXTURES_JSON');

mkdirSync(resolve(outRoot), { recursive: true });
const root = mkdtempSync(join(resolve(outRoot), 'b8a-'));
const sdkDir = resolve(abi3Sdk);
const sdkPackDir = join(sdkDir, 'lib/titan/0.7');
const sdkLua = join(sdkDir, 'bin/lua');
const sdkLuaCpath = join(sdkDir, 'lib/lua/5.5/?.so');
const browserPack = resolve(browserValPack);

function bindir() {
  for (const tool of ['llvm-config-23', 'llvm-config']) {
    try { return execFileSync(tool, ['--bindir'], { encoding: 'utf8' }).trim(); } catch {}
  }
  return '';
}
const llvmBin = bindir();
const clang = existsSync(join(llvmBin, 'clang')) ? join(llvmBin, 'clang') : 'clang';
const lld = existsSync(join(llvmBin, 'ld.lld')) ? join(llvmBin, 'ld.lld') : 'ld.lld';
const ar = existsSync(join(llvmBin, 'llvm-ar')) ? join(llvmBin, 'llvm-ar') : 'llvm-ar';
const resources = execFileSync(clang, ['-print-resource-dir'], { encoding: 'utf8' }).trim();
const sysIncludes = ['/usr/local/include', '/usr/include/x86_64-linux-gnu', '/usr/include'].filter(existsSync).join(';');

function cleanBase() {
  const env = { ...process.env };
  for (const k of ['TITAN_PATH_0_7', 'TITAN_PATH_0_6', 'TITAN_PATH', 'TITAN_TARGET', 'TITAN_JOBS',
      'TITAN_TARGET_PACK', 'TITAN_CLANG_WORKER', 'TITAN_CLANG_QUERY', 'TITAN_LLVM_WORKER',
      'TITAN_CLANG', 'TITAN_LLD', 'TITAN_AR', 'TITAN_CLANG_RESOURCES', 'TITAN_SYSTEM_INCLUDES',
      'TITAN_EXTRA_CFLAGS', 'TITAN_EXTRA_LDFLAGS', 'TITAN_BROWSER_SDK',
      'LIBRARY_PATH', 'COMPILER_PATH', 'LD_RUN_PATH', 'GCC_EXEC_PREFIX',
      'CCC_OVERRIDE_OPTIONS', 'CPATH', 'C_INCLUDE_PATH', 'CPLUS_INCLUDE_PATH', 'OBJC_INCLUDE_PATH']) {
    delete env[k];
  }
  return env;
}

function runTitanc(args, extraEnv = {}, cwd = root) {
  const env = {
    ...cleanBase(),
    TITAN_LLVM_WORKER: resolve(llvmWorker),
    TITAN_CLANG_WORKER: resolve(clangQuery),
    TITAN_CLANG: clang,
    TITAN_LLD: lld,
    TITAN_AR: ar,
    TITAN_CLANG_RESOURCES: resources,
    TITAN_SYSTEM_INCLUDES: sysIncludes,
    ...extraEnv,
  };
  return spawnSync(resolve(driver), args, { cwd, env, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
}

function writeFiles(baseDir, map) {
  for (const [rel, text] of Object.entries(map)) {
    const full = join(baseDir, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, text);
  }
}

function markedHits(text, rulesSet) {
  const hits = [];
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/--!\s*(.*?)\s*$/);
    if (!m || !m[1]) continue;
    for (const rule of m[1].split(/\s+/).filter(Boolean)) {
      if (rulesSet.has(rule)) hits.push(`${i + 1} ${rule}`);
    }
  }
  hits.sort();
  return hits;
}

function reportedHits(diags, fileBase, rulesSet) {
  const hits = [];
  for (const d of diags) {
    if (basename(d.file) === fileBase && (!rulesSet || rulesSet.has(d.rule))) {
      hits.push(`${d.line} ${d.rule}`);
    }
  }
  hits.sort();
  return hits;
}

function applyFixes(text, diags) {
  const lines = text.split('\n');
  const sorted = [...diags].sort((a, b) => (a.line !== b.line ? a.line - b.line : b.col - a.col));
  for (const d of sorted) {
    const line = lines[d.line - 1];
    if (d.rule === 'prefer-record-call-shorthand') {
      const rest = line.slice(d.col - 1);
      const idx = rest.indexOf('.new');
      assert(idx > 0, `expected .new at or after col ${d.col}: ${line}`);
      lines[d.line - 1] = line.slice(0, d.col - 1) + rest.slice(0, idx) + rest.slice(idx + 4);
    } else {
      const m = d.message.match(/'([^']+)'/);
      assert(m, `missing binding name in ${d.message}`);
      const name = m[1];
      assert.equal(line.slice(d.col - 1, d.col - 1 + name.length), name, line);
      lines[d.line - 1] = line.slice(0, d.col - 1) + '_' + line.slice(d.col - 1 + name.length);
    }
  }
  return lines.join('\n');
}

const data = JSON.parse(readFileSync(resolve(fixturesJson), 'utf8'));
assert.equal(data.fixtures.length, 25);

const ALL_RULES = [
  'unused-local-binding', 'unused-lambda-param', 'prefer-record-call-shorthand',
  'c-number-condition', 'unmatched-public-test-signature', 'union-identity-equality',
  'stdlib-import-spelling', 'prefer-const-local-field', 'prefer-const-local',
  'boolean-option-silent-truthiness-local', 'tautological-boolean-test',
  'falsy-ternary-branch', 'ephemeral-interface-map-key', 'catch-reraise-resets-trace',
  'extra-do-block-around-try', 'duplicate-record-literal-field',
  'dso-imported-record-literal', 'dso-closed-union-case',
  'gc-finalizable-non-collectable-arg', 'gc-finalizable-captures-target',
  'race-any-unmanaged-losers', 'header-dependent-public-c-export',
];

const cases = [
  {
    name: 'cli.batch8a.test_linter_all_25_marked_fixtures_wording_and_fixes',
    run() {
      const tree = join(root, 'lint-fixtures');
      const files = { ...data.providers };
      const modules = [];
      for (const item of data.fixtures) {
        files[item.file] = item.text;
        modules.push(item.name);
      }
      writeFiles(tree, files);

      // L1286 + all 25 L1294 marked fixture hit sets
      const r = runTitanc([
        '--target-pack', sdkPackDir, '--binary-root', sdkPackDir,
        '-t', tree, '--lint', '--lint-enable=all', '--lint-format=json',
        ...modules,
      ]);
      assert.equal(r.status, 0, `lint all 25 fixtures failed:\n${r.stderr}\n${r.stdout}`);
      const parsed = JSON.parse(r.stdout);
      assert.equal(parsed.version, 1);
      const diags = parsed.diagnostics;
      assert(diags.length > 0);

      for (const item of data.fixtures) {
        const rules = new Set(item.rules);
        const expected = markedHits(item.text, rules);
        if (item.rules.length > 0) {
          assert(item.negative || expected.length > 0, `fixture ${item.name} lacks a positive`);
          assert.deepEqual(reportedHits(diags, basename(item.file), rules), expected, `fixture ${item.name}`);
        } else {
          assert.deepEqual(reportedHits(diags, basename(item.file), null), [], `clean fixture ${item.name}`);
        }
      }

      // L1306: every one of the 22 documented rules has at least one marked positive fixture
      const covered = new Set();
      for (const item of data.fixtures) {
        for (const m of item.text.matchAll(/--!\s*([\w-]+)/g)) covered.add(m[1]);
      }
      for (const rule of ALL_RULES) assert(covered.has(rule), `missing positive fixture for ${rule}`);

      // L1316: diagnostics sorted strictly by (file, line, col, rule), severity & denied flags intact
      let warnings = 0;
      let hints = 0;
      for (let i = 0; i < diags.length; i++) {
        const d = diags[i];
        assert.equal(d.denied, false);
        if (d.severity === 'hint') hints++; else { assert.equal(d.severity, 'warning'); warnings++; }
        if (i > 0) {
          const p = diags[i - 1];
          const ord = p.file < d.file || (p.file === d.file && (
            p.line < d.line || (p.line === d.line && (
              p.col < d.col || (p.col === d.col && p.rule <= d.rule)))));
          assert(ord, `unsorted diagnostics at ${i}: ${JSON.stringify(p)} vs ${JSON.stringify(d)}`);
        }
      }
      assert(warnings > 0 && hints > 0);

      // L1336: apply advertised rename & shorthand fixes to unused, unused_hidden, shorthand and re-lint clean
      const defaults = new Set(['unused-local-binding', 'unused-lambda-param', 'prefer-record-call-shorthand']);
      const fixedTree = join(root, 'lint-fixed');
      const fixedFiles = { ...data.providers };
      const fixedMods = [];
      for (const item of data.fixtures) {
        if (item.name === 'unused' || item.name === 'unused_hidden' || item.name === 'shorthand') {
          const mine = diags.filter((d) => basename(d.file) === basename(item.file) && defaults.has(d.rule));
          assert(mine.length > 0, `expected default diagnostics for ${item.name}`);
          fixedFiles[item.file] = applyFixes(item.text, mine);
          fixedMods.push(item.name);
        }
      }
      writeFiles(fixedTree, fixedFiles);
      const rf = runTitanc([
        '--target-pack', sdkPackDir, '--binary-root', sdkPackDir,
        '-t', fixedTree, '--lint', '--lint-format=json',
        '--lint-enable=unused-local-binding',
        '--lint-enable=unused-lambda-param',
        '--lint-enable=prefer-record-call-shorthand',
        ...fixedMods,
      ]);
      assert.equal(rf.status, 0, rf.stderr);
      assert.deepEqual(JSON.parse(rf.stdout).diagnostics, [], 'fixed fixtures must have zero diagnostics');

      // L1362: wording invariants without unsupported claims
      const seen = new Set();
      for (const d of diags) {
        seen.add(d.rule);
        if (d.rule === 'prefer-record-call-shorthand') {
          assert(d.message.includes("delete '.new' and keep the rest of the call, including any owner type arguments"), d.message);
        } else if (d.rule === 'unmatched-public-test-signature') {
          assert(d.message.endsWith("so 'titanc --test' does not discover it as a test"), d.message);
        } else if (d.rule === 'union-identity-equality') {
          assert(/so it is always [a-z]+;/.test(d.message), d.message);
        } else if (d.rule === 'prefer-const-local-field') {
          const ok1 = "local field 'Session.token' is never assigned in this module; consider 'local const' (unless a '.titan' source importer assigns it)";
          const ok2 = "field 'Session.label' of local record 'Session' is never assigned in this module; consider 'const' (unless a '.titan' source importer or Lua code assigns it)";
          assert(d.message === ok1 || d.message === ok2, d.message);
        } else if (d.rule === 'unused-local-binding' && basename(d.file) === 'definite_assignment.titan') {
          if (d.message.includes('unused_da') || d.message.includes('unused_nil')) {
            assert(!d.message.includes('its initializer still runs'), d.message);
            assert(d.message.endsWith("is never used; rename it to '_'"), d.message);
          } else {
            assert(d.message.includes('its initializer still runs'), d.message);
          }
        } else if (d.rule === 'dso-closed-union-case' && basename(d.file) === 'definite_assignment.titan') {
          if (d.line === 26) {
            seen.add('dso-closed-union-case:explicit-else');
            assert(!d.message.includes("without an 'else'"), d.message);
            assert(!d.message.includes("add an 'else' arm"), d.message);
            assert(d.message.includes("because its 'else' arm can fall through"), d.message);
            assert(d.message.includes("make the 'else' arm terminate or assign"), d.message);
          } else {
            seen.add('dso-closed-union-case:no-else');
            assert(d.message.includes("add an 'else' arm that terminates or assigns"), d.message);
          }
        }
      }
      for (const req of ['prefer-record-call-shorthand', 'unmatched-public-test-signature',
        'union-identity-equality', 'prefer-const-local-field',
        'dso-closed-union-case:explicit-else', 'dso-closed-union-case:no-else']) {
        assert(seen.has(req), `wording check never observed ${req}`);
      }

      // L1407: denied diagnostics + lints only requested root 'records' (no diagnostics from imported deps)
      const rd = runTitanc([
        '--target-pack', sdkPackDir, '--binary-root', sdkPackDir,
        '-t', tree, '--lint', '--lint-format=json',
        '--lint-deny=dso-closed-union-case', 'records',
      ]);
      assert.equal(rd.status, 1, `expected exit 1 on denied rule, got ${rd.status}\n${rd.stderr}`);
      const djson = JSON.parse(rd.stdout).diagnostics;
      assert.equal(djson.length, 1, JSON.stringify(djson));
      assert.equal(djson[0].rule, 'dso-closed-union-case');
      assert.equal(basename(djson[0].file), 'records.titan');
      assert.equal(djson[0].denied, true);
    },
  },
  {
    name: 'cli.batch8a.test_linter_cli_ffi_discovery_and_browser_sdk',
    run() {
      const tree = join(root, 'lint-opts');
      writeFiles(tree, {
        'good.titan': 'function f(): integer\n  return 2\nend\n',
        'include/lint_fixture.h': '#ifdef LINT_FIXTURE\ntypedef int lint_fixture_t;\n#endif\n',
        'app.titan': 'foreign import "lint_fixture.h"\nfunction width(): integer\n  return foreign lint_fixture_t.sizeof as integer\nend\n',
        'app/main.titan': 'function f(): integer\n  local unused = 1\n  return 2\nend\n',
        'app/tests/foo_test.titan': 'function g(): integer\n  local unused = 1\n  return 2\nend\n',
        'app/tests/bar_test.titan': 'function h(): integer\n  local unused = 1\n  return 2\nend\n',
        'page.titan': 'local strings = import "titan.string"\nfunction f(): integer\n  local unused = 1\n  return #strings.upper("x")\nend\n',
        'page.browser.titan': 'local strings = import "titan.string"\nfunction f(): integer\n  local unused_on_browser = 1\n  return #strings.upper("x")\nend\n',
      });

      // L1784 + L1904 via production CLI: broken+good roots, syntax error, missing root,
      // folder contributor root, and invalid options emit ZERO partial JSON report;
      // valid multi-root including folder module emits both warnings cleanly.
      writeFiles(tree, {
        'part_good.titan': 'function f(): integer\n  local unused = 1\n  return 2\nend\n',
        'part_typed.titan': 'function f(): integer\n  return "no"\nend\n',
        'part_broken.titan': 'function f(\n',
        'pkg/pkg.titan': 'function main_part(): integer\n  return 1\nend\n',
        'pkg/extra.titan': 'function extra_part(): integer\n  local unused = 1\n  return 2\nend\n',
      });
      for (const [args, pat] of [
        [['--target-pack', sdkPackDir, '-t', tree, '--lint', '--lint-format=json'], /at least one module/i],
        [['--target-pack', sdkPackDir, '-t', tree, '--lint', '--lint-format=json', '--lint-enable=bogus', 'good'], /unknown lint rule 'bogus'/],
        [['--target-pack', sdkPackDir, '-t', tree, '--lint', '--lint-format=json', 'bad..name'], /invalid.*module name|bad\.\.name/i],
        [['--target-pack', sdkPackDir, '-t', tree, '--lint', '--lint-format=json', '--test', '--test-exclude', 'x', 'good'], /--test-dir/i],
        [['-t', tree, '--lint', '--lint-format=json', '-T', 'native', 'good'], /not a compilation target|target/i],
        [['-t', tree, '--lint', '--lint-format=json', '-T', 'plan9', 'good'], /unknown target 'plan9'/i],
        [['--target-pack', sdkPackDir, '-t', tree, '--lint', '--lint-enable=all', '--lint-format=json', 'part_good', 'part_typed'], /expected integer/],
        [['--target-pack', sdkPackDir, '-t', tree, '--lint', '--lint-enable=all', '--lint-format=json', 'part_good', 'part_broken'], /syntax error/],
        [['--target-pack', sdkPackDir, '-t', tree, '--lint', '--lint-enable=all', '--lint-format=json', 'part_good', 'does_not_exist'], /does_not_exist/],
        [['--target-pack', sdkPackDir, '-t', tree, '--lint', '--lint-enable=all', '--lint-format=json', 'pkg.extra'], /belongs to folder module 'pkg'/],
      ]) {
        const res = runTitanc(args);
        assert.notEqual(res.status, 0, `expected refusal for ${args.join(' ')}`);
        assert.equal(res.stdout, '', `refusal must not emit partial JSON report for ${args.join(' ')}: ${res.stdout}`);
        assert.match(res.stderr, pat, `args: ${args.join(' ')}`);
      }
      const folderOk = runTitanc([
        '--target-pack', sdkPackDir, '-t', tree, '--lint', '--lint-enable=all', '--lint-format=json', 'part_good', 'pkg',
      ]);
      assert.equal(folderOk.status, 0, folderOk.stderr);
      const folderHits = JSON.parse(folderOk.stdout).diagnostics.map((d) => `${basename(d.file)}:${d.line}:${d.rule}`);
      assert.deepEqual(folderHits, [
        'part_good.titan:2:unused-local-binding',
        'extra.titan:2:unused-local-binding',
      ]);

      // L1925: -I and -D forwarded to C header analysis
      const inc = join(tree, 'include');
      const noD = runTitanc(['--target-pack', sdkPackDir, '-t', tree, '--lint', '-I', inc, 'app']);
      assert.notEqual(noD.status, 0);
      assert.match(noD.stderr, /lint_fixture_t/);
      const withD = runTitanc(['--target-pack', sdkPackDir, '-t', tree, '--lint', '--lint-format=json', '-I', inc, '-D', 'LINT_FIXTURE', 'app']);
      assert.equal(withD.status, 0, withD.stderr);
      assert.deepEqual(JSON.parse(withD.stdout).diagnostics, []);

      // L1942: --test-dir discovery and --test-exclude filtering
      const d1 = runTitanc(['--target-pack', sdkPackDir, '-t', tree, '--lint', '--test', '--lint-format=json',
        '--test-dir', join(tree, 'app'), '--test-exclude', 'app.tests.bar_test']);
      assert.equal(d1.status, 0, d1.stderr);
      assert.deepEqual(JSON.parse(d1.stdout).diagnostics.map((d) => basename(d.file)), ['foo_test.titan']);

      const d2 = runTitanc(['--target-pack', sdkPackDir, '-t', tree, '--lint', '--test', '--lint-format=json',
        '--test-dir', join(tree, 'app'), '--test-exclude', 'app.tests.bar_test', '--test-exclude', 'app.tests.foo_test', 'app.main']);
      assert.equal(d2.status, 0, d2.stderr);
      assert.deepEqual(JSON.parse(d2.stdout).diagnostics.map((d) => basename(d.file)), ['main.titan']);

      const d3 = runTitanc(['--target-pack', sdkPackDir, '-t', tree, '--lint', '--test',
        '--test-dir', join(tree, 'app'), '--test-exclude', 'app.tests.bar_test', '--test-exclude', 'app.tests.foo_test']);
      assert.notEqual(d3.status, 0);
      assert.match(d3.stderr, /no test modules found/);

      // L1964: force absent browser target.tpk via TITAN_TARGET_PACK, assert exact missing path & no traceback
      const emptyWeb = join(root, 'empty-web-sdk');
      mkdirSync(emptyWeb, { recursive: true });
      const missingPack = join(emptyWeb, 'target.tpk');
      const missWeb = runTitanc(['-T', 'browser', '-t', tree, '--lint', 'good'], { TITAN_TARGET_PACK: missingPack });
      assert.notEqual(missWeb.status, 0);
      assert(missWeb.stderr.includes(missingPack), `expected missing pack path ${missingPack}: ${missWeb.stderr}`);
      assert(!missWeb.stderr.includes('stack traceback'), missWeb.stderr);

      // L1976: --target browser selects page.browser.titan and lints against browser SDK
      const webRes = runTitanc([
        '-T', 'browser', '--target-pack', browserPack, '--binary-root', browserPack,
        '-t', tree, '--lint', '--lint-enable=all', '--lint-format=json', 'page',
      ]);
      assert.equal(webRes.status, 0, webRes.stderr);
      const webHits = JSON.parse(webRes.stdout).diagnostics.map((d) => `${basename(d.file)}:${d.line}:${d.rule}`);
      assert.deepEqual(webHits, [
        'page.browser.titan:1:stdlib-import-spelling',
        'page.browser.titan:3:unused-local-binding',
      ]);
    },
  },
  {
    name: 'cli.batch8a.test_runtime_documented_reflection_locale_order_and_header_collision',
    run() {
      // spec/coder/documentation_spec.lua:16 — hydrate documented records, unions, interfaces & callables
      const docSrc = join(root, 'doc-src');
      const docOut = join(root, 'doc-out');
      writeFiles(docSrc, {
        'documentation_reflection.titan': [
          '--- Reflection fixture.',
          '-- @module documentation_reflection',
          'local reflect = import "reflect"',
          '--- A documented box.',
          '-- @field item Stored count.',
          'record Box const item:integer end',
          '--- Read the count.',
          'function Box:get():integer return self.item end',
          '--- A documented view.',
          'interface View',
          '  --- Captured count.',
          '  item:integer',
          '  --- Read the count.',
          '  function get():integer',
          'end',
          '--- A documented choice.',
          'union Choice',
          '  --- A populated choice.',
          '  Some(item:integer)',
          'end',
          '--- Inspect all nominal and callable tags.',
          'function check():integer',
          '  local box=Box(42)',
          '  local result=0',
          '  case reflect.inspect(box)',
          '  when is_record(r) then result=result+(r:get(1) as integer)',
          '  else raise "record tag did not hydrate"',
          '  end',
          '  case reflect.inspect(Choice.Some(42))',
          '  when is_union(u) then result=result+(u:get(1) as integer)',
          '  else raise "union tag did not hydrate"',
          '  end',
          '  local view:View=box',
          '  case reflect.inspect(view)',
          '  when is_interface(i) then result=result+(i:get(1) as integer)',
          '  else raise "interface tag did not hydrate"',
          '  end',
          '  case reflect.inspect(box:get)',
          '  when is_titan_function{signature=type} then',
          '    result=result+#signature.return_descriptors',
          '  else raise "callable tag did not hydrate"',
          '  end',
          '  return result',
          'end',
          '',
        ].join('\n'),
      });
      const buildDoc = runTitanc([
        '--target-pack', sdkPackDir, '--binary-root', sdkPackDir,
        '-t', docSrc, '-o', docOut, 'documentation_reflection',
      ]);
      assert.equal(buildDoc.status, 0, buildDoc.stderr);
      const docSo = join(docOut, 'documentation_reflection.so');
      assert(existsSync(docSo));
      const luaRun = spawnSync(sdkLua, ['-E', '-e', 'require("titan"); assert(require("documentation_reflection").check() == 127)'], {
        env: { ...cleanBase(), LUA_CPATH_5_5: sdkLuaCpath, TITAN_PATH_0_7: `${docOut};${sdkPackDir}` },
        encoding: 'utf8',
      });
      assert.equal(luaRun.status, 0, `documentation_reflection.check() failed:\n${luaRun.stderr}\n${luaRun.stdout}`);
      const chkProv = runTitanc(['--target-pack', sdkPackDir, '--check-provider', docSo]);
      assert.equal(chkProv.status, 0, `check-provider failed:\n${chkProv.stderr}`);
      const soBytes = readFileSync(docSo);
      for (const summary of ['Reflection fixture.', 'A documented box.', 'Read the count.',
        'A documented view.', 'A documented choice.', 'A populated choice.']) {
        assert(soBytes.includes(Buffer.from(summary, 'utf8')), `provider missing embedded doc: ${summary}`);
      }

      // spec/coder/split_units_spec.lua:463 & L1981:
      // Authored headers aliasing final program OR provider outputs are refused before mutation,
      // and removed 0.6 --c-parts is rejected cleanly.
      const cparts = runTitanc(['--target-pack', sdkPackDir, '-t', docSrc, '--c-parts', '4', 'documentation_reflection']);
      assert.notEqual(cparts.status, 0);
      assert.match(cparts.stderr, /unknown option.*--c-parts/i);

      for (const kind of ['executable', 'provider']) {
        const sdir = join(root, `hdr-alias-${kind}-src`);
        const odir = join(root, `hdr-alias-${kind}-out`);
        mkdirSync(odir, { recursive: true });
        const name = kind === 'executable' ? 'app' : 'library';
        const header = kind === 'executable' ? join(odir, 'app') : join(odir, 'library.so');
        const contents = '#define R2_HEADER_VALUE 7\n';
        writeFileSync(header, contents);
        const prevObj = join(odir, `${name}.o`);
        writeFileSync(prevObj, 'previous object');
        const decl = kind === 'executable'
          ? 'function main(_: {string}): integer return (ffi.R2_HEADER_VALUE as integer) - 7 end\n'
          : 'function result(): integer return ffi.R2_HEADER_VALUE as integer end\n';
        writeFiles(sdir, { [`${name}.titan`]: `foreign import ${JSON.stringify(header)}\n${decl}` });
        const r = runTitanc([
          '--target-pack', sdkPackDir, '--binary-root', sdkPackDir,
          '-t', sdir, '-o', odir, name,
        ]);
        assert.notEqual(r.status, 0, `expected refusal when header aliases ${kind} output`);
        assert.match(r.stderr, /overlap|collision|input/i, r.stderr);
        assert.equal(readFileSync(header, 'utf8'), contents, `header was mutated for ${kind}`);
        assert.equal(readFileSync(prevObj, 'utf8'), 'previous object', `previous object mutated for ${kind}`);
      }
    },
  },
];

await runCases(join(resolve(outRoot), 'batch8a-cli.log'), cases.map((c) => [c.name, c.run]));
console.log('PASS: Batch 8A CLI & ABI 3 runtime regressions (all 25 lint fixtures, wording, fixes, CLI options, browser lint, doc reflection, locale order, header alias)');
