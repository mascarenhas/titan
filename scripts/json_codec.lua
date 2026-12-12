-- Minimal, dependency-free RFC 8259 JSON encoder and decoder for repository scripts.
-- Compatible with Lua 5.4 and Lua 5.5.
local M = {}

M.null = setmetatable({}, { __tostring = function() return "null" end })

local ARRAY_MT = {}

function M.array(list)
    return setmetatable(list or {}, ARRAY_MT)
end

local function is_array(t)
    if getmetatable(t) == ARRAY_MT then return true end
    local n = #t
    local count = 0
    for k in pairs(t) do
        if type(k) ~= "number" or k < 1 or k > n or math.type(k) ~= "integer" then
            return false
        end
        count = count + 1
    end
    return count > 0 and count == n
end

local ESCAPE_MAP = {
    ['"'] = '\\"',
    ['\\'] = '\\\\',
    ['\b'] = '\\b',
    ['\f'] = '\\f',
    ['\n'] = '\\n',
    ['\r'] = '\\r',
    ['\t'] = '\\t',
}

local function encode_string(s)
    return '"' .. s:gsub('[%z\1-\31"\\]', function(ch)
        return ESCAPE_MAP[ch] or string.format("\\u%04x", ch:byte())
    end) .. '"'
end

local function encode_value(v, indent, level)
    if v == nil or v == M.null then return "null" end
    local tv = type(v)
    if tv == "boolean" then return v and "true" or "false" end
    if tv == "number" then
        if v ~= v or v == math.huge or v == -math.huge then
            error("cannot encode non-finite number as JSON", 0)
        end
        if math.type(v) == "integer" then return string.format("%d", v) end
        return tostring(v)
    end
    if tv == "string" then return encode_string(v) end
    if tv ~= "table" then error("cannot encode " .. tv .. " as JSON", 0) end

    if is_array(v) then
        if #v == 0 then return "[]" end
        local parts = {}
        local child_indent = indent and ("\n" .. string.rep(" ", (level + 1) * indent)) or ""
        local close_indent = indent and ("\n" .. string.rep(" ", level * indent)) or ""
        local sep = indent and ("," .. child_indent) or ","
        for i = 1, #v do
            parts[i] = encode_value(v[i], indent, level + 1)
        end
        return "[" .. child_indent .. table.concat(parts, sep) .. close_indent .. "]"
    end

    local keys = {}
    for k in pairs(v) do
        if type(k) ~= "string" then error("JSON object keys must be strings", 0) end
        keys[#keys + 1] = k
    end
    if #keys == 0 then return "{}" end
    table.sort(keys)
    local parts = {}
    local child_indent = indent and ("\n" .. string.rep(" ", (level + 1) * indent)) or ""
    local close_indent = indent and ("\n" .. string.rep(" ", level * indent)) or ""
    local sep = indent and ("," .. child_indent) or ","
    local colon = indent and ": " or ":"
    for i = 1, #keys do
        local k = keys[i]
        parts[i] = encode_string(k) .. colon .. encode_value(v[k], indent, level + 1)
    end
    return "{" .. child_indent .. table.concat(parts, sep) .. close_indent .. "}"
end

function M.encode(value, opts)
    local indent = opts and opts.indent or nil
    return encode_value(value, indent, 0)
end

local function decode_error(pos, msg)
    error(string.format("invalid JSON at byte %d: %s", pos, msg), 0)
end

local function skip_ws(s, i)
    local _, next_i = s:find("^[ \t\r\n]*", i)
    return (next_i or (i - 1)) + 1
end

local function decode_string(s, i)
    i = i + 1 -- skip opening quote
    local out = {}
    local start = i
    local len = #s
    while i <= len do
        local b = s:byte(i)
        if b == 34 then -- '"'
            if i > start then out[#out + 1] = s:sub(start, i - 1) end
            return table.concat(out), i + 1
        elseif b == 92 then -- '\'
            if i > start then out[#out + 1] = s:sub(start, i - 1) end
            i = i + 1
            if i > len then decode_error(i, "unterminated escape") end
            local esc = s:sub(i, i)
            if esc == '"' or esc == '\\' or esc == '/' then out[#out + 1] = esc
            elseif esc == 'b' then out[#out + 1] = '\b'
            elseif esc == 'f' then out[#out + 1] = '\f'
            elseif esc == 'n' then out[#out + 1] = '\n'
            elseif esc == 'r' then out[#out + 1] = '\r'
            elseif esc == 't' then out[#out + 1] = '\t'
            elseif esc == 'u' then
                local hex = s:sub(i + 1, i + 4)
                if not hex:match("^[0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F]$") then
                    decode_error(i, "invalid \\u escape")
                end
                local cp = tonumber(hex, 16)
                i = i + 4
                if cp >= 0xD800 and cp <= 0xDBFF then
                    if s:sub(i + 1, i + 2) ~= "\\u" then decode_error(i, "unpaired high surrogate") end
                    local hex2 = s:sub(i + 3, i + 6)
                    if not hex2:match("^[0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F]$") then
                        decode_error(i + 2, "invalid low surrogate")
                    end
                    local low = tonumber(hex2, 16)
                    if low < 0xDC00 or low > 0xDFFF then decode_error(i + 2, "invalid low surrogate") end
                    cp = 0x10000 + ((cp - 0xD800) << 10) + (low - 0xDC00)
                    i = i + 6
                elseif cp >= 0xDC00 and cp <= 0xDFFF then
                    decode_error(i, "unpaired low surrogate")
                end
                out[#out + 1] = utf8.char(cp)
            else
                decode_error(i, "unknown escape \\" .. esc)
            end
            i = i + 1
            start = i
        elseif b < 32 then
            decode_error(i, "unescaped control character")
        else
            i = i + 1
        end
    end
    decode_error(start - 1, "unterminated string")
end

local decode_value

local function decode_array(s, i)
    i = skip_ws(s, i + 1)
    local arr = M.array({})
    if s:byte(i) == 93 then return arr, i + 1 end -- ']'
    while true do
        local val
        val, i = decode_value(s, i)
        arr[#arr + 1] = val
        i = skip_ws(s, i)
        local b = s:byte(i)
        if b == 93 then return arr, i + 1 end
        if b ~= 44 then decode_error(i, "expected ',' or ']'") end
        i = skip_ws(s, i + 1)
    end
end

local function decode_object(s, i)
    i = skip_ws(s, i + 1)
    local obj = {}
    if s:byte(i) == 125 then return obj, i + 1 end -- '}'
    while true do
        if s:byte(i) ~= 34 then decode_error(i, "expected string key") end
        local key
        key, i = decode_string(s, i)
        i = skip_ws(s, i)
        if s:byte(i) ~= 58 then decode_error(i, "expected ':'") end
        local val
        val, i = decode_value(s, skip_ws(s, i + 1))
        obj[key] = val
        i = skip_ws(s, i)
        local b = s:byte(i)
        if b == 125 then return obj, i + 1 end
        if b ~= 44 then decode_error(i, "expected ',' or '}'") end
        i = skip_ws(s, i + 1)
    end
end

decode_value = function(s, i)
    i = skip_ws(s, i)
    local b = s:byte(i)
    if not b then decode_error(i, "unexpected end of input") end
    if b == 34 then return decode_string(s, i)
    elseif b == 91 then return decode_array(s, i)
    elseif b == 123 then return decode_object(s, i)
    elseif b == 116 and s:sub(i, i + 3) == "true" then return true, i + 4
    elseif b == 102 and s:sub(i, i + 4) == "false" then return false, i + 5
    elseif b == 110 and s:sub(i, i + 3) == "null" then return M.null, i + 4
    elseif b == 45 or (b >= 48 and b <= 57) then
        local p = i
        if s:byte(p) == 45 then p = p + 1 end -- '-'
        local d = s:byte(p)
        if not d or d < 48 or d > 57 then decode_error(i, "invalid number") end
        if d == 48 then
            p = p + 1
            local nxt = s:byte(p)
            if nxt and nxt >= 48 and nxt <= 57 then
                decode_error(i, "leading zero in number")
            end
        else
            local _, e = s:find("^%d+", p)
            p = e + 1
        end
        if s:byte(p) == 46 then -- '.'
            local _, e = s:find("^%d+", p + 1)
            if not e then decode_error(i, "fractional part missing digits") end
            p = e + 1
        end
        local eb = s:byte(p)
        if eb == 69 or eb == 101 then -- 'E' or 'e'
            p = p + 1
            local sb = s:byte(p)
            if sb == 43 or sb == 45 then p = p + 1 end -- '+' or '-'
            local _, e = s:find("^%d+", p)
            if not e then decode_error(i, "exponent missing digits") end
            p = e + 1
        end
        local num = s:sub(i, p - 1)
        local value = tonumber(num)
        if value == nil then decode_error(i, "invalid number " .. num) end
        return value, p
    end
    decode_error(i, "unexpected character " .. string.format("%q", s:sub(i, i)))
end

function M.decode(s)
    if type(s) ~= "string" then error("JSON input must be a string", 0) end
    local val, pos = decode_value(s, 1)
    pos = skip_ws(s, pos)
    if pos <= #s then decode_error(pos, "trailing characters") end
    return val
end

return M
