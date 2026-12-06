--
-- Single-pass LPegLabel tokenizer + inline O(1) (line, col) tracker +
-- delimiter-specific string/escape/template scanners + O(M) bracket-match
-- precomputation (`match_close`) for ambient TypeScript `.d.ts` files.
--
-- Structural anti-quadratic / browser-Lua safety invariants (Design Rev 4 §1.1):
--   - ZERO `Cmt` callbacks, ZERO Lua function captures inside `lpeg.match`,
--     and ZERO recursive LPeg rules (`V(...)`) -> `nCcalls = 1`, `maxstack = 1`
--     (100% safe under browser Lua `LUAI_MAXCCALLS = 100`).
--   - Inline O(1) `(line, col)` tracking on every token (ZERO per-node binary search,
--     ZERO unbounded `string.find` scans across the full source).
--   - Strictly single-char `<` (`LT`), `>` (`GT`), and `=` (`EQ`) after `>` (no
--     `<=`, `>=`, `<<`, `>>`, `>>>` fusion), while `=>` stays a single `ARROW` token.
--

local lpeg = require "lpeglabel"
local jsdoc = require "titan-compiler.dts.jsdoc"

local P, R, S = lpeg.P, lpeg.R, lpeg.S
local Cc, Cp = lpeg.Cc, lpeg.Cp

local byte = string.byte
local char = string.char
local sub = string.sub
local format = string.format
local concat = table.concat
local utf8_char = utf8.char
local lpeg_match = lpeg.match

local lexer = {}

-- Canonical hard compiler budgets (Design Rev 4 §1.1).
lexer.MAX_PROJECT_BYTES = 4 * 1024 * 1024
lexer.MAX_FILE_BYTES = 4 * 1024 * 1024
lexer.MAX_TOKENS = 500000
lexer.MAX_AST_NODES = 250000
lexer.MAX_DIAGNOSTICS = 64
lexer.MAX_NESTING_DEPTH = 64
lexer.MAX_INHERITANCE_DEPTH = 32
lexer.MAX_FLATTENED_MEMBERS_PER_TYPE = 2048
lexer.MAX_TOTAL_EMITTED_DECLS = 16384
lexer.MAX_OUTPUT_BYTES = 8 * 1024 * 1024

-- Ambient TS keyword lookup table (O(1) membership).
-- All identifiers and contextual/reserved TS keywords emit `kind = "IDENT"`
-- with `is_keyword = TS_KEYWORDS[text] == true` so member and parameter
-- positions accept contextual and reserved JS/TS words effortlessly.
lexer.TS_KEYWORDS = {
    abstract = true,
    any = true,
    as = true,
    asserts = true,
    async = true,
    bigint = true,
    boolean = true,
    class = true,
    const = true,
    constructor = true,
    declare = true,
    default = true,
    enum = true,
    export = true,
    extends = true,
    ["false"] = true,
    from = true,
    ["function"] = true,
    get = true,
    global = true,
    implements = true,
    import = true,
    ["in"] = true,
    infer = true,
    interface = true,
    is = true,
    keyof = true,
    let = true,
    module = true,
    namespace = true,
    never = true,
    new = true,
    null = true,
    number = true,
    object = true,
    out = true,
    override = true,
    private = true,
    protected = true,
    public = true,
    readonly = true,
    require = true,
    set = true,
    static = true,
    string = true,
    symbol = true,
    this = true,
    ["true"] = true,
    type = true,
    typeof = true,
    undefined = true,
    unique = true,
    unknown = true,
    var = true,
    void = true,
}

-- =========================================================================
-- Stage 1 LPegLabel single-token step pattern (ZERO Cmt / ZERO V / ZERO fn)
-- =========================================================================

local p_ws = S(" \t\r\n")^1 * Cc("WS") * Cp()

-- Comments (committed on `//` and `/*` — never falls back to `/`).
local p_triple_slash = P("///") * (1 - S("\r\n"))^0 * Cc("TRIPLE_SLASH") * Cp()
local p_line_comment = P("//") * (1 - S("\r\n"))^0 * Cc("LINE_COMMENT") * Cp()
local p_block_comment = P("/*") * (1 - P("*/"))^0 * (
    P("*/") * Cc("BLOCK_OK") + Cc("BLOCK_UNCLOSED")
) * Cp()

-- Delimiter-specific string literals (committed on `"` or `'`).
local p_esc_pair = P("\\") * (P("\r\n") + P(1))
local p_string_dq = P("\"") * (p_esc_pair + (1 - S("\"\\\r\n")))^0 * (
    P("\"") * Cc("STRING_DQ") + P("\\")^-1 * Cc("STRING_UNCLOSED")
) * Cp()
local p_string_sq = P("'") * (p_esc_pair + (1 - S("'\\\r\n")))^0 * (
    P("'") * Cc("STRING_SQ") + P("\\")^-1 * Cc("STRING_UNCLOSED")
) * Cp()

-- Template literal starter (body scanned linearly in Lua with explicit frame stack).
local p_template_start = P("`") * Cc("TEMPLATE_START") * Cp()

-- Identifiers & keywords.
local p_id_start = R("az", "AZ") + S("_$")
local p_id_rest = p_id_start + R("09")
local p_ident = p_id_start * p_id_rest^0 * Cc("IDENT") * Cp()

-- Numeric literals (consume trailing alphanumeric/underscore tail in one step
-- so malformed suffixes like `123abc` or `0x1g` emit one error without rescanning).
local p_alnum_tail = (R("09", "az", "AZ") + S("_$"))^0
local p_num_hex = P("0") * S("xX") * p_alnum_tail * Cc("NUM_HEX") * Cp()
local p_num_bin = P("0") * S("bB") * p_alnum_tail * Cc("NUM_BIN") * Cp()
local p_num_oct = P("0") * S("oO") * p_alnum_tail * Cc("NUM_OCT") * Cp()
local p_digits_us = R("09") * (R("09") + P("_"))^0
local p_num_dec = (
    p_digits_us * (P(".") * (R("09") + P("_"))^0)^-1
    + P(".") * p_digits_us
) * (S("eE") * S("+-")^-1 * p_alnum_tail)^-1 * (R("az", "AZ") + S("_$"))^0
  * Cc("NUM_DEC") * Cp()

-- Punctuation (multi-char tokens ordered before single-char prefixes;
-- NEVER fuses `<=`, `>=`, `<<`, `>>`, or `>>>`; `=>` stays a single `ARROW`).
local p_punct =
    P("===") * Cc("EQ3") * Cp()
    + P("!==") * Cc("NEQ2") * Cp()
    + P("==") * Cc("EQ2") * Cp()
    + P("!=") * Cc("NEQ") * Cp()
    + P("=>") * Cc("ARROW") * Cp()
    + P("?.") * Cc("QDOT") * Cp()
    + P("&&") * Cc("AND2") * Cp()
    + P("||") * Cc("OR2") * Cp()
    + P("??") * Cc("QQ") * Cp()
    + P("(") * Cc("LPAREN") * Cp()
    + P(")") * Cc("RPAREN") * Cp()
    + P("{") * Cc("LBRACE") * Cp()
    + P("}") * Cc("RBRACE") * Cp()
    + P("[") * Cc("LBRACKET") * Cp()
    + P("]") * Cc("RBRACKET") * Cp()
    + P("<") * Cc("LT") * Cp()
    + P(">") * Cc("GT") * Cp()
    + P("=") * Cc("EQ") * Cp()
    + P(",") * Cc("COMMA") * Cp()
    + P(";") * Cc("SEMI") * Cp()
    + P(":") * Cc("COLON") * Cp()
    + P("?") * Cc("QUESTION") * Cp()
    + P(".") * Cc("DOT") * Cp()
    + P("|") * Cc("PIPE") * Cp()
    + P("&") * Cc("AMP") * Cp()
    + P("+") * Cc("PLUS") * Cp()
    + P("-") * Cc("MINUS") * Cp()
    + P("*") * Cc("STAR") * Cp()
    + P("/") * Cc("SLASH") * Cp()
    + P("~") * Cc("TILDE") * Cp()
    + P("^") * Cc("CARET") * Cp()
    + P("!") * Cc("BANG") * Cp()
    + P("@") * Cc("AT") * Cp()
    + P("#") * Cc("HASH") * Cp()

local p_invalid = P(1) * Cc("INVALID") * Cp()

local token_step =
    p_ws
    + p_triple_slash
    + p_line_comment
    + p_block_comment
    + p_string_dq
    + p_string_sq
    + p_template_start
    + p_ident
    + p_num_hex
    + p_num_bin
    + p_num_oct
    + P("...") * Cc("DOTS") * Cp()
    + p_num_dec
    + p_punct
    + p_invalid

-- =========================================================================
-- Bounded O(slice) newline tracker (ZERO unbounded string.find calls!)
-- =========================================================================

local function advance_newlines(source, from_pos, to_pos, line, line_start)
    local p = from_pos
    while p < to_pos do
        local b = byte(source, p)
        if b == 10 then -- '\n'
            line = line + 1
            line_start = p + 1
        elseif b == 13 then -- '\r'
            if p + 1 < to_pos and byte(source, p + 1) == 10 then
                p = p + 1
            end
            line = line + 1
            line_start = p + 1
        end
        p = p + 1
    end
    return line, line_start
end

-- =========================================================================
-- Single-pass JS/TS string & template escape decoder
-- =========================================================================

local function hex_val(b)
    if not b then return nil end
    if b >= 48 and b <= 57 then return b - 48 end
    if b >= 65 and b <= 70 then return b - 55 end
    if b >= 97 and b <= 102 then return b - 87 end
    return nil
end

local function is_digit_byte(b)
    return b ~= nil and b >= 48 and b <= 57
end

local function parse_hex4(source, p, limit)
    if p + 3 > limit then return nil end
    local d1 = hex_val(byte(source, p))
    local d2 = hex_val(byte(source, p + 1))
    local d3 = hex_val(byte(source, p + 2))
    local d4 = hex_val(byte(source, p + 3))
    if not (d1 and d2 and d3 and d4) then return nil end
    return (d1 << 12) | (d2 << 8) | (d3 << 4) | d4
end

-- Decodes `source[content_start..content_end]` in one linear forward pass.
-- Updates and returns `(decoded_string, new_line, new_line_start, steps)`.
local function decode_js_string(
    source, content_start, content_end,
    line, line_start, add_diag, is_template
)
    local parts = {}
    local parts_n = 0
    local run_start = content_start
    local p = content_start
    local steps = 0

    local function flush(stop_before)
        if stop_before > run_start then
            parts_n = parts_n + 1
            parts[parts_n] = sub(source, run_start, stop_before - 1)
        end
    end

    local function emit(s)
        parts_n = parts_n + 1
        parts[parts_n] = s
    end

    while p <= content_end do
        steps = steps + 1
        local b = byte(source, p)
        if b == 92 then -- '\'
            flush(p)
            local esc_line = line
            local esc_col = p - line_start + 1
            p = p + 1
            if p > content_end then
                add_diag(esc_line, esc_col, "incomplete escape sequence in string literal")
                run_start = p
                break
            end
            local nb = byte(source, p)
            if nb == 110 then -- \n
                emit("\n"); p = p + 1
            elseif nb == 114 then -- \r
                emit("\r"); p = p + 1
            elseif nb == 116 then -- \t
                emit("\t"); p = p + 1
            elseif nb == 98 then -- \b
                emit("\b"); p = p + 1
            elseif nb == 102 then -- \f
                emit("\f"); p = p + 1
            elseif nb == 118 then -- \v
                emit("\v"); p = p + 1
            elseif nb == 92 then -- \\
                emit("\\"); p = p + 1
            elseif nb == 39 then -- \'
                emit("'"); p = p + 1
            elseif nb == 34 then -- \"
                emit("\""); p = p + 1
            elseif nb == 10 then -- \<LF> line continuation
                line = line + 1
                line_start = p + 1
                p = p + 1
            elseif nb == 13 then -- \<CR> or \<CRLF> line continuation
                if p + 1 <= content_end and byte(source, p + 1) == 10 then
                    p = p + 2
                else
                    p = p + 1
                end
                line = line + 1
                line_start = p
            elseif nb == 48 then -- \0
                local after = p + 1 <= content_end and byte(source, p + 1) or nil
                if is_digit_byte(after) then
                    add_diag(esc_line, esc_col, "legacy octal escape sequence is not allowed in string literal")
                    -- Consume up to 2 additional octal digits so recovery stays deterministic.
                    p = p + 1
                    local eaten = 0
                    while p <= content_end and eaten < 2 and is_digit_byte(byte(source, p)) do
                        p = p + 1
                        eaten = eaten + 1
                    end
                else
                    emit("\0")
                    p = p + 1
                end
            elseif nb >= 49 and nb <= 55 then -- \1..\7 legacy octal
                add_diag(esc_line, esc_col, "legacy octal escape sequence is not allowed in string literal")
                p = p + 1
                local eaten = 0
                while p <= content_end and eaten < 2 and is_digit_byte(byte(source, p)) do
                    p = p + 1
                    eaten = eaten + 1
                end
            elseif nb == 56 or nb == 57 then -- \8, \9 non-octal numeric escape
                add_diag(esc_line, esc_col, "invalid numeric escape sequence in string literal")
                p = p + 1
            elseif nb == 120 then -- \xHH
                local d1 = p + 1 <= content_end and hex_val(byte(source, p + 1)) or nil
                local d2 = p + 2 <= content_end and hex_val(byte(source, p + 2)) or nil
                if d1 and d2 then
                    emit(utf8_char((d1 << 4) | d2))
                    p = p + 3
                else
                    add_diag(esc_line, esc_col, "malformed hex escape sequence '\\x'")
                    p = p + 1
                end
            elseif nb == 117 then -- \uHHHH or \u{H...}
                if p + 1 <= content_end and byte(source, p + 1) == 123 then -- '{'
                    local q = p + 2
                    local cp = 0
                    local digits = 0
                    local overflow = false
                    local bad = false
                    while q <= content_end do
                        local hb = byte(source, q)
                        if hb == 125 then break end -- '}'
                        local hv = hex_val(hb)
                        if not hv then
                            bad = true
                            break
                        end
                        digits = digits + 1
                        if not overflow then
                            cp = (cp << 4) | hv
                            if cp > 0x10FFFF then
                                overflow = true
                            end
                        end
                        q = q + 1
                    end
                    if bad or digits == 0 or q > content_end or byte(source, q) ~= 125 then
                        add_diag(esc_line, esc_col, "malformed Unicode escape sequence '\\u{...}'")
                        p = q <= content_end and (byte(source, q) == 125 and q + 1 or q) or (content_end + 1)
                    elseif overflow or cp > 0x10FFFF then
                        add_diag(esc_line, esc_col, "Unicode escape code point exceeds U+10FFFF")
                        p = q + 1
                    elseif cp >= 0xD800 and cp <= 0xDFFF then
                        add_diag(esc_line, esc_col, "Unicode escape cannot encode UTF-16 surrogate code point")
                        p = q + 1
                    else
                        emit(utf8_char(cp))
                        p = q + 1
                    end
                else
                    local cp = parse_hex4(source, p + 1, content_end)
                    if not cp then
                        add_diag(esc_line, esc_col, "malformed Unicode escape sequence '\\u'")
                        p = p + 1
                    elseif cp >= 0xD800 and cp <= 0xDBFF then
                        -- High surrogate: must be immediately followed by low surrogate `\uDC00..\uDFFF`.
                        if p + 10 <= content_end
                                and byte(source, p + 5) == 92
                                and byte(source, p + 6) == 117 then
                            local low = parse_hex4(source, p + 7, content_end)
                            if low and low >= 0xDC00 and low <= 0xDFFF then
                                local full = 0x10000 + ((cp - 0xD800) << 10) + (low - 0xDC00)
                                emit(utf8_char(full))
                                p = p + 11
                            else
                                add_diag(esc_line, esc_col, "lone UTF-16 high surrogate escape in string literal")
                                p = p + 5
                            end
                        else
                            add_diag(esc_line, esc_col, "lone UTF-16 high surrogate escape in string literal")
                            p = p + 5
                        end
                    elseif cp >= 0xDC00 and cp <= 0xDFFF then
                        add_diag(esc_line, esc_col, "lone UTF-16 low surrogate escape in string literal")
                        p = p + 5
                    else
                        emit(utf8_char(cp))
                        p = p + 5
                    end
                end
            else
                -- Non-special JS identity escape `\c` -> `c`.
                emit(char(nb))
                p = p + 1
            end
            run_start = p
        elseif is_template and b == 13 then
            -- JS template literals normalize CRLF and CR to LF.
            flush(p)
            emit("\n")
            if p + 1 <= content_end and byte(source, p + 1) == 10 then
                p = p + 2
            else
                p = p + 1
            end
            line = line + 1
            line_start = p
            run_start = p
        elseif is_template and b == 10 then
            line = line + 1
            line_start = p + 1
            p = p + 1
        else
            p = p + 1
        end
    end

    flush(content_end + 1)
    if parts_n == 0 then
        return "", line, line_start, steps
    elseif parts_n == 1 then
        return parts[1], line, line_start, steps
    end
    return concat(parts), line, line_start, steps
end

-- =========================================================================
-- Linear nested template-literal scanner (explicit frame stack, 0 nCcalls)
-- =========================================================================

local function scan_template(source, open_pos, len, line, line_start, max_depth, add_diag)
    local open_line = line
    local open_col = open_pos - line_start + 1
    local p = open_pos + 1
    local stack = { "template" }
    local depth = 1
    local has_substitutions = false
    local steps = 0
    local aborted_with_diag = false

    while p <= len and depth > 0 do
        steps = steps + 1
        local top = stack[depth]
        local b = byte(source, p)

        if top == "template" then
            if b == 92 then -- '\'
                p = p + 1
                if p <= len then
                    local nb = byte(source, p)
                    if nb == 13 then
                        if p + 1 <= len and byte(source, p + 1) == 10 then
                            p = p + 1
                        end
                        line = line + 1
                        line_start = p + 1
                    elseif nb == 10 then
                        line = line + 1
                        line_start = p + 1
                    end
                    p = p + 1
                end
            elseif b == 96 then -- '`'
                stack[depth] = nil
                depth = depth - 1
                p = p + 1
            elseif b == 36 and p + 1 <= len and byte(source, p + 1) == 123 then -- '${'
                has_substitutions = true
                if depth >= max_depth then
                    add_diag(line, p - line_start + 1,
                        format("template literal nesting depth exceeds limit (%d)", max_depth))
                    aborted_with_diag = true
                    p = len + 1
                    break
                end
                depth = depth + 1
                stack[depth] = "brace"
                p = p + 2
            elseif b == 10 then
                line = line + 1
                line_start = p + 1
                p = p + 1
            elseif b == 13 then
                if p + 1 <= len and byte(source, p + 1) == 10 then
                    p = p + 1
                end
                line = line + 1
                line_start = p + 1
                p = p + 1
            else
                p = p + 1
            end
        else -- top == "brace"
            if b == 125 then -- '}'
                stack[depth] = nil
                depth = depth - 1
                p = p + 1
            elseif b == 123 then -- '{'
                if depth >= max_depth then
                    add_diag(line, p - line_start + 1,
                        format("template literal nesting depth exceeds limit (%d)", max_depth))
                    aborted_with_diag = true
                    p = len + 1
                    break
                end
                depth = depth + 1
                stack[depth] = "brace"
                p = p + 1
            elseif b == 96 then -- nested '`'
                if depth >= max_depth then
                    add_diag(line, p - line_start + 1,
                        format("template literal nesting depth exceeds limit (%d)", max_depth))
                    aborted_with_diag = true
                    p = len + 1
                    break
                end
                depth = depth + 1
                stack[depth] = "template"
                p = p + 1
            elseif b == 34 or b == 39 then -- '"' or "'" inside ${ ... }
                local quote = b
                local str_line = line
                local str_col = p - line_start + 1
                p = p + 1
                local closed = false
                while p <= len do
                    steps = steps + 1
                    local sb = byte(source, p)
                    if sb == 92 then -- '\'
                        p = p + 1
                        if p <= len then
                            local nb = byte(source, p)
                            if nb == 13 then
                                if p + 1 <= len and byte(source, p + 1) == 10 then p = p + 1 end
                                line = line + 1
                                line_start = p + 1
                            elseif nb == 10 then
                                line = line + 1
                                line_start = p + 1
                            end
                            p = p + 1
                        end
                    elseif sb == quote then
                        closed = true
                        p = p + 1
                        break
                    elseif sb == 10 or sb == 13 then
                        break
                    else
                        p = p + 1
                    end
                end
                if not closed then
                    add_diag(str_line, str_col, "Unclosed string literal")
                end
            elseif b == 47 and p + 1 <= len and byte(source, p + 1) == 47 then -- '//'
                p = p + 2
                while p <= len do
                    local cb = byte(source, p)
                    if cb == 10 or cb == 13 then break end
                    p = p + 1
                    steps = steps + 1
                end
            elseif b == 47 and p + 1 <= len and byte(source, p + 1) == 42 then -- '/*'
                local cm_line = line
                local cm_col = p - line_start + 1
                p = p + 2
                local closed = false
                while p <= len do
                    steps = steps + 1
                    local cb = byte(source, p)
                    if cb == 42 and p + 1 <= len and byte(source, p + 1) == 47 then
                        closed = true
                        p = p + 2
                        break
                    elseif cb == 10 then
                        line = line + 1
                        line_start = p + 1
                        p = p + 1
                    elseif cb == 13 then
                        if p + 1 <= len and byte(source, p + 1) == 10 then p = p + 1 end
                        line = line + 1
                        line_start = p + 1
                        p = p + 1
                    else
                        p = p + 1
                    end
                end
                if not closed then
                    add_diag(cm_line, cm_col, "Unclosed block comment")
                    aborted_with_diag = true
                    p = len + 1
                    break
                end
            elseif b == 10 then
                line = line + 1
                line_start = p + 1
                p = p + 1
            elseif b == 13 then
                if p + 1 <= len and byte(source, p + 1) == 10 then p = p + 1 end
                line = line + 1
                line_start = p + 1
                p = p + 1
            else
                p = p + 1
            end
        end
    end

    if depth > 0 then
        if not aborted_with_diag then
            add_diag(open_line, open_col, "Unclosed template literal")
        end
        return len + 1, line, line_start, has_substitutions, nil, steps, true
    end

    local decoded = nil
    if not has_substitutions then
        local val, _, _, dec_steps = decode_js_string(
            source, open_pos + 1, p - 2,
            open_line, open_pos - open_col + 1,
            add_diag, true
        )
        decoded = val
        steps = steps + dec_steps
    end

    return p, line, line_start, has_substitutions, decoded, steps, false
end

-- =========================================================================
-- Numeric literal validator & parser (linear single pass)
-- =========================================================================

local function parse_number_token(kind, raw, line, col, add_diag)
    local len = #raw
    local is_bigint = false
    local body = raw
    if byte(raw, len) == 110 then -- 'n'
        is_bigint = true
        body = sub(raw, 1, len - 1)
    end

    if kind == "NUM_HEX" or kind == "NUM_BIN" or kind == "NUM_OCT" then
        local base = kind == "NUM_HEX" and 16 or (kind == "NUM_BIN" and 2 or 8)
        local digits = sub(body, 3)
        if #digits == 0 then
            add_diag(line, col, format("malformed number literal '%s'", raw))
            return "NUMBER", 0
        end
        local clean = {}
        local prev_us = false
        for idx = 1, #digits do
            local b = byte(digits, idx)
            if b == 95 then -- '_'
                if idx == 1 or idx == #digits or prev_us then
                    add_diag(line, col, format("malformed number literal '%s'", raw))
                    return is_bigint and "BIGINT" or "NUMBER", 0
                end
                prev_us = true
            else
                prev_us = false
                local v = hex_val(b)
                if not v or v >= base then
                    add_diag(line, col, format("malformed number literal '%s'", raw))
                    return is_bigint and "BIGINT" or "NUMBER", 0
                end
                clean[#clean + 1] = char(b)
            end
        end
        local num = tonumber(concat(clean), base)
        if is_bigint then
            return "BIGINT", num or raw
        end
        return "NUMBER", num or 0
    end

    -- Decimal / floating-point literal.
    local clean = {}
    local seen_dot = false
    local seen_exp = false
    local exp_digits = 0
    local prev_us = false
    local bad = false
    local blen = #body
    if blen == 0 then bad = true end

    local i = 1
    while i <= blen and not bad do
        local b = byte(body, i)
        if b == 95 then -- '_'
            if i == 1 or i == blen or prev_us then
                bad = true
            else
                local pb = byte(body, i - 1)
                local nb = byte(body, i + 1)
                if not (is_digit_byte(pb) and is_digit_byte(nb)) then
                    bad = true
                end
            end
            prev_us = true
            i = i + 1
        elseif b == 46 then -- '.'
            if seen_dot or seen_exp then
                bad = true
            else
                seen_dot = true
                clean[#clean + 1] = "."
            end
            prev_us = false
            i = i + 1
        elseif b == 101 or b == 69 then -- 'e' / 'E'
            if seen_exp then
                bad = true
            else
                seen_exp = true
                clean[#clean + 1] = "e"
                if i + 1 <= blen then
                    local sb = byte(body, i + 1)
                    if sb == 43 or sb == 45 then
                        clean[#clean + 1] = char(sb)
                        i = i + 1
                    end
                end
            end
            prev_us = false
            i = i + 1
        elseif is_digit_byte(b) then
            if seen_exp then exp_digits = exp_digits + 1 end
            clean[#clean + 1] = char(b)
            prev_us = false
            i = i + 1
        else
            bad = true
        end
    end

    if seen_exp and exp_digits == 0 then bad = true end
    if is_bigint and (seen_dot or seen_exp) then bad = true end

    if bad then
        add_diag(line, col, format("malformed number literal '%s'", raw))
        return is_bigint and "BIGINT" or "NUMBER", 0
    end

    local num = tonumber(concat(clean))
    if not num and not is_bigint then
        add_diag(line, col, format("malformed number literal '%s'", raw))
        return "NUMBER", 0
    end
    if is_bigint then
        return "BIGINT", num or raw
    end
    return "NUMBER", num
end

-- =========================================================================
-- Main entry: `lexer.tokenize(filename, source, budget?)`
-- =========================================================================

local OPEN_TO_CLOSE = {
    LPAREN = "RPAREN",
    LBRACKET = "RBRACKET",
    LBRACE = "RBRACE",
}

local CLOSE_TO_CHAR = {
    RPAREN = ")",
    RBRACKET = "]",
    RBRACE = "}",
}

local OPEN_TO_CHAR = {
    LPAREN = "(",
    LBRACKET = "[",
    LBRACE = "{",
}

function lexer.tokenize(filename, source, budget)
    filename = filename or "<input>"
    source = source or ""

    local max_file_bytes = (budget and budget.max_file_bytes) or lexer.MAX_FILE_BYTES
    local max_tokens = (budget and budget.max_tokens) or lexer.MAX_TOKENS
    local max_diagnostics = (budget and budget.max_diagnostics) or lexer.MAX_DIAGNOSTICS
    local max_depth = (budget and budget.max_nesting_depth) or lexer.MAX_NESTING_DEPTH

    local tokens = {}
    local docs = {}
    local match_close = {}
    local diagnostics = {}
    local triple_slash = {}
    local tok_count = 0
    local lex_steps = 0
    local failed = false

    local function add_diag(line, col, message)
        failed = true
        local used = budget and (budget.diagnostics_used or 0) or #diagnostics
        if used >= max_diagnostics then return end
        diagnostics[#diagnostics + 1] = {
            path = filename,
            line = line,
            col = col,
            severity = "error",
            message = message,
        }
        if budget then
            budget.diagnostics_used = used + 1
        end
    end

    local len = #source
    if len > max_file_bytes then
        add_diag(1, 1, format("file size (%d bytes) exceeds limit (%d bytes)", len, max_file_bytes))
        tokens[1] = {
            kind = "EOF",
            text = "",
            pos = 1,
            end_pos = 1,
            line = 1,
            col = 1,
        }
        return {
            file = filename,
            tokens = tokens,
            docs = docs,
            match_close = match_close,
            diagnostics = diagnostics,
            failed = failed,
            truncated = false,
            triple_slash = triple_slash,
            stats = { lex_steps = 1, tokens = 0 },
        }
    end

    local pos = 1
    local line = 1
    local line_start = 1

    -- Skip leading UTF-8 BOM cleanly if present.
    if len >= 3 and byte(source, 1) == 0xEF and byte(source, 2) == 0xBB and byte(source, 3) == 0xBF then
        pos = 4
        line_start = 4
    end

    local pending_doc = nil
    local ts_keywords = lexer.TS_KEYWORDS
    local token_budget_exceeded = false

    local function emit_token(kind, text, value, start_pos, end_pos, tline, tcol, extra_has_subs, end_line)
        local total_used = budget and (budget.tokens_used or 0) or tok_count
        if total_used >= max_tokens then
            if not token_budget_exceeded then
                token_budget_exceeded = true
                add_diag(tline, tcol, format("token count exceeds limit (%d)", max_tokens))
            end
            return false
        end
        tok_count = tok_count + 1
        if budget then
            budget.tokens_used = total_used + 1
        end
        local tok = {
            kind = kind,
            text = text,
            value = value,
            pos = start_pos,
            end_pos = end_pos,
            line = tline,
            col = tcol,
        }
        if end_line and end_line ~= tline then
            tok.end_line = end_line
        end
        if kind == "IDENT" then
            tok.is_keyword = ts_keywords[text] == true
        elseif kind == "TEMPLATE" then
            tok.has_substitutions = extra_has_subs
        end
        if pending_doc then
            tok.doc_index = pending_doc
            pending_doc = nil
        end
        tokens[tok_count] = tok
        return true
    end

    while pos <= len do
        lex_steps = lex_steps + 1
        local kind, next_pos = lpeg_match(token_step, source, pos)
        if not kind or next_pos <= pos then
            -- Defensive monotonic guard (unreachable since p_invalid matches P(1)).
            add_diag(line, pos - line_start + 1, "unexpected byte in input")
            pos = pos + 1
        elseif kind == "WS" then
            -- Single-space / tab fast path; multi-byte whitespace scans disjoint slice once.
            if next_pos == pos + 1 then
                local b = byte(source, pos)
                if b == 10 or b == 13 then
                    line = line + 1
                    line_start = next_pos
                end
            else
                line, line_start = advance_newlines(source, pos, next_pos, line, line_start)
            end
            pos = next_pos
        elseif kind == "LINE_COMMENT" then
            pos = next_pos
        elseif kind == "TRIPLE_SLASH" then
            local raw = sub(source, pos, next_pos - 1)
            local tcol = pos - line_start + 1
            local ref_path = raw:match('reference%s+path%s*=%s*"([^"]+)"')
                or raw:match("reference%s+path%s*=%s*'([^']+)'")
            triple_slash[#triple_slash + 1] = {
                text = raw,
                ref_path = ref_path,
                loc = {
                    file = filename,
                    line = line,
                    col = tcol,
                    pos = pos,
                    end_pos = next_pos - 1,
                },
            }
            pos = next_pos
        elseif kind == "BLOCK_UNCLOSED" then
            add_diag(line, pos - line_start + 1, "Unclosed block comment")
            line, line_start = advance_newlines(source, pos, next_pos, line, line_start)
            pos = len + 1
            break
        elseif kind == "BLOCK_OK" then
            local tline = line
            local tcol = pos - line_start + 1
            local raw = sub(source, pos, next_pos - 1)
            if #raw >= 5 and sub(raw, 1, 3) == "/**" then
                if pending_doc ~= nil then
                    local earlier = docs[pending_doc]
                    if earlier and jsdoc.has_titan_tag(earlier.raw) then
                        earlier.stacked_diagnosed = true
                        add_diag(
                            earlier.loc.line,
                            earlier.loc.col,
                            "stacked JSDoc block with @titan-* tags would be overwritten by the following JSDoc block; combine tags into a single /** ... */ comment"
                        )
                    end
                end
                local doc_idx = #docs + 1
                docs[doc_idx] = {
                    raw = raw,
                    loc = {
                        file = filename,
                        line = tline,
                        col = tcol,
                        pos = pos,
                        end_pos = next_pos - 1,
                    },
                }
                pending_doc = doc_idx
            end
            line, line_start = advance_newlines(source, pos, next_pos, line, line_start)
            pos = next_pos
        elseif kind == "STRING_DQ" or kind == "STRING_SQ" then
            local tline = line
            local tcol = pos - line_start + 1
            local raw = sub(source, pos, next_pos - 1)
            local decoded, nline, nls, dsteps = decode_js_string(
                source, pos + 1, next_pos - 2,
                line, line_start, add_diag, false
            )
            lex_steps = lex_steps + dsteps
            line, line_start = nline, nls
            if not emit_token("STRING", raw, decoded, pos, next_pos - 1, tline, tcol, nil, nline) then
                break
            end
            pos = next_pos
        elseif kind == "STRING_UNCLOSED" then
            local tline = line
            local tcol = pos - line_start + 1
            add_diag(tline, tcol, "Unclosed string literal")
            line, line_start = advance_newlines(source, pos, next_pos, line, line_start)
            -- Emit a placeholder empty STRING so error recovery stays monotonic.
            if not emit_token("STRING", sub(source, pos, next_pos - 1), "", pos, next_pos - 1, tline, tcol, nil, line) then
                break
            end
            pos = next_pos
        elseif kind == "TEMPLATE_START" then
            local tline = line
            local tcol = pos - line_start + 1
            local end_next, nline, nls, has_subs, decoded, tsteps, unclosed = scan_template(
                source, pos, len, line, line_start, max_depth, add_diag
            )
            lex_steps = lex_steps + tsteps
            line, line_start = nline, nls
            if not unclosed then
                local raw = sub(source, pos, end_next - 1)
                if not emit_token("TEMPLATE", raw, decoded, pos, end_next - 1, tline, tcol, has_subs, nline) then
                    break
                end
            end
            pos = end_next
        elseif kind == "NUM_HEX" or kind == "NUM_BIN" or kind == "NUM_OCT" or kind == "NUM_DEC" then
            local tline = line
            local tcol = pos - line_start + 1
            local raw = sub(source, pos, next_pos - 1)
            local nkind, nval = parse_number_token(kind, raw, tline, tcol, add_diag)
            if not emit_token(nkind, raw, nval, pos, next_pos - 1, tline, tcol) then
                break
            end
            pos = next_pos
        elseif kind == "INVALID" then
            local tline = line
            local tcol = pos - line_start + 1
            local ch = sub(source, pos, next_pos - 1)
            add_diag(tline, tcol, format("unexpected character '%s'", ch))
            pos = next_pos
        else
            local tline = line
            local tcol = pos - line_start + 1
            local text = sub(source, pos, next_pos - 1)
            if not emit_token(kind, text, nil, pos, next_pos - 1, tline, tcol) then
                break
            end
            pos = next_pos
        end
    end

    -- Append terminal EOF token (simplifies all parser bounds checks).
    tokens[tok_count + 1] = {
        kind = "EOF",
        text = "",
        pos = len + 1,
        end_pos = len + 1,
        line = line,
        col = (len + 1) - line_start + 1,
    }

    -- Precomputed Bracket-Match Table (`match_close`) — single O(M) flat stack pass.
    local stack = {}
    local sp = 0
    for idx = 1, tok_count do
        lex_steps = lex_steps + 1
        local tok = tokens[idx]
        local expected_close = OPEN_TO_CLOSE[tok.kind]
        if expected_close then
            sp = sp + 1
            stack[sp] = { idx = idx, open = tok.kind, close = expected_close }
        elseif CLOSE_TO_CHAR[tok.kind] then
            if sp > 0 and stack[sp].close == tok.kind then
                match_close[stack[sp].idx] = idx
                stack[sp] = nil
                sp = sp - 1
            elseif sp > 1 and stack[sp - 1].close == tok.kind then
                -- O(1) 1-deep recovery: report the unclosed inner opener and still match the outer pair.
                local inner = tokens[stack[sp].idx]
                add_diag(inner.line, inner.col, format("unclosed '%s'", OPEN_TO_CHAR[inner.kind]))
                stack[sp] = nil
                sp = sp - 1
                match_close[stack[sp].idx] = idx
                stack[sp] = nil
                sp = sp - 1
            else
                add_diag(tok.line, tok.col, format("unmatched closing '%s'", CLOSE_TO_CHAR[tok.kind]))
            end
        end
    end

    while sp > 0 do
        local opener = tokens[stack[sp].idx]
        add_diag(opener.line, opener.col, format("unclosed '%s'", OPEN_TO_CHAR[opener.kind]))
        stack[sp] = nil
        sp = sp - 1
    end

    return {
        file = filename,
        tokens = tokens,
        docs = docs,
        match_close = match_close,
        diagnostics = diagnostics,
        failed = failed,
        truncated = token_budget_exceeded,
        triple_slash = triple_slash,
        stats = {
            lex_steps = lex_steps,
            tokens = tok_count,
        },
    }
end

return lexer
