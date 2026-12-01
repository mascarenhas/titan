local h = require "spec.support.helpers"
local checker = require "titan-compiler.checker"
local types = require "titan-compiler.types"
local driver = require "titan-compiler.driver"
local layout = require "titan-compiler.nominallayout"
local temporary = require "spec.support.temporary"
local run_checker = h.run_checker
local check_errs = h.check_errs

local function assert_check(source)
    local ok, err, ast = run_checker(source)
    assert.truthy(ok, err)
    return ast
end

local function assert_error(pattern, source)
    local ok, err = run_checker(source)
    assert.falsy(ok)
    assert.match(pattern, err)
    return err
end

local function with_header(contents, fn)
    local header = temporary.name(".h")
    local file = assert(io.open(header, "w"))
    assert(file:write(contents))
    assert(file:close())
    local results = table.pack(pcall(fn, header))
    os.remove(header)
    if not results[1] then error(results[2], 0) end
    return table.unpack(results, 2, results.n)
end

local function find_function(ast, name)
    for _, node in ipairs(ast) do
        if node._tag == "Ast.TopLevelFunc" and node.name == name then
            return node
        end
    end
    error("function not found: " .. name)
end

local function find_case(node)
    if type(node) ~= "table" then return nil end
    if node._tag == "Ast.StatCase" then return node end
    for k, v in pairs(node) do
        if type(k) ~= "string" or k:sub(1, 1) ~= "_" then
            local found = find_case(v)
            if found then return found end
        end
    end
end

describe("definite assignment for uninitialized locals (typechecker)", function()
    describe("declaration eligibility and type restrictions", function()
        it("accepts typed uninitialized locals across Titan and assignable C types", function()
            with_header([[
                typedef struct TValue TValue;
                typedef struct da_pair { int x; int y; } da_pair;
                typedef struct da_const_ptr_field { const int *ptr; } da_const_ptr_field;
                typedef union da_num { int i; double d; } da_num;
                typedef enum da_kind { DA_A = 1, DA_B = 2 } da_kind;
                static da_pair da_make_pair(void) { da_pair p = {1, 2}; return p; }
                static da_const_ptr_field da_make_cp(void) { da_const_ptr_field c = {0}; return c; }
                static da_num da_make_num(void) { da_num u; u.i = 7; return u; }
                static da_kind da_make_kind(void) { return DA_A; }
            ]], function(header)
                assert_check('foreign import "' .. header .. '"\n' .. [[
                    record Box
                        const n: integer
                    end
                    union Tag
                        none()
                        some(integer)
                    end
                    interface Named
                        n: integer
                    end
                    function all_types<|T|>(t: T): integer
                        local i: integer
                        local f: float
                        local b: boolean
                        local s: string
                        local arr: {integer}
                        local carr: const {integer}
                        local marr: const? {integer}
                        local mp: {string: integer}
                        local fn: function(): integer
                        local rec: Box
                        local u: Tag
                        local iface: Named
                        local gen: T
                        local ci: foreign int
                        local ek: foreign da_kind
                        local st: foreign da_pair
                        local cp: foreign da_const_ptr_field
                        local cu: foreign da_num
                        local own: owned *da_pair
                        local tv: foreign TValue

                        i = 1
                        f = 2.0
                        b = true
                        s = "ok"
                        arr = {1}
                        carr = {2}
                        marr = arr
                        mp = {["k"] = 3}
                        fn = function(): integer return 4 end
                        rec = Box(5)
                        u = Tag.some(6)
                        iface = rec
                        gen = t
                        ci = 7 as foreign int
                        ek = ffi.da_make_kind()
                        st = ffi.da_make_pair()
                        cp = ffi.da_make_cp()
                        cu = ffi.da_make_num()
                        own = foreign da_pair.new()
                        tv = 1

                        local _ = gen
                        local _ = cp
                        local _ = cu
                        local _ = own
                        local _ = tv
                        local _ = carr
                        local _ = marr
                        local _ = mp
                        local _ = u
                        local _ = b
                        return i + (f as integer) + #s + #arr + fn() + iface.n
                            + (ci as integer) + (ek as integer) + (st.x as integer)
                    end
                ]])
            end)
        end)

        it("rejects untyped omitted locals including bare option suffix", function()
            local errs = check_errs([[
                function bad()
                    local x
                    local y?
                end
            ]])
            assert.equal(2, #errs)
            assert.match("local variable 'x' without an initializer requires an explicit type", errs[1])
            assert.match("local variable 'y' without an initializer requires an explicit type", errs[2])
        end)

        it("accepts typed option suffix local x?: integer as nil-initialized", function()
            assert_check([[
                function ok(): integer?
                    local x?: integer
                    return x
                end
            ]])
        end)

        it("rejects C void and raw C function typedef locals even when unused", function()
            with_header([[
                typedef void da_void;
            ]], function(header)
                local errs = check_errs('foreign import "' .. header .. '"\n' .. [[
                    function bad()
                        local unused_void: foreign void
                        local unused_void_alias: foreign da_void
                    end
                ]])
                assert.equal(2, #errs)
                assert.match("local variable 'unused_void' cannot have C void type", errs[1])
                assert.match("local variable 'unused_void_alias' cannot have C void type", errs[2])
            end)

            -- Direct Type.CFunction and CTypedef->Type.CFunction (bare C
            -- function typedefs are omitted by c-parser; verify the checker's
            -- StatDecl guard directly).
            h.reset(true)
            local c_int = types.CInteger("int", true, 3, 32)
            local raw_fn = types.CFunction({ c_int }, c_int, false, nil)
            local raw_fn_typedef = types.CTypedef("da_raw_fn", raw_fn, {})
            local dep_mod = types.Module("dep_cfunc", {}, {
                RawFn = raw_fn,
                RawFnTypedef = raw_fn_typedef,
            })
            dep_mod._source = true
            local src = [[
                local dep = import "dep_cfunc.titan"
                function bad()
                    local unused_raw: dep.RawFn
                    local unused_typedef: dep.RawFnTypedef
                end
            ]]
            local tree, perr = h.parse(src, "(spec)")
            assert.truthy(tree, perr)
            local _, cerrs = checker.check("test", tree, src, "(spec)",
                function(name)
                    if name == "dep_cfunc" then return true, dep_mod, {}, { source = true } end
                    return false, "not found"
                end)
            local joined = table.concat(cerrs, "\n")
            assert.match("local variable 'unused_raw' cannot have raw C function type", joined)
            assert.match("local variable 'unused_typedef' cannot have raw C function type", joined)
        end)

        it("rejects C array and non-assignable C aggregate uninitialized locals", function()
            with_header([[
                typedef int da_arr[4];
                typedef struct da_fam { int len; int data[]; } da_fam;
                typedef struct da_plain { int x; } da_plain;
                typedef const da_plain da_const_plain;
                typedef const int da_const_int;
                typedef struct da_const_field { da_const_int x; } da_const_field;
                typedef struct da_const_arr_field { const int xs[3]; } da_const_arr_field;
                typedef struct da_nested_const { da_const_field inner; } da_nested_const;
                typedef struct da_nested_fam { da_fam inner; } da_nested_fam;
                typedef union da_const_union { da_const_int x; int y; } da_const_union;
            ]], function(header)
                local errs = check_errs('foreign import "' .. header .. '"\n' .. [[
                    function bad()
                        local a: foreign da_arr
                        local b: foreign int[]
                        local c: foreign da_fam
                        local d: foreign da_const_plain
                        local e: foreign da_const_field
                        local f: foreign da_const_arr_field
                        local g: foreign da_nested_const
                        local h: foreign da_nested_fam
                        local i: foreign da_const_union
                    end
                ]])
                assert.equal(9, #errs)
                assert.match("of C array type .* requires an initializer", errs[1])
                assert.match("requires a complete C array type", errs[2])
                for index = 3, 9 do
                    assert.match("of non%-assignable C aggregate type .* requires an initializer",
                        errs[index])
                end
            end)
        end)

        it("rejects inline const scalar, nested aggregate, const pointer, and anonymous const C members while accepting pointer-to-const", function()
            with_header([[
                typedef struct da_inner_plain { int x; } da_inner_plain;
                typedef struct da_inline_const { const int n; } da_inline_const;
                typedef struct da_nested_inline_const {
                    struct { const int n; } inner;
                } da_nested_inline_const;
                typedef union da_inline_const_union {
                    const int a;
                    int b;
                } da_inline_const_union;
                typedef struct da_nested_const_union {
                    da_inline_const_union u;
                } da_nested_const_union;
                typedef struct da_const_tag_member {
                    const struct da_inner_plain p;
                } da_const_tag_member;
                typedef struct da_const_ptr_member {
                    int * const p;
                } da_const_ptr_member;
                typedef struct da_const_ptr_to_const {
                    const int * const p;
                } da_const_ptr_to_const;
                typedef struct da_const_fnptr {
                    int (* const fn)(int);
                } da_const_fnptr;
                typedef struct da_const_ptr_arr {
                    int * const a[3];
                } da_const_ptr_arr;
                typedef struct da_anon_struct_const {
                    struct { const int x; };
                } da_anon_struct_const;
                typedef struct da_anon_const_bitfield {
                    const int : 4;
                    int x;
                } da_anon_const_bitfield;

                typedef struct da_ptr_to_const {
                    const int *p;
                    int x;
                } da_ptr_to_const;
                typedef struct da_mut_fnptr {
                    int (*fn)(int);
                } da_mut_fnptr;
                typedef struct da_ptr_to_const_arr {
                    const int *a[3];
                } da_ptr_to_const_arr;
                typedef struct da_anon_mut_bitfield {
                    int : 4;
                    int x;
                } da_anon_mut_bitfield;

                static da_ptr_to_const da_get_p2c(void) { da_ptr_to_const s = {0, 1}; return s; }
                static da_mut_fnptr da_get_fn(void) { da_mut_fnptr s = {0}; return s; }
                static da_ptr_to_const_arr da_get_pa(void) { da_ptr_to_const_arr s = {{0}}; return s; }
                static da_anon_mut_bitfield da_get_bf(void) { da_anon_mut_bitfield s = {2}; return s; }
            ]], function(header)
                local errs = check_errs('foreign import "' .. header .. '"\n' .. [[
                    function bad()
                        local a: foreign da_inline_const
                        local b: foreign da_nested_inline_const
                        local c: foreign da_inline_const_union
                        local d: foreign da_nested_const_union
                        local e: foreign da_const_tag_member
                        local f: foreign da_const_ptr_member
                        local g: foreign da_const_ptr_to_const
                        local h: foreign da_const_fnptr
                        local i: foreign da_const_ptr_arr
                        local j: foreign da_anon_struct_const
                        local k: foreign da_anon_const_bitfield
                    end
                ]])
                assert.equal(11, #errs)
                for index = 1, 11 do
                    assert.match("of non%-assignable C aggregate type .* requires an initializer",
                        errs[index])
                end

                assert_check('foreign import "' .. header .. '"\n' .. [[
                    function good(): integer
                        local a: foreign da_ptr_to_const
                        local b: foreign da_mut_fnptr
                        local c: foreign da_ptr_to_const_arr
                        local d: foreign da_anon_mut_bitfield
                        a = ffi.da_get_p2c()
                        b = ffi.da_get_fn()
                        c = ffi.da_get_pa()
                        d = ffi.da_get_bf()
                        local _ = b
                        local _ = c
                        return (a.x as integer) + (d.x as integer)
                    end
                ]])

                -- Source-import C header inheritance preserves has_const_member.
                local ok_src, err_src = h.run_checker_modules({
                    dep = 'foreign import "' .. header .. '"\n' .. [[
                        record Holder
                            const item: foreign da_inline_const
                        end
                    ]],
                    main = [[
                        local dep = import "dep.titan"
                        function bad()
                            local s: foreign da_inline_const
                            local u: foreign da_inline_const_union
                            local b: foreign da_anon_const_bitfield
                            local _ = dep.Holder
                        end
                    ]],
                }, "main", { interface = "source" })
                assert.falsy(ok_src)
                assert.match("local variable 's' of non%-assignable C aggregate type", err_src)
                assert.match("local variable 'u' of non%-assignable C aggregate type", err_src)
                assert.match("local variable 'b' of non%-assignable C aggregate type", err_src)

                -- Warm foreigncache hit preserves has_const_member.
                local probe_session = h.new_checker_probe_session()
                local ok1, err1 = run_checker('foreign import "' .. header .. '"\n' .. [[
                    function ok(): integer return 1 end
                ]], probe_session)
                assert.truthy(ok1, err1)
                local ok2, err2 = run_checker('foreign import "' .. header .. '"\n' .. [[
                    function bad()
                        local s: foreign da_inline_const
                        local b: foreign da_anon_const_bitfield
                    end
                ]], probe_session)
                h.close_checker_probe_session(probe_session)
                assert.falsy(ok2)
                assert.match("local variable 's' of non%-assignable C aggregate type", err2)
                assert.match("local variable 'b' of non%-assignable C aggregate type", err2)

                -- Compiled interface serialization & nominal layout round-trip
                -- preserve has_const_member on CStruct and CUnion without
                -- changing assignable descriptors.
                local c_int = types.CInteger("int", true, 3, 32)
                local plain = types.CStruct(nil, "da_plain_rt", nil, {}, true, false, "rt.h")
                local cs = types.CStruct(nil, "da_const_rt", nil, {}, true, false, "rt.h", true)
                local cu = types.CUnion(nil, "da_const_u_rt", nil, {}, true, "rt.h", true)
                plain.fields = { types.CField(plain, "x", c_int, nil, false) }
                plain.fields.x = plain.fields[1]
                cs.fields = { types.CField(cs, "x", c_int, nil, false) }
                cs.fields.x = cs.fields[1]
                cu.fields = { types.CField(cu, "x", c_int, nil, false) }
                cu.fields.x = cu.fields[1]
                local mod = types.Module("sample", {}, { Plain = plain, ConstS = cs, ConstU = cu })
                local serialized = types.serialize(mod)
                assert.is_nil(serialized:find('"da_plain_rt",nil,{CField(nil,"x",CInteger("int",true,3,32),nil,false)},true,false,"rt.h",true', 1, true))
                local decoded = assert(driver.decode_module_interface(serialized, "sample"))
                assert.is_nil(decoded.type_members.Plain.has_const_member)
                assert.is_true(decoded.type_members.ConstS.has_const_member)
                assert.is_true(decoded.type_members.ConstU.has_const_member)
                assert.is_false(types.equals(plain, types.CStruct(nil, "da_plain_rt", nil, plain.fields, true, false, "rt.h", true)))
                local owner = types.Record("sample.Wrap", {
                    types.Field("sample.Wrap", "s", cs, 0, true),
                    types.Field("sample.Wrap", "u", cu, 1, true),
                }, {}, {}, 2)
                local plan = assert(layout.record(owner))
                local restored = assert(layout.decode(assert(layout.encode("sample", { plan })), "sample"))
                assert.is_true(restored.records[owner.name].by_index[0].type.has_const_member)
                assert.is_true(restored.records[owner.name].by_index[1].type.has_const_member)
            end)
        end)

        it("preserves nullable C pointer init in foreign functions and rejects non-nil omissions", function()
            with_header([[
                typedef int da_int;
            ]], function(header)
                assert_check('foreign import "' .. header .. '"\n' .. [[
                    foreign function ok_ptr(): *da_int
                        local p: *da_int
                        return p
                    end
                ]])
                assert_error("a local declaration inside a foreign function requires an initializer",
                    'foreign import "' .. header .. '"\n' .. [[
                        foreign function bad_int(): da_int
                            local x: da_int
                            x = 1
                            return x
                        end
                    ]])
                assert_error("a local declaration inside a foreign function requires an initializer",
                    'foreign import "' .. header .. '"\n' .. [[
                        foreign function bad_mixed(): da_int
                            local x: da_int, p: *da_int
                            x = 1
                            return x
                        end
                    ]])
            end)
        end)

        it("still rejects non-nil omitted module-level variables", function()
            assert_error("module variable 'x' cannot be initialized with nil", [[
                local x: integer
            ]])
            assert_error("const module variable 'c' cannot be initialized with nil", [[
                const c: integer
            ]])
        end)
    end)

    describe("universal read interception and assignment order", function()
        it("rejects reads through ordinary expressions, direct callees, receivers, and subobjects", function()
            local cases = {
                { "return read", [[
                    function bad(): integer
                        local x: integer
                        return x
                    end
                ]] },
                { "self-referencing rhs", [[
                    function bad(): integer
                        local x: integer
                        x = x + 1
                        return x
                    end
                ]] },
                { "direct callee f()", [[
                    function bad(): integer
                        local f: function(): integer
                        return f()
                    end
                ]] },
                { "method receiver r:m()", [[
                    record Rec n: integer end
                    function Rec:read(): integer return self.n end
                    function bad(): integer
                        local r: Rec
                        return r:read()
                    end
                ]] },
                { "record field callee r.cb()", [[
                    record Rec cb: function(): integer end
                    function bad(): integer
                        local r: Rec
                        return r.cb()
                    end
                ]] },
                { "field write on unassigned record", [[
                    record Rec n: integer end
                    function bad()
                        local r: Rec
                        r.n = 1
                    end
                ]] },
                { "index write on unassigned array", [[
                    function bad()
                        local a: {integer}
                        a[1] = 1
                    end
                ]] },
                { "index key reading unassigned local", [[
                    function bad(a: {integer})
                        local i: integer
                        a[i] = 1
                    end
                ]] },
                { "multi-assign reading lhs receiver x, x.field", [[
                    record Rec n: integer end
                    function bad(): Rec
                        local r: Rec
                        r, r.n = Rec(1), 2
                        return r
                    end
                ]] },
                { "generic call argument", [[
                    local function id<|T|>(v: T): T return v end
                    function bad(): integer
                        local x: integer
                        return id(x)
                    end
                ]] },
                { "discard local read before assignment", [[
                    function bad(): integer
                        local _: integer
                        return _
                    end
                ]] },
                { "if condition read", [[
                    function bad(): integer
                        local flag: boolean
                        if flag then return 1 end
                        return 0
                    end
                ]] },
            }
            for _, item in ipairs(cases) do
                assert_error("may be uninitialized when used", item[2])
            end
        end)

        it("rejects passing an uninitialized C variable to a C address parameter", function()
            with_header([[
                typedef struct da_box { int n; } da_box;
                static int da_read(const da_box *b) { return b->n; }
                static void da_fill(da_box *b) { b->n = 1; }
            ]], function(header)
                assert_error("may be uninitialized when used",
                    'foreign import "' .. header .. '"\n' .. [[
                        function bad(): integer
                            local b: foreign da_box
                            return ffi.da_read(b) as integer
                        end
                    ]])
                assert_error("may be uninitialized when used",
                    'foreign import "' .. header .. '"\n' .. [[
                        function bad()
                            local b: foreign da_box
                            ffi.da_fill(b)
                        end
                    ]])
            end)
        end)

        it("supports multi-return destructuring and mixed nil/uninitialized declarations", function()
            assert_check([[
                local function step(rng: integer): (integer, float)
                    return rng + 1, (rng as float) * 0.5
                end
                function sample(rng: integer): (integer, float)
                    local u: float
                    rng, u = step(rng)
                    return rng, u
                end
                function mixed(): integer
                    local n: integer, p: integer?
                    if p == nil then
                        n = 10
                    else
                        n = p
                    end
                    return n
                end
            ]])
        end)

        it("suppresses straight-line cascades while diagnosing independent sibling branches", function()
            local errs = check_errs([[
                function straight(): integer
                    local x: integer
                    local a = x
                    local b = x
                    return a + b
                end
            ]])
            assert.equal(1, #errs)
            assert.match("local variable 'x' may be uninitialized when used", errs[1])

            errs = check_errs([[
                function branches(flag: boolean): integer
                    local x: integer
                    if flag then
                        return x
                    else
                        return x
                    end
                end
            ]])
            assert.equal(2, #errs)
            assert.match("local variable 'x' may be uninitialized when used", errs[1])
            assert.match("local variable 'x' may be uninitialized when used", errs[2])
        end)
    end)

    describe("control-flow transfer rules", function()
        it("joins if/elseif/else branches and handles terminating branches", function()
            assert_check([[
                function ok(n: integer): integer
                    local x: integer
                    if n < 0 then
                        x = -1
                    elseif n == 0 then
                        raise "zero"
                    else
                        x = 1
                    end
                    return x
                end
            ]])
            assert_error("local variable 'x' may be uninitialized when used", [[
                function bad(flag: boolean): integer
                    local x: integer
                    if flag then
                        x = 1
                    end
                    return x
                end
            ]])
        end)

        it("checks case exhaustiveness and records _binary_closed_union when DA or reachability relies on it", function()
            local ast_exhaustive = assert_check([[
                union Choice
                    a()
                    b()
                end
                function assigned_all(u: Choice): integer
                    local x: integer
                    case u
                    when a() then x = 1
                    when b() then x = 2
                    end
                    return x
                end
                function assigned_else(u: Choice): integer
                    local x: integer
                    case u
                    when a() then x = 1
                    when b() then x = 2
                    else x = 3
                    end
                    return x
                end
                function falling_else(u: Choice): integer
                    local x: integer
                    case u
                    when a() then x = 1
                    when b() then x = 2
                    else local ignored = 0
                    end
                    return x
                end
                function break_reachability(u: Choice): integer
                    local x: integer
                    while true do
                        case u
                        when a() then x = 1; break
                        when b() then x = 2; break
                        end
                        break
                    end
                    return x
                end
                function ordinary_init(u: Choice): integer
                    local x = 99
                    case u
                    when a() then x = 1
                    when b() then x = 2
                    end
                    return x
                end
                function arm_local_only(u: Choice): integer
                    case u
                    when a() then
                        local t: integer
                        t = 1
                        local _ = t
                    when b() then
                        local t2: integer
                        t2 = 2
                        local _ = t2
                    end
                    return 0
                end
                function single_arm_local(u: Choice): integer
                    local consume = function(n: integer) end
                    case u
                    when a() then
                        defer consume(0)
                        local t: integer
                        t = 1
                        consume(t)
                    when b() then
                        local t: integer
                        t = 2
                        consume(t)
                    end
                    return 0
                end
            ]])

            assert.equal("test.Choice",
                find_case(find_function(ast_exhaustive, "assigned_all"))._binary_closed_union)
            assert.is_nil(
                find_case(find_function(ast_exhaustive, "assigned_else"))._binary_closed_union)
            assert.equal("test.Choice",
                find_case(find_function(ast_exhaustive, "falling_else"))._binary_closed_union)
            assert.equal("test.Choice",
                find_case(find_function(ast_exhaustive, "break_reachability"))._binary_closed_union)
            assert.is_nil(
                find_case(find_function(ast_exhaustive, "ordinary_init"))._binary_closed_union)
            assert.is_nil(
                find_case(find_function(ast_exhaustive, "arm_local_only"))._binary_closed_union)
            assert.is_nil(
                find_case(find_function(ast_exhaustive, "single_arm_local"))._binary_closed_union)
            assert_error("local variable 'x' may be uninitialized when used", [[
                union Choice a(); b() end
                function nonexhaustive(u: Choice): integer
                    local x: integer
                    case u
                    when a() then x = 1
                    end
                    return x
                end
            ]])
        end)

        it("treats while/for/for-in as zero-trip and joins while true on break edges", function()
            assert_error("local variable 'x' may be uninitialized when used", [[
                function bad_while(c: boolean): integer
                    local x: integer
                    while c do x = 1 end
                    return x
                end
            ]])
            assert_error("local variable 'x' may be uninitialized when used", [[
                function bad_for(n: integer): integer
                    local x: integer
                    for i = 1, n do x = i end
                    return x
                end
            ]])
            assert_error("local variable 'x' may be uninitialized when used", [[
                function bad_body_order(c: boolean): integer
                    local x: integer
                    while c do
                        local y = x
                        x = y + 1
                    end
                    return 0
                end
            ]])
            assert_check([[
                function ok_while_true(c: boolean): integer
                    local x: integer
                    while true do
                        for i = 1, 2 do
                            if i == 2 then break end
                        end
                        if c then
                            x = 1
                            break
                        else
                            x = 2
                            break
                        end
                    end
                    return x
                end
            ]])
            assert_error("local variable 'x' may be uninitialized when used", [[
                function bad_while_true(c: boolean): integer
                    local x: integer
                    while true do
                        if c then
                            break
                        end
                        x = 1
                        break
                    end
                    return x
                end
            ]])
        end)

        it("handles plain/defer repeat and attached-catch repeat sibling scopes", function()
            assert_check([[
                local function compute(): integer return 1 end
                local function cleanup() end
                function ok_repeat(): integer
                    local x: integer
                    repeat
                        x = compute()
                    until x > 0
                    return x
                end
                function ok_repeat_local_defer(): integer
                    repeat
                        defer cleanup()
                        local t: integer
                        t = compute()
                    until t > 0
                    return 1
                end
                function ok_repeat_catch(): integer
                    local x: integer
                    repeat
                        x = compute()
                    catch
                        x = 0
                    until x >= 0
                    return x
                end
            ]])

            assert_error("local variable 'x' may be uninitialized when used", [[
                local function compute(): integer return 1 end
                function bad_repeat_break(c: boolean): integer
                    local x: integer
                    repeat
                        if c then break end
                        x = compute()
                    until x > 0
                    return x
                end
            ]])

            assert_error("local variable 'x' may be uninitialized when used", [[
                local function compute(): integer return 1 end
                function bad_repeat_catch(): integer
                    local x: integer
                    repeat
                        x = compute()
                    catch
                    until x > 0
                    return x
                end
            ]])

            assert_error("variable 'inner' not declared", [[
                local function compute(): integer return 1 end
                function bad_repeat_catch_scope(): integer
                    local x: integer
                    repeat
                        local inner = compute()
                        x = inner
                    catch
                        x = 0
                    until inner > 0
                    return x
                end
            ]])
        end)

        it("marks dead repeat until conditions unreachable and retracts breaks overridden by raising defer", function()
            local ast_dead = assert_check([[
                function dead_until_break(): integer
                    repeat
                        break
                        local n: integer
                    until n > 0
                    return 1
                end
                function dead_until_branch(c: boolean): integer
                    repeat
                        if c then break else break end
                        local n: integer
                    until n > 0
                    return 1
                end
                function overridden_break(b: boolean): integer
                    local x: integer
                    while true do
                        if b then
                            defer do raise "stop" end
                            break
                        end
                        x = 1
                        break
                    end
                    return x
                end
                function nested_defer_overridden_break(b: boolean): integer
                    local cleanup = function() end
                    local x: integer
                    while true do
                        if b then
                            defer do raise "outer" end
                            defer cleanup()
                            break
                        end
                        x = 1
                        break
                    end
                    return x
                end
                function overridden_repeat_defer_break(b: boolean): integer
                    local x: integer
                    while true do
                        if b then
                            defer do repeat raise "stop" until true end
                            break
                        end
                        x = 1
                        break
                    end
                    return x
                end
                function overridden_repeat_in_try(b: boolean): integer
                    local x: integer
                    while true do
                        do
                            defer do repeat raise "stop" until true end
                            if b then break end
                        catch
                            x = 2
                            break
                        end
                        x = 1
                        break
                    end
                    return x
                end
                function overridden_infinite(): integer
                    while true do
                        defer do raise "always" end
                        break
                    end
                end
                function repeat_dead_nested_in_try(): integer
                    do
                        repeat break until false
                    catch
                        return -1
                    end
                    return 42
                end
            ]])
            assert.is_true(find_function(ast_dead, "dead_until_break").block.stats[1]._until_unreachable)
            assert.is_true(find_function(ast_dead, "dead_until_branch").block.stats[1]._until_unreachable)

            assert_error("local variable 'x' may be uninitialized when used", [[
                function conditionally_raising_defer(b: boolean, c: boolean): integer
                    local x: integer
                    while true do
                        if b then
                            defer do if c then raise "stop" end end
                            break
                        end
                        x = 1
                        break
                    end
                    return x
                end
            ]])

            assert_error("local variable 'x' may be uninitialized when used", [[
                function falling_through_defer(b: boolean): integer
                    local cleanup = function() end
                    local x: integer
                    while true do
                        if b then
                            defer cleanup()
                            break
                        end
                        x = 1
                        break
                    end
                    return x
                end
            ]])

            assert_error("local variable 'x' may be uninitialized when used", [[
                function prior_unassigned_break_kept(a: boolean, b: boolean): integer
                    local x: integer
                    while true do
                        if a then break end
                        if b then
                            defer do raise "stop" end
                            x = 1
                            break
                        end
                        x = 2
                        break
                    end
                    return x
                end
            ]])

            assert_error("local variable 'x' may be uninitialized when used", [[
                function repeat_break_defer_falls_through(b: boolean): integer
                    local x: integer
                    while true do
                        if b then
                            defer do
                                repeat
                                    break
                                until false
                            end
                            break
                        end
                        x = 1
                        break
                    end
                    return x
                end
            ]])

            assert_error("local variable 'x' may be uninitialized when used", [[
                function repeat_conditional_raise_defer(b: boolean, c: boolean): integer
                    local x: integer
                    while true do
                        if b then
                            defer do
                                repeat
                                    if c then raise "stop" else break end
                                until false
                            end
                            break
                        end
                        x = 1
                        break
                    end
                    return x
                end
            ]])
        end)

        it("enforces entry-state catch/defer rules and closure capture barriers", function()
            assert_check([[
                local function work(): integer return 1 end
                local function log(s: string) end
                function ok_try(): integer
                    local x: integer
                    do
                        x = work()
                    catch
                        x = 0
                    end
                    return x
                end
                function ok_defer_after_init(): string
                    local s: string
                    s = "ready"
                    defer log(s)
                    return s
                end
                function ok_assign_after_defer(): integer
                    local x: integer
                    do
                        defer log("done")
                        x = work()
                    end
                    return x
                end
                function ok_capture_after_init(): integer
                    local x: integer
                    x = 41
                    local f = function(): integer
                        x = x + 1
                        return x
                    end
                    return f()
                end
                do
                    local booted: integer
                    booted = work()
                    local _ = booted
                end
            ]])

            assert_error("local variable 'x' may be uninitialized when used", [[
                local function work(): integer return 1 end
                function bad_catch_reads_body(): integer
                    local x: integer
                    do
                        x = work()
                    catch
                        return x
                    end
                    return x
                end
            ]])

            assert_error("local variable 's' may be uninitialized when used", [[
                local function log(s: string) end
                function bad_defer_reads_later(): string
                    local s: string
                    defer log(s)
                    s = "late"
                    return s
                end
            ]])

            assert_error("local variable 'x' may be uninitialized when used", [[
                function bad_defer_write_not_credited(): integer
                    local x: integer
                    do
                        defer x = 1
                    end
                    return x
                end
            ]])

            assert_error("cannot capture potentially uninitialized local variable 'x' in anonymous function", [[
                function bad_capture_read(): integer
                    local x: integer
                    local f = function(): integer return x end
                    x = 1
                    return f()
                end
            ]])

            assert_error("cannot capture potentially uninitialized local variable 'x' in anonymous function", [[
                function bad_capture_write(): integer
                    local x: integer
                    local f = function() x = 1 end
                    f()
                    return x
                end
            ]])

            assert_error("cannot capture potentially uninitialized local variable 'x' in anonymous function", [[
                function bad_capture_nested(): integer
                    local x: integer
                    local g = function(): function(): integer
                        return function(): integer return x end
                    end
                    x = 1
                    return g()()
                end
            ]])

            assert_error("cannot capture potentially uninitialized local variable 'x' in anonymous function", [[
                function bad_capture_immediate(): integer
                    local x: integer
                    return (function(): integer return x end)()
                end
            ]])
        end)
    end)
end)
