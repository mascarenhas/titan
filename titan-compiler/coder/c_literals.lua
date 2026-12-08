local core = require "titan-compiler.coder.core"
local _ENV = core

-- C struct literals `foreign T { f = e, ... }`.
--
-- Each field expression is evaluated once, in written order, into its own
-- temporary of the member's type, with its checks; only then does one C99
-- designated initializer build the aggregate. Omitted members are zero. A
-- designated initializer is the only form that may set a `const` member, and
-- every aggregate temporary is declared with its initializer.
--
-- Implementation notes: doc/implementation/c-ffi-expressions.md#c-struct-literals

-- Emit the original public member token (matching `codecfield`), never the
-- pre-expanded physical path: a self-ending field macro (`#define value
-- branch.value`, glibc's `sa_handler`) then expands exactly once during C
-- preprocessing instead of twice.
local function designator(field)
    local cfield = assert(field._c_field,
        "C struct literal field lacks its checker-resolved member")
    return "." .. cfield.name
end

local function initializer(designators)
    if #designators == 0 then return "{0}" end
    return "{ " .. table.concat(designators, ", ") .. " }"
end

local function literal_name(ctx)
    local index = ctx.tmp
    ctx.tmp = ctx.tmp + 1
    return "_lit_" .. index
end

-- An ordinary function: returns (statements, name of the aggregate).
function coder._code_c_literal(ctx, node)
    local stats, designators = {}, {}
    for _, field in ipairs(node.fields) do
        local fstats, fexp = codeexp(ctx, field.exp)
        local decl, name = newforeigntmp(ctx, field._c_field.type, fexp)
        stats[#stats + 1] = fstats
        stats[#stats + 1] = decl
        designators[#designators + 1] = designator(field) .. " = " .. name
    end
    local name = literal_name(ctx)
    stats[#stats + 1] = coder._render_c_declaration(node._type, name)
        .. " = " .. initializer(designators) .. ";"
    return table.concat(stats, "\n"), name
end

-- A foreign function body. `freeze(exp)` evaluates one raw-C field
-- expression into a temporary of its own and returns (statements, name);
-- the body's left-to-right single-evaluation guarantee is that function's.
function coder._foreign_raw_c_literal(ctx, node, freeze)
    local stats, designators = {}, {}
    for _, field in ipairs(node.fields) do
        local fstats, fexp = freeze(field.exp)
        stats[#stats + 1] = fstats
        designators[#designators + 1] = designator(field) .. " = " .. fexp
    end
    ctx.temporary = ctx.temporary + 1
    local name = "_foreign_literal_" .. tostring(ctx.temporary)
    stats[#stats + 1] = coder._render_c_declaration(node._type, name)
        .. " = " .. initializer(designators) .. ";"
    return table.concat(stats, "\n"), name
end

return core.coder
