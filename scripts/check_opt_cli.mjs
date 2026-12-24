// Titan's optimizer must not change what a program does. Build one program
// with --opt and with --no-opt, and compare both outputs with the expected one.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { runCases } from './compiler_cases.mjs';

const [out, driver, sdk] = process.argv.slice(2);
assert(sdk, 'usage: check_opt_cli.mjs OUT DRIVER SDK');
mkdirSync(out, { recursive: true });
const root = mkdtempSync(join(resolve(out), 'opt-'));
const env = { ...process.env, TITAN_ROOT: resolve(sdk) };

writeFileSync(join(root, 'carriers.h'), 'static inline unsigned long long widest(void) { return ~0ULL; }\n');
// Each line is a name, then what the call returned or how it raised.
const cases = [
  // Every value is a boolean condition, and nil can stand in for a callable.
  ['nil is boolean', 'nil_is_boolean(nil)', 'true'],
  ['nil is function', 'nil_is_function(nil)', 'true'],
  ['nil is pointer', 'nil_is_pointer(nil)', 'true'],
  ['nil is C array', 'nil_is_c_array(nil)', 'true'],
  ['nil is C bool', 'nil_is_c_bool(nil)', 'false'],
  ['integer is not nil', 'integer_is_nil(3)', 'false'],
  ['callable nil', 'negated(nil)', 'true'],
  ['callable false', 'negated(false)', 'true'],
  ['callable function', 'negated(io.print)', 'false'],
  ['callable == nil', 'callable_is_nil(nil)', 'true'],
  ['optional callable', 'optional_callable(nil)', 'true'],
  ['optional false callable', 'optional_truth(false)', 'false'],
  ['present callable', 'present_callable(nil)', 'raised'],
  // Boxing a wide C integer can raise even when the box is never used.
  ['boxed wide == nil', 'boxed_wide_is_nil()', 'raised'],
  ['discarded wide', 'discarded_wide()', 'raised'],
  ['optional wide', 'optional_wide()', 'false'],
  // A type test accepts values that the strict guard for that type rejects.
  ['strict integer', 'strict_integer(2.0)', 'raised'],
  ['strict boolean', 'strict_boolean("text")', 'raised'],
  ['two wrappers', 'wrappers_are_equal(Node(1))', 'false'],
  ['division', 'divide_by_zero(1 > 2)', 'raised'],
  ['signed zero', '1.0 / signed_zero()', '-inf'],
  // Inline Map read probes and #s must match the helper paths.
  ['map int hit and miss', 'map_int_probe()', '15'],
  ['map str hit and long', 'map_str_probe()', '28'],
  ['string length', 'string_lengths()', '0:3:64'],
  // Equality in line must match the runtime.
  ['optional equality', 'optional_equality(nil, nil)', 'true:false:false:true'],
  ['present equality', 'optional_equality(true, 0.0 / 0.0)', 'false:true:false:false'],
  ['array equality', 'array_equality({1})', 'true:true:false'],
  ['string equality', 'string_equality(40)', 'true:false:false'],
  ['long string equality', 'string_equality(41)', 'true:false:false'],
];
writeFileSync(join(root, 'main.titan'), `local io = import "io"
local strings = import "string"
foreign import "carriers.h"

record Node
  const id: integer
end
interface Identified
  function get(): integer
end
function Node:get(): integer return self.id end

local function nil_is_boolean(v: value): boolean
  if v is boolean then return v == nil end
  return false
end
local function nil_is_function(v: value): boolean
  if v is function (integer): integer then return v == nil end
  return false
end
local function nil_is_pointer(v: value): boolean
  if v is foreign *void then return v == nil end
  return false
end
local function nil_is_c_array(v: value): boolean
  if v is foreign int[] then return v == nil end
  return false
end
local function nil_is_c_bool(v: value): boolean
  if v is foreign bool then return v == nil end
  return false
end
local function integer_is_nil(v: value): boolean
  if v is integer then return v == nil end
  return true
end
local function negated(v: value): boolean
  local f: function (): () = v
  return not f
end
local function callable_is_nil(v: value): boolean
  local f: function (): () = v
  return (f as value) == nil
end
local function optional_callable(v: value): boolean
  local f: function (): () = v
  local held: (function (): ())? = f
  return held == nil
end
local function optional_truth(v: value): boolean
  local f: function (): () = v
  local held: (function (): ())? = f
  if held then return true end
  return false
end
local function present_callable(v: value): boolean
  local f: function (): () = v
  local held: (function (): ())? = f
  local again: function (): () = held
  return again == f
end
local function boxed_wide_is_nil(): boolean
  return (ffi.widest() as value) == nil
end
local function discarded_wide(): boolean
  local unused: value = ffi.widest()
  return true
end
local function optional_wide(): boolean
  local held: (foreign unsigned long long)? = ffi.widest()
  return held == nil
end
local function strict_integer(v: value): integer
  if v is integer then
    local exact: integer = v
    return exact
  end
  return 0
end
local function strict_boolean(v: value): boolean
  if v is boolean then
    local exact: boolean = v
    return exact
  end
  return false
end
local function wrappers_are_equal(node: Node): boolean
  local a: Identified = node
  local b: Identified = node
  return a == b
end
local function divide_by_zero(flag: boolean): integer
  local unused = 7 // (2 - 2)
  if flag then return unused end
  return 1
end
local function signed_zero(): float return 0.0 * -1.0 end
local function map_int_probe(): integer
  const m: {integer: integer} = {[1] = 10, [2] = 5, [0] = 3, [-1] = 2}
  const miss = m[99] or 0
  return (m[1] or 0) + (m[2] or 0) + miss + (m[0] or 0) - (m[-1] or 0) - 1
end
local function map_str_probe(): integer
  const long_key = strings.rep("k", 64)
  const m: {string: integer} = {["alpha"] = 11, [long_key] = 17}
  return (m["alpha"] or 0) + (m[long_key] or 0) + (m["absent"] or 0)
end
local function string_lengths(): string
  const long_text = strings.rep("x", 64)
  return strings.tostring(#"") .. ":" .. strings.tostring(#"a\\0b") .. ":" .. strings.tostring(#long_text)
end
local function optional_equality(flag: boolean?, number: float?): string
  const text = strings.tostring
  return text(flag == nil) .. ":" .. text(flag == true) .. ":" .. text(flag == false) .. ":" .. text(number == number)
end
local function array_equality(list: {integer}): string
  const held: {integer}? = list
  return strings.tostring(held == list) .. ":" .. strings.tostring(held == held) .. ":" .. strings.tostring(held == {1})
end
local function string_equality(size: integer): string
  const held: string? = strings.rep("x", size)
  const same, other = strings.rep("x", size), strings.rep("x", size - 1) .. "y"
  return strings.tostring(held == same) .. ":" .. strings.tostring(other == same) .. ":" .. strings.tostring(held == other)
end

local function show(name: string, run: function (): value)
  io.print(name .. ": " .. strings.tostring(run()))
catch
  io.print(name .. ": raised")
end

function main(_: {string}): integer
${cases.map(([name, call]) => `  show(${JSON.stringify(name)}, function (): value return ${call} end)`).join('\n')}
  return 0
end
`);

// The types decide each of these, so that `--opt` needs no runtime call.
writeFileSync(join(root, 'typed_equality.titan'), `record Node
  const id: integer
end
function booleans(a: boolean, b: boolean): boolean return a == b end
function optional_booleans(a: boolean?, b: boolean?): boolean return a ~= b end
function numbers(a: integer?, b: integer, c: float?, d: float?): boolean return a == b and c ~= d end
function records(a: Node, b: Node, c: Node?): boolean return a == b or b == c end
function arrays(a: {integer}, b: {integer}, c: {integer}?): boolean return a == b or c ~= a end
`);

const run = (command, args) => {
  const child = spawnSync(command, args, { cwd: root, env, encoding: 'utf8' });
  assert.equal(child.status, 0, `${command} ${args.join(' ')}: ${child.stdout}${child.stderr}`);
  return child.stdout;
};
const expected = cases.map(([name, , result]) => `${name}: ${result}\n`).join('');
await runCases(join(out, 'opt.log'), ['--no-opt', '--opt'].map((flag) => [`cli.opt.test_program_behavior_with${flag.replaceAll('-', '_')}`, () => {
  const exe = join(root, `program${flag}`);
  run(resolve(driver), ['-q', flag, '-I', '.', '-t', '.', '-o', `out${flag}`, '--exe', exe, 'main']);
  assert.equal(run(exe, []), expected);
  run(resolve(driver), ['-q', flag, '-c', '--emit-llvm', '-t', '.', '-o', `ir${flag}`, 'typed_equality']);
  const calls = /call .*@titan_value_equal\(/.test(readFileSync(join(root, `ir${flag}`, 'typed_equality.ll'), 'utf8'));
  assert.equal(calls, flag === '--no-opt');
}]));
