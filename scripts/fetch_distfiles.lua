#!/usr/bin/env lua
-- Fetch and SHA-256-verify pinned distfiles from canonical repository TSVs.
-- Usage: lua -E scripts/fetch_distfiles.lua [sdk|bootstrap|all] [DISTFILES_DIR]
-- Zero Python, zero LuaFileSystem dependency; portable across POSIX sh and
-- native Windows lua.exe (CRT system/cmd.exe). In bootstrap/all mode, also
-- creates and verifies the pinned historical libbacktrace.bundle git bundle.
local script_path = (debug.getinfo(1, "S").source or ""):gsub("^@", "")
local here = script_path:match("^(.*[/\\])") or (arg[0] and arg[0]:match("^(.*[/\\])")) or ""
local sha256 = assert(loadfile(here .. "seed_manifest.lua"))("seed_manifest").sha256
local is_win = package.config:sub(1, 1) == "\\"
local libbacktrace_ref = "0b9b49cf4a2c9229fc052d6716e1528b2f23e91a"
local libbacktrace_repo = os.getenv("LIBBACKTRACE_GIT_URL") or "https://github.com/ianlancetaylor/libbacktrace.git"

local mode = arg[1] or "sdk"
local dest = arg[2] or "distfiles"
if mode ~= "sdk" and mode ~= "bootstrap" and mode ~= "all" then
    io.stderr:write("usage: fetch_distfiles.lua [sdk|bootstrap|all] [DISTFILES_DIR]\n")
    os.exit(2)
end

local function quote_arg(s)
    local str = tostring(s)
    if is_win then
        assert(not str:find('["&|<>^%%!\r\n]'), "unsafe Windows shell argument: " .. str)
        return '"' .. str .. '"'
    end
    return "'" .. str:gsub("'", "'\\''") .. "'"
end

local function join_path(a, b)
    if is_win then
        return (a:gsub("[/\\]+$", "") .. "\\" .. b)
    end
    return a:gsub("/+$", "") .. "/" .. b
end

local function ensure_dir(dir)
    if is_win then
        local win_dir = dir:gsub("/", "\\")
        assert(os.execute('if not exist ' .. quote_arg(win_dir) .. ' mkdir ' .. quote_arg(win_dir)),
            "failed to create distfiles dir: " .. dir)
    else
        assert(os.execute("mkdir -p " .. quote_arg(dir)), "failed to create distfiles dir: " .. dir)
    end
end

local function remove_tree(dir)
    if is_win then
        local win_dir = dir:gsub("/", "\\")
        os.execute('if exist ' .. quote_arg(win_dir) .. ' rmdir /s /q ' .. quote_arg(win_dir))
    else
        os.execute("rm -rf " .. quote_arg(dir))
    end
end

local function capture_cmd(cmd)
    local p = io.popen(cmd, "r")
    if not p then return nil, false end
    local out = p:read("a") or ""
    local ok = p:close()
    return out, ok == true
end

local function read_file(path)
    local f, err = io.open(path, "rb")
    if not f then error("cannot read " .. path .. ": " .. tostring(err), 0) end
    local data = assert(f:read("a"))
    f:close()
    return data
end

local function file_sha256(path)
    local f = io.open(path, "rb")
    if not f then return nil end
    local ok, digest = pcall(sha256, f)
    f:close()
    if not ok then return nil end
    return digest
end

local function verify_libbacktrace_bundle(bundle_path)
    local f = io.open(bundle_path, "rb")
    if not f then return false end
    f:close()
    local git_bin = is_win and "git.exe" or "git"
    local out, ok = capture_cmd(git_bin .. " bundle list-heads " .. quote_arg(bundle_path))
    if not ok then return false end
    local saw_head, count = false, 0
    for line in (out .. "\n"):gmatch("([^\r\n]+)\n") do
        count = count + 1
        if line:sub(1, #libbacktrace_ref + 1) ~= libbacktrace_ref .. " " then return false end
        if line == libbacktrace_ref .. " HEAD" then saw_head = true end
    end
    return count > 0 and saw_head
end

local function fetch_libbacktrace_bundle(bundle_path)
    local git_bin = is_win and "git.exe" or "git"
    local tmp_dir = join_path(dest, ".libbacktrace-git." .. tostring(os.time()))
    local tmp_bundle = bundle_path .. ".tmp." .. tostring(os.time())
    remove_tree(tmp_dir)
    os.remove(tmp_bundle)
    io.stdout:write("==> Creating libbacktrace.bundle at ", libbacktrace_ref, "\n")
    io.stdout:flush()
    local ok = os.execute(git_bin .. " clone --quiet --no-checkout " ..
        quote_arg(libbacktrace_repo) .. " " .. quote_arg(tmp_dir))
    if ok then
        ok = os.execute(git_bin .. " -C " .. quote_arg(tmp_dir) .. " checkout --quiet --detach " ..
            quote_arg(libbacktrace_ref))
    end
    if ok then
        ok = os.execute(git_bin .. " --git-dir=" .. quote_arg(join_path(tmp_dir, ".git")) ..
            " bundle create " .. quote_arg(tmp_bundle) .. " HEAD")
    end
    remove_tree(tmp_dir)
    if not ok or not verify_libbacktrace_bundle(tmp_bundle) then
        os.remove(tmp_bundle)
        io.stderr:write("fetch_distfiles: failed to produce verified libbacktrace.bundle for ",
            libbacktrace_ref, "\n")
        os.exit(1)
    end
    os.remove(bundle_path)
    assert(os.rename(tmp_bundle, bundle_path), "failed to publish " .. bundle_path)
end

local entries, seen = {}, {}
local function add(file, expected, url)
    assert(file:match("^[%w_.-]+$"), "unsafe distfile name: " .. tostring(file))
    assert(expected:match("^[0-9a-f]+$") and #expected == 64, "bad sha256 for " .. file)
    assert(url:match("^https?://"), "bad url for " .. file .. ": " .. tostring(url))
    if seen[file] then
        assert(seen[file] == expected, "conflicting sha256 pin for " .. file)
        return
    end
    seen[file] = expected
    entries[#entries + 1] = { file = file, sha256 = expected, url = url }
end

local function load_vendor_tsv(path, allowed)
    for line in (read_file(path) .. "\n"):gmatch("([^\r\n]+)\n") do
        local name, _, file, digest, url = line:match("^([^\t]+)\t([^\t]+)\t([^\t]+)\t([^\t]+)\t([^\t]+)$")
        if name and (not allowed or allowed[name]) then
            add(file, digest, url)
        end
    end
end

load_vendor_tsv("vendor/libbacktrace/dependencies.tsv", { libbacktrace = true })
load_vendor_tsv("vendor/windows-native/dependencies.tsv",
    mode == "all" and { libuv = true, llhttp = true, sqlite3 = true, openssl = true }
        or { libuv = true, llhttp = true, sqlite3 = true })

if mode == "bootstrap" or mode == "all" then
    local data = read_file(here .. "bootstrap_inputs.tsv")
    assert(sha256(data) == "f255581a3a8f5122a8a66fc36ea9053b4d521a9a6ba75bad441a8051ae206df3",
        "invalid scripts/bootstrap_inputs.tsv lock")
    for digest, file, url in data:gmatch("\n([0-9a-f]+)\t([%w_.-]+)\t([^\r\n]+)") do
        add(file, digest, url)
    end
end

table.sort(entries, function(a, b) return a.file < b.file end)

local cached, fetched, ensured = 0, 0, false
local curl_bin = is_win and "curl.exe" or "curl"
for _, item in ipairs(entries) do
    local target = join_path(dest, item.file)
    local existing = file_sha256(target)
    if existing == item.sha256 then
        cached = cached + 1
    else
        if not ensured then ensure_dir(dest); ensured = true end
        local tmp = target .. ".tmp." .. tostring(os.time())
        os.remove(tmp)
        local cmd = curl_bin .. " -fsSL --retry 3 --retry-delay 2 -o " ..
            quote_arg(tmp) .. " " .. quote_arg(item.url)
        io.stdout:write("==> Fetching ", item.file, "\n")
        io.stdout:flush()
        local ok = os.execute(cmd)
        if not ok then
            os.remove(tmp)
            io.stderr:write("fetch_distfiles: curl failed for ", item.url, "\n")
            os.exit(1)
        end
        local got = file_sha256(tmp)
        if got ~= item.sha256 then
            os.remove(tmp)
            io.stderr:write(string.format(
                "fetch_distfiles: SHA-256 mismatch for %s: expected %s, got %s\n",
                item.file, item.sha256, tostring(got)))
            os.exit(1)
        end
        os.remove(target)
        assert(os.rename(tmp, target), "failed to publish " .. target)
        fetched = fetched + 1
    end
end

local bundle_note = ""
if mode == "bootstrap" or mode == "all" then
    local bundle_path = join_path(dest, "libbacktrace.bundle")
    if verify_libbacktrace_bundle(bundle_path) then
        cached = cached + 1
    else
        if not ensured then ensure_dir(dest); ensured = true end
        fetch_libbacktrace_bundle(bundle_path)
        fetched = fetched + 1
    end
    bundle_note = " (including libbacktrace.bundle)"
end

print(string.format("Verified %d distfile(s)%s in %s (%d cached, %d fetched).",
    cached + fetched, bundle_note, dest, cached, fetched))
