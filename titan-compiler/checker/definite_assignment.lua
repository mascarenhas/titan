local core = require "titan-compiler.checker.core"
local _ENV = core

-- Definite-assignment (DA) must-analysis for typed uninitialized locals.
--
-- States are persistent (never mutated in place):
--   DA_EMPTY: reachable, no tracked declarations definitely assigned
--   DA_DEAD:  unreachable (top element for meet/intersection)
--
-- When a function has no tracked uninitialized locals (`da_tracked_count == 0`),
-- all state queries and joins operate on the immutable singletons with zero
-- table allocations.
DA_EMPTY = { reachable = true, assigned = nil }
DA_DEAD = { reachable = false, assigned = nil }

function da_init_frame(frame)
    frame.da = DA_EMPTY
    frame.da_tracked_count = 0
end

function da_state()
    local frame = func_stack[#func_stack]
    return frame and frame.da or DA_EMPTY
end

function da_set_state(state)
    local frame = func_stack[#func_stack]
    if frame then
        frame.da = state
    end
end

function da_track_decl()
    local frame = func_stack[#func_stack]
    if frame then
        frame.da_tracked_count = frame.da_tracked_count + 1
    end
end

function da_has_assigned(state, decl)
    return state ~= nil and state.assigned ~= nil and state.assigned[decl] == true
end

function da_with_assigned(state, decl)
    if not state or not state.reachable then
        return state or DA_DEAD
    end
    if state.assigned and state.assigned[decl] then
        return state
    end
    local copy = {}
    if state.assigned then
        for d in pairs(state.assigned) do
            copy[d] = true
        end
    end
    copy[decl] = true
    return { reachable = true, assigned = copy }
end

function da_meet(left, right)
    if not left or not left.reachable then return right or DA_DEAD end
    if not right or not right.reachable then return left end
    if left == right then return left end
    local la, ra = left.assigned, right.assigned
    if la == nil or ra == nil then
        return DA_EMPTY
    end
    local out
    for d in pairs(la) do
        if ra[d] then
            if not out then out = {} end
            out[d] = true
        end
    end
    if not out then
        return DA_EMPTY
    end
    return { reachable = true, assigned = out }
end

-- Project a DA state onto declarations still in lexical scope at `max_depth`.
-- Returns `state` unchanged with zero allocations when no entry exceeds
-- `max_depth` (including all `DA_EMPTY`/`DA_DEAD` fast paths).
function da_prune(state, max_depth)
    if not state or not state.reachable or state.assigned == nil then
        return state
    end
    local needs_prune = false
    for d in pairs(state.assigned) do
        if (d._da_block_depth or 0) > max_depth then
            needs_prune = true
            break
        end
    end
    if not needs_prune then
        return state
    end
    local out
    for d in pairs(state.assigned) do
        if (d._da_block_depth or 0) <= max_depth then
            if not out then out = {} end
            out[d] = true
        end
    end
    return out and { reachable = true, assigned = out } or DA_EMPTY
end

-- Returns true when assuming closed union coverage strictly strengthens
-- normal-exit reachability or outgoing definite-assignment facts relative to
-- open-inventory fallthrough (`open_exit`).
function da_strictly_stronger(closed_exit, open_exit)
    if open_exit.reachable and not closed_exit.reachable then
        return true
    end
    if closed_exit.reachable and open_exit.reachable
       and closed_exit.assigned ~= nil then
        for d in pairs(closed_exit.assigned) do
            if not da_has_assigned(open_exit, d) then
                return true
            end
        end
    end
    return false
end

function da_check_read(loc, decl, errors)
    local frame = func_stack[#func_stack]
    if not frame or frame.da_tracked_count == 0 then return end
    if decl._tag ~= "Ast.Decl" or not decl._uninitialized
       or decl._funcdepth ~= frame.depth then
        return
    end
    local state = frame.da
    if state.reachable and not da_has_assigned(state, decl) then
        checker.typeerror(errors, loc,
            "local variable '%s' may be uninitialized when used", decl.name)
        frame.da = da_with_assigned(state, decl)
    end
end

function da_mark_assigned(decl)
    local frame = func_stack[#func_stack]
    if not frame or frame.da_tracked_count == 0 then return end
    if decl._tag ~= "Ast.Decl" or not decl._uninitialized
       or decl._funcdepth ~= frame.depth then
        return
    end
    if frame.da.reachable then
        frame.da = da_with_assigned(frame.da, decl)
    end
end

function da_record_break(loop_frame)
    local frame = func_stack[#func_stack]
    if not frame then return end
    if loop_frame then
        loop_frame.da_break_exit = da_meet(
            loop_frame.da_break_exit,
            da_prune(frame.da, loop_frame.block_depth))
    end
    frame.da = DA_DEAD
end

function da_check_closure_captures(loc, captures, errors)
    local frame = func_stack[#func_stack]
    if not frame or frame.da_tracked_count == 0 or not captures then return end
    for _, cap in ipairs(captures) do
        if cap._tag == "Ast.Decl" and cap._uninitialized
           and cap._funcdepth == frame.depth then
            local state = frame.da
            if state.reachable and not da_has_assigned(state, cap) then
                checker.typeerror(errors, loc,
                    "cannot capture potentially uninitialized local variable '%s' in anonymous function",
                    cap.name)
                frame.da = da_with_assigned(state, cap)
            end
        end
    end
end

function da_is_unassigned_local(decl)
    if not decl or decl._tag ~= "Ast.Decl" or not decl._uninitialized then
        return false
    end
    local depth = decl._funcdepth
    if not depth then return false end
    local frame = func_stack[depth]
    if not frame or not frame.da then return false end
    return frame.da.reachable and not da_has_assigned(frame.da, decl)
end

return core.checker
