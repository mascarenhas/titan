-- Pure-Lua public entry for Titan's offline `.d.ts` browser bindgen.
-- Zero host I/O, zero `lfs`, zero `argparse` — shared identically by
-- `scripts/titan-dts-gen` (CLI), `titan-compiler/playground.lua` (`titanc.wasm`),
-- and tests.

local parser = require "titan-compiler.dts.parser"
local lower = require "titan-compiler.dts.lower"
local emit_titan = require "titan-compiler.dts.emit_titan"
local emit_js = require "titan-compiler.dts.emit_js"

local dts = {}

dts.GENERATOR_TITAN_SENTINEL = emit_titan.SENTINEL
dts.GENERATOR_JS_SENTINEL = emit_js.SENTINEL

dts.MAX_PROJECT_BYTES = 4 * 1024 * 1024
dts.MAX_FILE_BYTES = 4 * 1024 * 1024
dts.MAX_TOKENS = 500000
dts.MAX_AST_NODES = 250000
dts.MAX_DIAGNOSTICS = 64
dts.MAX_NESTING_DEPTH = 64
dts.MAX_INHERITANCE_DEPTH = lower.MAX_INHERITANCE_DEPTH
dts.MAX_FLATTENED_MEMBERS_PER_TYPE = lower.MAX_FLATTENED_MEMBERS_PER_TYPE
dts.MAX_TOTAL_EMITTED_DECLS = lower.MAX_TOTAL_EMITTED_DECLS
dts.MAX_OUTPUT_BYTES = 8 * 1024 * 1024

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

local function first_line(content)
    if type(content) ~= "string" then return nil end
    local line = content:match("^([^\n]*)")
    if not line then return nil end
    return (line:gsub("\r$", ""))
end

function dts.is_generator_owned_titan(content)
    local line1 = first_line(content)
    if not line1 then return false end
    local s = dts.GENERATOR_TITAN_SENTINEL
    return line1:sub(1, #s) == s
end

function dts.is_generator_owned_js(content)
    local line1 = first_line(content)
    if not line1 then return false end
    local s = dts.GENERATOR_JS_SENTINEL
    return line1:sub(1, #s) == s
end

function dts.format_diagnostic(diag)
    if type(diag) ~= "table" then return tostring(diag) end
    return string.format("%s:%d:%d: %s",
        tostring(diag.path or "<unknown>"),
        tonumber(diag.line) or 1,
        tonumber(diag.col) or 1,
        tostring(diag.message or ""))
end

function dts.parse_file(filename, source, budget)
    return parser.parse(filename, source, budget)
end

-- Validate a POSIX-normalized relative project path (no NUL, `\`, leading `/`, `//`, trailing `/`, `.`, `..`).
local function validate_rel_path(p)
    if type(p) ~= "string" or p == "" then
        return nil, "path must be a non-empty string"
    end
    if p:find("\0", 1, true) then
        return nil, "path contains NUL byte"
    end
    if p:find("\\", 1, true) then
        return nil, "path must use POSIX '/' separators"
    end
    if p:sub(1, 1) == "/" or p:sub(-1) == "/" or p:find("//", 1, true) then
        return nil, "path must be a normalized relative path without leading, trailing, or duplicate '/'"
    end
    for seg in p:gmatch("[^/]+") do
        if seg == "." or seg == ".." then
            return nil, "path cannot contain '.' or '..' segments"
        end
    end
    return p
end

local RESERVED_TARGET_LABELS = {
    windows = true, darwin = true, linux = true, browser = true, native = true,
}

local function classify_target_label(basename)
    local stem = basename:match("^(.*)%.titan$")
    if not stem then return nil end
    local base, label = stem:match("^(.+)%.([^.]+)$")
    if not label or not RESERVED_TARGET_LABELS[label:lower()] then return basename end
    if label ~= label:lower() then
        return nil, nil, "mis-cased target label in source '" .. basename .. "'"
    end
    local previous_base, previous = base:match("^(.+)%.([^.]+)$")
    if previous_base and RESERVED_TARGET_LABELS[previous:lower()] then
        return nil, nil, "stacked target labels in source '" .. basename .. "'"
    end
    return base .. ".titan", label
end

local function valid_module_name(modname)
    if type(modname) ~= "string" or modname == "" then return false end
    local components = {}
    for component in modname:gmatch("[^.]+") do
        components[#components + 1] = component
    end
    if #components == 0 or table.concat(components, ".") ~= modname then return false end
    for _, component in ipairs(components) do
        if not component:match("^[A-Za-z_][A-Za-z0-9_-]*$") then return false end
    end
    return #components == 1 or components[#components] ~= "titan"
end

-- Derive the canonical generated `.browser.titan`, `.bindings.mjs`, and Titan
-- module name for one relative `.d.ts` path. Shared by `titan-dts-gen`,
-- `playground.lua`, and language-server integrations (`vscode-titan`).
function dts.output_paths_for(raw_path, opts)
    local ok_path, perr = validate_rel_path(raw_path)
    if not ok_path then
        return nil, "invalid declaration file path '" .. tostring(raw_path or "<input>") .. "': " .. tostring(perr)
    end
    if not raw_path:match("%.d%.ts$") then
        return nil, "expected a '.d.ts' declaration file, got '" .. raw_path .. "'"
    end
    local stem = raw_path:sub(1, -6)
    local dir, basename = stem:match("^(.-)([^/]+)$")
    if not basename or basename == "" then
        return nil, "declaration file '" .. raw_path .. "' has empty module stem"
    end
    local _, target_label, sel_err = classify_target_label(basename .. ".titan")
    if sel_err then
        return nil, "declaration file '" .. raw_path .. "': " .. tostring(sel_err)
    elseif target_label ~= nil then
        return nil, "declaration file '" .. raw_path .. "' cannot use reserved target suffix '." .. target_label .. "'"
    end
    local modname = (opts and opts.module_override) or (dir .. basename):gsub("/", ".")
    if not valid_module_name(modname) then
        return nil, "derived module name '" .. tostring(modname) .. "' is not a valid portable Titan module name"
    elseif modname == "titan" or modname:match("^titan%.") then
        return nil, "module name '" .. modname .. "' uses reserved stdlib prefix 'titan'"
    end
    local mod_slash = modname:gsub("%.", "/")
    local no_js = opts and opts.no_js == true
    return {
        path = raw_path,
        modname = modname,
        mod_slash = mod_slash,
        titan = mod_slash .. ".browser.titan",
        bindings = not no_js and (mod_slash .. ".bindings.mjs") or nil,
    }
end

-- Parse a structured `@dts_origin` LDoc tag value emitted into generated
-- `.browser.titan` modules: `<relpath>:<line>:<col>[:<end_col>]`.
function dts.parse_origin_tag(value)
    if type(value) ~= "string" then return nil end
    local trimmed = value:match("^%s*(.-)%s*$")
    if not trimmed or trimmed == "" then return nil end
    local path, line_s, col_s, end_col_s = trimmed:match("^(.+):(%d+):(%d+):(%d+)$")
    if not path then
        path, line_s, col_s = trimmed:match("^(.+):(%d+):(%d+)$")
    end
    if not path then return nil end
    if path:find("\0", 1, true) or path:find("\\", 1, true) or path:sub(1, 1) == "/" or path:sub(-1) == "/" or path:find("//", 1, true) then
        return nil
    end
    local line = math.tointeger(line_s)
    local col = math.tointeger(col_s)
    local end_col = end_col_s and math.tointeger(end_col_s) or nil
    if not line or line < 1 or not col or col < 1 then return nil end
    if end_col and end_col < col then return nil end
    return {
        path = path,
        line = line,
        col = col,
        end_col = end_col,
    }
end

local function sort_diagnostics(list)
    table.sort(list, function(a, b)
        if a.path ~= b.path then return a.path < b.path end
        if a.line ~= b.line then return a.line < b.line end
        if a.col ~= b.col then return a.col < b.col end
        return a.message < b.message
    end)
end

local function push_diag(list, seen, path, line, col, message, max_diags)
    local d = {
        path = path or "<project>",
        line = line or 1,
        col = col or 1,
        severity = "error",
        message = message,
    }
    local k = d.path .. ":" .. tostring(d.line) .. ":" .. tostring(d.col) .. ":" .. d.message
    if not seen[k] then
        seen[k] = true
        if not max_diags or #list < max_diags then
            list[#list + 1] = d
        end
    end
end

-- Shared transactional streaming budgeted output sink (`W2-C2`).
-- Charges every fragment/line before allocation/retention, supports multi-stream files
-- (e.g. header + body sharing one live counter), and exposes monotonic work/cost counters.
function dts.new_output_sink(max_bytes)
    local sink = {
        max_bytes = max_bytes or dts.MAX_OUTPUT_BYTES,
        used = 0,
        in_flight = 0,
        charged = 0,
        write_ops = 0,
        exceeded = false,
    }
    function sink:remaining()
        if sink.exceeded then return 0 end
        local rem = sink.max_bytes - sink.used - sink.in_flight
        return rem > 0 and rem or 0
    end
    function sink:begin_file()
        sink.in_flight = 0
        local all_streams = {}
        local tx = {}
        local function make_stream()
            local chunks = {}
            local n = 0
            local st = {}
            function st:remaining()
                return sink:remaining()
            end
            function st:abort()
                chunks = nil
                n = 0
            end
            function st:exceed()
                sink.exceeded = true
                tx:abort()
                return false
            end
            function st:write(s)
                if sink.exceeded or not chunks then return false end
                local len = #s
                if len == 0 then return true end
                if sink.used + sink.in_flight + len > sink.max_bytes then
                    sink.exceeded = true
                    tx:abort()
                    return false
                end
                sink.in_flight = sink.in_flight + len
                sink.charged = sink.charged + len
                sink.write_ops = sink.write_ops + 1
                n = n + 1
                chunks[n] = s
                return true
            end
            function st:line(s)
                if sink.exceeded or not chunks then return false end
                local len = #s + 1
                if sink.used + sink.in_flight + len > sink.max_bytes then
                    sink.exceeded = true
                    tx:abort()
                    return false
                end
                sink.in_flight = sink.in_flight + len
                sink.charged = sink.charged + len
                sink.write_ops = sink.write_ops + 1
                if #s > 0 then
                    n = n + 1
                    chunks[n] = s
                end
                n = n + 1
                chunks[n] = "\n"
                return true
            end
            -- `#127` escape-expansion guard: measure exact escaped byte length BEFORE allocating
            -- the escaped string so escape-heavy strings exceeding remaining budget abort cleanly!
            function st:write_escaped(raw, escaped_len_fn, escape_fn)
                if sink.exceeded or not chunks then return false end
                local elen = escaped_len_fn(raw)
                if sink.used + sink.in_flight + elen > sink.max_bytes then
                    sink.exceeded = true
                    tx:abort()
                    return false
                end
                local encoded = escape_fn(raw)
                if #encoded == 0 then return true end
                if sink.used + sink.in_flight + #encoded > sink.max_bytes then
                    sink.exceeded = true
                    tx:abort()
                    return false
                end
                sink.in_flight = sink.in_flight + #encoded
                sink.charged = sink.charged + #encoded
                sink.write_ops = sink.write_ops + 1
                n = n + 1
                chunks[n] = encoded
                return true
            end
            function st:_chunks()
                return chunks, n
            end
            all_streams[#all_streams + 1] = st
            return st
        end
        local primary = make_stream()
        function tx:stream()
            return make_stream()
        end
        function tx:remaining()
            return sink:remaining()
        end
        function tx:write(s)
            return primary:write(s)
        end
        function tx:line(s)
            return primary:line(s)
        end
        function tx:write_escaped(raw, escaped_len_fn, escape_fn)
            return primary:write_escaped(raw, escaped_len_fn, escape_fn)
        end
        function tx:abort()
            for i = 1, #all_streams do
                all_streams[i]:abort()
            end
            sink.in_flight = 0
        end
        function tx:finish(...)
            if sink.exceeded then
                tx:abort()
                return nil
            end
            local argc = select("#", ...)
            local text
            if argc == 0 then
                local c = primary:_chunks()
                if not c then tx:abort(); return nil end
                text = table.concat(c)
            elseif argc == 1 then
                local s1 = select(1, ...)
                local c = s1:_chunks()
                if not c then tx:abort(); return nil end
                text = table.concat(c)
            else
                local merged = {}
                local mn = 0
                for i = 1, argc do
                    local si = select(i, ...)
                    local c, cn = si:_chunks()
                    if not c then tx:abort(); return nil end
                    for j = 1, cn do
                        mn = mn + 1
                        merged[mn] = c[j]
                    end
                end
                text = table.concat(merged)
            end
            local committed = sink.in_flight
            tx:abort()
            sink.used = sink.used + committed
            return text
        end
        return tx
    end
    return sink
end

-- Detect if a logical module slash-path (`a/a`, `x/y/y`) has Titan folder-main shape.
-- Returns the owned folder directory path (`a`, `x/y`) or nil.
local function folder_main_dir(mod_slash)
    local dir, leaf = mod_slash:match("^(.*)/([^/]+)$")
    if not dir or dir == "" then return nil end
    local dir_leaf = dir:match("([^/]+)$")
    if dir_leaf and leaf:lower() == dir_leaf:lower() then
        return dir
    end
    return nil
end

-- Canonical identity, spelling, shadowing, and collision planner (`Rev 4 §1.3 & §4.1`).
-- Shared identically by `scripts/titan-dts-gen` and `titan-compiler/playground.lua`.
function dts.plan_project(inputs, existing_files, options)
    options = options or {}
    local no_js = options.no_js == true
    local combined_bindings = options.combined_bindings
    local diagnostics = {}
    local diag_seen = {}

    if type(inputs) ~= "table" then
        push_diag(diagnostics, diag_seen, "<project>", 1, 1, "inputs must be an array of { path, source } entries")
        return { entries = {}, combined_bindings_path = nil, diagnostics = diagnostics }
    end

    -- Copy and sort inputs bytewise by path for deterministic diagnostics & output ordering.
    local ordered = {}
    for i, item in ipairs(inputs) do
        if type(item) ~= "table" then
            push_diag(diagnostics, diag_seen, "<project>", 1, 1, "input entry #" .. tostring(i) .. " must be a table")
        else
            ordered[#ordered + 1] = item
        end
    end
    table.sort(ordered, function(a, b)
        return tostring(a.path or "") < tostring(b.path or "")
    end)

    -- Validate `--combined-bindings` path spelling if provided.
    local combined_norm = nil
    if combined_bindings ~= nil then
        local ok_cb, cb_err = validate_rel_path(combined_bindings)
        if not ok_cb then
            push_diag(diagnostics, diag_seen, tostring(combined_bindings), 1, 1,
                "invalid combined bindings path '" .. tostring(combined_bindings) .. "': " .. tostring(cb_err))
        else
            combined_norm = ok_cb
        end
    end

    local entries = {}
    local seen_input_ci = {}
    local seen_mod_ci = {}
    local seen_titan_ci = {}
    local seen_js_ci = {}
    local exact_dest_ci = {}

    if combined_norm and not no_js then
        exact_dest_ci[combined_norm:lower()] = { kind = "combined", path = combined_norm }
    end

    -- Pass 1: Validate each input path, target suffix, portable module name, and pairwise collisions.
    for _, item in ipairs(ordered) do
        local raw_path = item.path
        local ok_path, perr = validate_rel_path(raw_path)
        if not ok_path then
            push_diag(diagnostics, diag_seen, tostring(raw_path or "<input>"), 1, 1,
                "invalid declaration file path '" .. tostring(raw_path) .. "': " .. tostring(perr))
        elseif not raw_path:match("%.d%.ts$") then
            push_diag(diagnostics, diag_seen, raw_path, 1, 1,
                "expected a '.d.ts' declaration file, got '" .. raw_path .. "'")
        else
            local path_ci = raw_path:lower()
            if seen_input_ci[path_ci] then
                push_diag(diagnostics, diag_seen, raw_path, 1, 1,
                    "declaration file '" .. raw_path .. "' collides with '" .. seen_input_ci[path_ci] .. "'")
            else
                seen_input_ci[path_ci] = raw_path
                local stem = raw_path:sub(1, -6)
                local dir, basename = stem:match("^(.-)([^/]+)$")
                if not basename or basename == "" then
                    push_diag(diagnostics, diag_seen, raw_path, 1, 1,
                        "declaration file '" .. raw_path .. "' has empty module stem")
                else
                    -- Check reserved target-suffix collisions (`W2-D8`).
                    local _, target_label, sel_err = classify_target_label(basename .. ".titan")
                    if sel_err then
                        push_diag(diagnostics, diag_seen, raw_path, 1, 1,
                            "declaration file '" .. raw_path .. "': " .. tostring(sel_err))
                    elseif target_label ~= nil then
                        push_diag(diagnostics, diag_seen, raw_path, 1, 1,
                            "declaration file '" .. raw_path .. "' cannot use reserved target suffix '." .. target_label .. "'")
                    else
                        local modname
                        local mod_ok = true
                        if item.module_override ~= nil then
                            if #ordered > 1 then
                                push_diag(diagnostics, diag_seen, raw_path, 1, 1,
                                    "--module override is only allowed with a single .d.ts input")
                                mod_ok = false
                            else
                                modname = item.module_override
                            end
                        else
                            modname = (dir .. basename):gsub("/", ".")
                        end

                        if mod_ok then
                            if not valid_module_name(modname) then
                                push_diag(diagnostics, diag_seen, raw_path, 1, 1,
                                    "derived module name '" .. tostring(modname) .. "' is not a valid portable Titan module name")
                            elseif modname == "titan" or modname:match("^titan%.") then
                                push_diag(diagnostics, diag_seen, raw_path, 1, 1,
                                    "module name '" .. modname .. "' uses reserved stdlib prefix 'titan'")
                            else
                                local mod_slash = modname:gsub("%.", "/")
                                local titan_path = mod_slash .. ".browser.titan"
                                local js_path = nil
                                if not no_js then
                                    js_path = mod_slash .. ".bindings.mjs"
                                end
                                local mod_ci = modname:lower()
                                local titan_ci = titan_path:lower()
                                local js_ci = js_path and js_path:lower() or nil
                                local ok_entry = true
                                if seen_mod_ci[mod_ci] then
                                    push_diag(diagnostics, diag_seen, raw_path, 1, 1,
                                        "declaration file '" .. raw_path .. "' maps to duplicate module '" .. modname ..
                                        "' (already mapped by '" .. seen_mod_ci[mod_ci] .. "')")
                                    ok_entry = false
                                elseif seen_titan_ci[titan_ci] then
                                    push_diag(diagnostics, diag_seen, raw_path, 1, 1,
                                        "generated Titan path '" .. titan_path .. "' collides with '" .. seen_titan_ci[titan_ci] .. "'")
                                    ok_entry = false
                                elseif js_ci and seen_js_ci[js_ci] then
                                    push_diag(diagnostics, diag_seen, raw_path, 1, 1,
                                        "generated bindings path '" .. js_path .. "' collides with '" .. seen_js_ci[js_ci] .. "'")
                                    ok_entry = false
                                end

                                if ok_entry and combined_norm and not no_js then
                                    local cb_ci = combined_norm:lower()
                                    if cb_ci == path_ci or cb_ci == titan_ci or (js_ci and cb_ci == js_ci) then
                                        push_diag(diagnostics, diag_seen, raw_path, 1, 1,
                                            "combined bindings output '" .. combined_norm .. "' collides with '" ..
                                            (cb_ci == path_ci and raw_path or (cb_ci == titan_ci and titan_path or js_path)) .. "'")
                                        ok_entry = false
                                    end
                                end

                                if ok_entry then
                                    seen_mod_ci[mod_ci] = raw_path
                                    seen_titan_ci[titan_ci] = raw_path
                                    exact_dest_ci[titan_ci] = { kind = "titan", path = titan_path, entry_path = raw_path }
                                    if js_ci then
                                        seen_js_ci[js_ci] = raw_path
                                        exact_dest_ci[js_ci] = { kind = "js", path = js_path, entry_path = raw_path }
                                    end
                                    entries[#entries + 1] = {
                                        path = raw_path,
                                        modname = modname,
                                        mod_slash = mod_slash,
                                        titan_path = titan_path,
                                        js_path = js_path,
                                        source = item.source,
                                    }
                                end
                            end
                        end
                    end
                end
            end
        end
    end

    -- Pass 2: Check folder-main ownership & generated-vs-generated collisions (`W2-C8`).
    -- Titan treats `<dir>/<leaf>.browser.titan` (e.g. `a/a.browser.titan`) as the folder main
    -- for logical module `<dir>` (`a`), making the advertised `a.a` identity unimportable even
    -- when `a/a.d.ts` is the only planned file, shadowing flat `a.browser.titan`, and claiming
    -- sibling `a/*.browser.titan` files as folder contributors rather than submodules.
    if #entries > 0 then
        local gen_by_stem_ci = {}
        local gen_folder_mains = {} -- [dir_ci] = entry
        for _, e in ipairs(entries) do
            gen_by_stem_ci[e.mod_slash:lower()] = e
            local fdir = folder_main_dir(e.mod_slash)
            if fdir then
                gen_folder_mains[fdir:lower()] = { entry = e, dir = fdir }
            end
        end
        local bad_entries = {}
        for fdir_ci, info in pairs(gen_folder_mains) do
            local fentry = info.entry
            local flat = gen_by_stem_ci[fdir_ci]
            if flat and flat ~= fentry then
                local msg = "declaration file '" .. fentry.path .. "' (" .. fentry.titan_path ..
                    ") creates Titan folder main for module '" .. info.dir:gsub("/", ".") ..
                    "', colliding with flat module '" .. flat.path .. "' (" .. flat.titan_path .. ")"
                push_diag(diagnostics, diag_seen, fentry.path, 1, 1, msg)
                push_diag(diagnostics, diag_seen, flat.path, 1, 1, msg)
                bad_entries[fentry] = true
                bad_entries[flat] = true
            end
        end
        for _, e in ipairs(entries) do
            local parent_prefix = e.mod_slash:match("^(.*)/[^/]+$")
            while parent_prefix and parent_prefix ~= "" do
                local info = gen_folder_mains[parent_prefix:lower()]
                if info and info.entry ~= e then
                    local msg = "declaration file '" .. e.path .. "' (" .. e.titan_path ..
                        ") sits inside generated folder module '" .. parent_prefix .. "/' owned by '" .. info.entry.path .. "'"
                    push_diag(diagnostics, diag_seen, e.path, 1, 1, msg)
                    push_diag(diagnostics, diag_seen, info.entry.path, 1, 1, msg)
                    bad_entries[e] = true
                    bad_entries[info.entry] = true
                    break
                end
                parent_prefix = parent_prefix:match("^(.*)/[^/]+$")
            end
        end
        -- Unconditionally reject any remaining folder-main entry (including standalone `a/a.d.ts`, `W2-C8`)!
        for _, fdir_ci in ipairs(sorted_keys(gen_folder_mains)) do
            local info = gen_folder_mains[fdir_ci]
            local fentry = info.entry
            if not bad_entries[fentry] then
                local owner_mod = info.dir:gsub("/", ".")
                push_diag(diagnostics, diag_seen, fentry.path, 1, 1,
                    "declaration file '" .. fentry.path .. "' would emit '" .. fentry.titan_path ..
                    "', which Titan treats as folder module '" .. owner_mod .. "' rather than '" .. fentry.modname ..
                    "'; rename the file or pass --module " .. owner_mod)
                bad_entries[fentry] = true
            end
        end
        if next(bad_entries) ~= nil then
            local kept = {}
            for _, e in ipairs(entries) do
                if not bad_entries[e] then
                    kept[#kept + 1] = e
                else
                    exact_dest_ci[e.titan_path:lower()] = nil
                    if e.js_path then exact_dest_ci[e.js_path:lower()] = nil end
                end
            end
            entries = kept
        end
    end

    -- Pass 3: Check `existing_files` (`"user"` vs `"generated"`, `W2-D8` / `W2-C2` / `W2-C8`).
    -- Pre-index all user files in a single O(U) pass so checking each entry is O(depth), never O(E * U).
    if type(existing_files) == "table" then
        local user_exact_ci = {}          -- [path_ci] = smallest path
        local user_dir_entry_ci = {}      -- [dir_ci] = smallest path inside `dir/`
        local user_titan_stem_ci = {}     -- [logical_stem_ci] = smallest `.titan` path
        local user_titan_folder_mains = {} -- [dir_ci] = smallest folder-main `.titan` path

        local function put_min(map, key, val)
            local prev = map[key]
            if prev == nil or val < prev then
                map[key] = val
            end
        end

        for raw_u, tag in pairs(existing_files) do
            if type(raw_u) == "string" and raw_u ~= "" then
                local u = raw_u:gsub("\\", "/"):gsub("^%./", "")
                local u_ci = u:lower()
                -- ONLY an exact planned destination explicitly tagged `"generated"` is exempt!
                local is_owned_dest = (tag == "generated") and (exact_dest_ci[u_ci] ~= nil)
                if not is_owned_dest then
                    put_min(user_exact_ci, u_ci, u)
                    -- Index every ancestor directory prefix of `u`.
                    local p = u_ci:match("^(.*)/[^/]+$")
                    while p and p ~= "" do
                        put_min(user_dir_entry_ci, p, u)
                        p = p:match("^(.*)/[^/]+$")
                    end
                    if u:match("%.titan$") then
                        local udir, ubase = u:match("^(.-)([^/]+)$")
                        local logical = classify_target_label(ubase) or ubase
                        local uleaf = logical:gsub("%.titan$", "")
                        local ustem_ci = (udir .. uleaf):lower()
                        put_min(user_titan_stem_ci, ustem_ci, u)
                        if udir and udir ~= "" then
                            local dir_no_slash = udir:sub(1, -2)
                            local folder_leaf = dir_no_slash:match("([^/]+)$")
                            if folder_leaf and uleaf:lower() == folder_leaf:lower() then
                                put_min(user_titan_folder_mains, dir_no_slash:lower(), u)
                            end
                        end
                    end
                end
            end
        end

        -- Check combined_bindings against user files in O(1).
        if combined_norm and not no_js then
            local hit = user_exact_ci[combined_norm:lower()]
            if hit then
                push_diag(diagnostics, diag_seen, combined_norm, 1, 1,
                    "combined bindings output '" .. combined_norm .. "' collides with existing non-generated file '" .. hit .. "'")
            end
        end

        -- Check each planned entry in O(depth) against pre-indexed user tables.
        local valid_entries = {}
        for _, e in ipairs(entries) do
            local e_ok = true
            local titan_ci = e.titan_path:lower()
            local js_ci = e.js_path and e.js_path:lower() or nil
            local stem_ci = e.mod_slash:lower()

            -- Check if `e` sits inside an existing user folder module (`a/`).
            local parent_prefix = e.mod_slash:match("^(.*)/[^/]+$")
            while parent_prefix and parent_prefix ~= "" do
                local fm = user_titan_folder_mains[parent_prefix:lower()]
                if fm then
                    push_diag(diagnostics, diag_seen, e.path, 1, 1,
                        "declaration file '" .. e.path .. "' (module '" .. e.modname ..
                        "') sits inside existing folder module '" .. parent_prefix .. "/' ('" .. fm .. "')")
                    e_ok = false
                    break
                end
                parent_prefix = parent_prefix:match("^(.*)/[^/]+$")
            end

            local hit_titan = user_exact_ci[titan_ci]
            if hit_titan then
                push_diag(diagnostics, diag_seen, e.path, 1, 1,
                    "declaration file '" .. e.path .. "' refuses to overwrite non-generated file '" .. hit_titan .. "'")
                e_ok = false
            end
            if js_ci then
                local hit_js = user_exact_ci[js_ci]
                if hit_js then
                    push_diag(diagnostics, diag_seen, e.path, 1, 1,
                        "declaration file '" .. e.path .. "' refuses to overwrite non-generated bindings file '" .. hit_js .. "'")
                    e_ok = false
                end
            end
            local hit_dir = user_dir_entry_ci[stem_ci]
            if hit_dir then
                push_diag(diagnostics, diag_seen, e.path, 1, 1,
                    "declaration file '" .. e.path .. "' (module '" .. e.modname ..
                    "') collides with existing directory/folder entry '" .. hit_dir .. "'")
                e_ok = false
            end
            local hit_stem = user_titan_stem_ci[stem_ci]
            if hit_stem and hit_stem:lower() ~= titan_ci then
                push_diag(diagnostics, diag_seen, e.path, 1, 1,
                    "declaration file '" .. e.path .. "' (module '" .. e.modname ..
                    "') collides with existing Titan source '" .. hit_stem .. "'")
                e_ok = false
            end
            -- If `e` has folder-main shape (`a/a.d.ts`), check against existing flat `a.titan` or `a/*` files!
            local fdir = folder_main_dir(e.mod_slash)
            if fdir then
                local fdir_ci = fdir:lower()
                local hit_flat = user_titan_stem_ci[fdir_ci]
                if hit_flat then
                    push_diag(diagnostics, diag_seen, e.path, 1, 1,
                        "declaration file '" .. e.path .. "' (" .. e.titan_path ..
                        ") creates Titan folder main for '" .. fdir:gsub("/", ".") ..
                        "', colliding with existing Titan source '" .. hit_flat .. "'")
                    e_ok = false
                end
                local hit_contrib = user_dir_entry_ci[fdir_ci]
                if hit_contrib then
                    push_diag(diagnostics, diag_seen, e.path, 1, 1,
                        "declaration file '" .. e.path .. "' (" .. e.titan_path ..
                        ") creates Titan folder main for '" .. fdir:gsub("/", ".") ..
                        "', colliding with existing file '" .. hit_contrib .. "'")
                    e_ok = false
                end
            end

            if e_ok then
                valid_entries[#valid_entries + 1] = e
            end
        end
        entries = valid_entries
    end

    sort_diagnostics(diagnostics)
    return {
        entries = entries,
        combined_bindings_path = combined_norm,
        diagnostics = diagnostics,
    }
end

-- Compile a project of one or more `.d.ts` files end-to-end (`Rev 4 §1.3`).
function dts.compile_project(inputs, existing_files, options)
    options = options or {}
    local no_js = options.no_js == true
    local max_project_bytes = options.max_project_bytes or dts.MAX_PROJECT_BYTES
    local max_file_bytes = options.max_file_bytes or dts.MAX_FILE_BYTES
    local max_output_bytes = options.max_output_bytes or dts.MAX_OUTPUT_BYTES
    local max_diagnostics = options.max_diagnostics or dts.MAX_DIAGNOSTICS
    local max_total_decls = options.max_decls or options.max_total_emitted_decls or dts.MAX_TOTAL_EMITTED_DECLS

    local all_diagnostics = {}
    local diag_seen = {}
    local stats = {
        total_bytes = 0,
        lex_steps = 0,
        parse_steps = 0,
        naming_steps = 0,
        lower_steps = 0,
        emitted_decls = 0,
        output_bytes_charged = 0,
        output_write_ops = 0,
    }

    -- Enforce per-file & aggregate project byte limits BEFORE `plan_project` (`W2-C2`).
    local bounded_inputs = {}
    if type(inputs) ~= "table" then
        push_diag(all_diagnostics, diag_seen, "<project>", 1, 1,
            "inputs must be an array of { path, source } entries", max_diagnostics)
        return {
            files = {},
            bindings = {},
            combined_bindings = nil,
            imports = {},
            requested_roots = {},
            requested_global_anchors = {},
            modules = {},
            diagnostics = all_diagnostics,
            stats = stats,
        }
    end

    local ordered_inputs = {}
    for i, item in ipairs(inputs) do
        if type(item) ~= "table" then
            push_diag(all_diagnostics, diag_seen, "<project>", 1, 1,
                "input entry #" .. tostring(i) .. " must be a table", max_diagnostics)
        else
            ordered_inputs[#ordered_inputs + 1] = item
        end
    end
    table.sort(ordered_inputs, function(a, b)
        return tostring(a.path or "") < tostring(b.path or "")
    end)

    local project_bytes_exceeded = false
    for _, item in ipairs(ordered_inputs) do
        local raw_path = tostring(item.path or "<input>")
        local src = item.source
        if type(src) ~= "string" then
            push_diag(all_diagnostics, diag_seen, raw_path, 1, 1,
                "declaration source must be a string", max_diagnostics)
        elseif #src > max_file_bytes then
            push_diag(all_diagnostics, diag_seen, raw_path, 1, 1,
                "declaration file exceeds maximum size (" .. tostring(max_file_bytes) .. " bytes)", max_diagnostics)
        elseif project_bytes_exceeded or (stats.total_bytes + #src) > max_project_bytes then
            if not project_bytes_exceeded then
                project_bytes_exceeded = true
                push_diag(all_diagnostics, diag_seen, raw_path, 1, 1,
                    "aggregate .d.ts project size exceeds maximum (" .. tostring(max_project_bytes) .. " bytes)", max_diagnostics)
            end
        else
            stats.total_bytes = stats.total_bytes + #src
            bounded_inputs[#bounded_inputs + 1] = item
        end
    end

    local plan = dts.plan_project(bounded_inputs, existing_files, options)
    for _, d in ipairs(plan.diagnostics) do
        push_diag(all_diagnostics, diag_seen, d.path, d.line, d.col, d.message, max_diagnostics)
    end

    local parse_entries = plan.entries

    -- Shared frontend budget across all files in the project (`W2-D1` / `W2-C2`).
    local shared_budget = {
        max_file_bytes = max_file_bytes,
        max_tokens = options.max_tokens or dts.MAX_TOKENS,
        max_ast_nodes = options.max_ast_nodes or dts.MAX_AST_NODES,
        max_diagnostics = max_diagnostics,
        max_nesting_depth = options.max_nesting_depth or dts.MAX_NESTING_DEPTH,
        tokens_used = 0,
        nodes_used = 0,
        diagnostics_used = #all_diagnostics,
    }

    local asts = {}
    for i, entry in ipairs(parse_entries) do
        local ast = parser.parse(entry.path, entry.source, shared_budget)
        asts[i] = ast
        if ast and ast.stats then
            stats.lex_steps = stats.lex_steps + (ast.stats.lex_steps or 0)
            stats.parse_steps = stats.parse_steps + (ast.stats.parse_steps or 0)
        end
    end

    local lowered = lower.lower_project(parse_entries, asts, {
        no_js = no_js,
        stats = stats,
        max_diagnostics = max_diagnostics,
        max_total_emitted_decls = max_total_decls,
        max_inheritance_depth = options.max_inheritance_depth,
        max_flattened_members = options.max_flattened_members,
    })

    for _, d in ipairs(lowered.diagnostics) do
        push_diag(all_diagnostics, diag_seen, d.path, d.line, d.col, d.message, max_diagnostics)
    end

    -- Budgeted emission (`W2-C2`): stop immediately once `max_output_bytes` is hit
    -- without allocating multi-MiB strings or emitting later modules.
    local sink = dts.new_output_sink(max_output_bytes)
    local files = {}
    local bindings = {}
    local modules_meta = {}
    local mod_by_name = {}
    local rev_deps = {}
    local emit_failed_queue = {}

    for _, mod_ir in ipairs(lowered.modules) do
        mod_by_name[mod_ir.modname] = mod_ir
        for _, dep_mod in ipairs(mod_ir.dependencies or {}) do
            local list = rev_deps[dep_mod]
            if not list then
                list = {}
                rev_deps[dep_mod] = list
            end
            list[#list + 1] = mod_ir.modname
        end
    end

    local budget_diag_recorded = false
    for _, mod_ir in ipairs(lowered.modules) do
        local mod_ok = mod_ir.ok
        local titan_src = nil
        local js_src = nil

        if mod_ok then
            if sink.exceeded then
                mod_ok = false
                mod_ir.ok = false
                emit_failed_queue[#emit_failed_queue + 1] = mod_ir.modname
            else
                local saved_used = sink.used
                titan_src = emit_titan.emit_module(mod_ir, sink)
                if not sink.exceeded and titan_src and not no_js and mod_ir.js_path then
                    js_src = emit_js.emit_module(mod_ir, sink)
                end
                if sink.exceeded or not titan_src or (not no_js and mod_ir.js_path and not js_src) then
                    sink.used = saved_used
                    sink.in_flight = 0
                    titan_src = nil
                    js_src = nil
                    mod_ok = false
                    mod_ir.ok = false
                    emit_failed_queue[#emit_failed_queue + 1] = mod_ir.modname
                    if not budget_diag_recorded then
                        budget_diag_recorded = true
                        push_diag(all_diagnostics, diag_seen, mod_ir.path, 1, 1,
                            "generated output size exceeds maximum (" .. tostring(max_output_bytes) .. " bytes)", max_diagnostics)
                    end
                end
            end
        end

        if mod_ok then
            files[mod_ir.titan_path] = titan_src
            if js_src and mod_ir.js_path then
                bindings[mod_ir.js_path] = js_src
            end
        end

        modules_meta[mod_ir.modname] = {
            path = mod_ir.path,
            titan_path = mod_ir.titan_path,
            js_path = mod_ir.js_path,
            ok = mod_ok,
            dependencies = mod_ir.dependencies,
        }
    end

    -- Reverse-dependency BFS invalidation (`W2-C2`): if a later prerequisite was rejected
    -- during emission (e.g. output byte budget), invalidate any earlier dependent module too!
    if #emit_failed_queue > 0 then
        local qhead = 1
        while qhead <= #emit_failed_queue do
            local fmod = emit_failed_queue[qhead]
            qhead = qhead + 1
            local fmeta = modules_meta[fmod]
            for _, dep_mod in ipairs(rev_deps[fmod] or {}) do
                local dmeta = modules_meta[dep_mod]
                if dmeta and dmeta.ok then
                    dmeta.ok = false
                    local d_ir = mod_by_name[dep_mod]
                    if d_ir then d_ir.ok = false end
                    files[dmeta.titan_path] = nil
                    if dmeta.js_path then bindings[dmeta.js_path] = nil end
                    push_diag(all_diagnostics, diag_seen, dmeta.path, 1, 1,
                        "depends on '" .. fmeta.path .. "', which failed to emit", max_diagnostics)
                    emit_failed_queue[#emit_failed_queue + 1] = dep_mod
                end
            end
        end
    end

    local req_imports_set = {}
    local req_roots_set = {}
    local req_anchors_set = {}
    local ok_module_irs = {}
    for _, mod_ir in ipairs(lowered.modules) do
        local meta = modules_meta[mod_ir.modname]
        if meta and meta.ok then
            for _, spec in ipairs(mod_ir.requested_imports) do req_imports_set[spec] = true end
            for _, r in ipairs(mod_ir.requested_roots) do req_roots_set[r] = true end
            for _, a in ipairs(mod_ir.requested_global_anchors) do req_anchors_set[a] = true end
            ok_module_irs[#ok_module_irs + 1] = mod_ir
        end
    end

    local combined_bindings = nil
    if not no_js and #ok_module_irs > 0 and not sink.exceeded then
        local saved_used = sink.used
        combined_bindings = emit_js.emit_combined(ok_module_irs, sink)
        if sink.exceeded or not combined_bindings then
            sink.used = saved_used
            sink.in_flight = 0
            combined_bindings = nil
            if not budget_diag_recorded then
                budget_diag_recorded = true
                push_diag(all_diagnostics, diag_seen, "<project>", 1, 1,
                    "combined bindings output size exceeds maximum (" .. tostring(max_output_bytes) .. " bytes)", max_diagnostics)
            end
        end
    end

    stats.output_bytes_charged = sink.charged
    stats.output_write_ops = sink.write_ops
    sort_diagnostics(all_diagnostics)

    return {
        files = files,
        bindings = bindings,
        combined_bindings = combined_bindings,
        imports = sorted_keys(req_imports_set),
        requested_roots = sorted_keys(req_roots_set),
        requested_global_anchors = sorted_keys(req_anchors_set),
        modules = modules_meta,
        diagnostics = all_diagnostics,
        stats = stats,
    }
end

function dts.compile_file(filename, source, options)
    options = options or {}
    return dts.compile_project({
        {
            path = filename,
            source = source,
            module_override = options.module_name,
        },
    }, nil, options)
end

return dts
