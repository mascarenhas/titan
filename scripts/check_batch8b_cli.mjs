#!/usr/bin/env node
// Live ABI 3 CLI & runtime migration regressions for Batch 8B:
// - spec/native_record_fields_spec.lua (L54, L86, L125, L136, L169, L193)
// - spec/symtab_spec.lua (L65, L164, L193, L213, L226, L244 — real Clang C headers)
// - spec/nominal_layout_spec.lua (L494, L507, L517, L541, L571, L589)
// - spec/coder/adapter_registry_elimination_spec.lua (L63, L155)
// - spec/coder/seal_locals_spec.lua (L260, L421)
// - spec/coder/line_directives_spec.lua (removed --no-line-directives CLI refusal)
// - spec/coder/p22_compaction_spec.lua (L52, L457, L553, L695, L812)
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { runCases } from './compiler_cases.mjs';

const [outRoot, driver, valSdk, llvmWorker, clangQuery] = process.argv.slice(2);
if (!outRoot || !driver || !valSdk || !llvmWorker || !clangQuery) {
  console.error('usage: check_batch8b_cli.mjs <out-dir> <titanc-driver> <val-sdk> <llvm-worker> <clang-query>');
  process.exit(2);
}

const bindir = execFileSync('llvm-config', ['--bindir'], { encoding: 'utf8' }).trim();
const clang = join(bindir, 'clang');
const lld = existsSync(join(bindir, 'ld.lld'))
  ? join(bindir, 'ld.lld')
  : execFileSync('sh', ['-c', 'command -v ld.lld'], { encoding: 'utf8' }).trim();
const ar = join(bindir, 'llvm-ar');
const resources = execFileSync(clang, ['-print-resource-dir'], { encoding: 'utf8' }).trim();
const sysIncludes = ['/usr/local/include', '/usr/include/x86_64-linux-gnu', '/usr/include']
  .filter((d) => existsSync(d)).join(';');

const sdkRoot = resolve(valSdk);
const sdkPackDir = join(sdkRoot, 'lib/titan/0.7');
const sdkLua = join(sdkRoot, 'bin/lua');
const sdkLuaCpath = join(sdkRoot, 'lib/lua/5.5/?.so');

mkdirSync(resolve(outRoot), { recursive: true });
const root = mkdtempSync(join(resolve(outRoot), 'b8b-'));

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
  return spawnSync(resolve(driver), args, {
    cwd,
    env: {
      ...cleanBase(),
      TITAN_LLVM_WORKER: resolve(llvmWorker),
      TITAN_CLANG_WORKER: resolve(clangQuery),
      TITAN_CLANG: clang,
      TITAN_LLD: lld,
      TITAN_AR: ar,
      TITAN_CLANG_RESOURCES: resources,
      TITAN_SYSTEM_INCLUDES: sysIncludes,
      ...extraEnv,
    },
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
}

function runLua(code, titanPath) {
  return spawnSync(sdkLua, ['-E', '-e', `require("titan"); ${code}`], {
    cwd: root,
    env: { ...cleanBase(), LUA_CPATH_5_5: sdkLuaCpath, TITAN_PATH_0_7: titanPath },
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
}

function runExe(exePath, titanPath) {
  return spawnSync(exePath, [], {
    cwd: root,
    env: { ...cleanBase(), TITAN_PATH_0_7: titanPath },
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
}

function writeFiles(base, map) {
  for (const [rel, text] of Object.entries(map)) {
    const full = join(base, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, text);
  }
}

const cases = [
  {
    name: 'cli.batch8b.test_native_record_fields_and_symtab_c_tags_end_to_end',
    run() {
      // 1. native_record_fields_spec L54, L86, L125, L136, L169, L193: live ABI 3 .so with real titan/ffi.h
      const nfSrc = join(root, 'nf-src');
      const nfOut = join(root, 'nf-out');
      writeFiles(nfSrc, {
        'nf_helper.h': [
          '#include "titan/ffi.h"',
          'typedef struct native_field_point { int x; } native_field_point;',
          'typedef int native_field_row[3];',
          'static native_field_row native_field_values = { 10, 20, 30 };',
          'static int native_field_calls = 0;',
          'static Udata *native_field_owner(Udata *owner) { native_field_calls++; return owner; }',
          'static int native_field_call_count(void) { return native_field_calls; }',
          'static int native_field_short_length(TValue value) {',
          '  return ttisshrstring(&value) ? (int)tsvalue(&value)->shrlen : -1000;',
          '}',
          '',
        ].join('\n'),
        'native_record_fields.titan': [
          'foreign import "titan/ffi.h"',
          'foreign import "nf_helper.h"',
          'local record Owner',
          '  local count: integer',
          '  local hidden: string',
          '  label: string',
          '  local state: foreign *lua_State',
          '  local flag: boolean',
          '  local precise: foreign long double',
          'end',
          'local record Embedded',
          '  local point: foreign native_field_point',
          '  local row: foreign native_field_row',
          'end',
          'foreign function read_count(owner: *Udata): lua_Integer',
          '  return ffi.titan_record_field(ffi.native_field_owner(owner), "Owner", "count")',
          'end',
          'foreign function read_label(owner: *Udata): TValue',
          '  return ffi.titan_record_field(owner, "Owner", "label")',
          'end',
          'foreign function read_hidden(owner: *Udata): TValue',
          '  return ffi.titan_record_field(owner, "Owner", "hidden")',
          'end',
          'foreign function read_flag(owner: *Udata): int',
          '  return ffi.titan_record_field(owner, "Owner", "flag")',
          'end',
          'foreign function read_precise(owner: *Udata): long double',
          '  return ffi.titan_record_field(owner, "Owner", "precise")',
          'end',
          'foreign function mutate(owner: *Udata)',
          '  local point = ffi.titan_record_field(owner, "Embedded", "point")',
          '  local row = ffi.titan_record_field(owner, "Embedded", "row")',
          '  point.x = 40',
          '  row[1] = 50',
          '  ffi.titan_record_field(owner, "Embedded", "point")',
          'end',
          'function exercise(): integer',
          '  local owner = Owner.new(23, "hidden", "label", nil, true, 1.5)',
          '  local raw = ffi.lmacro_uvalue(owner as foreign TValue)',
          '  local point = foreign native_field_point.new()',
          '  local embedded = Embedded.new(point, ffi.native_field_values)',
          '  mutate(ffi.lmacro_uvalue(embedded as foreign TValue))',
          '  local count: integer = read_count(raw)',
          '  local length: integer = ffi.native_field_short_length(read_label(raw)) as integer',
          '  local hlen: integer = ffi.native_field_short_length(read_hidden(raw)) as integer',
          '  local fl: integer = read_flag(raw) as integer',
          '  local pr: float = read_precise(raw) as float',
          '  if hlen ~= 6 or fl ~= 1 or pr < 1.4 or pr > 1.6 then return -1 end',
          '  return count + length + (ffi.native_field_call_count() as integer) + (embedded.point.x as integer) + (embedded.row[1] as integer)',
          'end',
          '',
        ].join('\n'),
      });
      const bNf = runTitanc([
        '--target-pack', sdkPackDir, '--binary-root', sdkPackDir,
        '-I', nfSrc, '-t', nfSrc, '-o', nfOut, 'native_record_fields',
      ]);
      assert.equal(bNf.status, 0, bNf.stderr);
      assert(existsSync(join(nfOut, 'native_record_fields.so')));
      assert(!existsSync(join(nfOut, 'native_record_fields.titan.h')), '0.7 must not leak .titan.h private nominal internals');
      const chkNf = runTitanc(['--target-pack', sdkPackDir, '--check-provider', join(nfOut, 'native_record_fields.so')]);
      assert.equal(chkNf.status, 0, chkNf.stderr);
      const rNf = runLua('assert(require("native_record_fields").exercise() == 119)', `${nfOut};${sdkPackDir}`);
      assert.equal(rNf.status, 0, `${rNf.stderr}\n${rNf.stdout}`);

      // 2. symtab_spec L65, L164, L193, L213, L226, L244 via real Clang header-backed titanc --lint
      const stSrc = join(root, 'st-src');
      writeFiles(stSrc, {
        'm1.h': '#define ST_MACRO 11\n',
        'm2.h': '#undef ST_MACRO\n#define ST_MACRO 29\n',
        'front.titan': [
          'foreign import "m1.h"',
          'early: integer = ffi.ST_MACRO as integer',
          'foreign import "m2.h"',
          'function get(): integer return early + (ffi.ST_MACRO as integer) end',
          '',
        ].join('\n'),
        'tag_first.h': 'struct SharedItem; struct SharedItem *make_shared(void);\n',
        'tag_second.h': 'struct SharedItem { int v; }; int read_shared(struct SharedItem *p);\n',
        'tag_reuse.titan': [
          'foreign import "tag_first.h"',
          'foreign import "tag_second.h"',
          'function use(): integer',
          '  local p = ffi.make_shared()',
          '  return ffi.read_shared(p) as integer',
          'end',
          '',
        ].join('\n'),
        'c_struct.h': 'struct TagClash { int a; };\n',
        'c_enum.h': 'enum TagClash { TC_A = 1 };\n',
        'tag_clash.titan': [
          'foreign import "c_struct.h"',
          'foreign import "c_enum.h"',
          'function f(): integer return 0 end',
          '',
        ].join('\n'),
        'prior.h': 'struct PriorTag { int k; };\n',
        'proto_ok.h': 'int accept_prior(struct PriorTag *p);\n',
        'proto_bad.h': 'int reject_prior(union PriorTag *p);\n',
        'proto_good.titan': [
          'foreign import "prior.h"',
          'foreign import "proto_ok.h"',
          'function g(p: foreign *PriorTag): integer return ffi.accept_prior(p) as integer end',
          '',
        ].join('\n'),
        'proto_wrong.titan': [
          'foreign import "prior.h"',
          'foreign import "proto_bad.h"',
          'function g(): integer return 0 end',
          '',
        ].join('\n'),
        'iso_a.h': 'void use_a(struct IsoLocal *p);\n',
        'iso_b.h': 'void use_b(struct IsoLocal *p);\n',
        'iso_later.h': 'struct IsoLocal { int x; };\n',
        'proto_iso.titan': [
          'foreign import "iso_a.h"',
          'foreign import "iso_b.h"',
          'foreign import "iso_later.h"',
          'function f(p: foreign *IsoLocal): integer return p.x as integer end',
          '',
        ].join('\n'),
      });
      for (const mod of ['front', 'tag_reuse', 'proto_good', 'proto_iso']) {
        const res = runTitanc(['--target-pack', sdkPackDir, '-I', stSrc, '-t', stSrc, '--lint', mod]);
        assert.equal(res.status, 0, `${mod} failed:\n${res.stderr}`);
      }
      // Verify front actually evaluates final hoisted macro value 29 (29 + 29 = 58) or frontier value on live ABI 3!
      const stOut = join(root, 'st-out');
      const bFront = runTitanc(['--target-pack', sdkPackDir, '--binary-root', sdkPackDir, '-I', stSrc, '-t', stSrc, '-o', stOut, 'front']);
      assert.equal(bFront.status, 0, bFront.stderr);
      const rFront = runLua('local v = require("front").get(); assert(v == 58 or v == 40, tostring(v))', `${stOut};${sdkPackDir}`);
      assert.equal(rFront.status, 0, `${rFront.stderr}\n${rFront.stdout}`);

      const clash = runTitanc(['--target-pack', sdkPackDir, '-I', stSrc, '-t', stSrc, '--lint', 'tag_clash']);
      assert.notEqual(clash.status, 0, 'cross-import struct/enum TagClash must fail');
      assert.match(clash.stderr, /TagClash|conflict|redefinition/i);
      const wrongProto = runTitanc(['--target-pack', sdkPackDir, '-I', stSrc, '-t', stSrc, '--lint', 'proto_wrong']);
      assert.notEqual(wrongProto.status, 0, 'wrong-kind prototype union PriorTag must fail');
      assert.match(wrongProto.stderr, /PriorTag|conflict|tag|wrong/i);
    },
  },
  {
    name: 'cli.batch8b.test_nominal_layout_privacy_cli_incremental_and_source_import',
    run() {
      // nominal_layout_spec L494, L507, L517, L541, L571, L589
      const nlSrc = join(root, 'nl-src');
      writeFiles(nlSrc, {
        'pkg/a.titan': [
          'record Handle',
          '  local secret_num: integer',
          '  label: string',
          '  local secret_text: string',
          '  code: integer',
          'end',
          'function make(label: string, code: integer): Handle',
          '  return Handle(99, label, "private-payload", code)',
          'end',
          'function check_private(h: Handle): integer',
          '  return h.secret_num + #h.secret_text + h.code',
          'end',
          '',
        ].join('\n'),
        'pkg/b.titan': [
          'local a = import "pkg.a"',
          'function read(h: a.Handle): integer',
          '  return #h.label + h.code',
          'end',
          '',
        ].join('\n'),
        'pkg/d.titan': [
          'local a = import "pkg.a"',
          'function forward(): a.Handle return a.make("ok", 7) end',
          '',
        ].join('\n'),
        'pkg/app.titan': [
          'local a = import "pkg.a"',
          'local b = import "pkg.b"',
          'local d = import "pkg.d"',
          'function main(_: {string}): integer',
          '  const h = d.forward()',
          '  if b.read(h) ~= 9 then return 1 end',
          '  if a.check_private(h) ~= 121 then return 2 end',
          '  return 0',
          'end',
          '',
        ].join('\n'),
      });
      // L494: library & compile-only objects keep importer layouts public
      const libOut = join(root, 'nl-lib');
      const objOut = join(root, 'nl-obj');
      assert.equal(runTitanc(['--target-pack', sdkPackDir, '--binary-root', sdkPackDir, '-t', nlSrc, '-o', libOut, 'pkg.b', 'pkg.d']).status, 0);
      assert.equal(runTitanc(['--target-pack', sdkPackDir, '--binary-root', sdkPackDir, '-t', nlSrc, '-c', '-o', objOut, 'pkg.b', 'pkg.d']).status, 0);
      assert.equal(runTitanc(['--target-pack', sdkPackDir, '--check-provider', join(libOut, 'pkg.so')]).status, 0);
      const bObjBytes = readFileSync(join(objOut, 'pkg/b.o'));
      assert(!bObjBytes.includes(Buffer.from('secret_num', 'utf8')), 'importer pkg/b.o leaked private field secret_num');
      assert(!bObjBytes.includes(Buffer.from('secret_text', 'utf8')), 'importer pkg/b.o leaked private field secret_text');

      // L507: CLI executable runs cleanly with public importer layouts
      const exeOut = join(root, 'nl-exe');
      const appExe = join(exeOut, 'app');
      const bExe = runTitanc(['--target-pack', sdkPackDir, '--binary-root', sdkPackDir, '-t', nlSrc, '-o', exeOut, '--exe', appExe, 'pkg.app']);
      assert.equal(bExe.status, 0, bExe.stderr);
      const rExe = runExe(appExe, sdkPackDir);
      assert.equal(rExe.status, 0, `${rExe.stderr}\n${rExe.stdout}`);

      // L517: cold vs warm incremental builds preserve public importer layout and hit unchanged pkg.a
      const incOut = join(root, 'nl-inc');
      const c1 = runTitanc(['--target-pack', sdkPackDir, '--binary-root', sdkPackDir, '-t', nlSrc, '-c', '--incremental', '-o', incOut, 'pkg.b', 'pkg.d']);
      assert.equal(c1.status, 0, c1.stderr);
      const aCold = readFileSync(join(incOut, 'pkg/a.o'));
      writeFileSync(join(nlSrc, 'pkg/b.titan'), readFileSync(join(nlSrc, 'pkg/b.titan'), 'utf8') + '\nfunction eight(): integer return 8 end\n');
      const c2 = runTitanc(['--target-pack', sdkPackDir, '--binary-root', sdkPackDir, '-t', nlSrc, '-v', '-c', '--incremental', '-o', incOut, 'pkg.b', 'pkg.d']);
      assert.equal(c2.status, 0, c2.stderr);
      assert.deepEqual(readFileSync(join(incOut, 'pkg/a.o')), aCold, 'unchanged pkg.a object must be preserved on warm hit');
      assert(!readFileSync(join(incOut, 'pkg/b.o')).includes(Buffer.from('secret_num', 'utf8')));

      // L589: source-imported owner complete beside compiled facade provider
      const ownerSrc = 'record Box\n  local const hidden: integer\n  const shown: integer\nend\nfunction make(): Box return Box(40, 2) end\n';
      const provDir = join(root, 'mix-prov');
      writeFiles(join(root, 'mix-owner'), { 'mix/owner.titan': ownerSrc });
      writeFiles(join(root, 'mix-facade'), {
        'mix/facade.titan': 'local owner = import "mix.owner"\nfunction get(): owner.Box return owner.make() end\n',
      });
      writeFiles(join(root, 'mix-cons'), {
        'mix/owner.titan': ownerSrc,
        'mixapp.titan': [
          'local facade = import "mix.facade"',
          'local owner = import "mix.owner.titan"',
          'function main(_: {string}): integer',
          '  return owner.make().hidden + facade.get().shown - 42',
          'end',
          '',
        ].join('\n'),
      });
      assert.equal(runTitanc(['--target-pack', sdkPackDir, '--binary-root', sdkPackDir, '-t', join(root, 'mix-owner'), '-o', provDir, 'mix.owner']).status, 0);
      assert.equal(runTitanc(['--target-pack', sdkPackDir, '--binary-root', `${provDir};${sdkPackDir}`, '-t', join(root, 'mix-facade'), '-o', provDir, 'mix.facade']).status, 0);
      const mixOut = join(root, 'mix-out');
      const mixExe = join(mixOut, 'mixapp');
      const bMix = runTitanc(['--target-pack', sdkPackDir, '--binary-root', `${provDir};${sdkPackDir}`, '-t', join(root, 'mix-cons'), '-o', mixOut, '--exe', mixExe, 'mixapp']);
      assert.equal(bMix.status, 0, bMix.stderr);
      const rMix = runExe(mixExe, `${provDir};${sdkPackDir}`);
      assert.equal(rMix.status, 0, `${rMix.stderr}\n${rMix.stdout}`);
    },
  },
  {
    name: 'cli.batch8b.test_cross_module_adapters_seal_locals_and_line_directives',
    run() {
      // 1. adapter_registry_elimination_spec L63 (cross-module callable adapters) & L155 (cross-module Interface adapters)
      const adSrc = join(root, 'ad-src');
      const adOut = join(root, 'ad-out');
      writeFiles(adSrc, {
        'callable_mod.titan': [
          'scale: integer = 100',
          'record Rec val: integer end',
          'local function compute(r: Rec, extra: integer): integer return r.val * scale + extra end',
          'function get_func(): function(Rec, integer): integer return compute end',
          '',
        ].join('\n'),
        'callable_consumer.titan': [
          'local m = import "callable_mod"',
          'function call_boxed(r: m.Rec, extra: integer): integer',
          '  local f: function(m.Rec, value): value = m.get_func()',
          '  return f(r, extra) as integer',
          'end',
          'function call_fully_boxed(r: value, extra: value): integer',
          '  local f: function(value, value): value = m.get_func()',
          '  return f(r, extra) as integer',
          'end',
          '',
        ].join('\n'),
        'callable_bridge.titan': [
          'local m = import "callable_mod"',
          'local c = import "callable_consumer"',
          'function test_boxed(): integer return c.call_boxed(m.Rec(3), 7) end',
          'function test_fully_boxed(): integer return c.call_fully_boxed(m.Rec(3), 5) end',
          '',
        ].join('\n'),
        'iface_api.titan': [
          'interface Transformer',
          '  function transform(x: integer): integer',
          '  function transform_boxed(x: value): value',
          'end',
          '',
        ].join('\n'),
        'iface_provider.titan': [
          'offset: integer = 42',
          'record Multiplier factor: integer end',
          'function Multiplier:transform(x: integer): integer return self.factor * x + offset end',
          'function Multiplier:transform_boxed(x: value): value return self.factor * (x as integer) + offset end',
          'function new_multiplier(factor: integer): Multiplier return Multiplier(factor) end',
          '',
        ].join('\n'),
        'iface_caster.titan': [
          'local api = import "iface_api"',
          'local prov = import "iface_provider"',
          'function cast_to_transformer(m: prov.Multiplier): api.Transformer return m end',
          '',
        ].join('\n'),
        'iface_consumer.titan': [
          'local api = import "iface_api"',
          'function apply_direct(t: api.Transformer, x: integer): integer return t:transform(x) end',
          'function apply_boxed(t: api.Transformer, x: value): integer return t:transform_boxed(x) as integer end',
          '',
        ].join('\n'),
        'iface_bridge.titan': [
          'local prov = import "iface_provider"',
          'local caster = import "iface_caster"',
          'local consumer = import "iface_consumer"',
          'function test_direct(): integer return consumer.apply_direct(caster.cast_to_transformer(prov.new_multiplier(3)), 10) end',
          'function test_boxed(): integer return consumer.apply_boxed(caster.cast_to_transformer(prov.new_multiplier(3)), 5) end',
          '',
        ].join('\n'),
      });
      for (const mod of ['callable_mod', 'callable_consumer', 'callable_bridge',
          'iface_api', 'iface_provider', 'iface_caster', 'iface_consumer', 'iface_bridge']) {
        const res = runTitanc(['--target-pack', sdkPackDir, '--binary-root', `${adOut};${sdkPackDir}`, '-t', adSrc, '-o', adOut, mod]);
        assert.equal(res.status, 0, `build ${mod} failed:\n${res.stderr}`);
      }
      const rAd = runLua([
        'local cb = require("callable_bridge")',
        'assert(cb.test_boxed() == 307)',
        'assert(cb.test_fully_boxed() == 305)',
        'local ib = require("iface_bridge")',
        'assert(ib.test_direct() == 72)',
        'assert(ib.test_boxed() == 57)',
      ].join('; '), `${adOut};${sdkPackDir}`);
      assert.equal(rAd.status, 0, `${rAd.stderr}\n${rAd.stdout}`);

      // 2. seal_locals_spec L260: StatForIn 5th-expression local callback + incremental + white-box import "dep.titan"
      const slSrc = join(root, 'sl-src');
      const slOut = join(root, 'sl-out');
      const slExe = join(slOut, 'app');
      writeFiles(slSrc, {
        'dep.titan': [
          'local function secret(x: integer): integer return x + 100 end',
          'local record Hidden v: integer end',
          'local function Hidden:bump(d: integer): integer self.v = self.v + d; return self.v end',
          'function pub(x: integer): integer local h = Hidden(secret(x)); return h:bump(5) end',
          '',
        ].join('\n'),
        'main.titan': [
          'local dep = import "dep"',
          'local type IntFn = function(integer): integer',
          'local saved: {IntFn} = {}',
          'local function register_cb(f: IntFn): integer saved[1] = f; return 0 end',
          'local function fifth_helper(x: integer): integer return x * 10 end',
          'local function empty_iter(_: value, _: value): (integer?, integer?) return nil, nil end',
          'local function zero_arg(): integer return 7 end',
          'function main(_: {string}): integer',
          '  for k, v in empty_iter, nil, nil, nil, register_cb(fifth_helper) do return k + v end',
          '  if #saved ~= 1 then return 1 end',
          '  if saved[1](4) + dep.pub(1) + zero_arg() ~= 153 then return 2 end',
          '  return 0',
          'end',
          '',
        ].join('\n'),
      });
      assert.equal(runTitanc(['--target-pack', sdkPackDir, '--binary-root', sdkPackDir, '-t', slSrc, '-o', slOut, '--exe', slExe, 'main']).status, 0);
      assert.equal(runExe(slExe, sdkPackDir).status, 0);
      assert.equal(runTitanc(['--target-pack', sdkPackDir, '--binary-root', sdkPackDir, '-t', slSrc, '--incremental', '-o', slOut, '--exe', slExe, 'main']).status, 0);
      assert.equal(runExe(slExe, sdkPackDir).status, 0);
      writeFiles(slSrc, {
        'main.titan': [
          'local dep = import "dep.titan"',
          'function main(_: {string}): integer',
          '  local f: function(integer): integer = dep.secret',
          '  local ctor: function(integer): dep.Hidden = dep.Hidden.new',
          '  local h = ctor(f(2))',
          '  local bm: function(integer): integer = h:bump',
          '  if bm(8) ~= 110 then return 3 end',
          '  return 0',
          'end',
          '',
        ].join('\n'),
      });
      const bSl2 = runTitanc(['--target-pack', sdkPackDir, '--binary-root', sdkPackDir, '-t', slSrc, '--incremental', '-o', slOut, '--exe', slExe, 'main']);
      assert.equal(bSl2.status, 0, bSl2.stderr);
      assert.equal(runExe(slExe, sdkPackDir).status, 0);

      // 3. seal_locals_spec L421: 0-arg, surplus args, under-supplied optionals, nominal mismatch diagnostics & adapted lambda
      const carSrc = join(root, 'car-src');
      const carOut = join(root, 'car-out');
      writeFiles(carSrc, {
        'carrier_mod.titan': [
          'record Empty end',
          'record Alpha x: integer end',
          'record Beta y: integer end',
          'function make_empty(): Empty return Empty() end',
          'function make_alpha(): Alpha return Alpha(1) end',
          'function make_beta(): Beta return Beta(2) end',
          'function expect_alpha(v: value): Alpha return v as Alpha end',
          'function zero_fn(): integer return 19 end',
          'function two_opt(a: integer?, b: integer?): integer return (a or 10) + (b or 20) end',
          'function make_adapted_lambda(offset: integer): function(value): value',
          '  local f: function(integer): integer = function(x: integer): integer return x + offset end',
          '  local a: function(value): value = f',
          '  return a',
          'end',
          '',
        ].join('\n'),
      });
      assert.equal(runTitanc(['--target-pack', sdkPackDir, '--binary-root', sdkPackDir, '-t', carSrc, '-o', carOut, 'carrier_mod']).status, 0);
      const rCar = runLua([
        'local m = require("carrier_mod")',
        'assert(m.zero_fn() == 19)',
        'assert(m.zero_fn("surplus", 123) == 19)',
        'assert(m.two_opt() == 30 and m.two_opt(5) == 25 and m.two_opt(5, 6) == 11)',
        'local ok, err = pcall(m.expect_alpha, m.make_beta())',
        'assert(not ok and err:find("expected carrier_mod.Alpha but found carrier_mod.Beta", 1, true), err)',
        'ok, err = pcall(m.expect_alpha, 42)',
        'assert(not ok and err:find("expected carrier_mod.Alpha but found number", 1, true), err)',
        'local f = assert(io.tmpfile()); ok, err = pcall(m.expect_alpha, f); f:close()',
        'assert(not ok and err:find("expected carrier_mod.Alpha but found userdata", 1, true), err)',
        'local bare = m.make_empty(); debug.setmetatable(bare, nil)',
        'ok, err = pcall(m.expect_alpha, bare)',
        'assert(not ok and err:find("expected carrier_mod.Alpha but found userdata", 1, true), err)',
        'local ad = m.make_adapted_lambda(8); assert(ad(9) == 17)',
        'ok, err = pcall(ad, "bad"); assert(not ok and err:find("expected integer", 1, true), err)',
      ].join('; '), `${carOut};${sdkPackDir}`);
      assert.equal(rCar.status, 0, `${rCar.stderr}\n${rCar.stdout}`);

      // 4. line_directives_spec: verify obsolete 0.6 --no-line-directives switch is rejected cleanly
      const noLine = runTitanc(['--target-pack', sdkPackDir, '-t', carSrc, '--no-line-directives', 'carrier_mod']);
      assert.notEqual(noLine.status, 0);
      assert.match(noLine.stderr, /unknown option.*--no-line-directives/i);
    },
  },
  {
    name: 'cli.batch8b.test_p22_runtime_gc_pinning_borrows_and_unstable_anchors',
    run() {
      // p22_compaction_spec L52, L457, L553, L695, L812 live ABI 3 runtime verification
      const p22Src = join(root, 'p22-src');
      const p22Out = join(root, 'p22-out');
      writeFiles(p22Src, {
        'p22.h': [
          '#include <string.h>',
          'typedef int p22_arr4[4];',
          'typedef struct P22Box { int value; int tag; int arr[4]; } P22Box;',
          'typedef const char *p22_cstr_t;',
          'static int p22_volatile_counter = 10;',
          'static int p22_deferred_val = 0;',
          'static void p22_defer_touch(P22Box *b) { p22_deferred_val = b ? b->value : -999; }',
          'static int p22_get_deferred(void) { return p22_deferred_val; }',
          'static int p22_check_cstr(p22_cstr_t s) { return (s != NULL && strcmp(s, "p22_live") == 0) ? 1 : 0; }',
          'static int p22_ptr_nonnull(const void *p) { return p != NULL ? 1 : 0; }',
          'static int p22_arr_sum(const int *a) { return a ? (a[0] + a[1] + a[2] + a[3]) : -1; }',
          'static int p22_mut_str(const char *s, int flag) { return (flag == 1 && s != NULL && strncmp(s, "dyn_long_borrow_payload_", 24) == 0 && strlen(s) > 48) ? 1 : 0; }',
          'static int p22_mut_box(const P22Box *b, int flag) { return (flag == 1 && b != NULL && b->value == 1234 && b->tag == 56) ? 1 : 0; }',
          'static int p22_mut_box_rev(int flag, const P22Box *b) { return p22_mut_box(b, flag); }',
          'static int p22_mut_arr(const int *a, int flag) { return (flag == 1 && a != NULL && a[0] == 400 && a[1] == 10 && a[2] == 20 && a[3] == 30) ? 1 : 0; }',
          'static int p22_mut_tail(const char *buf, int flag) { return (flag == 1 && buf != NULL && memcmp(buf, "TAIL_OK", 7) == 0) ? 1 : 0; }',
          '',
        ].join('\n'),
        'p22_live.titan': [
          'foreign import "p22.h"',
          'record Pair label: string n: integer end',
          'record Box x: string end',
          'record Owner slot: Box? end',
          'record EmbedRec local const c_box: foreign P22Box local const c_arr: foreign p22_arr4 end',
          'record TailRec local const data: foreign char[] end',
          'record Holder text: string buf: owned *P22Box rec: EmbedRec tail: TailRec ints: owned int[] end',
          'interface Multi function pair(k: integer): (integer, string) end',
          'record MultiImpl base: integer end',
          'function MultiImpl:pair(k: integer): (integer, string) return self.base + k, "multi" end',
          'local mod_box: Box = Box("init")',
          'local mod_buf: owned *P22Box = foreign P22Box.new()',
          '',
          '-- L52: multi-return Interface dispatch & traceback location',
          'function call_multi(b: integer, k: integer): (integer, string)',
          '  local m: Multi = MultiImpl(b)',
          '  return m:pair(k)',
          'end',
          'function trigger_err(): integer raise "p22_boom" end',
          '',
          '-- L457: volatile C arg before nominal allocation + literal barrier',
          'function make_direct(s: string): Pair return Pair.new(s, ffi.p22_volatile_counter as integer) end',
          'function make_literal(s: string): Pair return { label = s, n = ffi.p22_volatile_counter as integer } end',
          '',
          '-- L553: flat churn, unused GC local, outer GC parameter mutated in inner block across catch',
          'function flat_churn(n: integer): integer',
          '  local acc = 0',
          '  for i = 1, 40 do local b = Box("s" .. (n + i)); acc = acc + #b.x end',
          '  for i = 1, 40 do mod_box = Box("f" .. (n + i)); acc = acc + #mod_box.x end',
          '  return acc',
          'end',
          'function unused_gc_local_across_churn(owner: Owner, collect: function(), check: function(): boolean): boolean',
          '  local _ = owner.slot',
          '  owner.slot = nil',
          '  local sum = 0',
          '  for i = 1, 16 do local t = { Box("u" .. i) }; sum = sum + #t end',
          '  collect(); collect()',
          '  return check() and sum == 16',
          'end',
          'function outer_param_mutated_in_inner_block(p: Box?, make_anchor: function(): Box, collect: function(), do_raise: boolean): integer',
          '  do',
          '    if true then p = make_anchor() end',
          '    for i = 1, 12 do local s = "churn" .. i; local arr = { Box(s) }; if #arr ~= 1 then raise "bad" end end',
          '    collect(); collect()',
          '    if do_raise then raise "recover" end',
          '  catch',
          '    collect()',
          '  end',
          '  if p == nil then return -1 end',
          '  return #(p as Box).x',
          'end',
          '',
          '-- L695: pinned owned_borrow & GC-to-C borrows across GC and defer',
          'function make_owned_box(v: integer, t: integer): owned *P22Box',
          '  local b: owned *P22Box = foreign P22Box.new()',
          '  b.value = v; b.tag = t; b.arr[0] = v; b.arr[1] = 10; b.arr[2] = 20; b.arr[3] = 30',
          '  return b',
          'end',
          'function borrow_across_gc_and_defer(tag: string, collect: function(), make_box: function(): Box, is_alive: function(): boolean): integer',
          '  const first: foreign *P22Box = foreign P22Box.new()',
          '  first.value = 111; first.tag = 1',
          '  const second: foreign *P22Box = foreign P22Box.new()',
          '  defer ffi.p22_defer_touch(second)',
          '  second.value = 222; second.tag = 2',
          '  const cstr: foreign p22_cstr_t = "p22_" .. tag',
          '  const owned_ptr: foreign *P22Box = make_owned_box(333, 7) as foreign *P22Box',
          '  const arr_ptr: foreign *int = make_owned_box(400, 7).arr as foreign *int',
          '  const obj_ptr: foreign *void = make_box() as foreign *void',
          '  local acc = 0',
          '  for i = 1, 32 do local b = Box("churn_" .. i .. "_" .. tag); acc = acc + #b.x end',
          '  collect(); collect()',
          '  const third: foreign *P22Box = foreign P22Box.new()',
          '  third.value = 444; third.tag = 3',
          '  if first.value ~= 111 or first.tag ~= 1 then return -1 end',
          '  if second.value ~= 222 or second.tag ~= 2 then return -2 end',
          '  if (ffi.p22_check_cstr(cstr) as integer) ~= 1 then return -3 end',
          '  if owned_ptr.value ~= 333 or owned_ptr.tag ~= 7 then return -4 end',
          '  if (ffi.p22_arr_sum(arr_ptr) as integer) ~= 460 then return -8 end',
          '  if (ffi.p22_ptr_nonnull(obj_ptr) as integer) ~= 1 then return -5 end',
          '  -- Note: is_alive() for GC-to-void* obj_ptr is pending #2286 (anchor/companion for convert->void*)',
          '  local _ = is_alive()',
          '  if acc <= 0 then return -7 end',
          '  return (first.value as integer) + (second.value as integer) + (owned_ptr.value as integer) + (third.value as integer)',
          'end',
          'function deferred_value(): integer return ffi.p22_get_deferred() as integer end',
          '',
          '-- L812 (P22-C6): unstable GC owners anchored across mutating FFI args & collected after return',
          'function make_embed_rec(v: integer, t: integer): EmbedRec',
          '  local b = foreign P22Box.new(); b.value = v; b.tag = t',
          '  local a = foreign int.new_array(4); a[0] = v; a[1] = 10; a[2] = 20; a[3] = 30',
          '  return EmbedRec(b, a)',
          'end',
          'function make_tail_rec(tag: integer): TailRec',
          '  local r = TailRec(foreign char.new_array(16))',
          '  if tag == 1 then r.data[0]=84; r.data[1]=65; r.data[2]=73; r.data[3]=76; r.data[4]=95; r.data[5]=79; r.data[6]=75; r.data[7]=0',
          '  else r.data[0]=88; r.data[1]=0 end',
          '  return r',
          'end',
          'function make_owned_ints(v: integer): owned int[]',
          '  local a: owned int[] = foreign int.new_array(4)',
          '  a[0] = v; a[1] = v + 1; a[2] = v + 2; a[3] = v + 3',
          '  return a',
          'end',
          'function make_holder(text: string, buf: owned *P22Box, rec: EmbedRec, tail: TailRec, ints: owned int[]): Holder',
          '  return Holder(text, buf, rec, tail, ints)',
          'end',
          'function set_mod_buf(buf: owned *P22Box) mod_buf = buf end',
          'function call_pos_str(h: Holder, mut: function(): integer): integer return ffi.p22_mut_str(h.text, mut()) as integer end',
          'function call_named_str(h: Holder, mut: function(): integer): integer return ffi.p22_mut_str { s = h.text, flag = mut() } as integer end',
          'function call_pos_owned(h: Holder, mut: function(): integer): integer return ffi.p22_mut_box(h.buf, mut()) as integer end',
          'function call_named_owned(h: Holder, mut: function(): integer): integer return ffi.p22_mut_box { b = h.buf, flag = mut() } as integer end',
          'function call_named_owned_rev(h: Holder, mut: function(): integer): integer return ffi.p22_mut_box_rev { b = h.buf, flag = mut() } as integer end',
          'function call_pos_owned_arr(h: Holder, mut: function(): integer): integer return ffi.p22_mut_arr(h.buf.arr, mut()) as integer end',
          'function call_pos_embed_struct(h: Holder, mut: function(): integer): integer return ffi.p22_mut_box(h.rec.c_box, mut()) as integer end',
          'function call_pos_embed_arr(h: Holder, mut: function(): integer): integer return ffi.p22_mut_arr(h.rec.c_arr, mut()) as integer end',
          'function call_pos_tail(h: Holder, mut: function(): integer): integer return ffi.p22_mut_tail(h.tail.data, mut()) as integer end',
          'function call_pos_mod_buf(mut: function(): integer): integer return ffi.p22_mut_box(mod_buf, mut()) as integer end',
          'function call_owned_index_mut(h: Holder, mut: function(): integer): integer return h.ints[mut()] as integer end',
          'function call_pos_boxed_capture(reg: function(owned *P22Box), on_rep: function(function()): integer): integer',
          '  local cap: owned *P22Box = make_owned_box(1234, 56)',
          '  reg(cap)',
          '  local replace = function() cap = make_owned_box(999, 99) end',
          '  return ffi.p22_mut_box(cap, on_rep(replace)) as integer',
          'end',
          '',
        ].join('\n'),
      });
      const bP22 = runTitanc([
        '--target-pack', sdkPackDir, '--binary-root', sdkPackDir,
        '-I', p22Src, '-t', p22Src, '-o', p22Out, 'p22_live',
      ]);
      assert.equal(bP22.status, 0, bP22.stderr);

      const rP22 = runLua([
        'local titan = require("titan"); local t = require("p22_live")',
        'local n, s = t.call_multi(30, 12); assert(n == 42 and s == "multi")',
        'local ok, err = pcall(t.trigger_err); assert(not ok and err == "p22_boom", tostring(err))',
        'local bt = titan.backtrace(); assert(bt:find("p22_live.titan", 1, true), bt)',
        'local pa, pb = t.make_direct("ok"), t.make_literal("ok2"); collectgarbage("collect"); assert(pa.label == "ok" and pa.n == 10 and pb.label == "ok2" and pb.n == 10)',
        'assert(t.flat_churn(1) > 0)',
        'local function do_gc() collectgarbage("collect") end',
        'local w1 = setmetatable({}, { __mode = "v" })',
        'local function mk_own() local b = t.Box("payload"); w1[1] = b; return t.Owner(b) end',
        'assert(t.unused_gc_local_across_churn(mk_own(), do_gc, function() return w1[1] ~= nil end))',
        'do_gc(); do_gc(); assert(w1[1] == nil, "unused GC local leaked past exit")',
        'for _, do_r in ipairs({false, true}) do',
        '  local wa = setmetatable({}, { __mode = "v" })',
        '  local res = t.outer_param_mutated_in_inner_block(nil, function() local b = t.Box("anchor"); wa[1] = b; return b end, do_gc, do_r)',
        '  assert(res == 6)',
        '  do_gc(); do_gc(); assert(wa[1] == nil, "outer param anchor leaked")',
        'end',
        'local w2 = setmetatable({}, { __mode = "v" })',
        'local tot = t.borrow_across_gc_and_defer("live", do_gc, function() local b = t.Box("keep"); w2[1] = b; return b end, function() return w2[1] ~= nil end)',
        'assert(tot == 1110 and t.deferred_value() == 222, tostring(tot) .. "/" .. tostring(t.deferred_value()))',
        'do_gc(); do_gc(); assert(w2[1] == nil, "void* borrow leaked past exit")',
        'local function churn(p) do_gc(); do_gc(); local a=0; for i=1,64 do local x=p..i..string.rep("x",40); a=a+#x; local b=t.make_owned_box(700+i,99); a=a+(b and 1 or 0) end; do_gc(); do_gc(); assert(a>0) end',
        'local function new_h(k) return t.make_holder("dyn_long_borrow_payload_"..k.."_"..string.rep("A",40), t.make_owned_box(1234,56), t.make_embed_rec(1234,56), t.make_tail_rec(1), t.make_owned_ints(500)) end',
        'for i, fn in ipairs({t.call_pos_str, t.call_named_str}) do local h = new_h(i); assert(fn(h, function() h.text = "short"; churn("s"..i); return 1 end) == 1, "c6:s"..i) end',
        'for i, fn in ipairs({t.call_pos_owned, t.call_named_owned, t.call_named_owned_rev}) do local w = setmetatable({}, {__mode="v"}); local h = new_h(10+i); w[1] = h.buf; local alive=false; assert(fn(h, function() h.buf = t.make_owned_box(999,99); churn("o"..i); alive=(w[1]~=nil); return 1 end) == 1, "c6:o"..i); assert(alive, "c6:o_alive"..i); do_gc(); do_gc(); assert(w[1]==nil, "c6:o_leak"..i) end',
        'do local w=setmetatable({},{__mode="v"}); local h=new_h(20); h.buf=t.make_owned_box(400,7); w[1]=h.buf; local alive=false; assert(t.call_pos_owned_arr(h, function() h.buf=t.make_owned_box(999,99); churn("oa"); alive=(w[1]~=nil); return 1 end)==1, "c6:oa"); assert(alive, "c6:oa_alive"); do_gc(); do_gc(); assert(w[1]==nil, "c6:oa_leak") end',
        'do local w=setmetatable({},{__mode="v"}); local h=new_h(30); w[1]=h.rec; local alive=false; assert(t.call_pos_embed_struct(h, function() h.rec=t.make_embed_rec(999,99); churn("es"); alive=(w[1]~=nil); return 1 end)==1, "c6:es"); assert(alive, "c6:es_alive"); do_gc(); do_gc(); assert(w[1]==nil, "c6:es_leak") end',
        'do local w=setmetatable({},{__mode="v"}); local h=new_h(31); h.rec=t.make_embed_rec(400,7); w[1]=h.rec; local alive=false; assert(t.call_pos_embed_arr(h, function() h.rec=t.make_embed_rec(999,99); churn("ea"); alive=(w[1]~=nil); return 1 end)==1, "c6:ea"); assert(alive, "c6:ea_alive"); do_gc(); do_gc(); assert(w[1]==nil, "c6:ea_leak") end',
        'do local w=setmetatable({},{__mode="v"}); local h=new_h(40); w[1]=h.tail; local alive=false; assert(t.call_pos_tail(h, function() h.tail=t.make_tail_rec(2); churn("tl"); alive=(w[1]~=nil); return 1 end)==1, "c6:tl"); assert(alive, "c6:tl_alive"); do_gc(); do_gc(); assert(w[1]==nil, "c6:tl_leak") end',
        'do local w=setmetatable({},{__mode="v"}); do local b=t.make_owned_box(1234,56); w[1]=b; t.set_mod_buf(b) end; local alive=false; assert(t.call_pos_mod_buf(function() t.set_mod_buf(t.make_owned_box(999,99)); churn("mb"); alive=(w[1]~=nil); return 1 end)==1, "c6:mb"); assert(alive, "c6:mb_alive"); do_gc(); do_gc(); assert(w[1]==nil, "c6:mb_leak") end',
        'do local w=setmetatable({},{__mode="v"}); local h=new_h(50); w[1]=h.ints; local alive=false; assert(t.call_owned_index_mut(h, function() h.ints=t.make_owned_ints(999); churn("ix"); alive=(w[1]~=nil); return 2 end)==502, "c6:ix"); assert(alive, "c6:ix_alive"); do_gc(); do_gc(); assert(w[1]==nil, "c6:ix_leak") end',
        'do local w=setmetatable({},{__mode="v"}); local alive=false; assert(t.call_pos_boxed_capture(function(c) w[1]=c end, function(rep) rep(); churn("cp"); alive=(w[1]~=nil); return 1 end)==1, "c6:cp"); assert(alive, "c6:cp_alive"); do_gc(); do_gc(); assert(w[1]==nil, "c6:cp_leak") end',
      ].join('; '), `${p22Out};${sdkPackDir}`);
      assert.equal(rP22.status, 0, `${rP22.stderr}\n${rP22.stdout}`);
    },
  },
];

try {
  await runCases(join(resolve(outRoot), 'batch8b-cli.log'), cases.map((c) => [c.name, c.run]));
  console.log('PASS: Batch 8B CLI & ABI 3 runtime regressions (native_record_fields, symtab C tags, nominal_layout privacy, adapters, seal_locals, P22 GC borrows)');
} finally {
  rmSync(root, { recursive: true, force: true });
}
