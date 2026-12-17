#!/usr/bin/env lua
-- Fetch and SHA-256-verify pinned distfiles from canonical repository TSVs.
-- Usage: lua -E scripts/fetch_distfiles.lua [sdk|bootstrap|all] [DISTFILES_DIR]
-- Zero Python; authenticates every archive against vendor/*/dependencies.tsv
-- and scripts/bootstrap_inputs.tsv before publishing into DISTFILES_DIR.
local here = arg[0]:match("^(.*[/\\])") or ""
local sha256 = assert(loadfile(here .. "seed_manifest.lua"))("seed_manifest").sha256

local mode = arg[1] or "sdk"
local dest = arg[2] or "distfiles"
if mode ~= "sdk" and mode ~= "bootstrap" and mode ~= "all" then
    io.stderr:write("usage: fetch_distfiles.lua [sdk|bootstrap|all] [DISTFILES_DIR]\n")
    os.exit(2)
end

local function shell_quote(s)
    return "'" .. tostring(s):gsub("'", "'\\''") .. "'"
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
assert(os.execute("mkdir -p " .. shell_quote(dest)), "failed to create distfiles dir: " .. dest)

local cached, fetched = 0, 0
for _, item in ipairs(entries) do
    local target = dest .. "/" .. item.file
    local existing = file_sha256(target)
    if existing == item.sha256 then
        cached = cached + 1
    else
        local tmp = target .. ".tmp." .. tostring(os.time())
        os.remove(tmp)
        local cmd = "curl -fsSL --retry 3 --retry-delay 2 -o " ..
            shell_quote(tmp) .. " " .. shell_quote(item.url)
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
        assert(os.rename(tmp, target), "failed to publish " .. target)
        fetched = fetched + 1
    end
end

print(string.format("Verified %d distfile(s) in %s (%d cached, %d fetched).",
    #entries, dest, cached, fetched))
