#!/usr/bin/env lua
-- Check Titan's bundled stdlib dependencies and LuaRocks rockspec dependencies.
--
-- Parses authoritative pins directly from the repository (Makefile,
-- vendor/*/dependencies.tsv, vendor/*/UPSTREAM.md, scripts/build_uwasi_bundle.mjs,
-- titan-<ver>-<rev>.rockspec, and luarocks.lock), verifies cross-file pin parity,
-- and compares them against upstream GitHub releases/tags/commits and the LuaRocks
-- 5.5 manifest. Compatible with Lua 5.4 and Lua 5.5 (no Python required).

local src_path = debug.getinfo(1, "S").source:gsub("^@", "")
local script_dir = src_path:match("^(.*)[/\\][^/\\]+$") or "scripts"
local json = dofile(script_dir == "scripts" and "scripts/json_codec.lua" or (script_dir .. "/json_codec.lua"))

local M = {}

M.GITHUB_API = "https://api.github.com"
M.LUAROCKS_MANIFEST_5_5 = "https://luarocks.org/manifest-5.5"
M.ISSUE_MARKER = "<!-- titan-bundled-deps-tracker -->"
M.USER_AGENT = "titan-dependency-check"

local is_windows = package.config:sub(1, 1) == "\\"

local function normalize_slashes(p)
    return (p:gsub("\\", "/"))
end

local function join_path(a, b)
    local na = normalize_slashes(a):gsub("/+$", "")
    if na == "" or na == "." then return b end
    return na .. "/" .. b
end

local function read_file(path)
    local f, err = io.open(path, "rb")
    if not f then error("cannot read " .. path .. ": " .. tostring(err), 0) end
    local data = f:read("a")
    f:close()
    return data
end

local function write_file(path, text)
    local f, err = io.open(path, "wb")
    if not f then error("cannot open " .. path .. ": " .. tostring(err), 0) end
    local ok_w, werr = f:write(text)
    local ok_c, cerr = f:close()
    if not ok_w then
        error("cannot write " .. path .. ": " .. tostring(werr), 0)
    end
    if not ok_c then
        error("cannot close " .. path .. ": " .. tostring(cerr), 0)
    end
end

local function trim(s)
    return (s:gsub("^%s+", ""):gsub("%s+$", ""))
end

local function shell_quote(s)
    if is_windows then
        return '"' .. s:gsub('"', '\\"') .. '"'
    end
    return "'" .. s:gsub("'", "'\\''") .. "'"
end

-- Version & constraint helpers -----------------------------------------------

function M.parse_numeric_tuple(text)
    local out = {}
    for part in text:gmatch("[^%.]+") do
        local n = tonumber(part)
        if not n or not part:match("^%d+$") then
            error("not a numeric tuple: " .. tostring(text), 0)
        end
        out[#out + 1] = n
    end
    if #out == 0 then error("empty numeric tuple", 0) end
    return out
end

function M.compare_numeric_tuples(a, b)
    local width = math.max(#a, #b)
    for i = 1, width do
        local va = a[i] or 0
        local vb = b[i] or 0
        if va < vb then return -1 end
        if va > vb then return 1 end
    end
    return 0
end

function M.parse_rock_version(text)
    local s = trim(text)
    local base_str, rev_str = s:match("^(%d[%d%.]*)%-(%d+)$")
    if not base_str then
        base_str = s:match("^(%d[%d%.]*)$")
    end
    if not base_str or base_str:find("%.%.") or base_str:sub(-1) == "." then
        error("not a numeric LuaRocks version: " .. string.format("%q", text), 0)
    end
    return M.parse_numeric_tuple(base_str), rev_str and tonumber(rev_str) or -1
end

function M.compare_rock_versions(a, b)
    local base_a, rev_a = M.parse_rock_version(a)
    local base_b, rev_b = M.parse_rock_version(b)
    local cmp_base = M.compare_numeric_tuples(base_a, base_b)
    if cmp_base ~= 0 then return cmp_base end
    if rev_a == -1 or rev_b == -1 then return 0 end
    if rev_a < rev_b then return -1 end
    if rev_a > rev_b then return 1 end
    return 0
end

local function compare_rock_sort_keys(a, b)
    local base_a, rev_a = M.parse_rock_version(a)
    local base_b, rev_b = M.parse_rock_version(b)
    local cmp_base = M.compare_numeric_tuples(base_a, base_b)
    if cmp_base ~= 0 then return cmp_base end
    if rev_a < rev_b then return -1 end
    if rev_a > rev_b then return 1 end
    return 0
end

function M.satisfies_clause(version, clause)
    local c = trim(clause)
    if c == "" then return true end
    local op, target = c:match("^(~>)%s*(%d[%d%.%-]*)$")
    if not op then op, target = c:match("^([><=!]=)%s*(%d[%d%.%-]*)$") end
    if not op then op, target = c:match("^([><=])%s*(%d[%d%.%-]*)$") end
    if not op then
        target = c:match("^(%d[%d%.%-]*)$")
        op = target and "==" or nil
    end
    if not op or not target then
        error("unsupported rockspec version constraint: " .. string.format("%q", clause), 0)
    end
    local cmp_val = M.compare_rock_versions(version, target)
    if op == "==" or op == "=" then return cmp_val == 0
    elseif op == "!=" then return cmp_val ~= 0
    elseif op == ">=" then return cmp_val >= 0
    elseif op == ">" then return cmp_val > 0
    elseif op == "<=" then return cmp_val <= 0
    elseif op == "<" then return cmp_val < 0
    elseif op == "~>" then
        if cmp_val < 0 then return false end
        local target_base = M.parse_rock_version(target)
        local upper = {}
        if #target_base == 1 then
            upper[1] = target_base[1] + 1
        else
            for i = 1, #target_base - 2 do upper[i] = target_base[i] end
            upper[#upper + 1] = target_base[#target_base - 1] + 1
        end
        local ver_base = M.parse_rock_version(version)
        return M.compare_numeric_tuples(ver_base, upper) < 0
    end
    error("unhandled operator: " .. tostring(op), 0)
end

function M.satisfies_constraint(version, constraint)
    for part in constraint:gmatch("[^,]+") do
        if trim(part) ~= "" and not M.satisfies_clause(version, part) then
            return false
        end
    end
    return true
end

function M.sqlite_release_code(version)
    local major, minor, patch = version:match("^(%d+)%.(%d+)%.(%d+)$")
    if not major then
        error("invalid sqlite3 version: " .. string.format("%q", version), 0)
    end
    return tostring(tonumber(major) * 1000000 + tonumber(minor) * 10000 + tonumber(patch) * 100)
end

-- Repository pin readers -----------------------------------------------------

function M.read_make_vars(path)
    local values = {}
    for line in (read_file(path) .. "\n"):gmatch("(.-)\r?\n") do
        local k, v = line:match("^([A-Z0-9_]+)%s*[:%?]?=%s*(.-)%s*$")
        if k then values[k] = v end
    end
    return values
end

function M.read_tsv(path)
    local rows = {}
    local lineno = 0
    for raw in (read_file(path) .. "\n"):gmatch("(.-)\r?\n") do
        lineno = lineno + 1
        local line = trim(raw)
        if line ~= "" and line:sub(1, 1) ~= "#" then
            local fields = {}
            local pos = 1
            while true do
                local tab = line:find("\t", pos, true)
                if tab then
                    fields[#fields + 1] = line:sub(pos, tab - 1)
                    pos = tab + 1
                else
                    fields[#fields + 1] = line:sub(pos)
                    break
                end
            end
            if #fields ~= 5 then
                error(string.format("%s:%d: expected 5 TSV columns, got %d", path, lineno, #fields), 0)
            end
            rows[fields[1]] = {
                dir = fields[2],
                tarball = fields[3],
                sha256 = fields[4],
                url = fields[5],
            }
        end
    end
    return rows
end

function M.read_upstream_md(path)
    local text = read_file(path)
    local result = {}
    for line in (text .. "\n"):gmatch("(.-)\r?\n") do
        for _, key in ipairs({ "Upstream", "Release", "Commit" }) do
            local rest = line:match("^%- " .. key .. ":%s*(.+)$")
            if rest then
                local val = rest:match("^`([^`]+)`") or rest:match("^<([^>]+)>") or rest:match("^(%S+)")
                if val then result[key:lower()] = val end
            end
        end
    end
    return result
end

function M.read_uwasi_builder_commit(path)
    for line in (read_file(path) .. "\n"):gmatch("(.-)\r?\n") do
        local sha = line:match("^const%s+UPSTREAM%s*=%s*'([0-9a-f]+)';")
        if sha and #sha == 40 then return sha end
    end
    error(path .. ": missing UPSTREAM commit constant", 0)
end

local function list_dir_entries(root)
    local ok_lfs, lfs = pcall(require, "lfs")
    local entries = {}
    if ok_lfs then
        for name in lfs.dir(root) do
            if name ~= "." and name ~= ".." then entries[#entries + 1] = name end
        end
        table.sort(entries)
        return entries
    end
    local cmd = is_windows
        and ('dir /b "' .. root:gsub("/", "\\") .. '"')
        or ("ls -1A " .. shell_quote(root))
    local p = assert(io.popen(cmd, "r"))
    for line in p:lines() do
        if line ~= "" then entries[#entries + 1] = line end
    end
    p:close()
    table.sort(entries)
    return entries
end

local function eval_lua_data(text, chunk_name)
    local env = {}
    local fn, err = load(text, chunk_name, "t", env)
    if not fn then error(chunk_name .. ": " .. tostring(err), 0) end
    local ok, result = pcall(fn)
    if not ok then error(chunk_name .. ": " .. tostring(result), 0) end
    return type(result) == "table" and result or env
end

local function parse_dep_list(list)
    local out = {}
    if type(list) ~= "table" then return out end
    for i = 1, #list do
        local item = trim(tostring(list[i]))
        local name, constraint = item:match("^(%S+)%s+(.+)$")
        if not name then
            name, constraint = item, ""
        end
        out[#out + 1] = { name:lower(), trim(constraint) }
    end
    return out
end

local function is_main_titan_rockspec(name)
    local ver, rev = name:match("^titan%-([0-9%.]+)%-(%d+)%.rockspec$")
    if not ver or not rev then return false end
    if ver:sub(1, 1) == "." or ver:sub(-1) == "." or ver:find("%.%.") then return false end
    return true
end

local function merge_dep_lists(primary, secondary, skip)
    local out, seen = {}, {}
    for _, list in ipairs({ primary, secondary }) do
        for _, dep in ipairs(list or {}) do
            local name, constraint = dep[1], dep[2]
            if not (skip and skip[name]) then
                if not seen[name] then
                    seen[name] = constraint
                    out[#out + 1] = { name, constraint }
                elseif constraint ~= "" and seen[name] == "" then
                    seen[name] = constraint
                    for _, existing in ipairs(out) do
                        if existing[1] == name then existing[2] = constraint; break end
                    end
                elseif constraint ~= "" and seen[name] ~= constraint then
                    out[#out + 1] = { name, constraint }
                end
            end
        end
    end
    return out
end

function M.read_rockspec(root, preferred_version)
    local entries = list_dir_entries(root)
    local candidates, present = {}, {}
    for _, name in ipairs(entries) do
        present[name] = true
        if is_main_titan_rockspec(name) then
            candidates[#candidates + 1] = name
        end
    end
    table.sort(candidates)
    local filename
    if #candidates == 1 then
        filename = candidates[1]
    elseif #candidates > 1 and preferred_version then
        local wanted = "titan-" .. preferred_version .. ".rockspec"
        if present[wanted] then filename = wanted end
    end
    if not filename then
        error(string.format("expected exactly one titan-<ver>-<rev>.rockspec in %s, found %d",
            root, #candidates), 0)
    end
    local full_path = join_path(root, filename)
    local env = eval_lua_data(read_file(full_path), full_path)
    local deps = parse_dep_list(env.dependencies)
    local test_deps = parse_dep_list(env.test_dependencies)
    local ver_rev = filename:match("^titan%-(.+)%.rockspec$")
    local browser_name = ver_rev and ("titan-browser-" .. ver_rev .. ".rockspec") or nil
    if browser_name and present[browser_name] then
        local browser_path = join_path(root, browser_name)
        local browser_env = eval_lua_data(read_file(browser_path), browser_path)
        deps = merge_dep_lists(deps, parse_dep_list(browser_env.dependencies), { titan = true })
        test_deps = merge_dep_lists(test_deps, parse_dep_list(browser_env.test_dependencies), { titan = true })
    end
    return full_path, filename, deps, test_deps
end

function M.read_luarocks_lock(path)
    local env = eval_lua_data(read_file(path), path)
    if type(env.dependencies) ~= "table" then
        error(path .. ": missing dependencies table", 0)
    end
    local locked = {}
    for k, v in pairs(env.dependencies) do
        locked[tostring(k):lower()] = trim(tostring(v))
    end
    return locked
end

local function is_sha40(s)
    return type(s) == "string" and #s == 40 and s:match("^[0-9a-f]+$") ~= nil
end

function M.load_repo_pins(root)
    local parity_errors = {}
    local mk = M.read_make_vars(join_path(root, "Makefile"))
    local win_tsv = M.read_tsv(join_path(root, "vendor/windows-native/dependencies.tsv"))
    local bt_tsv = M.read_tsv(join_path(root, "vendor/libbacktrace/dependencies.tsv"))
    local lpeg_md = M.read_upstream_md(join_path(root, "vendor/lpeglabel/UPSTREAM.md"))
    local uwasi_md = M.read_upstream_md(join_path(root, "vendor/uwasi/UPSTREAM.md"))
    local uwasi_builder_sha = M.read_uwasi_builder_commit(join_path(root, "scripts/build_uwasi_bundle.mjs"))
    local preferred_version = nil
    if mk.TITAN_ROCK_VERSION and not mk.TITAN_ROCK_VERSION:find("$", 1, true) then
        preferred_version = mk.TITAN_ROCK_VERSION
    elseif mk.TITAN_VERSION and not mk.TITAN_VERSION:find("$", 1, true) then
        preferred_version = mk.TITAN_VERSION .. "-1"
    end
    local _, rockspec_name, rock_deps, rock_test_deps = M.read_rockspec(root, preferred_version)
    local lock_deps = M.read_luarocks_lock(join_path(root, "luarocks.lock"))

    local expected_win = {
        { "libuv", "libuv-v" .. mk.LIBUV_VERSION, mk.LIBUV_SHA256 },
        { "llhttp", "llhttp-release-v" .. mk.LLHTTP_VERSION, mk.LLHTTP_SHA256 },
        { "sqlite3", "sqlite-autoconf-" .. mk.SQLITE3_RELEASE, mk.SQLITE3_SHA256 },
        { "openssl", "openssl-" .. mk.OPENSSL_VERSION, mk.OPENSSL_SHA256 },
    }
    for _, item in ipairs(expected_win) do
        local name, exp_dir, exp_sha = item[1], item[2], item[3]
        local row = win_tsv[name]
        if not row then
            parity_errors[#parity_errors + 1] =
                "vendor/windows-native/dependencies.tsv missing row for " .. name
        else
            if row.dir ~= exp_dir then
                parity_errors[#parity_errors + 1] = string.format(
                    "%s: Makefile expects %s, vendor/windows-native/dependencies.tsv has %s",
                    name, exp_dir, row.dir)
            end
            if row.sha256 ~= exp_sha then
                parity_errors[#parity_errors + 1] = string.format(
                    "%s: Makefile SHA-256 (%s) disagrees with vendor/windows-native/dependencies.tsv (%s)",
                    name, exp_sha:sub(1, 12), row.sha256:sub(1, 12))
            end
        end
    end

    local exp_sqlite_rel = M.sqlite_release_code(mk.SQLITE3_VERSION)
    if mk.SQLITE3_RELEASE ~= exp_sqlite_rel then
        parity_errors[#parity_errors + 1] = string.format(
            "sqlite3: Makefile SQLITE3_VERSION=%s implies SQLITE3_RELEASE=%s, got %s",
            mk.SQLITE3_VERSION, exp_sqlite_rel, mk.SQLITE3_RELEASE)
    end

    local bt_row = bt_tsv.libbacktrace
    local bt_sha = ""
    if not bt_row then
        parity_errors[#parity_errors + 1] =
            "vendor/libbacktrace/dependencies.tsv missing row for libbacktrace"
    else
        local sha = bt_row.dir:match("^libbacktrace%-([0-9a-f]+)$")
        if not sha or #sha ~= 40 then
            parity_errors[#parity_errors + 1] =
                "libbacktrace: unexpected directory name " .. string.format("%q", bt_row.dir)
        else
            bt_sha = sha
            if bt_row.tarball ~= ("libbacktrace-" .. bt_sha .. ".tar.gz") then
                parity_errors[#parity_errors + 1] = string.format(
                    "libbacktrace: tarball %q disagrees with SHA %s", bt_row.tarball, bt_sha:sub(1, 12))
            end
            if bt_row.url:sub(-#bt_sha) ~= bt_sha then
                parity_errors[#parity_errors + 1] = string.format(
                    "libbacktrace: URL %q disagrees with SHA %s", bt_row.url, bt_sha:sub(1, 12))
            end
        end
    end

    local lpeg_md_rel = (lpeg_md.release or ""):gsub("^v+", "")
    local lpeg_md_sha = lpeg_md.commit or ""
    if lpeg_md_rel ~= mk.LPEGLABEL_VERSION then
        parity_errors[#parity_errors + 1] = string.format(
            "lpeglabel: Makefile LPEGLABEL_VERSION=%s disagrees with vendor/lpeglabel/UPSTREAM.md (%s)",
            mk.LPEGLABEL_VERSION, tostring(lpeg_md.release))
    end
    if lpeg_md_sha ~= mk.LPEGLABEL_COMMIT then
        parity_errors[#parity_errors + 1] = string.format(
            "lpeglabel: Makefile LPEGLABEL_COMMIT=%s disagrees with vendor/lpeglabel/UPSTREAM.md (%s)",
            mk.LPEGLABEL_COMMIT:sub(1, 12), lpeg_md_sha:sub(1, 12))
    end

    local uwasi_ver = (uwasi_md.release or ""):gsub("^v+", "")
    local uwasi_sha = uwasi_md.commit or ""
    if not is_sha40(uwasi_sha) then
        parity_errors[#parity_errors + 1] =
            "uwasi: invalid commit in vendor/uwasi/UPSTREAM.md: " .. string.format("%q", uwasi_sha)
    elseif uwasi_sha ~= uwasi_builder_sha then
        parity_errors[#parity_errors + 1] = string.format(
            "uwasi: vendor/uwasi/UPSTREAM.md commit (%s) disagrees with scripts/build_uwasi_bundle.mjs (%s)",
            uwasi_sha:sub(1, 12), uwasi_builder_sha:sub(1, 12))
    end

    local rock_runtime, rock_runtime_set = {}, {}
    for _, dep in ipairs(rock_deps) do
        if dep[1] ~= "lua" then
            rock_runtime[#rock_runtime + 1] = dep
            rock_runtime_set[dep[1]] = true
        end
    end
    local missing, extra = {}, {}
    for name in pairs(rock_runtime_set) do
        if not lock_deps[name] then missing[#missing + 1] = name end
    end
    for name in pairs(lock_deps) do
        if not rock_runtime_set[name] then extra[#extra + 1] = name end
    end
    table.sort(missing)
    table.sort(extra)
    for _, name in ipairs(missing) do
        parity_errors[#parity_errors + 1] = string.format("luarocks.lock missing rockspec dependency %q", name)
    end
    for _, name in ipairs(extra) do
        parity_errors[#parity_errors + 1] = string.format(
            "luarocks.lock pins %q which is not in %s dependencies", name, rockspec_name)
    end
    for _, dep in ipairs(rock_runtime) do
        local name, constraint = dep[1], dep[2]
        local locked = lock_deps[name]
        if locked and constraint ~= "" and not M.satisfies_constraint(locked, constraint) then
            parity_errors[#parity_errors + 1] = string.format(
                "%s: luarocks.lock version %s does not satisfy %s constraint %q",
                name, locked, rockspec_name, constraint)
        end
    end

    local filtered_test_deps = {}
    for _, dep in ipairs(rock_test_deps) do
        if dep[1] ~= "lua" then filtered_test_deps[#filtered_test_deps + 1] = dep end
    end

    local pins = {
        bundled = {
            libuv = { version = mk.LIBUV_VERSION },
            llhttp = { version = mk.LLHTTP_VERSION },
            sqlite3 = { version = mk.SQLITE3_VERSION },
            libbacktrace = { commit = bt_sha },
            lpeglabel = { version = mk.LPEGLABEL_VERSION, commit = mk.LPEGLABEL_COMMIT },
            uwasi = { version = uwasi_ver, commit = uwasi_sha },
            openssl = { version = mk.OPENSSL_VERSION, mode = mk.OPENSSL_MODE or "system" },
        },
        rockspec_file = rockspec_name,
        rockspec_deps = rock_runtime,
        rockspec_test_deps = filtered_test_deps,
        luarocks_lock = lock_deps,
    }
    return pins, parity_errors
end

-- LuaRocks manifest parser (pure data lexer; never executes downloaded code) -

local function unescape_lua_str(body)
    return (body:gsub("\\(.)", "%1"))
end

function M.parse_luarocks_manifest(text, target_rocks)
    local targets = {}
    local found = {}
    for _, name in ipairs(target_rocks) do
        local lower = name:lower()
        targets[lower] = true
        found[lower] = {}
    end

    local _, repo_end = text:find("repository%s*=%s*{")
    if not repo_end then
        error("LuaRocks manifest missing top-level `repository = {` table", 0)
    end

    local pos = repo_end + 1
    local len = #text
    local depth = 1
    local current_rock = nil
    local in_bracket = false
    local pending_key = nil
    local after_eq = false

    while pos <= len and depth > 0 do
        local b = text:byte(pos)
        if b == 32 or b == 9 or b == 10 or b == 13 or b == 44 or b == 59 then -- whitespace / , / ;
            pos = pos + 1
        elseif b == 45 and text:byte(pos + 1) == 45 then -- '--' comment
            local nl = text:find("\n", pos + 2, true)
            pos = nl and (nl + 1) or (len + 1)
        elseif b == 34 or b == 39 then -- quoted string
            local q = b
            local i = pos + 1
            while i <= len do
                local c = text:byte(i)
                if c == 92 then
                    i = i + 2
                elseif c == q then
                    break
                else
                    i = i + 1
                end
            end
            if (depth == 1 or depth == 2) and in_bracket then
                pending_key = unescape_lua_str(text:sub(pos + 1, i - 1))
                after_eq = false
            end
            pos = i + 1
        elseif b == 123 then -- '{'
            if depth == 1 then
                current_rock = (after_eq and pending_key) and pending_key:lower() or nil
            elseif depth == 2 and current_rock and targets[current_rock] and after_eq and pending_key then
                found[current_rock][#found[current_rock] + 1] = pending_key
            end
            depth = depth + 1
            pending_key = nil
            after_eq = false
            in_bracket = false
            pos = pos + 1
        elseif b == 125 then -- '}'
            depth = depth - 1
            if depth == 1 then current_rock = nil end
            pending_key = nil
            after_eq = false
            in_bracket = false
            pos = pos + 1
        elseif b == 91 then -- '['
            if depth == 1 or depth == 2 then in_bracket = true end
            pos = pos + 1
        elseif b == 93 then -- ']'
            if depth == 1 or depth == 2 then in_bracket = false end
            pos = pos + 1
        elseif b == 61 then -- '='
            if depth == 1 or depth == 2 then after_eq = true end
            pos = pos + 1
        elseif (b >= 65 and b <= 90) or (b >= 97 and b <= 122) or b == 95 then
            local _, id_end = text:find("^[A-Za-z_][A-Za-z0-9_]*", pos)
            if (depth == 1 or depth == 2) and not in_bracket and not after_eq then
                pending_key = text:sub(pos, id_end)
            end
            pos = id_end + 1
        else
            pos = pos + 1
        end
    end

    for _, list in pairs(found) do table.sort(list) end
    return found
end

function M.latest_stable_rock_version(versions)
    local best = nil
    for _, ver in ipairs(versions or {}) do
        local base, rev = ver:match("^([0-9%.]+)%-(%d+)$")
        if base and rev and base:sub(1, 1) ~= "." and base:sub(-1) ~= "." and not base:find("%.%.") then
            if best == nil or compare_rock_sort_keys(ver, best) > 0 then
                best = ver
            end
        end
    end
    return best
end

-- HTTP fetcher via curl (used only in online mode) ---------------------------

local function new_curl_fetcher(github_token, timeout)
    timeout = timeout or 30
    local self = {}
    function self:get_text(url, headers)
        local cmd = { "curl", "-fsSL", "--max-time", tostring(timeout), "-A", M.USER_AGENT }
        for k, v in pairs(headers or {}) do
            cmd[#cmd + 1] = "-H"
            cmd[#cmd + 1] = k .. ": " .. v
        end
        cmd[#cmd + 1] = url
        local q = {}
        for i = 1, #cmd do q[i] = shell_quote(cmd[i]) end
        local p = assert(io.popen(table.concat(q, " ") .. " 2>&1", "r"))
        local body = p:read("a") or ""
        local ok = p:close()
        if not ok then
            error("HTTP request failed for " .. url .. ": " .. trim(body), 0)
        end
        return body
    end
    function self:github_json(path)
        local headers = {
            Accept = "application/vnd.github+json",
            ["X-GitHub-Api-Version"] = "2022-11-28",
        }
        if github_token and github_token ~= "" then
            headers.Authorization = "Bearer " .. github_token
        end
        local url = path:sub(1, 1) == "/" and (M.GITHUB_API .. path) or path
        return json.decode(self:get_text(url, headers))
    end
    return self
end
M.new_curl_fetcher = new_curl_fetcher

-- GitHub release / tag probes ------------------------------------------------

local function latest_github_release(fetcher, repo, match_fn, label, max_pages)
    max_pages = max_pages or 3
    local best_key, best_ver, best_url = nil, nil, nil
    for page = 1, max_pages do
        local releases = fetcher:github_json(
            string.format("/repos/%s/releases?per_page=100&page=%d", repo, page))
        if type(releases) ~= "table" or #releases == 0 then break end
        for _, rel in ipairs(releases) do
            if not rel.draft and not rel.prerelease then
                local tag = (type(rel.tag_name) == "string") and rel.tag_name or ""
                local ver = match_fn(tag)
                if ver then
                    local key = M.parse_numeric_tuple(ver)
                    if best_key == nil or M.compare_numeric_tuples(key, best_key) > 0 then
                        best_key = key
                        best_ver = ver
                        best_url = (type(rel.html_url) == "string" and rel.html_url ~= "")
                            and rel.html_url
                            or ("https://github.com/" .. repo .. "/releases/tag/" .. tag)
                    end
                end
            end
        end
        if best_key ~= nil then break end
    end
    if best_key == nil then
        error("no matching stable release in " .. repo .. " for " .. label, 0)
    end
    return best_ver, best_url
end

local function latest_github_matching_ref(fetcher, repo, prefix, match_fn)
    local refs = fetcher:github_json(string.format("/repos/%s/git/matching-refs/%s", repo, prefix))
    local best_key, best_ver, best_tag = nil, nil, nil
    for _, item in ipairs(refs) do
        local ref = (type(item.ref) == "string") and item.ref or ""
        local ver = match_fn(ref)
        if ver then
            local key = M.parse_numeric_tuple(ver)
            if best_key == nil or M.compare_numeric_tuples(key, best_key) > 0 then
                best_key = key
                best_ver = ver
                best_tag = ref:gsub("^refs/tags/", "")
            end
        end
    end
    if best_key == nil then
        error("no matching tag in " .. repo .. " under " .. prefix, 0)
    end
    return best_ver, best_tag
end

local function latest_github_rock_tag(fetcher, repo, match_fn, label)
    local tags = fetcher:github_json(string.format("/repos/%s/tags?per_page=100", repo))
    local best_ver, best_tag = nil, nil
    for _, item in ipairs(tags) do
        local tag = (type(item.name) == "string") and item.name or ""
        local ver = match_fn(tag)
        if ver then
            if best_ver == nil or compare_rock_sort_keys(ver, best_ver) > 0 then
                best_ver = ver
                best_tag = tag
            end
        end
    end
    if best_ver == nil then
        error("no matching tag in " .. repo .. " for " .. label, 0)
    end
    return best_ver, best_tag
end

local function compare_version_status(pinned, latest, cmp_fn)
    local diff = cmp_fn(pinned, latest)
    if diff == 0 then return "up-to-date" end
    if diff < 0 then return "outdated" end
    return "ahead"
end

local function cmp_semver(a, b)
    return M.compare_numeric_tuples(M.parse_numeric_tuple(a), M.parse_numeric_tuple(b))
end

local function dep_status(fields)
    return {
        name = fields.name,
        section = fields.section,
        policy = fields.policy,
        pinned = fields.pinned,
        latest = fields.latest ~= nil and fields.latest or json.null,
        status = fields.status,
        url = fields.url or "",
        notes = fields.notes or "",
        constraint = fields.constraint or "",
        error = fields.error or "",
    }
end

function M.check_bundled_dependencies(pins, fetcher)
    local bundled = pins.bundled
    local results = {}

    local function run_check(name, policy, pinned, notes, probe)
        if fetcher == nil then
            results[#results + 1] = dep_status({
                name = name, section = "bundled", policy = policy,
                pinned = pinned, latest = nil, status = "offline", notes = notes,
            })
            return
        end
        local ok, latest, status, url, extra_notes = pcall(probe, fetcher)
        if ok then
            local combined
            if extra_notes ~= "" and notes ~= "" then
                combined = extra_notes .. "; " .. notes
            else
                combined = extra_notes ~= "" and extra_notes or notes
            end
            results[#results + 1] = dep_status({
                name = name, section = "bundled", policy = policy,
                pinned = pinned, latest = latest, status = status, url = url, notes = combined,
            })
        else
            results[#results + 1] = dep_status({
                name = name, section = "bundled", policy = policy,
                pinned = pinned, latest = nil, status = "error", notes = notes, error = tostring(latest),
            })
        end
    end

    run_check("libuv", "bundled", bundled.libuv.version, "re-check vendor/libuv/ patches", function(http)
        local cur = bundled.libuv.version
        local latest, url = latest_github_release(http, "libuv/libuv",
            function(tag) return tag:match("^v(%d+%.%d+%.%d+)$") end, "/^v(\\d+\\.\\d+\\.\\d+)$/")
        local status = compare_version_status(cur, latest, cmp_semver)
        if status == "outdated" then
            url = string.format("https://github.com/libuv/libuv/compare/v%s...v%s", cur, latest)
        end
        return latest, status, url, ""
    end)

    run_check("llhttp", "bundled", bundled.llhttp.version, "", function(http)
        local cur = bundled.llhttp.version
        local latest, tag = latest_github_matching_ref(http, "nodejs/llhttp", "tags/release/v",
            function(ref) return ref:match("^refs/tags/release/v(%d+%.%d+%.%d+)$") end)
        local status = compare_version_status(cur, latest, cmp_semver)
        local url = status == "outdated"
            and string.format("https://github.com/nodejs/llhttp/compare/release/v%s...%s", cur, tag)
            or ("https://github.com/nodejs/llhttp/releases/tag/" .. tag)
        return latest, status, url, ""
    end)

    run_check("sqlite3", "bundled (native + browser)", bundled.sqlite3.version, "", function(http)
        local cur = bundled.sqlite3.version
        local latest = latest_github_matching_ref(http, "sqlite/sqlite", "tags/version-",
            function(ref) return ref:match("^refs/tags/version%-(%d+%.%d+%.%d+)$") end)
        local status = compare_version_status(cur, latest, cmp_semver)
        return latest, status, "https://sqlite.org/changes.html", ""
    end)

    local bt_pinned = bundled.libbacktrace.commit ~= "" and bundled.libbacktrace.commit:sub(1, 12) or "missing"
    run_check("libbacktrace", "bundled (Win pinned; Unix master)", bt_pinned,
        "re-check vendor/libbacktrace/ patches", function(http)
        local cur = bundled.libbacktrace.commit
        local head = http:github_json("/repos/ianlancetaylor/libbacktrace/commits/master")
        local latest_sha = head.sha
        local cdate = (type(head.commit) == "table" and type(head.commit.committer) == "table"
            and type(head.commit.committer.date) == "string") and head.commit.committer.date:sub(1, 10) or ""
        local label = cdate ~= "" and (latest_sha:sub(1, 12) .. " (" .. cdate .. ")") or latest_sha:sub(1, 12)
        if latest_sha == cur then
            return label, "up-to-date", "https://github.com/ianlancetaylor/libbacktrace/commit/" .. latest_sha, ""
        end
        local ahead_note = ""
        local ok_cmp, cmp_data = pcall(function()
            return http:github_json(string.format("/repos/ianlancetaylor/libbacktrace/compare/%s...%s", cur, latest_sha))
        end)
        if ok_cmp and type(cmp_data) == "table" and math.type(cmp_data.ahead_by) == "integer" then
            ahead_note = string.format("%d commit(s) behind master", cmp_data.ahead_by)
        end
        return label, "outdated",
            string.format("https://github.com/ianlancetaylor/libbacktrace/compare/%s...%s",
                cur:sub(1, 12), latest_sha:sub(1, 12)),
            ahead_note
    end)

    run_check("lpeglabel", "vendored", bundled.lpeglabel.version, "re-check vendor/lpeglabel/ edits", function(http)
        local cur = bundled.lpeglabel.version
        local latest, tag = latest_github_rock_tag(http, "sqmedeiros/lpeglabel",
            function(tag) return tag:match("^v(%d+%.%d+%.%d+%-%d+)$") or tag:match("^v(%d+%.%d+%.%d+)$") end,
            "/^v(\\d+\\.\\d+\\.\\d+(-\\d+)?)$/")
        local status = compare_version_status(cur, latest, M.compare_rock_versions)
        local url = status == "outdated"
            and string.format("https://github.com/sqmedeiros/lpeglabel/compare/v%s...%s", cur, tag)
            or ("https://github.com/sqmedeiros/lpeglabel/releases/tag/" .. tag)
        return latest, status, url, ""
    end)

    run_check("uwasi", "vendored (browser VFS)", bundled.uwasi.version,
        "re-check vendor/uwasi/ seams + build_uwasi_bundle.mjs", function(http)
        local cur = bundled.uwasi.version
        local latest, url = latest_github_release(http, "swiftwasm/uwasi",
            function(tag) return tag:match("^v?(%d+%.%d+%.%d+)$") end, "/^v?(\\d+\\.\\d+\\.\\d+)$/")
        local status = compare_version_status(cur, latest, cmp_semver)
        if status == "outdated" then
            url = string.format("https://github.com/swiftwasm/uwasi/compare/%s...%s", cur, latest)
        end
        return latest, status, url, ""
    end)

    run_check("openssl", string.format("optional bundled (default %s)", bundled.openssl.mode),
        bundled.openssl.version, "OPENSSL_MODE=bundled fallback", function(http)
        local cur = bundled.openssl.version
        local latest, url = latest_github_release(http, "openssl/openssl",
            function(tag) return tag:match("^openssl%-(4%.%d+%.%d+)$") end,
            "/^openssl-(4\\.\\d+\\.\\d+)$/", 5)
        local status = compare_version_status(cur, latest, cmp_semver)
        return latest, status, url, "tracks latest 4.* series"
    end)

    return results
end

local function url_encode(s)
    return (s:gsub("[^A-Za-z0-9%-_%.~]", function(c)
        return string.format("%%%02X", c:byte())
    end))
end

function M.check_rockspec_dependencies(pins, fetcher, manifest_text)
    local all_entries = {}
    for _, dep in ipairs(pins.rockspec_deps) do
        all_entries[#all_entries + 1] = { dep[1], dep[2], "rockspec (locked)" }
    end
    for _, dep in ipairs(pins.rockspec_test_deps) do
        all_entries[#all_entries + 1] = { dep[1], dep[2], "test_dependencies" }
    end
    local locked = pins.luarocks_lock
    local target_names = {}
    for i = 1, #all_entries do target_names[i] = all_entries[i][1] end

    local manifest_error = ""
    local manifest_versions = {}
    if manifest_text ~= nil then
        local ok, parsed = pcall(M.parse_luarocks_manifest, manifest_text, target_names)
        if ok then manifest_versions = parsed else manifest_error = tostring(parsed) end
    elseif fetcher ~= nil then
        local ok, fetched = pcall(function() return fetcher:get_text(M.LUAROCKS_MANIFEST_5_5) end)
        if not ok then
            manifest_error = string.format("failed to fetch %s: %s", M.LUAROCKS_MANIFEST_5_5, tostring(fetched))
        else
            local ok2, parsed = pcall(M.parse_luarocks_manifest, fetched, target_names)
            if ok2 then manifest_versions = parsed else manifest_error = tostring(parsed) end
        end
    end

    local results = {}
    for _, entry in ipairs(all_entries) do
        local name, constraint, policy = entry[1], entry[2], entry[3]
        local pinned = locked[name] or "(unpinned)"
        local url = "https://luarocks.org/search?q=" .. url_encode(name)
        if fetcher == nil and manifest_text == nil then
            results[#results + 1] = dep_status({
                name = name, section = "rockspec", policy = policy, pinned = pinned,
                latest = nil, status = "offline", constraint = constraint, url = url,
            })
        elseif manifest_error ~= "" then
            results[#results + 1] = dep_status({
                name = name, section = "rockspec", policy = policy, pinned = pinned,
                latest = nil, status = "error", constraint = constraint, url = url, error = manifest_error,
            })
        else
            local latest = M.latest_stable_rock_version(manifest_versions[name])
            if latest == nil then
                results[#results + 1] = dep_status({
                    name = name, section = "rockspec", policy = policy, pinned = pinned,
                    latest = nil, status = "error", constraint = constraint, url = url,
                    error = string.format("no stable version found for %q in LuaRocks 5.5 manifest", name),
                })
            else
                local status, notes
                if locked[name] then
                    status = compare_version_status(locked[name], latest, M.compare_rock_versions)
                    notes = ""
                    if status == "outdated" and constraint ~= "" and not M.satisfies_constraint(latest, constraint) then
                        notes = string.format("latest %s is outside rockspec constraint `%s`", latest, constraint)
                    end
                else
                    if constraint ~= "" and not M.satisfies_constraint(latest, constraint) then
                        status = "outdated"
                        notes = string.format("latest %s does not satisfy rockspec constraint `%s`", latest, constraint)
                    else
                        status = "tracked"
                        notes = "unpinned test floor"
                    end
                end
                results[#results + 1] = dep_status({
                    name = name, section = "rockspec", policy = policy, pinned = pinned,
                    latest = latest, status = status, constraint = constraint, url = url, notes = notes,
                })
            end
        end
    end
    return results
end

-- Rendering & CLI ------------------------------------------------------------

local function is_non_null(v)
    return v ~= nil and v ~= json.null
end

function M.render_markdown(pins, bundled, rockspec, parity_errors, for_issue)
    local lines = {}
    if for_issue then
        lines[#lines + 1] = M.ISSUE_MARKER
        lines[#lines + 1] = ""
    end
    lines[#lines + 1] = "## Bundled and vendored stdlib dependencies"
    lines[#lines + 1] = ""
    lines[#lines + 1] = "| Dependency | Policy | Pinned | Latest | Status | Details |"
    lines[#lines + 1] = "| --- | --- | --- | --- | --- | --- |"
    for _, item in ipairs(bundled) do
        local latest_cell = is_non_null(item.latest) and ("`" .. item.latest .. "`") or "—"
        if is_non_null(item.latest) and item.url ~= "" then
            latest_cell = string.format("[`%s`](%s)", item.latest, item.url)
        end
        local detail = item.status == "error" and item.error or item.notes
        lines[#lines + 1] = string.format(
            "| `%s` | %s | `%s` | %s | **%s** | %s |",
            item.name, item.policy, item.pinned, latest_cell, item.status, detail)
    end
    lines[#lines + 1] = ""
    lines[#lines + 1] = string.format(
        "## Rockspec dependencies (`%s` + `luarocks.lock`, LuaRocks 5.5)", pins.rockspec_file)
    lines[#lines + 1] = ""
    lines[#lines + 1] = "| Rock | Kind | Constraint | Pinned | Latest | Status | Details |"
    lines[#lines + 1] = "| --- | --- | --- | --- | --- | --- | --- |"
    for _, item in ipairs(rockspec) do
        local latest_cell = is_non_null(item.latest) and ("`" .. item.latest .. "`") or "—"
        if is_non_null(item.latest) and item.url ~= "" then
            latest_cell = string.format("[`%s`](%s)", item.latest, item.url)
        end
        local pinned_cell = item.pinned ~= "(unpinned)" and ("`" .. item.pinned .. "`") or item.pinned
        local constraint_cell = item.constraint ~= "" and ("`" .. item.constraint .. "`") or "—"
        local detail = item.status == "error" and item.error or item.notes
        lines[#lines + 1] = string.format(
            "| `%s` | %s | %s | %s | %s | **%s** | %s |",
            item.name, item.policy, constraint_cell, pinned_cell, latest_cell, item.status, detail)
    end
    if #parity_errors > 0 then
        lines[#lines + 1] = ""
        lines[#lines + 1] = "## Internal pin parity errors"
        lines[#lines + 1] = ""
        for _, err in ipairs(parity_errors) do lines[#lines + 1] = "- " .. err end
    end
    local lookup_errors = {}
    for _, list in ipairs({ bundled, rockspec }) do
        for _, item in ipairs(list) do
            if item.status == "error" then lookup_errors[#lookup_errors + 1] = item end
        end
    end
    if #lookup_errors > 0 then
        lines[#lines + 1] = ""
        lines[#lines + 1] = "## Upstream lookup errors"
        lines[#lines + 1] = ""
        for _, item in ipairs(lookup_errors) do
            lines[#lines + 1] = string.format("- `%s`: %s", item.name, item.error)
        end
    end
    lines[#lines + 1] = ""
    lines[#lines + 1] = "_Notes: `minicoro` is intentionally excluded (modified in-tree). " ..
        "Re-run locally with `lua scripts/check_bundled_deps.lua` (or `--offline` for pin parity only)._"
    return table.concat(lines, "\n") .. "\n"
end

function M.render_text(pins, bundled, rockspec, parity_errors)
    local lines = { "Bundled and vendored stdlib dependencies:" }
    for _, item in ipairs(bundled) do
        local latest = is_non_null(item.latest) and item.latest or "-"
        local extra_text = item.error ~= "" and item.error or item.notes
        local extra = extra_text ~= "" and (" (" .. extra_text .. ")") or ""
        lines[#lines + 1] = string.format("  %-14s pinned=%-14s latest=%-25s [%s]%s",
            item.name, item.pinned, latest, item.status, extra)
    end
    lines[#lines + 1] = string.format("Rockspec dependencies (%s + luarocks.lock):", pins.rockspec_file)
    for _, item in ipairs(rockspec) do
        local latest = is_non_null(item.latest) and item.latest or "-"
        local extra_text = item.error ~= "" and item.error or item.notes
        local extra = extra_text ~= "" and (" (" .. extra_text .. ")") or ""
        lines[#lines + 1] = string.format("  %-14s constraint=%-10s pinned=%-12s latest=%-12s [%s]%s",
            item.name, item.constraint, item.pinned, latest, item.status, extra)
    end
    if #parity_errors > 0 then
        lines[#lines + 1] = "Pin parity errors:"
        for _, err in ipairs(parity_errors) do lines[#lines + 1] = "  - " .. err end
    end
    return table.concat(lines, "\n") .. "\n"
end

local USAGE = [[usage: check_bundled_deps.lua [--root PATH] [--offline] [--format text|markdown|json]
                              [--output PATH] [--fail-on-outdated]
                              [--luarocks-manifest PATH] [--help]
]]

function M.main(argv)
    local default_root = normalize_slashes(script_dir):gsub("/scripts$", "")
    if default_root == "" or default_root == "scripts" then default_root = "." end
    local opts = {
        root = default_root,
        offline = false,
        format = "text",
        output = nil,
        fail_on_outdated = false,
        luarocks_manifest = nil,
    }
    local function next_value(flag, idx)
        local v = argv[idx + 1]
        if not v or v == "" then
            io.stderr:write("check_bundled_deps.lua: " .. flag .. " requires a value\n" .. USAGE)
            return nil
        end
        return v
    end
    local i = 1
    while i <= #argv do
        local a = argv[i]
        if a == "-h" or a == "--help" then
            io.stdout:write(USAGE)
            return 0
        elseif a == "--offline" then opts.offline = true; i = i + 1
        elseif a == "--fail-on-outdated" then opts.fail_on_outdated = true; i = i + 1
        elseif a == "--root" then
            opts.root = next_value(a, i); if not opts.root then return 2 end; i = i + 2
        elseif a == "--format" then
            opts.format = next_value(a, i); if not opts.format then return 2 end; i = i + 2
        elseif a == "--output" then
            opts.output = next_value(a, i); if not opts.output then return 2 end; i = i + 2
        elseif a == "--luarocks-manifest" then
            opts.luarocks_manifest = next_value(a, i); if not opts.luarocks_manifest then return 2 end; i = i + 2
        else
            io.stderr:write("check_bundled_deps.lua: unknown argument: " .. tostring(a) .. "\n" .. USAGE)
            return 2
        end
    end
    if opts.format ~= "text" and opts.format ~= "markdown" and opts.format ~= "json" then
        io.stderr:write("check_bundled_deps.lua: --format must be text, markdown, or json\n")
        return 2
    end

    local pins, parity_errors = M.load_repo_pins(opts.root)
    local token = os.getenv("GITHUB_TOKEN") or os.getenv("GH_TOKEN")
    local fetcher = nil
    if not opts.offline then
        fetcher = new_curl_fetcher(token)
    end
    local manifest_text = opts.luarocks_manifest and read_file(opts.luarocks_manifest) or nil

    local bundled = M.check_bundled_dependencies(pins, fetcher)
    local rockspec = M.check_rockspec_dependencies(pins, fetcher, manifest_text)

    local outdated, lookup_errors = {}, json.array({})
    for _, list in ipairs({ bundled, rockspec }) do
        for _, item in ipairs(list) do
            if item.status == "outdated" or item.status == "ahead" then
                outdated[#outdated + 1] = item
            elseif item.status == "error" then
                lookup_errors[#lookup_errors + 1] = { name = item.name, error = item.error }
            end
        end
    end

    local markdown = M.render_markdown(pins, bundled, rockspec, parity_errors, false)
    local issue_body = M.render_markdown(pins, bundled, rockspec, parity_errors, true)

    local rendered
    if opts.format == "json" then
        local payload = {
            outdated_count = #outdated,
            parity_errors = json.array(parity_errors),
            lookup_errors = lookup_errors,
            bundled = json.array(bundled),
            rockspec = json.array(rockspec),
            markdown = markdown,
            issue_body = issue_body,
        }
        rendered = json.encode(payload, { indent = 2 }) .. "\n"
    elseif opts.format == "markdown" then
        rendered = markdown
    else
        rendered = M.render_text(pins, bundled, rockspec, parity_errors)
    end

    if opts.output then
        write_file(opts.output, rendered)
    else
        io.stdout:write(rendered)
    end

    if #parity_errors > 0 or #lookup_errors > 0 then return 2 end
    if opts.fail_on_outdated and #outdated > 0 then return 1 end
    return 0
end

local function script_basename(p)
    return normalize_slashes(p):match("([^/]+)$") or p
end

if debug.getinfo(3, "S") == nil and type(arg) == "table" and arg[0]
        and script_basename(arg[0]) == "check_bundled_deps.lua" then
    os.exit(M.main(arg))
end

return M
