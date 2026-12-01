local h = require "spec.support.helpers"
local lfs = require "lfs"
local platform = require "titan-compiler.platform"
local temporary = require "spec.support.temporary"

local generated = {}
local mapped_dlls = {}
local serial = 0

local function scoped(text)
    if platform.windows then text = text:gsub("%.so%f[%A]", ".dll") end
    return (text:gsub("da463_", "da463_" .. serial .. "_"))
end

local function remove_tree(path)
    local mode = lfs.symlinkattributes(path, "mode")
    if mode == "directory" then
        for name in lfs.dir(path) do
            if name ~= "." and name ~= ".." then
                remove_tree(path .. "/" .. name)
            end
        end
        assert(lfs.rmdir(path))
    elseif mode then
        assert(os.remove(path))
    end
end

local function read_bytes(path)
    local file = assert(io.open(scoped(path), "rb"))
    local contents = file:read("*a")
    file:close()
    return contents
end

local function build_dso(modules)
    for _, module in ipairs(modules) do
        module.name, module.src = scoped(module.name), scoped(module.src)
        generated[module.name] = true
    end
    local ok, err = h.build_so_chain(modules)
    assert.truthy(ok, err)
end

local function dso_fixture(provider, consumer)
    build_dso({
        { name = "da463_provider", src = provider },
        { name = "da463_consumer", src = consumer },
    })
    return read_bytes("da463_consumer.so")
end

local function dso_replace(provider, consumer_image)
    build_dso({ { name = "da463_provider", src = provider } })
    assert.truthy(read_bytes("da463_consumer.so") == consumer_image,
        "provider replacement changed the consumer binary")
end

local function dso_runs(body)
    local ok, out = h.call("string", scoped([[
        local consumer = require "da463_consumer"
    ]] .. body))
    assert.truthy(ok, out)
end

local function dso_rejects(entity)
    local ok, out = h.call("string", scoped(string.format([[
        for attempt = 1, 2 do
            local ok, err = pcall(require, "da463_consumer")
            assert(not ok, "incompatible replacement loaded on attempt " .. attempt)
            assert(type(err) == "string", "load failure was not a diagnostic")
            assert(err:lower():find("compatib", 1, true), err)
            assert(err:find(%q, 1, true), err)
        end
    ]], entity)))
    assert.truthy(ok, out)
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

describe("definite assignment for uninitialized locals (code generator)", function()
    before_each(function() serial = serial + 1 end)
    after_each(function()
        local to_clean = generated
        local mapped = mapped_dlls
        generated = {}
        mapped_dlls = {}
        to_clean["test"] = true
        for name in pairs(to_clean) do
            for _, suffix in ipairs({ ".c", ".o", ".so", ".dll", ".dll.def", ".a",
                ".ffi.h", ".titan.h", "__entrypoint.c", "__entrypoint.o", ".so.dSYM" }) do
                if platform.windows and suffix == ".dll" and mapped[name] then
                    os.remove(name .. suffix)
                else
                    remove_tree(name .. suffix)
                end
            end
        end
    end)

    it("executes multi-return destructuring, mixed lists, closures, and all Titan types", function()
        h.run_coder([[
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

            local function next_u64(rng: integer): (integer, float)
                local next_state = rng * 3 + 1
                return next_state, (next_state as float) / 4.0
            end

            function prng_sum(seed: integer, steps: integer): (integer, float)
                local rng = seed
                local u: float
                local acc = 0.0
                for i = 1, steps do
                    rng, u = next_u64(rng)
                    acc = acc + u
                end
                return rng, acc
            end

            function mixed_boxed(): (integer, integer?, string?)
                local n: integer, p: integer?, s: string?
                local before_p? = p
                local before_s? = s
                if before_p ~= nil or before_s ~= nil then
                    raise "expected nil siblings"
                end
                n = 10
                local bump = function(): integer
                    n = n + 5
                    p = (p or 0) + 2
                    s = (s or "x") .. "!"
                    return n
                end
                bump()
                bump()
                return n, p, s
            end

            function generic_da<|T|>(flag: boolean, a: T, b: T): T
                local chosen: T
                if flag then
                    chosen = a
                else
                    chosen = b
                end
                return chosen
            end

            function diverse_types(flag: boolean): (integer, string, integer, integer, integer)
                local b: boolean
                local s: string
                local arr: {integer}
                local mp: {string: integer}
                local fn: function(): integer
                local rec: Box
                local u: Tag
                local iface: Named
                if flag then
                    b = true
                    s = "yes"
                    arr = { 1, 2, 3 }
                    mp = { ["k"] = 7 }
                    fn = function(): integer return 11 end
                    rec = Box(13)
                    u = Tag.some(17)
                    iface = rec
                else
                    b = false
                    s = "no"
                    arr = { 4 }
                    mp = { ["k"] = 8 }
                    fn = function(): integer return 12 end
                    rec = Box(14)
                    u = Tag.none()
                    iface = rec
                end
                local tag_n: integer
                case u
                when some(v) then tag_n = v
                when none() then tag_n = 0
                end
                local g = generic_da<|integer|>(flag, 100, 200)
                return (b and 1 or 0) + #arr + (mp["k"] or 0), s, fn(), iface.n + tag_n, g
            end
        ]], [[
            local rng, acc = test.prng_sum(1, 3)
            -- states: 4 (1.0), 13 (3.25), 40 (10.0)
            assert(rng == 40, tostring(rng))
            assert(acc == 14.25, tostring(acc))

            local n, p, s = test.mixed_boxed()
            assert(n == 20 and p == 4 and s == "x!!", tostring(n) .. "," .. tostring(p) .. "," .. tostring(s))

            local a, b, c, d, g = test.diverse_types(true)
            assert(a == 11 and b == "yes" and c == 11 and d == 30 and g == 100)
            a, b, c, d, g = test.diverse_types(false)
            assert(a == 9 and b == "no" and c == 12 and d == 14 and g == 200)
        ]])
    end)

    it("clears reused GC slots and survives longjmp before first GC assignment under full GC", function()
        h.run_coder([[
            record Node
                const label: string
            end

            local function make_str(collect: function(): (), prefix: string, n: integer): string
                collect()
                return prefix .. (n == 1 and "one" or "two")
            end

            local function may_fail(collect: function(): (), should_fail: boolean): string
                collect()
                if should_fail then raise "boom" end
                return "ok"
            end

            function reuse_slots(collect: function(): ()): string
                local out = ""
                do
                    local prior = make_str(collect, "stale-", 1)
                    out = prior
                end
                -- Reuses the stack slot depth from the sibling block above.
                do
                    local fresh: string
                    local arr: {string}
                    local node: Node
                    fresh = make_str(collect, "fresh-", 2)
                    arr = { fresh }
                    node = Node(arr[1])
                    out = out .. "|" .. node.label
                end
                for i = 1, 5 do
                    local loop_s: string
                    loop_s = make_str(collect, "iter-", i % 2)
                    if i == 5 then out = out .. "|" .. loop_s end
                end
                return out
            end

            function recover_before_assign(collect: function(): (), fail_first: boolean): (string, integer, integer, integer)
                local s: string
                local arr: {integer}
                local node: Node
                local fn: function(): integer
                do
                    s = may_fail(collect, fail_first)
                    arr = { 1, 2 }
                    node = Node(s)
                    fn = function(): integer return #s end
                catch
                    collect()
                    s = "fallback"
                    arr = { 9 }
                    node = Node("caught")
                    fn = function(): integer return 99 end
                end
                return s, #arr, #node.label, fn()
            end
        ]], [[
            local function gc_now() collectgarbage("collect") end
            assert(test.reuse_slots(gc_now) == "stale-one|fresh-two|iter-one")
            local s, alen, nlen, fval = test.recover_before_assign(gc_now, true)
            assert(s == "fallback" and alen == 1 and nlen == 6 and fval == 99)
            s, alen, nlen, fval = test.recover_before_assign(gc_now, false)
            assert(s == "ok" and alen == 2 and nlen == 2 and fval == 2)
        ]])
    end)

    it("executes defer-tail boxed/GC locals in repeat and repeat ... catch ... until", function()
        h.run_coder([[
            local function maybe_step(attempt: integer): integer
                if attempt == 1 then raise "retry" end
                return attempt * 10
            end

            function repeat_defer_boxed(collect: function(): ()): (integer, string, integer)
                local log = 0
                local captured_init: (function(): integer)?
                local captured_da: (function(): string)?
                local final_n = 0
                repeat
                    defer log = log + 1
                    local init_boxed = 5
                    local da_boxed: string
                    local da_gc: string
                    collect()
                    da_boxed = "hi"
                    da_gc = "done"
                    captured_init = function(): integer
                        init_boxed = init_boxed + 1
                        return init_boxed
                    end
                    captured_da = function(): string
                        da_boxed = da_boxed .. "!"
                        return da_boxed
                    end
                    final_n = init_boxed + #da_gc
                until init_boxed == 5 and #da_boxed == 2 and #da_gc == 4
                local f1 = captured_init
                local f2 = captured_da
                local v1 = f1 and f1() or 0
                local v2 = f2 and f2() or ""
                return log + final_n, v2, v1
            end

            function repeat_catch_loop(): (integer, integer)
                local attempts = 0
                local x: integer
                repeat
                    attempts = attempts + 1
                    x = maybe_step(attempts)
                catch
                    x = -1
                until x > 0
                return attempts, x
            end

            function repeat_catch_break(mode: integer): integer
                local x: integer
                repeat
                    if mode == 1 then
                        x = 11
                        break
                    end
                    raise "to catch"
                catch
                    x = 22
                    break
                until false
                return x
            end
        ]], [[
            local function gc_now() collectgarbage("collect") end
            local a, b, c = test.repeat_defer_boxed(gc_now)
            assert(a == 10 and b == "hi!" and c == 6, tostring(a) .. "," .. tostring(b) .. "," .. tostring(c))
            local attempts, val = test.repeat_catch_loop()
            assert(attempts == 2 and val == 20)
            assert(test.repeat_catch_break(1) == 11)
            assert(test.repeat_catch_break(2) == 22)
        ]])
    end)

    it("handles assignable C structs, COwned longjmp recovery, and foreign nullable pointers", function()
        with_header([[
            typedef struct da_pair { int x; int y; } da_pair;
            static da_pair da_make(int x, int y) { da_pair p = { x, y }; return p; }
            static void da_bump(da_pair *p) { p->x += 10; }
        ]], function(header)
            h.run_coder('foreign import "' .. header .. '"\n' .. [[
                local function step_fail(fail: boolean): owned *da_pair
                    if fail then raise "fail owned" end
                    local o: owned *da_pair = foreign da_pair.new()
                    o.x = 7
                    o.y = 8
                    return o
                end

                function c_struct_and_owned(collect: function(): (), fail: boolean): (integer, integer)
                    local pair: foreign da_pair
                    local owner: owned *da_pair
                    do
                        owner = step_fail(fail)
                        pair = ffi.da_make(owner.x, owner.y)
                        ffi.da_bump(pair)
                    catch
                        collect()
                        owner = foreign da_pair.new()
                        owner.x = 3
                        owner.y = 4
                        pair = ffi.da_make(1, 2)
                    end
                    return (pair.x as integer) + (pair.y as integer),
                        (owner.x as integer) + (owner.y as integer)
                end

                foreign function null_ptr_preserved(): int
                    local p: *int
                    if p == nil then return 1 end
                    return 0
                end

                function check_foreign_ptr(): integer
                    return null_ptr_preserved() as integer
                end
            ]], [[
                local function gc_now() collectgarbage("collect") end
                local a, b = test.c_struct_and_owned(gc_now, false)
                assert(a == 25 and b == 15, tostring(a) .. "," .. tostring(b))
                a, b = test.c_struct_and_owned(gc_now, true)
                assert(a == 3 and b == 7, tostring(a) .. "," .. tostring(b))
                assert(test.check_foreign_ptr() == 1)
            ]])
        end)
    end)

    it("executes dead repeat until conditions and raising-defer-overridden breaks cleanly", function()
        with_header([[
            typedef struct da_p2c { const int *p; int v; } da_p2c;
            typedef struct da_bf { int : 4; int v; } da_bf;
            static const int da_val = 7;
            static da_p2c da_make_p2c(void) { da_p2c s = { &da_val, 35 }; return s; }
            static da_bf da_make_bf(void) { da_bf s = { 12 }; return s; }
        ]], function(header)
            h.run_coder('foreign import "' .. header .. '"\n' .. [[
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
                    return 2
                end

                function dead_until_defer(): integer
                    local ran = 0
                    repeat
                        defer ran = ran + 1
                        break
                        local n: integer
                    until n > 0
                    return ran
                end

                function dead_until_before_break(c: boolean): integer
                    repeat
                        local n: integer
                        if c then break else break end
                        local dead_read = n + 1
                    until dead_read > 0
                    return 4
                end

                foreign function foreign_dead_until(): int
                    repeat
                        break
                        local n: int = 1
                    until n > 0
                    return 3
                end

                function run_foreign_dead_until(): integer
                    return foreign_dead_until() as integer
                end

                function dead_until_nested_in_try(): integer
                    do
                        repeat break until false
                    catch
                        return -1
                    end
                    return 42
                end

                function dead_until_nested_in_try_spill(flag: boolean): integer
                    local x = 1
                    do
                        repeat
                            x = 2
                            if flag then raise "boom" end
                            break
                        until false
                    catch
                        return x
                    end
                    return x + 40
                end

                function overridden_defer_break(b: boolean): integer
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

                function assignable_const_ptr_target(): integer
                    local s: foreign da_p2c
                    local bf: foreign da_bf
                    s = ffi.da_make_p2c()
                    bf = ffi.da_make_bf()
                    return (s.p[0] as integer) + (s.v as integer) + (bf.v as integer)
                end
            ]], [[
                assert(test.dead_until_break() == 1)
                assert(test.dead_until_branch(true) == 2)
                assert(test.dead_until_branch(false) == 2)
                assert(test.dead_until_defer() == 1)
                assert(test.dead_until_before_break(true) == 4)
                assert(test.dead_until_before_break(false) == 4)
                assert(test.dead_until_nested_in_try() == 42)
                assert(test.dead_until_nested_in_try_spill(false) == 42)
                assert(test.dead_until_nested_in_try_spill(true) == 2)
                assert(test.run_foreign_dead_until() == 3)
                assert(test.overridden_defer_break(false) == 1)
                local ok, err = pcall(test.overridden_defer_break, true)
                assert(not ok and tostring(err):find("stop", 1, true), tostring(err))
                assert(test.overridden_repeat_defer_break(false) == 1)
                local ok2, err2 = pcall(test.overridden_repeat_defer_break, true)
                assert(not ok2 and tostring(err2):find("stop", 1, true), tostring(err2))
                assert(test.overridden_repeat_in_try(false) == 2)
                assert(test.overridden_repeat_in_try(true) == 2)
                assert(test.assignable_const_ptr_target() == 54)
            ]])
        end)
    end)

    it("preserves C aggregate has_const_member across compiled .so interfaces", function()
        with_header([[
            typedef struct da_inline_const_so { const int n; } da_inline_const_so;
        ]], function(header)
            local types = require "titan-compiler.types"
            local errs, modtype = h.check_against_so({
                {
                    name = scoped("da463_const_provider"),
                    src = 'foreign import "' .. header .. '"\n' .. [[
                        record Holder
                            const item: foreign da_inline_const_so
                        end
                    ]],
                },
            }, scoped("da463_const_consumer"), 'foreign import "' .. header .. '"\n' ..
                'local p = import "' .. scoped("da463_const_provider") .. '"\n' .. [[
                function bad(holder: p.Holder)
                    local s: foreign da_inline_const_so
                    local _ = holder.item.n
                end
            ]])
            generated[scoped("da463_const_provider")] = true
            mapped_dlls[scoped("da463_const_provider")] = true
            assert.equal(1, #errs)
            assert.match("local variable 's' of non%-assignable C aggregate type", errs[1])
            local holder = types.registry[scoped("da463_const_provider") .. ".Holder"]
            assert.truthy(holder)
            assert.is_true(types.resolve_c_typedef(holder.fields[1].type).has_const_member)
            assert.truthy(modtype)
        end)
    end)

    describe("DSO closed-union compatibility under definite assignment", function()
        it("rejects private variant additions when exhaustive case establishes DA", function()
            local image = dso_fixture([[
                union Choice first(); second() end
                function make(n: integer): Choice
                    if n == 1 then return Choice.first() end
                    return Choice.second()
                end
            ]], [[
                local p = import "da463_provider"
                function run(n: integer): integer
                    local x: integer
                    case p.make(n)
                    when first() then x = 10
                    when second() then x = 20
                    end
                    return x
                end
            ]])
            dso_runs("assert(consumer.run(1) == 10 and consumer.run(2) == 20)")
            dso_replace([[
                union Choice local hidden(); first(); second() end
                function make(n: integer): Choice return Choice.hidden() end
            ]], image)
            dso_rejects("Choice")
        end)

        it("rejects private variant additions when exhaustive case proves break reachability", function()
            local image = dso_fixture([[
                union Choice only() end
                function make(): Choice return Choice.only() end
            ]], [[
                local p = import "da463_provider"
                function run(): integer
                    local x: integer
                    while true do
                        case p.make()
                        when only() then
                            x = 42
                            break
                        end
                        break
                    end
                    return x
                end
            ]])
            dso_runs("assert(consumer.run() == 42)")
            dso_replace([[
                union Choice local hidden(); only() end
                function make(): Choice return Choice.hidden() end
            ]], image)
            dso_rejects("Choice")
        end)

        it("rejects private additions on falling-through else that does not assign, and accepts when else assigns", function()
            local image_reject = dso_fixture([[
                union Choice first(); second() end
                function make(): Choice return Choice.first() end
            ]], [[
                local p = import "da463_provider"
                function run(): integer
                    local x: integer
                    case p.make()
                    when first() then x = 1
                    when second() then x = 2
                    else local ignored = 0
                    end
                    return x
                end
            ]])
            dso_runs("assert(consumer.run() == 1)")
            dso_replace([[
                union Choice local hidden(); first(); second() end
                function make(): Choice return Choice.hidden() end
            ]], image_reject)
            dso_rejects("Choice")

            serial = serial + 1
            local image_accept = dso_fixture([[
                union Choice first(); second() end
                function make(): Choice return Choice.first() end
            ]], [[
                local p = import "da463_provider"
                function run(): integer
                    local x: integer
                    case p.make()
                    when first() then x = 1
                    when second() then x = 2
                    else x = 99
                    end
                    return x
                end
            ]])
            dso_runs("assert(consumer.run() == 1)")
            dso_replace([[
                union Choice local hidden(); first(); second() end
                function make(): Choice return Choice.hidden() end
            ]], image_accept)
            dso_runs("assert(consumer.run() == 99)")
        end)

        it("accepts private variant additions when an exhaustive case only assigns arm-local uninitialized vars", function()
            local image = dso_fixture([[
                union Choice only() end
                function make(): Choice return Choice.only() end
            ]], [[
                local p = import "da463_provider"
                local function consume(n: integer) end
                function run(): integer
                    case p.make()
                    when only() then
                        local t: integer
                        t = 1
                        consume(t)
                    end
                    return 0
                end
            ]])
            dso_runs("assert(consumer.run() == 0)")
            dso_replace([[
                union Choice local hidden(); only() end
                function make(): Choice return Choice.hidden() end
            ]], image)
            dso_runs("assert(consumer.run() == 0)")
        end)
    end)
end)
