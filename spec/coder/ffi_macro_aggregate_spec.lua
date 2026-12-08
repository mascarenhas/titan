local h = require "spec.support.helpers"
local lfs = require "lfs"
local temporary = require "spec.support.temporary"
local toolchain = require "spec.support.browser_toolchain"
local support = require "spec.fixtures.browser_runtime.support"

-- Compound-literal macro values lowered as their parenthesized public
-- spelling. Values are compared member by member with the same macro
-- evaluated by C.

local FIXTURE = lfs.currentdir():gsub("\\", "/") .. "/spec/fixtures/ffi_065/macro_aggregates.h"
local REFERENCE = [[
    #include "]] .. FIXTURE .. [["
    static inline agg_size agg_ref_plain(void) { return AGG_PLAIN; }
    static inline agg_size agg_ref_designated(void) { return AGG_DESIGNATED; }
    static inline agg_color agg_ref_red(void) { return AGG_RED; }
    static inline agg_color agg_ref_cast(void) { return AGG_CAST; }
    static inline agg_holder agg_ref_holder(void) { return AGG_HOLDER; }
    static inline agg_number agg_ref_union(void) { return AGG_UNION; }
    static inline agg_size agg_ref_operators(void) { return AGG_OPERATORS; }
    static inline int agg_kind_of(const agg_size *s) { return s->kind; }
    static inline int agg_sum(agg_color c) { return c.r + c.g + c.b + c.a; }
]]

local header

local function source(body)
    return 'foreign import "' .. header:gsub("\\", "/") .. '"\n' .. body
end

describe("compound-literal macro value code generation", function()
    setup(function()
        header = temporary.name(".h")
        local file = assert(io.open(header, "w"))
        assert(file:write(REFERENCE))
        assert(file:close())
    end)

    teardown(function()
        os.remove(header)
    end)

    after_each(function()
        for _, suffix in ipairs({ ".c", ".o", ".so", ".a", ".titan.h", ".ffi.h" }) do
            os.remove("test" .. suffix)
        end
    end)

    it("evaluates each macro value as C does", function()
        h.run_coder(source([[
            local function same_size(a: foreign agg_size, b: foreign agg_size): boolean
                return a.kind == b.kind and a.value == b.value
            end

            local function same_color(a: foreign agg_color, b: foreign agg_color): boolean
                return a.r == b.r and a.g == b.g and a.b == b.b and a.a == b.a
            end

            function values(): integer
                local n = 0
                if same_size(ffi.AGG_PLAIN, ffi.agg_ref_plain()) then n = n + 1 end
                if same_size(ffi.AGG_DESIGNATED, ffi.agg_ref_designated()) then n = n + 1 end
                if same_size(ffi.AGG_OPERATORS, ffi.agg_ref_operators()) then n = n + 1 end
                if same_color(ffi.AGG_RED, ffi.agg_ref_red()) then n = n + 1 end
                if same_color(ffi.AGG_CAST, ffi.agg_ref_cast()) then n = n + 1 end
                local held = ffi.agg_ref_holder()
                if ffi.AGG_HOLDER.values[2] == held.values[2]
                   and same_size(ffi.AGG_HOLDER.inner, held.inner) then n = n + 1 end
                if ffi.AGG_UNION.fraction == ffi.agg_ref_union().fraction then n = n + 1 end
                return n
            end

            function copy(): integer
                local w = ffi.AGG_PLAIN
                w.kind = 9
                return w.kind as integer * 100 + ffi.AGG_PLAIN.kind as integer
            end

            function borrowed(): integer
                return ffi.agg_kind_of(ffi.AGG_DESIGNATED) as integer
            end

            function by_value(): integer
                return ffi.agg_sum(ffi.AGG_RED) as integer
            end
        ]]), [[
            assert(test.values() == 7, test.values())
            assert(test.copy() == 904)
            assert(test.borrowed() == 4)
            assert(test.by_value() == 230 + 41 + 55 + 255)
        ]])
    end)

    it("lowers macro values in foreign function bodies and under --target browser", function()
        h.run_coder(source([[
            foreign function raw(): int
                local w = ffi.AGG_PLAIN
                return w.kind + ffi.AGG_RED.g + ffi.agg_kind_of(ffi.AGG_DESIGNATED)
            end

            function call(): integer
                return raw() as integer
            end
        ]]), [[
            assert(test.call() == 4 + 41 + 4)
        ]])

        local info, why = toolchain.require({ node = true, sdk = true })
        if not info then pending(why) return end
        local workspace = support.workspace()
        local ok, log = pcall(function()
            support.files.write(workspace .. "/src/agg_browser_test.titan", [==[
                local test = import "test"
                foreign import "]==] .. header .. [==["

                function test_macro_values(_: test.Context)
                    local w = ffi.AGG_PLAIN
                    w.kind = 2
                    local red = ffi.agg_ref_red()
                    test.assert(w.kind == 2 and ffi.AGG_PLAIN.kind == 4, "copy")
                    test.assert(ffi.AGG_RED.b == red.b, "member value")
                    test.assert(ffi.agg_kind_of(ffi.AGG_DESIGNATED) == 4, "const pointer")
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
                "--exe", workspace .. "/out/agg.mjs", "agg_browser_test" })
            assert.is_true(built, output)
            local ran, run_log = support.image(info, workspace .. "/out", "node", "agg")
            assert.is_true(ran, run_log)
            support.count(run_log, 1)
        end)
        support.files.remove(workspace)
        if not ok then error(log, 0) end
    end)
end)
