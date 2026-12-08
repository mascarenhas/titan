local core = require "titan-compiler.coder.core"
local _ENV = core

-- Code generation consumes only the ordinary erased checker product. Detached
-- generic surface graphs live exclusively in private source metadata on the
-- module and its declarations; following the checked AST recursively is not
-- safe because declaration and type annotations contain cycles. Keep this walk
-- iterative, identity-aware, and bounded so the entry assertion itself cannot
-- overflow the Lua stack or chase an accidentally unbounded graph.
-- Implementation notes: doc/implementation/generics.md#coder-boundary-an-ordinary-erased-core
function coder._assert_erased_boundary(ast)
    local max_tables = 1000000

    local function nonempty(value)
        if value == nil then return false end
        return type(value) ~= "table" or next(value) ~= nil
    end

    local function generic_reason(value)
        local tag = rawget(value, "_tag")
        if tag == "Type.GenericScope"
            or tag == "Type.TypeParameter"
            or tag == "Type.Parameter"
            or tag == "Type.FunctionScheme"
            or tag == "Type.GenericAlias" then
            return "generic type form " .. tag
        elseif tag == "Type.Nominal" and nonempty(rawget(value, "args")) then
            return "generic type form " .. tag
        elseif (tag == "Type.Record" or tag == "Type.Union"
                or tag == "Type.Interface" or tag == "Type.Method"
                or tag == "Type.StaticMethod")
            and (nonempty(rawget(value, "scope"))
                or nonempty(rawget(value, "typeparams"))) then
            return "generic type form " .. tag
        elseif tag == "Type.Inference" or tag == "Type.InferenceCell"
            or tag == "Inference" or tag == "Inference.Cell" then
            return "generic inference form " .. tag
        elseif tag == "Ast.TypeParam" then
            return "generic AST form " .. tag
        elseif type(tag) == "string" and tag:sub(1, 4) == "Ast." then
            for _, field in ipairs({
                "typeparams", "typeargs", "_nominal_typeargs" }) do
                if nonempty(rawget(value, field)) then
                    return "generic AST field '" .. field .. "' on " .. tag
                end
            end
        elseif type(tag) == "string"
            and (tag:find("Inference", 1, true)
                or tag:find("TypeVariable", 1, true)) then
            return "generic inference form " .. tag
        end
        return nil
    end

    local function walk(root_value, label, skip_declared_type)
        local pending = {}
        local seen = {}
        local scheduled = 0

        local function enqueue(value)
            if type(value) ~= "table" or seen[value] then return end
            seen[value] = true
            scheduled = scheduled + 1
            if scheduled > max_tables then
                error("coder erased-boundary " .. label
                    .. " exceeds its bounded graph budget", 3)
            end
            pending[#pending + 1] = value
        end

        enqueue(root_value)
        while #pending > 0 do
            local value = pending[#pending]
            pending[#pending] = nil
            local reason = generic_reason(value)
            if reason then
                error(reason .. " reached coder through " .. label, 3)
            end
            local tag = rawget(value, "_tag")
            for key, child in next, value do
                local semantic_type_binding = key == "_decl" and
                    (tag == "Ast.TypeName" or
                        tag == "Ast.TypeQualName" or
                        tag == "Ast.TypeParam")
                if not (skip_declared_type and
                        (key == "_declared_type" or
                            key == "_declared_registry" or
                            key == "_binary_modules" or
                            key == "_erased_registry" or
                            key == "_surface_typeparams" or
                            key == "_surface_typeargs" or
                            key == "_declared_method" or
                            key == "_resolved_typearg" or
                            key == "_surface_named_args" or
                            semantic_type_binding)) then
                    enqueue(key)
                    enqueue(child)
                end
            end
        end
    end

    walk(ast, "code-facing AST", true)
    walk(types.registry, "active type registry", false)
end

-- Extract the underlying C primitive spelling for `sizeof(...)` ONLY for
-- counted owned arrays (`count == true`) over supported complete primitive
-- pointees (CInteger 1..64 bits or CFloat "float"|"double"). Returns nil for
-- owned pointers, incomplete types, aggregates, functions, long double, or >64-bit ints.
local function owned_primitive_sizeof_ctype(entry)
    local typ = entry.type
    if typ == nil and type(entry.tag) == "string" then
        local loader = load("return " .. entry.tag, "owned C descriptor", "t", types)
        if loader then
            local ok, loaded = pcall(loader)
            if ok then typ = loaded end
        end
    end
    if type(typ) ~= "table" or rawget(typ, "_tag") ~= "Type.COwned" or typ.count ~= true then
        return nil
    end
    local info = types.c_primitive_scalar_info(typ.pointee)
    return info and info.ctype or nil
end

local function sorted_string_keys(tbl)
    local keys = {}
    if not tbl then return keys end
    for k in pairs(tbl) do
        if type(k) == "string" then keys[#keys + 1] = k end
    end
    table.sort(keys, util.bytewise_less)
    return keys
end

local function register_reachable_owned_c_arrays(ctx, ast)
    local seen = {}
    local function visit(t)
        if type(t) ~= "table" or seen[t] then return end
        seen[t] = true
        local tag = rawget(t, "_tag")
        if tag == "Type.COwned" then
            if t.count then
                owned_c_metatable(ctx, t)
            end
            return
        elseif tag == "Type.Option" then
            visit(t.base)
        elseif tag == "Type.Array" then
            visit(t.elem)
        elseif tag == "Type.Map" then
            visit(t.keys)
            visit(t.values)
        elseif tag == "Type.Function" or tag == "Type.Method" or tag == "Type.StaticMethod" then
            for _, p in ipairs(t.params or {}) do visit(p) end
            for _, r in ipairs(t.rettypes or {}) do visit(r) end
            if t.varargtype then visit(t.varargtype) end
            if t.flexrettype then visit(t.flexrettype) end
        elseif tag == "Type.Record" then
            for _, f in ipairs(t.fields or {}) do visit(f.type) end
            for _, name in ipairs(sorted_string_keys(t.functions)) do
                visit(t.functions[name])
            end
            for _, name in ipairs(sorted_string_keys(t.methods)) do
                visit(t.methods[name])
            end
        elseif tag == "Type.Union" then
            for _, v in ipairs(t.variants or {}) do
                for _, p in ipairs(v.parts or {}) do visit(p.type) end
            end
            for _, name in ipairs(sorted_string_keys(t.functions)) do
                visit(t.functions[name])
            end
            for _, name in ipairs(sorted_string_keys(t.methods)) do
                visit(t.methods[name])
            end
        elseif tag == "Type.Interface" then
            for _, f in ipairs(t.fields or {}) do visit(f.type) end
            for _, name in ipairs(sorted_string_keys(t.methods)) do
                visit(t.methods[name])
            end
        elseif tag == "Type.Module" then
            for _, name in ipairs(sorted_string_keys(t.members)) do
                visit(t.members[name])
            end
            for _, name in ipairs(sorted_string_keys(t.type_members)) do
                visit(t.type_members[name])
            end
        elseif tag == "Type.ModuleMember" or tag == "Type.ModuleVariable" then
            visit(t.type)
        end
    end
    if ast._type then visit(ast._type) end
    for _, node in ipairs(ast) do
        if not node._ignore and node._type then
            visit(node._type)
        end
    end
end

-- Source-defined foreign helpers normally live inline in source headers.
-- Coverage-tree modules use one producer body even when unselected, keeping
-- incremental callers stable as the instrumentation selection changes.
-- Call this before native-header planning; generate repeats it for direct
-- callers. No ABI, signature or normal-build inlining policy changes.
function coder.prepare_coverage(ast, enabled)
    for _, node in ipairs(ast) do
        if node._tag == "Ast.TopLevelForeignFunc" then
            node._coverage_foreign_outline = enabled == true and true or nil
        end
    end
end

-- A browser unit that reaches the filesystem through os.cwd, os.chdir or
-- titan.lua calls the storage runtime's marker import once from its module
-- initialization (titan.fs and titan.sqlite3 call their own retirement
-- imports). Similarly, a browser unit that reaches virtual processes through
-- os.spawn or titan.lua calls the process runtime's marker import once. The
-- call lives in the caller unit's object so images without such a unit link
-- none of the optional JavaScript runtime.
local BROWSER_STORAGE_MEMBERS = { cwd = true, chdir = true }
function coder._note_browser_storage(ctx, module, name)
    if module == "titan.os" and module ~= ctx.module then
        if BROWSER_STORAGE_MEMBERS[name] then
            ctx.tlcontext.browser_storage = true
        elseif name == "spawn" then
            ctx.tlcontext.browser_process = true
        end
    end
end
coder.DEFAULT_SPLIT_THRESHOLD = 2 * 1024 * 1024
coder.PRIVATE_HEADER_MARKER =
    "/* Generated by Titan: module private declarations. */"


-- Lazily allocate a canonical closure upvalue slot for a sealed local
-- function or static when an executable expression lowers a first-class
-- reference to it. Wrappers and module-init closures are emitted after Pass 3
-- in deterministic source declaration order.
function coder._demand_local_func(tlcontext, decl)
    if decl._closure_upvalue == nil then
        decl._closure_upvalue = nextupvalue(tlcontext)
    end
    tlcontext.demanded_local_funcs[decl] = true
    return decl._closure_upvalue
end

function coder._demand_local_static(tlcontext, key)
    local slot = tlcontext.static_slots[key]
    if slot == nil then
        local node = assert(tlcontext.local_static_nodes[key],
            "missing local static declaration for '" .. key .. "'")
        slot = nextupvalue(tlcontext)
        node._closure_upvalue = slot
        tlcontext.static_slots[key] = slot
    end
    tlcontext.demanded_local_statics[key] = true
    return slot
end

-- Implementation notes: doc/implementation/codegen-overview.md#anatomy-of-a-generated-translation-unit
function coder.generate(modname, ast, static_deps, abi, emit_line_directives, options)
    options = options or {}
    -- Omission preserves the historical default. Reset this before any
    -- validation that may fail so a previous invocation's policy never leaks
    -- into the next generation.
    coder._emit_line_directives = emit_line_directives ~= false
    coder._coverage_source_regions = options.coverage == true or false
    coder._coverage_keep_native_lambdas = coder._coverage_source_regions
        and options.coverage_backend == "llvm-gcov"
    assert(not coder._coverage_source_regions or coder._emit_line_directives,
        "Titan-source coverage requires line directives")
    local requested_parts = options.c_parts or 1
    assert(type(requested_parts) == "number" and requested_parts >= 1
        and requested_parts % 1 == 0,
        "coder.generate c_parts must be a positive integer")
    local split_threshold = options.split_threshold ~= nil
        and options.split_threshold or coder.DEFAULT_SPLIT_THRESHOLD
    assert(type(split_threshold) == "number" and split_threshold >= 0
        and split_threshold % 1 == 0,
        "coder.generate split_threshold must be a nonnegative integer")
    local function checked_pool_limit(key, default_max)
        local value = options[key]
        if value == nil then return default_max end
        assert(math.type(value) == "integer" and value >= 0 and value <= default_max,
            string.format("coder.generate %s must be an integer in [0, %d]", key, default_max))
        return value
    end
    local string_pool_max_literal_bytes = checked_pool_limit("string_pool_max_literal_bytes", 1024)
    local string_pool_max_total_bytes = checked_pool_limit("string_pool_max_total_bytes", 65536)
    local string_pool_max_literals = checked_pool_limit("string_pool_max_literals", 2048)
    coder.prepare_coverage(ast, coder._coverage_source_regions or
        options.coverage_backend ~= nil)
    assert(type(abi) == "string" and abi ~= "",
        "coder.generate requires the compiled-module ABI")
    local staticmetadata = require "titan-compiler.staticmetadata"
    assert(staticmetadata.valid_module_name(modname),
        "coder.generate requires a valid logical module name")
    if ast._erased_registry then
        types.registry = ast._erased_registry
    end
    coder._assert_erased_boundary(ast)
    local tlcontext = {
        module = modname,
        browser_trace = options.target == "browser",
        trace_entries = {},
        prefix = mangle_qn(modname) .. "_",
        static_deps = static_deps,
        external_slots = {},
        native_fields = {},
        binary_usage = ast._binary_usage or {},
        binary_modules = ast._binary_modules or {},
        binary_registry = ast._declared_registry or types.registry,
        variables = {},
        metatables = {},
        owned_c_metatables = {},
        functions = {},
        foreign_functions = {},
        modules = {},
        -- ABI-family-prefixed diagnostic spelling -> { id, key, registry_key }.
        -- The prefix distinguishes C-bearing from C-free callable shapes whose
        -- human-readable type strings happen to collide.
        functags = {},
        functag_list = {},            -- same entries, in allocation order (for emission)
        functag_count = 0,
        array_writer_list = {},       -- constructed Array element policies
        array_writer_count = 0,
        interface_pairs = {},         -- canonical concrete/interface key -> exact pair
        interface_pair_list = {},     -- pair entries in discovery order
        callable_adapters = {},       -- frozen plan object -> translation-unit site
        callable_adapter_list = {},   -- growing discovery-order site registry
        callable_adapter_count = 0,
        bound_luas = {},              -- mangled bound-Lua-trampoline name -> { module }
        bound_stricts = {},           -- mangled bound-strict-entry name -> { module }
        static_slots = {},            -- "fqtn.name" -> module upvalue slot of a static's closure
        nominal_namespace_slots = {}, -- nominal fqtn -> module uv slot of its static-namespace table
        lambdas = {},                 -- ExpFunction nodes pending file-scope emission
        lambda_seen = {},             -- per-generation set so AST reuse re-queues lambdas
        lambda_count = 0,             -- counter for unique lambda native/Lua names
        names = {},                   -- { native C symbol, qualified Titan name } pairs for the trace name table
        source_foreign_headers = {},
        nominal_plans = {},
        nominal_plan_list = {},
        imported_nominal_layouts = options.nominal_layouts or {},
        application_nominal_layouts = options.application_nominal_layouts,
        check_only_sources = options.check_only_sources,
        check_only_binaries = options.check_only_binaries,
        private_symbols = {},
        private_symbol_seen = {},
        seal_locals = options.seal_locals == true,
        local_static_nodes = {},
        local_method_nodes = {},
        demanded_local_funcs = {},
        demanded_local_statics = {},
        demanded_local_methods = {},
        vcslow_map = {},
        vcslow_list = {},
        disable_string_pool = options.disable_string_pool == true,
        string_pool_max_literal_bytes = string_pool_max_literal_bytes,
        string_pool_max_total_bytes = string_pool_max_total_bytes,
        string_pool_max_literals = string_pool_max_literals,
        string_constant_slots = {},
        string_constant_list = {},
        string_pool_bytes = 0,
        upvalue = 0
    }

    -- An inline local foreign body may already live in the prepared source
    -- header. Its checked public C references still belong to this object.
    for module, usage in pairs(tlcontext.binary_usage) do
        local interface = tlcontext.binary_modules[module]
        for name in pairs(usage.functions or {}) do
            local member = interface and interface.members[name]
            if member and member.type._tag == "Type.CFunction" then
                coder._foreign_reference_name({ source = true, public = true,
                    module = module, name = name, type = member.type }, tlcontext)
            end
        end
    end

    local funcs = {}
    local initvars = {}
    local includes = {}
    local sigs = {}
    local initmods = {}
    local loadmods = {}
    local loadglobals = {}
    local mprefixes = {}
    local initrecs = {}
    local items = {}
    local function emit_item(kind, text)
        if not text or text == "" then return end
        items[#items + 1] = {
            kind = kind,
            text = text,
            code_bytes = (kind == "metadata") and 0 or #text,
            source_order = #items + 1,
        }
    end
    local function emit_items_from(kind, list)
        for _, text in ipairs(list) do
            emit_item(kind, text)
        end
    end
    local switch_get = {}
    local switch_set = {}
    local gvar_map = {}
    local create_meta = ""
    local moduleinit = ""
    -- Register a read-only member (an exported function or a record namespace)
    -- in the unified member map served by the module metatable. The member's
    -- value lives directly in its uv slot; `__index` pushes it, `__newindex`
    -- rejects assignment.
    local function register_readonly_member(name, slot)
        table.insert(gvar_map, render([[
            lua_pushinteger(L, $SLOT);
            lua_setfield(L, -2, $NAME);
        ]], {
            SLOT = c_integer_literal(slot),
            NAME = c_string_literal(name),
        }))
        table.insert(switch_get, render([[
            case $SLOT: {
                setobj2s(L, L->top.p - 1, &_mod->uv[$SLOT].uv);
                break;
            }
        ]], {
            SLOT = c_integer_literal(slot),
        }))
        table.insert(switch_set, render([[
            case $SLOT: {
                return luaL_error(L, "cannot assign to '%s' in Titan module '%s'", lua_tostring(L, 2), $MODSTR);
            }
        ]], {
            SLOT = c_integer_literal(slot),
            MODSTR = c_string_literal(modname),
        }))
    end

    -- Only this module and its direct `.titan` source imports may see another
    -- owner's private nominal storage; every other owner gets its public layout.
    local trusted = { [modname] = true }
    for _, node in ipairs(ast) do
        if not node._ignore and node._tag == "Ast.TopLevelImport" and node._source_import then
            trusted[node.modname] = true
        end
    end
    tlcontext.private_layout_owners = trusted
    local initctx = newcontext(tlcontext)

    allocate_upvalues(tlcontext, ast)

    local source_identity = coder._source_module_identity_name(modname)
    table.insert(sigs, render([[
        TITAN_SOURCE_LOCAL const void *$IDENTITY(void);
    ]], { IDENTITY = source_identity }))
    emit_item("pinned", definitionline() .. render([[
        TITAN_SOURCE_LOCAL const void *$IDENTITY(void) {
            static const char token = 0;
            return &token;
        }
    ]], { IDENTITY = source_identity }))

    for _, node in ipairs(ast) do
        if not node._ignore then
            local tag = node._tag
            if tag == "Ast.TopLevelImport" then
                import_module(loadmods, initmods, sigs, mprefixes,
                    static_deps[node.modname] ~= true, node, tlcontext)
                if node._foreign_header then
                    tlcontext.source_foreign_headers[#tlcontext.source_foreign_headers + 1] =
                        node._foreign_header
                end
            elseif tag == "Ast.TopLevelVar" then
                codevardec(initctx, initvars, switch_get, switch_set, gvar_map, node)
            elseif tag == "Ast.TopLevelRecord" then
                local rec_code = {}
                coder._nominal_plan(initctx, node._type)
                coder._codec_emit(initctx, sigs, rec_code, node)
                coderecorddec(initctx, sigs, rec_code, initrecs, node)
                emit_items_from("callable", rec_code)
            elseif tag == "Ast.TopLevelUnion" then
                local union_code = {}
                for _, variant in ipairs(node._type.variants) do
                    coder._nominal_plan(initctx, node._type, variant)
                end
                coder._codec_emit(initctx, sigs, union_code, node)
                coder._codeuniondec(initctx, sigs, union_code, initrecs, node)
                emit_items_from("callable", union_code)
            elseif tag == "Ast.TopLevelInterface" then
                local iface_code = {}
                coder._codeinterfacedec(
                    initctx, sigs, iface_code, initrecs, node)
                emit_items_from("callable", iface_code)
            end
        end
    end
    register_reachable_owned_c_arrays(initctx, ast)

    -- Create each nominal's static-namespace table (what `m.Rec`/`m.Union`
    -- returns) before statics run, then expose public nominals as read-only
    -- module members.
    for _, node in ipairs(ast) do
        if not node._ignore
            and (node._tag == "Ast.TopLevelRecord"
                or node._tag == "Ast.TopLevelUnion") then
            local slot = tlcontext.nominal_namespace_slots[node._type.name]
            local callmeta = ""
            local constructor = node._type.functions.new
            -- Implementation notes: doc/implementation/record-constructors.md#lua-namespace-calls
            if node._tag == "Ast.TopLevelRecord"
                and constructor and not constructor.islocal then
                local callname = coder._nominal_metamethod_name(
                    node._type.name, "call")
                local callname_finish = callname .. "_finish"
                coder._record_private_symbol(tlcontext, callname_finish,
                    "record '" .. node._type.name .. "' __call finish")
                coder._record_private_symbol(tlcontext, callname,
                    "record '" .. node._type.name .. "' __call")
                table.insert(sigs, render([[
                    TITAN_MODULE_PRIVATE int $CALLNAME_finish(lua_State *L, int status,
                                                              lua_KContext context);
                    TITAN_MODULE_PRIVATE int $CALLNAME(lua_State *L);
                ]], { CALLNAME = callname,
                    CALLNAME_finish = callname_finish }))
                emit_item("callable", render([[
                    ${DEFLINE}TITAN_MODULE_PRIVATE int $CALLNAME_finish(lua_State *L, int status,
                                                              lua_KContext context) {
                        (void)status;
                        (void)context;
                        return lua_gettop(L);
                    }
                    ${DEFLINE}TITAN_MODULE_PRIVATE int $CALLNAME(lua_State *L) {
                        /* Replace the namespace receiver with its constructor;
                           every argument and result retains ordinary Lua call
                           adjustment, including nils and flexible results. */
                        lua_getfield(L, 1, "new");
                        lua_replace(L, 1);
                        lua_callk(L, lua_gettop(L) - 1, LUA_MULTRET, 0,
                                  $CALLNAME_finish);
                        return lua_gettop(L);
                    }
                ]], { CALLNAME = callname,
                    CALLNAME_finish = callname_finish,
                    DEFLINE = definitionline(node.loc) }))
                callmeta = render([[
                    lua_newtable(L);
                    lua_pushcfunction(L, $CALLNAME);
                    lua_setfield(L, -2, "__call");
                    lua_setmetatable(L, -2);
                ]], { CALLNAME = callname })
            end
            table.insert(funcs, render([[
                lua_newtable(L);
                $CALLMETA
                {
                  // set nominal_metatable[TITAN_MT_STATICS] = <statics table>
                  TValue _vmeta;
                  TString *_name = luaS_new(L, $NAME);
                  lu_byte tag = luaH_getstr(_titan_metatables, _name, &_vmeta);
                  (void)tag;
                  Table *_meta = hvalue(&_vmeta);
                  lua_assert(!tagisempty(tag));
                  TValue _key;
                  setpvalue(&_key, TITAN_MT_STATICS);
                  luaH_set(L, _meta, &_key, s2v(L->top.p - 1));
                  invalidateTMcache(_meta);
                  luaC_barrierback(L, obj2gco(_meta), s2v(L->top.p - 1));
                }
                setobj2t(L, &_mod->uv[$SLOT].uv, s2v(L->top.p - 1));
                luaC_barrierback(L, obj2gco(_mod), &_mod->uv[$SLOT].uv);
                lua_pop(L, 1);
            ]], {
                NAME = c_string_literal(node._type.name),
                SLOT = c_integer_literal(slot),
                CALLMETA = callmeta,
            }))
            if not node.islocal then
                register_readonly_member(node.name, slot)
            end
        end
    end

    local foreign_inline_bodies = {}
    local function emit_canonical_closure_init(luaname, native, strictname, functag, slot, recnsslot, namestr)
        local push_ns = recnsslot and [[
            setobj2s(L, L->top.p, &_mod->uv[$RECNSSLOT].uv);
            L->top.p++;]] or ""
        local store_ns = recnsslot and [[
            lua_setfield(L, -2, $NAMESTR);]] or ""
        return render([[
            $PUSHNS
            titan_pushmodule(L, _mod);
            lua_pushlightuserdata(L, (void*)$FUNCTAG);
            lua_pushlightuserdata(L, titan_cast_func(void*, $NATIVE));
            lua_pushlightuserdata(L, TITAN_BRAND);
            lua_pushcfunction(L, $STRICTNAME);
            lua_pushcclosure(L, $LUANAME, 5);
            setobj2t(L, &_mod->uv[$SLOT].uv, s2v(L->top.p - 1));
            luaC_barrierback(L, obj2gco(_mod), &_mod->uv[$SLOT].uv);
            $STORENS
            lua_pop(L, 1);
        ]], {
            PUSHNS = push_ns,
            STORENS = store_ns,
            RECNSSLOT = recnsslot and c_integer_literal(recnsslot) or "",
            NAMESTR = namestr and c_string_literal(namestr) or "",
            LUANAME = luaname,
            SLOT = c_integer_literal(slot),
            FUNCTAG = functag,
            NATIVE = native,
            STRICTNAME = strictname,
        })
    end
    for _, node in ipairs(ast) do
        if not node._ignore then
            local tag = node._tag
            if tag == "Ast.TopLevelForeignFunc" then
                local display = tlcontext.module .. "." .. node.name
                register_trace_name(tlcontext,
                    coder._foreign_func_name(modname, node.name), display)
                if node.islocal then
                    register_trace_name(tlcontext,
                        coder._foreign_inline_name(modname, node.name), display)
                end
                if not ast._foreign_header_output then
                    table.insert(sigs,
                        (node.islocal and "TITAN_SOURCE_LOCAL " or "extern ")
                        .. coder._foreign_function_signature(node) .. ";")
                    if node.islocal then
                        table.insert(sigs, "static inline "
                            .. coder._foreign_function_signature(node,
                                coder._foreign_inline_name(modname, node.name)) .. ";")
                        foreign_inline_bodies[#foreign_inline_bodies + 1] =
                            coder._code_foreign_inline(tlcontext, node)
                    end
                end
                local adopt_chunks, adopt_sigs =
                    coder._code_adopt_functions(tlcontext, node)
                for _, sig in ipairs(adopt_sigs) do table.insert(sigs, sig) end
                for _, chunk in ipairs(adopt_chunks) do
                    emit_item("callable", chunk)
                end
                emit_item("callable",
                    coder._code_foreign_function(tlcontext, node, false))
            elseif tag == "Ast.TopLevelFunc" or tag == "Ast.TopLevelMethod" or tag == "Ast.TopLevelStatic" then
                codefuncdec(tlcontext, node)
                table.insert(sigs, node._sig)
                local fn_group = { node._body }
                if tag == "Ast.TopLevelFunc" and not node.islocal then
                    fn_group[#fn_group + 1] = node._luabody
                    fn_group[#fn_group + 1] = node._strictbody
                    if node._closure_upvalue then
                        -- Build the canonical closure once into its shadow slot;
                        -- `m.f` is served from that same slot via the module
                        -- metatable, so internal references and `m.f` denote one
                        -- identity. The closure carries its function-type tag
                        -- (upvalue[1]), native entry pointer (upvalue[2]),
                        -- fixed closure brand (upvalue[3]), and trailing strict
                        -- entry (upvalue[4]).
                        table.insert(funcs, emit_canonical_closure_init(
                            func_luaname(tlcontext.module, node.name, node.islocal),
                            func_name(tlcontext.module, node.name, node.islocal),
                            coder._func_strictname(tlcontext.module, node.name, node.islocal),
                            function_type_tag(tlcontext, node._type),
                            node._closure_upvalue))
                        register_readonly_member(node.name, node._closure_upvalue)
                    else
                        error("BUG: exported function '" .. node.name
                            .. "' has no canonical-closure slot")
                    end
                elseif tag == "Ast.TopLevelFunc" and node.islocal then
                    if not tlcontext.seal_locals and node._closure_upvalue then
                        -- A referenced `local` function has no module-table entry, so
                        -- emit its Lua entry and build its canonical closure straight
                        -- into the shadow slot.
                        fn_group[#fn_group + 1] = node._luabody
                        fn_group[#fn_group + 1] = node._strictbody
                        table.insert(funcs, emit_canonical_closure_init(
                            func_luaname(tlcontext.module, node.name, node.islocal),
                            func_name(tlcontext.module, node.name, node.islocal),
                            coder._func_strictname(tlcontext.module, node.name, node.islocal),
                            function_type_tag(tlcontext, node._type),
                            node._closure_upvalue))
                    end
                elseif tag == "Ast.TopLevelMethod" then
                    if not (tlcontext.seal_locals and node.islocal) then
                        fn_group[#fn_group + 1] = node._luabody
                        -- Emit the bound-method trampolines for every method, so a
                        -- bind site `obj:m` (here or in a module that only has this
                        -- module's `.so`) turns the method into a function value.
                        codemethodtrampoline(tlcontext, node)
                        table.insert(sigs, node._boundsig)
                        fn_group[#fn_group + 1] = node._boundbody
                    end
                elseif tag == "Ast.TopLevelStatic" then
                    if not (tlcontext.seal_locals and node.islocal) then
                        fn_group[#fn_group + 1] = node._luabody
                        fn_group[#fn_group + 1] = node._strictbody
                        -- Build the static's canonical 5-upvalue closure once into
                        -- its shadow slot. Public statics are also installed into
                        -- the record's static-namespace table; local record functions remain
                        -- reachable to Titan code through direct/static-slot paths.
                        table.insert(funcs, emit_canonical_closure_init(
                            static_luaname(node._type),
                            static_name(node._type),
                            coder._static_strictname(node._type),
                            function_type_tag(tlcontext,
                                types.Function(node._type.params, node._type.rettypes, false,
                                    node._type.varargtype,
                                    node._type.flexrettype)),
                            node._closure_upvalue,
                            not node.islocal and tlcontext.nominal_namespace_slots[node._type.fqtn] or nil,
                            not node.islocal and node.name or nil))
                    end
                end
                emit_item("callable", table.concat(fn_group, "\n\n"))
            elseif node._module_initializer or tag == "Ast.StatBlock" then
                codeinitializerdec(tlcontext, node)
                table.insert(sigs, node._sig)
                emit_item("pinned", node._body)
                moduleinit = render([[
                    $NAME(L, _mod, NULL);
                ]], {
                    NAME = module_initializer_name(tlcontext),
                })
            else
                -- ignore other nodes in second pass
            end
        end
    end
    for _, body in ipairs(foreign_inline_bodies) do table.insert(sigs, body) end
    -- Drain pending lambdas to file scope. A lambda nested inside another lambda
    -- is registered only while the outer one's body is emitted, so re-read the
    -- length each iteration rather than snapshotting. Forward declarations go in
    -- $SIGS (ahead of every body) so any emission order resolves.
    do
        local i = 1
        while i <= #tlcontext.lambdas do
            local lnode = tlcontext.lambdas[i]
            codelambdadec(tlcontext, lnode)
            table.insert(sigs, lnode._sig)
            emit_item("callable", table.concat({
                lnode._body,
                lnode._luabody,
                lnode._strictbody,
            }, "\n\n"))
            i = i + 1
        end
    end

    -- Pass 3b: under `seal_locals`, emit Lua/strict/bound wrappers and
    -- canonical closure initializers only for local declarations demanded
    -- during Pass 1–3 lowering, in deterministic source declaration order.
    if tlcontext.seal_locals then
        for _, node in ipairs(ast) do
            if not node._ignore and node.islocal then
                local tag = node._tag
                if tag == "Ast.TopLevelFunc"
                    and tlcontext.demanded_local_funcs[node] then
                    table.insert(sigs, coder._emit_func_wrappers(tlcontext, node))
                    emit_item("callable", table.concat({
                        node._luabody,
                        node._strictbody,
                    }, "\n\n"))
                    table.insert(funcs, emit_canonical_closure_init(
                        func_luaname(tlcontext.module, node.name, node.islocal),
                        func_name(tlcontext.module, node.name, node.islocal),
                        coder._func_strictname(tlcontext.module, node.name, node.islocal),
                        function_type_tag(tlcontext, node._type),
                        assert(node._closure_upvalue)))
                elseif tag == "Ast.TopLevelStatic"
                    and tlcontext.demanded_local_statics[
                        node._type.fqtn .. "." .. node._type.name] then
                    table.insert(sigs, coder._emit_func_wrappers(tlcontext, node))
                    emit_item("callable", table.concat({
                        node._luabody,
                        node._strictbody,
                    }, "\n\n"))
                    table.insert(funcs, emit_canonical_closure_init(
                        static_luaname(node._type),
                        static_name(node._type),
                        coder._static_strictname(node._type),
                        function_type_tag(tlcontext,
                            types.Function(node._type.params, node._type.rettypes, false,
                                node._type.varargtype,
                                node._type.flexrettype)),
                        assert(node._closure_upvalue)))
                elseif tag == "Ast.TopLevelMethod"
                    and tlcontext.demanded_local_methods[
                        node._type.fqtn .. ":" .. node._type.name] then
                    table.insert(sigs, coder._emit_func_wrappers(tlcontext, node))
                    codemethodtrampoline(tlcontext, node)
                    table.insert(sigs, node._boundsig)
                    emit_item("callable", table.concat({
                        node._luabody,
                        node._boundbody,
                    }, "\n\n"))
                end
            end
        end
    end

    -- Emit deduplicated cold-path value-call helpers after all native bodies,
    -- lambdas, and sealed local wrappers so every nominal/owned-C metatable
    -- slot they reference is registered before module init finalization.
    coder._emit_vcslow_helpers(tlcontext, sigs, emit_item)

    -- Capture reconstruction can introduce ordinary type identities and
    -- conversion helpers, so emit it before the dependency/writer fixpoints.
    local transfer_source_code = {}
    coder._transfer_emit_sources(tlcontext, sigs, transfer_source_code)
    emit_items_from("callable", transfer_source_code)

    -- Array constructors encountered while emitting functions/lambdas have
    -- now frozen the complete module-local writer inventory.
    local array_writer_inits = {}
    local array_writer_code = {}
    coder._emit_array_writers(
        tlcontext, sigs, array_writer_code, array_writer_inits)
    emit_items_from("callable", array_writer_code)
    -- Prepare the complete concrete/Interface pair inventory before sorting or
    -- emitting it. A field-snapshot conversion can itself construct a nested
    -- Interface or callable view, so this growing drain is the one fixpoint
    -- that discovers every wrapper/adaptor obligation deterministically.
    do
        local i = 1
        while i <= #tlcontext.interface_pair_list do
            coder._prepare_interface_pair_wrapper(
                tlcontext, tlcontext.interface_pair_list[i])
            i = i + 1
        end
    end

    -- Interface method arrays live in this Lua state's module native payload.
    -- Exact slots point at concrete methods; adjusted slots point at private
    -- relation-free adapters emitted from checker-frozen action graphs. They
    -- are filled only after imported native symbols have been recovered, on
    -- fresh module initialization, and before user initializers can
    -- construct a wrapper. Field-only Interfaces need no zero-length C array;
    -- their wrapper payload is empty and their snapshots live in uservalues.
    local interface_pair_inits = {}
    local emitted_adapter_cap_assert = false
    table.sort(tlcontext.interface_pair_list, function(left, right)
        return util.bytewise_less(left.key, right.key)
    end)
    for _, pair in ipairs(tlcontext.interface_pair_list) do
        for index, mapping in ipairs(pair.methods) do
            if mapping.slot_kind == "adapter" then
                if not emitted_adapter_cap_assert then
                    table.insert(sigs, render([[
                        typedef char $NAME[
                            (TITAN_VARARG_MAX == 200) ? 1 : -1];
                    ]], {
                        NAME = tlcontext.prefix
                            .. "interface_adapter_vararg_cap_must_match",
                    }))
                    emitted_adapter_cap_assert = true
                end
                local adapter_sig, adapter_body =
                    coder._emit_interface_adapter(
                        tlcontext, pair, index, mapping)
                table.insert(sigs, adapter_sig)
                emit_item("callable", adapter_body)
            end
        end
        if #pair.methods > 0 then
            tlcontext.native_fields[pair.id] = render([[
                TitanInterfaceMethod $ID[$COUNT];
            ]], {
                ID = pair.id,
                COUNT = c_integer_literal(#pair.methods),
            })
        end
        local wrapper_sig, wrapper_body =
            coder._emit_interface_pair_wrapper(pair)
        table.insert(sigs, wrapper_sig)
        emit_item("callable", wrapper_body)
        for index, mapping in ipairs(pair.methods) do
            local entry = mapping.slot_kind == "adapter"
                and assert(pair.adapter_ids[index])
                or method_name(mapping.concrete)
            if mapping.slot_kind ~= "adapter" then
                local module = mapping.concrete.fqtn:match("^(.*)[.]")
                entry = coder._external_reference(tlcontext, module, entry)
            end
            table.insert(interface_pair_inits, render([[
                $ID[$INDEX] = titan_cast_func(
                    TitanInterfaceMethod, $METHOD);
            ]], {
                ID = coder._module_native_ref(tlcontext, pair.id),
                INDEX = c_integer_literal(index - 1),
                METHOD = entry,
            }))
        end
        table.insert(interface_pair_inits, render([[
            {
                Table *_titan_interface_concrete_metatable =
                    hvalue(&_mod->uv[$CONCRETE_METATABLE].uv);
                Table *_titan_interface_target_metatable =
                    hvalue(&_mod->uv[$INTERFACE_METATABLE].uv);
                TValue _titan_interface_key;
                TValue _titan_interface_existing;
                sethvalue(L, &_titan_interface_key,
                    _titan_interface_target_metatable);
                lu_byte _titan_interface_existing_tag = luaH_get(
                    _titan_interface_concrete_metatable,
                    &_titan_interface_key,
                    &_titan_interface_existing);
                if (tagisempty(_titan_interface_existing_tag)) {
                    titan_ensure_stack(L, 3);
                    sethvalue(L, s2v(L->top.p),
                        _titan_interface_concrete_metatable);
                    L->top.p++;
                    sethvalue(L, s2v(L->top.p),
                        _titan_interface_target_metatable);
                    L->top.p++;
                    titan_pushmodule(L, _mod);
                    lua_pushcclosure(L, $WRAPPER, 1);
                    lua_rawset(L, -3);
                    lua_pop(L, 1);
                }
            }
        ]], {
            CONCRETE_METATABLE =
                c_integer_literal(pair.concrete_metatable_slot),
            INTERFACE_METATABLE =
                c_integer_literal(pair.interface_metatable_slot),
            WRAPPER = pair.wrapper_id,
        }))
    end

    -- Closure-adapter emission is deliberately a growing drain: nested
    -- callable component operations are discovered only while an enclosing
    -- adapter body is rendered. All declarations still land in $SIGS before
    -- every function body, and function tags/trace names are finalized only
    -- after this registry is complete.
    do
        local i = 1
        while i <= #tlcontext.callable_adapter_list do
            if not emitted_adapter_cap_assert then
                table.insert(sigs, render([[
                    typedef char $NAME[
                        (TITAN_VARARG_MAX == 200) ? 1 : -1];
                ]], {
                    NAME = tlcontext.prefix
                        .. "callable_adapter_vararg_cap_must_match",
                }))
                emitted_adapter_cap_assert = true
            end
            local site = tlcontext.callable_adapter_list[i]
            local adapter_sig, adapter_body =
                coder._emit_callable_adapter(tlcontext, site)
            table.insert(sigs, adapter_sig)
            local adapter_group = { adapter_body }
            local transfer_entry = coder._transfer_register_adapter(tlcontext, site)
            if transfer_entry then
                coder._transfer_emit_entry(tlcontext, sigs, adapter_group, transfer_entry)
            end
            emit_item("callable", table.concat(adapter_group, "\n\n"))
            i = i + 1
        end
    end

    local manifest_code = {}
    coder._transfer_emit_manifest(tlcontext, sigs, manifest_code)
    emit_items_from("pinned", manifest_code)

    if #switch_get > 0 then
        local indexname = coder._module_metamethod_name(modname, "index")
        local newindexname = coder._module_metamethod_name(modname, "newindex")
        coder._record_private_symbol(tlcontext, indexname, "module __index")
        coder._record_private_symbol(tlcontext, newindexname, "module __newindex")
        table.insert(sigs, render([[
            TITAN_MODULE_PRIVATE int $INDEXNAME(lua_State *L);
            TITAN_MODULE_PRIVATE int $NEWINDEXNAME(lua_State *L);
        ]], {
            INDEXNAME = indexname,
            NEWINDEXNAME = newindexname,
        }))
        emit_item("callable", render([[
            ${DEFLINE}TITAN_MODULE_PRIVATE int $INDEXNAME(lua_State *L) {
                CClosure *_me = clCvalue(s2v(L->ci->func.p));
                Udata *_mod = uvalue(&_me->upvalue[0]);
                TValue _indexv;
                lu_byte _indextag = luaH_get(hvalue(&_me->upvalue[1]), s2v(L->ci->func.p + 2), &_indexv);
                if(TITAN_UNLIKELY(tagisempty(_indextag))) {
                    return luaL_error(L,
                        "member '%s' does not exist in Titan module '%s'",
                        lua_tostring(L, 2), $MODSTR);
                }
                switch(ivalue(&_indexv)) {
                    $SWITCH_GET
                }
                return 1;
            }

            ${DEFLINE}TITAN_MODULE_PRIVATE int $NEWINDEXNAME(lua_State *L) {
                CClosure *_me = clCvalue(s2v(L->ci->func.p));
                Udata *_mod = uvalue(&_me->upvalue[0]);
                TValue *_value = s2v(L->ci->func.p + 3);
                /* _mod/_value are used only by writable-variable cases; a module
                   with only read-only members (functions/records) leaves them
                   untouched, so discard explicitly to stay warning-clean. */
                (void)_mod; (void)_value;
                TValue _indexv;
                lu_byte _indextag = luaH_get(hvalue(&_me->upvalue[1]), s2v(L->ci->func.p + 2), &_indexv);
                if(TITAN_UNLIKELY(tagisempty(_indextag))) {
                    return luaL_error(L,
                        "member '%s' does not exist in Titan module '%s'",
                        lua_tostring(L, 2), $MODSTR);
                }
                switch(ivalue(&_indexv)) {
                    $SWITCH_SET
                }
                return 1;
            }
         ]], {
            DEFLINE = definitionline(),
            INDEXNAME = coder._module_metamethod_name(modname, "index"),
            NEWINDEXNAME = coder._module_metamethod_name(
                modname, "newindex"),
            MODSTR = c_string_literal(modname),
            SWITCH_GET = table.concat(switch_get, "\n"),
            SWITCH_SET = table.concat(switch_set, "\n"),
        }))

        create_meta = render([[
            luaL_newmetatable(L, $MODMETA); /* push metatable */
            /* protect it */
            lua_pushliteral(L, $MODNAME);
            lua_setfield(L, -2, "__metatable");
            /* Map from var names to slots */
            lua_newtable(L);
            $GVARMAP
            /* Store __index in metatable */
            titan_pushmodule(L, _mod);
            lua_pushvalue(L, -2);
            lua_pushcclosure(L, $INDEXNAME, 2);
            lua_setfield(L, -3, "__index");
            /* Store __newindex in metatable */
            titan_pushmodule(L, _mod);
            lua_pushvalue(L, -2);
            lua_pushcclosure(L, $NEWINDEXNAME, 2);
            lua_setfield(L, -3, "__newindex");
            /* Set metatable on the module udata */
            titan_pushmodule(L, _mod);
            lua_pushvalue(L, -3);
            lua_setmetatable(L, -2);
            /* Pop module, varmap, and metatable */
            lua_pop(L, 3);
        ]], {
            INDEXNAME = coder._module_metamethod_name(modname, "index"),
            NEWINDEXNAME = coder._module_metamethod_name(modname, "newindex"),
            MODMETA = c_string_literal("Titan module " .. modname .. " metatable"),
            MODNAME = c_string_literal("Titan module " .. modname),
            GVARMAP = table.concat(gvar_map, "\n")
        })
    end

    local nslots = initctx.nslots

    -- Calls can relocate the stack even when an initializer needs no GC
    -- temporaries. Root slots and a saved stack base are independent needs.
    local baseoff = initctx.uses_base_off
        and "\n            ptrdiff_t _base_off = savestack(L, _base);" or ""
    if nslots > 0 then
        table.insert(initvars, 1, render([[
            titan_ensure_stack(L, $NSLOTS);
            StkId _base = L->top.p;
            L->top.p += $NSLOTS;
            for(StkId _s = L->top.p - 1; _base <= _s; _s--) {
                setnilvalue2s(_s);
            }$BASEOFF
        ]], {
            NSLOTS = c_integer_literal(nslots),
            BASEOFF = baseoff,
        }))
    elseif initctx.uses_base_off then
        table.insert(initvars, 1, [[
            StkId _base = L->top.p;
            ptrdiff_t _base_off = savestack(L, _base);
        ]])
    end
    if nslots > 0 or initctx.uses_base_off then
        table.insert(initvars, "L->top.p = _base;")
    end

    -- The generic-aware checker freezes a detached declared graph before it
    -- replaces every code-facing annotation and the active registry with their
    -- erased forms. Preserve ordinary callers which have no separate graph.
    local metadata_type = rawget(ast, "_declared_type")
    if metadata_type == nil then metadata_type = ast._type end
    local serialized_type = types.serialize(metadata_type)
    local encoded_layouts = assert(coder._own_nominal_layouts(modname, ast, initctx))
    local metadata, metadata_err =
        staticmetadata.render(modname, abi, serialized_type, encoded_layouts,
            coder._sorted_keys(mprefixes),
            options.source_requirements, options.dynamic_providers,
            options.link_inputs, options.link_provider)
    assert(metadata, metadata_err)
    local initializer, initializer_err =
        staticmetadata.c_initializer(metadata)
    assert(initializer, initializer_err)
    -- The payload is external on Wasm, so its name takes the compiler-private
    -- separator, which no module protocol function or ASCII C name contains.
    emit_item("metadata", render(coder.modmetadata, {
        METADATANAME = coder._private_symbol(modname, "titan_metadata"),
        METADATA = initializer,
    }))

    emit_item("pinned", render(modtypes, {
        DEFLINE = definitionline(),
        TYPESNAME = tlcontext.prefix .. "types",
        TYPES = c_string_literal(serialized_type),
    }))
    emit_item("pinned", definitionline() .. render([[
        int $TYPESNAME(lua_State *L) {
            static const char layouts[] = $TYPES;
            lua_pushlstring(L, layouts, sizeof(layouts) - 1);
            return 1;
        }
    ]], {
        TYPESNAME = tlcontext.prefix .. "layouts",
        TYPES = c_string_literal(encoded_layouts),
    }))
    if options.source_requirements then
        emit_item("pinned", render(modtypes, {
            DEFLINE = definitionline(),
            TYPESNAME = tlcontext.prefix .. "source_requirements",
            TYPES = c_string_literal(table.concat(options.source_requirements, "\n")),
        }))
    end
    if options.dynamic_providers then
        emit_item("pinned", render(modtypes, {
            DEFLINE = definitionline(),
            TYPESNAME = tlcontext.prefix .. "dynamic_providers",
            TYPES = c_string_literal(assert(staticmetadata.encode_dynamic_providers(
                modname, options.dynamic_providers))),
        }))
    end
    if options.link_inputs then
        emit_item("pinned", render(modtypes, {
            DEFLINE = definitionline(),
            TYPESNAME = tlcontext.prefix .. "link_inputs",
            TYPES = c_string_literal(assert(staticmetadata.encode_link_inputs(options.link_inputs))),
        }))
        if options.link_provider then
            emit_item("pinned", render(modtypes, {
                DEFLINE = definitionline(),
                TYPESNAME = tlcontext.prefix .. "link_provider",
                TYPES = c_string_literal(options.link_provider),
            }))
        end
    end

    emit_item("pinned", render(modabi, {
        DEFLINE = definitionline(),
        ABINAME = tlcontext.prefix .. "abi",
    }))

    local exports_code = {}
    coder._binary_exports(tlcontext, ast, exports_code)
    emit_items_from("pinned", exports_code)
    coder._binary_imports(tlcontext, includes, loadmods, loadglobals, mprefixes)
    local binding_defs = {}
    init_data_from_other_modules(tlcontext, includes, binding_defs, loadmods, loadglobals,
        initrecs, mprefixes, static_deps)
    if #binding_defs > 0 then
        emit_item("pinned", table.concat(binding_defs, "\n"))
    end
    for _, key in ipairs(coder._sorted_keys(tlcontext.owned_c_metatables)) do
        local entry = tlcontext.owned_c_metatables[key]
        local elem_ctype = owned_primitive_sizeof_ctype(entry)
        local set_payload = ""
        local check_payload = ""
        if elem_ctype then
            set_payload = render([[
                lua_pushinteger(L, (lua_Integer)sizeof($ELEM_CTYPE));
                lua_rawsetp(L, -2, TITAN_MT_PAYLOAD);
            ]], { ELEM_CTYPE = elem_ctype })
            check_payload = render([[
                {
                    int _ptag = lua_rawgetp(L, -1, TITAN_MT_PAYLOAD);
                    if (_ptag != LUA_TNUMBER || !lua_isinteger(L, -1) ||
                        ivalue(s2v(L->top.p - 1)) != (lua_Integer)sizeof($ELEM_CTYPE)) {
                        luaL_error(L,
                            "invalid Titan owned C metatable registry entry");
                    }
                    lua_pop(L, 1);
                }
            ]], { ELEM_CTYPE = elem_ctype })
        end
        table.insert(initrecs, render([[
            luaL_getmetatable(L, $NAME);
            if (lua_isnil(L, -1)) {
                lua_pop(L, 1);
                lua_newtable(L);
                lua_pushinteger(L, TITAN_OWNED);
                lua_rawsetp(L, -2, TITAN_BRAND);
                lua_pushliteral(L, $DISPLAY);
                lua_setfield(L, -2, "__name");
                lua_pushliteral(L, $TAG);
                lua_rawsetp(L, -2, TITAN_MT_TYPE);
                titan_pushmodule(L, _mod);
                lua_rawsetp(L, -2, TITAN_MT_MOD);
                $SET_PAYLOAD
                lua_pushliteral(L, "__metatable");
                lua_pushliteral(L, $DISPLAY);
                lua_settable(L, -3);
                lua_pushvalue(L, -1);
                lua_setfield(L, LUA_REGISTRYINDEX, $NAME);
            } else {
                if (!lua_istable(L, -1)) {
                    luaL_error(L,
                        "invalid Titan owned C metatable registry entry");
                }
                int tag = lua_rawgetp(L, -1, TITAN_BRAND);
                if (tag != LUA_TNUMBER || !lua_isinteger(L, -1) ||
                    ivalue(s2v(L->top.p - 1)) != TITAN_OWNED) {
                    luaL_error(L,
                        "invalid Titan owned C metatable registry entry");
                }
                lua_pop(L, 1);
                {
                    int _ttag = lua_rawgetp(L, -1, TITAN_MT_TYPE);
                    size_t _tlen = 0;
                    const char *_tstr = (_ttag == LUA_TSTRING)
                        ? lua_tolstring(L, -1, &_tlen) : NULL;
                    if (_tstr == NULL || _tlen != sizeof($TAG) - 1 ||
                        memcmp(_tstr, $TAG, sizeof($TAG) - 1) != 0) {
                        luaL_error(L,
                            "invalid Titan owned C metatable registry entry");
                    }
                    lua_pop(L, 1);
                }
                $CHECK_PAYLOAD
            }
            setobj2t(L, &_mod->uv[$INDEX].uv, s2v(L->top.p - 1));
            luaC_barrierback(L, obj2gco(_mod), &_mod->uv[$INDEX].uv);
            lua_pop(L, 1);
        ]], {
            NAME = c_string_literal(entry.registry_key),
            DISPLAY = c_string_literal(entry.name),
            TAG = c_string_literal(entry.tag),
            INDEX = c_integer_literal(entry.slot),
            SET_PAYLOAD = set_payload,
            CHECK_PAYLOAD = check_payload,
        }))
    end

    -- Function-type tags are published/recovered through the Lua registry and
    -- retained in the module's per-state native payload. C-free function
    -- types share registry keys across modules. Portable C-bearing graphs use
    -- their structural metadata identity; header-defined graphs remain scoped
    -- to the defining module because imported C type identity is module-local.
    local initfunctags = {}
    local functag_decls = {}
    local functag_defs = {}
    for _, entry in ipairs(tlcontext.functag_list) do
        tlcontext.native_fields[entry.id] = "const char *" .. entry.id .. ";"
        coder._record_private_symbol(tlcontext, entry.tag_symbol,
            "function type tag " .. tostring(entry.index))
        table.insert(functag_decls, render([[
            extern TITAN_MODULE_PRIVATE const char $TAGNAME[];
        ]], {
            TAGNAME = entry.tag_symbol,
        }))
        table.insert(functag_defs, render([[
            TITAN_MODULE_PRIVATE const char $TAGNAME[] = $TAG;
        ]], {
            TAGNAME = entry.tag_symbol,
            TAG = c_string_literal(entry.tag),
        }))
        table.insert(initfunctags, render([[
            $ID = titan_publish_function_type_tag(L, $KEYSTR, $TAGNAME);
        ]], {
            KEYSTR = c_string_literal("Titan function type " .. entry.key .. " tag"),
            ID = coder._module_native_ref(tlcontext, entry.id),
            TAGNAME = entry.tag_symbol,
        }))
    end
    if #functag_defs > 0 then
        emit_item("pinned", table.concat(functag_defs, "\n"))
    end
    -- Trace name table (deliverable 2): map each native C symbol this module
    -- generates -> its qualified Titan source name, into the shared registry
    -- sub-table registry[TITAN_NAMES_KEY] (lazily created — multiple modules
    -- contribute). errorhandler looks each native frame's symbol up here to show
    -- the qualified name instead of the mangled C symbol.
    local initnames = ""
    if #tlcontext.names > 0 then
        local setnames = {}
        for _, pair in ipairs(tlcontext.names) do
            local statement = tlcontext.browser_trace and [[
                lua_pushliteral(L, $SYM);
                lua_pushliteral(L, $QUAL);
                lua_rawset(L, -3);
            ]] or [[
                lua_pushliteral(L, $QUAL);
                lua_setfield(L, -2, $SYM);
            ]]
            table.insert(setnames, render(statement, {
                SYM = c_string_literal(
                    coder._linkage_symbol_name(pair[1])),
                QUAL = c_string_literal(pair[2]),
            }))
        end
        initnames = render([[
            lua_getfield(L, LUA_REGISTRYINDEX, $NAMESKEY);
            if(lua_isnil(L, -1)) {
                lua_pop(L, 1);
                lua_newtable(L);
                lua_pushvalue(L, -1);
                lua_setfield(L, LUA_REGISTRYINDEX, $NAMESKEY);
            }
            $SETNAMES
            lua_pop(L, 1); /* pop the names table */
        ]], {
            NAMESKEY = "TITAN_NAMES_KEY",
            SETNAMES = table.concat(setnames, "\n"),
        })
        if tlcontext.browser_trace then
            initnames = render([[
                lua_pushliteral(L, TITAN_NAMES_KEY);
                lua_rawget(L, LUA_REGISTRYINDEX);
                if(lua_isnil(L, -1)) {
                    lua_pop(L, 1);
                    lua_newtable(L);
                    lua_pushliteral(L, TITAN_NAMES_KEY);
                    lua_pushvalue(L, -2);
                    lua_rawset(L, LUA_REGISTRYINDEX);
                }
                $SETNAMES
                lua_pop(L, 1);
            ]], { SETNAMES = table.concat(setnames, "\n") })
        end
    end
    local earlytrace = ""
    if tlcontext.browser_trace then
        local symbols, entries = {}, {}
        for symbol in pairs(tlcontext.trace_entries) do symbols[#symbols + 1] = symbol end
        table.sort(symbols, util.bytewise_less)
        for _, symbol in ipairs(symbols) do
            entries[#entries + 1] = render([[
                lua_pushcfunction(L, $SYMBOL);
                lua_pushboolean(L, 1);
                lua_rawset(L, -3);
            ]], { SYMBOL = symbol })
        end
        earlytrace = render([[
            lua_pushliteral(L, TITAN_ENTRIES_KEY);
            lua_rawget(L, LUA_REGISTRYINDEX);
            if(lua_isnil(L, -1)) {
                lua_pop(L, 1);
                lua_newtable(L);
                lua_pushliteral(L, TITAN_ENTRIES_KEY);
                lua_pushvalue(L, -2);
                lua_rawset(L, LUA_REGISTRYINDEX);
            }
            $ENTRIES
            lua_pop(L, 1);
        ]], { ENTRIES = table.concat(entries, "\n") }) .. "\n" .. initnames
        initnames = ""
    end

    -- Error recovery reads these constants without interning. Root each one in
    -- the module before initializing dependencies or invoking generated code.
    local initrecoverystrings = {}
    local recoveryliterals = {}
    for literal in pairs(tlcontext.recovery_strings or {}) do
        recoveryliterals[#recoveryliterals + 1] = literal
    end
    table.sort(recoveryliterals, util.bytewise_less)
    for _, literal in ipairs(recoveryliterals) do
        table.insert(initrecoverystrings, render([[
            {
                TString *_recovery_string = luaS_newliteral(L, $LITERAL);
                setsvalue(L, &_mod->uv[$INDEX].uv, _recovery_string);
                luaC_barrierback(L, obj2gco(_mod), &_mod->uv[$INDEX].uv);
            }
        ]], {
            LITERAL = literal,
            INDEX = c_integer_literal(tlcontext.recovery_strings[literal]),
        }))
    end

    local max_uv = options.max_module_upvalues or 0xFFFF
    assert(type(max_uv) == "number" and max_uv >= 1 and max_uv <= 0xFFFF
        and max_uv % 1 == 0,
        "coder.generate max_module_upvalues must be an integer in 1..65535")
    assert(tlcontext.upvalue <= max_uv,
        ("module '%s' requires %d module-state slots; Lua supports at most %d")
        :format(modname, tlcontext.upvalue, max_uv))
    local initstringconsts = ""
    if #tlcontext.string_constant_list > 0 then
        if tlcontext.upvalue >= max_uv then
            local retry_options = {}
            for k, v in pairs(options) do retry_options[k] = v end
            retry_options.disable_string_pool = true
            return coder.generate(modname, ast, static_deps, abi,
                emit_line_directives, retry_options)
        end
        local pool_slot = nextupvalue(tlcontext)
        tlcontext.native_fields["string_pool"] = "UValue *string_pool;"
        local consts_name = coder._private_symbol(modname, "string_consts")
        coder._record_private_symbol(tlcontext, consts_name,
            "module string constant pool table")
        local entries = {}
        for _, str in ipairs(tlcontext.string_constant_list) do
            entries[#entries + 1] = "  { " .. tostring(#str) .. "u, "
                .. c_string_literal(str) .. " },"
        end
        emit_item("pinned", definitionline() .. render([[
static const TitanStringConst $NAME[] = {
$ENTRIES
};
]], {
            NAME = consts_name,
            ENTRIES = table.concat(entries, "\n"),
        }))
        initstringconsts = render([[
            $FIELD = titan_init_string_pool(L, _mod, $SLOT, $NAME, $COUNT);
        ]], {
            FIELD = coder._module_native_ref(tlcontext, "string_pool"),
            SLOT = c_integer_literal(pool_slot),
            NAME = consts_name,
            COUNT = tostring(#tlcontext.string_constant_list) .. "u",
        })
    end
    if tlcontext.browser_trace then
        for _, node in ipairs(ast) do
            if not node._ignore and node._tag == "Ast.TopLevelImport" and node.modname == "titan.lua" then
                tlcontext.browser_storage = true
                tlcontext.browser_process = true
            end
        end
        if tlcontext.browser_storage then
            table.insert(sigs, 'TITAN_WASM_IMPORT("titan_browser_vfs_linked") int titan_browser_vfs_linked(void);')
            moduleinit = "(void)titan_browser_vfs_linked();\n" .. moduleinit
        end
        if tlcontext.browser_process then
            table.insert(sigs, 'TITAN_WASM_IMPORT("titan_browser_process_linked") int titan_browser_process_linked(void);')
            moduleinit = "(void)titan_browser_process_linked();\n" .. moduleinit
        end
    end
    local preload_name = coder._private_symbol(modname, "register_preload")
    coder._record_private_symbol(tlcontext, preload_name,
        "module preload helper")
    local native_resolver = coder._private_symbol(modname, "native_symbol")
    emit_item("pinned", render(init, {
        DEFLINE = definitionline(),
        INITNAME = tlcontext.prefix .. 'init',
        NATIVETYPE = tlcontext.prefix .. 'native_data',
        NATIVERESOLVER = native_resolver,
        LUAOPEN_NAME = 'luaopen_' .. mangle_qn(modname),
        PRELOADNAME = preload_name,
        PRELOADMODNAME = c_string_literal(modname),
        INITRECOVERYSTRINGS = earlytrace ~= "" and
            earlytrace .. "\n" .. table.concat(initrecoverystrings, "\n") or
            table.concat(initrecoverystrings, "\n"),
        INITMODULES = table.concat(initmods, "\n"),
        LOADMODULES1 = table.concat(loadmods, "\n"),
        LOADGLOBALS = table.concat(loadglobals, "\n"),
        INITSTRINGCONSTS = initstringconsts,
        INITFUNCTAGS = table.concat(initfunctags, "\n"),
        INITPAIRS = table.concat(interface_pair_inits, "\n"),
        INITARRAYWRITERS = table.concat(array_writer_inits, "\n"),
        INITVARS = table.concat(initvars, "\n"),
        INITRECORDS = table.concat(initrecs, "\n"),
        FUNCS = table.concat(funcs, "\n"),
        INITNAMES = initnames,
        MODNAMESTR = c_string_literal("Titan module " .. modname),
        INITSOURCEIDENTITY = render([[
            setpvalue(&_mod->uv[$INDEX].uv, (void *)$IDENTITY());
        ]], {
            INDEX = c_integer_literal(tlcontext.source_identity_upvalue),
            IDENTITY = source_identity,
        }),
        INITARRAYMETA = render([[
            {
                Table *_array_metatable;
                Table *_const_array_metatable;
                titan_array_metatables(
                    L, &_array_metatable, &_const_array_metatable);
                sethvalue(L, &_mod->uv[$MUTABLE_INDEX].uv,
                    _array_metatable);
                luaC_barrierback(L, obj2gco(_mod),
                    &_mod->uv[$MUTABLE_INDEX].uv);
                sethvalue(L, &_mod->uv[$CONST_INDEX].uv,
                    _const_array_metatable);
                luaC_barrierback(L, obj2gco(_mod),
                    &_mod->uv[$CONST_INDEX].uv);
            }
        ]], {
            MUTABLE_INDEX = c_integer_literal(
                tlcontext.array_metatable_upvalue),
            CONST_INDEX = c_integer_literal(
                tlcontext.const_array_metatable_upvalue),
        }),
        CREATEMETA = create_meta,
        MODULEINIT = moduleinit,
        NUPVALS = tlcontext.upvalue
    }))

    emit_item("pinned", render(postamble, {
        DEFLINE = definitionline(),
        LUAOPEN_NAME = 'luaopen_' .. mangle_qn(modname),
        LOGICALNAME = c_string_literal(modname),
        INITNAME = tlcontext.prefix .. 'init',
    }))
    emit_item("pinned", coder._binary_resolver(tlcontext, ast))
    -- The runtime prefix comes first; this module's checked C environment
    -- precedes every generated Titan declaration header.
    local ffi_header = ast._ffi_header_output
        or (ast._ffi_header and ast._ffi_header.filename)
        or (modname:gsub("[.]", "/") .. ".ffi.h")
    local foreignimports = {
        "#include " .. c_header_name(ffi_header),
    }
    if ast._foreign_header_output then
        foreignimports[#foreignimports + 1] =
            "#include " .. c_header_name(ast._foreign_header_output)
    else
        for _, header in ipairs(tlcontext.source_foreign_headers) do
            foreignimports[#foreignimports + 1] =
                "#include " .. c_header_name(header)
        end
    end
    if tlcontext.scope_anchor then
        -- The module's per-thread state scope anchor: its address names this
        -- OS thread and this module image in every token the module
        -- publishes, so it has one definition per image, however many C
        -- parts the module is split into (Implementation notes:
        -- doc/implementation/foreign-functions.md#state-scopes).
        local anchor = coder._scope_anchor_name(modname)
        table.insert(sigs, "TITAN_SOURCE_LOCAL const void *" .. anchor .. "(void);")
        emit_item("pinned", definitionline() .. render([[
            TITAN_SOURCE_LOCAL const void *$ANCHOR(void) {
                static TITAN_THREAD_LOCAL char anchor;
                return &anchor;
            }
        ]], { ANCHOR = anchor }))
    end
    local total_code_bytes = 0
    local pinned_code_bytes = 0
    local movable = {}
    for _, item in ipairs(items) do
        total_code_bytes = total_code_bytes + item.code_bytes
        if item.kind == "callable" then
            movable[#movable + 1] = item
        else
            pinned_code_bytes = pinned_code_bytes + item.code_bytes
        end
    end

    local part_count = 1
    if requested_parts > 1 and total_code_bytes >= split_threshold
        and #movable > 0 then
        part_count = math.min(requested_parts, 1 + #movable)
    end

    local sig_text = coder._nominal_declarations(tlcontext) .. "\n"
        .. coder._binary_payload(tlcontext) .. "\n"
        .. table.concat(sigs, "\n")
    if part_count > 1 and #functag_decls > 0 then
        sig_text = sig_text .. "\n" .. table.concat(functag_decls, "\n")
    end
    local module_private_def = part_count == 1
        and "#define TITAN_MODULE_PRIVATE static"
        or table.concat({
            "#if defined(_WIN32)",
            "#define TITAN_MODULE_PRIVATE",
            "#elif defined(__GNUC__) || defined(__clang__)",
            "#define TITAN_MODULE_PRIVATE __attribute__((visibility(\"hidden\")))",
            "#else",
            "#define TITAN_MODULE_PRIVATE",
            "#endif",
        }, "\n")

    local preamble_substs = {
        FIXEDPREFIX = definition_stamps()
            and require("titan-compiler.cpreamble").definition_prefix
            or require("titan-compiler.cpreamble").fixed_prefix,
        AFTERFOREIGNIMPORTS =
            require("titan-compiler.cpreamble").after_foreign_imports
            .. "\n" .. coder._native_option_declarations(definition_stamps()),
        MODULEPRIVATE = module_private_def,
        INCLUDES = table.concat(includes, "\n"),
        SIGS = sig_text,
    }
    local foreignimports_begin, foreignimports_end =
        preamble:find("$FOREIGNIMPORTS", 1, true)
    assert(foreignimports_begin)
    -- A valid C header name may contain `$identifier`. Splice these completed
    -- include lines between the rendered template halves so util.render never
    -- interprets header text as another template substitution.
    local rendered_preamble =
        render(preamble:sub(1, foreignimports_begin - 1), preamble_substs)
        .. table.concat(foreignimports, "\n")
        .. render(preamble:sub(foreignimports_end + 1), preamble_substs)
    -- Report the logical modules whose direct native entry points this
    -- generated object actually references. The standalone archive protocol
    -- gate uses this use-site set so an exported but unused nominal type does
    -- not force an unrelated carried object out of a selected archive.
    local direct_native_modules = {}
    local native_bindings = {}
    local function remember_binding(name)
        native_bindings[name] = static_deps[name] == true and "direct"
            or (mprefixes[name] and "handle" or "global")
    end
    for name in pairs(mprefixes) do remember_binding(name) end
    for _, info in pairs(tlcontext.external_slots) do
        remember_binding(info.module)
    end
    for name in pairs(tlcontext.binary_usage) do
        if name ~= modname and static_deps[name] ~= true then
            remember_binding(name)
        end
    end
    for _, func in pairs(tlcontext.functions) do
        remember_binding(func.module)
        if static_deps[func.module] == true then
            direct_native_modules[func.module] = true
        end
    end
    for _, func in pairs(tlcontext.foreign_functions) do
        remember_binding(func.module)
        if static_deps[func.module] == true then
            direct_native_modules[func.module] = true
        end
    end
    for _, info in pairs(tlcontext.bound_luas) do
        remember_binding(info.module)
        if static_deps[info.module] == true then
            direct_native_modules[info.module] = true
        end
    end
    for _, info in pairs(tlcontext.bound_stricts) do
        remember_binding(info.module)
        if static_deps[info.module] == true then
            direct_native_modules[info.module] = true
        end
    end

    -- A published header plan is consumed, never re-rendered: it must have
    -- used exactly this generation's line/coverage policy, and anything else is
    -- a programming error rather than a byte to silently fall back on. With no
    -- plan this generation owns the header for its own result.
    local current_policy = coder._current_emission_policy()
    local foreign_header
    local plan = options.foreign_header_plan
    if plan then
        foreign_header = plan.contents
        if foreign_header ~= nil
            and not coder._same_emission_policy(plan.policy, current_policy) then
            error("foreign-header plan was rendered under a different " ..
                "emission policy", 0)
        end
    else
        foreign_header = coder.generate_foreign_header(
            modname, ast, tlcontext, nil, current_policy)
    end
    local private_header
    local parts = {}
    local function generated_source_preamble(index)
        if not definition_stamps() then return "" end
        local stem = options.source_output_stem or modname:gsub("[.]", "/")
        local filename = stem
            .. (index == 0 and "" or ".part" .. tostring(index)) .. ".c"
        return "#define TITAN_GENERATED_C_FILE "
            .. util.c_line_filename(filename) .. "\n"
    end
    if part_count == 1 then
        local texts = {}
        for _, item in ipairs(items) do
            texts[#texts + 1] = item.text
        end
        texts[#texts + 1] = "#if defined(__ELF__)\n#pragma GCC visibility pop\n#endif"
        local source = util.normalize_line_directives(
            rendered_preamble .. "\n\n" .. table.concat(texts, "\n\n"))
        parts[1] = {
            index = 0,
            code = generated_source_preamble(0) .. source,
            code_bytes = total_code_bytes,
        }
    else
        local guard = "TITAN_GENERATED_PRIVATE_"
            .. coder._source_private_prefix(modname, "header"):upper() .. "_H"
        private_header = util.normalize_line_directives(table.concat({
            coder.PRIVATE_HEADER_MARKER,
            "#ifndef " .. guard,
            "#define " .. guard,
            "",
            rendered_preamble,
            "#if defined(__ELF__)",
            "#pragma GCC visibility pop",
            "#endif",
            "",
            "#endif /* " .. guard .. " */",
            "",
        }, "\n"))

        local part_items = {}
        local part_loads = {}
        for p = 0, part_count - 1 do
            part_items[p] = {}
            part_loads[p] = 0
        end
        for _, item in ipairs(items) do
            if item.kind ~= "callable" then
                part_items[0][#part_items[0] + 1] = item
            end
        end
        part_loads[0] = pinned_code_bytes

        local sorted_movable = {}
        for i, item in ipairs(movable) do
            sorted_movable[i] = item
        end
        table.sort(sorted_movable, function(left, right)
            if left.code_bytes ~= right.code_bytes then
                return left.code_bytes > right.code_bytes
            end
            return left.source_order < right.source_order
        end)
        for _, item in ipairs(sorted_movable) do
            local best_part = 0
            local best_load = part_loads[0]
            for p = 1, part_count - 1 do
                if part_loads[p] < best_load then
                    best_part = p
                    best_load = part_loads[p]
                end
            end
            part_items[best_part][#part_items[best_part] + 1] = item
            part_loads[best_part] = best_load + item.code_bytes
        end

        local private_header_include = options.private_header_output
            or (modname:gsub("[.]", "/") .. ".priv.h")
        local include_line = "#include " .. c_header_name(private_header_include)
        for p = 0, part_count - 1 do
            if #part_items[p] > 0 then
                table.sort(part_items[p], function(left, right)
                    return left.source_order < right.source_order
                end)
                local texts = {
                    include_line,
                    "#if defined(__ELF__)\n#pragma GCC visibility push(protected)\n#endif",
                }
                for _, item in ipairs(part_items[p]) do
                    texts[#texts + 1] = item.text
                end
                texts[#texts + 1] = "#if defined(__ELF__)\n#pragma GCC visibility pop\n#endif"
                local idx = #parts
                parts[idx + 1] = {
                    index = idx,
                    code = generated_source_preamble(idx)
                        .. util.normalize_line_directives(table.concat(texts, "\n\n")),
                    code_bytes = part_loads[p],
                }
            end
        end
    end

    return {
        private_header = private_header,
        parts = parts,
        external_symbols = coder.external_symbols(modname, ast,
            tlcontext.seal_locals and {
                seal_locals = true,
                bound_local_methods = tlcontext.demanded_local_methods,
            } or nil),
        private_symbols = tlcontext.private_symbols,
        direct_native_modules = direct_native_modules,
        foreign_header = foreign_header,
        native_bindings = native_bindings,
        encoded_layouts = encoded_layouts,
    }
end

return core.coder
