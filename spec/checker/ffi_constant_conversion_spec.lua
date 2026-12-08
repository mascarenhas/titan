local h = require "spec.support.helpers"
local temporary = require "spec.support.temporary"

-- F-D: a proven C integer constant converts implicitly to a C integer sink
-- when its exact target value fits the sink's actual range; a misfit is an
-- error and anything else keeps the ordinary rules.

local HEADER = [[
    #include <stdbool.h>
    #include <stddef.h>
    #include <stdint.h>
    #define FD_SMALL 7
    #define FD_EIGHT 8
    #define FD_FOUR 4
    #define FD_THREE 3
    #define FD_BIG 3553
    #define FD_NEG (-1)
    #define FD_NEG4 (-4)
    #define FD_NEG5 (-5)
    #define FD_HIGH 0x80000000
    #define FD_TWO_U 2u
    #define FD_ZERO 0
    #define FD_ONE 1
    #define FD_TWO 2
    #define FD_256 256
    #define FD_U64MAX UINT64_MAX
    #define FD_SIZE sizeof(int)
    #define FD_FLAG_A 1
    #define FD_FLAG_B 4u
    typedef unsigned int fd_u32;
    typedef int fd_int;
    typedef unsigned short fd_u16;
    typedef enum fd_color { FD_RED, FD_GREEN, FD_BLUE } fd_color;
    typedef enum fd_other { FD_X = 1, FD_Y = 200 } fd_other;
    typedef enum __attribute__((packed)) fd_small { FD_S0, FD_S1 } fd_small;
    typedef struct fd_bits {
        unsigned u3 : 3;
        int i3 : 3;
        signed int s3 : 3;
        bool b : 1;
        unsigned u_div3 : 6 / 2;
        unsigned u_div2 : 5 / 2;
        unsigned u_sym : sizeof(char);
        unsigned u_enum : FD_BLUE;
        int i_sym : sizeof(char);
        int whole;
    } fd_bits;
    extern void fd_take_short(short s);
    extern void fd_take_u32(fd_u32 value);
    extern void fd_take_color(fd_color c);
    extern void fd_take_small(fd_small c);
    extern short fd_make_short(int n);
]]

local header

local function check(body)
    return h.run_checker('foreign import "' .. header .. '"\n' .. body)
end

local function accepts(body)
    local ok, err = check(body)
    assert.truthy(ok, err)
end

local function rejects(body, message)
    local ok, err = check(body)
    assert.falsy(ok, "expected a diagnostic: " .. message)
    assert.truthy(err:find(message, 1, true), err)
end

describe("C integer constant conversion", function()
    setup(function()
        header = temporary.name(".h")
        local file = assert(io.open(header, "w"))
        assert(file:write(HEADER))
        assert(file:close())
    end)

    teardown(function()
        os.remove(header)
    end)

    it("converts a constant that fits the sink's target range", function()
        accepts([[
            function sinks(): foreign short
                local s: foreign short = ffi.FD_SMALL
                local b: foreign signed char = ffi.FD_NEG
                local u: foreign fd_u32 = ffi.FD_SMALL
                local w: foreign uint64_t = ffi.FD_U64MAX
                local h: foreign unsigned int = ffi.FD_HIGH
                local p: foreign fd_u16 = (ffi.FD_SMALL)
                local flag: foreign bool = ffi.FD_ONE
                local off: foreign bool = ffi.FD_ZERO
                s = ffi.FD_BIG
                ffi.fd_take_short(ffi.FD_BIG)
                ffi.fd_take_u32(ffi.FD_ONE)
                return ffi.FD_SMALL
            end
        ]])
    end)

    it("rejects a constant outside the sink's range", function()
        rejects("function f() local b: foreign signed char = ffi.FD_BIG end",
            "C constant 'FD_BIG' (= 3553) does not fit 'foreign signed char' (-128..127)")
        rejects("function f() local u: foreign unsigned char = ffi.FD_NEG end",
            "C constant 'FD_NEG' (= -1) does not fit 'foreign unsigned char' (0..255)")
        rejects("function f() local i: foreign int = ffi.FD_HIGH end",
            "C constant 'FD_HIGH' (= 2147483648) does not fit 'foreign int'")
        rejects("function f() local b: foreign bool = ffi.FD_TWO end",
            "C constant 'FD_TWO' (= 2) does not fit 'foreign bool' (0..1)")
        rejects("function f() ffi.fd_take_short(ffi.FD_U64MAX) end",
            "C constant 'FD_U64MAX' (= 18446744073709551615) does not fit 'foreign short'")
        rejects("function f(): foreign unsigned char return ffi.FD_256 end",
            "C constant 'FD_256' (= 256) does not fit 'foreign unsigned char' (0..255)")
    end)

    it("folds |, & and ~ of non-negative constants after the usual conversions", function()
        accepts([[
            function f(): foreign fd_u16
                local both: foreign unsigned short = ffi.FD_FLAG_A | ffi.FD_FLAG_B
                local none: foreign unsigned char = ffi.FD_FLAG_A & ffi.FD_FLAG_B
                local xor: foreign signed char = ffi.FD_SMALL ~ ffi.FD_FLAG_A
                return both
            end
        ]])
        rejects("function f() local b: foreign signed char = ffi.FD_BIG | ffi.FD_ONE end",
            "C constant 'FD_BIG | FD_ONE' (= 3553) does not fit 'foreign signed char'")
    end)

    it("keeps the ordinary rules for anything that is not a proof", function()
        local hint = "(only compile-time C constants convert implicitly; write 'as foreign short')"
        rejects([[
            function f(n: foreign int)
                local s: foreign short = ffi.FD_FLAG_A | n
            end
        ]], hint)
        rejects([[
            function f()
                local s: foreign short = ffi.FD_SMALL as foreign int
            end
        ]], hint)
        rejects([[
            function f(n: foreign int)
                local s: foreign short = n
            end
        ]], hint)
        -- A sizeof macro has no evaluated value, and a negative operand
        -- does not fold.
        rejects("function f() local s: foreign short = ffi.FD_SIZE end", "foreign short")
        rejects("function f() local s: foreign short = ffi.FD_NEG | ffi.FD_ONE end", hint)
    end)

    it("checks a bit-field's width even for its own base type", function()
        accepts([[
            function f(bits: foreign *fd_bits)
                bits.u3 = ffi.FD_SMALL
                bits.i3 = ffi.FD_THREE
                bits.s3 = ffi.FD_THREE
                bits.b = ffi.FD_ONE
                bits.whole = ffi.FD_BIG
                local literal = foreign fd_bits { u3 = ffi.FD_SMALL, s3 = ffi.FD_ZERO, b = true }
            end
        ]])
        rejects("function f(bits: foreign *fd_bits) bits.u3 = ffi.FD_EIGHT end",
            "C constant 'FD_EIGHT' (= 8) does not fit 'foreign unsigned int' bit-field 'u3' of width 3 (0..7)")
        rejects("function f(bits: foreign *fd_bits) bits.i3 = ffi.FD_FOUR end",
            "C constant 'FD_FOUR' (= 4) does not fit 'foreign int' bit-field 'i3' of width 3 (0..3)")
        rejects("function f(bits: foreign *fd_bits) bits.i3 = ffi.FD_NEG end",
            "bit-field 'i3' of width 3 (0..3)")
        rejects("function f(bits: foreign *fd_bits) bits.u3 = ffi.FD_NEG end",
            "bit-field 'u3' of width 3 (0..7)")
        rejects("function f() local b = foreign fd_bits { u3 = ffi.FD_EIGHT } end",
            "bit-field 'u3' of width 3 (0..7)")
        -- Explicitly `signed int` bit-fields keep their full signed range
        -- (-4..3), while plain `int` bit-fields keep the conservative (0..3).
        accepts("function f(bits: foreign *fd_bits) bits.s3 = ffi.FD_NEG4 end")
        rejects("function f(bits: foreign *fd_bits) bits.s3 = ffi.FD_NEG5 end",
            "C constant 'FD_NEG5' (= -5) does not fit 'foreign int' bit-field 's3' of width 3 (-4..3)")
        rejects("function f(bits: foreign *fd_bits) bits.s3 = ffi.FD_FOUR end",
            "bit-field 's3' of width 3 (-4..3)")
        -- Division bit-field widths evaluate by C truncating integer division.
        accepts([[
            function f(bits: foreign *fd_bits)
                bits.u_div3 = ffi.FD_SMALL
                bits.u_div2 = ffi.FD_THREE
            end
        ]])
        rejects("function f(bits: foreign *fd_bits) bits.u_div3 = ffi.FD_EIGHT end",
            "bit-field 'u_div3' of width 3 (0..7)")
        rejects("function f(bits: foreign *fd_bits) bits.u_div2 = ffi.FD_FOUR end",
            "bit-field 'u_div2' of width 2 (0..3)")
        -- Symbolic bit-field widths reject both cross-type and same-base-type
        -- proven constants, while explicit casts and runtime values stay legal.
        rejects("function f(bits: foreign *fd_bits) bits.u_sym = ffi.FD_ONE end",
            "of unproved width")
        rejects("function f(bits: foreign *fd_bits) bits.u_sym = ffi.FD_TWO_U end",
            "of unproved width")
        rejects("function f(bits: foreign *fd_bits) bits.u_enum = ffi.FD_ONE end",
            "of unproved width")
        accepts("function f(bits: foreign *fd_bits) bits.u_sym = ffi.FD_TWO_U as foreign unsigned int end")
        accepts("function f(bits: foreign *fd_bits, n: foreign unsigned int) bits.u_sym = n end")
        -- A runtime value keeps the ordinary same-type bit-field store.
        accepts("function f(bits: foreign *fd_bits, n: foreign unsigned int) bits.u3 = n end")
    end)

    it("uses the probed carrier of an enum sink", function()
        accepts([[
            local function f(): foreign fd_color
                local c: foreign fd_color = ffi.FD_BLUE
                local from_other: foreign fd_color = ffi.FD_Y
                local small: foreign fd_small = ffi.FD_Y
                ffi.fd_take_color(ffi.FD_X)
                ffi.fd_take_small(ffi.FD_S1)
                return ffi.FD_SMALL
            end
        ]])
        rejects("function f() local small: foreign fd_small = ffi.FD_256 end",
            "C constant 'FD_256' (= 256) does not fit 'foreign fd_small' (0..255)")
        rejects("function f() ffi.fd_take_small(ffi.FD_NEG) end",
            "C constant 'FD_NEG' (= -1) does not fit 'foreign fd_small' (0..255)")
    end)

    it("applies in a foreign function body only where raw C rejects the pair", function()
        -- Raw C stores that compiled before keep their meaning: no width
        -- check for a bit-field of a raw body.
        accepts([[
            foreign function raw(bits: *fd_bits): short
                bits.u3 = ffi.FD_EIGHT
                local c: signed char = ffi.FD_SMALL
                return ffi.FD_BIG
            end
        ]])
        rejects([[
            foreign function raw(): int
                local c: signed char = ffi.FD_BIG
                return c
            end
        ]], "C constant 'FD_BIG' (= 3553) does not fit 'foreign signed char'")
    end)
end)
