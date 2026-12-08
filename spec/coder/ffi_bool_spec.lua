local h = require "spec.support.helpers"
local temporary = require "spec.support.temporary"
local toolchain = require "spec.support.browser_toolchain"
local types = require "titan-compiler.types"
local support = require "spec.fixtures.browser_runtime.support"

-- C `_Bool` and Titan `boolean` (F-A). A typed carrier (record field, Array
-- element, Map value, native Option) keeps the ABI 2 integer 0/1; a scalar
-- erasure (`value`, an erased `T`, a `value` vararg, a Lua-stack argument or
-- result) is a Lua boolean.

local HEADER = [[
    #include <stdarg.h>
    #include <stdbool.h>

    typedef bool QB;
    typedef struct fb_flags {
        bool on;
        QB q;
        unsigned mode : 3;
        bool bit : 1;
    } fb_flags;
    enum fb_mode { FB_OFF, FB_ON };

    static int fb_ticks = 0;
    static inline bool fb_is_pos(int x) { return x > 0; }
    static inline QB fb_q_is_pos(int x) { return x > 0; }
    static inline int fb_as_int(bool b) { return b ? 10 : 20; }
    static inline void fb_set_out(bool *out, int x) { *out = x > 0; }
    static inline bool fb_tick(int x) { fb_ticks++; return x > 0; }
    static inline int fb_get_int(int x) { return x; }
    static inline double fb_get_double(double x) { return x; }
    static inline enum fb_mode fb_get_mode(int x) { return x ? FB_ON : FB_OFF; }
    static inline int fb_sum(int n, ...) {
        va_list arguments;
        int total = 0;
        va_start(arguments, n);
        for (int i = 0; i < n; i++) total += va_arg(arguments, int);
        va_end(arguments);
        return total;
    }
]]

local header

local function source(body)
    return 'foreign import "' .. header .. '"\n' .. body
end

local function remove_outputs(name)
    for _, suffix in ipairs({ ".c", ".o", ".so", ".a", ".titan.h", ".ffi.h" }) do
        os.remove(name .. suffix)
    end
end

-- The type the checker inferred for the initializer of `local x = <e>` in
-- the first function of `code`, looking through sink coercions.
local function initializer_type(code)
    local ok, err, ast = h.run_checker(code)
    assert.truthy(ok, err)
    for _, node in ipairs(ast) do
        if node._tag == "Ast.TopLevelFunc" then
            local exp = node.block.stats[1].exps[1]
            while exp._tag == "Ast.ExpCast" and exp._implicit_coercion do
                exp = exp.exp
            end
            return types.tostring(exp._type)
        end
    end
    error("no function in fixture")
end

describe("C bool and Titan boolean", function()
    setup(function()
        header = temporary.name(".h")
        local file = assert(io.open(header, "w"))
        assert(file:write(HEADER))
        assert(file:close())
    end)

    teardown(function()
        os.remove(header)
    end)

    after_each(function()
        remove_outputs("test")
    end)

    it("tests C truth in every condition form", function()
        h.run_coder(source([[
            function branch(x: integer): string
                if ffi.fb_is_pos(x as foreign int) then
                    return "pos"
                elseif ffi.fb_q_is_pos((x + 10) as foreign int) then
                    return "near"
                else
                    return "neg"
                end
            end

            function negate(x: integer): boolean
                return not ffi.fb_is_pos(x as foreign int)
            end

            function count_up(start: integer): integer
                local i = start
                while not ffi.fb_is_pos(i as foreign int) do
                    i = i + 1
                end
                return i
            end

            function count_down(start: integer): integer
                local i = start
                while ffi.fb_is_pos(i as foreign int) do
                    i = i - 1
                end
                return i
            end

            function until_pos(start: integer): integer
                local i = start
                repeat
                    i = i + 1
                until ffi.fb_q_is_pos(i as foreign int)
                return i
            end

            function field(x: integer): integer
                local flags: foreign fb_flags = foreign fb_flags.new()
                flags.on = x > 0
                flags.q = x > 1
                flags.bit = x > 2
                local seen = 0
                if flags.on then seen = seen + 1 end
                if flags.q then seen = seen + 10 end
                if flags.bit then seen = seen + 100 end
                if not flags.bit then seen = seen + 1000 end
                return seen
            end

            function evaluates_once(x: integer): integer
                local before = ffi.fb_ticks as integer
                if ffi.fb_tick(x as foreign int) then
                    return ffi.fb_ticks as integer - before
                end
                return -(ffi.fb_ticks as integer - before)
            end
        ]]), [[
            assert(test.branch(1) == "pos")
            assert(test.branch(-5) == "near")
            assert(test.branch(-50) == "neg")
            assert(test.negate(1) == false and test.negate(0) == true)
            assert(test.count_up(-3) == 1)
            assert(test.count_down(3) == 0)
            assert(test.until_pos(-4) == 1)
            assert(test.field(0) == 1000)
            assert(test.field(1) == 1001)
            assert(test.field(2) == 1011)
            assert(test.field(3) == 111)
            assert(test.evaluates_once(1) == 1)
            assert(test.evaluates_once(0) == -1)
        ]])
    end)

    it("converts to and from boolean at typed sinks", function()
        h.run_coder(source([[
            record Holder
                flag: boolean
                raw: foreign bool
            end

            local function takes_boolean(b: boolean): integer
                if b then return 1 end
                return 0
            end

            function declaration(x: integer): boolean
                local b: boolean = ffi.fb_is_pos(x as foreign int)
                return b
            end

            function assignment(x: integer): boolean
                local b = false
                b = ffi.fb_q_is_pos(x as foreign int)
                return b
            end

            function argument(x: integer): integer
                return takes_boolean(ffi.fb_is_pos(x as foreign int))
            end

            function result(x: integer): boolean
                return ffi.fb_is_pos(x as foreign int)
            end

            function record_field(x: integer): boolean
                local holder = Holder(ffi.fb_is_pos(x as foreign int), x > 0)
                holder.flag = ffi.fb_is_pos((0 - x) as foreign int)
                return holder.flag ~= (holder.raw as boolean)
            end

            function array_element(x: integer): boolean
                local items: {boolean} = { ffi.fb_is_pos(x as foreign int) }
                items[2] = ffi.fb_q_is_pos(x as foreign int)
                return items[1] == true and items[2] == true
            end

            function c_argument(b: boolean): integer
                return ffi.fb_as_int(b) as integer
            end

            function c_local(b: boolean): integer
                local raw: foreign bool = b
                local alias: foreign QB = not b
                raw = alias
                return ffi.fb_as_int(raw) as integer
            end

            function c_field(b: boolean): integer
                local flags: foreign fb_flags = foreign fb_flags.new()
                flags.on = b
                flags.q = not b
                flags.bit = b
                return ffi.fb_as_int(flags.on) as integer
                    + (ffi.fb_as_int(flags.q) as integer) * 100
                    + (ffi.fb_as_int(flags.bit) as integer) * 10000
            end

            function out_parameter(x: integer): boolean
                local on: foreign bool = false
                ffi.fb_set_out(on, x as foreign int)
                return on
            end

            function c_result(x: integer): foreign bool
                return x > 0
            end
        ]]), [[
            for _, name in ipairs({ "declaration", "assignment", "result",
                    "array_element", "out_parameter", "c_result" }) do
                assert(test[name](1) == true, name)
                assert(test[name](-1) == false, name)
            end
            assert(test.argument(1) == 1 and test.argument(-1) == 0)
            assert(test.record_field(1) == true)
            assert(test.c_argument(true) == 10 and test.c_argument(false) == 20)
            assert(test.c_local(true) == 20 and test.c_local(false) == 10)
            assert(test.c_field(true) == 102010)
            assert(test.c_field(false) == 201020)
        ]])
    end)

    it("keeps written casts and the integer conversions", function()
        h.run_coder(source([[
            function to_boolean(x: integer): boolean
                return ffi.fb_is_pos(x as foreign int) as boolean
            end

            function to_c_bool(b: boolean): integer
                return ffi.fb_as_int(b as foreign bool) as integer
            end

            function to_integer(x: integer): integer
                local n: integer = ffi.fb_is_pos(x as foreign int)
                return n + (ffi.fb_q_is_pos(x as foreign int) as integer)
            end

            function from_integer(n: integer): integer
                local raw: foreign bool = n
                return ffi.fb_as_int(raw) as integer
            end

            function is_c_bool(b: boolean): boolean
                return b is foreign bool
            end
        ]]), [[
            assert(test.to_boolean(1) == true and test.to_boolean(0) == false)
            assert(test.to_c_bool(true) == 10 and test.to_c_bool(false) == 20)
            assert(test.to_integer(1) == 2 and test.to_integer(0) == 0)
            assert(test.from_integer(1) == 10 and test.from_integer(0) == 20)
            local ok, message = pcall(test.from_integer, 2)
            assert(not ok and message:match("outside the range of foreign bool"), message)
            assert(test.is_c_bool(true) and test.is_c_bool(false))
        ]])
    end)

    it("erases a C bool to a Lua boolean", function()
        h.run_coder(source([[
            local function id<|T|>(item: T): T
                return item
            end

            local function first(...: value): value
                return ...[1]
            end

            local function count_truthy(...: value): integer
                local n = 0
                for i = 1, #... do
                    if ...[i] then n = n + 1 end
                end
                return n
            end

            function as_value(x: integer): value
                local v: value = ffi.fb_is_pos(x as foreign int)
                return v
            end

            function falsy_through_value(x: integer): string
                local v: value = ffi.fb_is_pos(x as foreign int)
                if v then return "truthy" end
                return "falsy"
            end

            function generic(x: integer): value
                return id<|foreign bool|>(ffi.fb_is_pos(x as foreign int))
            end

            function generic_literal(): value
                return id<|foreign bool|>(false)
            end

            function generic_back(x: integer): integer
                local raw: foreign bool = id(ffi.fb_q_is_pos(x as foreign int))
                return ffi.fb_as_int(raw) as integer
            end

            function vararg(x: integer): value
                return first(ffi.fb_is_pos(x as foreign int))
            end

            function vararg_truthiness(): integer
                return count_truthy(ffi.fb_is_pos(1), ffi.fb_is_pos(-1),
                    ffi.fb_q_is_pos(-1), nil, 0)
            end

            function lua_result(x: integer): foreign bool
                return ffi.fb_is_pos(x as foreign int)
            end

            function typedef_result(x: integer): foreign QB
                return ffi.fb_q_is_pos(x as foreign int)
            end

            function two_results(x: integer): (foreign bool, foreign bool)
                return ffi.fb_is_pos(x as foreign int), ffi.fb_is_pos((0 - x) as foreign int)
            end

            function callback(f: function(foreign bool): value, x: integer): value
                return f(ffi.fb_is_pos(x as foreign int))
            end

            local function produce(x: integer): foreign bool
                return ffi.fb_is_pos(x as foreign int)
            end

            -- A callable adjusted to an erased result type erases too.
            function adapted(x: integer): value
                local erased: function(integer): value = produce
                return erased(x)
            end
        ]]), [[
            for _, name in ipairs({ "as_value", "generic", "vararg",
                    "lua_result", "typedef_result" }) do
                assert(test[name](1) == true, name)
                assert(test[name](-1) == false, name)
            end
            assert(test.falsy_through_value(1) == "truthy")
            assert(test.falsy_through_value(-1) == "falsy")
            assert(test.generic_literal() == false)
            assert(test.generic_back(1) == 10 and test.generic_back(-1) == 20)
            assert(test.vararg_truthiness() == 2)
            assert(test.adapted(1) == true and test.adapted(-1) == false)
            local a, b = test.two_results(1)
            assert(a == true and b == false)
            local seen
            assert(test.callback(function(flag) seen = flag; return flag end, 1) == true)
            assert(seen == true)
            assert(test.callback(function(flag) seen = flag; return flag end, -1) == false)
            assert(seen == false)
        ]])
    end)

    it("accepts a boolean or 0/1 where a value becomes a C bool", function()
        h.run_coder(source([[
            function strict(v: value): integer
                local raw: foreign bool = v
                return ffi.fb_as_int(raw) as integer
            end

            function dynamic(v: value): integer
                return ffi.fb_as_int(v as foreign bool) as integer
            end

            function test_is(v: value): boolean
                return v is foreign bool
            end

            function parameter(raw: foreign bool): integer
                return ffi.fb_as_int(raw) as integer
            end

            function typedef_parameter(raw: foreign QB): integer
                return ffi.fb_as_int(raw) as integer
            end

            function lua_callable(f: function(): foreign bool): integer
                return ffi.fb_as_int(f()) as integer
            end

            mutable: foreign bool = false

            function read_mutable(): integer
                return ffi.fb_as_int(mutable) as integer
            end
        ]]), [[
            local function rejected(f, ...)
                local ok, message = pcall(f, ...)
                assert(not ok, "expected a type error")
                return message
            end
            for _, name in ipairs({ "strict", "dynamic", "parameter", "typedef_parameter" }) do
                local f = test[name]
                assert(f(true) == 10 and f(false) == 20, name)
                assert(f(1) == 10 and f(0) == 20, name)
                assert(rejected(f, 2):match("outside the range")
                    or rejected(f, 2):match("representable C%-integer"), name)
                assert(rejected(f, "x"):match("representable C%-integer but found string"), name)
                assert(rejected(f, nil):match("but found nil"), name)
            end
            -- A strict observation takes no numeric conversion; the written
            -- cast and a genuine Lua argument keep the integral-float rule.
            assert(rejected(test.strict, 1.0):match("but found number"))
            assert(test.dynamic(1.0) == 10 and test.parameter(0.0) == 20)
            assert(test.test_is(true) and test.test_is(false))
            assert(test.test_is(1) and test.test_is(0))
            assert(not test.test_is(2) and not test.test_is("x") and not test.test_is(nil))
            assert(test.lua_callable(function() return true end) == 10)
            assert(test.lua_callable(function() return false end) == 20)
            assert(test.lua_callable(function() return 1 end) == 10)
            assert(rejected(test.lua_callable, function() return 2 end))
            test.mutable = true
            assert(test.read_mutable() == 10)
            test.mutable = 0
            assert(test.read_mutable() == 20)
            assert(rejected(function() test.mutable = 2 end))
            -- A typed module variable is a typed carrier: Lua reads its slot.
            test.mutable = true
            assert(test.mutable == 1)
        ]])
    end)

    it("treats an optional C bool as present and true", function()
        h.run_coder(source([[
            local function make(kind: integer): (foreign bool)?
                if kind == 0 then return nil end
                local raw: foreign bool = kind > 1
                return raw
            end

            function condition(kind: integer): string
                local opt? = make(kind)
                if opt then
                    return "true"
                else
                    -- The else branch is "absent or false": never narrowed to nil.
                    if opt == nil then return "absent" end
                    return "false"
                end
            end

            function negation(kind: integer): boolean
                local opt? = make(kind)
                return not opt
            end

            function presence(kind: integer): boolean
                local opt? = make(kind)
                return opt ~= nil
            end

            function default_raw(kind: integer, fallback: boolean): boolean
                local opt? = make(kind)
                local raw: foreign bool = fallback
                local chosen = opt or raw
                return chosen
            end

            function guard_raw(kind: integer, guarded: boolean): value
                local opt? = make(kind)
                local raw: foreign bool = guarded
                local chosen? = opt and raw
                return chosen
            end

            function default_boolean(kind: integer, fallback: boolean): boolean
                local opt? = make(kind)
                return opt or fallback
            end

            function either(kind: integer, other: integer): value
                local left? = make(kind)
                local right? = make(other)
                local chosen? = left or right
                return chosen
            end

            function through_value(kind: integer): value
                local opt? = make(kind)
                local v: value = opt
                return v
            end

            function to_boolean(kind: integer): boolean
                local opt? = make(kind)
                local b: boolean = opt
                return b
            end

            function from_value(v: value): string
                local opt: (foreign bool)? = v
                if opt == nil then return "absent" end
                if opt then return "true" end
                return "false"
            end

            function optional_result(kind: integer): (foreign bool)?
                return make(kind)
            end
        ]]), [[
            assert(test.condition(0) == "absent")
            assert(test.condition(1) == "false")
            assert(test.condition(2) == "true")
            assert(test.negation(0) == true and test.negation(1) == true and test.negation(2) == false)
            assert(test.presence(0) == false and test.presence(1) == true and test.presence(2) == true)
            for kind = 0, 2 do
                for _, fallback in ipairs({ true, false }) do
                    local expected = kind == 2 or fallback
                    assert(test.default_raw(kind, fallback) == expected)
                    assert(test.default_boolean(kind, fallback) == expected)
                end
            end
            assert(test.guard_raw(0, true) == nil and test.guard_raw(1, true) == nil)
            assert(test.guard_raw(2, true) == true and test.guard_raw(2, false) == false)
            assert(test.either(0, 0) == nil and test.either(0, 1) == false)
            assert(test.either(1, 0) == nil and test.either(1, 2) == true)
            assert(test.either(2, 0) == true)
            assert(test.through_value(0) == nil)
            assert(test.through_value(1) == false)
            assert(test.through_value(2) == true)
            assert(test.to_boolean(0) == false and test.to_boolean(1) == false and test.to_boolean(2) == true)
            assert(test.from_value(nil) == "absent")
            assert(test.from_value(false) == "false" and test.from_value(0) == "false")
            assert(test.from_value(true) == "true" and test.from_value(1) == "true")
            assert(not pcall(test.from_value, 2))
            assert(test.optional_result(0) == nil)
            assert(test.optional_result(1) == false)
            assert(test.optional_result(2) == true)
        ]])
    end)

    it("selects the and/or result type from the boolean rules", function()
        local prelude = source([[
            function f(raw: foreign bool, q: foreign QB, b: boolean, v: value,
                       i: integer, opt: (foreign bool)?, qopt: (foreign QB)?,
                       io: integer?, bo: boolean?)
                local x = ]])
        local expected = {
            -- two C bools are two booleans
            { "raw and raw", "boolean" }, { "raw or raw", "boolean" },
            { "raw and q", "boolean" }, { "q or raw", "boolean" },
            -- beside a boolean
            { "raw and b", "boolean" }, { "b and raw", "boolean" },
            { "raw or b", "boolean" }, { "b or raw", "boolean" },
            -- beside a dynamic value
            { "raw and v", "value" }, { "v and raw", "boolean?" },
            { "raw or v", "value" }, { "v or raw", "value" },
            -- beside an ordinary value
            { "raw and i", "integer?" }, { "i and raw", "boolean" },
            { "raw or i", "boolean" }, { "i or raw", "boolean" },
            { "io and raw", "boolean?" }, { "io or raw", "boolean" },
            { "bo and raw", "boolean?" }, { "bo or raw", "boolean" },
            -- an optional C bool keeps its own result types
            { "opt or raw", "foreign bool" }, { "opt and raw", "(foreign bool)?" },
            { "qopt or q", "foreign QB" }, { "qopt and q", "(foreign QB)?" },
            { "opt or opt", "(foreign bool)?" }, { "opt and opt", "(foreign bool)?" },
            { "raw and opt", "(foreign bool)?" }, { "raw or opt", "boolean" },
            { "opt or b", "boolean" }, { "b or opt", "boolean" },
            { "opt and b", "boolean?" }, { "b and opt", "(foreign bool)?" },
            { "opt or v", "value" }, { "v or opt", "value" },
            { "not raw", "boolean" }, { "not opt", "boolean" },
            { "opt == nil", "boolean" },
        }
        for _, case in ipairs(expected) do
            assert.equal(case[2], initializer_type(prelude .. case[1] .. "\nend"),
                case[1])
        end
    end)

    it("evaluates and/or by C truth with every operand kind", function()
        h.run_coder(source([[
            local function raw(b: boolean): foreign bool
                return b
            end

            local function alias(b: boolean): foreign QB
                return b
            end

            local function opt(kind: integer): (foreign bool)?
                if kind == 0 then return nil end
                return raw(kind > 1)
            end

            function raw_and_raw(a: boolean, b: boolean): boolean
                return raw(a) and raw(b)
            end

            function raw_or_alias(a: boolean, b: boolean): boolean
                return raw(a) or alias(b)
            end

            function raw_and_boolean(a: boolean, b: boolean): boolean
                return raw(a) and b
            end

            function boolean_or_raw(a: boolean, b: boolean): boolean
                return a or raw(b)
            end

            function raw_and_value(a: boolean, v: value): value
                return raw(a) and v
            end

            function value_or_raw(v: value, b: boolean): value
                return v or raw(b)
            end

            function raw_or_value(a: boolean, v: value): value
                return raw(a) or v
            end

            function raw_and_integer(a: boolean, i: integer): value
                local chosen? = raw(a) and i
                return chosen
            end

            function integer_or_raw(i: integer, b: boolean): boolean
                return i or raw(b)
            end

            function raw_and_optional(a: boolean, kind: integer): value
                local chosen? = raw(a) and opt(kind)
                return chosen
            end

            function raw_or_optional(a: boolean, kind: integer): boolean
                return raw(a) or opt(kind)
            end

            function optional_or_value(kind: integer, v: value): value
                return opt(kind) or v
            end

            function value_or_optional(v: value, kind: integer): value
                return v or opt(kind)
            end

            function short_circuits(a: boolean): integer
                local before = ffi.fb_ticks as integer
                local unused = raw(a) and ffi.fb_tick(1)
                local also = raw(a) or ffi.fb_tick(1)
                if unused and also then before = before + 0 end
                return ffi.fb_ticks as integer - before
            end

            function truthy_int_and_raw(i: integer, v: integer): (boolean, integer)
                local before = ffi.fb_ticks as integer
                local chosen = i and ffi.fb_tick(v)
                return chosen, ffi.fb_ticks as integer - before
            end

            function truthy_int_and_true(i: integer): boolean
                local chosen = i and true
                return chosen
            end

            function in_condition(a: boolean, b: boolean, kind: integer): integer
                local n = 0
                if raw(a) and alias(b) then n = n + 1 end
                if raw(a) or alias(b) then n = n + 10 end
                if opt(kind) and raw(a) then n = n + 100 end
                if opt(kind) or raw(b) then n = n + 1000 end
                return n
            end
        ]]), [[
            for _, a in ipairs({ true, false }) do
                for _, b in ipairs({ true, false }) do
                    assert(test.raw_and_raw(a, b) == (a and b))
                    assert(test.raw_or_alias(a, b) == (a or b))
                    assert(test.raw_and_boolean(a, b) == (a and b))
                    assert(test.boolean_or_raw(a, b) == (a or b))
                end
            end
            assert(test.raw_and_value(true, "v") == "v")
            assert(test.raw_and_value(false, "v") == nil)
            assert(test.value_or_raw(nil, false) == false)
            assert(test.value_or_raw(false, true) == true)
            assert(test.value_or_raw(0, true) == 0)
            assert(test.raw_or_value(true, "v") == true)
            assert(test.raw_or_value(false, "v") == "v")
            assert(test.raw_or_value(false, false) == false)
            assert(test.raw_and_integer(true, 7) == 7)
            assert(test.raw_and_integer(false, 7) == nil)
            assert(test.integer_or_raw(0, false) == true)
            assert(test.raw_and_optional(true, 0) == nil)
            assert(test.raw_and_optional(true, 1) == false)
            assert(test.raw_and_optional(true, 2) == true)
            assert(test.raw_and_optional(false, 2) == nil)
            assert(test.raw_or_optional(false, 0) == false)
            assert(test.raw_or_optional(false, 1) == false)
            assert(test.raw_or_optional(false, 2) == true)
            assert(test.raw_or_optional(true, 0) == true)
            assert(test.optional_or_value(0, "v") == "v")
            assert(test.optional_or_value(1, "v") == "v")
            assert(test.optional_or_value(2, "v") == true)
            assert(test.value_or_optional(nil, 0) == nil)
            assert(test.value_or_optional(nil, 1) == false)
            assert(test.value_or_optional(false, 2) == true)
            assert(test.value_or_optional("v", 2) == "v")
            assert(test.short_circuits(true) == 1)
            assert(test.short_circuits(false) == 1)
            local c0, t0 = test.truthy_int_and_raw(0, 1)
            assert(c0 == true and t0 == 1)
            local c1, t1 = test.truthy_int_and_raw(0, 0)
            assert(c1 == false and t1 == 1)
            assert(test.truthy_int_and_true(0) == true)
            assert(test.in_condition(true, true, 2) == 1111)
            assert(test.in_condition(true, false, 1) == 10)
            assert(test.in_condition(false, true, 2) == 1010)
            assert(test.in_condition(false, false, 0) == 0)
        ]])
    end)

    it("keeps typed containers on the integer carrier", function()
        h.run_coder(source([[
            local function view_first<|T|>(items: {T}): T
                return items[1]
            end

            local function view_truthy<|T|>(items: {T}): boolean
                local item? = items[1]
                if item then return true end
                return false
            end

            function make_array(): {foreign bool}
                local items: {foreign bool} = { true, false }
                return items
            end

            function read_array(items: {foreign bool}, index: integer): string
                local item? = items[index]
                if item == nil then return "absent" end
                if item then return "true" end
                return "false"
            end

            function make_map(): {string: foreign bool}
                local entries: {string: foreign bool} = {}
                entries["yes"] = true
                entries["no"] = false
                return entries
            end

            function literal_map(): {string: foreign bool}
                local yes: foreign bool = true
                return { ["yes"] = yes, ["no"] = not yes }
            end

            function read_map(entries: {string: foreign bool}, key: string): string
                local item? = entries[key]
                if item == nil then return "absent" end
                if item then return "true" end
                return "false"
            end

            function view_back(x: integer): integer
                local items: {foreign bool} = { x > 0 }
                local raw: foreign bool = view_first(items)
                return ffi.fb_as_int(raw) as integer
            end

            -- A generic view shares the backing, so it sees the carrier: the
            -- integer 0, which is truthy. `{boolean}` is the container to use
            -- when generic or Lua code inspects the elements.
            function view_sees_carrier(x: integer): boolean
                local items: {foreign bool} = { x > 0 }
                return view_truthy(items)
            end

            function view_value(x: integer): value
                local items: {foreign bool} = { x > 0 }
                return view_first<|value|>(items)
            end
        ]]), [[
            local items = test.make_array()
            -- Lua reads the stored slot: the carrier, not a boolean.
            assert(items[1] == 1 and items[2] == 0)
            items[3] = true
            items[4] = false
            items[5] = 1
            items[6] = 0
            assert(items[3] == 1 and items[4] == 0 and items[5] == 1 and items[6] == 0)
            assert(not pcall(function() items[7] = 2 end))
            assert(not pcall(function() items[7] = "x" end))
            assert(#items == 6)
            local seen = {}
            for index, item in ipairs(items) do seen[index] = item end
            assert(table.concat(seen, ",") == "1,0,1,0,1,0")
            assert(test.read_array(items, 3) == "true")
            assert(test.read_array(items, 4) == "false")
            assert(test.read_array(items, 7) == "absent")

            for _, entries in ipairs({ test.make_map(), test.literal_map() }) do
                assert(entries.yes == 1 and entries.no == 0)
                assert(test.read_map(entries, "yes") == "true")
                assert(test.read_map(entries, "no") == "false")
                assert(test.read_map(entries, "none") == "absent")
                -- A Map is an aliased Lua table: nothing rewrites a Lua
                -- write. The typed read validates what it finds.
                entries.yes = false
                entries.no = true
                assert(entries.yes == false and entries.no == true)
                assert(test.read_map(entries, "yes") == "false")
                assert(test.read_map(entries, "no") == "true")
                entries.bad = 2
                entries.worse = "x"
                assert(not pcall(test.read_map, entries, "bad"))
                assert(not pcall(test.read_map, entries, "worse"))
            end

            assert(test.view_back(1) == 10 and test.view_back(-1) == 20)
            assert(test.view_sees_carrier(1) == true)
            assert(test.view_sees_carrier(-1) == true)
            assert(test.view_value(1) == 1 and test.view_value(-1) == 0)
        ]])
    end)

    it("carries false, nil and zero through fixed, variadic and flexible calls", function()
        h.run_coder(source([[
            local function describe(item: value): string
                -- Raw equality tells a boolean from the integers 0 and 1.
                if item == nil then return "nil" end
                if item == true then return "true" end
                if item == false then return "false" end
                if item == 0 then return "zero" end
                return "other"
            end

            local function fixed(a: value, b: value, c: value): string
                return describe(a) .. "," .. describe(b) .. "," .. describe(c)
            end

            local function variadic(...: value): string
                local out = ""
                for i = 1, #... do
                    if i > 1 then out = out .. "," end
                    out = out .. describe(...[i])
                end
                return out
            end

            local function flexible(x: integer): (...: value)
                local raw: foreign bool = x > 0
                local items: {value} = { raw, 0 }
                return ...items
            end

            function through_fixed(): string
                return fixed(ffi.fb_is_pos(-1), nil, 0)
            end

            function through_variadic(): string
                return variadic(ffi.fb_is_pos(-1), nil, 0, ffi.fb_q_is_pos(1))
            end

            function through_flexible(x: integer): string
                return variadic(flexible(x))
            end
        ]]), [[
            assert(test.through_fixed() == "false,nil,zero", test.through_fixed())
            assert(test.through_variadic() == "false,nil,zero,true", test.through_variadic())
            assert(test.through_flexible(1) == "true,zero", test.through_flexible(1))
            assert(test.through_flexible(-1) == "false,zero", test.through_flexible(-1))
        ]])
    end)

    it("leaves C variadic arguments and other C numbers alone", function()
        h.run_coder(source([[
            -- C promotes a `_Bool` variadic argument to `int`; a Titan
            -- boolean already travels as a C `int`. Neither rule changed.
            function variadic(b: boolean): integer
                return ffi.fb_sum(3, b as foreign bool, ffi.fb_is_pos(1), b) as integer
            end

            -- A C number is a Titan number: truthy, whatever its value.
            function integer_condition(x: integer): boolean
                if ffi.fb_get_int(x as foreign int) then return true end
                return false
            end

            function float_condition(x: float): boolean
                if ffi.fb_get_double(x as foreign double) then return true end
                return false
            end

            function enum_condition(x: integer): boolean
                if ffi.fb_get_mode(x as foreign int) then return true end
                return false
            end

            function integer_default(x: integer): integer
                local chosen = ffi.fb_get_int(x as foreign int) or (5 as foreign int)
                return chosen as integer
            end
        ]]), [[
            assert(test.variadic(true) == 3 and test.variadic(false) == 1)
            assert(test.integer_condition(0) == true)
            assert(test.float_condition(0.0) == true)
            assert(test.enum_condition(0) == true)
            assert(test.integer_default(0) == 0)
        ]])

        local ok, err = h.run_checker(source([[
            function sink(x: integer): boolean
                local b: boolean = ffi.fb_get_int(x as foreign int)
                return b
            end
        ]]))
        assert.falsy(ok)
        assert.match("expected boolean but found foreign int "
            .. "%(a C integer is not a boolean; compare with '~= 0'%)", err)
    end)

    it("agrees with the same lines in a foreign function body", function()
        h.run_coder(source([[
            foreign function raw_logic(x: int, y: int): int
                local on: bool = ffi.fb_is_pos(x)
                local other: QB = ffi.fb_q_is_pos(y)
                local n: int = 0
                if on then n = n + 1 end
                if other then n = n + 10 end
                while ffi.fb_is_pos(x) do
                    x = x - 1
                    n = n + 100
                end
                repeat
                    y = y + 1
                until ffi.fb_q_is_pos(y)
                return n + y * 10000
            end

            function titan_logic(x0: integer, y0: integer): integer
                local x, y = x0 as foreign int, y0 as foreign int
                local on: foreign bool = ffi.fb_is_pos(x)
                local other: foreign QB = ffi.fb_q_is_pos(y)
                local n: foreign int = 0
                if on then n = n + 1 end
                if other then n = n + 10 end
                while ffi.fb_is_pos(x) do
                    x = x - 1
                    n = n + 100
                end
                repeat
                    y = y + 1
                until ffi.fb_q_is_pos(y)
                return (n + y * 10000) as integer
            end

            function c_logic(x: integer, y: integer): integer
                return raw_logic(x as foreign int, y as foreign int) as integer
            end
        ]]), [[
            for _, case in ipairs({ { 2, 3 }, { 0, -2 }, { -1, 0 }, { 3, -5 } }) do
                local x, y = case[1], case[2]
                assert(test.titan_logic(x, y) == test.c_logic(x, y),
                    x .. "," .. y .. ": " .. test.titan_logic(x, y)
                        .. " ~= " .. test.c_logic(x, y))
            end
            assert(test.c_logic(2, 3) == 40211)
        ]])
    end)
    it("behaves the same under --target browser", function()
        local info, why = toolchain.require({ node = true, sdk = true })
        if not info then pending(why) return end
        local workspace = support.workspace()
        local ok, log = pcall(function()
            support.files.write(workspace .. "/src/fb_header.h", HEADER)
            support.files.write(workspace .. "/src/fb_browser_test.titan", [==[
                local test = import "test"
                foreign import "]==] .. workspace .. [==[/src/fb_header.h"

                local function id<|T|>(item: T): T
                    return item
                end

                local function maybe(kind: integer): (foreign bool)?
                    if kind == 0 then return nil end
                    local raw: foreign bool = kind > 1
                    return raw
                end

                function test_conditions(_: test.Context)
                    local hits = 0
                    if ffi.fb_is_pos(1) then hits = hits + 1 end
                    if ffi.fb_is_pos(-1) then hits = hits + 10 end
                    if not ffi.fb_q_is_pos(0) then hits = hits + 100 end
                    local i = 3
                    while ffi.fb_is_pos(i as foreign int) do i = i - 1 end
                    test.assert(hits == 101 and i == 0, "C truth in conditions")
                end

                function test_conversions(_: test.Context)
                    local b: boolean = ffi.fb_is_pos(1)
                    local raw: foreign bool = false
                    ffi.fb_set_out(raw, 5)
                    test.assert(b and raw, "C bool to boolean")
                    test.assert(ffi.fb_as_int(false) == 20, "boolean to C bool")
                    local flags = foreign fb_flags.new()
                    flags.on = true
                    flags.bit = not flags.on
                    test.assert(flags.on and not flags.bit, "C bool fields")
                end

                function test_erasure(_: test.Context)
                    local v: value = ffi.fb_is_pos(-1)
                    test.assert(v == false, "erased false")
                    test.assert(id<|foreign bool|>(true) and not id<|foreign bool|>(false),
                        "erased generic")
                    local back: foreign bool = v
                    test.assert(not back, "boolean to C bool from value")
                    local one: value = 1
                    local from_integer: foreign bool = one
                    test.assert(from_integer, "integer 1 to C bool from value")
                    local items: {foreign bool} = { true, false }
                    test.assert(id(items)[1] ~= nil, "container keeps its carrier")
                end

                function test_options(_: test.Context)
                    test.assert(not maybe(0) and not maybe(1) and maybe(2), "present and true")
                    test.assert(maybe(1) ~= nil, "a present false is present")
                    local raw: foreign bool = true
                    test.assert(maybe(1) or raw, "default to the C bool")
                    local erased: value = maybe(1)
                    test.assert(erased == false, "erased optional false")
                end
            ]==])
            local setup = string.format("package.path=%q..package.path;",
                support.repository .. "/?.lua;" .. support.repository .. "/?/init.lua;")
            local built, output = support.run({ "env", "TITAN_ROOT=" .. info.prefix,
                "TITAN_TARGET=", "TITAN_EXTRA_CPPFLAGS=", "TITAN_EXTRA_CFLAGS=",
                "TITAN_EXTRA_LDFLAGS=", "TITAN_PATH_0_6=", "TITAN_PROBE_CACHE_DISABLE=1",
                info.lua, "-E", "-e", setup, support.repository .. "/titanc",
                "--target", "browser", "-q", "--tree", workspace .. "/src",
                "--output", workspace .. "/out", "--test",
                "--exe", workspace .. "/out/fb.mjs",
                "fb_browser_test" })
            assert.is_true(built, output)
            local ran, run_log = support.image(info, workspace .. "/out", "node", "fb")
            assert.is_true(ran, run_log)
            support.count(run_log, 4)
        end)
        support.files.remove(workspace)
        if not ok then error(log, 0) end
    end)
end)
