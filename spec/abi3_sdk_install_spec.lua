local assert = require "luassert"
local uv = require "luv"
local lfs = require "lfs"

local function mkdir(path)
    if lfs.attributes(path, "mode") == "directory" then return end
    mkdir(assert(path:match("^(.*)/[^/]+$")))
    assert(lfs.mkdir(path))
end

local function write(path, bytes)
    mkdir(assert(path:match("^(.*)/[^/]+$")))
    local file <close> = assert(io.open(path, "wb"))
    assert(file:write(bytes))
end

local function read(path)
    local input <close> = assert(io.open(path, "rb"))
    return input:read("a")
end

local function remove(path)
    local stat = uv.fs_lstat(path)
    if not stat then return end
    if stat.type == "directory" then
        local it = assert(uv.fs_scandir(path))
        for name in uv.fs_scandir_next, it do remove(path .. "/" .. name) end
        assert(uv.fs_rmdir(path))
    else assert(uv.fs_unlink(path)) end
end

local native, browser = "lib/titan/0.7/", "lib/titan-browser/0.7/"
local host = "libexec/titan/0.7/"
local windows = package.config:sub(1, 1) == "\\"
local suffix = windows and ".exe" or ""
local function entry(root, file) return root .. "/titan-sdk/" .. file end
local function missing(file) assert.is_nil(lfs.symlinkattributes(file, "mode"), file) end

-- Use the real filesystem and Lua post-install boundary. The CLI release
-- gate separately removes a real LuaRocks installation, not a test double.
describe("ABI 3 SDK publication", function()
    local dir, prefix, sdk, portable, installer, attempted
    local function publish(owner)
        assert(installer.publish(owner, prefix, prefix, prefix .. "/bin/luarocks"))
    end
    before_each(function()
        dir = assert(uv.fs_mkdtemp(assert(uv.os_tmpdir()) .. "/titan-sdk-test-XXXXXX")):gsub("\\", "/")
        prefix = dir .. "/installed tree"
        sdk = prefix .. "/lib/luarocks/rocks-5.5/titan/0.7.0-1"
        portable = prefix .. "/lib/luarocks/rocks-5.5/titan-browser/0.7.0-1"
        mkdir(prefix)
        attempted = {}
        local environment = setmetatable({ require = function(name)
            if name:match("^titan") then
                attempted[#attempted + 1] = name
                error("legacy compiler or support module loaded: " .. name)
            end
            return require(name)
        end }, { __index = _G })
        installer = assert(loadfile("scripts/titan_install.lua", "t", environment))()
    end)
    after_each(function()
        remove(dir)
        assert.same({}, attempted)
    end)

    it("tracks just the nested target-owned paths and sets executable permissions", function()
        local programs = { "bin/titanc" .. suffix, "bin/titanc-driver" .. suffix,
            host .. "llvm-worker" .. suffix, host .. "query" .. suffix, native .. "titan-compiler.so" }
        local data = { native .. "lib/titan-runtime.a", native .. "include/runtime/titan/ffi.h",
            native .. "titan-compiler.a", native .. "target.tpk",
            native .. "titan-compiler.so.dSYM/Contents/Resources/DWARF/titan-compiler.so" }
        local list = {}
        for _, group in ipairs({programs, data}) do
            for _, name in ipairs(group) do
                list[#list + 1] = name
                write(entry(sdk, name), name)
            end
        end
        write(entry(sdk, "include/lua.h"), "unselected")
        write(prefix .. "/include/lua.h", "lua-owned")
        publish(sdk)
        table.sort(list)
        assert.equal(table.concat(list, "\n") .. "\n", read(prefix .. "/" .. native .. "sdk-files"))
        assert.equal("lua-owned", read(prefix .. "/include/lua.h"))
        missing(prefix .. "/" .. native .. "sdk-digests")
        for _, group in ipairs({programs, data}) do
            for _, name in ipairs(group) do
                local path = prefix .. "/" .. name
                assert.equal(name, read(path))
                if not windows then
                    local executable = group == programs
                    assert.equal(executable and "rwxr-xr-x" or "rw-r--r--", lfs.attributes(path, "permissions"), name)
                end
            end
        end
    end)

    it("restores displaced binaries, stale paths and the previous receipt after a late failure", function()
        local old = native .. "include/old.h"
        local new = native .. "include/new.h"
        local compiler = "bin/titanc" .. suffix
        write(entry(sdk, compiler), "old executable")
        write(entry(sdk, old), "old header")
        write(entry(sdk, native .. "target.tpk"), "old pack")
        publish(sdk)
        local receipt = read(prefix .. "/" .. native .. "sdk-files")
        local update = assert(sdk:match("^(.+)/[^/]+$")) .. "/0.7.1-1"
        write(entry(update, compiler), "new executable")
        write(entry(update, new), "new header")
        write(entry(update, native .. "target.tpk"), "new pack")
        mkdir(update .. "/installer/location.lua") -- failure at the final atomic rename
        local ok = pcall(publish, update)
        assert.is_false(ok)
        assert.equal("old executable", read(prefix .. "/" .. compiler))
        assert.equal("old header", read(prefix .. "/" .. old))
        assert.equal("old pack", read(prefix .. "/" .. native .. "target.tpk"))
        assert.equal(receipt, read(prefix .. "/" .. native .. "sdk-files"))
        missing(prefix .. "/" .. new)
        for name in lfs.dir(prefix) do assert.is_nil(name:match("^%.titan%-sdk%-")) end
        remove(update .. "/installer/location.lua")
        publish(update)
        assert.equal("new executable", read(prefix .. "/" .. compiler))
        assert.equal("new header", read(prefix .. "/" .. new))
        missing(prefix .. "/" .. old)
    end)

    it("uninstalls independent browser assets without taking unrelated files or the native SDK", function()
        local assets = { "titan-compiler.a", "titan.a", "target.tpk", "include/runtime/abi3_entry.h",
            "lib/liblua.a", "sysroot/lib/wasm32-wasip1/libc.a", "titan-browser-run", "host.mjs",
            "tool.wasm", "tool.wasm.map", "tool.wasm.trace.gz" }
        for _, name in ipairs(assets) do write(entry(portable, browser .. name), name) end
        write(entry(sdk, native .. "titan.a"), "native library")
        publish(sdk)
        publish(portable)
        if not windows then
            assert.equal("rwxr-xr-x", lfs.attributes(prefix .. "/" .. browser .. "titan-browser-run", "permissions"))
        end
        local neighbors = { "client.a", "user/worker.mjs", "sysroot/installed-afterward.h" }
        for _, name in ipairs(neighbors) do write(prefix .. "/" .. browser .. name, name) end
        remove(portable)
        assert(installer.uninstall_browser_sdk(prefix, "0.7"))
        assert(installer.uninstall_browser_sdk(prefix, "0.7"))
        for _, name in ipairs(assets) do missing(prefix .. "/" .. browser .. name) end
        missing(prefix .. "/" .. browser .. "sdk-files")
        for _, name in ipairs(neighbors) do assert.equal(name, read(prefix .. "/" .. browser .. name)) end
        assert.equal("native library", read(prefix .. "/" .. native .. "titan.a"))
    end)

    it("rejects substituted cleanup authority, interrupted inventories and aliased pack names before mutation", function()
        write(entry(portable, browser .. "titan.a"), "original")
        publish(portable)
        local record = prefix .. "/" .. browser .. "sdk-files"
        local valid = read(record)
        for _, extra in ipairs({native .. "titan.a\n", "lib/titan/0.6/titan.a\n", "bin/titanc\n",
            browser .. "app.a\n", browser .. "lib/../../client.a\n", browser .. "sdk-files\n",
            browser .. "lib/no-newline", valid}) do
            write(record, valid .. extra)
            assert.is_false(pcall(installer.uninstall_browser_sdk, prefix, "0.7"))
            assert.equal("original", read(prefix .. "/" .. browser .. "titan.a"))
        end
        write(record, valid)
        write(entry(portable, browser .. "SDK-FILES"), "intruder")
        assert.is_false(pcall(publish, portable))
        assert.equal(valid, read(record))
        write(entry(sdk, host .. "other"), "not a worker")
        assert.is_false(pcall(publish, sdk))
        missing(prefix .. "/" .. host .. "other")
    end)

    it("refuses a redirected nested directory before removing the first file", function()
        write(entry(portable, browser .. "lib/a.a"), "library")
        write(entry(portable, browser .. "sysroot/include/static.h"), "staged")
        publish(portable)
        local sysroot = prefix .. "/" .. browser .. "sysroot"
        local moved = dir .. "/elsewhere"
        assert(uv.fs_rename(sysroot, moved))
        local linked, reason = uv.fs_symlink(moved, sysroot, {dir = true})
        if not linked and windows then pending("directory symlinks unavailable", reason); return end
        assert(linked, reason)
        assert.is_false(pcall(installer.uninstall_browser_sdk, prefix, "0.7"))
        assert.equal("library", read(prefix .. "/" .. browser .. "lib/a.a"))
        assert.equal("staged", read(moved .. "/include/static.h"))
    end)
end)
