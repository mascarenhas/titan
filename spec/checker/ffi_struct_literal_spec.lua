local h = require "spec.support.helpers"
local temporary = require "spec.support.temporary"

-- Static rules of C struct literals `foreign T { f = e, ... }` and of the C
-- rvalue category they belong to.

local HEADER = [[
    #include <stdbool.h>
    typedef struct sl_point { int x; int y; } sl_point;
    typedef struct sl_rect { sl_point min; sl_point max; } sl_rect;
    typedef union sl_number { int i; double d; } sl_number;
    typedef struct sl_tagged {
        int kind;
        union { int i; double d; } as;
        sl_number number;
    } sl_tagged;
    typedef struct sl_named {
        const char *name;
        const int id;
        bool on;
        unsigned mode : 3;
        int *link;
        int arr[4];
    } sl_named;
    typedef struct sl_flex { int n; int items[]; } sl_flex;
    struct sl_opaque;
    typedef struct sl_opaque sl_opaque;
    typedef struct sl_wrap { struct { int inner; } nested; int other; } sl_wrap;
    typedef struct sl_holder { sl_point p; int z; } sl_holder;
    #define px p.x
    #define px_again p.x
    #define deep min.x
    typedef struct sl_anon_outer {
        int tag;
        union {
            int first;
            int second;
            struct { int a; int b; };
        };
        union {
            int u2_x;
            int u2_y;
        };
    } sl_anon_outer;
    typedef union sl_union_anon_struct {
        struct { int sa; int sb; };
        double d;
    } sl_union_anon_struct;

    extern int sl_by_value(sl_point p);
    extern int sl_by_const(const sl_point *p);
    extern int sl_by_mutable(sl_point *p);
    extern int sl_mutable_ints(int *p);
    extern int sl_const_ints(const int *p);
    extern sl_named sl_make_named(void);
    extern sl_point sl_make_point(void);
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

describe("C struct literal checking", function()
    setup(function()
        header = temporary.name(".h")
        local file = assert(io.open(header, "w"))
        assert(file:write(HEADER))
        assert(file:close())
    end)

    teardown(function()
        os.remove(header)
    end)

    it("types a literal as an rvalue of its C type", function()
        accepts([[
            function f(...: integer): integer
                local p = foreign sl_point { x = 1, y = ...[1] }
                local empty = foreign sl_point {}
                local r = foreign sl_rect { min = p, max = foreign sl_point { y = 2 } }
                local n = foreign sl_number { d = 2.5 }
                local alias_set = foreign sl_holder { px = 3, z = 1 }
                local deep_set = foreign sl_rect { deep = 4, max = p }
                local named = foreign sl_named { name = "x", id = 7, on = true, mode = 5 }
                p.x = 5
                return p.x as integer + r.min.y as integer + empty.y as integer
                    + alias_set.p.x as integer + deep_set.min.x as integer
                    + foreign sl_point { x = 9 }.x as integer
                    + sl_size(named) + (n.d as float) as integer
            end

            local function sl_size(n: foreign sl_named): integer
                if n.on then return 1 end
                return 0
            end
        ]])
    end)

    it("annotates each field with its C member for hover", function()
        local ok, err, ast = check([[
            function f(): integer
                return foreign sl_holder { px = 1, z = 2 }.z as integer
            end
        ]])
        assert.truthy(ok, err)
        local literal = ast[2].block.stats[1].exps[1]
        while literal._tag ~= "Ast.ExpForeignLiteral" do
            literal = literal.exp or literal.var
        end
        local px, z = literal.fields[1], literal.fields[2]
        assert.equal("Type.CField", px._decl._tag)
        assert.equal("px", px._decl.name)
        assert.same({ "p", "x" }, px._c_path)
        assert.equal("z", z._decl.name)
        assert.same({ "z" }, z._c_path)
    end)

    it("sees locals and varargs of the enclosing scope", function()
        accepts([[
            function f(x: integer, ...: integer): integer
                local y = 2
                local p = foreign sl_point { x = x, y = y + ...[1] }
                local q = foreign sl_point { x = p.y, y = #... }
                return q.x as integer
            end
        ]])
    end)

    it("requires a complete struct or union without a flexible array member", function()
        local message = "a C struct literal needs a complete struct or union type"
        rejects("function f() local _ = foreign sl_flex { n = 1 } end", message)
        rejects("function f() local _ = foreign sl_opaque {} end", message)
        rejects("function f() local _ = foreign int { x = 1 } end", message)
        rejects("function f() local _ = foreign *sl_point {} end", message)
    end)

    it("rejects unknown, repeated and overlapping members", function()
        rejects("function f() local _ = foreign sl_point { z = 1 } end",
            "field 'z' not found in C type")
        rejects("function f() local _ = foreign sl_point { x = 1, x = 2 } end",
            "field 'x' is set more than once in this C struct literal")
        rejects("function f() local _ = foreign sl_holder { px = 1, px_again = 2 } end",
            "field 'px_again' is set more than once in this C struct literal (as 'px')")
        rejects("function f() local _ = foreign sl_holder { p = foreign sl_point {}, px = 2 } end",
            "field 'px' is set more than once in this C struct literal (as 'p')")
        local p = "foreign sl_point {}"
        rejects("function f() local _ = foreign sl_rect { min = " .. p .. ", deep = 1 } end",
            "field 'deep' is set more than once in this C struct literal (as 'min')")
        rejects("function f() local _ = foreign sl_number { i = 1, d = 2.0 } end",
            "'i' and 'd' are members of the same C union")
        rejects("function f() local _ = foreign sl_named { arr = nil } end",
            "array field 'arr' cannot be set in a C struct literal")
        -- Anonymous unions preserve physical union boundaries; anonymous
        -- structs inside unions allow sibling members together.
        rejects("function f() local _ = foreign sl_anon_outer { first = 1, second = 2 } end",
            "'first' and 'second' are members of the same C union")
        rejects("function f() local _ = foreign sl_anon_outer { first = 1, a = 2 } end",
            "'first' and 'a' are members of the same C union")
        rejects("function f() local _ = foreign sl_anon_outer { u2_x = 1, u2_y = 2 } end",
            "'u2_x' and 'u2_y' are members of the same C union")
        rejects("function f() local _ = foreign sl_union_anon_struct { sa = 1, d = 2.0 } end",
            "'sa' and 'd' are members of the same C union")
        accepts([[
            function f(): integer
                local o = foreign sl_anon_outer { tag = 1, a = 2, b = 3, u2_x = 4 }
                local u = foreign sl_union_anon_struct { sa = 5, sb = 6 }
                return o.a as integer + o.b as integer + o.u2_x as integer
                    + u.sa as integer + u.sb as integer
            end
        ]])
    end)

    it("checks each value with the ordinary store coercion", function()
        accepts([[
            function f(s: string, b: boolean): integer
                local n = foreign sl_named { name = s, on = b, id = 1 }
                return n.id as integer
            end
        ]])
        rejects([[
            function f(): integer
                local p = foreign sl_point { x = "one" }
                return p.x as integer
            end
        ]], "types in field 'x' of C struct literal do not match, expected foreign int but found string")
        rejects([[
            function f(p: foreign *int)
                local _ = foreign sl_named { link = 3 }
            end
        ]], "field 'link' of C struct literal")
    end)

    it("passes a literal by value and to a const pointer, never to a mutable one", function()
        accepts([[
            function f(): integer
                return ffi.sl_by_value(foreign sl_point { x = 1 }) as integer
                    + ffi.sl_by_const(foreign sl_point { y = 2 }) as integer
                    + ffi.sl_const_ints(foreign sl_named {}.arr) as integer
            end
        ]])
        rejects([[
            function f(): integer
                return ffi.sl_by_mutable(foreign sl_point { x = 1 }) as integer
            end
        ]], "a C struct literal is a temporary; bind it to a local to pass it as a mutable 'foreign *sl_point'")
        accepts([[
            function f(): integer
                local p = foreign sl_point { x = 1 }
                return ffi.sl_by_mutable(p) as integer
            end
        ]])
    end)

    it("keeps the storage of a temporary from escaping", function()
        rejects([[
            function f(): integer
                return ffi.sl_mutable_ints(foreign sl_named {}.arr) as integer
            end
        ]], "points into a temporary")
        rejects([[
            function f()
                local p: foreign const *int = foreign sl_named {}.arr
            end
        ]], "points into a temporary")
        rejects([[
            function f(): foreign const *int
                return foreign sl_named {}.arr
            end
        ]], "points into a temporary")
        rejects([[
            function f()
                local p: foreign const *sl_point = foreign sl_point {}
            end
        ]], "points into a temporary")
        rejects([[
            function f()
                foreign sl_point {}.x = 3
            end
        ]], "a C struct literal is a temporary")
        -- Reading an element by value and reading a pointer member are copies.
        accepts([[
            function f(link: foreign *int): integer
                local p: foreign *int = foreign sl_named { link = link }.link
                return foreign sl_named {}.arr[1] as integer
                    + ffi.sl_mutable_ints(foreign sl_named { link = link }.link) as integer
                    + ffi.sl_mutable_ints(p) as integer
            end
        ]])
        -- Named call arguments to const pointers keep the temporary alive
        -- until the call returns; synthesized constructors, Option pointers,
        -- explicit address casts, and cast-wrapped rvalues do not.
        accepts([[
            local function take_const(p: foreign const *sl_point): integer
                return p.x as integer
            end
            local function take_const_opt(p: (foreign const *sl_point)?): integer
                if p then return p.x as integer end
                return 0
            end
            function f(): integer
                return take_const { p = foreign sl_point { x = 4 } }
                    + take_const_opt(foreign sl_point { x = 5 })
                    + take_const_opt { p = foreign sl_point { x = 6 } }
            end
        ]])
        rejects([[
            record StorePtr
                ptr: foreign const *sl_point
            end
            function f(): StorePtr
                return StorePtr(foreign sl_point { x = 1 })
            end
        ]], "points into a temporary")
        rejects([[
            record StoreArr
                ptr: foreign const *int
            end
            function f(): StoreArr
                return StoreArr { ptr = foreign sl_named {}.arr }
            end
        ]], "points into a temporary")
        rejects([[
            function f(): (foreign const *int)?
                return foreign sl_named {}.arr
            end
        ]], "points into a temporary")
        rejects([[
            function f()
                local p = foreign sl_point { x = 1 } as foreign const *sl_point
            end
        ]], "points into a temporary")
        rejects([[
            function f()
                local p = foreign sl_named {}.arr as (foreign const *int)?
            end
        ]], "points into a temporary")
        rejects([[
            function f()
                (foreign sl_point { x = 1 } as foreign sl_point).x = 2
            end
        ]], "a C struct literal is a temporary")
        rejects([[
            function f(): integer
                return ffi.sl_by_mutable(foreign sl_point { x = 1 } as foreign sl_point) as integer
            end
        ]], "a C struct literal is a temporary; bind it to a local to pass it as a mutable 'foreign *sl_point'")
    end)

    it("treats a by-value call result as a temporary but not the storage its pointers name", function()
        -- A pointer loaded out of a by-value result points at storage the
        -- temporary does not own: it reads, passes and stores freely.
        accepts([[
            function f(): integer
                local link: foreign *int = ffi.sl_make_named().link
                return ffi.sl_mutable_ints(ffi.sl_make_named().link) as integer
                    + ffi.sl_mutable_ints(link) as integer
                    + ffi.sl_by_const(ffi.sl_make_point()) as integer
                    + ffi.sl_const_ints(ffi.sl_make_named().arr) as integer
                    + ffi.sl_make_named().arr[0] as integer
            end
        ]])
        rejects([[
            function f(): integer
                return ffi.sl_mutable_ints(ffi.sl_make_named().arr) as integer
            end
        ]], "'ffi.sl_make_named(...).arr' points into a temporary (a by-value call result)")
        rejects([[
            function f()
                local p: foreign const *int = ffi.sl_make_named().arr
            end
        ]], "points into a temporary (a by-value call result)")
        rejects([[
            function f(): integer
                return ffi.sl_by_mutable(ffi.sl_make_point()) as integer
            end
        ]], "a by-value call result is a temporary; bind it to a local to pass it as a mutable 'foreign *sl_point'")
    end)

    it("rejects probe-backed pointer reinterpretation of a temporary's inline array", function()
        rejects([[
            function f(): foreign const *unsigned char
                return foreign sl_named {}.arr
            end
        ]], "points into a temporary")
        rejects([[
            function f()
                local p: foreign const *unsigned char = foreign sl_named {}.arr
            end
        ]], "points into a temporary")
        -- A call-scoped const pointer reinterpretation of a temporary array stays legal.
        accepts([[
            local function take_bytes(p: foreign const *unsigned char): integer return 0 end
            function f(): integer
                return take_bytes(foreign sl_named {}.arr)
            end
        ]])
    end)

    it("allows a literal inside a foreign function body", function()
        accepts([[
            foreign function make(x: int): sl_point
                local p: sl_point = foreign sl_point { x = x, y = x + 1 }
                local r = foreign sl_rect { min = p, max = foreign sl_point { x = 2 } }
                return r.max
            end

            foreign function constant(): sl_named
                return foreign sl_named { id = 3, on = true }
            end

            foreign function pass(): int
                return ffi.sl_by_const(foreign sl_point { y = 4 })
            end
        ]])
        rejects([[
            foreign function bad(): sl_point
                return foreign sl_point { x = 1, x = 2 }
            end
        ]], "field 'x' is set more than once")
    end)
end)
