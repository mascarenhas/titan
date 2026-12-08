local foreigntypes = require "titan-compiler.foreigntypes"
local symtab = require "titan-compiler.symtab"
local types = require "titan-compiler.types"
local cdefines = require "c-parser.cdefines"
local csemantics = require "titan-compiler.csemantics"
local cdriver = require "c-parser.cdriver"
local cpp = require "c-parser.cpp"
local driver = require "titan-compiler.driver"
local foreigncache = require "titan-compiler.foreigncache"
local lfs = require "lfs"
local temporary = require "spec.support.temporary"
local cdeclarator = require "titan-compiler.cdeclarator"
local compiler_io = require "titan-compiler.io"
local ffiheaders = require "titan-compiler.ffiheaders"

local function target_profile(with_int128, overrides)
    local macros = {
        __CHAR_BIT__ = "8",
        __CHAR_UNSIGNED__ = "1",
        __SIZEOF_BOOL__ = "1",
        __SIZEOF_SHORT__ = "2",
        __SIZEOF_INT__ = "4",
        __SIZEOF_LONG__ = "8",
        __SIZEOF_LONG_LONG__ = "8",
        __SIZEOF_FLOAT__ = "4",
        __SIZEOF_DOUBLE__ = "8",
        __SIZEOF_LONG_DOUBLE__ = "16",
        __SCHAR_MAX__ = "127",
        __SHRT_MAX__ = "32767",
        __INT_MAX__ = "2147483647",
        __LONG_MAX__ = "9223372036854775807L",
        __LONG_LONG_MAX__ = "9223372036854775807LL",
    }
    if with_int128 then macros.__SIZEOF_INT128__ = "16" end
    local minima = {
        ["signed char"] = "-128",
        short = "-32768",
        int = "-2147483648",
        long = "-9223372036854775808",
        ["long long"] = "-9223372036854775808",
    }
    for name, value in pairs(overrides and overrides.macros or {}) do
        macros[name] = value
    end
    for name, value in pairs(overrides and overrides.signed_minima or {}) do
        minima[name] = value
    end
    return assert(csemantics.build_profile({
        macros = macros,
        lua_integer = "long long",
        lua_number = "double",
        size_t = "unsigned long",
        ptrdiff_t = "long",
        signed_minima = minima,
    }))
end

describe("foreign C type conversion", function()
    it("keeps checker annotations private when parsed declarations are shared", function()
        local cpp = require "c-parser.cpp"
        local raw_struct = {
            type = "struct", fields = { { name = "value", type = { "int" } } },
        }
        local raw_enum = { type = "enum", values = { { name = "ANSWER", value = "42" } } }
        local raw = { raw_struct, raw_enum }
        local before = cpp.clone_graph(raw)
        local first, second = symtab.new(), symtab.new()
        local left = assert(foreigntypes.convert(first, raw_struct))
        local left_enum = assert(foreigntypes.convert(first, raw_enum))
        left.fields[1].name = "checker_annotation"
        left_enum.spelling = "unsigned long"
        local right = assert(foreigntypes.convert(second, raw_struct))
        local right_enum = assert(foreigntypes.convert(second, raw_enum))
        assert.not_equal(left, right)
        assert.not_equal(left_enum, right_enum)
        assert.equal("value", right.fields[1].name)
        assert.equal("int", right_enum.spelling)
        assert.equal(right, assert(foreigntypes.convert(second, raw_struct)))
        assert.equal(right_enum, assert(foreigntypes.convert(second, raw_enum)))
        assert.same(before, raw)
    end)

    it("publishes cast macros only for supported C scalar targets", function()
        local st = symtab.new()
        st.c_profile = target_profile(true)

        local integer = assert(foreigntypes.convert(st, {
            type = { "unsigned", "long" },
            _macro_cast = {},
        }))
        assert.equal("Type.CInteger", integer._tag)
        assert.equal("unsigned long", integer.spelling)

        local pointer = assert(foreigntypes.convert(st, {
            type = { "void", "*" },
            _macro_cast = {},
        }))
        assert.equal("Type.CPointer", pointer._tag)
        assert.equal("Type.CVoid", pointer.pointee._tag)

        assert.is_nil(foreigntypes.convert(st, {
            type = { "void" },
            _macro_cast = {},
        }))
        assert.is_nil(foreigntypes.convert(st, {
            type = { "int" },
            idxs = { 4 },
            _macro_cast = {},
        }))
    end)

    it("retains normalized declaration origins without tagging profiles",
    function()
        local st = symtab.new()
        st.c_profile = target_profile(true)
        local h1 = { rendered = '"/tmp/ffi-origin-one.h"' }
        local h2 = { rendered = '<ffi-origin-two.h>' }
        local alias, _, alias_declaration = foreigntypes.convert(st, {
            type = "typedef",
            name = "ffi_origin_int",
            def = { "int" },
        }, "ffi_origin_int", h1)
        assert.truthy(alias)
        st:add_foreign_type("ffi_origin_int", alias)
        assert.equal(h1, alias._c_origin_header)
        assert.is_nil(alias.target._c_origin_header)
        assert.equal(h1, alias_declaration.origin_header)

        local fn, _, declaration = foreigntypes.convert(st, {
            type = "function",
            name = "ffi_origin_call",
            params = {{
                name = "value",
                type = { "ffi_origin_int" },
                _declarator_base = { "ffi_origin_int" },
                _declarator_ops = {},
            }},
            ret = {
                type = { "int" },
                _declarator_base = { "int" },
                _declarator_ops = {},
            },
            vararg = false,
            _paramstyle = "prototype",
        }, "ffi_origin_call", h2)
        assert.truthy(fn)
        assert.equal("Type.CFunction", fn._tag)
        assert.equal(h2, fn._c_origin_header)
        assert.equal(h1, fn.params[1]._c_origin_header)
        assert.is_nil(fn.ret._c_origin_header)
        assert.equal("prototype", fn._paramstyle)
        assert.is_false(fn.vararg)
        assert.equal(h2, declaration.origin_header)
    end)

    it("canonicalizes an unqualified short int", function()
        local scope = {
            find_foreign_type = function()
                return nil
            end,
        }
        local converted, err = foreigntypes.convert(scope, {
            type = { "short", "int" },
        })

        assert.is_nil(err)
        assert.same(types.CInteger("short", true, 2, nil), converted)
    end)

    it("instantiates primitives and macro literals from the target profile",
       function()
        local st = symtab.new()
        st.c_profile = target_profile(true)

        local char = assert(foreigntypes.convert(st, {
            type = { "char" },
        }))
        assert.is_false(char.signed)
        assert.equal(8, char.bits)

        local wide = assert(foreigntypes.convert(st, {
            type = { "unsigned", "__int128" },
        }))
        assert.equal("unsigned __int128", wide.spelling)
        assert.equal(128, wide.bits)

        local registered = {}
        cdefines.register_define(
            registered, "UINT_MAX", "0xffffffffU", {})
        local uint = assert(foreigntypes.convert(
            st, registered.UINT_MAX))
        assert.equal("unsigned int", uint.spelling)
        assert.is_nil(registered.UINT_MAX._macro_evaluation)
    end)

    it("preserves array element qualifiers at the exact declarator level",
       function()
        local st = symtab.new()
        st.c_profile = target_profile(true)

        local const_array = assert(foreigntypes.convert(st, {
            type = {"const", "int", {idx = 3}},
        }))
        assert.equal("Type.CArray", const_array._tag)
        assert.same({"const"}, const_array.quals)

        local const_pointer_elements =
            assert(foreigntypes.convert(st, {
                type = {"int", "*", "const", {idx = 2}},
            }))
        assert.same({"const"}, const_pointer_elements.quals)
        assert.equal("Type.CPointer",
            const_pointer_elements.elem._tag)
        assert.same({}, const_pointer_elements.elem.quals)

        local pointers_to_const =
            assert(foreigntypes.convert(st, {
                type = {"const", "int", "*", {idx = 2}},
            }))
        assert.same({}, pointers_to_const.quals)
        assert.same({"const"}, pointers_to_const.elem.quals)
    end)

    it("retains qualifiers hidden by scalar typedef spellings", function()
        local st = symtab.new()
        st.c_profile = target_profile(true)
        local const_int = assert(foreigntypes.convert(st, {
            type = "typedef",
            name = "ffi_const_int",
            def = {"const", "int"},
        }))
        assert.equal("Type.CTypedef", const_int._tag)
        assert.same({"const"}, const_int.quals)
        assert.equal("int",
            types.resolve_c_typedef(const_int).spelling)
    end)

    it("canonicalizes every explicit signed spelling to profile keys",
       function()
        local st = symtab.new()
        st.c_profile = target_profile(true)
        local cases = {
            { expected = "int", tokens = {"signed"} },
            { expected = "int", tokens = {"signed", "int"} },
            { expected = "int", tokens = {"int", "signed"} },
            { expected = "short", tokens = {"signed", "short"} },
            { expected = "short", tokens = {"short", "signed", "int"} },
            { expected = "short", tokens = {"int", "short", "signed"} },
            { expected = "long", tokens = {"signed", "long"} },
            { expected = "long", tokens = {"long", "signed", "int"} },
            { expected = "long long",
              tokens = {"signed", "long", "long"} },
            { expected = "long long",
              tokens = {"long", "signed", "long", "int"} },
        }

        for _, case in ipairs(cases) do
            local converted, err = foreigntypes.convert(st, {
                type = case.tokens,
            })
            assert.is_nil(err)
            assert.equal(case.expected, converted.spelling,
                table.concat(case.tokens, " "))
            assert.equal(
                st.c_profile.integers[case.expected].type,
                converted)
        end
    end)

    it("does not invent an extension integer absent from the target",
       function()
        local st = symtab.new()
        st.c_profile = target_profile(false)
        local converted, err = foreigntypes.convert(st, {
            type = { "__int128" },
        })
        assert.is_nil(converted)
        assert.matches("unsupported C type", err, 1, true)
    end)

    it("keeps direct declaration names out of structural function types", function()
        local scope = {
            find_foreign_type = function()
                return nil
            end,
        }
        local function raw(paramname)
            return {
                type = "function",
                params = {{name = paramname, type = {"int"}}},
                paramnames = {paramname},
                paramnames_state = "complete",
                ret = {type = {"int"}},
                vararg = false,
            }
        end

        local left = assert(foreigntypes.convert(scope, raw("left")))
        local right = assert(foreigntypes.convert(scope, raw("right")))

        assert.truthy(types.equals(left, right))
        assert.equal(types.tostring(left), types.tostring(right))
        assert.is_nil(left.paramnames)
    end)

    it("keeps callback names out of structural C function types", function()
        local scope = {
            find_foreign_type = function()
                return nil
            end,
        }
        local function raw(paramname)
            return {
                type = "functionptr",
                name = "callback",
                params = {{name = paramname, type = {"int"}}},
                paramnames = {paramname},
                paramnames_state = "complete",
                ret = {type = {"void"}},
                vararg = false,
                pointer = {"*"},
            }
        end

        local left = assert(foreigntypes.convert(scope, raw("event")))
        local right = assert(foreigntypes.convert(scope, raw("value")))
        local left_function = types.resolve_c_typedef(left.pointee)

        assert.truthy(types.equals(left, right))
        assert.equal(types.tostring(left), types.tostring(right))
        assert.equal("Type.CFunction", left_function._tag)
        assert.is_nil(left_function.paramnames)
    end)

    it("preserves old-style metadata and forms prototype composites",
    function()
        local st = symtab.new()
        st.c_profile = target_profile(true)

        local oldstyle = assert(foreigntypes.convert(st, {
            type = "function",
            name = "ffi_legacy",
            params = {},
            ret = {
                type = {"int"},
                _declarator_base = {"int"},
                _declarator_ops = {},
            },
            vararg = false,
            _paramstyle = "oldstyle",
        }))
        local prototype = assert(foreigntypes.convert(st, {
            type = "function",
            name = "ffi_legacy",
            params = {{
                name = "value",
                type = {"int"},
                _declarator_base = {"int"},
                _declarator_ops = {},
            }},
            ret = {
                type = {"int"},
                _declarator_base = {"int"},
                _declarator_ops = {},
            },
            vararg = false,
            _paramstyle = "prototype",
        }))

        assert.equal("Type.CFunction", oldstyle._tag)
        assert.equal("oldstyle", oldstyle._paramstyle)
        assert.equal("prototype", prototype._paramstyle)
        assert.equal("conditional",
            foreigntypes.declaration_compatibility(
                oldstyle, prototype))
        local canonical =
            foreigntypes.merge_declaration_composite(
                oldstyle, prototype)
        assert.equal(oldstyle, canonical)
        assert.equal("prototype", canonical._paramstyle)
        assert.equal(1, #canonical.params)

        local reverse_oldstyle =
            assert(foreigntypes.convert(st, {
                type = "function",
                name = "ffi_legacy_reverse",
                params = {},
                ret = {
                    type = {"int"},
                    _declarator_base = {"int"},
                    _declarator_ops = {},
                },
                vararg = false,
                _paramstyle = "oldstyle",
            }))
        local reverse =
            foreigntypes.merge_declaration_composite(
                prototype, reverse_oldstyle)
        assert.equal(prototype, reverse)
        assert.equal("prototype", reverse._paramstyle)
        assert.equal(1, #reverse.params)
    end)

    it("retains parameter style through declaration array views", function()
        local st = symtab.new()
        st.c_profile = target_profile(true)
        local converted = assert(foreigntypes.convert(st, {
            type = "function",
            name = "ffi_array_callback",
            params = {{
                name = "values",
                type = {"int", "*"},
                _declarator_base = {"int"},
                _declarator_ops = {{idx = 7}, "*"},
            }},
            ret = {
                type = {"void"},
                _declarator_base = {"void"},
                _declarator_ops = {},
            },
            vararg = false,
            _paramstyle = "prototype",
        }))

        assert.equal("Type.CFunction", converted._tag)
        assert.equal("prototype", converted._paramstyle)
        assert.equal("Type.CArray",
            converted.params[1].pointee._tag)
    end)

    it("leaves compatible ordinary-declaration reuse to the checker",
    function()
        local st = symtab.new()
        st.c_profile = target_profile(true)

        local long = st.c_profile.integers.long.type
        local internal = types.CTypedef("__ffi_offset_t", long)
        local public = types.CTypedef("ffi_offset_t", internal)
        st:add_foreign_type("__ffi_offset_t", internal)
        st:add_foreign_type("ffi_offset_t", public)

        local function lock_type(offset_name)
            return {
                type = "function",
                name = "ffi_lock",
                params = {
                    { name = "fd", type = { "int" } },
                    { name = "command", type = { "int" } },
                    { name = "offset", type = { offset_name } },
                },
                ret = { type = { "int" } },
                vararg = false,
            }
        end

        local first = assert(foreigntypes.convert(
            st, lock_type("ffi_offset_t")))
        st:add_foreign_name("ffi_lock", {
            header = "public.h",
            type = first,
        })
        local repeated = assert(foreigntypes.convert(
            st, lock_type("__ffi_offset_t")))

        assert.not_equal(first, repeated)
        assert.equal("exact",
            foreigntypes.declaration_compatibility(first, repeated))
        assert.equal(first,
            foreigntypes.merge_declaration_composite(first, repeated))
        assert.equal("__ffi_offset_t", repeated.params[3].name)

        local first_object = assert(foreigntypes.convert(st, {
            type = { "ffi_offset_t" },
            name = "ffi_cursor",
        }))
        st:add_foreign_name("ffi_cursor", {
            header = "public.h",
            type = first_object,
        })
        local repeated_object = assert(foreigntypes.convert(st, {
            type = { "__ffi_offset_t" },
            name = "ffi_cursor",
        }))
        assert.not_equal(first_object, repeated_object)
        assert.equal("exact",
            foreigntypes.declaration_compatibility(
                first_object, repeated_object))
    end)

    it("does not reuse incompatible declarations or nominal tag identities",
    function()
        local st = symtab.new()
        st.c_profile = target_profile(true)

        local long_alias = types.CTypedef(
            "ffi_long_offset_t", st.c_profile.integers.long.type)
        local int_alias = types.CTypedef(
            "ffi_int_offset_t", st.c_profile.integers.int.type)
        st:add_foreign_type("ffi_long_offset_t", long_alias)
        st:add_foreign_type("ffi_int_offset_t", int_alias)

        local function value_type(alias)
            return {
                type = "function",
                name = "ffi_value",
                params = {{ name = "value", type = { alias } }},
                ret = { type = { "int" } },
                vararg = false,
            }
        end

        local first = assert(foreigntypes.convert(
            st, value_type("ffi_long_offset_t")))
        st:add_foreign_name("ffi_value", {
            header = "long.h",
            type = first,
        })
        local conflicting = assert(foreigntypes.convert(
            st, value_type("ffi_int_offset_t")))
        assert.not_equal(first, conflicting)
        assert.falsy(foreigntypes.declarations_compatible(
            first, conflicting))

        local first_tag = types.CStruct(
            nil, "Local", nil, {}, false, false)
        local second_tag = types.CStruct(
            nil, "Local", nil, {}, false, false)
        local int = st.c_profile.integers.int.type
        local first_prototype = types.CFunction({
            types.CPointer(first_tag, {}),
        }, int, false, nil)
        local second_prototype = types.CFunction({
            types.CPointer(second_tag, {}),
        }, int, false, nil)
        local repeated_prototype = types.CFunction({
            types.CPointer(first_tag, {}),
        }, int, false, nil)

        assert.falsy(foreigntypes.declarations_compatible(
            first_prototype, second_prototype))
        assert.truthy(foreigntypes.declarations_compatible(
            first_prototype, repeated_prototype))
    end)

    describe("ordered C tag binding", function()
        local function provenance(header, order, scope, definition)
            return {
                header = header,
                declaration_order = order,
                scope = scope or "file",
                definition = definition and true or false,
            }
        end

        local function file_tag(kind, name, header, order, fields)
            return {
                type = kind,
                name = name,
                fields = fields,
                _file_scope_tag = true,
                _tag_provenance = provenance(
                    header, order, "file", fields ~= nil),
            }
        end

        local function prototype_tag(kind, name, header, scope_id,
                                     allow_outer)
            return {
                type = kind,
                name = name,
                pointer = {"*"},
                _prototype_scope_id = scope_id,
                _allow_outer_binding = allow_outer,
                _tag_provenance = provenance(
                    header, 1, "prototype:" .. scope_id),
            }
        end

        it("reuses and atomically completes one aggregate across imports",
           function()
            local st = symtab.new()
            st.current_toplevel_order = 1
            local forward = assert(foreigntypes.convert(
                st, file_tag("struct", "Item", "forward.h", 1)))
            assert.is_false(forward.complete)
            assert.equal(forward, st:find_foreign_type("struct@Item"))

            st.current_toplevel_order = 4
            local complete = assert(foreigntypes.convert(st,
                file_tag("struct", "Item", "definition.h", 2, {
                    {
                        name = "value",
                        type = {"int"},
                    },
                })))
            st.current_toplevel_order = nil

            assert.equal(forward, complete)
            assert.is_true(complete.complete)
            assert.equal("value", complete.fields[1].name)
            assert.equal(4, complete._definition_order)
            assert.equal(complete,
                st:find_c_file_tag("Item", "struct").canonical)

            st.initializer_order = 3
            assert.is_false(st:foreign_definition_visible(complete))
            st.initializer_order = 4
            assert.is_true(st:foreign_definition_visible(complete))
        end)

        it("uses one registry owner for a same-header view and raw definition",
           function()
            local st = symtab.new()
            st.current_toplevel_order = 2
            local raw = file_tag("union", "Cell", "cell.h", 3, {
                {
                    name = "integer",
                    type = {"int"},
                },
            })
            local view = file_tag("union", "Cell", "cell.h", 1)
            view._canonical_tag = raw

            local incomplete = assert(foreigntypes.convert(st, view))
            assert.is_false(incomplete.complete)
            local completed = assert(foreigntypes.convert(st, raw))

            assert.equal(incomplete, completed)
            assert.is_true(completed.complete)
            assert.equal("integer", completed.fields[1].name)
            assert.equal(completed,
                st:find_foreign_type("union@Cell"))
        end)

        it("returns an explicit cross-kind conflict from conversion",
           function()
            local st = symtab.new()
            assert(foreigntypes.convert(st,
                file_tag("struct", "Conflict", "one.h", 2)))
            local converted, err = foreigntypes.convert(st,
                file_tag("union", "Conflict", "two.h", 5))

            assert.is_nil(converted)
            assert.matches("conflicting C tag kinds for 'Conflict'",
                err, 1, true)
            assert.matches("one.h", err, 1, true)
            assert.matches("declaration 2", err, 1, true)
            assert.matches("two.h", err, 1, true)
            assert.matches("declaration 5", err, 1, true)
        end)

        it("binds an eligible prototype reference to a prior file tag",
           function()
            local st = symtab.new()
            local prior = assert(foreigntypes.convert(st,
                file_tag("struct", "Prior", "prior.h", 1)))
            local pointer = assert(foreigntypes.convert(st,
                prototype_tag("struct", "Prior", "consumer.h", 1, true)))

            assert.equal("Type.CPointer", pointer._tag)
            assert.equal(prior, pointer.pointee)
        end)

        it("keeps repeated prototype-local tags out of global foreign types",
           function()
            local st = symtab.new()
            local first = assert(foreigntypes.convert(st,
                prototype_tag("struct", "Later", "consumer.h", 7, true)))
            local second = assert(foreigntypes.convert(st,
                prototype_tag("struct", "Later", "consumer.h", 7, true)))

            assert.equal(first.pointee, second.pointee)
            assert.is_nil(st:find_foreign_type("struct@Later"))
            assert.is_nil(st:find_c_file_tag("Later"))

            local later = assert(foreigntypes.convert(st,
                file_tag("struct", "Later", "later.h", 1, {
                    {
                        name = "value",
                        type = {"int"},
                    },
                })))
            assert.not_equal(first.pointee, later)
            assert.equal(later, st:find_foreign_type("struct@Later"))
        end)

        it("does not outer-bind a prototype definition", function()
            local st = symtab.new()
            local prior = assert(foreigntypes.convert(st,
                file_tag("struct", "Shadow", "prior.h", 1)))
            local local_definition = prototype_tag(
                "struct", "Shadow", "consumer.h", 3, false)
            local_definition.fields = {
                {
                    name = "local_value",
                    type = {"int"},
                },
            }

            local pointer = assert(
                foreigntypes.convert(st, local_definition))
            assert.not_equal(prior, pointer.pointee)
            assert.is_true(pointer.pointee.complete)
            assert.is_nil(st.c_prototype_tags["prior.h"])
        end)
    end)

    it("returns standard error for an unsupported C declaration type", function()
        local st = symtab.new()
        local converted, err = foreigntypes.convert(st, { type = "unknown_type" })
        assert.is_nil(converted)
        assert.matches("unsupported C declaration", err, 1, true)
    end)
end)

-- One module header checked through each state of the two header caches: the
-- raw extracted definitions and the converted `ffi` namespace.
local function cache_states()
    local self = { payloads = {}, files = {}, loaders = {}, contexts = {} }
    self.directory = temporary.name()
    assert(os.remove(self.directory))
    assert(lfs.mkdir(self.directory))
    self.imported, self.registry = driver.imported, types.registry
    self.adapter = {
        get = function(kind, key) return self.payloads[kind .. "\0" .. key] end,
        put = function(kind, key, payload)
            self.payloads[kind .. "\0" .. key] = payload
            return true
        end,
    }

    function self:header(name, contents)
        local path = self.directory .. "/" .. name
        local file = assert(io.open(path, "wb"))
        assert(file:write(contents))
        assert(file:close())
        self.files[#self.files + 1] = path
        return path
    end

    -- Checks `source` as module `cached`, beside an optional source-imported
    -- `provider`, and returns the checked entry and the cache statistics.
    function self:check(source, provider_source)
        driver.imported, types.registry = {}, {}
        cdriver.clear_process_cache()
        cpp.clear_probe_cache()
        local filename = self.directory .. "/cached.titan"
        local context = driver.new_resolver_context({
            cache_adapter = self.adapter,
            extra_ffi_include_dirs = { self.directory },
        })
        self.contexts[#self.contexts + 1] = context
        local overrides = { cached = {
            kind = "generated", main = filename, files = { filename },
            contents = { [filename] = source },
        } }
        if provider_source then
            local provider = self.directory .. "/provider.titan"
            overrides.provider = {
                kind = "generated", main = provider, files = { provider },
                contents = { [provider] = provider_source },
            }
        end
        local loader = driver.defaultloader({}, {
            context = context,
            source_roots = { cached = true, provider = provider_source ~= nil },
            source_overrides = overrides,
        })
        self.loaders[#self.loaders + 1] = loader
        local ok, result, errors = loader("cached")
        assert.is_true(ok, result)
        assert.equal(0, #errors, table.concat(errors, "\n"))
        return driver.imported.cached,
            driver.compiler_cache_stats({ context = context })
    end

    -- Drops every converted namespace so the next check converts again from
    -- the raw definitions it restores.
    function self:forget_conversions()
        local prefix = foreigncache.KIND .. "\0"
        local dropped = 0
        for key in pairs(self.payloads) do
            if key:sub(1, #prefix) == prefix then
                self.payloads[key] = nil
                dropped = dropped + 1
            end
        end
        assert.is_true(dropped > 0)
    end

    function self:close()
        for _, loader in ipairs(self.loaders) do driver.close_loader(loader) end
        for _, context in ipairs(self.contexts) do
            driver.close_resolver_context(context)
        end
        driver.imported, types.registry = self.imported, self.registry
        cdriver.clear_process_cache()
        for _, file in ipairs(self.files) do os.remove(file) end
        assert(lfs.rmdir(self.directory))
    end

    return self
end

describe("C enumerator integer constants", function()
    local ENUMS = [[
        enum color {
            RED, GREEN = 5, BLUE, MASK = RED | GREEN | 0x10, NEGATIVE = -1,
            LOWEST = -2147483647 - 1, HIGHEST = 2147483647, SHIFTED = 1u << 4,
            SIZED = sizeof(int), AFTER_SIZED, CAST = (int) 3, CHARACTER = 'a'
        };
        enum wide { WIDE = 0x80000000u, AFTER_WIDE };
        typedef enum __attribute__((packed)) { SMALL_A, SMALL_B = 200 } small_t;
        typedef enum { PLAIN_A = -1, PLAIN_B } plain_t;
        static inline small_t small_identity(small_t value) { return value; }
        static inline int color_code(enum color value) { return value; }
    ]]
    -- An enumerator absent from this table has no proven value.
    local EXPECTED = {
        RED = "0", GREEN = "5", BLUE = "6", MASK = "21", NEGATIVE = "-1",
        LOWEST = "-2147483648", HIGHEST = "2147483647", SHIFTED = "16",
        SMALL_A = "0", SMALL_B = "200", PLAIN_A = "-1", PLAIN_B = "0",
    }
    local UNPROVEN = { "SIZED", "AFTER_SIZED", "CAST", "CHARACTER", "WIDE", "AFTER_WIDE" }
    local SOURCE = [[
        foreign import "enums.h"
        function small(): integer
            local value: foreign small_t = ffi.SMALL_B
            return ffi.small_identity(value)
        end
    ]]

    local states
    before_each(function() states = cache_states() end)
    after_each(function() states:close() end)

    local function assert_constants(entry)
        local members = entry.ast._ffi_namespace._type.members
        for name, value in pairs(EXPECTED) do
            assert.equal(value, members[name]._c_integer_constant, name)
        end
        for _, name in ipairs(UNPROVEN) do
            assert.is_table(members[name], name)
            assert.is_nil(members[name]._c_integer_constant, name)
        end
    end

    it("records the exact value of each enumerator proven to fit int", function()
        states:header("enums.h", ENUMS)
        assert_constants(states:check(SOURCE))
    end)

    it("keeps the values on raw and converted cache hits and through a source import",
    function()
        states:header("enums.h", ENUMS)
        local _, cold = states:check(SOURCE)
        assert.equal(1, cold.conversion.stores)

        local converted, converted_stats = states:check(SOURCE .. "\n-- converted replay")
        assert.equal(1, converted_stats.conversion.hits)
        assert_constants(converted)

        states:forget_conversions()
        local raw, raw_stats = states:check(SOURCE .. "\n-- raw replay")
        assert.is_true(raw_stats.headers.hits > 0)
        assert.is_true(raw_stats.conversion.misses > 0)
        assert_constants(raw)

        local importer = states:check([[
            local provider = import "provider.titan"
            function green(): integer return ffi.GREEN end
        ]], SOURCE)
        assert_constants(importer)
    end)

    it("derives no value without a target profile and none that overflows target int",
    function()
        local raw = { type = "enum", name = "limits", values = {
            { name = "SMALL", implicit = true },
            { name = "LARGE", expression = { "40000" } },
            { name = "NEXT", implicit = true },
        } }
        local function constants(profile)
            local st = symtab.new()
            st.c_profile = profile
            local result = {}
            for _, item in ipairs(raw.values) do
                local converted, err, declaration =
                    foreigntypes.convert(st, raw, item.name)
                assert(converted, err)
                assert.equal(item.name, converted._c_enum_enumerator)
                result[item.name] = declaration.integer_constant
            end
            return result
        end

        assert.same({}, constants(nil))
        assert.same({ SMALL = "0", LARGE = "40000", NEXT = "40001" },
            constants(target_profile(true)))
        -- A 16-bit int cannot hold 40000: that enumerator is not an int
        -- constant on the target, and the implicit chain after it is unknown.
        assert.same({ SMALL = "0" }, constants(target_profile(false, {
            macros = { __SIZEOF_INT__ = "2", __INT_MAX__ = "32767" },
            signed_minima = { int = "-32768" },
        })))
    end)

    it("reports an enum carrier only after the compiler probe selected it", function()
        states:header("enums.h", ENUMS)
        states:check(SOURCE)
        -- The facts below hold for a restored namespace as for a converted one.
        local entry, stats = states:check(SOURCE .. "\n-- converted replay")
        assert.equal(1, stats.conversion.hits)
        local namespace = entry.ast._ffi_namespace._type
        local small, plain = namespace.type_members.small_t, namespace.type_members.plain_t

        -- The checker probed `small_t` for the typed local: a packed enum
        -- whose largest value is 200 has an unsigned char carrier, not the
        -- `int` that conversion assumed for it.
        local carrier = assert(foreigntypes.probed_enum_carrier(small))
        assert.equal("0", tostring(carrier.minimum))
        assert.equal("255", tostring(carrier.maximum))
        -- Nothing asked the compiler about `plain_t`, and an enumerator is
        -- not an enum type.
        assert.is_nil(foreigntypes.probed_enum_carrier(plain))
        assert.is_nil(foreigntypes.probed_enum_carrier(namespace.members.SMALL_A.type))
        assert.is_nil(foreigntypes.probed_enum_carrier(types.CInteger("int", true, 3, 32)))

        assert.is_true(foreigntypes.is_enumerator_of(namespace.members.SMALL_B.type, small))
        assert.is_true(foreigntypes.is_enumerator_of(namespace.members.PLAIN_A.type, plain))
        assert.is_false(foreigntypes.is_enumerator_of(namespace.members.RED.type, small))
        assert.is_false(foreigntypes.is_enumerator_of(namespace.members.SMALL_A.type, plain))
        assert.is_false(foreigntypes.is_enumerator_of(small, small))
        local color = namespace.members.color_code.type.params[1]
        assert.equal("enum color", color._c_declaration_spelling)
        assert.is_true(foreigntypes.is_enumerator_of(namespace.members.MASK.type, color))
        assert.is_false(foreigntypes.is_enumerator_of(namespace.members.WIDE.type, color))
        assert.is_false(foreigntypes.is_enumerator_of(namespace.members.SMALL_A.type, color))
        assert.is_false(foreigntypes.is_enumerator_of(
            namespace.members.SMALL_A.type, namespace.members.SMALL_B.type))
    end)
end)

describe("C compound-literal object macro conversion", function()
    local FIXTURE = lfs.currentdir():gsub("\\", "/") .. "/spec/fixtures/ffi_065/macro_aggregates.h"
    local PUBLISHED = {
        AGG_PLAIN = "agg_size", AGG_PARENTHESIZED = "agg_size",
        AGG_DESIGNATED = "agg_size", AGG_ENUMERATOR_DESIGNATOR = "agg_size",
        AGG_RED = "agg_color", AGG_UNION = "agg_number", AGG_HOLDER = "agg_holder",
        AGG_OPERATORS = "agg_size", AGG_SIZES = "agg_size", AGG_CAST = "agg_color",
        AGG_TAG = "agg_color", AGG_REDEFINED = "agg_size",
    }
    local REJECTED = {
        AGG_CALL = "calls a function",
        AGG_NESTED_CALL = "calls a function",
        AGG_ADDRESS = "takes an address",
        AGG_STRING = "contains a string",
        AGG_STRING_VALUE = "contains a string",
        AGG_OBJECT = "names 'agg_global', which is not a C enumerator",
        AGG_INCREMENT = "has a side effect",
        AGG_ASSIGNMENT = "has a side effect",
        AGG_COMMA = "uses the comma operator",
        AGG_SIZEOF_EXPRESSION = "takes the size of an expression",
        AGG_SIZEOF_VARIABLE = "takes the size of a type whose size is not constant",
        AGG_POINTER_CAST = "casts to a non-arithmetic type",
        AGG_SCALAR = "scalar compound literal",
        AGG_ARRAY = "array compound literal",
        AGG_ARRAY_TYPEDEF = "array compound literal",
        AGG_INCOMPLETE = "incomplete type",
        AGG_FLEXIBLE = "flexible array member",
        AGG_POINTER = "contains a pointer",
        AGG_NESTED_POINTER = "contains a pointer",
        AGG_FUNCTION_POINTER = "contains a pointer",
    }
    local SOURCE = 'foreign import "' .. FIXTURE .. '"\n'
        .. "function kind(): integer return ffi.AGG_GROW end\n"

    local states
    before_each(function() states = cache_states() end)
    after_each(function() states:close() end)

    local function assert_published(entry, st)
        local members = entry.ast._ffi_namespace._type.members
        for name, typedef in pairs(PUBLISHED) do
            local member = assert(members[name], name)
            local resolved = types.resolve_c_typedef(member.type)
            assert.truthy(resolved._tag == "Type.CStruct"
                or resolved._tag == "Type.CUnion", name)
            if name ~= "AGG_TAG" then
                assert.equal(typedef, member.type.name, name)
            end
            assert.is_nil(foreigntypes.aggregate_macro_rejection(st, name), name)
        end
        for name, reason in pairs(REJECTED) do
            assert.is_nil(members[name], name)
            assert.equal(reason, foreigntypes.aggregate_macro_rejection(st, name), name)
        end
        assert.is_nil(members.AGG_MEMBER)
        assert.is_nil(foreigntypes.aggregate_macro_rejection(st, "AGG_MEMBER"))
        assert.is_nil(foreigntypes.aggregate_macro_rejection(st, "AGG_GROW"))
    end

    it("marks accepted declarations and records each rejection reason", function()
        local st = symtab.new()
        st.c_profile = target_profile(true)
        local ftypes = assert(cdriver.process_file(FIXTURE))
        for _, item in ipairs(ftypes) do
            local converted, err, declaration =
                foreigntypes.convert(st, item.type, item.name)
            -- As the checker does, make each typedef visible to later
            -- declarations.
            if converted and item.type.type == "typedef" then
                st:add_foreign_type(item.name, converted)
            end
            if PUBLISHED[item.name] then
                assert(converted, item.name .. ": " .. tostring(err))
                assert.is_true(declaration.macro_aggregate, item.name)
            elseif REJECTED[item.name] then
                assert.is_nil(converted, item.name)
            elseif converted then
                assert.is_nil(declaration.macro_aggregate, item.name)
            end
        end
        for name, reason in pairs(REJECTED) do
            assert.equal(reason, foreigntypes.aggregate_macro_rejection(st, name), name)
        end
        for name in pairs(PUBLISHED) do
            assert.is_nil(foreigntypes.aggregate_macro_rejection(st, name), name)
        end
    end)

    it("gives the same members and reasons cold, from both caches, and to a source importer",
    function()
        -- The checker's symbol table of module `cached`, from whichever of
        -- conversion and cache restoration produced its namespace.
        local checker_state, conversions
        local convert, restore = foreigntypes.convert, foreigncache.restore
        local encode = foreigncache.encode
        -- The checker marks each accepted member from its declaration record
        -- (`macro_aggregate`); mark the stored namespace the same way so the
        -- restored one can be compared.
        foreigncache.encode = function(st, namespace, ...)
            for name in pairs(PUBLISHED) do
                local member = namespace._type.members[name]
                if member then member._c_macro_aggregate = true end
            end
            return encode(st, namespace, ...)
        end
        foreigntypes.convert = function(st, ...)
            if st.modname == "cached" then
                checker_state, conversions = st, conversions + 1
            end
            return convert(st, ...)
        end
        foreigncache.restore = function(st, ...)
            if st.modname == "cached" then checker_state = st end
            return restore(st, ...)
        end
        local function check(source, provider)
            checker_state, conversions = nil, 0
            local entry, stats = states:check(source, provider)
            return entry, stats, assert(checker_state)
        end
        local ok, err = pcall(function()
            local cold, cold_stats, cold_st = check(SOURCE)
            assert.equal(1, cold_stats.conversion.stores)
            assert_published(cold, cold_st)

            -- The namespace and the reasons are restored; nothing converts.
            local warm, warm_stats, warm_st = check(SOURCE .. "-- converted replay\n")
            assert.equal(1, warm_stats.conversion.hits)
            assert.equal(0, conversions)
            assert_published(warm, warm_st)
            local members = warm.ast._ffi_namespace._type.members
            for name in pairs(PUBLISHED) do
                assert.is_true(members[name]._c_macro_aggregate, name)
            end
            assert.is_nil(members.agg_helper._c_macro_aggregate)

            -- The raw definitions come from the header cache and convert
            -- again.
            states:forget_conversions()
            local raw, raw_stats, raw_st = check(SOURCE .. "-- raw replay\n")
            assert.is_true(raw_stats.headers.hits > 0)
            assert.is_true(raw_stats.conversion.misses > 0)
            assert.is_true(conversions > 0)
            assert_published(raw, raw_st)

            -- A source importer reads the header through the provider's
            -- generated declaration environment.
            local importer, _, importer_st = check([[
                local provider = import "provider.titan"
                function grow(): integer return ffi.AGG_GROW end
            ]], SOURCE)
            assert_published(importer, importer_st)
        end)
        foreigntypes.convert, foreigncache.restore = convert, restore
        foreigncache.encode = encode
        assert(ok, err)
    end)
end)

describe("state-scope builtin C types", function()
    local SCOPE_KINDS = { titan_scope = "storage", titan_scope_token = "value" }

    local function assert_builtin(typ, name)
        local resolved = types.resolve_c_typedef(typ)
        assert.equal("Type.CStruct", resolved._tag, name)
        assert.equal(name, resolved.tagname, name)
        assert.is_true(resolved.complete, name)
        assert.same({}, resolved.fields, name)
        assert.equal(SCOPE_KINDS[name], resolved.opaque_builtin, name)
    end

    -- Compiles C that includes `header_text` first, as authored C would.
    local function assert_compiles(header_text, use)
        local header = temporary.name(".h")
        local caller = temporary.name(".c")
        assert(compiler_io.new_sync():write_file(header, header_text))
        assert(compiler_io.new_sync():write_file(caller,
            '#include "' .. header .. '"\n' .. use .. "\n"))
        local argv = {}
        for word in driver.CC:gmatch("%S+") do argv[#argv + 1] = word end
        for _, word in ipairs({ "-fsyntax-only", "-Werror", caller }) do
            argv[#argv + 1] = word
        end
        local result = compiler_io.new_sync():run(argv)
        os.remove(header)
        os.remove(caller)
        assert.is_true(result.ok, result.output)
    end

    it("are surface names whose C spelling is their tag", function()
        for name in pairs(SCOPE_KINDS) do
            assert.is_true(foreigntypes.is_surface_primitive_name(name))
            local typ = foreigntypes.surface_primitive(nil, name)
            assert_builtin(typ, name)
            assert.not_equal(typ, foreigntypes.surface_primitive(nil, name))
            assert.is_true(types.equals(typ, foreigntypes.surface_primitive(nil, name)))
            assert.equal("struct " .. name .. " value",
                cdeclarator.render_declaration(typ, "value"))
        end
        local names = foreigntypes.surface_primitive_names()
        assert.truthy(table.concat(names, " "):find("titan_scope titan_scope_token", 1, true))
        assert.is_false(types.equals(foreigntypes.surface_primitive(nil, "titan_scope"),
            foreigntypes.surface_primitive(nil, "titan_scope_token")))
    end)

    it("convert every header declaration of either name to the builtin", function()
        local header = temporary.name(".h")
        assert(compiler_io.new_sync():write_file(header, ffiheaders.SCOPE_HEADER .. [[
            titan_scope_token scope_token_of(const titan_scope *scope);
            struct titan_scope_token scope_tag_token(struct titan_scope *scope);
            typedef titan_scope_token scope_alias;
        ]]))
        local ftypes, err = cdriver.process_file(header)
        os.remove(header)
        assert(ftypes, err)
        local st = symtab.new()
        st.c_profile = target_profile(true)
        local converted = {}
        for _, item in ipairs(ftypes) do
            local typ = foreigntypes.convert(st, item.type, item.name)
            if typ and item.type.type == "typedef" then st:add_foreign_type(item.name, typ) end
            converted[item.name] = typ
        end
        local surface_token = foreigntypes.surface_primitive(nil, "titan_scope_token")
        local surface_scope = foreigntypes.surface_primitive(nil, "titan_scope")
        assert_builtin(converted.titan_scope_token, "titan_scope_token")
        assert_builtin(converted.titan_scope, "titan_scope")
        assert_builtin(converted.scope_alias, "titan_scope_token")
        for _, name in ipairs({ "scope_token_of", "scope_tag_token" }) do
            local fn = converted[name]
            assert.is_true(types.equals(surface_token, fn.ret), name)
            assert.is_true(types.equals(surface_scope, fn.params[1].pointee), name)
        end
    end)

    it("bring the scope.h text into generated headers that name them", function()
        local states = cache_states()
        local ok, err = pcall(function()
            local SOURCE = [[
                foreign type Token = titan_scope_token
                foreign type ScopeRef = *titan_scope
                foreign type Relay = function (Token): titan_scope_token
            ]]
            local first = states:check(SOURCE)
            local plan = first.ast._ffi_header
            local prelude = assert(plan.contents:find(ffiheaders.SCOPE_HEADER, 1, true))
            local alias = assert(plan.contents:find(
                "typedef struct titan_scope_token Token;", 1, true))
            assert.is_true(prelude < alias)
            local _, count = plan.contents:gsub("#define TITAN_SCOPE_H", "")
            assert.equal(1, count)
            assert.equal(3, #plan.typedef_declarations)
            assert.truthy(ffiheaders.validate_plan(plan))

            -- Authored C reads the header on its own, and the guard keeps one
            -- definition beside a second copy of the text.
            assert_compiles(plan.contents .. ffiheaders.SCOPE_HEADER, [[
                _Static_assert(sizeof(Token) == 2 * sizeof(void *) + 16, "token layout");
                static Token copy(ScopeRef scope) { return scope->token; }
                Token call(Relay relay, ScopeRef scope) { return relay(copy(scope)); }
            ]])

            -- The aliases resolve to the builtins on a converted-cache hit
            -- and for a source importer that reparses the generated header.
            local function assert_aliases(entry)
                local members = entry.ast._ffi_namespace._type.type_members
                assert_builtin(members.Token, "titan_scope_token")
                assert_builtin(members.ScopeRef.target.pointee, "titan_scope")
                local relay = types.resolve_c_typedef(members.Relay).pointee
                assert_builtin(relay.ret, "titan_scope_token")
                assert_builtin(relay.params[1], "titan_scope_token")
            end
            assert_aliases(first)
            -- Both the alias-resolution pass and the final pass hit.
            local warm, stats = states:check(SOURCE .. "-- converted replay\n")
            assert.equal(2, stats.conversion.hits)
            assert.equal(0, stats.conversion.misses)
            assert_aliases(warm)
            local importer = states:check([[
                local provider = import "provider.titan"
            ]], SOURCE)
            assert_aliases(importer)
            local importer_members = importer.ast._ffi_namespace._type.type_members
            assert_builtin(importer_members.titan_scope_token, "titan_scope_token")
        end)
        states:close()
        assert(ok, err)
    end)

    it("bring the scope.h text into foreign function headers that name them", function()
        local function contents(body)
            return ffiheaders.foreign_contents({
                prefix = "#ifndef GUARD\n#define GUARD\n", source_headers = {},
                body = body .. "\n#endif\n",
            }, "/generated/module.ffi.h")
        end
        local with = contents("extern struct titan_scope_token relay(struct titan_scope_token);")
        local include = assert(with:find('#include "/generated/module.ffi.h"', 1, true))
        local prelude = assert(with:find(ffiheaders.SCOPE_HEADER, 1, true))
        assert.is_true(include < prelude)
        assert.is_true(prelude < assert(with:find("extern struct titan_scope_token", 1, true)))
        local without = contents("extern int titan_scope_validate(void);")
        assert.falsy(without:find("TITAN_SCOPE_H", 1, true))
    end)
end)
