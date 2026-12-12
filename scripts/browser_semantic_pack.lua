#!/usr/bin/env lua
-- Verify a local source rock / browser SDK pair and publish a deterministic
-- browser semantic pack (titan-<V>-1-browser-semantics.tar.gz).
--
-- Modes:
--   1. Library (`dofile` / `require`): returns table M with SEMANTIC_FILES, NOTICES,
--      verify_rock, write_pack, produce, main.
--   2. Isolated SDK validator (`--validate-sdk PREFIX PROFILE LUA_COMMIT LUA_PATH LUA_CPATH`):
--      loads ONLY the target prefix's installed compiler/support modules and prints
--      the fixed tab-separated receipt to stdout.
--   3. Producer CLI (`--lua ... --prefix ... --rocks-tree ... --rock ... --output ...
--      --commit ... --git-root ... --profile production|validation`).

local function run_validate_sdk(prefix, profile, lua_commit, lua_path, lua_cpath)
    assert(lua_cpath, "usage: browser_semantic_pack.lua --validate-sdk PREFIX PROFILE LUA_COMMIT LUA_PATH LUA_CPATH")
    package.path = lua_path
    package.cpath = lua_cpath

    local driver = require "titan-compiler.driver"
    local target = require "titan-compiler.browsertarget"
    local compiler_io = require "titan-compiler.io"
    local incremental = require "titan-compiler.incremental"
    local paths = require "titan-compiler.path"
    local support = require "titan"
    local util = require "titan-compiler.util"
    local stdlib = dofile("scripts/browser_stdlib.lua")

    local strategy = setmetatable({
        run = function() error("semantic pack validation must not start a subprocess", 0) end,
    }, { __index = compiler_io.new_sync() })
    local context = { io = strategy, cache_adapter = {
        sha256_binary = support._sha256_binary, sha256_stream = support._sha256_stream,
    } }
    local layout = assert(driver.installed_paths(prefix, "browser"))
    local bytes = incremental.file_contents(context, paths.join(layout.titan_bin, "analysis-target"), 64 * 1024)
    local semantic = assert(target.decode_analysis(context, bytes))
    assert(semantic.release == driver.TITAN_VERSION, "analysis-target: release does not match the SDK compiler")
    assert(semantic.build_profile == profile, "analysis-target: build profile does not match TITAN_BUILD_PROFILE")
    assert(strategy:read_file(paths.join(layout.titan_bin, "build-profile"), 64) == profile .. "\n",
        "build-profile: missing or disagrees with analysis-target")
    assert(semantic.lua.fork_revision == lua_commit, "analysis-target: Lua fork does not match the Titan gitlink")

    local handle = assert(driver.browser_analysis_target(prefix, context))
    local resolver = driver.new_resolver_context({ io = strategy, target = "browser", analysis_only = true,
        browser_analysis_target = handle, transient_caches = true })
    local _, _, _, provider = driver.find_static_interface("", "titan.browser", resolver)
    assert(provider and provider.archive == handle.provider_file, "titan.a: missing the browser module")
    local roots = assert(stdlib.browser_roots(strategy))
    table.sort(roots, util.bytewise_less)
    assert(#roots == #provider.key_order, "titan.a: expected the full browser standard provider inventory")
    for index, name in ipairs(roots) do
        assert(provider.key_order[index] == name, "titan.a: missing canonical browser provider module " .. name)
    end
    local absent = {}
    for _, row in ipairs(stdlib.status_inventory.modules) do
        if row[2] == "absent" then absent[#absent + 1] = row[1] .. "\t" .. row.reason .. "\n" end
    end
    assert(incremental.file_contents(context, paths.join(layout.titan_bin, "absent-modules"), 64 * 1024) ==
        table.concat(absent), "absent-modules: does not match the canonical browser inventory")
    assert(driver.close_resolver_context(resolver))

    assert(incremental.load_sdk_digests(context, layout.sdk_digests))
    local recorded = assert(context.incremental.sdk, "sdk-digests: missing or invalid final SDK manifest")
    print(driver.TITAN_VERSION, driver.TITAN_LIBRARY_VERSION, driver.TITAN_ABI_VERSION,
        driver.LANGUAGE_SERVER_API_VERSION, semantic.wasi_sdk_version, semantic.build_profile)
    for _, asset in ipairs({ "absent-modules", "analysis-target", "titan.a" }) do
        local filename = paths.join(layout.titan_bin, asset)
        local physical = assert(strategy:realpath(filename))
        local row = assert(recorded.files[physical], "sdk-digests: missing record for " .. asset)
        local hash = asset == "titan.a" and semantic.provider_sha256 or incremental.file_digest(context, filename)
        assert(hash == row.digest, "sdk-digests: digest disagrees for " .. asset)
        print(asset, hash)
    end
end

-- Fast-path isolated SDK validation mode before loading any host modules.
if type(arg) == "table" and arg[1] == "--validate-sdk" then
    run_validate_sdk(arg[2], arg[3], arg[4], arg[5], arg[6])
    return
end

local src_path = debug.getinfo(1, "S").source:gsub("^@", "")
local script_dir = src_path:match("^(.*)[/\\][^/\\]+$") or "scripts"
local archive_util = dofile(script_dir == "scripts" and "scripts/archive_util.lua" or (script_dir .. "/archive_util.lua"))
local json_codec = dofile(script_dir == "scripts" and "scripts/json_codec.lua" or (script_dir .. "/json_codec.lua"))

local M = {}

M.SEMANTIC_FILES = { "absent-modules", "analysis-target", "titan.a" }
M.NOTICES = {
    "LICENSE",
    "THIRD_PARTY_NOTICES.md",
    "LICENSES/go-LICENSE",
    "LICENSES/lpeg-LICENSE",
    "LICENSES/lpeg-patterns-LICENSE",
    "LICENSES/lpeglabel-LICENSE",
    "LICENSES/lua-LICENSE",
    "LICENSES/sqlite3-LICENSE",
    "LICENSES/ta-regex-LICENSE",
    "LICENSES/uwasi-LICENSE",
}

local is_windows = package.config:sub(1, 1) == "\\"

local function require_cond(cond, message)
    if not cond then error(message, 0) end
end

local function normalize_slashes(p)
    return (p:gsub("\\", "/"))
end

local function parent_dir(p)
    local n = normalize_slashes(p):gsub("/+$", "")
    local d = n:match("^(.*)/[^/]+$")
    return d or "."
end

local function basename(p)
    local n = normalize_slashes(p):gsub("/+$", "")
    return n:match("([^/]+)$") or n
end

local function join_path(a, b)
    local na = normalize_slashes(a):gsub("/+$", "")
    if na == "" or na == "." then return b end
    return na .. "/" .. b
end

-- Keep producer tooling strictly separate from candidate SDK compiler sources:
-- load titan-compiler helpers only from the verified producer checkout (`.`),
-- using the SDK prefix solely for external native dependencies (`lfs`, `luv`).
local function load_producer_tools(prefix)
    local lib = normalize_slashes(prefix) .. "/lib/lua/5.5"
    local ext = is_windows and "dll" or "so"
    local saved_path, saved_cpath = package.path, package.cpath
    package.path = "./?.lua;./?/init.lua"
    package.cpath = lib .. "/?." .. ext .. ";" .. saved_cpath
    local ok, tools_or_err = pcall(function()
        local lfs = require "lfs"
        local compiler_io = require "titan-compiler.io"
        local proc = require "titan-compiler.process"
        local sha256 = require "titan-compiler.sha256"
        return {
            lfs = lfs,
            io = compiler_io.new_sync(),
            process = proc,
            uv = proc.library(),
            sha256 = sha256,
        }
    end)
    package.path, package.cpath = saved_path, saved_cpath
    if not ok then
        error("cannot load producer Lua helpers: " .. tostring(tools_or_err), 0)
    end
    return tools_or_err
end

-- Load native SHA-256 accelerator from the verified SDK only AFTER compiler
-- sources have passed byte-for-byte provenance verification.
local function load_verified_sha256(tools, prefix)
    local lib = normalize_slashes(prefix) .. "/lib/lua/5.5"
    local ext = is_windows and "dll" or "so"
    local saved_cpath = package.cpath
    package.cpath = lib .. "/?." .. ext .. ";" .. saved_cpath
    local ok_sup, support = pcall(require, "titan")
    package.cpath = saved_cpath
    if ok_sup and type(support) == "table" and support._sha256_binary then
        return function(data) return tools.sha256.hex_via(support._sha256_binary, data) end
    end
    return tools.sha256.hex
end

local function build_env_overrides(uv, strip_prefixes, extras)
    local overrides = {}
    for name in pairs(uv.os_environ()) do
        local upper = name:upper()
        for i = 1, #strip_prefixes do
            local pfx = strip_prefixes[i]
            if upper:sub(1, #pfx) == pfx then
                overrides[name] = false
                break
            end
        end
    end
    for k, v in pairs(extras or {}) do
        overrides[k] = v
    end
    return overrides
end

local function capture(tools, argv, strip_prefixes, extras)
    local env = build_env_overrides(tools.uv, strip_prefixes or {}, extras)
    local res = tools.process.capture(argv, { env = env, stderr_to_stdout = false })
    if not res.started or not res.ok then
        -- Re-run or collect stderr if needed via stderr_to_stdout on failure?
        -- Capture stderr directly when retrying? Better: stderr went to our stderr already,
        -- so report exit status cleanly.
        error(string.format("command failed (%s, status %s): %s",
            argv[1], tostring(res.status or res.diagnostic), tostring(res.output or "")), 0)
    end
    return res.output or ""
end

local function is_regular_file(path, lfs)
    if lfs then
        local attr = lfs.symlinkattributes(path)
        return attr ~= nil and attr.mode == "file"
    end
    local f = io.open(path, "rb")
    if not f then return false end
    f:close()
    return true
end

local function read_regular(path, lfs)
    require_cond(is_regular_file(path, lfs), path .. ": expected a regular file")
    local f, err = io.open(path, "rb")
    if not f then error(path .. ": " .. tostring(err), 0) end
    local data = f:read("a")
    f:close()
    return data
end

local function realpath_strict(tools, p)
    local resolved, err = tools.io:realpath(p)
    require_cond(resolved ~= nil, p .. ": " .. tostring(err))
    return normalize_slashes(resolved)
end

local function realpath_output(tools, p)
    local dir = parent_dir(p)
    local leaf = basename(p)
    local rdir = realpath_strict(tools, dir)
    return join_path(rdir, leaf)
end

local function is_relative_to(path_a, path_b)
    local a = normalize_slashes(path_a):gsub("/+$", "")
    local b = normalize_slashes(path_b):gsub("/+$", "")
    if is_windows then
        a = a:lower()
        b = b:lower()
    end
    return a == b or a:sub(1, #b + 1) == b .. "/"
end

local function git(tools, tree, ...)
    return capture(tools, { "git", "-C", tree, ... }, { "GIT_" }, {
        GIT_NO_REPLACE_OBJECTS = "1",
        GIT_NO_LAZY_FETCH = "1",
        GIT_CONFIG_NOSYSTEM = "1",
        GIT_CONFIG_GLOBAL = is_windows and "NUL" or "/dev/null",
    })
end

local function git_inventory(tools, tree, commit, directory)
    directory = directory or ""
    local entries, pins = {}, {}
    local raw = git(tools, tree, "ls-tree", "-rz", commit)
    local pos = 1
    local len = #raw
    while pos <= len do
        local z = raw:find("\0", pos, true)
        local line = z and raw:sub(pos, z - 1) or raw:sub(pos)
        pos = z and (z + 1) or (len + 1)
        if line ~= "" then
            local tab = line:find("\t", 1, true)
            require_cond(tab ~= nil, "malformed git ls-tree record")
            local info = line:sub(1, tab - 1)
            local filename = line:sub(tab + 1)
            local mode, kind, oid = info:match("^(%S+) (%S+) (%S+)$")
            local relative = directory == "" and filename or (directory .. "/" .. filename)
            if mode == "160000" and kind == "commit" then
                pins[relative] = oid
                local nested_entries, nested_pins = git_inventory(tools, join_path(tree, filename), oid, relative)
                for k, v in pairs(nested_entries) do entries[k] = v end
                for k, v in pairs(nested_pins) do pins[k] = v end
            else
                require_cond(kind == "blob" and (mode == "100644" or mode == "100755"),
                    relative .. ": unsupported source tree mode " .. tostring(mode))
                entries[relative] = oid
            end
        end
    end
    return entries, pins
end

local S_IFMT = 0xf000
local S_IFDIR = 0x4000
local S_IFREG = 0x8000

function M.verify_rock(rock_bytes, source_dir, entries, pins, rockspec, lfs)
    local optional = { ["titan/.gitignore"] = true }
    for name in pairs(pins) do
        optional["titan/" .. name .. "/.git"] = true
    end
    local expected = {}
    for name, oid in pairs(entries) do
        expected["titan/" .. name] = oid
    end
    expected[rockspec] = entries[rockspec]

    local directories = {}
    local function add_parents(name)
        local p = name
        while true do
            local slash = p:match("^.*()/")
            if not slash then break end
            p = p:sub(1, slash - 1)
            if p == "" then break end
            directories[p .. "/"] = true
        end
    end
    for name in pairs(expected) do add_parents(name) end
    for name in pairs(optional) do add_parents(name) end

    local members = archive_util.read_zip(rock_bytes)
    local known = {}
    for i = 1, #members do
        local member = members[i]
        local name = member.name
        require_cond(not known[name], "source rock: duplicate member " .. name)
        known[name] = true
        local mode = (member.external_attr >> 16) & S_IFMT
        if member.is_dir then
            require_cond(directories[name] and (mode == 0 or mode == S_IFDIR),
                "source rock: unexpected directory " .. name)
        else
            require_cond((expected[name] ~= nil or optional[name] ~= nil) and (mode == 0 or mode == S_IFREG),
                "source rock: unexpected or nonregular member " .. name)
            if expected[name] ~= nil then
                local filename = name:sub(1, 6) == "titan/" and name:sub(7) or name
                local data
                local src_path = join_path(source_dir, filename)
                if filename == ".gitignore" and not is_regular_file(src_path, lfs) then
                    data = member:read()
                else
                    data = read_regular(src_path, lfs)
                    require_cond(member.file_size == #data and member:read() == data,
                        "source rock: " .. name .. " disagrees with the producer source")
                end
                local blob_hash = archive_util.git_blob_id(data)
                require_cond(blob_hash == expected[name],
                    "source rock: " .. name .. " disagrees with the pinned Git tree")
            end
        end
    end
    local missing = {}
    for name in pairs(expected) do
        if not known[name] and not optional[name] then
            missing[#missing + 1] = name
        end
    end
    table.sort(missing)
    require_cond(#missing == 0, "source rock: missing " .. table.concat(missing, ", "))
end

local function list_lua_files(root_dir, lfs, rel_prefix, out)
    out = out or {}
    rel_prefix = rel_prefix or ""
    for entry in lfs.dir(root_dir) do
        if entry ~= "." and entry ~= ".." then
            local full = join_path(root_dir, entry)
            local rel = rel_prefix == "" and entry or (rel_prefix .. "/" .. entry)
            local attr = lfs.symlinkattributes(full)
            if attr and attr.mode == "directory" then
                list_lua_files(full, lfs, rel, out)
            elseif entry:sub(-4) == ".lua" then
                require_cond(attr ~= nil and attr.mode == "file", full .. ": expected a regular file")
                out[rel] = full
            end
        end
    end
    return out
end

local function compiler_receipt(tools, args, prefix, pins)
    local pfx = normalize_slashes(prefix)
    local lua_dir = pfx .. "/share/lua/5.5"
    local native_ext = is_windows and "dll" or "so"
    local lua_path = lua_dir .. "/?.lua;" .. lua_dir .. "/?/init.lua"
    local lua_cpath = pfx .. "/lib/lua/5.5/?." .. native_ext
    local output = capture(tools, {
        args.lua, "-E", script_dir .. "/browser_semantic_pack.lua",
        "--validate-sdk", prefix, args.profile, pins["lua-5.5.1"], lua_path, lua_cpath,
    }, { "TITAN_", "LUA_", "GIT_" }, { TITAN_ROOT = prefix })

    local lines = {}
    for line in output:gmatch("[^\r\n]+") do
        lines[#lines + 1] = line
    end
    require_cond(#lines == 1 + #M.SEMANTIC_FILES, "unexpected compiler semantic receipt")
    local release, library, abi, api, wasi_sdk, profile =
        lines[1]:match("^([^\t]+)\t([^\t]+)\t([^\t]+)\t([^\t]+)\t([^\t]+)\t([^\t]+)$")
    require_cond(release ~= nil, "malformed compiler semantic receipt header")
    local verified = {}
    for i = 1, #M.SEMANTIC_FILES do
        local name, hash = lines[i + 1]:match("^([^\t]+)\t([^\t]+)$")
        require_cond(name == M.SEMANTIC_FILES[i], "unexpected compiler semantic receipt")
        verified[name] = hash
    end
    return release, library, abi, tonumber(api), wasi_sdk, profile, verified
end

local stage_seq = 0
function M.write_pack(output_path, payloads, proc)
    local out_dir = parent_dir(output_path)
    local uv = (proc and proc.library and proc.library()) or nil
    if not uv then
        local ok_uv, loaded = pcall(require, "luv")
        if ok_uv then uv = loaded end
    end
    local tar_bytes = archive_util.write_ustar_tar(payloads)
    local gz_bytes = archive_util.gzip_deterministic(tar_bytes, out_dir, proc)

    stage_seq = stage_seq + 1
    local staged
    if uv and uv.fs_open then
        local flags = "wx"
        local mode = tonumber("644", 8)
        local fd, oerr
        for _ = 1, 32 do
            local candidate = string.format("%s/.browser-semantics-%d-%d-%d",
                out_dir, os.time(), stage_seq, math.random(100000000, 999999999))
            fd, oerr = uv.fs_open(candidate, flags, mode)
            if fd then
                staged = candidate
                break
            end
        end
        if not fd then
            error("cannot stage pack output: " .. tostring(oerr), 0)
        end
        local ok_stage, serr = pcall(function()
            local offset = 1
            local len = #gz_bytes
            while offset <= len do
                local chunk = gz_bytes:sub(offset, offset + 1048575)
                local written, werr = uv.fs_write(fd, chunk, -1)
                if not written then error("cannot write staged pack: " .. tostring(werr), 0) end
                offset = offset + written
            end
            local ok_c, cerr = uv.fs_close(fd)
            fd = nil
            if not ok_c then error("cannot close staged pack: " .. tostring(cerr), 0) end
            if not is_windows then
                local ok_m, merr = uv.fs_chmod(staged, mode)
                if not ok_m then error("cannot chmod staged pack: " .. tostring(merr), 0) end
            end
            -- Atomic single-step replacement; never unlink output_path beforehand.
            local ok_r, rerr = uv.fs_rename(staged, output_path)
            if not ok_r then error("cannot publish pack output: " .. tostring(rerr), 0) end
        end)
        if not ok_stage then
            if fd then pcall(uv.fs_close, fd) end
            os.remove(staged)
            error(serr, 0)
        end
    else
        staged = string.format("%s/.browser-semantics-%d-%d-%d",
            out_dir, os.time(), stage_seq, math.random(100000000, 999999999))
        local ok_stage, serr = pcall(function()
            archive_util.write_file_checked(staged, gz_bytes)
            if not is_windows then
                local ok_m = os.execute("chmod 0644 '" .. staged:gsub("'", "'\\''") .. "'")
                if not ok_m then error("cannot chmod staged pack", 0) end
            end
            local ok_r, rerr = os.rename(staged, output_path)
            if not ok_r then error("cannot publish pack output: " .. tostring(rerr), 0) end
        end)
        if not ok_stage then
            os.remove(staged)
            error(serr, 0)
        end
    end
end

function M.produce(args)
    local source = "."
    local tools = load_producer_tools(args.prefix)
    local prefix = realpath_strict(tools, args.prefix)
    local rocks_tree = realpath_strict(tools, args.rocks_tree)
    require_cond(prefix == rocks_tree, "browser-semantic-pack requires the same PREFIX and ROCKS_TREE")
    local rock = args.rock
    local output = realpath_output(tools, args.output)
    require_cond(not is_relative_to(output, prefix), "PACK_OUTPUT must be outside the SDK prefix")
    require_cond(args.commit:match("^[0-9a-f]+$") ~= nil and #args.commit == 40,
        "TITAN_COMMIT must be a full 40-hex commit")
    local rock_name = basename(rock)
    require_cond(rock_name:match("^titan%-[0-9]+%.[0-9]+%.[0-9]+%-1%.src%.rock$") ~= nil,
        "unexpected SOURCE_ROCK basename")
    local rockspec = rock_name:gsub("%.src%.rock$", ".rockspec")
    local git_root = args.git_root
    local obj_type = git(tools, git_root, "cat-file", "-t", args.commit):gsub("[\r\n]+$", "")
    require_cond(obj_type == "commit", "TITAN_COMMIT is not a commit")

    local lfs = tools.lfs

    local entries, pins = git_inventory(tools, git_root, args.commit)
    require_cond(entries[rockspec] ~= nil, "TITAN_COMMIT lacks " .. rockspec)
    local rock_bytes = read_regular(rock, lfs)
    M.verify_rock(rock_bytes, source, entries, pins, rockspec, lfs)

    -- The compiler installed in the chosen SDK must come from the verified
    -- sources, not another installation with the same ABI and release number.
    for _, pkg in ipairs({ "titan-compiler", "c-parser" }) do
        local directory = join_path(prefix, "share/lua/5.5/" .. pkg)
        local installed = list_lua_files(directory, lfs)
        local expected = {}
        local pfx = pkg .. "/"
        for name in pairs(entries) do
            if name:sub(1, #pfx) == pfx and name:sub(-4) == ".lua" then
                expected[name:sub(#pfx + 1)] = name
            end
        end
        if pkg == "titan-compiler" and is_windows then
            expected["titanc.lua"] = "titanc"
        end
        local inst_count, exp_count = 0, 0
        for k in pairs(installed) do
            inst_count = inst_count + 1
            require_cond(expected[k] ~= nil, directory .. ": compiler source inventory disagrees with the source rock")
        end
        for k in pairs(expected) do
            exp_count = exp_count + 1
            require_cond(installed[k] ~= nil, directory .. ": compiler source inventory disagrees with the source rock")
        end
        require_cond(inst_count == exp_count, directory .. ": compiler source inventory disagrees with the source rock")
        local exp_keys = {}
        for k in pairs(expected) do exp_keys[#exp_keys + 1] = k end
        table.sort(exp_keys)
        for i = 1, #exp_keys do
            local name = exp_keys[i]
            local original = expected[name]
            require_cond(read_regular(join_path(directory, name), lfs) == read_regular(join_path(source, original), lfs),
                join_path(directory, name) .. ": compiler source disagrees with the source rock")
        end
    end

    local release, library, abi, api, wasi_sdk, profile, verified = compiler_receipt(tools, args, prefix, pins)
    local sha256_hex = load_verified_sha256(tools, prefix)
    require_cond(rock_name == ("titan-" .. release .. "-1.src.rock"),
        "SOURCE_ROCK release disagrees with the SDK compiler")
    require_cond(basename(output) == ("titan-" .. release .. "-1-browser-semantics.tar.gz"),
        "unexpected PACK_OUTPUT basename")

    local payloads, digests, sdk_digests = {}, {}, json_codec.array({})
    for i = 1, #M.SEMANTIC_FILES do
        local name = M.SEMANTIC_FILES[i]
        local expected_hash = verified[name]
        local relative = "lib/titan-browser/" .. library .. "/" .. name
        local data = read_regular(join_path(prefix, relative), lfs)
        local digest = sha256_hex(data)
        require_cond(digest == expected_hash, relative .. ": SDK file changed during validation")
        payloads[relative] = data
        digests[relative] = digest
        sdk_digests[#sdk_digests + 1] = { path = relative, sha256 = expected_hash }
    end
    for i = 1, #M.NOTICES do
        local name = M.NOTICES[i]
        local relative = "share/titan/" .. name
        local data = read_regular(join_path(prefix, relative), lfs)
        require_cond(#data > 0 and data == read_regular(join_path(source, name), lfs),
            relative .. ": notice disagrees with the source rock")
        payloads[relative] = data
        digests[relative] = sha256_hex(data)
    end

    local payload_names = {}
    for name in pairs(payloads) do payload_names[#payload_names + 1] = name end
    table.sort(payload_names)
    local files_list = json_codec.array({})
    for i = 1, #payload_names do
        local name = payload_names[i]
        files_list[#files_list + 1] = { path = name, sha256 = digests[name], size = #payloads[name] }
    end
    table.sort(sdk_digests, function(a, b) return a.path < b.path end)

    local manifest = {
        abi = abi,
        build_profile = profile,
        wasi_sdk_version = wasi_sdk,
        files = files_list,
        language_server_api = api,
        library_version = library,
        release = release,
        sdk_digests = sdk_digests,
        source_rock = { name = rock_name, sha256 = sha256_hex(rock_bytes) },
        tag = "v" .. release,
        titan_commit = args.commit,
    }
    payloads["manifest.json"] = json_codec.encode(manifest) .. "\n"
    M.write_pack(output, payloads, tools.process)
    print(string.format("Browser semantic pack (%s): %s", profile, output))
end

local REQUIRED_FLAGS = {
    ["--lua"] = "lua",
    ["--prefix"] = "prefix",
    ["--rocks-tree"] = "rocks_tree",
    ["--rock"] = "rock",
    ["--output"] = "output",
    ["--commit"] = "commit",
    ["--git-root"] = "git_root",
    ["--profile"] = "profile",
}

local function parse_args(argv)
    local parsed = {}
    local i = 1
    while i <= #argv do
        local flag = argv[i]
        local key = REQUIRED_FLAGS[flag]
        if not key then
            return nil, "unrecognized argument: " .. tostring(flag)
        end
        local val = argv[i + 1]
        if not val or val:match("^%s*$") then
            return nil, flag .. ": a nonempty value is required"
        end
        parsed[key] = val
        i = i + 2
    end
    for flag, key in pairs(REQUIRED_FLAGS) do
        if not parsed[key] then
            return nil, "missing required argument: " .. flag
        end
    end
    if parsed.profile ~= "production" and parsed.profile ~= "validation" then
        return nil, "--profile must be production or validation"
    end
    return parsed
end

function M.main(argv)
    local parsed, perr = parse_args(argv)
    if not parsed then
        io.stderr:write("browser-semantic-pack: " .. perr .. "\n")
        return 2
    end
    local ok, err = pcall(M.produce, parsed)
    if not ok then
        io.stderr:write("browser-semantic-pack: " .. tostring(err) .. "\n")
        return 1
    end
    return 0
end

-- Execute CLI whenever invoked directly as main chunk (including 0 arguments),
-- while still returning module M when loaded via `dofile` or `require`.
if debug.getinfo(3, "S") == nil and type(arg) == "table" and arg[0]
        and basename(arg[0]) == "browser_semantic_pack.lua" then
    os.exit(M.main(arg))
end

return M
