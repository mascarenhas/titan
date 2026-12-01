local symtab = {}
local maybe3 = require "titan-compiler.maybe3"
local ast = require "titan-compiler.ast"
local types = require "titan-compiler.types"

symtab.__index = symtab

-- Implementation notes: doc/implementation/checker.md#the-symbol-table-symtablua
function symtab.new(modname)
    local current_module_decl
    if type(modname) == "string" then
        current_module_decl = ast.Decl(nil, "M", nil, false, false)
        current_module_decl._type = types.Module(modname, {}, {})
        current_module_decl._type._current_module = true
        current_module_decl._current_module = true
        current_module_decl._builtin = true
        current_module_decl._readonly = true
        current_module_decl._cvar = "_mod"
    end
    local self = {
        blocks = { {} },
        type_aliases = {},
        foreign_aliases = {},
        foreign_types = {},
        foreign_type_history = {},
        foreign_names = {},
        foreign_name_history = {},
        foreign_macro_definitions = nil,
        -- Union of the macro names actively changed by this module's ordered
        -- C-header closure.  A direct source importer replays this delta from
        -- compiler-owned source metadata instead of reparsing the generated
        -- `*.titan.h` companion as though it were a user foreign import.
        foreign_macro_changes = {},
        foreign_field_macro_cache = {},
        c_file_tags = {},
        c_prototype_tags = {},
        -- A local declaration in another module is visible only through an
        -- explicit `.titan` import that the loader resolved from source. This
        -- set deliberately does not inherit the imported module's own source
        -- dependencies.
        source_imports = {},
        -- Generic type parameters form a separate lexical type namespace. Each
        -- declaration pushes one dense binder map while its signature or body
        -- is checked; lambdas inherit the surrounding stack naturally. The
        -- declaration index keeps the canonical binder list reachable after a
        -- scope is popped, so rigid constraint evidence can resolve semantic
        -- (scope,index) identities without consulting erased carriers.
        generic_type_scopes = {},
        generic_scope_bindings = {},
        modname = modname,
        current_module_decl = current_module_decl,
    }
    return setmetatable(self, symtab)
end

function symtab:open_block(node)
    table.insert(self.blocks, {})
    if self.completion_request then
        self.completion_blocks = self.completion_blocks or {}
        self.completion_blocks[#self.blocks] = node or false
    end
end

function symtab:close_block()
    if self.completion_blocks then self.completion_blocks[#self.blocks] = nil end
    table.remove(self.blocks)
end

function symtab:with_block(body, ...)
    self:open_block((...))
    local res = body(...)
    self:close_block()
    return res
end

function symtab:add_symbol(name, decl)
    assert(#self.blocks > 0, "no blocks")
    local block = self.blocks
    block[#block][name] = decl
end

function symtab:find_symbol(name)
    local decl
    for i = #self.blocks, 1, -1 do
        decl = self.blocks[i][name]
        if decl and not self:hidden_from_initializer(decl) then
            break
        elseif decl then
            decl = nil
        end
    end
    return decl or (name == "ffi" and self.ffi_namespace) or nil
end

-- Resolve a qualified `M.` prefix without altering ordinary `find_symbol`
-- lookup. Outside function bodies, `M` falls back to the current module only
-- at a module-variable initializer frontier when no top-level namespace
-- declares `M` (preserving `local M = import ...`, `type M = Box`, foreign
-- aliases, and interfaces).
function symtab:resolve_current_module_qualifier(name)
    local binding = self:find_symbol(name)
    if binding ~= nil then
        return binding
    end
    if name == "M"
       and self.initializer_order ~= nil
       and self.current_module_decl ~= nil
       and self.blocks[1]["M"] == nil
       and self.type_aliases["M"] == nil
       and self.foreign_aliases["M"] == nil
       and not (self.interface_declarations
                and self.interface_declarations["M"] ~= nil) then
        return self.current_module_decl
    end
    return nil
end

-- Imports and module variables are the two sequential parts of top-level
-- checking. Declaration-signature passes publish every other top-level name
-- before module-variable initializers are checked, but an initializer must not
-- see an import written after it or itself/a later module variable.
function symtab:hidden_from_initializer(decl)
    local frontier = self.initializer_order
    if not frontier or type(decl) ~= "table" then return false end
    local order = decl._toplevel_order
    if not order then return false end
    if decl._tag == "Ast.TopLevelVar" then
        return order >= frontier
    end
    if decl._tag == "Ast.TopLevelImport" or
       decl._tag == "Ast.TopLevelForeignImport" then
        return order > frontier
    end
    return false
end

function symtab:source_import_visible(owner)
    local import = self.source_imports[owner]
    if not import then return false end
    -- Function signatures and bodies see every import. A module-variable
    -- initializer retains the existing source-order frontier and must not gain
    -- an owner's locals from a direct import written later.
    return not self:hidden_from_initializer(import)
end

-- Titan type aliases live in a distinct, module-wide type namespace. They are
-- intentionally absent from `blocks`: an alias is not a first-class run-time
-- value. The checker consults this table explicitly only when an otherwise
-- unbound VarName is used as the preserved static namespace of an aliased
-- record or union.
function symtab:add_type_alias(name, decl)
    self.type_aliases[name] = decl
end

function symtab:find_type_alias(name)
    return self.type_aliases[name]
end

function symtab:add_foreign_alias(name, decl)
    self.foreign_aliases[name] = decl
end

function symtab:find_foreign_alias(name)
    return self.foreign_aliases[name]
end

-- A declaration-complete header is converted from its own immutable C graph.
-- Do not retain tag owners or include provenance from the include-only pass
-- used to resolve the module's authored typedefs.
function symtab:reset_foreign_environment()
    self.foreign_types, self.foreign_type_history = {}, {}
    self.foreign_names, self.foreign_name_history = {}, {}
    self.c_file_tags, self.c_prototype_tags = {}, {}
    self._converted_c_aggregates, self._converted_c_enums = nil, nil
    self.foreign_field_macro_cache = {}
end

function symtab:push_generic_type_scope(bindings)
    assert(type(bindings) == "table", "generic type scope must be a table")
    self.generic_type_scopes[#self.generic_type_scopes + 1] = bindings
end

function symtab:pop_generic_type_scope()
    assert(#self.generic_type_scopes > 0, "no generic type scope")
    return table.remove(self.generic_type_scopes)
end

function symtab:find_type_parameter(name)
    for index = #self.generic_type_scopes, 1, -1 do
        local parameter = self.generic_type_scopes[index][name]
        if parameter then return parameter end
    end
end

function symtab:add_foreign_type(name, decl)
    self.foreign_types[name] = decl
    local history = self.foreign_type_history[name]
    if not history then
        history = {}
        self.foreign_type_history[name] = history
    end
    history[#history + 1] = {
        order = self.current_toplevel_order or 0,
        decl = decl,
    }
end

function symtab:find_foreign_type(name)
    local frontier = self.initializer_order
    if frontier then
        local history = self.foreign_type_history[name] or {}
        for i = #history, 1, -1 do
            if history[i].order <= frontier then
                return history[i].decl
            end
        end
        return nil
    end
    return self.foreign_types[name]
end

function symtab:add_foreign_name(name, decl)
    self.foreign_names[name] = decl
    local history = self.foreign_name_history[name]
    if not history then
        history = {}
        self.foreign_name_history[name] = history
    end
    history[#history + 1] = {
        order = self.current_toplevel_order or 0,
        decl = decl,
    }
end

function symtab:find_foreign_name(name)
    local frontier = self.initializer_order
    if frontier then
        local history = self.foreign_name_history[name] or {}
        for i = #history, 1, -1 do
            if history[i].order <= frontier then
                return history[i].decl
            end
        end
        return nil
    end
    return self.foreign_names[name]
end

-- Generated C hoists every foreign include before declarations and function
-- bodies. Reconstruct that final raw macro environment by seeding it from the
-- first independently parsed header, then applying only the names actively
-- defined/redefined/undefined by each later header closure. Field projection
-- classification is lazy in the checker so a later change to a transitive
-- replacement dependency is reflected when the public field token is used.
function symtab:apply_foreign_macro_changes(changes, definitions)
    for name in pairs(changes or {}) do
        self.foreign_macro_changes[name] = true
    end
    if not self.foreign_macro_definitions then
        self.foreign_macro_definitions = {}
        for name, definition in pairs(definitions or {}) do
            self.foreign_macro_definitions[name] = definition
        end
    else
        for name in pairs(changes or {}) do
            self.foreign_macro_definitions[name] =
                definitions and definitions[name] or nil
        end
    end
    self.foreign_field_macro_cache = {}
end

function symtab:find_foreign_macro_definition(name)
    if not self.foreign_macro_definitions then return nil, false end
    return self.foreign_macro_definitions[name], true
end

function symtab:foreign_macro_environment()
    return self.foreign_macro_definitions
end

function symtab:find_cached_foreign_field_macro(name)
    local cached = self.foreign_field_macro_cache[name]
    if cached == nil then
        cached = maybe3.unknown()
        self.foreign_field_macro_cache[name] = cached
    end
    assert(maybe3.validate(cached), "invalid cached foreign field macro state")
    if cached.tag == "unknown" then return nil, false end
    local projection = maybe3.get_checked(cached, "foreign field macro")
    assert(projection == nil or type(projection) == "table",
        "cached foreign field macro projection must be a table")
    return projection, true
end

function symtab:cache_foreign_field_macro(name, projection)
    assert(projection == nil or type(projection) == "table",
        "foreign field macro projection must be a table")
    self.foreign_field_macro_cache[name] = maybe3.from_optional(projection)
end

local function c_tag_provenance(provenance)
    provenance = provenance or {}
    return {
        header = provenance.header or "<unknown>",
        declaration_order = provenance.declaration_order,
        scope = provenance.scope or "file",
        definition = provenance.definition and true or false,
    }
end

local function describe_c_tag_provenance(provenance)
    provenance = c_tag_provenance(provenance)
    local order = provenance.declaration_order
        and tostring(provenance.declaration_order) or "<unknown>"
    return ("header '%s', declaration %s, scope %s")
        :format(provenance.header, order, provenance.scope)
end

local function c_tag_conflict(name, previous, kind, provenance)
    return ("conflicting C tag kinds for '%s' across foreign imports: "
        .. "%s from %s conflicts with %s from %s")
        :format(name, previous.kind,
            describe_c_tag_provenance(previous.provenance),
            kind, describe_c_tag_provenance(provenance))
end

-- File-scope C tags use one module-wide namespace shared by struct, union, and
-- enum. Same-kind declarations append provenance and reuse the same record;
-- only struct/union records normally acquire a canonical Titan aggregate.
function symtab:register_c_file_tag(name, kind, provenance, canonical)
    if type(name) ~= "string" or name == "" then
        return nil, "a file-scope C tag requires a name"
    end
    if kind ~= "struct" and kind ~= "union" and kind ~= "enum" then
        return nil, "invalid C tag kind '" .. tostring(kind) .. "'"
    end

    provenance = c_tag_provenance(provenance)
    local previous = self.c_file_tags[name]
    if previous and previous.kind ~= kind then
        return nil, c_tag_conflict(name, previous, kind, provenance)
    end

    local record = previous
    if not record then
        record = {
            name = name,
            kind = kind,
            scope = "file",
            header = provenance.header,
            provenance = provenance,
            provenances = {},
            order = self.current_toplevel_order or 0,
        }
        self.c_file_tags[name] = record
    end
    record.provenances[#record.provenances + 1] = provenance
    if canonical and not record.canonical then
        record.canonical = canonical
    end
    return record
end

-- Enum tags have no source alias in the current feature, but registering their
-- metadata here is necessary to enforce C's shared tag namespace.
function symtab:register_c_enum_tag(name, provenance, canonical)
    return self:register_c_file_tag(name, "enum", provenance, canonical)
end

-- Retrieval is frontier-aware for future checker tag aliases. During ordered
-- import conversion initializer_order is unset, so prototype references see
-- precisely the file tags registered by prior/current imports.
function symtab:find_c_file_tag(name, kind)
    local record = self.c_file_tags[name]
    if not record or (kind and record.kind ~= kind) then
        return nil
    end
    local frontier = self.initializer_order
    if frontier and record.order > frontier then
        return nil
    end
    return record
end

-- Prototype tag scope numbers are only stable within one parsed header.
-- Nesting maps by header, then scope, then base name prevents equal numeric
-- scope ids in separate headers from accidentally sharing identity.
function symtab:bind_c_prototype_tag(name, kind, scope_id, provenance,
                                     allow_outer, canonical)
    if type(name) ~= "string" or name == "" then
        return nil, "a prototype-scope C tag requires a name"
    end
    if kind ~= "struct" and kind ~= "union" and kind ~= "enum" then
        return nil, "invalid C tag kind '" .. tostring(kind) .. "'"
    end
    if scope_id == nil then
        return nil, "a prototype-scope C tag requires a stable scope id"
    end

    provenance = c_tag_provenance(provenance)
    if provenance.header == "<unknown>" then
        return nil, "a prototype-scope C tag requires header provenance"
    end

    if allow_outer then
        local outer = self:find_c_file_tag(name)
        if outer then
            if outer.kind ~= kind then
                return nil, c_tag_conflict(
                    name, outer, kind, provenance)
            end
            return outer
        end
    end

    local header_scopes = self.c_prototype_tags[provenance.header]
    if not header_scopes then
        header_scopes = {}
        self.c_prototype_tags[provenance.header] = header_scopes
    end
    local scope = header_scopes[scope_id]
    if not scope then
        scope = {}
        header_scopes[scope_id] = scope
    end

    local previous = scope[name]
    if previous and previous.kind ~= kind then
        return nil, ("conflicting C tag kinds for '%s' in prototype scope %s: "
            .. "%s from %s conflicts with %s from %s")
            :format(name, tostring(scope_id), previous.kind,
                describe_c_tag_provenance(previous.provenance),
                kind, describe_c_tag_provenance(provenance))
    end

    local record = previous
    if not record then
        record = {
            name = name,
            kind = kind,
            scope = "prototype",
            scope_id = scope_id,
            header = provenance.header,
            provenance = provenance,
            provenances = {},
        }
        scope[name] = record
    end
    record.provenances[#record.provenances + 1] = provenance
    if canonical and not record.canonical then
        record.canonical = canonical
    end
    return record
end

function symtab:set_c_tag_canonical(record, canonical)
    if not record then
        return nil, "missing C tag record"
    end
    if record.canonical then
        return record.canonical
    end
    record.canonical = canonical
    return canonical
end

-- C struct/union objects are canonical and may be completed in place by a
-- later foreign import. Outside a module-variable declaration the complete
-- translation-unit view is correct; at an initializer frontier, expose that
-- definition only if its defining import has already occurred.
function symtab:foreign_definition_visible(decl)
    if not decl.complete then return false end
    local frontier = self.initializer_order
    local order = decl._definition_order
    return not frontier or not order or order <= frontier
end

function symtab:dump()
  for i, block in ipairs(self.blocks) do
    print("BLOCK " .. i .. ":")
    for name, decl in pairs(block) do
      print(name, decl)
    end
  end
end

function symtab:find_dup(name)
    return self.blocks[#self.blocks][name]
end

return symtab
