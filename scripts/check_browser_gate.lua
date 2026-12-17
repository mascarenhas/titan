#!/usr/bin/env lua
-- Zero-legacy ABI 3 browser stdlib gate helper (imports, test output, lint roots).
-- Uses only pure Lua + scripts/browser_imports.lua + scripts/browser_stdlib_inventory.lua
-- + spec/support/check_stdlib_test_output.lua (zero titan-compiler/*.lua dependencies).

local action = arg[1]

local function fail(msg)
    io.stderr:write("browser-gate: ", tostring(msg), "\n")
    os.exit(1)
end

local function read_file(path)
    local f, err = io.open(path, "rb")
    if not f then return fail("cannot read " .. tostring(path) .. ": " .. tostring(err)) end
    local data = f:read("a")
    f:close()
    return data
end

local function read_lines(path)
    local out = {}
    for line in read_file(path):gmatch("[^\r\n]+") do
        if line ~= "" then out[#out + 1] = line end
    end
    return out
end

local function uleb(bytes, pos)
    local result, shift = 0, 0
    while true do
        local b = bytes:byte(pos)
        if not b then fail("truncated LEB128 in Wasm binary") end
        pos = pos + 1
        result = result | ((b & 0x7f) << shift)
        if (b & 0x80) == 0 then return result, pos end
        shift = shift + 7
        if shift > 35 then fail("invalid LEB128 in Wasm binary") end
    end
end

local valtype_names = {
    [0x7f] = "i32", [0x7e] = "i64", [0x7d] = "f32", [0x7c] = "f64",
    [0x7b] = "v128", [0x70] = "funcref", [0x6f] = "externref",
}

local function read_valtype(bytes, pos)
    local b = bytes:byte(pos)
    if not b then fail("truncated valtype in Wasm binary") end
    return valtype_names[b] or string.format("0x%02x", b), pos + 1
end

local function parse_wasm_imports(bytes, path)
    if bytes:sub(1, 8) ~= "\0asm\1\0\0\0" then fail("not a Wasm module: " .. path) end
    local pos, len = 9, #bytes
    local types, imports = {}, {}
    while pos <= len do
        local id = bytes:byte(pos); pos = pos + 1
        local size; size, pos = uleb(bytes, pos)
        local end_pos = pos + size
        if end_pos - 1 > len then fail("truncated Wasm section in " .. path) end
        if id == 1 then
            local count; count, pos = uleb(bytes, pos)
            for t = 0, count - 1 do
                local form = bytes:byte(pos); pos = pos + 1
                if form ~= 0x60 then fail("unsupported Wasm type form in " .. path) end
                local np; np, pos = uleb(bytes, pos)
                local params = {}
                for j = 1, np do params[j], pos = read_valtype(bytes, pos) end
                local nr; nr, pos = uleb(bytes, pos)
                local results = {}
                for j = 1, nr do results[j], pos = read_valtype(bytes, pos) end
                types[t] = "(" .. table.concat(params, ",") .. ")->(" .. table.concat(results, ",") .. ")"
            end
        elseif id == 2 then
            local count; count, pos = uleb(bytes, pos)
            for _ = 1, count do
                local ml; ml, pos = uleb(bytes, pos)
                local mod = bytes:sub(pos, pos + ml - 1); pos = pos + ml
                local nl; nl, pos = uleb(bytes, pos)
                local name = bytes:sub(pos, pos + nl - 1); pos = pos + nl
                local kind_byte = bytes:byte(pos); pos = pos + 1
                local kind, sig
                if kind_byte == 0 then
                    local idx; idx, pos = uleb(bytes, pos)
                    kind, sig = "function", types[idx] or ("type#" .. tostring(idx))
                elseif kind_byte == 1 then
                    pos = pos + 1
                    local flags = bytes:byte(pos); pos = pos + 1
                    local _; _, pos = uleb(bytes, pos)
                    if (flags & 1) ~= 0 then _, pos = uleb(bytes, pos) end
                    kind, sig = "table", "table"
                elseif kind_byte == 2 then
                    local flags = bytes:byte(pos); pos = pos + 1
                    local _; _, pos = uleb(bytes, pos)
                    if (flags & 1) ~= 0 then _, pos = uleb(bytes, pos) end
                    kind, sig = "memory", ((flags & 2) ~= 0) and "shared" or "unshared"
                elseif kind_byte == 3 then
                    local vt; vt, pos = read_valtype(bytes, pos)
                    local mut = bytes:byte(pos); pos = pos + 1
                    kind, sig = "global", (mut == 1 and "mut " or "const ") .. vt
                elseif kind_byte == 4 then
                    pos = pos + 1
                    local idx; idx, pos = uleb(bytes, pos)
                    kind, sig = "tag", types[idx] or ("type#" .. tostring(idx))
                else
                    fail("unknown Wasm import kind " .. tostring(kind_byte) .. " in " .. path)
                end
                imports[#imports + 1] = { mod = mod, name = name, kind = kind, sig = sig }
            end
        end
        pos = end_pos
    end
    return imports
end

if action == "imports" then
    local class_list = arg[2]
    if not class_list or not arg[3] then
        fail("usage: check_browser_gate.lua imports CLASS[,CLASS...] WASM...")
    end
    local allowed_classes = {}
    for cls in class_list:gmatch("[^,]+") do allowed_classes[cls] = true end
    local manifest = dofile("scripts/browser_imports.lua")
    local allowed = {}
    for _, row in ipairs(manifest.imports) do
        if allowed_classes[row[1]] then
            local key = row[2] .. "." .. row[3]
            allowed[key] = allowed[key] or {}
            allowed[key][row[4]] = true
        end
    end
    local count = 0
    for i = 3, #arg do
        local wasm_path = arg[i]
        local imps = parse_wasm_imports(read_file(wasm_path), wasm_path)
        for _, imp in ipairs(imps) do
            local key = imp.mod .. "." .. imp.name
            if imp.name:match("^invoke_") then
                fail(wasm_path .. ": forbidden legacy invoke_* import: " .. key)
            end
            local actual = imp.kind == "function" and imp.sig or imp.kind
            local expected = allowed[key]
            if not expected or not expected[actual] then
                fail(string.format("%s: disallowed Wasm import %s (%s %s) for classes [%s]",
                    wasm_path, key, imp.kind, imp.sig, class_list))
            end
        end
        count = count + 1
    end
    print(string.format("Browser image imports: %d image(s) use only reviewed imports for %s.", count, class_list))
elseif action == "output" then
    local roots_path, filter, log_path = arg[2], arg[3], arg[4]
    if not roots_path or filter == nil or not log_path then
        fail("usage: check_browser_gate.lua output ROOTS_FILE FILTER LOG_FILE")
    end
    local _, final_counts, validate_union = dofile("spec/support/check_stdlib_test_output.lua")
    local roots = read_lines(roots_path)
    local counts = {}
    for _, root in ipairs(roots) do counts[root] = 0 end
    local contents = read_file(log_path)
    local result, err = validate_union({ { id = "stdlib", contents = contents, owners = roots } }, roots, filter ~= "")
    local summary = final_counts(contents)
    local cases = result and result.cases or {}
    for name in pairs(cases) do
        for _, root in ipairs(roots) do
            if name:sub(1, #root + 1) == root .. "." then counts[root] = counts[root] + 1; break end
        end
    end
    local owners = 0
    for _, root in ipairs(roots) do
        if counts[root] > 0 then owners = owners + 1 end
    end
    if summary then
        print(string.format("Browser stdlib gate: selected=%d passed=%d skipped=%d failed=%d owners=%d/%d images=1%s.",
            summary.count, summary.passed, summary.skipped, summary.failed, owners, #roots,
            filter ~= "" and " (filtered)" or ""))
    else
        print("Browser stdlib gate: incomplete; final counts unavailable.")
    end
    if not result then fail(err) end
    if filter == "" then
        local inv = dofile("scripts/browser_stdlib_inventory.lua")
        local image_owners = {}
        for _, root in ipairs(roots) do image_owners[root] = true end
        local passed_set, failed_set, skipped_set = {}, {}, {}
        for raw_line in (contents .. "\n"):gmatch("([^\n]*)\n") do
            local line = raw_line:gsub("\r$", "")
            local ok_name = line:match("^%[       OK %] (.+) %(%d+%.%d%d ms%)$")
            if ok_name then passed_set[ok_name] = true end
            local fail_name = line:match("^%[  FAILED  %] (.+) %(%d+%.%d%d ms%)$")
            if fail_name then failed_set[fail_name] = true end
            local skip_body = line:match("^%[  SKIPPED %] (.+) %(%d+%.%d%d ms%)$")
            if skip_body then
                local sname = skip_body:match("^(.-) %(.+%)$") or skip_body
                skipped_set[sname] = true
            end
        end
        local function owner_of(id)
            for root in pairs(image_owners) do
                if id:sub(1, #root + 1) == root .. "." then return root end
            end
        end
        local function check_ref(ref, label)
            if type(ref) ~= "string" or ref == "" or ref:find(" ", 1, true) then return end
            if not owner_of(ref) then return end
            if failed_set[ref] then fail("named inventory test failed (" .. label .. "): " .. ref) end
            if skipped_set[ref] then fail("named inventory test skipped (" .. label .. "): " .. ref) end
            if not passed_set[ref] then fail("named inventory test did not pass (" .. label .. "): " .. ref) end
        end
        for mod_name, entry in pairs(inv) do
            if type(entry) == "table" then
                if type(entry.tests) == "table" then
                    for _, ref in ipairs(entry.tests) do check_ref(ref, mod_name) end
                end
                if type(entry.members) == "table" then
                    for _, row in ipairs(entry.members) do
                        if type(row) == "table" then check_ref(row[3], mod_name .. "." .. tostring(row[1])) end
                    end
                end
            end
        end
        print("Browser stdlib inventory evidence: every named image test passed.")
    end
elseif action == "lint-roots" then
    local tree = arg[2]
    if not tree then fail("usage: check_browser_gate.lua lint-roots TREE --native ROOTS... --browser ROOTS...") end
    local lfs_ok, lfs = pcall(require, "lfs")
    if not lfs_ok then fail("lint-roots requires luafilesystem") end
    local roots, mode = {}, nil
    for i = 3, #arg do
        if arg[i] == "--native" or arg[i] == "--browser" then mode = arg[i]
        else
            if not mode then fail("expected --native or --browser before root name: " .. arg[i]) end
            roots[arg[i]] = true
        end
    end
    local variants = { native = true, linux = true, darwin = true, windows = true, browser = true }
    local function module_owner(rel)
        local stem = rel:gsub("%.titan$", "")
        local parts = {}
        for part in stem:gmatch("[^/]+") do parts[#parts + 1] = part end
        local leaf = parts[#parts]
        local base, suffix = leaf:match("^(.+)%.([^.]+)$")
        if base and variants[suffix] then parts[#parts] = base end
        local direct = table.concat(parts, ".")
        if roots[direct] then return direct end
        if #parts >= 2 then
            parts[#parts] = nil
            local folder = table.concat(parts, ".")
            if roots[folder] then return folder end
        end
        return nil
    end
    local uncovered = {}
    local function walk(dir, prefix)
        for name in lfs.dir(dir) do
            if name ~= "." and name ~= ".." then
                local full = dir .. "/" .. name
                local rel = prefix == "" and name or (prefix .. "/" .. name)
                local attr = lfs.attributes(full)
                if attr and attr.mode == "directory" then
                    walk(full, rel)
                elseif attr and attr.mode == "file" and name:match("%.titan$") then
                    if not module_owner(rel) then uncovered[#uncovered + 1] = rel end
                end
            end
        end
    end
    walk(tree, "")
    table.sort(uncovered)
    if #uncovered > 0 then
        fail("uncovered test-tree sources:\n  " .. table.concat(uncovered, "\n  "))
    end
    print("Browser stdlib lint roots: every .titan source under " .. tree .. " is covered.")
else
    fail("unknown action: " .. tostring(action) .. " (expected imports, output, or lint-roots)")
end
