local core = require "titan-compiler.checker.core"
local _ENV = core

-- Generic declarations are checked against their precise surface schemes, but
-- code generation consumes one ordinary constraint-erased body.  Keep the
-- lowering here, after every body and exported-surface validation has
-- completed, so it cannot participate in inference or silently become a
-- second type checker.
-- Build the ordinary import descriptor carried only by the code-facing AST.
-- The declared Type.Module remains detached on `_declared_type` for metadata.
function generic_lower_import_descriptor(module, erased_registry)
    local erased = types.erase(module)
    local function canonicalize_owner(member)
        local owner = member and member.type
        local canonical = owner and erased_registry
            and erased_registry[owner.name]
        if canonical and (owner._tag == "Type.Record"
                or owner._tag == "Type.Union") then
            member.type = canonical
        end
        return member
    end
    for _, member in ipairs(erased.members or {}) do
        canonicalize_owner(member)
    end
    if module._source then
        erased._source = true
        erased.source_members = {}
        for index, member in ipairs(module.source_members or {}) do
            local item = canonicalize_owner(types.erase(member))
            erased.source_members[index] = item
            erased.source_members[item.name] = item
        end
        erased.source_type_members = {}
        for name, typ in pairs(module.source_type_members or {}) do
            erased.source_type_members[name] = types.erase(typ)
        end
    end
    return erased
end

function generic_prepare_erased_registry(surface_registry)
    local erased = {}
    for fqtn, owner in pairs(surface_registry) do
        local lowered = types.erase(owner)
        lowered._generic_header = nil
        lowered._generic_parameters = nil
        lowered._source_complete = owner._source_complete
        lowered.islocal = owner.islocal
        if lowered._tag == "Type.Record" then
            for index, field in ipairs(lowered.fields) do
                local source = owner.fields[index]
                field.islocal = source and source.islocal or nil
                field.dynamic_plan = maybe3.from_optional(types.dynamic_coercion(field.type))
            end
        elseif lowered._tag == "Type.Interface" then
            for _, field in ipairs(lowered.fields) do
                field.dynamic_plan =
                    maybe3.from_optional(types.dynamic_coercion(field.type))
            end
        elseif lowered._tag == "Type.Union" then
            for index, variant in ipairs(lowered.variants) do
                local source = owner.variants[index]
                variant.islocal = source and source.islocal or nil
                for _, part in ipairs(variant.parts) do
                    part.dynamic_plan =
                        maybe3.from_optional(types.dynamic_coercion(part.type))
                end
            end
        end
        erased[fqtn] = lowered
    end
    return erased
end

-- Binary interfaces omit local fields and variants, but each remaining
-- descriptor retains its physical slot or tag. Visible-list position therefore
-- cannot identify the corresponding member in an erased owner.
function generic_canonical_indexed_member(items, member)
    for _, candidate in ipairs(items or {}) do
        if candidate.index == member.index and candidate.name == member.name then
            return candidate
        end
    end
    return nil
end

function generic_erased_descriptor(typ, state)
    if type(typ) ~= "table" or type(typ._tag) ~= "string" then return typ end
    local cached = state.erased_descriptors[typ]
    if cached then return cached end
    local tag = typ._tag
    -- Owner-bearing descriptors always take the canonical path below, so only
    -- the remaining tags need the generic-graph walk.
    if tag ~= "Type.Record" and tag ~= "Type.Union"
       and tag ~= "Type.Interface" and tag ~= "Type.Field"
       and tag ~= "Type.Variant" and tag ~= "Type.StaticMethod"
       and tag ~= "Type.Method" and tag ~= "Type.ModuleMember"
       and tag ~= "Type.ModuleVariable" and tag ~= "Type.Module"
       and not types.contains_generic(typ) then
        state.erased_descriptors[typ] = typ
        return typ
    end
    local erased
    if tag == "Type.Record" or tag == "Type.Union"
       or tag == "Type.Interface" then
        erased = state.erased_registry[typ.name] or types.erase(typ)
    elseif tag == "Type.ModuleMember" or tag == "Type.ModuleVariable" then
        local module = state.import_descriptors[typ.modname]
        erased = module and types.module_member(module, typ.name, true)
            or types.erase(typ)
    elseif tag == "Type.Field" then
        local owner = state.erased_registry[typ.fqtn]
        erased = generic_canonical_indexed_member(
            owner and owner.fields, typ) or types.erase(typ)
    elseif tag == "Type.Variant" then
        local owner = state.erased_registry[typ.fqtn]
        erased = generic_canonical_indexed_member(
            owner and owner.variants, typ) or types.erase(typ)
    elseif tag == "Type.StaticMethod" then
        local owner = state.erased_registry[typ.fqtn]
        erased = owner and owner.functions and owner.functions[typ.name]
            or types.erase(typ)
    elseif tag == "Type.Method" then
        local owner = state.erased_registry[typ.fqtn]
        if owner and owner.methods then
            if owner._tag == "Type.Interface" then
                for _, method in ipairs(owner.methods) do
                    if method.name == typ.name then erased = method break end
                end
            else
                erased = owner.methods[typ.name]
            end
        end
        erased = erased or types.erase(typ)
    elseif tag == "Type.Module" then
        erased = state.import_descriptors[typ.name]
            or generic_lower_import_descriptor(
                typ, state.erased_registry)
    else
        erased = types.erase(typ)
    end
    state.erased_descriptors[typ] = erased
    return erased
end

function generic_ordinary_assignment(
        source, target, state, options)
    local adjustment, conversion = checker_assignment_adjustment(
        source, target, state.st, options)
    return adjustment, conversion
end

function generic_interface_downcast_expression(
        exp, source, target, state, subject)
    local downcast = interface_downcast_plan(source, target, state.st)
    if not downcast then return nil end
    local node = ast.ExpCast(exp.loc, exp, target, nil)
    node._type = target
    node._implicit_coercion = true
    node._interface_downcast = downcast
    node._written_cast = maybe3.just({
        kind = "written_cast",
        op = "interface_downcast",
        source = source,
        target = target,
        interface = downcast.interface,
        concrete = downcast.concrete,
        source_optional = downcast.source_optional,
        downcast = downcast,
        _erased_boundary = subject,
    })
    return node
end

local function is_structural_container_view(plan)
    return plan and plan.kind == "gradual_view" and plan.op == "structural"
        and types.same_container_view_representation(plan.source, plan.target)
end

-- Implementation notes: doc/implementation/generics.md#focused-cast-and-adapter-insertion
function generic_erased_boundary_expression(
        exp, target, state, subject)
    local source = types.erase(exp._type)
    target = types.erase(target)
    exp._type = source
    exp._assignment_adjustment = nil
    if types.equals(source, target) then return exp end

    local adjustment = generic_ordinary_assignment(
        source, target, state)
    if not adjustment then
        local downcast = generic_interface_downcast_expression(
            exp, source, target, state, subject)
        if downcast then return downcast end
        error(string.format(
            "generic erased boundary for %s has no ordinary adjustment from %s to %s",
            subject, types.tostring(source), types.tostring(target)), 0)
    end
    if is_structural_container_view(adjustment) then
        -- A sink view normally leaves the producer type unchanged. A generic
        -- boundary supplies the type delivered by that view to the next
        -- operation without retagging the shared producer.
        local view = ast.ExpCast(exp.loc, exp, target, nil)
        view._type = target
        view._implicit_coercion = true
        view._adjustment = adjustment
        return view
    end
    local lowered, accepted = trycoerce(
        exp, target, state.errors, subject, maybe3.from_optional(adjustment))
    if not accepted then
        error("generic erased boundary lost its ordinary adjustment for "
            .. subject, 0)
    end
    return lowered
end

function generic_open_descriptor(source)
    while source and source._tag == "Ast.ExpCast" do source = source.exp end
    if not source then return nil end
    if source._tag == "Ast.ExpCall" then
        return source._open_results
    elseif source._tag == "Ast.ExpDots" then
        return source._open_dots
    elseif source._tag == "Ast.ExpSpread" then
        return source._open_spread
    end
    return nil
end

local function generic_open_container_option_plan(source, target, prior, state)
    -- An open run has no expression for each element. Retain the admitted
    -- surface presence change between ordinary views of the two carriers.
    -- The surface plan must already preserve the Array or Map carrier.
    local coercion = prior and prior.coercion
    local inner = coercion and coercion.inner
    if not inner
       or (coercion.op ~= "option_force" and coercion.op ~= "option_wrap")
       or (inner.kind ~= "identity"
           and not (inner.kind == "gradual_view" and inner.op == "structural"
                    and types.is_gradual_array_view(inner.source, inner.target))) then
        return nil
    end
    local surface_source, surface_target =
        types.erase(prior.source), types.erase(prior.target)
    local allow_value = coercion.op == "option_force"
        and (surface_target._tag == "Type.Array" or surface_target._tag == "Type.Map")
    local from_carrier, to_carrier
    if not types.equals(source, surface_source) then
        from_carrier = generic_ordinary_assignment(source, surface_source, state)
        if not is_structural_container_view(from_carrier)
           and not (allow_value and from_carrier and from_carrier.kind == "gradual_view"
                    and from_carrier.op == "project") then
            return nil
        end
    end
    if not types.equals(surface_target, target) then
        to_carrier = generic_ordinary_assignment(surface_target, target, state)
        if not is_structural_container_view(to_carrier)
           and not (allow_value and to_carrier and to_carrier.kind == "gradual_view"
                    and to_carrier.op == "inject") then
            return nil
        end
    end
    if not from_carrier and not to_carrier then return nil end
    local option = assert(generic_ordinary_assignment(
        surface_source, surface_target, state))
    return {
        kind = "container_option_boundary",
        source = source,
        target = target,
        from_carrier = from_carrier,
        option = option,
        to_carrier = to_carrier,
    }
end

local function generic_reclassify_open_adjustment(
        adjusted, state, subject, mirror, erased_target)
    if not adjusted or not adjusted.open_source then return end
    local open = generic_open_descriptor(adjusted.open_source)
    local source = types.erase(open and open.source_type
        or adjusted.open_type)
    local target = erased_target or types.erase(adjusted.open_target
        or (open and open.target_type) or source)
    local prior = adjusted.open_adjustment
    local prior_source = prior and prior.source
    local prior_target = prior and prior.target
    local stale = types.contains_generic(adjusted.open_type)
        or types.contains_generic(adjusted.open_target)
        or types.contains_generic(prior)
        or not types.equals(types.erase(adjusted.open_type), source)
        or not prior_source or not prior_target
        or not types.equals(types.erase(prior_source), source)
        or not types.equals(types.erase(prior_target), target)
    if not stale then return end

    local plan = generic_open_container_option_plan(source, target, prior, state)
        or generic_ordinary_assignment(
            source, target, state, { allow_coercion = true })
    if not plan then
        error(string.format(
            "%s has no ordinary open adjustment from %s to %s",
            subject, types.tostring(source), types.tostring(target)), 0)
    end
    local callable_adapter = plan.kind == "callable"
        and checker.freeze_callable_adapter(
            plan, source, target, adjusted.open_source.loc)
        or nil
    adjusted.open_type = source
    adjusted.open_target = target
    adjusted.open_adjustment = plan
    adjusted.open_callable_adapter = callable_adapter
    adjusted.open_interface_conversion = plan.interface_conversion or nil
    if open then
        open.source_type = source
        open.target_type = target
        open.adjustment = plan
        open.callable_adapter = callable_adapter
    end
    if mirror then
        mirror.source_type = source
        mirror.target_type = target
        mirror.adjustment = plan
        mirror.callable_adapter = callable_adapter
    end
end

function generic_reclassify_node_open_adjustments(node, state)
    generic_reclassify_open_adjustment(
        node._arg_adjustment, state, "erased call arguments", node._open_args)
    generic_reclassify_open_adjustment(
        node._result_adjustment, state, "erased expression results")
    generic_reclassify_open_adjustment(
        node._positional_adjustment, state, "erased positional constructor")
    generic_reclassify_open_adjustment(
        node._tuple_adjustment, state, "erased iterator tuple")
end

function generic_surface_callable_for_call(node, state)
    if node._generic_scheme then
        return node._generic_scheme.signature, node._generic_scheme
    elseif node._generic_declaration then
        return generic_callable_function_type(
            node._generic_declaration), node._generic_declaration
    end

    local method = node._method or node._interface_method
    if method and method.fqtn then
        local owner = state.surface_registry[method.fqtn]
        local canonical
        if owner and owner._tag == "Type.Interface" then
            for _, candidate in ipairs(owner.methods or {}) do
                if candidate.name == method.name then canonical = candidate break end
            end
        elseif owner and owner.methods then
            canonical = owner.methods[method.name]
        end
        if canonical and types.contains_generic(canonical) then
            return generic_callable_function_type(canonical), canonical
        end
    end
    return nil
end

function generic_replace_argument_reference(node, old, new)
    if old == new then return end
    -- Named-call omission belongs to the argument position. Erasing an
    -- optional generic argument can replace its nil-introduction cast, but
    -- the replacement is still synthesized rather than explicitly written.
    if old._named_omitted then new._named_omitted = true end
    local args = node.args
    local values = args.args
    if values then
        for index, value in ipairs(values) do
            if value == old then values[index] = new end
        end
    elseif args.fields then
        for _, field in ipairs(args.fields) do
            if field.exp == old then field.exp = new end
        end
    end
    if node._arg_adjustment then
        replace_adjusted_value(node._arg_adjustment, old, new)
    end
end

function generic_peel_generic_ingress(exp, surface_target)
    surface_target = types.normalize(surface_target)
    if not surface_target or surface_target._tag ~= "Type.Parameter" then
        return exp
    end
    -- Surface checking validates the closed application before erasure.  A
    -- direct rigid leaf is the one intentional exception to retaining that
    -- projection: literal `value` enters its real constraint carrier raw (or
    -- through the ordinary value-to-Interface boundary) and is checked only
    -- when a precise closed consumer later eliminates it.
    local current = exp
    if current._tag == "Ast.ExpCast" and current._implicit_coercion
       and current.exp and current.exp._type
       and current.exp._type._tag == "Type.Value" then
        local plan = current._adjustment
        if plan and plan.kind == "gradual_view"
           and plan.op == "project" then
            current = current.exp
            current._assignment_adjustment = nil
        end
    end
    return current
end

function generic_lower_call_arguments(
        node, signature, surface_signature, state)
    local adjusted = node._arg_adjustment
    if adjusted then
        for index = 1, #adjusted.fixed do
            local exp = adjusted.fixed[index]
            local target = signature.params[index]
            if target then
                local ingress = generic_peel_generic_ingress(
                    exp, surface_signature.params[index])
                if ingress ~= exp then
                    generic_replace_argument_reference(
                        node, exp, ingress)
                    exp = ingress
                end
                local lowered = generic_erased_boundary_expression(
                    exp, target, state,
                    "argument " .. index .. " of erased generic call")
                generic_replace_argument_reference(
                    node, exp, lowered)
            end
        end
        if signature.varargtype then
            local copy = {}
            for index, exp in ipairs(adjusted.tail_scalars) do copy[index] = exp end
            for _, exp in ipairs(copy) do
                local ingress = generic_peel_generic_ingress(
                    exp, surface_signature.varargtype)
                if ingress ~= exp then
                    generic_replace_argument_reference(
                        node, exp, ingress)
                    exp = ingress
                end
                local lowered = generic_erased_boundary_expression(
                    exp, signature.varargtype, state,
                    "variadic argument of erased generic call")
                generic_replace_argument_reference(
                    node, exp, lowered)
            end
            generic_reclassify_open_adjustment(adjusted, state,
                "erased variadic argument", node._open_args, signature.varargtype)
        end
    else
        local values = node.args.args or {}
        local fixed = math.min(#signature.params, #values)
        for index = 1, fixed do
            local exp = values[index]
            local ingress = generic_peel_generic_ingress(
                exp, surface_signature.params[index])
            local lowered = generic_erased_boundary_expression(
                ingress, signature.params[index], state,
                "argument " .. index .. " of erased generic call")
            generic_replace_argument_reference(node, exp, lowered)
        end
        if signature.varargtype then
            for index = #signature.params + 1, #values do
                if not is_open_expression_marker(values[index]) then
                    values[index] = generic_erased_boundary_expression(
                        values[index], signature.varargtype, state,
                        "variadic argument of erased generic call")
                end
            end
        end
    end
end

-- A `gc.keep_alive` intrinsic calls no entry, so its argument keeps its own
-- erased carrier rather than entering the erased signature's `value` boundary.
-- The carrier is read after generic ingress, which transports a raw `value`
-- into the unconstrained parameter without the surface projection.
-- Implementation notes: doc/implementation/gc-library.md#keep-alive-intrinsic
local function keep_alive_argument_signature(node, surface_signature)
    local adjusted = node._arg_adjustment
    local argument = adjusted and adjusted.fixed[1] or node.args.args[1]
    local ingress = generic_peel_generic_ingress(
        argument, surface_signature.params[1])
    return types.Function({ types.erase(ingress._type) }, {}, false, nil, nil)
end

function generic_lower_call_in_place(node, state)
    local prior = state.calls[node]
    if prior then return prior end

    -- Install a pending entry before descending because ExpExtra nodes share
    -- their producer call by identity.
    local info = { pending = true, generic = false }
    state.calls[node] = info

    node.exp = generic_lower_expression(node.exp, state)
    local values = node.args.args
    if values then
        for index, exp in ipairs(values) do
            local lowered = generic_lower_expression(exp, state)
            generic_replace_argument_reference(
                node, exp, lowered)
            values[index] = lowered
        end
    elseif node.args.fields then
        for _, field in ipairs(node.args.fields) do
            local old = field.exp
            local lowered = generic_lower_expression(old, state)
            generic_replace_argument_reference(node, old, lowered)
            field.exp = lowered
        end
    end

    local surface_signature, declaration =
        generic_surface_callable_for_call(node, state)
    if not surface_signature and node._callee_type
       and node._callee_type._tag == "Type.Function"
       and types.contains_generic(node._callee_type) then
        surface_signature = node._callee_type
        declaration = node._callee_type
    end
    if not surface_signature then
        generic_reclassify_node_open_adjustments(node, state)
        info.pending = nil
        return info
    end

    local erased_declaration = generic_erased_descriptor(
        declaration, state)
    local signature
    if erased_declaration._tag == "Type.Function" then
        signature = erased_declaration
    else
        signature = generic_callable_function_type(erased_declaration)
    end
    types.assert_erased(signature)

    info.generic = true
    info.declaration = declaration
    info.primary_sink = node._assignment_adjustment
        and node._assignment_adjustment.target or nil
    info.surface_visible = {}
    for index, typ in ipairs(node._visible_types or node._types or {}) do
        info.surface_visible[index] = typ
    end

    generic_lower_call_arguments(node,
        node._keep_alive_intrinsic
            and keep_alive_argument_signature(node, surface_signature)
            or signature,
        surface_signature, state)

    if node.args._tag == "Ast.ArgsMethod" then
        -- Runtime lowering must rebind the call to the erased method, but
        -- source tooling still needs the applied surface declaration that was
        -- selected for the written method name (including owner/type-argument
        -- substitutions). Keep that descriptor on a private semantic edge.
        node.args._declared_method = node.args._decl
            or node._method or node._interface_method or declaration
        node._method = erased_declaration
        if node._interface_method then
            node._interface_method = erased_declaration
            node._interface = state.erased_registry[erased_declaration.fqtn]
        end
    else
        node.exp._type = signature
        if node.exp._tag == "Ast.ExpVar" and node.exp.var then
            node.exp.var._type = signature
            if node.exp.var._decl
               and node.exp.var._decl._tag:match("^Type%.") then
                node.exp.var._decl = generic_erased_descriptor(
                    node.exp.var._decl, state)
            elseif node.exp.var._decl
               and node.exp.var._decl._tag == "Ast.Decl" then
                node.exp.var._decl._type = signature
            end
        end
    end

    node._callee_type = signature
    node._types = signature.rettypes
    node._flexrettype = signature.flexrettype or nil
    node._visible_types = {}
    node._lua_result_dynamic_plans = {}
    node._strict_result_guard_plans = {}
    local sources = node._result_sources or {}
    for index, source in ipairs(sources) do
        local carrier
        if source.kind == "fixed" then
            carrier = signature.rettypes[source.index]
        else
            carrier = optionize(assert(signature.flexrettype,
                "generic finite flexible result lost its erased tail"))
        end
        node._visible_types[index] = carrier
        node._lua_result_dynamic_plans[index] =
            maybe3.from_optional(types.dynamic_coercion(carrier))
        node._strict_result_guard_plans[index] =
            maybe3.from_optional(types.gradual_guard(carrier))
    end
    node._type = node._visible_types[1] or types.Void()
    if node._open_results then
        local source = assert(signature.flexrettype,
            "generic open result lost its erased flexible tail")
        -- The producer only changes the carrier. The adjusted expression
        -- list owns conversion to the selected sink, including open varargs.
        node._open_results.source_type = source
        node._lua_open_result_dynamic_plan =
            maybe3.from_optional(types.dynamic_coercion(source))
        node._strict_open_result_guard_plan =
            maybe3.from_optional(types.gradual_guard(source))
    end
    generic_reclassify_node_open_adjustments(node, state)
    node._assignment_adjustment = nil
    info.pending = nil
    return info
end

function generic_canonical_surface_method(node, state)
    local method = node._method
    if not method or not method.fqtn then return nil end
    local owner = state.surface_registry[method.fqtn]
    if not owner or not owner.methods then return nil end
    if owner._tag == "Type.Interface" then
        for _, candidate in ipairs(owner.methods) do
            if candidate.name == method.name then return candidate end
        end
        return nil
    end
    return owner.methods[method.name]
end

function generic_lower_method_reference(node, state)
    node.exp = generic_lower_expression(node.exp, state)
    local canonical = node._generic_declaration
        or generic_canonical_surface_method(node, state)
    if not canonical or not types.contains_generic(canonical) then return node end

    local surface = node._type
    local erased_method = generic_erased_descriptor(canonical, state)
    local carrier = generic_callable_function_type(erased_method)
    node._method = erased_method
    node._type = carrier
    node._assignment_adjustment = nil
    local projected = generic_erased_boundary_expression(
        node, types.erase(surface), state,
        "first-class erased generic method")
    if projected ~= node then state.reverse_wrappers[projected] = node end
    return projected
end

function generic_lower_first_class_declaration(node, state)
    local declaration = node._generic_scheme or node._generic_declaration
    if not declaration then return node end
    local surface = node._type
    local erased = generic_erased_descriptor(declaration, state)
    local carrier = erased._tag == "Type.Function"
        and erased or generic_callable_function_type(erased)
    node._type = carrier
    node._assignment_adjustment = nil
    if node.var then
        node.var._type = carrier
        if node.var._decl and node.var._decl._tag ~= "Ast.TopLevelFunc" then
            node.var._decl = generic_erased_descriptor(
                node.var._decl, state)
        end
    end
    local projected = generic_erased_boundary_expression(
        node, types.erase(surface), state,
        "first-class erased generic declaration")
    if projected ~= node then state.reverse_wrappers[projected] = node end
    return projected
end

function generic_field_pair(field, state)
    if not field or field._tag ~= "Type.Field" then return nil end
    local owner = state.surface_registry[field.fqtn]
    if not owner
       or (owner._tag ~= "Type.Record"
           and owner._tag ~= "Type.Interface")
       or owner.scope == nil then
        return nil
    end
    local canonical = generic_canonical_indexed_member(
        owner.fields, field)
    if not canonical or not types.contains_generic(canonical.type) then
        return nil
    end
    local erased_owner = state.erased_registry[field.fqtn]
    local erased = generic_canonical_indexed_member(
        erased_owner and erased_owner.fields, canonical)
    if not erased then return nil end
    return canonical, erased
end

function generic_lower_field_read(node, state)
    local var = node.var
    if not var or var._tag ~= "Ast.VarDot" then return node end
    local surface_field, carrier = generic_field_pair(var._decl, state)
    if not carrier then return node end
    local surface_type = node._type
    var._decl = carrier
    var._type = carrier.type
    if var._nominal_storage then
        var._nominal_storage = checker._nominal_storage_plan(carrier.type)
        var._nominal_projection_type =
            var._nominal_storage.projection_type
    end
    if var._interface_field then
        var._interface = state.erased_registry[surface_field.fqtn]
        var._interface_field = carrier
        var._interface_field_index = carrier.index
    end
    node._type = carrier.type
    node._assignment_adjustment = nil
    local projected = generic_erased_boundary_expression(
        node, types.erase(surface_type), state,
        "projection from erased generic field '" .. carrier.name .. "'")
    if projected ~= node then state.reverse_wrappers[projected] = node end
    return projected
end

function generic_lower_field_write(var, exp, state)
    local surface, carrier = generic_field_pair(
        var._decl, state)
    if not carrier then return exp end
    exp = generic_peel_generic_ingress(exp, surface.type)
    var._decl = carrier
    var._type = carrier.type
    if var._nominal_storage then
        var._nominal_storage = checker._nominal_storage_plan(carrier.type)
        var._nominal_projection_type =
            var._nominal_storage.projection_type
    end
    return generic_erased_boundary_expression(
        exp, carrier.type, state,
        "write to erased generic field '" .. carrier.name .. "'")
end

function generic_lower_init_fields(node, state)
    for _, field in ipairs(node.fields or {}) do
        field.exp = generic_lower_expression(field.exp, state)
        local surface, carrier = generic_field_pair(
            field._field, state)
        if carrier then
            field.exp = generic_peel_generic_ingress(
                field.exp, surface.type)
            field._field = carrier
            field.exp = generic_erased_boundary_expression(
                field.exp, carrier.type, state,
                "construction of erased generic field '" .. carrier.name .. "'")
        elseif field._field then
            field._field = generic_erased_descriptor(
                field._field, state)
        end
    end
end

function generic_lower_union_init(node, state)
    for index, value in ipairs(node.values) do
        node.values[index] = generic_lower_expression(value, state)
    end
    local surface = node._variant
    if not surface or surface._tag ~= "Type.Variant" then return end
    local owner = state.surface_registry[surface.fqtn]
    local erased_owner = state.erased_registry[surface.fqtn]
    local canonical = generic_canonical_indexed_member(
        owner and owner.variants, surface)
    local carrier = generic_canonical_indexed_member(
        erased_owner and erased_owner.variants, surface)
    if not carrier then return end
    node._union = erased_owner
    node._variant = carrier
    for index, part in ipairs(canonical and canonical.parts or {}) do
        if types.contains_generic(part.type) then
            node.values[index] = generic_peel_generic_ingress(
                node.values[index], part.type)
            node.values[index] = generic_erased_boundary_expression(
                node.values[index], carrier.parts[index].type, state,
                "construction of erased generic union payload")
        end
    end
end

function generic_reclassify_assignment(node, state)
    local plan = node._assignment_adjustment
    if not plan or not types.contains_generic(plan) then return end
    local source = types.erase(node._type)
    local target = types.erase(plan.target)
    node._type = source
    node._assignment_adjustment = nil
    local adjustment = generic_ordinary_assignment(
        source, target, state)
    if not adjustment then
        error(string.format(
            "generic assignment annotation has no erased adjustment from %s to %s",
            types.tostring(source), types.tostring(target)), 0)
    end
    if adjustment.kind ~= "identity" then
        node._assignment_adjustment = adjustment
    end
end

function generic_ordinary_written_plan(node, source, target, state)
    local plan = types.written_cast(source, target)
    node._interface_conversion = nil
    node._interface_downcast = nil
    node._interface_test = nil
    node._callable_adapter = nil
    if not plan and source._tag == "Type.Nominal"
       and target._tag == "Type.Nominal" then
        local concrete = types.registry[source.fqtn]
        local interface = types.registry[target.fqtn]
        if concrete
           and (concrete._tag == "Type.Record"
                or concrete._tag == "Type.Union")
           and interface and interface._tag == "Type.Interface" then
            local policy = interface_relation_policy(state.st)
            plan = types.written_cast(source, target, policy)
            if plan then
                local conversion = make_interface_conversion(
                    source, target, plan)
                plan.interface_conversion = conversion
                node._interface_conversion = conversion
                if node._tag == "Ast.ExpIs" then
                    node._interface_test = {
                        kind = "interface_implementation_test",
                        conversion = conversion,
                        allocation_free = true,
                    }
                end
            end
        end
    end
    if not plan then
        local downcast = interface_downcast_plan(source, target, state.st)
        if downcast then
            node._interface_downcast = downcast
            plan = {
                kind = "written_cast",
                op = "interface_downcast",
                source = source,
                target = target,
                interface = downcast.interface,
                concrete = downcast.concrete,
                source_optional = downcast.source_optional,
                downcast = downcast,
            }
            if node._tag == "Ast.ExpIs" then
                node._interface_test = {
                    kind = "interface_downcast_test",
                    downcast = downcast,
                    allocation_free = true,
                }
            end
        end
    end
    if plan and plan.op == "callable" and node._tag == "Ast.ExpCast" then
        node._callable_adapter = checker.freeze_callable_adapter(
            plan.callable, source, target, node.loc)
    end
    return plan
end

function generic_reclassify_written_expression(
        node, lowered, surface_target, state)
    local source = types.erase(lowered._type)
    local target = types.erase(surface_target)
    lowered._type = source
    if node._tag == "Ast.ExpCast" and types.equals(source, target) then
        return lowered
    end
    local plan = generic_ordinary_written_plan(
        node, source, target, state)
    if not plan then
        error(string.format(
            "generic written boundary has no ordinary cast from %s to %s",
            types.tostring(source), types.tostring(target)), 0)
    end
    node.exp = lowered
    node.target = target
    node._written_cast = maybe3.just(plan)
    node._adjustment = nil
    node._type = node._tag == "Ast.ExpIs" and types.Boolean() or target
    return node
end

function generic_reclassify_comparison(node, state)
    node.lhs._type = generic_erased_descriptor(
        node.lhs._type, state)
    node.rhs._type = generic_erased_descriptor(
        node.rhs._type, state)
    local comparison = types.comparable(node.lhs._type, node.rhs._type)
    if not comparison then
        error(string.format(
            "generic equality has no ordinary comparison between %s and %s",
            types.tostring(node.lhs._type),
            types.tostring(node.rhs._type)), 0)
    end
    local function apply(exp, adjustment, side)
        if not adjustment then return exp end
        local adjusted, consumed = trycoerce(
            exp, adjustment.target, state.errors,
            "erased generic equality " .. side .. " operand", maybe3.from_optional(adjustment))
        assert(consumed == adjustment,
            "erased generic equality lost its ComparisonPlan adjustment")
        return adjusted
    end
    node.lhs = apply(node.lhs, comparison.left_adjustment, "left")
    node.rhs = apply(node.rhs, comparison.right_adjustment, "right")
    node._comparison = maybe3.just(comparison)
end

function generic_lower_spread_in_place(node, state)
    local prior = state.spreads[node]
    if prior then return prior end
    -- ExpSpreadIndex nodes share this carrier by identity. Install the memo
    -- before descending so the shared DAG is lowered exactly once.
    state.spreads[node] = node
    node.exp = generic_lower_expression(node.exp, state)
    if node.first then
        node.first = generic_lower_expression(
            node.first, state)
    end
    if node.last then
        node.last = generic_lower_expression(
            node.last, state)
    end

    node._spread_elem = generic_erased_descriptor(
        node._spread_elem, state)
    node._spread_optional_type = optionize(node._spread_elem)
    node._spread_optional_guard = maybe3.from_optional(types.gradual_guard(
        generic_runtime_carrier(node._spread_optional_type)))
    node._spread_open_guard = maybe3.from_optional(types.gradual_guard(
        generic_runtime_carrier(node._spread_elem)))
    node._type = types.Nil()
    if node._open_spread then
        node._open_spread.source_type = node._spread_elem
        node._open_spread.target_type = generic_erased_descriptor(
            node._open_spread.target_type, state)
    end
    return node
end

function generic_lower_expression(node, state)
    if type(node) ~= "table" or type(node._tag) ~= "string" then return node end
    local tag = node._tag
    if tag == "Ast.ExpSpread" then
        return generic_lower_spread_in_place(node, state)
    elseif tag == "Ast.ExpSpreadIndex" then
        node.spread = generic_lower_spread_in_place(node.spread, state)
        node._type = node.spread._spread_optional_type
    elseif tag == "Ast.ExpCall" then
        local info = generic_lower_call_in_place(node, state)
        if not info.generic or not info.surface_visible[1] then return node end
        if not info.primary then
            local target = info.surface_visible[1]
            if info.primary_sink
               and types.equals(types.erase(info.primary_sink), node._type) then
                target = info.primary_sink
            end
            info.primary = generic_erased_boundary_expression(
                node, types.erase(target), state,
                "result of erased generic call")
            if info.primary ~= node then
                state.reverse_wrappers[info.primary] = node
            end
        end
        return info.primary
    elseif tag == "Ast.ExpExtra" then
        local producer = node.exp
        while producer and producer._tag == "Ast.ExpCast" do
            producer = producer.exp
        end
        local info = producer and producer._tag == "Ast.ExpCall"
            and generic_lower_call_in_place(producer, state) or nil
        if info and info.generic and info.surface_visible[node.index] then
            node.exp = producer
            local source = producer._visible_types[node.index]
            local sink = node._assignment_adjustment
                and node._assignment_adjustment.target or nil
            node._type = source
            node._assignment_adjustment = nil
            local target = info.surface_visible[node.index]
            if sink and types.equals(types.erase(sink), source) then
                target = sink
            end
            local projected = generic_erased_boundary_expression(
                node, types.erase(target), state,
                "extra result of erased generic call")
            if projected ~= node then
                state.reverse_wrappers[projected] = node
            end
            return projected
        end
        if node.exp then node.exp = generic_lower_expression(node.exp, state) end
    elseif tag == "Ast.ExpCast" then
        if node.length then
            node.length = generic_lower_expression(node.length, state)
        end
        local surface_target = node._type
        local generic_adjustment = node._adjustment
            and types.contains_generic(node._adjustment)
        local generic_written = node._written_cast.tag == "just"
            and types.contains_generic(maybe3.get_checked(node._written_cast, "written cast"))
        local lowered = generic_lower_expression(node.exp, state)
        local carrier = state.reverse_wrappers[lowered]
        if carrier and types.equals(
                types.erase(surface_target), types.erase(carrier._type)) then
            return carrier
        end
        if generic_written then
            return generic_reclassify_written_expression(
                node, lowered, surface_target, state)
        end
        if generic_adjustment
           or (node._adjustment
               and not types.equals(types.erase(node._adjustment.source), types.erase(lowered._type))) then
            return generic_erased_boundary_expression(
                lowered, types.erase(surface_target), state,
                "erased generic implicit cast")
        end
        node.exp = lowered
        if node.target and type(node.target) == "table"
           and node.target._tag and node.target._tag:match("^Type%.") then
            node.target = generic_erased_descriptor(
                node.target, state)
        end
    elseif tag == "Ast.ExpIs" then
        if node.length then
            node.length = generic_lower_expression(node.length, state)
        end
        local surface_target = node.target
        local generic_written = node._written_cast.tag == "just"
            and types.contains_generic(maybe3.get_checked(node._written_cast, "written cast"))
        local lowered = generic_lower_expression(node.exp, state)
        if generic_written then
            return generic_reclassify_written_expression(
                node, lowered, surface_target, state)
        end
        node.exp = lowered
        if node.target and type(node.target) == "table"
           and node.target._tag and node.target._tag:match("^Type%.") then
            node.target = generic_erased_descriptor(
                node.target, state)
        end
    elseif tag == "Ast.ExpBinop" then
        local generic_comparison = (node.op == "==" or node.op == "~=")
            and (types.contains_generic(node.lhs._type)
                 or types.contains_generic(node.rhs._type)
                 or types.contains_generic(maybe3.get_checked(node._comparison, "comparison")))
        node.lhs = generic_lower_expression(node.lhs, state)
        node.rhs = generic_lower_expression(node.rhs, state)
        if generic_comparison then
            generic_reclassify_comparison(node, state)
        end
    elseif tag == "Ast.ExpMethodRef" then
        return generic_lower_method_reference(node, state)
    elseif tag == "Ast.ExpVar" then
        if node.var._tag == "Ast.VarDot" then
            node.var.exp = generic_lower_expression(
                node.var.exp, state)
        elseif node.var._tag == "Ast.VarBracket" then
            node.var.exp1 = generic_lower_expression(
                node.var.exp1, state)
            node.var.exp2 = generic_lower_expression(
                node.var.exp2, state)
        end
        local first_class = generic_lower_first_class_declaration(
            node, state)
        if first_class ~= node then return first_class end
        return generic_lower_field_read(node, state)
    elseif tag == "Ast.ExpInitList" then
        generic_lower_init_fields(node, state)
    elseif tag == "Ast.ExpUnionInit" then
        generic_lower_union_init(node, state)
    else
        -- Public AST edges are acyclic.  Type syntax and resolved Type graphs
        -- are metadata rather than executable children and are erased later.
        for key, value in pairs(node) do
            if type(key) == "string" and key:sub(1, 1) ~= "_"
               and key ~= "loc" and key ~= "target"
               and key ~= "type" and key ~= "rettypes"
               and key ~= "flexrettype" and key ~= "typeparams"
               and key ~= "typeargs" and type(value) == "table" then
                if value._tag and value._tag:match("^Ast%.Exp") then
                    node[key] = generic_lower_expression(value, state)
                elseif value._tag then
                    generic_lower_node(value, state)
                else
                    for index, child in ipairs(value) do
                        if type(child) == "table" and child._tag
                           and child._tag:match("^Ast%.Exp") then
                            value[index] = generic_lower_expression(
                                child, state)
                        elseif type(child) == "table" then
                            generic_lower_node(child, state)
                        end
                    end
                end
            end
        end
    end
    generic_reclassify_assignment(node, state)
    generic_reclassify_node_open_adjustments(node, state)
    return node
end

function generic_lower_case(node, state)
    node.exp = generic_lower_expression(node.exp, state)
    if node._union then
        node._union = generic_erased_descriptor(node._union, state)
    end
    for _, arm in ipairs(node.arms or {}) do
        local surface_variant = arm._variant
        local carrier = surface_variant
            and generic_erased_descriptor(surface_variant, state)
            or nil
        if carrier then arm._variant = carrier end
        local projections = {}
        for index, binding in ipairs(arm.bindings) do
            local part = carrier and carrier.parts[binding._part_index]
            if part then
                local target = types.erase(binding._type)
                local storage = checker._nominal_storage_plan(part.type)
                local source = storage.projection_type
                binding._part = part
                if not types.equals(source, target) then
                    state.hidden_case = state.hidden_case + 1
                    local original = binding
                    local hidden = hidden_decl(arm.loc,
                        "__generic_case_payload_" .. state.hidden_case, source)
                    hidden._part, hidden._part_index = part, part.index
                    hidden._nominal_storage = storage
                    hidden._nominal_projection_type = source
                    arm.bindings[index] = hidden
                    local value = hidden_exp(arm.loc, hidden)
                    local projection = generic_erased_boundary_expression(
                        value, target, state,
                        "projection from erased generic union payload")
                    original._type = target
                    local declaration = ast.StatDecl(
                        arm.loc, { original }, { projection })
                    projections[#projections + 1] = declaration
                else
                    binding._type = source
                    binding._nominal_storage = storage
                    binding._nominal_projection_type = source
                end
            end
        end
        if #projections > 0 then
            -- Arm binders precede the whole block, including its catch. Keep
            -- erased projections outside a possible StatTry for the same
            -- visibility and error boundary as ordinary payload extraction.
            local body = arm.block
            projections[#projections + 1] = body
            arm.block = ast.StatBlock(arm.loc, projections)
            arm.block._always_returns = body._always_returns
        end
        generic_lower_node(arm.block, state)
    end
    if node.elseblock then generic_lower_node(node.elseblock, state) end
end

function generic_lower_assignment(node, state)
    for _, var in ipairs(node.vars or {}) do
        if var._tag == "Ast.VarDot" then
            var.exp = generic_lower_expression(var.exp, state)
        elseif var._tag == "Ast.VarBracket" then
            var.exp1 = generic_lower_expression(var.exp1, state)
            var.exp2 = generic_lower_expression(var.exp2, state)
        end
    end
    for index, exp in ipairs(node.exps or {}) do
        local old = exp
        local lowered = generic_lower_expression(exp, state)
        local var = node.vars[index]
        if var and var._tag == "Ast.VarDot" then
            lowered = generic_lower_field_write(var, lowered, state)
        end
        node.exps[index] = lowered
        if node._result_adjustment then
            replace_adjusted_value(node._result_adjustment, old, lowered)
        end
    end
    generic_reclassify_node_open_adjustments(node, state)
end

function generic_lower_forin(node, state)
    -- The adjusted tuple owns every evaluated setup expression, including
    -- surplus values absent from the four legacy `exps` slots.
    local adjusted = node._tuple_adjustment
    for _, exp in ipairs(adjusted.exps) do
        local lowered = generic_lower_expression(exp, state)
        replace_adjusted_value(adjusted, exp, lowered)
        for index, discard in ipairs(adjusted.discards) do
            if discard == exp then adjusted.discards[index] = lowered end
        end
    end
    node.exps = adjusted.fixed
    generic_reclassify_node_open_adjustments(node, state)

    -- These private edges are executable AST, not just type annotations.
    -- Reclassify their casts before erasing types (T? -> T may become
    -- value -> value). Keep calls as raw producers for the coder's hidden
    -- result declarations and extra-result slots.
    generic_lower_call_in_place(node._init_call, state)
    generic_lower_call_in_place(node._next_call, state)
    if node._close_call then
        generic_lower_call_in_place(node._close_call, state)
    end
    generic_lower_node(node._visible_stat, state)
    generic_lower_node(node.block, state)
end

function generic_lower_node(node, state)
    if type(node) ~= "table" or type(node._tag) ~= "string" then return end
    local tag = node._tag
    if tag:match("^Ast%.Exp") then
        return generic_lower_expression(node, state)
    elseif tag == "Ast.StatAssign" then
        generic_lower_assignment(node, state)
        return
    elseif tag == "Ast.StatCase" then
        generic_lower_case(node, state)
        return
    elseif tag == "Ast.StatForIn" then
        generic_lower_forin(node, state)
        return
    end

    if node.exps then
        for index, exp in ipairs(node.exps) do
            local lowered = generic_lower_expression(exp, state)
            node.exps[index] = lowered
            if node._result_adjustment then
                replace_adjusted_value(
                    node._result_adjustment, exp, lowered)
            end
        end
    end
    generic_reclassify_node_open_adjustments(node, state)

    for key, value in pairs(node) do
        if type(key) == "string" and key:sub(1, 1) ~= "_"
           and key ~= "loc" and key ~= "type" and key ~= "rettypes"
           and key ~= "flexrettype" and key ~= "typeparams"
           and key ~= "typeargs" and key ~= "target"
           and key ~= "exps"
           and type(value) == "table" then
            if value._tag and value._tag:match("^Ast%.Exp") then
                node[key] = generic_lower_expression(value, state)
            elseif value._tag then
                generic_lower_node(value, state)
            else
                for index, child in ipairs(value) do
                    if type(child) == "table" and child._tag
                       and child._tag:match("^Ast%.Exp") then
                        value[index] = generic_lower_expression(
                            child, state)
                    elseif type(child) == "table" then
                        generic_lower_node(child, state)
                    end
                end
            end
        end
    end
end

function generic_lower_erased_annotations(root, state)
    -- AST annotations may borrow list and plan tables from the declared type
    -- graph.  Detach those containers while replacing their Type leaves so
    -- lowering cannot rewrite a cached source interface through an alias.
    local memo = {}
    local function visit(value)
        if type(value) ~= "table" then return value end
        local cached = memo[value]
        if cached then return cached end
        if type(value._tag) == "string"
           and value._tag:match("^Type%.") then
            local erased = generic_erased_descriptor(value, state)
            memo[value] = erased
            return erased
        end

        local is_ast = type(value._tag) == "string"
            and value._tag:match("^Ast%.") ~= nil
        local is_list = value[1] ~= nil
        local result = (is_ast or not is_list) and value or {}
        memo[value] = result
        if is_ast then
            -- Runtime lowering still consumes the erased public lists. Keep
            -- the written generic syntax on private edges so source tooling
            -- can visit type-parameter declarations and type-argument
            -- references after checking has resolved their bindings.
            if value.typeparams ~= nil then
                if value._surface_typeparams == nil
                   and type(value.typeparams) == "table"
                   and #value.typeparams > 0 then
                    value._surface_typeparams = value.typeparams
                end
                value.typeparams = {}
            end
            if value.typeargs ~= nil then
                if value._surface_typeargs == nil
                   and type(value.typeargs) == "table"
                   and #value.typeargs > 0 then
                    value._surface_typeargs = value.typeargs
                end
                value.typeargs = {}
            end
        end

        for key, child in pairs(value) do
            if key ~= "_declared_type" and key ~= "_declared_method"
               and key ~= "_resolved_typearg" then
                if type(key) == "string"
                   and (key:match("^_generic")
                        or key == "_nominal_typeargs"
                        or key == "_nominal_typeargs_loc"
                        or key == "_written_nominal_typeargs"
                        or key == "_closed_generic_declaration"
                        or key == "_rigid_receiver_type") then
                    result[key] = nil
                elseif key == "_decl" and is_ast
                   and (value._tag == "Ast.TypeName"
                        or value._tag == "Ast.TypeQualName"
                        or value._tag == "Ast.TypeParam") then
                    -- These nodes have no code-facing role after checking.
                    -- Retain their canonical semantic binding while the
                    -- ordinary runtime type annotations are erased below.
                    result[key] = child
                else
                    result[key] = visit(child)
                end
            elseif result ~= value then
                result[key] = child
            end
        end
        return result
    end
    return visit(root)
end

function generic_refresh_erased_annotations(node)
    local seen = {}
    local function visit(value)
        if type(value) ~= "table" or seen[value] then return end
        seen[value] = true
        local tag = value._tag
        if tag == "Ast.TopLevelFunc" or tag == "Ast.TopLevelStatic"
           or tag == "Ast.TopLevelMethod" or tag == "Ast.ExpFunction"
           or tag == "Ast.InterfaceMethod" then
            annotate_lua_function_boundary(value)
            if tag == "Ast.ExpFunction" then
                annotate_closure_transfer_captures(value)
            end
        elseif tag == "Ast.TopLevelVar" then
            value._lua_write_dynamic_plan =
                maybe3.from_optional(types.dynamic_coercion(value._type))
        elseif tag == "Ast.TopLevelRecord" or tag == "Ast.TopLevelUnion"
               or tag == "Ast.TopLevelInterface" then
            value._dynamic_receiver_plan = assert(types.dynamic_coercion(
                types.Nominal(value._type.name)))
            if tag == "Ast.TopLevelInterface" then
                for index, field in ipairs(value.fields or {}) do
                    local descriptor = value._type.fields[index]
                    field._field = descriptor
                    field._dynamic_plan = descriptor
                        and descriptor.dynamic_plan or maybe3.none()
                end
            end
        elseif tag == "Ast.VarBracket" then
            value._read_guard = maybe3.from_optional(types.gradual_guard(value._type))
        end
        for key, child in pairs(value) do
            if key ~= "_declared_type" and type(child) == "table"
               and not (type(child._tag) == "string"
                        and child._tag:match("^Type%.")) then
                visit(child)
            end
        end
    end
    visit(node)
end

-- The declared module/type snapshots are the public semantic interface handed
-- to resolvers and retained independently of the source AST. Source navigation
-- metadata points in the opposite direction: Type.Parameter._decl reaches its
-- Ast.TypeParam (and potentially the whole declaration tree), while callable
-- _parameter_decls contain Checker.Parameter descriptors shared with the AST.
-- Clone the type graph across that ownership boundary without those two
-- source-only edges. The original type graph and annotated AST keep them.
local declared_interface_source_edge = {
    _decl = true,
    _parameter_decls = true,
}
local declared_interface_cpp = require "c-parser.cpp"

local function clone_declared_interface_graph(value, memo, has_cpp_ann)
    if type(value) ~= "table" then return value end
    memo = memo or {}
    local existing = memo[value]
    if existing then return existing end
    local copy = {}
    memo[value] = copy
    for key, child in pairs(value) do
        if not declared_interface_source_edge[key] then
            local k = type(key) == "table" and clone_declared_interface_graph(key, memo, has_cpp_ann) or key
            local v = type(child) == "table" and clone_declared_interface_graph(child, memo, has_cpp_ann) or child
            copy[k] = v
        end
    end
    if has_cpp_ann then
        declared_interface_cpp.copy_graph_annotations(value, copy, clone_declared_interface_graph, memo)
    end
    return copy
end

local freeze_decl_tags = {
    ["Ast.Decl"] = true,
    ["Ast.InterfaceMethod"] = true,
    ["Ast.UnionVariant"] = true,
    ["Ast.TopLevelMethod"] = true,
    ["Ast.TopLevelStatic"] = true,
    ["Ast.TopLevelFunc"] = true,
    ["Ast.TopLevelForeignFunc"] = true,
    ["Ast.TopLevelVar"] = true,
    ["Ast.TopLevelTypeAlias"] = true,
    ["Ast.TopLevelForeignTypeAlias"] = true,
    ["Ast.TopLevelRecord"] = true,
    ["Ast.TopLevelUnion"] = true,
    ["Ast.TopLevelInterface"] = true,
    ["Ast.TopLevelImport"] = true,
    ["Ast.TopLevelForeignImport"] = true,
}

function generic_freeze_declared_annotations(root, clone_memo, has_cpp_ann)
    if has_cpp_ann == nil then has_cpp_ann = declared_interface_cpp.has_any_graph_annotations() end
    local seen = {}
    local function visit(node)
        if type(node) ~= "table" or seen[node] then return end
        seen[node] = true
        local tag = node._tag
        if type(tag) == "string" and tag:byte(1) == 65 and tag:sub(1, 4) == "Ast." then
            local ntype = node._type
            if ntype and freeze_decl_tags[tag] then
                node._declared_type = clone_memo[ntype]
                    or clone_declared_interface_graph(ntype, clone_memo, has_cpp_ann)
            end
            for key, child in pairs(node) do
                if type(child) == "table" and (type(key) == "number" or (type(key) == "string"
                        and (key:byte(1) ~= 95
                            or key == "_self"
                            or key == "_result_decls"))) then
                    if child._tag then
                        visit(child)
                    else
                        for _, item in ipairs(child) do visit(item) end
                    end
                end
            end
        elseif tag == nil then
            for _, item in ipairs(node) do visit(item) end
        end
    end
    visit(root)
end

-- Both source analysis and runtime lowering publish detached declarations.
-- Freezing that interface must not itself mutate the checked term graph.
function generic_freeze_declared_core(tree)
    local clone_memo = {}
    local has_cpp_ann = declared_interface_cpp.has_any_graph_annotations()
    local declared = clone_declared_interface_graph(assert(tree._type,
        "declared snapshot requires the checked module graph"), clone_memo, has_cpp_ann)
    tree._declared_type = declared
    generic_freeze_declared_annotations(tree, clone_memo, has_cpp_ann)
    return declared, clone_memo
end

function generic_freeze_declared_registry(tree, registry, clone_memo)
    -- Tooling restores this declared owner graph when normalizing a checked
    -- project. Share the frozen interface nodes and strip source-navigation
    -- edges from external owners.
    local has_cpp_ann = declared_interface_cpp.has_any_graph_annotations()
    tree._declared_registry = clone_declared_interface_graph(registry, clone_memo, has_cpp_ann)
end

-- Implementation notes: doc/implementation/generics.md#freezing-the-declared-graph
function generic_lower_erased_core(modname, tree, st, errors)
    local declared, clone_memo = generic_freeze_declared_core(tree)
    local surface_registry = types.registry
    local erased_registry = generic_prepare_erased_registry(
        surface_registry)
    local state = {
        st = st,
        errors = errors,
        surface_registry = surface_registry,
        erased_registry = erased_registry,
        erased_descriptors = {},
        calls = {},
        spreads = {},
        reverse_wrappers = {},
        hidden_case = 0,
        import_descriptors = {},
    }
    for _, node in ipairs(tree) do
        if node._tag == "Ast.TopLevelImport" and node._type then
            state.import_descriptors[node.modname] =
                generic_lower_import_descriptor(
                    node._type, erased_registry)
        end
    end
    types.registry = erased_registry

    for _, node in ipairs(tree) do generic_lower_node(node, state) end
    generic_lower_erased_annotations(tree, state)

    -- Rebind every top-level declaration to the canonical erased owner member
    -- when it has one.  This keeps module-slot enumeration, nominal methods,
    -- field layouts, and source-private entries on one detached ordinary graph.
    for _, node in ipairs(tree) do
        if node._type then
            node._type = generic_erased_descriptor(node._type, state)
        end
        if node._tag == "Ast.TopLevelRecord"
           or node._tag == "Ast.TopLevelUnion"
           or node._tag == "Ast.TopLevelInterface" then
            node._type = erased_registry[modname .. "." .. node.name]
        elseif node._tag == "Ast.TopLevelStatic" and node._nominal_owner then
            local owner = erased_registry[modname .. "." .. node.class]
            if owner and owner.functions then node._type = owner.functions[node.name] end
        elseif node._tag == "Ast.TopLevelMethod" and node._nominal_owner then
            local owner = erased_registry[modname .. "." .. node.class]
            if owner and owner.methods then node._type = owner.methods[node.name] end
        end
    end

    tree._type = makemoduletype(modname, tree, st)
    tree._erased_registry = erased_registry
    generic_refresh_erased_annotations(tree)
    generic_freeze_declared_registry(tree, surface_registry, clone_memo)
    -- Read-only validation batch: the graph is frozen and nothing below
    -- mutates it, so these assertions share one complete-result memo.
    local erased_memo = {}
    types.assert_erased(tree._type, erased_memo)
    for _, owner in pairs(erased_registry) do types.assert_erased(owner, erased_memo) end
    return declared, surface_registry
end

return core.checker
