--
-- JSDoc comment parser for ambient TypeScript `.d.ts` files.
-- Extracts `@titan-*` directive tags with exact source `(line, col, pos, end_pos)`
-- spans, diagnoses unknown `@titan-*` tags immediately, and extracts cleaned
-- prose + `@param`/`@return` metadata for Titan LDoc `---` emission.
--

local jsdoc = {}
local naming = require "titan-compiler.dts.naming"

local byte = string.byte
local find = string.find
local sub = string.sub
local concat = table.concat

-- Complete set of companion annotations mapped 1:1 to Wave 1's browser bridge
-- manifest schema and codegen features (Design Rev 4 §2.3).
jsdoc.KNOWN_TITAN_TAGS = {
    ["titan-rename"] = true,
    ["titan-sync"] = true,
    ["titan-async-callback"] = true,
    ["titan-retained"] = true,
    ["titan-signal"] = true,
    ["titan-caps"] = true,
    ["titan-param-caps"] = true,
    ["titan-opaque"] = true,
    ["titan-accepts-opaque"] = true,
    ["titan-callable-return"] = true,
    ["titan-own"] = true,
    ["titan-accessor"] = true,
    ["titan-nominal"] = true,
    ["titan-options"] = true,
    ["titan-path"] = true,
    ["titan-root"] = true,
    ["titan-binding"] = true,
    ["titan-module"] = true,
}

-- Linear plain-substring check used by lexer.lua for the stacked JSDoc guardrail.
function jsdoc.has_titan_tag(raw)
    if type(raw) ~= "string" then return false end
    return find(raw, "@titan-", 1, true) ~= nil
end

local function trim(s)
    local len = #s
    local i = 1
    while i <= len do
        local b = byte(s, i)
        if b ~= 32 and b ~= 9 and b ~= 13 and b ~= 10 then break end
        i = i + 1
    end
    local j = len
    while j >= i do
        local b = byte(s, j)
        if b ~= 32 and b ~= 9 and b ~= 13 and b ~= 10 then break end
        j = j - 1
    end
    if i > j then return "" end
    return sub(s, i, j)
end

local function is_tag_char(b)
    if not b then return false end
    return (b >= 65 and b <= 90)
        or (b >= 97 and b <= 122)
        or (b >= 48 and b <= 57)
        or b == 45 -- '-'
        or b == 95 -- '_'
end

local function is_hspace(b)
    return b == 32 or b == 9
end

local function make_loc(file, line, col, pos, end_pos)
    return {
        file = file,
        line = line,
        col = col,
        pos = pos,
        end_pos = end_pos,
    }
end

local function make_diag(loc, message)
    return {
        path = loc.file,
        line = loc.line,
        col = loc.col,
        severity = "error",
        message = message,
    }
end

-- Parse a `@param` value: handles optional `{Type}`, optional `[name]` / `name`,
-- and optional `-` separator before description.
local function parse_param_doc(val)
    local len = #val
    local i = 1
    while i <= len and is_hspace(byte(val, i)) do i = i + 1 end
    -- Skip optional `{...}` JSDoc type annotation (balanced braces).
    if i <= len and byte(val, i) == 123 then -- '{'
        local depth = 1
        i = i + 1
        while i <= len and depth > 0 do
            local b = byte(val, i)
            if b == 123 then
                depth = depth + 1
            elseif b == 125 then
                depth = depth - 1
            end
            i = i + 1
        end
        while i <= len and is_hspace(byte(val, i)) do i = i + 1 end
    end
    if i > len then return nil, "" end

    -- Optional bracketed optional param `[foo]` or `[foo=bar]`.
    local name_start = i
    if byte(val, i) == 91 then -- '['
        i = i + 1
        name_start = i
        while i <= len do
            local b = byte(val, i)
            if b == 93 or b == 61 or is_hspace(b) then break end
            i = i + 1
        end
        local name = sub(val, name_start, i - 1)
        while i <= len and byte(val, i) ~= 93 do i = i + 1 end
        if i <= len and byte(val, i) == 93 then i = i + 1 end
        while i <= len and is_hspace(byte(val, i)) do i = i + 1 end
        if i <= len and byte(val, i) == 45 then -- '-'
            i = i + 1
            while i <= len and is_hspace(byte(val, i)) do i = i + 1 end
        end
        if #name == 0 then return nil, "" end
        return name, trim(sub(val, i))
    end

    while i <= len and not is_hspace(byte(val, i)) do i = i + 1 end
    local name = sub(val, name_start, i - 1)
    if #name == 0 then return nil, "" end
    while i <= len and is_hspace(byte(val, i)) do i = i + 1 end
    if i <= len and byte(val, i) == 45 then -- '-'
        i = i + 1
        while i <= len and is_hspace(byte(val, i)) do i = i + 1 end
    end
    return name, trim(sub(val, i))
end

-- Parse a `@return` / `@returns` value, skipping optional `{Type}`.
local function parse_return_doc(val)
    local len = #val
    local i = 1
    while i <= len and is_hspace(byte(val, i)) do i = i + 1 end
    if i <= len and byte(val, i) == 123 then -- '{'
        local depth = 1
        i = i + 1
        while i <= len and depth > 0 do
            local b = byte(val, i)
            if b == 123 then
                depth = depth + 1
            elseif b == 125 then
                depth = depth - 1
            end
            i = i + 1
        end
    end
    return trim(sub(val, i))
end

-- Parse a `/** ... */` JSDoc block with its source `loc`.
-- Linear single-pass scan over the bytes of `raw`.
function jsdoc.parse(raw, loc)
    local file = (loc and loc.file) or "<input>"
    local base_line = (loc and loc.line) or 1
    local base_col = (loc and loc.col) or 1
    local base_pos = (loc and loc.pos) or 1

    local doc = {
        raw = raw or "",
        loc = loc or make_loc(file, base_line, base_col, base_pos, base_pos),
        summary = "",
        description = "",
        param_docs = {},
        return_doc = nil,
        tags = {},
        diagnostics = {},
    }

    if type(raw) ~= "string" or #raw < 5 then
        return doc
    end

    -- Body spans inside `/**` (3 bytes) and `*/` (2 bytes).
    local raw_len = #raw
    local body_start = 1
    local body_end = raw_len
    if sub(raw, 1, 3) == "/**" then
        body_start = 4
    end
    if body_end >= body_start + 1 and sub(raw, body_end - 1, body_end) == "*/" then
        body_end = body_end - 2
    end

    local prose_lines = {}
    local line_num = base_line
    local p = 1
    local line_idx = 0

    -- Helper to compute exact source column & byte pos for a raw index `ridx`
    -- on the current line (whose first byte in `raw` is `raw_line_start`).
    local function source_col(ridx, raw_line_start)
        if line_idx == 1 then
            return base_col + (ridx - 1)
        end
        return (ridx - raw_line_start) + 1
    end

    -- Emit one parsed `@tag value` slice.
    local function record_tag(tag_name, tag_val, tag_start_ridx, tag_end_ridx, raw_line_start)
        local tcol = source_col(tag_start_ridx, raw_line_start)
        local tpos = base_pos + (tag_start_ridx - 1)
        local tend = base_pos + (tag_end_ridx - 1)
        local tloc = make_loc(file, line_num, tcol, tpos, tend)
        local clean_val = trim(tag_val)

        if sub(tag_name, 1, 6) == "titan-" then
            doc.tags[#doc.tags + 1] = {
                name = tag_name,
                value = clean_val,
                loc = tloc,
            }
            if not jsdoc.KNOWN_TITAN_TAGS[tag_name] then
                doc.diagnostics[#doc.diagnostics + 1] = make_diag(
                    tloc,
                    "unknown annotation '@" .. tag_name .. "'"
                )
            elseif tag_name == "titan-module" then
                local spec = clean_val
                if #spec >= 2 then
                    local q1, q2 = byte(spec, 1), byte(spec, #spec)
                    if (q1 == 34 and q2 == 34) or (q1 == 39 and q2 == 39) then
                        spec = sub(spec, 2, -2)
                    end
                end
                local ok, err = naming.is_valid_bare_specifier(spec)
                if not ok then
                    doc.diagnostics[#doc.diagnostics + 1] = make_diag(
                        tloc,
                        "@titan-module: " .. err
                    )
                end
            end
        elseif tag_name == "param" then
            local pname, pdesc = parse_param_doc(clean_val)
            if pname then
                doc.param_docs[pname] = pdesc
            end
        elseif tag_name == "return" or tag_name == "returns" then
            local rdesc = parse_return_doc(clean_val)
            if #rdesc > 0 then
                doc.return_doc = rdesc
            end
        else
            -- Non-`@titan-*` standard JSDoc tags (e.g. `@deprecated`, `@see`)
            -- are ignored without error; they do not pollute `doc.tags`.
        end
    end

    -- Process one line slice `raw[s..e]` (already clamped to `[body_start, body_end]`).
    local function process_line(s, e, raw_line_start)
        -- Strip leading horizontal whitespace.
        local i = s
        while i <= e and is_hspace(byte(raw, i)) do i = i + 1 end
        -- On continuation lines, strip a single leading `*` and optional single space.
        if line_idx > 1 and i <= e and byte(raw, i) == 42 then -- '*'
            i = i + 1
            if i <= e and is_hspace(byte(raw, i)) then
                i = i + 1
            end
        end
        -- Trim trailing whitespace.
        local j = e
        while j >= i and is_hspace(byte(raw, j)) do j = j - 1 end

        -- Trim leading horizontal whitespace before checking for `@tag`.
        local k = i
        while k <= j and is_hspace(byte(raw, k)) do k = k + 1 end

        if k > j then
            prose_lines[#prose_lines + 1] = ""
            return
        end

        -- Linear scan within `from_idx..j` for a whitespace-preceded `@titan-` tag.
        local function find_next_titan_tag(from_idx)
            local scan = from_idx
            while scan <= j do
                if is_hspace(byte(raw, scan)) then
                    local after = scan + 1
                    while after <= j and is_hspace(byte(raw, after)) do
                        after = after + 1
                    end
                    if after + 6 <= j and sub(raw, after, after + 6) == "@titan-" then
                        return scan - 1, after
                    end
                    scan = after
                else
                    scan = scan + 1
                end
            end
            return nil, nil
        end

        local cur = nil
        if byte(raw, k) == 64 then -- '@'
            cur = k
        else
            local prose_end, inline_tag = find_next_titan_tag(k)
            if inline_tag then
                local lead = trim(sub(raw, i, prose_end))
                if #lead > 0 then
                    prose_lines[#prose_lines + 1] = lead
                end
                cur = inline_tag
            else
                prose_lines[#prose_lines + 1] = sub(raw, i, j)
                return
            end
        end

        -- Parse one or more `@tag ...` segments on this line.
        -- Scan ALL tags (including standard tags like `@param` or `@deprecated`)
        -- for any following whitespace-preceded `@titan-*` directive (W2-C13).
        while cur <= j and byte(raw, cur) == 64 do
            local name_start = cur + 1
            local name_end = name_start
            while name_end <= j and is_tag_char(byte(raw, name_end)) do
                name_end = name_end + 1
            end
            if name_end == name_start then
                -- Lone `@`, treat remaining line as prose.
                prose_lines[#prose_lines + 1] = sub(raw, cur, j)
                return
            end
            local tag_name = sub(raw, name_start, name_end - 1)
            local val_start = name_end
            local val_end = j
            local split_end, next_tag = find_next_titan_tag(val_start)
            if next_tag then
                val_end = split_end
            end

            record_tag(tag_name, sub(raw, val_start, val_end), cur, val_end, raw_line_start)
            if next_tag then
                cur = next_tag
            else
                break
            end
        end
    end

    -- Walk `raw` line-by-line strictly in $O(#raw)$ without unbounded `string.find`.
    while p <= raw_len do
        line_idx = line_idx + 1
        local raw_line_start = p
        local line_end = p
        while line_end <= raw_len do
            local b = byte(raw, line_end)
            if b == 10 or b == 13 then break end
            line_end = line_end + 1
        end
        local slice_s = raw_line_start
        if slice_s < body_start then slice_s = body_start end
        local slice_e = line_end - 1
        if slice_e > body_end then slice_e = body_end end

        if slice_s <= slice_e or (line_idx > 1 and raw_line_start <= body_end) then
            process_line(slice_s, slice_e, raw_line_start)
        end

        if line_end <= raw_len then
            local b = byte(raw, line_end)
            if b == 13 and line_end + 1 <= raw_len and byte(raw, line_end + 1) == 10 then
                p = line_end + 2
            else
                p = line_end + 1
            end
            line_num = line_num + 1
        else
            p = raw_len + 1
        end
    end

    -- Extract `summary` (first non-empty prose line) and `description` (remaining
    -- prose lines trimmed of leading/trailing blank lines).
    local first_non_empty = nil
    local last_non_empty = nil
    for idx = 1, #prose_lines do
        if #prose_lines[idx] > 0 then
            if not first_non_empty then first_non_empty = idx end
            last_non_empty = idx
        end
    end

    if first_non_empty then
        doc.summary = trim(prose_lines[first_non_empty])
        local desc_start = first_non_empty + 1
        while desc_start <= last_non_empty and #prose_lines[desc_start] == 0 do
            desc_start = desc_start + 1
        end
        if desc_start <= last_non_empty then
            local desc_parts = {}
            for idx = desc_start, last_non_empty do
                desc_parts[#desc_parts + 1] = prose_lines[idx]
            end
            doc.description = concat(desc_parts, "\n")
        end
    end

    return doc
end

return jsdoc
