local h = require "spec.support.helpers"
local temporary = require "spec.support.temporary"

-- A Titan string is immutable and may be interned and shared. It converts
-- implicitly only to a pointer whose pointee is `const`; a written cast is
-- the programmer's assertion that a mutable-pointer callee does not write.

local HEADER = [[
    #include <stddef.h>
    #include <stdio.h>

    typedef const char *sp_cstr;
    typedef char *sp_mstr;
    typedef const unsigned char sp_cbyte;

    struct sp_holder {
        const char *name;
        char *buffer;
        const void *view;
        void *data;
    };

    extern size_t sp_const_char(const char *s);
    extern size_t sp_const_void(const void *s);
    extern size_t sp_const_uchar(const unsigned char *s);
    extern size_t sp_const_schar(const signed char *s);
    extern size_t sp_typedef_const(sp_cstr s);
    extern size_t sp_typedef_pointee(const sp_cbyte *s);
    extern size_t sp_char_const(char const *s);
    extern size_t sp_mutable_char(char *s);
    extern size_t sp_mutable_void(void *s);
    extern size_t sp_mutable_uchar(unsigned char *s);
    extern size_t sp_typedef_mutable(sp_mstr s);
    extern void sp_fill(char *buffer, size_t size);
    extern int sp_vprint(const char *format, ...);
]]

local header

local function check(body)
    return h.run_checker('foreign import "' .. header .. '"\n' .. body)
end

local function accepts(body)
    local ok, err = check(body)
    assert.truthy(ok, err)
end

local function rejects(body, target)
    local ok, err = check(body)
    assert.falsy(ok, "expected a rejected string-to-pointer conversion")
    local expected = "expected " .. target .. " but found string: a Titan "
        .. "string is immutable and converts only to a const pointer "
        .. "('const *char', 'const *void'); copy it into an 'owned char[]' "
        .. "for a writable buffer, or write 'as " .. target
        .. "' if the callee does not write"
    assert.truthy(err:find(expected, 1, true), err)
end

describe("string to C pointer conversion", function()
    setup(function()
        header = temporary.name(".h")
        local file = assert(io.open(header, "w"))
        assert(file:write(HEADER))
        assert(file:close())
    end)

    teardown(function()
        os.remove(header)
    end)

    it("converts implicitly to a const pointee", function()
        accepts([[
            function lengths(s: string): integer
                return ffi.sp_const_char(s) as integer
                    + ffi.sp_const_void(s) as integer
                    + ffi.sp_const_uchar(s) as integer
                    + ffi.sp_const_schar(s) as integer
                    + ffi.sp_typedef_const(s) as integer
                    + ffi.sp_typedef_pointee(s) as integer
                    + ffi.sp_char_const(s) as integer
            end

            function locals(s: string): integer
                local p: foreign const *char = s
                local q: foreign const *void = s
                local r: foreign sp_cstr = s
                return ffi.sp_const_char(p) as integer
                    + ffi.sp_const_void(q) as integer
                    + ffi.sp_typedef_const(r) as integer
            end

            function fields(s: string): integer
                local holder = foreign sp_holder.new()
                holder.name = s
                holder.view = s
                return ffi.sp_const_char(holder.name) as integer
            end

            function variadic(s: string): integer
                return ffi.sp_vprint("%s", s) as integer
            end

            function literal(): integer
                return ffi.sp_const_char("abc") as integer
            end
        ]])
    end)

    it("rejects an implicit conversion to a mutable pointee", function()
        rejects([[
            function f(s: string): integer
                return ffi.sp_mutable_char(s) as integer
            end
        ]], "foreign *char")
        rejects([[
            function f(s: string): integer
                return ffi.sp_mutable_void(s) as integer
            end
        ]], "foreign *void")
        rejects([[
            function f(s: string): integer
                return ffi.sp_mutable_uchar(s) as integer
            end
        ]], "foreign *unsigned char")
        rejects([[
            function f(s: string): integer
                return ffi.sp_typedef_mutable(s) as integer
            end
        ]], "foreign sp_mstr")
        rejects([[
            function f(s: string): integer
                local p: foreign *char = s
                return ffi.sp_mutable_char(p) as integer
            end
        ]], "foreign *char")
        rejects([[
            function f(s: string)
                local holder = foreign sp_holder.new()
                holder.buffer = s
            end
        ]], "foreign *char")
        rejects([[
            function f(s: string)
                local holder = foreign sp_holder.new()
                holder.data = s
            end
        ]], "foreign *void")
        rejects([[
            function f(): integer
                return ffi.sp_mutable_char("literal") as integer
            end
        ]], "foreign *char")
        rejects([[
            function f(s: string): foreign *char
                return s
            end
        ]], "foreign *char")
    end)

    it("rejects a C callee that fills a string as its buffer", function()
        -- The defect this rule closes: the callee would overwrite the shared,
        -- interned bytes of every equal string in the process.
        rejects([[
            function fill(): string
                local buffer = "................"
                ffi.sp_fill(buffer, 16)
                return buffer
            end
        ]], "foreign *char")
        accepts([[
            function fill(): string
                local buffer: owned char[] = foreign char.new_array(16)
                ffi.sp_fill(buffer, 16)
                return buffer as string
            end
        ]])
    end)

    it("keeps the written cast as an explicit assertion", function()
        accepts([[
            function casts(s: string, o: string?): integer
                local total = ffi.sp_mutable_char(s as foreign *char) as integer
                    + ffi.sp_mutable_void(s as foreign *void) as integer
                    + ffi.sp_mutable_uchar(s as foreign *unsigned char) as integer
                    + ffi.sp_typedef_mutable(s as foreign sp_mstr) as integer
                local holder = foreign sp_holder.new()
                holder.buffer = s as foreign *char
                holder.data = s as foreign *void
                if o ~= nil then
                    total = total + ffi.sp_mutable_char(o as foreign *char) as integer
                end
                return total
            end

            function optional_cast(o: string?): foreign *char
                return o as foreign *char
            end

            function tested(s: string): boolean
                return s is foreign *char
            end
        ]])
    end)

    it("never makes a string a pointer to a non-character object", function()
        local ok, err = check([[
            function f(s: string): foreign const *int
                return s
            end
        ]])
        assert.falsy(ok)
        assert.match("expected foreign const %*int but found string$", err)
    end)
end)
