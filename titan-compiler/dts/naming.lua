--
-- Naming, Titan reserved-word handling, `@titan-rename` validation,
-- parameter escaping, and deterministic collision tracking for `.d.ts` bindgen.
--
-- Strictly O(L) single-pass ASCII byte conversion (ZERO backtracking `gsub`!).
--

local naming = {}

local byte = string.byte
local char = string.char
local sub = string.sub
local format = string.format
local concat = table.concat
local unpack = table.unpack

-- Exact 38 Titan reserved keywords (matching `titan-compiler/lexer.lua:172-178`
-- and `doc/language/grammar.md:21-25`).
local KEYWORD_LIST = {
    "and", "break", "defer", "do", "else", "elseif", "end", "for", "false",
    "function", "goto", "if", "in", "local", "nil", "not", "or",
    "repeat", "return", "then", "true", "until", "while", "import",
    "record", "type", "as", "is", "foreign", "catch", "finally", "raise", "const",
    "owned", "union", "case", "when", "interface",
}

naming.KEYWORDS = {}
for _, kw in ipairs(KEYWORD_LIST) do
    naming.KEYWORDS[kw] = true
end

-- Contextual basic type words forbidden as nominal record/type names.
naming.PRIMITIVE_TYPES = {
    boolean = true,
    integer = true,
    float = true,
    string = true,
    value = true,
}
naming.BUILTIN_TYPES = naming.PRIMITIVE_TYPES

-- Synthesized methods/statics pre-reserved on every generated browser wrapper.
naming.RESERVED_WRAPPER_METHODS = {
    from_handle = true,
    borrow_handle = true,
    raw_handle = true,
    is_owned = true,
    close = true,
}

function naming.is_keyword(name)
    return naming.KEYWORDS[name] == true
end

function naming.is_primitive_type(name)
    return naming.PRIMITIVE_TYPES[name] == true
end

function naming.is_valid_ident(name)
    if type(name) ~= "string" or #name == 0 then return false end
    local b1 = byte(name, 1)
    if not ((b1 >= 65 and b1 <= 90) or (b1 >= 97 and b1 <= 122) or b1 == 95) then
        return false
    end
    for i = 2, #name do
        local b = byte(name, i)
        if not ((b >= 65 and b <= 90)
                or (b >= 97 and b <= 122)
                or (b >= 48 and b <= 57)
                or b == 95) then
            return false
        end
    end
    return true
end

local function is_upper(b)
    return b ~= nil and b >= 65 and b <= 90
end

local function is_lower(b)
    return b ~= nil and b >= 97 and b <= 122
end

local function is_digit(b)
    return b ~= nil and b >= 48 and b <= 57
end

local function is_ident_byte(b)
    return b ~= nil and (
        (b >= 65 and b <= 90)
        or (b >= 97 and b <= 122)
        or (b >= 48 and b <= 57)
        or b == 95
    )
end

-- Convert a byte-array `out` into a Lua string in bounded chunks so arbitrarily
-- long identifiers (e.g. 32 KiB+ acronyms) never overflow `table.unpack` stack.
local CHUNK_SIZE = 2048

local function bytes_to_string(out)
    local n = #out
    if n == 0 then return "" end
    if n <= CHUNK_SIZE then
        return char(unpack(out, 1, n))
    end
    local parts = {}
    local pos = 1
    while pos <= n do
        local stop = pos + CHUNK_SIZE - 1
        if stop > n then stop = n end
        parts[#parts + 1] = char(unpack(out, pos, stop))
        pos = stop + 1
    end
    return concat(parts)
end

-- Single-pass O(L) ASCII `camelCase` -> `snake_case` conversion (Design Rev 4 §2.1).
-- Returns: `snake_name, nil, steps` on success; `nil, err_msg, steps` on invalid input.
-- If `stats` table is supplied, increments `stats.naming_steps` by `steps`.
function naming.to_snake_case(ident, stats)
    if type(ident) ~= "string" or #ident == 0 then
        return nil, "identifier is empty; add /** @titan-rename <name> */", 0
    end

    local len = #ident
    local steps = 0

    -- Step 1: linear byte validation (reject `$` and non-ASCII/non-identifier bytes).
    local start = 1
    while start <= len and byte(ident, start) == 95 do
        start = start + 1
        steps = steps + 1
    end
    local lead = start > 1 and sub(ident, 1, start - 1) or ""

    if start > len then
        if stats then
            stats.naming_steps = (stats.naming_steps or 0) + steps
        end
        return lead, nil, steps
    end

    local out = {}
    local out_n = 0

    -- Step 2: one forward pass over `start..len` reading prev/cur/next1/next2 in O(1).
    for i = start, len do
        steps = steps + 1
        local cur = byte(ident, i)
        if cur == 36 then -- '$'
            if stats then
                stats.naming_steps = (stats.naming_steps or 0) + steps
            end
            return nil,
                format("identifier '%s' contains '$', which is invalid in Titan; add /** @titan-rename <name> */", ident),
                steps
        end
        if not is_ident_byte(cur) then
            if stats then
                stats.naming_steps = (stats.naming_steps or 0) + steps
            end
            return nil,
                format("identifier '%s' is not a valid ASCII Titan identifier; add /** @titan-rename <name> */", ident),
                steps
        end

        if cur == 95 then -- '_'
            -- Collapse consecutive underscores inside `rest`.
            if out_n > 0 and out[out_n] ~= 95 then
                out_n = out_n + 1
                out[out_n] = 95
            end
        else
            if out_n > 0 and out[out_n] ~= 95 then
                local prev = byte(ident, i - 1)
                local next1 = byte(ident, i + 1)
                local next2 = byte(ident, i + 2)
                local need_sep = false

                if is_lower(prev) and is_upper(cur) then
                    -- Rule 1: fill|Rect, draw|Image, inner|HTML, Web|GL2
                    need_sep = true
                elseif is_upper(prev) and is_upper(cur) and is_lower(next1) then
                    -- Rule 2: HTM|LRoot -> html_root, SRG|BColor -> srgb_color
                    need_sep = true
                elseif is_digit(prev) and is_upper(cur) and is_lower(next1) then
                    -- Rule 3: vec3|To -> vec3_to
                    need_sep = true
                elseif (is_lower(prev) or is_upper(prev))
                        and is_digit(cur)
                        and is_upper(next1)
                        and not is_lower(next2) then
                    -- Rule 4: ctx|2D -> ctx_2d, texSubImage|2D -> tex_sub_image_2d
                    -- while preserving f32 -> f32 and vec3ToArray -> vec3_to_array.
                    need_sep = true
                end

                if need_sep then
                    out_n = out_n + 1
                    out[out_n] = 95
                end
            end

            out_n = out_n + 1
            if is_upper(cur) then
                out[out_n] = cur + 32
            else
                out[out_n] = cur
            end
        end
    end

    if stats then
        stats.naming_steps = (stats.naming_steps or 0) + steps
    end

    local result = lead .. bytes_to_string(out)
    -- Guard against a leading digit (impossible for valid TS idents, but defensive).
    local first_b = byte(result, 1)
    if is_digit(first_b) then
        return nil,
            format("identifier '%s' cannot start with a digit in Titan; add /** @titan-rename <name> */", ident),
            steps
    end

    return result, nil, steps
end

-- Validate a verbatim `@titan-rename <name>` target (Design Rev 4 §2.2).
-- `is_type` may be `true` or `"type"` to additionally reject Titan primitive type names.
function naming.validate_rename(name, is_type)
    if type(name) ~= "string" or #name == 0 then
        return false, "@titan-rename requires a Titan identifier"
    end
    if not naming.is_valid_ident(name) then
        return false, format("@titan-rename '%s' is not a valid Titan identifier", name)
    end
    if naming.KEYWORDS[name] then
        return false, format("@titan-rename '%s' cannot use Titan reserved keyword '%s'", name, name)
    end
    if name == "self" then
        return false, "@titan-rename cannot use reserved method receiver name 'self'"
    end
    if sub(name, 1, 6) == "__dts_" then
        return false, format("@titan-rename '%s' cannot use reserved '__dts_' prefix", name)
    end
    if (is_type == true or is_type == "type") and naming.PRIMITIVE_TYPES[name] then
        return false, format("@titan-rename '%s' cannot use Titan primitive type name '%s'", name, name)
    end
    return true, nil
end

local function is_bare_pkg_char(b)
    return (b >= 65 and b <= 90)   -- A-Z
        or (b >= 97 and b <= 122)  -- a-z
        or (b >= 48 and b <= 57)   -- 0-9
        or b == 46                 -- '.'
        or b == 95                 -- '_'
        or b == 45                 -- '-'
end

-- Strict O(L) bare JS package specifier validator (W2-C7):
-- accepts ONLY `<pkg>(/<seg>)*` or `@<scope>/<pkg>(/<seg>)*` with segment
-- bytes in `[A-Za-z0-9._-]+`, rejecting empty strings, relative/absolute
-- paths, empty/`.`/`..` segments, URL schemes, backslashes, whitespace, and
-- control characters (`<= 0x1F` / `0x7F`).
function naming.is_valid_bare_specifier(spec)
    if type(spec) ~= "string" or #spec == 0 then
        return false, "ES module specifier must be a non-empty bare package name"
    end
    if spec == "__proto__" or spec == "constructor" or spec == "prototype" then
        return false, format(
            "ES module specifier '%s' cannot use reserved JavaScript object property name '%s'",
            spec, spec
        )
    end
    local len = #spec
    for idx = 1, len do
        local b = byte(spec, idx)
        if b <= 32 or b == 127 or b == 92 then
            return false, "ES module specifier must not contain whitespace, control characters, or backslashes"
        end
    end
    local first = byte(spec, 1)
    if first == 46 or first == 47 then
        return false, format(
            "ES module specifier '%s' must be a bare package specifier (relative and absolute paths are not allowed)",
            spec
        )
    end
    if spec:match("^[A-Za-z][A-Za-z0-9+%.%-]*:") then
        return false, format(
            "ES module specifier '%s' cannot use a URL scheme; only bare package specifiers are allowed",
            spec
        )
    end

    local is_scoped = (first == 64) -- '@'
    local pos = is_scoped and 2 or 1
    local seg_count = 0
    local seg_start = pos

    for idx = pos, len + 1 do
        if idx == len + 1 or byte(spec, idx) == 47 then -- '/'
            local seg_len = idx - seg_start
            if seg_len == 0 then
                return false, format("ES module specifier '%s' contains an empty path segment", spec)
            end
            local b0 = byte(spec, seg_start)
            if (seg_len == 1 and b0 == 46)
                    or (seg_len == 2 and b0 == 46 and byte(spec, seg_start + 1) == 46) then
                return false, format("ES module specifier '%s' cannot contain '.' or '..' segments", spec)
            end
            if b0 == 46 and (seg_count == 0 or (is_scoped and seg_count == 1)) then
                return false, format("ES module specifier '%s' package or scope name cannot start with '.'", spec)
            end
            for k = seg_start, idx - 1 do
                if not is_bare_pkg_char(byte(spec, k)) then
                    return false, format(
                        "ES module specifier '%s' contains unsupported character '%s' (only [A-Za-z0-9._-] allowed)",
                        spec, sub(spec, k, k)
                    )
                end
            end
            seg_count = seg_count + 1
            seg_start = idx + 1
        end
    end

    if is_scoped and seg_count < 2 then
        return false, format(
            "scoped ES module specifier '%s' must include both '@scope' and package name",
            spec
        )
    end
    return true, nil
end

-- Convert and escape a parameter name (Design Rev 4 §2.1).
-- Canonical signature: `escape_param(ident, is_method?, used_set?, stats?)`.
-- Keywords and `self` (on methods) escape to `<name>_` (or `<name>_param` if
-- `<name>_` collides in `used_set`). Updates `used_set[result] = true` when provided.
function naming.escape_param(ident, is_method, used_set, stats)
    if type(is_method) == "table" then
        is_method, used_set = used_set, is_method
    end
    local base, err = naming.to_snake_case(ident, stats)
    if not base then
        return nil, err
    end

    local candidate = base
    local escaped = false
    if naming.KEYWORDS[candidate]
            or (is_method and candidate == "self")
            or sub(candidate, 1, 6) == "__dts_" then
        if sub(candidate, 1, 6) == "__dts_" then
            candidate = "p_" .. candidate
        else
            candidate = candidate .. "_"
        end
        escaped = true
    end

    if used_set and used_set[candidate] then
        if escaped then
            local fallback = base .. "_param"
            if sub(fallback, 1, 6) == "__dts_" then
                fallback = "p_" .. fallback
            end
            if not used_set[fallback] then
                candidate = fallback
            else
                return nil, format("parameter '%s' collides with an earlier parameter after keyword escaping", ident)
            end
        else
            return nil, format("duplicate parameter name '%s'", candidate)
        end
    end

    if used_set then
        used_set[candidate] = true
    end
    return candidate, nil
end

-- Deterministic scope collision tracker (zero `_1`/`_2` silent suffixes!).
-- Supports pre-reserving synthesized wrapper/module helpers (`from_handle`,
-- `borrow_handle`, `raw_handle`, `is_owned`, `close`, `new`, `as_*`, `from_*`,
-- `to_browser_options`, `new_*_callback`) and cites BOTH locations on collision.
local Scope = {}
Scope.__index = Scope

local function format_loc(loc)
    if not loc then return "<unknown>:1:1" end
    return format("%s:%d:%d", loc.file or "<input>", loc.line or 1, loc.col or 1)
end

local function make_collision_diag(loc, message)
    return {
        path = (loc and loc.file) or "<input>",
        line = (loc and loc.line) or 1,
        col = (loc and loc.col) or 1,
        severity = "error",
        message = message,
    }
end

function Scope:reserve(titan_name, loc, kind)
    if not self.declared[titan_name] then
        self.declared[titan_name] = {
            loc = loc,
            kind = kind or "synthesized member",
            reserved = true,
        }
    end
end

function Scope:has(titan_name)
    return self.declared[titan_name] ~= nil
end

function Scope:get(titan_name)
    return self.declared[titan_name]
end

function Scope:declare(titan_name, loc, kind)
    if sub(titan_name, 1, 6) == "__dts_" then
        return false, make_collision_diag(
            loc,
            format(
                "Titan name '%s' uses reserved '__dts_' prefix (use /** @titan-rename <name> */ to disambiguate)",
                titan_name
            )
        )
    end

    local earlier = self.declared[titan_name]
    if earlier then
        if earlier.reserved then
            return false, make_collision_diag(
                loc,
                format(
                    "Titan name '%s' collides with synthesized %s at %s (use /** @titan-rename <name> */ to disambiguate)",
                    titan_name,
                    earlier.kind,
                    format_loc(earlier.loc)
                )
            )
        end
        return false, make_collision_diag(
            loc,
            format(
                "Titan name '%s' collides with earlier declaration at %s (use /** @titan-rename <name> */ to disambiguate)",
                titan_name,
                format_loc(earlier.loc)
            )
        )
    end

    self.declared[titan_name] = {
        loc = loc,
        kind = kind or "declaration",
        reserved = false,
    }
    return true, nil
end

function naming.new_scope(label)
    return setmetatable({
        label = label or "",
        declared = {},
    }, Scope)
end

-- Pre-reserve all synthesized wrapper methods/statics on a wrapper record scope
-- (Design Rev 4 §2.4 & §3.1).
function naming.reserve_wrapper_scope(scope, type_loc, opts)
    scope:reserve("from_handle", type_loc, "wrapper static 'from_handle'")
    scope:reserve("borrow_handle", type_loc, "wrapper static 'borrow_handle'")
    scope:reserve("raw_handle", type_loc, "wrapper method 'raw_handle'")
    scope:reserve("is_owned", type_loc, "wrapper method 'is_owned'")
    scope:reserve("close", type_loc, "wrapper method 'close'")
    if opts then
        if opts.has_constructor then
            scope:reserve("new", type_loc, "constructor 'new'")
        end
        if opts.base_names then
            for _, base_snake in ipairs(opts.base_names) do
                scope:reserve("as_" .. base_snake, type_loc, "upcast method 'as_" .. base_snake .. "'")
                if opts.has_instanceof then
                    scope:reserve("from_" .. base_snake, type_loc, "downcast static 'from_" .. base_snake .. "'")
                end
            end
        end
    end
    return scope
end

return naming
