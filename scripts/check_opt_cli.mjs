// Titan's optimizer must not change what a program does. Build one program
// with --opt and with --no-opt for each target, and compare every output with the
// expected one. A second program checks that inlined calls keep their traceback.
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
  // Inlined bodies, removed objects and calls that skip their dispatch.
  ['temporary records', 'records_in_loop(10)', '165.0'],
  ['mutable record', 'mutable_record(5)', '75'],
  ['union chain', 'union_chain(41) .. ":" .. union_chain(-1) .. ":" .. union_chain(900)', '23:-8:-5'],
  ['generic union', 'generic_union(8) + generic_union(-8)', '-4'],
  ['callback', 'callback_total()', '60'],
  ['early return', 'first_above(15) .. ":" .. first_above(99)', '20:-1'],
  ['separate cells', 'separate_cells()', '1:1:2'],
  ['bound method', 'bound_twice(Node(4))', '8'],
  ['wrapper field', 'wrapper_field(Node(4))', '4.5'],
  ['wrapper escape', 'wrapper_escape(Node(4))', 'false'],
  ['nil callback', 'call_through(nil)', 'raised'],
  ['late failure', 'raises_after_write()', '1'],
  // A removed object must not let go of what it kept alive.
  ['record keeps its field', 'kept_by_record()', 'true'],
  ['closure keeps its capture', 'kept_by_closure()', 'true'],
  ['bound method keeps its receiver', 'kept_by_method()', 'true'],
  ['call keeps its argument', 'kept_by_call()', 'true'],
  ['kept after its field is cleared', 'kept_from_field()', 'true'],
  ['argument kept after its field is cleared', 'kept_from_argument()', 'true'],
  ['argument kept until a raise', 'kept_until_raise()', 'true'],
  ['closure keeps a shared variable', 'kept_by_shared_variable()', 'true'],
  ['call keeps a shared variable', 'kept_by_shared_call()', 'true'],
  ['unused argument waits for the next one', 'waits_in_call()', 'true'],
  ['unused member waits for the next one', 'waits_in_record()', 'true'],
  ['unused payload waits for the next one', 'waits_in_union()', 'true'],
  ['operand waits for a nil result', 'waits_in_comparison()', 'true'],
  ['operand waits for a nil member', 'waits_for_member()', 'true'],
  ['called closure waits for its argument', 'waits_as_closure()', 'true'],
  ['called method waits for its argument', 'waits_as_method()', 'true'],
  ['receiver waits for its argument', 'waits_as_receiver()', 'true'],
  ['called method kept during its body', 'kept_as_method(false)', 'true'],
  ['called method kept until its body raises', 'kept_as_method(true)', 'true'],
  ['operand waits for a call that raises', 'waits_for_raise()', 'true'],
  ['unread guard stays unread across a call', 'skips_guard(123, false)', '7'],
  ['object waits in an unread integer guard', 'waits_unchecked()', 'true'],
  ['record argument waits for a call that raises', 'raises_in_record()', 'true'],
  ['union waits on a path that skips its test', 'waits_on_path(looked)', 'true'],
  ['inline C array waits for a call that can raise', 'bundled(false).marker + bundled(false).left[1]', '7'],
  ['inline C array waits for a call that always raises', 'never_bundled()', 'later'],
  ['address of a C temporary', 'reads_temporary(5)', '5'],
  ['address of a C temporary waits for a call', 'temporary_waits(5, false)', '45'],
  ['smallest of a fixed list', 'smallest(7) + smallest(5, 3) + smallest(4, 6, 2, 8)', '12'],
  ['library minimum', 'math.imin(5, 3) + math.imax(5, 3, 9)', '12'],
  ['library float minimum keeps the sign of zero', '1.0 / math.min(-0.0, 0.0) < 0.0', 'true'],
  ['index past a fixed list', 'past_the_end(1)', 'true'],
  ['trailing object is kept until the call ends', 'waits_in_tail()', 'true'],
  ['guard in a variadic body raises after the call', 'guards_late(123, false, 42)', 'early'],
  ['unread payload waits before a shared case', 'waits_before_case(true)', 'true'],
  ['unused union checks its bound', 'unused_bound()', 'raised'],
  ['matched union checks its bound', 'matched_bound()', 'raised'],
  ['joined union checks its bound', 'joined_bound(true)', 'raised'],
  ['unused record checks its bound', 'unused_record_bound()', 'raised'],
];
writeFileSync(join(root, 'main.titan'), `local io = import "io"
local math = import "math"
local gc = import "gc"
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

record Vec
  const x: float
  const y: float
end
function Vec:add(other: Vec): Vec return Vec(self.x + other.x, self.y + other.y) end
function Vec:scaled(k: float): Vec return Vec(self.x * k, self.y * k) end
local function records_in_loop(n: integer): float
  local total = 0.0
  local step = Vec(1.0, 2.0)
  for i = 1, n do total = total + step:scaled(i + 0.0):add(step).y end
  return total + n * 3.5
end
record Tally
  sum: integer
  count: integer
end
local function mutable_record(n: integer): integer
  local t = Tally(0, 0)
  for i = 1, n do
    t.sum = t.sum + i
    t.count = t.count + 1
  end
  return t.sum * t.count
end
union Checked
  ok(integer)
  err(string)
end
local function halve(n: integer): Checked
  if n < 0 then return Checked.err("negative") end
  return Checked.ok(n >> 1)
end
local function bump(n: integer): Checked
  if n > 400 then return Checked.err("large") end
  return Checked.ok(n + 3)
end
local function union_chain(n: integer): integer
  case halve(n)
  when ok(half) then
    case bump(half)
    when ok(next) then return next
    when err(message) then return -#message
    end
  when err(message) then return -#message
  end
end
union Result<|T, E|>
  good(T)
  bad(E)
end
local function parsed(n: integer): Result<|integer, string|>
  if n < 0 then return Result<|integer, string|>.bad("negative") end
  return Result<|integer, string|>.good(n >> 1)
end
local function generic_union(n: integer): integer
  case parsed(n)
  when good(half) then return half
  when bad(message) then return -#message
  end
end
local function each(items: {integer}, visit: function(integer): ())
  for i = 1, #items do visit(items[i]) end
end
local function callback_total(): integer
  local total = 0
  for _round = 1, 2 do
    local sum = 0
    each({5, 10, 15}, function(n: integer) sum = sum + n end)
    total = total + sum
  end
  return total
end
local function find(items: {integer}, accept: function(integer): (boolean)): integer
  for i = 1, #items do if accept(items[i]) then return items[i] end end
  return -1
end
local function first_above(limit: integer): integer
  return find({10, 20, 30}, function(n: integer): boolean return n > limit end)
end
local function separate_cells(): string
  local counters: {function(): (integer)} = {}
  for i = 1, 2 do
    local n = 0
    counters[i] = function(): integer n = n + 1; return n end
  end
  const first, second, again = counters[1](), counters[2](), counters[1]()
  return first .. ":" .. second .. ":" .. again
end
local function bound_twice(node: Node): integer
  local get: function(): (integer) = node:get
  return get() + get()
end
interface Weighed
  weight: float
  function get(): integer
end
record Stone
  const weight: integer
  const spread: float
end
function Stone:get(): integer return self.weight end
local function wrapper_field(node: Node): float
  local held: Weighed = Stone(node.id, 0.5)
  return held.weight + 0.5
end
local kept: {Identified} = {}
local function wrapper_escape(node: Node): boolean
  local held: Identified = node
  kept[1] = held
  local other: Identified = node
  return held:get() == 4 and kept[1] == other
end
local function apply(f: function(integer): (integer), n: integer): integer return f(n) end
local function call_through(v: value): integer
  local f: function(integer): (integer) = v
  return apply(f, 1)
end
local progress: integer = 0
local function advance(tally: Tally): integer
  tally.sum = tally.sum + 1
  progress = tally.sum
  return 1 // (tally.sum - 1)
end
local function raises_after_write(): integer
  advance(Tally(0, 0))
  return 0
catch
  return progress
end

record Token
  id: integer
end
record Keeper
  const token: Token
end
function Token:number(): integer return self.id end
local function tracked(seen: {string: Token}): Token
  const token = Token(1)
  gc.weak(seen)
  seen["token"] = token
  return token
end
local function kept_by_record(): boolean
  const seen: {string: Token} = {}
  local keeper = Keeper(tracked(seen))
  gc.collect()
  return seen["token"] ~= nil
end
local function kept_by_closure(): boolean
  const seen: {string: Token} = {}
  local read: (function(): (integer))
  do
    const token = tracked(seen)
    read = function(): integer return token.id end
  end
  const before = read()
  gc.collect()
  return before == 1 and seen["token"] ~= nil
end
local function kept_by_method(): boolean
  const seen: {string: Token} = {}
  local read: function(): (integer) = tracked(seen):number
  const before = read()
  gc.collect()
  return before == 1 and seen["token"] ~= nil
end
local function survives(token: Token, seen: {string: Token}): boolean
  const id = token.id
  gc.collect()
  return id == 1 and seen["token"] ~= nil
end
local function kept_by_call(): boolean
  const seen: {string: Token} = {}
  return survives(tracked(seen), seen)
end
-- The holder drops its reference while a local or a call still has one.
record Drawer
  item: value
end
record Envelope
  const item: value
end
local function reads_and_clears(drawer: Drawer, seen: {string: Token}): boolean
  local envelope = Envelope(drawer.item)
  drawer.item = nil
  gc.collect()
  return seen["token"] ~= nil
end
local function kept_from_field(): boolean
  const seen: {string: Token} = {}
  return reads_and_clears(Drawer(tracked(seen)), seen)
end
local function clears(item: value, drawer: Drawer, seen: {string: Token}): boolean
  drawer.item = nil
  gc.collect()
  return seen["token"] ~= nil
end
local function passes_field(drawer: Drawer, seen: {string: Token}): boolean
  return clears(drawer.item, drawer, seen)
end
local function kept_from_argument(): boolean
  const seen: {string: Token} = {}
  return passes_field(Drawer(tracked(seen)), seen)
end
local function consume(token: Token, seen: {string: Token}, fail: boolean): boolean
  if fail then
    gc.collect()
    raise seen["token"] ~= nil
  end
  return token.id == 1
end
local function consumes(seen: {string: Token}, fail: boolean): boolean
  return consume(tracked(seen), seen, fail)
end
local function kept_until_raise(): value
  const seen: {string: Token} = {}
  return consumes(seen, true) and "returned"
catch
  return error
end
local function counter(seen: {string: Token}): function(): (integer)
  local item = tracked(seen)
  return function(): integer
    item = Token(item.id + 1)
    return item.id
  end
end
local function kept_by_shared_variable(): boolean
  const seen: {string: Token} = {}
  local read = counter(seen)
  gc.collect()
  return seen["token"] ~= nil
end
local function collector(seen: {string: Token}): function(boolean): (boolean)
  local item = tracked(seen)
  return function(change: boolean): boolean
    if change then item = Token(2) end
    gc.collect()
    return seen["token"] ~= nil
  end
end
local function kept_by_shared_call(): boolean
  const seen: {string: Token} = {}
  return collector(seen)(false)
end
-- An operand is evaluated and then waits while the next one collects.
record Pair
  const token: Token
  const seen: boolean
end
union Report
  found(token: Token, seen: boolean)
  missing()
end
local function look(seen: {string: Token}): boolean
  gc.collect()
  return seen["token"] ~= nil
end
local function second(token: Token, found: boolean): boolean return found end
local function waits_in_call(): boolean
  const seen: {string: Token} = {}
  return second(tracked(seen), look(seen))
end
local function waits_in_record(): boolean
  const seen: {string: Token} = {}
  return Pair(tracked(seen), look(seen)).seen
end
local looked = false
local function look_and_note(seen: {string: Token}): boolean
  looked = look(seen)
  return looked
end
local function ignore(flag: boolean, n: integer): integer return n end
local function tests_report(seen: {string: Token}): integer
  return ignore(Report.found(tracked(seen), look_and_note(seen)) is Report, 1)
end
local function waits_in_union(): boolean
  const seen: {string: Token} = {}
  return tests_report(seen) == 1 and looked
end
local function look_quietly(seen: {string: Token}): nil
  looked = look(seen)
  return nil
end
local function waits_in_comparison(): boolean
  const seen: {string: Token} = {}
  const same = (tracked(seen) as value) == look_quietly(seen)
  return looked and not same
end
record Blank
  const empty: nil
end
local function look_blankly(seen: {string: Token}): Blank
  looked = look(seen)
  return Blank(nil)
end
local function waits_for_member(): boolean
  const seen: {string: Token} = {}
  const same = (tracked(seen) as value) == look_blankly(seen).empty
  return looked and not same
end
-- What is called can itself be watched, and its maker's variables are gone.
interface Passing
  function pass(flag: boolean): boolean
end
record Relay
  const id: integer
end
function Relay:pass(flag: boolean): boolean return flag end
local function make_closure(seen: {string: function(boolean): (boolean)}): function(boolean): (boolean)
  const made = function(flag: boolean): boolean return flag end
  seen["made"] = made
  return made
end
local function make_method(seen: {string: function(boolean): (boolean)}): function(boolean): (boolean)
  const made: function(boolean): (boolean) = Relay(1):pass
  seen["made"] = made
  return made
end
local function look_callable(seen: {string: function(boolean): (boolean)}): boolean
  gc.collect()
  return seen["made"] ~= nil
end
local function make_receiver(seen: {string: Passing}): Passing
  const made: Passing = Relay(1)
  seen["made"] = made
  return made
end
local function look_receiver(seen: {string: Passing}): boolean
  gc.collect()
  return seen["made"] ~= nil
end
local function waits_as_closure(): boolean
  const seen: {string: function(boolean): (boolean)} = {}
  gc.weak(seen)
  return make_closure(seen)(look_callable(seen))
end
local function waits_as_method(): boolean
  const seen: {string: function(boolean): (boolean)} = {}
  gc.weak(seen)
  return make_method(seen)(look_callable(seen))
end
local function waits_as_receiver(): boolean
  const seen: {string: Passing} = {}
  gc.weak(seen)
  return make_receiver(seen):pass(look_receiver(seen))
end
record Watcher
  const seen: {string: function(boolean): (boolean)}
end
function Watcher:check(fail: boolean): boolean
  gc.collect()
  if fail then raise self.seen["made"] ~= nil end
  return self.seen["made"] ~= nil
end
local function make_check(seen: {string: function(boolean): (boolean)}): function(boolean): (boolean)
  const made: function(boolean): (boolean) = Watcher(seen):check
  seen["made"] = made
  return made
end
local function calls_check(seen: {string: function(boolean): (boolean)}, fail: boolean): boolean
  return make_check(seen)(fail)
end
local function kept_as_method(fail: boolean): value
  const seen: {string: function(boolean): (boolean)} = {}
  gc.weak(seen)
  return calls_check(seen, fail)
catch
  return error
end
local function look_or_raise(seen: {string: Token}, fail: boolean): boolean
  if fail then
    gc.collect()
    raise seen["token"] ~= nil
  end
  return fail
end
local function pairs_up(seen: {string: Token}, fail: boolean): boolean
  return second(tracked(seen), look_or_raise(seen, fail))
end
local function waits_for_raise(): value
  const seen: {string: Token} = {}
  return pairs_up(seen, true)
catch
  return error
end
local function skip<|T|>(_: T, n: integer): integer return n end
local function later(flag: boolean): integer
  if flag then raise "later" end
  return 7
end
local function skips_guard(v: value, flag: boolean): integer
  return skip<|string|>(v, later(flag))
end
local function object_in_guard(seen: {string: Token}): integer
  return skip<|integer|>(tracked(seen) as value, look_or_raise(seen, true) and 1 or 2)
end
local function waits_unchecked(): value
  const seen: {string: Token} = {}
  return object_in_guard(seen)
catch
  return error
end
record Paired
  const token: Token
  const flag: boolean
end
local function pairs_record(seen: {string: Token}): Paired
  return Paired(tracked(seen), look_or_raise(seen, true))
end
local function raises_in_record(): value
  const seen: {string: Token} = {}
  return pairs_record(seen).flag
catch
  return error
end
union Step
  go(integer)
  stop()
end
local function waits_on_path(flag: boolean): boolean
  const seen: {string: Step} = {}
  gc.weak(seen)
  local alive = false
  local step = Step.stop()
  if flag then
    step = Step.go(3)
    seen["step"] = step
    gc.collect()
    alive = seen["step"] ~= nil
  end
  case step
  when go(n) then return alive and n == 3
  when stop() then return false
  end
end
local record Bundle
  const left: foreign int[]
  marker: integer
end
local function mark(fail: boolean): integer
  if fail then raise "later" end
  return 3
end
local function bundled(fail: boolean): Bundle
  const made = Bundle.new {left = foreign int.new_array(2), marker = mark(fail)}
  made.left[1] = 4
  return made
end
local function never_bundled(): value
  return Bundle.new {left = foreign int.new_array(2), marker = mark(true)}.marker
catch
  return error
end
local function read(p: foreign const *int): integer return p[0] as integer end
local function weigh(p: foreign const *int, n: integer): integer
  local total = 0
  for i = 1, n do total = total + (p[0] as integer) * i end
  for i = 1, n do total = total + (p[0] as integer) * i end
  for i = 1, n do total = total - (p[0] as integer) end
  return total
end
local function reads_temporary(x: integer): integer return read(x as foreign int) end
local function temporary_waits(x: integer, fail: boolean): integer
  return weigh(x as foreign int, mark(fail))
end
local function smallest(first: integer, ...: integer): integer
  local result = first
  for i = 1, #... do if ...[i] < result then result = ...[i] end end
  return result
end
local function second_of(...: integer): integer return ...[2] end
local function past_the_end(n: integer): boolean
  return second_of(n) > 0
catch
  return true
end
local function counts_tail(seen: {string: Token}, ...: Token): boolean
  gc.collect()
  return #... == 1 and seen["token"] ~= nil
end
local function waits_in_tail(): boolean
  const seen: {string: Token} = {}
  return counts_tail(seen, tracked(seen))
end
local function skip_value<|T|>(_: T, n: integer): integer return n end
local function late_guard(v: value, flag: boolean, ...: integer): integer
  if flag then return 5 end
  return skip_value<|string|>(v, (function(c: integer): integer
    if c == 1 then raise "early" end
    return 7
  end)(#...))
end
-- A function with a handler is not optimized, so the call has its own.
local function calls_guard(v: value, flag: boolean, n: integer): integer return late_guard(v, flag, n) end
local function guards_late(v: value, flag: boolean, n: integer): value
  return calls_guard(v, flag, n)
catch
  if error == "early" then return error end
  return "another error"
end
local function waits_before_case(flag: boolean): boolean
  const seen: {string: Token} = {}
  local report: Report
  if flag then report = Report.found(tracked(seen), look(seen)) else report = Report.missing() end
  case report
  when found(_, there) then return there
  else return false end
end

-- Storing a member of a bounded type parameter converts it to the Interface,
-- which can raise even if nothing reads the object.
interface Sized
  size: integer
end
record Loose
  const size: value
end
union Bounded<|T: Sized|>
  wrap(T)
  empty()
end
record Slot<|T: Sized|>
  const item: T
end
local function unused_bound(): integer
  local held = Bounded<|Loose|>.wrap(Loose("bad"))
  return 1
end
local function matched_bound(): integer
  case Bounded<|Loose|>.wrap(Loose("bad"))
  when empty() then return 2
  else return 1 end
end
local function joined_bound(flag: boolean): integer
  local held: Bounded<|Loose|>
  if flag then held = Bounded<|Loose|>.wrap(Loose("bad")) else held = Bounded<|Loose|>.empty() end
  case held
  when empty() then return 2
  else return 1 end
end
local function unused_record_bound(): integer
  local held = Slot<|Loose|>(Loose("bad"))
  return 1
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

// C code can borrow the bytes of a string, so strings must live as long as other
// objects do. The allocator of these counts how often one is freed too early.
writeFileSync(join(root, 'counted.h'), `#include <stdlib.h>
#include <string.h>
#include <lua.h>
static int counted_releases = 0;
static void *counted_free(void *ud, void *block, size_t old, size_t size) {
    (void)ud; (void)old; (void)size;
    counted_releases++;
    free(block);
    return NULL;
}
static void counted_push(lua_State *L) {
    char *bytes = malloc(65);
    memset(bytes, 'x', 64);
    bytes[64] = 0;
    lua_pushexternalstring(L, bytes, 64, counted_free, NULL);
}
static int counted_total(void) { return counted_releases; }
`);
writeFileSync(join(root, 'borrowed.titan'), `foreign import "lua.h"
foreign import "titan/ffi.h"
foreign import "counted.h"
local io = import "io"
local gc = import "gc"
record Label
  const text: string
end
record Tag
  text: string
end
local function counted(): string
  const top = ffi.lua_gettop(L)
  ffi.counted_push(L)
  const text = ffi.lua_totvalue(L, -1) as string
  ffi.lua_settop(L, top)
  return text
end
local function released(): integer return ffi.counted_total() as integer end
local function held(): integer
  local label = Label(counted())
  const before = released()
  gc.collect()
  const during = released() - before
  gc.keep_alive(label)
  return during
end
local function written(): integer
  local tag = Tag("none")
  tag.text = counted()
  const before = released()
  gc.collect()
  const during = released() - before
  gc.keep_alive(tag)
  return during
end
local function reader(): function(): (integer)
  local text = counted()
  return function(): integer text = text .. "y"; return #text end
end
local function shared(): integer
  local read = reader()
  const before = released()
  gc.collect()
  return released() - before
end
local function second(text: string, count: integer): integer return count end
local function collected(): integer
  const before = released()
  gc.collect()
  return released() - before
end
local function waits(): integer return second(counted(), collected()) end
local freed: integer = 0
local function other(): string
  freed = collected()
  return "other"
end
local function ignore(same: boolean, n: integer): integer return n end
local function compares(): integer
  return ignore(counted() == other(), 0) + freed
end
function main(_: {string}): integer
  io.print("compares", compares()); gc.collect()
  io.print("held", held()); gc.collect()
  io.print("written", written()); gc.collect()
  io.print("shared", shared()); gc.collect()
  io.print("waits", waits()); gc.collect()
  io.print("released in the end", released() > 0)
  return 0
end
`);
const borrowed = 'compares\t0\nheld\t0\nwritten\t0\nshared\t0\nwaits\t0\nreleased in the end\ttrue\n';

// Each frame is named and placed as if nothing had been inlined. LLVM may merge
// equal calls of two inlined functions, so every call here is the only one.
writeFileSync(join(root, 'trace.titan'), `record Gate
  const limit: integer
end
function Gate:check(n: integer): integer
  if n > self.limit then raise "too large" end
  return n
end
local function once(n: integer, f: function(integer): (integer)): integer
  return f(n) + 1
end
local function guarded(gate: Gate, n: integer): integer
  return once(n, function(k: integer): integer
    return gate:check(k) + 1
  end)
end
function main(args: {string}): integer
  return guarded(Gate(3), 4 + #args)
end
`);
const frames = [
  '5: in trace.Gate:check',
  '13: in anonymous function at trace.titan:12',
  '9: in trace.once',
  '12: in trace.guarded',
  '17: in trace.main',
];

const attempt = (command, args) => spawnSync(command, args, { cwd: root, env, encoding: 'utf8' });
const run = (command, args) => {
  const child = attempt(command, args);
  assert.equal(child.status, 0, `${command} ${args.join(' ')}: ${child.stdout}${child.stderr}`);
  return child.stdout;
};
const runner = join(resolve(sdk), 'lib/titan-browser/0.7/titan-browser-run.mjs');
const targets = {
  native: { flags: [], suffix: '', start: (image) => [image, []] },
  browser: { flags: ['-T', 'browser'], suffix: '.mjs', start: (image) => [process.execPath, [runner, '--engine', 'node', image]] },
};
const expected = cases.map(([name, , result]) => `${name}: ${result}\n`).join('');
const tests = [];
for (const [target, { flags, suffix, start }] of Object.entries(targets)) {
  for (const flag of ['--no-opt', '--opt']) {
    const build = (module) => {
      const image = join(root, `${module}-${target}${flag}${suffix}`);
      run(resolve(driver), ['-q', flag, ...flags, '-I', '.', '-t', '.', '-o', `out-${target}${flag}`, '--exe', image, module]);
      return start(image);
    };
    const id = `${target}${flag.replaceAll('-', '_')}`;
    tests.push([`cli.opt.test_program_behavior_${id}`, () => assert.equal(run(...build('main')), expected)]);
    tests.push([`cli.opt.test_borrowed_strings_${id}`, () => assert.equal(run(...build('borrowed')), borrowed)]);
    // A browser traceback has no inlined frames.
    if (target === 'browser' && flag === '--opt') continue;
    tests.push([`cli.opt.test_traceback_${id}`, () => {
      const child = attempt(...build('trace'));
      assert.notEqual(child.status, 0);
      const seen = [...(child.stdout + child.stderr).matchAll(/^\s*trace\.titan:(.*)$/gm)].map((match) => match[1]);
      assert.deepEqual(seen, frames, child.stderr);
    }]);
  }
}
for (const [target, { flags }] of Object.entries(targets)) {
  for (const flag of ['--no-opt', '--opt']) {
    const id = `${target}${flag.replaceAll('-', '_')}`;
    tests.push([`cli.opt.test_typed_equality_ir_${id}`, () => {
      run(resolve(driver), ['-q', flag, ...flags, '-c', '--emit-llvm', '-t', '.', '-o', `ir-${target}${flag}`, 'typed_equality']);
      const calls = /call .*@titan_value_equal\(/.test(readFileSync(join(root, `ir-${target}${flag}`, 'typed_equality.ll'), 'utf8'));
      assert.equal(calls, flag === '--no-opt');
    }]);
  }
}
await runCases(join(out, 'opt.log'), tests);
