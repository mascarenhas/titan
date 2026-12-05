local assert = require "luassert"
local h = require "spec.support.helpers"
local coder = require "titan-compiler.coder"
local driver = require "titan-compiler.driver"
local temporary = require "spec.support.temporary"

local function clean_test_artifacts()
    for _, suffix in ipairs({
        ".c", ".o", ".so", ".dll", ".def", ".dll.def", ".a", ".ffi.h",
        ".titan.h", ".priv.h", ".parts", ".titan.source", ".titan-build.lock",
    }) do
        os.remove("test" .. suffix)
    end
    for i = 0, 7 do
        os.remove("test.part" .. i .. ".c")
        os.remove("test.part" .. i .. ".o")
        os.remove("test__part_" .. i .. ".c")
        os.remove("test__part_" .. i .. ".o")
    end
    os.execute("rm -rf test.so.dSYM")
end

local function with_header(contents, fn)
    local path = temporary.name(".h")
    local file = assert(io.open(path, "wb"))
    assert(file:write(contents))
    assert(file:close())
    local ok, err = pcall(fn, path)
    os.remove(path)
    if not ok then error(err, 0) end
end

local function generate_c(source, options, modname)
    modname = modname or "test"
    local ok, err, ast = h.run_checker(source)
    assert.truthy(ok, err)
    local generated = coder.generate(modname, ast, {}, driver.TITAN_ABI_VERSION,
        true, options or {})
    local texts = {}
    if generated.private_header then
        texts[#texts + 1] = generated.private_header
    end
    for _, part in ipairs(generated.parts) do
        texts[#texts + 1] = part.code
    end
    return table.concat(texts, "\n"), generated, ast
end

describe("P2-2 native body and stack-root compaction", function()
    after_each(clean_test_artifacts)

    it("outlines and deduplicates nonzero-result vcslow helpers, preserves caller locations and traceback exclusion, and handles multi-return Interface discovery", function()
        local source = [[
            interface Labeler
                function label(): string
            end

            record TagA
                text: string
            end

            function TagA:label(): string
                return self.text
            end

            record TagB
                text: string
            end

            function TagB:label(): string
                return self.text
            end

            function make_tag_a(text: string): TagA
                return TagA.new(text)
            end

            function make_tag_b(text: string): TagB
                return TagB.new(text)
            end

            function witness_tag_a(tag: TagA): Labeler
                return tag
            end

            function witness_tag_b(tag: TagB): Labeler
                return tag
            end

            function call_site_a(f: function (integer): integer, x: integer): integer
                return f(x) + 1
            end

            function call_site_b(f: function (integer): integer, x: integer): integer
                return f(x) + 2
            end

            function call_pair_a(f: function (string): (integer, string), s: string): (integer, string)
                return f(s)
            end

            function call_pair_b(f: function (string): (integer, string), s: string): (integer, string)
                return f(s)
            end

            function call_iface_a(f: function (integer): (Labeler, Labeler), n: integer): (string, string)
                local first, second = f(n)
                return first:label(), second:label()
            end

            function call_iface_b(f: function (integer): (Labeler, Labeler), n: integer): (string, string)
                local first, second = f(n)
                return first:label(), second:label()
            end
            function wide_value_fn(x: value): value
                return x
            end

            function wide_float_fn(_: value): value
                return 5.0
            end
            function run_caught(f: function (integer): integer, x: integer): (boolean, string)
                local tb = ""
                do
                    local _ = call_site_a(f, x)
                    return true, ""
                catch
                    tb = traceback
                    return false, tb
                end
            end
        ]]

        local csrc = generate_c(source)
        -- Three distinct nonzero-result signatures -> exactly 3 vcslow helpers,
        -- each shared across its two call sites (6 calls total, 3 definitions).
        local _, defs = csrc:gsub(
            "TITAN_MODULE_PRIVATE TITAN_NOINLINE [^\n]-_vcslow_%d+%([^\n]-%)%s*{", "")
        assert.equal(3, defs)
        local _, calls_1 = csrc:gsub("_vcslow_1%(L, _mod, _vc_callee,", "")
        local _, calls_2 = csrc:gsub("_vcslow_2%(L, _mod, _vc_callee,", "")
        local _, calls_3 = csrc:gsub("_vcslow_3%(L, _mod, _vc_callee,", "")
        assert.equal(2, calls_1)
        assert.equal(2, calls_2)
        assert.equal(2, calls_3)
        -- Helper definitions must reset `#line` provenance and stay out of
        -- TITAN_NAMES_KEY / TITAN_ENTRIES_KEY.
        assert.match("#line 1 TITAN_GENERATED_C_FILE\nTITAN_MODULE_PRIVATE TITAN_NOINLINE [^\n]-_vcslow_1%(",
            csrc)
        assert.is_nil(csrc:find('"_vcslow_', 1, true))

        -- Verify runtime behavior under both default validation and `-O2` + multi-part.
        -- Exact 1-based source line numbers for call_site_a and call_site_b.
        local expected_line_a, expected_line_b
        local lineno = 0
        for line in source:gmatch("([^\n]*)\n?") do
            lineno = lineno + 1
            if line:find("return f(x) + 1", 1, true) then expected_line_a = lineno end
            if line:find("return f(x) + 2", 1, true) then expected_line_b = lineno end
        end
        assert.is_number(expected_line_a)
        assert.is_number(expected_line_b)

        -- Verify runtime behavior under both default validation and relinked `-O2` multi-part.
        local function verify_runtime()
            local ok, err = h.call("test", string.format([[
                local expected_a, expected_b = %d, %d
                -- Coercive Lua path accepts integral float 5.0; strict branded Titan path rejects 5.0.
                local lua_float = function(x) return x + 0.0 end
                assert(test.call_site_a(lua_float, 5) == 6)
                assert(test.call_site_b(lua_float, 5) == 7)

                local ok_s, res_s = pcall(test.call_site_a, test.wide_value_fn, 5)
                assert(ok_s and res_s == 6)
                -- Branded Titan (value) -> (value) returning float 5.0 MUST fail
                -- strict integer check (proving branded strict path, not coercive Lua).
                local ok_strict, err_strict = pcall(test.call_site_a, test.wide_float_fn, 1)
                assert(not ok_strict and err_strict:find("expected integer tag", 1, true),
                    "expected strict integer tag rejection, got: " .. tostring(err_strict))
                local bad_lua = function(_) return "not-an-int" end
                local ok_a, err_a = pcall(test.call_site_a, bad_lua, 1)
                local ok_b, err_b = pcall(test.call_site_b, bad_lua, 1)
                assert(not ok_a and not ok_b)
                assert(err_a:find("test.titan:" .. expected_a .. ":", 1, true),
                    "expected exact line " .. expected_a .. ", got: " .. tostring(err_a))
                assert(err_b:find("test.titan:" .. expected_b .. ":", 1, true),
                    "expected exact line " .. expected_b .. ", got: " .. tostring(err_b))

                -- Traceback must point at call_site_a at its exact line with zero vcslow frames.
                local ok_tb, tb = test.run_caught(function(_) error("boom_vcslow") end, 1)
                assert(not ok_tb)
                assert(tb:find("test.titan:" .. expected_a .. ": in test.call_site_a", 1, true),
                    "missing exact call_site_a frame at line " .. expected_a .. " in traceback:\n" .. tb)
                assert(not tb:find("vcslow", 1, true), "vcslow leaked into traceback:\n" .. tb)

                -- Multi-return Lua pair.
                local n, s = test.call_pair_a(function(x) return 9.0, x .. "!" end, "hi")
                assert(n == 9 and s == "hi!")
                local n2, s2 = test.call_pair_b(function(x) return 11, x .. "?" end, "yo")
                assert(n2 == 11 and s2 == "yo?")

                -- Multi-return dynamic Interface witness discovery: wrap TagB's witness
                -- so two full GC cycles run DURING conversion of result 2 while result 1's
                -- newly allocated Labeler wrapper is rooted ONLY by vcslow's visslots anchor.
                local tag_a_mt = debug.getmetatable(test.make_tag_a("probe"))
                local tag_b_mt = debug.getmetatable(test.make_tag_b("probe"))
                local iface_mt = debug.getmetatable(test.witness_tag_a(test.make_tag_a("probe")))
                local orig_a = rawget(tag_a_mt, iface_mt)
                local orig_b = rawget(tag_b_mt, iface_mt)
                assert(type(orig_a) == "function" and type(orig_b) == "function")
                local weak = setmetatable({}, { __mode = "v" })
                local gc_in_second = 0
                local survived_in_second = false
                rawset(tag_a_mt, iface_mt, function(u)
                    local w = orig_a(u)
                    weak.wrapper1 = w
                    return w
                end)
                rawset(tag_b_mt, iface_mt, function(u)
                    gc_in_second = gc_in_second + 1
                    collectgarbage("collect")
                    collectgarbage("collect")
                    survived_in_second = (weak.wrapper1 ~= nil)
                    return orig_b(u)
                end)
                local ok_if, l1, l2 = pcall(test.call_iface_a, function(k)
                    return test.make_tag_a("first-" .. tostring(k)), test.make_tag_b("second-" .. tostring(k))
                end, 4)
                rawset(tag_a_mt, iface_mt, orig_a)
                rawset(tag_b_mt, iface_mt, orig_b)
                assert(ok_if, tostring(l1))
                assert(gc_in_second == 1, "expected GC during second Interface conversion")
                assert(survived_in_second, "result 1 Interface wrapper collected during result 2 conversion!")
                assert(l1 == "first-4" and l2 == "second-4")

                local b1, b2 = test.call_iface_b(function(k)
                    return test.make_tag_a("pair-" .. tostring(k)), test.make_tag_b("ok-" .. tostring(k))
                end, 7)
                assert(b1 == "pair-7" and b2 == "ok-7")
            ]], expected_line_a, expected_line_b))
            assert.truthy(ok, err)
        end

        local _, ast = h.compile_and_read_c(source)
        verify_runtime()

        -- Multi-part + -O2 check: remove prior library so stale artifacts cannot
        -- mask relinking, compile split parts with -O2, relink all parts, and run.
        os.remove("test.so")
        os.remove("test.dll")
        h.with_extra_cflags({ "-O2" }, function()
            local ok, err, _, _, objects = driver.compile("test", ast, "test.titan", {}, false,
                { c_parts = 4, split_threshold = 1 })
            assert.truthy(ok, err)
            assert.is_true(type(objects) == "table" and #objects >= 2,
                "expected multiple split object files from c_parts=4")
            local linked, link_err = driver.compile_library("test", objects, nil, false)
            assert.truthy(linked, link_err)
            verify_runtime()
        end)
    end)

    it("keeps distinct C-origin same-spelling types separate in vcslow keys and renders C function-pointer signatures via cfunctiondecl/cpointerdecl", function()
        with_header([[
            typedef struct { int number; } *First, *Same;
            typedef struct { int number; } *Different;
            typedef int (*p22_cb_t)(int);
            static int p22_cb_impl(int x) { return x + 100; }
            static p22_cb_t p22_get_cb(void) { return p22_cb_impl; }
        ]], function(header)
            local source = [[
                foreign import "]] .. header .. [["
                local type FirstOwner = owned First
                local type SameOwner = owned Same
                local type DifferentOwner = owned Different

                local function call_first(f: function (FirstOwner): integer, p: FirstOwner): integer
                    return f(p)
                end
                local function call_same(f: function (SameOwner): integer, p: SameOwner): integer
                    return f(p)
                end
                local function call_different(f: function (DifferentOwner): integer, p: DifferentOwner): integer
                    return f(p)
                end
                function make_pair(n: integer): (foreign p22_cb_t, foreign p22_cb_t)
                    return ffi.p22_get_cb(), ffi.p22_get_cb()
                end
                function call_pair(f: function (integer): (foreign p22_cb_t, foreign p22_cb_t), n: integer): integer
                    local c1, c2 = f(n)
                    return (c1(n as foreign int) as integer) + (c2((n + 1) as foreign int) as integer)
                end
                function run_pair(n: integer): integer
                    return call_pair(make_pair, n)
                end
            ]]
            local csrc = h.compile_and_read_c(source)
            -- call_first and call_same share one typedef base -> same _vcslow_1;
            -- call_different has a distinct anonymous struct site -> separate _vcslow_2;
            -- call_pair returns two C function pointers -> _vcslow_3 via cfunctiondecl/cpointerdecl.
            local _, defs = csrc:gsub(
                "TITAN_MODULE_PRIVATE TITAN_NOINLINE [^\n]-_vcslow_%d+%([^\n]-%)%s*{", "")
            assert.equal(3, defs)
            local _, calls_1 = csrc:gsub("_vcslow_1%(L, _mod, _vc_callee,", "")
            local _, calls_2 = csrc:gsub("_vcslow_2%(L, _mod, _vc_callee,", "")
            local _, calls_3 = csrc:gsub("_vcslow_3%(L, _mod, _vc_callee,", "")
            assert.equal(2, calls_1)
            assert.equal(1, calls_2)
            assert.equal(1, calls_3)
            -- Compile and execute through the real C compiler (both exact and Lua slow paths).
            local ok, err = h.call("test", [[
                assert(test.run_pair(5) == 211)
                local ok_lua, err_lua = pcall(test.call_pair, function(n) return n, n end, 5)
                assert(not ok_lua and err_lua:find("unavailable", 1, true), tostring(err_lua))
            ]])
            assert.truthy(ok, err)
        end)
    end)

    it("pools bounded string literals into one module UV slot, enforces caps, and declines pooling cleanly at exact UV saturation", function()
        local big = string.rep("Z", 1100)
        local source = string.format([[
            function collect_strings(): (string, string, string, string, integer)
                local e = ""
                local a = "hello"
                local a2 = "hello"
                local z = "a\0b"
                local s1, s2, s3, s4 = "k1", "k2", "k3", "k4"
                local s5, s6, s7, s8 = "k5", "k6", "k7", "k8"
                local huge = %q
                return e, a .. a2, z, s1 .. s2 .. s3 .. s4 .. s5 .. s6 .. s7 .. s8, #huge
            end
        ]], big)

        local pooled_c, _, ast_pooled = generate_c(source)
        local disabled_c = generate_c(source, { disable_string_pool = true })

        local pooled_uv = assert(tonumber(pooled_c:match("luaS_newudata%(L, sizeof%(test_native_data%), (%d+)%)")))
        local disabled_uv = assert(tonumber(disabled_c:match("luaS_newudata%(L, sizeof%(test_native_data%), (%d+)%)")))
        -- 11+ distinct short/medium literals cost at most 1 UV slot on `_mod`.
        assert.equal(disabled_uv + 1, pooled_uv)
        assert.truthy(pooled_c:find("titan_init_string_pool(", 1, true))
        -- Repeated "hello" is deduplicated once in the static table.
        local _, hello_entries = pooled_c:gsub('{ 5u, "hello" },', "")
        assert.equal(1, hello_entries)
        -- The 1100-byte literal (> 1024) falls back to makestring (`luaS_newlstr`).
        assert.match('luaS_newlstr%(L, "Z+', pooled_c)

        -- Aggregate byte cap falls back cleanly once budget is exhausted.
        local capped_c = generate_c(source, { string_pool_max_total_bytes = 10 })
        assert.truthy(capped_c:find("titan_init_string_pool(", 1, true))
        local _, fallback_lstrs = capped_c:gsub("luaS_newlstr%(L,", "")
        assert.is_true(fallback_lstrs >= 4)

        -- Exact-capacity UV saturation (P22-D6): zero free slots declines pooling
        -- via retry and matches `disable_string_pool = true` byte-for-byte.
        local saturated_c = coder.generate("test", ast_pooled, {},
            driver.TITAN_ABI_VERSION, true, { max_module_upvalues = disabled_uv })
        assert.equal(disabled_c, saturated_c.parts[1].code)
        assert.is_nil(saturated_c.parts[1].code:find("titan_init_string_pool", 1, true))
        -- Pool budget option validation (P22-C1): reject negative, non-integer,
        -- and above-default limits up front without allocating a giant module.
        for _, bad in ipairs({
            { string_pool_max_literals = -1 },
            { string_pool_max_literals = 1.5 },
            { string_pool_max_literals = 2049 },
            { string_pool_max_literals = 0x10000 },
            { string_pool_max_literal_bytes = -1 },
            { string_pool_max_literal_bytes = 1025 },
            { string_pool_max_total_bytes = -1 },
            { string_pool_max_total_bytes = 65537 },
        }) do
            local ok_opt = pcall(coder.generate, "test", ast_pooled, {},
                driver.TITAN_ABI_VERSION, true, bad)
            assert.is_false(ok_opt)
        end

        -- Runtime check across single state AND two independent Lua states sharing
        -- one loaded DSO, closing state 1 before exercising state 2 (P22-C4).
        with_header([[
            #include "lua.h"
            #include "lauxlib.h"
            #include "lualib.h"
            #include <string.h>
            static void p22_copy_package_field(lua_State *src, lua_State *dst, const char *field) {
                lua_getglobal(src, "package");
                lua_getfield(src, -1, field);
                const char *val = lua_tostring(src, -1);
                lua_getglobal(dst, "package");
                lua_pushstring(dst, val ? val : "");
                lua_setfield(dst, -2, field);
                lua_pop(dst, 1);
                lua_pop(src, 2);
            }
            static int p22_run_check_in_state(lua_State *s) {
                const char *code =
                    "require('titan')\n"
                    "local t = require('test')\n"
                    "collectgarbage('collect')\n"
                    "local e, aa, z, ks, hlen = t.collect_strings()\n"
                    "assert(e == '')\n"
                    "assert(aa == 'hellohello')\n"
                    "assert(#z == 3 and z == 'a\\0b')\n"
                    "assert(ks == 'k1k2k3k4k5k6k7k8')\n"
                    "assert(hlen == 1100)\n";
                return luaL_dostring(s, code) == LUA_OK ? 1 : 0;
            }
            static int p22_verify_independent_states(lua_State *parent) {
                lua_State *s1 = luaL_newstate();
                lua_State *s2 = luaL_newstate();
                if (!s1 || !s2) {
                    if (s1) lua_close(s1);
                    if (s2) lua_close(s2);
                    return -1;
                }
                luaL_openlibs(s1);
                luaL_openlibs(s2);
                p22_copy_package_field(parent, s1, "path");
                p22_copy_package_field(parent, s1, "cpath");
                p22_copy_package_field(parent, s2, "path");
                p22_copy_package_field(parent, s2, "cpath");
                int ok1 = p22_run_check_in_state(s1);
                /* Load test in s2 BEFORE closing s1 so both pools coexist. */
                int ok2a = p22_run_check_in_state(s2);
                /* Close s1 completely, destroying s1's _mod and string pool. */
                lua_close(s1);
                /* Force full GC in s2 and re-read s2's pooled strings. */
                lua_gc(s2, LUA_GCCOLLECT, 0);
                lua_gc(s2, LUA_GCCOLLECT, 0);
                int ok2b = p22_run_check_in_state(s2);
                lua_close(s2);
                return (ok1 && ok2a && ok2b) ? 1 : 0;
            }
        ]], function(header)
            local runtime_source = string.format([[
                foreign import %q
                %s
                function verify_independent_states(): integer
                    return ffi.p22_verify_independent_states(L) as integer
                end
            ]], header, source)
            h.compile_and_read_c(runtime_source)
            local ok, err = h.call("test", [[
                collectgarbage("collect")
                local e, aa, z, ks, hlen = test.collect_strings()
                assert(e == "")
                assert(aa == "hellohello")
                assert(#z == 3 and z == "a\0b")
                assert(ks == "k1k2k3k4k5k6k7k8")
                assert(hlen == 1100)
                assert(test.verify_independent_states() == 1)
            ]])
            assert.truthy(ok, err)
        end)
    end)

    it("completes last non-GC volatile C argument before titan_new_nominal_udata and retains barriers on record literals", function()
        with_header([[
            static int p22_volatile_counter = 10;
            static int p22_get_counter(void) { return p22_volatile_counter; }
        ]], function(header)
            local source = [[
                foreign import "]] .. header .. [["

                record Pair
                    label: string
                    n: integer
                end

                function make_direct(s: string): Pair
                    return Pair.new(s, ffi.p22_volatile_counter as integer)
                end

                function make_literal(s: string): Pair
                    return { label = s, n = ffi.p22_volatile_counter as integer }
                end
            ]]
            local csrc = h.compile_and_read_c(source)
            -- Direct constructor must snapshot `p22_volatile_counter` BEFORE
            -- `titan_new_nominal_udata` and emit `lua_assert(iswhite(...))`
            -- without `luaC_barrierback` in make_direct, while make_literal keeps it.
            local direct_body = assert(csrc:match("make_direct_titan%b()%s*(%b{})"))
            local read_pos = assert(direct_body:find("p22_volatile_counter", 1, true))
            local alloc_pos = assert(direct_body:find("titan_new_nominal_udata(", 1, true))
            assert.is_true(read_pos < alloc_pos,
                "last non-GC C read crossed into fresh-white interval:\n" .. direct_body)
            assert.truthy(direct_body:find("lua_assert(iswhite(", 1, true))
            assert.is_nil(direct_body:find("luaC_barrierback", 1, true))

            local lit_body = assert(csrc:match("make_literal_titan%b()%s*(%b{})"))
            assert.truthy(lit_body:find("luaC_barrierback", 1, true))

            local ok, err = h.call("test", [[
                local a = test.make_direct("ok")
                local b = test.make_literal("ok2")
                collectgarbage("collect")
                assert(a.label == "ok" and a.n == 10)
                assert(b.label == "ok2" and b.n == 10)
            ]])
            assert.truthy(ok, err)
        end)
    end)

    it("does not mistake foreign _tmp_9000 or _tmp_1 spelling for a producer-owned temporary", function()
        with_header([[
            static int _tmp_9000 = 10;
            static int _tmp_1 = 20;
            static int p22_bump_tmps(int delta) {
                _tmp_9000 += delta;
                _tmp_1 += delta;
                return delta;
            }
            static void p22_reset_tmps(void) {
                _tmp_9000 = 10;
                _tmp_1 = 20;
            }
        ]], function(header)
            h.run_coder([[
                foreign import "]] .. header .. [["

                local function take(first: foreign int, second: foreign int): integer
                    return (first as integer) * 100 + (second as integer)
                end

                function test_named_and_positional(): (integer, integer)
                    ffi.p22_reset_tmps()
                    local r1 = take {
                        first = ffi._tmp_9000,
                        second = ffi.p22_bump_tmps(5),
                    }
                    return r1, 0
                end

                function test_preexisting_tmp_id(): integer
                    ffi.p22_reset_tmps()
                    -- Inner block creates and consumes `_tmp_1` so `ctx.owned_tmps["_tmp_1"]`
                    -- is recorded (< mark_before) without C-shadowing global `_tmp_1`.
                    do
                        local earlier = "prime_tmp_1" .. "x"
                        if #earlier == 0 then return -1 end
                    end
                    return take(ffi._tmp_1, ffi.p22_bump_tmps(7))
                end
            ]], [[
                local r1 = test.test_named_and_positional()
                local r2 = test.test_preexisting_tmp_id()
                assert(r1 == 1005, "expected pre-mutation _tmp_9000 (1005), got " .. tostring(r1))
                assert(r2 == 2007, "expected pre-mutation _tmp_1 (2007), got " .. tostring(r2))
            ]])
        end)
    end)

    it("reuses statement temporaries while pinning gc.keep_alive, unused GC locals, and declaring-scope outer GC formal out-parameters", function()
        with_header([[
            #include "lua.h"
            #include "lauxlib.h"
            #include "lobject.h"
            #include "lstate.h"

            static int p22_out_finalized = 0;
            static int p22_out_gc(lua_State *L) {
                (void)L;
                p22_out_finalized++;
                return 0;
            }
            static void p22_reset_out_finalized(void) { p22_out_finalized = 0; }
            static int p22_get_out_finalized(void) { return p22_out_finalized; }
            static void p22_write_gc_out(lua_State *L, void *out) {
                lua_newuserdatauv(L, 0, 0);
                if (luaL_newmetatable(L, "titan_p22_out_anchor")) {
                    lua_pushcfunction(L, p22_out_gc);
                    lua_setfield(L, -2, "__gc");
                }
                lua_setmetatable(L, -2);
                setuvalue(L, (TValue *)out, uvalue(s2v(L->top.p - 1)));
                lua_pop(L, 1);
            }
            static void p22_collect(lua_State *L) {
                lua_gc(L, 2, 0);
            }
            static int p22_is_ud(TValue v) {
                return ttisfulluserdata(&v);
            }
        ]], function(header)
            local lines = {
                'foreign import "' .. header .. '"',
                'record Box x: string end',
                'record Owner slot: Box? end',
                'local mod_box: Box = Box.new("init")',
                'function flat_churn(n: integer): integer',
                '    local acc = 0',
            }
            for i = 1, 40 do
                lines[#lines + 1] = string.format(
                    '    do local b = Box.new("s" .. (n + %d)); acc = acc + #b.x end', i)
            end
            -- Also 40 flat non-block statements in the same function:
            for i = 1, 40 do
                lines[#lines + 1] = string.format(
                    '    mod_box = Box.new("f" .. (n + %d)); acc = acc + #mod_box.x', i)
            end
            lines[#lines + 1] = '    return acc'
            lines[#lines + 1] = 'end'
            lines[#lines + 1] = [[
                function unused_gc_local_across_churn(owner: Owner, check: function (): boolean): boolean
                    local _ = owner.slot
                    owner.slot = nil
                    local sum = 0
                    for i = 1, 16 do
                        local t = { Box.new("u" .. i) }
                        sum = sum + #t
                    end
                    ffi.p22_collect(L)
                    ffi.p22_collect(L)
                    return check() and sum == 16
                end

                function outer_param_mutated_in_inner_block(p: foreign TValue, do_raise: boolean): integer
                    ffi.p22_reset_out_finalized()
                    do
                        if true then
                            ffi.p22_write_gc_out(L, p)
                        end
                        -- Churn temporary slots in the outer block after the inner block exits.
                        for i = 1, 12 do
                            local s = "churn" .. i
                            local arr = { Box.new(s) }
                            if #arr ~= 1 then raise "bad" end
                        end
                        ffi.p22_collect(L)
                        ffi.p22_collect(L)
                        if do_raise then raise "recover" end
                    catch
                        ffi.p22_collect(L)
                    end
                    if (ffi.p22_get_out_finalized() as integer) ~= 0 then return -1 end
                    if (ffi.p22_is_ud(p) as integer) == 0 then return -2 end
                    return 1
                end

                function single_assign_targets(): integer
                    local a: {Box} = { Box.new("a") }
                    local m: {string: Box} = { ["k"] = Box.new("m") }
                    local o = Owner.new(Box.new("o"))
                    a[1] = Box.new("a2")
                    m["k"] = Box.new("m2")
                    o.slot = Box.new("o2")
                    mod_box = Box.new("mod2")
                    ffi.p22_collect(L)
                    local s: Box? = o.slot
                    if s == nil then return -1 end
                    local mv: Box? = m["k"]
                    if mv == nil then return -2 end
                    return #a[1].x + #mv.x + #s.x + #mod_box.x
                end
            ]]
            local source = table.concat(lines, "\n")
            local csrc = h.compile_and_read_c(source)
            local churn_body = assert(csrc:match("flat_churn_titan%b()%s*(%b{})"))
            local nslots = assert(tonumber(churn_body:match("titan_ensure_stack%(L, (%d+)%)")))
            -- Without statement slot reuse, 40 flat statements with string concat +
            -- nominal construction reserve > 80 slots; with reuse it stays tiny.
            assert.is_true(nslots <= 16,
                "expected bounded nslots (<= 16) in flat_churn, got " .. tostring(nslots))

            local ok, err = h.call("test", [[
                assert(test.flat_churn(1) > 0)
                assert(test.single_assign_targets() == 10)

                local weak = setmetatable({}, { __mode = "v" })
                local function make_owner()
                    local b = test.Box.new("payload")
                    weak[1] = b
                    return test.Owner.new(b)
                end

                local o2 = make_owner()
                local alive_in_unused = test.unused_gc_local_across_churn(o2, function()
                    return weak[1] ~= nil
                end)
                assert(alive_in_unused, "unused GC local root was overwritten by statement reuse")
                collectgarbage("collect")
                collectgarbage("collect")
                assert(weak[1] == nil, "unused GC local leaked past block exit")

                assert(test.outer_param_mutated_in_inner_block(nil, false) == 1)
                collectgarbage("collect")
                collectgarbage("collect")
                assert(test.outer_param_mutated_in_inner_block(nil, true) == 1)
            ]])
            assert.truthy(ok, err)
        end)
    end)

    it("pins statement slots for owned_borrow and GC-to-C-pointer borrows across GC and defer", function()
        with_header([[
            #include <string.h>
            typedef struct P22BorrowBox {
                int value;
                int tag;
                int arr[4];
            } P22BorrowBox;
            typedef const char *p22_cstr_t;
            static int p22_borrow_deferred_val = 0;
            static void p22_borrow_defer_touch(P22BorrowBox *b) {
                p22_borrow_deferred_val = b ? b->value : -999;
            }
            static int p22_borrow_get_deferred(void) {
                return p22_borrow_deferred_val;
            }
            static int p22_borrow_check_cstr(p22_cstr_t s) {
                return (s != NULL && strcmp(s, "p22_live") == 0) ? 1 : 0;
            }
            static int p22_borrow_ptr_nonnull(const void *p) {
                return p != NULL ? 1 : 0;
            }
            static int p22_borrow_arr_sum(const int *a) {
                return a ? (a[0] + a[1] + a[2] + a[3]) : -1;
            }
        ]], function(header)
            local source = [[
                foreign import "]] .. header .. [["

                record Box
                    label: string
                end

                local function make_owned_box(v: integer): owned *P22BorrowBox
                    local b: owned *P22BorrowBox = foreign P22BorrowBox.new()
                    b.value = v
                    b.tag = 7
                    b.arr[0] = v
                    b.arr[1] = 10
                    b.arr[2] = 20
                    b.arr[3] = 30
                    return b
                end
                function borrow_across_gc_and_defer(
                    tag: string,
                    collect: function (),
                    make_box: function (): Box,
                    is_box_alive: function (): boolean
                ): integer
                    -- Two sequential owned_borrow locals + defer + full GC + churn.
                    const first: foreign *P22BorrowBox = foreign P22BorrowBox.new()
                    first.value = 111
                    first.tag = 1
                    const second: foreign *P22BorrowBox = foreign P22BorrowBox.new()
                    defer ffi.p22_borrow_defer_touch(second)
                    second.value = 222
                    second.tag = 2
                    -- Borrowed C string from temporary concatenation.
                    const cstr: foreign p22_cstr_t = "p22_" .. tag
                    -- Borrowed raw C pointer from temporary owned allocation.
                    const owned_ptr: foreign *P22BorrowBox = make_owned_box(333)
                    -- Borrowed decayed C array pointer from temporary owned struct field.
                    const arr_ptr: foreign *int = make_owned_box(400).arr
                    -- Borrowed void* from temporary GC object (gc_identity_to_void_pointer).
                    const obj_ptr: foreign *void = make_box() as foreign *void
                    local acc: integer = 0
                    for i = 1, 32 do
                        local s: string = "churn_" .. i .. "_" .. tag
                        local b = Box.new(s)
                        acc = acc + #b.label
                    end
                    collect()
                    collect()
                    -- Allocate another owned_borrow (would reuse freed first/second memory if unpinned).
                    const third: foreign *P22BorrowBox = foreign P22BorrowBox.new()
                    third.value = 444
                    third.tag = 3
                    if first.value ~= 111 or first.tag ~= 1 then return -1 end
                    if second.value ~= 222 or second.tag ~= 2 then return -2 end
                    if ffi.p22_borrow_check_cstr(cstr) ~= 1 then return -3 end
                    if owned_ptr.value ~= 333 or owned_ptr.tag ~= 7 then return -4 end
                    if ffi.p22_borrow_arr_sum(arr_ptr) ~= 460 then return -8 end
                    if ffi.p22_borrow_ptr_nonnull(obj_ptr) ~= 1 then return -5 end
                    if not is_box_alive() then return -6 end
                    if acc <= 0 then return -7 end
                    return first.value + second.value + owned_ptr.value + third.value
                end

                function deferred_value(): integer
                    return ffi.p22_borrow_get_deferred()
                end
            ]]
            h.compile_and_read_c(source)
            local ok, err = h.call("test", [[
                local weak = setmetatable({}, { __mode = "v" })
                local function make_box()
                    local b = test.Box.new("keep_identity")
                    weak[1] = b
                    return b
                end
                local function is_alive()
                    return weak[1] ~= nil
                end
                local function do_collect()
                    collectgarbage("collect")
                end
                local total = test.borrow_across_gc_and_defer("live", do_collect, make_box, is_alive)
                assert(total == 1110, "expected 1110, got " .. tostring(total))
                assert(test.deferred_value() == 222,
                    "expected deferred second.value == 222, got " .. tostring(test.deferred_value()))
                collectgarbage("collect")
                collectgarbage("collect")
                assert(weak[1] == nil, "gc_identity_to_void_pointer root leaked past block exit")
            ]])
            assert.truthy(ok, err)
        end)
    end)

    it("anchors unstable GC owners on GC-to-C borrows across mutating FFI arguments and collects after return (P22-C6)", function()
        with_header([[
            #include <string.h>
            typedef int p22_arr4[4];
            typedef struct P22MutBox {
                int value;
                int tag;
                int arr[4];
            } P22MutBox;
            static int p22_mut_check_str(const char *s, int flag) {
                return (flag == 1 && s != NULL
                        && strncmp(s, "dyn_long_borrow_payload_", 24) == 0
                        && strlen(s) > 48) ? 1 : 0;
            }
            static int p22_mut_check_box(const P22MutBox *box, int flag) {
                return (flag == 1 && box != NULL
                        && box->value == 1234 && box->tag == 56) ? 1 : 0;
            }
            static int p22_mut_check_box_rev(int flag, const P22MutBox *box) {
                return (flag == 1 && box != NULL
                        && box->value == 1234 && box->tag == 56) ? 1 : 0;
            }
            static int p22_mut_check_arr(const int *arr, int flag) {
                return (flag == 1 && arr != NULL
                        && arr[0] == 400 && arr[1] == 10
                        && arr[2] == 20 && arr[3] == 30) ? 1 : 0;
            }
            static int p22_mut_check_tail(const char *buf, int flag) {
                return (flag == 1 && buf != NULL
                        && memcmp(buf, "TAIL_OK", 7) == 0) ? 1 : 0;
            }
        ]], function(header)
            local source = [[
                foreign import "]] .. header .. [["

                record EmbedRec
                    const c_box: foreign P22MutBox
                    const c_arr: foreign p22_arr4
                end

                record TailRec
                    const data: foreign char[]
                end

                record Holder
                    text: string
                    buf: owned *P22MutBox
                    rec: EmbedRec
                    tail: TailRec
                    ints: owned int[]
                end

                local mod_buf: owned *P22MutBox = foreign P22MutBox.new()

                function make_owned_box(v: integer, t: integer): owned *P22MutBox
                    local b: owned *P22MutBox = foreign P22MutBox.new()
                    b.value = v
                    b.tag = t
                    b.arr[0] = v
                    b.arr[1] = 10
                    b.arr[2] = 20
                    b.arr[3] = 30
                    return b
                end

                function make_embed_rec(v: integer, t: integer): EmbedRec
                    local b = foreign P22MutBox.new()
                    b.value = v
                    b.tag = t
                    local a = foreign int.new_array(4)
                    a[0] = v
                    a[1] = 10
                    a[2] = 20
                    a[3] = 30
                    return EmbedRec.new(b, a)
                end

                function make_tail_rec(tag: integer): TailRec
                    local r = TailRec.new(foreign char.new_array(16))
                    if tag == 1 then
                        r.data[0] = 84 -- T
                        r.data[1] = 65 -- A
                        r.data[2] = 73 -- I
                        r.data[3] = 76 -- L
                        r.data[4] = 95 -- _
                        r.data[5] = 79 -- O
                        r.data[6] = 75 -- K
                        r.data[7] = 0
                    else
                        r.data[0] = 88 -- X
                        r.data[1] = 0
                    end
                    return r
                end

                function make_owned_ints(v: integer): owned int[]
                    local a: owned int[] = foreign int.new_array(4)
                    a[0] = v
                    a[1] = v + 1
                    a[2] = v + 2
                    a[3] = v + 3
                    return a
                end

                function make_holder(text: string, buf: owned *P22MutBox, rec: EmbedRec, tail: TailRec, ints: owned int[]): Holder
                    return Holder.new(text, buf, rec, tail, ints)
                end
                function set_mod_buf(buf: owned *P22MutBox)
                    mod_buf = buf
                end

                function call_pos_str(h: Holder, mut: function (): integer): integer
                    return ffi.p22_mut_check_str(h.text, mut()) as integer
                end

                function call_named_str(h: Holder, mut: function (): integer): integer
                    return ffi.p22_mut_check_str { s = h.text, flag = mut() } as integer
                end

                function call_pos_owned(h: Holder, mut: function (): integer): integer
                    return ffi.p22_mut_check_box(h.buf, mut()) as integer
                end

                function call_named_owned(h: Holder, mut: function (): integer): integer
                    return ffi.p22_mut_check_box { box = h.buf, flag = mut() } as integer
                end

                function call_named_owned_rev(h: Holder, mut: function (): integer): integer
                    return ffi.p22_mut_check_box_rev { box = h.buf, flag = mut() } as integer
                end

                function call_pos_owned_arr(h: Holder, mut: function (): integer): integer
                    return ffi.p22_mut_check_arr(h.buf.arr, mut()) as integer
                end

                function call_pos_embed_struct(h: Holder, mut: function (): integer): integer
                    return ffi.p22_mut_check_box(h.rec.c_box, mut()) as integer
                end

                function call_pos_embed_arr(h: Holder, mut: function (): integer): integer
                    return ffi.p22_mut_check_arr(h.rec.c_arr, mut()) as integer
                end

                function call_pos_tail(h: Holder, mut: function (): integer): integer
                    return ffi.p22_mut_check_tail(h.tail.data, mut()) as integer
                end

                function call_pos_mod_buf(mut: function (): integer): integer
                    return ffi.p22_mut_check_box(mod_buf, mut()) as integer
                end

                function call_owned_index_mut(h: Holder, mut: function (): integer): integer
                    return h.ints[mut()] as integer
                end

                function call_pos_boxed_capture(
                    register_weak: function (owned *P22MutBox),
                    on_replace: function (function ()): integer
                ): integer
                    local cap: owned *P22MutBox = make_owned_box(1234, 56)
                    register_weak(cap)
                    local replace_cap = function()
                        cap = make_owned_box(999, 99)
                    end
                    return ffi.p22_mut_check_box(cap, on_replace(replace_cap)) as integer
                end
            ]]
            h.compile_and_read_c(source)
            local ok, err = h.call("test", [[
                local function gc_and_churn(prefix)
                    collectgarbage("collect")
                    collectgarbage("collect")
                    local acc = 0
                    for i = 1, 64 do
                        local s = prefix .. "_" .. tostring(i) .. "_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"
                        acc = acc + #s
                        local b = test.make_owned_box(700 + i, 99)
                        acc = acc + (b and 1 or 0)
                    end
                    collectgarbage("collect")
                    collectgarbage("collect")
                    assert(acc > 0)
                end

                local function new_holder(n)
                    local dyn = "dyn_long_borrow_payload_" .. tostring(n) .. "_" .. string.rep("A", 40)
                    return test.make_holder(
                        dyn,
                        test.make_owned_box(1234, 56),
                        test.make_embed_rec(1234, 56),
                        test.make_tail_rec(1),
                        test.make_owned_ints(500)
                    )
                end

                -- 1. Mutable record string field (positional & named FFI).
                for idx, fn in ipairs({ test.call_pos_str, test.call_named_str }) do
                    local h = new_holder(idx)
                    local res = fn(h, function()
                        h.text = "replaced_short"
                        gc_and_churn("str" .. idx)
                        return 1
                    end)
                    assert(res == 1, "mutable string field borrow failed at case " .. idx)
                end

                -- 2. Mutable record owned field (positional, named, reverse-order named):
                --    verify weak-ref liveness during C call AND collectability after return.
                for idx, fn in ipairs({ test.call_pos_owned, test.call_named_owned, test.call_named_owned_rev }) do
                    local weak = setmetatable({}, { __mode = "v" })
                    local h = new_holder(10 + idx)
                    weak[1] = h.buf
                    local alive_in_arg2 = false
                    local res = fn(h, function()
                        h.buf = test.make_owned_box(999, 99)
                        gc_and_churn("own" .. idx)
                        alive_in_arg2 = (weak[1] ~= nil)
                        return 1
                    end)
                    assert(alive_in_arg2, "owned borrow collected before C call at case " .. idx)
                    assert(res == 1, "owned borrow read corrupted data at case " .. idx)
                    collectgarbage("collect")
                    collectgarbage("collect")
                    assert(weak[1] == nil, "owned borrow leaked past return at case " .. idx)
                end

                -- 3. Mutable record owned.arr field.
                do
                    local weak = setmetatable({}, { __mode = "v" })
                    local h = new_holder(20)
                    h.buf = test.make_owned_box(400, 7)
                    weak[1] = h.buf
                    local alive_in_arg2 = false
                    local res = test.call_pos_owned_arr(h, function()
                        h.buf = test.make_owned_box(999, 99)
                        gc_and_churn("arr")
                        alive_in_arg2 = (weak[1] ~= nil)
                        return 1
                    end)
                    assert(alive_in_arg2, "owned.arr owner collected before C call")
                    assert(res == 1, "owned.arr borrow read corrupted data")
                    collectgarbage("collect")
                    collectgarbage("collect")
                    assert(weak[1] == nil, "owned.arr owner leaked past return")
                end

                -- 4. Mutable record embedded C struct and embedded C array fields.
                do
                    local weak = setmetatable({}, { __mode = "v" })
                    local h = new_holder(30)
                    weak[1] = h.rec
                    local alive_in_arg2 = false
                    local res = test.call_pos_embed_struct(h, function()
                        h.rec = test.make_embed_rec(999, 99)
                        gc_and_churn("erec")
                        alive_in_arg2 = (weak[1] ~= nil)
                        return 1
                    end)
                    assert(alive_in_arg2, "embedded C struct nominal owner collected before C call")
                    assert(res == 1, "embedded C struct borrow read corrupted data")
                    collectgarbage("collect")
                    collectgarbage("collect")
                    assert(weak[1] == nil, "embedded C struct nominal owner leaked past return")
                end
                do
                    local weak = setmetatable({}, { __mode = "v" })
                    local h = new_holder(31)
                    h.rec = test.make_embed_rec(400, 7)
                    weak[1] = h.rec
                    local alive_in_arg2 = false
                    local res = test.call_pos_embed_arr(h, function()
                        h.rec = test.make_embed_rec(999, 99)
                        gc_and_churn("earr")
                        alive_in_arg2 = (weak[1] ~= nil)
                        return 1
                    end)
                    assert(alive_in_arg2, "embedded C array nominal owner collected before C call")
                    assert(res == 1, "embedded C array borrow read corrupted data")
                    collectgarbage("collect")
                    collectgarbage("collect")
                    assert(weak[1] == nil, "embedded C array nominal owner leaked past return")
                end

                -- 5. Mutable record fused trailing array field.
                do
                    local weak = setmetatable({}, { __mode = "v" })
                    local h = new_holder(40)
                    weak[1] = h.tail
                    local alive_in_arg2 = false
                    local res = test.call_pos_tail(h, function()
                        h.tail = test.make_tail_rec(2)
                        gc_and_churn("tail")
                        alive_in_arg2 = (weak[1] ~= nil)
                        return 1
                    end)
                    assert(alive_in_arg2, "fused trailing array owner collected before C call")
                    assert(res == 1, "fused trailing array borrow read corrupted data")
                    collectgarbage("collect")
                    collectgarbage("collect")
                    assert(weak[1] == nil, "fused trailing array owner leaked past return")
                end

                -- 6. Module variable owned borrow.
                do
                    local weak = setmetatable({}, { __mode = "v" })
                    do
                        local b = test.make_owned_box(1234, 56)
                        weak[1] = b
                        test.set_mod_buf(b)
                    end
                    local alive_in_arg2 = false
                    local res = test.call_pos_mod_buf(function()
                        test.set_mod_buf(test.make_owned_box(999, 99))
                        gc_and_churn("mod")
                        alive_in_arg2 = (weak[1] ~= nil)
                        return 1
                    end)
                    assert(alive_in_arg2, "module-var owned borrow collected before C call")
                    assert(res == 1, "module-var owned borrow read corrupted data")
                    collectgarbage("collect")
                    collectgarbage("collect")
                    assert(weak[1] == nil, "module-var owned borrow leaked past return")
                end

                -- 7. Boxed captured local owned borrow.
                do
                    local weak = setmetatable({}, { __mode = "v" })
                    local alive_in_arg2 = false
                    local res = test.call_pos_boxed_capture(
                        function(b) weak[1] = b end,
                        function(replace_cap)
                            replace_cap()
                            gc_and_churn("cap")
                            alive_in_arg2 = (weak[1] ~= nil)
                            return 1
                        end
                    )
                    assert(alive_in_arg2, "boxed-capture owned borrow collected before C call")
                    assert(res == 1, "boxed-capture owned borrow read corrupted data")
                    collectgarbage("collect")
                    collectgarbage("collect")
                    assert(weak[1] == nil, "boxed-capture owned borrow leaked past return")
                end

                -- 8. Mutable owned int[] field indexed with a mutating index callback.
                do
                    local weak = setmetatable({}, { __mode = "v" })
                    local h = new_holder(50)
                    weak[1] = h.ints
                    local alive_in_idx = false
                    local res = test.call_owned_index_mut(h, function()
                        h.ints = test.make_owned_ints(900)
                        gc_and_churn("idx")
                        alive_in_idx = (weak[1] ~= nil)
                        return 2
                    end)
                    assert(alive_in_idx, "owned int[] collected during index evaluation")
                    assert(res == 502, "expected 502 from original owned int[], got " .. tostring(res))
                    collectgarbage("collect")
                    collectgarbage("collect")
                    assert(weak[1] == nil, "owned int[] root leaked past return")
                end
            ]])
            assert.truthy(ok, err)
        end)
    end)

    it("regenerates open -> sealed -> open idempotently with vcslow, string pool, and slot reuse", function()
        local source = [[
            local function helper(n: integer): integer
                return n + 1
            end
            function entry(f: function (integer): integer, n: integer): (integer, string)
                local a = "alpha"
                local b = "beta"
                local x = f(n) + f(n + 1) + helper(n)
                return x, a .. b
            end
        ]]
        local ok, err, ast = h.run_checker(source)
        assert.truthy(ok, err)
        local fresh_open = generate_c(source, { seal_locals = false })
        local fresh_sealed = generate_c(source, { seal_locals = true })

        local r_open1 = coder.generate("test", ast, {}, driver.TITAN_ABI_VERSION, true, { seal_locals = false })
        local r_sealed = coder.generate("test", ast, {}, driver.TITAN_ABI_VERSION, true, { seal_locals = true })
        local r_open2 = coder.generate("test", ast, {}, driver.TITAN_ABI_VERSION, true, { seal_locals = false })

        assert.equal(fresh_open, r_open1.parts[1].code)
        assert.equal(fresh_sealed, r_sealed.parts[1].code)
        assert.equal(fresh_open, r_open2.parts[1].code)
    end)
end)
