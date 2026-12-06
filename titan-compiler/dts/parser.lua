--
-- Strictly O(N), bounded-depth (64), zero-backtracking recursive-descent +
-- iterative precedence parser for ambient TypeScript `.d.ts` files.
--
-- Structural anti-quadratic invariants (Design Rev 4 §1.1):
--   - Consumes `lexer.tokenize`'s flat token array monotonically with cursor `i`.
--   - Resolves `(...)` vs `(...) => R` in O(1) via precomputed `match_close[i]`.
--   - Resolves `{ ... }` vs mapped type `{ +readonly [K in T]: V }` via exact
--     5-token O(1) lookahead (`+`/`-`?, `readonly`?, `[`, `IDENT`, `in`).
--   - Uses flat iterative loops for unions (`|`), intersections (`&`), and
--     postfix array/indexed types (`T[]`, `T[K]`).
--   - Enforces `MAX_NESTING_DEPTH = 64`, `MAX_AST_NODES = 250000`, and
--     `MAX_DIAGNOSTICS = 64` using pure Lua calls (0 `nCcalls`, safe under
--     browser Lua `LUAI_MAXCCALLS = 100`).
--

local lexer = require "titan-compiler.dts.lexer"
local jsdoc = require "titan-compiler.dts.jsdoc"

local format = string.format
local concat = table.concat

local parser = {}

-- Re-export canonical hard compiler budgets for downstream modules.
parser.MAX_PROJECT_BYTES = lexer.MAX_PROJECT_BYTES
parser.MAX_FILE_BYTES = lexer.MAX_FILE_BYTES
parser.MAX_TOKENS = lexer.MAX_TOKENS
parser.MAX_AST_NODES = lexer.MAX_AST_NODES
parser.MAX_DIAGNOSTICS = lexer.MAX_DIAGNOSTICS
parser.MAX_NESTING_DEPTH = lexer.MAX_NESTING_DEPTH
parser.MAX_INHERITANCE_DEPTH = lexer.MAX_INHERITANCE_DEPTH
parser.MAX_FLATTENED_MEMBERS_PER_TYPE = lexer.MAX_FLATTENED_MEMBERS_PER_TYPE
parser.MAX_TOTAL_EMITTED_DECLS = lexer.MAX_TOTAL_EMITTED_DECLS
parser.MAX_OUTPUT_BYTES = lexer.MAX_OUTPUT_BYTES

-- Built-in TypeScript primitive type keywords (emitted as `PrimType`).
-- Note: `TitanInt` is parsed as `RefType { parts = { "TitanInt" }, type_args = {} }`.
local TS_PRIMITIVES = {
    number = true,
    string = true,
    boolean = true,
    void = true,
    undefined = true,
    null = true,
    bigint = true,
    symbol = true,
    any = true,
    unknown = true,
    never = true,
    object = true,
    this = true,
}

local MEMBER_MODIFIERS = {
    public = "access",
    private = "access",
    protected = "access",
    readonly = "readonly",
    static = "static",
    abstract = "abstract",
    override = "override",
    declare = "declare",
    async = "async",
}

local INIT_CONT_PREV_KINDS = {
    EQ = true, PLUS = true, MINUS = true, STAR = true, SLASH = true,
    PIPE = true, AMP = true, AND2 = true, OR2 = true, QQ = true,
    EQ2 = true, EQ3 = true, NEQ = true, NEQ2 = true, LT = true, GT = true,
    CARET = true, BANG = true, TILDE = true, QUESTION = true, COLON = true,
    DOT = true, QDOT = true, COMMA = true, ARROW = true,
}

local INIT_CONT_PREV_WORDS = {
    new = true, typeof = true, keyof = true, void = true, delete = true,
    ["in"] = true, instanceof = true, as = true, satisfies = true,
    extends = true, await = true, ["return"] = true, throw = true,
}

local INIT_CONT_NEXT_KINDS = {
    PLUS = true, MINUS = true, STAR = true, SLASH = true,
    PIPE = true, AMP = true, AND2 = true, OR2 = true, QQ = true,
    EQ2 = true, EQ3 = true, NEQ = true, NEQ2 = true,
    CARET = true, QUESTION = true, COLON = true, DOT = true, QDOT = true,
    ARROW = true,
}

local INIT_CONT_NEXT_WORDS = {
    as = true, satisfies = true, instanceof = true, ["in"] = true, extends = true,
}

local HARD_DECL_STARTERS = {
    export = true, import = true, declare = true, interface = true,
    abstract = true, namespace = true, module = true,
    const = true, let = true, var = true, type = true, enum = true,
    global = true,
}

local HARD_MEMBER_STARTERS = {
    public = true, private = true, protected = true, readonly = true,
    static = true, abstract = true, override = true, declare = true,
    constructor = true,
}

local DECL_STARTERS = {
    export = true,
    import = true,
    declare = true,
    interface = true,
    class = true,
    abstract = true,
    namespace = true,
    module = true,
    ["function"] = true,
    const = true,
    let = true,
    var = true,
    type = true,
    enum = true,
    global = true,
}

local STOP_TYPE_KINDS = {
    RPAREN = true,
    RBRACKET = true,
    RBRACE = true,
    GT = true,
    COMMA = true,
    SEMI = true,
    EOF = true,
}

-- Parse `source` as an ambient `.d.ts` file and return a §1.2 `FileAst`.
-- Never raises on syntax or budget errors; reports all errors in `ast.diagnostics`.
function parser.parse(filename, source, budget)
    filename = filename or "<input>"
    source = source or ""

    local max_ast_nodes = (budget and budget.max_ast_nodes) or lexer.MAX_AST_NODES
    local max_diagnostics = (budget and budget.max_diagnostics) or lexer.MAX_DIAGNOSTICS
    local max_depth = (budget and budget.max_nesting_depth) or lexer.MAX_NESTING_DEPTH

    local lex = lexer.tokenize(filename, source, budget)
    local tokens = lex.tokens
    local docs = lex.docs
    local match_close = lex.match_close
    local diagnostics = lex.diagnostics
    local eof_idx = #tokens
    local eof_tok = tokens[eof_idx]

    local i = 1
    local parse_steps = 0
    local nodes = 0
    local aborted = false
    local failed = (lex.failed == true) or (#diagnostics > 0)
    local parsed_docs = {}
    local attached_docs = {}

    local function loc_of(tok)
        return {
            file = filename,
            line = tok.line,
            col = tok.col,
            pos = tok.pos,
            end_pos = tok.end_pos,
        }
    end

    local function loc_span(start_tok, end_tok)
        end_tok = end_tok or start_tok
        return {
            file = filename,
            line = start_tok.line,
            col = start_tok.col,
            pos = start_tok.pos,
            end_pos = end_tok.end_pos,
        }
    end

    local function add_diag(loc, message)
        failed = true
        local used = budget and (budget.diagnostics_used or 0) or #diagnostics
        if used >= max_diagnostics then return end
        diagnostics[#diagnostics + 1] = {
            path = (loc and loc.file) or filename,
            line = (loc and loc.line) or 1,
            col = (loc and loc.col) or 1,
            severity = "error",
            message = message,
        }
        if budget then
            budget.diagnostics_used = used + 1
        end
    end

    local function add_tok_diag(tok, message)
        add_diag(loc_of(tok), message)
    end

    -- Parse and memoize `docs[idx]`, merging its diagnostics ONCE.
    local function parse_doc_entry(idx)
        local cached = parsed_docs[idx]
        if cached ~= nil then
            return cached
        end
        local raw_entry = docs[idx]
        if not raw_entry then return nil end
        local parsed = jsdoc.parse(raw_entry.raw, raw_entry.loc)
        parsed_docs[idx] = parsed
        if parsed.diagnostics then
            for k = 1, #parsed.diagnostics do
                local d = parsed.diagnostics[k]
                add_diag({ file = d.path, line = d.line, col = d.col }, d.message)
            end
        end
        return parsed
    end

    -- Attach and return JSDoc for a valid AST target token.
    local function get_doc(tok)
        local idx = tok and tok.doc_index
        if not idx then return nil end
        attached_docs[idx] = true
        return parse_doc_entry(idx)
    end

    -- Diagnose any `@titan-*` JSDoc placed between declaration/member/parameter
    -- modifiers rather than silently dropping it or broadening the interface (W2-C13).
    local function check_mid_modifier_doc(tok, context_kind)
        local idx = tok and tok.doc_index
        if not idx or attached_docs[idx] then return end
        local raw_entry = docs[idx]
        if not raw_entry or raw_entry.stacked_diagnosed then return end
        if not jsdoc.has_titan_tag(raw_entry.raw) then return end
        local parsed = parse_doc_entry(idx)
        attached_docs[idx] = true
        if parsed and #parsed.tags > 0 then
            local first_tag = parsed.tags[1]
            add_diag(
                first_tag.loc,
                format(
                    "misplaced '@%s' directive between %s modifiers; move the JSDoc block before the leading modifier",
                    first_tag.name, context_kind
                )
            )
        end
    end

    local function peek(offset)
        local idx = i + (offset or 0)
        if idx < 1 then return tokens[1] end
        if idx >= eof_idx then return eof_tok end
        return tokens[idx]
    end

    local function advance()
        local tok = tokens[i]
        if i < eof_idx then
            i = i + 1
            parse_steps = parse_steps + 1
        end
        return tok
    end

    local function is_word(tok, word)
        return tok.kind == "IDENT" and tok.text == word
    end

    local function match_kind(kind)
        if tokens[i].kind == kind then
            return advance()
        end
        return nil
    end

    local function match_word(word)
        local tok = tokens[i]
        if tok.kind == "IDENT" and tok.text == word then
            return advance()
        end
        return nil
    end

    local function expect_kind(kind, label)
        local tok = tokens[i]
        if tok.kind == kind then
            return advance()
        end
        add_tok_diag(tok, format("expected %s, found '%s'", label or kind, tok.kind == "EOF" and "end of file" or tok.text))
        return nil
    end

    local function expect_ident(label)
        local tok = tokens[i]
        if tok.kind == "IDENT" then
            return advance()
        end
        add_tok_diag(tok, format("expected %s, found '%s'", label or "identifier", tok.kind == "EOF" and "end of file" or tok.text))
        return nil
    end

    local function make_node(tbl)
        local total_used = budget and (budget.nodes_used or 0) or nodes
        if total_used >= max_ast_nodes then
            if not aborted then
                aborted = true
                add_diag(tbl.loc or loc_of(tokens[i]), format("AST node count exceeds limit (%d)", max_ast_nodes))
                i = eof_idx
            end
            return tbl
        end
        nodes = nodes + 1
        if budget then
            budget.nodes_used = total_used + 1
        end
        return tbl
    end

    local function error_type_node(tok)
        return make_node({
            tag = "PrimType",
            loc = loc_of(tok),
            name = "never",
        })
    end

    -- Skip past an over-deep construct linearly in O(skipped tokens) without recursing.
    local function skip_overdeep()
        local tok = tokens[i]
        local close = match_close[i]
        if close then
            parse_steps = parse_steps + 1
            i = close + 1
            return
        end
        -- Handle `Ident<...>` or `<...>` by skipping balanced angle brackets linearly.
        if tok.kind == "IDENT" and peek(1).kind == "LT" then
            advance()
            tok = tokens[i]
        end
        if tok.kind == "LT" then
            local lt_depth = 1
            advance()
            while i < eof_idx and lt_depth > 0 do
                local t = tokens[i]
                if t.kind == "LT" then
                    lt_depth = lt_depth + 1
                elseif t.kind == "GT" then
                    lt_depth = lt_depth - 1
                elseif t.kind == "SEMI" or t.kind == "RBRACE" then
                    break
                end
                advance()
            end
            return
        end
        if not STOP_TYPE_KINDS[tok.kind] then
            advance()
        end
    end

    -- Skip balanced delimiters or advance to a statement/declaration boundary.
    local function skip_balanced_if_opener()
        local close = match_close[i]
        if close then
            parse_steps = parse_steps + 1
            i = close + 1
            return true
        end
        return false
    end

    local function recover_to_decl_boundary(in_block)
        local start_i = i
        local start_line = tokens[i].line
        while i < eof_idx do
            local tok = tokens[i]
            if tok.kind == "SEMI" then
                advance()
                return
            end
            if in_block and tok.kind == "RBRACE" then
                return
            end
            if i > start_i and tok.line > start_line
                    and (tok.doc_index ~= nil
                        or (tok.kind == "IDENT" and (DECL_STARTERS[tok.text] or tok.text == "async"))) then
                return
            end
            if tok.kind == "LBRACE" or tok.kind == "LPAREN" or tok.kind == "LBRACKET" then
                if not skip_balanced_if_opener() then
                    advance()
                end
            else
                advance()
            end
        end
    end

    local function recover_to_member_boundary()
        local start_i = i
        local start_line = tokens[i].line
        while i < eof_idx do
            local tok = tokens[i]
            if tok.kind == "SEMI" or tok.kind == "COMMA" then
                advance()
                return
            end
            if tok.kind == "RBRACE" then
                return
            end
            if i > start_i and tok.line > start_line then
                return
            end
            if tok.kind == "LBRACE" or tok.kind == "LPAREN" or tok.kind == "LBRACKET" then
                if not skip_balanced_if_opener() then
                    advance()
                end
            else
                advance()
            end
        end
    end

    local function is_member_name_tok(tok)
        return tok.kind == "IDENT" or tok.kind == "STRING" or tok.kind == "NUMBER"
    end

    local function is_init_cont_prev(tok)
        if not tok then return false end
        if INIT_CONT_PREV_KINDS[tok.kind] then return true end
        return tok.kind == "IDENT" and INIT_CONT_PREV_WORDS[tok.text] == true
    end

    local function is_init_cont_next(tok)
        if not tok then return false end
        if INIT_CONT_NEXT_KINDS[tok.kind] then return true end
        if tok.kind == "IDENT" and INIT_CONT_NEXT_WORDS[tok.text] then
            local nk = peek(1).kind
            if nk == "COLON" or nk == "QUESTION" or nk == "LPAREN" or nk == "LT"
                    or nk == "EQ" or nk == "SEMI" or nk == "COMMA" or nk == "RBRACE" then
                return false
            end
            return true
        end
        return false
    end

    local function is_newline_decl_or_member_start(tok, is_member, consumed)
        if tok.doc_index ~= nil then
            return true
        end
        if is_member then
            if tok.kind == "HASH" then return true end
            if tok.kind == "IDENT" then
                local w = tok.text
                if HARD_MEMBER_STARTERS[w] or HARD_DECL_STARTERS[w] then
                    return true
                end
                local nt = peek(1)
                if (w == "get" or w == "set" or w == "async")
                        and nt.line == tok.line
                        and (is_member_name_tok(nt) or nt.kind == "LBRACKET") then
                    return true
                end
            end
        else
            if tok.kind == "IDENT" then
                local w = tok.text
                if HARD_DECL_STARTERS[w] then
                    return true
                end
                if consumed > 0 and (DECL_STARTERS[w] or w == "async") then
                    return true
                end
            end
        end
        return false
    end

    -- Skip an initializer expression after `=` while preserving TypeScript line
    -- boundaries at depth 0 so semicolonless declarations/members on subsequent
    -- lines are never consumed (W2-C13).
    local function skip_initializer(eq_tok, is_member)
        local last_tok = eq_tok
        local last_line = eq_tok.end_line or eq_tok.line
        local consumed = 0
        while i < eof_idx and not aborted do
            local tok = tokens[i]
            local k = tok.kind
            if k == "SEMI" or k == "COMMA" or k == "RBRACE" then
                break
            end
            if tok.line > last_line then
                if is_newline_decl_or_member_start(tok, is_member, consumed) then
                    break
                end
                if consumed > 0 and not is_init_cont_prev(last_tok) and not is_init_cont_next(tok) then
                    break
                end
            end
            if skip_balanced_if_opener() then
                last_tok = tokens[i - 1]
                last_line = last_tok.end_line or last_tok.line
                consumed = consumed + 1
            else
                last_tok = advance()
                last_line = last_tok.end_line or last_tok.line
                consumed = consumed + 1
            end
        end
    end

    -- Forward declarations for mutually recursive grammar routines.
    local parse_type
    local parse_return_type
    local parse_type_params
    local parse_type_args
    local parse_params
    local parse_member_list
    local parse_decl_list

    -- =====================================================================
    -- Type Parameters `<T extends U = V, ...>` and Type Arguments `<A, B>`
    -- =====================================================================

    parse_type_params = function(depth)
        local params = {}
        local open_tok = match_kind("LT")
        if not open_tok then return params end
        if depth > max_depth then
            add_tok_diag(open_tok, format("nesting depth exceeds limit (%d)", max_depth))
            i = i - 1
            skip_overdeep()
            return params
        end

        while i < eof_idx and not aborted do
            if tokens[i].kind == "GT" then
                advance()
                return params
            end
            local before = i
            -- Optional TS 4.7+/5.0+ variance/const modifiers (`in`, `out`, `const`)
            -- only when followed by another identifier (not `extends`/`=`/`,`/`>`).
            while tokens[i].kind == "IDENT"
                    and (tokens[i].text == "const" or tokens[i].text == "in" or tokens[i].text == "out")
                    and peek(1).kind == "IDENT"
                    and peek(1).text ~= "extends" do
                advance()
            end
            local name_tok = expect_ident("type parameter name")
            if not name_tok then
                while i < eof_idx and tokens[i].kind ~= "GT" and tokens[i].kind ~= "COMMA"
                        and tokens[i].kind ~= "LBRACE" and tokens[i].kind ~= "SEMI" do
                    advance()
                end
            else
                local constraint = nil
                local default = nil
                if match_word("extends") then
                    constraint = parse_type(depth + 1)
                end
                if match_kind("EQ") then
                    default = parse_type(depth + 1)
                end
                params[#params + 1] = {
                    name = name_tok.text,
                    loc = loc_of(name_tok),
                    constraint = constraint,
                    default = default,
                }
            end

            if match_kind("COMMA") then
                -- Allow trailing comma `<T,>`.
            elseif tokens[i].kind == "GT" then
                advance()
                return params
            else
                add_tok_diag(tokens[i], "expected ',' or '>' in type parameter list")
                while i < eof_idx and tokens[i].kind ~= "GT" and tokens[i].kind ~= "COMMA"
                        and tokens[i].kind ~= "LBRACE" and tokens[i].kind ~= "SEMI" do
                    advance()
                end
                if tokens[i].kind == "GT" then
                    advance()
                    return params
                elseif tokens[i].kind == "COMMA" then
                    advance()
                else
                    return params
                end
            end

            if i == before then advance() end
        end
        add_tok_diag(open_tok, "unclosed '<' in type parameter list")
        return params
    end

    parse_type_args = function(depth)
        local args = {}
        local open_tok = match_kind("LT")
        if not open_tok then return args end
        if depth > max_depth then
            add_tok_diag(open_tok, format("nesting depth exceeds limit (%d)", max_depth))
            i = i - 1
            skip_overdeep()
            return args
        end

        while i < eof_idx and not aborted do
            if tokens[i].kind == "GT" then
                advance()
                return args
            end
            local before = i
            args[#args + 1] = parse_type(depth + 1)
            if match_kind("COMMA") then
                -- continue
            elseif tokens[i].kind == "GT" then
                advance()
                return args
            else
                add_tok_diag(tokens[i], "expected ',' or '>' in type argument list")
                while i < eof_idx and tokens[i].kind ~= "GT" and tokens[i].kind ~= "COMMA"
                        and tokens[i].kind ~= "SEMI" and tokens[i].kind ~= "RPAREN"
                        and tokens[i].kind ~= "RBRACE" do
                    advance()
                end
                if tokens[i].kind == "GT" then
                    advance()
                    return args
                elseif tokens[i].kind == "COMMA" then
                    advance()
                else
                    return args
                end
            end
            if i == before then advance() end
        end
        add_tok_diag(open_tok, "unclosed '<' in type argument list")
        return args
    end

    -- =====================================================================
    -- Parameter List `(a: T, b?: U, ...rest: V[])`
    -- =====================================================================

    parse_params = function(depth)
        local params = {}
        local open_tok = expect_kind("LPAREN", "'('")
        if not open_tok then return params end
        if depth > max_depth then
            add_tok_diag(open_tok, format("nesting depth exceeds limit (%d)", max_depth))
            local close = match_close[i - 1]
            if close then i = close + 1 end
            return params
        end

        while i < eof_idx and not aborted do
            if tokens[i].kind == "RPAREN" then
                advance()
                return params
            end
            local before = i
            local first_tok = tokens[i]
            local pdoc = get_doc(first_tok)

            -- Optional constructor parameter modifiers (`public`/`private`/`protected`/`readonly`/`override`).
            while tokens[i].kind == "IDENT" and MEMBER_MODIFIERS[tokens[i].text]
                    and peek(1).kind ~= "COLON" and peek(1).kind ~= "QUESTION"
                    and peek(1).kind ~= "COMMA" and peek(1).kind ~= "RPAREN" do
                advance()
                check_mid_modifier_doc(tokens[i], "parameter")
            end

            local rest = false
            if match_kind("DOTS") then
                rest = true
            end

            local pname = nil
            local ploc = loc_of(tokens[i])
            local is_this = false

            if tokens[i].kind == "IDENT" then
                local name_tok = advance()
                pname = name_tok.text
                ploc = loc_of(name_tok)
                is_this = (not rest) and (pname == "this")
            elseif tokens[i].kind == "LBRACE" or tokens[i].kind == "LBRACKET" then
                -- Destructured parameter in pasted TS (e.g. `{ a, b }: Opts`).
                local dt = tokens[i]
                ploc = loc_of(dt)
                pname = dt.kind == "LBRACE" and "{...}" or "[...]"
                if not skip_balanced_if_opener() then
                    advance()
                end
            else
                add_tok_diag(tokens[i], format("expected parameter name, found '%s'", tokens[i].text))
                while i < eof_idx and tokens[i].kind ~= "COMMA" and tokens[i].kind ~= "RPAREN" do
                    if not skip_balanced_if_opener() then advance() end
                end
            end

            if pname then
                local optional = false
                if match_kind("QUESTION") then
                    optional = true
                end
                local type_ann = nil
                if match_kind("COLON") then
                    type_ann = parse_type(depth + 1)
                    if not pdoc and type_ann and type_ann.doc then
                        pdoc = type_ann.doc
                    end
                end
                -- Skip optional default initializer (`= ...`) if pasted from TS.
                if match_kind("EQ") then
                    while i < eof_idx and tokens[i].kind ~= "COMMA" and tokens[i].kind ~= "RPAREN"
                            and tokens[i].kind ~= "SEMI" and tokens[i].kind ~= "RBRACE" do
                        if not skip_balanced_if_opener() then advance() end
                    end
                end
                params[#params + 1] = {
                    name = pname,
                    loc = ploc,
                    doc = pdoc,
                    optional = optional,
                    rest = rest,
                    is_this = is_this,
                    type_ann = type_ann,
                }
            end

            if match_kind("COMMA") then
                -- allow trailing comma
            elseif tokens[i].kind == "RPAREN" then
                advance()
                return params
            else
                add_tok_diag(tokens[i], "expected ',' or ')' in parameter list")
                while i < eof_idx and tokens[i].kind ~= "COMMA" and tokens[i].kind ~= "RPAREN"
                        and tokens[i].kind ~= "SEMI" and tokens[i].kind ~= "RBRACE" do
                    if not skip_balanced_if_opener() then advance() end
                end
                if tokens[i].kind == "RPAREN" then
                    advance()
                    return params
                elseif tokens[i].kind == "COMMA" then
                    advance()
                else
                    return params
                end
            end

            if i == before then advance() end
        end
        return params
    end

    -- =====================================================================
    -- Type Expressions (Iterative Precedence Climbing, Zero Backtracking)
    -- =====================================================================

    local function parse_qualified_ref(depth, first_tok)
        local parts = { first_tok.text }
        local last_tok = first_tok
        while tokens[i].kind == "DOT" and peek(1).kind == "IDENT" do
            advance() -- '.'
            last_tok = advance()
            parts[#parts + 1] = last_tok.text
        end
        local type_args = {}
        if tokens[i].kind == "LT" and tokens[i].line == (last_tok.end_line or last_tok.line) then
            type_args = parse_type_args(depth + 1)
        end
        return make_node({
            tag = "RefType",
            loc = loc_span(first_tok, last_tok),
            parts = parts,
            type_args = type_args,
        })
    end

    local function parse_function_type(depth, start_tok, type_params, is_constructor)
        local params = parse_params(depth + 1)
        expect_kind("ARROW", "'=>'")
        local ret = parse_return_type(depth + 1)
        return make_node({
            tag = "FunctionType",
            loc = loc_of(start_tok),
            type_params = type_params or {},
            params = params,
            return_type = ret,
            is_constructor = is_constructor == true,
        })
    end

    -- Exact 5-token O(1) mapped-type lookahead after `{`:
    -- optional `+`/`-`, optional `readonly`, then `[`, `IDENT`, `in`.
    local function is_mapped_type_start(lbrace_idx)
        local k = lbrace_idx + 1
        local t = tokens[k]
        if not t then return false end
        if t.kind == "PLUS" or t.kind == "MINUS" then
            local next_t = tokens[k + 1]
            if not (next_t and next_t.kind == "IDENT" and next_t.text == "readonly") then
                return false
            end
            k = k + 2
            t = tokens[k]
            if not t then return false end
        elseif t.kind == "IDENT" and t.text == "readonly" then
            k = k + 1
            t = tokens[k]
            if not t then return false end
        end
        if t.kind ~= "LBRACKET" then return false end
        local t_id = tokens[k + 1]
        local t_in = tokens[k + 2]
        return t_id ~= nil and t_id.kind == "IDENT"
            and t_in ~= nil and t_in.kind == "IDENT" and t_in.text == "in"
    end

    local function parse_mapped_type(depth)
        local open_tok = advance() -- '{'
        local readonly_mod = nil
        if tokens[i].kind == "PLUS" then
            advance()
            match_word("readonly")
            readonly_mod = "+"
        elseif tokens[i].kind == "MINUS" then
            advance()
            match_word("readonly")
            readonly_mod = "-"
        elseif match_word("readonly") then
            readonly_mod = "readonly"
        end

        expect_kind("LBRACKET", "'['")
        local param_tok = expect_ident("mapped type parameter")
        local param_name = param_tok and param_tok.text or "_"
        match_word("in")
        local constraint = parse_type(depth + 1)
        local as_type = nil
        if match_word("as") then
            as_type = parse_type(depth + 1)
        end
        expect_kind("RBRACKET", "']'")

        local opt_mod = nil
        if tokens[i].kind == "PLUS" and peek(1).kind == "QUESTION" then
            advance(); advance()
            opt_mod = "+"
        elseif tokens[i].kind == "MINUS" and peek(1).kind == "QUESTION" then
            advance(); advance()
            opt_mod = "-"
        elseif match_kind("QUESTION") then
            opt_mod = "?"
        end

        expect_kind("COLON", "':'")
        local val_type = parse_type(depth + 1)
        match_kind("SEMI")
        match_kind("COMMA")
        expect_kind("RBRACE", "'}'")

        return make_node({
            tag = "MappedType",
            loc = loc_of(open_tok),
            readonly_mod = readonly_mod,
            opt_mod = opt_mod,
            param = param_name,
            constraint = constraint,
            as_type = as_type,
            value = val_type,
        })
    end

    local function parse_tuple_type(depth)
        local open_tok = advance() -- '['
        local items = {}
        while i < eof_idx and not aborted do
            if tokens[i].kind == "RBRACKET" then
                advance()
                return make_node({
                    tag = "TupleType",
                    loc = loc_of(open_tok),
                    items = items,
                })
            end
            local before = i
            local rest = match_kind("DOTS") ~= nil
            local item_name = nil
            local item_opt = false
            local item_type = nil

            -- O(1) 2-3 token lookahead for named tuple element (`x: T` or `x?: T`).
            if tokens[i].kind == "IDENT" and (
                    peek(1).kind == "COLON"
                    or (peek(1).kind == "QUESTION" and peek(2).kind == "COLON")
                ) then
                item_name = advance().text
                if match_kind("QUESTION") then item_opt = true end
                advance() -- ':'
                item_type = parse_type(depth + 1)
            else
                item_type = parse_type(depth + 1)
                if match_kind("QUESTION") then item_opt = true end
            end

            items[#items + 1] = {
                name = item_name,
                optional = item_opt,
                rest = rest,
                type = item_type,
            }

            if match_kind("COMMA") then
                -- allow trailing comma
            elseif tokens[i].kind == "RBRACKET" then
                advance()
                return make_node({
                    tag = "TupleType",
                    loc = loc_of(open_tok),
                    items = items,
                })
            else
                add_tok_diag(tokens[i], "expected ',' or ']' in tuple type")
                while i < eof_idx and tokens[i].kind ~= "RBRACKET" and tokens[i].kind ~= "COMMA"
                        and tokens[i].kind ~= "SEMI" and tokens[i].kind ~= "RBRACE" do
                    if not skip_balanced_if_opener() then advance() end
                end
                if tokens[i].kind == "RBRACKET" then
                    advance()
                    break
                elseif tokens[i].kind == "COMMA" then
                    advance()
                else
                    break
                end
            end
            if i == before then advance() end
        end

        return make_node({
            tag = "TupleType",
            loc = loc_of(open_tok),
            items = items,
        })
    end

    local function parse_primary_type(depth)
        if depth > max_depth then
            local tok = tokens[i]
            add_tok_diag(tok, format("nesting depth exceeds limit (%d)", max_depth))
            skip_overdeep()
            return error_type_node(tok)
        end

        local tok = tokens[i]
        local tdoc = get_doc(tok)
        local kind = tok.kind
        local node

        if kind == "LPAREN" then
            -- O(1) parenthesized type vs function type disambiguation via `match_close[i]`.
            local close = match_close[i]
            if close and tokens[close + 1] and tokens[close + 1].kind == "ARROW" then
                node = parse_function_type(depth, tok, nil, false)
            else
                advance() -- '('
                local inner = parse_type(depth + 1)
                expect_kind("RPAREN", "')'")
                node = make_node({
                    tag = "ParenType",
                    loc = loc_of(tok),
                    inner = inner,
                })
            end
        elseif kind == "LT" then
            -- Generic function type `<T>(...) => R`.
            local tparams = parse_type_params(depth + 1)
            node = parse_function_type(depth, tok, tparams, false)
        elseif kind == "LBRACKET" then
            node = parse_tuple_type(depth)
        elseif kind == "LBRACE" then
            if is_mapped_type_start(i) then
                node = parse_mapped_type(depth)
            else
                local members = parse_member_list(depth + 1)
                node = make_node({
                    tag = "ObjectType",
                    loc = loc_of(tok),
                    members = members,
                })
            end
        elseif kind == "STRING" then
            advance()
            node = make_node({
                tag = "LiteralType",
                loc = loc_of(tok),
                lit_kind = "string",
                raw = tok.text,
                value = tok.value,
            })
        elseif kind == "NUMBER" then
            advance()
            node = make_node({
                tag = "LiteralType",
                loc = loc_of(tok),
                lit_kind = "number",
                raw = tok.text,
                value = tok.value,
            })
        elseif kind == "BIGINT" then
            advance()
            node = make_node({
                tag = "LiteralType",
                loc = loc_of(tok),
                lit_kind = "bigint",
                raw = tok.text,
                value = tok.value,
            })
        elseif kind == "TEMPLATE" then
            advance()
            node = make_node({
                tag = "TemplateLiteralType",
                loc = loc_of(tok),
                raw = tok.text,
                has_substitutions = tok.has_substitutions == true,
                value = tok.value,
            })
        elseif kind == "IDENT" then
            local text = tok.text
            if text == "true" or text == "false" then
                advance()
                node = make_node({
                    tag = "LiteralType",
                    loc = loc_of(tok),
                    lit_kind = "boolean",
                    raw = text,
                    value = (text == "true"),
                })
            elseif text == "import" and peek(1).kind == "LPAREN" then
                -- TS `import("pkg").Type<T>` inline import type.
                advance() -- 'import'
                advance() -- '('
                local spec = match_kind("STRING")
                expect_kind("RPAREN", "')'")
                local parts = { format('import("%s")', spec and spec.value or "") }
                while tokens[i].kind == "DOT" and peek(1).kind == "IDENT" do
                    advance()
                    parts[#parts + 1] = advance().text
                end
                local targs = {}
                if tokens[i].kind == "LT" then
                    targs = parse_type_args(depth + 1)
                end
                node = make_node({
                    tag = "RefType",
                    loc = loc_of(tok),
                    parts = parts,
                    type_args = targs,
                })
            elseif TS_PRIMITIVES[text] then
                advance()
                node = make_node({
                    tag = "PrimType",
                    loc = loc_of(tok),
                    name = text,
                })
            else
                advance()
                node = parse_qualified_ref(depth, tok)
            end
        else
            add_tok_diag(tok, format("expected type, found '%s'", kind == "EOF" and "end of file" or tok.text))
            if not STOP_TYPE_KINDS[kind] then
                advance()
            end
            node = error_type_node(tok)
        end

        if tdoc and node and not node.doc then
            node.doc = tdoc
        end
        return node
    end

    local function parse_postfix_type(depth)
        local base = parse_primary_type(depth)
        while i < eof_idx and not aborted and tokens[i].kind == "LBRACKET" do
            -- Enforce TypeScript `[no LineTerminator here]` before postfix `[]`/`[K]`
            -- so semicolonless members followed by `[key: string]: T` or `[Symbol.iterator]()`
            -- on the next line are never consumed (W2-C13).
            if i > 1 then
                local prev = tokens[i - 1]
                if tokens[i].line > (prev.end_line or prev.line) then
                    break
                end
            end
            if peek(1).kind == "RBRACKET" then
                advance(); advance()
                base = make_node({
                    tag = "ArrayType",
                    loc = base.loc,
                    elem = base,
                })
            else
                -- `[ident: Type]` is an index signature, never an indexed-access type.
                if peek(1).kind == "IDENT" and peek(2).kind == "COLON" then
                    break
                end
                advance() -- '['
                local idx_type = parse_type(depth + 1)
                expect_kind("RBRACKET", "']'")
                base = make_node({
                    tag = "IndexedAccessType",
                    loc = base.loc,
                    object = base,
                    index = idx_type,
                })
            end
        end
        return base
    end

    local parse_intersection_type

    local function parse_prefix_type(depth)
        if depth > max_depth then
            local tok = tokens[i]
            add_tok_diag(tok, format("nesting depth exceeds limit (%d)", max_depth))
            skip_overdeep()
            return error_type_node(tok)
        end

        local tok = tokens[i]
        local tdoc = get_doc(tok)
        local node = nil

        if tok.kind == "IDENT" then
            local text = tok.text
            if text == "readonly" then
                advance()
                node = make_node({
                    tag = "ReadonlyType",
                    loc = loc_of(tok),
                    inner = parse_prefix_type(depth + 1),
                })
            elseif text == "keyof" then
                advance()
                node = make_node({
                    tag = "KeyofType",
                    loc = loc_of(tok),
                    inner = parse_prefix_type(depth + 1),
                })
            elseif text == "unique" and is_word(peek(1), "symbol") and peek(1).line == tok.line then
                advance(); advance()
                node = make_node({
                    tag = "PrimType",
                    loc = loc_of(tok),
                    name = "unique symbol",
                })
            elseif text == "typeof" then
                advance()
                local parts = {}
                local first = expect_ident("identifier after 'typeof'")
                if first then
                    parts[1] = first.text
                    while tokens[i].kind == "DOT" and peek(1).kind == "IDENT" do
                        advance()
                        parts[#parts + 1] = advance().text
                    end
                end
                if tokens[i].kind == "LT" and i > 1
                        and tokens[i].line == (tokens[i - 1].end_line or tokens[i - 1].line) then
                    -- Optional instantiation expression type arguments `typeof fn<T>`.
                    parse_type_args(depth + 1)
                end
                node = make_node({
                    tag = "TypeofType",
                    loc = loc_of(tok),
                    parts = parts,
                })
            elseif text == "infer" then
                advance()
                local name_tok = expect_ident("inferred type parameter name")
                local constraint = nil
                if match_word("extends") then
                    constraint = parse_intersection_type(depth + 1)
                end
                node = make_node({
                    tag = "InferType",
                    loc = loc_of(tok),
                    name = name_tok and name_tok.text or "_",
                    constraint = constraint,
                })
            elseif text == "new" and (peek(1).kind == "LPAREN" or peek(1).kind == "LT") then
                advance()
                local tparams = nil
                if tokens[i].kind == "LT" then
                    tparams = parse_type_params(depth + 1)
                end
                node = parse_function_type(depth, tok, tparams, true)
            elseif text == "abstract" and is_word(peek(1), "new")
                    and (peek(2).kind == "LPAREN" or peek(2).kind == "LT") then
                advance(); advance()
                local tparams = nil
                if tokens[i].kind == "LT" then
                    tparams = parse_type_params(depth + 1)
                end
                node = parse_function_type(depth, tok, tparams, true)
            end
        elseif tok.kind == "MINUS" and (peek(1).kind == "NUMBER" or peek(1).kind == "BIGINT") then
            advance()
            local num = advance()
            local neg_val = type(num.value) == "number" and (-num.value) or ("-" .. tostring(num.value))
            node = make_node({
                tag = "LiteralType",
                loc = loc_span(tok, num),
                lit_kind = num.kind == "BIGINT" and "bigint" or "number",
                raw = "-" .. num.text,
                value = neg_val,
            })
        end

        if node then
            if tdoc and not node.doc then node.doc = tdoc end
            return node
        end
        return parse_postfix_type(depth)
    end

    -- Flat iterative intersection loop (depth stays constant for N arms!).
    parse_intersection_type = function(depth)
        match_kind("AMP")
        local first = parse_prefix_type(depth)
        if tokens[i].kind ~= "AMP" then
            return first
        end
        local arms = { first }
        while i < eof_idx and not aborted and tokens[i].kind == "AMP" do
            advance()
            arms[#arms + 1] = parse_prefix_type(depth)
        end
        return make_node({
            tag = "IntersectionType",
            loc = first.loc,
            arms = arms,
        })
    end

    -- Flat iterative union loop (depth stays constant for N arms!).
    local function parse_union_type(depth)
        match_kind("PIPE")
        local first = parse_intersection_type(depth)
        if tokens[i].kind ~= "PIPE" then
            return first
        end
        local arms = { first }
        while i < eof_idx and not aborted and tokens[i].kind == "PIPE" do
            advance()
            arms[#arms + 1] = parse_intersection_type(depth)
        end
        return make_node({
            tag = "UnionType",
            loc = first.loc,
            arms = arms,
        })
    end

    parse_type = function(depth)
        if depth > max_depth then
            local tok = tokens[i]
            add_tok_diag(tok, format("nesting depth exceeds limit (%d)", max_depth))
            skip_overdeep()
            return error_type_node(tok)
        end
        local leading_doc = get_doc(tokens[i])
        local left = parse_union_type(depth)
        if is_word(tokens[i], "extends") then
            local nk = peek(1).kind
            if nk ~= "COLON" and nk ~= "QUESTION" and nk ~= "SEMI" and nk ~= "COMMA"
                    and nk ~= "RBRACE" and nk ~= "EQ" then
                advance()
                local ext = parse_union_type(depth + 1)
                expect_kind("QUESTION", "'?'")
                local true_t = parse_type(depth + 1)
                expect_kind("COLON", "':'")
                local false_t = parse_type(depth + 1)
                left = make_node({
                    tag = "ConditionalType",
                    loc = left.loc,
                    check = left,
                    extends = ext,
                    true_type = true_t,
                    false_type = false_t,
                })
            end
        end
        if leading_doc and left and not left.doc then
            left.doc = leading_doc
        end
        return left
    end

    -- Return type position supports type predicates (`x is T`, `asserts x`, `asserts x is T`).
    -- Enforce TypeScript `[no LineTerminator here]` before the parameter in `asserts x`
    -- and before `is` in `x is T` / `asserts x is T` so semicolonless next-line members
    -- (e.g. `get(): Foo\n is(x: any): boolean`) are never consumed (W2-C13).
    parse_return_type = function(depth)
        if depth > max_depth then
            local tok = tokens[i]
            add_tok_diag(tok, format("nesting depth exceeds limit (%d)", max_depth))
            skip_overdeep()
            return error_type_node(tok)
        end
        local tok = tokens[i]
        local t1 = peek(1)
        if is_word(tok, "asserts") and t1.kind == "IDENT" and t1.line == tok.line then
            advance() -- 'asserts'
            local param_tok = advance()
            local target = nil
            if is_word(tokens[i], "is") and tokens[i].line == param_tok.line then
                advance() -- 'is'
                target = parse_type(depth + 1)
            end
            return make_node({
                tag = "PredicateType",
                loc = loc_of(tok),
                param = param_tok.text,
                target = target,
                asserts = true,
            })
        elseif tok.kind == "IDENT" and is_word(t1, "is") and t1.line == tok.line then
            advance() -- param name (or 'this')
            advance() -- 'is'
            local target = parse_type(depth + 1)
            return make_node({
                tag = "PredicateType",
                loc = loc_of(tok),
                param = tok.text,
                target = target,
                asserts = false,
            })
        end
        return parse_type(depth)
    end

    -- =====================================================================
    -- Class / Interface / ObjectType Member List
    -- =====================================================================


    local function parse_member(depth)
        local start_tok = tokens[i]
        local mdoc = get_doc(start_tok)
        local access = nil
        local is_readonly = false
        local is_static = false
        local is_abstract = false
        local is_override = false

        -- Flat modifier loop: a modifier keyword is only consumed as a modifier
        -- if the following token does NOT mark it as the member name itself.
        while tokens[i].kind == "IDENT" and MEMBER_MODIFIERS[tokens[i].text] do
            local nk = peek(1).kind
            if nk == "COLON" or nk == "QUESTION" or nk == "LPAREN" or nk == "LT"
                    or nk == "SEMI" or nk == "COMMA" or nk == "RBRACE" or nk == "EQ" then
                break
            end
            local mod_tok = advance()
            local mkind = MEMBER_MODIFIERS[mod_tok.text]
            if mkind == "access" then
                access = mod_tok.text
            elseif mkind == "readonly" then
                is_readonly = true
            elseif mkind == "static" then
                is_static = true
            elseif mkind == "abstract" then
                is_abstract = true
            elseif mkind == "override" then
                is_override = true
            end
            check_mid_modifier_doc(tokens[i], "member")
        end

        local tok = tokens[i]

        -- 1. `[` -> IndexSignature `[k: T]: V` or computed property `[Symbol.iterator](): ...`.
        if tok.kind == "LBRACKET" then
            if peek(1).kind == "IDENT" and peek(2).kind == "COLON" then
                advance() -- '['
                local key_tok = advance()
                advance() -- ':'
                local key_type = parse_type(depth + 1)
                expect_kind("RBRACKET", "']'")
                expect_kind("COLON", "':'")
                local val_type = parse_type(depth + 1)
                return make_node({
                    tag = "IndexSig",
                    loc = loc_of(start_tok),
                    doc = mdoc,
                    readonly = is_readonly,
                    key_name = key_tok.text,
                    key_type = key_type,
                    value_type = val_type,
                })
            else
                -- Computed member key `[Symbol.iterator](): ...` or `[expr]: T`.
                local open_pos = tok.pos
                local close_idx = match_close[i]
                local raw_name
                if close_idx then
                    raw_name = string.sub(source, open_pos, tokens[close_idx].end_pos)
                    i = close_idx + 1
                    parse_steps = parse_steps + 1
                else
                    raw_name = "["
                    advance()
                end
                local optional = match_kind("QUESTION") ~= nil
                if tokens[i].kind == "LPAREN" or tokens[i].kind == "LT" then
                    local tparams = tokens[i].kind == "LT" and parse_type_params(depth + 1) or {}
                    local params = parse_params(depth + 1)
                    local ret = nil
                    if match_kind("COLON") then ret = parse_return_type(depth + 1) end
                    return make_node({
                        tag = "MethodSig",
                        loc = loc_of(start_tok),
                        doc = mdoc,
                        name = raw_name,
                        name_quoted = false,
                        computed = true,
                        optional = optional,
                        static = is_static,
                        abstract = is_abstract,
                        override = is_override,
                        access = access,
                        type_params = tparams,
                        params = params,
                        return_type = ret,
                    })
                else
                    local type_ann = nil
                    if match_kind("COLON") then type_ann = parse_type(depth + 1) end
                    local eq_tok = match_kind("EQ")
                    if eq_tok then skip_initializer(eq_tok, true) end
                    return make_node({
                        tag = "PropertySig",
                        loc = loc_of(start_tok),
                        doc = mdoc,
                        name = raw_name,
                        name_quoted = false,
                        computed = true,
                        optional = optional,
                        readonly = is_readonly,
                        static = is_static,
                        abstract = is_abstract,
                        access = access,
                        type_ann = type_ann,
                    })
                end
            end
        end

        -- 2. CallSignature `(...) : R` or `<T>(...) : R`.
        if tok.kind == "LPAREN" or tok.kind == "LT" then
            local tparams = tok.kind == "LT" and parse_type_params(depth + 1) or {}
            local params = parse_params(depth + 1)
            local ret = nil
            if match_kind("COLON") then ret = parse_return_type(depth + 1) end
            return make_node({
                tag = "CallSig",
                loc = loc_of(start_tok),
                doc = mdoc,
                type_params = tparams,
                params = params,
                return_type = ret,
            })
        end

        -- 3. ConstructSignature `new (...) : R` or `new <T>(...) : R`.
        if is_word(tok, "new") and (peek(1).kind == "LPAREN" or peek(1).kind == "LT")
                and peek(1).line == tok.line then
            advance()
            local tparams = tokens[i].kind == "LT" and parse_type_params(depth + 1) or {}
            local params = parse_params(depth + 1)
            local ret = nil
            if match_kind("COLON") then ret = parse_return_type(depth + 1) end
            return make_node({
                tag = "ConstructSig",
                loc = loc_of(start_tok),
                doc = mdoc,
                type_params = tparams,
                params = params,
                return_type = ret,
            })
        end

        -- 4. ConstructorSig `constructor(...)`.
        if is_word(tok, "constructor") and peek(1).kind == "LPAREN" and peek(1).line == tok.line then
            advance()
            local params = parse_params(depth + 1)
            return make_node({
                tag = "ConstructorSig",
                loc = loc_of(start_tok),
                name_loc = loc_of(tok),
                doc = mdoc,
                access = access,
                params = params,
            })
        end

        -- 5. GetterSig / SetterSig (`get foo(): T` / `set foo(v: T)`).
        if (is_word(tok, "get") or is_word(tok, "set"))
                and is_member_name_tok(peek(1))
                and peek(1).line == tok.line
                and peek(2).kind == "LPAREN" then
            local is_get = (tok.text == "get")
            advance()
            check_mid_modifier_doc(tokens[i], "member")
            local name_tok = advance()
            local mname = name_tok.kind == "STRING" and name_tok.value or name_tok.text
            local name_quoted = (name_tok.kind == "STRING")
            local params = parse_params(depth + 1)
            if is_get then
                local ret = nil
                if match_kind("COLON") then ret = parse_return_type(depth + 1) end
                return make_node({
                    tag = "GetterSig",
                    loc = loc_of(start_tok),
                    name_loc = loc_of(name_tok),
                    doc = mdoc,
                    name = mname,
                    name_quoted = name_quoted,
                    static = is_static,
                    access = access,
                    return_type = ret,
                })
            else
                if match_kind("COLON") then
                    -- Tolerate non-standard `: void` annotation on setter cleanly.
                    parse_type(depth + 1)
                end
                local param = params[1]
                if not param then
                    add_tok_diag(name_tok, format("setter '%s' requires exactly one parameter", mname))
                    param = {
                        name = "value",
                        loc = loc_of(name_tok),
                        doc = nil,
                        optional = false,
                        rest = false,
                        is_this = false,
                        type_ann = nil,
                    }
                end
                return make_node({
                    tag = "SetterSig",
                    loc = loc_of(start_tok),
                    name_loc = loc_of(name_tok),
                    doc = mdoc,
                    name = mname,
                    name_quoted = name_quoted,
                    static = is_static,
                    access = access,
                    param = param,
                })
            end
        end

        -- 6. MethodSig or PropertySig.
        if is_member_name_tok(tok) then
            local name_tok = advance()
            local mname = name_tok.kind == "STRING" and name_tok.value or name_tok.text
            local name_quoted = (name_tok.kind == "STRING")
            local optional = match_kind("QUESTION") ~= nil

            if tokens[i].kind == "LPAREN" or tokens[i].kind == "LT" then
                local tparams = tokens[i].kind == "LT" and parse_type_params(depth + 1) or {}
                local params = parse_params(depth + 1)
                local ret = nil
                if match_kind("COLON") then ret = parse_return_type(depth + 1) end
                return make_node({
                    tag = "MethodSig",
                    loc = loc_of(start_tok),
                    name_loc = loc_of(name_tok),
                    doc = mdoc,
                    name = mname,
                    name_quoted = name_quoted,
                    optional = optional,
                    static = is_static,
                    abstract = is_abstract,
                    override = is_override,
                    access = access,
                    type_params = tparams,
                    params = params,
                    return_type = ret,
                })
            else
                local type_ann = nil
                if match_kind("COLON") then
                    type_ann = parse_type(depth + 1)
                end
                local eq_tok = match_kind("EQ")
                if eq_tok then
                    skip_initializer(eq_tok, true)
                end
                return make_node({
                    tag = "PropertySig",
                    loc = loc_of(start_tok),
                    name_loc = loc_of(name_tok),
                    doc = mdoc,
                    name = mname,
                    name_quoted = name_quoted,
                    optional = optional,
                    readonly = is_readonly,
                    static = is_static,
                    abstract = is_abstract,
                    access = access,
                    type_ann = type_ann,
                })
            end
        end

        -- 7. ES private class field (`#private;` emitted by `tsc --declaration`).
        if tok.kind == "HASH" and peek(1).kind == "IDENT" then
            advance() -- '#'
            local pid = advance()
            local optional = match_kind("QUESTION") ~= nil
            local type_ann = nil
            if match_kind("COLON") then
                type_ann = parse_type(depth + 1)
            end
            local eq_tok = match_kind("EQ")
            if eq_tok then
                skip_initializer(eq_tok, true)
            end
            return make_node({
                tag = "PropertySig",
                loc = loc_of(start_tok),
                doc = mdoc,
                name = "#" .. pid.text,
                name_quoted = false,
                optional = optional,
                readonly = is_readonly,
                static = is_static,
                abstract = is_abstract,
                access = "private",
                type_ann = type_ann,
            })
        end

        add_tok_diag(tok, format("unexpected token '%s' in member list", tok.text))
        recover_to_member_boundary()
        return nil
    end

    parse_member_list = function(depth)
        local members = {}
        local open_tok = expect_kind("LBRACE", "'{'")
        if not open_tok then return members end
        if depth > max_depth then
            add_tok_diag(open_tok, format("nesting depth exceeds limit (%d)", max_depth))
            local close = match_close[i - 1]
            if close then i = close + 1 end
            return members
        end

        while i < eof_idx and not aborted do
            while tokens[i].kind == "SEMI" or tokens[i].kind == "COMMA" do
                advance()
            end
            if tokens[i].kind == "RBRACE" then
                advance()
                return members
            end
            local before = i
            local m = parse_member(depth)
            if m then
                members[#members + 1] = m
            end
            -- Consume optional trailing member separator.
            if tokens[i].kind == "SEMI" or tokens[i].kind == "COMMA" then
                advance()
            end
            if i == before then advance() end
        end

        return members
    end

    -- =====================================================================
    -- Top-Level & Block Declarations
    -- =====================================================================

    local function parse_import_decl(start_tok, doc)
        -- `import` already consumed.
        local is_type = false
        if is_word(tokens[i], "type")
                and peek(1).kind ~= "COMMA"
                and not is_word(peek(1), "from")
                and peek(1).kind ~= "EQ" then
            advance()
            is_type = true
        end

        -- `import "pkg";`
        if tokens[i].kind == "STRING" then
            local spec = advance()
            match_kind("SEMI")
            return make_node({
                tag = "ImportDecl",
                loc = loc_of(start_tok),
                doc = doc,
                kind = "side_effect",
                is_type = is_type,
                alias = nil,
                names = nil,
                specifier = spec.value,
                specifier_loc = loc_of(spec),
            })
        end

        -- `import * as Alias from "pkg";`
        if match_kind("STAR") then
            match_word("as")
            local alias_tok = expect_ident("namespace alias")
            match_word("from")
            local spec = expect_kind("STRING", "module specifier string")
            match_kind("SEMI")
            return make_node({
                tag = "ImportDecl",
                loc = loc_of(start_tok),
                doc = doc,
                kind = "namespace",
                is_type = is_type,
                alias = alias_tok and alias_tok.text or nil,
                names = nil,
                specifier = spec and spec.value or "",
                specifier_loc = spec and loc_of(spec) or loc_of(start_tok),
            })
        end

        local function parse_named_import_list()
            local names = {}
            expect_kind("LBRACE", "'{'")
            while i < eof_idx and not aborted do
                if tokens[i].kind == "RBRACE" then
                    advance()
                    break
                end
                local before = i
                -- Optional per-specifier `type` keyword (`import { type Foo }`).
                if is_word(tokens[i], "type") and peek(1).kind == "IDENT"
                        and not is_word(peek(1), "as") then
                    advance()
                end
                local imp_tok = expect_ident("imported symbol name")
                if imp_tok then
                    local local_name = imp_tok.text
                    if match_word("as") then
                        local as_tok = expect_ident("local alias")
                        if as_tok then local_name = as_tok.text end
                    end
                    names[#names + 1] = {
                        imported = imp_tok.text,
                        local_name = local_name,
                        loc = loc_of(imp_tok),
                    }
                end
                if not match_kind("COMMA") and tokens[i].kind ~= "RBRACE" then
                    while i < eof_idx and tokens[i].kind ~= "COMMA" and tokens[i].kind ~= "RBRACE" do
                        advance()
                    end
                    match_kind("COMMA")
                end
                if i == before then advance() end
            end
            return names
        end

        -- `import { A, B as C } from "pkg";`
        if tokens[i].kind == "LBRACE" then
            local names = parse_named_import_list()
            match_word("from")
            local spec = expect_kind("STRING", "module specifier string")
            match_kind("SEMI")
            return make_node({
                tag = "ImportDecl",
                loc = loc_of(start_tok),
                doc = doc,
                kind = "named",
                is_type = is_type,
                alias = nil,
                names = names,
                specifier = spec and spec.value or "",
                specifier_loc = spec and loc_of(spec) or loc_of(start_tok),
            })
        end

        -- `import Foo from "pkg";` or `import Foo, { Bar } from "pkg";` or `import Foo = require("pkg");`
        local def_tok = expect_ident("import binding")
        local alias = def_tok and def_tok.text or nil

        if match_kind("EQ") then
            -- `import Foo = require("pkg");` or `import Foo = A.B;`
            local spec_val = ""
            local spec_loc = loc_of(start_tok)
            if is_word(tokens[i], "require") and peek(1).kind == "LPAREN" then
                advance(); advance()
                local s = expect_kind("STRING", "module specifier string")
                if s then spec_val = s.value; spec_loc = loc_of(s) end
                expect_kind("RPAREN", "')'")
            else
                local parts = {}
                local f = expect_ident("qualified name")
                if f then
                    parts[1] = f.text
                    spec_loc = loc_of(f)
                    while tokens[i].kind == "DOT" and peek(1).kind == "IDENT" do
                        advance()
                        parts[#parts + 1] = advance().text
                    end
                end
                spec_val = concat(parts, ".")
            end
            match_kind("SEMI")
            return make_node({
                tag = "ImportDecl",
                loc = loc_of(start_tok),
                doc = doc,
                kind = "default",
                is_type = is_type,
                alias = alias,
                names = nil,
                specifier = spec_val,
                specifier_loc = spec_loc,
            })
        end

        local names = nil
        local kind = "default"
        if match_kind("COMMA") then
            if match_kind("STAR") then
                match_word("as")
                local ns_tok = expect_ident("namespace alias")
                if ns_tok then alias = ns_tok.text end
                kind = "namespace"
            elseif tokens[i].kind == "LBRACE" then
                names = parse_named_import_list()
                kind = "named"
            end
        end

        match_word("from")
        local spec = expect_kind("STRING", "module specifier string")
        match_kind("SEMI")
        return make_node({
            tag = "ImportDecl",
            loc = loc_of(start_tok),
            doc = doc,
            kind = kind,
            is_type = is_type,
            alias = alias,
            names = names,
            specifier = spec and spec.value or "",
            specifier_loc = spec and loc_of(spec) or loc_of(start_tok),
        })
    end

    local function parse_export_clause(start_tok, doc)
        -- `export` already consumed.
        -- `export = Foo;`
        if match_kind("EQ") then
            local name_tok = expect_ident("exported identifier")
            match_kind("SEMI")
            return make_node({
                tag = "ExportDecl",
                loc = loc_of(start_tok),
                doc = doc,
                kind = "equals",
                names = name_tok and { { local_name = name_tok.text, exported_name = "=", loc = loc_of(name_tok) } } or nil,
                specifier = nil,
            })
        end

        -- `export as namespace Foo;`
        if is_word(tokens[i], "as") and is_word(peek(1), "namespace") then
            advance(); advance()
            local name_tok = expect_ident("namespace name")
            match_kind("SEMI")
            return make_node({
                tag = "ExportDecl",
                loc = loc_of(start_tok),
                doc = doc,
                kind = "equals",
                names = name_tok and { { local_name = name_tok.text, exported_name = "namespace", loc = loc_of(name_tok) } } or nil,
                specifier = nil,
            })
        end

        -- Optional `type` in `export type { ... }` or `export type * from "..."`.
        if is_word(tokens[i], "type") and (peek(1).kind == "LBRACE" or peek(1).kind == "STAR") then
            advance()
        end

        -- `export * [as NS] from "pkg";`
        if match_kind("STAR") then
            local names = nil
            if match_word("as") then
                local ns = expect_ident("namespace name")
                if ns then
                    names = { { local_name = "*", exported_name = ns.text, loc = loc_of(ns) } }
                end
            end
            match_word("from")
            local spec = expect_kind("STRING", "module specifier string")
            match_kind("SEMI")
            return make_node({
                tag = "ExportDecl",
                loc = loc_of(start_tok),
                doc = doc,
                kind = "reexport",
                names = names,
                specifier = spec and spec.value or nil,
            })
        end

        -- `export { A, B as C } [from "pkg"];`
        if tokens[i].kind == "LBRACE" then
            advance()
            local names = {}
            while i < eof_idx and not aborted do
                if tokens[i].kind == "RBRACE" then
                    advance()
                    break
                end
                local before = i
                if is_word(tokens[i], "type") and peek(1).kind == "IDENT" and not is_word(peek(1), "as") then
                    advance()
                end
                local loc_tok = expect_ident("exported name")
                if loc_tok then
                    local exp_name = loc_tok.text
                    if match_word("as") then
                        local as_tok = expect_ident("export alias")
                        if as_tok then exp_name = as_tok.text end
                    end
                    names[#names + 1] = {
                        local_name = loc_tok.text,
                        exported_name = exp_name,
                        loc = loc_of(loc_tok),
                    }
                end
                if not match_kind("COMMA") and tokens[i].kind ~= "RBRACE" then
                    while i < eof_idx and tokens[i].kind ~= "COMMA" and tokens[i].kind ~= "RBRACE" do
                        advance()
                    end
                    match_kind("COMMA")
                end
                if i == before then advance() end
            end
            local specifier = nil
            local kind = "named"
            if match_word("from") then
                kind = "reexport"
                local spec = expect_kind("STRING", "module specifier string")
                specifier = spec and spec.value or nil
            end
            match_kind("SEMI")
            return make_node({
                tag = "ExportDecl",
                loc = loc_of(start_tok),
                doc = doc,
                kind = kind,
                names = names,
                specifier = specifier,
            })
        end

        return nil
    end

    local function parse_enum_decl(start_tok, doc, is_const, exported, declared)
        local name_tok = expect_ident("enum name")
        local members = {}
        local open_tok = expect_kind("LBRACE", "'{'")
        if open_tok then
            while i < eof_idx and not aborted do
                if tokens[i].kind == "RBRACE" then
                    advance()
                    break
                end
                local before = i
                local mtok = tokens[i]
                local mdoc = get_doc(mtok)
                if mtok.kind == "IDENT" or mtok.kind == "STRING" then
                    advance()
                    local mname = mtok.kind == "STRING" and mtok.value or mtok.text
                    local mval = nil
                    local computed = false
                    if match_kind("EQ") then
                        local vtok = tokens[i]
                        local next_after = nil
                        if vtok.kind == "STRING" or vtok.kind == "NUMBER" or vtok.kind == "BIGINT" then
                            next_after = peek(1)
                            if next_after.kind == "COMMA" or next_after.kind == "RBRACE" then
                                advance()
                                mval = make_node({
                                    tag = "LiteralType",
                                    loc = loc_of(vtok),
                                    lit_kind = vtok.kind == "STRING" and "string"
                                        or (vtok.kind == "BIGINT" and "bigint" or "number"),
                                    raw = vtok.text,
                                    value = vtok.value,
                                })
                            end
                        elseif (vtok.kind == "MINUS" or vtok.kind == "PLUS")
                                and (peek(1).kind == "NUMBER" or peek(1).kind == "BIGINT") then
                            next_after = peek(2)
                            if next_after.kind == "COMMA" or next_after.kind == "RBRACE" then
                                advance()
                                local ntok = advance()
                                local sign = vtok.kind == "MINUS" and -1 or 1
                                local nv = type(ntok.value) == "number" and (sign * ntok.value)
                                    or ((sign < 0 and "-" or "") .. tostring(ntok.value))
                                mval = make_node({
                                    tag = "LiteralType",
                                    loc = loc_span(vtok, ntok),
                                    lit_kind = ntok.kind == "BIGINT" and "bigint" or "number",
                                    raw = (sign < 0 and "-" or "+") .. ntok.text,
                                    value = nv,
                                })
                            end
                        end
                        if not mval then
                            -- Computed enum initializer (e.g. `1 << 2`, `A | B`): skip cleanly.
                            computed = true
                            while i < eof_idx and tokens[i].kind ~= "COMMA" and tokens[i].kind ~= "RBRACE" do
                                if not skip_balanced_if_opener() then advance() end
                            end
                        end
                    end
                    members[#members + 1] = {
                        name = mname,
                        value = mval,
                        computed = computed,
                        loc = loc_of(mtok),
                        doc = mdoc,
                    }
                    if not match_kind("COMMA") and tokens[i].kind ~= "RBRACE" then
                        add_tok_diag(tokens[i], "expected ',' or '}' in enum declaration")
                        while i < eof_idx and tokens[i].kind ~= "COMMA" and tokens[i].kind ~= "RBRACE" do
                            advance()
                        end
                        match_kind("COMMA")
                    end
                else
                    add_tok_diag(mtok, format("expected enum member name, found '%s'", mtok.text))
                    while i < eof_idx and tokens[i].kind ~= "COMMA" and tokens[i].kind ~= "RBRACE" do
                        if not skip_balanced_if_opener() then advance() end
                    end
                    match_kind("COMMA")
                end
                if i == before then advance() end
            end
        end

        return make_node({
            tag = "EnumDecl",
            loc = loc_of(start_tok),
            doc = doc,
            name = name_tok and name_tok.text or "_",
            is_const = is_const == true,
            exported = exported == true,
            declared = declared == true,
            members = members,
        })
    end

    -- Parse one declaration statement; appends 0+ nodes to `out_decls` (or `out_imports`).
    local function parse_decl(out_decls, out_imports, depth, in_block)
        if depth > max_depth then
            local tok = tokens[i]
            add_tok_diag(tok, format("nesting depth exceeds limit (%d)", max_depth))
            skip_overdeep()
            return
        end

        local start_tok = tokens[i]
        local doc = get_doc(start_tok)
        local exported = false
        local declared = false
        local is_abstract = false

        -- Handle standalone `import ...`.
        if is_word(tokens[i], "import") then
            advance()
            local imp = parse_import_decl(start_tok, doc)
            if out_imports then
                out_imports[#out_imports + 1] = imp
            else
                out_decls[#out_decls + 1] = imp
            end
            return
        end

        -- Leading `export` modifier or export clause.
        if match_word("export") then
            exported = true
            check_mid_modifier_doc(tokens[i], "declaration")
            local exp_node = parse_export_clause(start_tok, doc)
            if exp_node then
                out_decls[#out_decls + 1] = exp_node
                return
            end
            if match_word("default") then
                check_mid_modifier_doc(tokens[i], "declaration")
                -- If not followed by a declaration keyword, parse `export default <ident>;`.
                local nt = tokens[i]
                if not (nt.kind == "IDENT" and (
                        nt.text == "class" or nt.text == "abstract" or nt.text == "interface"
                        or nt.text == "function" or nt.text == "declare" or nt.text == "enum"
                        or nt.text == "const" or nt.text == "namespace" or nt.text == "async")) then
                    local id = expect_ident("default export expression")
                    match_kind("SEMI")
                    out_decls[#out_decls + 1] = make_node({
                        tag = "ExportDecl",
                        loc = loc_of(start_tok),
                        doc = doc,
                        kind = "default",
                        names = id and { { local_name = id.text, exported_name = "default", loc = loc_of(id) } } or nil,
                        specifier = nil,
                    })
                    return
                end
            end
        end

        if match_word("declare") then
            declared = true
            check_mid_modifier_doc(tokens[i], "declaration")
        end

        if is_word(tokens[i], "abstract") and is_word(peek(1), "class") then
            advance()
            is_abstract = true
            check_mid_modifier_doc(tokens[i], "declaration")
        end

        if is_word(tokens[i], "async") and is_word(peek(1), "function") then
            advance()
            check_mid_modifier_doc(tokens[i], "declaration")
        end

        local kw = tokens[i]
        if kw.kind ~= "IDENT" then
            add_tok_diag(kw, format("expected declaration, found '%s'", kw.kind == "EOF" and "end of file" or kw.text))
            recover_to_decl_boundary(in_block)
            return
        end

        local kw_text = kw.text

        if kw_text == "interface" then
            advance()
            local name_tok = expect_ident("interface name")
            local tparams = tokens[i].kind == "LT" and parse_type_params(depth + 1) or {}
            local extends_list = {}
            if match_word("extends") then
                repeat
                    local ref_tok = expect_ident("base interface name")
                    if ref_tok then
                        extends_list[#extends_list + 1] = parse_qualified_ref(depth + 1, ref_tok)
                    end
                until not match_kind("COMMA")
            end
            local members = parse_member_list(depth + 1)
            out_decls[#out_decls + 1] = make_node({
                tag = "InterfaceDecl",
                loc = loc_of(start_tok),
                name_loc = name_tok and loc_of(name_tok) or loc_of(start_tok),
                doc = doc,
                name = name_tok and name_tok.text or "_",
                exported = exported,
                declared = declared,
                type_params = tparams,
                extends = extends_list,
                members = members,
            })
        elseif kw_text == "class" then
            advance()
            local name_tok = expect_ident("class name")
            local tparams = tokens[i].kind == "LT" and parse_type_params(depth + 1) or {}
            local extends_ref = nil
            if match_word("extends") then
                local ref_tok = expect_ident("base class name")
                if ref_tok then
                    extends_ref = parse_qualified_ref(depth + 1, ref_tok)
                end
            end
            local implements_list = {}
            if match_word("implements") then
                repeat
                    local ref_tok = expect_ident("implemented interface name")
                    if ref_tok then
                        implements_list[#implements_list + 1] = parse_qualified_ref(depth + 1, ref_tok)
                    end
                until not match_kind("COMMA")
            end
            local members = parse_member_list(depth + 1)
            out_decls[#out_decls + 1] = make_node({
                tag = "ClassDecl",
                loc = loc_of(start_tok),
                name_loc = name_tok and loc_of(name_tok) or loc_of(start_tok),
                doc = doc,
                name = name_tok and name_tok.text or "_",
                exported = exported,
                declared = declared,
                abstract = is_abstract,
                type_params = tparams,
                extends = extends_ref,
                implements = implements_list,
                members = members,
            })
        elseif kw_text == "namespace" or kw_text == "module" then
            advance()
            if kw_text == "module" and tokens[i].kind == "STRING" then
                local spec = advance()
                local body_decls = {}
                if tokens[i].kind == "LBRACE" then
                    body_decls = parse_decl_list(depth + 1)
                else
                    match_kind("SEMI")
                end
                out_decls[#out_decls + 1] = make_node({
                    tag = "ModuleDecl",
                    loc = loc_of(start_tok),
                    doc = doc,
                    specifier = spec.value,
                    declared = declared,
                    decls = body_decls,
                })
            else
                local first = expect_ident("namespace name")
                local parts = {}
                if first then
                    parts[1] = first.text
                    while tokens[i].kind == "DOT" and peek(1).kind == "IDENT" do
                        advance()
                        parts[#parts + 1] = advance().text
                    end
                end
                local body_decls = {}
                if tokens[i].kind == "LBRACE" then
                    body_decls = parse_decl_list(depth + 1)
                else
                    add_tok_diag(tokens[i], "expected '{' after namespace name")
                end
                out_decls[#out_decls + 1] = make_node({
                    tag = "NamespaceDecl",
                    loc = loc_of(start_tok),
                    doc = doc,
                    name = concat(parts, "."),
                    parts = parts,
                    exported = exported,
                    declared = declared,
                    decls = body_decls,
                })
            end
        elseif kw_text == "global" and tokens[i + 1] and tokens[i + 1].kind == "LBRACE" then
            advance()
            local body_decls = parse_decl_list(depth + 1)
            out_decls[#out_decls + 1] = make_node({
                tag = "GlobalDecl",
                loc = loc_of(start_tok),
                doc = doc,
                decls = body_decls,
            })
        elseif kw_text == "function" then
            advance()
            local name_tok = expect_ident("function name")
            local tparams = tokens[i].kind == "LT" and parse_type_params(depth + 1) or {}
            local params = parse_params(depth + 1)
            local ret = nil
            if match_kind("COLON") then
                ret = parse_return_type(depth + 1)
            end
            match_kind("SEMI")
            out_decls[#out_decls + 1] = make_node({
                tag = "FunctionDecl",
                loc = loc_of(start_tok),
                name_loc = name_tok and loc_of(name_tok) or loc_of(start_tok),
                doc = doc,
                name = name_tok and name_tok.text or "_",
                exported = exported,
                declared = declared,
                type_params = tparams,
                params = params,
                return_type = ret,
            })
        elseif kw_text == "const" and is_word(peek(1), "enum") then
            advance()
            check_mid_modifier_doc(tokens[i], "declaration")
            advance()
            out_decls[#out_decls + 1] = parse_enum_decl(start_tok, doc, true, exported, declared)
        elseif kw_text == "enum" then
            advance()
            out_decls[#out_decls + 1] = parse_enum_decl(start_tok, doc, false, exported, declared)
        elseif kw_text == "const" or kw_text == "let" or kw_text == "var" then
            advance()
            local vkind = kw_text
            local first_var = true
            repeat
                local before_v = i
                local vtok = expect_ident("variable name")
                local type_ann = nil
                if match_kind("COLON") then
                    type_ann = parse_type(depth + 1)
                end
                local eq_tok = match_kind("EQ")
                if eq_tok then
                    skip_initializer(eq_tok, false)
                end
                if vtok then
                    out_decls[#out_decls + 1] = make_node({
                        tag = "VarDecl",
                        loc = first_var and loc_of(start_tok) or loc_of(vtok),
                        name_loc = loc_of(vtok),
                        doc = first_var and doc or nil,
                        name = vtok.text,
                        kind = vkind,
                        exported = exported,
                        declared = declared,
                        type_ann = type_ann,
                    })
                    first_var = false
                end
                if i == before_v then break end
            until not match_kind("COMMA")
            match_kind("SEMI")
        elseif kw_text == "type" then
            advance()
            local name_tok = expect_ident("type alias name")
            local tparams = tokens[i].kind == "LT" and parse_type_params(depth + 1) or {}
            expect_kind("EQ", "'='")
            local val_type = parse_type(depth + 1)
            match_kind("SEMI")
            out_decls[#out_decls + 1] = make_node({
                tag = "TypeAliasDecl",
                loc = loc_of(start_tok),
                name_loc = name_tok and loc_of(name_tok) or loc_of(start_tok),
                doc = doc,
                name = name_tok and name_tok.text or "_",
                exported = exported,
                declared = declared,
                type_params = tparams,
                value = val_type,
            })
        else
            add_tok_diag(kw, format("unexpected token '%s' at declaration level", kw_text))
            recover_to_decl_boundary(in_block)
        end
    end

    parse_decl_list = function(depth)
        local decls = {}
        local open_tok = expect_kind("LBRACE", "'{'")
        if not open_tok then return decls end
        if depth > max_depth then
            add_tok_diag(open_tok, format("nesting depth exceeds limit (%d)", max_depth))
            local close = match_close[i - 1]
            if close then i = close + 1 end
            return decls
        end

        while i < eof_idx and not aborted do
            while tokens[i].kind == "SEMI" do advance() end
            if tokens[i].kind == "RBRACE" then
                advance()
                return decls
            end
            local before = i
            parse_decl(decls, nil, depth, true)
            if i == before then advance() end
        end
        return decls
    end

    -- Top-level file parse loop.
    local top_decls = {}
    local top_imports = {}

    while i < eof_idx and not aborted do
        while tokens[i].kind == "SEMI" do advance() end
        if i >= eof_idx or aborted then break end
        local before = i
        parse_decl(top_decls, top_imports, 0, false)
        if i == before then advance() end
    end

    -- Diagnose any remaining unattached/orphaned `@titan-*` JSDoc directives
    -- (e.g. before `;`, `}`, EOF, or non-declaration tokens) so meaningful
    -- annotations never disappear silently (W2-C13).
    if not aborted and not lex.truncated then
        for idx = 1, #docs do
            if not attached_docs[idx] then
                local raw_entry = docs[idx]
                if raw_entry and not raw_entry.stacked_diagnosed and jsdoc.has_titan_tag(raw_entry.raw) then
                    local parsed = parse_doc_entry(idx)
                    if parsed and #parsed.tags > 0 then
                        local first_tag = parsed.tags[1]
                        add_diag(
                            first_tag.loc,
                            format(
                                "unattached '@%s' directive is not attached to any declaration, member, or parameter",
                                first_tag.name
                            )
                        )
                    end
                end
            end
        end
    end

    return {
        file = filename,
        decls = top_decls,
        imports = top_imports,
        diagnostics = diagnostics,
        failed = failed,
        triple_slash = lex.triple_slash,
        stats = {
            lex_steps = lex.stats.lex_steps,
            parse_steps = parse_steps,
            tokens = lex.stats.tokens,
            nodes = nodes,
        },
    }
end

return parser
