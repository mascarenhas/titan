local h = require "spec.support.helpers"
local temporary = require "spec.support.temporary"
local toolchain = require "spec.support.browser_toolchain"
local support = require "spec.fixtures.browser_runtime.support"

-- Values delivered by the value-checked conversion of C integer constants.

local HEADER = [[
    #include <stdbool.h>
    #include <stdint.h>
    #define FD_SMALL 7
    #define FD_BIG 3553
    #define FD_NEG (-1)
    #define FD_HIGH 0x80000000
    #define FD_ONE 1
    #define FD_U64MAX UINT64_MAX
    #define FD_FLAG_A 1
    #define FD_FLAG_B 4u
    #if defined(__wasm__)
    #define FD_TARGET 1
    #else
    #define FD_TARGET 300
    #endif
    typedef unsigned int fd_u32;
    typedef enum fd_color { FD_RED, FD_GREEN, FD_BLUE } fd_color;
    typedef enum fd_other { FD_X = 1, FD_Y = 200 } fd_other;
    typedef struct fd_bits { unsigned u3 : 3; int i3 : 3; bool b : 1; } fd_bits;
    static inline int fd_short_value(short s) { return s; }
    static inline unsigned long long fd_u64_value(uint64_t v) { return v == UINT64_MAX ? 1 : 0; }
    static inline int fd_color_value(fd_color c) { return (int)c; }
    static inline int fd_bits_value(fd_bits b) { return (int)b.u3 * 100 + b.i3 * 10 + b.b; }
]]

local header

local function source(body)
    return 'foreign import "' .. header .. '"\n' .. body
end

describe("C integer constant conversion code generation", function()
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
        for _, suffix in ipairs({ ".c", ".o", ".so", ".a", ".titan.h", ".ffi.h" }) do
            os.remove("test" .. suffix)
        end
    end)

    it("delivers the exact constant value to each sink", function()
        h.run_coder(source([[
            function values(): integer
                local s: foreign short = ffi.FD_BIG
                local c: foreign signed char = ffi.FD_NEG
                local u: foreign fd_u32 = ffi.FD_HIGH
                local w: foreign uint64_t = ffi.FD_U64MAX
                local f: foreign unsigned short = ffi.FD_FLAG_A | ffi.FD_FLAG_B
                return ffi.fd_short_value(s) as integer * 1000
                    + c as integer * 100
                    + (u as integer == 2147483648 and 10 or 0)
                    + ffi.fd_u64_value(w) as integer
                    + f as integer * 100000000
            end

            function argument(): integer
                return ffi.fd_short_value(ffi.FD_SMALL) as integer
                    + ffi.fd_color_value(ffi.FD_X) as integer * 10
            end

            function returned(): foreign short
                return ffi.FD_BIG
            end

            function bits(): integer
                local b = foreign fd_bits { u3 = ffi.FD_SMALL, b = ffi.FD_ONE }
                b.i3 = ffi.FD_ONE
                return ffi.fd_bits_value(b) as integer
            end
        ]]), [[
            assert(test.values() == 5 * 100000000 + 3553000 - 100 + 10 + 1, test.values())
            assert(test.argument() == 17)
            assert(test.returned() == 3553)
            assert(test.bits() == 711)
        ]])
    end)

    it("decides per target: a value that fits wasm32 but not the native target", function()
        local ok, err = h.run_checker(source([[
            function f(): foreign uint8_t
                return ffi.FD_TARGET
            end
        ]]))
        assert.falsy(ok)
        assert.truthy(err:find("C constant 'FD_TARGET' (= 300) does not fit 'foreign uint8_t'",
            1, true), err)

        local info, why = toolchain.require({ node = true, sdk = true })
        if not info then pending(why) return end
        local workspace = support.workspace()
        local called, log = pcall(function()
            support.files.write(workspace .. "/src/fd_header.h", HEADER)
            support.files.write(workspace .. "/src/fd_browser_test.titan", [==[
                local test = import "test"
                foreign import "]==] .. workspace .. [==[/src/fd_header.h"

                function test_target_constant(_: test.Context)
                    local t: foreign uint8_t = ffi.FD_TARGET
                    local s: foreign short = ffi.FD_BIG
                    test.assert(t == 1 and ffi.fd_short_value(s) == 3553, "browser constants")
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
                "--exe", workspace .. "/out/fd.mjs", "fd_browser_test" })
            assert.is_true(built, output)
            local ran, run_log = support.image(info, workspace .. "/out", "node", "fd")
            assert.is_true(ran, run_log)
            support.count(run_log, 1)
        end)
        support.files.remove(workspace)
        if not called then error(log, 0) end
    end)
end)
