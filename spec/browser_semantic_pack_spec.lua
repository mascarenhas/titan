-- Pure-Lua tests for the browser semantic release pack producer
-- (`scripts/browser_semantic_pack.lua`). Replaces the old Python unittest suite.
local compiler_io = require "titan-compiler.io"
local driver = require "titan-compiler.driver"
local installed_prefix = require "spec.support.installed_prefix"
local lfs = require "lfs"
local paths = require "titan-compiler.path"
local platform = require "titan-compiler.platform"
local process = require "titan-compiler.process"
local sha256 = require "titan-compiler.sha256"
local temporary = require "spec.support.temporary"
local version = require "titan-compiler.version"

local archive_util = dofile("scripts/archive_util.lua")
local json_codec = dofile("scripts/json_codec.lua")
local pack = dofile("scripts/browser_semantic_pack.lua")

local function read_bytes(filename)
    local f = assert(io.open(filename, "rb"))
    local data = f:read("a")
    f:close()
    return data
end

local function write_bytes(filename, data)
    local f = assert(io.open(filename, "wb"))
    f:write(data)
    f:close()
end

local function mkdir_p(dir)
    local norm = dir:gsub("\\", "/")
    local cur = norm:sub(1, 1) == "/" and "/" or ""
    for part in norm:gmatch("[^/]+") do
        if cur == "" or cur == "/" then
            cur = cur .. part
        else
            cur = cur .. "/" .. part
        end
        if not cur:match("^[A-Za-z]:$") then
            lfs.mkdir(cur)
        end
    end
    assert(lfs.attributes(dir, "mode") == "directory", "mkdir_p failed: " .. dir)
end

local function rm_rf(dir)
    local attr = lfs.symlinkattributes(dir)
    if not attr then return end
    if attr.mode == "directory" then
        for entry in lfs.dir(dir) do
            if entry ~= "." and entry ~= ".." then
                rm_rf(dir .. "/" .. entry)
            end
        end
        lfs.rmdir(dir)
    else
        os.remove(dir)
    end
end

local function copy_file(src, dst)
    mkdir_p(paths.dirname(dst))
    write_bytes(dst, read_bytes(src))
    if not platform.windows then
        local mode = lfs.attributes(src, "permissions")
        if mode and mode:find("x", 1, true) then
            os.execute("chmod +x '" .. dst:gsub("'", "'\\''") .. "'")
        end
    end
end

local function copy_tree(src, dst)
    mkdir_p(dst)
    for entry in lfs.dir(src) do
        if entry ~= "." and entry ~= ".." then
            local s = src .. "/" .. entry
            local d = dst .. "/" .. entry
            local attr = lfs.symlinkattributes(s)
            if attr and attr.mode == "directory" then
                copy_tree(s, d)
            elseif attr and attr.mode == "file" then
                copy_file(s, d)
            end
        end
    end
end

local function new_tempdir()
    local dir = temporary.name()
    os.remove(dir)
    mkdir_p(dir)
    return dir
end

local function make_env_overrides(strip_prefixes, extras)
    local uv = process.library()
    local overrides = {}
    for name in pairs(uv.os_environ()) do
        local upper = name:upper()
        for _, pfx in ipairs(strip_prefixes or {}) do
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

describe("browser semantic pack transport", function()
    local tempdirs = {}
    local function track(dir)
        tempdirs[#tempdirs + 1] = dir
        return dir
    end

    after_each(function()
        for i = #tempdirs, 1, -1 do
            rm_rf(tempdirs[i])
            tempdirs[i] = nil
        end
    end)

    it("produces sorted, reproducible ustar gzip-9 archives with no host metadata", function()
        local root = track(new_tempdir("titan-pack-transport"))
        mkdir_p(root .. "/first")
        mkdir_p(root .. "/second")
        local first = root .. "/first/a.tar.gz"
        local second = root .. "/second/b.tar.gz"
        local payloads_a = {
            ["share/titan/LICENSE"] = "authoritative text\n",
            ["manifest.json"] = "{}\n",
        }
        local payloads_b = {
            ["manifest.json"] = "{}\n",
            ["share/titan/LICENSE"] = "authoritative text\n",
        }
        pack.write_pack(first, payloads_a, process)
        pack.write_pack(second, payloads_b, process)

        local data_a = read_bytes(first)
        local data_b = read_bytes(second)
        assert.equal(data_a, data_b)
        assert.equal("\31\139\8\0\0\0\0\0\2\255", data_a:sub(1, 10))

        local entries = archive_util.read_ustar_tar(archive_util.gunzip(data_a))
        local names = {}
        for _, member in ipairs(entries) do
            names[#names + 1] = member.name
            assert.is_true(member.is_reg)
            assert.equal(tonumber("644", 8), member.mode)
            assert.equal(0, member.uid)
            assert.equal(0, member.gid)
            assert.equal(0, member.mtime)
            assert.equal("", member.uname)
            assert.equal("", member.gname)
            assert.equal(payloads_a[member.name], member.data)
        end
        assert.same({ "manifest.json", "share/titan/LICENSE" }, names)
    end)

    it("rejects wrong, missing, duplicate, and mismatched-pin source rock entries", function()
        local release = version.TITAN_VERSION
        local rockspec = "titan-" .. release .. "-1.rockspec"
        local root = track(new_tempdir("titan-pack-rock"))
        local contents = {
            [rockspec] = "rock metadata",
            ["dependency/source.c"] = "pinned object",
        }
        local entries = {}
        for name, data in pairs(contents) do
            entries[name] = archive_util.git_blob_id(data)
            local full = root .. "/" .. name
            mkdir_p(paths.dirname(full))
            write_bytes(full, data)
        end
        local pins = { dependency = "unused-commit" }
        local files = {
            { name = rockspec, data = contents[rockspec] },
            { name = "titan/" .. rockspec, data = contents[rockspec] },
            { name = "titan/dependency/source.c", data = contents["dependency/source.c"] },
        }

        local function verify(records)
            local zip_bytes = archive_util.write_stored_zip(records)
            pack.verify_rock(zip_bytes, root, entries, pins, rockspec, lfs)
        end

        verify(files)

        -- Also verify an independently deflated (method=8) ZIP archive (CR-3).
        local deflated_files = {}
        for i, rec in ipairs(files) do
            deflated_files[i] = {
                name = rec.name,
                data = rec.data,
                method = 8,
                comp_data = archive_util.deflate_via_gzip(rec.data, root, process),
            }
        end
        verify(deflated_files)

        local ok, err = pcall(verify, {
            files[1], files[2],
            { name = files[3].name, data = "different source" },
        })
        assert.is_false(ok)
        assert.truthy(tostring(err):find("disagrees with the producer source", 1, true), tostring(err))

        ok, err = pcall(verify, { files[1], files[2] })
        assert.is_false(ok)
        assert.truthy(tostring(err):find("missing titan/dependency/source.c", 1, true), tostring(err))

        ok, err = pcall(verify, { files[1], files[2], files[3], files[3] })
        assert.is_false(ok)
        assert.truthy(tostring(err):find("duplicate member", 1, true), tostring(err))

        entries["dependency/source.c"] = archive_util.git_blob_id("different pin")
        ok, err = pcall(verify, files)
        assert.is_false(ok)
        assert.truthy(tostring(err):find("disagrees with the pinned Git tree", 1, true), tostring(err))
    end)

    it("preserves prior destinations on atomic replacement failure and rejects failed writes and 0-arg CLI", function()
        local root = track(new_tempdir())
        local payloads = { ["manifest.json"] = "{}\n" }

        -- CR-1: Replacement onto an existing directory must fail without unlinking it
        -- and without leaving staged temp files behind.
        local dir_dest = root .. "/existing-dir"
        mkdir_p(dir_dest)
        local ok_dir, err_dir = pcall(pack.write_pack, dir_dest, payloads, process)
        assert.is_false(ok_dir)
        assert.truthy(tostring(err_dir):find("cannot publish pack output", 1, true), tostring(err_dir))
        assert.equal("directory", lfs.attributes(dir_dest, "mode"))
        for entry in lfs.dir(root) do
            assert.falsy(entry:match("^%.browser%-semantics%-"), "stale temp file left: " .. entry)
        end

        -- CR-1: Failing write/close must error cleanly without unlinking the destination
        -- (exercised through a fixture-owned symlink to /dev/full, never /dev/full directly).
        if not platform.windows and lfs.attributes("/dev/full", "mode") == "char device" then
            local full_link = root .. "/dev-full-link"
            assert(os.execute("ln -s /dev/full '" .. full_link:gsub("'", "'\\''") .. "'"))
            local ok_full, err_full = pcall(archive_util.write_file_checked, full_link, "payload")
            local link_still_exists = lfs.symlinkattributes(full_link) ~= nil
            os.remove(full_link)
            assert.is_false(ok_full)
            assert.truthy(tostring(err_full):find("cannot ", 1, true), tostring(err_full))
            assert.is_true(link_still_exists, "write_file_checked must not unlink destination on failure")
        end

        -- CR-1: Existing valid destination file survives when staging in a non-writable dir fails
        -- (guarded on actual non-writability so privileged/root test runs do not spuriously fail).
        if not platform.windows then
            local ro_dir = root .. "/readonly"
            mkdir_p(ro_dir)
            local existing = ro_dir .. "/existing.tar.gz"
            write_bytes(existing, "ORIGINAL-RELEASE-BYTES")
            os.execute("chmod 0555 '" .. ro_dir:gsub("'", "'\\''") .. "'")
            local probe_path = ro_dir .. "/.writable-probe"
            local probe = io.open(probe_path, "wb")
            if probe then
                probe:close()
                os.remove(probe_path)
            else
                local ok_ro = pcall(pack.write_pack, existing, payloads, process)
                os.execute("chmod 0755 '" .. ro_dir:gsub("'", "'\\''") .. "'")
                assert.is_false(ok_ro)
                assert.equal("ORIGINAL-RELEASE-BYTES", read_bytes(existing))
            end
            os.execute("chmod 0755 '" .. ro_dir:gsub("'", "'\\''") .. "'")
        end

        -- CR-4: Invoking browser_semantic_pack.lua with 0 arguments must exit 2 (not silently exit 0).
        local active = installed_prefix.active()
        local lua_exe = paths.join(active, platform.windows and "bin/lua.exe" or "bin/lua")
        local zero = process.capture({ lua_exe, "-E", "scripts/browser_semantic_pack.lua" },
            { stderr_to_stdout = true })
        assert.is_true(zero.started)
        assert.is_false(zero.ok)
        assert.equal(2, zero.status)
        assert.truthy((zero.output or ""):find("missing required argument", 1, true), zero.output)

        -- CR-3: An explicit bad TITAN_PACK_TEST_PREFIX must fail closed, never silently pend.
        -- Invoke busted.runner directly via the installed Lua binary so Windows never spawns .bat.
        local share = active:gsub("\\", "/") .. "/share/lua/5.5"
        local lib = active:gsub("\\", "/") .. "/lib/lua/5.5"
        local ext = platform.windows and "dll" or "so"
        if lfs.attributes(share .. "/busted/runner.lua", "mode") == "file" then
            local bad_prefix = root .. "/empty-prefix"
            mkdir_p(bad_prefix)
            local runner = root .. "/run_busted.lua"
            write_bytes(runner, string.format(
                'package.path = %q\npackage.cpath = %q\nrequire("busted.runner")({ standalone = false })\n',
                share .. "/?.lua;" .. share .. "/?/init.lua;./?.lua;./?/init.lua",
                lib .. "/?." .. ext
            ))
            local res = process.capture({
                lua_exe, "-E", runner,
                "--filter=produces reproducible, relocatable packs",
                "spec/browser_semantic_pack_spec.lua",
            }, {
                env = make_env_overrides({}, { TITAN_PACK_TEST_PREFIX = bad_prefix }),
                stderr_to_stdout = true,
            })
            assert.is_true(res.started)
            assert.is_false(res.ok, "expected explicit bad TITAN_PACK_TEST_PREFIX to fail:\n" .. tostring(res.output))
            assert.truthy((res.output or ""):find("TITAN_PACK_TEST_PREFIX", 1, true), res.output)
        end
    end)

    describe("full SDK browser semantic pack producer", function()
        local strategy = compiler_io.new_sync()
        local env_prefix = os.getenv("TITAN_PACK_TEST_PREFIX")
        local explicit_prefix = env_prefix ~= nil and env_prefix ~= ""
        local active_prefix = explicit_prefix and env_prefix or installed_prefix.active()
        local browser_bin = driver.installed_paths(active_prefix, "browser").titan_bin
        local semantic_stat = strategy:stat(paths.join(browser_bin, "analysis-target"))
        local git_stat = strategy:stat(".git")
        local full_sdk = semantic_stat ~= nil and semantic_stat.kind == "file" and git_stat ~= nil
        local skip_reason = (semantic_stat and semantic_stat.kind == "file")
            and "requires a Git root" or "requires a finished browser SDK"

        local function require_full_sdk()
            if full_sdk then return true end
            if explicit_prefix then
                error("TITAN_PACK_TEST_PREFIX=" .. active_prefix .. " failed prerequisite: " .. skip_reason, 0)
            end
            pending(skip_reason)
            return false
        end

        local fixture_root, prefix, relative, assets, lua_bin, profile, commit, rock_path

        local function run_lua(script, ...)
            local share = prefix:gsub("\\", "/") .. "/share/lua/5.5"
            local lib = prefix:gsub("\\", "/") .. "/lib/lua/5.5"
            local ext = platform.windows and "dll" or "so"
            local setup = string.format(
                'package.path = %q; package.cpath = %q\n',
                share .. "/?.lua;" .. share .. "/?/init.lua",
                lib .. "/?." .. ext)
            local script_file = fixture_root .. "/inline.lua"
            write_bytes(script_file, setup .. script)
            local argv = { lua_bin, "-E", script_file }
            for i = 1, select("#", ...) do
                argv[#argv + 1] = tostring(select(i, ...))
            end
            local res = process.capture(argv, {
                env = make_env_overrides({ "EM", "TITAN_", "LUA_" }),
                stderr_to_stdout = true,
            })
            assert.is_true(res.started and res.ok, res.output or res.diagnostic)
        end

        local function archive_git_into(records, tree, rev, pfx)
            local res = process.capture({ "git", "-C", tree, "archive", rev }, {
                env = make_env_overrides({ "GIT_" }),
                stderr_to_stdout = false,
            })
            assert.is_true(res.started and res.ok, "git archive failed")
            for _, member in ipairs(archive_util.read_ustar_tar(res.output)) do
                if member.is_reg then
                    records[#records + 1] = { name = pfx .. "/" .. member.name, data = member.data }
                end
            end
            local ls_res = process.capture({ "git", "-C", tree, "ls-tree", "-rz", rev }, {
                env = make_env_overrides({ "GIT_" }),
                stderr_to_stdout = false,
            })
            assert.is_true(ls_res.started and ls_res.ok, "git ls-tree failed")
            local raw = ls_res.output
            local pos = 1
            while pos <= #raw do
                local z = raw:find("\0", pos, true)
                local rec = z and raw:sub(pos, z - 1) or raw:sub(pos)
                pos = z and (z + 1) or (#raw + 1)
                if rec:sub(1, 7) == "160000 " then
                    local info, name = rec:match("^([^\t]+)\t(.+)$")
                    local oid = info:match("(%S+)$")
                    archive_git_into(records, tree .. "/" .. name, oid, pfx .. "/" .. name)
                end
            end
        end

        local function make_pack(output_file, overrides)
            local values = {
                PREFIX = prefix,
                ROCKS_TREE = prefix,
                SOURCE_ROCK = rock_path,
                TITAN_COMMIT = commit,
                PACK_OUTPUT = output_file,
                TITAN_BUILD_PROFILE = profile,
            }
            for k, v in pairs(overrides or {}) do values[k] = v end
            local argv = platform.windows
                and { "mingw32-make", "-f", "Makefile.win", "--no-print-directory", "browser-semantic-pack" }
                or { "make", "--no-print-directory", "browser-semantic-pack" }
            for k, v in pairs(values) do
                argv[#argv + 1] = k .. "=" .. tostring(v):gsub("\\", "/")
            end
            local poisoned = make_env_overrides({ "EM", "TITAN_", "LUA_" }, {
                GIT_DIR = fixture_root .. "/wrong git directory",
                GIT_WORK_TREE = fixture_root .. "/wrong worktree",
                LUA_PATH = "/invalid/?.lua",
                LUA_INIT = "error('unexpected startup')",
                TITAN_TARGET = "invalid",
                TITAN_PATH = fixture_root .. "/wrong provider",
                TITAN_ROOT = "/invalid",
            })
            return process.capture(argv, { env = poisoned, stderr_to_stdout = true })
        end

        local function setup_fixture()
            fixture_root = track(new_tempdir("titan-pack-full"))
            local installed = assert(strategy:realpath(active_prefix))
            prefix = fixture_root .. "/private SDK"
            relative = "lib/titan-browser/" .. version.TITAN_LIBRARY_VERSION
            assets = prefix .. "/" .. relative
            mkdir_p(assets)
            local lua_name = platform.windows and "lua.exe" or "lua"
            lua_bin = prefix .. "/bin/" .. lua_name
            copy_file(installed .. "/bin/" .. lua_name, lua_bin)
            if platform.windows then
                for entry in lfs.dir(installed .. "/bin") do
                    if entry:sub(-4):lower() == ".dll" then
                        copy_file(installed .. "/bin/" .. entry, prefix .. "/bin/" .. entry)
                    end
                end
            end
            for _, leaf in ipairs({ "absent-modules", "analysis-target", "titan.a", "build-profile" }) do
                copy_file(installed .. "/" .. relative .. "/" .. leaf, assets .. "/" .. leaf)
            end
            for _, dir in ipairs({ "share/lua/5.5", "lib/lua/5.5", "share/titan" }) do
                copy_tree(installed .. "/" .. dir, prefix .. "/" .. dir)
            end
            profile = read_bytes(assets .. "/build-profile"):gsub("%s+$", "")

            run_lua([[
local incremental = require "titan-compiler.incremental"
local io_mod = require("titan-compiler.io").new_sync()
local digest = { io = io_mod, cache_adapter = { sha256_binary = require("titan")._sha256_binary } }
local inst, copied = arg[1], arg[2]
assert(incremental.load_sdk_digests(digest, inst .. "/sdk-digests"))
local rows = assert(digest.incremental.sdk).files
local files = {}
for index, leaf in ipairs({ "absent-modules", "analysis-target", "titan.a" }) do
    local source = assert(io_mod:realpath(inst .. "/" .. leaf))
    local destination = copied .. "/" .. leaf
    assert(assert(rows[source]).digest == incremental.file_digest(digest, destination))
    files[index] = destination
end
assert(incremental.write_sdk_digests(digest, copied .. "/sdk-digests", files))
]], installed .. "/" .. relative, assets)

            local rev_res = process.capture({ "git", "rev-parse", "HEAD" }, {
                env = make_env_overrides({ "GIT_" }),
                stderr_to_stdout = false,
            })
            assert.is_true(rev_res.started and rev_res.ok)
            commit = rev_res.output:gsub("%s+$", "")

            local release = version.TITAN_VERSION
            local rockspec = "titan-" .. release .. "-1.rockspec"
            rock_path = fixture_root .. "/titan-" .. release .. "-1.src.rock"
            local records = {
                { name = rockspec, data = read_bytes(rockspec) },
            }
            archive_git_into(records, ".", commit, "titan")
            write_bytes(rock_path, archive_util.write_stored_zip(records))
        end

        local function output_path(subdir)
            local dir = fixture_root .. "/" .. subdir
            mkdir_p(dir)
            return dir .. "/titan-" .. version.TITAN_VERSION .. "-1-browser-semantics.tar.gz"
        end

        it("produces reproducible, relocatable packs from a full SDK", function()
            if not require_full_sdk() then return end
            setup_fixture()

            local first, second = output_path("one"), output_path("two")
            for _, out in ipairs({ first, second }) do
                local res = make_pack(out)
                assert.is_true(res.started and res.ok, res.output or res.diagnostic)
            end
            local bytes_first = read_bytes(first)
            assert.equal(bytes_first, read_bytes(second))

            local semantic = {}
            for i, name in ipairs(pack.SEMANTIC_FILES) do semantic[i] = relative .. "/" .. name end
            local expected = {}
            for _, p in ipairs(semantic) do expected[#expected + 1] = p end
            for _, name in ipairs(pack.NOTICES) do expected[#expected + 1] = "share/titan/" .. name end
            table.sort(expected)

            local entries = archive_util.read_ustar_tar(archive_util.gunzip(bytes_first, fixture_root, process))
            local by_name, actual_names = {}, {}
            for _, member in ipairs(entries) do
                by_name[member.name] = member
                actual_names[#actual_names + 1] = member.name
            end
            local expected_all = { "manifest.json" }
            for _, p in ipairs(expected) do expected_all[#expected_all + 1] = p end
            table.sort(expected_all)
            assert.same(expected_all, actual_names)

            local raw_manifest = by_name["manifest.json"].data
            local manifest = json_codec.decode(raw_manifest)
            assert.equal(json_codec.encode(manifest) .. "\n", raw_manifest)
            assert.equal(commit, manifest.titan_commit)
            assert.equal(profile, manifest.build_profile)
            local support = require "titan"
            local sha_fn = function(d) return sha256.hex_via(support._sha256_binary, d) end
            assert.same({
                name = "titan-" .. version.TITAN_VERSION .. "-1.src.rock",
                sha256 = sha_fn(read_bytes(rock_path)),
            }, manifest.source_rock)

            local manifest_paths = {}
            for i, row in ipairs(manifest.files) do manifest_paths[i] = row.path end
            assert.same(expected, manifest_paths)
            local sdk_digest_paths = {}
            for i, row in ipairs(manifest.sdk_digests) do sdk_digest_paths[i] = row.path end
            assert.same(semantic, sdk_digest_paths)

            local semantic_set = {}
            for _, p in ipairs(semantic) do semantic_set[p] = true end
            local relocated = fixture_root .. "/relocated"
            for _, row in ipairs(manifest.files) do
                local member = by_name[row.path]
                assert.is_true(member.is_reg)
                assert.equal(#member.data, row.size)
                assert.equal(sha_fn(member.data), row.sha256)
                assert.equal(read_bytes(prefix .. "/" .. row.path), member.data)
                if semantic_set[row.path] then
                    local dst = relocated .. "/" .. row.path
                    mkdir_p(paths.dirname(dst))
                    write_bytes(dst, member.data)
                end
            end

            run_lua([[
local path = arg[1]
local drv = require "titan-compiler.driver"
local io_mod = setmetatable({
    run = function() error("a semantic input unexpectedly started a process") end,
}, { __index = require("titan-compiler.io").new_sync() })
local tgt = assert(drv.browser_analysis_target(path, { io = io_mod }))
local ctx = drv.new_resolver_context({
    io = io_mod, target = "browser", analysis_only = true, browser_analysis_target = tgt,
})
local json_iface, provider, _, inventory = drv.find_static_interface("", "titan.json", ctx)
assert(json_iface and provider == tgt.provider_file and #inventory.key_order == 24)
assert(drv.language_server_cache_identity({ context = ctx }))
assert(drv.close_resolver_context(ctx))
]], relocated)
        end)

        it("rejects invalid SDK/rock pairs without leaving pack output", function()
            if not require_full_sdk() then return end
            setup_fixture()

            local output = output_path("negative")
            local further = fixture_root .. "/other prefix"
            mkdir_p(further)

            local function reject(reason, dest, overrides)
                local target_out = dest or output
                local res = make_pack(target_out, overrides)
                assert.is_false(res.ok, "expected failure containing '" .. reason .. "', got: " .. tostring(res.output))
                assert.truthy((res.output or ""):find(reason, 1, true),
                    "expected '" .. reason .. "' in:\n" .. tostring(res.output))
                assert.is_nil(lfs.symlinkattributes(target_out), "pack output should not exist after rejection")
            end

            reject("SOURCE_ROCK is required", output, { SOURCE_ROCK = "" })
            reject("same PREFIX and ROCKS_TREE", output, { ROCKS_TREE = further })
            reject("PACK_OUTPUT must be outside", prefix .. "/" .. paths.basename(output), nil)
            reject("build profile does not match", output, {
                TITAN_BUILD_PROFILE = (profile == "production") and "validation" or "production",
            })

            local mutations = {
                { assets .. "/titan.a", "titan.a: missing file", nil },
                { assets .. "/titan.a", "titan.a: digest disagrees", "!<arch>\n" },
                { prefix .. "/share/titan/LICENSES/lua-LICENSE", "notice disagrees", "changed notice" },
                { prefix .. "/share/lua/5.5/titan-compiler/version.lua", "compiler source disagrees", "return {}" },
                { prefix .. "/share/lua/5.5/titan-compiler/process.lua", "compiler source disagrees", "return {}" },
                { prefix .. "/share/lua/5.5/titan-compiler/sha256.lua", "compiler source disagrees", "return {}" },
                { rock_path, "not a zip file", "wrong source rock" },
            }
            for _, mut in ipairs(mutations) do
                local file, reason, replacement = mut[1], mut[2], mut[3]
                local real = read_bytes(file)
                local ok, err = pcall(function()
                    if replacement == nil then
                        os.remove(file)
                    else
                        write_bytes(file, replacement)
                    end
                    reject(reason, nil, nil)
                end)
                write_bytes(file, real)
                assert(ok, err)
            end

            -- CR-2: Non-regular *.lua entry (symlink) inside candidate compiler must be rejected.
            if not platform.windows then
                local sym = prefix .. "/share/lua/5.5/titan-compiler/extra_symlink.lua"
                assert(os.execute("ln -s '" .. (prefix .. "/share/lua/5.5/titan-compiler/version.lua"):gsub("'", "'\\''") ..
                    "' '" .. sym:gsub("'", "'\\''") .. "'"))
                local ok_s, err_s = pcall(reject, "expected a regular file", nil, nil)
                os.remove(sym)
                assert(ok_s, err_s)
            end

            local manifest_file = assets .. "/sdk-digests"
            local original_manifest = read_bytes(manifest_file)
            local ok_m, err_m = pcall(function()
                run_lua([[
local manifest, absent = arg[1], arg[2]
local io_mod = require("titan-compiler.io").new_sync()
local codec = require "titan-compiler.graphcodec"
local record = assert(codec.decode(assert(io_mod:read_file(manifest))))
record.files[assert(io_mod:realpath(absent))] = nil
assert(io_mod:write_file(manifest, assert(codec.encode(record))))
]], manifest_file, assets .. "/absent-modules")
                reject("sdk-digests: missing record for absent-modules", nil, nil)
            end)
            write_bytes(manifest_file, original_manifest)
            assert(ok_m, err_m)

            local target_file = assets .. "/analysis-target"
            local provider_file = assets .. "/titan.a"
            local original_target = read_bytes(target_file)
            local original_provider = read_bytes(provider_file)
            local ok_t, err_t = pcall(function()
                run_lua([[
local pathname = arg[1]
local io_mod = require("titan-compiler.io").new_sync()
local codec = require "titan-compiler.graphcodec"
local ver = require "titan-compiler.version"
local record = assert(codec.decode(assert(io_mod:read_file(pathname))))
record.release = ver.TITAN_LIBRARY_VERSION .. ".99"
assert(io_mod:write_file(pathname, assert(codec.encode(record))))
]], target_file)
                reject("analysis-target: release does not match the SDK compiler", nil, nil)

                write_bytes(target_file, original_target)
                run_lua([[
local pathname = arg[1]
local io_mod = require("titan-compiler.io").new_sync()
local codec = require "titan-compiler.graphcodec"
local record = assert(codec.decode(assert(io_mod:read_file(pathname))))
record.lua.fork_revision = string.rep("a", 40)
assert(io_mod:write_file(pathname, assert(codec.encode(record))))
]], target_file)
                reject("Lua fork does not match", nil, nil)

                write_bytes(target_file, original_target)
                run_lua([[
local tgt_path, prov_path = arg[1], arg[2]
local io_mod = require("titan-compiler.io").new_sync()
local codec = require "titan-compiler.graphcodec"
local archive = assert(require("titan-compiler.staticmetadata").scan_archive(prov_path, { io = io_mod }))
local object
for _, member in ipairs(archive.members) do
    if member.metadata and member.metadata.module == "titan.browser" then
        object = member.bytes
        break
    end
end
assert(object, "full provider is missing titan.browser's primary object")
local header = ("%-16s%-12d%-6d%-6d%-8s%-10d`\n"):format("browser.o/", 0, 0, 0, "100644", #object)
local subset = "!<arch>\n" .. header .. object .. (#object % 2 == 1 and "\n" or "")
assert(io_mod:write_file(prov_path, subset))
local record = assert(codec.decode(assert(io_mod:read_file(tgt_path))))
record.provider_sha256 = require("titan-compiler.sha256").hex_via(
    require("titan")._sha256_binary, subset)
assert(io_mod:write_file(tgt_path, assert(codec.encode(record))))
]], target_file, provider_file)
                reject("expected the full browser standard provider inventory", nil, nil)
            end)
            write_bytes(target_file, original_target)
            write_bytes(provider_file, original_provider)
            assert(ok_t, err_t)
        end)
    end)
end)
