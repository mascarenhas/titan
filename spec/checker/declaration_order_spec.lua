local h = require "spec.support.helpers"

local run_checker = h.run_checker
local run_checker_modules = h.run_checker_modules
local check_errs = h.check_errs

local function assert_check(source)
    local ok, err = run_checker(source)
    assert.truthy(ok, err)
end

local function assert_error(pattern, source)
    local ok, err = run_checker(source)
    assert.falsy(ok)
    assert.match(pattern, err)
    return err
end

describe("top-level declaration order", function()
    it("predeclares records, constructors, functions, and methods", function()
        assert_check([[
            local origin = Point.new { y = 2, x = 1 }
            local unit: Point = { x = 1, y = 1 }

            function Point.scaled(n: integer): Point
                return Point.new(n * 2, n * 3)
            end

            function Point:sum(): integer
                return self.x + self.y
            end

            record Point
                x: integer
                y: integer
            end

            function answer(): integer
                return origin:sum() + unit:sum() + Point.scaled(4):sum()
            end
        ]])
    end)

    it("uses the complete forward constructor signature", function()
        assert_error("types in argument 2 of call to function 'Point%.new' do not match, expected integer but found nil", [[
            local bad = Point.new(1)

            record Point
                x: integer
                y: integer
            end
        ]])
    end)

    it("lets signatures use an import written later", function()
        local ok, err = run_checker_modules({
            dep = [[
                record Point x: integer end
            ]],
            main = [[
                function read(point: dep.Point): integer
                    return point.x
                end

                record Holder
                    point: dep.Point
                end

                local dep = import "dep"
            ]],
        }, "main")
        assert.truthy(ok, err)
    end)

    it("keeps imports sequential for module-variable initializers", function()
        local ok, err = run_checker_modules({
            dep = [[
                record Point x: integer end
            ]],
            main = [[
                local point = dep.Point.new(1)
                local dep = import "dep"
            ]],
        }, "main")
        assert.falsy(ok)
        assert.match("variable 'dep' not declared", err)

        ok, err = run_checker_modules({
            dep = [[
                record Point x: integer end
            ]],
            main = [[
                local point: dep.Point? = nil
                local dep = import "dep"
            ]],
        }, "main")
        assert.falsy(ok)
        assert.match("module 'dep' referenced by type not found", err)
    end)

    it("lets qualified aliases use an import written later", function()
        local ok, err = run_checker_modules({
            dep = [[
                record Point x: integer end
            ]],
            main = [[
                type Point = dep.Point
                function read(point: Point): integer
                    return point.x
                end
                local dep = import "dep"
            ]],
        }, "main")
        assert.truthy(ok, err)
    end)

    it("keeps module variables sequential inside lambda initializers",
       function()
        assert_check([[
            local earlier = 1
            local read = function(): integer
                return earlier
            end
        ]])

        assert_error("variable 'later' not declared", [[
            local read = function(): integer
                return later
            end
            local later = 1
        ]])
    end)

    it("still rejects a record member whose owner is absent or not a record",
       function()
        assert_error("record referenced by method declaration 'Missing:get' does not exist", [[
            function Missing:get(): integer
                return 0
            end
        ]])

        assert_error("member referenced by record function declaration 'NotRecord.make' is not a record", [[
            function NotRecord.make(): integer
                return 0
            end
            local NotRecord = 1
        ]])
    end)

    it("rejects a reserved non-module in a qualified type cleanly", function()
        assert_error("module 'NotModule' referenced by type not found", [[
            function read(item: NotModule.Item): integer
                return 0
            end
            local NotModule = 1
        ]])
    end)

    it("checks forward record member conflicts", function()
        assert_error("cannot declare method 'Box:make' as field 'make' exists in record 'Box'", [[
            function Box:make()
            end
            record Box
                make: integer
            end
        ]])

        assert_error("redeclaration of record function 'Box%.new'", [[
            function Box.new(): Box
                return { n = 1 }
            end
            function Box.new(): Box
                return { n = 2 }
            end
            record Box
                n: integer
            end
        ]])
    end)

    it("reports only the written duplicate record", function()
        local errs = check_errs([[
            record Box
                x: integer
            end
            record Box
                y: string
            end
            local box = Box.new(1)
        ]])
        assert.equal(1, #errs)
        assert.match("duplicate declaration for Box, previous one at", errs[1])
    end)

    it("does not let an ignored record block its type alias", function()
        local errs = check_errs([[
            function Box(): integer
                return 1
            end
            type Box = integer
            record Box end
        ]])
        assert.equal(1, #errs)
        assert.match("duplicate declaration for Box, previous one at", errs[1])
    end)

    it("predeclares records but not later module variables", function()
        local err = assert_error("variable 'seed' not declared", [[
            local box = Box.new(seed)
            record Box
                n: integer
            end
            local seed = 1
        ]])
        assert.falsy(err:find("variable 'Box' not declared", 1, true))

        assert_error("variable 'current' not declared", [[
            local current = current
        ]])
    end)

    it("validates forward module-variable record annotations", function()
        assert_check([[
            local current: Runtime? = nil
            local record Runtime generation: integer end
        ]])

        assert_error("invalid type 'test%.Missing'", [[
            local current: Missing? = nil
        ]])
    end)
end)

describe("module initializer dependencies (typechecker)", function()
    it("accepts foreign constants, values, and calls for mutable and const slots",
       function()
        assert_check([[
            foreign import "limits.h"
            foreign import "stdlib.h"
            local maximum: integer = ffi.LLONG_MAX as integer
            const native_maximum = ffi.INT_MAX
            const magnitude: integer = ffi.abs(-7)
            const layout = foreign int.sizeof + foreign int.alignof
            local values = {ffi.abs(-1) as integer, ffi.INT_MAX as integer}
            foreign import "spec/fixtures/module_initializers.h"
            const enumeration: integer = ffi.INITIALIZER_ENUM
            local macro: integer = ffi.INITIALIZER_MACRO
            const foreign_value: integer = ffi.initializer_value
            local field: integer = ffi.initializer_object.number
            const element: integer = ffi.initializer_array[1]
            local indirect: integer = ffi.initializer_pointer(3)
            local pointer = ffi.initializer_pointer
            local owned = foreign int.new_array(ffi.initializer_count())
        ]])
    end)

    it("does not mistake the foreign namespace for a module named ffi", function()
        local ok, err = run_checker_modules({
            ffi = [[
                foreign import "stdlib.h"
                const magnitude: integer = ffi.abs(-7)
            ]],
        }, "ffi")
        assert.truthy(ok, err)
    end)

    it("accepts imported values, calls, aliases, methods, and bound methods",
       function()
        local ok, err = run_checker_modules({
            dep = [[
                const seed = 4
                record Box number: integer end
                type Alias = Box
                function Box.new(number: integer): Box
                    return {number = number}
                end
                function Box:read(): integer return self.number end
                function make(): Box return Box.new(seed) end
                function twice(number: integer): integer return number * 2 end
            ]],
            main = [[
                local dep = import "dep"
                type Alias = dep.Alias
                const seed = dep.seed
                local direct = dep.twice(dep.seed)
                const called = (dep.twice(3))
                const spread = dep.twice(...{3})
                local callable = dep.twice
                local box = dep.make()
                const custom = Alias(5)
                const member = dep.make().number
                local method = dep.make():read()
                const bound = dep.make():read
                local array = {dep.seed, dep.twice(3)}
                const indexed: integer = ({dep.twice(4)})[1]
                local map: {integer: integer} = {[dep.twice(1)] = dep.seed}
                const cast = dep.twice(2) as float
                local test = dep.make() is dep.Box
            ]],
        }, "main")
        assert.truthy(ok, err)
    end)

    it("preserves whole lambdas through implicit coercions and parentheses",
       function()
        assert_check([[
            local seed = 4
            local read = (function(): integer return seed end)
            const optional: (function(): integer)? =
                function(): integer return seed end
            local erased: value = function(): integer return seed end
            local adjusted: function(integer, integer): integer =
                function(number: integer): integer return number + seed end
        ]])
    end)

    it("preserves generated record and union construction through aliases",
       function()
        assert_check([[
            type Alias = Box
            const box = Alias {number = 4}
            local nested: {Box} = {Box(1), Alias.new(2)}
            record Box number: integer end
            union Result
                Some(number: integer)
                None()
            end
            type Choice = Result
            const present = Choice.Some(3)
            local absent = Result.None()
        ]])
    end)

    it("stores own bound methods and Interface implementations without invoking them",
       function()
        assert_check([[
            local seed: integer?
            record Box number: integer end
            type Alias = Box
            function Box:read(): integer return seed end
            union Choice Some() end
            function Choice:read(): integer return seed end
            const bare = Alias(8)
            const stored_union = Choice.Some()
            interface Reader function read(): integer end
            const bound = Alias(1):read
            const implicit: Reader = Box(2)
            const explicit = Box(3) as Reader
            const abstract_bound = (Box(4) as Reader):read
            local methods = {Alias(5):read}
            local readers: {Reader} = {Box(6)}
            const erased = (Box(7):read) as value
        ]])
    end)

    local stored_lambdas = {
        {"an Array", "{function(): integer return seed end}"},
        {"a Map value", '{["callback"] = function(): integer return seed end}'},
        {"a written cast", "(function(): integer return seed end) as value"},
        {"an operator", "true and function(): integer return seed end"},
        {"a generated record", "Holder(function(): integer return seed end)"},
        {"a named generated record", "Holder {callback = function(): integer return seed end}"},
        {"a generated union", "Choice.Some(function(): integer return seed end)"},
        {"a spread", "{...{function(): integer return seed end}}"},
        {"a constructor spread", "Holder(...{function(): integer return seed end})"},
        {"a C allocation count", "foreign int.new_array(#{function(): integer return seed end})"},
    }
    for _, case in ipairs(stored_lambdas) do
        it("accepts a stored lambda in " .. case[1], function()
            assert_check([[
                local seed: integer?
                record Holder callback: function(): integer end
                union Choice Some(function(): integer) end
                local stored = ]] .. case[2])
        end)
    end

    local dependencies = {
        {"an earlier variable", [[local bad = seed]]},
        {"a const variable from a mutable initializer", [[local bad = fixed]]},
        {"a nested variable", [[local bad = {seed + 1}]]},
        {"a map key", [[local bad: {integer: integer} = {[seed] = 1}]]},
        {"a cast operand", [[local bad = seed as float]]},
        {"a type-test operand", [[local bad = seed is integer]]},
        {"an indexed container", "local bad: integer = values[1]"},
        {"an index expression", "local bad: integer = ({1, 2})[seed]"},
        {"a function call", [[local bad = own()]]},
        {"a function value", [[const bad = own]]},
        {"a function inside a container", [[local bad = {own}]]},
        {"a generated constructor value", [[local bad = Box.new]]},
        {"a static call", [[local bad = Box.make()]]},
        {"an aliased static call", [[local bad = Alias.make()]]},
        {"an aliased static reference", [[local bad = Alias.make]]},
        {"a method call", [[local bad = Box(1):read()]]},
        {"a constructor argument", [[local bad = Box(seed)]]},
        {"a named constructor argument", [[local bad = Box {number = seed}]]},
        {"a foreign-call argument", [[local bad = ffi.abs(seed)]]},
        {"a spread subject", "local bad = {...values}"},
        {"a spread lower bound", "local bad = {...{1, 2}[seed, 2]}"},
        {"an adjusted spread upper bound", "local bad = (...{1, 2}[1, seed])"},
        {"a source foreign call", [[local bad = own_foreign()]]},
        {"a source foreign pointer", [[local bad = own_foreign as foreign function(): int]]},
    }
    for _, case in ipairs(dependencies) do
        it("rejects " .. case[1] .. " from its own module", function()
            assert_error("module variable initializer cannot reference", [[
                foreign import "stdlib.h"
                local seed = 1
                const fixed = 2
                local values = {1, 2}
                record Box number: integer end
                type Alias = Box
                function own(): integer return seed end
                local foreign function own_foreign(): int return 1 end
                function Box.make(): Box return {number = seed} end
                function Box:read(): integer return self.number end
            ]] .. case[2])
        end)
    end

    for _, expression in ipairs({"Box(1)", "Box.new(1)", "Alias(1)",
                                 "Alias.new {number = 1}"}) do
        it("rejects an own custom constructor through " .. expression,
           function()
            assert_error("module variable initializer cannot reference", [[
                record Box number: integer end
                type Alias = Box
                function Box.new(number: integer): Box
                    return {number = number}
                end
                local bad = ]] .. expression)
        end)
    end

    local exposed_lambdas = {
        {"a call argument", "dep.apply(function(): integer return 1 end)"},
        {"a surplus argument", "dep.zero(function(): integer return 1 end)"},
        {"a spread subject", "dep.zero(...{function(): integer return 1 end})"},
        {"a named argument", "dep.apply {callback = function(): integer return 1 end}"},
        {"an Array argument", "dep.zero({function(): integer return 1 end})"},
        {"a Map argument", 'dep.zero({["callback"] = function(): integer return 1 end})'},
        {"a cast argument", "dep.zero((function(): integer return 1 end) as value)"},
        {"an operator argument", "dep.zero(true and function(): integer return 1 end)"},
        {"a generated-record argument", "dep.zero(Holder(function(): integer return 1 end))"},
        {"a named generated-record argument", "dep.zero(Holder {callback = function(): integer return 1 end})"},
        {"a generated-union argument", "dep.zero(Choice.Some(function(): integer return 1 end))"},
        {"a nested constructor spread", "dep.zero(Holder(...{function(): integer return 1 end}))"},
        {"a C allocation count argument", "dep.zero(foreign int.new_array(#{function(): integer return 1 end}))"},
        {"an immediate callee", "(function(): integer return 1 end)()"},
        {"a cast callee", "((function(): integer return 1 end) as function(): integer)()"},
        {"an operator callee", "(true and function(): integer return 1 end)()"},
        {"an indexed callee", "({function(): integer return 1 end})[1]()"},
        {"a generated-record callee", "Holder(function(): integer return 1 end).callback()"},
        {"a spread callee", "({...{function(): integer return 1 end}})[1]()"},
    }
    for _, case in ipairs(exposed_lambdas) do
        it("rejects a call-exposed lambda in " .. case[1], function()
            local ok, err = run_checker_modules({
                dep = [[
                    function apply(callback: function(): integer): integer
                        return callback()
                    end
                    function zero(): integer return 0 end
                ]],
                main = [[
                    local dep = import "dep"
                    record Holder callback: function(): integer end
                    union Choice Some(function(): integer) end
                    local bad = ]] .. case[2],
            }, "main")
            assert.falsy(ok)
            assert.match("module variable initializer cannot expose an anonymous function to a call",
                err)
        end)
    end

    it("checks own references in imported-call arguments and discarded extras",
       function()
        for _, expression in ipairs({
            "dep.take(seed)",
            "dep.take {number = seed}",
            "dep.zero(seed)",
            "dep.take(1, own)",
            "dep.make():take(seed)",
            "dep.take(1, ...values)",
        }) do
            local ok, err = run_checker_modules({
                dep = [[
                    record Box number: integer end
                    function take(number: integer): integer return number end
                    function zero(): integer return 0 end
                    function make(): Box return Box(1) end
                    function Box:take(number: integer): integer return number end
                ]],
                main = [[
                    local dep = import "dep"
                    local seed = 1
                    local values = {1}
                    function own(): integer return seed end
                    local bad = ]] .. expression,
            }, "main")
            assert.falsy(ok)
            assert.match("module variable initializer cannot reference", err)
        end
    end)

    it("rejects own implementations exposed through Interface call arguments", function()
        for _, expression in ipairs({
            "dep.read(Box(1))",
            "dep.read {reader = Box(1)}",
            "dep.read_holder({reader = Box(1)})",
            "dep.read_many(Box(1))",
            "dep.read_many(...{Box(1)})",
        }) do
            local ok, err = run_checker_modules({
                dep = [[
                    interface Reader function read(): integer end
                    record Holder const reader: Reader end
                    function read(reader: Reader): integer return reader:read() end
                    function read_holder(holder: Holder): integer
                        return holder.reader:read()
                    end
                    function read_many(...: Reader): integer return ...[1]:read() end
                ]],
                main = [[
                    local dep = import "dep"
                    record Box number: integer end
                    function Box:read(): integer return self.number end
                    local bad = ]] .. expression,
            }, "main")
            assert.falsy(ok)
            assert.match("module variable initializer cannot reference", err)
        end
    end)

    local exposed_methods = {
        "dep.ignore(Box(1))",
        "dep.ignore({Box(1)})",
        "dep.ignore(Box(1) as value)",
        "dep.ignore(Choice.Some())",
        "dep.ignore(Box(1):read)",
        "dep.ignore({Box(1):read})",
        "dep.ignore((true and Box(1):read) as value)",
        "dep.ignore(Holder(Box(1):read))",
        "dep.ignore(Holder {callback = Box(1):read})",
        "dep.ignore(Holder(...{Box(1):read}))",
        "dep.ignore((Box(1) as Reader):read)",
        "dep.ignore(ReaderHolder(Box(1)))",
        "(Box(1):read)()",
        "((Box(1):read) as function(): integer)()",
        "(true and Box(1):read)()",
        "({Box(1):read})[1]()",
        "Holder(Box(1):read).callback()",
        "(Box(1) as Reader):read()",
        "((Box(1) as Reader):read)()",
        "(Box(1) as dep.Reader):read()",
        "((Box(1) as dep.Reader):read)()",
    }
    for _, expression in ipairs(exposed_methods) do
        it("rejects a call-exposed own implementation in " .. expression,
           function()
            local ok, err = run_checker_modules({
                dep = [[
                    interface Reader function read(): integer end
                    function ignore(item: value): integer return 0 end
                ]],
                main = [[
                    local dep = import "dep"
                    local seed: integer?
                    interface Reader function read(): integer end
                    record Box number: integer end
                    function Box:read(): integer return seed end
                    union Choice Some() end
                    function Choice:read(): integer return seed end
                    record Holder callback: function(): integer end
                    record ReaderHolder reader: Reader end
                    local bad = ]] .. expression,
            }, "main")
            assert.falsy(ok)
            assert.match("module variable initializer cannot reference", err)
        end)
    end

    it("keeps imported concrete methods safe through an own Interface", function()
        local ok, err = run_checker_modules({
            dep = [[
                record Box number: integer end
                function Box:read(): integer return self.number end
            ]],
            main = [[
                local dep = import "dep"
                interface Reader function read(): integer end
                const reader: Reader = dep.Box(7)
                const bound = (dep.Box(8) as Reader):read
                const dispatched = (dep.Box(9) as Reader):read()
                const called = ((dep.Box(10) as Reader):read)()
            ]],
        }, "main")
        assert.truthy(ok, err)
    end)

    it("does not treat an Interface satisfaction test as method capture", function()
        local ok, err = run_checker_modules({
            dep = [[interface Reader function read(): integer end]],
            main = [[
                local dep = import "dep"
                local seed = 1
                record Box number: integer end
                function Box:read(): integer return seed end
                const satisfies = Box(1) is dep.Reader
            ]],
        }, "main")
        assert.truthy(ok, err)
    end)

    it("preserves source-only visibility in imported initializer expressions",
       function()
        local modules = {
            dep = [[
                local const secret = 7
                local function read(): integer return secret end
            ]],
            main = [[
                local dep = import "dep.titan"
                const visible = dep.read() + dep.secret
            ]],
        }
        local ok, err = run_checker_modules(modules, "main", {interface = "source"})
        assert.truthy(ok, err)
        modules.main = [[
            local dep = import "dep"
            const hidden = dep.read() + dep.secret
        ]]
        ok, err = run_checker_modules(modules, "main", {interface = "source"})
        assert.falsy(ok)
        assert.match("member 'read' not found", err)
        assert.match("member 'secret' not found", err)
    end)

    describe("sequential same-module const reads", function()
        it("accepts chains, diamond DAGs, M.name, keyword members, and constructors", function()
            assert_check([[
                record Box
                    n: integer
                end
                union Choice
                    item(integer)
                end
                const base = 10
                local const half = base // 2
                const end = 2
                const via_m = M.base + M.half + M.end * 2
                const diamond = base + half + via_m
                const arr: const {integer} = { base, half, diamond }
                const map: {string: integer} = { ["k"] = M.end }
                const imap: {integer: integer} = { [1] = M.end }
                const looked_up: integer = map["k"]
                const same_map = map == map
                const map_len = #imap
                const boxed: M.Box = M.Box(diamond)
                const unboxed = boxed.n
                const tagged = Choice.item(unboxed)
            ]])
        end)

        it("preserves M when declared as a type alias or import", function()
            assert_check([[
                record Box
                    n: integer
                end
                type M = Box
                const a = M.new(1)
                const b = M(2)
            ]])

            local ok, err = run_checker_modules({
                dep = [[ const answer = 7 ]],
                main = [[
                    local M = import "dep"
                    const value = M.answer
                ]],
            }, "main")
            assert.truthy(ok, err)

            ok, err = run_checker_modules({
                dep = [[ const answer = 7 ]],
                main = [[
                    const early = 1
                    const bad = M.early
                    local M = import "dep"
                ]],
            }, "main")
            assert.falsy(ok)
            assert.match("variable 'M' not declared", err)
        end)

        it("rejects self, forward, initializer-less const, mutable, and bare M references", function()
            assert_error("variable 'self_ref' not declared", [[
                const self_ref = self_ref
            ]])
            assert_error("variable 'self_ref' not declared", [[
                const self_ref = M.self_ref
            ]])
            assert_error("variable 'later' not declared", [[
                const first = later
                const later = 1
            ]])
            assert_error("variable 'later' not declared", [[
                const first = M.later
                const later = 1
            ]])
            assert_error("module variable initializer cannot reference", [[
                const deferred: integer?
                const bad = deferred
            ]])
            assert_error("module variable initializer cannot reference", [[
                const deferred: integer?
                const bad = M.deferred
            ]])
            assert_error("module variable initializer cannot reference", [[
                local mutable = 1
                const bad = mutable
            ]])
            assert_error("module variable initializer cannot reference", [[
                local mutable = 1
                const bad = M.mutable
            ]])
            assert_error("module variable initializer cannot reference", [[
                const fixed = 2
                local bad = M.fixed
            ]])
            assert_error("variable 'M' not declared", [[
                const bad = M
            ]])
        end)

        it("propagates call-exposure provenance across const chains in O(1)", function()
            assert_check([[
                record Box
                    n: integer
                end
                function Box:read(): integer return self.n end
                function later(): integer return 1 end
                const fn1 = function(): integer return later() end
                const fn2 = fn1
                const arr = { fn2 }
                const bound1 = Box(1):read
                const bound2 = bound1
                const opt_box: Box? = Box(2)
                const opt_box2 = opt_box
                const scalar_num = Box(3).n
            ]])

            local dep_mod = [[
                record Holder
                    cb: function(): integer
                end
                function apply(f: function(): integer): integer return f() end
                function touch(v: value): integer return 1 end
                function keep(n: integer): integer return n end
            ]]

            -- Scalar projection clears carried callable provenance.
            local ok, err = run_checker_modules({
                dep = dep_mod,
                main = [[
                    local dep = import "dep"
                    record Box n: integer end
                    function Box:read(): integer return self.n end
                    const b = Box(5)
                    const n = b.n
                    const ok = dep.keep(n)
                ]],
            }, "main")
            assert.truthy(ok, err)

            -- Direct and indirect exposure of carried lambda.
            local lambda_cases = {
                [[ const bad = fn2() ]],
                [[ const bad = dep.apply(fn2) ]],
                [[ const bad = dep.touch(arr) ]],
                [[ const bad = #cb_imap ]],
                [[ const bad = cb_map["f"] ]],
                [[ const bad = cb_map == cb_map ]],
                [[ const bad = {...cb_imap} ]],
            }
            for _, tail in ipairs(lambda_cases) do
                ok, err = run_checker_modules({
                    dep = dep_mod,
                    main = [[
                        local dep = import "dep"
                        function later(): integer return 1 end
                        const fn1 = function(): integer return later() end
                        const fn2 = fn1
                        const arr = { fn2 }
                        const cb_map: {string: function(): integer} = { ["f"] = fn2 }
                        const cb_imap: {integer: function(): integer} = { [1] = fn2 }
                    ]] .. tail,
                }, "main")
                assert.falsy(ok, tail)
                assert.match("cannot expose an anonymous function to a call", err)
            end

            -- Exposure of carried own method-bearing nominal (including Option) and bound method.
            local method_cases = {
                [[ const bad = dep.touch(bound2) ]],
                [[ const bad = dep.touch(box2) ]],
                [[ const bad = dep.touch(opt_box2) ]],
                [[ const bad = box_map["b"] ]],
            }
            for _, tail in ipairs(method_cases) do
                ok, err = run_checker_modules({
                    dep = dep_mod,
                    main = [[
                        local dep = import "dep"
                        record Box n: integer end
                        function Box:read(): integer return self.n end
                        const bound1 = Box(1):read
                        const bound2 = bound1
                        const box1 = Box(2)
                        const box2 = box1
                        const opt_box: Box? = box1
                        const opt_box2 = opt_box
                        const box_map: {string: Box} = { ["b"] = box2 }
                    ]] .. tail,
                }, "main")
                assert.falsy(ok, tail)
                assert.match("module variable initializer cannot reference", err)
            end

            -- Imported generated default constructor stores carried lambda -> stamps binary obligation.
            local ok_holder, err_holder, imported_holder = run_checker_modules({
                dep = dep_mod,
                main = [[
                    local dep = import "dep"
                    function later(): integer return 1 end
                    const fn1 = function(): integer return later() end
                    const fn2 = fn1
                    const holder = dep.Holder(fn2)
                ]],
            }, "main")
            assert.truthy(ok_holder, err_holder)
            local holder_node
            for _, node in ipairs(imported_holder.main.ast) do
                if node._tag == "Ast.TopLevelVar" and node.decl.name == "holder" then
                    holder_node = node
                end
            end
            assert.truthy(holder_node and holder_node.value._binary_initializer_constructor)
            assert.is_true(imported_holder.main.ast._binary_usage.dep.records.Holder.literal)

            -- Nil-only Option const over an own method-bearing nominal carries no callable.
            local ok_nil_opt, err_nil_opt, imported_nil_opt = run_checker_modules({
                dep = [[
                    record ValueHolder item: value end
                    function touch(v: value): integer return 1 end
                ]],
                main = [[
                    local dep = import "dep"
                    record Box n: integer end
                    function Box:read(): integer return self.n end
                    const empty: Box? = nil
                    const kept = dep.ValueHolder(empty)
                    const touched = dep.touch(empty)
                ]],
            }, "main")
            assert.truthy(ok_nil_opt, err_nil_opt)
            assert.is_nil(imported_nil_opt.main.ast._binary_usage.dep.records.ValueHolder.literal)
        end)
    end)
end)

describe("initializer implicit user-code dispatch", function()
    local provider = [[
        registry: {value: value} = {}
        integers: {integer: value} = {}
        maybe_registry: ({value: value})? = ({} as {value: value})
        maybe_integers: ({integer: value})? = ({} as {integer: value})
        dynamic: value = ({} as {value: value})
        callable: value = ({} as {value: value})
        flag = false
        record Scalar number: integer end
        record Holder callback: function(): integer end
        function consume(number: integer): integer return number end
    ]]
    local declarations = [[
        local dep = import "implicit_provider"
        local seed: integer?
        record Box number: integer end
        function Box:read(): integer return seed end
        interface Reader function read(): integer end
    ]]
    local fn = "function(): integer return seed end"
    local own_map = '({["k"] = Box(1):read} as {value: value})'
    local selected_map =
        "((dep.flag and ({[1] = Box(1):read} as {integer: value})) or dep.integers)"
    local selected_optional_map =
        "((dep.flag and (({[1] = Box(1):read} as {integer: value}) " ..
        "as ({integer: value})?)) or dep.maybe_integers)"
    local unsafe = {
        {"a lambda Map key", "dep.registry[" .. fn .. "]"},
        {"a bound-method Map key", "dep.registry[Box(1):read]"},
        {"an Option-forced Map key", "dep.maybe_registry[Box(1):read]"},
        {"a latent nominal Map key", "dep.registry[Box(1)]"},
        {"an Interface Map key", "dep.registry[Box(1) as Reader]"},
        {"a nested Map key", 'dep.registry[{["callback"] = ' .. fn .. "}]"},
        {"a generated-constructor Map key", "dep.registry[dep.Holder(" .. fn .. ")]"},
        {"an adjusted spread Map key", "dep.registry[(...{" .. fn .. "})]"},
        {"Map/Map equality", "dep.registry == " .. own_map},
        {"Map/Map inequality", "dep.registry ~= " .. own_map},
        {"right-hand Map equality", own_map .. " == dep.registry"},
        {"Map/value comparison adjustment", "dep.registry == (" .. own_map .. " as value)"},
        {"value/Map comparison adjustment", "(" .. own_map .. " as value) == dep.registry"},
        {"an imported value Map comparison", "dep.dynamic == " .. own_map},
        {"a constructor argument computation", "dep.Scalar(dep.registry[Box(1):read] as integer)"},
        {"a discarded constructor computation", "dep.Scalar(1, dep.registry[Box(1):read])"},
        {"a named constructor computation", "dep.Holder {callback = dep.registry[Box(1):read]}"},
        {"a container computation", "{dep.registry[Box(1):read]}"},
        {"a potentially metatable-bearing length receiver", "#" .. selected_map},
        {"an open Map-spread receiver", "{..." .. selected_map .. "}"},
        {"a finite Map-spread receiver", "dep.Scalar(..." .. selected_map .. ")"},
        {"a ranged Map-spread receiver", "{..." .. selected_map .. "[1, 1]}"},
        {"an Option-forced length receiver", "#" .. selected_optional_map},
        {"an Option-forced open Map-spread receiver", "{..." .. selected_optional_map .. "}"},
        {"an Option-forced finite Map-spread receiver", "dep.Scalar(..." .. selected_optional_map .. ")"},
        {"an Option-forced ranged Map-spread receiver", "{..." .. selected_optional_map .. "[1, 1]}"},
        {"a spread-bound computation",
            "{...dep.integers[1, dep.registry[Box(1):read] as integer]}"},
        {"an imported __call argument",
            "(dep.callable as function(value): integer)(Box(1):read)"},
        {"a real call's discarded lambda", "dep.consume(1, " .. fn .. ")"},
        {"a real call's discarded Array-spread callback", "dep.consume(1, ...{" .. fn .. "})"},
        {"a real call's discarded Map-spread callback", "dep.consume(1, ...{[1] = " .. fn .. "})"},
    }
    for _, case in ipairs(unsafe) do
        it("rejects implicit exposure through " .. case[1], function()
            local ok, err = run_checker_modules({
                implicit_provider = provider,
                main = declarations .. "\nlocal result = " .. case[2],
            }, "main")
            assert.falsy(ok)
            assert.match("module variable initializer cannot", err)
            local count = 0
            for _ in err:gmatch("[^\n]+") do count = count + 1 end
            assert.equal(1, count, err)
        end)
    end

    local fresh_map = '({["k"] = ' .. fn .. "} as {value: value})"
    local integer_map = "({[1] = " .. fn .. "} as {integer: value})"
    local optional_map = "(" .. fresh_map .. " as ({value: value})?)"
    local floor = {
        {"fresh Map equality", fresh_map .. " == " .. fresh_map},
        {"fresh Map inequality", fresh_map .. " ~= " .. fresh_map},
        {"boxed fresh Map equality", fresh_map .. " == (" .. fresh_map .. " as value)"},
        {"fresh optional Map equality", optional_map .. " == " .. optional_map},
        {"fresh Option/Map equality", optional_map .. " == " .. fresh_map},
        {"fresh Map equality through and", "(true and " .. fresh_map .. ") == " .. fresh_map},
        {"fresh Map equality through or", "(nil or " .. fresh_map .. ") == " .. fresh_map},
        {"fresh integer-Map length", "#" .. integer_map},
        {"fresh integer-Map length through casts",
            "#((" .. integer_map .. " as value) as {integer: value})"},
        {"fresh integer-Map length through selection", "#(nil or " .. integer_map .. ")"},
        {"fresh Array length", "#{" .. fn .. "}"},
        {"raw value equality", "(" .. fresh_map .. " as value) == (" .. fresh_map .. " as value)"},
        {"a callable view of a fresh Map",
            fresh_map .. " == (((" .. fresh_map .. " as value) as function(): integer) as value)"},
    }
    for _, case in ipairs(floor) do
        it("preserves the baseline non-dispatch floor for " .. case[1], function()
            assert_check("local seed: integer?\nlocal result = " .. case[2])
        end)
    end

    it("keeps imported raw value equality and callback-free metamethod operands legal",
       function()
        local ok, err = run_checker_modules({
            implicit_provider = provider,
            main = declarations .. [[
                local index: integer = dep.registry["answer"]
                local length = #dep.integers
                local optional_index: integer = dep.maybe_registry["answer"]
                local optional_length = #dep.maybe_integers
                local optional_spread = {...dep.maybe_integers}
                local called = (dep.callable as function(integer): integer)(41)
                local raw = dep.dynamic ==
                    ({["k"] = Box(1):read} as value)
                local optional_raw = dep.maybe_registry ==
                    ({["k"] = Box(1):read} as {value: value})
                local options_raw = dep.maybe_registry ==
                    (({["k"] = Box(1):read} as {value: value}) as ({value: value})?)
                local fresh = ({["k"] = Box(1):read} as {value: value})[
                    function(): integer return seed end]
            ]],
        }, "main")
        assert.truthy(ok, err)
    end)

    it("does not invent Lua operators for unsupported checked operand types", function()
        assert_error("relational expression with two", [[
            local result = {["k"] = 1} < {["k"] = 2}
        ]])
        assert_error("instead of a number", [[
            local result = {["k"] = 1} + {["k"] = 2}
        ]])
        assert_error("cannot concatenate", [[
            local result = {["k"] = 1} .. {["k"] = 2}
        ]])
    end)
end)
