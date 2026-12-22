-- lua -E scripts/bootstrap_mirror.lua DISTFILES NEW_MIRROR
-- Verify the historical bootstrap inputs offline. Only the two upstream
-- rockspec/archive pairs need packaging; keep published source rocks intact.
local lfs = require "lfs"
local here = arg[0]:match("^(.*[/\\])") or ""
local sha256 = assert(loadfile(here .. "seed_manifest.lua"))("seed_manifest").sha256
local source, destination = ...
assert(select("#", ...) == 2, "usage: lua scripts/bootstrap_mirror.lua DISTFILES NEW_MIRROR")
local stage = destination .. ".stage"

local function inputs()
    local lock <close> = assert(io.open(here .. "bootstrap_inputs.tsv", "rb"))
    local data = assert(lock:read("a"))
    assert(sha256(data) == "f255581a3a8f5122a8a66fc36ea9053b4d521a9a6ba75bad441a8051ae206df3",
        "invalid S0 release lock")
    local files = {}
    for digest, name in data:gmatch("\n([0-9a-f]+)\t([%w_.-]+)\t") do
        files[#files + 1] = { digest, name }
    end
    assert(#files == 13, "incomplete S0 release lock")
    return files
end

-- A deterministic two-member ZIP_STORED source rock. The DOS timestamp is
-- 1980-01-01, and neither the upstream URLs nor the payloads are rewritten.
local crc_table = {}
for byte = 0, 255 do
    local crc = byte
    for _ = 1, 8 do crc = (crc >> 1) ~ (0xedb88320 & -(crc & 1)) end
    crc_table[byte] = crc
end
local function crc32(bytes)
    local crc = 0xffffffff
    for i = 1, #bytes do crc = (crc >> 8) ~ crc_table[(crc ~ bytes:byte(i)) & 255] end
    return crc ~ 0xffffffff
end

local written = {}
local function output(name)
    local file = assert(io.open(stage .. "/" .. name, "wb"))
    written[#written + 1] = name
    return file
end

local function pack(parts, package, archive)
    local rock <close> = output(package .. ".src.rock")
    local entries = {}
    for i, name in ipairs({ package .. ".rockspec", archive }) do
        local data = assert(parts[name], "missing source-rock input: " .. name)
        local fields = string.pack("<I2I2I2I2I2I4I4I4I2I2", 20, 0, 0, 0, 33,
            crc32(data), #data, #data, #name, 0)
        local offset = assert(rock:seek())
        assert(rock:write("PK\3\4", fields, name, data))
        entries[i] = "PK\1\2" .. string.pack("<I2", 0x314) .. fields ..
            string.pack("<I2I2I2I4I4", 0, 0, 0, 0x01800000, offset) .. name
    end
    local start = assert(rock:seek())
    local directory = table.concat(entries)
    assert(rock:write(directory, "PK\5\6", string.pack("<I2I2I2I2I4I4I2", 0, 0, 2, 2, #directory, start, 0)))
    assert(rock:flush())
end

local function copy_rock(input, name)
    do
        local file <close> = output(name)
        while true do
            local block, err = input:read(65536)
            assert(not err, err)
            if not block then break end
            assert(file:write(block))
        end
        assert(file:flush())
    end
    -- Authenticate exactly what is going into the mirror, not a second open
    -- of the input path after it has been verified.
    local staged <close> = assert(io.open(stage .. "/" .. name, "rb"))
    return sha256(staged)
end

local function materialize(files)
    local parts = {}
    for _, row in ipairs(files) do
        local expected, name = table.unpack(row)
        local path = source .. "/" .. name
        assert(lfs.symlinkattributes(path, "mode") == "file", "missing or non-regular distfile: " .. name)
        local file <close> = assert(io.open(path, "rb"))
        local digest
        if name:match("%.src%.rock$") then
            digest = copy_rock(file, name)
        elseif name:match("%.rockspec$") or name:match("^v%d") then
            parts[name] = assert(file:read("a"))
            digest = sha256(parts[name])
        else
            digest = sha256(file)
        end
        assert(digest == expected, "distfile digest mismatch: " .. name)
    end
    pack(parts, "inspect-3.1.3-0", "v3.1.3.tar.gz")
    pack(parts, "lpeglabel-1.6.2-1", "v1.6.2-1.tar.gz")
    assert(#written == 7, "incomplete S0 source-rock mirror")
    assert(os.rename(stage, destination))
end

local files = inputs()
assert(not lfs.symlinkattributes(destination), "mirror destination exists: " .. destination)
assert(lfs.mkdir(stage))
local ok, err = pcall(materialize, files)
if not ok then
    for _, name in ipairs(written) do os.remove(stage .. "/" .. name) end
    lfs.rmdir(stage)
    error(err, 0)
end
print("Verified 13 prefetched inputs; staged seven S0 source rocks")
