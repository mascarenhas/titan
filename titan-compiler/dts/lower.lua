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

local function pos_map_equal(a, b)
    if a == nil and b == nil then return true end
    if a == nil or b == nil then return false end
    local ka, kb = sorted_keys(a), sorted_keys(b)
    if #ka ~= #kb then return false end
    for i = 1, #ka do
        if ka[i] ~= kb[i] then return false end
        local va, vb = a[ka[i]], b[kb[i]]
        if type(va) == "table" and type(vb) == "table" then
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
        and (a.ownership or "detachable") == (b.ownership or "detachable")
        and a.signalArg == b.signalArg
        and (a.signalProp or "signal") == (b.signalProp or "signal")
        and policy_equal(a.awaitPolicy, b.awaitPolicy)
        and pos_map_equal(a.argBrands, b.argBrands)
        and pos_map_equal(a.argCaps, b.argCaps)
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
        and p.awaitPolicy == nil
        and p.argBrands == nil
        and p.argCaps == nil
        and p.ownership == nil
        and p.signalArg == nil
        and p.signalProp == nil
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
                if spec == "" or spec:find("\0", 1, true) then
                    add_diag(project, file_state, tloc, "@titan-module requires a non-empty ES module specifier")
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
        emitted_decls = 0,
    }
    stats.naming_steps = stats.naming_steps or 0
    stats.emitted_decls = stats.emitted_decls or 0

    local project = {
        files = {},
        file_by_mod = {},
        symbols = {},        -- [ts_qname] = symbol record
        diagnostics = {},
        diag_seen = {},
        max_diagnostics = options.max_diagnostics or lower.MAX_DIAGNOSTICS,
        max_total_emitted_decls = options.max_total_emitted_decls or lower.MAX_TOTAL_EMITTED_DECLS,
        decl_budget_exceeded = false,
        stats = stats,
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
            ext_mods = {},          -- [other_modname] = true
            ext_mod_alias = {},     -- [other_modname] = "__dts_mod_N"
            ext_imports = {},       -- sorted array { alias, modname }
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
            requested_roots = {},
            requested_global_anchors = {},
            required_custom_bindings = {},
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

        if ast.diagnostics and #ast.diagnostics > 0 then
            for _, d in ipairs(ast.diagnostics) do
                add_diag(project, fs, { file = d.path or entry.path, line = d.line, col = d.col }, d.message)
            end
        end
    end

    -- Helper: register a JS module import specifier on a file.
    local function register_js_import(fs, ts_alias, specifier, loc)
        if fs.import_aliases[ts_alias] then
            if fs.import_aliases[ts_alias].specifier ~= specifier then
                add_diag(project, fs, loc,
                    "duplicate import alias '" .. ts_alias .. "' (first declared at " ..
                    format_loc(fs.import_aliases[ts_alias].loc) .. ")")
            end
            return
        end
        fs.import_aliases[ts_alias] = { specifier = specifier, loc = loc }
        if not fs.js_import_by_spec[specifier] then
            fs.js_import_by_spec[specifier] = { specifier = specifier, alias = nil, ts_aliases = {} }
        end
        local rec = fs.js_import_by_spec[specifier]
        rec.ts_aliases[#rec.ts_aliases + 1] = ts_alias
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
                if ann.module_spec then
                    register_js_import(fs, full_ns, ann.module_spec, ann.module_loc or loc)
                    imp_alias = full_ns
                    imp_spec = ann.module_spec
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
                    })
                end
                collect_decl_list(fs, decl.decls, full_ns, imp_alias, imp_spec)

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
                    }
                    if register_symbol(fs, ts_qname, sym) then
                        fs.decls_flat[#fs.decls_flat + 1] = sym
                    end
                    -- Mark usage of referenced types inside members for options auto-inference.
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
                    }
                    if register_symbol(fs, ts_qname, sym) then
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
                if imp.specifier == "" or imp.specifier:find("\0", 1, true) then
                    add_diag(project, fs, imp.specifier_loc or iloc, "import specifier must be a non-empty string without NUL")
                else
                    register_js_import(fs, imp.alias, imp.specifier, iloc)
                end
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
            fs.ext_mods[sym.owner_file.modname] = true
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

    -- Inheritance DFS cycle check & depth limit (`MAX_INHERITANCE_DEPTH = 32`).
    do
        local state = {} -- 1 = visiting, 2 = done
        local function check_chain(sym)
            if state[sym] == 2 then return sym.ancestors or {} end
            if state[sym] == 1 then
                add_diag(project, sym.owner_file, sym.loc,
                    "circular inheritance detected involving '" .. sym.ts_name .. "'")
                sym.invalid = true
                return {}
            end
            state[sym] = 1
            local ancestors = {}
            if sym.base_sym then
                local parent_anc = check_chain(sym.base_sym)
                if #parent_anc + 1 > lower.MAX_INHERITANCE_DEPTH then
                    add_diag(project, sym.owner_file, sym.loc,
                        "inheritance depth for '" .. sym.ts_name .. "' exceeds maximum (" ..
                        tostring(lower.MAX_INHERITANCE_DEPTH) .. ")")
                    sym.invalid = true
                else
                    ancestors[1] = sym.base_sym
                    for i = 1, #parent_anc do
                        ancestors[i + 1] = parent_anc[i]
                    end
                    if sym.ann and sym.ann.nominal then
                        for i = 1, #ancestors do
                            ancestors[i].has_derived_nominal = true
                        end
                    end
                end
            end
            sym.ancestors = ancestors
            state[sym] = 2
            return ancestors
        end
        for _, fs in ipairs(project.files) do
            for _, sym in ipairs(fs.local_symbols) do
                if sym.role == "wrapper" or sym.role == "options" then
                    check_chain(sym)
                end
            end
        end
    end

    -- Helper: register a string-literal union validation helper on `fs`.
    local function intern_lit_check(fs, values)
        local sorted = {}
        local seen = {}
        for _, v in ipairs(values) do
            if not seen[v] then
                seen[v] = true
                sorted[#sorted + 1] = v
            end
        end
        table.sort(sorted, bytewise_less)
        local key = table.concat(sorted, "\0")
        local existing = fs.lit_check_by_key[key]
        if existing then return existing end
        local idx = #fs.lit_checks + 1
        local rec = {
            id = "__dts_check_lit_" .. tostring(idx),
            values = sorted,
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

    -- Resolve a TypeAliasDecl (with DFS cycle detection).
    local function resolve_type_alias(sym, position, ctx)
        if sym.resolved_alias_err then return nil end
        if alias_visiting[sym] then
            add_diag(project, sym.owner_file, sym.loc,
                "circular type alias detected involving '" .. sym.ts_name .. "'")
            sym.resolved_alias_err = true
            return nil
        end
        alias_visiting[sym] = true
        local child_ctx = {}
        for k, v in pairs(ctx or {}) do child_ctx[k] = v end
        if sym.ann and sym.ann.sync then
            child_ctx.cb_sync = true
            child_ctx.cb_alias_sym = sym
        end
        if sym.ann and sym.ann.async_callback then
            child_ctx.cb_async = true
            child_ctx.cb_alias_sym = sym
        end
        if sym.ann and sym.ann.opaque then
            child_ctx.opaque = true
        end
        if sym.ann and sym.ann.caps then
            child_ctx.caps = sym.ann.caps
        end
        local res = resolve_type(sym.owner_file, sym.decl.value, position, child_ctx, sym.ns_prefix)
        alias_visiting[sym] = nil
        if res and res.kind == "string_literal_union" then
            res.alias_sym = sym
        end
        return res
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
    resolve_type = function(fs, tnode, position, ctx, ns_prefix)
        ctx = ctx or {}
        if not tnode then
            return { kind = "void" }
        end
        tnode = unwrap_paren(tnode)
        local tag = tnode.tag
        local loc = loc_or_default(tnode.loc, fs.path)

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
                if #targs ~= 1 then
                    add_diag(project, fs, loc, "Promise<T> requires exactly 1 type argument")
                    return nil
                end
                local inner_ctx = { self_sym = ctx.self_sym, opaque = ctx.opaque, caps = ctx.caps }
                local inner = resolve_type(fs, targs[1], "return", inner_ctx, ns_prefix)
                if not inner then return nil end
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
                    return resolve_type_alias(sym, position, ctx)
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
                        return { kind = "string_literal_union", values = check.values, lit_check = check, enum_sym = sym }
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
                local check = intern_lit_check(fs, str_vals)
                return {
                    kind = "string_literal_union",
                    values = check.values,
                    lit_check = check,
                    nullable = has_null,
                    has_undefined = has_undefined,
                }
            end

            if #non_null == 1 then
                local inner = resolve_type(fs, non_null[1], position, ctx, ns_prefix)
                if not inner then return nil end
                local copy = {}
                for k, v in pairs(inner) do copy[k] = v end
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
            local is_sync = ctx.cb_sync == true
            local is_async = ctx.cb_async == true
            if position == "param" then
                if not is_sync and not is_async then
                    add_diag(project, fs, loc,
                        "callback parameter '" .. tostring(ctx.param_name or "cb") ..
                        "' requires /** @titan-sync */ (synchronous JS function via BrowserSyncCallback), " ..
                        "browser.listen_* for DOM/rAF/resize events, or /** @titan-async-callback */ on a custom declare function expecting CallableView")
                    return nil
                end
                if is_async and not ctx.is_custom_fn then
                    add_diag(project, fs, loc,
                        "@titan-async-callback is only valid on top-level custom 'declare function' bindings (use /** @titan-sync */ on reflected methods)")
                    return nil
                end
            end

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
                local pt = resolve_type(fs, cp.type_ann, "callback_param", { self_sym = ctx.self_sym }, ns_prefix)
                if not pt then return nil end
                if pt.kind == "options" or pt.kind == "callback" or pt.kind == "promise" then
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

            local cb_ret = resolve_type(fs, tnode.return_type, "callback_return", { self_sym = ctx.self_sym }, ns_prefix)
            if not cb_ret then return nil end
            if cb_ret.kind == "options" or cb_ret.kind == "callback" or cb_ret.kind == "promise" then
                add_diag(project, fs, loc, "callback return type cannot be " .. cb_ret.kind)
                return nil
            end
            if cb_ret.has_undefined and not cb_ret.explicit_undefined then
                add_diag(project, fs, loc,
                    "callback return type cannot include 'undefined' (browser wire nil maps to JS null; return 'T | null' or 'void')")
                return nil
            end

            return {
                kind = "callback",
                mode = is_async and "async" or (is_sync and "sync" or "unannotated"),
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
            return resolve_type(fs, tnode.inner, position, ctx, ns_prefix)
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
    local function type_ir_sig_key(t)
        if not t then return "void" end
        local base = t.kind
        if t.kind == "wrapper" then
            base = "W:" .. t.sym.owner_file.modname .. ":" .. t.sym.titan_name
        elseif t.kind == "options" then
            base = "O:" .. t.sym.owner_file.modname .. ":" .. t.sym.titan_name
        elseif t.kind == "string_literal_union" then
            base = "SLU:" .. t.lit_check.id
        end
        return base .. (t.nullable and "?" or "")
    end

    -- Intern a shared typed callback thunk (`__dts_thunk_<N>`) on `fs`.
    local function intern_callback_thunk(fs, cb_ir)
        local parts = {}
        for _, p in ipairs(cb_ir.params) do
            parts[#parts + 1] = p.name .. ":" .. type_ir_sig_key(p.type_ir) .. (p.nullable and "?" or "") .. (p.optional and "o" or "")
        end
        local key = table.concat(parts, ",") .. "=>" .. type_ir_sig_key(cb_ir.return_type)
        local existing = fs.thunk_by_sig[key]
        if existing then return existing end
        local idx = #fs.callbacks + 1
        local thunk = {
            id = "__dts_thunk_" .. tostring(idx),
            params = cb_ir.params,
            min_args = cb_ir.min_args,
            return_type = cb_ir.return_type,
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
    local function get_or_create_brand(fs, sym)
        local key = sym.ts_name
        local b = fs.brands_by_key[key]
        if b then return b end

        local anchor_kind, anchor_ref
        if sym.ann and sym.ann.nominal then
            anchor_kind = "nominal"
            anchor_ref = { kind = "nominal", name = sym.ts_name }
        elseif sym.ann and sym.ann.root then
            anchor_kind = "target"
            anchor_ref = { kind = "root", root_spec = sym.ann.root }
            fs.requested_roots[sym.ann.root.label] = true
        elseif sym.kind == "class" then
            anchor_kind = "ctor"
            if sym.ns_import_alias then
                local imp = fs.js_import_by_spec[sym.ns_import_spec]
                anchor_ref = { kind = "import", js_alias = imp.alias, member = sym.short_name, specifier = sym.ns_import_spec }
            else
                anchor_ref = { kind = "global", name = sym.short_name }
                fs.requested_global_anchors[sym.short_name] = true
            end
        else
            anchor_kind = "prototype"
            if sym.ns_import_alias then
                local imp = fs.js_import_by_spec[sym.ns_import_spec]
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

    local function add_generated_binding(fs, key, spec)
        if fs.generated_binding_keys[key] then return end
        fs.generated_binding_keys[key] = true
        fs.generated_bindings[#fs.generated_bindings + 1] = { key = key, spec = spec }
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
            local pt = resolve_type(fs, rp.type_ann, "param", pctx, ns_prefix)
            if not pt then return nil end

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

            -- W2-D4: Interior optional before a required parameter!
            if not is_opt and seen_opt then
                -- Check if all preceding optionals allowed null; if any didn't, reject!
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

            -- Record positional argCaps / argBrands for Wave 1 manifest (0-based JS arg index).
            -- Wave 1 `checkArgPolicy` requires a present handle at `pos` and checks exact
            -- `entry.nominalBrand === reqBrand`, so omit `argBrands` on optional/nullable params
            -- or polymorphic nominal base types, and require non-optional/non-nullable for `@titan-param-caps`.
            local caps_for_p = pctx.caps
            if caps_for_p then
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
            if pt.kind == "wrapper" and pt.sym.ann and pt.sym.ann.nominal
                and not is_opt and not allows_null and not pt.sym.has_derived_nominal then
                arg_brands = arg_brands or {}
                arg_brands[js_idx] = pt.sym.ts_name
            end
            -- Auto-detect `signal?: AbortSignal` in options-bag parameter for async calls.
            if ctx.is_async_call and auto_signal_arg == nil and pt.kind == "options" then
                if pt.sym.has_abort_signal_field then
                    auto_signal_arg = js_idx
                end
            end

            param_js_index_by_raw[raw_name] = js_idx
            param_type_by_raw[raw_name] = pt

            -- Literal-tag factory elision (`contextId: "2d"`).
            if pt.kind == "literal_const" and not is_opt and not allows_null then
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
                    thunk = intern_callback_thunk(fs, pt)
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
    local options_visiting = {}

    local function lower_options_symbol(sym)
        if sym.options_ir ~= nil then return sym.options_ir end
        if options_visiting[sym] then
            add_diag(project, sym.owner_file, sym.loc,
                "circular nesting detected in options interface '" .. sym.ts_name .. "'")
            sym.options_ir = false
            return false
        end
        options_visiting[sym] = true
        local fs = sym.owner_file

        -- Collect inherited + own properties (base first, derived overrides by js_key).
        local chain = {}
        local cur = sym
        while cur do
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

        local field_scope = naming.new_scope()
        field_scope:reserve("to_browser_options", sym.loc, "synthesized method")

        local fields = {}
        local total_pairs = 0
        local max_child_depth = 0
        local has_abort_signal = false

        for _, entry in ipairs(merged_members) do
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

            local ft = resolve_type(fs, m.type_ann, "options_field", { opaque = mann.opaque, caps = mann.caps }, sym.ns_prefix)
            if ft then
                if ft.kind == "callback" or ft.kind == "promise" or ft.kind == "void" then
                    add_diag(project, fs, mloc,
                        "options field '" .. js_key .. "' cannot have type " .. ft.kind)
                else
                    local is_opt = m.optional == true
                    local has_null = ft.nullable == true
                    if not is_opt and (ft.has_undefined or ft.explicit_undefined) then
                        add_diag(project, fs, mloc,
                            "non-optional options field '" .. js_key .. "' includes 'undefined' without '?'; use '" ..
                            js_key .. "?: T' or '" .. js_key .. ": T | null'")
                    end

                    -- Detect `signal?: AbortSignal` for automatic async `signalArg` wiring.
                    if js_key == "signal" then
                        if (ft.kind == "raw_handle" and ft.builtin_name == "AbortSignal")
                            or (ft.kind == "wrapper" and ft.sym.short_name == "AbortSignal") then
                            has_abort_signal = true
                        end
                    end

                    -- Depth & total pair count validation.
                    local pair_weight = 1
                    if ft.kind == "options" then
                        local child_ir = lower_options_symbol(ft.sym)
                        if child_ir then
                            local child_depth = child_ir.depth
                            if child_depth + 1 > lower.MAX_OPTIONS_DEPTH then
                                add_diag(project, fs, mloc,
                                    "options interface '" .. sym.ts_name .. "' nesting via '" .. js_key ..
                                    "' exceeds maximum depth of " .. tostring(lower.MAX_OPTIONS_DEPTH))
                            end
                            if child_depth > max_child_depth then
                                max_child_depth = child_depth
                            end
                            pair_weight = 1 + child_ir.total_pairs
                        end
                    end
                    total_pairs = total_pairs + pair_weight

                    local fname = resolve_decl_name(project, fs, js_key, mann, mloc, false, "options field")
                    if fname and declare_in_scope(project, fs, field_scope, fname, mloc, "options field") then
                        local mode, null_flag_name
                        if not is_opt and not has_null then
                            mode = "required"
                        elseif not is_opt and has_null then
                            mode = "required_null"
                        elseif is_opt and not has_null then
                            mode = "optional"
                        else
                            mode = "optional_null"
                            null_flag_name = fname .. "_null"
                            declare_in_scope(project, fs, field_scope, null_flag_name, mloc, "synthesized options null flag")
                        end

                        fields[#fields + 1] = {
                            js_key = js_key,
                            titan_name = fname,
                            null_flag_name = null_flag_name,
                            mode = mode,
                            type_ir = ft,
                            doc = mann.doc,
                            loc = mloc,
                        }
                    end
                end
            end
        end

        if total_pairs > lower.MAX_OPTIONS_PAIRS then
            add_diag(project, fs, sym.loc,
                "options interface '" .. sym.ts_name .. "' exceeds maximum of " .. tostring(lower.MAX_OPTIONS_PAIRS) .. " total pairs")
        end

        sym.has_abort_signal_field = has_abort_signal
        local ir = {
            sym = sym,
            name = sym.titan_name,
            fields = fields,
            depth = 1 + max_child_depth,
            total_pairs = total_pairs,
            doc = sym.ann.doc,
            loc = sym.loc,
        }
        sym.options_ir = ir
        options_visiting[sym] = nil
        return ir
    end

    for _, fs in ipairs(project.files) do
        for _, sym in ipairs(fs.local_symbols) do
            if sym.role == "options" and not sym.invalid then
                lower_options_symbol(sym)
            end
        end
    end

    -- Helper: find a property/getter/method on a wrapper or its ancestor chain (for `@titan-path`).
    local function find_member_in_chain(wrapper_sym, js_name, want_kind)
        local cur = wrapper_sym
        local visited = {}
        while cur and not visited[cur] do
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

    -- Pass 4: Lower each file's wrappers, enums, type-alias constants, roots, and custom functions.
    for _, fs in ipairs(project.files) do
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
            if sym.role == "options" and sym.options_ir and not sym.invalid then
                fs.needs_browser = true
                fs.options_records[#fs.options_records + 1] = sym.options_ir
                count_emitted_decl(project, fs, sym.loc, 1 + #sym.options_ir.fields)
            end
        end

        -- Emit enum constants IR.
        for _, sym in ipairs(fs.local_symbols) do
            if sym.kind == "enum" and not sym.invalid then
                local er = resolve_enum(sym)
                if er then
                    local prefix = sym.ann.rename or sym.short_name
                    for _, item in ipairs(er.items) do
                        local cname = prefix .. "_" .. item.name
                        if naming.is_valid_ident(cname) and not naming.is_keyword(cname) then
                            if declare_in_scope(project, fs, fs.module_scope, cname, item.loc, "enum constant") then
                                fs.constants[#fs.constants + 1] = {
                                    name = cname,
                                    titan_type = item.titan_type,
                                    value = item.value,
                                    doc = item.doc,
                                }
                                count_emitted_decl(project, fs, item.loc, 1)
                            end
                        end
                    end
                end
            elseif sym.kind == "type_alias" and not sym.invalid then
                -- If type alias is a closed string-literal union, emit named `const`s!
                local t = resolve_type_alias(sym, "type_alias", {})
                if t and t.kind == "string_literal_union" and not t.nullable and not t.has_undefined then
                    local prefix = (sym.ann.rename or sym.short_name):upper()
                    for _, s in ipairs(t.values) do
                        local slug = s:gsub("[^A-Za-z0-9]+", "_"):gsub("^_+", ""):gsub("_+$", ""):upper()
                        if slug ~= "" then
                            local cname = prefix .. "_" .. slug
                            if naming.is_valid_ident(cname) and not naming.is_keyword(cname) and not fs.module_scope:has(cname) then
                                declare_in_scope(project, fs, fs.module_scope, cname, sym.loc, "string literal union constant")
                                fs.constants[#fs.constants + 1] = {
                                    name = cname,
                                    titan_type = "string",
                                    value = s,
                                    doc = sym.ann.doc,
                                }
                                count_emitted_decl(project, fs, sym.loc, 1)
                            end
                        end
                    end
                end
            end
        end

        -- Helper to lower one member (property/getter/setter/method) onto a wrapper.
        -- `target_brand` receives manifest rules ONLY when `is_own_member` OR nominal flattening.
        local function lower_wrapper_member(sym, member, member_owner, member_scope, out_list, is_static, record_manifest)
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
                    local ret_ir = resolve_type(fs, ret_tnode, "return", { self_sym = sym, opaque = mann.opaque, caps = mann.caps }, member_owner.ns_prefix)
                    if not ret_ir or ret_ir.kind == "void" or ret_ir.kind == "promise" then
                        add_diag(project, fs, mloc, "@titan-path get '" .. js_name .. "' must return a non-void synchronous value")
                        return
                    end
                    local egress, eerr = build_egress_policy(ret_ir, mann, false)
                    if eerr then add_diag(project, fs, mloc, eerr); return end
                    local h2_brand = get_or_create_brand(h2_owner.owner_file, h2_owner)
                    add_brand_rule(h2_owner.owner_file, h2_brand, "get", hop2, egress, mann.path.loc)
                    out_list[#out_list + 1] = {
                        op = "get_path",
                        titan_name = fn_name,
                        hop1 = hop1,
                        hop2 = hop2,
                        return_type = ret_ir,
                        doc = mann.doc,
                        loc = mloc,
                    }
                    count_emitted_decl(project, fs, mloc, 1)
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
                    local h2_brand = get_or_create_brand(h2_owner.owner_file, h2_owner)
                    local set_pol = {}
                    if lp.arg_brands then set_pol.argBrands = lp.arg_brands end
                    if lp.arg_caps then set_pol.argCaps = lp.arg_caps end
                    if mann.own then set_pol.createOwn = true end
                    add_brand_rule(h2_owner.owner_file, h2_brand, "set", hop2, set_pol, mann.path.loc)
                    out_list[#out_list + 1] = {
                        op = "set_path",
                        titan_name = fn_name,
                        hop1 = hop1,
                        hop2 = hop2,
                        params_ir = lp,
                        doc = mann.doc,
                        loc = mloc,
                    }
                    count_emitted_decl(project, fs, mloc, 1)
                    return

                else -- pmode == "call"
                    if tag ~= "MethodSig" then
                        add_diag(project, fs, mloc, "@titan-path call is only valid on methods")
                        return
                    end
                    local h2_m, h2_owner = find_member_in_chain(hop_wrapper, hop2, "method")
                    if not h2_m or not h2_owner then
                        add_diag(project, fs, mann.path.loc,
                            "@titan-path call '" .. hop1 .. "." .. hop2 .. "' target method '" .. hop2 .. "' not found on '" .. hop_wrapper.ts_name .. "'")
                        return
                    end
                    local ret_ir = resolve_type(fs, member.return_type, "return", { self_sym = sym, opaque = mann.opaque, caps = mann.caps }, member_owner.ns_prefix)
                    if not ret_ir then return end
                    if ret_ir.kind == "promise" then
                        add_diag(project, fs, mloc, "@titan-path call does not support Promise returns")
                        return
                    end
                    local lp = lower_params(fs, member.params or {}, mann, {
                        is_method = true, is_custom_fn = false, self_sym = sym,
                        ns_prefix = member_owner.ns_prefix, owner_snake = owner_snake, fn_snake = fn_name,
                    })
                    if not lp then return end
                    local egress, eerr = build_egress_policy(ret_ir, mann, false)
                    if eerr then add_diag(project, fs, mloc, eerr); return end
                    if lp.arg_brands then egress.argBrands = lp.arg_brands end
                    if lp.arg_caps then egress.argCaps = lp.arg_caps end
                    local h2_brand = get_or_create_brand(h2_owner.owner_file, h2_owner)
                    add_brand_rule(h2_owner.owner_file, h2_brand, "invoke", hop2, egress, mann.path.loc)
                    out_list[#out_list + 1] = {
                        op = "invoke_path",
                        titan_name = fn_name,
                        hop1 = hop1,
                        hop2 = hop2,
                        params_ir = lp,
                        return_type = ret_ir,
                        doc = mann.doc,
                        loc = mloc,
                    }
                    count_emitted_decl(project, fs, mloc, 1)
                    return
                end
            end

            -- Ordinary property / getter / setter / method lowering.
            if tag == "PropertySig" then
                local prop_base = resolve_decl_name(project, fs, js_name, mann, mloc, false, "property")
                if not prop_base then return end

                local ret_ir = resolve_type(fs, member.type_ann, "return", { self_sym = sym, opaque = mann.opaque, callable_return = mann.callable_return, caps = mann.caps }, member_owner.ns_prefix)
                if not ret_ir then return end

                -- Standalone `Promise<T>` property requires `@titan-caps await`.
                local pw = nil
                if ret_ir.kind == "promise" then
                    if not (mann.caps and mann.caps.await) then
                        add_diag(project, fs, mloc,
                            "Promise property '" .. js_name .. "' requires /** @titan-caps await */ to grant await capability")
                        return
                    end
                    pw = intern_promise_wrapper(fs, ret_ir.inner, mloc)
                    if not pw then return end
                end

                if declare_in_scope(project, fs, member_scope, prop_base, mloc, "property getter") then
                    local egress, eerr = build_egress_policy(ret_ir, mann, false)
                    if eerr then add_diag(project, fs, mloc, eerr); return end
                    if mann.accessor then egress.accessor = true end
                    if pw and ret_ir.inner.kind == "wrapper" and ret_ir.inner.sym.ann and ret_ir.inner.sym.ann.nominal then
                        egress.awaitPolicy = { resultBrand = ret_ir.inner.sym.ts_name }
                    end
                    if record_manifest then
                        local b = get_or_create_brand(fs, sym)
                        add_brand_rule(fs, b, is_static and "staticGet" or "get", js_name, egress, mloc)
                    end
                    out_list[#out_list + 1] = {
                        op = is_static and "static_get" or "get",
                        titan_name = prop_base,
                        js_name = js_name,
                        return_type = ret_ir,
                        promise_wrapper = pw,
                        doc = mann.doc,
                        loc = mloc,
                    }
                    count_emitted_decl(project, fs, mloc, 1)
                end

                if not member.readonly then
                    -- Mutable property also emits `set_<prop_base>(val: T)`!
                    local set_name = "set_" .. prop_base
                    if ret_ir.kind == "promise" then
                        add_diag(project, fs, mloc, "mutable Promise property '" .. js_name .. "' is not supported; mark readonly")
                        return
                    end
                    if not member.optional and (ret_ir.has_undefined or ret_ir.explicit_undefined) then
                        add_diag(project, fs, mloc,
                            "mutable property '" .. js_name .. "' includes 'undefined'; browser wire nil maps to JS null (mark 'readonly' or use 'T | null')")
                        return
                    end
                    if declare_in_scope(project, fs, member_scope, set_name, mloc, "property setter") then
                        local set_pol = {}
                        if mann.own then set_pol.createOwn = true end
                        if mann.accessor then set_pol.accessor = true end
                        if ret_ir.kind == "wrapper" and ret_ir.sym.ann and ret_ir.sym.ann.nominal
                            and not ret_ir.nullable and not ret_ir.sym.has_derived_nominal then
                            set_pol.argBrands = { [0] = ret_ir.sym.ts_name }
                        end
                        if record_manifest then
                            local b = get_or_create_brand(fs, sym)
                            add_brand_rule(fs, b, is_static and "staticSet" or "set", js_name, set_pol, mloc)
                        end
                        out_list[#out_list + 1] = {
                            op = is_static and "static_set" or "set",
                            titan_name = set_name,
                            js_name = js_name,
                            value_type = ret_ir,
                            doc = mann.doc,
                            loc = mloc,
                        }
                        count_emitted_decl(project, fs, mloc, 1)
                    end
                end

            elseif tag == "GetterSig" then
                local fn_name = resolve_decl_name(project, fs, js_name, mann, mloc, false, "getter")
                if not fn_name then return end
                local ret_ir = resolve_type(fs, member.return_type, "return", { self_sym = sym, opaque = mann.opaque, callable_return = mann.callable_return, caps = mann.caps }, member_owner.ns_prefix)
                if not ret_ir then return end
                local pw = nil
                if ret_ir.kind == "promise" then
                    if not (mann.caps and mann.caps.await) then
                        add_diag(project, fs, mloc, "Promise getter '" .. js_name .. "' requires /** @titan-caps await */")
                        return
                    end
                    pw = intern_promise_wrapper(fs, ret_ir.inner, mloc)
                    if not pw then return end
                end
                if declare_in_scope(project, fs, member_scope, fn_name, mloc, "getter") then
                    local egress, eerr = build_egress_policy(ret_ir, mann, false)
                    if eerr then add_diag(project, fs, mloc, eerr); return end
                    if mann.accessor then egress.accessor = true end
                    if pw and ret_ir.inner.kind == "wrapper" and ret_ir.inner.sym.ann and ret_ir.inner.sym.ann.nominal then
                        egress.awaitPolicy = { resultBrand = ret_ir.inner.sym.ts_name }
                    end
                    if record_manifest then
                        local b = get_or_create_brand(fs, sym)
                        add_brand_rule(fs, b, is_static and "staticGet" or "get", js_name, egress, mloc)
                    end
                    out_list[#out_list + 1] = {
                        op = is_static and "static_get" or "get",
                        titan_name = fn_name,
                        js_name = js_name,
                        return_type = ret_ir,
                        promise_wrapper = pw,
                        doc = mann.doc,
                        loc = mloc,
                    }
                    count_emitted_decl(project, fs, mloc, 1)
                end

            elseif tag == "SetterSig" then
                local base_snake = mann.rename or ("set_" .. (make_snake(project, fs, js_name, mloc, false, "setter") or "prop"))
                local sp = member.param
                local s_type = resolve_type(fs, sp and sp.type_ann, "param", { self_sym = sym }, member_owner.ns_prefix)
                if not s_type then return end
                if (not sp or not sp.optional) and (s_type.has_undefined or s_type.explicit_undefined) then
                    add_diag(project, fs, mloc,
                        "setter '" .. js_name .. "' parameter includes 'undefined'; browser wire nil maps to JS null (use 'T | null')")
                    return
                end
                if declare_in_scope(project, fs, member_scope, base_snake, mloc, "setter") then
                    local set_pol = {}
                    if mann.own then set_pol.createOwn = true end
                    if mann.accessor then set_pol.accessor = true end
                    if s_type.kind == "wrapper" and s_type.sym.ann and s_type.sym.ann.nominal
                        and not s_type.nullable and not s_type.sym.has_derived_nominal then
                        set_pol.argBrands = { [0] = s_type.sym.ts_name }
                    end
                    if record_manifest then
                        local b = get_or_create_brand(fs, sym)
                        add_brand_rule(fs, b, is_static and "staticSet" or "set", js_name, set_pol, mloc)
                    end
                    out_list[#out_list + 1] = {
                        op = is_static and "static_set" or "set",
                        titan_name = base_snake,
                        js_name = js_name,
                        value_type = s_type,
                        doc = mann.doc,
                        loc = mloc,
                    }
                    count_emitted_decl(project, fs, mloc, 1)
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
                    local bucket = is_static and (is_async and "staticInvokeAsync" or "staticInvoke")
                        or (is_async and "invokeAsync" or "invoke")
                    add_brand_rule(fs, b, bucket, js_name, egress, mloc)
                end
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
                }
                count_emitted_decl(project, fs, mloc, 1)
            end
        end

        -- Lower every wrapper (`interface` or `declare class`) owned by `fs`.
        for _, sym in ipairs(fs.local_symbols) do
            if sym.role == "wrapper" and not sym.invalid then
                fs.needs_browser = true
                local brand = get_or_create_brand(fs, sym)
                local member_scope = naming.new_scope()
                local is_nominal = (sym.ann and sym.ann.nominal) == true
                local is_ctor = (brand.anchor_kind == "ctor")
                local has_ctor_decls = false
                local has_statics = false

                for _, m in ipairs(sym.decl.members or {}) do
                    if m.tag == "ConstructorSig" then has_ctor_decls = true end
                    if m.static then has_statics = true end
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
                local needs_ctor_binding = is_ctor and ((has_ctor_decls and not sym.abstract) or has_statics or #downcasts > 0)
                if needs_ctor_binding then
                    local cslug = sym.short_name:gsub("[^A-Za-z0-9_]", "_")
                    ctor_binding_key = "__dts_" .. fs.mod_id .. "_ctor_" .. cslug
                    if fs.generated_binding_keys[ctor_binding_key] then
                        ctor_binding_key = "__dts_" .. fs.mod_id .. "_ctor_" .. (sym.ts_name:gsub("[^A-Za-z0-9_]", "_"))
                    end
                    add_generated_binding(fs, ctor_binding_key, {
                        kind = "ctor",
                        anchor_ref = brand.anchor_ref,
                    })
                    fs.binding_caps[ctor_binding_key] = {
                        construct = true,
                    }
                end

                local constructors = {}
                local statics = {}
                local methods = {}

                -- Lower constructors (only for non-abstract `declare class`).
                for _, m in ipairs(sym.decl.members or {}) do
                    if m.tag == "ConstructorSig" then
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
                                constructors[#constructors + 1] = {
                                    titan_name = ctor_name,
                                    ctor_binding_key = ctor_binding_key,
                                    params_ir = lp,
                                    doc = mann.doc,
                                    loc = mloc,
                                }
                                count_emitted_decl(project, fs, mloc, 1)
                            end
                        end
                    end
                end

                -- Lower own members first (derived overrides take precedence over ancestor flattened members).
                for _, m in ipairs(sym.decl.members or {}) do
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
                        if m.tag ~= "ConstructorSig" and not m.static and m.access ~= "private" and m.access ~= "protected" then
                            if #methods >= lower.MAX_FLATTENED_MEMBERS_PER_TYPE then
                                add_diag(project, fs, sym.loc,
                                    "flattened member count on '" .. sym.ts_name .. "' exceeds maximum (" ..
                                    tostring(lower.MAX_FLATTENED_MEMBERS_PER_TYPE) .. ")")
                                break
                            end
                            -- Skip inherited member if derived already declared the same Titan name (covariant override).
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
                            elseif is_nominal and m.name and not FORBIDDEN_MEMBERS[m.name] then
                                -- Even when derived overrides in Titan, nominal brands need any non-conflicting
                                -- inherited JS rules flattened if derived didn't add them (handled when derived ran).
                            end
                        end
                    end
                end

                -- Decide whether this brand is emitted into JS `manifest.brands`.
                brand.emit_brand = is_nominal or is_ctor or brand.anchor_kind == "target" or brand.has_any_rules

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
                }
                count_emitted_decl(project, fs, sym.loc, 1 + #upcasts + #downcasts)
            end
        end

        -- Lower `declare const`/`var` roots and `declare function` custom bindings.
        for _, sym in ipairs(fs.decls_flat) do
            if sym.kind == "var" and not sym.invalid then
                fs.needs_browser = true
                local ann = sym.ann
                local fn_name = resolve_decl_name(project, fs, sym.short_name, ann, sym.loc, false, "root declaration")
                local t_ir = resolve_type(fs, sym.decl.type_ann, "return", { opaque = ann.opaque, caps = ann.caps }, sym.ns_prefix)
                if fn_name and t_ir and declare_in_scope(project, fs, fs.module_scope, fn_name, sym.loc, "root") then
                    -- Determine root resolution spec (`@titan-root`, namespace import, or default `roots.<name>`).
                    local root_spec = ann.root
                    if not root_spec then
                        if sym.ns_import_alias then
                            local imp = fs.js_import_by_spec[sym.ns_import_spec]
                            root_spec = {
                                mode = "import",
                                import_alias = sym.ns_import_alias,
                                js_alias = imp.alias,
                                specifier = sym.ns_import_spec,
                                segments = { sym.short_name },
                                label = sym.ns_import_alias .. "." .. sym.short_name,
                            }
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
                        root_spec.js_alias = imp.alias
                    end

                    if root_spec then
                        if root_spec.mode == "roots" or root_spec.mode == "global" then
                            fs.requested_roots[root_spec.label] = true
                        end
                        local slug = sym.short_name:gsub("[^A-Za-z0-9_]", "_")
                        local qual_slug = sym.ts_name:gsub("[^A-Za-z0-9_]", "_")

                        if t_ir.kind == "wrapper" or t_ir.kind == "raw_handle" or t_ir.kind == "opaque_handle" or t_ir.kind == "promise" then
                            local pw = nil
                            if t_ir.kind == "promise" then
                                if not (ann.caps and ann.caps.await) then
                                    add_diag(project, fs, sym.loc,
                                        "Promise root '" .. sym.short_name .. "' requires /** @titan-caps await */")
                                    pw = false
                                else
                                    pw = intern_promise_wrapper(fs, t_ir.inner, sym.loc)
                                end
                            end
                            if pw ~= false then
                                local bkey = "__dts_" .. fs.mod_id .. "_root_" .. slug
                                if fs.generated_binding_keys[bkey] then
                                    bkey = "__dts_" .. fs.mod_id .. "_root_" .. qual_slug
                                end
                                add_generated_binding(fs, bkey, {
                                    kind = "root",
                                    root_spec = root_spec,
                                    expect_object = true, -- anti-ambient-function guard (W2-D6)!
                                })
                                local bcap = {}
                                if ann.caps then bcap.caps = copy_caps_sorted(ann.caps) end
                                if t_ir.kind == "wrapper" and t_ir.sym.ann and t_ir.sym.ann.nominal then
                                    bcap.nominalBrand = t_ir.sym.ts_name
                                end
                                if pw and t_ir.inner.kind == "wrapper" and t_ir.inner.sym.ann and t_ir.inner.sym.ann.nominal then
                                    bcap.awaitPolicy = { resultBrand = t_ir.inner.sym.ts_name }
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
                                }
                                count_emitted_decl(project, fs, sym.loc, 1)
                            end
                        else
                            -- W2-D4: Scalar / bytes root -> 0-arg JS getter binding `() => <expr>` invoked via `getter:call()`!
                            -- NEVER cache `Uint8Array` (`bytes`) even for `declare const`; cache ONLY immutable JS primitive `const`s!
                            local bkey = "__dts_" .. fs.mod_id .. "_val_" .. slug
                            if fs.generated_binding_keys[bkey] then
                                bkey = "__dts_" .. fs.mod_id .. "_val_" .. qual_slug
                            end
                            add_generated_binding(fs, bkey, {
                                kind = "getter",
                                root_spec = root_spec,
                                expect_object = false,
                            })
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
                            }
                            count_emitted_decl(project, fs, sym.loc, 1)
                        end
                    end
                end

            elseif sym.kind == "function" and not sym.invalid then
                fs.needs_browser = true
                local ann = sym.ann
                local fn_name = resolve_decl_name(project, fs, sym.short_name, ann, sym.loc, false, "function")
                local ret_ir = resolve_type(fs, sym.decl.return_type, "return", { opaque = ann.opaque, callable_return = ann.callable_return, caps = ann.caps }, sym.ns_prefix)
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
                                -- Namespace-imported JS function: generate a direct binding for `__dts_imp_N.<fn>`.
                                local imp = fs.js_import_by_spec[sym.ns_import_spec]
                                local fslug = sym.short_name:gsub("[^A-Za-z0-9_]", "_")
                                binding_key = "__dts_" .. fs.mod_id .. "_fn_" .. fslug
                                if fs.generated_binding_keys[binding_key] then
                                    binding_key = "__dts_" .. fs.mod_id .. "_fn_" .. (sym.ts_name:gsub("[^A-Za-z0-9_]", "_"))
                                end
                                add_generated_binding(fs, binding_key, {
                                    kind = "ns_fn",
                                    js_alias = imp.alias,
                                    specifier = sym.ns_import_spec,
                                    member = sym.short_name,
                                })
                            else
                                binding_key = ann.binding or sym.short_name
                                if binding_key:sub(1, 6) == "titan:" then
                                    add_diag(project, fs, sym.loc,
                                        "binding key '" .. binding_key .. "' uses reserved 'titan:' prefix")
                                else
                                    fs.required_custom_bindings[binding_key] = true
                                end
                            end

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

                            fs.custom_functions[#fs.custom_functions + 1] = {
                                titan_name = fn_name,
                                binding_key = binding_key,
                                params_ir = lp,
                                return_type = is_async and ret_ir.inner or ret_ir,
                                is_async = is_async,
                                doc = ann.doc,
                                loc = sym.loc,
                            }
                            count_emitted_decl(project, fs, sym.loc, 1)
                        end
                    end
                end
            end
        end

        -- Register all collected `@titan-sync` factory functions in module_scope (collision-checked!).
        local valid_factories = {}
        for _, fac in ipairs(fs.sync_factory_names) do
            if fac.pre_reserved then
                valid_factories[#valid_factories + 1] = fac
                count_emitted_decl(project, fs, fac.loc, 1)
            elseif declare_in_scope(project, fs, fs.module_scope, fac.name, fac.loc, "synthesized callback factory") then
                valid_factories[#valid_factories + 1] = fac
                count_emitted_decl(project, fs, fac.loc, 1)
            end
        end
        fs.sync_factories = valid_factories

        -- Finalize sorted cross-file external Titan imports (`__dts_mod_1`, `__dts_mod_2`, ...).
        local ext_list = sorted_keys(fs.ext_mods)
        for idx, modname in ipairs(ext_list) do
            local alias = "__dts_mod_" .. tostring(idx)
            fs.ext_mod_alias[modname] = alias
            fs.ext_imports[idx] = { alias = alias, modname = modname }
        end
    end

    -- Pass 4.5: Cross-file combined-manifest safety (conflicting custom binding policies/modes & duplicate brand IDs).
    do
        local seen_custom = {}
        local seen_brands = {}
        for _, fs in ipairs(project.files) do
            if not fs.has_errors then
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

    -- Pass 5: Cross-file dependency cycle detection & transitive failure propagation (`W2-D9`).
    do
        local visited = {}
        local on_stack = {}
        local stack_list = {}
        local function dfs_mod(fs)
            visited[fs] = true
            on_stack[fs] = true
            stack_list[#stack_list + 1] = fs
            for _, ext in ipairs(fs.ext_imports) do
                local dep = project.file_by_mod[ext.modname]
                if dep then
                    if on_stack[dep] then
                        add_diag(project, fs, { file = fs.path, line = 1, col = 1 },
                            "circular cross-file type dependency between '" .. fs.path .. "' and '" .. dep.path ..
                            "'; combine mutually dependent interfaces into one .d.ts file")
                        dep.has_errors = true
                        fs.has_errors = true
                    elseif not visited[dep] then
                        dfs_mod(dep)
                    end
                end
            end
            stack_list[#stack_list] = nil
            on_stack[fs] = false
        end
        for _, fs in ipairs(project.files) do
            if not visited[fs] then
                dfs_mod(fs)
            end
        end

        -- Propagate failure transitively to dependents (keeping unrelated healthy modules ok!).
        local changed = true
        while changed do
            changed = false
            for _, fs in ipairs(project.files) do
                if not fs.has_errors then
                    for _, ext in ipairs(fs.ext_imports) do
                        local dep = project.file_by_mod[ext.modname]
                        if dep and dep.has_errors then
                            add_diag(project, fs, { file = fs.path, line = 1, col = 1 },
                                "depends on '" .. dep.path .. "', which failed to compile")
                            changed = true
                            break
                        end
                    end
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
                if b.anchor_ref.kind == "global" or b.anchor_ref.kind == "root" then
                    all_self_contained = false
                end
            end
        end
        for _, gb in ipairs(fs.generated_bindings) do
            if gb.spec.kind == "root" or gb.spec.kind == "getter" then
                if gb.spec.root_spec.mode == "roots" or gb.spec.root_spec.mode == "global" then
                    all_self_contained = false
                end
            elseif gb.spec.kind == "ctor" and gb.spec.anchor_ref.kind == "global" then
                all_self_contained = false
            end
        end

        local req_imports = {}
        for _, imp in ipairs(fs.js_imports) do
            req_imports[#req_imports + 1] = imp.specifier
        end

        local deps = {}
        for _, ext in ipairs(fs.ext_imports) do
            deps[#deps + 1] = ext.modname
        end

        -- Check if `browser` or `async` collides with top-level user symbols (guard against shadowing!).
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
