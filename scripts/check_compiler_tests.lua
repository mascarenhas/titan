#!/usr/bin/env lua
-- Zero-legacy ABI 3 compiler test partition inventory & output verifier.
-- Reuses spec/support/check_stdlib_test_output.lua's timing/count parsers.
local action = arg[1]

local function fail(msg)
    io.stderr:write("compiler-tests: ", tostring(msg), "\n")
    os.exit(1)
end

local function read_file(path)
    local f, err = io.open(path, "rb")
    if not f then return fail("cannot read " .. tostring(path) .. ": " .. tostring(err)) end
    local data = assert(f:read("a"))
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

local function bytewise_less(a, b)
    local la, lb = #a, #b
    local n = la < lb and la or lb
    for i = 1, n do
        local ba, bb = a:byte(i), b:byte(i)
        if ba ~= bb then return ba < bb end
    end
    return la < lb
end

local function discover_test_modules(tree)
    local lfs_ok, lfs = pcall(require, "lfs")
    if not lfs_ok then return fail("inventory requires luafilesystem") end
    local found = {}
    local variant_suffix = { native = true, linux = true, darwin = true, windows = true, browser = true }
    local function strip_variant(name)
        local stem = name:match("^(.+)%.titan$")
        if not stem then return nil, nil end
        local base, v = stem:match("^(.+)%.([^.]+)$")
        if base and variant_suffix[v] then return base, v end
        return stem, nil
    end
    local function is_test_name(stem)
        return stem:match("_test$") ~= nil or stem:match("_tests$") ~= nil or stem == "tests"
    end
    local function walk(dir, prefix)
        local entries = {}
        for name in lfs.dir(dir) do
            if name ~= "." and name ~= ".." then entries[#entries + 1] = name end
        end
        table.sort(entries, bytewise_less)
        -- Check whether this directory itself is a folder test module (dir/dir.titan).
        local leaf = prefix:match("([^.]+)$")
        if leaf and is_test_name(leaf) then
            for _, name in ipairs(entries) do
                local base, v = strip_variant(name)
                if base == leaf then
                    local attr = lfs.attributes(dir .. "/" .. name)
                    if attr and attr.mode == "file" then
                        found[prefix] = found[prefix] or { portable = false, native = false }
                        if v == "native" or v == "linux" or v == "darwin" or v == "windows" then
                            found[prefix].native = true
                        else
                            found[prefix].portable = true
                        end
                    end
                end
            end
            if found[prefix] then return end
        end
        for _, name in ipairs(entries) do
            local full = dir .. "/" .. name
            local attr = lfs.attributes(full)
            if attr and attr.mode == "directory" then
                walk(full, prefix == "" and name or (prefix .. "." .. name))
            elseif attr and attr.mode == "file" then
                local base, v = strip_variant(name)
                if base and is_test_name(base) then
                    local mod = prefix == "" and base or (prefix .. "." .. base)
                    found[mod] = found[mod] or { portable = false, native = false }
                    if v == "native" or v == "linux" or v == "darwin" or v == "windows" then
                        found[mod].native = true
                    else
                        found[mod].portable = true
                    end
                end
            end
        end
    end
    walk(tree, "compiler_tests")
    return found
end

if action == "inventory" then
    local tree = arg[2]
    if not tree then
        fail("usage: check_compiler_tests.lua inventory TREE --ffi ... --posix-host ... --linux-host ... --browser-gate ...")
    end
    local discovered = discover_test_modules(tree)
    if not discovered then return end
    local groups = { ffi = {}, ["posix-host"] = {}, ["linux-host"] = {}, ["browser-gate"] = {}, ["native-only"] = {} }
    local assigned, declared_native_only, mode, saw_native_only = {}, {}, nil, false
    for i = 3, #arg do
        local tok = arg[i]
        if tok == "--ffi" or tok == "--posix-host" or tok == "--linux-host" or tok == "--browser-gate" then
            mode = tok:sub(3)
        elseif tok == "--native-only" then
            mode = "native-only"
            saw_native_only = true
        else
            if not mode then return fail("expected partition flag before module: " .. tok) end
            if not discovered[tok] then
                return fail("partition '" .. mode .. "' names nonexistent compiler test module: " .. tok)
            end
            if mode == "native-only" then
                if assigned[tok] then
                    return fail("native-only module '" .. tok .. "' is also excluded by partition: " .. assigned[tok])
                end
                if declared_native_only[tok] then
                    return fail("duplicate native-only module: " .. tok)
                end
                if discovered[tok].portable or not discovered[tok].native then
                    return fail("native-only module must be a cross-OS .native.titan module without portable target: " .. tok)
                end
                declared_native_only[tok] = true
                groups["native-only"][#groups["native-only"] + 1] = tok
            else
                if assigned[tok] then
                    return fail("compiler test module '" .. tok .. "' listed in multiple partitions: " ..
                        assigned[tok] .. " and " .. mode)
                end
                if declared_native_only[tok] then
                    return fail("native-only module '" .. tok .. "' is also excluded by partition: " .. mode)
                end
                assigned[tok] = mode
                groups[mode][#groups[mode] + 1] = tok
            end
        end
    end
    local total, portable_count, native_portable = 0, 0, 0
    for mod, info in pairs(discovered) do
        total = total + 1
        if not assigned[mod] then
            if info.portable then
                portable_count = portable_count + 1
            else
                native_portable = native_portable + 1
                if saw_native_only and not declared_native_only[mod] then
                    return fail("cross-OS portable .native.titan module missing from --native-only manifest: " .. mod)
                end
            end
        end
    end
    if total == 0 or portable_count == 0 then
        fail("empty compiler test inventory under " .. tree)
    end
    print(string.format(
        "Compiler test inventory verified: %d total (%d portable + %d cross-OS native, %d FFI/bridge, %d posix-host, %d linux-host, %d browser-gate; 0 dropped).",
        total, portable_count, native_portable,
        #groups.ffi, #groups["posix-host"], #groups["linux-host"], #groups["browser-gate"]))

elseif action == "output" then
    local log_path = arg[2]
    if not log_path then
        fail("usage: check_compiler_tests.lua output LOG [--ids FILE] [--allow-empty]")
    end
    local ids_path, allow_empty = nil, false
    local i = 3
    while i <= #arg do
        if arg[i] == "--ids" then
            ids_path = arg[i + 1] or fail("--ids requires a path")
            i = i + 2
        elseif arg[i] == "--allow-empty" then
            allow_empty = true
            i = i + 1
        else
            fail("unknown option: " .. tostring(arg[i]))
        end
    end
    local _, final_counts = dofile("spec/support/check_stdlib_test_output.lua")
    local contents = read_file(log_path)
    if not contents then return end
    local counts = final_counts(contents)
    if not counts then
        return fail("incomplete or malformed Titan test output in " .. log_path)
    end
    if counts.failed > 0 then
        return fail(string.format("%d test(s) failed in %s", counts.failed, log_path))
    end
    if counts.count == 0 and not allow_empty then
        return fail("zero tests ran in " .. log_path .. " (empty shard or unmatched TITAN_FILTER)")
    end
    local passed_ids, seen = {}, {}
    for raw_line in (contents .. "\n"):gmatch("([^\n]*)\n") do
        local line = raw_line:gsub("\r$", "")
        local ok_id = line:match("^%[       OK %] (.-) %(%d+%.%d%d ms%)$")
        if ok_id then
            if seen[ok_id] then return fail("duplicate passing test ID in " .. log_path .. ": " .. ok_id) end
            seen[ok_id] = true
            passed_ids[#passed_ids + 1] = ok_id
        end
    end
    if #passed_ids ~= counts.passed then
        return fail(string.format("summary reported %d passed but observed %d OK lines in %s",
            counts.passed, #passed_ids, log_path))
    end
    table.sort(passed_ids, bytewise_less)
    if ids_path then
        local out, err = io.open(ids_path, "wb")
        if not out then return fail("cannot write " .. ids_path .. ": " .. tostring(err)) end
        for _, id in ipairs(passed_ids) do out:write(id, "\n") end
        out:close()
    end
    print(string.format("Compiler test output verified: %d ran, %d passed, %d skipped, 0 failed (%s).",
        counts.count, counts.passed, counts.skipped, log_path))

elseif action == "compare-ids" then
    local native_path, browser_path = arg[2], arg[3]
    if not native_path or not browser_path then
        fail("usage: check_compiler_tests.lua compare-ids NATIVE_IDS BROWSER_IDS [--native-only MOD ...]")
    end
    local native_only = {}
    local in_native_only = false
    for i = 4, #arg do
        local token = arg[i]
        if token == "--native-only" then
            in_native_only = true
        elseif token:sub(1, 2) == "--" then
            fail("unknown compare-ids option: " .. token)
        else
            if not in_native_only then fail("unexpected argument before --native-only: " .. token) end
            native_only[token] = true
        end
    end
    local native_ids = read_lines(native_path)
    local browser_ids = read_lines(browser_path)
    if #native_ids == 0 or #browser_ids == 0 then
        fail("empty ID list in native/browser parity check")
    end
    local native_set, browser_set = {}, {}
    for _, id in ipairs(native_ids) do native_set[id] = true end
    for _, id in ipairs(browser_ids) do browser_set[id] = true end
    local missing_in_native, unexpected_in_browser = {}, {}
    for _, id in ipairs(browser_ids) do
        if not native_set[id] then missing_in_native[#missing_in_native + 1] = id end
        local owner = id:match("^(.-)%.test_")
        if owner and native_only[owner] then
            unexpected_in_browser[#unexpected_in_browser + 1] = id
        end
    end
    if #missing_in_native > 0 then
        fail("browser test IDs missing from native run:\n  " .. table.concat(missing_in_native, "\n  "))
    end
    if #unexpected_in_browser > 0 then
        fail("native-only test IDs unexpectedly appeared in browser run:\n  " ..
            table.concat(unexpected_in_browser, "\n  "))
    end
    -- Exempt ONLY owners explicitly declared in --native-only; never exempt an
    -- arbitrary portable owner merely because all of its browser IDs dropped out.
    local missing_in_browser = {}
    for _, id in ipairs(native_ids) do
        local owner = id:match("^(.-)%.test_")
        if not (owner and native_only[owner]) and not browser_set[id] then
            missing_in_browser[#missing_in_browser + 1] = id
        end
    end
    if #missing_in_browser > 0 then
        fail("portable test IDs passed on native but missing on browser:\n  " ..
            table.concat(missing_in_browser, "\n  "))
    end
    print(string.format("Dual-host compiler test ID parity verified: %d browser JSPI cases matched native exact IDs.",
        #browser_ids))
else
    fail("unknown action: " .. tostring(action) .. " (expected inventory, output, or compare-ids)")
end
