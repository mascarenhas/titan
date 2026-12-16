local assert = require "luassert"
local checker = require "titan-compiler.checker"
local compiler_io = require "titan-compiler.io"
local driver = require "titan-compiler.driver"
local graphcodec = require "titan-compiler.graphcodec"
local playground = require "titan-compiler.playground"
local staticmetadata = require "titan-compiler.staticmetadata"
local types = require "titan-compiler.types"
local path = require "titan-compiler.path"
local platform = require "titan-compiler.platform"
local process = require "titan-compiler.process"
local installed_prefix = require "spec.support.installed_prefix"
local toolchain = require "spec.support.browser_toolchain"
local browser_fixtures = require "spec.support.browser_fixtures"
local files = require "spec.fixtures.target_selection.support"
local temporary = require "spec.support.temporary"
local lfs = require "lfs"

local strategy = compiler_io.new_sync()
local PREFIX = installed_prefix.active()
local SDK = driver.installed_paths(PREFIX, "browser").titan_bin

local function read(filename)
    return assert(strategy:read_file(filename))
end

local function run(argv, directory)
    local previous = directory and assert(lfs.currentdir())
    if directory then assert(lfs.chdir(directory)) end
    local called, result = pcall(strategy.run, strategy, argv, { stderr_to_stdout = true })
    if previous then assert(lfs.chdir(previous)) end
    assert.is_true(called, result)
    return result.ok, result.output or result.diagnostic or ""
end

describe("in-memory compiler I/O", function()
    it("owns its files and directories without a host filesystem or processes", function()
        local io = compiler_io.new_memory({ cwd = "/project", files = { ["/project/a/main.titan"] = "main" } })
        compiler_io.validate(io)
        assert.equal("/project", io:cwd())
        assert.equal("file", io:stat("a/main.titan").kind)
        assert.equal(4, io:stat("/project/a/main.titan").size)
        assert.equal("directory", io:lstat("/project/a").kind)
        assert.is_nil((io:stat("missing.titan")))
        assert.equal("/project/a/main.titan", io:realpath("./a/../a/main.titan"))
        assert.equal("mai", io:read_file("a/main.titan", 2))
        assert.is_true(io:readable("a/main.titan"))
        assert.same({ "a" }, io:list("/project"))
        assert.is_nil((io:write_file("b/new.titan", "x")))
        assert.is_true(io:mkdir("b"))
        assert.is_true(io:write_file("b/new.titan", "x"))
        assert.is_true(io:rename("b/new.titan", "b/moved.titan"))
        assert.same({ "moved.titan" }, io:list("b"))
        assert.is_nil((io:rmdir("b")))
        assert.is_true(io:unlink("b/moved.titan"))
        assert.is_true(io:rmdir("b"))
        local reserved = io:tmpname()
        assert.equal("", io:read_file(reserved))
        local result = io:run({ "clang", "--version" })
        assert.is_false(result.started)
        assert.is_false(result.ok)
        assert.has_error(function() compiler_io.new_memory({ cwd = "relative" }) end)
    end)

    it("keeps one coherent namespace with unique reservations and POSIX renames", function()
        for _, files in ipairs({
            { ["/a"] = "file", ["/a/b"] = "nested" },
            { ["/a/b/c"] = "nested", ["/a/b"] = "file" },
            { ["/x"] = "one", ["/./x"] = "two" },
        }) do
            assert.has_error(function() compiler_io.new_memory({ files = files }) end)
        end
        assert.has_error(function() compiler_io.new_memory({ cwd = "/w", files = { ["/w"] = "file" } }) end)

        local io = compiler_io.new_memory({ files = { ["/.titan-temporary/1"] = "kept" } })
        local reserved = io:tmpname()
        assert.are_not.equal("/.titan-temporary/1", reserved)
        assert.equal("kept", io:read_file("/.titan-temporary/1"))
        assert.equal("", io:read_file(reserved))
        assert.are_not.equal(reserved, io:tmpname())

        for _, limit in ipairs({ -1, 1.5, math.maxinteger, 0 / 0, math.huge, "2" }) do
            local bytes, err = io:read_file("/.titan-temporary/1", limit)
            assert.is_nil(bytes)
            assert.equal("read limit must be a nonnegative integer", err)
        end
        assert.equal("k", io:read_file("/.titan-temporary/1", 0))

        io = compiler_io.new_memory({ cwd = "/w", files = {
            ["/src/a.titan"] = "a", ["/src/sub/b.titan"] = "b", ["/full/x"] = "x" } })
        assert.truthy(io:mkdir("/empty"))
        assert.is_true(io:rename("/src", "/empty"))
        assert.is_nil((io:stat("/src")))
        assert.equal("b", io:read_file("/empty/sub/b.titan"))
        assert.same({ "a.titan", "sub" }, io:list("/empty"))
        assert.is_nil((io:rename("/empty", "/full")))
        assert.is_nil((io:rename("/empty", "/empty/sub/inner")))
        assert.is_nil((io:rename("/", "/root")))
        assert.is_nil((io:rename("/empty/a.titan", "/empty/sub")))
        assert.is_nil((io:rename("/empty", "/full/x")))
        assert.is_nil((io:rename("/w", "/elsewhere")))
        assert.is_true(io:rename("/empty/a.titan", "/full/x"))
        assert.equal("a", io:read_file("/full/x"))
    end)

    it("refuses invalid trees, existing directories and missing parents", function()
        assert.has_error(function() compiler_io.new_memory({ files = { ["/"] = "root" } }) end)
        assert.has_error(function() compiler_io.new_memory({ files = { ["/a"] = 1 } }) end)
        local io = compiler_io.new_memory({ files = { ["/a/b"] = "x" } })
        local made, err = io:mkdir("/a")
        assert.is_nil(made)
        assert.equal("path already exists: /a", err)
        made, err = io:mkdir("/missing/child")
        assert.is_nil(made)
        assert.matches("does not exist", err)
    end)
end)

-- The installed browser SDK's semantic assets: pending without the browser
-- toolchain and SDK, an error under TITAN_REQUIRE_BROWSER_TOOLCHAIN=1.
local function semantic_assets()
    local info, why = toolchain.require({ sdk = true })
    if not info then return nil, why end
    local native = assert(driver.browser_analysis_target(PREFIX))
    return {
        native = native,
        catalog = assert(driver.browser_analysis_catalog(native)),
        analysis_target = read(path.join(SDK, "analysis-target")),
        absent_modules = read(path.join(SDK, "absent-modules")),
    }
end

local function memory_pack(assets, root, extra)
    local directory = driver.installed_paths(root, "browser").titan_bin
    local files = {
        [directory .. "/analysis-target"] = assets.analysis_target,
        [directory .. "/absent-modules"] = assets.absent_modules,
    }
    for name, contents in pairs(extra or {}) do files[directory .. "/" .. name] = contents end
    return compiler_io.new_memory({ files = files })
end

describe("browser semantic catalog", function()
    local saved_imported, saved_registry
    before_each(function() saved_imported, saved_registry = driver.imported, types.registry end)
    after_each(function() driver.imported, types.registry = saved_imported, saved_registry end)

    it("rehydrates the scanned provider without reading its archive", function()
        local assets, why = semantic_assets()
        if not assets then pending(why); return end
        assert.equal(assets.catalog, assert(driver.browser_analysis_catalog(assets.native)))
        local handle = assert(driver.browser_analysis_target("/sdk",
            { io = memory_pack(assets, "/sdk"), catalog = assets.catalog }))
        assert.equal(assets.native.identity, handle.identity)
        assert.equal(driver.installed_paths("/sdk", "browser").titan_bin .. "/titan.a", handle.provider_file)
        local again, again_error = driver.browser_analysis_catalog(handle)
        assert.is_nil(again)
        assert.matches("scanned from its archive", again_error)

        local catalog = assert(graphcodec.decode(assets.catalog))
        catalog.provider_sha256 = string.rep("0", 64)
        local stale, stale_error = driver.browser_analysis_target("/sdk",
            { io = memory_pack(assets, "/sdk"), catalog = graphcodec.encode(catalog) })
        assert.is_nil(stale)
        assert.matches("does not describe the provider analysis%-target names", stale_error)
    end)

    it("rejects malformed catalogs and mismatched archives", function()
        local assets, why = semantic_assets()
        if not assets then pending(why); return end
        local function open(catalog, extra)
            return driver.browser_analysis_target("/sdk", { io = memory_pack(assets, "/sdk", extra), catalog = catalog })
        end
        local function altered(change)
            local catalog = assert(graphcodec.decode(assets.catalog))
            change(catalog)
            return graphcodec.encode(catalog)
        end
        for _, case in ipairs({
            { altered(function(catalog) catalog.format = "other" end), "browser catalog: unsupported format" },
            { altered(function(catalog) catalog.modules[next(catalog.modules)] = "member" end),
                "browser catalog: malformed entry for" },
            { altered(function(catalog) catalog.modules = {} end), "expected a nonempty Wasm provider archive" },
            { "not a catalog", "browser catalog:" },
        }) do
            local handle, err = open(case[1])
            assert.is_nil(handle)
            assert.truthy(err:find(case[2], 1, true), err)
        end
        local handle, err = open(nil, { ["titan.a"] = "not the provider" })
        assert.is_nil(handle)
        assert.matches("titan%.a: digest disagrees with analysis%-target", err)
    end)

    it("serves one analysis-only or one emit-only context per handle", function()
        local assets, why = semantic_assets()
        if not assets then pending(why); return end
        local handle = assets.native
        for _, options in ipairs({
            { target = "browser", browser_analysis_target = handle },
            { target = "browser", analysis_only = true, emit_c_only = true, browser_analysis_target = handle },
            { target = "browser", emit_c_only = true },
            { target = "browser", emit_c_only = false, analysis_only = true, browser_analysis_target = handle },
            { target = "browser", emit_c_only = true, browser_analysis_target = handle, completion_closed_world = true },
            { target = "browser", emit_c_only = true, browser_analysis_target = handle, output_root = "/out" },
        }) do
            assert.has_error(function() driver.new_resolver_context(options) end)
        end
        local context = driver.new_resolver_context({ target = "browser", emit_c_only = true,
            browser_analysis_target = handle, io = compiler_io.new_memory() })
        assert.is_true(context.emit_c_only)
        assert.is_false(context.analysis_only)
        assert(driver.close_resolver_context(context))
    end)

    it("emits only checked sources of finalized emit-only contexts", function()
        local assets, why = semantic_assets()
        if not assets then pending(why); return end
        local function refused(context, pattern)
            local called, err = pcall(driver.emit_module_c, context, "main")
            assert.is_false(called)
            assert.matches(pattern, err)
        end
        local analysis = driver.new_resolver_context({ target = "browser", analysis_only = true,
            browser_analysis_target = assets.native, io = compiler_io.new_memory() })
        refused(analysis, "C emission requires an emit%-only browser context")
        assert(driver.close_resolver_context(analysis))
        local context = driver.new_resolver_context({ target = "browser", emit_c_only = true,
            browser_analysis_target = assets.native, io = compiler_io.new_memory() })
        refused(context, "C emission requires a finalized resolver context")
        assert(driver.finalize_resolver_context(context))
        local emitted, err = driver.emit_module_c(context, "main")
        assert.is_nil(emitted)
        assert.equal("module 'main' has no checked source in this context", err)
        assert(driver.close_resolver_context(context))
    end)

    -- Foreign C checking runs the analysis toolchain through the context's
    -- strategy, so only a host strategy reaches a foreign-function dependency.
    it("emits a foreign-function dependency's header by its relative path", function()
        local assets, why = semantic_assets()
        if not assets then pending(why); return end
        local workspace = temporary.name(); assert(os.remove(workspace)); files.mkdir(workspace)
        files.write(path.join(workspace, "main.titan"), 'local m = import "lib.math.titan"\n' ..
            "function main(args: {string}): integer\n  return (m.same(0 as foreign int) as integer)\nend\n")
        files.write(path.join(workspace, "lib/math.titan"), "foreign function same(a: int): int\n  return a\nend\n")
        local previous = assert(lfs.currentdir())
        assert(lfs.chdir(workspace))
        local called, result = pcall(function()
            driver.imported, types.registry = {}, {}
            local context = driver.new_resolver_context({ target = "browser", emit_c_only = true,
                browser_analysis_target = assets.native, io = compiler_io.new_sync(), transient_caches = true })
            context.link_kind = "program"
            local loader = driver.defaultloader({}, { context = context, source_roots = { main = true } })
            local _, errors = checker.checkimport("main", loader)
            assert.is_nil(errors[1])
            assert(driver.finalize_resolver_context(context))
            local emitted = { main = assert(driver.emit_module_c(context, "main")),
                math = assert(driver.emit_module_c(context, "lib.math")) }
            assert(driver.close_resolver_context(context))
            return emitted
        end)
        assert(lfs.chdir(previous))
        files.remove(workspace)
        assert(called, result)
        assert.truthy(result.main.unit.code:find('#include "lib/math.titan.h"', 1, true))
        assert.equal("lib/math.titan.h", result.math.headers[2].filename)
        assert.truthy(result.math.headers[2].contents:find('#include "math.ffi.h"', 1, true))
    end)
end)

describe("browser provider catalogs", function()
    local saved_imported, saved_registry
    before_each(function() saved_imported, saved_registry = driver.imported, types.registry end)
    after_each(function() driver.imported, types.registry = saved_imported, saved_registry end)

    it("accepts only package archive names outside the SDK namespace", function()
        for name, prefix in pairs({ ["cui.a"] = "cui", ["pkg/sub.a"] = "pkg.sub", ["a_b-c/d.a"] = "a_b-c.d",
                ["pkg/titan/x.a"] = "pkg.titan.x" }) do
            assert.equal(prefix, staticmetadata.valid_relative_archive(name), name)
        end
        for _, name in ipairs({ "titan.a", "titan/json.a", "TITAN.a", "pkg/titan.a", "cui.so", "cui", ".a",
                "a.b.a", "/cui.a", "../cui.a", "a//b.a", "a\\b.a", "9cui.a", "cui.A", false, 1 }) do
            local expected = name == "TITAN.a" and "TITAN" or false
            assert.equal(expected, staticmetadata.valid_relative_archive(name), tostring(name))
        end
        -- The dynamic carrier predicate is a separate rule.
        assert.is_false(staticmetadata.valid_relative_provider("cui.a"))
        assert.is_true(staticmetadata.valid_relative_provider("cui.so"))
    end)

    -- Real Wasm providers, packaged as `make playground-provider` packages
    -- them: the installed browser titanc compiles each tree (`-c`) and the
    -- archive holds exactly those objects. `za` has a C payload, `zb` imports
    -- `za`, `za2` is `za` with another answer, `zq` and `zqsub` overlap, and
    -- `zp` carries a C object compiled outside the build with production flags.
    local workspace, built
    local function providers()
        local assets, why = semantic_assets()
        if not assets then return nil, why end
        if built then return built, assets end
        workspace = temporary.name(); assert(os.remove(workspace)); files.mkdir(workspace)
        local sha256 = require "titan-compiler.sha256"
        local context = driver.new_resolver_context({ target = "browser" })
        local descriptor = assert(driver.context_target_descriptor(context))
        -- The installed compiler: a checkout frontend would select the
        -- checkout's standard library sources.
        local function titanc(output, arguments, search)
            local argv = { "env", "-u", "MAKEFLAGS", "TITAN_ROOT=" .. PREFIX, "TITAN_EXTRA_CPPFLAGS=",
                "TITAN_EXTRA_CFLAGS=", "TITAN_EXTRA_LDFLAGS=", "TITAN_PATH_0_6=" .. (search or "."), "TITAN_PATH=",
                path.join(PREFIX, "bin/titanc"), "-q", "-c", "--target", "browser", "--output", output }
            for _, argument in ipairs(arguments) do argv[#argv + 1] = argument end
            local ok, output_text = run(argv, workspace)
            assert.is_true(ok, output_text)
            return output_text
        end
        -- Archive `objects` as `<output>/<name>`; `compiled` are the objects
        -- the build itself produced (its provenance).
        local function package(output, name, objects, compiled)
            local inputs, members = {}, {}
            for index, object in ipairs(objects) do
                inputs[index] = { path = path.basename(object),
                    object = assert(staticmetadata.classify_object(read(object), object, descriptor.fingerprint)) }
            end
            for index, object in ipairs(compiled or objects) do members[index] = sha256.hex(read(object)) end
            local archive = path.join(workspace, output, name)
            assert(driver.build_static_archive(archive, inputs, nil, descriptor.fingerprint, false, nil, context))
            return { archive = read(archive), members = members, directory = path.join(workspace, output) }
        end
        local function objects(output, ...)
            local list = {}
            for _, relative in ipairs({ ... }) do list[#list + 1] = path.join(workspace, output, relative) end
            return list
        end
        files.write(path.join(workspace, "src/za_native.h"), "int za_native_base(void);\n")
        files.write(path.join(workspace, "src/za_native.c"), "int za_native_base(void) { return 40; }\n")
        files.write(path.join(workspace, "src/za.titan"), 'local math = import "math"\nforeign import "za_native.h"\n' ..
            "function base(): integer\n  return math.abs(ffi.za_native_base() as integer)\nend\n")
        files.write(path.join(workspace, "src/zb.titan"), 'local za = import "za"\nrecord Pair\n  left: integer\n' ..
            "  right: integer\nend\nfunction pair(): Pair\n  return Pair(za.base(), 2)\nend\n" ..
            "function total(parts: Pair): integer\n  return parts.left + parts.right\nend\n")
        files.write(path.join(workspace, "other/za.titan"), "function base(): integer\n  return 41\nend\n")
        files.write(path.join(workspace, "nested/zq.titan"), "function one(): integer\n  return 1\nend\n")
        files.write(path.join(workspace, "nested/zq/sub.titan"), "function two(): integer\n  return 2\nend\n")
        files.write(path.join(workspace, "prod/zp.titan"), "function value(): integer\n  return 7\nend\n")
        files.write(path.join(workspace, "prod/zp_native.c"), "int zp_native(void) { return 7; }\n")
        local src = path.join(workspace, "src")
        local c_object = titanc("za", { "--tree", src, "-I", src, "--c-source", path.join(src, "za_native.c"),
            "--print-c-objects", "za" }):match("(/[^\n]+%.o)")
        local za_objects = objects("za", "za.o")
        za_objects[#za_objects + 1] = assert(c_object)
        local za = package("za", "za.a", za_objects)
        titanc("zb", { "--tree", src, "zb" }, za.directory .. ";.")
        titanc("za2", { "--tree", path.join(workspace, "other"), "za" })
        titanc("zq", { "--tree", path.join(workspace, "nested"), "zq", "zq.sub" })
        titanc("zp", { "--tree", path.join(workspace, "prod"), "zp" })
        -- A production-profile C payload: the SDK's recipe at -O2, outside the build.
        local compile = require("titan-compiler.browsertarget").compiler_argv(descriptor.tools)
        for _, flag in ipairs(descriptor.compile_flags) do compile[#compile + 1] = flag end
        for _, argument in ipairs({ "-O2", "-DNDEBUG", "-c", path.join(workspace, "prod/zp_native.c"), "-o",
                path.join(workspace, "zp_native.o") }) do
            compile[#compile + 1] = argument
        end
        local ok, output_text = run(compile)
        assert.is_true(ok, output_text)
        local zp_objects = objects("zp", "zp.o")
        built = { za = za, zb = package("zb", "zb.a", objects("zb", "zb.o")),
            za2 = package("za2", "za.a", objects("za2", "za.o")),
            zq = package("zq", "zq.a", objects("zq", "zq.o", "zq/sub.o")),
            zqsub = package("zq", "zq/sub.a", objects("zq", "zq/sub.o")),
            zp = package("zp", "zp.a", { zp_objects[1], path.join(workspace, "zp_native.o") }, zp_objects) }
        assert(driver.close_resolver_context(context))
        return built, assets
    end
    teardown(function() if workspace then files.remove(workspace) end end)

    local function catalog(handle, name, item)
        local bytes, err = driver.browser_provider_catalog(handle, name, item.archive, { members = item.members })
        assert(bytes, err)
        return { lock = assert(driver.browser_provider_lock(handle, bytes)), catalog = bytes }
    end

    local function open(assets, extra)
        return driver.browser_analysis_target("/sdk", { io = memory_pack(assets, "/sdk"), catalog = assets.catalog,
            providers = extra })
    end

    it("binds a format-2 catalog to its archive, members and SDK", function()
        local items, assets = providers()
        if not items then pending(assets); return end
        local za = catalog(assets.native, "za.a", items.za)
        local decoded = assert(graphcodec.decode(za.catalog))
        assert.equal("titan-browser-catalog-2", decoded.format)
        assert.equal("za.a", decoded.name)
        assert.equal(require("titan-compiler.sha256").hex(items.za.archive), decoded.provider_sha256)
        local target = assert(graphcodec.decode(read(path.join(SDK, "analysis-target"))))
        assert.same({ release = target.release, build_profile = "validation",
            fingerprint_sha256 = za.lock.target_fingerprint_sha256 }, decoded.target)
        assert.same({ "za" }, (function()
            local names = {}
            for name in pairs(decoded.modules) do names[#names + 1] = name end
            return names
        end)())
        -- Deterministic, and the same over the catalog-backed handle.
        local handle = assert(open(assets))
        assert.equal(za.catalog, catalog(handle, "za.a", items.za).catalog)
        assert.same({ name = "za.a", catalog_sha256 = require("titan-compiler.sha256").hex(za.catalog),
            archive_sha256 = decoded.provider_sha256, abi = driver.TITAN_ABI_VERSION,
            series = driver.TITAN_LIBRARY_VERSION, release = target.release,
            target_fingerprint_sha256 = za.lock.target_fingerprint_sha256, build_profile = "validation" }, za.lock)

        local function refused(name, item, members, pattern)
            local bytes, err = driver.browser_provider_catalog(assets.native, name, item.archive,
                members and { members = members } or nil)
            assert.is_nil(bytes)
            assert.truthy(err:find(pattern, 1, true), err)
        end
        -- An archive member this build did not compile: a production C payload.
        refused("zp.a", items.zp, items.zp.members, "not an object this build compiled with the SDK's " ..
            "validation profile")
        refused("za.a", items.za, nil, "the object members this build compiled are required")
        local missing = { table.unpack(items.za.members) }
        table.remove(missing)
        refused("za.a", items.za, missing, "not an object this build compiled")
        local extra = { table.unpack(items.za.members) }
        extra[#extra + 1] = string.rep("0", 64)
        refused("za.a", items.za, extra, "lacks compiled object " .. string.rep("0", 64))
        refused("other.a", items.za, items.za.members, "provider 'other.a' contains module 'za' outside its package 'other'")
        refused("titan.a", items.za, items.za.members, 'invalid browser provider archive name "titan.a"')
        refused("za.a", { archive = "!<arch>\n" }, {}, "must contain between 1 and 4096 modules")
        refused("za.a", { archive = "not an archive" }, {}, "unsupported native container format")
    end)

    it("verifies each lock before a handle exists and names the mismatched field", function()
        local items, assets = providers()
        if not items then pending(assets); return end
        local za = catalog(assets.native, "za.a", items.za)
        local zb = catalog(assets.native, "zb.a", items.zb)
        local function with(lock, change)
            local copy = {}
            for key, value in pairs(lock) do copy[key] = value end
            for key, value in pairs(change) do copy[key] = value end
            return copy
        end
        local flipped = za.catalog:sub(1, -2) .. string.char(za.catalog:byte(-1) ~ 0xff)
        for _, case in ipairs({
            { { lock = za.lock, catalog = flipped }, "provider 'za.a': catalog digest does not match its lock (catalog_sha256)" },
            { { lock = za.lock, catalog = zb.catalog }, "provider 'za.a': catalog digest does not match its lock" },
            { { lock = with(zb.lock, { name = "zc.a" }), catalog = zb.catalog }, "provider 'zc.a': catalog does not match its lock (name)" },
            { { lock = with(za.lock, { archive_sha256 = string.rep("a", 64) }), catalog = za.catalog },
                "catalog does not match its lock (archive_sha256)" },
            { { lock = with(za.lock, { abi = "1" }), catalog = za.catalog }, "catalog does not match its lock (abi)" },
            { { lock = with(za.lock, { release = "0.6.0" }), catalog = za.catalog }, "catalog does not match its lock (release)" },
            { { lock = with(za.lock, { target_fingerprint_sha256 = string.rep("b", 64) }), catalog = za.catalog },
                "catalog does not match its lock (target_fingerprint_sha256)" },
            { { lock = with(za.lock, { build_profile = "production" }), catalog = za.catalog },
                "catalog does not match its lock (build_profile)" },
            { { lock = with(za.lock, { series = "0.5" }), catalog = za.catalog },
                "provider 'za.a': lock does not match the SDK analysis-target (series)" },
            { { lock = with(za.lock, { extra = "x" }), catalog = za.catalog }, 'provider \'za.a\': unknown lock field "extra"' },
            { { lock = with(za.lock, { catalog_sha256 = za.lock.catalog_sha256:upper() }), catalog = za.catalog },
                "invalid lock field 'catalog_sha256'" },
            { { lock = with(za.lock, { name = "titan.a" }), catalog = za.catalog }, 'invalid archive "titan.a"' },
            { { lock = za.lock }, "provider 'za.a': catalog must be bytes" },
            { "za", "browser provider #1 must be a { lock, catalog } table" },
        }) do
            local handle, err = open(assets, { case[1] })
            assert.is_nil(handle)
            assert.truthy(err:find(case[2], 1, true), err)
        end
        -- A valid catalog of a different build of the same name fails at its digest.
        local other = catalog(assets.native, "za.a", items.za2)
        local handle, err = open(assets, { { lock = za.lock, catalog = other.catalog } })
        assert.is_nil(handle)
        assert.truthy(err:find("catalog digest does not match its lock", 1, true), err)
        handle, err = open(assets, { za, za })
        assert.is_nil(handle)
        assert.truthy(err:find("browser providers name 'za.a' twice", 1, true), err)
        local zq = catalog(assets.native, "zq.a", items.zq)
        local zqsub = catalog(assets.native, "zq/sub.a", items.zqsub)
        handle, err = open(assets, { zqsub, zq })
        assert.is_nil(handle)
        assert.truthy(err:find("providers 'zq.a' and 'zq/sub.a' both contain module 'zq.sub'", 1, true), err)
    end)

    it("identifies a handle by its authenticated provider set", function()
        local items, assets = providers()
        if not items then pending(assets); return end
        local za = catalog(assets.native, "za.a", items.za)
        local zb = catalog(assets.native, "zb.a", items.zb)
        local za2 = catalog(assets.native, "za.a", items.za2)
        local sdk_only = assert(open(assets))
        assert.equal(assets.native.identity, sdk_only.identity)
        local both = assert(open(assets, { za, zb }))
        assert.equal(both.identity, assert(open(assets, { zb, za })).identity)
        local identities = { [sdk_only.identity] = true }
        for _, set in ipairs({ { za }, { za2 }, { za, zb } }) do
            local identity = assert(open(assets, set)).identity
            assert.is_nil(identities[identity])
            identities[identity] = true
        end
        assert.equal(both.identity, assert(open(assets, { za, zb })).identity)
        local modules = driver.browser_analysis_modules(both)
        local seen = {}
        for _, name in ipairs(modules) do seen[name] = true end
        assert.is_true(seen.za and seen.zb and seen["titan.json"])
        assert.equal(driver.installed_paths("/sdk", "browser").titan_bin .. "/titan.a", both.provider_file)
    end)

    it("checks across providers and emits their link order", function()
        local items, assets = providers()
        if not items then pending(assets); return end
        local za = catalog(assets.native, "za.a", items.za)
        local zb = catalog(assets.native, "zb.a", items.zb)
        local service = assert(playground.open({ catalog = assets.catalog, analysis_target = assets.analysis_target,
            absent_modules = assets.absent_modules, providers = { za, zb } }))
        local main = 'local io = import "io"\nlocal zb = import "zb"\n\nfunction main(args: {string}): integer\n' ..
            "  local parts = zb.pair()\n  io.print(zb.total(parts))\n  return 0\nend\n"
        assert.same({}, service:check({ ["main.titan"] = main }))
        local result = service:emit_c({ ["main.titan"] = main }, string.rep("0", 64))
        assert.same({}, result.diagnostics)
        assert.same({ { name = "zb.a", archive_sha256 = zb.lock.archive_sha256 },
            { name = "za.a", archive_sha256 = za.lock.archive_sha256 },
            { name = "titan.a", archive_sha256 = assert(graphcodec.decode(assets.analysis_target)).provider_sha256 } },
            result.providers)
        -- The emitted unit lowers zb's record against zb's own nominal layouts.
        assert.truthy(result.files["main.c"]:find("zb", 1, true))
        local only = 'function main(args: {string}): integer\n  return 0\nend\n'
        result = service:emit_c({ ["main.titan"] = only }, string.rep("0", 64))
        assert.same({ { name = "titan.a",
            archive_sha256 = assert(graphcodec.decode(assets.analysis_target)).provider_sha256 } }, result.providers)
        local zaonly = 'local za = import "za"\nfunction main(args: {string}): integer\n  return za.base() - 40\nend\n'
        result = service:emit_c({ ["main.titan"] = zaonly }, string.rep("0", 64))
        assert.same({ "za.a", "titan.a" }, { result.providers[1].name, result.providers[2].name })
        assert.has_error(function() service:check({ ["main.titan"] = main, ["zb/extra.titan"] = "" }) end,
            'project path "zb/extra.titan" shadows package \'zb\'')
        assert.has_error(function() service:check({ ["main.titan"] = main, ["za.browser.titan"] = "" }) end,
            'project path "za.browser.titan" shadows package \'za\'')
    end)
end)

describe("playground compiler", function()
    local MAIN = 'local io = import "io"\nlocal moons = import "moons"\n\n' ..
        '--- How many moons Saturn has.\nfunction main(args: {string}): integer\n' ..
        '  io.print("Saturn has " .. moons.count() .. " moons")\n  return 0\nend\n'
    local MOONS = "function count(): integer\n  return 274\nend\n"
    local service, assets
    local saved_imported, saved_registry
    before_each(function() saved_imported, saved_registry = driver.imported, types.registry end)
    after_each(function() driver.imported, types.registry = saved_imported, saved_registry end)

    local function open()
        if not assets then
            local why
            assets, why = semantic_assets()
            if not assets then return nil, why end
        end
        service = service or assert(playground.open(assets))
        return service
    end

    it("checks every project module and reports project paths", function()
        local opened, why = open(); if not opened then pending(why); return end
        assert.same({}, service:check({ ["main.titan"] = MAIN, ["moons.titan"] = MOONS, ["bindings.js"] = "x" }))
        local diagnostics = service:check({ ["main.titan"] = MAIN, ["moons.titan"] = MOONS:gsub("274", '"many"') })
        assert.equal(1, #diagnostics)
        assert.same({ path = "moons.titan", line = 2, col = 10, severity = "error",
            message = "type error: types in return do not match, expected integer but found string" }, diagnostics[1])
        -- A removed module is gone in the next snapshot.
        local removed = service:check({ ["main.titan"] = MAIN })
        assert.equal("main.titan", removed[1].path)
        assert.matches("moons", removed[1].message)
        assert.has_error(function() service:check({ ["titan/json.titan"] = "" }) end)
        assert.has_error(function() service:check({ ["../main.titan"] = "" }) end)
    end)

    it("describes and completes names at byte offsets", function()
        local opened, why = open(); if not opened then pending(why); return end
        local project = { ["main.titan"] = MAIN, ["moons.titan"] = MOONS }
        local at = MAIN:find("count()", 1, true) - 1
        local hover = service:hover(project, { path = "main.titan", offset = at + 2 })
        assert.same({ path = "main.titan", from = at, to = at + 5 }, hover.at)
        assert.equal("moons.count(): integer", hover.signature)
        local print_at = MAIN:find("print", 1, true) - 1
        hover = service:hover(project, { path = "main.titan", offset = print_at })
        assert.equal("titan.io.print(...: value): ()", hover.signature)
        assert.truthy(hover.summary)
        local partial = MAIN:gsub("moons%.count%(%)", "moons.co()")
        local caret = partial:find("moons.co", 1, true) + 7
        local completion = service:complete({ ["main.titan"] = partial, ["moons.titan"] = MOONS },
            { path = "main.titan", offset = caret })
        assert.same({ path = "main.titan", from = caret - 2, to = caret }, completion.replace)
        assert.same({ label = "count", kind = "function", detail = "function (): integer" }, completion.items[1])
    end)

    it("selects logical modules as the target's source resolver does", function()
        local opened, why = open(); if not opened then pending(why); return end
        local project = {
            ["main.titan"] = 'local ink = import "ink"\nlocal deep = import "a.b"\nlocal v = import "v"\n' ..
                'function main(args: {string}): integer\n  return ink.digit() + deep.value() + v.n() - 13\nend\n',
            ["ink/ink.titan"] = "function digit(): integer\n  return seven()\nend\n",
            ["ink/digit.titan"] = "local function seven(): integer\n  return 7\nend\n",
            ["a/b/b.titan"] = "function value(): integer\n  return five()\nend\n",
            ["a/b/five.titan"] = "local function five(): integer\n  return 5\nend\n",
            ["v.titan"] = "this file is shadowed\n",
            ["v.browser.titan"] = "function n(): integer\n  return 1\nend\n",
            ["v.native.titan"] = "neither is this one\n",
            ["extra.native.titan"] = "not for the browser\n",
        }
        assert.same({}, service:check(project))
        local misspelled = service:check({ ["main.titan"] = MAIN, ["moons.titan"] = MOONS, ["x.Browser.titan"] = "" })
        assert.same({ { path = "x.Browser.titan", line = 1, col = 1, severity = "error",
            message = "mis-cased target label in source 'x.Browser.titan'" } }, misspelled)
        local contributor = project["ink/digit.titan"]
        local hover = service:hover(project, { path = "ink/digit.titan", offset = contributor:find("seven") })
        assert.equal("ink.seven(): integer", hover.signature)
        assert.is_nil(service:hover(project, { path = "extra.native.titan", offset = 0 }))
        local edited = {}
        for name, contents in pairs(project) do edited[name] = contents end
        edited["ink/ink.titan"] = project["ink/ink.titan"]:gsub("seven%(%)", "sev()")
        local completed = service:complete(edited,
            { path = "ink/ink.titan", offset = edited["ink/ink.titan"]:find("sev", 1, true) + 2 })
        local labels = {}
        for _, item in ipairs(completed.items) do labels[item.label] = true end
        assert.is_true(labels.seven)
        local emitted = service:emit_c(project, string.rep("0", 64))
        assert.same({}, emitted.diagnostics)
        assert.same({ "a/b.c", "ink.c", "main.c", "v.c" }, emitted.units)
    end)

    it("reports invalid requests, unreadable folders and incomplete programs", function()
        local opened, why = open(); if not opened then pending(why); return end
        local identity = string.rep("2", 64)
        assert.has_error(function() service:check({ "positional" }) end)
        assert.has_error(function() service:check({ ["main.titan"] = 7 }) end)
        assert.has_error(function() service:hover({ ["main.titan"] = MAIN }, { path = "main.titan", offset = -1 }) end)
        assert.has_error(function() service:emit_c({ ["main.titan"] = MAIN }, "not an identity") end)
        -- A misspelled contributor is an error on its file and on its folder's lookup.
        local message = "mis-cased target label in source 'Odd.Browser.titan'"
        assert.same({ { message = message, severity = "error" },
            { message = message, severity = "error", path = "ink/Odd.Browser.titan", line = 1, col = 1 } },
            service:check({ ["main.titan"] = MAIN, ["moons.titan"] = MOONS,
                ["ink/ink.titan"] = "function digit(): integer\n  return 7\nend\n", ["ink/Odd.Browser.titan"] = "" }))
        local missing = service:emit_c({ ["moons.titan"] = MOONS }, identity)
        assert.equal(1, #missing.diagnostics)
        assert.is_nil(missing.diagnostics[1].path)
        assert.matches("main", missing.diagnostics[1].message)
        assert.same({ { message = "the main module must declare function main(args: {string}): integer",
            severity = "error", path = "main.titan", line = 1, col = 1 } },
            service:emit_c({ ["main.titan"] = MOONS }, identity).diagnostics)
    end)

    it("describes methods and the declaration a name refers to", function()
        local opened, why = open(); if not opened then pending(why); return end
        local text = "record Moon\n  name: string\nend\n\nfunction Moon:describe(): string\n  return self.name\nend\n\n" ..
            'local function helper(): string\n  return "Titan"\nend\n\n' ..
            'function main(args: {string}): integer\n  local m = Moon.new("Titan")\n' ..
            "  if m:describe() == helper() then return 0 end\n  return 1\nend\n"
        local project = { ["main.titan"] = text }
        local declaration = service:hover(project, { path = "main.titan", offset = text:find("describe(): string", 1, true) })
        assert.equal("main.Moon:describe(): string", declaration.signature)
        local call = service:hover(project, { path = "main.titan", offset = text:find("describe() ==", 1, true) })
        assert.equal("main.Moon:describe(): string", call.signature)
        local named = service:hover(project, { path = "main.titan", offset = text:find("helper() then", 1, true) })
        assert.equal("main.helper(): string", named.signature)
        local declared = text:find("helper(): string", 1, true) - 1
        assert.same({ path = "main.titan", from = declared, to = declared + 6 }, named.declaration)
    end)

    it("completes the module names an import string can name", function()
        local opened, why = open(); if not opened then pending(why); return end
        local source = 'local j = import ""\nfunction main(args: {string}): integer\n  return 0\nend\n'
        local caret = source:find('""', 1, true)
        local project = { ["main.titan"] = source, ["moons.titan"] = MOONS, ["json.titan"] = MOONS,
            ["data/sets.titan"] = MOONS }
        local completed = service:complete(project, { path = "main.titan", offset = caret })
        assert.same({ path = "main.titan", from = caret, to = caret }, completed.replace)
        local labels = {}
        for _, item in ipairs(completed.items) do
            assert.equal("module", item.kind)
            labels[item.label] = item.detail
        end
        assert.equal("project module", labels.moons)
        assert.equal("project module source", labels["moons.titan"])
        assert.equal("project module", labels["data.sets"])
        assert.equal("standard library", labels.json)
        assert.equal("standard library", labels["titan.json"])
        assert.equal("standard library", labels.io)
        assert.equal("standard library", labels["titan.io"])
        -- A spelling the parser maps elsewhere, the cursor's own module and a
        -- module absent from the browser target are never offered.
        assert.is_nil(labels["json.titan"])
        assert.is_nil(labels["titan.json.titan"])
        assert.is_nil(labels.main)
        assert.is_nil(labels["main.titan"])
        assert.is_nil(labels.net)
        assert.is_nil(labels["titan.net"])
        for _, typed in ipairs({ "data.se", "titan.br" }) do
            local partial = 'local j = import "' .. typed .. '"\n'
            completed = service:complete({ ["main.titan"] = partial, ["data/sets.titan"] = MOONS },
                { path = "main.titan", offset = 18 + #typed })
            assert.same({ path = "main.titan", from = 18, to = 18 + #typed }, completed.replace)
            local offered = {}
            for _, item in ipairs(completed.items) do offered[item.label] = true end
            assert.is_true(offered[typed == "data.se" and "data.sets" or "titan.browser"])
            assert.is_true(offered.browser)
        end
    end)

    it("emits each module and the image entry without source records", function()
        local opened, why = open(); if not opened then pending(why); return end
        local identity = string.rep("0123456789abcdef", 4)
        local emitted = service:emit_c({ ["main.titan"] = MAIN, ["moons.titan"] = MOONS }, identity)
        assert.same({}, emitted.diagnostics)
        assert.same({ "main.c", "moons.c" }, emitted.units)
        assert.equal(".titan-links/main/synthetic/main__entrypoint.c", emitted.entry)
        for _, unit in ipairs(emitted.units) do
            local stem = unit:gsub("%.c$", "")
            assert.truthy(emitted.files[unit]:find('#include "' .. stem .. '.ffi.h"', 1, true))
            assert.truthy(emitted.files[stem .. ".ffi.h"])
            assert.is_nil(emitted.files[unit]:find("titan_source", 1, true))
            assert.truthy(emitted.files[unit]:find("titan_metadata", 1, true))
        end
        assert.truthy(emitted.files[emitted.entry]:find(identity, 1, true))
        local failed = service:emit_c({ ["main.titan"] = MAIN:gsub("return 0", 'return "zero"') }, identity)
        assert.same({}, failed.units)
        assert.equal("", failed.entry)
        assert.is_true(#failed.diagnostics > 0)
        -- No module stem can occupy the entry's directory.
        local colliding = service:emit_c({ ["main__entrypoint.titan"] = MOONS, ["main.titan"] =
            'local m = import "main__entrypoint"\nfunction main(args: {string}): integer\n  return m.count() - 274\nend\n' },
            identity)
        assert.same({}, colliding.diagnostics)
        assert.same({ "main.c", "main__entrypoint.c" }, colliding.units)
        assert.truthy(colliding.files["main__entrypoint.c"]:find("titan_metadata", 1, true))
        assert.truthy(colliding.files[colliding.entry]:find(identity, 1, true))
    end)

    it("emits pure explicit source imports across directories without a C toolchain", function()
        local opened, why = open(); if not opened then pending(why); return end
        local project = {
            ["main.titan"] = 'local u = import "nested.util.titan"\nfunction main(args: {string}): integer\n' ..
                "  return u.n() - 3\nend\n",
            ["nested/util.titan"] = 'local d = import "other.deep.titan"\nlocal function n(): integer\n' ..
                "  return d.k()\nend\n",
            ["other/deep.titan"] = "local function k(): integer\n  return 3\nend\n",
        }
        assert.same({}, service:check(project))
        local emitted = service:emit_c(project, string.rep("1", 64))
        assert.same({}, emitted.diagnostics)
        assert.same({ "main.c", "nested/util.c", "other/deep.c" }, emitted.units)
        assert.truthy(emitted.files["main.ffi.h"]:find('#include "nested/util.ffi.h"', 1, true))
        assert.truthy(emitted.files["nested/util.ffi.h"]:find('#include "../other/deep.ffi.h"', 1, true))
        assert.truthy(emitted.files["nested/util.c"]:find('#include "util.ffi.h"', 1, true))
    end)

    -- Issue #450: a project module's private native storage stays out of its
    -- ordinary importers; only a direct `.titan` importer sees the whole layout.
    it("emits private record storage only into the owner and its source importers", function()
        local opened, why = open(); if not opened then pending(why); return end
        local project = {
            ["a.titan"] = "record Box\n  const pub: integer\n  local const secret: float\nend\n\n" ..
                "function make(pub: integer): Box\n  return Box(pub, 0.5)\nend\n",
            ["peek.titan"] = 'local a = import "a.titan"\nfunction secret(box: a.Box): float\n' ..
                "  return box.secret\nend\n",
            ["main.titan"] = 'local a = import "a"\nlocal peek = import "peek"\n' ..
                "function main(args: {string}): integer\n  local box = a.make(7)\n" ..
                "  if peek.secret(box) ~= 0.5 then return 1 end\n  return box.pub - 7\nend\n",
        }
        local emitted = service:emit_c(project, string.rep("2", 64))
        assert.same({}, emitted.diagnostics)
        assert.same({ "a.c", "main.c", "peek.c" }, emitted.units)
        local main = emitted.files["main.c"]
        assert.truthy(main:find("} _titan_nominal_a_2eBox_public_payload;", 1, true))
        assert.is_nil(main:find("_titan_nominal_a_2eBox_payload", 1, true))
        assert.truthy(emitted.files["peek.c"]:find("} _titan_nominal_a_2eBox_payload;", 1, true))
    end)

    -- The page's link of emitted C: compile every unit, link with the SDK's
    -- archives and optimize, as titanc.mjs's host does. Returns the
    -- optimized image bytes.
    local function link_emitted(workspace, emitted, extra_sources, options)
        for name, contents in pairs(emitted.files) do files.write(path.join(workspace, name), contents) end
        local context = driver.new_resolver_context({ target = "browser" })
        local descriptor = assert(driver.context_target_descriptor(context))
        local plan = assert(driver.browserlink.profile(descriptor, { purpose = "program" }))
        local objects = {}
        local units = { emitted.entry, table.unpack(emitted.units) }
        for _, source in ipairs(extra_sources or {}) do units[#units + 1] = source end
        for _, unit in ipairs(units) do
            local argv = driver._browser_target.compiler_argv(descriptor.tools)
            for _, flag in ipairs(descriptor.compile_flags) do argv[#argv + 1] = flag end
            for _, directory in ipairs(descriptor.include_dirs) do argv[#argv + 1] = "-I" .. directory end
            objects[#objects + 1] = unit:gsub("%.c$", ".o")
            for _, argument in ipairs({ "-c", unit, "-o", objects[#objects] }) do argv[#argv + 1] = argument end
            local ok, output = run(argv, workspace)
            assert.is_true(ok, output)
        end
        local link = driver._browser_target.compiler_argv(descriptor.tools)
        for _, flag in ipairs(plan.link_flags) do link[#link + 1] = flag end
        for _, argument in ipairs({ "-o", "app.linked.wasm", table.unpack(objects) }) do link[#link + 1] = argument end
        for _, archive in ipairs({ path.join(SDK, "titan.a"), path.join(SDK, "libtitan-lpeglabel.a"),
                descriptor.paths.libtitan, descriptor.paths.liblua }) do
            link[#link + 1] = archive
        end
        local ok, output = run(link, workspace)
        assert.is_true(ok, output)
        if options and options.raw then
            assert(driver.close_resolver_context(context))
            return read(path.join(workspace, "app.linked.wasm")), plan, descriptor
        end
        local optimize = { table.unpack(descriptor.tools.optimizer.argv) }
        for _, flag in ipairs(plan.optimizer_flags) do optimize[#optimize + 1] = flag end
        for _, argument in ipairs({ "app.linked.wasm", "-o", "app.optimized.wasm" }) do
            optimize[#optimize + 1] = argument
        end
        ok, output = run(optimize, workspace)
        assert.is_true(ok, output)
        assert(driver.close_resolver_context(context))
        return read(path.join(workspace, "app.optimized.wasm"))
    end

    -- The playground strips `-O1` from Binaryen `optimizer_flags` while keeping
    -- `-O1` on user C compilation and `--debuginfo --stack-check` plus feature
    -- flags on `wasm-opt` (see design §2.2 and build-playground-assets.mjs).
    local function playground_optimizer_flags(plan)
        local flags, saw_o1, saw_debug, saw_stack = {}, false, false, false
        for _, flag in ipairs(plan.optimizer_flags) do
            if flag == "-O1" then
                saw_o1 = true
            else
                if flag == "--debuginfo" then saw_debug = true end
                if flag == "--stack-check" then saw_stack = true end
                flags[#flags + 1] = flag
            end
        end
        assert.is_true(saw_o1, "expected -O1 in validation optimizer_flags")
        assert.is_true(saw_debug, "expected --debuginfo in optimizer_flags")
        assert.is_true(saw_stack, "expected --stack-check in optimizer_flags")
        return flags
    end

    local function optimize_dwarf(workspace, flags, descriptor, raw_wasm)
        files.write(path.join(workspace, "app.raw.wasm"), raw_wasm)
        local optimize = { table.unpack(descriptor.tools.optimizer.argv) }
        for _, flag in ipairs(flags) do optimize[#optimize + 1] = flag end
        for _, argument in ipairs({ "app.raw.wasm", "-o", "app.dwarf.wasm" }) do
            optimize[#optimize + 1] = argument
        end
        local ok, output = run(optimize, workspace)
        assert.is_true(ok, output)
        return read(path.join(workspace, "app.dwarf.wasm"))
    end

    local function optimize_mapped(workspace, flags, descriptor, stripped, in_map)
        files.write(path.join(workspace, "app.stripped.wasm"), stripped)
        files.write(path.join(workspace, "app.in.map"), in_map)
        local optimize = { table.unpack(descriptor.tools.optimizer.argv) }
        for _, flag in ipairs(flags) do optimize[#optimize + 1] = flag end
        for _, argument in ipairs({ "app.stripped.wasm", "-ism", "app.in.map", "-osm", "app.out.map",
                "-osu", "app.wasm.map", "-o", "app.mapped.wasm" }) do
            optimize[#optimize + 1] = argument
        end
        local ok, output = run(optimize, workspace)
        assert.is_true(ok, output)
        return read(path.join(workspace, "app.mapped.wasm")), read(path.join(workspace, "app.out.map"))
    end

    local function has_export(wasm_bytes, export_name)
        local info = assert(staticmetadata.browser_trace_image(wasm_bytes))
        for _, exp in ipairs(info.exports) do
            if exp.name == export_name then return true end
        end
        return false
    end

    local function publish(workspace, image)
        for name, contents in pairs({ ["app.mjs"] = image.mjs, ["app.wasm"] = image.wasm,
                ["app.wasm.trace.gz"] = image.trace, ["app.wasm.map"] = image.map }) do
            files.write(path.join(workspace, name), contents)
        end
        for _, companion in ipairs(image.companions) do
            files.write(path.join(workspace, companion.name), companion.bytes)
        end
    end

    it("links emitted C into an image whose trace names the program's frames", function()
        local opened, why = open(); if not opened then pending(why); return end
        local info
        info, why = toolchain.require({ node = true, sdk = true }); if not info then pending(why) return end
        local workspace = temporary.name(); assert(os.remove(workspace)); files.mkdir(workspace)
        local identity = string.rep("fedcba9876543210", 4)
        local program = 'local io = import "io"\nlocal moons = import "moons"\nlocal fmt = import "lib.fmt.titan"\n\n' ..
            'function main(args: {string}): integer\n  if #args > 0 then raise "boom" end\n' ..
            '  io.print(fmt.line(moons.count()))\n  return 0\nend\n'
        local emitted = service:emit_c({ ["main.titan"] = program, ["moons.titan"] = MOONS, ["lib/fmt.titan"] =
            'local function line(count: integer): string\n  return "Saturn has " .. count .. " moons"\nend\n' },
            identity)
        assert.same({}, emitted.diagnostics)
        assert.is_nil(emitted.files["main.c"]:find("titan_browser_vfs_linked", 1, true))
        local image = assert(playground.build_trace(link_emitted(workspace, emitted), identity,
            read(path.join(SDK, "titan-wasm-factory.mjs")), read(path.join(SDK, "titan-browser.mjs"))))
        assert.truthy(image.map:find('"./main.titan"', 1, true))
        assert.same({}, image.companions)
        assert.is_nil(image.mjs:find("titanBrowserStorage", 1, true))
        assert.is_nil(emitted.files[emitted.entry]:find("titan_browser_initialize_thread", 1, true))
        assert.is_nil(emitted.files[emitted.entry]:find("titan_browser_thread_entry", 1, true))
        assert.is_nil(image.mjs:find("titanBrowserThreads", 1, true))
        publish(workspace, image)
        local runner = path.join(SDK, "titan-browser-run")
        local ok, output = run({ runner, "--engine", "node", path.join(workspace, "app.mjs") })
        assert.is_true(ok, output)
        assert.equal("Saturn has 274 moons\n", output)
        ok, output = run({ runner, "--engine", "node", path.join(workspace, "app.mjs"), "--", "fail" })
        assert.is_false(ok)
        assert.truthy(output:find("boom", 1, true), output)
        assert.truthy(output:find("main.titan:6: in main.main", 1, true), output)
        files.remove(workspace)
    end)

    -- D14 through the playground: a unit importing titan.lua retains the
    -- filesystem marker, and build_trace embeds the bundle's storage runtime
    -- and returns the companions named after the image (`app.*`).
    it("publishes the storage companions of an image that links the storage runtime", function()
        local opened, why = open(); if not opened then pending(why); return end
        local info
        info, why = toolchain.require({ node = true, sdk = true }); if not info then pending(why) return end
        local workspace = temporary.name(); assert(os.remove(workspace)); files.mkdir(workspace)
        local identity = string.rep("0123456789abcdef", 4)
        local storage = { vfs = read(path.join(SDK, "titan-browser-vfs.mjs")),
            sql = read(path.join(SDK, "titan-browser-sql.mjs")),
            worker = read(path.join(SDK, "titan-storage-worker.mjs")),
            sqlite = read(path.join(SDK, "titan-sqlite3-service.wasm")),
            process = read(path.join(SDK, "titan-browser-process.mjs")) }
        local factory, loader = read(path.join(SDK, "titan-wasm-factory.mjs")), read(path.join(SDK, "titan-browser.mjs"))
        local emitted = service:emit_c({ ["main.titan"] = 'local io = import "io"\nlocal lua = import "lua"\n\n' ..
            'function main(args: {string}): integer\n  local state = lua.new()\n  state:close()\n' ..
            '  io.print("vfs")\n  return 0\nend\n' }, identity)
        assert.same({}, emitted.diagnostics)
        assert.truthy(emitted.files["main.c"]:find("(void)titan_browser_vfs_linked();", 1, true))
        local linked = link_emitted(workspace, emitted)
        assert.same({ nil, "this image links the browser storage runtime; pass the bundle's storage sources" },
            { playground.build_trace(linked, identity, factory, loader) })
        local image = assert(playground.build_trace(linked, identity, factory, loader, storage))
        assert.same({ { name = "app.worker.mjs", bytes = driver.browserlink.worker_module(storage.worker, identity) } },
            image.companions)
        assert.same({ storage = "vfs", process = true, threads = false }, image.capabilities)
        assert.truthy(image.mjs:find('storage: titanBrowserStorage, worker: "app.worker.mjs",\n    process: titanBrowserProcess, moduleUrl: import.meta.url});', 1, true))
        assert.is_nil(image.mjs:find("titanBrowserSql", 1, true))
        publish(workspace, image)
        local runner = path.join(SDK, "titan-browser-run")
        local ok, output = run({ runner, "--engine", "node", path.join(workspace, "app.mjs") })
        assert.is_true(ok, output)
        assert.equal("vfs\n", output)

        -- An image importing titan.sqlite3's retirement also gets the service.
        files.write(path.join(workspace, "sql_probe.c"), '#include <stdint.h>\n' ..
            '__attribute__((import_module("env"), import_name("titan_browser_sql_retire_sync")))\n' ..
            "void titan_browser_sql_retire_sync(int32_t state, int64_t conn_id);\n" ..
            '__attribute__((export_name("sql_probe"))) void sql_probe(void) { titan_browser_sql_retire_sync(0, 0); }\n')
        local sql_linked = link_emitted(workspace, emitted, { "sql_probe.c" })
        assert.same({ nil, "the bundle's storage source 'sql' must be a string" },
            { playground.build_trace(sql_linked, identity, factory, loader, { vfs = storage.vfs, worker = storage.worker }) })
        image = assert(playground.build_trace(sql_linked, identity, factory, loader, storage))
        assert.same({ "app.worker.mjs", "app.sqlite3.wasm" }, { image.companions[1].name, image.companions[2].name })
        assert.equal(storage.sqlite, image.companions[2].bytes)
        assert.equal(require("titan-compiler.sha256").hex(storage.sqlite),
            driver.browserlink.embedded_sqlite_digest(image.mjs))
        publish(workspace, image)
        ok, output = run({ runner, "--engine", "node", path.join(workspace, "app.mjs") })
        assert.is_true(ok, output)
        assert.equal("vfs\n", output)
        files.remove(workspace)
    end)

    it("publishes the thread runtime alone and alongside storage when linked", function()
        local opened, why = open(); if not opened then pending(why); return end
        local info
        info, why = toolchain.require({ node = true, sdk = true }); if not info then pending(why) return end
        local workspace = temporary.name(); assert(os.remove(workspace)); files.mkdir(workspace)
        finally(function() files.remove(workspace) end)
        local identity = string.rep("0123456789abcdef", 4)
        local storage = { vfs = read(path.join(SDK, "titan-browser-vfs.mjs")),
            sql = read(path.join(SDK, "titan-browser-sql.mjs")),
            worker = read(path.join(SDK, "titan-storage-worker.mjs")),
            sqlite = read(path.join(SDK, "titan-sqlite3-service.wasm")),
            process = read(path.join(SDK, "titan-browser-process.mjs")) }
        local threads = read(path.join(SDK, "titan-browser-thread.mjs"))
        local factory, loader = read(path.join(SDK, "titan-wasm-factory.mjs")), read(path.join(SDK, "titan-browser.mjs"))

        local plain_emitted = service:emit_c({ ["main.titan"] = 'function main(args: {string}): integer\n  return #args\nend\n' }, identity)
        assert.same({}, plain_emitted.diagnostics)
        local plain_linked = link_emitted(workspace, plain_emitted)
        -- Passing threads for an unlinked image still embeds 0 B of thread runtime.
        local unlinked = assert(playground.build_trace(plain_linked, identity, factory, loader, nil, threads))
        assert.same({}, unlinked.companions)
        assert.is_nil(unlinked.mjs:find("titanBrowserThreads", 1, true))
        assert.is_nil(unlinked.mjs:find("moduleUrl", 1, true))

        -- Thread-only image (no storage): requires threads, embeds titanBrowserThreads, zero companions.
        files.write(path.join(workspace, "thread_probe.c"), '#include <stdint.h>\n' ..
            '__attribute__((import_module("env"), import_name("titan_browser_thread_channel_is_closed")))\n' ..
            "int32_t titan_browser_thread_channel_is_closed(uint32_t chan);\n" ..
            '__attribute__((export_name("thread_probe"))) int32_t thread_probe(void) { return titan_browser_thread_channel_is_closed(0); }\n')
        local thread_linked = link_emitted(workspace, plain_emitted, { "thread_probe.c" })
        assert.same({ nil, "this image links the browser thread runtime; pass the bundle's thread source" },
            { playground.build_trace(thread_linked, identity, factory, loader) })
        local thread_img = assert(playground.build_trace(thread_linked, identity, factory, loader, nil, threads))
        assert.same({}, thread_img.companions)
        assert.truthy(thread_img.mjs:find("\nfunction titanBrowserThreads(owner, image)", 1, true))
        assert.truthy(thread_img.mjs:find("threads: titanBrowserThreads, moduleUrl: import.meta.url});\n}\n" ..
            "titanBrowserThreads.boot?.(create);\n", 1, true))
        assert.is_nil(thread_img.mjs:find("titanBrowserStorage", 1, true))
        publish(workspace, thread_img)
        local checked, check_out = run({ info.node.path, "--check", path.join(workspace, "app.mjs") })
        assert.is_true(checked, check_out)

        -- Combined storage (VFS + SQLite) + threads image: requires both, embeds both, keeps companions & SQLite digest.
        local vfs_emitted = service:emit_c({ ["main.titan"] = 'local lua = import "lua"\n\n' ..
            'function main(args: {string}): integer\n  local state = lua.new()\n  state:close()\n  return #args\nend\n' }, identity)
        assert.same({}, vfs_emitted.diagnostics)
        files.write(path.join(workspace, "sql_probe.c"), '#include <stdint.h>\n' ..
            '__attribute__((import_module("env"), import_name("titan_browser_sql_retire_sync")))\n' ..
            "void titan_browser_sql_retire_sync(int32_t state, int64_t conn_id);\n" ..
            '__attribute__((export_name("sql_probe"))) void sql_probe(void) { titan_browser_sql_retire_sync(0, 0); }\n')
        local both_linked = link_emitted(workspace, vfs_emitted, { "sql_probe.c", "thread_probe.c" })
        assert.same({ nil, "this image links the browser thread runtime; pass the bundle's thread source" },
            { playground.build_trace(both_linked, identity, factory, loader, storage) })
        assert.same({ nil, "this image links the browser storage runtime; pass the bundle's storage sources" },
            { playground.build_trace(both_linked, identity, factory, loader, nil, threads) })
        local both_img = assert(playground.build_trace(both_linked, identity, factory, loader, storage, threads))
        assert.same({ "app.worker.mjs", "app.sqlite3.wasm" }, { both_img.companions[1].name, both_img.companions[2].name })
        assert.equal(require("titan-compiler.sha256").hex(storage.sqlite),
            driver.browserlink.embedded_sqlite_digest(both_img.mjs))
        assert.truthy(both_img.mjs:find("\nfunction titanBrowserStorage(", 1, true))
        assert.truthy(both_img.mjs:find("\nfunction titanBrowserSql(", 1, true))
        assert.truthy(both_img.mjs:find("\nfunction titanBrowserProcess(", 1, true))
        assert.truthy(both_img.mjs:find("\nfunction titanBrowserThreads(", 1, true))
        assert.truthy(both_img.mjs:find("process: titanBrowserProcess,\n    threads: titanBrowserThreads, moduleUrl: import.meta.url});\n}\n" ..
            "titanBrowserThreads.boot?.(create);\n", 1, true))
        checked, check_out = run({ info.node.path, "--check", path.join(workspace, "app.mjs") })
        assert.is_true(checked, check_out)
    end)

    it("matches post-opt traces, stack traps, capabilities, and guards through prepare_trace + wasm-opt -ism/-osm", function()
        local opened, why = open(); if not opened then pending(why); return end
        local info
        info, why = toolchain.require({ node = true, sdk = true }); if not info then pending(why) return end
        local workspace = temporary.name(); assert(os.remove(workspace)); files.mkdir(workspace)
        finally(function() files.remove(workspace) end)
        local identity = string.rep("fedcba9876543210", 4)
        local factory, loader = read(path.join(SDK, "titan-wasm-factory.mjs")), read(path.join(SDK, "titan-browser.mjs"))
        local runner = path.join(SDK, "titan-browser-run")

        -- 1. Multi-frame user + stdlib json.decode trace must match post-opt DWARF character-for-character.
        local json_program = 'local json = import "json"\n' ..
            'local function bad_json(): integer\n' ..
            '  local v = json.decode("{unclosed")\n' ..
            '  if v ~= nil then return 1 end\n  return 0\nend\n' ..
            'local function middle_frame(): integer\n  return bad_json()\nend\n' ..
            'function main(_args: {string}): integer\n  return middle_frame()\nend\n'
        local emitted = service:emit_c({ ["main.titan"] = json_program }, identity)
        assert.same({}, emitted.diagnostics)
        local raw_linked, plan, descriptor = link_emitted(workspace, emitted, nil, { raw = true })
        local pg_opt_flags = playground_optimizer_flags(plan)
        local post_opt = optimize_dwarf(workspace, pg_opt_flags, descriptor, raw_linked)
        local p3_image = assert(playground.build_trace(post_opt, identity, factory, loader))
        assert.same({ storage = nil, process = false, threads = false }, p3_image.capabilities)
        local prep = assert(playground.prepare_trace(raw_linked))
        assert.same({ storage = nil, process = false, threads = false }, prep.capabilities)
        local opt_wasm, opt_map = optimize_mapped(workspace, pg_opt_flags, descriptor, prep.wasm, prep.map)
        local p4_image = assert(playground.build_trace(opt_wasm, identity, factory, loader, nil, nil, opt_map))
        assert.same(prep.capabilities, p4_image.capabilities)
        local p3_meta = assert(staticmetadata.browser_trace_image(p3_image.wasm))
        local p4_meta = assert(staticmetadata.browser_trace_image(p4_image.wasm))
        assert.same(p3_meta.exports, p4_meta.exports)
        assert.same(p3_meta.imports, p4_meta.imports)
        -- Unstripped DWARF must be refused when precomputed_map is supplied.
        local refused, refused_err = playground.build_trace(raw_linked, identity, factory, loader, nil, nil, opt_map)
        assert.is_nil(refused)
        assert.truthy(refused_err:find("unstripped DWARF section in pre-mapped image", 1, true), refused_err)
        local bad_type, bad_type_err = playground.build_trace(opt_wasm, identity, factory, loader, nil, nil, 7)
        assert.is_nil(bad_type)
        assert.equal("precomputed source map must be a string", bad_type_err)

        local dir_p3, dir_p4 = path.join(workspace, "p3"), path.join(workspace, "p4")
        files.mkdir(dir_p3); files.mkdir(dir_p4)
        publish(dir_p3, p3_image); publish(dir_p4, p4_image)
        local ok3, out3 = run({ runner, "--engine", "node", path.join(dir_p3, "app.mjs") })
        local ok4, out4 = run({ runner, "--engine", "node", path.join(dir_p4, "app.mjs") })
        assert.is_false(ok3); assert.is_false(ok4)
        assert.equal(out3, out4)
        assert.truthy(out4:find("json.titan:", 1, true), out4)
        assert.truthy(out4:find("parser.titan:", 1, true), out4)
        assert.truthy(out4:find("main.titan:3: in main.bad_json", 1, true), out4)
        assert.truthy(out4:find("main.titan:8: in main.middle_frame", 1, true), out4)
        assert.truthy(out4:find("main.titan:11: in main.main", 1, true), out4)
        assert.truthy(out4:find("[C]: in ?", 1, true), out4)

        -- 2. Coroutine 256 KiB stack-check oracle through prepare_trace + wasm-opt -ism/-osm.
        local function make_recursion(depth)
            return 'local async = import "async"\nlocal io = import "io"\n' ..
                'local function recurse(n: integer): integer\n' ..
                '  if n <= 0 then return 0 end\n' ..
                '  do\n    return recurse(n - 1) + 1\n  catch\n    raise\n  end\nend\n' ..
                'function main(_args: {string}): integer\n' ..
                '  local t = async.run<|integer, value|>(function(): integer\n' ..
                '    return recurse(' .. tostring(depth) .. ')\n  end)\n' ..
                '  case async.join(t)\n  when succeeded(v) then\n    io.print("SUM=" .. v)\n    return 0\n' ..
                '  when failed(err) then\n    raise err\n  else\n    return 2\n  end\nend\n'
        end
        local shallow_dir = path.join(workspace, "shallow")
        files.mkdir(shallow_dir)
        local shallow_emit = service:emit_c({ ["main.titan"] = make_recursion(16) }, identity)
        local shallow_raw, s_plan, s_desc = link_emitted(shallow_dir, shallow_emit, nil, { raw = true })
        local s_flags = playground_optimizer_flags(s_plan)
        local shallow_prep = assert(playground.prepare_trace(shallow_raw))
        local shallow_opt, shallow_map = optimize_mapped(shallow_dir, s_flags, s_desc, shallow_prep.wasm, shallow_prep.map)
        publish(shallow_dir, assert(playground.build_trace(shallow_opt, identity, factory, loader, nil, nil, shallow_map)))
        local s_ok, s_out = run({ runner, "--engine", "node", path.join(shallow_dir, "app.mjs") })
        assert.is_true(s_ok, s_out)
        assert.equal("SUM=16\n", s_out)

        local deep_dir = path.join(workspace, "deep")
        files.mkdir(deep_dir)
        local deep_emit = service:emit_c({ ["main.titan"] = make_recursion(2000) }, identity)
        local deep_raw, d_plan, d_desc = link_emitted(deep_dir, deep_emit, nil, { raw = true })
        local d_flags = playground_optimizer_flags(d_plan)
        -- Negative control (design §2.4): raw pre-opt link lacks __set_stack_limits.
        assert.is_false(has_export(deep_raw, "__set_stack_limits"))
        local deep_prep = assert(playground.prepare_trace(deep_raw))
        local deep_opt, deep_map = optimize_mapped(deep_dir, d_flags, d_desc, deep_prep.wasm, deep_prep.map)
        assert.is_true(has_export(deep_opt, "__set_stack_limits"))
        publish(deep_dir, assert(playground.build_trace(deep_opt, identity, factory, loader, nil, nil, deep_map)))
        local d_ok, d_out = run({ runner, "--engine", "node", path.join(deep_dir, "app.mjs") })
        assert.is_false(d_ok)
        assert.truthy(d_out:find("unreachable", 1, true), d_out)
    end)

    it("attributes oversized bodies on the pre-mapped build_trace path", function()
        local function uleb(value)
            local out = {}
            repeat
                local digit = value & 0x7f
                value = value >> 7
                out[#out + 1] = string.char(digit | (value > 0 and 0x80 or 0))
            until value == 0
            return table.concat(out)
        end
        local function section(id, body) return string.char(id) .. uleb(#body) .. body end
        local alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"
        local function vlq(value)
            value = value < 0 and (-value * 2 + 1) or value * 2
            local out = {}
            repeat
                local digit = value & 31
                value = value >> 5
                if value > 0 then digit = digit | 32 end
                out[#out + 1] = alphabet:sub(digit + 1, digit + 1)
            until value == 0
            return table.concat(out)
        end
        -- A 7,654,322-byte defined function body exceeds MAX_BODY_BYTES (7,654,321).
        local body_len = 7654322
        local body = "\0" .. string.rep("\1", body_len - 2) .. "\11"
        local types = section(1, "\1\96\0\0")
        local funcs = section(3, "\1\0")
        local code_payload = "\1" .. uleb(#body) .. body
        local code = section(10, code_payload)
        local wasm = "\0asm\1\0\0\0" .. types .. funcs .. code
        local body_start = 8 + #types + #funcs + (#code - #code_payload) + 1 + #uleb(#body)
        local pre_map = '{"version":3,"sources":["huge.titan"],"names":[],"mappings":"' ..
            vlq(body_start + 1) .. vlq(0) .. vlq(41) .. vlq(0) .. '"}'
        local image, err = playground.build_trace(wasm, string.rep("a", 64), "", "", nil, nil, pre_map)
        assert.is_nil(image)
        assert.truthy(err:find("exceeds maximum of 7654321 bytes", 1, true), err)
        assert.truthy(err:find('; first mapped source "huge.titan":42:1', 1, true), err)
    end)

    it("excludes compiler browsertrace helpers from browser libtitan.a and validates 64-bit scan positions on wasm32 (P3-D4, P3-D6)", function()
        local opened, why = open(); if not opened then pending(why); return end
        local info
        info, why = toolchain.require({ node = true, sdk = true }); if not info then pending(why) return end
        local workspace = temporary.name(); assert(os.remove(workspace)); files.mkdir(workspace)
        finally(function() files.remove(workspace) end)

        local context = driver.new_resolver_context({ target = "browser" })
        local descriptor = assert(driver.context_target_descriptor(context))
        finally(function() driver.close_resolver_context(context) end)

        -- 1. P3-D6: browser libtitan.a must contain zero compiler-only browsertrace symbols.
        local compiler_bin = assert(descriptor.tools.cc and descriptor.tools.cc[1])
        local objdump = path.join(path.dirname(compiler_bin),
            "llvm-objdump" .. (platform.windows and ".exe" or ""))
        local sym_ok, sym_out = run({ objdump, "-t", descriptor.paths.libtitan }, workspace)
        assert.is_true(sym_ok, sym_out)
        assert.is_nil(sym_out:lower():find("browsertrace", 1, true), sym_out)

        -- 2. P3-D6 + P3-D4: compile a wasm32-wasip1 harness linking browser libtitan.a + liblua.a
        --    (checking luaopen_titan excludes _browsertrace_* while exposing backtrace) AND
        --    testing titan_browsertrace.h on true 32-bit size_t with 64-bit lua_Integer positions.
        local repo_root = assert(lfs.currentdir())
        local probe_c = path.join(workspace, "bt_wasm32_probe.c")
        files.write(probe_c, [[
#include <assert.h>
#include <stdint.h>
#include <stdio.h>
#include "lua.h"
#include "lauxlib.h"
#include "lualib.h"
#include "titan_browsertrace.h"

extern int luaopen_titan(lua_State *L);

int main(void) {
  _Static_assert(sizeof(size_t) == 4, "expected 32-bit size_t on wasm32");
  _Static_assert(sizeof(lua_Integer) == 8, "expected 64-bit lua_Integer");
  lua_State *L = luaL_newstate();
  assert(L != NULL);
  luaL_openlibs(L);

  /* Browser libtitan.a luaopen_titan must expose backtrace but NOT _browsertrace_*. */
  luaopen_titan(L);
  assert(lua_getfield(L, -1, "backtrace") == LUA_TFUNCTION);
  lua_pop(L, 1);
  assert(lua_getfield(L, -1, "_browsertrace_dwarf_map") == LUA_TNIL);
  lua_pop(L, 1);
  assert(lua_getfield(L, -1, "_browsertrace_build_trace") == LUA_TNIL);
  lua_pop(L, 1);
  assert(lua_getfield(L, -1, "_browsertrace_scan_json_string") == LUA_TNIL);
  lua_pop(L, 2);

  /* Direct wasm32 test of titan_browsertrace_register + 64-bit pos boundaries. */
  lua_newtable(L);
  titan_browsertrace_register(L);
  static const struct { lua_Integer pos; lua_Integer exp_stop; int exp_close; } cases[] = {
    { -5, 6, 1 },
    { 0, 6, 1 },
    { 1, 6, 1 },
    { 6, 6, 1 },
    { 7, 12, 0 },
    { 11, 12, 0 },
    { 12, 12, 0 },
    { (lua_Integer)INT64_C(0x100000001), 12, 0 },
    { (lua_Integer)INT64_C(0x100000002), 12, 0 },
    { LUA_MAXINTEGER, 12, 0 },
    { LUA_MININTEGER, 6, 1 },
  };
  for (size_t i = 0; i < sizeof(cases) / sizeof(cases[0]); i++) {
    lua_getfield(L, -1, "_browsertrace_scan_json_string");
    lua_pushliteral(L, "hello\"world");
    lua_pushinteger(L, cases[i].pos);
    assert(lua_pcall(L, 2, 2, 0) == LUA_OK);
    assert(lua_tointeger(L, -2) == cases[i].exp_stop);
    assert(lua_toboolean(L, -1) == cases[i].exp_close);
    lua_pop(L, 2);
  }
  lua_pop(L, 1);
  lua_close(L);
  puts("WASM32_BT_PROBE_OK");
  return 0;
}
]])
        local wasm_path = path.join(workspace, "bt_wasm32_probe.wasm")
        local argv = driver._browser_target.compiler_argv(descriptor.tools)
        for _, flag in ipairs(descriptor.compile_flags) do argv[#argv + 1] = flag end
        for _, arg in ipairs({
            "-std=c11", "-Wall", "-Wextra", "-Werror",
            "-I" .. descriptor.paths.lua_source,
            "-I" .. path.join(repo_root, "titan-runtime"),
            probe_c,
            descriptor.paths.libtitan,
            descriptor.paths.liblua,
            "-lsetjmp", "-lwasi-emulated-process-clocks", "-lc-printscan-long-double",
            "-o", wasm_path,
        }) do
            argv[#argv + 1] = arg
        end
        local c_ok, c_out = run(argv, workspace)
        assert.is_true(c_ok, c_out)

        local runner_mjs = path.join(workspace, "run_probe.mjs")
        files.write(runner_mjs, [[
import { readFileSync } from "node:fs";
import { WASI } from "node:wasi";
const wasi = new WASI({ version: "preview1" });
const wasm = await WebAssembly.compile(readFileSync(process.argv[2]));
const instance = await WebAssembly.instantiate(wasm, wasi.getImportObject());
wasi.start(instance);
]])
        local r_ok, r_out = run({ info.node.path, "--no-warnings", runner_mjs, wasm_path }, workspace)
        assert.is_true(r_ok, r_out)
        assert.truthy(r_out:find("WASM32_BT_PROBE_OK", 1, true), r_out)
    end)

    it("elects thread launcher exports and reached preloads in emit-only contexts without dormant siblings", function()
        local info, why = toolchain.require({ sdk = true })
        if not info then pending(why); return end
        local workspace = temporary.name(); assert(os.remove(workspace)); files.mkdir(workspace)
        finally(function() files.remove(workspace) end)
        local src, out = path.join(workspace, "src"), path.join(workspace, "out")
        files.write(path.join(src, "titan/thread/used_dep.titan"), 'function label(): string return "used" end\n')
        files.write(path.join(src, "titan/thread/dormant.titan"), 'function unused(): string return "dormant" end\n')
        files.write(path.join(src, "titan/thread/other.titan"), 'function other(): string return "other" end\n')
        files.write(path.join(src, "titan/thread.titan"),
            'local dep = import "titan.thread.used_dep"\nfunction mark(): string return dep.label() end\n')
        local setup = string.format("package.path=%q..package.path;",
            toolchain.repository .. "/?.lua;" .. toolchain.repository .. "/?/init.lua;")
        local built, build_out = run({ "env", "TITAN_ROOT=" .. info.prefix, "TITAN_TARGET=", "TITAN_PATH_0_6=",
            "TITAN_EXTRA_CPPFLAGS=", "TITAN_EXTRA_CFLAGS=", "TITAN_EXTRA_LDFLAGS=",
            info.lua, "-E", "-e", setup, path.join(toolchain.repository, "titanc"),
            "-q", "--target", "browser", "--tree", src, "-o", out,
            "titan.thread", "titan.thread.used_dep", "titan.thread.dormant", "titan.thread.other" })
        assert.is_true(built, build_out)
        local archive = read(path.join(out, "titan/thread.a"))
        local sha = require "titan-compiler.sha256"
        local support = require "titan"
        local browser_target = require "titan-compiler.browsertarget"
        local digest_ctx = { cache_adapter = { sha256_binary = support._sha256_binary } }
        local analysis = assert(browser_target.decode_analysis(digest_ctx, read(path.join(SDK, "analysis-target"))))
        analysis.provider_sha256 = sha.hex_via(support._sha256_binary, archive)
        analysis.absent_sha256 = sha.hex_via(support._sha256_binary, "")
        local analysis_bytes = assert(browser_target.encode_analysis_data(digest_ctx, analysis))
        local sem_root = path.join(workspace, "sem")
        local sem_bin = driver.installed_paths(sem_root, "browser").titan_bin
        files.write(path.join(sem_bin, "titan.a"), archive)
        files.write(path.join(sem_bin, "analysis-target"), analysis_bytes)
        files.write(path.join(sem_bin, "absent-modules"), "")
        local handle = assert(driver.browser_analysis_target(sem_root))
        local catalog = assert(driver.browser_analysis_catalog(handle))
        local svc = assert(playground.open({ catalog = catalog, analysis_target = analysis_bytes, absent_modules = "" }))
        local identity = string.rep("0123456789abcdef", 4)

        local threaded = svc:emit_c({
            ["helper.titan"] = 'function tag(): string return "h" end\n',
            ["main.titan"] = 'local helper = import "helper"\nlocal thread = import "thread"\n' ..
                'function main(args: {string}): integer return #(helper.tag() .. thread.mark()) + #args end\n',
        }, identity)
        assert.same({}, threaded.diagnostics)
        local entry_c = threaded.files[threaded.entry]
        for _, present in ipairs({
            'TITAN_WASM_EXPORT("titan_browser_initialize_thread")',
            'TITAN_WASM_EXPORT("titan_browser_thread_entry")',
            '"helper"', '"main"', '"titan.thread"', '"titan.thread.used_dep"',
        }) do
            assert.truthy(entry_c:find(present, 1, true), "emit_c missing " .. present)
        end
        for _, absent in ipairs({ "titan.thread.dormant", "titan.thread.other" }) do
            assert.is_nil(entry_c:find(absent, 1, true), "emit_c pulled dormant " .. absent)
        end

        local unthreaded = svc:emit_c({
            ["main.titan"] = 'local other = import "titan.thread.other"\n' ..
                'function main(args: {string}): integer return #other.other() + #args end\n',
        }, identity)
        assert.same({}, unthreaded.diagnostics)
        local plain_c = unthreaded.files[unthreaded.entry]
        for _, absent in ipairs({ "titan_browser_initialize_thread", "titan_browser_thread_entry", "titan_thread_preloads" }) do
            assert.is_nil(plain_c:find(absent, 1, true), "unthreaded emit_c unexpectedly contained " .. absent)
        end
    end)

    it("rejects reached catalog modules lacking import inventories for threaded emit-only builds while accepting empty lists and unthreaded builds", function()
        local info, why = toolchain.require({ sdk = true })
        if not info then pending(why); return end
        local staticmetadata = require "titan-compiler.staticmetadata"
        local graphcodec = require "titan-compiler.graphcodec"
        local workspace = temporary.name(); assert(os.remove(workspace)); files.mkdir(workspace)
        finally(function() files.remove(workspace) end)
        local src, out = path.join(workspace, "src"), path.join(workspace, "out")
        files.write(path.join(src, "titan/thread.titan"), 'function ready(): integer return 1 end\n')
        files.write(path.join(src, "titan/lib_empty.titan"), 'function answer(): integer return 42 end\n')
        files.write(path.join(src, "titan/legacy_hidden.titan"), 'function val(): integer return 7 end\n')
        files.write(path.join(src, "titan/legacy_entry.titan"),
            'local hidden = import "titan.legacy_hidden"\nfunction get(): integer return hidden.val() end\n')
        local setup = string.format("package.path=%q..package.path;",
            toolchain.repository .. "/?.lua;" .. toolchain.repository .. "/?/init.lua;")
        local built, build_out = run({ "env", "TITAN_ROOT=" .. info.prefix, "TITAN_TARGET=", "TITAN_PATH_0_6=",
            "TITAN_EXTRA_CPPFLAGS=", "TITAN_EXTRA_CFLAGS=", "TITAN_EXTRA_LDFLAGS=",
            info.lua, "-E", "-e", setup, path.join(toolchain.repository, "titanc"),
            "-q", "--target", "browser", "--tree", src, "-o", out,
            "titan.thread", "titan.lib_empty", "titan.legacy_entry", "titan.legacy_hidden" })
        assert.is_true(built, build_out)
        -- Build a genuine semantic catalog and strip `imports` from titan.legacy_entry only,
        -- leaving titan.thread and titan.lib_empty with explicit empty `imports = {}`.
        local archive = read(path.join(out, "titan.a"))
        local sha = require "titan-compiler.sha256"
        local support = require "titan"
        local browser_target = require "titan-compiler.browsertarget"
        local digest_ctx = { cache_adapter = { sha256_binary = support._sha256_binary } }
        local analysis = assert(browser_target.decode_analysis(digest_ctx, read(path.join(SDK, "analysis-target"))))
        local scan_opts = { expected_abi = driver.TITAN_ABI_VERSION, target = analysis.fingerprint }
        local scanned = assert(staticmetadata.scan_bytes(archive, "titan.a", scan_opts))
        assert.same({}, scanned.entries["titan.thread"].imports)
        assert.same({}, scanned.entries["titan.lib_empty"].imports)
        assert.same({ "titan.legacy_hidden" }, scanned.entries["titan.legacy_entry"].imports)
        local combined_modules = {}
        for modname, entry in pairs(scanned.entries) do
            local payload = entry.payload
            if modname == "titan.legacy_entry" then
                payload = assert(staticmetadata.render(modname, entry.abi, entry.types, entry.layouts))
            end
            combined_modules[modname] = { payload = payload, member = "(" .. modname .. ".o)" }
        end
        analysis.provider_sha256 = sha.hex_via(support._sha256_binary, archive)
        analysis.absent_sha256 = sha.hex_via(support._sha256_binary, "")
        local analysis_bytes = assert(browser_target.encode_analysis_data(digest_ctx, analysis))
        local catalog = assert(graphcodec.encode({
            format = "titan-browser-catalog-1",
            abi = driver.TITAN_ABI_VERSION,
            provider_sha256 = analysis.provider_sha256,
            modules = combined_modules,
        }, { canonical_string_keys = true }))
        local svc = assert(playground.open({ catalog = catalog, analysis_target = analysis_bytes, absent_modules = "" }))
        local identity = string.rep("0123456789abcdef", 4)

        -- 1. Unthreaded emit_c importing titan.legacy_entry (imports == nil) succeeds.
        local unthreaded = svc:emit_c({
            ["main.titan"] = 'local legacy = import "titan.legacy_entry"\n' ..
                'function main(args: {string}): integer return legacy.get() + #args end\n',
        }, identity)
        assert.same({}, unthreaded.diagnostics)
        assert.is_nil(unthreaded.files[unthreaded.entry]:find("titan_browser_initialize_thread", 1, true))

        -- 2. Threaded emit_c importing titan.lib_empty (imports = {}) succeeds and emits Worker exports.
        local empty_ok = svc:emit_c({
            ["main.titan"] = 'local lib = import "titan.lib_empty"\nlocal thread = import "thread"\n' ..
                'function main(args: {string}): integer return lib.answer() + thread.ready() + #args end\n',
        }, identity)
        assert.same({}, empty_ok.diagnostics)
        assert.truthy(empty_ok.files[empty_ok.entry]:find('TITAN_WASM_EXPORT("titan_browser_initialize_thread")', 1, true))
        assert.truthy(empty_ok.files[empty_ok.entry]:find('"titan.lib_empty"', 1, true))

        -- 3. Threaded emit_c importing titan.legacy_entry (imports == nil) fails before emitting C.
        local rejected = svc:emit_c({
            ["main.titan"] = 'local legacy = import "titan.legacy_entry"\nlocal thread = import "thread"\n' ..
                'function main(args: {string}): integer return legacy.get() + thread.ready() + #args end\n',
        }, identity)
        assert.equal("", rejected.entry)
        assert.same({}, rejected.files)
        assert.equal(1, #rejected.diagnostics)
        assert.truthy(rejected.diagnostics[1].message:find("static provider '/titan/lib/titan-browser/0.6/titan.a'",
            1, true), rejected.diagnostics[1].message)
        assert.truthy(rejected.diagnostics[1].message:find(
            "module 'titan.legacy_entry' lacks an import inventory required for browser threads; rebuild the archive with this compiler",
            1, true), rejected.diagnostics[1].message)
    end)

    it("compiles virtual .d.ts files across check, hover, complete, emit_c, and generate_dts while leaving ordinary no-.d.ts projects untouched", function()
        local opened, why = open(); if not opened then pending(why); return end
        local identity = string.rep("0123456789abcdef", 4)

        -- 1. Ordinary no-.d.ts regression across all 5 service operations (W2-D9)
        local ordinary = { ["main.titan"] = MAIN, ["moons.titan"] = MOONS }
        assert.same({}, service:check(ordinary))
        local count_at = MAIN:find("count()", 1, true) - 1
        local ord_hover = service:hover(ordinary, { path = "main.titan", offset = count_at + 2 })
        assert.equal("moons.count(): integer", ord_hover.signature)
        local partial_ord = MAIN:gsub("moons%.count%(%)", "moons.co()")
        local caret_ord = partial_ord:find("moons.co", 1, true) + 7
        local ord_comp = service:complete({ ["main.titan"] = partial_ord, ["moons.titan"] = MOONS },
            { path = "main.titan", offset = caret_ord })
        assert.equal("count", ord_comp.items[1].label)
        local ord_emit = service:emit_c(ordinary, identity)
        assert.same({}, ord_emit.diagnostics)
        assert.same({ "main.c", "moons.c" }, ord_emit.units)
        local ord_dts = service:generate_dts(ordinary)
        assert.same({}, ord_dts.files)
        assert.same({}, ord_dts.bindings)
        assert.is_nil(ord_dts.combined_bindings)
        assert.same({}, ord_dts.imports)
        assert.same({}, ord_dts.requested_roots)
        assert.same({}, ord_dts.requested_global_anchors)
        assert.same({}, ord_dts.diagnostics)

        -- 2. Valid multi-file virtual .d.ts project (dom.d.ts + three.d.ts + main.titan)
        local DOM_DTS = [[
interface HTMLElement {}
interface HTMLCanvasElement extends HTMLElement {
    width: TitanInt;
    height: TitanInt;
}
interface Document {
    /**
     * Create a fresh canvas element.
     * @titan-rename create_canvas
     */
    createElement(tag: "canvas"): HTMLCanvasElement;
}
/** @titan-root globalThis.document */
declare const doc: Document;
]]
        local THREE_DTS = [[
import * as THREE from "three";
/** @titan-options */
interface RendererParams {
    canvas?: HTMLCanvasElement;
    antialias?: boolean;
}
declare namespace THREE {
    class WebGLRenderer {
        constructor(params?: RendererParams);
        /** Resize the WebGL drawing buffer. */
        setSize(w: TitanInt, h: TitanInt): void;
    }
}
]]
        local APP_MAIN = [[
local dom = import "dom"
local three = import "three"

function main(_: {string}): integer
  const d = dom.doc()
  defer d:close()
  const c = d:create_canvas()
  defer c:close()
  const r = three.WebGLRenderer.new(three.RendererParams { canvas = c, antialias = true })
  defer r:close()
  r:set_size(640, 400)
  return 0
end
]]
        local project = {
            ["dom.d.ts"] = DOM_DTS,
            ["three.d.ts"] = THREE_DTS,
            ["main.titan"] = APP_MAIN,
        }
        local gen = service:generate_dts(project)
        assert.same({}, gen.diagnostics)
        assert.truthy(gen.files["dom.browser.titan"]:find("-- Generated by titan-dts-gen", 1, true))
        assert.truthy(gen.files["three.browser.titan"]:find("-- Generated by titan-dts-gen", 1, true))
        assert.truthy(gen.bindings["dom.bindings.mjs"]:find("// Generated by titan-dts-gen", 1, true))
        assert.truthy(gen.bindings["three.bindings.mjs"]:find("// Generated by titan-dts-gen", 1, true))
        assert.truthy(gen.combined_bindings and gen.combined_bindings:find("// Generated by titan-dts-gen", 1, true))
        assert.same({ "three" }, gen.imports)
        local roots_seen, anchors_seen = {}, {}
        for _, r in ipairs(gen.requested_roots) do roots_seen[r] = true end
        for _, a in ipairs(gen.requested_global_anchors) do anchors_seen[a] = true end
        assert.is_true(roots_seen["globalThis.document"])
        assert.is_true(anchors_seen["Document"])
        assert.is_true(anchors_seen["HTMLCanvasElement"])

        -- Tier-1 check passes cleanly
        assert.same({}, service:check(project))

        -- Hover in main.titan over generated method shows signature + JSDoc summary (and nil declaration span)
        local size_at = APP_MAIN:find("set_size", 1, true) - 1
        local h_size = service:hover(project, { path = "main.titan", offset = size_at + 2 })
        assert.is_table(h_size)
        assert.matches("set_size", h_size.signature)
        assert.matches("Resize the WebGL drawing buffer", h_size.summary or "")
        assert.is_nil(h_size.declaration)

        -- Cursors inside *.d.ts return nil immediately in hover AND complete (before completion.prepare)
        assert.is_nil(service:hover(project, { path = "dom.d.ts", offset = 0 }))
        assert.is_nil(service:complete(project, { path = "dom.d.ts", offset = 0 }))
        assert.is_nil(service:complete(project, { path = "three.d.ts", offset = 20 }))
        -- W2-C2/W2-C8: validate_project_files runs BEFORE *.d.ts cursor early-return on BOTH hover & complete
        for _, bad_extra in ipairs({
            { ["../escape.titan"] = "function x(): integer return 0 end\n" },
            { ["titan/reserved.titan"] = "function x(): integer return 0 end\n" },
        }) do
            local bad_proj = { ["dom.d.ts"] = DOM_DTS }
            for k, v in pairs(bad_extra) do bad_proj[k] = v end
            assert.has_error(function() service:hover(bad_proj, { path = "dom.d.ts", offset = 0 }) end)
            assert.has_error(function() service:complete(bad_proj, { path = "dom.d.ts", offset = 0 }) end)
        end

        -- Import completion & member completion in main.titan offer generated modules & methods
        local imp_src = 'local t = import "th"\nfunction main(_: {string}): integer return 0 end\n'
        local imp_caret = imp_src:find('"th"', 1, true) + 2
        local imp_comp = service:complete({
            ["dom.d.ts"] = DOM_DTS, ["three.d.ts"] = THREE_DTS, ["main.titan"] = imp_src,
        }, { path = "main.titan", offset = imp_caret })
        assert.is_table(imp_comp)
        local imp_labels = {}
        for _, item in ipairs(imp_comp.items) do imp_labels[item.label] = true end
        assert.is_true(imp_labels["three"])
        assert.is_true(imp_labels["dom"])

        local mem_src = APP_MAIN:gsub("r:set_size%(640, 400%)", "r:set_")
        local mem_caret = mem_src:find("r:set_", 1, true) + 5
        local mem_comp = service:complete({
            ["dom.d.ts"] = DOM_DTS, ["three.d.ts"] = THREE_DTS, ["main.titan"] = mem_src,
        }, { path = "main.titan", offset = mem_caret })
        assert.is_table(mem_comp)
        local mem_labels = {}
        for _, item in ipairs(mem_comp.items) do mem_labels[item.label] = true end
        assert.is_true(mem_labels["set_size"])

        -- emit_c emits C units for main AND generated virtual .browser.titan modules
        local emitted = service:emit_c(project, identity)
        assert.same({}, emitted.diagnostics)
        assert.same({ "dom.c", "main.c", "three.c" }, emitted.units)
        assert.truthy(emitted.files["dom.c"])
        assert.truthy(emitted.files["three.c"])

        -- 3. Broken .d.ts & dependent isolation vs unrelated healthy .d.ts
        local iso_project = {
            ["dom.d.ts"] = "interface HTMLCanvasElement { bad(x: unknown): void; }\n",
            ["three.d.ts"] = "interface Renderer { mount(c: HTMLCanvasElement): void; }\n",
            ["audio.d.ts"] = "/** @titan-nominal */ interface AudioCtx { readonly sampleRate: number; }\n",
            ["main.titan"] = 'local a = import "audio"\nfunction f(c: a.AudioCtx): float return c:sample_rate() end\n' ..
                'function main(_: {string}): integer return 0 end\n',
        }
        local iso_gen = service:generate_dts(iso_project)
        assert.is_true(#iso_gen.diagnostics >= 2)
        assert.is_nil(iso_gen.files["dom.browser.titan"])
        assert.is_nil(iso_gen.files["three.browser.titan"])
        assert.is_string(iso_gen.files["audio.browser.titan"])

        local iso_chk = service:check(iso_project)
        local saw_dom, saw_main_err = false, false
        for _, d in ipairs(iso_chk) do
            if d.path == "dom.d.ts" then saw_dom = true end
            if d.path == "main.titan" then saw_main_err = true end
        end
        assert.is_true(saw_dom)
        assert.is_false(saw_main_err)

        -- emit_c short-circuits when any .d.ts has diagnostics
        local iso_emit = service:emit_c(iso_project, identity)
        assert.same({}, iso_emit.units)
        assert.equal("", iso_emit.entry)
        assert.is_true(#iso_emit.diagnostics >= 2)

        -- 4. Collisions with user-authored files (flat, target-variant, folder, .bindings.mjs)
        for _, extra in ipairs({
            { ["dom.titan"] = "function x(): integer return 1 end\n" },
            { ["dom.browser.titan"] = "function x(): integer return 1 end\n" },
            { ["dom/dom.titan"] = "function x(): integer return 1 end\n" },
            { ["dom.bindings.mjs"] = "export default () => ({});\n" },
        }) do
            local col_files = { ["dom.d.ts"] = DOM_DTS, ["main.titan"] = "function main(_: {string}): integer return 0 end\n" }
            for k, v in pairs(extra) do col_files[k] = v end
            local col_gen = service:generate_dts(col_files)
            assert.is_true(#col_gen.diagnostics > 0)
            local col_emit = service:emit_c(col_files, identity)
            assert.same({}, col_emit.units)
            assert.is_true(#col_emit.diagnostics > 0)
        end

        -- 5. Adversarial deep nesting stays safe under browser Lua call limits
        local deep_dts = "type Deep = " .. string.rep("(", 72) .. "number" .. string.rep(")", 72) .. ";\n"
        local deep_gen = service:generate_dts({ ["deep.d.ts"] = deep_dts })
        assert.is_true(#deep_gen.diagnostics >= 1)
        assert.equal("deep.d.ts", deep_gen.diagnostics[1].path)

        -- 5b. W2-C12 & W2-C4: Malformed symbol (resolve_decl_name failure), conflicting @titan-module namespace,
        -- and unsupported singleton literal / null / Promise<Promise<number>> return sinks alongside healthy .d.ts
        -- return located errors + healthy module with ZERO Lua crash
        local c12_project = {
            ["bad_sym.d.ts"] = "/** @titan-rename 123bad */\ninterface BadName { x: number; }\n" ..
                "/** @titan-sync */\ntype BadCb = (a: BadName) => void;\n",
            ["bad_ns.d.ts"] = 'import * as M from "pkg-a";\n/** @titan-module pkg-b */\n' ..
                "declare namespace M {\n  class Item { ping(): void; }\n  function make(): Item;\n}\n",
            ["bad_ret.d.ts"] = 'declare function status(): "ok";\n' ..
                '/** @titan-nominal */ interface S { tag(): "ok"; none(): null; deep(): Promise<Promise<number>>; }\n',
            ["healthy.d.ts"] = "/** @titan-nominal */ interface OkSvc { readonly ready: boolean; }\n",
            ["main.titan"] = 'local h = import "healthy"\nfunction ok(s: h.OkSvc): boolean return s:ready() end\n' ..
                "function main(_: {string}): integer return 0 end\n",
        }
        local c12_gen = service:generate_dts(c12_project)
        assert.is_table(c12_gen)
        assert.is_nil(c12_gen.files["bad_sym.browser.titan"])
        assert.is_nil(c12_gen.files["bad_ns.browser.titan"])
        assert.is_nil(c12_gen.files["bad_ret.browser.titan"])
        assert.is_string(c12_gen.files["healthy.browser.titan"])
        local saw_bad_sym, saw_bad_ns, saw_bad_ret = false, false, false
        for _, d in ipairs(c12_gen.diagnostics) do
            if d.path == "bad_sym.d.ts" then saw_bad_sym = true end
            if d.path == "bad_ns.d.ts" then saw_bad_ns = true end
            if d.path == "bad_ret.d.ts" then saw_bad_ret = true end
        end
        assert.is_true(saw_bad_sym, "expected located diagnostic for bad_sym.d.ts")
        assert.is_true(saw_bad_ns, "expected located diagnostic for bad_ns.d.ts")
        assert.is_true(saw_bad_ret, "expected located diagnostic for bad_ret.d.ts")
        local c12_chk = service:check(c12_project)
        assert.is_true(#c12_chk >= 3)
        -- 6. Compiler dts Lua footprint stays bounded (and optional titanc.wasm asset check if staged)
        local total_dts_bytes = 0
        for _, rel in ipairs({
            "titan-compiler/dts.lua",
            "titan-compiler/dts/lexer.lua",
            "titan-compiler/dts/parser.lua",
            "titan-compiler/dts/jsdoc.lua",
            "titan-compiler/dts/naming.lua",
            "titan-compiler/dts/lower.lua",
            "titan-compiler/dts/emit_titan.lua",
            "titan-compiler/dts/emit_js.lua",
        }) do
            local st = strategy:stat(rel)
            if st then total_dts_bytes = total_dts_bytes + st.size end
        end
        assert.is_true(total_dts_bytes < 768 * 1024,
            "dts compiler raw Lua footprint unexpectedly large: " .. tostring(total_dts_bytes))
        local bundle_dir = os.getenv("TITAN_PLAYGROUND_BUNDLE")
        if bundle_dir and bundle_dir ~= "" then
            local wasm_stat = strategy:stat(path.join(bundle_dir, "titanc.wasm"))
            if wasm_stat then
                assert.is_true(wasm_stat.size < 25 * 1024 * 1024,
                    "titanc.wasm exceeds 25 MiB bundle cap: " .. tostring(wasm_stat.size))
            end
        end
    end)

    it("returns rich named-param hover signatures, aggregate/module sections, TypeQualName hover, and nested .d.ts origin provenance", function()
        local opened, why = open(); if not opened then pending(why); return end
        local NESTED_DTS = [[
/** A 3D scene node. */
class Node3D {
    constructor(label: string);
    /**
     * @titan-path call rotation.set
     * @titan-rename set_rotation
     */
    setRotation(x: number, y: number, z: number): void;
    readonly rotation: Vec3;
}
interface Vec3 {
    set(x: number, y: number, z: number): void;
}
]]
        local MAIN_SRC = [[
local g = import "gfx.scene"

local function orient(node: g.Node3D): ()
    node:set_rotation(1.0, 2.0, 3.0)
end

function main(_args: {string}): integer
    const n = g.Node3D("probe")
    defer n:close()
    orient(n)
    return 0
end
]]
        local project = { ["gfx/scene.d.ts"] = NESTED_DTS, ["main.titan"] = MAIN_SRC }
        assert.same({}, service:check(project))

        -- 1. Method hover carries named parameters, @titan-path provenance prose, and nested origin path (with @dts_origin stripped from tags).
        local rot_at = MAIN_SRC:find("set_rotation(", 1, true) - 1
        local h_rot = service:hover(project, { path = "main.titan", offset = rot_at + 2 })
        assert.is_table(h_rot)
        assert.equal("gfx.scene.Node3D:set_rotation(x: float, y: float, z: float): ()", h_rot.signature)
        assert.truthy(h_rot.summary and h_rot.summary:find("Node3D#setRotation(x: number, y: number, z: number): void", 1, true))
        assert.truthy(h_rot.summary:find("gfx/scene.d.ts:8", 1, true))
        assert.truthy(h_rot.summary:find("rotation.set", 1, true))
        assert.truthy(h_rot.summary:find("@titan-path", 1, true))
        assert.same({ path = "gfx/scene.d.ts", line = 8, col = 5, end_col = 16 }, h_rot.origin)
        for _, tag in ipairs(h_rot.tags or {}) do
            assert.not_equal("dts_origin", tag.name)
        end

        -- 2. Qualified type annotation (`node: g.Node3D`) hovers the record with Functions (`new` first) + Methods sections and nested origin.
        local type_at = MAIN_SRC:find("g.Node3D", 1, true) - 1
        local h_type = service:hover(project, { path = "main.titan", offset = type_at + 3 })
        assert.is_table(h_type)
        assert.equal("record gfx.scene.Node3D", h_type.signature)
        assert.equal("A 3D scene node.", h_type.summary)
        assert.same({ path = "gfx/scene.d.ts", line = 2, col = 7, end_col = 13 }, h_type.origin)
        local by_head = {}
        for _, sec in ipairs(h_type.sections or {}) do by_head[sec.heading] = sec.lines end
        assert.is_table(by_head.Functions)
        assert.equal("gfx.scene.Node3D.new(label: string): gfx.scene.Node3D", by_head.Functions[1])
        assert.is_table(by_head.Methods)
        local saw_rot = false
        for _, line in ipairs(by_head.Methods) do
            if line == "gfx.scene.Node3D:set_rotation(x: float, y: float, z: float): ()" then saw_rot = true end
        end
        assert.is_true(saw_rot)

        -- 3. Module qualifier (`g` in `g.Node3D`) hovers `module gfx.scene` with `Members` section.
        local h_mod = service:hover(project, { path = "main.titan", offset = type_at })
        assert.is_table(h_mod)
        assert.equal("module gfx.scene", h_mod.signature)
        assert.is_table(h_mod.sections)
        assert.equal("Members", h_mod.sections[1].heading)
    end)

    it("invalidates incremental module_cache and snapshot_cache across .titan/.d.ts edits, errors, file churn, and keeps emit_c isolated", function()
        local opened, why = open(); if not opened then pending(why); return end
        local identity = string.rep("a", 64)
        local BASE_DTS = [[
interface Calc {
    scale(x: number): number;
}
/** @titan-root roots.calc */
declare const calc: Calc;
]]
        local LIB_OK = [[
local api = import "api"
function run_calc(v: float): float
    const c = api.calc()
    defer c:close()
    return c:scale(v)
end
]]
        local MAIN_OK = [[
local lib = import "lib"
function main(_args: {string}): integer
    if lib.run_calc(2.0) > 0.0 then return 0 end
    return 1
end
]]
        local project = { ["api.d.ts"] = BASE_DTS, ["lib.titan"] = LIB_OK, ["main.titan"] = MAIN_OK }
        assert.same({}, service:check(project))
        -- Identical re-check hits snapshot_cache and returns independent copy.
        local cached_diag = service:check(project)
        assert.same({}, cached_diag)
        cached_diag[1] = { message = "mutated", severity = "error" }
        assert.same({}, service:check(project))

        -- Edit leaf main.titan: api & lib reuse module_cache, hover reflects new symbol immediately.
        local edited_main = {
            ["api.d.ts"] = BASE_DTS,
            ["lib.titan"] = LIB_OK,
            ["main.titan"] = MAIN_OK .. "\nlocal function extra_probe(k: integer): integer\n  return k + 1\nend\n",
        }
        assert.same({}, service:check(edited_main))
        local ep_at = edited_main["main.titan"]:find("extra_probe(", 1, true) - 1
        local h_ep = service:hover(edited_main, { path = "main.titan", offset = ep_at + 2 })
        assert.is_table(h_ep)
        assert.equal("main.extra_probe(k: integer): integer", h_ep.signature)

        -- Edit api.d.ts so scale takes 2 args: transitive invalidation MUST flag lib.titan!
        local broken_dts = {
            ["api.d.ts"] = BASE_DTS:gsub("scale%(x: number%)", "scale(x: number, y: number)"),
            ["lib.titan"] = LIB_OK,
            ["main.titan"] = MAIN_OK,
        }
        local dts_change_diags = service:check(broken_dts)
        assert.is_true(#dts_change_diags > 0)
        assert.equal("lib.titan", dts_change_diags[1].path)

        -- Introduce .d.ts syntax/semantic error, verify diagnostic, then recover cleanly.
        local bad_dts = {
            ["api.d.ts"] = "interface Broken {\n    fn(): unknown_bad_type;\n}\n",
            ["lib.titan"] = LIB_OK,
            ["main.titan"] = MAIN_OK,
        }
        local bad_diags = service:check(bad_dts)
        assert.is_true(#bad_diags > 0)
        assert.equal("api.d.ts", bad_diags[1].path)
        assert.same({}, service:check(project))

        -- Delete lib.titan -> main.titan fails; restore -> clean; emit_c remains completely isolated from analysis_only cache.
        local missing_lib = { ["api.d.ts"] = BASE_DTS, ["main.titan"] = MAIN_OK }
        assert.is_true(#service:check(missing_lib) > 0)
        assert.same({}, service:check(project))
        local emitted = service:emit_c(project, identity)
        assert.same({}, emitted.diagnostics)
        assert.same({ "api.c", "lib.c", "main.c" }, emitted.units)
    end)

    it("invalidates stale dependents when hover/complete runs on an edited dependency before check (PG-1)", function()
        local opened, why = open(); if not opened then pending(why); return end
        -- Reverse alphabetical order too (`a_main` importing `z_lib`) so module-cache
        -- publication order cannot accidentally hide dependency version mismatches.
        local Z_LIB_INT = "function answer(): integer\n  return 42\nend\n"
        local Z_LIB_STR = "function answer(): string\n  return \"nope\"\nend\n"
        local A_MAIN = [[
local z = import "z_lib"
function main(_args: {string}): integer
    return z.answer()
end
]]
        local v1 = { ["z_lib.titan"] = Z_LIB_INT, ["a_main.titan"] = A_MAIN }
        assert.same({}, service:check(v1))

        -- Edit z_lib.answer from integer -> string (z_lib itself stays valid), then hover AND complete
        -- inside z_lib BEFORE calling check on v2!
        local v2 = { ["z_lib.titan"] = Z_LIB_STR, ["a_main.titan"] = A_MAIN }
        local ans_at = Z_LIB_STR:find("answer(", 1, true) - 1
        local h = service:hover(v2, { path = "z_lib.titan", offset = ans_at + 2 })
        assert.is_table(h)
        assert.equal("z_lib.answer(): string", h.signature)
        service:complete(v2, { path = "z_lib.titan", offset = #Z_LIB_STR })

        -- Now check(v2) MUST re-check a_main and report the type error!
        local diags = service:check(v2)
        assert.is_true(#diags > 0, "expected stale dependent a_main.titan to fail check after hover-before-check")
        assert.equal("a_main.titan", diags[1].path)
    end)

    it("renders union unit, positional, named, and local variant payloads accurately in hover (PG-3)", function()
        local opened, why = open(); if not opened then pending(why); return end
        local UNION_SRC = [[
--- Structured log event.
union LogEvent
    Idle()
    Code(integer)
    Write(text: string, count: integer)
    local Secret(token: string)
end

local function consume(ev: LogEvent): integer
    case ev
    when Idle() then return 0
    when Code(v) then return v
    when Write(_t, n) then return n
    when Secret(_s) then return 1
    end
end

function main(_args: {string}): integer
    return consume(LogEvent.Idle())
end
]]
        local OTHER_SRC = [[
local u = import "events"
local function inspect_pub(ev: u.LogEvent): ()
end
function main(_args: {string}): integer
    inspect_pub(u.LogEvent.Idle())
    return 0
end
]]
        local project = { ["events.titan"] = UNION_SRC, ["main.titan"] = OTHER_SRC }
        assert.same({}, service:check(project))

        -- Inside declaring module: includes `local Secret(token: string)`.
        local local_at = UNION_SRC:find("ev: LogEvent", 1, true) + 4
        local h_local = service:hover(project, { path = "events.titan", offset = local_at })
        assert.is_table(h_local)
        assert.equal("union events.LogEvent", h_local.signature)
        local by_head = {}
        for _, sec in ipairs(h_local.sections or {}) do by_head[sec.heading] = sec.lines end
        assert.same({
            "Idle()",
            "Code(value: integer)",
            "Write(text: string, count: integer)",
            "local Secret(token: string)",
        }, by_head.Variants)

        -- From external module (`main.titan`): omits `local Secret`, preserves payloads!
        local ext_at = OTHER_SRC:find("u.LogEvent", 1, true) + 3
        local h_ext = service:hover(project, { path = "main.titan", offset = ext_at })
        assert.is_table(h_ext)
        local ext_by_head = {}
        for _, sec in ipairs(h_ext.sections or {}) do ext_by_head[sec.heading] = sec.lines end
        assert.same({
            "Idle()",
            "Code(value: integer)",
            "Write(text: string, count: integer)",
        }, ext_by_head.Variants)
    end)

    it("surfaces accurate hover docs for imported/inferred/explicit roots and documented options fields (PG-8)", function()
        local opened, why = open(); if not opened then pending(why); return end
        local DTS_SRC = [[
import * as THREE from "three";
/** @titan-options */
interface Cfg {
    /**
     * Enable shadows.
     * Uses soft PCF filtering.
     */
    shadows?: boolean;
}
interface Stage {
    ping(): void;
}
/** @titan-root globalThis.appStage */
declare const explicitRoot: Stage;
/** @titan-root THREE.Scene */
declare const importRoot: Stage;
declare const inferredRoot: Stage;
]]
        local MAIN_SRC = [[
local api = import "api"
function main(_args: {string}): integer
    const c: api.Cfg = { shadows = true }
    const _s = c.shadows
    const a = api.explicit_root()
    defer a:close()
    const b = api.import_root()
    defer b:close()
    const d = api.inferred_root()
    defer d:close()
    return 0
end
]]
        local project = { ["api.d.ts"] = DTS_SRC, ["main.titan"] = MAIN_SRC }
        assert.same({}, service:check(project))

        local h_exp = service:hover(project, { path = "main.titan", offset = MAIN_SRC:find("explicit_root(", 1, true) + 1 })
        assert.is_table(h_exp)
        assert.truthy(h_exp.summary:find("reads root `globalThis.appStage` via `@titan-root`", 1, true))

        local h_imp = service:hover(project, { path = "main.titan", offset = MAIN_SRC:find("import_root(", 1, true) + 1 })
        assert.is_table(h_imp)
        assert.truthy(h_imp.summary:find("reads root `three#Scene` via `@titan-root`", 1, true))

        local h_inf = service:hover(project, { path = "main.titan", offset = MAIN_SRC:find("inferred_root(", 1, true) + 1 })
        assert.is_table(h_inf)
        assert.truthy(h_inf.summary:find("reads root `roots.inferredRoot`.", 1, true))
        assert.is_nil(h_inf.summary:find("@titan-root", 1, true))

        local h_field = service:hover(project, { path = "main.titan", offset = MAIN_SRC:find("c.shadows", 1, true) + 3 })
        assert.is_table(h_field)
        assert.equal("Enable shadows.", h_field.summary)
        assert.truthy(h_field.description:find("Uses soft PCF filtering.", 1, true))
        assert.truthy(h_field.description:find("Corresponds to `Cfg#shadows?: boolean` from `api.d.ts:8`.", 1, true))
        assert.same({ path = "api.d.ts", line = 8, col = 5, end_col = 12 }, h_field.origin)
    end)

    it("renders module members, generic types/functions, interfaces, variadics, and warm cached hovers", function()
        local opened, why = open(); if not opened then pending(why); return end
        local LIB_SRC = [[
--- Reusable library module.
-- Holds records, unions, interfaces, aliases, constants, and generic helpers.

--- Generic box container.
record Box<|T|>
    item: T
end

function Box.make(item: T): Box<|T|>
    return { item = item }
end

--- Printable interface.
interface Printable
    label: string
    function format(prefix: string): string
end

--- Result union.
union Outcome<|T|>
    Ok(T)
    Err(msg: string)
end

type Label = string

const VERSION: integer = 7

function pick<|T|>(first: T, ...: T): (T, ...: T)
    return first
end
]]
        local MAIN_SRC = [[
local lib = import "lib"

local function use_all(p: lib.Printable, b: lib.Box<|integer|>, o: lib.Outcome<|integer|>): string
    local v = lib.pick<|integer|>(b.item, lib.VERSION)
    local _ = o
    return p:format(lib.Box<|string|>.make("x").item) .. tostring(v)
end

function main(_args: {string}): integer
    local _ = use_all
    return 0
end
]]
        -- Use string.format instead of tostring so the module checks cleanly with 0 diagnostics.
        MAIN_SRC = MAIN_SRC:gsub('local lib = import "lib"', 'local lib = import "lib"\nlocal strings = import "string"')
            :gsub("tostring%(v%)", 'strings.format("%%%%d", v)')
        local project = { ["lib.titan"] = LIB_SRC, ["main.titan"] = MAIN_SRC }
        assert.same({}, service:check(project))

        -- 1. Module identifier hover lists record, union, interface, alias, const, and generic function.
        local h_mod = service:hover(project, { path = "main.titan", offset = MAIN_SRC:find("lib.pick", 1, true) + 1 })
        assert.is_table(h_mod)
        assert.equal("module lib", h_mod.signature)
        assert.is_table(h_mod.sections)
        assert.equal("Members", h_mod.sections[1].heading)
        local mod_text = table.concat(h_mod.sections[1].lines, "\n")
        assert.truthy(mod_text:find("record Box<|T|>", 1, true), mod_text)
        assert.truthy(mod_text:find("union Outcome<|T|>", 1, true), mod_text)
        assert.truthy(mod_text:find("interface Printable", 1, true), mod_text)
        assert.truthy(mod_text:find("const VERSION: integer", 1, true), mod_text)
        assert.truthy(mod_text:find("lib.pick<|T|>(", 1, true), mod_text)

        -- 2. Interface hover lists Fields + Methods.
        local h_iface = service:hover(project, { path = "main.titan", offset = MAIN_SRC:find("lib.Printable", 1, true) + 5 })
        assert.is_table(h_iface)
        assert.equal("interface lib.Printable", h_iface.signature)
        local iface_heads = {}
        for _, sec in ipairs(h_iface.sections or {}) do iface_heads[sec.heading] = sec.lines end
        assert.is_table(iface_heads.Fields)
        assert.is_table(iface_heads.Methods)

        -- 3. Generic variadic / flexible-return function hover & local declaration hover.
        local h_pick = service:hover(project, { path = "lib.titan", offset = LIB_SRC:find("function pick", 1, true) + 10 })
        assert.is_table(h_pick)
        assert.truthy(h_pick.signature:find("pick<|T|>(", 1, true), h_pick.signature)
        assert.truthy(h_pick.signature:find("...: T", 1, true), h_pick.signature)

        -- 4. Second hover on an unchanged module hits warm cache cleanly and exercises snapshot reuse.
        local h_warm = service:hover(project, { path = "main.titan", offset = MAIN_SRC:find("p:format", 1, true) + 3 })
        assert.is_table(h_warm)
        assert.truthy(h_warm.signature:find("format(prefix: string): string", 1, true), h_warm.signature)
    end)

end)

-- The titanc.wasm request handler over a stand-in service: framing, JSON
-- results and every refusal, without an SDK or the Wasm host.
describe("playground wire protocol", function()
    local function frame(...)
        local parts = table.pack(...)
        local out = { string.pack("<I4", parts.n) }
        for index = 1, parts.n do out[#out + 1] = string.pack("<s4", parts[index]) end
        return table.concat(out)
    end
    local function unframe(bytes)
        local count, position = string.unpack("<I4", bytes)
        local strings = {}
        for index = 1, count do strings[index], position = string.unpack("<s4", bytes, position) end
        assert.equal(#bytes + 1, position)
        return strings
    end

    it("frames every operation and its refusals", function()
        local saved_open, saved_prepare, saved_trace = playground.open, playground.prepare_trace, playground.build_trace
        finally(function()
            playground.open, playground.prepare_trace, playground.build_trace = saved_open, saved_prepare, saved_trace
        end)
        local calls, results = {}, {}
        local service = {}
        for _, name in ipairs({ "check", "hover", "complete", "emit_c", "generate_dts" }) do
            service[name] = function(_, ...)
                calls[name] = table.pack(...)
                local result = results[name]
                if type(result) == "function" then return result() end
                return result
            end
        end
        local opened
        playground.open = function(assets)
            calls.open = assets
            return opened, "the catalog is damaged"
        end
        playground.prepare_trace = function(...)
            calls.prepare_trace = table.pack(...)
            if results.prepare_trace then return results.prepare_trace end
            return nil, "not a linked image"
        end
        playground.build_trace = function(...)
            calls.build_trace = table.pack(...)
            if results.build_trace then return results.build_trace end
            return nil, "not an optimized image"
        end
        local handler = playground.host()
        local function reply(...) return unframe(handler(frame(...))) end

        assert.same({ "error", "the playground compiler is not open" }, reply("check"))
        assert.same({ "error", "the catalog is damaged" }, reply("open", "c", "a", "m"))
        assert.same({ catalog = "c", analysis_target = "a", absent_modules = "m", providers = {} }, calls.open)
        opened = service
        assert.same({ "ok", "true" }, reply("open", "c", "a", "m"))
        -- Extra providers follow as (canonical JSON lock, catalog) pairs.
        assert.same({ "ok", "true" }, reply("open", "c", "a", "m",
            '{"name":"zb.a","release":"0.6.5"}', "zb catalog", '{"name":"za.a"}', "za catalog"))
        assert.same({ { lock = { name = "zb.a", release = "0.6.5" }, catalog = "zb catalog" },
            { lock = { name = "za.a" }, catalog = "za catalog" } }, calls.open.providers)
        calls.open = nil
        for _, case in ipairs({
            { { "open", "c", "a" }, "malformed open request" },
            { { "open", "c", "a", "m", '{"name":"za.a"}' }, "malformed open request" },
            { { "open", "c", "a", "m", '{ "name":"za.a"}', "catalog" }, "malformed provider lock" },
            { { "open", "c", "a", "m", '{"release":"x","name":"za.a"}', "catalog" },
                "provider lock is not canonical JSON" },
            { { "open", "c", "a", "m", '{"name":"za.a","name":"zb.a"}', "catalog" }, "malformed provider lock" },
            { { "open", "c", "a", "m", '{"name":1}', "catalog" }, "malformed provider lock" },
            { { "open", "c", "a", "m", '{"name":"za.a"} ', "catalog" }, "provider lock is not canonical JSON" },
        }) do
            assert.same({ "error", case[2] }, reply(table.unpack(case[1])))
            assert.is_nil(calls.open)
        end
        assert.same({ "ok", "true" }, reply("open", "c", "a", "m"))

        results.check = {}
        assert.same({ "ok", "[]" }, reply("check", "main.titan", "x", "a/b.titan", "y"))
        assert.same({ ["main.titan"] = "x", ["a/b.titan"] = "y" }, calls.check[1])
        results.check = { { message = 'say "hi"\\\n\r\t\1', severity = "error", path = "main.titan", line = 2,
            col = 3, extra = false, nested = { 1, { two = true } } } }
        assert.same({ "ok", '[{"col":3,"extra":false,"line":2,"message":"say \\"hi\\"\\\\\\n\\r\\t\\u0001",' ..
            '"nested":[1,{"two":true}],"path":"main.titan","severity":"error"}]' }, reply("check", "main.titan", "x"))

        assert.same({ "ok", "null" }, reply("hover", "main.titan", "12", "main.titan", "x"))
        assert.same({ path = "main.titan", offset = 12 }, calls.hover[2])
        results.hover = { at = { path = "main.titan", from = 1, to = 3 }, signature = "s" }
        assert.same({ "ok", '{"at":{"from":1,"path":"main.titan","to":3},"signature":"s"}' },
            reply("hover", "main.titan", "0", "main.titan", "x"))

        assert.same({ "ok", "null" }, reply("complete", "main.titan", "0", "main.titan", "x"))
        results.complete = { replace = { path = "main.titan", from = 0, to = 0 }, items = {} }
        assert.same({ "ok", '{"items":[],"replace":{"from":0,"path":"main.titan","to":0}}' },
            reply("complete", "main.titan", "0", "main.titan", "x"))

        results.emit_c = { files = { ["main.c"] = "int x;" }, units = {}, entry = "", diagnostics = {} }
        assert.same({ "ok", '{"diagnostics":[],"entry":"","files":{"main.c":"int x;"},"units":[]}' },
            reply("emit_c", string.rep("a", 64), "main.titan", "x"))
        assert.equal(string.rep("a", 64), calls.emit_c[2])

        results.generate_dts = {
            files = {},
            bindings = {},
            imports = {},
            requested_roots = {},
            requested_global_anchors = {},
            diagnostics = {},
        }
        local empty_dts_reply = reply("generate_dts", "main.titan", "x")
        assert.equal("ok", empty_dts_reply[1])
        assert.matches('"bindings":{}', empty_dts_reply[2], 1, true)
        assert.matches('"diagnostics":%[%]', empty_dts_reply[2])
        assert.matches('"files":{}', empty_dts_reply[2], 1, true)
        assert.matches('"imports":%[%]', empty_dts_reply[2])
        assert.matches('"requested_global_anchors":%[%]', empty_dts_reply[2])
        assert.matches('"requested_roots":%[%]', empty_dts_reply[2])
        assert.same({ ["main.titan"] = "x" }, calls.generate_dts[1])

        results.generate_dts = {
            files = { ["dom.browser.titan"] = "-- gen" },
            bindings = { ["dom.bindings.mjs"] = "// gen" },
            combined_bindings = "// combined",
            imports = { "three" },
            requested_roots = { "globalThis.document" },
            requested_global_anchors = { "Document" },
            diagnostics = {},
        }
        assert.same({ "ok",
            '{"bindings":{"dom.bindings.mjs":"// gen"},"combined_bindings":"// combined","diagnostics":[],' ..
            '"files":{"dom.browser.titan":"-- gen"},"imports":["three"],' ..
            '"requested_global_anchors":["Document"],"requested_roots":["globalThis.document"]}' },
            reply("generate_dts", "dom.d.ts", "y"))
        assert.same({ "error", "malformed project files" }, reply("generate_dts", "dom.d.ts"))

        assert.same({ "error", "not a linked image" }, reply("prepare_trace", "linked"))
        assert.same({ "linked", n = 1 }, calls.prepare_trace)
        assert.same({ "error", "malformed prepare_trace request" }, reply("prepare_trace"))
        assert.same({ "error", "malformed prepare_trace request" }, reply("prepare_trace", "a", "b"))
        results.prepare_trace = { wasm = "sw", map = "sm",
            capabilities = { storage = nil, process = false, threads = false } }
        assert.same({ "ok", '{"process":false,"storage":null,"threads":false}', "sw", "sm" },
            reply("prepare_trace", "linked"))
        results.prepare_trace = { wasm = "sw", map = "sm",
            capabilities = { storage = "sql", process = true, threads = true } }
        assert.same({ "ok", '{"process":true,"storage":"sql","threads":true}', "sw", "sm" },
            reply("prepare_trace", "linked"))

        local no_caps = '{"capabilities":{"process":false,"storage":null,"threads":false},"companions":[]}'
        local worker_caps = '{"capabilities":{"process":false,"storage":null,"threads":false},"companions":["app.worker.mjs"]}'
        assert.same({ "error", "not an optimized image" }, reply("build_trace", "wasm", "id", "factory", "loader"))
        assert.same({ "wasm", "id", "factory", "loader", n = 5 }, calls.build_trace)
        results.build_trace = { mjs = "m", wasm = "w", trace = "t", map = "p", companions = {},
            capabilities = { storage = nil, process = false, threads = false } }
        assert.same({ "ok", no_caps, "m", "w", "t", "p" }, reply("build_trace", "wasm", "id", "factory", "loader"))
        -- The bundle's optional storage, process, threads and map sources follow
        -- the loader as explicitly tagged entries; companions follow the map.
        results.build_trace.companions = { { name = "app.worker.mjs", bytes = "W" },
            { name = "app.sqlite3.wasm", bytes = "S" } }
        results.build_trace.capabilities = { storage = "sql", process = true, threads = false }
        assert.same({ "ok",
            '{"capabilities":{"process":true,"storage":"sql","threads":false},"companions":["app.worker.mjs","app.sqlite3.wasm"]}',
            "m", "w", "t", "p", "W", "S" },
            reply("build_trace", "wasm", "id", "factory", "loader", "storage", "vfs", "sql", "worker", "sqlite"))
        assert.same({ vfs = "vfs", sql = "sql", worker = "worker", sqlite = "sqlite" }, calls.build_trace[5])
        assert.same({ "error", "incomplete browser storage sources" },
            reply("build_trace", "wasm", "id", "factory", "loader", "storage", "vfs", "sql", "worker"))
        -- Tagged optional process/threads/map wire framing in all combinations,
        -- including payloads whose text equals a tag name (INT-1).
        results.build_trace.companions = {}
        results.build_trace.capabilities = { storage = nil, process = false, threads = false }
        assert.same({ "ok", no_caps, "m", "w", "t", "p" },
            reply("build_trace", "wasm", "id", "factory", "loader", "storage", "threads", "", "", ""))
        assert.same({ vfs = "threads", sql = "", worker = "", sqlite = "" }, calls.build_trace[5])
        assert.is_nil(calls.build_trace[6])
        assert.same({ "ok", no_caps, "m", "w", "t", "p" },
            reply("build_trace", "wasm", "id", "factory", "loader", "storage", "process", "storage", "threads", "",
                "process", "threads", "threads", "storage"))
        assert.same({ vfs = "process", sql = "storage", worker = "threads", sqlite = "", process = "threads" },
            calls.build_trace[5])
        assert.equal("storage", calls.build_trace[6])
        assert.same({ "ok", no_caps, "m", "w", "t", "p" },
            reply("build_trace", "wasm", "id", "factory", "loader", "process", "P"))
        assert.same({ process = "P" }, calls.build_trace[5])
        assert.is_nil(calls.build_trace[6])
        assert.same({ "ok", no_caps, "m", "w", "t", "p" },
            reply("build_trace", "wasm", "id", "factory", "loader", "threads", "T"))
        assert.is_nil(calls.build_trace[5])
        assert.equal("T", calls.build_trace[6])
        assert.same({ "ok", no_caps, "m", "w", "t", "p" },
            reply("build_trace", "wasm", "id", "factory", "loader", "process", "P", "threads", "T"))
        assert.same({ process = "P" }, calls.build_trace[5])
        assert.equal("T", calls.build_trace[6])
        assert.same({ "ok", no_caps, "m", "w", "t", "p" },
            reply("build_trace", "wasm", "id", "factory", "loader", "map", "storage"))
        assert.is_nil(calls.build_trace[5])
        assert.is_nil(calls.build_trace[6])
        assert.equal("storage", calls.build_trace[7])
        results.build_trace.companions = { { name = "app.worker.mjs", bytes = "W" } }
        assert.same({ "ok", worker_caps, "m", "w", "t", "p", "W" },
            reply("build_trace", "wasm", "id", "factory", "loader", "storage", "vfs", "sql", "worker", "sqlite", "process", "P"))
        assert.same({ vfs = "vfs", sql = "sql", worker = "worker", sqlite = "sqlite", process = "P" }, calls.build_trace[5])
        assert.is_nil(calls.build_trace[6])
        assert.same({ "ok", worker_caps, "m", "w", "t", "p", "W" },
            reply("build_trace", "wasm", "id", "factory", "loader", "storage", "vfs", "sql", "worker", "sqlite", "threads", "T"))
        assert.same({ vfs = "vfs", sql = "sql", worker = "worker", sqlite = "sqlite" }, calls.build_trace[5])
        assert.equal("T", calls.build_trace[6])
        assert.same({ "ok", worker_caps, "m", "w", "t", "p", "W" },
            reply("build_trace", "wasm", "id", "factory", "loader", "storage", "vfs", "sql", "worker", "sqlite",
                "process", "P", "threads", "T", "map", "M"))
        assert.same({ vfs = "vfs", sql = "sql", worker = "worker", sqlite = "sqlite", process = "P" }, calls.build_trace[5])
        assert.equal("T", calls.build_trace[6])
        assert.equal("M", calls.build_trace[7])
        assert.same({ "error", 'unknown build_trace section "vfs"' },
            reply("build_trace", "wasm", "id", "factory", "loader", "vfs", "T"))
        assert.same({ "error", "incomplete browser process source" },
            reply("build_trace", "wasm", "id", "factory", "loader", "process"))
        assert.same({ "error", "duplicate browser process source" },
            reply("build_trace", "wasm", "id", "factory", "loader", "process", "A", "process", "B"))
        assert.same({ "error", "incomplete browser thread source" },
            reply("build_trace", "wasm", "id", "factory", "loader", "threads"))
        assert.same({ "error", "duplicate browser thread source" },
            reply("build_trace", "wasm", "id", "factory", "loader", "threads", "A", "threads", "B"))
        assert.same({ "error", "incomplete precomputed source map" },
            reply("build_trace", "wasm", "id", "factory", "loader", "map"))
        assert.same({ "error", "duplicate precomputed source map" },
            reply("build_trace", "wasm", "id", "factory", "loader", "map", "A", "map", "B"))
        assert.same({ "error", "incomplete browser storage sources" },
            reply("build_trace", "wasm", "id", "factory", "loader", "storage", "vfs", "sql", "worker", "sqlite",
                "storage", "vfs", "sql", "worker", "sqlite"))
        results.check = { { line = 1.5 } }
        assert.same({ "error", "cannot encode number as JSON" }, reply("check", "main.titan", "x"))
        results.check = function() error({ "not a string" }) end
        local failed = reply("check", "main.titan", "x")
        assert.equal("error", failed[1])
        assert.matches("stack traceback", failed[2])
        assert.same({ "error", "unknown playground operation nope" }, reply("nope"))
        assert.same({ "error", "malformed project files" }, reply("check", "main.titan"))
        assert.same({ "error", "malformed project files" }, reply("check", "main.titan", "x", "main.titan", "y"))
        assert.same({ "error", "malformed titanc request" }, unframe(handler(frame("check") .. "!")))
        assert.equal("error", unframe(handler(string.pack("<I4", 2) .. string.pack("<s4", "check")))[1])
    end)

    -- titanc.wasm is a POSIX (WASI) host whose in-memory tree is rooted at
    -- `/`; a Windows host models it with the POSIX lexical path rules.
    it("refuses incomplete assets and images that are not optimized Wasm", function()
        browser_fixtures.with_posix_host(function()
            assert.has_error(function() playground.open(nil) end)
            assert.has_error(function() playground.open({ analysis_target = "", catalog = "" }) end)
            local service, err = playground.open({ analysis_target = "x", absent_modules = "", catalog = "y" })
            assert.is_nil(service)
            assert.matches("target 'browser' needs a matching browser SDK", err)
            local image, trace_error = playground.build_trace("not wasm", string.rep("0", 64), "", "")
            assert.is_nil(image)
            assert.is_string(trace_error)
        end)
    end)
end)

describe("titanc --no-source-records", function()
    local ROOT = assert(lfs.currentdir())

    local function titanc(directory, arguments)
        local argv = { "env", "-u", "MAKEFLAGS", "TITAN_ROOT=" .. PREFIX, "TITAN_EXTRA_CPPFLAGS=",
            "TITAN_EXTRA_CFLAGS=", "TITAN_EXTRA_LDFLAGS=", path.join(PREFIX, "bin/lua"), "-e",
            "package.path = " .. string.format("%q", ROOT .. "/?.lua;" .. ROOT .. "/?/init.lua;") ..
                " .. package.path", ROOT .. "/titanc", "-q" }
        for _, argument in ipairs(arguments) do argv[#argv + 1] = argument end
        return run(argv, directory)
    end

    it("links objects whose records travel only through the coordinator", function()
        if platform.windows then pending("exercised on POSIX native targets"); return end
        local workspace = temporary.name(); assert(os.remove(workspace)); files.mkdir(workspace)
        files.write(path.join(workspace, "app.titan"), 'local util = import "util"\n' ..
            'function main(args: {string}): integer\n  if util.twice(21) == 42 then return 0 end\n  return 1\nend\n')
        files.write(path.join(workspace, "util.titan"), "function twice(x: integer): integer\n  return 2 * x\nend\n")
        local ok, output = titanc(workspace, { "--no-source-records", "-j2", "-o", "out", "app" })
        assert.is_true(ok, output)
        ok, output = run({ path.join(workspace, "out/app") })
        assert.is_true(ok, output)
        for _, name in ipairs({ "app", "util" }) do
            local object = read(path.join(workspace, "out/" .. name .. ".o"))
            assert.is_nil((staticmetadata.read_object_section(object, name, { elf = ".titan.source",
                coff = ".titan.source", wasm = ".titan.source", macho_segment = "__TEXT",
                macho_section = "__titansrc" }, #object)))
            assert.is_nil(read(path.join(workspace, "out/" .. name .. ".c")):find("titan_source", 1, true))
        end
        for _, conflicting in ipairs({ "--incremental", "-c" }) do
            ok, output = titanc(workspace, { "--no-source-records", conflicting, "-o", "out", "app" })
            assert.is_false(ok)
            assert.matches("%-%-no%-source%-records cannot be combined", output)
        end
        files.remove(workspace)
    end)
end)

-- Issue #450 on the browser target: a co-compiled source module's private
-- header-typed storage stays out of its ordinary importers' C.
describe("titanc --target browser -c nominal layouts", function()
    local ROOT = assert(lfs.currentdir())

    it("emits a source module's private native layout only into its source importers", function()
        local info, why = toolchain.require({ sdk = true }); if not info then pending(why); return end
        local workspace = temporary.name(); assert(os.remove(workspace)); files.mkdir(workspace)
        local header = path.join(workspace, "opaque.h")
        files.write(header, "typedef struct my_handle my_handle;\ntypedef struct priv_state { int x; } priv_state;\n")
        files.write(path.join(workspace, "pkg/a.titan"), string.format("foreign import %q\n", header) ..
            "record Handle\n  const width: integer\n  local const raw: foreign *my_handle\n" ..
            "  local const state: foreign priv_state\nend\n\nfunction make(width: integer): Handle\n" ..
            "  return Handle(width, nil, foreign priv_state.new())\nend\n")
        files.write(path.join(workspace, "pkg/b.titan"), 'local a = import "pkg.a"\n\n' ..
            "function seven(): integer\n  return a.make(7).width\nend\n")
        files.write(path.join(workspace, "pkg/c.titan"), 'local a = import "pkg.a.titan"\n\n' ..
            "function state_of(h: a.Handle): integer\n  return h.state.x as integer\nend\n")
        local out = path.join(workspace, "out")
        local result = process.capture({ path.join(PREFIX, "bin/lua" .. (platform.windows and ".exe" or "")),
            "-E", "-e", "package.path = " .. string.format("%q", ROOT .. "/?.lua;" .. ROOT .. "/?/init.lua;") ..
                " .. package.path", ROOT .. "/titanc", "-q", "--target", "browser", "-c", "--tree", workspace,
            "-o", out, "pkg.b", "pkg.c" }, { stderr_to_stdout = true, env = { TITAN_ROOT = PREFIX,
            TITAN_TARGET = false, TITAN_EXTRA_CPPFLAGS = "", TITAN_EXTRA_CFLAGS = "", TITAN_EXTRA_LDFLAGS = "" } })
        local b = result.ok and read(path.join(out, "pkg/b.c"))
        local c = result.ok and read(path.join(out, "pkg/c.c"))
        files.remove(workspace)
        assert.is_true(result.ok, result.output or result.diagnostic)
        assert.truthy(b:find("} _titan_nominal_pkg_2ea_2eHandle_public_payload;", 1, true))
        for _, private in ipairs({ "_titan_nominal_pkg_2ea_2eHandle_payload", "my_handle", "priv_state" }) do
            assert.is_nil(b:find(private, 1, true), private)
        end
        assert.truthy(c:find("} _titan_nominal_pkg_2ea_2eHandle_payload;", 1, true))
    end)
end)

describe("make playground-sdk directory ownership", function()
    local ROOT = assert(lfs.currentdir())

    -- The recipe refuses before it reads the SDK, so no browser SDK is needed.
    local function playground_sdk(build, out)
        return run({ "env", "PREFIX=" .. PREFIX, "TITAN_INSTALL_TREE=", path.join(PREFIX, "bin/lua"), "-E",
            path.join(ROOT, "scripts/playground_sdk.lua"), build, out, ROOT, "--runtime-source", "unused.c",
            "--lpeglabel-source", "unused.c", "titan.json" }, ROOT)
    end

    it("refuses directories it does not own before writing or removing anything", function()
        if platform.windows then pending("the recipe is POSIX make only"); return end
        -- Under the checkout's output tree, which lies outside every prefix.
        local scratch = temporary.name(); assert(os.remove(scratch))
        local workspace = path.join(ROOT, "out", path.basename(scratch)); files.mkdir(workspace)
        local foreign = path.join(workspace, "foreign")
        files.write(path.join(foreign, "provider/src/keep.txt"), "user data")
        local fresh_out = path.join(workspace, "out")
        local ok, output = playground_sdk(foreign, fresh_out)
        assert.is_false(ok)
        assert.matches("holds files playground%-sdk did not create", output)
        assert.equal("user data", read(path.join(foreign, "provider/src/keep.txt")))

        local inside_sources = path.join(ROOT, "titan/.playground-build-" .. tostring(os.time()))
        ok, output = playground_sdk(inside_sources, fresh_out)
        assert.is_false(ok)
        assert.matches("overlaps the library sources", output)
        assert.is_nil((strategy:stat(inside_sources)))

        local installed = driver.installed_paths(PREFIX, "browser").titan_bin
        ok, output = playground_sdk(path.join(workspace, "build"), installed)
        assert.is_false(ok)
        assert.matches("overlaps the installation", output)

        ok, output = playground_sdk(path.join(workspace, "same"), path.join(workspace, "same/bundle"))
        assert.is_false(ok)
        assert.matches("overlap", output)

        -- Bundle file names alone prove nothing: only the bundle marker does.
        local licensed = path.join(workspace, "licensed")
        files.write(path.join(licensed, "LICENSE"), "the user's own license")
        ok, output = playground_sdk(path.join(workspace, "build"), licensed)
        assert.is_false(ok)
        assert.matches("is not empty and is not an earlier playground bundle", output)
        assert.equal("the user's own license", read(path.join(licensed, "LICENSE")))

        local unrelated = path.join(workspace, "unrelated")
        files.write(path.join(unrelated, "notes.txt"), "user notes")
        files.write(path.join(unrelated, ".playground-bundle"), "")
        local linked = path.join(workspace, "linked")
        assert(lfs.link(unrelated, linked, true))
        ok, output = playground_sdk(path.join(workspace, "build"), linked)
        assert.is_false(ok)
        assert.matches("is a symbolic link", output)

        local marked = path.join(workspace, "marked")
        files.write(path.join(marked, ".playground-bundle"), "")
        files.write(path.join(marked, "titanc.wasm"), "old bundle")
        files.write(path.join(marked, "notes.txt"), "user notes")
        ok, output = playground_sdk(path.join(workspace, "build"), marked)
        assert.is_false(ok)
        assert.matches("holds 'notes.txt', which is not a bundle file", output)
        assert.equal("user notes", read(path.join(marked, "notes.txt")))
        assert.equal("old bundle", read(path.join(marked, "titanc.wasm")))
        assert.equal("user notes", read(path.join(unrelated, "notes.txt")))
        -- Legacy titan.a inside a marked directory cannot bypass unowned files
        -- or symlink checks, and is never trusted without .playground-bundle.
        local legacy_unmarked = path.join(workspace, "legacy-unmarked")
        files.write(path.join(legacy_unmarked, "titan.a"), "legacy")
        ok, output = playground_sdk(path.join(workspace, "build"), legacy_unmarked)
        assert.is_false(ok)
        assert.matches("is not empty and is not an earlier playground bundle", output)
        assert.equal("legacy", read(path.join(legacy_unmarked, "titan.a")))

        local legacy_symlink = path.join(workspace, "legacy-symlink")
        files.write(path.join(legacy_symlink, ".playground-bundle"), "")
        assert(lfs.link(path.join(legacy_unmarked, "titan.a"), path.join(legacy_symlink, "titan.a"), true))
        ok, output = playground_sdk(path.join(workspace, "build"), legacy_symlink)
        assert.is_false(ok)
        assert.matches("holds 'titan.a', which is not a bundle file", output)

        local legacy_mixed = path.join(workspace, "legacy-mixed")
        files.write(path.join(legacy_mixed, ".playground-bundle"), "")
        files.write(path.join(legacy_mixed, "titan.a"), "legacy")
        files.write(path.join(legacy_mixed, "notes.txt"), "user notes")
        ok, output = playground_sdk(path.join(workspace, "build"), legacy_mixed)
        assert.is_false(ok)
        assert.matches("holds 'notes.txt', which is not a bundle file", output)
        assert.equal("legacy", read(path.join(legacy_mixed, "titan.a")))
        -- A reused marked build directory containing a symlink (such as a
        -- planted provider/titan.a.gz) or a symlinked build directory must be
        -- refused before touching any file so foreign targets stay untouched.
        local foreign_target = path.join(workspace, "foreign-secret.txt")
        files.write(foreign_target, "must stay untouched")
        local poisoned_build = path.join(workspace, "poisoned-build")
        files.write(path.join(poisoned_build, ".playground-build"), "")
        files.mkdir(path.join(poisoned_build, "provider"))
        assert(lfs.link(foreign_target, path.join(poisoned_build, "provider/titan.a.gz"), true))
        ok, output = playground_sdk(poisoned_build, fresh_out)
        assert.is_false(ok)
        assert.matches("contains symbolic link", output)
        assert.equal("must stay untouched", read(foreign_target))
        assert.is_nil((strategy:stat(fresh_out)))

        local linked_build = path.join(workspace, "linked-build")
        local marked_build = path.join(workspace, "marked-build")
        files.write(path.join(marked_build, ".playground-build"), "")
        assert(lfs.link(marked_build, linked_build, true))
        ok, output = playground_sdk(linked_build, fresh_out)
        assert.is_false(ok)
        assert.matches("is a symbolic link", output)
        assert.equal("must stay untouched", read(foreign_target))
        -- Reserved provider staging file (.titan.a.gz.stage): never trusted in
        -- an unmarked output, never accepted as a symlink or beside unowned
        -- files, and arbitrary *.tmp files remain refused.
        local stage_unmarked = path.join(workspace, "stage-unmarked")
        files.write(path.join(stage_unmarked, ".titan.a.gz.stage"), "partial")
        ok, output = playground_sdk(path.join(workspace, "build"), stage_unmarked)
        assert.is_false(ok)
        assert.matches("is not empty and is not an earlier playground bundle", output)
        assert.equal("partial", read(path.join(stage_unmarked, ".titan.a.gz.stage")))

        local stage_symlink = path.join(workspace, "stage-symlink")
        files.write(path.join(stage_symlink, ".playground-bundle"), "")
        assert(lfs.link(foreign_target, path.join(stage_symlink, ".titan.a.gz.stage"), true))
        ok, output = playground_sdk(path.join(workspace, "build"), stage_symlink)
        assert.is_false(ok)
        assert.matches("holds '%.titan%.a%.gz%.stage', which is not a bundle file", output)
        assert.equal("must stay untouched", read(foreign_target))

        local arbitrary_tmp = path.join(workspace, "arbitrary-tmp")
        files.write(path.join(arbitrary_tmp, ".playground-bundle"), "")
        files.write(path.join(arbitrary_tmp, ".titan.a.gz.1234.tmp"), "stray")
        ok, output = playground_sdk(path.join(workspace, "build"), arbitrary_tmp)
        assert.is_false(ok)
        assert.matches("holds '%.titan%.a%.gz%.1234%.tmp', which is not a bundle file", output)

        local stage_mixed = path.join(workspace, "stage-mixed")
        files.write(path.join(stage_mixed, ".playground-bundle"), "")
        files.write(path.join(stage_mixed, ".titan.a.gz.stage"), "partial")
        files.write(path.join(stage_mixed, "notes.txt"), "user notes")
        ok, output = playground_sdk(path.join(workspace, "build"), stage_mixed)
        assert.is_false(ok)
        assert.matches("holds 'notes.txt', which is not a bundle file", output)
        assert.equal("partial", read(path.join(stage_mixed, ".titan.a.gz.stage")))

        -- A marked output left with both a regular .titan.a.gz.stage and legacy
        -- titan.a from an interrupted migration passes preflight, reclaims the
        -- stale stage, and preserves legacy titan.a if the retry fails before
        -- publishing titan.a.gz.
        if toolchain.require({ sdk = true }) then
            local recover_build = path.join(workspace, "recover-build")
            local recover_out = path.join(workspace, "recover-out")
            files.write(path.join(recover_out, ".playground-bundle"), "")
            files.write(path.join(recover_out, "titan.a"), "legacy provider")
            files.write(path.join(recover_out, ".titan.a.gz.stage"), "interrupted bytes")
            ok, output = playground_sdk(recover_build, recover_out)
            assert.is_false(ok)
            assert.matches("compiling the runtime failed", output)
            assert.is_nil((strategy:lstat(path.join(recover_out, ".titan.a.gz.stage"))))
            assert.equal("legacy provider", read(path.join(recover_out, "titan.a")))
        end
        assert.is_nil((strategy:stat(path.join(workspace, "build"))))
        assert.is_nil((strategy:stat(fresh_out)))
        files.remove(workspace)
    end)

    it("refuses overlapping or symlinked --provider inputs and parses platform --print-c-objects", function()
        local helpers = assert(loadfile(path.join(ROOT, "scripts/playground_sdk.lua")))()
        -- Drive-letter, UNC, and POSIX absolute paths parse in order; wrong
        -- counts or non-object lines fail closed; within() handles both POSIX and Windows.
        assert.same({ "C:/work/.native/a.o", "D:\\work\\.native\\b.o", "/tmp/c.o" },
            assert(helpers.parse_printed_c_objects(
                "C:/work/.native/a.o\r\nD:\\work\\.native\\b.o\n/tmp/c.o\n", 3, "demo.a")))
        local parsed, err = helpers.parse_printed_c_objects("C:/work/.native/a.o\n", 2, "demo.a")
        assert.is_nil(parsed)
        assert.matches("expected 2 --print-c-objects path(s), got 1", err, 1, true)
        parsed, err = helpers.parse_printed_c_objects("relative/a.o\n", 1, "demo.a")
        assert.is_nil(parsed)
        assert.matches("unexpected --print-c-objects output", err, 1, true)
        assert.is_true(helpers.within("C:\\Work\\Out\\a", "c:/work/out", true))
        assert.is_false(helpers.within("C:\\Work\\Out2\\a", "c:/work/out", true))
        assert.is_true(helpers.within("/tmp/a/b", "/tmp/a", false))
        assert.is_false(helpers.within("/tmp/ab", "/tmp/a", false))
        if platform.windows then return end
        local workspace = temporary.name(); assert(os.remove(workspace)); files.mkdir(workspace)
        local function run_provider(build_root, out_root, bundle_root, tree_root, extra)
            local argv = { "env", "PREFIX=" .. PREFIX, "TITAN_INSTALL_TREE=" .. PREFIX,
                path.join(PREFIX, "bin/lua"), path.join(ROOT, "scripts/playground_sdk.lua"),
                build_root, out_root, ROOT, "--provider", bundle_root, "demo.a", tree_root }
            for _, arg in ipairs(extra or {}) do argv[#argv + 1] = arg end
            argv[#argv + 1] = "demo"
            return run(argv, ROOT)
        end
        local bundle = path.join(workspace, "bundle")
        files.write(path.join(bundle, ".playground-bundle"), "")
        local tree = path.join(workspace, "project")
        files.write(path.join(tree, "demo.titan"), "function answer(): integer return 42 end\n")
        local fresh_out = path.join(workspace, "out")
        -- Build dir inside PROVIDER_TREE must fail before copying or mutating.
        local ok, output = run_provider(path.join(tree, "build"), fresh_out, bundle, tree)
        assert.is_false(ok)
        assert.matches("overlaps the provider source tree", output, 1, true)
        assert.equal("function answer(): integer return 42 end\n", read(path.join(tree, "demo.titan")))
        -- PROVIDER_TREE inside a previously marked build dir must fail before removal.
        local marked_build = path.join(workspace, "marked-build")
        files.write(path.join(marked_build, ".playground-build"), "")
        local nested_tree = path.join(marked_build, "providers/demo")
        files.write(path.join(nested_tree, "demo.titan"), "keep me\n")
        ok, output = run_provider(marked_build, fresh_out, bundle, nested_tree)
        assert.is_false(ok)
        assert.matches("overlaps the provider source tree", output, 1, true)
        assert.equal("keep me\n", read(path.join(nested_tree, "demo.titan")))
        -- Output overlapping the input bundle or dependency path fails closed.
        ok, output = run_provider(path.join(workspace, "b1"), bundle, bundle, tree)
        assert.is_false(ok)
        assert.matches("overlaps the input playground bundle", output, 1, true)
        local dep_dir = path.join(workspace, "dep")
        files.mkdir(dep_dir)
        ok, output = run_provider(path.join(workspace, "b2"), dep_dir, bundle, tree, { "--provider-path", dep_dir })
        assert.is_false(ok)
        assert.matches("overlaps a dependency provider directory", output, 1, true)
        -- Symlink cycle inside PROVIDER_TREE is refused before any write.
        local cyc_tree = path.join(workspace, "cyc")
        files.write(path.join(cyc_tree, "demo.titan"), "function f(): integer return 1 end\n")
        assert(lfs.link(cyc_tree, path.join(cyc_tree, "loop"), true))
        ok, output = run_provider(path.join(workspace, "b3"), fresh_out, bundle, cyc_tree)
        assert.is_false(ok)
        assert.matches("contains symbolic link", output, 1, true)
        assert.equal("function f(): integer return 1 end\n", read(path.join(cyc_tree, "demo.titan")))
        assert.is_nil((strategy:stat(fresh_out)))
        -- Ancestor symlink followed by `..` resolves physically before overlap checks.
        local real_root = path.join(workspace, "real_root")
        local real_sub = path.join(real_root, "sub")
        files.write(path.join(real_root, "demo.titan"), "function f(): integer return 1 end\n")
        files.mkdir(real_sub)
        local link_sub = path.join(workspace, "link_sub")
        assert(lfs.link(real_sub, link_sub, true))
        ok, output = run_provider(path.join(real_root, "build"), fresh_out, bundle, link_sub .. "/..")
        assert.is_false(ok)
        assert.matches("overlaps the provider source tree", output, 1, true)
        assert.equal("function f(): integer return 1 end\n", read(path.join(real_root, "demo.titan")))
        files.remove(workspace)
    end)
end)
