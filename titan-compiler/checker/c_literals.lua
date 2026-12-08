local core = require "titan-compiler.checker.core"
local _ENV = core

-- C struct literals `foreign T { f = e, ... }` and the C rvalue category.
--
-- A literal is a by-value aggregate built from named member initializers.
-- Each field name resolves through the lookup that `o.f` uses, including
-- active field-macro projections, to a canonical physical path: the list of
-- real member names below `T`. Duplicate, prefix and same-union checks compare
-- those paths, so two spellings of one member collide.
--
-- Implementation notes: doc/implementation/c-ffi-expressions.md#c-struct-literals

local function physical_path(cfield)
    local projection = cfield._macro_projection
    if projection and type(projection.path) == "table" then
        return projection.path
    end
    return { cfield.name }
end

-- The aggregate reached after the first `depth` steps of `path` below `root`.
local function owner_at(root, path, depth)
    local owner = c_resolve(root)
    for index = 1, depth do
        local field = owner and owner.fields and owner.fields[path[index]]
        if not field then return nil end
        owner = c_resolve(field.type)
    end
    return owner
end

-- The first step where two paths differ; nil when one is a prefix of the
-- other (the same member, or a member and its enclosing aggregate).
local function first_difference(left, right)
    for index = 1, math.min(#left, #right) do
        if left[index] ~= right[index] then return index end
    end
    return nil
end

local function literal_type_error(typ, st)
    local resolved = c_resolve(typ)
    if not resolved
       or (resolved._tag ~= "Type.CStruct" and resolved._tag ~= "Type.CUnion")
       or not st:foreign_definition_visible(resolved)
       or resolved.has_fam then
        return "a C struct literal needs a complete struct or union type "
            .. "without a flexible array member, found " .. types.tostring(typ)
    end
end

-- Check one literal. `node.fields[i]._c_field` and `_c_path` record the
-- resolved member; the node is an rvalue of its type.
function checker._check_c_literal(node, st, errors)
    local typ = typefromnode(node.type, st, errors)
    if typ._tag == "Type.Invalid" then
        for _, field in ipairs(node.fields) do checkexp(field.exp, st, errors) end
        node._type = typ
        return
    end
    local message = literal_type_error(typ, st)
    if message then
        for _, field in ipairs(node.fields) do checkexp(field.exp, st, errors) end
        node._type = invalid(errors, node.loc, "%s", message)
        return
    end

    local seen = {}
    for _, field in ipairs(node.fields) do
        local hole = false
        if st.completion_request then
            local written = {}
            for _, other in ipairs(node.fields) do
                if other ~= field then written[#written + 1] = other.name end
            end
            hole = completion_c_literal_fields(field, typ, written, st)
        end
        local cfield, err
        if not hole then cfield, err = c_field_decl(typ, field.name, st) end
        local ftype
        if hole then
            -- A completion hole names no member; its value is still checked.
        elseif not cfield then
            checker.typeerror(errors, field.loc, "%s", err or string.format(
                "field '%s' not found in C type '%s'",
                field.name, types.tostring(typ)))
        elseif types.is_c_array(cfield.type) then
            checker.typeerror(errors, field.loc,
                "array field '%s' cannot be set in a C struct literal; bind "
                .. "the value to a local and assign its elements", field.name)
        else
            local path = physical_path(cfield)
            local conflict = false
            for _, earlier in ipairs(seen) do
                local index = first_difference(earlier.path, path)
                if not index then
                    checker.typeerror(errors, field.loc,
                        "field '%s' is set more than once in this C struct "
                        .. "literal%s", field.name,
                        earlier.name ~= field.name
                            and " (as '" .. earlier.name .. "')" or "")
                    conflict = true
                    break
                end
                local owner = owner_at(typ, path, index - 1)
                if owner and owner._tag == "Type.CUnion" then
                    checker.typeerror(errors, field.loc,
                        "'%s' and '%s' are members of the same C union",
                        earlier.name, field.name)
                    conflict = true
                    break
                end
            end
            if not conflict then
                seen[#seen + 1] = { name = field.name, path = path }
            end
            field._decl = cfield
            field._c_field = cfield
            field._c_path = path
            ftype = cfield.type
        end
        checkexp(field.exp, st, errors, ftype)
        if ftype and field.exp._type._tag ~= "Type.Invalid" then
            field.exp = coerce_and_check(field.exp, ftype,
                "field '" .. field.name .. "' of C struct literal",
                errors, field.exp.loc, nil, cfield)
        end
    end
    node._type = typ
    node._c_rvalue = { kind = "literal", type = typ }
end

---------------------------------------------------------------------------
-- The C rvalue category
---------------------------------------------------------------------------

-- An expression whose value is a C aggregate temporary, or storage inside
-- one: a struct literal, a compound-literal macro constant, a by-value call
-- result, and the members, elements and identity casts of any of these. A
-- pointer loaded out of such a value is an ordinary value: it points at
-- storage the temporary does not own.
function checker._c_rvalue_origin(exp)
    while exp do
        if exp._c_rvalue then return exp._c_rvalue end
        local tag = exp._tag
        if tag == "Ast.ExpVar" then
            exp = exp.var
        elseif tag == "Ast.ExpAdjust" then
            exp = exp.exp
        elseif tag == "Ast.ExpCall" then
            local result = c_resolve(exp._type)
            if result and (result._tag == "Type.CStruct"
                           or result._tag == "Type.CUnion") then
                return { kind = "call" }
            end
            return nil
        elseif tag == "Ast.ExpCast" and exp._implicit_coercion
               and exp.exp and types.equals(exp.exp._type, exp._type) then
            exp = exp.exp
        elseif tag == "Ast.VarDot" and exp._decl
               and exp._decl._tag == "Type.CField"
               and types.is_c_aggregate(exp.exp._type)
               and (types.is_c_aggregate(exp._type) or types.is_c_array(exp._type)) then
            -- An inline member of a temporary is part of it; a scalar or
            -- pointer member read is a copy.
            exp = exp.exp
        elseif tag == "Ast.VarBracket" and exp.exp1
               and types.is_c_array(exp.exp1._type)
               and (types.is_c_aggregate(exp._type) or types.is_c_array(exp._type)) then
            exp = exp.exp1
        else
            return nil
        end
    end
end

-- A short description of a temporary for a diagnostic.
local function origin_subject(origin)
    if origin.kind == "macro" then
        return "C macro constant '" .. origin.name .. "'"
    elseif origin.kind == "call" then
        return "a by-value call result"
    end
    return "a C struct literal"
end
checker._c_rvalue_subject = origin_subject

-- Reject a sink that would retain the address of a temporary. `use` names
-- the sink; only a call argument keeps the temporary alive long enough to
-- borrow it (until the call returns), and only through a const pointee.
function checker._reject_c_rvalue_address(source, target, errors, use)
    local origin = checker._c_rvalue_origin(source)
    if not origin then return false end
    local resolved_target = c_resolve(target)
    if not resolved_target or resolved_target._tag ~= "Type.CPointer" then
        return false
    end
    local source_type = c_resolve(source._type)
    if not types.is_c_aggregate(source_type) then return false end
    -- Only a sink that would otherwise admit the address (or the decay of an
    -- array member) concerns a temporary; any other pair keeps its ordinary
    -- type mismatch.
    if not (types.c_address_coerceable(source._type, target)
            or types.c_mutable_address_coerceable(source._type, target)
            or types.is_c_pointer_coercion(source._type, target)) then
        return false
    end
    local call_scoped = type(use) == "string" and use:match("^argument %d") ~= nil
    local const_pointee = types.c_pointer_has_qual(resolved_target, "const")
    if call_scoped and const_pointee then return false end
    if call_scoped and not types.is_c_array(source_type) then
        checker.typeerror(errors, source.loc,
            "%s is a temporary; bind it to a local to pass it as a mutable '%s'",
            origin_subject(origin), types.tostring(target))
    else
        checker.typeerror(errors, source.loc,
            "'%s' points into a temporary (%s)%s",
            checker._c_rvalue_spelling(source), origin_subject(origin),
            use and (" in " .. use) or "")
    end
    return true
end

-- Source-like text of an rvalue expression for diagnostics.
function checker._c_rvalue_spelling(exp)
    local tag = exp._tag
    if tag == "Ast.ExpVar" then
        return checker._c_rvalue_spelling(exp.var)
    elseif tag == "Ast.ExpAdjust" then
        return "(" .. checker._c_rvalue_spelling(exp.exp) .. ")"
    elseif tag == "Ast.ExpCast" and exp._implicit_coercion then
        return checker._c_rvalue_spelling(exp.exp)
    elseif tag == "Ast.VarDot" then
        return checker._c_rvalue_spelling(exp.exp) .. "." .. exp.name
    elseif tag == "Ast.VarBracket" then
        return checker._c_rvalue_spelling(exp.exp1) .. "[...]"
    elseif tag == "Ast.VarName" then
        return exp.name
    elseif tag == "Ast.ExpCall" then
        return checker._c_rvalue_spelling(exp.exp) .. "(...)"
    elseif tag == "Ast.ExpForeignLiteral" then
        return "foreign " .. types.tostring(exp._type):gsub("^foreign ", "") .. " { ... }"
    elseif exp._c_rvalue and exp._c_rvalue.kind == "macro" then
        return "ffi." .. exp._c_rvalue.name
    end
    return "expression"
end

return core.checker
