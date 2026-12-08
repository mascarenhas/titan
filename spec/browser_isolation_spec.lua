local assert = require "luassert"
local compiler_io = require "titan-compiler.io"
local incremental = require "titan-compiler.incremental"
local certificate = require "titan-compiler.linkcertificate"
local types = require "titan-compiler.types"
local browser_target = require "titan-compiler.browsertarget"
local fixtures = require "spec.support.browser_fixtures"
local files = require "spec.fixtures.target_selection.support"
local temporary = require "spec.support.temporary"
local platform = require "titan-compiler.platform"
local build = require "titan-compiler.build"
local lfs = require "lfs"
local path = require "titan-compiler.path"
local installed_prefix = require "spec.support.installed_prefix"
local checker_support = require "spec.support.browser_toolchain"
local graphcodec = require "titan-compiler.graphcodec"
local sha256 = require "titan-compiler.sha256"
local completion = require "titan-compiler.completion"

local function fresh_driver()
    local saved = package.loaded["titan-compiler.driver"]
    package.loaded["titan-compiler.driver"] = nil
    local ok, subject = pcall(require, "titan-compiler.driver")
    package.loaded["titan-compiler.driver"] = saved
    assert.is_true(ok, subject)
    return subject
end

local function descriptor(root, changed)
    -- The build profile is descriptor data: switching it is a real identity
    -- change, not a mutated flag list the validator would now refuse.
    local data = fixtures.descriptor(root, changed and { build_profile = "production" } or nil)
    return assert(browser_target.import(data))
end

local function loaded(loader, name)
    local ok, modtype, errors = loader(name)
    assert.is_true(ok, modtype)
    assert.equal(0, #errors, table.concat(errors, "\n"))
    return modtype
end

describe("published browser analysis target", function()
    local strategy = compiler_io.new_sync()
    local subject, root, contexts, saved_registry
    local installed = installed_prefix.active()

    before_each(function()
        root = temporary.name()
        assert(os.remove(root))
        files.mkdir(root)
        contexts, saved_registry = {}, types.registry
        subject = fresh_driver()
        subject.TITAN_SOURCE_PATH = root
        subject.TITAN_BIN_PATH = root
    end)

    after_each(function()
        for _, context in ipairs(contexts) do assert(subject.close_resolver_context(context)) end
        types.registry = saved_registry
        files.remove(root)
    end)

    local function new_context(options)
        local context = subject.new_resolver_context(options)
        contexts[#contexts + 1] = context
        return context
    end

    local function semantic_pack(name)
        local source = subject.installed_paths(installed, "browser").titan_bin
        if not strategy:stat(path.join(source, "analysis-target")) then return nil end
        local prefix = path.join(root, name)
        local directory = subject.installed_paths(prefix, "browser").titan_bin
        files.mkdir(directory)
        for _, leaf in ipairs({ "analysis-target", "titan.a", "absent-modules" }) do
            files.write(path.join(directory, leaf), files.read(path.join(source, leaf)))
        end
        return prefix, directory
    end

    it("isolates semantic caches of handles that differ only in one provider's catalog", function()
        local prefix = semantic_pack("provider SDK")
        local toolchain = checker_support.require({ sdk = true })
        if not prefix or not toolchain then pending("requires the browser toolchain and SDK"); return end
        local sdk = assert(subject.browser_analysis_target(prefix))
        local context = new_context({ target = "browser" })
        local descriptor_data = assert(subject.context_target_descriptor(context))
        -- One provider name, two builds whose interfaces differ.
        local function provider(label, body)
            local tree = path.join(root, label)
            files.write(path.join(tree, "zi.titan"), body)
            local result = strategy:run({ "env", "-u", "MAKEFLAGS", "TITAN_ROOT=" .. installed,
                "TITAN_EXTRA_CPPFLAGS=", "TITAN_EXTRA_CFLAGS=", "TITAN_EXTRA_LDFLAGS=", "TITAN_PATH_0_6=.",
                "TITAN_PATH=", path.join(installed, "bin/titanc"), "-q", "-c", "--target", "browser",
                "--output", path.join(tree, "out"), "--tree", tree, "zi" }, { stderr_to_stdout = true })
            assert.is_true(result.ok, result.output)
            local object = path.join(tree, "out/zi.o")
            local archive = path.join(tree, "zi.a")
            assert(subject.build_static_archive(archive, { { path = "zi.o",
                object = assert(require("titan-compiler.staticmetadata").classify_object(
                    files.read(object), object, descriptor_data.fingerprint)) } },
                nil, descriptor_data.fingerprint, false, nil, context))
            local catalog = assert(subject.browser_provider_catalog(sdk, "zi.a", files.read(archive),
                { members = { sha256.hex(files.read(object)) } }))
            return { lock = assert(subject.browser_provider_lock(sdk, catalog)), catalog = catalog }
        end
        local numeric = provider("numeric", "function value(): integer\n  return 1\nend\n")
        local textual = provider("textual", 'function value(): string\n  return "one"\nend\n')
        assert.not_equal(numeric.lock.archive_sha256, textual.lock.archive_sha256)
        local first = assert(subject.browser_analysis_target(prefix, { providers = { numeric } }))
        local second = assert(subject.browser_analysis_target(prefix, { providers = { textual } }))
        assert.not_equal(first.identity, second.identity)
        assert.not_equal(sdk.identity, first.identity)
        local app = path.join(root, "app.titan")
        files.write(app, 'local zi = import "zi"\nfunction answer(): integer\n  return zi.value()\nend\n')
        local function check(handle)
            subject.imported, types.registry = {}, {}
            local analysis = new_context({ target = "browser", analysis_only = true,
                browser_analysis_target = handle })
            local loader = subject.defaultloader({}, { context = analysis, source_roots = { app = true } })
            local ok, errors = require("titan-compiler.checker").checkimport("app", loader)
            assert.truthy(ok, tostring(errors))
            return errors
        end
        -- The cached interface of one provider set never answers for the other.
        for _ = 1, 2 do
            assert.equal(0, #check(first))
            local errors = check(second)
            assert.equal(1, #errors)
            assert.truthy(errors[1]:find("expected integer but found string", 1, true), errors[1])
        end
    end)

    it("completes browser modules and members before the first saved browser import", function()
        local prefix = semantic_pack("completion SDK")
        if not prefix then pending("requires published browser SDK semantic assets"); return end
        local offline = setmetatable({
            run = function() error({ unexpected = "completion started a process" }) end,
        }, { __index = strategy })
        local target = assert(subject.browser_analysis_target(prefix, { io = offline }))
        local function context(request)
            return new_context({ target = "browser", analysis_only = true,
                browser_analysis_target = target, io = offline, transient_caches = true,
                completion_closed_world = request ~= nil, completion = request })
        end
        local saved = context()
        local filename = path.join(root, "app.titan")
        files.write(filename, "function main(): integer return 0 end\n")
        loaded(subject.defaultloader({}, { context = saved, source_roots = { app = true } }), "app")
        assert(subject.finalize_resolver_context(saved))
        assert.is_nil(subject.imported["titan.browser"])
        local catalog = subject.completion_binary_catalog(saved)
        local import = assert(completion.prepare(filename, 'local b = import ""', #'local b = import "'))
        assert.equal("import", import.kind)
        assert.equal(target.provider_file, catalog["titan.browser"].filename)
        assert.equal("static", catalog["titan.browser"].kind)
        assert.is_nil(catalog["titan.net"])
        assert.is_nil(subject.imported["titan.browser"])

        -- Each private check rehydrates only its captured catalog, not the
        -- saved resolver's nominal/import state or current provider files.
        assert(os.remove(target.provider_file))
        subject.imported, types.registry = {}, {}
        local start = 'local b = import "browser"\nfunction main() local x = b.'
        local prepared = assert(completion.prepare(filename, start .. " end", #start))
        local private = context(prepared.request)
        local loader = subject.defaultloader({}, {
            context = private, cached_binary_interfaces = catalog, source_roots = { app = true },
            source_overrides = { app = {
                kind = "generated", main = filename, files = { filename },
                contents = { [filename] = prepared.text },
            } },
        })
        local ok, modtype = loader("app")
        assert.is_true(ok, tostring(modtype))
        local signatures = {}
        for _, row in ipairs(assert(subject.imported.app.completion).candidates) do
            signatures[row.name] = row.detail
        end
        assert.truthy(signatures.binding and signatures.binding:find("BrowserHandle", 1, true))

        subject.imported, types.registry = {}, {}
        local overlap = context()
        subject.defaultloader({}, { context = overlap, known_source_modules = { ["titan.gc"] = true } })
        assert(subject.finalize_resolver_context(overlap))
        assert.is_nil(subject.completion_binary_catalog(overlap)["titan.browser"])
    end)

    it("checks browser source and real archive interfaces on a relocated pack with all subprocesses forbidden", function()
        local prefix, directory = semantic_pack("other SDK")
        if not prefix then pending("requires published browser SDK semantic assets"); return end
        local offline = setmetatable({}, { __index = strategy })
        local unexpected = {}
        function offline:run(argv)
            unexpected[#unexpected + 1] = table.concat(argv, " ")
            error({ unexpected_process = unexpected[#unexpected] })
        end
        function offline:executable() return false end
        function offline:stat(filename)
            -- Windows selects an exact .exe by stat before launching it;
            -- unlike POSIX it does not consult the executable capability.
            if platform.windows and path.basename(filename):lower() == "clang.exe" then return nil end
            return strategy:stat(filename)
        end
        local original = assert(subject.browser_analysis_target(installed, { io = offline }))
        local selected = assert(subject.browser_analysis_target(prefix, { io = offline }))
        assert.equal(original.identity, selected.identity)
        assert.equal(assert(strategy:realpath(path.join(directory, "titan.a"))), selected.provider_file)
        assert.has_error(function() selected.identity = "native" end)
        for _, bad in ipairs({
            { target = "linux", analysis_only = true, browser_analysis_target = selected },
            { target = "browser", browser_analysis_target = selected },
            { target = "browser", analysis_only = true, browser_analysis_target = {} },
        }) do
            assert.has_error(function() subject.new_resolver_context(bad) end)
        end
        local native = new_context({ target = "linux" })
        local old_registry = types.registry
        local browser = new_context({ target = "browser", analysis_only = true,
            browser_analysis_target = selected, io = offline, transient_caches = true,
            embedded_interface_provider = { must_not_be_used = true } })
        assert.not_equal(old_registry, types.registry)
        assert.has_error(function() subject.context_target(native) end)

        files.mkdir(path.join(root, "active"))
        files.write(path.join(root, "active/active.browser.titan"), [[
local browser = import "browser"
function handle(): browser.BrowserHandle
    return browser.binding("offline")
end
]])
        files.write(path.join(root, "active/first.titan"), "function first(): integer return 1 end\n")
        files.write(path.join(root, "active/first.native.titan"), "inactive")
        files.write(path.join(root, "active/last.browser.titan"), "function last(): integer return 2 end\n")
        files.write(path.join(root, "absent.titan"), 'local net = import "net"\n')
        files.write(path.join(root, "numeric.titan"),
            "function narrow(x: foreign long): integer return x end\n")
        files.write(path.join(root, "foreign_header.titan"), 'foreign import "stddef.h"\n')

        local source = assert(subject.resolve_source(browser, "active", root))
        local source_root = path.to_slash(root)
        assert.same({ source_root .. "/active/active.browser.titan", source_root .. "/active/first.titan",
            source_root .. "/active/last.browser.titan" }, source.files)
        local cache_identity = assert(subject.language_server_cache_identity({ context = browser }))
        local loader = subject.defaultloader({}, { context = browser,
            source_roots = { active = true, absent = true, numeric = true, foreign_header = true } })
        local active = loaded(loader, "active")
        assert.equal("titan.browser.BrowserHandle", active.members.handle.type.rettypes[1].fqtn)
        loaded(loader, "numeric")
        assert.equal(32, subject.get_target_profile(browser).integers.long.type.bits)
        assert.equal(selected.provider_file, subject.imported["titan.browser"].static_archive)
        local ok, _, diagnostics = loader("absent")
        assert.is_true(ok)
        assert.truthy(table.concat(diagnostics, "\n"):find(
            "module 'titan.net' is not available for target 'browser': requires native sockets", 1, true))
        assert(subject.finalize_resolver_context(browser))
        local catalog = subject.completion_binary_catalog(browser)
        assert.equal(selected.provider_file, catalog["titan.json"].filename)
        assert.is_nil(subject.imported["titan.json"])
        assert.is_nil(subject.browser_foreign_cache_identity({ context = browser }))
        assert.same({}, browser.browser_foreign_modules)

        local entry = subject.imported.active
        local allowed, err = subject.compile("active", entry.ast, entry.filename, {}, false, { context = browser })
        assert.is_nil(allowed)
        assert.truthy(err:find("analysis%-only"))
        allowed, err = subject.worker_configuration(browser)
        assert.is_nil(allowed)
        assert.truthy(err:find("cannot compile or link", 1, true))
        allowed, err = subject.compile_program("active", {}, nil, false, {}, nil, {}, nil, nil, { context = browser })
        assert.is_nil(allowed)
        assert.truthy(err:find("cannot compile or link", 1, true))

        ok, _, diagnostics = loader("foreign_header")
        assert.is_true(ok)
        assert.truthy(table.concat(diagnostics, "\n"):find("browser foreign C work needs wasi-sdk 34", 1, true))
        assert.equal("browser-foreign-unavailable", subject.browser_foreign_cache_identity({ context = browser }))
        assert.same({ foreign_header = true }, browser.browser_foreign_modules)
        assert.equal(cache_identity, assert(subject.language_server_cache_identity({ context = browser })))
        assert.same({}, unexpected)

        local browser_registry, browser_imports = types.registry, subject.imported
        assert.truthy(browser_registry["titan.browser.BrowserHandle"])
        local other_browser = new_context({ target = "browser", analysis_only = true,
            browser_analysis_target = original, io = offline, transient_caches = true })
        assert.not_equal(browser_registry, types.registry)
        assert.not_equal(browser_imports, subject.imported)
        assert.is_nil(types.registry["titan.browser.BrowserHandle"])
        assert.has_error(function() subject.context_target(browser) end)
        assert.equal("browser", subject.context_target(other_browser))

        local native_again = new_context({ target = "linux" })
        assert.has_error(function() subject.context_target(browser) end)
        assert.equal("linux", subject.context_target(native_again))
        assert.is_nil(types.registry["titan.browser.BrowserHandle"])
    end)

    it("refuses build publication and execution without touching staging files", function()
        local prefix = semantic_pack("read-only SDK")
        if not prefix then pending("requires published browser SDK semantic assets"); return end
        local target = assert(subject.browser_analysis_target(prefix, { io = strategy }))
        local denied, calls = false, {}
        local io = setmetatable({}, { __index = strategy })
        for _, method in ipairs({ "lstat", "stat", "read_file", "write_file", "rename",
                "unlink", "mkdir", "rmdir", "run", "tmpname", "realpath" }) do
            io[method] = function(_, ...)
                if denied then calls[#calls + 1] = method end
                return strategy[method](strategy, ...)
            end
        end
        local context = new_context({ target = "browser", analysis_only = true,
            browser_analysis_target = target, io = io, transient_caches = true })
        local staged, public = path.join(root, "staged.o"), path.join(root, "public.o")
        files.write(staged, "incomplete staged object")
        files.write(public, "last published object")
        denied = true
        local message = "browser analysis context cannot compile or link"
        for _, action in ipairs({
            function()
                return subject.publish_staged_module(context, {
                    modname = "app", staged = { { role = "primary", from = staged, to = public } },
                })
            end,
            function() return subject.restore_source_object(context, "app", nil, nil) end,
            function() return subject.preflight_build_outputs(context, {}, {}) end,
            function()
                return subject.publish_provider_bundle(nil, staged, path.join(root, "lib.a"),
                    { context = context, archive_only = true })
            end,
            function()
                return subject.publish_provider_bundle(staged, staged, path.join(root, "lib.so"),
                    { context = context })
            end,
            function() return subject.browser_node_ready(context, { runner = "unused" }) end,
        }) do
            local result, diagnostic = action()
            assert.is_nil(result)
            assert.equal(message, diagnostic)
        end
        for _, flags in ipairs({ { incremental = true }, { plan_mode = true }, { worker_plan = {} } }) do
            flags.context = context
            local ok, diagnostic = pcall(subject.defaultloader, {}, flags)
            assert.is_false(ok)
            assert.truthy(diagnostic:find(message, 1, true), diagnostic)
        end
        assert.same({}, calls)
        denied = false
        assert.equal("incomplete staged object", files.read(staged))
        assert.equal("last published object", files.read(public))
        assert.is_nil(strategy:lstat(path.join(root, "lib.a")))
        assert.is_nil(strategy:lstat(path.join(root, "lib.so")))
    end)

    it("rejects mixed, missing, malformed and wrong-target semantic assets with their file names", function()
        local prefix, directory = semantic_pack("broken SDK")
        if not prefix then pending("requires published browser SDK semantic assets"); return end
        local analysis_file = path.join(directory, "analysis-target")
        local absent_file = path.join(directory, "absent-modules")
        local provider_file = path.join(directory, "titan.a")
        local analysis = files.read(analysis_file)
        local absent = files.read(absent_file)
        local function reject(filename, fragment)
            local handle, err = subject.browser_analysis_target(prefix)
            assert.is_nil(handle)
            assert.truthy(err:find(filename, 1, true), err)
            assert.truthy(err:find(fragment, 1, true), err)
        end
        files.write(analysis_file, analysis:sub(1, -2))
        reject("analysis-target", "matching browser SDK")
        files.write(analysis_file, analysis)
        files.write(absent_file, absent .. "titan.extra\tmixed publication\n")
        reject("absent-modules", "digest disagrees")
        files.write(absent_file, absent)
        assert(os.remove(provider_file))
        reject("titan.a", "missing file")
        -- Rebind the descriptor to actual non-Wasm bytes: the content hash
        -- alone must not allow a different object target into analysis.
        local native = files.read(path.join(installed, "lib/titan/0.6/libtitan.a"))
        files.write(provider_file, native)
        local data = assert(graphcodec.decode(analysis))
        local support = require "titan"
        data.provider_sha256 = sha256.hex_via(support._sha256_binary, native)
        files.write(analysis_file, assert(graphcodec.encode(data)))
        reject("titan.a", "does not match target format wasm")
    end)

    it("uses explicit foreign flags instead of errors from overridden ambient flags", function()
        local prefix = semantic_pack("flag SDK")
        if not prefix then pending("requires published browser SDK semantic assets"); return end
        local getenv = platform.getenv
        platform.getenv = function(name)
            if name == "TITAN_EXTRA_CPPFLAGS" or name == "TITAN_EXTRA_CFLAGS" then return '"' end
            return getenv(name)
        end
        local ok, isolated = pcall(fresh_driver)
        platform.getenv = getenv
        assert.is_true(ok, isolated)
        subject = isolated
        local target = assert(subject.browser_analysis_target(prefix, { io = strategy }))
        local function browser_context()
            return new_context({ target = "browser", analysis_only = true,
                browser_analysis_target = target, io = strategy })
        end
        local inherited = browser_context()
        assert.matches("TITAN_EXTRA_CPPFLAGS", inherited.browser_foreign_flags_error, 1, true)
        subject.EXTRA_CPPFLAGS = { "-DUSER_CPP=1" }
        local replaced_cpp = browser_context()
        assert.matches("TITAN_EXTRA_CFLAGS", replaced_cpp.browser_foreign_flags_error, 1, true)
        subject.EXTRA_CFLAGS = { "-DUSER_C=1" }
        local replaced = browser_context()
        assert.is_nil(replaced.browser_foreign_flags_error)
        assert.same({ "-DUSER_CPP=1", "-DUSER_C=1" }, replaced.browser_foreign_flags)
        subject.EXTRA_CPPFLAGS, subject.EXTRA_CFLAGS = nil, nil
        subject.apply_native_inputs({ compile_argv = { "-DUSER_NORMALIZED=1" } })
        local normalized = browser_context()
        assert.is_nil(normalized.browser_foreign_flags_error)
        assert.same({ "-DUSER_NORMALIZED=1" }, normalized.browser_foreign_flags)
        assert.is_not_nil(inherited.browser_foreign_flags_error)
    end)

    it("lazily checks real foreign headers from a pack with no browser Lua or runtime archive", function()
        local info, why = checker_support.require()
        if not info then pending(why); return end
        local prefix = semantic_pack("editor SDK")
        assert.is_string(prefix)
        local installed_paths = subject.installed_paths(installed)
        local editor_paths = subject.installed_paths(prefix)
        local function stage_lua_headers(destination)
            files.mkdir(destination)
            for _, name in ipairs(assert(strategy:list(installed_paths.lua_source))) do
                if name:sub(-2) == ".h" then
                    files.write(path.join(destination, name), files.read(path.join(installed_paths.lua_source, name)))
                end
            end
        end
        stage_lua_headers(editor_paths.lua_source)
        for _, name in ipairs(browser_target.SDK_HEADERS) do
            local filename = path.join(editor_paths.include, name)
            files.mkdir(path.dirname(filename))
            files.write(filename, files.read(path.join(installed_paths.include, name)))
        end
        assert.is_nil(strategy:stat(subject.installed_paths(prefix, "browser").liblua))
        local live = setmetatable({}, { __index = strategy })
        local calls = 0
        function live:run(argv, options)
            local envelope = browser_target.compiler_argv(info.tools)
            assert.same(envelope, { table.unpack(argv, 1, #envelope) })
            calls = calls + 1
            return strategy:run(argv, options)
        end
        local target = assert(subject.browser_analysis_target(prefix, { io = live }))
        local function context()
            return new_context({ target = "browser", analysis_only = true,
                browser_analysis_target = target, io = live, transient_caches = true })
        end
        local first = context()
        assert(subject.language_server_cache_identity({ context = first }))
        assert.equal(0, calls)
        files.write(path.join(root, "for_browser.h"), [[
#if !defined(__wasi__) || !defined(TITAN_TARGET_BROWSER) || __SIZEOF_POINTER__ != 4
#error browser-only header used with the wrong target
#endif
#include <titan/browser.h>
#include <titan/ffi.h>
typedef unsigned long test_browser_long;
]])
        files.write(path.join(root, "uses_header.titan"), [[
foreign import "for_browser.h"
function narrow(x: foreign test_browser_long): integer return x end
]])
        files.write(path.join(root, "uses_browser.titan"), 'local b = import "browser"\n')
        local function load_header(context)
            subject.imported.uses_header = nil
            local loader = subject.defaultloader({}, { context = context,
                source_roots = { uses_header = true } })
            return loader("uses_header")
        end
        loaded(subject.defaultloader({}, { context = first, source_roots = { uses_browser = true } }), "uses_browser")
        assert.same({}, first.browser_foreign_modules)
        local registry, imported = types.registry, subject.imported
        local owner = assert(registry["titan.browser.BrowserHandle"])
        local ok, _, errors = load_header(first)
        assert.is_true(ok)
        assert.equal(0, #errors, table.concat(errors, "\n"))
        assert.equal(registry, types.registry)
        assert.equal(imported, subject.imported)
        assert.equal(owner, types.registry["titan.browser.BrowserHandle"])
        assert.is_true(calls > 0)
        assert.same({ uses_header = true }, first.browser_foreign_modules)
        local identity = assert(subject.browser_foreign_cache_identity({ context = first }))
        local previous = calls
        assert.equal(identity, subject.browser_foreign_cache_identity({ context = first, validate = true }))
        assert.equal(previous, calls)
        local restored = context()
        assert.equal(identity, subject.browser_foreign_cache_identity({ context = restored, validate = true }))
        assert.same({}, restored.browser_foreign_modules)
        local restored_ok, _, restored_errors = load_header(restored)
        assert.is_true(restored_ok)
        assert.equal(0, #restored_errors, table.concat(restored_errors, "\n"))
        assert.same({ uses_header = true }, restored.browser_foreign_modules)
        local browser_paths = subject.installed_paths(prefix, "browser")
        local semantic = assert(browser_target.decode_analysis(first,
            files.read(path.join(browser_paths.titan_bin, "analysis-target"))))
        assert(browser_target.analysis_toolchain(context(), {
            target = semantic, paths = browser_paths, identity = target.identity,
        }, editor_paths.lua_source))

        local function rejects_header(pathname, message)
            local resolver = context()
            local checked, _, diagnostics = load_header(resolver)
            assert.is_true(checked)
            local text = table.concat(diagnostics, "\n")
            assert.truthy(path.to_slash(text):find(path.to_slash(pathname), 1, true), text)
            assert.truthy(text:find(message, 1, true), text)
            assert.equal("browser-foreign-unavailable",
                subject.browser_foreign_cache_identity({ context = resolver, validate = true }))
        end
        local browser_headers = subject.installed_paths(prefix, "browser").lua_source
        local packaged_header = path.join(editor_paths.lua_source, "luaconf.h")
        stage_lua_headers(browser_headers)
        files.write(path.join(browser_headers, "luaconf.h"), "wrong browser SDK header\n")
        rejects_header(browser_headers, "matching SDK Lua headers are required")
        files.remove(browser_headers)
        files.write(packaged_header, "wrong packaged Lua header\n")
        rejects_header(editor_paths.lua_source, "matching SDK Lua headers are required")
        files.remove(editor_paths.lua_source)
        rejects_header(editor_paths.lua_source, "matching SDK Lua headers are required")
        stage_lua_headers(editor_paths.lua_source)
        local browser_header = path.join(editor_paths.include, "titan/browser.h")
        local old_header = files.read(browser_header)
        assert(os.remove(browser_header))
        rejects_header(browser_header, "matching Titan SDK header is required")
        files.write(browser_header, old_header .. "\n/* changed SDK header */\n")
        assert.not_equal(identity, assert(subject.browser_foreign_cache_identity({ context = context(), validate = true })))
    end)
end)

-- Isolate descriptor verification (covered by its own specs) with a validated,
-- frozen fixture. Constructors, accessors and cache activation remain real.
describe("browser semantic cache isolation", function()
    local subject, root, contexts, saved_registry, saved_browser
    local provider_fixture, provider_images
    local function context(target, data, analysis_only)
        subject._browser_target = setmetatable({
            build = function() return data or descriptor(root) end,
        }, { __index = browser_target })
        local ctx = subject.new_resolver_context({ analysis_only = analysis_only ~= false, target = target,
            embedded_interface_provider = { provider_file = root .. "/semantic-host",
                entries = {}, target_profile = fixtures.profile_data() } })
        contexts[#contexts + 1] = ctx
        return ctx
    end
    before_each(function()
        root = temporary.name(); assert(os.remove(root)); files.mkdir(root)
        saved_registry, contexts = types.registry, {}
        types.registry = {}
        subject = fresh_driver()
        subject.TITAN_SOURCE_PATH = root
        saved_browser = subject._browser_target
    end)
    after_each(function()
        for _, ctx in ipairs(contexts) do assert(subject.close_resolver_context(ctx)) end
        subject._browser_target = saved_browser
        types.registry = saved_registry
        local owned_fixture, images = provider_fixture, provider_images
        provider_fixture, provider_images = nil, nil
        if owned_fixture then owned_fixture:close(images) end
        files.remove(root)
    end)

    local function stale_compilation(prepare)
        local native = context(nil, nil, false)
        files.write(root .. "/frozen.titan",
            "record Item\n value: integer\nend\nfunction answer(): integer return 1 end\n")
        loaded(subject.defaultloader({}, { context = native,
            source_roots = { frozen = true } }), "frozen")
        local entry = subject.imported.frozen
        assert.is_table(entry.ast._erased_registry)
        local request = { modname = "frozen", mod = entry,
            options = { context = native, c_parts = 1 } }
        local plans = prepare and assert(subject.plan_compile_requests({ request })) or nil
        files.write(root .. "/frozen.c", subject.GENERATED_C_MARKER .. "\n/* retained source */\n")
        files.write(root .. "/frozen.o", "retained object bytes")
        local retained, past = {}, os.time() - 120
        for _, suffix in ipairs({ ".c", ".o" }) do
            local filename = root .. "/frozen" .. suffix
            assert(lfs.touch(filename, past, past))
            retained[filename] = files.read(filename)
        end
        local browser = context("browser")
        files.write(root .. "/active.browser.titan", "record Active\n value: string\nend\n")
        loaded(subject.defaultloader({}, { context = browser,
            source_roots = { active = true } }), "active")
        local registry, imported = types.registry, subject.imported
        local owner, active = registry["active.Active"], imported.active
        local inventory = assert(browser.io:list(root))
        table.sort(inventory)
        local function unchanged()
            assert.equal(registry, types.registry)
            assert.equal(imported, subject.imported)
            assert.equal(owner, types.registry["active.Active"])
            assert.equal(active, subject.imported.active)
            assert.is_nil(native.source_modules.unrelated)
            for filename, bytes in pairs(retained) do
                assert.equal(bytes, files.read(filename))
                assert.equal(past, lfs.attributes(filename, "modification"))
            end
            local current = assert(browser.io:list(root))
            table.sort(current)
            assert.same(inventory, current)
            assert(subject.assert_target_context(browser))
        end
        local message = "compiler caches now belong to target " ..
            browser.target_descriptor.identity .. "; create a new context"
        return native, browser, entry, request, plans, unchanged, message
    end

    it("rejects stale native direct compilation before code generation can replace the browser registry", function()
        local native, _, entry, _, _, unchanged, message = stale_compilation(false)
        assert.has_error(function()
            subject.compile("frozen", entry.ast, entry.filename, {}, false, { context = native })
        end, message)
        unchanged()
        assert(subject.close_resolver_context(native))
    end)

    it("rejects stale batch requests and captured materializers before fast paths or output mutation", function()
        local native, browser, entry, request, plans, unchanged, message = stale_compilation(true)
        local compiled = {}
        for key, value in pairs(entry) do compiled[key] = value end
        compiled.compiled, compiled.compiled_objects = root .. "/frozen.o", { root .. "/frozen.o" }
        local warm = { modname = "frozen", mod = compiled, options = { context = native } }
        local current = { modname = "frozen", mod = entry, options = { context = browser } }
        for _, action in ipairs({
            function() subject.plan_compile_requests({ request }) end,
            function() subject.plan_compile_requests({ warm }) end,
            function() subject.compile_modules({ request }, 1) end,
            function() subject.compile_modules({ warm }, 1, false, {}) end,
            function() plans[1].materialize() end,
            function() subject.compile_modules({ current }, 1, false, plans) end,
        }) do
            assert.has_error(action, message)
            unchanged()
        end
    end)

    it("rejects stale invalidation, staging and borrowed semantic contexts before any work", function()
        local native, _, entry, _, _, unchanged, message = stale_compilation(false)
        for _, action in ipairs({
            function() subject.invalidate_source_object(native, "frozen", { main = entry.filename }) end,
            function() subject.cleanup_stale_staging(native, {}) end,
            function() subject.restat_c_header_dependencies({}, native) end,
            function() subject.restat_c_header_dependencies({}, { context = native }) end,
            function() subject.generated_compile_prefix(native) end,
            function() subject.shared_library_flags(native) end,
            function() subject.validate_generated_objects({}, fixtures.fingerprint(), {}, native) end,
            function() subject.resolve_external_modules({}, { unrelated = true }, native) end,
            function() subject.resolve_external_modules({}, { unrelated = true }, { context = native }) end,
            function() subject.language_server_cache_identity({ context = native }) end,
        }) do
            assert.has_error(action, message)
            unchanged()
        end
    end)

    it("rejects never-activated contexts but accepts nonsemantic file I/O options", function()
        local _, _, entry, _, _, unchanged = stale_compilation(false)
        local uninitialized = { io = compiler_io.new_sync(), _resolver_context = true }
        local request = { modname = "frozen", mod = entry, options = { context = uninitialized } }
        local compiled = { compiled = root .. "/frozen.o", compiled_objects = { root .. "/frozen.o" } }
        local warm = { modname = "frozen", mod = compiled, options = { context = uninitialized } }
        for _, action in ipairs({
            function() subject.compile("frozen", entry.ast, entry.filename, {}, false, request.options) end,
            function() subject.plan_compile_requests({ request }) end,
            function() subject.plan_compile_requests({ warm }) end,
            function() subject.compile_modules({ warm }, 1, false, {}) end,
            function() subject.invalidate_source_object(uninitialized, "frozen", { main = entry.filename }) end,
            function() subject.cleanup_stale_staging(uninitialized, {}) end,
            function() subject.restat_c_header_dependencies({}, uninitialized) end,
            function() subject.restat_c_header_dependencies({}, { context = uninitialized }) end,
            function() subject.resolve_external_modules({}, {}, uninitialized) end,
            function() subject.resolve_external_modules({}, {}, { context = uninitialized }) end,
        }) do
            assert.has_error(action, "compiler target context is not initialized")
            unchanged()
        end
        assert.has_error(function()
            subject.resolve_external_modules({}, {}, { io = compiler_io.new_sync() })
        end, "resolver options require an explicit context")
        assert.same({}, subject.restat_c_header_dependencies({}, { io = compiler_io.new_sync() }))
        unchanged()
    end)

    it("rejects a context that has never activated semantic caches", function()
        assert.has_error(function() subject.assert_target_context({ io = compiler_io.new_sync() }) end,
            "compiler target context is not initialized")
    end)

    it("requires explicit semantic contexts without changing the active browser owner", function()
        local _, _, _, _, _, unchanged = stale_compilation(false)
        for _, action in ipairs({
            function() subject.find_static_interface("", "unused") end,
            function() subject.find_dependency_interface("", "unused") end,
            function() subject.defaultloader({}, {}) end,
            function() subject.tableloader({}, {}, {}, {}) end,
            function() subject.finalize_resolver_context() end,
        }) do
            assert.has_error(action, "compiler target context is not initialized")
            unchanged()
        end
        assert.has_error(function() subject.initialize_platform() end,
            "platform initialization requires a resolver context")
        unchanged()
        assert.has_error(function() subject.configure_foreign_c() end,
            "foreign C configuration requires a resolver context")
        unchanged()
        assert.has_error(function() subject.resolve_external_modules({}, {}) end,
            "resolver options require an explicit context")
        unchanged()
    end)

    it("guards semantic contexts before Windows host observations", function()
        local native, _, _, _, _, unchanged, stale = stale_compilation(false)
        local uninitialized = { io = compiler_io.new_sync(), target = "browser", _resolver_context = true }
        local function rejected(action, message)
            local windows = platform.windows
            local ok, failure = pcall(function()
                platform.windows = true
                assert.has_error(action, message)
            end)
            platform.windows = windows
            if not ok then error(failure, 0) end
            unchanged()
        end
        for _, invalid in ipairs({ {}, { value = {} }, { value = false }, { value = "invalid" } }) do
            rejected(function() subject.initialize_platform(invalid.value) end,
                "platform initialization requires a resolver context")
            rejected(function() subject.configure_foreign_c(invalid.value) end,
                "foreign C configuration requires a resolver context")
        end
        for _, ctx in ipairs({ uninitialized, native }) do
            local message = ctx == native and stale or "compiler target context is not initialized"
            for _, action in ipairs({
                function() subject.initialize_platform(ctx) end,
                function() subject.configure_foreign_c(ctx) end,
                function() subject.find_static_interface("", "unused", ctx) end,
                function() subject.find_dependency_interface("", "unused", ctx) end,
                function() subject.defaultloader({}, { context = ctx }) end,
                function() subject.tableloader({}, {}, {}, { context = ctx }) end,
                function() subject.finalize_resolver_context(ctx) end,
                function() subject.resolve_external_modules({}, {}, ctx) end,
                function() subject.resolve_external_modules({}, {}, { context = ctx }) end,
                function() subject.restat_c_header_dependencies({}, ctx) end,
                function() subject.restat_c_header_dependencies({}, { context = ctx }) end,
                function() subject.generated_compile_prefix(ctx) end,
                function() subject.shared_library_flags(ctx) end,
                function() subject.validate_generated_objects({}, fixtures.fingerprint(), {}, ctx) end,
            }) do
                rejected(action, message)
            end
        end
        assert.is_nil(uninitialized._platform_initialized)
        assert.is_nil(uninitialized.uname)
        assert.is_nil(uninitialized.is_darwin)
    end)

    it("keeps contextless native flags and file verification nonactivating", function()
        local _, browser, _, _, _, unchanged = stale_compilation(false)
        subject.UNAME, subject.IS_DARWIN = nil, nil
        assert.is_table(assert(subject.generated_compile_prefix()))
        unchanged()
        subject.UNAME, subject.IS_DARWIN = nil, nil
        assert.is_table(assert(subject.shared_library_flags()))
        unchanged()
        assert.same({}, subject.restat_c_header_dependencies({}))
        unchanged()
        assert.is_true(subject.validate_generated_objects({}, fixtures.fingerprint()))
        unchanged()
        local valid, failure = subject.validate_generated_objects(
            { root .. "/frozen.o" }, fixtures.fingerprint())
        assert.is_nil(valid)
        assert.is_string(failure)
        unchanged()
        local cancellation = { kind = "simulated file cancellation" }
        local strategy = compiler_io.new_sync()
        function strategy:run() error(cancellation) end
        local saved_sync = compiler_io.new_sync
        compiler_io.new_sync = function() return strategy end
        -- A new driver has no shared native strategy yet. It uses only the
        -- injected I/O path and cannot activate its first semantic owner.
        local fresh = fresh_driver()
        local called, reason = pcall(fresh.shared_library_flags)
        compiler_io.new_sync = saved_sync
        if platform.windows then
            assert.is_true(called)
        else
            assert.is_false(called)
            assert.equal(cancellation, reason)
        end
        assert(subject.assert_target_context(browser))
        unchanged()
    end)

    it("adopts host-installed semantic tables on first activation in a fresh process", function()
        provider_fixture = files.new()
        files.write(provider_fixture.source .. "/first_owner.titan",
            "record Item\n value: integer\nend\n")
        local script = provider_fixture.root .. "/first-activation.lua"
        files.write(script, string.format([[
local driver = require "titan-compiler.driver"
local types = require "titan-compiler.types"
local imported, registry = {}, {}
driver.imported, types.registry = imported, registry
driver.TITAN_SOURCE_PATH = %q
local context = driver.new_resolver_context({ analysis_only = true })
assert(driver.imported == imported, "first activation replaced the host's import map")
assert(types.registry == registry, "first activation replaced the host's nominal registry")
local loader = driver.defaultloader({}, { context = context, source_roots = { first_owner = true } })
local ok, modtype, errors = loader("first_owner")
assert(ok, modtype)
assert(#errors == 0, table.concat(errors, "\n"))
assert(imported.first_owner and imported.first_owner.type == modtype,
    "checked module did not land in the host's installed import map")
assert(types.registry == registry and registry["first_owner.Item"],
    "checked nominal owner did not land in the host's installed registry")
assert(driver.close_loader(loader))
assert(driver.close_resolver_context(context))
]], provider_fixture.source))
        local init = string.format("package.path=%q..package.path; ",
            provider_fixture.frontend .. "/?.lua;" .. provider_fixture.frontend .. "/?/init.lua;") ..
            provider_fixture.collector:init_code()
        local result = provider_fixture:run({
            provider_fixture.prefix .. "/bin/lua" .. (platform.windows and ".exe" or ""),
            "-E", "-e", init, script,
        })
        assert.is_true(result.ok, result.output)
    end)

    it("rebinds the whole nominal closure, preserves same-target sharing, and never reactivates a stale context", function()
        local first = context()
        subject.imported.owner = { kind = "source" }
        types.registry["owner.Record"] = { native = true }
        local owner = subject.imported.owner
        local same = context()
        assert.equal(owner, subject.imported.owner)
        assert.is_true(types.registry["owner.Record"].native)
        assert(subject.assert_target_context(first))
        local browser = context("browser")
        assert.is_nil(subject.imported.owner)
        assert.is_nil(types.registry["owner.Record"])
        local message = "compiler caches now belong to target " .. browser.target_descriptor.identity .. "; create a new context"
        assert.has_error(function() subject.assert_target_context(first) end, message)
        assert.has_error(function() subject.activate_target_caches(same, subject.context_target(same)) end, message)
        assert(subject.assert_target_context(browser))
        local native = context()
        assert(subject.assert_target_context(native))
        assert.has_error(function() subject.assert_target_context(first) end,
            "compiler caches now belong to target " .. subject.context_target(native) .. "; create a new context")
    end)

    it("selects native, browser, then native source interfaces and a warm compiled native provider without manual clearing", function()
        provider_fixture = files.new()
        files.write(provider_fixture.source .. "/warm/provider.titan",
            "function answer(): integer return 42 end\n")
        provider_fixture:compiled({ "--jobs", "1", "--c-parts", "1", "warm.provider" })
        files.write(root .. "/choice.native.titan", "record Item\n native_value: integer\nend\n")
        files.write(root .. "/choice.browser.titan", "record Item\n browser_value: string\nend\n")
        files.write(root .. "/warm/provider.browser.titan", "function browser_only(): string return 'browser' end\n")
        local native_path = provider_fixture.output
        subject.TITAN_BIN_PATH = native_path
        local first = context()
        local native_loader = subject.defaultloader({}, { context = first, source_roots = { choice = true } })
        local native_type = loaded(native_loader, "choice")
        assert.equal(root .. "/choice.native.titan", subject.imported.choice.filename)
        local native_owner = types.registry["choice.Item"]
        assert.is_table(native_owner)
        local provider = loaded(native_loader, "warm.provider")
        local native_provider = subject.imported["warm.provider"]
        provider_images = { native_provider.filename }
        assert.is_true(native_provider.kind == "dynamic" or native_provider.kind == "static")
        assert.equal(provider, loaded(native_loader, "warm.provider"))
        local browser = context("browser")
        subject.TITAN_BIN_PATH = root
        local browser_loader = subject.defaultloader({}, { context = browser, source_roots = { choice = true } })
        local browser_type = loaded(browser_loader, "choice")
        assert.not_equal(native_type, browser_type)
        assert.not_equal(native_owner, types.registry["choice.Item"])
        assert.equal(root .. "/choice.browser.titan", subject.imported.choice.filename)
        loaded(browser_loader, "warm.provider")
        assert.equal("source", subject.imported["warm.provider"].kind)
        assert.equal(root .. "/warm/provider.browser.titan", subject.imported["warm.provider"].filename)
        assert.has_error(function() native_loader("warm.provider") end,
            "compiler caches now belong to target " .. browser.target_descriptor.identity .. "; create a new context")
        subject.TITAN_BIN_PATH = native_path
        local third = context()
        local third_loader = subject.defaultloader({}, { context = third, source_roots = { choice = true } })
        loaded(third_loader, "choice")
        assert.equal(root .. "/choice.native.titan", subject.imported.choice.filename)
        assert.not_equal(native_owner, types.registry["choice.Item"])
        loaded(third_loader, "warm.provider")
        assert.equal(native_provider.kind, subject.imported["warm.provider"].kind)
        assert.equal(native_provider.filename, subject.imported["warm.provider"].filename)
        assert.not_equal(native_provider, subject.imported["warm.provider"])
    end)

    it("guards table-loader warm entries and semantic entry points before touching stale state", function()
        local first = context()
        local imported = {}
        local loader = subject.tableloader({ cached = "record Item\n value: integer\nend\n" }, imported, {}, { context = first })
        loaded(loader, "cached")
        files.write(root .. "/planned.titan", "function answer(): integer return 42 end\n")
        local planning = subject.defaultloader({}, { context = first,
            source_roots = { planned = true }, plan_mode = true,
            imports_for = function() return {} end })
        loaded(planning, "planned")
        local plan = subject.resolution_plan(first)
        local browser = context("browser")
        local message = "compiler caches now belong to target " .. browser.target_descriptor.identity .. "; create a new context"
        for _, action in ipairs({
            function() loader("cached") end,
            function() subject.defaultloader({}, { context = first }) end,
            function() subject.tableloader({}, {}, {}, { context = first }) end,
            function() subject.resolve_source(first, "cached") end,
            function() subject.restore_source_object(first, "cached", {}, {}) end,
            function() subject.resolution_plan(first) end,
            function() subject.finalize_resolver_context(first) end,
            function() subject.completion_binary_catalog(first) end,
            function() plan.linked("planned") end,
            function() plan.provider_file("planned") end,
            function() plan.digest("planned", "public") end,
            function() plan.update("planned", {}) end,
            function() plan.accepted("planned") end,
        }) do assert.has_error(action, message) end
        assert(subject.assert_target_context(browser))
    end)

    it("invalidates browser semantic caches when descriptor identity changes", function()
        local first = context("browser")
        subject.imported.owner = { kind = "source" }
        types.registry["owner.Record"] = {}
        -- A changed descriptor is a different target identity, even though the
        -- selected source label stays browser.
        local changed = descriptor(root, true)
        assert.not_equal(first.target_descriptor.identity, changed.identity)
        local next_context = context("browser", changed)
        assert(subject.assert_target_context(next_context))
        assert.is_nil(subject.imported.owner)
        assert.is_nil(types.registry["owner.Record"])
        assert.has_error(function() subject.activate_target_caches(first, first.target_descriptor.identity) end,
            "compiler caches now belong to target " .. changed.identity .. "; create a new context")
    end)

    it("keeps a native module named browser.member in the native module namespace", function()
        files.write(root .. "/browser/member.native.titan", "function answer(): integer return 42 end\n")
        files.write(root .. "/browser/member.browser.titan", "function answer(): string return 'browser' end\n")
        local ctx = context()
        loaded(subject.defaultloader({}, { context = ctx, source_roots = { ["browser.member"] = true } }), "browser.member")
        assert.equal(root .. "/browser/member.native.titan", subject.imported["browser.member"].filename)
    end)
end)

describe("native provider fixture cleanup", function()
    local fixture, saved_windows, saved_remove
    before_each(function()
        saved_windows, saved_remove = platform.windows, os.remove
        fixture = files.new()
    end)
    after_each(function()
        platform.windows, os.remove = saved_windows, saved_remove
        files.remove(fixture.root)
    end)
    local function deny_removal(filename, code)
        local selected = path.normalize(filename)
        os.remove = function(candidate)
            if path.normalize(candidate) == selected then
                return nil, "injected unlink failure", code
            end
            return saved_remove(candidate)
        end
    end
    it("retains only a recorded mapped Windows DLL and its ancestors while removing every other artifact", function()
        local image = fixture.output .. "/warm/provider.dll"
        local unloaded = fixture.output .. "/unloaded.dll"
        local sidecar = fixture.output .. "/sidecar.txt"
        files.write(image, "mapped provider")
        files.write(unloaded, "unloaded provider")
        files.write(sidecar, "other artifact")
        platform.windows = true
        deny_removal(image, 13)
        fixture:close({ path.from_slash(image) })
        assert.equal("mapped provider", files.read(image))
        assert.is_nil(lfs.attributes(unloaded))
        assert.is_nil(lfs.attributes(sidecar))
        assert.is_nil(lfs.attributes(fixture.source))
        assert.is_nil(lfs.attributes(fixture.frontend))
        local entries = {}
        for name in lfs.dir(fixture.root) do
            if name ~= "." and name ~= ".." then entries[#entries + 1] = name end
        end
        assert.same({ "out" }, entries)
    end)
    for _, case in ipairs({
        { name = "an unrecorded Windows DLL", windows = true, filename = "provider.dll", recorded = "other.dll", code = 13 },
        { name = "strict cleanup without loaded images", windows = true, filename = "provider.dll", code = 13 },
        { name = "a recorded non-DLL artifact", windows = true, filename = "provider.o", recorded = "provider.o", code = 13 },
        { name = "an unexpected error on a recorded Windows DLL", windows = true, filename = "provider.dll", recorded = "provider.dll", code = 5 },
        { name = "a recorded DLL on POSIX", windows = false, filename = "provider.dll", recorded = "provider.dll", code = 13 },
    }) do
        it("reports removal failure for " .. case.name, function()
            local image = fixture.output .. "/" .. case.filename
            files.write(image, "unremoved artifact")
            local images = case.recorded and { fixture.output .. "/" .. case.recorded } or nil
            platform.windows = case.windows
            deny_removal(image, case.code)
            local ok, failure = pcall(function() fixture:close(images) end)
            assert.is_false(ok)
            assert.is_table(failure)
            assert.matches("injected unlink failure$", failure.message)
            assert.equal("unremoved artifact", files.read(image))
        end)
    end
end)

describe("browser output-root ownership", function()
    local subject, root, marker, strategy, locks, saved_registry
    before_each(function()
        root = temporary.name(); assert(os.remove(root)); files.mkdir(root)
        marker = path.join(root, ".titan-target")
        saved_registry = types.registry
        subject, strategy = fresh_driver(), compiler_io.new_sync()
    end)
    after_each(function()
        if locks then assert(locks:release()); locks = nil end
        types.registry = saved_registry
        files.remove(root)
    end)
    local function ctx(target)
        local value = { io = strategy, target = target }
        assert(subject.activate_target_caches(value, target))
        return value
    end
    local function claim(target, directory, create)
        return subject.validate_output_target(ctx(target), directory or root, create ~= false)
    end
    local function conflict(marked, selected)
        return string.format("output root %q belongs to target %q, not %q; use a separate --output directory", root, marked, selected)
    end
    it("marks a fresh browser root after taking its lock, and accepts warm roots without rewriting the marker", function()
        locks = assert(build.lock_outputs(strategy, { root }))
        assert(claim("browser"))
        assert.equal("browser\n", files.read(marker))
        files.write(root .. "/module.o", "object")
        local past = os.time() - 120
        assert(lfs.touch(marker, past, past))
        assert(claim("browser"))
        assert.equal(past, lfs.attributes(marker, "modification"))
        local ok, message = claim("linux")
        assert.is_nil(ok); assert.equal(conflict("browser", "linux"), message)
        ok, message = claim("native", nil, false)
        assert.is_nil(ok); assert.equal(conflict("browser", "native"), message)
    end)
    it("refuses unmarked nonempty browser roots and does not create a marker for hosts", function()
        files.write(root .. "/module.o", "native object")
        assert(claim("linux"))
        assert.is_nil(lfs.attributes(marker))
        local ok, message = claim("browser")
        assert.is_nil(ok)
        assert.equal(string.format("browser output root %q is not empty and has no .titan-target marker; use a separate --output directory", root), message)
        assert.equal("native object", files.read(root .. "/module.o"))
    end)
    it("recognizes host markers, rejects mismatches in both directions, and allows separate roots", function()
        files.write(marker, "linux\n")
        assert(claim("linux"))
        local ok, message = claim("browser")
        assert.is_nil(ok); assert.equal(conflict("linux", "browser"), message)
        local browser_root = root .. "/browser-out"
        files.mkdir(browser_root)
        assert(claim("browser", browser_root))
        assert(claim("linux"))
        assert.equal("linux\n", files.read(marker))
    end)
    it("rejects malformed, unreadable, and non-file markers without relabeling", function()
        for _, content in ipairs({ "", "browser", "Browser\n", "browser\nlinux\n", "unknown\n", "browser\r\n", string.rep("x", 17) }) do
            files.write(marker, content)
            local ok, message = claim("browser")
            assert.is_nil(ok)
            assert.equal(string.format("cannot read target marker %q: invalid target marker", marker), message)
            assert.equal(content, files.read(marker))
        end
        files.write(marker, "browser\n")
        local original = strategy.read_file
        function strategy:read_file(filename)
            if filename == marker then return nil, "read denied" end
            return original(self, filename)
        end
        local ok, message = claim("browser")
        assert.is_nil(ok); assert.equal(string.format("cannot read target marker %q: read denied", marker), message)
        strategy.read_file = original
        assert(os.remove(marker)); files.mkdir(marker)
        ok, message = claim("browser")
        assert.is_nil(ok); assert.matches("invalid target marker", message, 1, true)
    end)
    it("reports marker write and inspection failures", function()
        function strategy:write_file() return nil, "write denied" end
        local ok, message = claim("browser")
        assert.is_nil(ok); assert.equal(string.format("cannot write target marker %q: write denied", marker), message)
        function strategy:lstat() return nil, "stat denied" end
        ok, message = claim("browser")
        assert.is_nil(ok); assert.equal(string.format("cannot read target marker %q: stat denied", marker), message)
    end)
end)

describe("browser object and link certificate identity", function()
    local root
    local function tool_path(name)
        return path.join(root, name .. (platform.windows and ".exe" or ""))
    end
    before_each(function()
        root = temporary.name(); assert(os.remove(root)); files.mkdir(root)
    end)
    after_each(function() files.remove(root) end)
    local function tool_context()
        local strategy = compiler_io.new_sync()
        function strategy:executable() return true end
        function strategy:run() error("certificate unexpectedly ran a native tool") end
        return { io = strategy }
    end
    it("hashes browser target identity in toolchain details while keeping the native table unchanged", function()
        local tool = tool_path("compiler")
        files.write(tool, "controlled compiler bytes")
        local ctx = tool_context()
        local request = { compiler_argv = { tool }, preprocessor_identity = "macros",
            banner = "clang version 22.1.8 (fixture)", stage_tools = {} }
        local native, native_details = incremental.toolchain_identity(ctx, request)
        assert.is_string(native)
        assert.same({ preprocessor = "macros", banner = request.banner,
            tools = native_details.tools, stage_policy = "llvm" }, native_details)
        assert.equal(native, incremental.digest(ctx, "toolchain", native_details))
        request.target_identity = descriptor(root).identity
        local browser, browser_details = incremental.toolchain_identity(ctx, request)
        assert.not_equal(native, browser)
        assert.equal(request.target_identity, browser_details.target_identity)
        assert.equal(browser, incremental.digest(ctx, "toolchain", browser_details))
        request.target_identity = request.target_identity .. "-changed"
        assert.not_equal(browser, incremental.toolchain_identity(ctx, request))
        request.target_identity = nil
        assert.equal(native, incremental.toolchain_identity(ctx, request))
    end)
    it("uses archive tools only and refuses cross-target link records without changing the output-only key", function()
        files.write(root .. "/provider.a", "published archive")
        local ar, ranlib = tool_path("llvm-ar"), tool_path("llvm-ranlib")
        files.write(ar, "archive tool")
        files.write(ranlib, "archive index tool")
        local ctx = tool_context()
        ctx.target_descriptor = descriptor(root)
        ctx.relocation_roots = { sdk = root }
        local original_descriptor = browser_target.export(ctx.target_descriptor)
        local tools = assert(certificate.output_tools(ctx, { tools = {
            ar = { ar }, ranlib = { ranlib } } }))
        assert.is_table(tools.ar); assert.is_table(tools.ranlib); assert.is_nil(tools.linker)
        assert.equal("archive", certificate.linker_backend(ctx))
        local opaque = certificate.native_library_policy(ctx, { argv = { "@opaque-link-input" } })
        assert.is_false(opaque.cacheable)
        assert.equal("opaque linker input mechanism: @opaque-link-input", opaque.reason)
        local spec = { output_root = root, outputs = { root .. "/provider.a" },
            kind = "library", policy = { target = "native-profile" }, native_libraries = { backend = "archive" } }
        local browser = certificate.prepare(ctx, spec)
        local rooted = fixtures.descriptor("<titan:sdk>")
        rooted.identity = nil
        assert.equal(incremental.digest(ctx, "relocatable-browser-target", rooted),
            browser.recipe.policy.target)
        assert.same(original_descriptor, browser_target.export(ctx.target_descriptor))
        assert.equal("native-profile", spec.policy.target)
        assert.is_true(browser.cacheable)
        assert(certificate.commit(ctx, browser))
        assert.is_true(certificate.check(ctx, certificate.prepare(ctx, spec)))
        ctx.target_descriptor = descriptor(root, true)
        local changed = certificate.prepare(ctx, spec)
        assert.equal(browser.key, changed.key)
        assert.not_equal(browser.input, changed.input)
        assert.is_false(certificate.check(ctx, changed))
        ctx.target_descriptor = nil
        spec.native_libraries = { backend = "lld", dependency_file = root .. "/native.d" }
        files.write(root .. "/native.d", root .. "/provider.a:\n")
        local native = certificate.prepare(ctx, spec)
        assert.equal(browser.key, native.key)
        assert.not_equal(browser.input, native.input)
        assert.equal("native-profile", native.recipe.policy.target)
        assert.is_false(certificate.check(ctx, native))
        assert(certificate.commit(ctx, native))
        local before = files.read(native.record)
        assert.is_true(certificate.check(ctx, certificate.prepare(ctx, spec)))
        assert.equal(before, files.read(native.record))
    end)
    it("certifies the browser linker and optimizer by their physical identity at fixed paths", function()
        files.write(root .. "/provider.a", "published archive")
        local paths_ = { ar = tool_path("llvm-ar"), ranlib = tool_path("llvm-ranlib"),
            ld = tool_path("wasm-ld"), optimizer = tool_path("wasm-opt") }
        for role, filename in pairs(paths_) do files.write(filename, role .. " bytes") end
        local function prepared()
            local ctx = tool_context()
            ctx.target_descriptor = descriptor(root)
            ctx.relocation_roots = { sdk = root }
            local request = {}
            for role, filename in pairs(paths_) do request[role] = { filename } end
            local tools = assert(certificate.output_tools(ctx, { tools = request }))
            for role in pairs(paths_) do assert.is_table(tools[role].identity, role) end
            return ctx, certificate.prepare(ctx, { output_root = root, outputs = { root .. "/provider.a" },
                kind = "library", toolchain = { output_tools = tools },
                native_libraries = { backend = "archive" } })
        end
        local ctx, ticket = prepared()
        assert(certificate.commit(ctx, ticket))
        assert.is_true(certificate.check(prepared()))
        -- Physical tool identity is the file's observed state, so an in-place
        -- replacement at the same path is another certificate input.
        local previous = ticket
        for _, role in ipairs({ "ld", "optimizer" }) do
            files.write(paths_[role], files.read(paths_[role]) .. " replaced in place")
            local replaced, changed = prepared()
            assert.equal(ticket.key, changed.key)
            assert.not_equal(previous.input, changed.input, role)
            assert.is_false(certificate.check(replaced, changed))
            previous = changed
        end
    end)
end)
