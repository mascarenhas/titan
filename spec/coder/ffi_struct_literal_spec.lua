local h = require "spec.support.helpers"
local temporary = require "spec.support.temporary"
local toolchain = require "spec.support.browser_toolchain"
local support = require "spec.fixtures.browser_runtime.support"

-- Evaluation and lowering of C struct literals. Values are compared member
-- by member: padding bytes of a literal are unspecified.

local HEADER = [[
    #include <stdbool.h>
    #include <string.h>
    typedef struct sl_point { int x; int y; } sl_point;
    typedef struct sl_rect { sl_point min; sl_point max; } sl_rect;
    typedef union sl_number { int i; double d; } sl_number;
    typedef struct sl_named {
        const char *name;
        const int id;
        bool on;
        unsigned mode : 3;
        int *link;
        int arr[4];
    } sl_named;
    typedef struct sl_const_pair { const sl_point first; const int count; } sl_const_pair;
    typedef struct sl_text { const char *a; const char *b; } sl_text;
    typedef struct sl_holder { sl_point p; int z; } sl_holder;
    #define px p.x
    typedef struct sl_self_branch { int sl_self_val; int extra; } sl_self_branch;
    typedef struct sl_self_macro { sl_self_branch branch; int tail; } sl_self_macro;
    static inline int sl_read_self_macro(sl_self_macro m) { return m.branch.sl_self_val; }
    #define sl_self_val branch.sl_self_val

    static int sl_log[8];
    static int sl_log_count = 0;
    static inline int sl_note(int value) {
        if (sl_log_count < 8) sl_log[sl_log_count++] = value;
        return value;
    }
    static inline int sl_logged(int index) { return sl_log[index]; }
    static inline void sl_reset(void) { sl_log_count = 0; }
    static inline int sl_sum(sl_point p) { return p.x * 10 + p.y; }
    static inline int sl_sum_const(const sl_point *p) { return p->x * 10 + p->y; }
    static inline int sl_area(sl_rect r) {
        return (r.max.x - r.min.x) * (r.max.y - r.min.y);
    }
    static inline int sl_named_check(sl_named n) {
        return (n.name ? (int)strlen(n.name) : -1) * 1000 + n.id * 100
            + (n.on ? 10 : 0) + (int)n.mode;
    }
    static inline int sl_const_pair_sum(sl_const_pair p) {
        return p.first.x + p.first.y + p.count;
    }
    static inline sl_const_pair sl_make_const_pair(int n) {
        sl_const_pair p = { { n, n }, n };
        return p;
    }
    static inline int sl_text_length(const sl_text *t) {
        return (int)(strlen(t->a) + strlen(t->b));
    }
    static inline int sl_first(const int *items) { return items[0]; }
    static int sl_cell = 0;
    static inline sl_named sl_make_named(void) {
        sl_named n = { "n", 1, true, 1, &sl_cell, { 5, 6, 7, 8 } };
        return n;
    }
    static inline int sl_write(int *target, int value) { *target = value; return value; }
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

describe("C struct literal code generation", function()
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

    it("builds aggregates member by member", function()
        h.run_coder(source([[
            function point(x: integer, y: integer): integer
                return ffi.sl_sum(foreign sl_point { x = x as foreign int, y = y as foreign int }) as integer
            end

            function empty(): integer
                local p = foreign sl_point {}
                return p.x as integer * 100 + p.y as integer
            end

            function omitted(): integer
                local p = foreign sl_point { y = 7 }
                return p.x as integer * 100 + p.y as integer
            end

            function nested(): integer
                return ffi.sl_area(foreign sl_rect {
                    min = foreign sl_point { x = 1, y = 2 },
                    max = foreign sl_point { x = 4, y = 7 },
                }) as integer
            end

            function alias_and_union(): integer
                local h = foreign sl_holder { px = 5, z = 1 }
                local n = foreign sl_number { d = 2.5 }
                local zero = foreign sl_number {}
                return h.p.x as integer + (n.d as float * 2.0) as integer + zero.i as integer
                    + h.p.y as integer
            end

            function self_ending_macro(): integer
                local m = foreign sl_self_macro { sl_self_val = 42, tail = 7 }
                return ffi.sl_read_self_macro(m) as integer * 10 + m.tail as integer
            end

            function member_read(): integer
                return foreign sl_rect { max = foreign sl_point { y = 9 } }.max.y as integer
            end

            function mutable_copy(): integer
                local p = foreign sl_point { x = 1, y = 2 }
                p.x = 8
                return ffi.sl_sum(p) as integer
            end

            function const_pointer(): integer
                return ffi.sl_sum_const(foreign sl_point { x = 3, y = 4 }) as integer
            end

            initialized: integer = ffi.sl_sum(foreign sl_point { x = 2, y = 5 }) as integer
        ]]), [[
            assert(test.point(3, 4) == 34)
            assert(test.empty() == 0)
            assert(test.omitted() == 7)
            assert(test.nested() == 15)
            assert(test.alias_and_union() == 10)
            assert(test.self_ending_macro() == 427)
            assert(test.member_read() == 9)
            assert(test.mutable_copy() == 82)
            assert(test.const_pointer() == 34)
            assert(test.initialized == 25)
        ]])
    end)

    it("sets const, bool and bit-field members", function()
        h.run_coder(source([[
            function named(on: boolean, mode: integer): integer
                local n = foreign sl_named {
                    name = "abc", id = 4, on = on, mode = mode as foreign unsigned int,
                }
                return ffi.sl_named_check(n) as integer
            end

            function const_members(): integer
                return ffi.sl_const_pair_sum(foreign sl_const_pair {
                    first = foreign sl_point { x = 1, y = 2 }, count = 3,
                }) as integer
            end

            function const_member_local(): integer
                local p = foreign sl_const_pair { count = 5 }
                return p.count as integer
            end
        ]]), [[
            assert(test.named(true, 5) == 3415)
            assert(test.named(false, 0) == 3400)
            assert(test.const_members() == 6)
            assert(test.const_member_local() == 5)
        ]])
    end)

    it("evaluates fields once, in written order, before the aggregate", function()
        h.run_coder(source([[
            function order(): integer
                ffi.sl_reset()
                local p = foreign sl_point { y = ffi.sl_note(1), x = ffi.sl_note(2) }
                local log = ffi.sl_logged(0) as integer * 10 + ffi.sl_logged(1) as integer
                return log * 100 + p.x as integer * 10 + p.y as integer
            end

            function from_varargs(...: integer): integer
                return ffi.sl_sum(foreign sl_point {
                    x = ...[1] as foreign int, y = #... as foreign int,
                }) as integer
            end

            function shadowing(x: integer): integer
                local y = x + 1
                local p = foreign sl_point { x = y as foreign int, y = x as foreign int }
                return ffi.sl_sum(p) as integer
            end
        ]]), [[
            assert(test.order() == 1221)
            assert(test.from_varargs(4, 5, 6) == 43)
            assert(test.shadowing(2) == 32)
        ]])
    end)

    it("keeps borrowed string bytes alive through the call", function()
        h.run_coder(source([[
            local function fresh(n: integer): string
                local s = ""
                for _ = 1, n do s = s .. "ab" end
                return s
            end

            local function owned_text(n: integer): owned char[]
                local bytes: owned char[] = foreign char.new_array(n + 1)
                for i = 0, n - 1 do bytes[i] = 99 end
                bytes[n] = 0
                return bytes
            end

            -- `collect` runs a full collection between the two fields and
            -- inside the callee's argument evaluation.
            function lengths(collect: function()): integer
                return ffi.sl_text_length(foreign sl_text {
                    a = fresh(20) .. "x",
                    b = (function(): string collect(); return fresh(10) end)(),
                }) as integer
            end

            -- A temporary owner cannot decay into a field (nothing would
            -- retain it); a local owner can, and stays rooted.
            function owned_lengths(collect: function()): integer
                local bytes = owned_text(7)
                return ffi.sl_text_length(foreign sl_text {
                    a = bytes,
                    b = (function(): string collect(); return fresh(2) end)(),
                }) as integer
            end
        ]]), [[
            for _ = 1, 3 do
                assert(test.lengths(function() collectgarbage("collect") end) == 61)
                assert(test.owned_lengths(function() collectgarbage("collect") end) == 11)
            end
        ]])
    end)

    it("reads a fixed array member of a temporary by element", function()
        h.run_coder(source([[
            function element(): integer
                return foreign sl_named {}.arr[2] as integer
            end

            function borrowed(): integer
                return ffi.sl_first(foreign sl_named {}.arr) as integer
            end

            function pointer_member(target: foreign *int): integer
                local copy = foreign sl_named { link = target }.link
                copy[0] = 41
                return target[0] as integer
            end

            -- The pointer stored in a by-value result names storage of its
            -- own: it is read, passed as mutable and kept after the call.
            function call_result_pointer(): integer
                local kept: foreign *int = ffi.sl_make_named().link
                ffi.sl_write(ffi.sl_make_named().link, 3)
                return kept[0] as integer * 10 + ffi.sl_make_named().arr[2] as integer
                    + ffi.sl_first(ffi.sl_make_named().arr) as integer * 0
            end

            function run_pointer(): integer
                local cell = foreign int.new_array(1)
                return pointer_member(cell)
            end
        ]]), [[
            assert(test.element() == 0)
            assert(test.borrowed() == 0)
            assert(test.run_pointer() == 41)
            assert(test.call_result_pointer() == 37)
        ]])
    end)

    it("lowers literals inside foreign function bodies", function()
        h.run_coder(source([[
            foreign function make(x: int): sl_point
                local p: sl_point = foreign sl_point { x = x, y = x + 1 }
                return p
            end

            foreign function nested(n: int): int
                local r = foreign sl_rect {
                    min = foreign sl_point { x = n },
                    max = foreign sl_point { x = n + 2, y = 3 },
                }
                return ffi.sl_area(r)
            end

            foreign function const_member(n: int): int
                local p: sl_const_pair = foreign sl_const_pair {
                    first = foreign sl_point { x = n, y = n }, count = 1,
                }
                return ffi.sl_const_pair_sum(p)
                    + ffi.sl_const_pair_sum(foreign sl_const_pair { count = n })
                    + ffi.sl_make_const_pair(n).count
            end

            foreign function order(): int
                ffi.sl_reset()
                local p = foreign sl_point { y = ffi.sl_note(1), x = ffi.sl_note(2) }
                return ffi.sl_logged(0) * 10 + ffi.sl_logged(1) + p.x * 0
            end

            foreign function pass_const(): int
                return ffi.sl_sum_const(foreign sl_point { x = 5, y = 6 })
            end

            foreign function raw_self_ending_macro(n: int): int
                local m = foreign sl_self_macro { sl_self_val = n, tail = 3 }
                return ffi.sl_read_self_macro(m) * 10 + m.tail
            end

            function call(): integer
                return make(4).y as integer * 1000000
                    + nested(1) as integer * 10000
                    + const_member(2) as integer * 100
                    + order() as integer
                    + pass_const() as integer * 0
            end

            function call_raw_self_ending_macro(): integer
                return raw_self_ending_macro(9) as integer
            end

            function constant(): integer
                return pass_const() as integer
            end
        ]]), [[
            assert(test.call() == 5000000 + 60000 + 900 + 12, tostring(test.call()))
            assert(test.call_raw_self_ending_macro() == 93)
            assert(test.constant() == 56)
        ]])
    end)
    it("lowers the same literals under --target browser", function()
        local info, why = toolchain.require({ node = true, sdk = true })
        if not info then pending(why) return end
        local workspace = support.workspace()
        local ok, log = pcall(function()
            support.files.write(workspace .. "/src/sl_header.h", HEADER)
            support.files.write(workspace .. "/src/sl_browser_test.titan", [==[
                local test = import "test"
                foreign import "]==] .. workspace .. [==[/src/sl_header.h"

                foreign function raw(n: int): int
                    local p: sl_const_pair = foreign sl_const_pair {
                        first = foreign sl_point { x = n, y = n }, count = 1,
                    }
                    return ffi.sl_const_pair_sum(p)
                end

                function test_literals(_: test.Context)
                    ffi.sl_reset()
                    local p = foreign sl_point { y = ffi.sl_note(1), x = ffi.sl_note(2) }
                    test.assert(ffi.sl_logged(0) == 1 and ffi.sl_logged(1) == 2, "written order")
                    test.assert(ffi.sl_sum(p) == 21, "member values")
                    test.assert(ffi.sl_area(foreign sl_rect {
                        max = foreign sl_point { x = 2, y = 3 },
                    }) == 6, "nested literal")
                    test.assert(ffi.sl_sum_const(foreign sl_point { x = 1 }) == 10, "const pointer")
                    local n = foreign sl_named { name = "abcd", id = 1, on = true, mode = 7 }
                    test.assert(ffi.sl_named_check(n) == 4117, "const, bool and bit-field members")
                    test.assert(raw(3) == 7, "foreign function body")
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
                "--exe", workspace .. "/out/sl.mjs",
                "sl_browser_test" })
            assert.is_true(built, output)
            local ran, run_log = support.image(info, workspace .. "/out", "node", "sl")
            assert.is_true(ran, run_log)
            support.count(run_log, 1)
        end)
        support.files.remove(workspace)
        if not ok then error(log, 0) end
    end)
end)
