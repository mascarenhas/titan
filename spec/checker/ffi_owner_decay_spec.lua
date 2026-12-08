local h = require "spec.support.helpers"
local temporary = require "spec.support.temporary"

-- A temporary owned C value (an allocation or a call returning `owned`)
-- decays to a borrowed pointer only at a sink that does not outlive the
-- expression: a call argument or an equality operand. Anywhere else nothing
-- would keep the owner alive while the pointer is used (Decision 26).

local HEADER = [[
    #include <stdbool.h>
    extern void dc_take(bool *flags);
    extern void dc_take_int(int *value);
    extern int dc_count(const char *text);
    typedef struct dc_point { int x; } dc_point;
    typedef struct dc_box { int *value; } dc_box;
]]

local header

local function check(body)
    return h.run_checker('foreign import "' .. header .. '"\n' .. body)
end

local function accepts(body)
    local ok, err = check(body)
    assert.truthy(ok, err)
end

local function rejects(body)
    local ok, err = check(body)
    assert.falsy(ok, "expected the temporary-owner diagnostic")
    assert.truthy(err:find("cannot implicitly decay to borrowed pointer", 1, true)
        and err:find("because no variable or owner retains it", 1, true), err)
end

local RECORDS = [[
    record Fused
        local const cell: foreign bool[]
    end

    record Mutable
        cell: foreign bool[]
    end

    record Holder
        ptr: foreign *int
        local const buf: owned char[]
    end

    local function make_owned(): owned int[]
        return foreign int.new_array(1)
    end
]]

describe("temporary owned C values", function()
    setup(function()
        header = temporary.name(".h")
        local file = assert(io.open(header, "w"))
        assert(file:write(HEADER))
        assert(file:close())
    end)

    teardown(function()
        os.remove(header)
    end)

    it("keeps the decays whose owner is retained or outlives the use", function()
        accepts(RECORDS .. [[
            function f(holder: Holder, existing: owned int[]): boolean
                local p: foreign *dc_point = foreign dc_point.new()
                local q: foreign *bool = foreign bool.new_array(4)
                local r: foreign *bool = foreign bool.new_array(4)
                local fused = Fused(foreign bool.new_array(1))
                local named = Fused { cell = foreign bool.new_array(1) }
                ffi.dc_take(foreign bool.new_array(1))
                ffi.dc_take_int(make_owned())
                local text: foreign *char = holder.buf
                local count = ffi.dc_count(holder.buf)
                local held: foreign *int = existing
                local cast = foreign int.new() as foreign *int
                return q == r and p ~= nil
            end
        ]])
    end)

    it("rejects a temporary owner stored where nothing retains it", function()
        rejects(RECORDS .. [[
            function f(): Fused
                return { cell = foreign bool.new_array(1) }
            end
        ]])
        rejects(RECORDS .. [[
            function f(): Mutable
                return Mutable(foreign bool.new_array(1))
            end
        ]])
        rejects(RECORDS .. [[
            function f(holder: Holder)
                holder.ptr = foreign int.new()
            end
        ]])
        rejects(RECORDS .. [[
            function f(items: {foreign *int})
                items[1] = foreign int.new_array(1)
            end
        ]])
        rejects(RECORDS .. [[
            function f(): {foreign *int}
                return { foreign int.new_array(1) }
            end
        ]])
        rejects(RECORDS .. [[
            function f()
                local p: foreign *void = foreign int.new()
            end
        ]])
        -- A scalar allocation has no borrowed automatic form.
        rejects(RECORDS .. [[
            function f()
                local p: foreign *int = foreign int.new()
            end
        ]])
        rejects(RECORDS .. [[
            function f()
                local p: foreign *int = make_owned()
            end
        ]])
        rejects(RECORDS .. [[
            function f(): foreign *int
                return foreign int.new_array(1)
            end
        ]])
        rejects(RECORDS .. [[
            function f(): foreign *int
                return make_owned()
            end
        ]])
        rejects(RECORDS .. [[
            function f()
                ffi.dc_take_int(foreign dc_box { value = foreign int.new_array(1) }.value)
            end
        ]])
        rejects(RECORDS .. [[
            function f(existing: (owned int[])?)
                local p: foreign *int = existing or foreign int.new_array(1)
            end
        ]])
        -- Non-first fixed results (`Ast.ExpExtra`), open results, and
        -- projections out of temporary containers have no retained owner.
        rejects(RECORDS .. [[
            local function make_pair(): (integer, owned int[])
                return 1, foreign int.new_array(1)
            end
            function f(): (integer, foreign *int)
                return make_pair()
            end
        ]])
        rejects(RECORDS .. [[
            local function make_pair(): (integer, owned int[])
                return 1, foreign int.new_array(1)
            end
            function f()
                local a: integer, p: foreign *int = make_pair()
            end
        ]])
        rejects(RECORDS .. [[
            local function make_holder(): Holder
                return Holder { ptr = nil, buf = foreign char.new_array(4) }
            end
            function f()
                local text: foreign *char = make_holder().buf
            end
        ]])
        rejects(RECORDS .. [[
            local function make_array(): {owned int[]}
                return { foreign int.new_array(1) }
            end
            function f(fallback: owned int[])
                local p: foreign *int = make_array()[1] or fallback
            end
        ]])
        rejects(RECORDS .. [[
            local function make_flex(): (...: owned int[])
                return foreign int.new_array(1)
            end
            function f(): {foreign *int}
                return { make_flex() }
            end
        ]])
        rejects(RECORDS .. [[
            local function make_flex(): (...: owned int[])
                return foreign int.new_array(1)
            end
            function f(): {integer: foreign *int}
                return { make_flex() }
            end
        ]])
        rejects(RECORDS .. [[
            local function make_array(): {owned int[]}
                return { foreign int.new_array(1) }
            end
            function f(): {foreign *int}
                return { ...make_array()[1, 1] }
            end
        ]])
        -- Projections through rooted containers and call-scoped borrows stay legal.
        accepts(RECORDS .. [[
            local function make_flag(): boolean return true end
            local function make_holder(): Holder
                return Holder { ptr = nil, buf = foreign char.new_array(4) }
            end
            local function make_pair(): (integer, owned int[])
                return 1, foreign int.new_array(1)
            end
            local function take_two(n: integer, p: foreign *int): integer
                return n
            end
            function f(holders: {Holder}, maybe_existing: (owned int[])?, existing: owned int[]): integer
                local from_rooted: foreign *char = holders[1].buf
                local guarded: foreign *int = maybe_existing or existing
                local count = ffi.dc_count(make_holder().buf)
                return take_two(make_pair()) + count
            end
        ]])
    end)

    it("reports ordinary diagnostics on incompatible open elements in generic positional constructors", function()
        local ok, err = h.run_checker([[
            local function make_ints(): (...: integer)
                return 1, 2
            end
            local function wrap<|T|>(x: T): {T}
                return { x, make_ints() }
            end
            function f(): {string}
                return wrap("hi")
            end
        ]])
        assert.is_false(ok)
        assert.truthy(err:find("open result element type integer is not coerceable to array element type T", 1, true), err)
    end)
end)
