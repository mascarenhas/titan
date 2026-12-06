-- Semantic checker, cross-file ambient resolver, and IR lowerer for `.d.ts` bindgen.
-- Enforces Wave 1's exact `titan.browser` reflection manifest schema, arity/nullability
-- contracts, callback thunk ownership, collision checks, and aggregate compiler budgets.

local jsdoc = require "titan-compiler.dts.jsdoc"
local naming = require "titan-compiler.dts.naming"

local lower = {}

lower.MAX_INHERITANCE_DEPTH = 32
lower.MAX_FLATTENED_MEMBERS_PER_TYPE = 2048
lower.MAX_TOTAL_EMITTED_DECLS = 16384
lower.MAX_DIAGNOSTICS = 64
lower.MAX_OPTIONS_DEPTH = 2
lower.MAX_OPTIONS_PAIRS = 64
lower.MAX_OPTIONS_KEY_BYTES = 256
lower.MAX_ROOT_PATH_DEPTH = 8
lower.MAX_TYPE_DEPTH = 64

-- Valid Wave 1 `CAP_NAMES` (`titan-runtime/browser/titan-browser.mjs:145-153`).
local VALID_CAPS = {
    bufferRead = true,
    bufferWrite = true,
    domObserve = true,
    domPrevent = true,
    domExtract = true,
    construct = true,
    await = true,
}

-- Forbidden JS reflection members (`titan-runtime/browser/titan-browser.mjs:165-168`).
local FORBIDDEN_MEMBERS = {
    __proto__ = true,
    prototype = true,
    constructor = true,
    __defineGetter__ = true,
    __defineSetter__ = true,
    __lookupGetter__ = true,
    __lookupSetter__ = true,
}

local FORBIDDEN_ROOT_SEGS = {
    __proto__ = true,
    prototype = true,
    constructor = true,
}

-- Built-in browser handle types recognized even when not explicitly declared in `.d.ts`
-- (and never auto-inferred as `@titan-options`).
local BUILTIN_HANDLE_TYPES = {
    Blob = true,
    ImageData = true,
    AbortSignal = true,
    EventTarget = true,
    Node = true,
    Element = true,
    HTMLElement = true,
    Window = true,
    Document = true,
    Float32Array = true,
    Float64Array = true,
    Uint8Array = true,
    Uint8ClampedArray = true,
    Int8Array = true,
    Int16Array = true,
    Uint16Array = true,
    Int32Array = true,
    Uint32Array = true,
    BigInt64Array = true,
    BigUint64Array = true,
    ArrayBuffer = true,
    DataView = true,
    WebGLRenderingContext = true,
    WebGL2RenderingContext = true,
    CanvasRenderingContext2D = true,
    Promise = true,
}

local function bytewise_less(a, b)
    return a < b
end

local function sorted_keys(tbl)
    local out = {}
    for k in pairs(tbl) do
        out[#out + 1] = k
    end
    table.sort(out, bytewise_less)
    return out
end

-- Bijective hex-escaped ASCII slug for internal JS binding keys (`__dts_<mod_id>_*`).
local function encode_mod_id(modname)
    return (modname:gsub("([^A-Za-z0-9])", function(c)
        return string.format("_%02x", c:byte())
    end))
end

-- Deep-clone a semantic `TypeIR` (including compound `callback` and `promise`
-- sub-tables) so cached/shared `TypeIR` stays strictly immutable (`W2-C3`).
-- `string_literal_union.values` is a strictly immutable shared sorted array
-- (paired with its canonical `values_key`), so copying a literal-union `TypeIR`
-- shares the payload in O(1) without O(H*L) duplication across alias chains (`W2-C1`).
local function copy_type_ir(t)
    if not t then return nil end
    local c = {}
    for k, v in pairs(t) do c[k] = v end
    if t.kind == "callback" then
        local ps = {}
        for i, cp in ipairs(t.params or {}) do
            local cpc = {}
            for k, v in pairs(cp) do cpc[k] = v end
            cpc.type_ir = copy_type_ir(cp.type_ir)
            ps[i] = cpc
        end
        c.params = ps
        c.return_type = copy_type_ir(t.return_type)
    elseif t.kind == "promise" and t.inner then
        c.inner = copy_type_ir(t.inner)
    end
    return c
end

local function loc_or_default(loc, fallback_path)
    if type(loc) == "table" then
        return {
            file = loc.file or fallback_path,
            line = loc.line or 1,
            col = loc.col or 1,
            pos = loc.pos or 1,
            end_pos = loc.end_pos or 1,
        }
    end
    return { file = fallback_path, line = 1, col = 1, pos = 1, end_pos = 1 }
end

local function format_loc(loc)
    if not loc then return "<unknown>:1:1" end
    return string.format("%s:%d:%d", loc.file or "<unknown>", loc.line or 1, loc.col or 1)
end

-- Compute POSIX relative path from `from_file`'s directory to `to_file` (for `@dts_origin`).
local function relative_posix_path(from_file, to_file)
    if type(from_file) ~= "string" or type(to_file) ~= "string" then return tostring(to_file or "") end
    local from_segs = {}
    for seg in from_file:gmatch("[^/]+") do from_segs[#from_segs + 1] = seg end
    from_segs[#from_segs] = nil -- drop filename, keep directory segments
    local to_segs = {}
    for seg in to_file:gmatch("[^/]+") do to_segs[#to_segs + 1] = seg end
    local common = 0
    while common < #from_segs and common < #to_segs - 1 and from_segs[common + 1] == to_segs[common + 1] do
        common = common + 1
    end
    local parts = {}
    for _ = common + 1, #from_segs do parts[#parts + 1] = ".." end
    for idx = common + 1, #to_segs do parts[#parts + 1] = to_segs[idx] end
    return table.concat(parts, "/")
end

-- Single provenance budget owner (`PG-2`): every provenance signature and mapping
-- string is written fragment-by-fragment directly into a pre-allocated byte budget,
-- breaking strictly on valid UTF-8 scalar boundaries (never byte-slicing a scalar
-- or concatenating unbounded strings ahead of `build_origin`).
local MAX_ORIGIN_SIG_BYTES = 192
local MAX_ORIGIN_VIA_BYTES = 160
local MAX_ORIGIN_IDENT_BYTES = 64
local MAX_ORIGIN_LIT_BYTES = 36

-- Return the longest valid UTF-8 prefix of `s` whose byte length is `<= max_bytes`.
local function utf8_safe_prefix_len(s, max_bytes)
    local len = #s
    if len <= max_bytes then return len end
    local pos = 1
    local best = 0
    while pos <= len and pos <= max_bytes do
        local b = s:byte(pos)
        local char_len = 1
        if b >= 128 then
            local ok_cp, cp = pcall(utf8.codepoint, s, pos, pos)
            if ok_cp and cp then
                char_len = (cp < 0x800 and 2) or (cp < 0x10000 and 3) or 4
            else
                char_len = 1
            end
        end
        if pos + char_len - 1 > max_bytes then break end
        best = pos + char_len - 1
        pos = pos + char_len
    end
    return best
end

local OriginBuf = {}
OriginBuf.__index = OriginBuf

local function new_origin_buf(max_bytes)
    return setmetatable({
        out = {},
        used = 0,
        cap = max_bytes,
        truncated = false,
    }, OriginBuf)
end

function OriginBuf:text(piece)
    if self.truncated or not piece or piece == "" then return not self.truncated end
    local len = #piece
    local rem = self.cap - self.used
    if len <= rem then
        self.out[#self.out + 1] = piece
        self.used = self.used + len
        return true
    end
    if rem >= 3 then
        local plen = utf8_safe_prefix_len(piece, rem - 3)
        if plen > 0 then
            self.out[#self.out + 1] = piece:sub(1, plen)
            self.used = self.used + plen
        end
        self.out[#self.out + 1] = "..."
        self.used = self.used + 3
    end
    self.truncated = true
    return false
end

function OriginBuf:sep_via()
    if self.used > 0 then return self:text("; ") end
    return not self.truncated
end

function OriginBuf:ident(raw, max_ident)
    if self.truncated then return false end
    local s = tostring(raw or "")
    local rem = self.cap - self.used
    local lim = math.min(max_ident or MAX_ORIGIN_IDENT_BYTES, rem)
    if #s <= lim then
        if #s > 0 then
            self.out[#self.out + 1] = s
            self.used = self.used + #s
        end
        return true
    end
    if lim >= 4 then
        local plen = utf8_safe_prefix_len(s, lim - 3)
        if plen > 0 then
            self.out[#self.out + 1] = s:sub(1, plen)
            self.used = self.used + plen
        end
        self.out[#self.out + 1] = "..."
        self.used = self.used + 3
        if lim == rem then
            self.truncated = true
            return false
        end
        return true
    end
    if rem >= 3 then
        self.out[#self.out + 1] = "..."
        self.used = self.used + 3
    end
    self.truncated = true
    return false
end

-- Scalar-by-scalar UTF-8-safe JS/TS string literal display formatter:
-- bounds total bytes BEFORE quoting and never splits a UTF-8 scalar or escape.
function OriginBuf:quoted(raw, max_lit)
    if self.truncated then return false end
    local s = tostring(raw or "")
    local rem = self.cap - self.used
    local cap = math.min(max_lit or MAX_ORIGIN_LIT_BYTES, rem)
    if cap < 5 then
        if rem >= 3 then
            self.out[#self.out + 1] = "..."
            self.used = self.used + 3
        end
        self.truncated = true
        return false
    end
    local q = { '"' }
    local qused = 1
    local pos = 1
    local len = #s
    local clipped = false
    while pos <= len do
        local b = s:byte(pos)
        local piece, next_pos
        if b == 92 then
            piece, next_pos = "\\\\", pos + 1
        elseif b == 34 then
            piece, next_pos = '\\"', pos + 1
        elseif b == 10 then
            piece, next_pos = "\\n", pos + 1
        elseif b == 13 then
            piece, next_pos = "\\r", pos + 1
        elseif b == 9 then
            piece, next_pos = "\\t", pos + 1
        elseif b == 96 then
            piece, next_pos = "\\x60", pos + 1
        elseif b < 32 or b == 127 then
            piece, next_pos = string.format("\\x%02x", b), pos + 1
        elseif b < 128 then
            piece, next_pos = s:sub(pos, pos), pos + 1
        else
            local ok_cp, cp = pcall(utf8.codepoint, s, pos, pos)
            if ok_cp and cp then
                local char_len = (cp < 0x800 and 2) or (cp < 0x10000 and 3) or 4
                piece, next_pos = s:sub(pos, pos + char_len - 1), pos + char_len
            else
                piece, next_pos = string.format("\\x%02x", b), pos + 1
            end
        end
        local reserve = (next_pos <= len) and 4 or 1
        if qused + #piece + reserve > cap then
            clipped = true
            break
        end
        q[#q + 1] = piece
        qused = qused + #piece
        pos = next_pos
    end
    if clipped then
        q[#q + 1] = '..."'
        qused = qused + 4
    else
        q[#q + 1] = '"'
        qused = qused + 1
    end
    self.out[#self.out + 1] = table.concat(q)
    self.used = self.used + qused
    return not self.truncated
end

function OriginBuf:type_node(node, depth)
    if self.truncated then return false end
    if type(node) ~= "table" then return self:text("unknown") end
    depth = depth or 0
    if depth > 4 then return self:text("...") end
    local tag = node.tag
    if tag == "PrimType" then
        return self:ident(node.name or "unknown", MAX_ORIGIN_LIT_BYTES)
    elseif tag == "LiteralType" then
        if node.lit_kind == "string" then
            return self:quoted(node.value or "", MAX_ORIGIN_LIT_BYTES)
        end
        return self:ident(node.raw or node.value or "", MAX_ORIGIN_LIT_BYTES)
    elseif tag == "RefType" or tag == "TypeRef" then
        if node.name then
            if not self:ident(node.name, MAX_ORIGIN_IDENT_BYTES) then return false end
        elseif type(node.parts) == "table" and #node.parts > 0 then
            local limit = math.min(#node.parts, 6)
            for idx = 1, limit do
                if idx > 1 and not self:text(".") then return false end
                if not self:ident(node.parts[idx], MAX_ORIGIN_LIT_BYTES) then return false end
            end
            if #node.parts > limit and not self:text(". ...") then return false end
        else
            if not self:text("unknown") then return false end
        end
        local args = node.type_args or node.args
        if type(args) == "table" and #args > 0 then
            if not self:text("<") then return false end
            local limit = math.min(#args, 4)
            for idx = 1, limit do
                if idx > 1 and not self:text(", ") then return false end
                if not self:type_node(args[idx], depth + 1) then return false end
            end
            if #args > limit and not self:text(", ...") then return false end
            return self:text(">")
        end
        return true
    elseif tag == "UnionType" then
        local arms = node.arms or {}
        local limit = math.min(#arms, 6)
        for idx = 1, limit do
            if idx > 1 and not self:text(" | ") then return false end
            if not self:type_node(arms[idx], depth + 1) then return false end
        end
        if #arms > limit then return self:text(" | ...") end
        return true
    elseif tag == "IntersectionType" then
        local arms = node.arms or {}
        local limit = math.min(#arms, 4)
        for idx = 1, limit do
            if idx > 1 and not self:text(" & ") then return false end
            if not self:type_node(arms[idx], depth + 1) then return false end
        end
        if #arms > limit then return self:text(" & ...") end
        return true
    elseif tag == "ArrayType" then
        if not self:type_node(node.elem or node.element or node.inner, depth + 1) then return false end
        return self:text("[]")
    elseif tag == "ReadonlyType" then
        if not self:text("readonly ") then return false end
        return self:type_node(node.inner, depth + 1)
    elseif tag == "KeyofType" then
        if not self:text("keyof ") then return false end
        return self:type_node(node.inner, depth + 1)
    elseif tag == "IndexedAccessType" then
        if not self:type_node(node.object, depth + 1) then return false end
        if not self:text("[") then return false end
        if not self:type_node(node.index, depth + 1) then return false end
        return self:text("]")
    elseif tag == "ParenType" or tag == "ParenthesizedType" then
        if not self:text("(") then return false end
        if not self:type_node(node.inner, depth + 1) then return false end
        return self:text(")")
    elseif tag == "FunctionType" then
        if not self:text("(") then return false end
        local params = node.params or {}
        local limit = math.min(#params, 6)
        for idx = 1, limit do
            local p = params[idx]
            if idx > 1 and not self:text(", ") then return false end
            if p.rest and not self:text("...") then return false end
            if not self:ident(p.name or ("arg" .. tostring(idx)), 24) then return false end
            if p.optional and not self:text("?") then return false end
            if p.type_ann then
                if not self:text(": ") then return false end
                if not self:type_node(p.type_ann, depth + 1) then return false end
            end
        end
        if #params > limit and not self:text(", ...") then return false end
        if not self:text(") => ") then return false end
        if node.return_type then return self:type_node(node.return_type, depth + 1) end
        return self:text("void")
    elseif tag == "TupleType" then
        local items = node.elements or node.items or {}
        if not self:text("[") then return false end
        local limit = math.min(#items, 4)
        for idx = 1, limit do
            if idx > 1 and not self:text(", ") then return false end
            if not self:type_node(items[idx], depth + 1) then return false end
        end
        if #items > limit and not self:text(", ...") then return false end
        return self:text("]")
    elseif tag == "TypeofType" then
        if not self:text("typeof ") then return false end
        local parts = node.parts or {}
        local limit = math.min(#parts, 6)
        for idx = 1, limit do
            if idx > 1 and not self:text(".") then return false end
            if not self:ident(parts[idx], MAX_ORIGIN_LIT_BYTES) then return false end
        end
        return true
    elseif tag == "TemplateLiteralType" then
        return self:ident(node.raw or "`...`", MAX_ORIGIN_LIT_BYTES)
    elseif tag == "ObjectType" then
        return self:text("{ ... }")
    end
    return self:text("unknown")
end

function OriginBuf:params(params)
    local count = 0
    for _, p in ipairs(params or {}) do
        if not p.is_this then
            count = count + 1
            if count > 8 then
                if count > 1 then self:text(", ") end
                return self:text("...")
            end
            if count > 1 and not self:text(", ") then return false end
            if p.rest and not self:text("...") then return false end
            if not self:ident(p.name or ("arg" .. tostring(count)), 28) then return false end
            if p.optional and not self:text("?") then return false end
            if p.type_ann then
                if not self:text(": ") then return false end
                if not self:type_node(p.type_ann, 0) then return false end
            end
        end
    end
    return not self.truncated
end

function OriginBuf:root_spec(root_spec)
    if type(root_spec) ~= "table" then return false end
    if root_spec.mode == "global" or root_spec.mode == "roots" then
        if not self:text(root_spec.mode == "global" and "globalThis." or "roots.") then return false end
        local segs = root_spec.segments or {}
        local limit = math.min(#segs, 8)
        for idx = 1, limit do
            if idx > 1 and not self:text(".") then return false end
            if not self:ident(segs[idx], MAX_ORIGIN_IDENT_BYTES) then return false end
        end
        if #segs > limit then self:text(". ...") end
        return not self.truncated
    elseif root_spec.mode == "import" then
        if not self:ident(root_spec.specifier, MAX_ORIGIN_IDENT_BYTES) then return false end
        local segs = root_spec.segments
        if type(segs) == "table" and #segs > 0 then
            if not self:text("#") then return false end
            local limit = math.min(#segs, 8)
            for idx = 1, limit do
                if idx > 1 and not self:text(".") then return false end
                if not self:ident(segs[idx], MAX_ORIGIN_IDENT_BYTES) then return false end
            end
            if #segs > limit then self:text(". ...") end
        end
        return not self.truncated
    end
    return false
end

function OriginBuf:finish()
    if self.used == 0 then return nil end
    return table.concat(self.out)
end

-- Memoize relative POSIX path ONCE per `(target_fs, owner_file)` so all origins in a
-- file share the single borrowed machine-readable path without per-member duplication (`PG-2`).
local function memo_rel_path(target_fs, owner_file)
    local file = owner_file.path or "<unknown>"
    if not (target_fs and target_fs.titan_path) then return file end
    local cache = target_fs.rel_path_cache
    if cache then
        local hit = cache[owner_file]
        if hit ~= nil then return hit end
        local rel = relative_posix_path(target_fs.titan_path, file)
        cache[owner_file] = rel
        return rel
    end
    return relative_posix_path(target_fs.titan_path, file)
end

-- Build structured `.d.ts` source-origin metadata under ONE provenance budget owner (`PG-2`).
-- `write_sig(buf)` and optional `write_via(buf)` write fragments directly into bounded buffers;
-- full unclipped `file`/`rel_path` + integer `line`/`col`/`end_col` are borrowed and streamed at emit time.
local function build_origin(target_fs, owner_file, loc_node, write_sig, write_via)
    if not owner_file then return nil end
    local file = owner_file.path or (loc_node and loc_node.file) or "<unknown>"
    local line = (loc_node and loc_node.line) or 1
    local col = (loc_node and loc_node.col) or 1
    local end_col = nil
    if loc_node and loc_node.pos and loc_node.end_pos and loc_node.end_pos >= loc_node.pos then
        end_col = col + (loc_node.end_pos - loc_node.pos) + 1
    end
    local rel_path = memo_rel_path(target_fs, owner_file)
    local ts_sig = nil
    if type(write_sig) == "function" then
        local sb = new_origin_buf(MAX_ORIGIN_SIG_BYTES)
        write_sig(sb)
        ts_sig = sb:finish()
    end
    local via = nil
    if type(write_via) == "function" then
        local vb = new_origin_buf(MAX_ORIGIN_VIA_BYTES)
        write_via(vb)
        via = vb:finish()
    end
    if target_fs and target_fs._stats then
        target_fs._stats.origin_builds = (target_fs._stats.origin_builds or 0) + 1
        target_fs._stats.origin_sig_bytes = (target_fs._stats.origin_sig_bytes or 0) + (ts_sig and #ts_sig or 0)
        target_fs._stats.origin_via_bytes = (target_fs._stats.origin_via_bytes or 0) + (via and #via or 0)
    end
    return {
        file = file,
        rel_path = rel_path,
        line = line,
        col = col,
        end_col = end_col,
        ts_sig = ts_sig,
        via = via,
    }
end

-- Memoize immutable member origins per `(target_fs, member_ast, variant_key)` so
-- flattening inherited base interfaces across many subclasses builds each source
-- member's provenance at most once (`PG-2`).
local function memo_member_origin(target_fs, member, variant_key, owner_file, loc_node, write_sig, write_via)
    local cache = target_fs and target_fs.member_origin_cache
    if cache and member then
        local by_variant = cache[member]
        if by_variant and by_variant[variant_key] ~= nil then
            return by_variant[variant_key]
        end
        local origin = build_origin(target_fs, owner_file, loc_node, write_sig, write_via)
        if not by_variant then
            by_variant = {}
            cache[member] = by_variant
        end
        by_variant[variant_key] = origin
        return origin
    end
    return build_origin(target_fs, owner_file, loc_node, write_sig, write_via)
end

local function make_root_origin(fs, sym, ann, root_spec, has_explicit_root)
    return build_origin(fs, sym.owner_file, sym.decl.name_loc or sym.loc,
        function(b)
            b:text("declare ")
            b:text(sym.var_kind or "const")
            b:text(" ")
            b:ident(sym.ts_name)
            b:text(": ")
            b:type_node(sym.decl.type_ann, 0)
        end,
        function(b)
            if type(root_spec) == "table" and (root_spec.mode == "global" or root_spec.mode == "roots" or root_spec.mode == "import") then
                if has_explicit_root then
                    b:text("reads root `")
                    b:root_spec(root_spec)
                    b:text("` via `@titan-root`")
                elseif root_spec.mode == "import" then
                    b:text("reads imported binding `")
                    b:root_spec(root_spec)
                    b:text("`")
                else
                    b:text("reads root `")
                    b:root_spec(root_spec)
                    b:text("`")
                end
            end
            if ann.rename then
                b:sep_via()
                b:text("renamed via `@titan-rename`")
            end
        end)
end

local function trim(s)
    return (s:gsub("^%s+", ""):gsub("%s+$", ""))
end

local function split_ws(s)
    local out = {}
    for tok in s:gmatch("%S+") do
        out[#out + 1] = tok
    end
    return out
end

local function diag_key(d)
    return string.format("%s:%d:%d:%s", d.path or "", d.line or 0, d.col or 0, d.message or "")
end

local function add_diag(project, file_state, loc, message)
    if file_state then
        file_state.has_errors = true
    end
    if #project.diagnostics >= project.max_diagnostics then
        return
    end
    local path = (loc and loc.file) or (file_state and file_state.path) or "<unknown>"
    local d = {
        path = path,
        line = (loc and loc.line) or 1,
        col = (loc and loc.col) or 1,
        severity = "error",
        message = message,
    }
    local k = diag_key(d)
    if project.diag_seen[k] then
        return
    end
    project.diag_seen[k] = true
    project.diagnostics[#project.diagnostics + 1] = d
end

local function count_emitted_decl(project, file_state, loc, delta)
    project.stats.emitted_decls = project.stats.emitted_decls + (delta or 1)
    if project.stats.emitted_decls > project.max_total_emitted_decls then
        if file_state then
            file_state.has_errors = true
        end
        if not project.decl_budget_exceeded then
            project.decl_budget_exceeded = true
            add_diag(project, file_state, loc,
                "generated declaration count exceeds maximum (" .. tostring(project.max_total_emitted_decls) .. ")")
        end
        return false
    end
    return true
end

local function ensure_doc(doc)
    if type(doc) ~= "table" then return nil end
    if doc.tags ~= nil then return doc end
    if type(doc.raw) == "string" then
        return jsdoc.parse(doc.raw, doc.loc)
    end
    return doc
end

local function copy_caps_sorted(caps_set)
    if not caps_set then return nil end
    local list = sorted_keys(caps_set)
    if #list == 0 then return nil end
    return list
end

local function caps_equal(a, b)
    local la = a or {}
    local lb = b or {}
    if #la ~= #lb then return false end
    for i = 1, #la do
        if la[i] ~= lb[i] then return false end
    end
    return true
end

local function arg_brand_spec_equal(a, b)
    if a == b then return true end
    local ta, tb = type(a), type(b)
    local la = (ta == "string") and { a } or (ta == "table" and a.anyOf or {})
    local lb = (tb == "string") and { b } or (tb == "table" and b.anyOf or {})
    local na = (ta == "table") and (a.nullable == true) or false
    local nb = (tb == "table") and (b.nullable == true) or false
    local oa = (ta == "table") and (a.optional == true) or false
    local ob = (tb == "table") and (b.optional == true) or false
    if na ~= nb or oa ~= ob then return false end
    return caps_equal(la, lb)
end

local function pos_map_equal(a, b, is_brand_map)
    if a == nil and b == nil then return true end
    if a == nil or b == nil then return false end
    local ka, kb = sorted_keys(a), sorted_keys(b)
    if #ka ~= #kb then return false end
    for i = 1, #ka do
        if ka[i] ~= kb[i] then return false end
        local va, vb = a[ka[i]], b[kb[i]]
        if is_brand_map then
            if not arg_brand_spec_equal(va, vb) then return false end
        elseif type(va) == "table" and type(vb) == "table" then
            if not caps_equal(va, vb) then return false end
        elseif va ~= vb then
            return false
        end
    end
    return true
end

local function policy_equal(a, b)
    if a == nil and b == nil then return true end
    if a == nil or b == nil then return false end
    return caps_equal(a.returnCaps, b.returnCaps)
        and a.resultBrand == b.resultBrand
        and (a.callableReturn == true) == (b.callableReturn == true)
        and (a.passableFnReturn == true) == (b.passableFnReturn == true)
        and (a.opaqueReturn == true) == (b.opaqueReturn == true)
        and (a.declassifyReturn == true) == (b.declassifyReturn == true)
        and (a.acceptsOpaque == true) == (b.acceptsOpaque == true)
        and (a.own == true) == (b.own == true)
        and (a.createOwn == true) == (b.createOwn == true)
        and (a.accessor == true) == (b.accessor == true)
        and (a.optional == true) == (b.optional == true)
        and (a.ownership or "detachable") == (b.ownership or "detachable")
        and a.signalArg == b.signalArg
        and (a.signalProp or "signal") == (b.signalProp or "signal")
        and policy_equal(a.awaitPolicy, b.awaitPolicy)
        and pos_map_equal(a.argBrands, b.argBrands, true)
        and pos_map_equal(a.argCaps, b.argCaps, false)
end

local function policy_is_empty(p)
    if not p then return true end
    return (not p.returnCaps or #p.returnCaps == 0)
        and p.resultBrand == nil
        and not p.callableReturn
        and not p.passableFnReturn
        and not p.opaqueReturn
        and not p.declassifyReturn
        and not p.acceptsOpaque
        and not p.own
        and not p.createOwn
        and not p.accessor
        and not p.optional
        and p.awaitPolicy == nil
        and p.argBrands == nil
        and p.argCaps == nil
        and p.ownership == nil
        and p.signalArg == nil
        and p.signalProp == nil
end

-- Central validation of all result/value sink TypeIRs (`W2-C4`) so unsupported kinds
-- (`literal_const`, `null_only`, nested `Promise<Promise<T>>`, `options`, `callback`)
-- always produce isolated located diagnostics instead of crashing in `emit_titan`.
local VALID_RESULT_KINDS = {
    boolean = true,
    number = true,
    safe_int = true,
    bigint = true,
    string = true,
    bytes = true,
    string_literal_union = true,
    wrapper = true,
    raw_handle = true,
    opaque_handle = true,
}

local function validate_result_type(project, fs, loc, ret_ir, label, allow_void, allow_promise, allow_nullable_promise)
    if not ret_ir then return false end
    local k = ret_ir.kind
    if k == "void" then
        if allow_void then
            return true
        end
        add_diag(project, fs, loc, label .. " cannot have type 'void' or 'undefined'")
        return false
    elseif k == "promise" then
        if not allow_promise then
            add_diag(project, fs, loc, label .. " cannot have nested or unsupported Promise<T> type")
            return false
        end
        if not allow_nullable_promise and (ret_ir.nullable or ret_ir.has_undefined) then
            add_diag(project, fs, loc, label .. " cannot return a nullable Promise<T> (return Promise<T | null> instead)")
            return false
        end
        return validate_result_type(project, fs, loc, ret_ir.inner, label .. " Promise inner type", true, false, false)
    elseif k == "literal_const" then
        add_diag(project, fs, loc,
            label .. " cannot have singleton literal type; use 'string', 'number', 'boolean', or a closed string-literal union")
        return false
    elseif k == "null_only" then
        add_diag(project, fs, loc, label .. " cannot have 'null' type; use 'T | null' or 'void'")
        return false
    elseif k == "options" then
        add_diag(project, fs, loc,
            label .. " cannot have outbound-only options type '" .. tostring(ret_ir.sym and ret_ir.sym.ts_name or "options") .. "'")
        return false
    elseif k == "callback" then
        add_diag(project, fs, loc, label .. " cannot have callback function type")
        return false
    elseif VALID_RESULT_KINDS[k] then
        return true
    else
        add_diag(project, fs, loc, label .. " has unsupported result type '" .. tostring(k) .. "'")
        return false
    end
end

-- Parse a validated `@titan-root` path expression.
local function parse_root_path(project, file_state, raw_path, loc, import_aliases)
    local path_str = trim(raw_path or "")
    if path_str == "" then
        add_diag(project, file_state, loc, "@titan-root requires a non-empty identifier or dotted path")
        return nil
    end
    if path_str:sub(1, 1) == "." or path_str:sub(-1) == "." or path_str:find("..", 1, true) then
        add_diag(project, file_state, loc, "@titan-root path '" .. path_str .. "' has invalid dot placement")
        return nil
    end
    local segs = {}
    for seg in path_str:gmatch("[^.]+") do
        segs[#segs + 1] = seg
    end
    if #segs == 0 or table.concat(segs, ".") ~= path_str then
        add_diag(project, file_state, loc, "@titan-root path '" .. path_str .. "' is malformed")
        return nil
    end
    if #segs > lower.MAX_ROOT_PATH_DEPTH then
        add_diag(project, file_state, loc,
            "@titan-root path '" .. path_str .. "' exceeds maximum depth (" .. tostring(lower.MAX_ROOT_PATH_DEPTH) .. ")")
        return nil
    end
    for _, seg in ipairs(segs) do
        if not seg:match("^[A-Za-z_][A-Za-z0-9_]*$") then
            add_diag(project, file_state, loc,
                "@titan-root segment '" .. seg .. "' must be a plain ASCII identifier (arbitrary JS expressions are forbidden)")
            return nil
        end
        if FORBIDDEN_ROOT_SEGS[seg] then
            add_diag(project, file_state, loc,
                "@titan-root segment '" .. seg .. "' is forbidden")
            return nil
        end
    end
    if #segs == 1 then
        if segs[1] == "globalThis" then
            add_diag(project, file_state, loc, "@titan-root cannot target 'globalThis' directly")
            return nil
        end
        if segs[1] == "roots" then
            add_diag(project, file_state, loc, "@titan-root 'roots' requires a property segment (e.g. roots.canvas)")
            return nil
        end
        return {
            mode = "roots",
            segments = { segs[1] },
            label = "roots." .. segs[1],
        }
    end
    local head = segs[1]
    local rest = {}
    for i = 2, #segs do
        rest[#rest + 1] = segs[i]
    end
    if head == "roots" then
        return {
            mode = "roots",
            segments = rest,
            label = "roots." .. table.concat(rest, "."),
        }
    elseif head == "globalThis" then
        return {
            mode = "global",
            segments = rest,
            label = "globalThis." .. table.concat(rest, "."),
        }
    elseif import_aliases and import_aliases[head] then
        return {
            mode = "import",
            import_alias = head,
            specifier = import_aliases[head].specifier,
            segments = rest,
            label = head .. "." .. table.concat(rest, "."),
        }
    else
        add_diag(project, file_state, loc,
            "@titan-root head '" .. head .. "' must be 'roots', 'globalThis', or a declared 'import * as " .. head .. "' alias")
        return nil
    end
end

-- Extract structured `@titan-*` annotations from a parsed `Doc`.
-- `kind` is one of: "interface", "class", "namespace", "function", "var",
-- "type_alias", "enum", "method", "property", "getter", "setter", "constructor", "param".
local function parse_annotations(project, file_state, raw_doc, kind, node_loc, import_aliases)
    local doc = ensure_doc(raw_doc)
    local ann = {
        doc = doc,
        rename = nil,
        rename_loc = nil,
        sync = false,
        sync_loc = nil,
        async_callback = false,
        async_callback_loc = nil,
        retained = false,
        retained_loc = nil,
        signal = nil,
        caps = nil,
        caps_loc = nil,
        param_caps = nil,
        opaque = false,
        opaque_loc = nil,
        accepts_opaque = false,
        accepts_opaque_loc = nil,
        callable_return = false,
        callable_return_loc = nil,
        own = false,
        own_loc = nil,
        accessor = false,
        accessor_loc = nil,
        nominal = false,
        nominal_loc = nil,
        options = false,
        options_loc = nil,
        path = nil,
        root = nil,
        root_loc = nil,
        binding = nil,
        binding_loc = nil,
        module_spec = nil,
        module_loc = nil,
    }
    if not doc or not doc.tags then
        return ann
    end

    local is_type_decl = (kind == "interface" or kind == "class" or kind == "type_alias" or kind == "enum")

    for _, tag in ipairs(doc.tags) do
        local name = tag.name or ""
        local val = trim(tag.value or "")
        local tloc = tag.loc or node_loc

        if name == "titan-rename" then
            if ann.rename ~= nil then
                add_diag(project, file_state, tloc, "duplicate @titan-rename annotation")
            else
                local toks = split_ws(val)
                if #toks ~= 1 then
                    add_diag(project, file_state, tloc, "@titan-rename requires a single Titan identifier")
                else
                    local ok, err = naming.validate_rename(toks[1], is_type_decl and "type" or nil)
                    if not ok then
                        add_diag(project, file_state, tloc, "@titan-rename '" .. toks[1] .. "': " .. tostring(err))
                    else
                        ann.rename = toks[1]
                        ann.rename_loc = tloc
                    end
                end
            end

        elseif name == "titan-sync" then
            if kind ~= "param" and kind ~= "type_alias" then
                add_diag(project, file_state, tloc, "@titan-sync is only valid on callback parameters or callback type aliases")
            elseif val ~= "" then
                add_diag(project, file_state, tloc, "@titan-sync takes no arguments")
            else
                ann.sync = true
                ann.sync_loc = tloc
            end

        elseif name == "titan-async-callback" then
            if kind ~= "param" and kind ~= "type_alias" then
                add_diag(project, file_state, tloc, "@titan-async-callback is only valid on callback parameters of custom 'declare function' bindings")
            elseif val ~= "" then
                add_diag(project, file_state, tloc, "@titan-async-callback takes no arguments")
            else
                ann.async_callback = true
                ann.async_callback_loc = tloc
            end

        elseif name == "titan-retained" then
            if kind ~= "method" and kind ~= "function" then
                add_diag(project, file_state, tloc, "@titan-retained is only valid on Promise-returning methods or 'declare function' declarations")
            elseif val ~= "" then
                add_diag(project, file_state, tloc, "@titan-retained takes no arguments")
            else
                ann.retained = true
                ann.retained_loc = tloc
            end

        elseif name == "titan-signal" then
            if kind ~= "method" and kind ~= "function" then
                add_diag(project, file_state, tloc, "@titan-signal is only valid on Promise-returning methods or 'declare function' declarations")
            elseif ann.signal ~= nil then
                add_diag(project, file_state, tloc, "duplicate @titan-signal annotation")
            else
                local toks = split_ws(val)
                if #toks < 1 or #toks > 2 then
                    add_diag(project, file_state, tloc, "@titan-signal requires '<paramName> [propName]'")
                else
                    local prop = toks[2] or "signal"
                    if FORBIDDEN_MEMBERS[prop] or prop == "" then
                        add_diag(project, file_state, tloc, "@titan-signal property name '" .. prop .. "' is forbidden")
                    else
                        ann.signal = { param = toks[1], prop = prop, loc = tloc }
                    end
                end
            end

        elseif name == "titan-caps" then
            local toks = split_ws(val)
            if #toks == 0 then
                add_diag(project, file_state, tloc, "@titan-caps requires one or more capability names")
            else
                ann.caps = ann.caps or {}
                ann.caps_loc = ann.caps_loc or tloc
                for _, cap in ipairs(toks) do
                    if not VALID_CAPS[cap] then
                        add_diag(project, file_state, tloc,
                            "unknown or disallowed capability '" .. cap .. "' in @titan-caps (valid: bufferRead, bufferWrite, domObserve, domPrevent, domExtract, construct, await)")
                    else
                        ann.caps[cap] = true
                    end
                end
            end

        elseif name == "titan-param-caps" then
            local toks = split_ws(val)
            if #toks < 2 then
                add_diag(project, file_state, tloc, "@titan-param-caps requires '<paramName> <cap...>'")
            else
                local pname = toks[1]
                ann.param_caps = ann.param_caps or {}
                ann.param_caps[pname] = ann.param_caps[pname] or { caps = {}, loc = tloc }
                for i = 2, #toks do
                    local cap = toks[i]
                    if not VALID_CAPS[cap] then
                        add_diag(project, file_state, tloc,
                            "unknown or disallowed capability '" .. cap .. "' in @titan-param-caps")
                    else
                        ann.param_caps[pname].caps[cap] = true
                    end
                end
            end

        elseif name == "titan-opaque" then
            if val ~= "" then
                add_diag(project, file_state, tloc, "@titan-opaque takes no arguments")
            else
                ann.opaque = true
                ann.opaque_loc = tloc
            end

        elseif name == "titan-accepts-opaque" then
            if kind ~= "function" and kind ~= "param" then
                add_diag(project, file_state, tloc,
                    "@titan-accepts-opaque is only valid on top-level custom 'declare function' bindings (not brand methods)")
            elseif val ~= "" then
                add_diag(project, file_state, tloc, "@titan-accepts-opaque takes no arguments")
            else
                ann.accepts_opaque = true
                ann.accepts_opaque_loc = tloc
            end

        elseif name == "titan-callable-return" then
            if val ~= "" then
                add_diag(project, file_state, tloc, "@titan-callable-return takes no arguments")
            else
                ann.callable_return = true
                ann.callable_return_loc = tloc
            end

        elseif name == "titan-own" then
            if kind ~= "method" and kind ~= "property" and kind ~= "setter" then
                add_diag(project, file_state, tloc, "@titan-own is only valid on class/interface methods or mutable properties")
            elseif val ~= "" then
                add_diag(project, file_state, tloc, "@titan-own takes no arguments")
            else
                ann.own = true
                ann.own_loc = tloc
            end

        elseif name == "titan-accessor" then
            if kind ~= "property" and kind ~= "getter" and kind ~= "setter" then
                add_diag(project, file_state, tloc, "@titan-accessor is only valid on properties, getters, or setters")
            elseif val ~= "" then
                add_diag(project, file_state, tloc, "@titan-accessor takes no arguments")
            else
                ann.accessor = true
                ann.accessor_loc = tloc
            end

        elseif name == "titan-nominal" then
            if kind ~= "interface" then
                add_diag(project, file_state, tloc, "@titan-nominal is only valid on an 'interface' declaration")
            elseif val ~= "" then
                add_diag(project, file_state, tloc, "@titan-nominal takes no arguments")
            else
                ann.nominal = true
                ann.nominal_loc = tloc
            end

        elseif name == "titan-options" then
            if kind ~= "interface" then
                add_diag(project, file_state, tloc, "@titan-options is only valid on an 'interface' declaration")
            elseif val ~= "" then
                add_diag(project, file_state, tloc, "@titan-options takes no arguments")
            else
                ann.options = true
                ann.options_loc = tloc
            end

        elseif name == "titan-path" then
            if kind ~= "method" and kind ~= "property" and kind ~= "getter" and kind ~= "setter" then
                add_diag(project, file_state, tloc, "@titan-path is only valid on interface/class methods, properties, getters, or setters")
            elseif ann.path ~= nil then
                add_diag(project, file_state, tloc, "duplicate @titan-path annotation")
            else
                local toks = split_ws(val)
                if #toks ~= 2 or (toks[1] ~= "get" and toks[1] ~= "set" and toks[1] ~= "call") then
                    add_diag(project, file_state, tloc,
                        "@titan-path requires an explicit mode token ('get', 'set', or 'call') and a 1-hop path '<prop>.<member>', e.g. '@titan-path set style.cssText'")
                else
                    local hop1, hop2, extra = toks[2]:match("^([^.]+)%.([^.]+)(.*)$")
                    if not hop1 or not hop2 or extra ~= "" then
                        add_diag(project, file_state, tloc,
                            "@titan-path target '" .. toks[2] .. "' must be an exact 1-hop path '<prop>.<member>'")
                    elseif FORBIDDEN_MEMBERS[hop1] or FORBIDDEN_MEMBERS[hop2] then
                        add_diag(project, file_state, tloc,
                            "@titan-path target '" .. toks[2] .. "' uses a forbidden property name")
                    else
                        ann.path = { mode = toks[1], prop = hop1, member = hop2, loc = tloc }
                    end
                end
            end

        elseif name == "titan-root" then
            if kind ~= "var" and kind ~= "class" and kind ~= "interface" then
                add_diag(project, file_state, tloc, "@titan-root is only valid on 'declare const'/'var', 'declare class', or singleton 'interface' declarations")
            elseif ann.root ~= nil then
                add_diag(project, file_state, tloc, "duplicate @titan-root annotation")
            else
                ann.root = parse_root_path(project, file_state, val, tloc, import_aliases)
                ann.root_loc = tloc
            end

        elseif name == "titan-binding" then
            if kind ~= "function" then
                add_diag(project, file_state, tloc, "@titan-binding is only valid on top-level 'declare function' declarations")
            elseif ann.binding ~= nil then
                add_diag(project, file_state, tloc, "duplicate @titan-binding annotation")
            else
                local key = val
                -- Strip optional matching quotes around binding key
                local q1, q2 = key:sub(1, 1), key:sub(-1)
                if #key >= 2 and ((q1 == '"' and q2 == '"') or (q1 == "'" and q2 == "'")) then
                    key = key:sub(2, -2)
                end
                if key == "" or key:find("\0", 1, true) then
                    add_diag(project, file_state, tloc, "@titan-binding requires a non-empty key without NUL bytes")
                elseif key:sub(1, 6) == "titan:" then
                    add_diag(project, file_state, tloc, "@titan-binding key '" .. key .. "' uses reserved 'titan:' prefix")
                else
                    ann.binding = key
                    ann.binding_loc = tloc
                end
            end

        elseif name == "titan-module" then
            if kind ~= "namespace" then
                add_diag(project, file_state, tloc, "@titan-module is only valid on 'declare namespace'")
            elseif ann.module_spec ~= nil then
                add_diag(project, file_state, tloc, "duplicate @titan-module annotation")
            else
                local spec = val
                local q1, q2 = spec:sub(1, 1), spec:sub(-1)
                if #spec >= 2 and ((q1 == '"' and q2 == '"') or (q1 == "'" and q2 == "'")) then
                    spec = spec:sub(2, -2)
                end
                local ok_spec, spec_err = naming.is_valid_bare_specifier(spec)
                if not ok_spec then
                    add_diag(project, file_state, tloc, "@titan-module: " .. tostring(spec_err))
                else
                    ann.module_spec = spec
                    ann.module_loc = tloc
                end
            end
        elseif name:sub(1, 6) == "titan-" then
            -- Fallback if an unparsed unknown @titan-* tag reaches lower.lua directly.
            add_diag(project, file_state, tloc, "unknown annotation '@" .. name .. "'")
        end
    end

    if ann.nominal and ann.options then
        add_diag(project, file_state, ann.options_loc or node_loc,
            "@titan-nominal and @titan-options cannot be combined on the same interface")
    end
    if ann.sync and ann.async_callback then
        add_diag(project, file_state, ann.async_callback_loc or node_loc,
            "@titan-sync and @titan-async-callback cannot be combined")
    end
    if ann.opaque and (ann.caps ~= nil or ann.callable_return) then
        add_diag(project, file_state, ann.opaque_loc or node_loc,
            "@titan-opaque cannot be combined with @titan-caps or @titan-callable-return")
    end
    return ann
end

local function make_snake(project, file_state, ident, loc, allow_keyword_error, context_label)
    local snake, err = naming.to_snake_case(ident, project.stats)
    if not snake then
        add_diag(project, file_state, loc, tostring(err))
        return nil
    end
    if allow_keyword_error and naming.is_keyword(snake) then
        local hint = context_label == "property" and ("get_" .. snake) or (snake .. "_")
        add_diag(project, file_state, loc,
            string.format("%s '%s' maps to Titan keyword '%s'; add /** @titan-rename %s */",
                context_label or "declaration", ident, snake, hint))
        return nil
    end
    if snake:sub(1, 6) == "__dts_" then
        add_diag(project, file_state, loc,
            string.format("%s '%s' uses reserved '__dts_' prefix; add /** @titan-rename <name> */",
                context_label or "declaration", ident))
        return nil
    end
    return snake
end

local function resolve_decl_name(project, file_state, js_name, ann, loc, is_type, context_label)
    if ann and ann.rename then
        return ann.rename
    end
    if is_type then
        if js_name:find("$", 1, true) then
            add_diag(project, file_state, loc,
                "identifier '" .. js_name .. "' contains '$', which is invalid in Titan; add /** @titan-rename <name> */")
            return nil
        end
        if not naming.is_valid_ident(js_name) then
            add_diag(project, file_state, loc,
                "type name '" .. js_name .. "' is not a valid Titan identifier; add /** @titan-rename <name> */")
            return nil
        end
        if naming.is_keyword(js_name) or naming.is_primitive_type(js_name) or js_name == "self" or js_name:sub(1, 6) == "__dts_" then
            add_diag(project, file_state, loc,
                "type name '" .. js_name .. "' conflicts with a reserved Titan name; add /** @titan-rename <name> */")
            return nil
        end
        return js_name
    end
    return make_snake(project, file_state, js_name, loc, true, context_label)
end

-- Helper to register a declaration in a `naming.new_scope()` and report any collision.
local function declare_in_scope(project, file_state, scope, name, loc, kind)
    if not name then return false end
    local ok, diag = scope:declare(name, loc, kind)
    if not ok then
        if type(diag) == "table" and diag.message then
            add_diag(project, file_state, loc, diag.message)
        else
            add_diag(project, file_state, loc,
                "Titan name '" .. name .. "' collides with an earlier or reserved declaration (use /** @titan-rename <name> */ to disambiguate)")
        end
        return false
    end
    return true
end

-- Unwrap parentheses on a TypeNode.
local function unwrap_paren(tnode)
    local cur = tnode
    local depth = 0
    while type(cur) == "table" and cur.tag == "ParenType" and depth < 64 do
        cur = cur.inner
        depth = depth + 1
    end
    return cur
end

-- Collect all referenced type names from an AST TypeNode (for usage analysis & auto-options).
local function mark_type_usage(tnode, pos_kind, usage_map, ns_prefix)
    if type(tnode) ~= "table" then return end
    local tag = tnode.tag
    if tag == "ParenType" or tag == "ReadonlyType" or tag == "ArrayType" then
        mark_type_usage(tnode.inner or tnode.elem, pos_kind, usage_map, ns_prefix)
    elseif tag == "UnionType" or tag == "IntersectionType" then
        for _, arm in ipairs(tnode.arms or {}) do
            mark_type_usage(arm, pos_kind, usage_map, ns_prefix)
        end
    elseif tag == "RefType" then
        local qname = table.concat(tnode.parts or {}, ".")
        local key = qname
        if ns_prefix and #tnode.parts == 1 then
            local qualified = ns_prefix .. "." .. qname
            usage_map[qualified] = usage_map[qualified] or { param = false, non_param = false }
            if pos_kind == "param" then
                usage_map[qualified].param = true
            else
                usage_map[qualified].non_param = true
            end
        end
        usage_map[key] = usage_map[key] or { param = false, non_param = false }
        if pos_kind == "param" then
            usage_map[key].param = true
        else
            usage_map[key].non_param = true
        end
        for _, targ in ipairs(tnode.type_args or {}) do
            mark_type_usage(targ, "non_param", usage_map, ns_prefix)
        end
    elseif tag == "FunctionType" then
        for _, p in ipairs(tnode.params or {}) do
            mark_type_usage(p.type_ann, "non_param", usage_map, ns_prefix)
        end
        mark_type_usage(tnode.return_type, "non_param", usage_map, ns_prefix)
    end
end

-- Check if an interface contains any non-PropertySig members or function-typed fields.
local function interface_is_pure_data(decl)
    local members = decl.members or {}
    if #members == 0 then return false end
    for _, m in ipairs(members) do
        if m.tag ~= "PropertySig" or m.static then
            return false
        end
        local t = unwrap_paren(m.type_ann)
        if t and t.tag == "FunctionType" then
            return false
        end
    end
    return true
end

-- Lower an entire planned project of `.d.ts` files.
function lower.lower_project(plan_entries, asts, options)
    options = options or {}
    local stats = options.stats or {
        total_bytes = 0,
        lex_steps = 0,
        parse_steps = 0,
        naming_steps = 0,
        lower_steps = 0,
        emitted_decls = 0,
    }
    stats.lower_steps = stats.lower_steps or 0
    stats.naming_steps = stats.naming_steps or 0
    stats.emitted_decls = stats.emitted_decls or 0
    stats.lit_values_copied = stats.lit_values_copied or 0
    stats.origin_builds = stats.origin_builds or 0
    stats.origin_sig_bytes = stats.origin_sig_bytes or 0
    stats.origin_via_bytes = stats.origin_via_bytes or 0
    local project = {
        files = {},
        file_by_mod = {},
        symbols = {},        -- [ts_qname] = symbol record
        diagnostics = {},
        diag_seen = {},
        max_diagnostics = options.max_diagnostics or lower.MAX_DIAGNOSTICS,
        max_total_emitted_decls = options.max_total_emitted_decls or lower.MAX_TOTAL_EMITTED_DECLS,
        max_inheritance_depth = options.max_inheritance_depth or lower.MAX_INHERITANCE_DEPTH,
        max_flattened_members = options.max_flattened_members or lower.MAX_FLATTENED_MEMBERS_PER_TYPE,
        decl_budget_exceeded = false,
        stats = stats,
        lit_union_cache = {},
    }
    -- Build per-file states and copy parser diagnostics.
    for i, entry in ipairs(plan_entries) do
        local ast = asts[i] or { file = entry.path, decls = {}, imports = {}, diagnostics = {}, stats = {} }
        local fs = {
            index = i,
            path = entry.path,
            modname = entry.modname,
            mod_id = encode_mod_id(entry.modname),
            titan_path = entry.titan_path,
            js_path = entry.js_path,
            ast = ast,
            has_errors = false,
            import_aliases = {},    -- [ts_alias] = { specifier, loc }
            js_import_by_spec = {}, -- [specifier] = { alias = "__dts_imp_N", specifier }
            js_imports = {},        -- sorted array
            ext_mods = {},          -- [other_modname] = true (final emitted Titan imports)
            lexical_ext_mods = {},  -- [other_modname] = true (lexical deps for failure isolation)
            ext_mod_alias = {},     -- [other_modname] = "__dts_mod_N"
            ext_imports = {},       -- sorted array { alias, modname }
            all_dep_mods = {},      -- sorted union of emitted + lexical deps
            deps_failed = {},       -- deduplicate dep-failed messages
            module_scope = naming.new_scope(),
            decls_flat = {},        -- normalized top-level & namespace decl items
            local_symbols = {},     -- symbols owned by this file (in declaration order)
            lit_checks = {},        -- deduplicated string literal union checks
            lit_check_by_key = {},
            callbacks = {},         -- shared thunks & sync factories
            thunk_by_sig = {},
            callback_factory_by_alias = {},
            sync_factory_names = {},
            promise_wrappers = {},
            promise_wrapper_by_key = {},
            -- Manifest accumulation for this file
            brands_by_key = {},
            brands_order = {},
            binding_caps = {},
            binding_policies = {},
            bindings_async = {},
            custom_binding_modes = {},
            generated_bindings = {},
            generated_binding_keys = {},
            generated_binding_locs = {},
            generated_binding_by_key = {},
            requested_roots = {},
            requested_global_anchors = {},
            required_custom_bindings = {},
            member_origin_cache = {},
            rel_path_cache = {},
            _stats = stats,
            required_custom_binding_locs = {},
            -- IR outputs
            constants = {},
            options_records = {},
            wrappers = {},
            roots = {},
            custom_functions = {},
            needs_browser = false,
            needs_async = false,
        }
        project.files[i] = fs
        project.file_by_mod[entry.modname] = fs

        if ast.failed then
            fs.has_errors = true
        end
        if ast.diagnostics and #ast.diagnostics > 0 then
            for _, d in ipairs(ast.diagnostics) do
                add_diag(project, fs, { file = d.path or entry.path, line = d.line, col = d.col }, d.message)
            end
        end
    end

    -- Helper: register a JS module import specifier on a file.
    -- Returns true if registered/matching, false on conflict (`W2-C12`).
    local function register_js_import(fs, ts_alias, specifier, loc)
        local ok_spec, spec_err = naming.is_valid_bare_specifier(specifier)
        if not ok_spec then
            add_diag(project, fs, loc, tostring(spec_err))
            return false
        end
        if fs.import_aliases[ts_alias] then
            if fs.import_aliases[ts_alias].specifier ~= specifier then
                add_diag(project, fs, loc,
                    "duplicate import alias '" .. ts_alias .. "' (first declared at " ..
                    format_loc(fs.import_aliases[ts_alias].loc) .. ")")
                return false
            end
            return true
        end
        fs.import_aliases[ts_alias] = { specifier = specifier, loc = loc }
        if not fs.js_import_by_spec[specifier] then
            fs.js_import_by_spec[specifier] = { specifier = specifier, alias = nil, ts_aliases = {} }
        end
        local rec = fs.js_import_by_spec[specifier]
        rec.ts_aliases[#rec.ts_aliases + 1] = ts_alias
        return true
    end
    -- Pass 1A: Process file-level imports & collect flattened declarations (handling namespaces).
    local usage_map = {}

    local function register_symbol(fs, ts_qname, sym)
        local existing = project.symbols[ts_qname]
        if existing then
            add_diag(project, fs, sym.loc,
                "declaration '" .. ts_qname .. "' collides with earlier declaration at " .. format_loc(existing.loc))
            if existing.owner_file ~= fs then
                add_diag(project, existing.owner_file, existing.loc,
                    "declaration '" .. ts_qname .. "' collides with declaration at " .. format_loc(sym.loc))
            end
            existing.invalid = true
            sym.invalid = true
            return false
        end
        project.symbols[ts_qname] = sym
        fs.local_symbols[#fs.local_symbols + 1] = sym
        return true
    end

    local function collect_decl_list(fs, decls, ns_prefix, ns_import_alias, ns_import_spec)
        for _, decl in ipairs(decls or {}) do
            local tag = decl.tag
            local loc = loc_or_default(decl.loc, fs.path)

            if tag == "GlobalDecl" then
                add_diag(project, fs, loc,
                    "'declare global' is not supported; declare ambient interfaces and roots at top level")

            elseif tag == "ExportDecl" then
                add_diag(project, fs, loc,
                    "standalone 'export' statements are not supported in .d.ts bindgen; declare types and functions directly")

            elseif tag == "ModuleDecl" then
                add_diag(project, fs, loc,
                    "'declare module \"" .. tostring(decl.specifier or "") .. "\"' is not supported; use 'import * as Alias from \"...\"' with 'declare namespace Alias'")

            elseif tag == "NamespaceDecl" then
                local ann = parse_annotations(project, fs, decl.doc, "namespace", loc, fs.import_aliases)
                local parts = decl.parts or { decl.name }
                local full_ns = ns_prefix and (ns_prefix .. "." .. table.concat(parts, ".")) or table.concat(parts, ".")
                local imp_alias = ns_import_alias
                local imp_spec = ns_import_spec
                local ns_failed = false
                if ann.module_spec then
                    if register_js_import(fs, full_ns, ann.module_spec, ann.module_loc or loc) then
                        imp_alias = full_ns
                        imp_spec = ann.module_spec
                    else
                        -- Fail namespace import binding atomically so descendants never dereference an absent spec (`W2-C12`).
                        imp_alias = nil
                        imp_spec = nil
                        ns_failed = true
                    end
                elseif not imp_alias and #parts == 1 and fs.import_aliases[parts[1]] then
                    imp_alias = parts[1]
                    imp_spec = fs.import_aliases[parts[1]].specifier
                end
                if not ns_prefix then
                    register_symbol(fs, full_ns, {
                        kind = "namespace",
                        ts_name = full_ns,
                        owner_file = fs,
                        loc = loc,
                        import_alias = imp_alias,
                        import_spec = imp_spec,
                        invalid = ns_failed,
                    })
                end
                if not ns_failed then
                    collect_decl_list(fs, decl.decls, full_ns, imp_alias, imp_spec)
                end

            elseif tag == "InterfaceDecl" then
                if decl.type_params and #decl.type_params > 0 then
                    add_diag(project, fs, loc,
                        "generic interface '" .. decl.name .. "<...>' is not supported; declare concrete monomorphic interfaces")
                else
                    local ann = parse_annotations(project, fs, decl.doc, "interface", loc, fs.import_aliases)
                    local ts_qname = ns_prefix and (ns_prefix .. "." .. decl.name) or decl.name
                    local titan_name = resolve_decl_name(project, fs, decl.name, ann, loc, true, "interface")
                    local sym = {
                        kind = "interface",
                        ts_name = ts_qname,
                        short_name = decl.name,
                        titan_name = titan_name,
                        ns_prefix = ns_prefix,
                        ns_import_alias = ns_import_alias,
                        ns_import_spec = ns_import_spec,
                        decl = decl,
                        ann = ann,
                        owner_file = fs,
                        loc = loc,
                        invalid = (titan_name == nil),
                    }
                    if register_symbol(fs, ts_qname, sym) and not sym.invalid then
                        fs.decls_flat[#fs.decls_flat + 1] = sym
                    end
                    for _, m in ipairs(decl.members or {}) do
                        if m.tag == "PropertySig" then
                            if not ann.options then
                                mark_type_usage(m.type_ann, "non_param", usage_map, ns_prefix)
                            else
                                mark_type_usage(m.type_ann, "param", usage_map, ns_prefix)
                            end
                        elseif m.tag == "GetterSig" then
                            mark_type_usage(m.return_type, "non_param", usage_map, ns_prefix)
                        elseif m.tag == "SetterSig" and m.param then
                            mark_type_usage(m.param.type_ann, "param", usage_map, ns_prefix)
                        elseif m.tag == "MethodSig" then
                            for _, p in ipairs(m.params or {}) do
                                if not p.is_this then
                                    mark_type_usage(p.type_ann, "param", usage_map, ns_prefix)
                                end
                            end
                            mark_type_usage(m.return_type, "non_param", usage_map, ns_prefix)
                        elseif m.tag == "ConstructorSig" then
                            for _, p in ipairs(m.params or {}) do
                                mark_type_usage(p.type_ann, "param", usage_map, ns_prefix)
                            end
                        end
                    end
                    for _, ext in ipairs(decl.extends or {}) do
                        mark_type_usage(ext, "non_param", usage_map, ns_prefix)
                    end
                end

            elseif tag == "ClassDecl" then
                if decl.type_params and #decl.type_params > 0 then
                    add_diag(project, fs, loc,
                        "generic class '" .. decl.name .. "<...>' is not supported; declare concrete monomorphic classes")
                else
                    local ann = parse_annotations(project, fs, decl.doc, "class", loc, fs.import_aliases)
                    local ts_qname = ns_prefix and (ns_prefix .. "." .. decl.name) or decl.name
                    local titan_name = resolve_decl_name(project, fs, decl.name, ann, loc, true, "class")
                    local sym = {
                        kind = "class",
                        ts_name = ts_qname,
                        short_name = decl.name,
                        titan_name = titan_name,
                        abstract = decl.abstract == true,
                        ns_prefix = ns_prefix,
                        ns_import_alias = ns_import_alias,
                        ns_import_spec = ns_import_spec,
                        decl = decl,
                        ann = ann,
                        owner_file = fs,
                        loc = loc,
                        invalid = (titan_name == nil),
                    }
                    if register_symbol(fs, ts_qname, sym) and not sym.invalid then
                        fs.decls_flat[#fs.decls_flat + 1] = sym
                    end
                    if decl.extends then
                        mark_type_usage(decl.extends, "non_param", usage_map, ns_prefix)
                    end
                    for _, m in ipairs(decl.members or {}) do
                        if m.tag == "PropertySig" then
                            mark_type_usage(m.type_ann, "non_param", usage_map, ns_prefix)
                        elseif m.tag == "GetterSig" then
                            mark_type_usage(m.return_type, "non_param", usage_map, ns_prefix)
                        elseif m.tag == "SetterSig" and m.param then
                            mark_type_usage(m.param.type_ann, "param", usage_map, ns_prefix)
                        elseif m.tag == "MethodSig" then
                            for _, p in ipairs(m.params or {}) do
                                if not p.is_this then
                                    mark_type_usage(p.type_ann, "param", usage_map, ns_prefix)
                                end
                            end
                            mark_type_usage(m.return_type, "non_param", usage_map, ns_prefix)
                        elseif m.tag == "ConstructorSig" then
                            for _, p in ipairs(m.params or {}) do
                                mark_type_usage(p.type_ann, "param", usage_map, ns_prefix)
                            end
                        end
                    end
                end

            elseif tag == "TypeAliasDecl" then
                if decl.type_params and #decl.type_params > 0 then
                    add_diag(project, fs, loc,
                        "generic type alias '" .. decl.name .. "<...>' is not supported; declare concrete monomorphic types")
                else
                    local ann = parse_annotations(project, fs, decl.doc, "type_alias", loc, fs.import_aliases)
                    local ts_qname = ns_prefix and (ns_prefix .. "." .. decl.name) or decl.name
                    local sym = {
                        kind = "type_alias",
                        ts_name = ts_qname,
                        short_name = decl.name,
                        ns_prefix = ns_prefix,
                        decl = decl,
                        ann = ann,
                        owner_file = fs,
                        loc = loc,
                    }
                    if register_symbol(fs, ts_qname, sym) then
                        fs.decls_flat[#fs.decls_flat + 1] = sym
                    end
                end

            elseif tag == "EnumDecl" then
                local ann = parse_annotations(project, fs, decl.doc, "enum", loc, fs.import_aliases)
                local ts_qname = ns_prefix and (ns_prefix .. "." .. decl.name) or decl.name
                local sym = {
                    kind = "enum",
                    ts_name = ts_qname,
                    short_name = decl.name,
                    ns_prefix = ns_prefix,
                    decl = decl,
                    ann = ann,
                    owner_file = fs,
                    loc = loc,
                }
                if register_symbol(fs, ts_qname, sym) then
                    fs.decls_flat[#fs.decls_flat + 1] = sym
                end

            elseif tag == "VarDecl" then
                local ann = parse_annotations(project, fs, decl.doc, "var", loc, fs.import_aliases)
                local ts_qname = ns_prefix and (ns_prefix .. "." .. decl.name) or decl.name
                local sym = {
                    kind = "var",
                    ts_name = ts_qname,
                    short_name = decl.name,
                    var_kind = decl.kind or "const",
                    ns_prefix = ns_prefix,
                    ns_import_alias = ns_import_alias,
                    ns_import_spec = ns_import_spec,
                    decl = decl,
                    ann = ann,
                    owner_file = fs,
                    loc = loc,
                }
                -- Variables cannot share the same qualified name twice.
                if register_symbol(fs, "var:" .. ts_qname, sym) then
                    fs.decls_flat[#fs.decls_flat + 1] = sym
                end
                mark_type_usage(decl.type_ann, "non_param", usage_map, ns_prefix)

            elseif tag == "FunctionDecl" then
                if decl.type_params and #decl.type_params > 0 then
                    add_diag(project, fs, loc,
                        "generic function '" .. decl.name .. "<...>' is not supported; declare monomorphic overloads with /** @titan-rename */")
                else
                    local ann = parse_annotations(project, fs, decl.doc, "function", loc, fs.import_aliases)
                    local ts_qname = ns_prefix and (ns_prefix .. "." .. decl.name) or decl.name
                    local sym = {
                        kind = "function",
                        ts_name = ts_qname,
                        short_name = decl.name,
                        ns_prefix = ns_prefix,
                        ns_import_alias = ns_import_alias,
                        ns_import_spec = ns_import_spec,
                        decl = decl,
                        ann = ann,
                        owner_file = fs,
                        loc = loc,
                    }
                    fs.decls_flat[#fs.decls_flat + 1] = sym
                    for _, p in ipairs(decl.params or {}) do
                        mark_type_usage(p.type_ann, "param", usage_map, ns_prefix)
                    end
                    mark_type_usage(decl.return_type, "non_param", usage_map, ns_prefix)
                end

            elseif tag == "ImportDecl" then
                -- Defensive: normally parser puts top-level imports in ast.imports.
                if decl.kind == "namespace" and not decl.is_type and decl.alias and decl.specifier then
                    register_js_import(fs, decl.alias, decl.specifier, loc)
                elseif not decl.is_type then
                    add_diag(project, fs, loc, "only 'import * as Alias from \"module\"' is supported in .d.ts bindgen")
                end
            end
        end
    end

    for _, fs in ipairs(project.files) do
        -- Process ast.imports first so `@titan-root Alias.X` and `declare namespace Alias` see them!
        for _, imp in ipairs(fs.ast.imports or {}) do
            local iloc = loc_or_default(imp.loc, fs.path)
            if imp.is_type then
                -- Type-only imports are ignored if unused; cross-file ambient symbols resolve automatically.
            elseif imp.kind == "namespace" and imp.alias and imp.specifier then
                register_js_import(fs, imp.alias, imp.specifier, imp.specifier_loc or iloc)
            else
                add_diag(project, fs, iloc,
                    "only 'import * as Alias from \"module\"' is supported in .d.ts bindgen")
            end
        end

        collect_decl_list(fs, fs.ast.decls, nil, nil, nil)

        -- Assign deterministic sequential private JS import aliases (`__dts_imp_1`, ...).
        local specs = sorted_keys(fs.js_import_by_spec)
        for idx, spec in ipairs(specs) do
            local rec = fs.js_import_by_spec[spec]
            rec.alias = "__dts_imp_" .. tostring(idx)
            fs.js_imports[idx] = rec
        end
    end

    -- Helper: look up a RefType in namespace context then project-global scope.
    local function lookup_symbol(fs, parts, ns_prefix, loc)
        local qname = table.concat(parts, ".")
        local sym = nil
        if ns_prefix and #parts == 1 then
            sym = project.symbols[ns_prefix .. "." .. qname]
        end
        if not sym then
            sym = project.symbols[qname]
        end
        if sym and sym.owner_file ~= fs then
            fs.lexical_ext_mods[sym.owner_file.modname] = true
            if sym.owner_file.has_errors then
                local dk = sym.ts_name .. "@" .. sym.owner_file.path
                if not fs.deps_failed[dk] then
                    fs.deps_failed[dk] = true
                    add_diag(project, fs, loc,
                        "references '" .. sym.ts_name .. "' from '" .. sym.owner_file.path .. "', which failed to compile")
                end
                return nil, true
            end
        end
        return sym, false
    end

    -- Pass 2A: Classify every `InterfaceDecl` as `options` vs `wrapper`, and `ClassDecl` as `wrapper`.
    for _, fs in ipairs(project.files) do
        for _, sym in ipairs(fs.local_symbols) do
            if sym.kind == "interface" then
                if sym.ann.options then
                    sym.role = "options"
                elseif sym.ann.nominal or sym.ann.root then
                    sym.role = "wrapper"
                elseif not BUILTIN_HANDLE_TYPES[sym.short_name]
                    and (not sym.decl.extends or #sym.decl.extends == 0)
                    and interface_is_pure_data(sym.decl) then
                    local u = usage_map[sym.ts_name]
                    if u and u.param and not u.non_param then
                        sym.role = "options"
                    else
                        sym.role = "wrapper"
                    end
                else
                    sym.role = "wrapper"
                end
            elseif sym.kind == "class" then
                sym.role = "wrapper"
            end
        end
    end

    -- Pass 2B: Resolve inheritance (`extends`) for wrappers & options, detect cycles,
    -- enforce depth <= 32, and validate nominal vs non-nominal inheritance consistency.
    for _, fs in ipairs(project.files) do
        for _, sym in ipairs(fs.local_symbols) do
            if sym.role == "wrapper" or sym.role == "options" then
                local exts = nil
                if sym.kind == "interface" then
                    exts = sym.decl.extends or {}
                elseif sym.kind == "class" then
                    exts = sym.decl.extends and { sym.decl.extends } or {}
                end
                if exts and #exts > 0 then
                    if #exts > 1 then
                        add_diag(project, fs, sym.loc,
                            "multiple inheritance on '" .. sym.ts_name .. "' is not supported; use single inheritance")
                    else
                        local base_ref = exts[1]
                        local base_sym, dep_failed = lookup_symbol(fs, base_ref.parts or {}, sym.ns_prefix, base_ref.loc or sym.loc)
                        if dep_failed then
                            sym.invalid = true
                        elseif not base_sym then
                            add_diag(project, fs, base_ref.loc or sym.loc,
                                "base type '" .. table.concat(base_ref.parts or {}, ".") .. "' of '" .. sym.ts_name .. "' is not declared")
                        elseif base_sym.role ~= sym.role then
                            add_diag(project, fs, base_ref.loc or sym.loc,
                                "'" .. sym.ts_name .. "' cannot extend '" .. base_sym.ts_name .. "' of incompatible kind (" ..
                                tostring(base_sym.role or base_sym.kind) .. ")")
                        else
                            if sym.role == "wrapper" then
                                local sym_nom = (sym.ann and sym.ann.nominal) == true
                                local base_nom = (base_sym.ann and base_sym.ann.nominal) == true
                                if sym_nom ~= base_nom then
                                    add_diag(project, fs, sym.loc,
                                        "cannot mix @titan-nominal and non-nominal inheritance between '" ..
                                        sym.ts_name .. "' (" .. format_loc(sym.loc) .. ") and '" ..
                                        base_sym.ts_name .. "' (" .. format_loc(base_sym.loc) .. ")")
                                end
                            end
                            sym.base_sym = base_sym
                        end
                    end
                end
            end
        end
    end

    -- Iterative cycle-aware inheritance resolution & pre-descent depth check (`W2-C1`).
    -- Marks ALL members of any cycle (including 2-node explicit options cycles) invalid,
    -- clears cyclic/invalid `base_sym` edges before Pass 3, and enforces depth <= max_inheritance_depth
    -- for both forward- and reverse-ordered declarations without recursion.
    do
        local state = {} -- 2 = finalized
        local max_depth = project.max_inheritance_depth
        for _, fs in ipairs(project.files) do
            for _, start_sym in ipairs(fs.local_symbols) do
                if (start_sym.role == "wrapper" or start_sym.role == "options") and state[start_sym] ~= 2 then
                    local path = {}
                    local path_pos = {}
                    local cur = start_sym
                    local cycle_start = nil

                    -- Walk to the true root (or already-finalized ancestor / cycle / invalid symbol).
                    -- NEVER stop early at `#path > max_depth + 1` so near-root ancestors receive their
                    -- true intrinsic `inh_depth` and remain valid across separate files (`W2-C1`)!
                    while cur and state[cur] ~= 2 do
                        project.stats.lower_steps = project.stats.lower_steps + 1
                        local seen_idx = path_pos[cur]
                        if seen_idx then
                            cycle_start = seen_idx
                            break
                        end
                        path[#path + 1] = cur
                        path_pos[cur] = #path
                        if cur.invalid then
                            break
                        end
                        cur = cur.base_sym
                    end

                    if cycle_start then
                        -- Report cycle diagnostic and invalidate EVERY node in the cycle AND any nodes leading into it,
                        -- clearing `base_sym` so Pass 3 / Pass 4 can never re-enter a cycle!
                        for i = cycle_start, #path do
                            local csym = path[i]
                            add_diag(project, csym.owner_file, csym.loc,
                                "circular inheritance detected involving '" .. csym.ts_name .. "'")
                        end
                        for i = 1, #path do
                            local n = path[i]
                            n.invalid = true
                            n.base_sym = nil
                            n.ancestors = {}
                            n.inh_depth = 0
                            state[n] = 2
                        end
                    else
                        -- Resolve bottom-up from the true root (or finalized ancestor) back to `start_sym`.
                        for i = #path, 1, -1 do
                            project.stats.lower_steps = project.stats.lower_steps + 1
                            local n = path[i]
                            if n.invalid then
                                n.base_sym = nil
                                n.ancestors = {}
                                n.inh_depth = 0
                            elseif not n.base_sym then
                                n.ancestors = {}
                                n.inh_depth = 0
                            else
                                local base = n.base_sym
                                local base_depth = base.inh_depth or (base.ancestors and #base.ancestors) or 0
                                local ndepth = base_depth + 1
                                if base.invalid then
                                    if base.over_depth then
                                        add_diag(project, n.owner_file, n.loc,
                                            "inheritance depth for '" .. n.ts_name .. "' exceeds maximum (" .. tostring(max_depth) .. ")")
                                        n.over_depth = true
                                    end
                                    n.invalid = true
                                    n.base_sym = nil
                                    n.ancestors = {}
                                    n.inh_depth = ndepth
                                elseif ndepth > max_depth then
                                    add_diag(project, n.owner_file, n.loc,
                                        "inheritance depth for '" .. n.ts_name .. "' exceeds maximum (" .. tostring(max_depth) .. ")")
                                    n.invalid = true
                                    n.over_depth = true
                                    n.base_sym = nil
                                    n.ancestors = {}
                                    n.inh_depth = ndepth
                                else
                                    local anc = { base }
                                    local banc = base.ancestors or {}
                                    for j = 1, #banc do
                                        anc[j + 1] = banc[j]
                                    end
                                    n.ancestors = anc
                                    n.inh_depth = ndepth
                                    if n.ann and n.ann.nominal then
                                        for j = 1, #anc do
                                            local a = anc[j]
                                            a.has_derived_nominal = true
                                            a.derived_nominals = a.derived_nominals or {}
                                            a.derived_nominals[n.ts_name] = true
                                        end
                                    end
                                end
                            end
                            state[n] = 2
                        end
                    end
                end
            end
        end
    end

    -- Helper: register a string-literal union validation helper on `fs`.
    -- Uses injective length-prefixed serialization (`W2-C3`) so embedded NUL bytes cannot collide.
    local function intern_lit_check(fs, values, pre_key)
        if pre_key then
            local existing = fs.lit_check_by_key[pre_key]
            if existing then return existing end
            local idx = #fs.lit_checks + 1
            local rec = {
                id = "__dts_check_lit_" .. tostring(idx),
                values = values, -- shared immutable sorted array (O(1))
                key = pre_key,
            }
            fs.lit_checks[idx] = rec
            fs.lit_check_by_key[pre_key] = rec
            return rec
        end
        local sorted = {}
        local seen = {}
        for _, v in ipairs(values) do
            project.stats.lit_values_copied = project.stats.lit_values_copied + 1
            if not seen[v] then
                seen[v] = true
                sorted[#sorted + 1] = v
            end
        end
        table.sort(sorted, bytewise_less)
        local kparts = {}
        for i = 1, #sorted do
            kparts[i] = string.format("%d:%s;", #sorted[i], sorted[i])
        end
        local key = table.concat(kparts)
        local existing = fs.lit_check_by_key[key]
        if existing then return existing end
        local idx = #fs.lit_checks + 1
        local rec = {
            id = "__dts_check_lit_" .. tostring(idx),
            values = sorted,
            key = key,
        }
        fs.lit_checks[idx] = rec
        fs.lit_check_by_key[key] = rec
        return rec
    end
    -- Helper: evaluate literal enum members (`integer` or `string`, rejecting computed/uninitialized).
    local function resolve_enum(sym)
        if sym.resolved_enum ~= nil then return sym.resolved_enum end
        local fs = sym.owner_file
        local members = sym.decl.members or {}
        if #members == 0 then
            add_diag(project, fs, sym.loc, "enum '" .. sym.ts_name .. "' has no members")
            sym.resolved_enum = false
            return false
        end
        local has_int = false
        local has_str = false
        local items = {}
        local str_values = {}
        for _, m in ipairs(members) do
            local mloc = loc_or_default(m.loc, fs.path)
            if m.computed then
                add_diag(project, fs, mloc,
                    "computed enum member '" .. sym.ts_name .. "." .. m.name .. "' is not supported; use literal integer or string values")
                sym.resolved_enum = false
                return false
            end
            if not m.value then
                add_diag(project, fs, mloc,
                    "uninitialized enum member '" .. sym.ts_name .. "." .. m.name .. "' is not supported; provide an explicit integer or string literal value")
                sym.resolved_enum = false
                return false
            end
            local lit = m.value
            if lit.tag ~= "LiteralType" then
                add_diag(project, fs, mloc,
                    "enum member '" .. sym.ts_name .. "." .. m.name .. "' must be an integer or string literal")
                sym.resolved_enum = false
                return false
            end
            if lit.lit_kind == "number" then
                local n = tonumber(lit.value)
                if not n or (math.type(n) ~= "integer" and math.floor(n) ~= n) then
                    add_diag(project, fs, mloc,
                        "numeric enum member '" .. sym.ts_name .. "." .. m.name .. "' must be an exact integer literal")
                    sym.resolved_enum = false
                    return false
                end
                local iv = math.floor(n)
                has_int = true
                items[#items + 1] = { name = m.name, titan_type = "integer", value = iv, loc = mloc, doc = ensure_doc(m.doc) }
            elseif lit.lit_kind == "string" then
                has_str = true
                items[#items + 1] = { name = m.name, titan_type = "string", value = lit.value, loc = mloc, doc = ensure_doc(m.doc) }
                str_values[#str_values + 1] = lit.value
            else
                add_diag(project, fs, mloc,
                    "enum member '" .. sym.ts_name .. "." .. m.name .. "' must be an integer or string literal")
                sym.resolved_enum = false
                return false
            end
        end
        local base_kind = (has_int and has_str) and "mixed" or (has_int and "integer" or "string")
        sym.resolved_enum = {
            base_kind = base_kind,
            items = items,
            str_values = str_values,
        }
        return sym.resolved_enum
    end

    -- Forward declaration for recursive type resolution & alias cycle detection.
    local alias_visiting = {}
    local resolve_type

    -- Resolve a TypeAliasDecl iteratively (`O(1)` Lua frames even on 250-hop reverse-ordered chains)
    -- with cycle detection AND context-keyed memoization (`W2-C1`).
    -- Cache keys omit `self_sym` unless the resolved alias actually references `this`, so resolving
    -- a shared alias chain across N distinct interfaces stays O(N) instead of O(N^2).
    local resolve_used_this = false

    local function alias_ctx_key(position, ctx, include_self)
        local c = ctx or {}
        local caps_s = ""
        if c.caps then
            caps_s = table.concat(sorted_keys(c.caps), ",")
        end
        local self_s = (include_self and c.self_sym) and c.self_sym.ts_name or ""
        local cb_s = c.cb_alias_sym and c.cb_alias_sym.ts_name or ""
        return tostring(position or "") .. "|"
            .. (c.cb_sync and "1" or "0")
            .. (c.cb_async and "1" or "0")
            .. (c.opaque and "1" or "0")
            .. (c.accepts_opaque and "1" or "0")
            .. (c.callable_return and "1" or "0")
            .. "|" .. caps_s .. "|" .. self_s .. "|" .. cb_s
    end

    local function resolve_type_alias(start_sym, position, ctx, depth)
        local prev_used_this = resolve_used_this
        resolve_used_this = false
        local chain = {}
        local chain_seen = {}
        local cur_sym = start_sym
        local cur_ctx = ctx or {}
        local terminal_res = nil
        local hit_self_cache = false

        while true do
            project.stats.lower_steps = project.stats.lower_steps + 1
            if cur_sym.resolved_alias_err then
                terminal_res = nil
                break
            end
            local ckey_shared = alias_ctx_key(position, cur_ctx, false)
            local ckey_self = cur_ctx.self_sym and alias_ctx_key(position, cur_ctx, true) or ckey_shared
            if cur_sym.alias_cache then
                if cur_sym.alias_cache[ckey_shared] ~= nil then
                    local cached = cur_sym.alias_cache[ckey_shared]
                    terminal_res = (cached ~= false) and cached or nil
                    break
                elseif ckey_self ~= ckey_shared and cur_sym.alias_cache[ckey_self] ~= nil then
                    local cached = cur_sym.alias_cache[ckey_self]
                    terminal_res = (cached ~= false) and cached or nil
                    hit_self_cache = true
                    break
                end
            end
            local seen_idx = chain_seen[cur_sym]
            if seen_idx then
                for ci = seen_idx, #chain do
                    local csym = chain[ci].sym
                    add_diag(project, csym.owner_file, csym.loc,
                        "circular type alias detected involving '" .. csym.ts_name .. "'")
                    csym.resolved_alias_err = true
                end
                terminal_res = nil
                break
            end
            if alias_visiting[cur_sym] then
                add_diag(project, cur_sym.owner_file, cur_sym.loc,
                    "circular type alias detected involving '" .. cur_sym.ts_name .. "'")
                cur_sym.resolved_alias_err = true
                terminal_res = nil
                break
            end

            local hop_idx = #chain + 1
            chain_seen[cur_sym] = hop_idx
            chain[hop_idx] = { sym = cur_sym, ckey_shared = ckey_shared, ckey_self = ckey_self }
            alias_visiting[cur_sym] = true

            local next_ctx = {}
            for k, v in pairs(cur_ctx) do next_ctx[k] = v end
            if cur_sym.ann and cur_sym.ann.sync then
                next_ctx.cb_sync = true
                next_ctx.cb_alias_sym = cur_sym
            end
            if cur_sym.ann and cur_sym.ann.async_callback then
                next_ctx.cb_async = true
                next_ctx.cb_alias_sym = cur_sym
            end
            if cur_sym.ann and cur_sym.ann.opaque then
                next_ctx.opaque = true
            end
            if cur_sym.ann and cur_sym.ann.caps then
                next_ctx.caps = cur_sym.ann.caps
            end

            local target = unwrap_paren(cur_sym.decl.value)
            local chased = false
            if target and target.tag == "RefType" and #(target.type_args or {}) == 0 then
                local parts = target.parts or {}
                if not (#parts == 1 and (parts[1] == "TitanInt" or parts[1] == "Promise")) then
                    local tloc = loc_or_default(target.loc, cur_sym.owner_file.path)
                    local next_sym, dep_failed = lookup_symbol(cur_sym.owner_file, parts, cur_sym.ns_prefix, tloc)
                    if dep_failed then
                        terminal_res = nil
                        break
                    elseif next_sym and next_sym.kind == "type_alias" then
                        if next_sym.invalid then
                            cur_sym.owner_file.has_errors = true
                            terminal_res = nil
                            break
                        end
                        cur_sym = next_sym
                        cur_ctx = next_ctx
                        chased = true
                    end
                end
            end
            if not chased then
                terminal_res = resolve_type(cur_sym.owner_file, target, position, next_ctx, cur_sym.ns_prefix, depth)
                break
            end
        end

        for i = 1, #chain do
            alias_visiting[chain[i].sym] = nil
        end

        local chain_used_this = resolve_used_this or hit_self_cache
        resolve_used_this = prev_used_this or chain_used_this

        local cur_res = terminal_res
        for i = #chain, 1, -1 do
            local hop = chain[i]
            local hsym = hop.sym
            local stored = cur_res
            if stored and stored.kind == "string_literal_union" then
                stored = copy_type_ir(stored)
                stored.alias_sym = hsym
            end
            hsym.alias_cache = hsym.alias_cache or {}
            local store_key = chain_used_this and hop.ckey_self or hop.ckey_shared
            hsym.alias_cache[store_key] = stored or false
            cur_res = stored
        end
        return cur_res and copy_type_ir(cur_res) or nil
    end
    -- Flatten union arms iteratively.
    local function flatten_union(tnode, out)
        local stack = { tnode }
        while #stack > 0 do
            local cur = unwrap_paren(stack[#stack])
            stack[#stack] = nil
            if cur and cur.tag == "UnionType" then
                local arms = cur.arms or {}
                for i = #arms, 1, -1 do
                    stack[#stack + 1] = arms[i]
                end
            elseif cur then
                out[#out + 1] = cur
            end
        end
    end

    -- Resolve a TypeNode into a lowered TypeIR:
    --   { kind = "void"|"boolean"|"number"|"safe_int"|"bigint"|"string"|"bytes"|
    --            "string_literal"|"string_literal_union"|"literal_const"|
    --            "wrapper"|"raw_handle"|"opaque_handle"|"options"|"promise"|"callback",
    --     nullable = boolean, has_undefined = boolean, ... }
    resolve_type = function(fs, tnode, position, ctx, ns_prefix, depth)
        ctx = ctx or {}
        depth = (depth or 0) + 1
        project.stats.lower_steps = project.stats.lower_steps + 1
        if not tnode then
            return { kind = "void" }
        end
        tnode = unwrap_paren(tnode)
        local tag = tnode.tag
        local loc = loc_or_default(tnode.loc, fs.path)
        if depth > lower.MAX_TYPE_DEPTH then
            add_diag(project, fs, loc,
                "type expression nesting exceeds maximum depth of " .. tostring(lower.MAX_TYPE_DEPTH))
            return nil
        end
        if tag == "PrimType" then
            local name = tnode.name
            if name == "void" then
                return { kind = "void" }
            elseif name == "undefined" then
                return { kind = "void", has_undefined = true, explicit_undefined = true }
            elseif name == "null" then
                return { kind = "null_only", nullable = true }
            elseif name == "boolean" then
                return { kind = "boolean" }
            elseif name == "number" then
                return { kind = "number" }
            elseif name == "bigint" then
                return { kind = "bigint" }
            elseif name == "string" then
                return { kind = "string" }
            elseif name == "this" then
                resolve_used_this = true
                if ctx.self_sym then
                    return { kind = "wrapper", sym = ctx.self_sym }
                end
                add_diag(project, fs, loc, "'this' type is only valid inside an interface or class")
                return nil
            elseif name == "any" or name == "unknown" or name == "symbol" or name == "unique symbol" or name == "object" then
                if ctx.opaque or ctx.accepts_opaque then
                    return { kind = "opaque_handle" }
                end
                if ctx.callable_return and (name == "any" or name == "unknown" or name == "object") then
                    return { kind = "raw_handle", builtin_name = "Function" }
                end
                add_diag(project, fs, loc,
                    "type '" .. name .. "' is not supported without /** @titan-opaque */" ..
                    (position == "param" and " (or /** @titan-accepts-opaque */ on a custom declare function)" or ""))
                return nil
            elseif name == "never" then
                add_diag(project, fs, loc, "type 'never' is not supported in .d.ts bindgen")
                return nil
            else
                add_diag(project, fs, loc, "unsupported primitive type '" .. tostring(name) .. "'")
                return nil
            end

        elseif tag == "LiteralType" then
            local lk = tnode.lit_kind
            if lk == "string" then
                return { kind = "literal_const", lit_kind = "string", value = tnode.value, loc = loc }
            elseif lk == "number" then
                return { kind = "literal_const", lit_kind = "number", value = tonumber(tnode.value), loc = loc }
            elseif lk == "boolean" then
                return { kind = "literal_const", lit_kind = "boolean", value = tnode.value == true, loc = loc }
            else
                add_diag(project, fs, loc, "unsupported literal type '" .. tostring(lk) .. "'")
                return nil
            end

        elseif tag == "RefType" then
            local parts = tnode.parts or {}
            local targs = tnode.type_args or {}
            local qname = table.concat(parts, ".")

            if #parts == 1 and parts[1] == "TitanInt" then
                if #targs > 0 then
                    add_diag(project, fs, loc, "TitanInt does not accept type arguments")
                    return nil
                end
                return { kind = "safe_int" }
            end

            if #parts == 1 and parts[1] == "Promise" then
                if position == "param" or position == "callback_param" or position == "options_field" or position == "callback_return" then
                    add_diag(project, fs, loc,
                        "Promise<T> is only supported as a return/property/root type, not in " .. tostring(position) .. " position")
                    return nil
                end
                if #targs ~= 1 then
                    add_diag(project, fs, loc, "Promise<T> requires exactly 1 type argument")
                    return nil
                end
                local inner_ctx = { self_sym = ctx.self_sym, opaque = ctx.opaque, callable_return = ctx.callable_return, caps = ctx.caps }
                local inner = resolve_type(fs, targs[1], "return", inner_ctx, ns_prefix, depth)
                if not inner then return nil end
                if not validate_result_type(project, fs, loc, inner, "Promise<T> inner type", true, false, false) then
                    return nil
                end
                return { kind = "promise", inner = inner }
            end

            if #targs > 0 then
                add_diag(project, fs, loc,
                    "generic type instantiation '" .. qname .. "<...>' is not supported (only Promise<T> is supported)")
                return nil
            end

            -- Look up declared symbol in project first.
            local sym, dep_failed = lookup_symbol(fs, parts, ns_prefix, loc)
            if dep_failed then return nil end

            if sym then
                if sym.invalid then
                    fs.has_errors = true
                    return nil
                end
                if sym.kind == "type_alias" then
                    return resolve_type_alias(sym, position, ctx, depth)
                elseif sym.role == "wrapper" then
                    return { kind = "wrapper", sym = sym }
                elseif sym.role == "options" then
                    if position ~= "param" and position ~= "options_field" then
                        add_diag(project, fs, loc,
                            "options interface '" .. sym.ts_name .. "' is outbound-only and cannot be used in " .. tostring(position) .. " position")
                        return nil
                    end
                    return { kind = "options", sym = sym }
                elseif sym.kind == "enum" then
                    local er = resolve_enum(sym)
                    if not er then return nil end
                    if er.base_kind == "mixed" then
                        add_diag(project, fs, loc,
                            "mixed string/numeric enum '" .. sym.ts_name .. "' cannot be used as a single parameter or return type")
                        return nil
                    elseif er.base_kind == "integer" then
                        return { kind = "safe_int", enum_sym = sym }
                    else
                        local check = intern_lit_check(fs, er.str_values)
                        return { kind = "string_literal_union", values = check.values, values_key = check.key, lit_check = check, enum_sym = sym }
                    end
                else
                    add_diag(project, fs, loc, "'" .. qname .. "' is not a type")
                    return nil
                end
            end

            -- Built-in browser handle / bytes types when not explicitly declared in `.d.ts`.
            if #parts == 1 and parts[1] == "Uint8Array" then
                if ctx.caps and (ctx.caps.bufferRead or ctx.caps.bufferWrite) then
                    return { kind = "raw_handle", builtin_name = "Uint8Array" }
                end
                return { kind = "bytes" }
            end
            if #parts == 1 and parts[1] == "Function" and ctx.callable_return then
                return { kind = "raw_handle", builtin_name = "Function" }
            end
            if #parts == 1 and BUILTIN_HANDLE_TYPES[parts[1]] then
                return { kind = "raw_handle", builtin_name = parts[1] }
            end
            add_diag(project, fs, loc, "unknown type '" .. qname .. "'")
            return nil

        elseif tag == "UnionType" then
            local arms = {}
            flatten_union(tnode, arms)
            local has_null = false
            local has_undefined = false
            local non_null = {}
            for _, arm in ipairs(arms) do
                if arm.tag == "PrimType" and arm.name == "null" then
                    has_null = true
                elseif arm.tag == "PrimType" and arm.name == "undefined" then
                    has_undefined = true
                else
                    non_null[#non_null + 1] = arm
                end
            end

            if #non_null == 0 then
                if has_undefined then
                    return { kind = "void", nullable = has_null, has_undefined = true, explicit_undefined = true }
                end
                return { kind = "null_only", nullable = true }
            end

            -- Check if all non-null arms are string literals -> closed string-literal union!
            local all_str_lits = true
            local str_vals = {}
            for _, arm in ipairs(non_null) do
                if arm.tag == "LiteralType" and arm.lit_kind == "string" then
                    str_vals[#str_vals + 1] = arm.value
                else
                    all_str_lits = false
                    break
                end
            end
            if all_str_lits then
                if #str_vals == 1 and not has_null and not has_undefined then
                    return { kind = "literal_const", lit_kind = "string", value = str_vals[1], loc = loc }
                end
                local cached_u = project.lit_union_cache[tnode]
                local check
                if cached_u then
                    check = intern_lit_check(fs, cached_u.values, cached_u.key)
                else
                    check = intern_lit_check(fs, str_vals)
                    project.lit_union_cache[tnode] = { values = check.values, key = check.key }
                end
                return {
                    kind = "string_literal_union",
                    values = check.values,
                    values_key = check.key,
                    lit_check = check,
                    nullable = has_null,
                    has_undefined = has_undefined,
                }
            end

            if #non_null == 1 then
                local inner = resolve_type(fs, non_null[1], position, ctx, ns_prefix, depth)
                if not inner then return nil end
                local copy = copy_type_ir(inner)
                if has_null then copy.nullable = true end
                if has_undefined then copy.has_undefined = true end
                return copy
            end

            add_diag(project, fs, loc,
                "untagged multi-type union is not supported; use overloaded signatures with /** @titan-rename */ or a custom binding in bindings.js")
            return nil

        elseif tag == "FunctionType" then
            if position ~= "param" and position ~= "type_alias" then
                add_diag(project, fs, loc,
                    "function type is only supported as a callback parameter (with /** @titan-sync */ or /** @titan-async-callback */)")
                return nil
            end
            if tnode.type_params and #tnode.type_params > 0 then
                add_diag(project, fs, loc, "generic callback function type is not supported")
                return nil
            end
            if tnode.is_constructor then
                add_diag(project, fs, loc, "constructor function type is not supported")
                return nil
            end
            -- Transport validation (`@titan-sync` vs `@titan-async-callback` vs unannotated,
            -- and custom-function vs reflected-method rules) is enforced at the semantic use
            -- site (`validate_callback_param_transport`) so cached alias IR stays transport-
            -- agnostic and diagnostics attribute strictly to the calling declaration (`W2-C1`).
            local is_sync = ctx.cb_sync == true
            local is_async = ctx.cb_async == true

            -- Lower callback's own params & return type.
            local cb_params = {}
            local used_cb_pnames = {}
            local seen_opt = false
            local min_args = 0
            for idx, cp in ipairs(tnode.params or {}) do
                local ploc = loc_or_default(cp.loc, fs.path)
                if cp.rest then
                    add_diag(project, fs, ploc, "rest parameter '...rest' in callback type is not supported")
                    return nil
                end
                if cp.is_this then
                    add_diag(project, fs, ploc, "'this' parameter in callback type is not supported")
                    return nil
                end
                local pname, perr = naming.escape_param(cp.name or ("arg" .. tostring(idx)), false, used_cb_pnames, project.stats)
                if not pname then
                    add_diag(project, fs, ploc, tostring(perr))
                    return nil
                end
                if pname == "browser" or pname == "async" then
                    pname = pname .. "_"
                    while used_cb_pnames[pname] do pname = pname .. "_" end
                end
                used_cb_pnames[pname] = true
                if not cp.type_ann then
                    add_diag(project, fs, ploc, "callback parameter '" .. pname .. "' must have an explicit type annotation")
                    return nil
                end
                local pt = resolve_type(fs, cp.type_ann, "callback_param", { self_sym = ctx.self_sym }, ns_prefix, depth)
                if not pt then return nil end
                if pt.kind == "options" or pt.kind == "callback" or pt.kind == "promise"
                    or pt.kind == "void" or pt.kind == "null_only" or pt.kind == "literal_const" then
                    add_diag(project, fs, ploc, "callback parameter '" .. pname .. "' cannot have type " .. pt.kind)
                    return nil
                end
                local is_opt = cp.optional == true
                if is_opt then
                    seen_opt = true
                else
                    if seen_opt then
                        add_diag(project, fs, ploc, "required callback parameter '" .. pname .. "' cannot follow an optional parameter")
                        return nil
                    end
                    min_args = idx
                end
                cb_params[idx] = {
                    name = pname,
                    type_ir = pt,
                    optional = is_opt,
                    nullable = is_opt or pt.nullable == true or pt.has_undefined == true,
                }
            end

            local cb_ret = resolve_type(fs, tnode.return_type, "callback_return", { self_sym = ctx.self_sym }, ns_prefix, depth)
            if not cb_ret then return nil end
            if not validate_result_type(project, fs, loc, cb_ret, "callback return type", true, false, false) then
                return nil
            end
            if cb_ret.has_undefined or cb_ret.explicit_undefined then
                add_diag(project, fs, loc,
                    "callback return type cannot include 'undefined' (browser wire nil maps to JS null; return 'T | null' or 'void')")
                return nil
            end
            return {
                kind = "callback",
                mode = is_async and "async" or (is_sync and "sync" or "unannotated"),
                conflict_mode = (is_sync and is_async) or nil,
                alias_sym = ctx.cb_alias_sym,
                params = cb_params,
                min_args = min_args,
                return_type = cb_ret,
                loc = loc,
            }

        elseif tag == "ArrayType" then
            add_diag(project, fs, loc,
                "general JS array type ('T[]') is not supported; use a TypedArray (e.g. Float32Array / Uint8Array) or a custom binding in bindings.js")
            return nil
        elseif tag == "ReadonlyType" then
            if tnode.inner and tnode.inner.tag == "ArrayType" then
                add_diag(project, fs, loc,
                    "'readonly T[]' is not supported; use a TypedArray or a custom binding in bindings.js")
                return nil
            end
            return resolve_type(fs, tnode.inner, position, ctx, ns_prefix, depth)
        elseif tag == "TupleType" then
            add_diag(project, fs, loc,
                "tuple type is not supported; use an interface, options bag, or custom binding in bindings.js")
            return nil
        elseif tag == "ConditionalType" then
            add_diag(project, fs, loc,
                "conditional type ('T extends U ? X : Y') is not supported; declare monomorphic types or overloads")
            return nil
        elseif tag == "MappedType" then
            add_diag(project, fs, loc,
                "mapped type ('{ [K in ...]: V }') is not supported; expand concrete properties in an interface")
            return nil
        elseif tag == "TemplateLiteralType" then
            add_diag(project, fs, loc,
                "template literal type is not supported; use 'string' or a closed string-literal union")
            return nil
        elseif tag == "KeyofType" then
            add_diag(project, fs, loc,
                "'keyof' type is not supported; use an explicit closed string-literal union")
            return nil
        elseif tag == "TypeofType" then
            add_diag(project, fs, loc, "'typeof' type is not supported")
            return nil
        elseif tag == "InferType" then
            add_diag(project, fs, loc, "'infer' type is not supported")
            return nil
        elseif tag == "IndexedAccessType" then
            add_diag(project, fs, loc, "indexed access type ('T[K]') is not supported; reference the member type directly")
            return nil
        elseif tag == "IntersectionType" then
            add_diag(project, fs, loc,
                "intersection type ('A & B') is not supported; declare a combined interface using 'extends'")
            return nil
        elseif tag == "ObjectType" then
            add_diag(project, fs, loc,
                "inline object type literal is not supported; declare a named interface (with /** @titan-options */ for options bags)")
            return nil
        elseif tag == "PredicateType" then
            add_diag(project, fs, loc, "type predicate ('x is T') is not supported; return 'boolean' instead")
            return nil
        else
            add_diag(project, fs, loc, "unsupported TypeScript type construct '" .. tostring(tag) .. "'")
            return nil
        end
    end

    -- Helper: convert a TypeIR into a portable Titan type descriptor resolved later by emitter.
    -- Helper: convert a TypeIR into a canonical signature key (`W2-C10`, `W2-C12`).
    local function type_ir_sig_key(t)
        if not t then return "void" end
        local base = t.kind
        if t.kind == "wrapper" then
            base = "W:" .. t.sym.owner_file.modname .. ":" .. tostring(t.sym.titan_name or t.sym.ts_name)
        elseif t.kind == "options" then
            base = "O:" .. t.sym.owner_file.modname .. ":" .. tostring(t.sym.titan_name or t.sym.ts_name)
        elseif t.kind == "string_literal_union" then
            local kp = {}
            for i, v in ipairs(t.values or {}) do
                kp[i] = string.format("%d:%s;", #v, v)
            end
            base = "SLU:" .. table.concat(kp)
        elseif t.kind == "raw_handle" and t.builtin_name then
            base = "RH:" .. t.builtin_name
        end
        return base .. (t.nullable and "?" or "") .. (t.has_undefined and "u" or "")
    end

    -- Intern a shared typed callback thunk (`__dts_thunk_<N>`) on `fs`.
    -- Allocates fresh per-module parameter entries so consumer finalization never mutates shared IR (`W2-C3`).
    local function intern_callback_thunk(fs, cb_ir)
        local parts = {}
        for _, p in ipairs(cb_ir.params) do
            parts[#parts + 1] = p.name .. ":" .. type_ir_sig_key(p.type_ir) .. (p.nullable and "?" or "") .. (p.optional and "o" or "")
        end
        local key = table.concat(parts, ",") .. "=>" .. type_ir_sig_key(cb_ir.return_type)
        local existing = fs.thunk_by_sig[key]
        if existing then return existing end
        local idx = #fs.callbacks + 1
        local fresh_params = {}
        for i, cp in ipairs(cb_ir.params or {}) do
            fresh_params[i] = {
                name = cp.name,
                type_ir = copy_type_ir(cp.type_ir),
                optional = cp.optional,
                nullable = cp.nullable,
            }
        end
        local thunk = {
            id = "__dts_thunk_" .. tostring(idx),
            params = fresh_params,
            min_args = cb_ir.min_args,
            return_type = copy_type_ir(cb_ir.return_type),
        }
        fs.callbacks[idx] = thunk
        fs.thunk_by_sig[key] = thunk
        return thunk
    end

    -- Intern a standalone `Promise<T>` wrapper record on `fs` (for `@titan-caps await` properties/roots).
    local function intern_promise_wrapper(fs, inner_ir, loc)
        fs.needs_browser = true
        fs.needs_async = true
        local key = type_ir_sig_key(inner_ir)
        local existing = fs.promise_wrapper_by_key[key]
        if existing then return existing end
        local idx = #fs.promise_wrappers + 1
        local name = (idx == 1) and "PromiseHandle" or ("PromiseHandle" .. tostring(idx))
        if not declare_in_scope(project, fs, fs.module_scope, name, loc, "promise wrapper") then
            return nil
        end
        local pw = {
            name = name,
            inner = inner_ir,
        }
        fs.promise_wrappers[idx] = pw
        fs.promise_wrapper_by_key[key] = pw
        return pw
    end

    -- Helper: ensure brand entry exists on `fs` and return it.
    -- Separates `declare class` constructor origin from `@titan-root` anchor (`W2-C6`)
    -- and guards against missing imports (`W2-C12`).
    local function get_or_create_brand(fs, sym)
        local key = sym.ts_name
        local b = fs.brands_by_key[key]
        if b then return b end

        local anchor_kind, anchor_ref
        if sym.ann and sym.ann.nominal then
            anchor_kind = "nominal"
            anchor_ref = { kind = "nominal", name = sym.ts_name }
        elseif sym.kind == "class" then
            anchor_kind = "ctor"
            if sym.ann and sym.ann.root then
                anchor_ref = { kind = "root_ctor", root_spec = sym.ann.root }
                if sym.ann.root.mode == "roots" or sym.ann.root.mode == "global" then
                    fs.requested_roots[sym.ann.root.label] = true
                end
            elseif sym.ns_import_alias then
                local imp = fs.js_import_by_spec[sym.ns_import_spec]
                if not imp then
                    fs.has_errors = true
                    return nil
                end
                anchor_ref = { kind = "import", js_alias = imp.alias, member = sym.short_name, specifier = sym.ns_import_spec }
            else
                anchor_ref = { kind = "global", name = sym.short_name }
                fs.requested_global_anchors[sym.short_name] = true
            end
        elseif sym.ann and sym.ann.root then
            anchor_kind = "target"
            anchor_ref = { kind = "root", root_spec = sym.ann.root }
            if sym.ann.root.mode == "roots" or sym.ann.root.mode == "global" then
                fs.requested_roots[sym.ann.root.label] = true
            end
        else
            anchor_kind = "prototype"
            if sym.ns_import_alias then
                local imp = fs.js_import_by_spec[sym.ns_import_spec]
                if not imp then
                    fs.has_errors = true
                    return nil
                end
                anchor_ref = { kind = "import_proto", js_alias = imp.alias, member = sym.short_name, specifier = sym.ns_import_spec }
            else
                anchor_ref = { kind = "global", name = sym.short_name }
            end
        end

        b = {
            id = sym.ts_name,
            sym = sym,
            anchor_kind = anchor_kind,
            anchor_ref = anchor_ref,
            construct = nil,
            construct_loc = nil,
            instanceof = false,
            get = {},
            set = {},
            invoke = {},
            invokeAsync = {},
            staticGet = {},
            staticSet = {},
            staticInvoke = {},
            staticInvokeAsync = {},
            has_any_rules = false,
        }
        fs.brands_by_key[key] = b
        fs.brands_order[#fs.brands_order + 1] = b
        return b
    end

    -- Add/merge a manifest rule onto a brand table (`get`/`set`/`invoke`/`invokeAsync`/`static*`).
    local function add_brand_rule(fs, brand, bucket_name, js_name, policy, loc)
        if FORBIDDEN_MEMBERS[js_name] then
            add_diag(project, fs, loc, "JS member name '" .. js_name .. "' is forbidden by browser reflection")
            return
        end
        local bucket = brand[bucket_name]
        local prev = bucket[js_name]
        if prev then
            if not policy_equal(prev.policy, policy) then
                add_diag(project, fs, loc,
                    "overloads of JS member '" .. js_name .. "' on '" .. brand.id ..
                    "' have conflicting reflection manifest policies (first declared at " .. format_loc(prev.loc) .. ")")
            end
            return
        end
        bucket[js_name] = { name = js_name, policy = policy, loc = loc }
        brand.has_any_rules = true
        if brand.anchor_kind == "prototype" and brand.anchor_ref.kind == "global" then
            fs.requested_global_anchors[brand.anchor_ref.name] = true
        end
    end

    local function register_custom_binding_mode(fs, key, is_async, policy, loc)
        local prev = fs.custom_binding_modes[key]
        if prev then
            if prev.is_async ~= is_async then
                add_diag(project, fs, loc,
                    "custom binding '" .. key .. "' cannot be declared both synchronous and async (first declared at " ..
                    format_loc(prev.loc) .. ")")
            elseif not policy_equal(prev.policy, policy) then
                add_diag(project, fs, loc,
                    "overloads of custom binding '" .. key .. "' have conflicting reflection manifest policies (first declared at " ..
                    format_loc(prev.loc) .. ")")
            end
            return
        end
        fs.custom_binding_modes[key] = { is_async = is_async, policy = policy, loc = loc }
    end

    local function add_binding_policy(fs, bucket_name, key, policy, loc)
        local bucket = fs[bucket_name]
        local prev = bucket[key]
        if prev then
            if not policy_equal(prev.policy, policy) then
                add_diag(project, fs, loc,
                    "overloads of custom binding '" .. key .. "' have conflicting reflection manifest policies (first declared at " ..
                    format_loc(prev.loc) .. ")")
            end
            return
        end
        bucket[key] = { key = key, policy = policy, loc = loc }
    end

    local function add_generated_binding(fs, key, spec, loc)
        if fs.generated_binding_keys[key] then
            local prev = fs.generated_binding_by_key[key]
            -- Identical imported namespace function target (`W2-C9`): reuse the single binding entry
            -- so renamed overloads of one imported export share one JS binding cleanly.
            if prev and prev.spec.kind == "ns_fn" and spec.kind == "ns_fn"
                and prev.spec.specifier == spec.specifier and prev.spec.member == spec.member then
                return true
            end
            add_diag(project, fs, loc or { file = fs.path, line = 1, col = 1 },
                "duplicate generated browser binding key '" .. key .. "' (first generated at " ..
                format_loc(fs.generated_binding_locs[key]) .. ")")
            return false
        end
        local eloc = loc or { file = fs.path, line = 1, col = 1 }
        local entry = { key = key, spec = spec, loc = eloc }
        fs.generated_binding_keys[key] = true
        fs.generated_binding_locs[key] = eloc
        fs.generated_binding_by_key[key] = entry
        fs.generated_bindings[#fs.generated_bindings + 1] = entry
        return true
    end

    -- Build enforceable Wave 1 `argBrands` spec (`string` or `{ anyOf, nullable?, optional? }`, `W2-C6`).
    local function build_arg_brand_spec(sym, is_opt, allows_null)
        local brands = { sym.ts_name }
        if sym.derived_nominals then
            for _, dname in ipairs(sorted_keys(sym.derived_nominals)) do
                brands[#brands + 1] = dname
            end
            table.sort(brands, bytewise_less)
        end
        if #brands == 1 and not is_opt and not allows_null then
            return sym.ts_name
        end
        local spec = { anyOf = brands }
        if allows_null then spec.nullable = true end
        if is_opt then spec.optional = true end
        return spec
    end

    -- Build affirmative least-privilege `awaitPolicy` for standalone `Promise<T>` properties/roots (`W2-C10`).
    -- Returns `(promise_caps_array, await_policy_or_nil, err_or_nil)`.
    local function build_standalone_promise_policy(inner_ir, ann)
        local extra_caps = {}
        if ann and ann.caps then
            for _, c in ipairs(sorted_keys(ann.caps)) do
                if c ~= "await" then
                    extra_caps[#extra_caps + 1] = c
                end
            end
        end
        local is_handle_inner = (inner_ir.kind == "wrapper" or inner_ir.kind == "raw_handle" or inner_ir.kind == "opaque_handle")
        if not is_handle_inner then
            if #extra_caps > 0 then
                return nil, nil, "@titan-caps '" .. table.concat(extra_caps, ", ") ..
                    "' cannot be granted on a scalar Promise result"
            end
            return { "await" }, nil, nil
        end
        local ap = {}
        if inner_ir.kind == "opaque_handle" then
            if #extra_caps > 0 or (ann and ann.callable_return) then
                return nil, nil, "@titan-opaque cannot be combined with extra @titan-caps or @titan-callable-return on Promise result"
            end
            ap.opaqueReturn = true
        else
            if inner_ir.kind == "wrapper" and inner_ir.sym.ann and inner_ir.sym.ann.nominal then
                ap.resultBrand = inner_ir.sym.ts_name
            end
            if #extra_caps > 0 then
                ap.returnCaps = extra_caps
            end
            if ann and ann.callable_return then
                ap.callableReturn = true
            end
        end
        return { "await" }, ap, nil
    end
    -- Build a Wave 1 egress policy table from return TypeIR + annotations.
    local function build_egress_policy(ret_ir, ann, is_async_call)
        local p = {}
        local eff_ret = is_async_call and ret_ir.kind == "promise" and ret_ir.inner or ret_ir

        if ann and ann.opaque then
            p.opaqueReturn = true
        else
            if ann and ann.caps then
                p.returnCaps = copy_caps_sorted(ann.caps)
            end
            if ann and ann.callable_return then
                p.callableReturn = true
            end
            if eff_ret and eff_ret.kind == "wrapper" and eff_ret.sym.ann and eff_ret.sym.ann.nominal then
                p.resultBrand = eff_ret.sym.ts_name
            end
        end

        if ann and ann.accepts_opaque then
            p.acceptsOpaque = true
        end

        if p.opaqueReturn and (p.returnCaps or p.resultBrand or p.callableReturn) then
            -- Already diagnosed in parse_annotations for caps/callable; catch nominal return + opaque here!
            return nil, "@titan-opaque cannot be combined with a @titan-nominal return type"
        end
        return p, nil
    end

    -- Use-site callback transport validation (`W2-C1`): attributes transport errors to the
    -- actual calling declaration `fs`/`loc` rather than an imported alias's defining file,
    -- and keeps alias cache hits independent of `is_custom_fn`.
    local function validate_callback_param_transport(fs, loc, pt, param_name, is_custom_fn)
        if not pt or pt.kind ~= "callback" then return true end
        if pt.conflict_mode then
            add_diag(project, fs, loc,
                "callback parameter '" .. tostring(param_name or "cb") ..
                "' cannot combine /** @titan-sync */ and /** @titan-async-callback */")
            return false
        end
        if pt.mode == "unannotated" then
            add_diag(project, fs, loc,
                "callback parameter '" .. tostring(param_name or "cb") ..
                "' requires /** @titan-sync */ (synchronous JS function via BrowserSyncCallback), " ..
                "browser.listen_* for DOM/rAF/resize events, or /** @titan-async-callback */ on a custom declare function expecting CallableView")
            return false
        end
        if pt.mode == "async" and not is_custom_fn then
            add_diag(project, fs, loc,
                "@titan-async-callback is only valid on top-level custom 'declare function' bindings (use /** @titan-sync */ on reflected methods)")
            return false
        end
        return true
    end

    -- Lower a callable's parameter list (shared by methods, constructors, custom functions, path calls).
    local function lower_params(fs, raw_params, ann, ctx)
        local is_method = ctx.is_method == true
        local is_custom_fn = ctx.is_custom_fn == true
        local self_sym = ctx.self_sym
        local ns_prefix = ctx.ns_prefix
        local js_params = {}      -- 1-based JS positional entries (including elided literal tags!)
        local titan_params = {}   -- exposed Titan parameters
        local used_names = {}
        local js_idx = 0
        local seen_opt = false
        local first_opt_name = nil
        local arg_caps = nil
        local arg_brands = nil
        local auto_signal_arg = nil
        local param_js_index_by_raw = {}
        local param_type_by_raw = {}

        local start_i = 1
        if raw_params[1] and raw_params[1].is_this then
            if not is_method then
                add_diag(project, fs, loc_or_default(raw_params[1].loc, fs.path),
                    "'this' parameter is only valid as the first parameter of a class/interface method")
                return nil
            end
            -- Verify `this` matches enclosing type or is compatible.
            local this_t = unwrap_paren(raw_params[1].type_ann)
            if this_t and this_t.tag == "RefType" and self_sym then
                local sym = lookup_symbol(fs, this_t.parts or {}, ns_prefix, this_t.loc)
                if sym and sym ~= self_sym then
                    add_diag(project, fs, loc_or_default(raw_params[1].loc, fs.path),
                        "'this' parameter type '" .. sym.ts_name .. "' does not match enclosing type '" .. self_sym.ts_name .. "'")
                    return nil
                end
            end
            start_i = 2
        end

        for i = start_i, #raw_params do
            local rp = raw_params[i]
            local ploc = loc_or_default(rp.loc, fs.path)
            if rp.is_this then
                add_diag(project, fs, ploc, "'this' parameter must be the first parameter")
                return nil
            end
            if rp.rest then
                add_diag(project, fs, ploc,
                    "rest parameter '..." .. tostring(rp.name or "args") ..
                    "' is not supported; declare fixed-arity overloads with /** @titan-rename */ or a custom binding in bindings.js")
                return nil
            end

            local raw_name = rp.name or ("arg" .. tostring(i))
            local pdoc = rp.doc or (rp.type_ann and rp.type_ann.doc)
            local pann = parse_annotations(project, fs, pdoc, "param", ploc, fs.import_aliases)
            if pann.accepts_opaque and not is_custom_fn then
                add_diag(project, fs, pann.accepts_opaque_loc or ploc,
                    "@titan-accepts-opaque is only valid on top-level custom 'declare function' bindings (not brand methods)")
                return nil
            end
            local pctx = {
                self_sym = self_sym,
                is_custom_fn = is_custom_fn,
                param_name = raw_name,
                cb_sync = pann.sync,
                cb_async = pann.async_callback,
                opaque = pann.opaque,
                accepts_opaque = (ann and ann.accepts_opaque) or pann.accepts_opaque,
                caps = pann.caps or (ann and ann.param_caps and ann.param_caps[raw_name] and ann.param_caps[raw_name].caps),
            }
            if pann.accepts_opaque then
                ctx.param_accepts_opaque = true
            end
            if not rp.type_ann then
                add_diag(project, fs, ploc, "parameter '" .. raw_name .. "' must have an explicit type annotation")
                return nil
            end
            local pt = resolve_type(fs, rp.type_ann, "param", pctx, ns_prefix)
            if not pt then return nil end
            if not validate_callback_param_transport(fs, ploc, pt, raw_name, is_custom_fn) then return nil end
            if pt.kind == "null_only" or (pt.kind == "void" and not pt.explicit_undefined) then
                add_diag(project, fs, ploc, "parameter '" .. raw_name .. "' cannot have type '" .. pt.kind .. "'")
                return nil
            end

            local is_opt = rp.optional == true
            local allows_null = pt.nullable == true

            -- W2-D4: Strict `?` vs `| undefined` check!
            if not is_opt and (pt.has_undefined or pt.explicit_undefined) then
                add_diag(project, fs, ploc,
                    "required parameter '" .. raw_name .. "' includes 'undefined' without '?'; " ..
                    "browser wire nil maps to JS null, not undefined (use '" .. raw_name .. "?: T' for an optional trailing parameter, '" ..
                    raw_name .. ": T | null' for a required nullable parameter, or a custom binding in bindings.js)")
                return nil
            end
            if is_opt and pt.kind == "void" then
                add_diag(project, fs, ploc, "optional parameter '" .. raw_name .. "' cannot have type 'undefined' or 'void'")
                return nil
            end

            -- W2-D4: Interior optional before a required parameter!
            if not is_opt and seen_opt then
                for _, prev in ipairs(js_params) do
                    if prev.optional and not prev.allows_null then
                        add_diag(project, fs, prev.loc,
                            "optional parameter '" .. prev.raw_name .. "' precedes required parameter '" .. raw_name ..
                            "' and cannot be omitted without shifting JS arguments (browser wire nil maps to JS null, not undefined; make it required nullable 'T | null' or reorder)")
                        return nil
                    end
                end
            end
            if is_opt then
                seen_opt = true
                first_opt_name = first_opt_name or raw_name
            end

            -- Record positional argCaps / argBrands for Wave 1 manifest (0-based JS arg index, `W2-C6`).
            local caps_for_p = pctx.caps
            if caps_for_p then
                if pt.kind ~= "wrapper" and pt.kind ~= "raw_handle" and pt.kind ~= "opaque_handle" then
                    add_diag(project, fs, ploc,
                        "@titan-param-caps on parameter '" .. raw_name .. "' requires a browser handle type (got '" .. pt.kind .. "')")
                    return nil
                end
                if is_opt or allows_null then
                    add_diag(project, fs, ploc,
                        "@titan-param-caps on parameter '" .. raw_name .. "' requires a required, non-nullable handle parameter")
                    return nil
                end
                local sorted_c = copy_caps_sorted(caps_for_p)
                if sorted_c then
                    arg_caps = arg_caps or {}
                    arg_caps[js_idx] = sorted_c
                end
            end
            if pt.kind == "wrapper" and pt.sym.ann and pt.sym.ann.nominal then
                arg_brands = arg_brands or {}
                arg_brands[js_idx] = build_arg_brand_spec(pt.sym, is_opt, allows_null)
            end
            -- Auto-detect `signal?: AbortSignal` in options-bag parameter for async calls.
            if ctx.is_async_call and auto_signal_arg == nil and pt.kind == "options" then
                if pt.sym.has_abort_signal_field then
                    auto_signal_arg = js_idx
                end
            end

            param_js_index_by_raw[raw_name] = js_idx
            param_type_by_raw[raw_name] = pt

            -- Literal-tag factory elision (`contextId: "2d"`). Diagnose optional/nullable single literals (`W2-C4`).
            if pt.kind == "literal_const" then
                if is_opt or allows_null then
                    add_diag(project, fs, ploc,
                        "optional or nullable single-literal parameter '" .. raw_name ..
                        "' is not supported; declare non-optional overloads with /** @titan-rename */ or a string-literal union")
                    return nil
                end
                if pt.lit_kind == "number" then
                    local nv = pt.value
                    if type(nv) ~= "number" or nv ~= nv or nv == math.huge or nv == -math.huge then
                        add_diag(project, fs, ploc, "numeric literal tag on '" .. raw_name .. "' must be a finite JS number")
                        return nil
                    end
                    if math.type(nv) == "integer" and (nv < -9007199254740991 or nv > 9007199254740991) then
                        if math.tointeger(nv + 0.0) ~= nv then
                            add_diag(project, fs, ploc,
                                "numeric literal tag " .. tostring(nv) .. " on '" .. raw_name ..
                                "' cannot be represented exactly as a JS Number")
                            return nil
                        end
                    end
                end
                js_params[#js_params + 1] = {
                    js_index = js_idx,
                    elided_literal = true,
                    lit_kind = pt.lit_kind,
                    lit_value = pt.value,
                    optional = false,
                    allows_null = false,
                    raw_name = raw_name,
                    loc = ploc,
                }
            else
                -- Escape parameter name to valid Titan Name (not keyword, not `self`, not `browser`/`async`).
                local tname, perr = naming.escape_param(raw_name, true, used_names, project.stats)
                if not tname then
                    add_diag(project, fs, ploc, tostring(perr))
                    return nil
                end
                if tname == "browser" or tname == "async" or tname:sub(1, 6) == "__dts_" then
                    if tname:sub(1, 6) == "__dts_" then
                        tname = "p" .. tname
                    else
                        tname = tname .. "_"
                    end
                    while used_names[tname] do tname = tname .. "_" end
                end
                used_names[tname] = true

                -- If callback param, intern shared thunk (and for @titan-sync, register factory).
                local thunk = nil
                if pt.kind == "callback" then
                    fs.needs_browser = true
                    local sync_owned_externally = (pt.mode == "sync" and pt.alias_sym ~= nil
                        and pt.alias_sym.ann and pt.alias_sym.ann.sync and pt.alias_sym.owner_file ~= fs)
                    if not sync_owned_externally then
                        thunk = intern_callback_thunk(fs, pt)
                    end
                    if pt.mode == "sync" then
                        local factory_name
                        if pt.alias_sym then
                            local existing_fac = fs.callback_factory_by_alias[pt.alias_sym]
                            if existing_fac then
                                factory_name = existing_fac
                            elseif pt.alias_sym.ann and pt.alias_sym.ann.sync and pt.alias_sym.owner_file ~= fs then
                                -- Owner module already exports `new_<alias>_callback`.
                                factory_name = nil
                            else
                                local alias_snake = pt.alias_sym.ann.rename
                                    or make_snake(project, fs, pt.alias_sym.short_name, pt.alias_sym.loc, false, "callback type")
                                if alias_snake then
                                    factory_name = "new_" .. alias_snake .. "_callback"
                                    fs.callback_factory_by_alias[pt.alias_sym] = factory_name
                                    fs.sync_factory_names[#fs.sync_factory_names + 1] = {
                                        name = factory_name,
                                        thunk = thunk,
                                        loc = pt.alias_sym.loc,
                                        doc = pt.alias_sym.ann.doc,
                                    }
                                end
                            end
                        else
                            local base_slug
                            if pann.rename then
                                base_slug = pann.rename
                            elseif ctx.owner_snake then
                                base_slug = ctx.owner_snake .. "_" .. (ctx.fn_snake or "fn") .. "_" .. tname
                            else
                                base_slug = (ctx.fn_snake or "fn") .. "_" .. tname
                            end
                            factory_name = "new_" .. base_slug .. "_callback"
                            fs.sync_factory_names[#fs.sync_factory_names + 1] = {
                                name = factory_name,
                                thunk = thunk,
                                loc = ploc,
                                doc = pann.doc,
                            }
                        end
                    end
                end

                local pentry = {
                    js_index = js_idx,
                    elided_literal = false,
                    raw_name = raw_name,
                    titan_name = tname,
                    type_ir = pt,
                    thunk = thunk,
                    optional = is_opt,
                    allows_null = allows_null,
                    titan_optional = is_opt or allows_null,
                    loc = ploc,
                }
                js_params[#js_params + 1] = pentry
                titan_params[#titan_params + 1] = pentry
            end

            js_idx = js_idx + 1
        end

        -- Validate explicit `@titan-param-caps` param names exist.
        if ann and ann.param_caps then
            for pname, rec in pairs(ann.param_caps) do
                if param_js_index_by_raw[pname] == nil then
                    add_diag(project, fs, rec.loc,
                        "@titan-param-caps references unknown parameter '" .. pname .. "'")
                end
            end
        end

        -- Compute min_required_arity (last non-optional JS param index + 1).
        local min_required = 0
        for idx = 1, #js_params do
            if not js_params[idx].optional then
                min_required = idx
            end
        end

        -- Resolve `signalArg` / `signalProp` for async calls.
        local signal_arg = nil
        local signal_prop = nil
        if ctx.is_async_call then
            if ann and ann.signal then
                local sidx = param_js_index_by_raw[ann.signal.param]
                if sidx == nil then
                    add_diag(project, fs, ann.signal.loc,
                        "@titan-signal references unknown parameter '" .. ann.signal.param .. "'")
                else
                    local st = param_type_by_raw[ann.signal.param]
                    if st and st.kind ~= "options" then
                        add_diag(project, fs, ann.signal.loc,
                            "@titan-signal parameter '" .. ann.signal.param .. "' must be an options bag interface")
                    else
                        signal_arg = sidx
                        signal_prop = ann.signal.prop
                    end
                end
            elseif auto_signal_arg ~= nil then
                signal_arg = auto_signal_arg
                signal_prop = "signal"
            end
        end

        return {
            js_params = js_params,
            titan_params = titan_params,
            min_required = min_required,
            has_trailing_optionals = (min_required < #js_params),
            arg_caps = arg_caps,
            arg_brands = arg_brands,
            signal_arg = signal_arg,
            signal_prop = signal_prop,
            accepts_opaque = ctx.param_accepts_opaque == true,
        }
    end

    -- Pass 3: Lower `@titan-options` interfaces first (so methods know `has_abort_signal_field` & depth!).
    -- Uses an iterative post-order stack to compute each interface's TRUE intrinsic depth bottom-up
    -- with ZERO outer `cur_depth` poisoning of shared child options modules (`W2-C1`).
    local opt_state = {} -- nil = unvisited, 1 = on stack (visiting), 2 = finalized

    local function lower_options_symbol(start_sym)
        if opt_state[start_sym] == 2 then
            return start_sym.options_ir
        end
        local stack = { { sym = start_sym, phase = "enter" } }

        while #stack > 0 do
            local frame = stack[#stack]
            local sym = frame.sym

            if frame.phase == "enter" then
                if opt_state[sym] == 2 then
                    stack[#stack] = nil
                elseif sym.invalid then
                    sym.options_ir = false
                    opt_state[sym] = 2
                    stack[#stack] = nil
                else
                    project.stats.lower_steps = project.stats.lower_steps + 1
                    opt_state[sym] = 1
                    local fs = sym.owner_file

                    -- Collect inherited + own properties safely (Pass 2B already cleared cyclic edges; guard visited too).
                    local chain = {}
                    local chain_seen = {}
                    local cur = sym
                    while cur and not chain_seen[cur] and not cur.invalid do
                        chain_seen[cur] = true
                        chain[#chain + 1] = cur
                        cur = cur.base_sym
                    end
                    local merged_members = {}
                    local by_js_key = {}
                    for ci = #chain, 1, -1 do
                        local csym = chain[ci]
                        for _, m in ipairs(csym.decl.members or {}) do
                            local mloc = loc_or_default(m.loc, fs.path)
                            if m.tag ~= "PropertySig" or m.static then
                                add_diag(project, fs, mloc,
                                    "options interface '" .. sym.ts_name .. "' can only contain non-static property fields")
                            else
                                local existing_idx = by_js_key[m.name]
                                if existing_idx then
                                    merged_members[existing_idx] = { member = m, owner = csym }
                                else
                                    local idx = #merged_members + 1
                                    by_js_key[m.name] = idx
                                    merged_members[idx] = { member = m, owner = csym }
                                end
                            end
                        end
                    end

                    local field_items = {}
                    local has_abort_signal = false
                    local to_push = {}
                    local pushed_set = {}
                    local hit_cycle = false

                    for _, entry in ipairs(merged_members) do
                        project.stats.lower_steps = project.stats.lower_steps + 1
                        local m = entry.member
                        local mloc = loc_or_default(m.loc, fs.path)
                        local mann = parse_annotations(project, fs, m.doc, "property", mloc, fs.import_aliases)
                        local js_key = m.name

                        if js_key == "__proto__" then
                            add_diag(project, fs, mloc, "options field '__proto__' is forbidden by titan.browser")
                        elseif #js_key > lower.MAX_OPTIONS_KEY_BYTES then
                            add_diag(project, fs, mloc,
                                "options field '" .. js_key .. "' exceeds maximum of " .. tostring(lower.MAX_OPTIONS_KEY_BYTES) .. " UTF-8 bytes")
                        end

                        local ft = nil
                        if not m.type_ann then
                            add_diag(project, fs, mloc, "options field '" .. js_key .. "' must have an explicit type annotation")
                        else
                            ft = resolve_type(fs, m.type_ann, "options_field", { opaque = mann.opaque, caps = mann.caps }, sym.ns_prefix)
                        end
                        if ft then
                            if ft.kind == "callback" or ft.kind == "promise" or ft.kind == "void"
                                or ft.kind == "null_only" or ft.kind == "literal_const" then
                                add_diag(project, fs, mloc,
                                    "options field '" .. js_key .. "' cannot have type " .. ft.kind)
                            else
                                local is_opt = m.optional == true
                                local has_null = ft.nullable == true
                                if not is_opt and (ft.has_undefined or ft.explicit_undefined) then
                                    add_diag(project, fs, mloc,
                                        "required options field '" .. js_key .. "' includes 'undefined' without '?'; use '" ..
                                        js_key .. "?: T' or '" .. js_key .. ": T | null'")
                                end

                                -- Detect `signal?: AbortSignal` for automatic async `signalArg` wiring.
                                if js_key == "signal" then
                                    if (ft.kind == "raw_handle" and ft.builtin_name == "AbortSignal")
                                        or (ft.kind == "wrapper" and ft.sym.short_name == "AbortSignal") then
                                        has_abort_signal = true
                                    end
                                end

                                local child_cyclic = false
                                local child_invalid = false
                                if ft.kind == "options" then
                                    local csym = ft.sym
                                    if csym.invalid then
                                        child_invalid = true
                                        fs.has_errors = true
                                    elseif opt_state[csym] == 1 then
                                        add_diag(project, fs, mloc,
                                            "circular nesting detected in options interface '" .. sym.ts_name .. "' via '" .. js_key .. "'")
                                        if csym.owner_file ~= fs then
                                            add_diag(project, csym.owner_file, csym.loc,
                                                "circular nesting detected involving options interface '" .. csym.ts_name .. "'")
                                        end
                                        child_cyclic = true
                                        hit_cycle = true
                                        csym.invalid = true
                                    elseif opt_state[csym] == nil and not pushed_set[csym] then
                                        pushed_set[csym] = true
                                        to_push[#to_push + 1] = csym
                                    end
                                end

                                field_items[#field_items + 1] = {
                                    member = m,
                                    owner = entry.owner,
                                    js_key = js_key,
                                    mann = mann,
                                    mloc = mloc,
                                    ft = ft,
                                    is_opt = is_opt,
                                    has_null = has_null,
                                    child_cyclic = child_cyclic,
                                    child_invalid = child_invalid,
                                }
                            end
                        end
                    end

                    frame.phase = "finish"
                    frame.field_items = field_items
                    frame.has_abort_signal = has_abort_signal
                    frame.hit_cycle = hit_cycle
                    for pi = #to_push, 1, -1 do
                        stack[#stack + 1] = { sym = to_push[pi], phase = "enter" }
                    end
                end
            else
                -- Post-order finish: all non-cyclic children already have finalized intrinsic `depth` & `total_pairs`.
                local fs = sym.owner_file
                local field_scope = naming.new_scope()
                field_scope:reserve("to_browser_options", sym.loc, "synthesized method")

                local fields = {}
                local total_pairs = 0
                local max_child_depth = 0
                local failed = frame.hit_cycle or sym.invalid == true

                for _, item in ipairs(frame.field_items) do
                    local ft = item.ft
                    local pair_weight = 1
                    if ft.kind == "options" then
                        local csym = ft.sym
                        if item.child_cyclic then
                            failed = true
                        elseif item.child_invalid or csym.invalid or not csym.options_ir then
                            failed = true
                            fs.has_errors = true
                        else
                            local child_ir = csym.options_ir
                            local child_depth = child_ir.depth
                            if child_depth + 1 > lower.MAX_OPTIONS_DEPTH then
                                add_diag(project, fs, item.mloc,
                                    "options interface '" .. sym.ts_name .. "' nesting via '" .. item.js_key ..
                                    "' exceeds maximum depth of " .. tostring(lower.MAX_OPTIONS_DEPTH))
                                failed = true
                            end
                            if child_depth > max_child_depth then
                                max_child_depth = child_depth
                            end
                            pair_weight = 1 + child_ir.total_pairs
                        end
                    end
                    total_pairs = total_pairs + pair_weight

                    local fname = resolve_decl_name(project, fs, item.js_key, item.mann, item.mloc, false, "options field")
                    if fname and declare_in_scope(project, fs, field_scope, fname, item.mloc, "options field") then
                        local mode, null_flag_name
                        if not item.is_opt and not item.has_null then
                            mode = "required"
                        elseif not item.is_opt and item.has_null then
                            mode = "required_null"
                        elseif item.is_opt and not item.has_null then
                            mode = "optional"
                        else
                            mode = "optional_null"
                            null_flag_name = fname .. "_null"
                            declare_in_scope(project, fs, field_scope, null_flag_name, item.mloc, "synthesized options null flag")
                        end

                        local opt_origin = memo_member_origin(fs, item.member, "optfield", item.owner.owner_file,
                            item.member.name_loc or item.mloc,
                            function(b)
                                b:ident(item.owner.ts_name)
                                b:text("#")
                                b:ident(item.js_key)
                                b:text(item.is_opt and "?: " or ": ")
                                b:type_node(item.member.type_ann, 0)
                            end,
                            (item.mann and item.mann.rename) and function(b)
                                b:text("renamed via `@titan-rename`")
                            end or nil)
                        fields[#fields + 1] = {
                            js_key = item.js_key,
                            titan_name = fname,
                            null_flag_name = null_flag_name,
                            mode = mode,
                            type_ir = ft,
                            doc = item.mann.doc,
                            loc = item.mloc,
                            origin = opt_origin,
                        }
                    end
                end

                if total_pairs > lower.MAX_OPTIONS_PAIRS then
                    add_diag(project, fs, sym.loc,
                        "options interface '" .. sym.ts_name .. "' exceeds maximum of " .. tostring(lower.MAX_OPTIONS_PAIRS) .. " total pairs")
                    failed = true
                end

                if failed then
                    sym.invalid = true
                    sym.options_ir = false
                else
                    sym.has_abort_signal_field = frame.has_abort_signal
                    sym.options_ir = {
                        sym = sym,
                        name = sym.titan_name,
                        fields = fields,
                        depth = 1 + max_child_depth,
                        total_pairs = total_pairs,
                        doc = sym.ann.doc,
                        loc = sym.loc,
                        origin = build_origin(fs, sym.owner_file, sym.decl.name_loc or sym.loc,
                            function(b) b:text("interface "); b:ident(sym.ts_name) end,
                            sym.ann.options and function(b) b:text("encodes an options bag via `@titan-options`") end or nil),
                    }
                end
                opt_state[sym] = 2
                stack[#stack] = nil
            end
        end
        return start_sym.options_ir
    end

    for _, fs in ipairs(project.files) do
        for _, sym in ipairs(fs.local_symbols) do
            if sym.role == "options" and not sym.invalid then
                lower_options_symbol(sym)
            end
        end
    end

    -- Helpers for `@titan-path` member lookup and terminal signature validation (`W2-C6`).
    local function find_member_in_chain(wrapper_sym, js_name, want_kind)
        local cur = wrapper_sym
        local visited = {}
        while cur and not visited[cur] and not cur.invalid do
            visited[cur] = true
            for _, m in ipairs(cur.decl.members or {}) do
                if not m.static and m.name == js_name and m.access ~= "private" and m.access ~= "protected" then
                    if want_kind == "readable" and (m.tag == "PropertySig" or m.tag == "GetterSig") then
                        return m, cur
                    elseif want_kind == "writable" and ((m.tag == "PropertySig" and not m.readonly) or m.tag == "SetterSig") then
                        return m, cur
                    elseif want_kind == "readonly_check" and m.tag == "PropertySig" and m.readonly then
                        return m, cur
                    elseif want_kind == "method" and m.tag == "MethodSig" then
                        return m, cur
                    end
                end
            end
            cur = cur.base_sym
        end
        return nil, nil
    end

    local function find_methods_in_chain(wrapper_sym, js_name)
        local found = {}
        local cur = wrapper_sym
        local visited = {}
        while cur and not visited[cur] and not cur.invalid do
            visited[cur] = true
            for _, m in ipairs(cur.decl.members or {}) do
                if not m.static and m.name == js_name and m.tag == "MethodSig"
                    and m.access ~= "private" and m.access ~= "protected" then
                    found[#found + 1] = { member = m, owner = cur }
                end
            end
            cur = cur.base_sym
        end
        return found
    end

    local function sym_is_same_or_derived(derived_sym, base_sym)
        if derived_sym == base_sym then return true end
        for _, anc in ipairs(derived_sym.ancestors or {}) do
            if anc == base_sym then return true end
        end
        return false
    end

    local function path_type_compatible(actual, expected, mode, allow_void_discard)
        if not actual or not expected then return false end
        if allow_void_discard and actual.kind == "void" then
            return expected.kind ~= "promise"
        end
        if actual.kind ~= expected.kind then
            return false
        end
        if actual.kind == "wrapper" or actual.kind == "options" then
            if mode == "param" then
                if not sym_is_same_or_derived(actual.sym, expected.sym) then return false end
            else
                if not sym_is_same_or_derived(expected.sym, actual.sym) then return false end
            end
        elseif actual.kind == "raw_handle" then
            if actual.builtin_name ~= expected.builtin_name then return false end
        elseif actual.kind == "string_literal_union" then
            if not caps_equal(actual.values, expected.values) then return false end
        elseif actual.kind == "literal_const" then
            if actual.lit_kind ~= expected.lit_kind or actual.value ~= expected.value then return false end
        end
        local a_null = (actual.nullable == true or actual.has_undefined == true)
        local e_null = (expected.nullable == true or expected.has_undefined == true)
        if mode == "return" then
            if e_null and not a_null then return false end
        else
            if a_null and not e_null then return false end
        end
        return true
    end

    -- Pass 4: Lower each file's wrappers, enums, type-alias constants, roots, and custom functions.
    for _, fs in ipairs(project.files) do
        if project.decl_budget_exceeded then
            fs.has_errors = true
        end
        -- Pre-count short names per private-binding category so disambiguated namespace keys
        -- use bijective `encode_mod_id(sym.ts_name)` without ever colliding (`W2-C9`).
        local short_counts = { ctor = {}, root = {}, val = {}, fn = {} }
        for _, sym in ipairs(fs.local_symbols) do
            if not sym.invalid then
                if sym.role == "wrapper" and sym.kind == "class" then
                    short_counts.ctor[sym.short_name] = (short_counts.ctor[sym.short_name] or 0) + 1
                elseif sym.kind == "var" then
                    short_counts.root[sym.short_name] = (short_counts.root[sym.short_name] or 0) + 1
                    short_counts.val[sym.short_name] = (short_counts.val[sym.short_name] or 0) + 1
                elseif sym.kind == "function" and sym.ns_import_alias then
                    short_counts.fn[sym.short_name] = (short_counts.fn[sym.short_name] or 0) + 1
                end
            end
        end
        local function make_private_key(kind_tag, sym)
            local count = short_counts[kind_tag] and short_counts[kind_tag][sym.short_name] or 0
            local slug
            if count > 1 then
                slug = encode_mod_id(sym.ts_name)
            else
                slug = encode_mod_id(sym.short_name)
            end
            return "__dts_" .. fs.mod_id .. "_" .. kind_tag .. "_" .. slug
        end
        -- Emit & reserve module-level callback factory functions for `@titan-sync` type aliases.
        for _, sym in ipairs(fs.local_symbols) do
            if sym.kind == "type_alias" and sym.ann and sym.ann.sync and not sym.invalid then
                local cb_ir = resolve_type_alias(sym, "type_alias", {})
                if cb_ir and cb_ir.kind == "callback" and cb_ir.mode == "sync" then
                    fs.needs_browser = true
                    local thunk = intern_callback_thunk(fs, cb_ir)
                    local alias_snake = sym.ann.rename
                        or make_snake(project, fs, sym.short_name, sym.loc, false, "callback type")
                    if alias_snake then
                        local factory_name = "new_" .. alias_snake .. "_callback"
                        fs.callback_factory_by_alias[sym] = factory_name
                        if fs.module_scope:has(factory_name) then
                            declare_in_scope(project, fs, fs.module_scope, factory_name, sym.loc, "synthesized callback factory")
                        else
                            fs.module_scope:reserve(factory_name, sym.loc, "callback factory '" .. factory_name .. "'")
                            fs.sync_factory_names[#fs.sync_factory_names + 1] = {
                                name = factory_name,
                                thunk = thunk,
                                loc = sym.loc,
                                doc = sym.ann.doc,
                                origin = build_origin(fs, sym.owner_file, sym.decl.name_loc or sym.loc,
                                    function(b)
                                        b:text("type ")
                                        b:ident(sym.ts_name)
                                        b:text(" = ")
                                        b:type_node(sym.decl.value, 0)
                                    end,
                                    function(b) b:text("synchronous callback via `@titan-sync`") end),
                                pre_reserved = true,
                            }
                        end
                    end
                end
            end
        end

        -- Reserve top-level nominal record names (`wrapper` and `options`).
        for _, sym in ipairs(fs.local_symbols) do
            if (sym.role == "wrapper" or sym.role == "options") and sym.titan_name then
                declare_in_scope(project, fs, fs.module_scope, sym.titan_name, sym.loc, sym.role)
            end
        end

        -- Emit options records IR.
        for _, sym in ipairs(fs.local_symbols) do
            if project.decl_budget_exceeded then break end
            if sym.role == "options" and sym.options_ir and not sym.invalid then
                if not count_emitted_decl(project, fs, sym.loc, 1 + #sym.options_ir.fields) then
                    break
                end
                fs.needs_browser = true
                fs.options_records[#fs.options_records + 1] = sym.options_ir
            end
        end

        -- Emit enum constants IR.
        for _, sym in ipairs(fs.local_symbols) do
            if project.decl_budget_exceeded then break end
            if sym.kind == "enum" and not sym.invalid then
                local er = resolve_enum(sym)
                if er then
                    local prefix = sym.ann.rename or sym.short_name
                    for _, item in ipairs(er.items) do
                        if project.decl_budget_exceeded then break end
                        local cname = prefix .. "_" .. item.name
                        if naming.is_valid_ident(cname) and not naming.is_keyword(cname) then
                            if declare_in_scope(project, fs, fs.module_scope, cname, item.loc, "enum constant") then
                                if not count_emitted_decl(project, fs, item.loc, 1) then break end
                                fs.constants[#fs.constants + 1] = {
                                    name = cname,
                                    titan_type = item.titan_type,
                                    value = item.value,
                                    doc = item.doc,
                                    origin = build_origin(fs, sym.owner_file, item.loc or sym.decl.name_loc or sym.loc,
                                        function(b)
                                            b:text("enum ")
                                            b:ident(sym.ts_name)
                                            b:text(".")
                                            b:ident(item.name)
                                        end, nil),
                                }
                            end
                        end
                    end
                end
            elseif sym.kind == "type_alias" and not sym.invalid then
                -- If type alias is a closed string-literal union, emit named `const`s!
                local t = resolve_type_alias(sym, "type_alias", {})
                if t and t.kind == "string_literal_union" and not t.nullable and not t.has_undefined then
                    local prefix = (sym.ann.rename or sym.short_name):upper()
                    local alias_origin = nil
                    for _, s in ipairs(t.values) do
                        if project.decl_budget_exceeded then break end
                        local slug = s:gsub("[^A-Za-z0-9]+", "_"):gsub("^_+", ""):gsub("_+$", ""):upper()
                        if slug ~= "" then
                            local cname = prefix .. "_" .. slug
                            if naming.is_valid_ident(cname) and not naming.is_keyword(cname) and not fs.module_scope:has(cname) then
                                declare_in_scope(project, fs, fs.module_scope, cname, sym.loc, "string literal union constant")
                                if not count_emitted_decl(project, fs, sym.loc, 1) then break end
                                if not alias_origin then
                                    alias_origin = build_origin(fs, sym.owner_file, sym.decl.name_loc or sym.loc,
                                        function(b)
                                            b:text("type ")
                                            b:ident(sym.ts_name)
                                            b:text(" = ")
                                            b:type_node(sym.decl.value, 0)
                                        end, nil)
                                end
                                fs.constants[#fs.constants + 1] = {
                                    name = cname,
                                    titan_type = "string",
                                    value = s,
                                    doc = sym.ann.doc,
                                    origin = alias_origin,
                                }
                            end
                        end
                    end
                end
            end
        end
        -- Helper to lower one member (property/getter/setter/method) onto a wrapper.
        -- `target_brand` receives manifest rules ONLY when `is_own_member` OR nominal flattening.
        local function lower_wrapper_member(sym, member, member_owner, member_scope, out_list, is_static, record_manifest)
            project.stats.lower_steps = project.stats.lower_steps + 1
            local mloc = loc_or_default(member.loc, member_owner.owner_file.path)
            if member.access == "private" or member.access == "protected" then
                return
            end
            local tag = member.tag
            local owner_fs = member_owner.owner_file
            local owner_snake = make_snake(project, fs, sym.titan_name or sym.short_name, sym.loc, false, "type") or "obj"

            if tag == "IndexSig" then
                add_diag(project, fs, mloc,
                    "index signature on '" .. sym.ts_name .. "' is not supported; declare explicit methods or a custom binding in bindings.js")
                return
            elseif tag == "CallSig" or tag == "ConstructSig" then
                if tag == "ConstructSig" and member_scope:has("new") then
                    declare_in_scope(project, fs, member_scope, "new", mloc, "method")
                    return
                end
                add_diag(project, fs, mloc,
                    tag .. " on '" .. sym.ts_name .. "' is not supported; use 'declare class' with 'constructor(...)' or a 'declare function'")
                return
            end

            local kind_str = tag == "MethodSig" and "method"
                or tag == "PropertySig" and "property"
                or tag == "GetterSig" and "getter"
                or tag == "SetterSig" and "setter"
                or "method"
            local mann = parse_annotations(project, fs, member.doc, kind_str, mloc, owner_fs.import_aliases)
            local js_name = member.name

            -- Handle `@titan-path <get|set|call> <prop>.<member>`.
            if mann.path then
                if is_static then
                    add_diag(project, fs, mann.path.loc, "@titan-path is not supported on static members")
                    return
                end
                local pmode, hop1, hop2 = mann.path.mode, mann.path.prop, mann.path.member
                local h1_m, h1_owner = find_member_in_chain(sym, hop1, "readable")
                if not h1_m or not h1_owner then
                    add_diag(project, fs, mann.path.loc,
                        "@titan-path hop 1 '" .. hop1 .. "' was not found as a readable property on '" .. sym.ts_name .. "'")
                    return
                end
                local h1_tnode = (h1_m.tag == "GetterSig") and h1_m.return_type or h1_m.type_ann
                local h1_type = resolve_type(fs, h1_tnode, "return", { self_sym = h1_owner }, h1_owner.ns_prefix)
                if not h1_type or h1_type.kind ~= "wrapper" or h1_type.nullable then
                    add_diag(project, fs, mann.path.loc,
                        "@titan-path hop 1 '" .. hop1 .. "' on '" .. sym.ts_name .. "' must resolve to a non-nullable wrapper interface/class")
                    return
                end
                local hop_wrapper = h1_type.sym

                -- Authorize hop 1 `get` on hop 1's brand (in its owning file AND current file if same).
                local h1_brand = get_or_create_brand(h1_owner.owner_file, h1_owner)
                if not h1_brand then return end
                local h1_pol = {}
                if hop_wrapper.ann and hop_wrapper.ann.nominal then
                    h1_pol.resultBrand = hop_wrapper.ts_name
                end
                add_brand_rule(h1_owner.owner_file, h1_brand, "get", hop1, h1_pol, mann.path.loc)

                local fn_name = resolve_decl_name(project, fs, js_name, mann, mloc, false, kind_str)
                if not fn_name or not declare_in_scope(project, fs, member_scope, fn_name, mloc, kind_str) then
                    return
                end

                if pmode == "get" then
                    local h2_m, h2_owner = find_member_in_chain(hop_wrapper, hop2, "readable")
                    if not h2_m or not h2_owner then
                        add_diag(project, fs, mann.path.loc,
                            "@titan-path get '" .. hop1 .. "." .. hop2 .. "' target property '" .. hop2 .. "' not found on '" .. hop_wrapper.ts_name .. "'")
                        return
                    end
                    if tag == "MethodSig" and member.params and #member.params > 0 then
                        add_diag(project, fs, mloc, "@titan-path get method '" .. js_name .. "' must take 0 parameters")
                        return
                    end
                    local ret_tnode = (tag == "PropertySig") and member.type_ann or member.return_type
                    if not ret_tnode then
                        add_diag(project, fs, mloc, "@titan-path get '" .. js_name .. "' must have an explicit return type")
                        return
                    end
                    local ret_ir = resolve_type(fs, ret_tnode, "return", { self_sym = sym, opaque = mann.opaque, caps = mann.caps }, member_owner.ns_prefix)
                    if not ret_ir then return end
                    if not validate_result_type(project, fs, mloc, ret_ir, "@titan-path get '" .. js_name .. "'", false, false, false) then
                        return
                    end
                    -- Validate terminal property signature compatibility (`W2-C6`).
                    local h2_tnode = (h2_m.tag == "GetterSig") and h2_m.return_type or h2_m.type_ann
                    local h2_mann = parse_annotations(project, h2_owner.owner_file, h2_m.doc, "property", mloc, h2_owner.owner_file.import_aliases)
                    local h2_type = h2_tnode and resolve_type(h2_owner.owner_file, h2_tnode, "return",
                        { self_sym = h2_owner, opaque = h2_mann.opaque, caps = h2_mann.caps }, h2_owner.ns_prefix) or nil
                    if h2_type and h2_m.optional then
                        h2_type = copy_type_ir(h2_type)
                        h2_type.has_undefined = true
                    end
                    if not h2_type or not path_type_compatible(ret_ir, h2_type, "return", false) then
                        add_diag(project, fs, mloc,
                            "@titan-path get '" .. hop1 .. "." .. hop2 .. "' return type is incompatible with '" ..
                            hop_wrapper.ts_name .. "." .. hop2 .. "'")
                        return
                    end
                    local egress, eerr = build_egress_policy(ret_ir, mann, false)
                    if eerr then add_diag(project, fs, mloc, eerr); return end
                    if h2_m.optional and not h2_mann.accessor then egress.optional = true end
                    local h2_brand = get_or_create_brand(h2_owner.owner_file, h2_owner)
                    if not h2_brand then return end
                    if not count_emitted_decl(project, fs, mloc, 1) then return end
                    add_brand_rule(h2_owner.owner_file, h2_brand, "get", hop2, egress, mann.path.loc)
                    local m_origin = memo_member_origin(fs, member, "get_path", member_owner.owner_file,
                        member.name_loc or mloc,
                        function(b)
                            b:ident(member_owner.ts_name)
                            b:text("#")
                            b:ident(js_name)
                            b:text(": ")
                            b:type_node(ret_tnode, 0)
                        end,
                        function(b)
                            b:text("reads `")
                            b:ident(hop1)
                            b:text(".")
                            b:ident(hop2)
                            b:text("` via `@titan-path`")
                            if mann.rename then b:sep_via(); b:text("renamed via `@titan-rename`") end
                        end)
                    out_list[#out_list + 1] = {
                        op = "get_path",
                        titan_name = fn_name,
                        hop1 = hop1,
                        hop2 = hop2,
                        return_type = ret_ir,
                        doc = mann.doc,
                        loc = mloc,
                        origin = m_origin,
                    }
                    return

                elseif pmode == "set" then
                    local h2_m, h2_owner = find_member_in_chain(hop_wrapper, hop2, "writable")
                    if not h2_m or not h2_owner then
                        local ro = find_member_in_chain(hop_wrapper, hop2, "readonly_check")
                        if ro then
                            add_diag(project, fs, mann.path.loc,
                                "@titan-path set '" .. hop1 .. "." .. hop2 .. "' targets readonly property '" .. hop2 .. "' on '" .. hop_wrapper.ts_name .. "'")
                        else
                            add_diag(project, fs, mann.path.loc,
                                "@titan-path set '" .. hop1 .. "." .. hop2 .. "' target writable property '" .. hop2 .. "' not found on '" .. hop_wrapper.ts_name .. "'")
                        end
                        return
                    end
                    local raw_ps = (tag == "SetterSig") and { member.param } or (member.params or {})
                    if #raw_ps ~= 1 then
                        add_diag(project, fs, mloc, "@titan-path set '" .. js_name .. "' must take exactly 1 parameter")
                        return
                    end
                    if tag == "MethodSig" then
                        local r = resolve_type(fs, member.return_type, "return", { self_sym = sym }, member_owner.ns_prefix)
                        if r and r.kind ~= "void" then
                            add_diag(project, fs, mloc, "@titan-path set '" .. js_name .. "' must return void")
                            return
                        end
                    end
                    local lp = lower_params(fs, raw_ps, mann, {
                        is_method = true, is_custom_fn = false, self_sym = sym,
                        ns_prefix = member_owner.ns_prefix, owner_snake = owner_snake, fn_snake = fn_name,
                    })
                    if not lp or #lp.titan_params ~= 1 then return end
                    -- Validate terminal write type compatibility (`W2-C6`).
                    local h2_tnode = (h2_m.tag == "SetterSig") and (h2_m.param and h2_m.param.type_ann) or h2_m.type_ann
                    local h2_type = h2_tnode and resolve_type(h2_owner.owner_file, h2_tnode, "param",
                        { self_sym = h2_owner }, h2_owner.ns_prefix) or nil
                    if not h2_type or not path_type_compatible(lp.titan_params[1].type_ir, h2_type, "param", false) then
                        add_diag(project, fs, mloc,
                            "@titan-path set '" .. hop1 .. "." .. hop2 .. "' parameter type is incompatible with '" ..
                            hop_wrapper.ts_name .. "." .. hop2 .. "'")
                        return
                    end
                    local h2_brand = get_or_create_brand(h2_owner.owner_file, h2_owner)
                    if not h2_brand then return end
                    if not count_emitted_decl(project, fs, mloc, 1) then return end
                    local set_pol = {}
                    if lp.arg_brands then set_pol.argBrands = lp.arg_brands end
                    if lp.arg_caps then set_pol.argCaps = lp.arg_caps end
                    if mann.own then set_pol.createOwn = true end
                    add_brand_rule(h2_owner.owner_file, h2_brand, "set", hop2, set_pol, mann.path.loc)
                    local m_origin = memo_member_origin(fs, member, "set_path", member_owner.owner_file,
                        member.name_loc or mloc,
                        function(b)
                            b:ident(member_owner.ts_name)
                            b:text("#")
                            b:ident(js_name)
                            b:text("(")
                            b:params(raw_ps)
                            b:text("): void")
                        end,
                        function(b)
                            b:text("writes `")
                            b:ident(hop1)
                            b:text(".")
                            b:ident(hop2)
                            b:text("` via `@titan-path`")
                            if mann.rename then b:sep_via(); b:text("renamed via `@titan-rename`") end
                        end)
                    out_list[#out_list + 1] = {
                        op = "set_path",
                        titan_name = fn_name,
                        hop1 = hop1,
                        hop2 = hop2,
                        params_ir = lp,
                        doc = mann.doc,
                        loc = mloc,
                        origin = m_origin,
                    }
                    return

                else -- pmode == "call"
                    if tag ~= "MethodSig" then
                        add_diag(project, fs, mloc, "@titan-path call is only valid on methods")
                        return
                    end
                    local h2_candidates = find_methods_in_chain(hop_wrapper, hop2)
                    if #h2_candidates == 0 then
                        add_diag(project, fs, mann.path.loc,
                            "@titan-path call '" .. hop1 .. "." .. hop2 .. "' target method '" .. hop2 .. "' not found on '" .. hop_wrapper.ts_name .. "'")
                        return
                    end
                    local ret_ir = resolve_type(fs, member.return_type, "return", { self_sym = sym, opaque = mann.opaque, caps = mann.caps }, member_owner.ns_prefix)
                    if not ret_ir then return end
                    if not validate_result_type(project, fs, mloc, ret_ir, "@titan-path call '" .. js_name .. "'", true, false, false) then
                        return
                    end
                    local lp = lower_params(fs, member.params or {}, mann, {
                        is_method = true, is_custom_fn = false, self_sym = sym,
                        ns_prefix = member_owner.ns_prefix, owner_snake = owner_snake, fn_snake = fn_name,
                    })
                    if not lp then return end
                    -- Validate signature compatibility against at least one overload of `hop_wrapper.<hop2>` (`W2-C6`).
                    -- Preserves deliberate `void` discard projection (e.g. `Vector3.set(...): Vector3` -> `setPosition(...): void`).
                    local matched_owner = nil
                    for _, cand in ipairs(h2_candidates) do
                        local cm, cown = cand.member, cand.owner
                        local cm_ann = parse_annotations(project, cown.owner_file, cm.doc, "method", mloc, cown.owner_file.import_aliases)
                        local cm_ret = resolve_type(cown.owner_file, cm.return_type, "return",
                            { self_sym = cown, opaque = cm_ann.opaque, caps = cm_ann.caps }, cown.ns_prefix)
                        if cm_ret and path_type_compatible(ret_ir, cm_ret, "return", true) then
                            local cm_raw = cm.params or {}
                            local cm_start = (cm_raw[1] and cm_raw[1].is_this) and 2 or 1
                            local cm_types = {}
                            local cm_min = 0
                            local cm_ok = true
                            for ci = cm_start, #cm_raw do
                                local cp = cm_raw[ci]
                                if cp.rest then cm_ok = false; break end
                                local ct = cp.type_ann and resolve_type(cown.owner_file, cp.type_ann, "param",
                                    { self_sym = cown }, cown.ns_prefix) or nil
                                if not ct then cm_ok = false; break end
                                local ppos = ci - cm_start + 1
                                cm_types[ppos] = { type_ir = ct, optional = cp.optional == true }
                                if not cp.optional then cm_min = ppos end
                            end
                            local synth_min = 0
                            local synth_max = #lp.js_params
                            for pi = 1, synth_max do
                                local jp = lp.js_params[pi]
                                if jp.elided_literal or not jp.optional then
                                    synth_min = pi
                                end
                            end
                            if cm_ok and synth_min >= cm_min and synth_max <= #cm_types then
                                local all_match = true
                                for pi = 1, synth_max do
                                    local jp = lp.js_params[pi]
                                    local expected = cm_types[pi]
                                    if not jp.elided_literal and jp.optional then
                                        if not (expected.optional == true or expected.type_ir.has_undefined == true) then
                                            all_match = false
                                            break
                                        end
                                    end
                                    local actual_t = jp.elided_literal
                                        and { kind = "literal_const", lit_kind = jp.lit_kind, value = jp.lit_value }
                                        or jp.type_ir
                                    if not path_type_compatible(actual_t, expected.type_ir, "param", false) then
                                        all_match = false
                                        break
                                    end
                                end
                                if all_match then
                                    matched_owner = cown
                                    break
                                end
                            end
                        end
                    end
                    if not matched_owner then
                        add_diag(project, fs, mloc,
                            "@titan-path call '" .. hop1 .. "." .. hop2 .. "' signature is incompatible with '" ..
                            hop_wrapper.ts_name .. "." .. hop2 .. "'")
                        return
                    end
                    local egress, eerr = build_egress_policy(ret_ir, mann, false)
                    if eerr then add_diag(project, fs, mloc, eerr); return end
                    if lp.arg_brands then egress.argBrands = lp.arg_brands end
                    if lp.arg_caps then egress.argCaps = lp.arg_caps end
                    local h2_brand = get_or_create_brand(matched_owner.owner_file, matched_owner)
                    if not h2_brand then return end
                    if not count_emitted_decl(project, fs, mloc, 1) then return end
                    add_brand_rule(matched_owner.owner_file, h2_brand, "invoke", hop2, egress, mann.path.loc)
                    local m_origin = memo_member_origin(fs, member, "call_path", member_owner.owner_file,
                        member.name_loc or mloc,
                        function(b)
                            b:ident(member_owner.ts_name)
                            b:text("#")
                            b:ident(js_name)
                            b:text("(")
                            b:params(member.params)
                            b:text("): ")
                            if member.return_type then b:type_node(member.return_type, 0) else b:text("void") end
                        end,
                        function(b)
                            b:text("calls `")
                            b:ident(hop1)
                            b:text(".")
                            b:ident(hop2)
                            b:text("` via `@titan-path`")
                            if mann.rename then b:sep_via(); b:text("renamed via `@titan-rename`") end
                        end)
                    out_list[#out_list + 1] = {
                        op = "invoke_path",
                        titan_name = fn_name,
                        hop1 = hop1,
                        hop2 = hop2,
                        params_ir = lp,
                        return_type = ret_ir,
                        doc = mann.doc,
                        loc = mloc,
                        origin = m_origin,
                    }
                    return
                end
            end

            -- Ordinary property / getter / setter / method lowering.
            if tag == "PropertySig" then
                local prop_base = resolve_decl_name(project, fs, js_name, mann, mloc, false, "property")
                if not prop_base then return end
                if not member.type_ann then
                    add_diag(project, fs, mloc, "property '" .. js_name .. "' must have an explicit type annotation")
                    return
                end
                local orig_ir = resolve_type(fs, member.type_ann, "return", { self_sym = sym, opaque = mann.opaque, callable_return = mann.callable_return, caps = mann.caps }, member_owner.ns_prefix)
                if not orig_ir then return end
                if not validate_result_type(project, fs, mloc, orig_ir, "property '" .. js_name .. "'", false, true, true) then
                    return
                end
                -- Preserve `?` optionality on non-options properties (`W2-C4`)!
                local get_ir = orig_ir
                if member.optional then
                    get_ir = copy_type_ir(orig_ir)
                    get_ir.has_undefined = true
                end

                -- Standalone `Promise<T>` property requires `@titan-caps await` & affirmative `awaitPolicy` (`W2-C10`).
                local pw = nil
                local promise_caps = nil
                local promise_await_policy = nil
                if get_ir.kind == "promise" then
                    if not (mann.caps and mann.caps.await) then
                        add_diag(project, fs, mloc,
                            "Promise property '" .. js_name .. "' requires /** @titan-caps await */ to grant await capability")
                        return
                    end
                    local pcaps, apol, perr = build_standalone_promise_policy(get_ir.inner, mann)
                    if perr then add_diag(project, fs, mloc, perr); return end
                    promise_caps = pcaps
                    promise_await_policy = apol
                    pw = intern_promise_wrapper(fs, get_ir.inner, mloc)
                    if not pw then return end
                end

                if declare_in_scope(project, fs, member_scope, prop_base, mloc, "property getter") then
                    local egress, eerr
                    if pw then
                        egress = { returnCaps = promise_caps, awaitPolicy = promise_await_policy }
                    else
                        egress, eerr = build_egress_policy(get_ir, mann, false)
                        if eerr then add_diag(project, fs, mloc, eerr); return end
                    end
                    if mann.accessor then egress.accessor = true end
                    if member.optional and not mann.accessor then egress.optional = true end
                    if record_manifest then
                        local b = get_or_create_brand(fs, sym)
                        if not b then return end
                        add_brand_rule(fs, b, is_static and "staticGet" or "get", js_name, egress, mloc)
                    end
                    if not count_emitted_decl(project, fs, mloc, 1) then return end
                    local prop_origin = memo_member_origin(fs, member, is_static and "static_get" or "get",
                        member_owner.owner_file, member.name_loc or mloc,
                        function(b)
                            if member.readonly then b:text("readonly ") end
                            b:ident(member_owner.ts_name)
                            b:text(is_static and "." or "#")
                            b:ident(js_name)
                            b:text(member.optional and "?: " or ": ")
                            b:type_node(member.type_ann, 0)
                        end,
                        (mann.rename or mann.own) and function(b)
                            if mann.rename then b:text("renamed via `@titan-rename`") end
                            if mann.own then b:sep_via(); b:text("uses own-property access via `@titan-own`") end
                        end or nil)
                    out_list[#out_list + 1] = {
                        op = is_static and "static_get" or "get",
                        titan_name = prop_base,
                        js_name = js_name,
                        return_type = get_ir,
                        promise_wrapper = pw,
                        doc = mann.doc,
                        loc = mloc,
                        origin = prop_origin,
                    }
                end

                if not member.readonly then
                    local set_name = "set_" .. prop_base
                    if orig_ir.kind == "promise" then
                        add_diag(project, fs, mloc, "mutable Promise property '" .. js_name .. "' is not supported; mark readonly")
                        return
                    end
                    if not member.optional and (orig_ir.has_undefined or orig_ir.explicit_undefined) then
                        add_diag(project, fs, mloc,
                            "mutable property '" .. js_name .. "' includes 'undefined'; browser wire nil maps to JS null (mark 'readonly' or use 'T | null')")
                        return
                    end
                    if declare_in_scope(project, fs, member_scope, set_name, mloc, "property setter") then
                        local set_pol = {}
                        if mann.own then set_pol.createOwn = true end
                        if mann.accessor then set_pol.accessor = true end
                        if orig_ir.kind == "wrapper" and orig_ir.sym.ann and orig_ir.sym.ann.nominal then
                            set_pol.argBrands = { [0] = build_arg_brand_spec(orig_ir.sym, false, orig_ir.nullable == true) }
                        end
                        if record_manifest then
                            local b = get_or_create_brand(fs, sym)
                            if not b then return end
                            add_brand_rule(fs, b, is_static and "staticSet" or "set", js_name, set_pol, mloc)
                        end
                        if not count_emitted_decl(project, fs, mloc, 1) then return end
                        local set_origin = memo_member_origin(fs, member, is_static and "static_set" or "set",
                            member_owner.owner_file, member.name_loc or mloc,
                            function(b)
                                b:ident(member_owner.ts_name)
                                b:text(is_static and "." or "#")
                                b:ident(js_name)
                                b:text(member.optional and "?: " or ": ")
                                b:type_node(member.type_ann, 0)
                            end,
                            function(b)
                                b:text("sets `")
                                b:ident(js_name)
                                b:text("`")
                                if mann.rename then b:sep_via(); b:text("renamed via `@titan-rename`") end
                                if mann.own then b:sep_via(); b:text("uses own-property access via `@titan-own`") end
                            end)
                        out_list[#out_list + 1] = {
                            op = is_static and "static_set" or "set",
                            titan_name = set_name,
                            js_name = js_name,
                            value_type = orig_ir,
                            doc = mann.doc,
                            loc = mloc,
                            origin = set_origin,
                        }
                    end
                end

            elseif tag == "GetterSig" then
                local fn_name = resolve_decl_name(project, fs, js_name, mann, mloc, false, "getter")
                if not fn_name then return end
                if not member.return_type then
                    add_diag(project, fs, mloc, "getter '" .. js_name .. "' must have an explicit return type")
                    return
                end
                local ret_ir = resolve_type(fs, member.return_type, "return", { self_sym = sym, opaque = mann.opaque, callable_return = mann.callable_return, caps = mann.caps }, member_owner.ns_prefix)
                if not ret_ir then return end
                if not validate_result_type(project, fs, mloc, ret_ir, "getter '" .. js_name .. "'", false, true, true) then
                    return
                end
                local pw = nil
                local promise_caps = nil
                local promise_await_policy = nil
                if ret_ir.kind == "promise" then
                    if not (mann.caps and mann.caps.await) then
                        add_diag(project, fs, mloc, "Promise getter '" .. js_name .. "' requires /** @titan-caps await */")
                        return
                    end
                    local pcaps, apol, perr = build_standalone_promise_policy(ret_ir.inner, mann)
                    if perr then add_diag(project, fs, mloc, perr); return end
                    promise_caps = pcaps
                    promise_await_policy = apol
                    pw = intern_promise_wrapper(fs, ret_ir.inner, mloc)
                    if not pw then return end
                end
                if declare_in_scope(project, fs, member_scope, fn_name, mloc, "getter") then
                    local egress, eerr
                    if pw then
                        egress = { returnCaps = promise_caps, awaitPolicy = promise_await_policy }
                    else
                        egress, eerr = build_egress_policy(ret_ir, mann, false)
                        if eerr then add_diag(project, fs, mloc, eerr); return end
                    end
                    if mann.accessor then egress.accessor = true end
                    if record_manifest then
                        local b = get_or_create_brand(fs, sym)
                        if not b then return end
                        add_brand_rule(fs, b, is_static and "staticGet" or "get", js_name, egress, mloc)
                    end
                    if not count_emitted_decl(project, fs, mloc, 1) then return end
                    local g_origin = memo_member_origin(fs, member, is_static and "static_getter" or "getter",
                        member_owner.owner_file, member.name_loc or mloc,
                        function(b)
                            b:ident(member_owner.ts_name)
                            b:text(is_static and "." or "#")
                            b:text("get ")
                            b:ident(js_name)
                            b:text("(): ")
                            b:type_node(member.return_type, 0)
                        end,
                        mann.rename and function(b) b:text("renamed via `@titan-rename`") end or nil)
                    out_list[#out_list + 1] = {
                        op = is_static and "static_get" or "get",
                        titan_name = fn_name,
                        js_name = js_name,
                        return_type = ret_ir,
                        promise_wrapper = pw,
                        doc = mann.doc,
                        loc = mloc,
                        origin = g_origin,
                    }
                end

            elseif tag == "SetterSig" then
                local base_snake = mann.rename or ("set_" .. (make_snake(project, fs, js_name, mloc, false, "setter") or "prop"))
                local sp = member.param
                if not sp or not sp.type_ann then
                    add_diag(project, fs, mloc, "setter '" .. js_name .. "' parameter must have an explicit type annotation")
                    return
                end
                local s_type = resolve_type(fs, sp.type_ann, "param", { self_sym = sym }, member_owner.ns_prefix)
                if not s_type then return end
                if not validate_callback_param_transport(fs, mloc, s_type, js_name, false) then return end
                if s_type.kind == "void" or s_type.kind == "null_only" or s_type.kind == "literal_const" then
                    add_diag(project, fs, mloc, "setter '" .. js_name .. "' cannot accept type '" .. s_type.kind .. "' or 'undefined'")
                    return
                end
                if not sp.optional and (s_type.has_undefined or s_type.explicit_undefined) then
                    add_diag(project, fs, mloc,
                        "setter '" .. js_name .. "' parameter includes 'undefined'; browser wire nil maps to JS null (use 'T | null')")
                    return
                end
                if declare_in_scope(project, fs, member_scope, base_snake, mloc, "setter") then
                    local set_pol = {}
                    if mann.own then set_pol.createOwn = true end
                    if mann.accessor then set_pol.accessor = true end
                    if s_type.kind == "wrapper" and s_type.sym.ann and s_type.sym.ann.nominal then
                        set_pol.argBrands = { [0] = build_arg_brand_spec(s_type.sym, false, s_type.nullable == true) }
                    end
                    if record_manifest then
                        local b = get_or_create_brand(fs, sym)
                        if not b then return end
                        add_brand_rule(fs, b, is_static and "staticSet" or "set", js_name, set_pol, mloc)
                    end
                    if not count_emitted_decl(project, fs, mloc, 1) then return end
                    local s_origin = memo_member_origin(fs, member, is_static and "static_setter" or "setter",
                        member_owner.owner_file, member.name_loc or mloc,
                        function(b)
                            b:ident(member_owner.ts_name)
                            b:text(is_static and "." or "#")
                            b:text("set ")
                            b:ident(js_name)
                            b:text("(")
                            b:params({ sp })
                            b:text(")")
                        end,
                        mann.rename and function(b) b:text("renamed via `@titan-rename`") end or nil)
                    out_list[#out_list + 1] = {
                        op = is_static and "static_set" or "set",
                        titan_name = base_snake,
                        js_name = js_name,
                        value_type = s_type,
                        doc = mann.doc,
                        loc = mloc,
                        origin = s_origin,
                    }
                end
            elseif tag == "MethodSig" then
                if member.type_params and #member.type_params > 0 then
                    add_diag(project, fs, mloc,
                        "generic method '" .. js_name .. "<...>' is not supported; declare monomorphic overloads with /** @titan-rename */")
                    return
                end
                local fn_name = resolve_decl_name(project, fs, js_name, mann, mloc, false, "method")
                if not fn_name then return end
                local ret_ir = resolve_type(fs, member.return_type, "return", { self_sym = sym, opaque = mann.opaque, callable_return = mann.callable_return, caps = mann.caps }, member_owner.ns_prefix)
                if not ret_ir then return end
                if not validate_result_type(project, fs, mloc, ret_ir, "method '" .. js_name .. "'", true, true, false) then
                    return
                end
                local is_async = (ret_ir.kind == "promise")
                if not is_async and (mann.retained or mann.signal) then
                    add_diag(project, fs, mloc,
                        "@titan-retained / @titan-signal is only valid on Promise-returning methods")
                    return
                end
                if is_async then
                    fs.needs_async = true
                end
                local lp = lower_params(fs, member.params or {}, mann, {
                    is_method = not is_static,
                    is_custom_fn = false,
                    is_async_call = is_async,
                    self_sym = sym,
                    ns_prefix = member_owner.ns_prefix,
                    owner_snake = owner_snake,
                    fn_snake = fn_name,
                })
                if not lp then return end
                if not declare_in_scope(project, fs, member_scope, fn_name, mloc, "method") then
                    return
                end
                local egress, eerr = build_egress_policy(ret_ir, mann, is_async)
                if eerr then add_diag(project, fs, mloc, eerr); return end
                if mann.own then egress.own = true end
                if lp.arg_brands then egress.argBrands = lp.arg_brands end
                if lp.arg_caps then egress.argCaps = lp.arg_caps end
                if is_async then
                    egress.ownership = mann.retained and "retained" or "detachable"
                    if lp.signal_arg ~= nil then
                        egress.signalArg = lp.signal_arg
                        egress.signalProp = lp.signal_prop or "signal"
                    end
                end
                if record_manifest then
                    local b = get_or_create_brand(fs, sym)
                    if not b then return end
                    local bucket = is_static and (is_async and "staticInvokeAsync" or "staticInvoke")
                        or (is_async and "invokeAsync" or "invoke")
                    add_brand_rule(fs, b, bucket, js_name, egress, mloc)
                end
                if not count_emitted_decl(project, fs, mloc, 1) then return end
                local m_origin = memo_member_origin(fs, member, is_static and "static_method" or "method",
                    member_owner.owner_file, member.name_loc or mloc,
                    function(b)
                        b:ident(member_owner.ts_name)
                        b:text(is_static and "." or "#")
                        b:ident(js_name)
                        b:text("(")
                        b:params(member.params)
                        b:text("): ")
                        if member.return_type then b:type_node(member.return_type, 0) else b:text("void") end
                    end,
                    (mann.rename or mann.own) and function(b)
                        if mann.rename then b:text("renamed via `@titan-rename`") end
                        if mann.own then b:sep_via(); b:text("uses own-property access via `@titan-own`") end
                    end or nil)
                out_list[#out_list + 1] = {
                    op = is_static and (is_async and "static_invoke_async" or "static_invoke")
                        or (is_async and "invoke_async" or "invoke"),
                    titan_name = fn_name,
                    js_name = js_name,
                    params_ir = lp,
                    return_type = is_async and ret_ir.inner or ret_ir,
                    is_async = is_async,
                    doc = mann.doc,
                    loc = mloc,
                    origin = m_origin,
                }
            end
        end

        -- Lower every wrapper (`interface` or `declare class`) owned by `fs`.
        for _, sym in ipairs(fs.local_symbols) do
            if project.decl_budget_exceeded then break end
            if sym.role == "wrapper" and not sym.invalid then
                fs.needs_browser = true
                local brand = get_or_create_brand(fs, sym)
                if not brand then
                    sym.invalid = true
                else
                local member_scope = naming.new_scope()
                local is_nominal = (sym.ann and sym.ann.nominal) == true
                local is_ctor = (brand.anchor_kind == "ctor")
                local has_public_ctor = false
                local has_statics = false

                for _, m in ipairs(sym.decl.members or {}) do
                    if m.tag == "ConstructorSig" and m.access ~= "private" and m.access ~= "protected" then
                        has_public_ctor = true
                    end
                    if m.static and m.access ~= "private" and m.access ~= "protected" then
                        has_statics = true
                    end
                end

                -- Pre-reserve ALL synthesized wrapper methods BEFORE lowering user members (W2-D3).
                local reserved_names = { "from_handle", "borrow_handle", "raw_handle", "is_owned", "close" }
                for _, rname in ipairs(reserved_names) do
                    member_scope:reserve(rname, sym.loc, "synthesized wrapper method")
                end
                if is_ctor then
                    brand.instanceof = true
                end

                local upcasts = {}
                local downcasts = {}
                local ancestors = sym.ancestors or {}
                for _, anc in ipairs(ancestors) do
                    local base_snake = make_snake(project, fs, anc.titan_name or anc.short_name, anc.loc, false, "base type")
                    if base_snake then
                        local as_name = "as_" .. base_snake
                        member_scope:reserve(as_name, sym.loc, "synthesized upcast")
                        upcasts[#upcasts + 1] = {
                            fn_name = as_name,
                            base_sym = anc,
                        }
                        if is_ctor then
                            local from_name = "from_" .. base_snake
                            member_scope:reserve(from_name, sym.loc, "synthesized downcast")
                            downcasts[#downcasts + 1] = {
                                fn_name = from_name,
                                base_sym = anc,
                            }
                        end
                    end
                end

                local ctor_binding_key = nil
                local can_construct = is_ctor and has_public_ctor and not sym.abstract
                local needs_ctor_binding = is_ctor and (can_construct or has_statics or #downcasts > 0)
                if needs_ctor_binding then
                    ctor_binding_key = make_private_key("ctor", sym)
                    add_generated_binding(fs, ctor_binding_key, {
                        kind = "ctor",
                        anchor_ref = brand.anchor_ref,
                    }, sym.loc)
                    fs.binding_caps[ctor_binding_key] = {
                        construct = (can_construct or #downcasts > 0),
                    }
                end

                local constructors = {}
                local statics = {}
                local methods = {}

                -- Lower ONLY public constructors on non-abstract `declare class` (`W2-C6`).
                for _, m in ipairs(sym.decl.members or {}) do
                    if project.decl_budget_exceeded then break end
                    if m.tag == "ConstructorSig" and m.access ~= "private" and m.access ~= "protected" then
                        local mloc = loc_or_default(m.loc, fs.path)
                        if sym.abstract then
                            -- Abstract class constructor is omitted from Titan public surface.
                        elseif not is_ctor then
                            add_diag(project, fs, mloc, "constructor signature is only supported on 'declare class'")
                        else
                            local mann = parse_annotations(project, fs, m.doc, "constructor", mloc, fs.import_aliases)
                            local ctor_name = mann.rename or "new"
                            local lp = lower_params(fs, m.params or {}, mann, {
                                is_method = false,
                                is_custom_fn = false,
                                self_sym = sym,
                                ns_prefix = sym.ns_prefix,
                                owner_snake = make_snake(project, fs, sym.titan_name or sym.short_name, sym.loc, false, "class"),
                                fn_snake = ctor_name,
                            })
                            if lp and declare_in_scope(project, fs, member_scope, ctor_name, mloc, "constructor") then
                                local cpol = {}
                                if mann.opaque then
                                    cpol.opaqueReturn = true
                                else
                                    if mann.caps then cpol.returnCaps = copy_caps_sorted(mann.caps) end
                                end
                                if lp.arg_brands then cpol.argBrands = lp.arg_brands end
                                if lp.arg_caps then cpol.argCaps = lp.arg_caps end
                                if brand.construct then
                                    if not policy_equal(brand.construct, cpol) then
                                        add_diag(project, fs, mloc,
                                            "overloaded constructors of '" .. sym.ts_name ..
                                            "' have conflicting reflection manifest policies (first at " .. format_loc(brand.construct_loc) .. ")")
                                    end
                                else
                                    brand.construct = cpol
                                    brand.construct_loc = mloc
                                end
                                if count_emitted_decl(project, fs, mloc, 1) then
                                    constructors[#constructors + 1] = {
                                        titan_name = ctor_name,
                                        ctor_binding_key = ctor_binding_key,
                                        params_ir = lp,
                                        doc = mann.doc,
                                        loc = mloc,
                                        origin = build_origin(fs, sym.owner_file, m.name_loc or mloc,
                                            function(b)
                                                b:text("new ")
                                                b:ident(sym.ts_name)
                                                b:text("(")
                                                b:params(m.params)
                                                b:text(")")
                                            end,
                                            mann.rename and function(b) b:text("renamed via `@titan-rename`") end or nil),
                                    }
                                end
                            end
                        end
                    end
                end

                -- Lower own members first (derived overrides take precedence over ancestor flattened members).
                for _, m in ipairs(sym.decl.members or {}) do
                    if project.decl_budget_exceeded then break end
                    if m.tag ~= "ConstructorSig" then
                        if m.static then
                            if not is_ctor then
                                add_diag(project, fs, loc_or_default(m.loc, fs.path),
                                    "static member '" .. tostring(m.name) .. "' is only valid on 'declare class'")
                            else
                                lower_wrapper_member(sym, m, sym, member_scope, statics, true, true)
                            end
                        else
                            lower_wrapper_member(sym, m, sym, member_scope, methods, false, true)
                        end
                    end
                end

                -- Flatten inherited non-static members onto derived Titan record
                -- (and into derived brand manifest ONLY for `@titan-nominal`!).
                for _, anc in ipairs(ancestors) do
                    for _, m in ipairs(anc.decl.members or {}) do
                        if project.decl_budget_exceeded then break end
                        if m.tag ~= "ConstructorSig" and not m.static and m.access ~= "private" and m.access ~= "protected" then
                            if #methods >= project.max_flattened_members then
                                add_diag(project, fs, sym.loc,
                                    "flattened member count on '" .. sym.ts_name .. "' exceeds maximum (" ..
                                    tostring(project.max_flattened_members) .. ")")
                                break
                            end
                            local mloc = loc_or_default(m.loc, anc.owner_file.path)
                            local kind_str = m.tag == "MethodSig" and "method"
                                or m.tag == "PropertySig" and "property"
                                or m.tag == "GetterSig" and "getter"
                                or m.tag == "SetterSig" and "setter"
                                or "method"
                            local mann = parse_annotations(project, fs, m.doc, kind_str, mloc, anc.owner_file.import_aliases)
                            local probe_name
                            if m.tag == "SetterSig" then
                                probe_name = mann.rename or ("set_" .. (make_snake(project, fs, m.name, mloc, false, "setter") or ""))
                            else
                                probe_name = mann.rename or (naming.to_snake_case(m.name, project.stats) or "")
                            end
                            if probe_name ~= "" and not member_scope:has(probe_name) then
                                lower_wrapper_member(sym, m, anc, member_scope, methods, false, is_nominal)
                            end
                        end
                    end
                    if project.decl_budget_exceeded then break end
                end

                -- Decide whether this brand is emitted into JS `manifest.brands`.
                brand.emit_brand = is_nominal or is_ctor or brand.anchor_kind == "target" or brand.has_any_rules

                if count_emitted_decl(project, fs, sym.loc, 1 + #upcasts + #downcasts) then
                    local w_kind = sym.kind == "class" and "class " or "interface "
                    fs.wrappers[#fs.wrappers + 1] = {
                        sym = sym,
                        name = sym.titan_name,
                        ts_name = sym.ts_name,
                        doc = sym.ann.doc,
                        ctor_binding_key = ctor_binding_key,
                        constructors = constructors,
                        statics = statics,
                        methods = methods,
                        upcasts = upcasts,
                        downcasts = downcasts,
                        loc = sym.loc,
                        origin = build_origin(fs, sym.owner_file, sym.decl.name_loc or sym.loc,
                            function(b) b:text(w_kind); b:ident(sym.ts_name) end,
                            ((sym.ann and sym.ann.rename) or is_nominal) and function(b)
                                if sym.ann and sym.ann.rename then b:text("renamed via `@titan-rename`") end
                                if is_nominal then b:sep_via(); b:text("nominal brand via `@titan-nominal`") end
                            end or nil),
                    }
                end
                end
            end
        end

        -- Lower `declare const`/`var` roots and `declare function` custom bindings.
        for _, sym in ipairs(fs.decls_flat) do
            if project.decl_budget_exceeded then break end
            if sym.kind == "var" and not sym.invalid then
                project.stats.lower_steps = project.stats.lower_steps + 1
                fs.needs_browser = true
                local ann = sym.ann
                local fn_name = resolve_decl_name(project, fs, sym.short_name, ann, sym.loc, false, "root declaration")
                local t_ir = nil
                if not sym.decl.type_ann then
                    add_diag(project, fs, sym.loc, "ambient variable '" .. sym.short_name .. "' must have an explicit type annotation")
                else
                    t_ir = resolve_type(fs, sym.decl.type_ann, "return", { opaque = ann.opaque, callable_return = ann.callable_return, caps = ann.caps }, sym.ns_prefix)
                end
                if t_ir and not validate_result_type(project, fs, sym.loc, t_ir, "ambient variable '" .. sym.short_name .. "'", false, true, true) then
                    t_ir = nil
                end
                if fn_name and t_ir and declare_in_scope(project, fs, fs.module_scope, fn_name, sym.loc, "root") then
                    local has_explicit_root = (ann.root ~= nil)
                    local root_spec = ann.root
                    if not root_spec then
                        if sym.ns_import_alias then
                            local imp = fs.js_import_by_spec[sym.ns_import_spec]
                            if not imp then
                                fs.has_errors = true
                                root_spec = nil
                            else
                                root_spec = {
                                    mode = "import",
                                    import_alias = sym.ns_import_alias,
                                    js_alias = imp.alias,
                                    specifier = sym.ns_import_spec,
                                    segments = { sym.short_name },
                                    label = sym.ns_import_alias .. "." .. sym.short_name,
                                }
                            end
                        else
                            if FORBIDDEN_ROOT_SEGS[sym.short_name] then
                                add_diag(project, fs, sym.loc, "root name '" .. sym.short_name .. "' is forbidden")
                                root_spec = nil
                            else
                                root_spec = {
                                    mode = "roots",
                                    segments = { sym.short_name },
                                    label = "roots." .. sym.short_name,
                                }
                            end
                        end
                    elseif root_spec.mode == "import" then
                        local imp = fs.js_import_by_spec[root_spec.specifier]
                        if not imp then
                            fs.has_errors = true
                            root_spec = nil
                        else
                            root_spec.js_alias = imp.alias
                        end
                    end

                    if root_spec then
                        if root_spec.mode == "roots" or root_spec.mode == "global" then
                            fs.requested_roots[root_spec.label] = true
                        end
                        local is_handle_root = (t_ir.kind == "wrapper" or t_ir.kind == "raw_handle"
                            or t_ir.kind == "opaque_handle" or t_ir.kind == "promise")
                        local is_nullable_handle = is_handle_root and (t_ir.nullable == true or t_ir.has_undefined == true)

                        if is_handle_root then
                            local pw = nil
                            local promise_caps = nil
                            local promise_await_policy = nil
                            if t_ir.kind == "promise" then
                                if not (ann.caps and ann.caps.await) then
                                    add_diag(project, fs, sym.loc,
                                        "Promise root '" .. sym.short_name .. "' requires /** @titan-caps await */")
                                    pw = false
                                else
                                    local pcaps, apol, perr = build_standalone_promise_policy(t_ir.inner, ann)
                                    if perr then
                                        add_diag(project, fs, sym.loc, perr)
                                        pw = false
                                    else
                                        promise_caps = pcaps
                                        promise_await_policy = apol
                                        pw = intern_promise_wrapper(fs, t_ir.inner, sym.loc)
                                        if not pw then pw = false end
                                    end
                                end
                            end
                            if pw ~= false and count_emitted_decl(project, fs, sym.loc, 1) then
                                local bkey = make_private_key("root", sym)
                                if is_nullable_handle then
                                    -- Nullable / `T | undefined` handle root (`W2-C4`): use a 0-arg getter with
                                    -- explicit `expect_object` and `allow_undefined` so JS `null` vs `undefined` vs
                                    -- missing path vs bare function are strictly distinguished!
                                    add_generated_binding(fs, bkey, {
                                        kind = "getter",
                                        root_spec = root_spec,
                                        expect_object = t_ir.nullable and "nullable" or true,
                                        allow_undefined = t_ir.has_undefined == true,
                                    }, sym.loc)
                                    if pw then
                                        pol.returnCaps = promise_caps
                                        pol.awaitPolicy = promise_await_policy
                                    else
                                        local ep, eerr = build_egress_policy(t_ir, ann, false)
                                        if eerr then add_diag(project, fs, sym.loc, eerr)
                                        else pol = ep end
                                    end
                                    if not policy_is_empty(pol) then
                                        add_binding_policy(fs, "binding_policies", bkey, pol, sym.loc)
                                    end
                                    fs.roots[#fs.roots + 1] = {
                                        kind = "nullable_handle",
                                        titan_name = fn_name,
                                        binding_key = bkey,
                                        type_ir = t_ir,
                                        promise_wrapper = pw,
                                        doc = ann.doc,
                                        loc = sym.loc,
                                        origin = make_root_origin(fs, sym, ann, root_spec, has_explicit_root),
                                    }
                                else
                                    add_generated_binding(fs, bkey, {
                                        kind = "root",
                                        root_spec = root_spec,
                                        expect_object = true, -- anti-ambient-function guard (W2-D6)!
                                    }, sym.loc)
                                    local bcap = {}
                                    if pw then
                                        bcap.caps = promise_caps
                                        bcap.awaitPolicy = promise_await_policy
                                    else
                                        if ann.caps then bcap.caps = copy_caps_sorted(ann.caps) end
                                        if t_ir.kind == "wrapper" and t_ir.sym.ann and t_ir.sym.ann.nominal then
                                            bcap.nominalBrand = t_ir.sym.ts_name
                                        end
                                    end
                                    if bcap.caps or bcap.nominalBrand or bcap.awaitPolicy then
                                        fs.binding_caps[bkey] = bcap
                                    end
                                    fs.roots[#fs.roots + 1] = {
                                        kind = "handle",
                                        titan_name = fn_name,
                                        binding_key = bkey,
                                        type_ir = t_ir,
                                        promise_wrapper = pw,
                                        doc = ann.doc,
                                        loc = sym.loc,
                                        origin = make_root_origin(fs, sym, ann, root_spec, has_explicit_root),
                                    }
                                end
                            end
                        else
                            -- W2-D4: Scalar / bytes root -> 0-arg JS getter binding `() => <expr>` invoked via `getter:call()`!
                            -- NEVER cache `Uint8Array` (`bytes`) even for `declare const`; cache ONLY immutable JS primitive `const`s!
                            if count_emitted_decl(project, fs, sym.loc, 1) then
                                local bkey = make_private_key("val", sym)
                                add_generated_binding(fs, bkey, {
                                    kind = "getter",
                                    root_spec = root_spec,
                                    expect_object = false,
                                    allow_undefined = t_ir.has_undefined == true,
                                }, sym.loc)
                                local is_immutable_const = (sym.var_kind == "const")
                                    and (t_ir.kind == "boolean" or t_ir.kind == "number" or t_ir.kind == "safe_int"
                                        or t_ir.kind == "bigint" or t_ir.kind == "string" or t_ir.kind == "string_literal_union")
                                fs.roots[#fs.roots + 1] = {
                                    kind = is_immutable_const and "scalar_const" or "scalar_live",
                                    titan_name = fn_name,
                                    binding_key = bkey,
                                    type_ir = t_ir,
                                    doc = ann.doc,
                                    loc = sym.loc,
                                    origin = make_root_origin(fs, sym, ann, root_spec, has_explicit_root),
                                }
                            end
                        end
                    end
                end
            elseif sym.kind == "function" and not sym.invalid then
                project.stats.lower_steps = project.stats.lower_steps + 1
                fs.needs_browser = true
                local ann = sym.ann
                local fn_name = resolve_decl_name(project, fs, sym.short_name, ann, sym.loc, false, "function")
                local ret_ir = resolve_type(fs, sym.decl.return_type, "return", { opaque = ann.opaque, callable_return = ann.callable_return, caps = ann.caps }, sym.ns_prefix)
                if ret_ir and not validate_result_type(project, fs, sym.loc, ret_ir, "function '" .. sym.short_name .. "'", true, true, false) then
                    ret_ir = nil
                end
                if fn_name and ret_ir then
                    local is_async = (ret_ir.kind == "promise")
                    if not is_async and (ann.retained or ann.signal) then
                        add_diag(project, fs, sym.loc,
                            "@titan-retained / @titan-signal is only valid on Promise-returning functions")
                    else
                        if is_async then fs.needs_async = true end
                        local lp = lower_params(fs, sym.decl.params or {}, ann, {
                            is_method = false,
                            is_custom_fn = true,
                            is_async_call = is_async,
                            self_sym = nil,
                            ns_prefix = sym.ns_prefix,
                            owner_snake = nil,
                            fn_snake = fn_name,
                        })
                        if lp and declare_in_scope(project, fs, fs.module_scope, fn_name, sym.loc, "function") then
                            local binding_key
                            if sym.ns_import_alias and not ann.binding then
                                local imp = fs.js_import_by_spec[sym.ns_import_spec]
                                if not imp then
                                    fs.has_errors = true
                                    binding_key = nil
                                else
                                    -- Stable bijective target identity `(specifier, export_path)` (`W2-C9`).
                                    -- `encode_mod_id` encodes `_` as `_5f`, so `"__"` is an unambiguous separator.
                                    local export_path = sym.short_name
                                    if sym.ns_prefix and sym.ns_import_alias and sym.ns_prefix ~= sym.ns_import_alias then
                                        local pfx = sym.ns_import_alias .. "."
                                        if sym.ns_prefix:sub(1, #pfx) == pfx then
                                            export_path = sym.ns_prefix:sub(#pfx + 1) .. "." .. sym.short_name
                                        end
                                    end
                                    binding_key = "__dts_" .. fs.mod_id .. "_nsfn_" ..
                                        encode_mod_id(sym.ns_import_spec) .. "__" .. encode_mod_id(export_path)
                                    add_generated_binding(fs, binding_key, {
                                        kind = "ns_fn",
                                        js_alias = imp.alias,
                                        specifier = sym.ns_import_spec,
                                        member = export_path,
                                    }, sym.loc)
                                end
                            else
                                binding_key = ann.binding or sym.short_name
                                if binding_key:sub(1, 6) == "titan:" then
                                    add_diag(project, fs, sym.loc,
                                        "binding key '" .. binding_key .. "' uses reserved 'titan:' prefix")
                                    binding_key = nil
                                else
                                    fs.required_custom_bindings[binding_key] = true
                                    if not fs.required_custom_binding_locs[binding_key] then
                                        fs.required_custom_binding_locs[binding_key] = sym.loc
                                    end
                                end
                            end
                            if binding_key then
                                local egress, eerr = build_egress_policy(ret_ir, ann, is_async)
                                if eerr then
                                    add_diag(project, fs, sym.loc, eerr)
                                else
                                    if lp.arg_brands then egress.argBrands = lp.arg_brands end
                                    if lp.arg_caps then egress.argCaps = lp.arg_caps end
                                    if lp.accepts_opaque then egress.acceptsOpaque = true end
                                    if is_async then
                                        egress.ownership = ann.retained and "retained" or "detachable"
                                        if lp.signal_arg ~= nil then
                                            egress.signalArg = lp.signal_arg
                                            egress.signalProp = lp.signal_prop or "signal"
                                        end
                                        register_custom_binding_mode(fs, binding_key, true, egress, sym.loc)
                                        add_binding_policy(fs, "bindings_async", binding_key, egress, sym.loc)
                                    else
                                        register_custom_binding_mode(fs, binding_key, false, egress, sym.loc)
                                        if not policy_is_empty(egress) then
                                            add_binding_policy(fs, "binding_policies", binding_key, egress, sym.loc)
                                        end
                                    end
                                end

                                if count_emitted_decl(project, fs, sym.loc, 1) then
                                    fs.custom_functions[#fs.custom_functions + 1] = {
                                        titan_name = fn_name,
                                        binding_key = binding_key,
                                        params_ir = lp,
                                        return_type = is_async and ret_ir.inner or ret_ir,
                                        is_async = is_async,
                                        doc = ann.doc,
                                        loc = sym.loc,
                                        origin = build_origin(fs, sym.owner_file, sym.decl.name_loc or sym.loc,
                                            function(b)
                                                b:text("declare function ")
                                                b:ident(sym.ts_name)
                                                b:text("(")
                                                b:params(sym.decl.params)
                                                b:text("): ")
                                                if sym.decl.return_type then b:type_node(sym.decl.return_type, 0) else b:text("void") end
                                            end,
                                            function(b)
                                                if sym.ns_import_spec then
                                                    b:text("imported from `")
                                                    b:ident(sym.ns_import_spec)
                                                    b:text("`")
                                                else
                                                    b:text("calls custom binding `")
                                                    b:ident(binding_key)
                                                    b:text("`")
                                                end
                                                if ann.rename then b:sep_via(); b:text("renamed via `@titan-rename`") end
                                            end),
                                    }
                                end
                            end
                        end
                    end
                end
            end
        end

        -- Register all collected `@titan-sync` factory functions in module_scope (collision-checked!).
        local valid_factories = {}
        for _, fac in ipairs(fs.sync_factory_names) do
            if project.decl_budget_exceeded then break end
            if fac.pre_reserved then
                if count_emitted_decl(project, fs, fac.loc, 1) then
                    valid_factories[#valid_factories + 1] = fac
                end
            elseif declare_in_scope(project, fs, fs.module_scope, fac.name, fac.loc, "synthesized callback factory") then
                if count_emitted_decl(project, fs, fac.loc, 1) then
                    valid_factories[#valid_factories + 1] = fac
                end
            end
        end
        fs.sync_factories = valid_factories

        -- Final-IR dependency & literal-validator collection (`W2-C3`):
        -- Computes `fs.ext_mods` and re-interns `lit_checks` strictly from the FINAL emitted IR
        -- (covering 3-file alias chains `A -> B -> C`, grandparent upcasts, and cross-file literal unions!).
        fs.ext_mods = {}
        fs.lit_checks = {}
        fs.lit_check_by_key = {}

        local function finalize_type_ir(t)
            if not t then return nil end
            project.stats.lower_steps = project.stats.lower_steps + 1
            if (t.kind == "wrapper" or t.kind == "options") and t.sym then
                if t.sym.owner_file ~= fs then
                    fs.ext_mods[t.sym.owner_file.modname] = true
                end
                return t
            elseif t.kind == "string_literal_union" and t.values then
                local c = copy_type_ir(t)
                c.lit_check = intern_lit_check(fs, t.values, t.values_key)
                return c
            elseif t.kind == "promise" and t.inner then
                local c = copy_type_ir(t)
                c.inner = finalize_type_ir(t.inner)
                return c
            elseif t.kind == "callback" then
                -- `@titan-sync` parameter types emit `browser.BrowserSyncCallback` (any local thunk is finalized via `fs.callbacks`).
                if t.mode == "sync" then
                    return t
                end
                -- Strictly immutable (`W2-C3`): never mutate `t` or `cp` in place!
                local c = copy_type_ir(t)
                local fps = {}
                for i, cp in ipairs(t.params or {}) do
                    local cpc = {}
                    for k, v in pairs(cp) do cpc[k] = v end
                    cpc.type_ir = finalize_type_ir(cp.type_ir)
                    fps[i] = cpc
                end
                c.params = fps
                c.return_type = finalize_type_ir(t.return_type)
                return c
            end
            return t
        end

        local function finalize_params_ir(lp)
            if not lp then return end
            for _, jp in ipairs(lp.js_params or {}) do
                if not jp.elided_literal and jp.type_ir then
                    jp.type_ir = finalize_type_ir(jp.type_ir)
                end
            end
        end

        for _, orec in ipairs(fs.options_records) do
            for _, f in ipairs(orec.fields or {}) do
                f.type_ir = finalize_type_ir(f.type_ir)
            end
        end
        for _, pw in ipairs(fs.promise_wrappers) do
            pw.inner = finalize_type_ir(pw.inner)
        end
        for _, w in ipairs(fs.wrappers) do
            for _, up in ipairs(w.upcasts or {}) do
                if up.base_sym and up.base_sym.owner_file ~= fs then
                    fs.ext_mods[up.base_sym.owner_file.modname] = true
                end
            end
            for _, dn in ipairs(w.downcasts or {}) do
                if dn.base_sym and dn.base_sym.owner_file ~= fs then
                    fs.ext_mods[dn.base_sym.owner_file.modname] = true
                end
            end
            for _, c in ipairs(w.constructors or {}) do
                finalize_params_ir(c.params_ir)
            end
            for _, m in ipairs(w.statics or {}) do
                m.return_type = finalize_type_ir(m.return_type)
                m.value_type = finalize_type_ir(m.value_type)
                finalize_params_ir(m.params_ir)
            end
            for _, m in ipairs(w.methods or {}) do
                m.return_type = finalize_type_ir(m.return_type)
                m.value_type = finalize_type_ir(m.value_type)
                finalize_params_ir(m.params_ir)
            end
        end
        for _, r in ipairs(fs.roots) do
            r.type_ir = finalize_type_ir(r.type_ir)
        end
        for _, fn in ipairs(fs.custom_functions) do
            finalize_params_ir(fn.params_ir)
            fn.return_type = finalize_type_ir(fn.return_type)
        end
        for _, cb in ipairs(fs.callbacks) do
            local fps = {}
            for i, cp in ipairs(cb.params or {}) do
                local cpc = {}
                for k, v in pairs(cp) do cpc[k] = v end
                cpc.type_ir = finalize_type_ir(cp.type_ir)
                fps[i] = cpc
            end
            cb.params = fps
            cb.return_type = finalize_type_ir(cb.return_type)
        end

        -- Finalize sorted cross-file external Titan imports (`__dts_mod_1`, `__dts_mod_2`, ...).
        local ext_list = sorted_keys(fs.ext_mods)
        for idx, modname in ipairs(ext_list) do
            local alias = "__dts_mod_" .. tostring(idx)
            fs.ext_mod_alias[modname] = alias
            fs.ext_imports[idx] = { alias = alias, modname = modname }
        end
        local all_deps_set = {}
        for k in pairs(fs.ext_mods) do all_deps_set[k] = true end
        for k in pairs(fs.lexical_ext_mods) do all_deps_set[k] = true end
        fs.all_dep_mods = sorted_keys(all_deps_set)
    end

    -- Pass 4.5: Project-wide combined-manifest safety (`W2-C9` + cross-file policy/brand conflicts).
    -- Unifies generated binding keys and required-custom binding keys in ONE namespace.
    do
        local seen_custom = {}
        local seen_brands = {}
        local seen_gen_keys = {}   -- [key] = { loc, fs }
        local seen_req_keys = {}   -- [key] = { loc, fs }

        for _, fs in ipairs(project.files) do
            if not fs.has_errors then
                for _, gb in ipairs(fs.generated_bindings) do
                    local k = gb.key
                    if seen_gen_keys[k] then
                        add_diag(project, fs, gb.loc,
                            "duplicate generated browser binding key '" .. k .. "' across files (first generated at " ..
                            format_loc(seen_gen_keys[k].loc) .. ")")
                    elseif seen_req_keys[k] then
                        add_diag(project, fs, gb.loc,
                            "generated browser binding key '" .. k .. "' collides with required custom binding at " ..
                            format_loc(seen_req_keys[k].loc))
                    else
                        seen_gen_keys[k] = { loc = gb.loc, fs = fs }
                    end
                end
                for _, rk in ipairs(sorted_keys(fs.required_custom_bindings)) do
                    local rloc = fs.required_custom_binding_locs[rk] or { file = fs.path, line = 1, col = 1 }
                    if seen_gen_keys[rk] then
                        add_diag(project, fs, rloc,
                            "required custom binding key '" .. rk .. "' collides with generated browser binding at " ..
                            format_loc(seen_gen_keys[rk].loc))
                    elseif not seen_req_keys[rk] then
                        seen_req_keys[rk] = { loc = rloc, fs = fs }
                    end
                end
                for _, key in ipairs(sorted_keys(fs.custom_binding_modes)) do
                    local cur = fs.custom_binding_modes[key]
                    local prev = seen_custom[key]
                    if prev then
                        if prev.is_async ~= cur.is_async then
                            add_diag(project, fs, cur.loc,
                                "custom binding '" .. key .. "' conflicts across files: declared " ..
                                (cur.is_async and "async" or "synchronous") .. " here but " ..
                                (prev.is_async and "async" or "synchronous") .. " at " .. format_loc(prev.loc))
                        elseif not policy_equal(prev.policy, cur.policy) then
                            add_diag(project, fs, cur.loc,
                                "custom binding '" .. key .. "' has conflicting reflection manifest policies across files (first declared at " ..
                                format_loc(prev.loc) .. ")")
                        end
                    else
                        seen_custom[key] = cur
                    end
                end
                for _, b in ipairs(fs.brands_order) do
                    if b.emit_brand then
                        local bloc = (b.sym and b.sym.loc) or { file = fs.path, line = 1, col = 1 }
                        local prev_b = seen_brands[b.id]
                        if prev_b then
                            add_diag(project, fs, bloc,
                                "duplicate browser reflection brand id '" .. b.id .. "' across files (first declared at " ..
                                format_loc(prev_b.loc) .. ")")
                        else
                            seen_brands[b.id] = { loc = bloc, fs = fs }
                        end
                    end
                end
            end
        end
    end

    -- Pass 5: Iterative cross-file dependency cycle detection & reverse-adjacency BFS failure propagation (`W2-C1`).
    do
        local visited = {}
        local on_stack = {}
        for _, start_fs in ipairs(project.files) do
            if not visited[start_fs] then
                local stack = { { fs = start_fs, idx = 1 } }
                visited[start_fs] = true
                on_stack[start_fs] = true
                while #stack > 0 do
                    local top = stack[#stack]
                    local cur_fs = top.fs
                    local deps = cur_fs.ext_imports
                    if top.idx <= #deps then
                        local dep_mod = deps[top.idx].modname
                        top.idx = top.idx + 1
                        local dep = project.file_by_mod[dep_mod]
                        if dep then
                            if on_stack[dep] then
                                add_diag(project, cur_fs, { file = cur_fs.path, line = 1, col = 1 },
                                    "circular cross-file type dependency between '" .. cur_fs.path .. "' and '" .. dep.path ..
                                    "'; combine mutually dependent interfaces into one .d.ts file")
                                dep.has_errors = true
                                cur_fs.has_errors = true
                            elseif not visited[dep] then
                                visited[dep] = true
                                on_stack[dep] = true
                                stack[#stack + 1] = { fs = dep, idx = 1 }
                            end
                        end
                    else
                        on_stack[cur_fs] = false
                        stack[#stack] = nil
                    end
                end
            end
        end

        -- Build reverse-adjacency graph over `all_dep_mods` (emitted + lexical deps) and propagate failures in O(V+E).
        local rev = {}
        local queue = {}
        for _, fs in ipairs(project.files) do
            for _, dep_mod in ipairs(fs.all_dep_mods) do
                local dep = project.file_by_mod[dep_mod]
                if dep then
                    local list = rev[dep]
                    if not list then
                        list = {}
                        rev[dep] = list
                    end
                    list[#list + 1] = fs
                end
            end
            if fs.has_errors then
                queue[#queue + 1] = fs
            end
        end

        local qhead = 1
        while qhead <= #queue do
            local failed_fs = queue[qhead]
            qhead = qhead + 1
            for _, dependent in ipairs(rev[failed_fs] or {}) do
                if not dependent.has_errors then
                    add_diag(project, dependent, { file = dependent.path, line = 1, col = 1 },
                        "depends on '" .. failed_fs.path .. "', which failed to compile")
                    queue[#queue + 1] = dependent
                end
            end
        end
    end

    -- Finalize per-file manifest summaries & `all_anchors_self_contained`.
    local module_irs = {}
    for _, fs in ipairs(project.files) do
        local emitted_brands = {}
        local all_self_contained = true
        for _, b in ipairs(fs.brands_order) do
            if b.emit_brand then
                emitted_brands[#emitted_brands + 1] = b
                if b.anchor_ref.kind == "global" or b.anchor_ref.kind == "root" or b.anchor_ref.kind == "root_ctor" then
                    all_self_contained = false
                end
            end
        end
        for _, gb in ipairs(fs.generated_bindings) do
            if gb.spec.kind == "root" or gb.spec.kind == "getter" then
                if gb.spec.root_spec.mode == "roots" or gb.spec.root_spec.mode == "global" then
                    all_self_contained = false
                end
            elseif gb.spec.kind == "ctor" and (gb.spec.anchor_ref.kind == "global" or gb.spec.anchor_ref.kind == "root_ctor") then
                all_self_contained = false
            end
        end

        local req_imports = {}
        for _, imp in ipairs(fs.js_imports) do
            req_imports[#req_imports + 1] = imp.specifier
        end

        local deps = fs.all_dep_mods
        if fs.needs_browser and fs.module_scope:has("browser") then
            local prev = fs.module_scope:get("browser")
            add_diag(project, fs, prev and prev.loc,
                "top-level Titan name 'browser' collides with imported 'browser' module; add /** @titan-rename <name> */")
        end
        if fs.needs_async and fs.module_scope:has("async") then
            local prev = fs.module_scope:get("async")
            add_diag(project, fs, prev and prev.loc,
                "top-level Titan name 'async' collides with imported 'async' module; add /** @titan-rename <name> */")
        end

        module_irs[#module_irs + 1] = {
            path = fs.path,
            modname = fs.modname,
            mod_id = fs.mod_id,
            titan_path = fs.titan_path,
            js_path = fs.js_path,
            ok = not fs.has_errors,
            dependencies = deps,
            needs_browser = fs.needs_browser,
            needs_async = fs.needs_async,
            ext_imports = fs.ext_imports,
            ext_mod_alias = fs.ext_mod_alias,
            js_imports = fs.js_imports,
            requested_imports = req_imports,
            requested_roots = sorted_keys(fs.requested_roots),
            requested_global_anchors = sorted_keys(fs.requested_global_anchors),
            required_custom_bindings = sorted_keys(fs.required_custom_bindings),
            lit_checks = fs.lit_checks,
            constants = fs.constants,
            options_records = fs.options_records,
            wrappers = fs.wrappers,
            promise_wrappers = fs.promise_wrappers,
            callbacks = fs.callbacks,
            sync_factories = fs.sync_factories,
            roots = fs.roots,
            custom_functions = fs.custom_functions,
            manifest = {
                brands = emitted_brands,
                binding_caps = fs.binding_caps,
                binding_policies = fs.binding_policies,
                bindings_async = fs.bindings_async,
                generated_bindings = fs.generated_bindings,
                all_anchors_self_contained = all_self_contained,
            },
        }
    end

    -- Sort diagnostics deterministically by (path, line, col, message).
    table.sort(project.diagnostics, function(a, b)
        if a.path ~= b.path then return a.path < b.path end
        if a.line ~= b.line then return a.line < b.line end
        if a.col ~= b.col then return a.col < b.col end
        return a.message < b.message
    end)

    return {
        modules = module_irs,
        diagnostics = project.diagnostics,
        stats = project.stats,
    }
end

return lower
