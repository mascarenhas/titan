#!/usr/bin/env lua
-- Extract a pinned ZIP archive and restore the Unix file modes it recorded.
-- Refuses entries that escape the destination directory (zip-slip).
local archive_path, destination = ...
if not archive_path or not destination or select("#", ...) ~= 2 then
    io.stderr:write("usage: browser_extract_zip.lua ARCHIVE DESTINATION\n")
    os.exit(2)
end

local src_path = debug.getinfo(1, "S").source:gsub("^@", "")
local script_dir = src_path:match("^(.*)[/\\][^/\\]+$") or "scripts"
local archive_util = dofile(script_dir == "scripts" and "scripts/archive_util.lua" or (script_dir .. "/archive_util.lua"))

local function shell_quote(s)
    return "'" .. s:gsub("'", "'\\''") .. "'"
end

local function sanitize_member(name)
    if name == "" or name:sub(1, 1) == "/" or name:sub(1, 1) == "\\" or name:match("^[A-Za-z]:") then
        return nil
    end
    local parts = {}
    for seg in name:gsub("\\", "/"):gmatch("[^/]+") do
        if seg == ".." then
            return nil
        elseif seg ~= "." then
            parts[#parts + 1] = seg
        end
    end
    if #parts == 0 then return nil end
    return table.concat(parts, "/"), parts
end

local f, err = io.open(archive_path, "rb")
if not f then
    io.stderr:write("browser_extract_zip: " .. tostring(err) .. "\n")
    os.exit(1)
end
local data = f:read("a")
f:close()

local is_win = package.config:sub(1, 1) == "\\"
local dest = destination:gsub("[/\\]+$", "")
if not is_win then
    assert(os.execute("mkdir -p " .. shell_quote(dest)))
end

local tmp_prefix = (not is_win) and (dest .. "/.titan-unzip-tmp") or nil
local entries = archive_util.read_zip(data, {
    gzip_threshold = (not is_win) and (256 * 1024) or nil,
    tmp_prefix = tmp_prefix,
})

local created_dirs = { [dest] = true }
local function ensure_dir(dir)
    if created_dirs[dir] then return end
    if is_win then
        assert(os.execute('mkdir "' .. dir:gsub("/", "\\") .. '" 2>NUL || exit 0'))
    else
        assert(os.execute("mkdir -p " .. shell_quote(dir)))
    end
    created_dirs[dir] = true
end

local chmod_groups = {}
local function record_chmod(mode, path)
    if is_win then return end
    local list = chmod_groups[mode]
    if not list then
        list = {}
        chmod_groups[mode] = list
    end
    list[#list + 1] = path
end

for i = 1, #entries do
    local entry = entries[i]
    local rel, parts = sanitize_member(entry.name)
    if not rel then
        io.stderr:write("archive member escapes destination: " .. entry.name .. "\n")
        os.exit(1)
    end
    local full = dest .. "/" .. rel
    local mode = (entry.external_attr >> 16) & 511 -- 0o777
    if entry.is_dir then
        ensure_dir(full)
        if mode ~= 0 then
            record_chmod(mode, full)
        end
    else
        if #parts > 1 then
            ensure_dir(dest .. "/" .. table.concat(parts, "/", 1, #parts - 1))
        end
        local content = entry:read()
        local ok_w, werr = pcall(archive_util.write_file_checked, full, content)
        if not ok_w then
            io.stderr:write("browser_extract_zip: " .. tostring(werr) .. "\n")
            os.exit(1)
        end
        record_chmod(mode ~= 0 and mode or tonumber("644", 8), full)
    end
end

if not is_win then
    for mode, paths in pairs(chmod_groups) do
        local oct = string.format("%03o", mode)
        -- Batch chmod calls to avoid spawning per file.
        for start = 1, #paths, 128 do
            -- POSIX / BSD chmod places `--` before the mode operand, not after.
            local args = { "chmod", "--", oct }
            local stop = math.min(#paths, start + 127)
            for j = start, stop do
                local p = paths[j]
                if p:sub(1, 1) == "-" then p = "./" .. p end
                args[#args + 1] = shell_quote(p)
            end
            assert(os.execute(table.concat(args, " ")))
        end
    end
end
