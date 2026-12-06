-- Pure-Lua public entry for Titan's offline `.d.ts` browser bindgen.
-- Zero host I/O, zero `lfs`, zero `argparse` — shared identically by
-- `scripts/titan-dts-gen` (CLI), `titan-compiler/playground.lua` (`titanc.wasm`),
-- and tests.

local parser = require "titan-compiler.dts.parser"
local lower = require "titan-compiler.dts.lower"
local emit_titan = require "titan-compiler.dts.emit_titan"
local emit_js = require "titan-compiler.dts.emit_js"
local source_selection = require "titan-compiler.source_selection"
local staticmetadata = require "titan-compiler.staticmetadata"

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

local function sort_diagnostics(list)
    table.sort(list, function(a, b)
        if a.path ~= b.path then return a.path < b.path end
        if a.line ~= b.line then return a.line < b.line end
        if a.col ~= b.col then return a.col < b.col end
        return a.message < b.message
    end)
end

local function push_diag(list, seen, path, line, col, message)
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
        list[#list + 1] = d
    end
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
                    -- Check target suffix via `source_selection.classify` (`W2-D8`).
                    local _, target_label, sel_err = source_selection.classify(basename .. ".titan")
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
                            if not staticmetadata.valid_module_name(modname) then
                                push_diag(diagnostics, diag_seen, raw_path, 1, 1,
                                    "derived module name '" .. tostring(modname) .. "' is not a valid portable Titan module name")
                            elseif modname == "titan" or modname:match("^titan%.") then
                                push_diag(diagnostics, diag_seen, raw_path, 1, 1,
                                    "module name '" .. modname .. "' uses reserved stdlib prefix 'titan'")
                            else
                                local mod_slash = modname:gsub("%.", "/")
                                local titan_path = mod_slash .. ".browser.titan"
                                local js_path = no_js and nil or (mod_slash .. ".bindings.mjs")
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

    -- Check pairwise flat-vs-directory shadowing among generated entries themselves
    -- (e.g., `a.d.ts` generating `a.browser.titan` alongside `a/b.d.ts` generating `a/b.browser.titan`?
    --  In Titan, `a/` without `a/a.titan` is a valid submodule directory; ONLY `a/a.d.ts` + `a.d.ts`
    --  share `a/a` vs `a`, and `a/a.d.ts` would be module `a.a` while `a/` folder module would shadow.)
    -- Check `existing_files` (`"user"` vs `"generated"`, `W2-D8`).
    if type(existing_files) == "table" then
        local user_files = {}
        local user_titan_folder_mains = {} -- [dir_slash_lower] = existing_path

        for raw_u, tag in pairs(existing_files) do
            if type(raw_u) == "string" and raw_u ~= "" then
                local u = raw_u:gsub("\\", "/"):gsub("^%./", "")
                local u_ci = u:lower()
                -- ONLY an exact planned destination explicitly tagged `"generated"` is exempt!
                local is_owned_dest = (tag == "generated") and (exact_dest_ci[u_ci] ~= nil)
                if not is_owned_dest then
                    user_files[#user_files + 1] = { path = u, ci = u_ci }
                    if u:match("%.titan$") then
                        local udir, ubase = u:match("^(.-)([^/]+)$")
                        if udir and udir ~= "" then
                            local logical = source_selection.classify(ubase) or ubase
                            local uleaf = logical:gsub("%.titan$", "")
                            local dir_no_slash = udir:sub(1, -2)
                            local folder_leaf = dir_no_slash:match("([^/]+)$")
                            if folder_leaf and uleaf:lower() == folder_leaf:lower() then
                                user_titan_folder_mains[dir_no_slash:lower()] = u
                            end
                        end
                    end
                end
            end
        end
        table.sort(user_files, function(a, b) return a.path < b.path end)

        -- Check combined_bindings against user files.
        if combined_norm and not no_js then
            local cb_ci = combined_norm:lower()
            for _, uf in ipairs(user_files) do
                if uf.ci == cb_ci then
                    push_diag(diagnostics, diag_seen, combined_norm, 1, 1,
                        "combined bindings output '" .. combined_norm .. "' collides with existing non-generated file '" .. uf.path .. "'")
                    break
                end
            end
        end

        -- Check each planned entry against every user file (exact, target variants, folder mains/contributors, directory prefix).
        local valid_entries = {}
        for _, e in ipairs(entries) do
            local e_ok = true
            local titan_ci = e.titan_path:lower()
            local js_ci = e.js_path and e.js_path:lower() or nil
            local stem_ci = e.mod_slash:lower()
            local stem_dir_prefix = stem_ci .. "/"

            -- Check if `e` (`a.b`) sits inside an existing user folder module (`a/`).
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

            for _, uf in ipairs(user_files) do
                if uf.ci == titan_ci then
                    push_diag(diagnostics, diag_seen, e.path, 1, 1,
                        "declaration file '" .. e.path .. "' refuses to overwrite non-generated file '" .. uf.path .. "'")
                    e_ok = false
                elseif js_ci and uf.ci == js_ci then
                    push_diag(diagnostics, diag_seen, e.path, 1, 1,
                        "declaration file '" .. e.path .. "' refuses to overwrite non-generated bindings file '" .. uf.path .. "'")
                    e_ok = false
                elseif uf.ci:sub(1, #stem_dir_prefix) == stem_dir_prefix then
                    push_diag(diagnostics, diag_seen, e.path, 1, 1,
                        "declaration file '" .. e.path .. "' (module '" .. e.modname ..
                        "') collides with existing directory/folder entry '" .. uf.path .. "'")
                    e_ok = false
                elseif uf.path:match("%.titan$") then
                    local udir, ubase = uf.path:match("^(.-)([^/]+)$")
                    local logical = source_selection.classify(ubase) or ubase
                    local ustem = (udir .. logical:gsub("%.titan$", "")):lower()
                    if ustem == stem_ci then
                        push_diag(diagnostics, diag_seen, e.path, 1, 1,
                            "declaration file '" .. e.path .. "' (module '" .. e.modname ..
                            "') collides with existing Titan source '" .. uf.path .. "'")
                        e_ok = false
                    end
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

    local plan = dts.plan_project(inputs, existing_files, options)
    local all_diagnostics = {}
    local diag_seen = {}
    for _, d in ipairs(plan.diagnostics) do
        push_diag(all_diagnostics, diag_seen, d.path, d.line, d.col, d.message)
    end

    local stats = {
        total_bytes = 0,
        lex_steps = 0,
        parse_steps = 0,
        naming_steps = 0,
        emitted_decls = 0,
    }

    -- Enforce aggregate & per-file input byte limits BEFORE parsing (`W2-D1`).
    local parse_entries = {}
    local budget_exceeded = false
    for _, entry in ipairs(plan.entries) do
        local src = entry.source
        if type(src) ~= "string" then
            push_diag(all_diagnostics, diag_seen, entry.path, 1, 1, "declaration source must be a string")
        elseif #src > max_file_bytes then
            push_diag(all_diagnostics, diag_seen, entry.path, 1, 1,
                "declaration file exceeds maximum size (" .. tostring(max_file_bytes) .. " bytes)")
        else
            stats.total_bytes = stats.total_bytes + #src
            if stats.total_bytes > max_project_bytes then
                if not budget_exceeded then
                    budget_exceeded = true
                    push_diag(all_diagnostics, diag_seen, entry.path, 1, 1,
                        "aggregate .d.ts project size exceeds maximum (" .. tostring(max_project_bytes) .. " bytes)")
                end
            else
                parse_entries[#parse_entries + 1] = entry
            end
        end
    end

    -- Shared frontend budget across all files in the project (`W2-D1`).
    local shared_budget = {
        max_file_bytes = max_file_bytes,
        max_tokens = options.max_tokens or dts.MAX_TOKENS,
        max_ast_nodes = options.max_ast_nodes or dts.MAX_AST_NODES,
        max_diagnostics = options.max_diagnostics or dts.MAX_DIAGNOSTICS,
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
        max_diagnostics = options.max_diagnostics or dts.MAX_DIAGNOSTICS,
        max_total_emitted_decls = options.max_total_emitted_decls or dts.MAX_TOTAL_EMITTED_DECLS,
    })

    for _, d in ipairs(lowered.diagnostics) do
        push_diag(all_diagnostics, diag_seen, d.path, d.line, d.col, d.message)
    end

    local files = {}
    local bindings = {}
    local modules_meta = {}
    local req_imports_set = {}
    local req_roots_set = {}
    local req_anchors_set = {}
    local ok_module_irs = {}
    local total_output_bytes = 0
    local output_budget_exceeded = false

    for _, mod_ir in ipairs(lowered.modules) do
        local mod_ok = mod_ir.ok
        local titan_src = nil
        local js_src = nil

        if mod_ok then
            titan_src = emit_titan.emit_module(mod_ir)
            total_output_bytes = total_output_bytes + #titan_src
            if not no_js and mod_ir.js_path then
                js_src = emit_js.emit_module(mod_ir)
                total_output_bytes = total_output_bytes + #js_src
            end
            if total_output_bytes > max_output_bytes then
                mod_ok = false
                mod_ir.ok = false
                if not output_budget_exceeded then
                    output_budget_exceeded = true
                    push_diag(all_diagnostics, diag_seen, mod_ir.path, 1, 1,
                        "generated output size exceeds maximum (" .. tostring(max_output_bytes) .. " bytes)")
                end
            end
        end

        if mod_ok then
            files[mod_ir.titan_path] = titan_src
            if js_src and mod_ir.js_path then
                bindings[mod_ir.js_path] = js_src
            end
            for _, spec in ipairs(mod_ir.requested_imports) do req_imports_set[spec] = true end
            for _, r in ipairs(mod_ir.requested_roots) do req_roots_set[r] = true end
            for _, a in ipairs(mod_ir.requested_global_anchors) do req_anchors_set[a] = true end
            ok_module_irs[#ok_module_irs + 1] = mod_ir
        end

        modules_meta[mod_ir.modname] = {
            path = mod_ir.path,
            titan_path = mod_ir.titan_path,
            js_path = mod_ir.js_path,
            ok = mod_ok,
            dependencies = mod_ir.dependencies,
        }
    end

    local combined_bindings = nil
    if not no_js and #ok_module_irs > 0 and not output_budget_exceeded then
        combined_bindings = emit_js.emit_combined(ok_module_irs)
        if combined_bindings and total_output_bytes + #combined_bindings > max_output_bytes then
            combined_bindings = nil
            push_diag(all_diagnostics, diag_seen, "<project>", 1, 1,
                "combined bindings output size exceeds maximum (" .. tostring(max_output_bytes) .. " bytes)")
        end
    end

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
