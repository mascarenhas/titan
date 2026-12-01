local h = require "spec.support.helpers"
local lfs = require "lfs"

local function clean_module(name)
    for _, suffix in ipairs({
        ".c", ".o", ".so", ".dll", ".dll.def", ".a",
        ".ffi.h", ".titan.h", "__entrypoint.c", "__entrypoint.o",
    }) do
        os.remove(name .. suffix)
    end
    if lfs.attributes(name .. ".so.dSYM", "mode") then
        os.execute("rm -rf " .. name .. ".so.dSYM")
    end
end

describe("sequential same-module const initializers (code generator)", function()
    after_each(function()
        clean_module("test")
        clean_module("const_dep")
        clean_module("const_consumer")
    end)

    it("evaluates const chains, diamond DAGs, M.name, keyword members, and GC values", function()
        h.run_coder([[
            record Box
                n: integer
                label: string
            end

            union Choice
                item(integer)
            end

            const base = 10
            local const half = base // 2
            const end = 3
            const scaled = M.base + M.half + M.end * 4
            const diamond = base + half + scaled
            const greeting = "val="
            local const joined = M.greeting .. "ok"
            const items: const {integer} = { base, half, scaled, diamond }
            const box: M.Box = M.Box(diamond, joined)
            const copied_n = box.n
            const choice = Choice.item(copied_n)
            function later(): integer
                return 8
            end
            const delayed_fn = function(): integer
                return later() + diamond
            end
            const forwarded_fn = delayed_fn

            function read_all(): (integer, integer, string, integer, integer)
                local total = items[1] + items[2] + items[3] + items[4]
                local unwrapped: integer
                case choice
                when item(v) then unwrapped = v
                end
                return diamond, total, box.label, unwrapped, forwarded_fn()
            end
        ]], [[
            local diamond, total, label, unwrapped, fn_val = test.read_all()
            assert(diamond == 42, tostring(diamond))
            assert(total == (10 + 5 + 27 + 42), tostring(total))
            assert(label == "val=ok", tostring(label))
            assert(unwrapped == 42, tostring(unwrapped))
            assert(fn_val == 50, tostring(fn_val))
            assert(test.base == 10 and test["end"] == 3 and test.diamond == 42)
            assert(not pcall(function() test.diamond = 0 end))
        ]])
    end)

    it("roots GC-bearing consts passed to imported functions during module initialization", function()
        local ok, err = h.build_so_chain({
            {
                name = "const_dep",
                src = [[
                    foreign import "titan/ffi.h"
                    function echo_with_gc(s: string, xs: const {integer}): string
                        ffi.lua_gc(L, ffi.LUA_GCCOLLECT)
                        local total = 0
                        for i = 1, #xs do total = total + xs[i] end
                        return s .. ":" .. (total == 6 and "six" or "bad")
                    end
                ]],
            },
            {
                name = "const_consumer",
                src = [[
                    local dep = import "const_dep"
                    const prefix = "head" .. "-" .. "tail"
                    const nums: const {integer} = { 1, 2, 3 }
                    const combined = dep.echo_with_gc(prefix, nums)
                    function read(): string
                        return combined
                    end
                ]],
            },
        })
        assert.truthy(ok, err)
        local ok_run, out = h.call("string", [[
            local c = require "const_consumer"
            assert(c.read() == "head-tail:six", tostring(c.read()))
        ]])
        assert.truthy(ok_run, out)
    end)

    it("preserves type M = Record constructor calls in module initializers", function()
        h.run_coder([[
            record Box
                n: integer
            end
            type M = Box
            const a = M.new(11)
            const b = M(31)
            function total(): integer
                return a.n + b.n
            end
        ]], [[
            assert(test.total() == 42)
        ]])
    end)
end)
