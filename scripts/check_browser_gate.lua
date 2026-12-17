#!/usr/bin/env lua
-- Zero-legacy ABI 3 browser stdlib gate helper (imports, closure, output, lint-roots).
-- Uses only pure Lua + scripts/browser_imports.lua + scripts/browser_stdlib_inventory.lua
-- + spec/support/check_stdlib_test_output.lua (zero titan-compiler/*.lua dependencies).

local action = arg[1]

local function fail(msg)
    io.stderr:write("browser-gate: ", tostring(msg), "\n")
    os.exit(1)
end

local function bytewise_less(a, b)
    local la, lb = #a, #b
    local n = la < lb and la or lb
    for i = 1, n do
        local ba, bb = a:byte(i), b:byte(i)
        if ba ~= bb then return ba < bb end
    end
    return la < lb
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

local function parse_wasm_function_names(bytes, path)
    if bytes:sub(1, 8) ~= "\0asm\1\0\0\0" then fail("not a Wasm module: " .. path) end
    local pos, len = 9, #bytes
    local names = {}
    while pos <= len do
        local id = bytes:byte(pos); pos = pos + 1
        local size; size, pos = uleb(bytes, pos)
        local end_pos = pos + size
        if end_pos - 1 > len then fail("truncated Wasm section in " .. path) end
        if id == 0 then
            local nl; nl, pos = uleb(bytes, pos)
            local sec_name = bytes:sub(pos, pos + nl - 1); pos = pos + nl
            if sec_name == "name" then
                while pos < end_pos do
                    local sub_id = bytes:byte(pos); pos = pos + 1
                    local sub_size; sub_size, pos = uleb(bytes, pos)
                    local sub_end = pos + sub_size
                    if sub_id == 1 then
                        local count; count, pos = uleb(bytes, pos)
                        for _ = 1, count do
                            local _; _, pos = uleb(bytes, pos)
                            local fl; fl, pos = uleb(bytes, pos)
                            names[#names + 1] = bytes:sub(pos, pos + fl - 1)
                            pos = pos + fl
                        end
                    end
                    pos = sub_end
                end
            end
        end
        pos = end_pos
    end
    return names
end

-- Exact inventory test reference rules matching scripts/browser_stdlib.lua:818-906.
local function test_reference(test)
    if type(test) ~= "string" then return nil end
    if test:match("^os%.browser_tests:[^%s]+$") then return "harness" end
    if not test:match("^[%w_]+%.[%w_.]*[%w_]$") or test:find("..", 1, true) then return nil end
    return select(2, test:gsub("%.", "")) == 1 and "owner" or "case"
end

local function collect_test_references(inventory)
    local result = {}
    local function add(test, label)
        local kind = test_reference(test)
        if kind then
            result[#result + 1] = {
                test = test,
                kind = kind,
                label = label,
                owner = kind == "harness" and "os.browser_tests" or test:match("^[%w_]+%.[%w_]+"),
            }
        end
    end
    for _, row in ipairs(inventory.modules or {}) do add(row.test, row[1]) end
    for modname, rows in pairs(inventory.members or {}) do
        for _, row in ipairs(rows) do add(row[3], modname .. "." .. row[1]) end
    end
    for _, row in ipairs(inventory.stock_lua or {}) do add(row[3], "stock Lua " .. row[1]) end
    return result
end

-- A parent reports OK after its subtests whatever their outcome, so it counts
-- only when none of its descendants was skipped or failed.
local function collect_passed_cases(output)
    local passed, unfinished = {}, {}
    for raw in (output .. "\n"):gmatch("([^\n]*)\n") do
        local line = raw:gsub("\r$", "")
        local name = line:match("^%[       OK %] (.-) %(%d+%.%d%d ms%)$")
        if name then passed[name] = true end
        local other = line:match("^%[  SKIPPED %] (.*)$") or line:match("^%[  FAILED  %] (.*)$")
        if other then unfinished[#unfinished + 1] = other end
    end
    for name in pairs(passed) do
        local prefix = name .. "."
        for _, text in ipairs(unfinished) do
            if text:sub(1, #prefix) == prefix then
                passed[name] = nil
                break
            end
        end
    end
    local summary = output:match("OS%-STREAMS (%b{})")
    if summary and summary:find('"verdict":"PASS"', 1, true) then
        for name in (summary:match('"names":(%b[])') or ""):gmatch('"([^"]*)"') do
            passed["os.browser_tests:" .. name] = true
        end
    end
    return passed
end

local function require_inventory_evidence(inventory, output, owners)
    local passed = collect_passed_cases(output)
    local refs = collect_test_references(inventory)
    local checked, missing = 0, {}
    for _, reference in ipairs(refs) do
        if owners[reference.owner] then
            checked = checked + 1
            local found = passed[reference.test]
            if reference.kind == "owner" then
                local prefix = reference.test .. "."
                for name in pairs(passed) do
                    if name:sub(1, #prefix) == prefix then found = true; break end
                end
            end
            if not found then missing[#missing + 1] = reference.label .. ": " .. reference.test end
        end
    end
    if checked == 0 then
        return nil, "inventory evidence checked zero references for selected owners"
    end
    if #missing > 0 then
        table.sort(missing, bytewise_less)
        return nil, "inventory tests that did not pass:\n" .. table.concat(missing, "\n")
    end
    return checked
end

if action == "imports" then
    local class_list = arg[2]
    if not class_list or not arg[3] then
        fail("usage: check_browser_gate.lua imports CLASS[,CLASS...] WASM...")
    end
    local manifest = dofile("scripts/browser_imports.lua")
    local allowed_classes = {}
    for c in class_list:gmatch("[^,]+") do allowed_classes[c] = true end
    local allowed = {}
    for _, row in ipairs(manifest.imports) do
        if allowed_classes[row[1]] then
            local key = row[2] .. "." .. row[3]
            allowed[key] = allowed[key] or {}
            local sig = row[4]
            if sig == "memory" or sig == "shared memory" then
                allowed[key]["memory:" .. (sig == "shared memory" and "shared" or "unshared")] = true
            elseif type(sig) == "string" and sig:match("^tag ") then
                allowed[key]["tag:" .. sig:sub(5)] = true
            elseif type(sig) == "string" and sig:match("^global ") then
                allowed[key]["global:" .. sig:sub(8)] = true
            else
                allowed[key]["function:" .. tostring(sig)] = true
            end
        end
    end
    local count = 0
    for i = 3, #arg do
        local wasm_path = arg[i]
        local imps = parse_wasm_imports(read_file(wasm_path), wasm_path)
        for _, imp in ipairs(imps) do
            local key = imp.mod .. "." .. imp.name
            local entry = allowed[key]
            local sig_key = imp.kind .. ":" .. imp.sig
            if not entry or not entry[sig_key] then
                fail(string.format("%s: disallowed Wasm import %s (%s %s) for classes [%s]",
                    wasm_path, key, imp.kind, imp.sig, class_list))
            end
        end
        count = count + 1
    end
    print(string.format("Browser image imports: %d image(s) use only imports listed for %s.", count, class_list))

elseif action == "closure" then
    local wasm_path = arg[2]
    if not wasm_path then fail("usage: check_browser_gate.lua closure WASM...") end
    local forbidden_prefixes = { "uv_", "SSL_", "OPENSSL_", "llhttp_", "sqlite3_" }
    local titan_sep = { ["\226\132\179"] = true, ["\226\132\153"] = true, ["\226\132\177"] = true }
    local function is_forbidden(sym)
        for _, p in ipairs(forbidden_prefixes) do
            if sym:sub(1, #p) == p then
                -- Allow Titan-mangled symbols of browser stdlib modules/tests (e.g. sqlite3_tests_...,
                -- titan_sqlite3_..., sqlite3_ℳ_...) while rejecting raw C library calls.
                if not sym:match("^sqlite3_tests_") and not titan_sep[sym:sub(#p + 1, #p + 3)] then
                    return true
                end
            end
        end
        return false
    end
    local checked = 0
    for i = 2, #arg do
        local p = arg[i]
        local bytes = read_file(p)
        for _, imp in ipairs(parse_wasm_imports(bytes, p)) do
            if is_forbidden(imp.name) then
                fail(p .. ": forbidden browser stdlib import symbol " .. imp.mod .. "." .. imp.name)
            end
        end
        for _, fname in ipairs(parse_wasm_function_names(bytes, p)) do
            if is_forbidden(fname) then
                fail(p .. ": forbidden browser stdlib linked function " .. fname)
            end
        end
        checked = checked + 1
    end
    print(string.format("Browser stdlib closure: %d Wasm image(s) contain zero native C library symbols.", checked))

elseif action == "output" then
    local roots_path, filter, log_path = arg[2], arg[3] or "", arg[4]
    if not roots_path or not log_path then
        fail("usage: check_browser_gate.lua output ROOTS FILTER LOG")
    end
    local _, final_counts, validate_union = dofile("spec/support/check_stdlib_test_output.lua")
    local roots = read_lines(roots_path)
    local counts = {}
    for _, root in ipairs(roots) do counts[root] = 0 end
    local contents = read_file(log_path)
    local result, err = validate_union({ { id = "stdlib", contents = contents, owners = roots } },
        roots, filter ~= "")
    local summary = final_counts(contents)
    local cases = result and result.cases or {}
    if not result then
        for raw_line, ending in (contents .. "\n"):gmatch("([^\n]*)\n()") do
            local line = ending <= #contents + 1 and raw_line:gsub("\r$", "") or raw_line
            local outcome = line:match("^(.-) %(%d+%.%d%d ms%)$")
            local name = outcome and (outcome:match("^%[       OK %] (.+)$") or
                outcome:match("^%[  FAILED  %] (.+)$"))
            local skipped = outcome and outcome:match("^%[  SKIPPED %] (.+)$")
            if skipped then name = skipped:match("^(.-) %((.*)%)$") end
            if name then cases[name] = true end
        end
    end
    local owners = 0
    for name in pairs(cases) do
        for _, root in ipairs(roots) do
            if name:sub(1, #root + 1) == root .. "." then counts[root] = counts[root] + 1; break end
        end
    end
    local function duration_text(hundredths)
        return string.format("%d.%02d", hundredths // 100, hundredths % 100)
    end
    if summary then
        print(string.format("Browser stdlib image stdlib: %d cases (%s ms total)",
            summary.count, duration_text(summary.elapsed)))
    else
        print("Browser stdlib image stdlib: incomplete; timing unavailable.")
    end
    for _, root in ipairs(roots) do
        local elapsed = summary and summary.owner_times[root]
        print(string.format("Browser stdlib owner %s: %d cases%s", root, counts[root],
            elapsed and (" (" .. duration_text(elapsed) .. " ms total)") or ""))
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
        local checked, ev_err = require_inventory_evidence(inv, contents, image_owners)
        if not checked then fail(ev_err) end
        print(string.format("Browser stdlib inventory evidence: every named image test passed (%d references).", checked))
    end

elseif action == "lint-roots" then
    local tree = arg[2]
    if not tree then fail("usage: check_browser_gate.lua lint-roots TREE --native ROOTS... --browser ROOTS...") end
    local lfs_ok, lfs = pcall(require, "lfs")
    if not lfs_ok then fail("lint-roots requires luafilesystem") end
    local mode = nil
    local native_list, browser_list = {}, {}
    for i = 3, #arg do
        if arg[i] == "--native" or arg[i] == "--browser" then
            mode = arg[i]
        else
            if not mode then fail("expected --native or --browser before root name: " .. arg[i]) end
            if mode == "--native" then
                native_list[#native_list + 1] = arg[i]
            else
                browser_list[#browser_list + 1] = arg[i]
            end
        end
    end
    if #native_list == 0 or #browser_list == 0 then
        fail("lint-roots requires nonempty --native and --browser root lists")
    end

    -- Target-specific variant-family selection matching Titan's source-selection contract:
    --   - *.browser.titan belongs strictly to --browser roots (never covered by native-only owners).
    --   - *.native/linux/darwin/windows.titan belongs strictly to --native roots (never covered by browser-only owners).
    --   - Plain <base>.titan in a family with <base>.native.titan is selected on browser;
    --     in a family with <base>.browser.titan is selected on native;
    --     otherwise selected on whichever target(s) list its owner!
    local native_variants = { native = true, linux = true, darwin = true, windows = true }
    local all_files = {}
    local dir_entries = {}
    local function scan(dir, rel_dir)
        local entries = {}
        for name in lfs.dir(dir) do
            if name ~= "." and name ~= ".." then entries[#entries + 1] = name end
        end
        table.sort(entries, bytewise_less)
        dir_entries[rel_dir] = entries
        for _, name in ipairs(entries) do
            local full = dir .. "/" .. name
            local rel = rel_dir == "" and name or (rel_dir .. "/" .. name)
            local attr = lfs.attributes(full)
            if attr and attr.mode == "directory" then
                scan(full, rel)
            elseif attr and attr.mode == "file" and name:match("%.titan$") then
                all_files[#all_files + 1] = rel
            end
        end
    end
    scan(tree, "")

    local function split_titan(filename)
        local stem = filename:match("^(.+)%.titan$")
        if not stem then return nil, nil end
        local base, suffix = stem:match("^(.+)%.([^.]+)$")
        if base and (suffix == "browser" or native_variants[suffix]) then
            return base, suffix
        end
        return stem, nil
    end

    local function select_family(entries, base, target)
        local chosen = {}
        local has_browser, has_native, has_os = false, false, false
        for _, name in ipairs(entries) do
            local b, suf = split_titan(name)
            if b == base then
                if suf == "browser" then has_browser = true
                elseif suf == "native" then has_native = true
                elseif native_variants[suf] then has_os = true end
            end
        end
        for _, name in ipairs(entries) do
            local b, suf = split_titan(name)
            if b == base then
                if target == "browser" then
                    if suf == "browser" or (suf == nil and not has_browser) then
                        chosen[#chosen + 1] = name
                    end
                else
                    -- Native targets select OS-specific, .native, or plain (unless shadowed by .native).
                    if native_variants[suf] or (suf == nil and not has_native) then
                        chosen[#chosen + 1] = name
                    end
                    local _ = has_os
                end
            end
        end
        return chosen
    end

    local covered = {}
    local function resolve_root(root, target)
        local slash = root:gsub("%.", "/")
        local parent = slash:match("^(.*)/[^/]+$") or ""
        local leaf = slash:match("([^/]+)$")
        local selected = {}
        -- Folder module?
        if dir_entries[slash] then
            local entries = dir_entries[slash]
            local main_files = select_family(entries, leaf, target)
            if #main_files > 0 then
                local seen_bases = {}
                for _, name in ipairs(entries) do
                    local b = split_titan(name)
                    if b and not seen_bases[b] then
                        seen_bases[b] = true
                        for _, f in ipairs(select_family(entries, b, target)) do
                            selected[#selected + 1] = slash .. "/" .. f
                        end
                    end
                end
                return selected
            end
        end
        -- Flat module?
        if dir_entries[parent] then
            for _, f in ipairs(select_family(dir_entries[parent], leaf, target)) do
                selected[#selected + 1] = (parent == "" and f or (parent .. "/" .. f))
            end
        end
        return selected
    end

    for _, root in ipairs(native_list) do
        local sel = resolve_root(root, "native")
        if #sel == 0 then fail("native lint root '" .. root .. "' selects no sources under " .. tree) end
        for _, f in ipairs(sel) do covered[f] = true end
    end
    for _, root in ipairs(browser_list) do
        local sel = resolve_root(root, "browser")
        if #sel == 0 then fail("browser lint root '" .. root .. "' selects no sources under " .. tree) end
        for _, f in ipairs(sel) do covered[f] = true end
    end

    local uncovered = {}
    for _, rel in ipairs(all_files) do
        if not covered[rel] then uncovered[#uncovered + 1] = rel end
    end
    table.sort(uncovered, bytewise_less)
    if #uncovered > 0 then
        fail("no native or browser lint root selects these test sources:\n  " .. table.concat(uncovered, "\n  "))
    end
    print(string.format("Stdlib lint roots: %d native and %d browser roots select all %d test sources.",
        #native_list, #browser_list, #all_files))
else
    fail("unknown action: " .. tostring(action) .. " (expected imports, closure, output, or lint-roots)")
end
