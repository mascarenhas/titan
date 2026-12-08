-- The browser playground's compiler: one browser semantic target rehydrated
-- from a published catalog, and per-request resolver contexts over an owned
-- in-memory filesystem holding only the project. No host file, process,
-- C compiler or optimizer is reachable from here; the page compiles and
-- links the emitted C with its own toolchain and hands the optimized image
-- back for its trace table and loader module.
-- Implementation notes: doc/implementation/playground-bundle.md
local driver = require "titan-compiler.driver"
local checker = require "titan-compiler.checker"
local compiler_io = require "titan-compiler.io"
local completion = require "titan-compiler.completion"
local documentation = require "titan-compiler.documentation"
local parser = require "titan-compiler.parser"
local types = require "titan-compiler.types"
local browsertrace = require "titan-compiler.browsertrace"
local browserlink = require "titan-compiler.browserlink"
local staticmetadata = require "titan-compiler.staticmetadata"
local sha256 = require "titan-compiler.sha256"
local util = require "titan-compiler.util"
local dts = require "titan-compiler.dts"

local playground = {}

-- The project is the filesystem root; the SDK lives under the reserved
-- `titan/` mount no project path may name.
local SDK_ROOT = "/titan"
local IMAGE = "app.wasm"
-- The image entry lives where titanc puts a program's synthetic entry, in a
-- `.titan-links` directory: a dot-led component no module stem can have.
local ENTRY = ".titan-links/main/synthetic/main__entrypoint.c"

local Service = {}
Service.__index = Service

-- Open the compiler over the semantic assets of one browser SDK publication
-- and the extra providers in `assets.providers`, each `{ lock = <table>,
-- catalog = <bytes> }` with a lock from the host's own trusted configuration.
function playground.open(assets)
    if type(assets) ~= "table" then error("playground assets are required", 2) end
    local directory = driver.installed_paths(SDK_ROOT, "browser").titan_bin
    local sdk = {}
    for name, field in pairs({ ["analysis-target"] = "analysis_target", ["absent-modules"] = "absent_modules" }) do
        if type(assets[field]) ~= "string" then error("playground asset " .. field .. " must be bytes", 2) end
        sdk[directory .. "/" .. name] = assets[field]
    end
    local handle, err = driver.browser_analysis_target(SDK_ROOT, {
        io = compiler_io.new_memory({ files = sdk }), catalog = assets.catalog, providers = assets.providers,
    })
    if not handle then return nil, err end
    -- A project module may not take the first component of a provider's
    -- package: the resolver would prefer the project source.
    local packages = {}
    for _, item in ipairs(assets.providers or {}) do
        local package = staticmetadata.valid_relative_archive(item.lock.name):match("^[^.]+")
        packages[package] = true
    end
    local sdk_modules = driver.browser_analysis_modules(handle)
    local sdk_modules_set = {}
    for _, modname in ipairs(sdk_modules) do sdk_modules_set[modname] = true end
    return setmetatable({
        handle = handle,
        sdk = sdk,
        packages = packages,
        sdk_modules = sdk_modules,
        sdk_modules_set = sdk_modules_set,
        dts_cache = nil,
        module_cache = {},
        module_cache_version = 0,
        snapshot_cache = nil,
    }, Service)
end

-- Project paths are relative POSIX paths naming real files; `titan/` is the
-- SDK's. Only `.titan` files reach the compiler.
local function validate_project_path(name, contents)
    if type(name) ~= "string" or type(contents) ~= "string" or name == "" or name:find("\0", 1, true) or
        name:find("\\", 1, true) or name:sub(1, 1) == "/" or name:find("//", 1, true) or
        name:sub(-1) == "/" then
        error("invalid project path " .. string.format("%q", tostring(name)), 0)
    end
    for segment in name:gmatch("[^/]+") do
        if segment == "." or segment == ".." then
            error("invalid project path " .. string.format("%q", name), 0)
        end
    end
    if name == "titan" or name:sub(1, 6) == "titan/" then
        error("project path " .. string.format("%q", name) .. " names the reserved titan/ mount", 0)
    end
end

local function validate_project_files(files)
    if type(files) ~= "table" then error("project files must be a table", 0) end
    for name, contents in pairs(files) do
        validate_project_path(name, contents)
    end
end

-- A project path whose first module component is a provider package's.
local function validate_package_path(self, name)
    local first = name:match("^[^/.]+")
    if first and self.packages[first] then
        error("project path " .. string.format("%q", name) .. " shadows package '" .. first .. "'", 0)
    end
end

local function project_io(self, files)
    local tree = {}
    for name, contents in pairs(self.sdk) do tree[name] = contents end
    for name, contents in pairs(files) do
        validate_project_path(name, contents)
        validate_package_path(self, name)
        if name:match("%.titan$") then tree["/" .. name] = contents end
    end
    return compiler_io.new_memory({ files = tree })
end

-- Shared immutable empty envelope for ordinary projects without `.d.ts` files.
local EMPTY_DTS_RESULT = {
    has_dts = false,
    files = {},
    bindings = {},
    combined_bindings = nil,
    imports = {},
    requested_roots = {},
    requested_global_anchors = {},
    diagnostics = {},
}

local function copy_dts_diagnostics(list)
    local out = {}
    for index, item in ipairs(list or {}) do
        out[index] = {
            message = item.message,
            severity = item.severity or "error",
            path = item.path,
            line = item.line and math.tointeger(item.line) or 1,
            col = item.col and math.tointeger(item.col) or 1,
        }
    end
    return out
end

-- Compile any `.d.ts` files in-memory and inject ONLY successfully compiled
-- virtual `.browser.titan` modules into a shallow copy of `files` (never
-- mutating the caller's table or injecting broken `.d.ts` outputs).
local function copy_table(source)
    local copy = {}
    for key, value in pairs(source) do copy[key] = value end
    return copy
end

local function same_file_map(left, right)
    if left == right then return true end
    if type(left) ~= "table" or type(right) ~= "table" then return false end
    local count = 0
    for key, value in pairs(left) do
        if right[key] ~= value then return false end
        count = count + 1
    end
    local other = 0
    for _ in pairs(right) do other = other + 1 end
    return count == other
end

-- Compile any `.d.ts` files in-memory and inject ONLY successfully compiled
-- virtual `.browser.titan` modules into a shallow copy of `files` (never
-- mutating the caller's table or injecting broken `.d.ts` outputs). Cached on
-- `self.dts_cache` across unchanged `.d.ts` inputs and user path sets.
local function expand_dts_files(self, files)
    if type(files) ~= "table" then error("project files must be a table", 0) end
    local dts_paths = {}
    local existing_files = {}
    local dts_map = {}
    for name, contents in pairs(files) do
        validate_project_path(name, contents)
        validate_package_path(self, name)
        if name:match("%.d%.ts$") then
            dts_paths[#dts_paths + 1] = name
            dts_map[name] = contents
        else
            existing_files[name] = "user"
        end
    end
    if #dts_paths == 0 then
        return files, EMPTY_DTS_RESULT
    end
    local cached = self and self.dts_cache
    local compiled
    if cached and same_file_map(cached.dts_map, dts_map) and same_file_map(cached.existing_files, existing_files) then
        compiled = cached.compiled
    else
        table.sort(dts_paths, util.bytewise_less)
        local inputs = {}
        for index, path in ipairs(dts_paths) do
            inputs[index] = { path = path, source = files[path] }
        end
        compiled = dts.compile_project(inputs, existing_files)
        compiled.has_dts = true
        if self then
            self.dts_cache = { dts_map = dts_map, existing_files = existing_files, compiled = compiled }
        end
    end
    local effective = {}
    for name, contents in pairs(files) do
        effective[name] = contents
    end
    for titan_path, titan_source in pairs(compiled.files or {}) do
        effective[titan_path] = titan_source
    end
    return effective, compiled
end

-- The snapshot's logical modules exactly as the ordinary tagged resolver
-- selects them for the browser target: a `.titan` file belongs to the module
-- whose selected sources list it. Each file proposes its own dotted stem
-- (target label removed by the driver's spelling rule) and its folder's; the
-- resolver decides. Inactive target variants, shadowed flat files and folder
-- contributors are therefore never modules of their own. Returns the sorted
-- module names, each selected file's owner, and spelling or lookup errors.
local function project_modules(context, files)
    local candidates, problems = {}, {}
    for name in pairs(files) do
        local directory, basename = name:match("^(.-)([^/]+)$")
        if basename:match("%.titan$") then
            local logical, _, spelling_error = driver.classify_source_filename(basename)
            if spelling_error then
                problems[#problems + 1] = { message = spelling_error, severity = "error", path = name,
                    line = 1, col = 1 }
            else
                candidates[(directory .. logical:sub(1, -7)):gsub("/", ".")] = true
                if directory ~= "" then candidates[directory:sub(1, -2):gsub("/", ".")] = true end
            end
        end
    end
    local names = {}
    for modname in pairs(candidates) do
        if staticmetadata.valid_module_name(modname) then names[#names + 1] = modname end
    end
    table.sort(names, util.bytewise_less)
    local modules, owners = {}, {}
    for _, modname in ipairs(names) do
        local source, lookup_error = driver.resolve_source(context, modname)
        if lookup_error then
            problems[#problems + 1] = { message = lookup_error, severity = "error" }
        elseif source and source.kind ~= "blocked" then
            for _, file in ipairs(source.files) do
                local relative = file:gsub("^%./", "")
                if files[relative] and not owners[relative] then
                    owners[relative] = modname
                    if modules[#modules] ~= modname then modules[#modules + 1] = modname end
                end
            end
        end
    end
    table.sort(problems, function(left, right)
        return util.bytewise_less(left.path or "", right.path or "") or
            (left.path or "") == (right.path or "") and util.bytewise_less(left.message, right.message)
    end)
    return modules, owners, problems
end

-- One compiler diagnostic: `file:line:col: message`, with the project path
-- the editor knows. Lines and columns are 1-based UTF-8 byte positions.
local function diagnostic(text)
    local file, line, col, message = text:match("^%./([^:\n]+):(%d+):(%d+): (.*)$")
    if not file then file, line, col, message = text:match("^/([^:\n]+):(%d+):(%d+): (.*)$") end
    if file then
        return { message = message, severity = "error", path = file, line = tonumber(line), col = tonumber(col) }
    end
    return { message = text, severity = "error" }
end

local function add_diagnostics(list, seen, errors)
    if type(errors) == "string" then errors = { errors } end
    for _, text in ipairs(errors or {}) do
        for item in tostring(text):gmatch("[^\n]+") do
            if not seen[item] then
                seen[item] = true
                list[#list + 1] = diagnostic(item)
            end
        end
    end
end

-- Each request checks one complete snapshot from scratch: the process-wide
-- module and nominal registries start empty, so no module, edit or removal
-- of an earlier snapshot survives into this one.
local function with_context(self, files, options, run)
    local io = project_io(self, files)
    driver.imported, types.registry = {}, {}
    options.target, options.browser_analysis_target = "browser", self.handle
    options.io, options.transient_caches = io, true
    local context = driver.new_resolver_context(options)
    local results = table.pack(pcall(run, context))
    assert(driver.close_resolver_context(context))
    if not results[1] then error(results[2], 0) end
    return table.unpack(results, 2, results.n)
end

-- Partition current project modules into reusable clean cached entries and
-- dirty modules needing fresh analysis. Dirtiness propagates transitively
-- through recorded module dependency edges (`deps`).
local function partition_cached_modules(self, modules, owners, effective, forced_dirty, mutate_cache)
    local mod_sources = {}
    local present = {}
    for _, modname in ipairs(modules) do
        mod_sources[modname] = {}
        present[modname] = true
    end
    for relpath, modname in pairs(owners) do
        if mod_sources[modname] then
            mod_sources[modname][relpath] = effective[relpath]
        end
    end

    if mutate_cache then
        for cached_mod in pairs(self.module_cache) do
            if not present[cached_mod] then self.module_cache[cached_mod] = nil end
        end
    end
    local dirty = {}
    for _, modname in ipairs(modules) do
        local cached = self.module_cache[modname]
        if (forced_dirty and forced_dirty[modname])
            or not cached
            or not cached.entry
            or type(cached.version) ~= "number"
            or type(cached.entry.source_manifest) ~= "string"
            or cached.entry.source_manifest == ""
            or not same_file_map(cached.source_files, mod_sources[modname]) then
            dirty[modname] = true
        else
            -- Verify every recorded project dependency still exists at the exact
            -- cache version this module was checked against (`PG-1`).
            for dep in pairs(cached.deps or {}) do
                if not self.sdk_modules_set[dep] then
                    local dep_cached = present[dep] and self.module_cache[dep] or nil
                    if not dep_cached or not cached.dep_versions or cached.dep_versions[dep] ~= dep_cached.version then
                        dirty[modname] = true
                        break
                    end
                end
            end
        end
    end

    -- Fixed-point transitive invalidation: if a module imports a dirty or
    -- vanished project module, mark it dirty as well.
    local changed = true
    while changed do
        changed = false
        for _, modname in ipairs(modules) do
            if not dirty[modname] then
                local cached = self.module_cache[modname]
                for dep in pairs(cached.deps or {}) do
                    if dirty[dep] or (not self.sdk_modules_set[dep] and not present[dep]) then
                        dirty[modname] = true
                        changed = true
                        break
                    end
                end
            end
        end
    end

    local cached_entries = {}
    for _, modname in ipairs(modules) do
        if not dirty[modname] then
            cached_entries[modname] = self.module_cache[modname].entry
        end
    end
    return cached_entries, dirty, mod_sources
end

local function prepare_clean_module(context, entry)
    if type(entry) ~= "table" or entry.kind ~= "source" or type(entry.ast) ~= "table"
        or type(entry.type) ~= "table" or entry.type._tag ~= "Type.Module" or entry.type._source ~= true
        or (type(entry.errors) == "table" and #entry.errors > 0) then
        return false
    end
    if type(entry.source_manifest) ~= "string" or entry.source_manifest == "" then
        local serialized = driver.serialize_source_interface(entry, context)
        if type(serialized) ~= "string" or serialized == "" then
            return false
        end
        entry.source_manifest = serialized
    end
    return true
end

local function copy_diagnostics_list(list)
    local out = {}
    for index, item in ipairs(list) do
        local c = {}
        for key, value in pairs(item) do c[key] = value end
        out[index] = c
    end
    return out
end

local function merge_registry(target, source)
    if type(source) ~= "table" then return end
    for key, value in pairs(source) do
        if target[key] == nil then target[key] = value end
    end
end

-- Every project module, checked as a root with the analysis ABI. Unchanged
-- clean modules reuse their cached `analysis_only` entries across edits.
function Service:check(files)
    if type(files) ~= "table" then error("project files must be a table", 0) end
    for name, contents in pairs(files) do validate_project_path(name, contents) end
    if self.snapshot_cache and self.snapshot_cache.diagnostics ~= nil
        and same_file_map(self.snapshot_cache.files, files) then
        return copy_diagnostics_list(self.snapshot_cache.diagnostics)
    end
    local effective, dts_result = expand_dts_files(self, files)
    local diagnostics, snapshot_imported, snapshot_registry, snapshot_owners =
        with_context(self, effective, { analysis_only = true }, function(context)
            local modules, owners, problems = project_modules(context, effective)
            local cached_entries, dirty, mod_sources =
                partition_cached_modules(self, modules, owners, effective, nil, true)
            local has_layout_problems = #problems > 0
            local loader = driver.defaultloader({}, {
                context = context,
                source_roots = dirty,
                cached_source_entries = cached_entries,
            })
            local list, seen = problems, {}
            local failed_mods = {}
            for _, modname in ipairs(modules) do
                if dirty[modname] then
                    local ok, failure, errors = loader(modname)
                    local had_err = (not ok) or (type(errors) == "table" and #errors > 0) or (type(errors) == "string" and errors ~= "")
                    add_diagnostics(list, seen, ok and errors or failure)
                    if not ok then add_diagnostics(list, seen, errors) end
                    if had_err then failed_mods[modname] = true end
                end
            end
            -- Also mark any dirty module whose own files reported diagnostics.
            for _, item in ipairs(list) do
                if item.path and owners[item.path] then failed_mods[owners[item.path]] = true end
            end
            local imported = {}
            local registry = {}
            merge_registry(registry, types.registry)
            local next_clean = {}
            local next_versions = {}
            for _, modname in ipairs(modules) do
                if dirty[modname] then
                    local entry = driver.imported[modname]
                    if entry then
                        imported[modname] = entry
                        if not has_layout_problems and not failed_mods[modname] and prepare_clean_module(context, entry) then
                            self.module_cache_version = self.module_cache_version + 1
                            next_clean[modname] = entry
                            next_versions[modname] = self.module_cache_version
                        else
                            self.module_cache[modname] = nil
                        end
                    else
                        self.module_cache[modname] = nil
                    end
                else
                    local entry = driver.imported[modname] or cached_entries[modname]
                    if entry then
                        imported[modname] = entry
                        if entry.ast and entry.ast._declared_registry then
                            merge_registry(registry, entry.ast._declared_registry)
                        end
                    end
                end
            end
            -- Drop any candidate whose project dependency is not cleanly cached,
            -- iterating to a fixed point so transitive dependents are never published
            -- without coherent dependency versions (`PG-1`).
            local pruned = true
            while pruned do
                pruned = false
                for modname, entry in pairs(next_clean) do
                    for dep, enabled in pairs(entry.deps or {}) do
                        if enabled and not self.sdk_modules_set[dep] then
                            local dv = next_versions[dep] or (not dirty[dep] and self.module_cache[dep] and self.module_cache[dep].version)
                            if not dv then
                                next_clean[modname] = nil
                                next_versions[modname] = nil
                                self.module_cache[modname] = nil
                                pruned = true
                                break
                            end
                        end
                    end
                end
            end
            for modname, entry in pairs(next_clean) do
                local deps, dep_versions = {}, {}
                for dep, enabled in pairs(entry.deps or {}) do
                    if enabled then
                        deps[dep] = true
                        if not self.sdk_modules_set[dep] then
                            dep_versions[dep] = next_versions[dep] or self.module_cache[dep].version
                        end
                    end
                end
                self.module_cache[modname] = {
                    version = next_versions[modname],
                    entry = entry,
                    source_files = copy_table(mod_sources[modname]),
                    deps = deps,
                    dep_versions = dep_versions,
                }
            end
            return list, imported, registry, owners
        end)
    local final_diagnostics = diagnostics
    if dts_result.has_dts and #dts_result.diagnostics > 0 then
        final_diagnostics = copy_dts_diagnostics(dts_result.diagnostics)
        for _, item in ipairs(diagnostics) do
            final_diagnostics[#final_diagnostics + 1] = item
        end
    end
    self.snapshot_cache = {
        files = copy_table(files),
        effective = effective,
        owners = snapshot_owners,
        imported = snapshot_imported,
        registry = snapshot_registry,
        line_starts = {},
        diagnostics = copy_diagnostics_list(final_diagnostics),
    }
    return final_diagnostics
end

local function get_line_starts(line_cache, path, text)
    local starts = line_cache and line_cache[path]
    if starts then return starts end
    starts = { 0 }
    local pos = 1
    local count = 1
    while true do
        local nl = text:find("\n", pos, true)
        if not nl then break end
        count = count + 1
        starts[count] = nl
        pos = nl + 1
    end
    if line_cache then line_cache[path] = starts end
    return starts
end

-- Zero-based byte offsets of a 1-based line/column location in `text`.
local function byte_offset(text, loc, line_cache, path)
    local starts = get_line_starts(line_cache, path, text)
    local start = starts[loc.line]
    if start == nil then return nil end
    return start + loc.col - 1
end

local function project_span(files, loc, length, line_cache)
    local path = type(loc) == "table" and type(loc.filename) == "string" and loc.filename:match("^%./(.+)$")
    local text = path and files[path]
    local from = text and byte_offset(text, loc, line_cache, path)
    return from and { path = path, from = from, to = from + length } or nil
end
local function check_cursor(files, cursor)
    if type(cursor) ~= "table" or type(cursor.path) ~= "string" or type(files[cursor.path]) ~= "string" or
        math.type(cursor.offset) ~= "integer" or cursor.offset < 0 or cursor.offset > #files[cursor.path] then
        error("invalid cursor", 0)
    end
end

-- Resolve a relative `@dts_origin` path against the declaring `.browser.titan` file's directory.
local function resolve_origin_path(decl_path, origin_rel)
    if type(origin_rel) ~= "string" or origin_rel == "" then return nil end
    if type(decl_path) ~= "string" or decl_path == "" then return origin_rel end
    local segs = {}
    for seg in decl_path:gmatch("[^/]+") do segs[#segs + 1] = seg end
    segs[#segs] = nil -- drop declaring filename
    for seg in origin_rel:gmatch("[^/]+") do
        if seg == ".." then
            if #segs == 0 then return nil end
            segs[#segs] = nil
        elseif seg ~= "." then
            segs[#segs + 1] = seg
        end
    end
    return table.concat(segs, "/")
end

-- Format type parameters `<|T, U|>` cleanly for hover signatures.
local function format_typeparams(typeparams)
    if type(typeparams) ~= "table" or #typeparams == 0 then return "" end
    local parts = {}
    for index, tp in ipairs(typeparams) do
        local ok_t, rendered = pcall(types.tostring, tp)
        parts[index] = ok_t and rendered or "?"
    end
    return "<|" .. table.concat(parts, ", ") .. "|>"
end

local function format_callable_results(rettypes, flexrettype)
    local results = rettypes or {}
    local parenthesized = (#results ~= 1) or (flexrettype ~= nil)
    local parts = {}
    for index, rt in ipairs(results) do
        local ok_t, rendered = pcall(types.tostring, rt)
        parts[index] = ok_t and rendered or "?"
    end
    if flexrettype ~= nil then
        local ok_t, rendered = pcall(types.tostring, flexrettype)
        parts[#parts + 1] = "...: " .. (ok_t and rendered or "?")
    end
    if parenthesized then
        return ": (" .. table.concat(parts, ", ") .. ")"
    end
    return ": " .. (parts[1] or "()")
end

-- Render a named callable signature matching `vscode-titan` (`hover_summaries.titan`):
-- `<owner><sep><name><|T|>(param: Type, ...): Ret`.
local function format_callable_type(candidate, owner, separator, name, supplied_names, display_owner)
    if type(candidate) ~= "table" then return nil end
    local raw = candidate
    local tag = raw._tag
    local typeparams = raw.typeparams
    if tag == "Type.FunctionScheme" then
        raw = raw.signature
        if type(raw) ~= "table" then return nil end
        tag = raw._tag
    elseif tag == "Type.Method" or tag == "Type.StaticMethod" then
        owner = raw.fqtn or owner
        separator = (tag == "Type.Method") and ":" or "."
        name = raw.name or name
        supplied_names = raw.paramnames or supplied_names
    end
    if display_owner ~= nil then owner = display_owner end
    local is_c = (tag == "Type.CFunction")
    if tag ~= "Type.Function" and tag ~= "Type.Method" and tag ~= "Type.StaticMethod" and not is_c then
        return nil
    end
    local params = raw.params or {}
    local names = (type(supplied_names) == "table" and #supplied_names == #params) and supplied_names or nil
    local parts = {}
    for index, pt in ipairs(params) do
        local ok_t, rendered = pcall(types.tostring, pt)
        local s = ok_t and rendered or "?"
        if names and type(names[index]) == "string" and names[index] ~= "" then
            s = names[index] .. ": " .. s
        end
        parts[index] = s
    end
    if is_c and raw.vararg then
        parts[#parts + 1] = "..."
    elseif raw.varargtype ~= nil then
        local ok_t, rendered = pcall(types.tostring, raw.varargtype)
        parts[#parts + 1] = "...: " .. (ok_t and rendered or "?")
    end
    local prefix = (type(owner) == "string" and owner ~= "") and (owner .. (separator or ".") .. (name or "")) or (name or "")
    local ret_s
    if is_c then
        if type(raw.ret) == "table" and raw.ret._tag == "Type.CVoid" then
            ret_s = ": ()"
        else
            local ok_t, rendered = pcall(types.tostring, raw.ret)
            ret_s = ": " .. (ok_t and rendered or "()")
        end
    else
        ret_s = format_callable_results(raw.rettypes, raw.flexrettype)
    end
    return prefix .. format_typeparams(typeparams) .. "(" .. table.concat(parts, ", ") .. ")" .. ret_s
end

local function extract_ast_param_names(decl)
    if type(decl) ~= "table" then return nil end
    if type(decl._paramnames) == "table" then return decl._paramnames end
    if type(decl.paramnames) == "table" then return decl.paramnames end
    if type(decl.params) == "table" then
        local names = {}
        for index, p in ipairs(decl.params) do
            if type(p) ~= "table" or type(p.name) ~= "string" then return nil end
            names[index] = p.name
        end
        return names
    end
    return nil
end

local function unwrap_nominal_owner(candidate)
    if type(candidate) ~= "table" then return nil end
    local tag = candidate._tag
    if tag == "Type.Record" or tag == "Type.Union" or tag == "Type.Interface" then
        return (type(candidate.name) == "string" and types.registry[candidate.name]) or candidate
    elseif tag == "Type.Nominal" and type(candidate.fqtn) == "string" then
        return types.registry[candidate.fqtn]
    elseif tag == "Type.ModuleMember" or tag == "Type.ModuleVariable" or tag == "Checker.TypeMember" then
        return unwrap_nominal_owner(candidate.type)
    elseif tag == "Ast.TopLevelRecord" or tag == "Ast.TopLevelUnion" or tag == "Ast.TopLevelInterface" then
        return unwrap_nominal_owner(candidate._declared_type or candidate._type)
    end
    return nil
end

local function build_aggregate_sections(owner, include_local)
    local tag = owner._tag
    local title_ok, title = pcall(types.tostring, owner)
    if not title_ok then title = owner.name or "?" end
    local sections = {}

    local variant_names = {}
    if tag == "Type.Union" then
        local variants = {}
        for _, v in ipairs(owner.variants or {}) do
            if type(v.name) == "string" then variant_names[v.name] = true end
            if include_local or not v.islocal then
                local parts = {}
                for index, part in ipairs(v.parts or {}) do
                    local ok_t, rendered = pcall(types.tostring, part.type)
                    local s = ok_t and rendered or "?"
                    local part_prefix = (part.islocal and "local " or "") .. (part.isconst and "const " or "")
                    if type(part.name) == "string" and part.name ~= "" then
                        s = part_prefix .. part.name .. ": " .. s
                    else
                        s = part_prefix .. s
                    end
                    parts[index] = s
                end
                local vprefix = v.islocal and "local " or ""
                variants[#variants + 1] = {
                    name = v.name or "",
                    line = vprefix .. (v.name or "") .. "(" .. table.concat(parts, ", ") .. ")",
                }
            end
        end
        if #variants > 0 then
            local lines = {}
            for index, item in ipairs(variants) do lines[index] = item.line end
            sections[#sections + 1] = { heading = "Variants", lines = lines }
        end
    else
        local fields = {}
        for _, f in ipairs(owner.fields or {}) do
            if include_local or not f.islocal then
                local ok_t, rendered = pcall(types.tostring, f.type)
                local prefix = (f.islocal and "local " or "") .. (f.isconst and "const " or "")
                fields[#fields + 1] = prefix .. (f.name or "") .. ": " .. (ok_t and rendered or "?")
            end
        end
        if #fields > 0 then
            sections[#sections + 1] = { heading = "Fields", lines = fields }
        end
    end

    if tag == "Type.Record" or tag == "Type.Union" then
        local funcs = {}
        for fname, fn in pairs(owner.functions or {}) do
            if type(fname) == "string" and not variant_names[fname] and (include_local or not fn.islocal) then
                local line = format_callable_type(fn, title, ".", fname, fn.paramnames, title)
                if line then
                    local rank = (fname == "new") and 0 or 1
                    funcs[#funcs + 1] = { rank = rank, name = fname, line = line }
                end
            end
        end
        if #funcs > 0 then
            table.sort(funcs, function(a, b)
                if a.rank ~= b.rank then return a.rank < b.rank end
                return util.bytewise_less(a.name, b.name)
            end)
            local lines = {}
            for index, item in ipairs(funcs) do lines[index] = item.line end
            sections[#sections + 1] = { heading = "Functions", lines = lines }
        end
    end

    local methods = {}
    if tag == "Type.Interface" then
        for _, m in ipairs(owner.methods or {}) do
            if include_local or not m.islocal then
                local line = format_callable_type(m, title, ":", m.name, m.paramnames, title)
                if line then methods[#methods + 1] = { name = m.name or "", line = line } end
            end
        end
    else
        for mname, m in pairs(owner.methods or {}) do
            if type(mname) == "string" and (include_local or not m.islocal) then
                local line = format_callable_type(m, title, ":", mname, m.paramnames, title)
                if line then methods[#methods + 1] = { name = mname, line = line } end
            end
        end
    end
    if #methods > 0 then
        table.sort(methods, function(a, b) return util.bytewise_less(a.name, b.name) end)
        local lines = {}
        for index, item in ipairs(methods) do lines[index] = item.line end
        sections[#sections + 1] = { heading = "Methods", lines = lines }
    end

    local kind = (tag == "Type.Record" and "record")
        or (tag == "Type.Union" and "union")
        or "interface"
    return kind .. " " .. title, sections
end

local function build_module_sections(modtype)
    local members = {}
    local seen = {}
    for _, member in ipairs(modtype.members or {}) do
        local name = type(member) == "table" and member.name or nil
        if type(name) == "string" and not seen[name] then
            seen[name] = true
            local mt = member.type
            local mtag = type(mt) == "table" and mt._tag or nil
            local line
            if mtag == "Type.Record" then
                line = "record " .. name .. format_typeparams(mt.typeparams)
            elseif mtag == "Type.Union" then
                line = "union " .. name .. format_typeparams(mt.typeparams)
            elseif mtag == "Type.Interface" then
                line = "interface " .. name .. format_typeparams(mt.typeparams)
            elseif mtag == "Type.Function" or mtag == "Type.FunctionScheme" or mtag == "Type.CFunction" then
                line = format_callable_type(mt, modtype.name, ".", name, member.paramnames, nil)
            else
                local ok_t, rendered = pcall(types.tostring, mt or member)
                local prefix = member.isconst and "const " or ""
                line = prefix .. name .. ": " .. (ok_t and rendered or "?")
            end
            if line then
                local rank = (mtag == "Type.Record" or mtag == "Type.Union" or mtag == "Type.Interface") and 0 or 1
                members[#members + 1] = { rank = rank, name = name, line = line }
            end
        end
    end
    for name, member in pairs(modtype.type_members or {}) do
        if type(name) == "string" and not seen[name] and type(member) == "table" then
            seen[name] = true
            local mtag = member._tag
            local line
            if mtag == "Type.Record" then
                line = "record " .. name .. format_typeparams(member.typeparams)
            elseif mtag == "Type.Union" then
                line = "union " .. name .. format_typeparams(member.typeparams)
            elseif mtag == "Type.Interface" then
                line = "interface " .. name .. format_typeparams(member.typeparams)
            else
                local ok_t, rendered = pcall(types.tostring, member)
                line = "type " .. name .. " = " .. (ok_t and rendered or "?")
            end
            members[#members + 1] = { rank = 0, name = name, line = line }
        end
    end
    table.sort(members, function(a, b)
        if a.rank ~= b.rank then return a.rank < b.rank end
        return util.bytewise_less(a.name, b.name)
    end)
    local lines = {}
    for index, item in ipairs(members) do lines[index] = item.line end
    if #lines == 0 then return nil end
    return { { heading = "Members", lines = lines } }
end

local function is_type_or_ctor_hover(best, decl)
    local btag = type(best) == "table" and best._tag or nil
    if btag == "Ast.TopLevelRecord" or btag == "Ast.TopLevelUnion" or btag == "Ast.TopLevelInterface"
        or btag == "Ast.TypeName" or btag == "Ast.TypeNominal" or btag == "Ast.TypeQualName" then
        return true
    end
    local dtag = type(decl) == "table" and decl._tag or nil
    if dtag == "Type.Record" or dtag == "Type.Union" or dtag == "Type.Interface"
        or dtag == "Ast.TopLevelRecord" or dtag == "Ast.TopLevelUnion" or dtag == "Ast.TopLevelInterface" then
        return true
    end
    if (dtag == "Type.ModuleMember" or dtag == "Checker.TypeMember") and type(decl.type) == "table" then
        local mt = decl.type._tag
        if mt == "Type.Record" or mt == "Type.Union" or mt == "Type.Interface" or mt == "Type.Nominal" then return true end
    end
    return false
end

local function infer_decl_origin_base(decl_span, decl, owner_for_doc, owners, cursor_path)
    if decl_span and decl_span.path then return decl_span.path end
    local target_mod = nil
    if type(decl) == "table" then
        if type(decl.modname) == "string" and decl.modname ~= "" then
            target_mod = decl.modname
        elseif type(decl.fqtn) == "string" and decl.fqtn ~= "" then
            target_mod = decl.fqtn:match("^(.*)%.[^.]+$")
        end
    end
    if not target_mod and type(owner_for_doc) == "table" and type(owner_for_doc.name) == "string" then
        target_mod = owner_for_doc.name:match("^(.*)%.[^.]+$")
    end
    if target_mod then
        if type(owners) == "table" then
            for relpath, owned_mod in pairs(owners) do
                if owned_mod == target_mod then return relpath end
            end
        end
        return target_mod:gsub("%.", "/") .. ".browser.titan"
    end
    return cursor_path
end

local function build_hover_result(effective, user_files, modname, mod, cursor, owners, line_cache)
    if not mod or not mod.ast then return nil end
    line_cache = line_cache or {}
    local cursor_filename = "./" .. cursor.path
    local cursor_text = user_files[cursor.path]
    local best, best_span, best_is_qual_module
    local visited = {}
    local function visit(node)
        if type(node) ~= "table" or visited[node] then return end
        visited[node] = true
        local name = type(node.name) == "string" and node.name or type(node.method) == "string" and node.method
        local nloc = node._name_loc
        if name and type(nloc) == "table" and nloc.filename == cursor_filename and
            (node._type or node._decl or node._method or node._field) then
            local from = byte_offset(cursor_text, nloc, line_cache, cursor.path)
            if from and from <= cursor.offset and cursor.offset <= from + #name then
                local to = from + #name
                if not best_span or to - from <= best_span.to - best_span.from then
                    best = node
                    best_span = { path = cursor.path, from = from, to = to }
                    best_is_qual_module = false
                end
            end
        end
        if node._tag == "Ast.TypeQualName" and type(node.module) == "string" and type(node.loc) == "table" and
            node.loc.filename == cursor_filename and node._module_decl then
            local from = byte_offset(cursor_text, node.loc, line_cache, cursor.path)
            if from and from <= cursor.offset and cursor.offset <= from + #node.module then
                local to = from + #node.module
                if not best_span or to - from <= best_span.to - best_span.from then
                    best = node
                    best_span = { path = cursor.path, from = from, to = to }
                    best_is_qual_module = true
                end
            end
        end
        for key, child in pairs(node) do
            if type(child) == "table" and (type(key) ~= "string" or key:byte(1) ~= 95) then
                visit(child)
            end
        end
    end
    visit(mod.ast)
    if not best then return nil end

    if best_is_qual_module then
        local mdecl = best._module_decl
        local mtyp = type(mdecl) == "table" and (mdecl._declared_type or mdecl._type or mdecl.type) or nil
        if type(mtyp) == "table" and mtyp._tag == "Type.Module" then
            local res = { at = best_span, signature = "module " .. tostring(mtyp.name or best.module) }
            local secs = build_module_sections(mtyp)
            if secs and #secs > 0 then res.sections = secs end
            local doc = mtyp._documentation
            if type(doc) == "table" then
                if type(doc.summary) == "string" and doc.summary ~= "" then res.summary = doc.summary end
                if type(doc.description) == "string" and doc.description ~= "" then res.description = doc.description end
            end
            return res
        end
    end

    local decl = best._decl or best._method or best._field
    local typ = best._declared_type or best._type or (type(decl) == "table" and (decl._declared_type or decl.type or decl._type))
    local name = best.name or best.method
    local signature, sections, owner_for_doc

    -- 1. Nominal aggregate (record/union/interface) summary when hovering a type or constructor.
    if is_type_or_ctor_hover(best, decl) then
        local owner = unwrap_nominal_owner(decl) or unwrap_nominal_owner(best) or unwrap_nominal_owner(typ)
        if owner then
            owner_for_doc = owner
            local owner_mod = type(owner.name) == "string" and owner.name:match("^(.*)%.[^.]+$") or nil
            signature, sections = build_aggregate_sections(owner, owner_mod == modname)
        end
    end

    -- 2. Module summary when hovering an imported module identifier.
    if not signature and type(typ) == "table" and typ._tag == "Type.Module" then
        signature = "module " .. tostring(typ.name or name)
        sections = build_module_sections(typ)
    end

    -- 3. Named callable signature (method, static method, module/local function, C function).
    if not signature then
        local dtag = type(decl) == "table" and decl._tag or nil
        if dtag == "Type.Method" or dtag == "Type.StaticMethod" then
            local target = (dtag == "Type.StaticMethod" and type(best._closed_generic_declaration) == "table")
                and best._closed_generic_declaration or decl
            signature = format_callable_type(target, nil, nil, name, target.paramnames, nil)
        elseif dtag == "Type.ModuleMember" and type(decl.type) == "table" then
            signature = format_callable_type(decl.type, decl.modname, ".", decl.name or name, decl.paramnames, nil)
        elseif dtag == "Ast.TopLevelFunc" or dtag == "Ast.TopLevelForeignFunc" then
            signature = format_callable_type(decl._declared_type or decl._type or typ, modname, ".", decl.name or name, extract_ast_param_names(decl), nil)
        elseif dtag == "Ast.TopLevelMethod" or dtag == "Ast.TopLevelStatic" or dtag == "Ast.InterfaceMethod" then
            signature = format_callable_type(decl._declared_type or decl._type or typ, modname, ".", name, extract_ast_param_names(decl), nil)
        elseif best._tag == "Ast.TopLevelFunc" or best._tag == "Ast.TopLevelForeignFunc" then
            signature = format_callable_type(typ, modname, ".", name, extract_ast_param_names(best), nil)
        elseif best._tag == "Ast.TopLevelMethod" or best._tag == "Ast.TopLevelStatic" or best._tag == "Ast.InterfaceMethod" then
            signature = format_callable_type(typ, modname, ".", name, extract_ast_param_names(best), nil)
        end
    end

    -- 4. Fallback value/variable/field signature.
    if not signature then
        if not typ and type(decl) == "table" and (decl._tag == "Type.Method" or decl._tag == "Type.StaticMethod") then
            typ = completion.callable(decl, false)
        end
        local rendered, ts = pcall(types.tostring, typ)
        if not rendered then return nil end
        signature = name .. ": " .. ts
    end

    local result = { at = best_span, signature = signature }
    if sections and #sections > 0 then result.sections = sections end

    local decl_span = nil
    if type(decl) == "table" and decl ~= best and type(decl.name) == "string" and decl._name_loc then
        decl_span = project_span(effective, decl._name_loc, #decl.name, line_cache)
    elseif type(owner_for_doc) == "table" and type(owner_for_doc.name) == "string" and owner_for_doc._name_loc then
        local short_n = owner_for_doc.name:match("([^.]+)$") or owner_for_doc.name
        decl_span = project_span(effective, owner_for_doc._name_loc, #short_n, line_cache)
    end
    if decl_span then result.declaration = decl_span end

    local doc = documentation.for_node(best)
        or (type(decl) == "table" and documentation.for_node(decl))
        or (type(owner_for_doc) == "table" and owner_for_doc._documentation)
    if type(doc) == "table" then
        if type(doc.summary) == "string" and doc.summary ~= "" then result.summary = doc.summary end
        if type(doc.description) == "string" and doc.description ~= "" then result.description = doc.description end
        local visible_tags = {}
        for _, tag in ipairs(doc.tags or {}) do
            if tag.name == "dts_origin" then
                local parsed = dts.parse_origin_tag(tag.value)
                if parsed then
                    local origin_base = infer_decl_origin_base(decl_span, decl, owner_for_doc, owners, cursor.path)
                    local resolved = resolve_origin_path(origin_base, parsed.path)
                    result.origin = {
                        path = resolved or parsed.path,
                        line = parsed.line,
                        col = parsed.col,
                        end_col = parsed.end_col,
                    }
                end
            elseif tag.name ~= "module" and tag.name ~= "name" and tag.name ~= "class" then
                visible_tags[#visible_tags + 1] = { name = tag.name, value = tag.value }
            end
        end
        if #visible_tags > 0 then result.tags = visible_tags end
    end
    return result
end

-- The module that owns the cursor's file, loaded as the only root; nil for a
-- file the target does not select. Reuses clean `cached_source_entries` for
-- unchanged dependencies.
local function load_cursor_module(self, context, effective, cursor, force_cursor_dirty)
    local modules, owners = project_modules(context, effective)
    local modname = owners[cursor.path]
    if not modname then return nil, nil, owners end
    local forced = force_cursor_dirty and { [modname] = true } or nil
    -- Cursor operations (`hover`, `complete`) read `module_cache` without mutating
    -- or publishing partial entries, preventing stale dependents from looking clean (`PG-1`).
    local cached_entries, dirty =
        partition_cached_modules(self, modules, owners, effective, forced, false)
    if not dirty[modname] and cached_entries[modname] then
        local entry = cached_entries[modname]
        if entry.ast and entry.ast._declared_registry then
            merge_registry(types.registry, entry.ast._declared_registry)
        end
        return entry, modname, owners
    end
    local loader = driver.defaultloader({}, {
        context = context,
        source_roots = { [modname] = true },
        cached_source_entries = cached_entries,
    })
    loader(modname)
    local mod = driver.imported[modname]
    return type(mod) == "table" and mod or nil, modname, owners
end

-- The declared type and documentation of the name under the cursor: the
-- innermost checked node whose written name covers it.
function Service:hover(files, cursor)
    check_cursor(files, cursor)
    validate_project_files(files)
    if cursor.path:match("%.d%.ts$") then return nil end
    if self.snapshot_cache and same_file_map(self.snapshot_cache.files, files) then
        local snap = self.snapshot_cache
        local modname = snap.owners and snap.owners[cursor.path]
        local mod = modname and snap.imported and snap.imported[modname]
        if mod and mod.ast then
            local prev_registry = types.registry
            types.registry = snap.registry or {}
            local ok_h, result = pcall(build_hover_result, snap.effective, files, modname, mod, cursor, snap.owners, snap.line_starts)
            types.registry = prev_registry
            if not ok_h then error(result, 0) end
            return result
        end
    end
    local effective = expand_dts_files(self, files)
    return with_context(self, effective, { analysis_only = true }, function(context)
        local mod, modname, owners = load_cursor_module(self, context, effective, cursor, false)
        if not mod or not mod.ast then return nil end
        local same_snap = self.snapshot_cache and same_file_map(self.snapshot_cache.files, files)
        local line_cache = (same_snap and self.snapshot_cache.line_starts) or {}
        local result = build_hover_result(effective, files, modname, mod, cursor, owners, line_cache)
        local registry = {}
        merge_registry(registry, types.registry)
        if mod.ast._declared_registry then merge_registry(registry, mod.ast._declared_registry) end
        local snap_imported = {}
        if same_snap then
            for k, v in pairs(self.snapshot_cache.imported or {}) do snap_imported[k] = v end
            merge_registry(registry, self.snapshot_cache.registry)
        end
        snap_imported[modname] = mod
        self.snapshot_cache = {
            files = copy_table(files),
            effective = effective,
            owners = owners,
            imported = snap_imported,
            registry = registry,
            line_starts = line_cache,
            diagnostics = (self.snapshot_cache and same_file_map(self.snapshot_cache.files, files))
                and self.snapshot_cache.diagnostics or nil,
        }
        return result
    end)
end

local COMPLETION_KINDS = { [2] = "method", [3] = "function", [5] = "field", [6] = "variable",
    [8] = "interface", [9] = "module", [13] = "union", [22] = "record", [25] = "type" }

-- The import strings that name a module this snapshot can load, spelled as
-- the parser normalizes them: each standard-library module by its canonical
-- name and its shorthand, and every other project module both as a module
-- and, for private collaboration, as an explicit `.titan` source import. A
-- spelling the parser would normalize to another module is not offered.
local function import_candidates(self, modules, own)
    local items = {}
    local function offer(label, modname, detail)
        if parser.normalize_import(label) == modname then
            items[#items + 1] = { label = label, kind = "module", detail = detail }
        end
    end
    for _, modname in ipairs(modules) do
        if modname ~= own then
            offer(modname, modname, "project module")
            offer(modname .. ".titan", modname, "project module source")
        end
    end
    for _, modname in ipairs(self.sdk_modules) do
        offer(modname, modname, "standard library")
        local short = modname:match("^titan%.(.+)$")
        if short then offer(short, modname, "standard library") end
    end
    table.sort(items, function(left, right) return util.bytewise_less(left.label, right.label) end)
    return items
end

-- Candidates at the cursor: module names inside an import string, otherwise
-- the checker's candidates from a private transformed snapshot. The caller's
-- files are never changed.
function Service:complete(files, cursor)
    check_cursor(files, cursor)
    validate_project_files(files)
    if cursor.path:match("%.d%.ts$") then return nil end
    local prepared = completion.prepare("./" .. cursor.path, files[cursor.path], cursor.offset)
    if not prepared then return nil end
    local effective = expand_dts_files(self, files)
    local replace = { path = cursor.path, from = prepared.replacement_start, to = prepared.replacement_end }
    if prepared.kind == "import" then
        return with_context(self, effective, { analysis_only = true }, function(context)
            local modules, owners = project_modules(context, effective)
            if not owners[cursor.path] then return nil end
            return { replace = replace, items = import_candidates(self, modules, owners[cursor.path]) }
        end)
    end
    local snapshot = {}
    for name, contents in pairs(effective) do snapshot[name] = contents end
    snapshot[cursor.path] = prepared.text
    local rows = with_context(self, snapshot, { analysis_only = true, completion = prepared.request },
        function(context)
            local mod = load_cursor_module(self, context, snapshot, cursor, true)
            return mod and mod.completion and mod.completion.candidates
        end)
    if not rows then return nil end
    local items = {}
    for _, row in ipairs(rows) do
        if row.available ~= false then
            local doc = row.documentation
            items[#items + 1] = { label = row.name, kind = COMPLETION_KINDS[row.kind] or "value",
                detail = row.detail, summary = doc and doc.summary ~= "" and doc.summary or nil }
        end
    end
    return { replace = replace, items = items }
end

-- The generated C of the `main` program: every project source module's
-- translation unit and headers, and the image entry declaring `identity`.
-- Language errors are diagnostics with no units.
function Service:emit_c(files, identity)
    if type(identity) ~= "string" or not identity:match("^" .. string.rep("[0-9a-f]", 64) .. "$") then
        error("image identity must be 64 lowercase hexadecimal digits", 0)
    end
    local effective, dts_result = expand_dts_files(self, files)
    if #dts_result.diagnostics > 0 then
        return { files = {}, units = {}, entry = "", providers = {},
            diagnostics = copy_dts_diagnostics(dts_result.diagnostics) }
    end
    return with_context(self, effective, { emit_c_only = true }, function(context)
        context.link_kind = "program"
        local loader = driver.defaultloader({}, { context = context, source_roots = { main = true } })
        local result = { files = {}, units = {}, entry = "", providers = {}, diagnostics = {} }
        local seen = {}
        local _, errors = checker.checkimport("main", loader)
        add_diagnostics(result.diagnostics, seen, errors)
        if #result.diagnostics > 0 then return result end
        if not checker.has_main(driver.imported.main.ast) then
            local _, owners = project_modules(context, effective)
            local main_file
            for path, owner in pairs(owners) do
                if owner == "main" and (not main_file or util.bytewise_less(path, main_file)) then main_file = path end
            end
            result.diagnostics[1] = { message = "the main module must declare function main(args: {string}): integer",
                severity = "error", path = main_file, line = main_file and 1, col = main_file and 1 }
            return result
        end
        local finalized, finalize_errors = driver.finalize_resolver_context(context)
        if not finalized then
            add_diagnostics(result.diagnostics, seen, finalize_errors)
            return result
        end
        local sources, source_imported = {}, {}
        for name in pairs(context.source_names) do
            sources[#sources + 1] = name
            local mod = driver.imported[name]
            for _, node in ipairs(mod and mod.ast or {}) do
                if not node._ignore and node._tag == "Ast.TopLevelImport" and node._source_import then
                    source_imported[node.modname] = true
                end
            end
        end
        table.sort(sources, util.bytewise_less)
        for _, name in ipairs(sources) do
            local emitted, emit_error = driver.emit_module_c(context, name, {
                seal_locals = not source_imported[name],
            })
            if not emitted then error(emit_error, 0) end
            result.files[emitted.unit.filename] = emitted.unit.code
            result.units[#result.units + 1] = emitted.unit.filename
            for _, header in ipairs(emitted.headers) do
                result.files[header.filename] = header.contents
            end
        end
        result.entry = ENTRY
        -- The archives this program links, in link order. Whoever links must
        -- check each fetched archive against its `archive_sha256` first.
        result.providers = driver.browser_link_providers(context)
        result.files[ENTRY] = driver.browser_entrypoint_contents("main", nil, { context = context }) ..
            browsertrace.declaration(identity)
        return result
    end)
end

-- Generate virtual `.browser.titan`, per-file `.bindings.mjs`, and combined
-- bindings from any `.d.ts` files in the project snapshot.
function Service:generate_dts(files)
    local _, dts_result = expand_dts_files(self, files)
    local out_files = {}
    for k, v in pairs(dts_result.files or {}) do out_files[k] = v end
    local out_bindings = {}
    for k, v in pairs(dts_result.bindings or {}) do out_bindings[k] = v end
    local imports = {}
    for index, item in ipairs(dts_result.imports or {}) do imports[index] = item end
    local requested_roots = {}
    for index, item in ipairs(dts_result.requested_roots or {}) do requested_roots[index] = item end
    local requested_global_anchors = {}
    for index, item in ipairs(dts_result.requested_global_anchors or {}) do requested_global_anchors[index] = item end
    return {
        files = out_files,
        bindings = out_bindings,
        combined_bindings = dts_result.combined_bindings,
        imports = imports,
        requested_roots = requested_roots,
        requested_global_anchors = requested_global_anchors,
        diagnostics = copy_dts_diagnostics(dts_result.diagnostics),
    }
end

-- Strips `.debug_*` from a freshly linked Wasm image, extracts its pre-opt
-- source map, and classifies its link-gated browser capabilities from the
-- image's import section (`browserlink.storage/process/threads`).
function playground.prepare_trace(linked)
    local image, map = browsertrace.dwarf_map(linked, IMAGE .. ".map", IMAGE)
    if not image then return nil, map end
    local info, err = staticmetadata.browser_trace_image(image, IMAGE)
    if not info then return nil, err end
    return {
        wasm = image,
        map = map,
        capabilities = {
            storage = browserlink.storage(info.imports),
            process = browserlink.process(info.imports),
            threads = browserlink.threads(info.imports),
        },
    }
end

-- The published image of an optimized link: the stripped Wasm, its source
-- map and trace table, the loader module embedding factory and loader, and,
-- for an image that links the storage, process or thread runtimes, those
-- runtime sources and companions. When `precomputed_map` is supplied (from
-- `prepare_trace` rewritten through `wasm-opt -ism/-osm/-osu`), `linked` must
-- already have no `.debug_*` sections and `dwarf_map` is skipped.
function playground.build_trace(linked, identity, factory, loader, storage, threads, precomputed_map)
    local image, map
    if precomputed_map ~= nil then
        if type(precomputed_map) ~= "string" then
            return nil, "precomputed source map must be a string"
        end
        local stripped, strip_err = browsertrace.check_stripped(linked, IMAGE)
        if not stripped then return nil, strip_err end
        image, map = linked, precomputed_map
    else
        image, map = browsertrace.dwarf_map(linked, IMAGE .. ".map", IMAGE)
        if not image then return nil, map end
    end
    local inventory, err, oversized = browserlink.image_inventory(image)
    if not inventory then
        if oversized then
            local location, source_error = browsertrace.function_source(map, oversized)
            err = err .. (location and ("; first mapped source " .. location) or
                ("; source unavailable (" .. tostring(source_error) .. ")"))
        end
        return nil, err
    end
    local trace
    map, trace = browsertrace.rewrite(image, map, identity, IMAGE .. ".map")
    if not map then return nil, trace end
    local linked_storage, embedded, companions = browserlink.storage(inventory.imports), nil, {}
    local linked_process, process_source = browserlink.process(inventory.imports), nil
    if linked_storage then
        if type(storage) ~= "table" then
            return nil, "this image links the browser storage runtime; pass the bundle's storage sources"
        end
        for _, key in ipairs(linked_storage == "sql" and { "vfs", "worker", "sql", "sqlite" } or { "vfs", "worker" }) do
            if type(storage[key]) ~= "string" then
                return nil, "the bundle's storage source '" .. key .. "' must be a string"
            end
        end
        local worker, sqlite = browserlink.companion_names(IMAGE)
        embedded = { vfs = storage.vfs }
        companions[1] = { name = worker, bytes = browserlink.worker_module(storage.worker, identity) }
        if linked_storage == "sql" then
            embedded.sql = storage.sql
            embedded.sqlite_sha256 = sha256.hex_via(require("titan")._sha256_binary, storage.sqlite)
            companions[2] = { name = sqlite, bytes = storage.sqlite }
        end
    end
    if linked_process then
        if type(storage) ~= "table" then
            return nil, "this image links the browser process runtime; pass the bundle's process source"
        end
        if type(storage.process) ~= "string" then
            return nil, "the bundle's process source 'process' must be a string"
        end
        process_source = storage.process
    end
    local linked_threads, thread_source = browserlink.threads(inventory.imports), nil
    if linked_threads then
        local thread_arg = threads
        if thread_arg == nil and type(storage) == "table" then thread_arg = storage.threads end
        if type(thread_arg) ~= "string" then
            return nil, "this image links the browser thread runtime; pass the bundle's thread source"
        end
        thread_source = thread_arg
    end
    local module
    module, err = browserlink.embed(factory, loader, IMAGE, identity, embedded, process_source, thread_source)
    if not module then return nil, err end
    return {
        mjs = module,
        wasm = image,
        trace = trace,
        map = map,
        companions = companions,
        capabilities = {
            storage = linked_storage,
            process = linked_process,
            threads = linked_threads,
        },
    }
end

-- The titanc.wasm protocol, private to that host and its titanc.mjs adapter.
-- A message is a little-endian u32 count of u32-length-prefixed byte
-- strings. Requests name an operation then its arguments (file maps as
-- path/contents pairs, byte offsets in decimal); replies are `ok` and a JSON
-- result, or `error` and a message. Image bytes travel as further strings.
local ARRAY, NULL = {}, {}

local function array(list)
    return setmetatable(list or {}, ARRAY)
end

local ESCAPES = { ['"'] = '\\"', ['\\'] = '\\\\', ['\n'] = '\\n', ['\r'] = '\\r', ['\t'] = '\\t' }
local function encode_json(value, out)
    local kind = type(value)
    if value == nil or value == NULL then
        out[#out + 1] = "null"
    elseif kind == "boolean" then
        out[#out + 1] = tostring(value)
    elseif math.type(value) == "integer" then
        out[#out + 1] = string.format("%d", value)
    elseif kind == "string" then
        out[#out + 1] = '"' .. value:gsub('[%c"\\]', function(char)
            return ESCAPES[char] or string.format("\\u%04x", char:byte())
        end) .. '"'
    elseif kind == "table" and (getmetatable(value) == ARRAY or value[1] ~= nil) then
        out[#out + 1] = "["
        for index, item in ipairs(value) do
            if index > 1 then out[#out + 1] = "," end
            encode_json(item, out)
        end
        out[#out + 1] = "]"
    elseif kind == "table" then
        local keys = {}
        for key in pairs(value) do keys[#keys + 1] = key end
        table.sort(keys, util.bytewise_less)
        out[#out + 1] = "{"
        for index, key in ipairs(keys) do
            if index > 1 then out[#out + 1] = "," end
            encode_json(key, out)
            out[#out + 1] = ":"
            encode_json(value[key], out)
        end
        out[#out + 1] = "}"
    else
        error("cannot encode " .. kind .. " as JSON", 0)
    end
    return out
end

-- A provider lock on the wire: a canonical JSON object of string fields.
local function decode_lock(bytes)
    local lock, position = {}, 2
    if bytes:sub(1, 1) ~= "{" then error("malformed provider lock", 0) end
    while bytes ~= "{}" do
        local key, value, after = bytes:match('^"([^"\\%c]*)":"([^"\\%c]*)"()', position)
        if not key or lock[key] ~= nil then error("malformed provider lock", 0) end
        lock[key] = value
        local separator = bytes:sub(after, after)
        position = after + 1
        if separator == "}" then break end
        if separator ~= "," then error("malformed provider lock", 0) end
    end
    if table.concat(encode_json(lock, {})) ~= bytes then error("provider lock is not canonical JSON", 0) end
    return lock
end

local function decode_message(bytes)
    local count, position = string.unpack("<I4", bytes)
    local strings = {}
    for index = 1, count do strings[index], position = string.unpack("<s4", bytes, position) end
    if position ~= #bytes + 1 then error("malformed titanc request", 0) end
    return strings
end

local function encode_message(...)
    local strings = table.pack(...)
    local parts = { string.pack("<I4", strings.n) }
    for index = 1, strings.n do parts[index + 1] = string.pack("<s4", strings[index]) end
    return table.concat(parts)
end

local function file_map(strings, first)
    local files = {}
    for index = first, #strings, 2 do
        if strings[index + 1] == nil or files[strings[index]] ~= nil then error("malformed project files", 0) end
        files[strings[index]] = strings[index + 1]
    end
    return files
end

local function cursor(strings)
    return { path = strings[2], offset = math.tointeger(tonumber(strings[3])) }
end

local function ok(value)
    return encode_message("ok", table.concat(encode_json(value, {})))
end

local operations = {}

function operations.check(service, strings)
    return ok(array(service:check(file_map(strings, 2))))
end

function operations.hover(service, strings)
    local result = service:hover(file_map(strings, 4), cursor(strings))
    if result then
        if result.sections then
            array(result.sections)
            for _, sec in ipairs(result.sections) do array(sec.lines) end
        end
        if result.tags then array(result.tags) end
    end
    return ok(result)
end

function operations.complete(service, strings)
    local result = service:complete(file_map(strings, 4), cursor(strings))
    if result then array(result.items) end
    return ok(result)
end

function operations.emit_c(service, strings)
    local result = service:emit_c(file_map(strings, 3), strings[2])
    array(result.units)
    array(result.diagnostics)
    array(result.providers)
    return ok(result)
end

function operations.generate_dts(service, strings)
    local result = service:generate_dts(file_map(strings, 2))
    return ok({
        files = result.files,
        bindings = result.bindings,
        combined_bindings = result.combined_bindings ~= nil and result.combined_bindings or NULL,
        imports = array(result.imports),
        requested_roots = array(result.requested_roots),
        requested_global_anchors = array(result.requested_global_anchors),
        diagnostics = array(result.diagnostics),
    })
end

local function wire_capabilities(capabilities)
    local caps = capabilities or {}
    return {
        storage = caps.storage or NULL,
        process = caps.process == true,
        threads = caps.threads == true,
    }
end

function operations.prepare_trace(_, strings)
    if #strings ~= 2 then error("malformed prepare_trace request", 0) end
    local prepared, err = playground.prepare_trace(strings[2])
    if not prepared then error(err, 0) end
    return encode_message("ok", table.concat(encode_json(wire_capabilities(prepared.capabilities), {})),
        prepared.wasm, prepared.map)
end

-- The bundle's optional runtime sources and precomputed source map follow the
-- loader as explicitly tagged entries so payload bytes can never collide with
-- tags:
--   - ("storage", vfs, sql, worker, sqlite),
--   - ("process", source),
--   - ("threads", source),
--   - ("map", source_map).
function operations.build_trace(_, strings)
    local index, storage, process, threads, precomputed_map = 6, nil, nil, nil, nil
    while strings[index] ~= nil do
        local tag = strings[index]
        if tag == "storage" then
            if storage ~= nil or strings[index + 4] == nil then
                error("incomplete browser storage sources", 0)
            end
            storage = {
                vfs = strings[index + 1], sql = strings[index + 2],
                worker = strings[index + 3], sqlite = strings[index + 4],
            }
            index = index + 5
        elseif tag == "process" then
            if process ~= nil then
                error("duplicate browser process source", 0)
            elseif strings[index + 1] == nil then
                error("incomplete browser process source", 0)
            end
            process = strings[index + 1]
            index = index + 2
        elseif tag == "threads" then
            if threads ~= nil then
                error("duplicate browser thread source", 0)
            elseif strings[index + 1] == nil then
                error("incomplete browser thread source", 0)
            end
            threads = strings[index + 1]
            index = index + 2
        elseif tag == "map" then
            if precomputed_map ~= nil then
                error("duplicate precomputed source map", 0)
            elseif strings[index + 1] == nil then
                error("incomplete precomputed source map", 0)
            end
            precomputed_map = strings[index + 1]
            index = index + 2
        else
            error("unknown build_trace section " .. string.format("%q", tostring(tag)), 0)
        end
    end
    if process ~= nil then
        storage = storage or {}
        storage.process = process
    end
    local image, err
    if precomputed_map ~= nil then
        image, err = playground.build_trace(strings[2], strings[3], strings[4], strings[5], storage, threads,
            precomputed_map)
    elseif threads ~= nil then
        image, err = playground.build_trace(strings[2], strings[3], strings[4], strings[5], storage, threads)
    else
        image, err = playground.build_trace(strings[2], strings[3], strings[4], strings[5], storage)
    end
    if not image then error(err, 0) end
    local names, files = array(), {}
    for index, companion in ipairs(image.companions) do
        names[index], files[index] = companion.name, companion.bytes
    end
    local meta = { companions = names, capabilities = wire_capabilities(image.capabilities) }
    return encode_message("ok", table.concat(encode_json(meta, {})), image.mjs, image.wasm, image.trace, image.map,
        table.unpack(files))
end

-- The request handler titanc.wasm keeps: `open` first, with the catalog,
-- analysis-target and absent-modules bytes; then any operation.
function playground.host()
    local service
    return function(request)
        local called, reply = xpcall(function()
            local strings = decode_message(request)
            local operation = strings[1]
            if operation == "open" then
                -- After the three fixed parts: `(lock, catalog)` pairs, each
                -- lock as canonical JSON bytes.
                if #strings < 4 or #strings % 2 ~= 0 then error("malformed open request", 0) end
                local providers = {}
                for index = 5, #strings, 2 do
                    providers[#providers + 1] = { lock = decode_lock(strings[index]), catalog = strings[index + 1] }
                end
                local opened, err = playground.open({ catalog = strings[2], analysis_target = strings[3],
                    absent_modules = strings[4], providers = providers })
                if not opened then error(err, 0) end
                service = opened
                return ok(true)
            end
            if not service then error("the playground compiler is not open", 0) end
            local handler = operations[operation]
            if not handler then error("unknown playground operation " .. tostring(operation), 0) end
            return handler(service, strings)
        end, function(err)
            return type(err) == "string" and err or debug.traceback(tostring(err))
        end)
        if called then return reply end
        return encode_message("error", reply)
    end
end

return playground
