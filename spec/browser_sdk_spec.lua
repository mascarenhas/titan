local assert = require "luassert"
local lfs = require "lfs"
local browser = require "titan-compiler.browsertarget"
local browserlink = require "titan-compiler.browserlink"
local driver = require "titan-compiler.driver"
local incremental = require "titan-compiler.incremental"
local staticmetadata = require "titan-compiler.staticmetadata"
local objectmetadata = require "titan-compiler.objectmetadata"
local compiler_io = require "titan-compiler.io"
local paths = require "titan-compiler.path"
local platform = require "titan-compiler.platform"
local version = require "titan-compiler.version"
local fixtures = require "spec.support.browser_fixtures"
local toolchain = require "spec.support.browser_toolchain"
local installed_prefix = require "spec.support.installed_prefix"
local temporary = require "spec.support.temporary"
local files = require "spec.fixtures.target_selection.support"
local path_separator = platform.windows and ";" or ":"
local sdk_remedy = platform.windows and "mingw32-make -f Makefile.win browser-sdk" or "make browser-sdk"
local lua_remedy = platform.windows and "mingw32-make -f Makefile.win lua-browser" or "make install-browser"

local EXPECTED_RUNTIME_MEMBERS = {
    "titan.o", "minicoro.o", "titan_path.o", "ltitanlib.o",
}

local EXPECTED_LPEGLABEL_MEMBERS = {
    "lplcap.o", "lplcode.o", "lplprint.o", "lpltree.o", "lplvm.o",
}

local EXPECTED_LPEGLABEL_SYMBOLS = {
    titan_lpeglabel_checkaux = true,
    titan_lpeglabel_compile = true,
    titan_lpeglabel_finddyncap = true,
    titan_lpeglabel_fixedlen = true,
    titan_lpeglabel_getcaptures = true,
    titan_lpeglabel_hascaptures = true,
    titan_lpeglabel_lp_gc = true,
    titan_lpeglabel_match = true,
    titan_lpeglabel_numsiblings = true,
    titan_lpeglabel_open = true,
    titan_lpeglabel_realloccode = true,
    titan_lpeglabel_runtimecap = true,
    titan_lpeglabel_sizei = true,
    titan_lpeglabel_tocharset = true,
}

local EXPECTED_PROVIDER_MODULES = {
    "titan.async", "titan.browser", "titan.coroutine", "titan.fs", "titan.gc", "titan.http", "titan.io",
    "titan.iteration", "titan.json", "titan.lua", "titan.math", "titan.os", "titan.path", "titan.peg",
    "titan.protobuf", "titan.reflect", "titan.sqlite3", "titan.string", "titan.test", "titan.thread",
    "titan.timer", "titan.transfer", "titan.url", "titan.websocket",
}

local function contains(text, fragment)
    assert.is_string(text)
    assert.truthy(text:find(fragment, 1, true), text)
end

local function run_with_env(strategy, env, argv)
    if platform.windows then
        return strategy:run(argv, { env = env, stderr_to_stdout = true })
    end
    local full_argv = { "env" }
    local keys = {}
    for k in pairs(env or {}) do keys[#keys + 1] = k end
    table.sort(keys)
    for _, k in ipairs(keys) do
        full_argv[#full_argv + 1] = k .. "=" .. tostring(env[k])
    end
    for _, arg in ipairs(argv) do full_argv[#full_argv + 1] = arg end
    return strategy:run(full_argv, { stderr_to_stdout = true })
end

local function copy_tree(strategy, source, destination)
    local info = assert(strategy:lstat(source), "missing source: " .. source)
    if info.kind == "file" then
        files.mkdir(assert(paths.dirname(destination)))
        local bytes = assert(strategy:read_file(source))
        assert(strategy:write_file(destination, bytes))
        if not platform.windows and strategy:executable(source) then
            assert(strategy:run({ "chmod", "0755", destination }, { stderr_to_stdout = true }).ok)
        end
    elseif info.kind == "directory" then
        files.mkdir(destination)
        for _, name in ipairs(assert(strategy:list(source))) do
            copy_tree(strategy, paths.join(source, name), paths.join(destination, name))
        end
    end
end

local function assert_no_forbidden_symbols(archive_name, archive)
    for _, member in ipairs(archive.members or {}) do
        local object = member.object
        assert.equal("wasm", object.format)
        for _, import in ipairs(object.imports or {}) do
            assert.not_equal("GOT.mem", import.module, archive_name .. " has PIC GOT.mem import")
            assert.not_equal("GOT.func", import.module, archive_name .. " has PIC GOT.func import")
            assert.not_equal("dlopen", import.name)
            assert.not_equal("dlsym", import.name)
            assert.not_equal("dlerror", import.name)
            assert.is_nil(tostring(import.name):match("^_?_?backtrace_"))
        end
        for _, symbol in ipairs(object.symbols or {}) do
            if not symbol.defined then
                assert.not_equal("dlopen", symbol.name)
                assert.not_equal("dlsym", symbol.name)
                assert.not_equal("dlerror", symbol.name)
                assert.is_nil(tostring(symbol.name):match("^_?_?backtrace_"))
            end
        end
    end
end

describe("browser SDK layout, Make rules, and bootstrap", function()
    local strategy = compiler_io.new_sync()
    local repository = assert(strategy:cwd())
    local workspace

    after_each(function()
        if workspace then
            files.remove(workspace)
            workspace = nil
        end
    end)

    local function new_workspace(suffix)
        workspace = temporary.name(suffix or "-browser-sdk")
        os.remove(workspace)
        files.mkdir(workspace)
        workspace = paths.to_slash(assert(strategy:realpath(workspace)))
        return workspace
    end

    it("includes the same opt-in browser targets from both host Makefiles", function()
        local makefile = assert(strategy:read_file(paths.join(repository, "Makefile")))
        local makefile_win = assert(strategy:read_file(paths.join(repository, "Makefile.win")))

        local fragment = assert(strategy:read_file(paths.join(repository, "scripts/browser.mk")))
        for _, host in ipairs({ makefile, makefile_win }) do contains(host, "scripts/browser.mk") end
        contains(fragment, "lua-browser:")
        contains(fragment, "scripts/lua_browser.sh")
        local sdk_recipe = assert(fragment:match("\nbrowser%-sdk:[^\n]*\n(.-)\n\n"))
        assert.truthy(sdk_recipe:match("^\t%+@%$%(RECURSIVE_WRAPPER_GUARD%)"),
            "browser-sdk must preserve the dry-run/query guard")
        contains(sdk_recipe, "scripts/build_browser_sdk.sh")

        -- Ordinary Make targets must not invoke lua-browser or browser-sdk or inherit TITAN_TARGET.
        local all_rule = assert(makefile:match("\nall:[^\n]*\n\t([^\n]+)"))
        assert.is_nil(all_rule:find("lua-browser", 1, true))
        assert.is_nil(all_rule:find("browser-sdk", 1, true))
        contains(makefile, "unset LUA_PATH LUA_CPATH LUA_PATH_5_5 LUA_CPATH_5_5 TITAN_TARGET;")

        local windows_all = assert(makefile_win:match("\nall:([^\n]*)"))
        assert.is_nil(windows_all:find("lua-browser", 1, true))
        assert.is_nil(windows_all:find("browser-sdk", 1, true))
    end)

    it("maps browser SDK assets into the sibling lib/titan-browser/<ver>/ tree and diagnoses missing required assets in order", function()
        local root = platform.windows and "C:/sdk-root" or "/sdk-root"
        local installed = driver.installed_paths(root, "browser")
        local native = driver.installed_paths(root, "linux")
        assert.not_equal(native.titan_bin, installed.titan_bin)
        assert.equal(root .. "/lib/titan-browser/" .. version.TITAN_LIBRARY_VERSION,
            paths.to_slash(installed.titan_bin))

        local assets = browserlink.sdk_assets(installed)
        local slashed_assets = {}
        for key, value in pairs(assets) do
            slashed_assets[key] = paths.to_slash(paths.normalize(value))
        end
        local expected_bin = paths.to_slash(paths.normalize(installed.titan_bin))
        assert.same({
            runtime = expected_bin .. "/libtitan.a",
            factory = expected_bin .. "/titan-wasm-factory.mjs",
            loader = expected_bin .. "/titan-browser.mjs",
            runner = expected_bin .. "/titan-browser-run",
            runner_module = expected_bin .. "/titan-browser-run.mjs",
            node_worker = expected_bin .. "/titan-browser-node-worker.mjs",
            page = expected_bin .. "/titan-browser-page.mjs",
            vfs = expected_bin .. "/titan-browser-vfs.mjs",
            sql = expected_bin .. "/titan-browser-sql.mjs",
            storage_worker = expected_bin .. "/titan-storage-worker.mjs",
            sqlite_service = expected_bin .. "/titan-sqlite3-service.wasm",
            process = expected_bin .. "/titan-browser-process.mjs",
            threads = expected_bin .. "/titan-browser-thread.mjs",
            build_profile = expected_bin .. "/build-profile",
            lpeglabel = expected_bin .. "/libtitan-lpeglabel.a",
            provider = expected_bin .. "/titan.a",
            sdk_digests = expected_bin .. "/sdk-digests",
        }, slashed_assets)

        local descriptor = assert(browser.import(fixtures.descriptor(root)))
        local descriptor_assets = browserlink.sdk_assets(descriptor.paths)
        local present = {}
        local make = sdk_remedy
        local function norm_key(filename)
            return paths.to_slash(paths.normalize(filename))
        end
        local fake_io = {
            stat = function(_, filename)
                local content = present[norm_key(filename)]
                if content then return { kind = "file", size = #content } end
                return nil
            end,
            read_file = function(_, filename)
                local content = present[norm_key(filename)]
                return content, content == nil and "missing" or nil
            end,
        }
        local required_order = {
            "runtime", "factory", "loader", "runner", "runner_module", "node_worker", "page",
            "vfs", "sql", "storage_worker", "sqlite_service", "process", "threads", "build_profile",
        }
        for _, key in ipairs(required_order) do
            local ok, err = browserlink.require_sdk({ io = fake_io }, descriptor, { prefix = root })
            assert.is_nil(ok)
            assert.equal(
                string.format("browser SDK is incomplete: missing %q; run '%s PREFIX=%s'",
                    descriptor_assets[key], make, root),
                err)
            local ok_empty_tree, err_empty_tree = browserlink.require_sdk({ io = fake_io }, descriptor, {
                prefix = root,
                rocks_tree = "",
            })
            assert.is_nil(ok_empty_tree)
            assert.equal(
                string.format("browser SDK is incomplete: missing %q; run '%s PREFIX=%s'",
                    descriptor_assets[key], make, root),
                err_empty_tree)
            local ok_tree, err_tree = browserlink.require_sdk({ io = fake_io }, descriptor, {
                prefix = root,
                rocks_tree = root .. "-rocks",
            })
            assert.is_nil(ok_tree)
            assert.equal(
                string.format("browser SDK is incomplete: missing %q; run '%s PREFIX=%s ROCKS_TREE=%s'",
                    descriptor_assets[key], make, root, root .. "-rocks"),
                err_tree)
            present[norm_key(descriptor_assets[key])] = key == "build_profile" and descriptor.build_profile .. "\n" or "ok"
        end
        if platform.windows then
            for _, relative in ipairs(browserlink.windows_runner_files(version.TITAN_LIBRARY_VERSION)) do
                local filename = paths.join(root, relative)
                local ok, err = browserlink.require_sdk({ io = fake_io }, descriptor, { prefix = root })
                assert.is_nil(ok)
                assert.equal(string.format("browser SDK is incomplete: missing %q; run '%s PREFIX=%s'",
                    filename, make, root), err)
                present[norm_key(filename)] = "ok"
            end
        end

        -- lpeglabel, provider, and sdk_digests are not bootstrap readiness prerequisites.
        local ready, ready_err = browserlink.require_sdk({ io = fake_io }, descriptor, { prefix = root })
        assert.same(descriptor_assets, ready, ready_err)

        -- The SDK must follow the build's profile.
        local record = norm_key(descriptor_assets.build_profile)
        local other = descriptor.build_profile == "production" and "validation" or "production"
        present[record] = other .. "\n"
        local mismatch, mismatch_err = browserlink.require_sdk({ io = fake_io }, descriptor, { prefix = root })
        assert.is_nil(mismatch)
        assert.equal(string.format("browser SDK %q was built with the %s profile, but this build uses %s; " ..
            "set TITAN_BUILD_PROFILE=%s, or build a %s browser SDK in another prefix with " ..
            "'%s PREFIX=<prefix> TITAN_BUILD_PROFILE=%s'", descriptor.paths.titan_bin, other,
            descriptor.build_profile, other, descriptor.build_profile, make, descriptor.build_profile), mismatch_err)
        local _, tree_err = browserlink.require_sdk({ io = fake_io }, descriptor,
            { prefix = root, rocks_tree = root .. "-rocks" })
        assert.truthy(tree_err:find("'" .. make .. " PREFIX=<prefix> ROCKS_TREE=<tree> TITAN_BUILD_PROFILE=" ..
            descriptor.build_profile .. "'", 1, true), tree_err)
        for _, content in ipairs({ "", "debug\n", descriptor.build_profile, descriptor.build_profile .. "\n\n" }) do
            present[record] = content
            local invalid, invalid_err = browserlink.require_sdk({ io = fake_io }, descriptor, { prefix = root })
            assert.is_nil(invalid)
            assert.equal(string.format("browser SDK build profile %q is invalid; run '%s PREFIX=%s'",
                descriptor_assets.build_profile, make, root), invalid_err)
        end
    end)

    it("embeds the storage runtime and names its companions only for images that import it", function()
        local function env(...)
            local imports = {}
            for index, name in ipairs({ ... }) do imports[index] = { kind = 0, module = "env", name = name } end
            return imports
        end
        assert.is_nil(browserlink.storage(env("titan_browser_complete", "titan_browser_trace_capture")))
        assert.equal("vfs", browserlink.storage(env("titan_browser_complete", "titan_browser_vfs_linked")))
        assert.equal("vfs", browserlink.storage(env("titan_browser_vfs_retire_sync")))
        assert.equal("sql", browserlink.storage(env("titan_browser_vfs_linked", "titan_browser_sql_retire_sync")))
        assert.equal("sql", browserlink.storage(env("titan_browser_sql_retire_sync")))
        assert.is_nil(browserlink.storage({ { kind = 0, module = "wasi_snapshot_preview1", name = "titan_browser_vfs_linked" },
            { kind = 3, module = "env", name = "titan_browser_vfs_linked" } }))
        assert.same({ "app.worker.mjs", "app.sqlite3.wasm" }, { browserlink.companion_names("app.wasm") })
        assert.same({ "out/my.app.worker.mjs", "out/my.app.sqlite3.wasm" },
            { browserlink.companion_names("out/my.app.wasm") })

        local identity = string.rep("ab", 32)
        local worker = browserlink.worker_module("// worker\nself.x = 1;\n", identity)
        assert.equal("// Titan-Generated-Browser-Worker: " .. identity .. "\n// worker\nself.x = 1;\n", worker)
        assert.is_true(browserlink.generated_worker(worker))
        for _, bytes in ipairs({ "// worker\n", "// Titan-Generated-Browser-Worker: abc\n",
                "// Titan-Generated-Browser-Worker: " .. identity, " // Titan-Generated-Browser-Worker: " .. identity .. "\n",
                "// Titan-Generated-Browser-Worker: " .. string.rep("AB", 32) .. "\n" }) do
            assert.is_false(browserlink.generated_worker(bytes), bytes)
        end

        local factory = "export function createWasiImports() {}\nasync function instantiate() {}\nexport default instantiate;\n"
        local loader = "export function create(factory, options, image) { return image; }\n"
        local vfs = "// vfs\nexport function titanBrowserStorage(owner, options, image) { return image; }\n"
        local sql = "export function titanBrowserSql(storage) { return storage; }\n"
        local plain = assert(browserlink.embed(factory, loader, "app.wasm", identity))
        assert.is_nil(plain:find("titanBrowser", 1, true))
        assert.is_nil(plain:find("worker", 1, true))
        assert.is_nil(plain:find("sqlite", 1, true))
        contains(plain, "{identity: \"" .. identity .. "\", wasm: \"app.wasm\", directory});\n}\n")
        local fs = assert(browserlink.embed(factory, loader, "app.wasm", identity, { vfs = vfs }))
        contains(fs, "\n// vfs\nfunction titanBrowserStorage(owner, options, image) {")
        contains(fs, "name === \"app.worker.mjs\" ? new URL(\"app.worker.mjs\", import.meta.url).href :")
        contains(fs, "directory,\n    storage: titanBrowserStorage, worker: \"app.worker.mjs\"});\n}\n")
        assert.is_nil(fs:find("titanBrowserSql", 1, true))
        assert.is_nil(fs:find("sqlite3", 1, true))
        assert.is_nil(browserlink.embedded_sqlite_digest(fs))
        local digest = string.rep("c0", 32)
        local both = assert(browserlink.embed(factory, loader, "app.wasm", identity,
            { vfs = vfs, sql = sql, sqlite_sha256 = digest }))
        contains(both, "\nfunction titanBrowserSql(storage) {")
        contains(both, "name === \"app.sqlite3.wasm\" ? new URL(\"app.sqlite3.wasm\", import.meta.url).href :")
        contains(both, "worker: \"app.worker.mjs\",\n    sql: titanBrowserSql, sqlite: {wasm: \"app.sqlite3.wasm\", " ..
            "sha256: \"" .. digest .. "\"}});\n}\n")
        assert.equal(digest, browserlink.embedded_sqlite_digest(both))
        assert.same({ nil, "browser filesystem runtime has an unsupported module surface" },
            { browserlink.embed(factory, loader, "app.wasm", identity, { vfs = "import x from 'y';\n" .. vfs }) })
        assert.same({ nil, "browser SQLite runtime has an unsupported module surface" },
            { browserlink.embed(factory, loader, "app.wasm", identity, { vfs = vfs, sql = sql .. sql,
                sqlite_sha256 = digest }) })
        assert.same({ nil, "browser SQLite service digest must be 64 lowercase hexadecimal digits" },
            { browserlink.embed(factory, loader, "app.wasm", identity, { vfs = vfs, sql = sql,
                sqlite_sha256 = digest:upper() }) })

        -- The SDK's own sources share one module scope at every level.
        local info = toolchain.require({ node = true })
        if not info then return end
        local directory = new_workspace("-storage-embed")
        local source = function(name) return assert(strategy:read_file(paths.join(repository, "titan-runtime/browser", name))) end
        local real = { vfs = source("titan-browser-vfs.mjs"), sql = source("titan-browser-sql.mjs"), sqlite_sha256 = digest }
        local real_process = source("titan-browser-process.mjs")
        assert.is_false(browserlink.process(env("titan_browser_complete", "titan_browser_vfs_linked")))
        assert.is_true(browserlink.process(env("titan_browser_complete", "titan_browser_process_linked")))
        for level, spec in pairs({ plain = {}, vfs = { storage = { vfs = real.vfs } }, sql = { storage = real },
                proc = { process = real_process }, all = { storage = real, process = real_process } }) do
            local module = assert(browserlink.embed(source("titan-wasm-factory.mjs"), source("titan-browser.mjs"),
                level .. ".wasm", identity, spec.storage, spec.process))
            local filename = paths.join(directory, level .. ".mjs")
            assert(strategy:write_file(filename, module))
            local checked = strategy:run({ info.node.path, "--check", filename }, { stderr_to_stdout = true })
            assert.is_true(checked.ok, checked.output)
        end

        -- Thread runtime link-gating and embedding (zero bytes when unlinked,
        -- zero companion .worker.mjs files, and compatible with storage/SQLite).
        assert.is_false(browserlink.threads(env("titan_browser_complete", "titan_browser_vfs_linked",
            "titan_browser_sql_retire_sync")))
        assert.is_true(browserlink.threads(env("titan_browser_complete", "titan_browser_thread_channel_is_closed")))
        assert.is_true(browserlink.threads(env("titan_browser_thread_spawn")))
        assert.is_false(browserlink.threads({
            { kind = 0, module = "wasi_snapshot_preview1", name = "titan_browser_thread_spawn" },
            { kind = 3, module = "env", name = "titan_browser_thread_spawn" },
        }))
        local thread_src = "// threads\nexport function titanBrowserThreads(owner, image) { return image; }\n"
        assert.is_nil(plain:find("titanBrowserThreads", 1, true))
        assert.is_nil(plain:find("moduleUrl", 1, true))
        local threaded = assert(browserlink.embed(factory, loader, "app.wasm", identity, nil, nil, thread_src))
        contains(threaded, "\n// threads\nfunction titanBrowserThreads(owner, image) {")
        contains(threaded, "directory,\n    threads: titanBrowserThreads, moduleUrl: import.meta.url});\n}\n" ..
            "titanBrowserThreads.boot?.(create);\n")
        assert.is_nil(threaded:find("worker.mjs", 1, true))
        assert.is_nil(threaded:find("titanBrowserStorage", 1, true))
        local sql_and_threads = assert(browserlink.embed(factory, loader, "app.wasm", identity,
            { vfs = vfs, sql = sql, sqlite_sha256 = digest }, nil, thread_src))
        assert.equal(digest, browserlink.embedded_sqlite_digest(sql_and_threads))
        contains(sql_and_threads, "threads: titanBrowserThreads, moduleUrl: import.meta.url});\n}\n" ..
            "titanBrowserThreads.boot?.(create);\n")
        assert.same({ nil, "browser thread runtime has an unsupported module surface" },
            { browserlink.embed(factory, loader, "app.wasm", identity, nil, nil, "import x from 'y';\n" .. thread_src) })
        assert.same({ nil, "browser thread runtime has an unsupported module surface" },
            { browserlink.embed(factory, loader, "app.wasm", identity, nil, nil, thread_src .. thread_src) })
        assert.same({ nil, "browser thread runtime has an unsupported module surface" },
            { browserlink.embed(factory, loader, "app.wasm", identity, nil, nil, 42) })
        local real_threads = source("titan-browser-thread.mjs")
        for level, combo in pairs({
            threads = { storage = nil, process = nil, threads = real_threads },
            proc_threads = { storage = nil, process = real_process, threads = real_threads },
            vfs_threads = { storage = { vfs = real.vfs }, process = nil, threads = real_threads },
            sql_threads = { storage = real, process = nil, threads = real_threads },
            all_three = { storage = real, process = real_process, threads = real_threads },
        }) do
            local module = assert(browserlink.embed(source("titan-wasm-factory.mjs"), source("titan-browser.mjs"),
                level .. ".wasm", identity, combo.storage, combo.process, combo.threads))
            local filename = paths.join(directory, level .. ".mjs")
            assert(strategy:write_file(filename, module))
            local checked = strategy:run({ info.node.path, "--check", filename }, { stderr_to_stdout = true })
            assert.is_true(checked.ok, checked.output)
        end
    end)

    it("renders the complete SDK repair with the user's root syntax on both hosts", function()
        local descriptor = { paths = driver.installed_paths(
            platform.windows and "C:/sdk-root" or "/sdk-root", "browser") }
        local missing = string.format("browser SDK is incomplete: missing %q; run '",
            descriptor.paths.libtitan)
        local context = { io = { stat = function() return nil end } }
        local original = platform.windows
        local ok, failure = xpcall(function()
            for _, row in ipairs({
                { false, "./sdk", "./separate", "make browser-sdk PREFIX=./sdk ROCKS_TREE=./separate" },
                { true, [[C:\sdk]], [[C:\separate]],
                    [[mingw32-make -f Makefile.win browser-sdk PREFIX=C:\sdk ROCKS_TREE=C:\separate]] },
            }) do
                platform.windows = row[1]
                local result, err = browserlink.require_sdk(context, descriptor, {
                    prefix = row[2], rocks_tree = row[3],
                })
                assert.is_nil(result)
                assert.equal(missing .. row[4] .. "'", err)
            end
            platform.windows = false
            assert.equal("run 'luarocks make' or 'make install-compiler-sdk' first",
                browserlink.compiler_remedy())
            platform.windows = true
            assert.equal("run 'mingw32-make -f Makefile.win compiler' first", browserlink.compiler_remedy())
        end, debug.traceback)
        platform.windows = original
        assert(ok, failure)
    end)

    it("removes only the files browser-sdk installed with make uninstall-browser-sdk", function()
        local makefile = assert(strategy:read_file(paths.join(repository, "scripts/browser.mk")))
        contains(makefile, "uninstall-browser-sdk:")
        contains(makefile, "scripts/titan_install.lua uninstall-browser-sdk")
        local installer = assert(loadfile(paths.join(repository, "scripts/titan_install.lua")))()
        local root = new_workspace("-sdk-uninstall")
        local release = version.TITAN_LIBRARY_VERSION
        local directory = root .. "/lib/titan-browser/" .. release
        files.mkdir(directory)
        for _, name in ipairs(installer.browser_sdk_owned) do files.write(directory .. "/" .. name, name) end
        files.write(directory .. "/app.a", "user archive")
        local host_files = platform.windows and browserlink.windows_runner_files(release) or {}
        for _, relative in ipairs(host_files) do
            local filename = paths.join(root, relative)
            files.mkdir(paths.dirname(filename))
            files.write(filename, relative)
        end
        local user_native = root .. "/lib/titan/" .. release .. "/app.dll"
        local private_dir = root .. "/lib/titan/" .. release .. "/_titan_browser"
        local neighbor = private_dir .. "/neighbor.dll"
        if platform.windows then
            files.write(user_native, "user provider")
            files.write(neighbor, "private neighbor")
        end
        local lua = paths.join(installed_prefix.active(), "bin/lua" .. (platform.windows and ".exe" or ""))
        local function uninstall()
            return strategy:run({ lua, "-E", paths.join(repository, "scripts/titan_install.lua"),
                "uninstall-browser-sdk", root, release }, { stderr_to_stdout = true })
        end
        local result = uninstall()
        assert.is_true(result.ok, result.output)
        for _, name in ipairs(installer.browser_sdk_owned) do
            assert.is_nil(lfs.symlinkattributes(directory .. "/" .. name), name)
        end
        for _, relative in ipairs(host_files) do
            assert.is_nil(lfs.symlinkattributes(paths.join(root, relative)), relative)
        end
        if platform.windows then
            assert.equal("user provider", files.read(user_native))
            assert.equal("private neighbor", files.read(neighbor))
            assert(os.remove(neighbor))
        end
        assert.equal("user archive", files.read(directory .. "/app.a"))
        -- Nothing left to remove succeeds, and the directories go once empty.
        assert(os.remove(directory .. "/app.a"))
        result = uninstall()
        assert.is_true(result.ok, result.output)
        if platform.windows then assert.is_nil(lfs.attributes(private_dir)) end
        assert.is_nil(lfs.attributes(root .. "/lib/titan-browser"))
        assert.equal("directory", lfs.attributes(root .. "/lib", "mode"))
        -- A directory where an SDK file belongs stops the removal before it starts.
        files.mkdir(directory .. "/titan.a")
        files.write(directory .. "/libtitan.a", "runtime")
        result = uninstall()
        assert.is_false(result.ok)
        assert.truthy(result.output:find("browser SDK file is not a file: " .. directory .. "/titan.a", 1, true),
            result.output)
        assert.equal("runtime", files.read(directory .. "/libtitan.a"))
    end)

    it("runs the portable peer tests against the staged SDK module under Node", function()
        local info, why = toolchain.require({ node = true, sdk = true })
        if not info then pending(why) return end
        local peer = paths.join(info.sdk_root, "titan-protobuf.mjs")
        local source = assert(strategy:read_file(paths.join(repository, "titan-runtime/browser/titan-protobuf.mjs")))
        local rebuild = "staged portable peer is missing or stale; run '" .. sdk_remedy .. " PREFIX=" .. info.prefix .. "'"
        local staged = assert(strategy:read_file(peer), rebuild)
        assert.equal(source, staged, rebuild)
        local result = strategy:run({
            info.node.path, "--input-type=module", "-e", [[
import { pathToFileURL } from 'node:url';
const { peerTests } = await import(pathToFileURL(process.argv[1]));
console.log(`portable peer: ${await peerTests(pathToFileURL(process.argv[2]))} assertions passed`);
]], paths.join(repository, "spec/fixtures/browser_bridge/portable-peer.mjs"), peer,
        }, { stderr_to_stdout = true })
        assert.is_true(result.ok, result.output)
        local passed = result.output:match("(%d+) assertions passed")
        assert.truthy(passed and tonumber(passed) > 0, result.output)
    end)

    it("writes and reloads browser sdk-digests with schema 1 and invalidates modified entries", function()
        local root = new_workspace("-sdk-digests-unit")
        local browser_paths = driver.installed_paths(root, "browser")
        local assets = browserlink.sdk_assets(browser_paths)
        files.mkdir(browser_paths.lua_source)
        files.mkdir(paths.join(browser_paths.include, "titan"))
        files.mkdir(browser_paths.titan_bin)

        local inputs = {
            browser_paths.liblua,
            browser_paths.lua_record,
            paths.join(browser_paths.lua_source, "lua.h"),
            paths.join(browser_paths.lua_source, "luaconf.h"),
            paths.join(browser_paths.include, "minicoro.h"),
            paths.join(browser_paths.include, "titan.h"),
            paths.join(browser_paths.include, "transfer.h"),
            paths.join(browser_paths.include, "titan/ffi.h"),
            paths.join(browser_paths.include, "titan/scope.h"),
            paths.join(browser_paths.include, "titan/browser.h"),
            assets.runtime,
            assets.factory,
            assets.loader,
            assets.runner,
            assets.runner_module,
            assets.node_worker,
            assets.page,
            assets.lpeglabel,
            assets.provider,
        }
        for index, filename in ipairs(inputs) do
            assert(strategy:write_file(filename, "payload-" .. tostring(index)))
        end

        local graphcodec = require "titan-compiler.graphcodec"
        local sha256 = require "titan-compiler.sha256"
        local support = require "titan"
        local ctx = {
            io = strategy,
            cache_adapter = {
                sha256_binary = support._sha256_binary,
                sha256_stream = support._sha256_stream,
            },
        }
        assert(incremental.write_sdk_digests(ctx, assets.sdk_digests, inputs))
        assert.equal("file", strategy:stat(assets.sdk_digests).kind)

        local raw_manifest = assert(strategy:read_file(assets.sdk_digests))
        local decoded = assert(graphcodec.decode(raw_manifest))
        assert.equal(version.SDK_DIGEST_SCHEMA, decoded.schema)
        assert.equal("1", decoded.schema)
        assert.equal(version.CERTIFICATE_DIGEST, decoded.digest)
        assert.equal(version.CERTIFICATE_CANONICALIZATION, decoded.canonicalization)
        assert.equal(version.TITAN_ABI_VERSION, decoded.abi)

        local reader_ctx = {
            io = strategy,
            cache_adapter = ctx.cache_adapter,
        }
        assert(incremental.load_sdk_digests(reader_ctx, assets.sdk_digests))
        local sdk_state = reader_ctx.incremental and reader_ctx.incremental.sdk
        assert.is_table(sdk_state)
        assert.is_nil(sdk_state.files[assert(strategy:realpath(assets.sdk_digests))])
        for _, filename in ipairs(inputs) do
            local real = assert(strategy:realpath(filename))
            assert.is_table(sdk_state.files[real], "missing sdk-digests entry for " .. filename)
            local expected_hex = sha256.hex_via(support._sha256_binary, assert(strategy:read_file(filename)))
            assert.equal(expected_hex, sdk_state.files[real].digest)
            assert.equal(expected_hex, incremental.file_digest(reader_ctx, filename))
        end
        assert.equal(#inputs, incremental.counters(reader_ctx).sdk_reuses)
        assert.equal(0, incremental.counters(reader_ctx).file_reads)

        -- Modifying an entry invalidates its recorded observation and re-hashes from disk.
        assert(strategy:write_file(assets.loader, "modified-loader-payload-after-digest"))
        local modified_ctx = {
            io = strategy,
            cache_adapter = ctx.cache_adapter,
        }
        assert(incremental.load_sdk_digests(modified_ctx, assets.sdk_digests))
        local new_digest = incremental.file_digest(modified_ctx, assets.loader)
        assert.equal(
            sha256.hex_via(support._sha256_binary, "modified-loader-payload-after-digest"),
            new_digest)
        assert.equal(0, incremental.counters(modified_ctx).sdk_reuses)
        assert.equal(1, incremental.counters(modified_ctx).file_reads)
    end)

    it("bootstraps lfs and compiler modules from TITAN_INSTALL_TREE before PREFIX and rejects incomplete PREFIX browser Lua", function()
        if platform.windows then
            local info, why = toolchain.require()
            if not info then pending("capability: Windows bootstrap fixture needs wasi-sdk and Binaryen: " .. why); return end
        end
        local active_prefix = installed_prefix.active()
        local root = new_workspace("-sdk-bootstrap-order")
        local bare_prefix = paths.join(root, "bare-prefix")
        local rocks_tree = paths.join(root, "rocks-tree")
        files.mkdir(paths.join(bare_prefix, "bin"))

        -- Populate only rocks_tree with the installed Lua modules and DLLs
        -- (shared objects on POSIX), including lfs and Titan support.
        copy_tree(strategy, paths.join(active_prefix, "lib/lua/5.5"), paths.join(rocks_tree, "lib/lua/5.5"))
        copy_tree(strategy, paths.join(active_prefix, "share/lua/5.5"), paths.join(rocks_tree, "share/lua/5.5"))
        copy_tree(strategy, paths.join(active_prefix, "include"), paths.join(rocks_tree, "include"))

        -- Put a shadowed poisoned module in bare_prefix to prove TITAN_INSTALL_TREE wins over PREFIX.
        files.mkdir(paths.join(bare_prefix, "share/lua/5.5/titan-compiler"))
        assert(strategy:write_file(
            paths.join(bare_prefix, "share/lua/5.5/titan-compiler/browserlink.lua"),
            'error("WRONG_ROOT_PRECEDENCE: PREFIX loaded before TITAN_INSTALL_TREE", 0)\n'))

        -- Put a stale browser Lua installation in rocks_tree, while bare_prefix has no lib/browser.
        local sentinel = paths.join(rocks_tree, "lib/browser/stale_sentinel.txt")
        files.mkdir(paths.join(rocks_tree, "lib/browser/include"))
        assert(strategy:write_file(sentinel, "keep-existing-tree"))
        local _, rec_text, ar_bytes, hdrs = fixtures.record()
        assert(strategy:write_file(paths.join(rocks_tree, "lib/browser/liblua-config.txt"), rec_text))
        assert(strategy:write_file(paths.join(rocks_tree, "lib/browser/liblua.a"), ar_bytes))
        for name, content in pairs(hdrs) do
            assert(strategy:write_file(paths.join(rocks_tree, "lib/browser/include/" .. name), content))
        end

        local env = { PREFIX = bare_prefix, TITAN_INSTALL_TREE = rocks_tree, ROCKS_TREE = rocks_tree }
        if not platform.windows then
            -- A wasi-sdk and Binaryen that only report their pinned versions:
            -- discovery passes, so the missing PREFIX browser Lua is the failure.
            local sdk, binaryen = paths.join(root, "wasi-sdk"), paths.join(root, "binaryen")
            files.mkdir(paths.join(sdk, "share/wasi-sysroot"))
            assert(strategy:write_file(paths.join(sdk, "VERSION"), "34.0\nwasi-libc: fixture\n"))
            local fakes = { [paths.join(sdk, "bin/clang")] = "echo 'clang version 23.1.0-wasi-sdk'",
                [paths.join(sdk, "bin/llvm-ar")] = "exit 0", [paths.join(sdk, "bin/llvm-ranlib")] = "exit 0",
                [paths.join(sdk, "bin/wasm-ld")] = "exit 0",
                [paths.join(binaryen, "bin/wasm-opt")] = "echo 'wasm-opt version 133 (version_133)'" }
            for filename, body in pairs(fakes) do
                files.mkdir(paths.dirname(filename))
                assert(strategy:write_file(filename, "#!/bin/sh\n" .. body .. "\n"))
                assert(strategy:run({ "chmod", "0755", filename }, { stderr_to_stdout = true }).ok)
            end
            env.PATH = "/usr/bin:/bin"
            env.WASI_SDK_PATH, env.BINARYEN_ROOT, env.WASM_OPT = sdk, binaryen, ""
        end

        local res = run_with_env(strategy, env, {
            paths.join(active_prefix, platform.windows and "bin/lua.exe" or "bin/lua"), "-E",
            paths.join(repository, "scripts/browser_sdk.lua"),
            "prepare", paths.join(root, "build"),
        })
        assert.is_false(res.ok)
        assert.is_nil(res.output:find("WRONG_ROOT_PRECEDENCE", 1, true), res.output)
        assert.is_nil(res.output:find("LuaFileSystem", 1, true), res.output)
        local prefix_name = paths.to_slash(bare_prefix)
        contains(res.output, prefix_name .. "/lib/browser/liblua-config.txt")
        contains(res.output, "install it with '" .. lua_remedy .. " PREFIX=" .. bare_prefix .. "'")
        -- Existing destination files were not deleted or consumed.
        assert.equal("keep-existing-tree", strategy:read_file(sentinel))
    end)

    it("reuses a warm matching lua-browser installation and rebuilds on config, archive, or header changes", function()
        local info, why = toolchain.require()
        if not info then pending(why) return end

        local root = new_workspace("-lua-browser-reuse")
        local temp_lua = paths.join(root, "lua-5.5.1")
        local temp_prefix = paths.join(root, "prefix")
        copy_tree(strategy, paths.join(repository, "lua-5.5.1/Makefile"), paths.join(temp_lua, "Makefile"))
        copy_tree(strategy, paths.join(repository, "lua-5.5.1/src"), paths.join(temp_lua, "src"))
        copy_tree(strategy, paths.join(repository, "lua-5.5.1/tools"), paths.join(temp_lua, "tools"))

        local record_bytes = assert(strategy:read_file(info.record_path))
        local fork_rev = assert(record_bytes:match("fork_revision=([0-9a-f]+)"))
        local sdk_bin = paths.dirname(info.tools.cc[1])
        local base_env = {
            PATH = sdk_bin .. path_separator .. (os.getenv("PATH") or ""),
            FORK_REVISION = fork_rev,
            CCACHE_DISABLE = "1",
        }

        local function run_lua_browser(extra_args)
            local argv = {
                toolchain.make, "--no-print-directory", "-f", toolchain.makefile, "lua-browser",
                "PREFIX=" .. temp_prefix,
                "LUA_DIR=" .. temp_lua,
                "FORK_REVISION=" .. fork_rev,
            }
            for _, arg in ipairs(extra_args or {}) do argv[#argv + 1] = arg end
            return run_with_env(strategy, base_env, argv)
        end

        -- 1. Cold build and install into temp_prefix.
        local first = run_lua_browser()
        assert.is_true(first.ok, first.output)
        local liblua = paths.join(temp_prefix, "lib/browser/liblua.a")
        local record = paths.join(temp_prefix, "lib/browser/liblua-config.txt")
        local lua_h = paths.join(temp_prefix, "lib/browser/include/lua.h")
        local lapi_o = paths.join(temp_lua, "src/browser/obj/lapi.o")

        local stat_liblua_1 = assert(strategy:stat(liblua))
        local stat_record_1 = assert(strategy:stat(record))
        local stat_luah_1 = assert(strategy:stat(lua_h))
        local stat_lapio_1 = assert(strategy:stat(lapi_o))
        local clean_liblua_bytes = assert(strategy:read_file(liblua))
        local clean_record_bytes = assert(strategy:read_file(record))
        local clean_luah_bytes = assert(strategy:read_file(lua_h))
        contains(clean_record_bytes, "sjlj=wasm-exnref\n")
        contains(clean_record_bytes, "+exception-handling")
        contains(clean_record_bytes, "-mexception-handling -mllvm -wasm-enable-sjlj -mllvm -wasm-use-legacy-eh=false")

        -- 2. Warm matching configuration is reused without touching installed or object files,
        -- and explicit empty LUA_BROWSER_MYCFLAGS= overrides ambient MYCFLAGS.
        local warm = run_lua_browser({ "MYCFLAGS=-fPIC", "LUA_BROWSER_MYCFLAGS=" })
        assert.is_true(warm.ok, warm.output)
        assert.same(stat_liblua_1, assert(strategy:stat(liblua)))
        assert.same(stat_record_1, assert(strategy:stat(record)))
        assert.same(stat_luah_1, assert(strategy:stat(lua_h)))
        assert.same(stat_lapio_1, assert(strategy:stat(lapi_o)))

        -- 3. Corrupted installed archive AND truncated/corrupted build-tree archive (preserving !<arch>\n)
        -- are both reconstructed from objects rather than blessing corrupt bytes.
        local sha256 = require "titan-compiler.sha256"
        local support = require "titan"
        local corrupt_archive = "!<arch>\ncorrupted-wasm-archive-bytes"
        local forged_sha = sha256.hex_via(support._sha256_binary, corrupt_archive)
        local build_liblua = paths.join(temp_lua, "src/browser/liblua.a")
        assert(strategy:write_file(build_liblua, corrupt_archive))
        assert(strategy:write_file(liblua, corrupt_archive))
        assert(strategy:write_file(record, (clean_record_bytes:gsub("archive_sha256=[0-9a-f]+", "archive_sha256=" .. forged_sha))))
        local after_archive_corrupt = run_lua_browser()
        assert.is_true(after_archive_corrupt.ok, after_archive_corrupt.output)
        assert.equal(clean_liblua_bytes, assert(strategy:read_file(build_liblua)))
        assert.equal(clean_liblua_bytes, assert(strategy:read_file(liblua)))
        assert.equal(clean_record_bytes, assert(strategy:read_file(record)))

        -- 4. Malformed records and records for the legacy or implicit EH
        -- encoding configuration are rejected and regenerated cleanly.
        for _, bad_record in ipairs({
            clean_record_bytes:sub(1, -2),
            clean_record_bytes .. "# trailing comment not allowed\n",
            (clean_record_bytes:gsub("\n", "\r\n", 1)),
            clean_record_bytes:sub(1, -2) .. "\0\n",
            clean_record_bytes:sub(1, -2) .. "\255\n",
            (clean_record_bytes:gsub("# Lua 5%.5%.1 browser build record v2", "# Lua 5.5.1 browser build record v1")),
            (clean_record_bytes:gsub("sjlj=wasm%-exnref", "sjlj=wasm")),
            (clean_record_bytes:gsub(" %-mexception%-handling", "")),
            (clean_record_bytes:gsub("%-wasm%-use%-legacy%-eh=false", "-wasm-use-legacy-eh=true")),
            (clean_record_bytes:gsub("wasi_sdk_version=34", "wasi_sdk_version=33")),
            (clean_record_bytes:gsub(" %+exception%-handling", "")),
        }) do
            assert(strategy:write_file(record, bad_record))
            local repaired = run_lua_browser()
            assert.is_true(repaired.ok, repaired.output)
            assert.equal(clean_record_bytes, assert(strategy:read_file(record)))
        end

        -- 5. Corrupted installed header and extra header file are repaired from source.
        local stale_h = paths.join(temp_prefix, "lib/browser/include/stale_extra.h")
        assert(strategy:write_file(lua_h, clean_luah_bytes .. "\n/* corrupted header */\n"))
        assert(strategy:write_file(stale_h, "/* should be removed */\n"))
        local after_header_corrupt = run_lua_browser()
        assert.is_true(after_header_corrupt.ok, after_header_corrupt.output)
        assert.equal(clean_luah_bytes, assert(strategy:read_file(lua_h)))
        assert.is_nil(strategy:stat(stale_h))
        assert.equal(clean_record_bytes, assert(strategy:read_file(record)))

        -- 6. Same fork revision with changed configuration rebuilds objects and updates record.
        local changed_cfg = run_lua_browser({ "LUA_BROWSER_MYCFLAGS=-DLUA_USER_DEFAULT=1" })
        assert.is_true(changed_cfg.ok, changed_cfg.output)
        local updated_record = assert(strategy:read_file(record))
        contains(updated_record, "fork_revision=" .. fork_rev)
        contains(updated_record, "lua_defines=-DLUAI_MAXCCALLS=100 -DLUA_USER_DEFAULT=1 -DLUA_USE_BROWSER " ..
            "-DLUA_USE_OFF_T -D_WASI_EMULATED_PROCESS_CLOCKS -Dl_signalT=int")
        contains(updated_record, "cflags=-O2 -Wall -Wextra --target=wasm32-wasip1 -DLUA_USE_BROWSER " ..
            "-DLUA_USE_OFF_T -Dl_signalT=int -DLUAI_MAXCCALLS=100 -D_WASI_EMULATED_PROCESS_CLOCKS " ..
            "-mexception-handling -mllvm -wasm-enable-sjlj -mllvm -wasm-use-legacy-eh=false " ..
            "-gdwarf-4 -gline-tables-only -DLUA_USER_DEFAULT=1")

        local updated_liblua = assert(strategy:read_file(liblua))
        -- Inspect wrong effective settings using the real installer and an
        -- existing archive: rejection must precede installation, not bless it
        -- with a new record. This does not rebuild a Lua archive per bad flag.
        local configuration = paths.join(root, "rejected-config")
        for _, case in ipairs({
            { "-mno-exception-handling", "install-browser: the browser build owns the target, ABI and Wasm " ..
                "exception lowering; remove -mno-exception-handling" },
            { "-mllvm=-wasm-use-legacy-eh=true", "install-browser: the browser build owns the target, ABI and " ..
                "Wasm exception lowering; remove -mllvm=-wasm-use-legacy-eh=true" },
            { "-mllvm -wasm-use-legacy-eh=true", "install-browser: sjlj=wasm-exnref requires -mexception-handling, " ..
                "-mllvm -wasm-enable-sjlj and -mllvm -wasm-use-legacy-eh=false, with no other -mllvm option" },
            { "--target=wasm32-wasip2", "install-browser: the browser build must compile with " ..
                "--target=wasm32-wasip1, but the effective target is 'wasm32-wasip2'" },
            { "-fPIC", "install-browser: the browser build must not compile position-independent objects" },
        }) do
            local config = run_with_env(strategy, base_env, {
                toolchain.make, "-s", "--no-print-directory", "-C", paths.join(temp_lua, "src"),
                "browser-config", "BROWSER_CC=" .. info.tools.cc[1], "MYCFLAGS=" .. case[1],
            })
            assert.is_true(config.ok, config.output)
            local config_text, replacements = config.output:gsub("browser_src= %.\n",
                "browser_src= " .. paths.join(temp_lua, "src") .. "\n")
            assert.equal(1, replacements)
            assert(strategy:write_file(configuration, config_text))
            local rejected = run_with_env(strategy, base_env, {
                "sh", "-c", 'exec sh "$1" "$2" < "$3"', "sh",
                paths.join(temp_lua, "tools/install-browser.sh"),
                paths.join(temp_prefix, "lib/browser"), configuration,
            })
            assert.is_false(rejected.ok, rejected.output)
            contains(rejected.output, case[2])
            assert.equal(updated_record, strategy:read_file(record))
            assert.equal(updated_liblua, strategy:read_file(liblua))
        end
    end)

    it("clears ambient clang configuration in fork browser entrypoints and reuse without changing native goals", function()
        if platform.windows then
            pending("platform: the flag-isolation fixture uses executable POSIX shebang compiler wrappers")
            return
        end
        local info, why = toolchain.require()
        if not info then pending(why) return end
        local root = new_workspace("-lua-browser-ambient")
        local temp_lua = paths.join(root, "lua-5.5.1")
        local temp_prefix = paths.join(root, "prefix")
        for _, name in ipairs({ "Makefile", "src", "tools" }) do
            copy_tree(strategy, paths.join(repository, "lua-5.5.1", name), paths.join(temp_lua, name))
        end
        local revision = assert(assert(strategy:read_file(info.record_path)):match("fork_revision=([0-9a-f]+)"))
        -- The guard is a wasi-sdk clang to the fork: its ../VERSION names the release.
        local guarded_cc = paths.join(root, "guarded-sdk/bin/clang")
        local native_cc = paths.join(root, "native-cc")
        files.mkdir(paths.dirname(guarded_cc))
        assert(strategy:write_file(paths.join(root, "guarded-sdk/VERSION"),
            assert(strategy:read_file(paths.join(info.tools.location, "VERSION")))))
        assert(strategy:write_file(guarded_cc, [[#!/bin/sh
set -eu
for variable in CCC_OVERRIDE_OPTIONS CPATH C_INCLUDE_PATH CPLUS_INCLUDE_PATH OBJC_INCLUDE_PATH \
        LIBRARY_PATH COMPILER_PATH; do
    eval "value=\${$variable:-}"
    [ -z "$value" ] || { echo "ambient $variable reached browser compiler" >&2; exit 91; }
done
exec "$TITAN_TEST_REAL_CLANG" "$@"
]]))
        assert(strategy:write_file(native_cc, [[#!/bin/sh
set -eu
[ "${CCC_OVERRIDE_OPTIONS-}" = "$TITAN_TEST_EXPECT_OVERRIDE" ] &&
    [ "${C_INCLUDE_PATH-}" = "$TITAN_TEST_EXPECT_INCLUDE" ] || { echo "native environment changed" >&2; exit 92; }
exec cc "$@"
]]))
        assert(strategy:run({ "chmod", "0755", guarded_cc, native_cc }).ok)
        local missing_include = paths.join(root, "missing-include")
        for _, ambient in ipairs({ { CCC_OVERRIDE_OPTIONS = "# +-DTITAN_AMBIENT_OVERRIDE=1" },
                { C_INCLUDE_PATH = missing_include } }) do
            local env = {
                PATH = paths.dirname(info.tools.cc[1]) .. ":" .. (os.getenv("PATH") or ""),
                CCC_OVERRIDE_OPTIONS = ambient.CCC_OVERRIDE_OPTIONS or "",
                C_INCLUDE_PATH = ambient.C_INCLUDE_PATH or "",
                TITAN_TEST_EXPECT_OVERRIDE = ambient.CCC_OVERRIDE_OPTIONS or "",
                TITAN_TEST_EXPECT_INCLUDE = ambient.C_INCLUDE_PATH or "",
                TITAN_TEST_REAL_CLANG = info.tools.cc[1], FORK_REVISION = revision, CCACHE_DISABLE = "1",
            }
            local function run_make(directory, arguments)
                local argv = { "make", "--no-print-directory", "-C", directory }
                for _, argument in ipairs(arguments) do argv[#argv + 1] = argument end
                return run_with_env(strategy, env, argv)
            end
            local compiled = run_make(paths.join(temp_lua, "src"), {
                "-B", "browser", "BROWSER_CC=" .. guarded_cc,
            })
            assert.is_true(compiled.ok, compiled.output)
            local config = run_make(paths.join(temp_lua, "src"), {
                "-s", "browser-config", "BROWSER_CC=" .. guarded_cc,
            })
            assert.is_true(config.ok, config.output)
            local config_text, replacements = config.output:gsub("browser_src= %.\n",
                "browser_src= " .. paths.join(temp_lua, "src") .. "\n")
            assert.equal(1, replacements)
            local config_path = paths.join(root, "browser-config")
            assert(strategy:write_file(config_path, config_text))
            local installed = run_with_env(strategy, env, {
                "sh", "-c", 'exec sh "$1" "$2" < "$3"', "sh",
                paths.join(temp_lua, "tools/install-browser.sh"),
                paths.join(temp_prefix, "lib/browser"), config_path,
            })
            assert.is_true(installed.ok, installed.output)
            local delegated = run_make(temp_lua, {
                "install-browser", "PREFIX=" .. temp_prefix, "BROWSER_CC=" .. guarded_cc,
            })
            assert.is_true(delegated.ok, delegated.output)
            local archive = paths.join(temp_prefix, "lib/browser/liblua.a")
            local before = assert(strategy:stat(archive))
            local reused = run_with_env(strategy, env, {
                "make", "--no-print-directory", "lua-browser", "PREFIX=" .. temp_prefix,
                "LUA_DIR=" .. temp_lua, "LUA_BROWSER_CC=" .. guarded_cc,
                "LUA_BROWSER_AR=" .. info.tools.ar[1] .. " rc",
                "LUA_BROWSER_RANLIB=" .. info.tools.ranlib[1],
            })
            assert.is_true(reused.ok, reused.output)
            assert.same(before, assert(strategy:stat(archive)))
            local record = assert(strategy:read_file(paths.join(temp_prefix, "lib/browser/liblua-config.txt")))
            contains(record, "sjlj=wasm-exnref\n")
            contains(record, "-mexception-handling -mllvm -wasm-enable-sjlj -mllvm -wasm-use-legacy-eh=false")
            assert.is_nil(record:find("TITAN_AMBIENT_OVERRIDE", 1, true), record)
            local native = run_make(paths.join(temp_lua, "src"), { "-B", "lapi.o", "CC=" .. native_cc })
            assert.is_true(native.ok, native.output)
        end
    end)

    it("installs browser-sdk into an empty differing ROCKS_TREE and verifies archives, digests, and stack size", function()
        local info, why = toolchain.require({ node = true })
        if not info then pending(why) return end

        local root = new_workspace("-browser-sdk-e2e")
        local rocks_tree = paths.join(root, "empty-rocks-tree")
        local build_dir = paths.join(root, "browser-build")
        local app_dir = paths.join(root, "app")
        local app_out = paths.join(root, "app-out")
        files.mkdir(app_dir)
        files.mkdir(app_out)

        local sdk_bin = paths.dirname(info.tools.cc[1])
        local node_dir = paths.dirname(info.node.path)
        local sdk_env = {
            PATH = table.concat({ sdk_bin, node_dir, paths.join(info.prefix, "bin"), os.getenv("PATH") or "" },
                path_separator),
            TITAN_NODE = info.node.path,
            CCACHE_DISABLE = "1",
        }

        -- 1. Before browser-sdk: C-only --c-source work succeeds without lib/titan-browser,
        -- while linking a program fails with the exact missing-SDK diagnostic naming make browser-sdk.
        assert(strategy:write_file(paths.join(app_dir, "helper.c"), "int browser_sdk_c_only(void) { return 7; }\n"))
        assert(strategy:write_file(paths.join(app_dir, "main_app.titan"), [[
local coroutine = import "coroutine"
local test = import "test"
foreign import "titan.h"

local function body(): integer
    local lj = L.errorJmp
    while lj.previous ~= nil do
        lj = lj.previous
    end
    local floor = lj as foreign *titan_unwind_floor
    local span = (floor.stack_high as integer) - (floor.stack_low as integer)
    if span ~= (ffi.TITAN_COROUTINE_STACK_SIZE as integer) then
        return -1
    end
    return span
end

function test_browser_coroutine_stack(_context: test.Context)
    local co = coroutine.create(body, "sdk-tag")
    local res: integer = co:resume()
    test.assert(res == 262144, "expected 256 KiB browser coroutine stack allocation and macro")
end
]]))

        local no_sdk_root = paths.join(root, "no-sdk-tree")
        copy_tree(strategy, paths.join(info.prefix, "lib/browser"), paths.join(no_sdk_root, "lib/browser"))
        copy_tree(strategy, paths.join(info.prefix, "include"), paths.join(no_sdk_root, "include"))

        local c_only_res = run_with_env(strategy, {
            PATH = sdk_env.PATH,
            TITAN_ROOT = no_sdk_root,
            TITAN_PROBE_CACHE_DISABLE = "1",
        }, {
            info.compiler, "--target", "browser",
            "--output", app_out, "-c", "--incremental", "--print-c-objects",
            "--c-source", paths.join(app_dir, "helper.c"),
        })
        assert.is_true(c_only_res.ok, c_only_res.output)
        local c_obj_path = assert(c_only_res.output:match("([^\r\n]+)[\r\n]*$"))
        assert.equal("file", strategy:stat(c_obj_path).kind)

        local link_missing_res = run_with_env(strategy, {
            PATH = sdk_env.PATH,
            PREFIX = info.prefix,
            ROCKS_TREE = no_sdk_root,
            TITAN_ROOT = no_sdk_root,
            TITAN_PROBE_CACHE_DISABLE = "1",
        }, {
            info.compiler, "--target", "browser",
            "--tree", app_dir .. ";" .. repository, "--output", app_out,
            "--exe", paths.join(app_out, "app.mjs"),
            "--test", "main_app",
        })
        assert.is_false(link_missing_res.ok)
        local sdk_prefix = paths.to_slash(no_sdk_root)
        local runtime = sdk_prefix .. "/lib/titan-browser/" .. version.TITAN_LIBRARY_VERSION .. "/libtitan.a"
        contains(link_missing_res.output,
            string.format("browser SDK is incomplete: missing %q; run '%s PREFIX=%s ROCKS_TREE=%s'",
                runtime, sdk_remedy, no_sdk_root, no_sdk_root))

        local link_empty_rocks_res = run_with_env(strategy, {
            PATH = sdk_env.PATH,
            PREFIX = info.prefix,
            ROCKS_TREE = "",
            TITAN_ROOT = no_sdk_root,
            TITAN_PROBE_CACHE_DISABLE = "1",
        }, {
            info.compiler, "--target", "browser",
            "--tree", app_dir .. ";" .. repository, "--output", app_out,
            "--exe", paths.join(app_out, "app.mjs"),
            "--test", "main_app",
        })
        assert.is_false(link_empty_rocks_res.ok)
        contains(link_empty_rocks_res.output,
            string.format("browser SDK is incomplete: missing %q; run '%s PREFIX=%s'",
                runtime, sdk_remedy, no_sdk_root))
        assert.is_nil(link_empty_rocks_res.output:find("ROCKS_TREE=", 1, true), link_empty_rocks_res.output)

        -- An explicit old Node is diagnosed, and an old Node later on PATH
        -- must not override the qualifying Node found first.
        local fake_node_dir = paths.join(root, "fake-node24")
        local bad_node, bad_version = paths.join(fake_node_dir, "node"), "v24.19.0"
        local candidate_path
        files.mkdir(fake_node_dir)
        if platform.windows then
            -- Windows runs no shebang scripts: build the old Node with the native compiler.
            local source = paths.join(root, "fake-node24.c")
            bad_node = bad_node .. ".exe"
            assert(strategy:write_file(source,
                '#include <stdio.h>\nint main(void) { puts("v24.19.0"); return 0; }\n'))
            local built = strategy:run({ os.getenv("CC") or "gcc", source, "-o", bad_node }, { stderr_to_stdout = true })
            assert.is_true(built.ok, built.output or built.diagnostic)
            candidate_path = table.concat({ node_dir, fake_node_dir, sdk_env.PATH }, path_separator)
        else
            local good_node_dir = paths.join(root, "node26")
            files.mkdir(good_node_dir)
            assert(strategy:write_file(bad_node, "#!/bin/sh\necho 'v24.19.0'\n"))
            assert(strategy:run({ "chmod", "0755", bad_node }, { stderr_to_stdout = true }).ok)
            assert(lfs.link(info.node.path, paths.join(good_node_dir, "node"), true))
            candidate_path = table.concat({ good_node_dir, fake_node_dir, sdk_env.PATH }, path_separator)
        end

        local stale_directory = driver.installed_paths(rocks_tree, "browser").titan_bin
        files.mkdir(stale_directory)
        local retired = { "analysis-target", "sdk-digests", "build-profile", "absent-modules", "titan.a" }
        for _, name in ipairs(retired) do files.write(paths.join(stale_directory, name), "previous publication\n") end

        local bad_node_res = run_with_env(strategy, {
            PATH = sdk_env.PATH,
            TITAN_NODE = bad_node,
            CCACHE_DISABLE = "1",
        }, {
            toolchain.make, "--no-print-directory", "-f", toolchain.makefile, "browser-sdk",
            "PREFIX=" .. info.prefix,
            "ROCKS_TREE=" .. rocks_tree,
            "TITAN_BROWSER_BUILD_DIR=" .. build_dir,
            "TITAN_BUILD_PROFILE=validation",
        })
        assert.is_false(bad_node_res.ok)
        contains(bad_node_res.output, "reports " .. bad_version ..
            "; expected Node 26 or newer; set TITAN_NODE to a Node 26 or newer executable")
        for _, name in ipairs(retired) do assert.is_nil(strategy:lstat(paths.join(stale_directory, name)), name) end

        -- An interrupted publication leaves no admission markers. Rebuild it
        -- under a restrictive POSIX umask with the qualifying Node on PATH.
        local sdk_argv = {
            toolchain.make, "--no-print-directory", "-f", toolchain.makefile, "browser-sdk",
            "PREFIX=" .. info.prefix,
            "ROCKS_TREE=" .. rocks_tree,
            "TITAN_BROWSER_BUILD_DIR=" .. build_dir,
            "TITAN_BUILD_PROFILE=validation",
        }
        if not platform.windows then
            local command = { "sh", "-c", 'umask 0077; exec "$@"', "sh" }
            for _, argument in ipairs(sdk_argv) do command[#command + 1] = argument end
            sdk_argv = command
        end
        local sdk_res = run_with_env(strategy, {
            PATH = candidate_path,
            TITAN_NODE = "",
            CCACHE_DISABLE = "1",
            -- Both ambient spellings must be replaced, not appended to the
            -- browser provider's lpeglabel-only include policy.
            TITAN_EXTRA_CPPFLAGS = "-include /missing/ambient-titan-cppflags.h",
            CPPFLAGS = "-include /missing/ambient-cppflags.h",
        }, sdk_argv)
        assert.is_true(sdk_res.ok, sdk_res.output)

        -- The browser install creates only its own native helper on Windows.
        local host_files = platform.windows and browserlink.windows_runner_files(version.TITAN_LIBRARY_VERSION) or {}
        if platform.windows then
            local native_tree = paths.join(rocks_tree, "lib/titan", version.TITAN_LIBRARY_VERSION)
            assert.same({ "_titan_browser" }, strategy:list(native_tree))
            assert.same({ "windows_job.dll" }, strategy:list(paths.join(native_tree, "_titan_browser")))
        else
            assert.is_nil(strategy:stat(paths.join(rocks_tree, "lib/titan")))
        end

        -- Staged browser Lua in rocks_tree matches PREFIX/lib/browser.
        local browser_paths = driver.installed_paths(rocks_tree, "browser")
        assert.equal(
            assert(strategy:read_file(paths.join(info.prefix, "lib/browser/liblua.a"))),
            assert(strategy:read_file(browser_paths.liblua)))
        assert.equal(
            assert(strategy:read_file(paths.join(info.prefix, "lib/browser/liblua-config.txt"))),
            assert(strategy:read_file(browser_paths.lua_record)))

        -- Common Titan headers were staged without copying native Lua headers into include/.
        for _, rel in ipairs({ "minicoro.h", "titan.h", "transfer.h", "titan/ffi.h", "titan/scope.h", "titan/browser.h" }) do
            assert.equal("file", strategy:stat(paths.join(browser_paths.include, rel)).kind, rel)
        end
        assert.is_nil(strategy:stat(paths.join(browser_paths.include, "lua.h")))

        -- Inspect libtitan.a, libtitan-lpeglabel.a, and titan.a.
        local assets = browserlink.sdk_assets(browser_paths)
        assert.equal(
            assert(strategy:read_file(paths.join(repository, "titan-runtime/browser/titan-protobuf.mjs"))),
            assert(strategy:read_file(paths.join(browser_paths.titan_bin, "titan-protobuf.mjs"))))
        -- The storage runtime's sources are copied as they are; the SQLite
        -- service is the reviewed reactor, with SQLite nowhere else.
        for key, name in pairs({ vfs = "titan-browser-vfs.mjs", sql = "titan-browser-sql.mjs",
                storage_worker = "titan-storage-worker.mjs", process = "titan-browser-process.mjs",
                threads = "titan-browser-thread.mjs" }) do
            assert.equal(assert(strategy:read_file(paths.join(repository, "titan-runtime/browser", name))),
                assert(strategy:read_file(assets[key])), name)
        end
        assert(dofile(paths.join(repository, "scripts/browser_stdlib.lua")).check_service(
            assert(strategy:read_file(assets.sqlite_service)), assets.sqlite_service))
        contains(sdk_res.output, "browser-sdk: SQLite service passed (")
        local absent_lines = {}
        for _, row in ipairs(dofile(paths.join(repository, "scripts/browser_stdlib.lua")).status_inventory.modules) do
            if row[2] == "absent" then absent_lines[#absent_lines + 1] = row[1] .. "\t" .. row.reason .. "\n" end
        end
        assert.equal(table.concat(absent_lines),
            assert(strategy:read_file(paths.join(browser_paths.titan_bin, "absent-modules"))))
        -- The uninstaller owns exactly the files the SDK build writes here.
        local installer = assert(loadfile(paths.join(repository, "scripts/titan_install.lua")))()
        local owned, written = {}, assert(strategy:list(browser_paths.titan_bin))
        for _, name in ipairs(installer.browser_sdk_owned) do owned[#owned + 1] = name end
        table.sort(owned)
        table.sort(written)
        assert.same(owned, written)
        if not platform.windows then
            for _, name in ipairs(owned) do
                assert.equal(name == "titan-browser-run" and "rwxr-xr-x" or "rw-r--r--",
                    lfs.attributes(paths.join(browser_paths.titan_bin, name), "permissions"), name)
            end
        end
        local expected_fp = fixtures.fingerprint()

        local runtime_ar = assert(staticmetadata.scan_archive(assets.runtime, { target = expected_fp }))
        local runtime_names = {}
        for i, m in ipairs(runtime_ar.members) do runtime_names[i] = m.display_name end
        assert.same(EXPECTED_RUNTIME_MEMBERS, runtime_names)
        assert_no_forbidden_symbols(assets.runtime, runtime_ar)

        local lpeg_ar = assert(staticmetadata.scan_archive(assets.lpeglabel, { target = expected_fp }))
        local lpeg_names = {}
        local lpeg_defined = {}
        for i, m in ipairs(lpeg_ar.members) do
            lpeg_names[i] = m.display_name
            for _, sym in ipairs(m.object.symbols or {}) do
                if sym.defined and sym.binding == "global" then
                    lpeg_defined[sym.name] = true
                end
            end
        end
        assert.same(EXPECTED_LPEGLABEL_MEMBERS, lpeg_names)
        for sym_name in pairs(EXPECTED_LPEGLABEL_SYMBOLS) do
            assert.is_true(lpeg_defined[sym_name], "missing LPegLabel symbol " .. sym_name)
        end
        assert_no_forbidden_symbols(assets.lpeglabel, lpeg_ar)

        local provider_ar = assert(staticmetadata.scan_archive(assets.provider, {
            expected_abi = version.TITAN_ABI_VERSION,
            target = expected_fp,
        }))
        assert(driver.validate_browser_provider(provider_ar))
        assert.same(EXPECTED_PROVIDER_MODULES, provider_ar.key_order)
        local compiler_members, native_payload_members = {}, {}
        for _, member in ipairs(provider_ar.members) do
            if member.object.metadata then
                local record = assert(objectmetadata.read(member.bytes, member.display_name))
                local stem = assert(member.display_name:match("^(.*)%.o$"))
                for _, part in ipairs(assert(record.object_metadata.parts)) do
                    compiler_members[stem .. part.object_suffix] = true
                end
            end
        end
        for _, member in ipairs(provider_ar.members) do
            if not compiler_members[member.display_name] then
                native_payload_members[#native_payload_members + 1] = member.display_name
            end
        end
        table.sort(native_payload_members)
        assert.same(EXPECTED_LPEGLABEL_MEMBERS, native_payload_members)
        assert_no_forbidden_symbols(assets.provider, provider_ar)
        assert.is_nil(strategy:stat(browser_paths.titan_bin .. "/titan.so"))
        assert.is_nil(strategy:stat(browser_paths.titan_bin .. "/titan.dll"))

        -- Verify sdk-digests was written last and covers the exact full installed file set
        -- (Lua archive/record/27 headers + 5 common Titan headers + browser SDK assets).
        local sha256 = require "titan-compiler.sha256"
        local support = require "titan"
        local digest_ctx = {
            io = strategy,
            cache_adapter = {
                sha256_binary = support._sha256_binary,
                sha256_stream = support._sha256_stream,
            },
        }
        local analysis_file = paths.join(browser_paths.titan_bin, "analysis-target")
        local absent_file = paths.join(browser_paths.titan_bin, "absent-modules")
        local semantic_bytes = assert(strategy:read_file(analysis_file))
        local semantic = assert(browser.decode_analysis(digest_ctx, semantic_bytes))
        local live = assert(browser.build(digest_ctx, {
            paths = browser_paths, build_profile = "validation",
        }))
        assert.same(browser.export(live.fingerprint), semantic.fingerprint)
        assert.same(browser.export(live.profile_data), semantic.profile_data)
        assert.equal(live.lua.record.headers_sha256, semantic.lua.headers_sha256)
        assert.equal(live.lua.record.lua_defines, semantic.lua.defines)
        assert.equal(live.lua.record.numeric, semantic.lua.numeric)
        assert.equal(live.lua.record.fork_revision, semantic.lua.fork_revision)
        assert.equal(live.tools.version, semantic.wasi_sdk_version)
        assert.equal(version.TITAN_ABI_VERSION, semantic.abi)
        assert.equal(version.TITAN_VERSION, semantic.release)
        assert.equal("validation", semantic.build_profile)
        assert.equal(incremental.file_digest(digest_ctx, assets.provider), semantic.provider_sha256)
        assert.equal(incremental.file_digest(digest_ctx, absent_file), semantic.absent_sha256)
        for _, producer_path in ipairs({ rocks_tree, info.prefix, build_dir, repository, sdk_bin, info.tools.location,
                info.tools.cc[1], info.tools.optimizer.argv[1] }) do
            assert.is_nil(semantic_bytes:find(producer_path, 1, true), producer_path)
        end
        assert.is_nil(browser.decode_analysis(digest_ctx, semantic_bytes:sub(1, -2)))

        local relocated = driver.installed_paths(paths.join(root, "relocated editor SDK"), "browser")
        for _, name in ipairs({ "analysis-target", "absent-modules", "titan.a" }) do
            copy_tree(strategy, paths.join(browser_paths.titan_bin, name), paths.join(relocated.titan_bin, name))
        end
        local offline = setmetatable({
            run = function() error({ unexpected = "browser semantic admission started a process" }) end,
        }, { __index = strategy })
        local moved = assert(driver.browser_analysis_target(relocated.root, { io = offline }))
        assert.equal(assert(strategy:realpath(paths.join(relocated.titan_bin, "titan.a"))), moved.provider_file)
        assert.is_nil(strategy:lstat(relocated.sdk_digests))
        assert.is_nil(strategy:lstat(relocated.liblua))

        assert(incremental.load_sdk_digests(digest_ctx, assets.sdk_digests))
        local recorded = assert(digest_ctx.incremental and digest_ctx.incremental.sdk)
        assert.is_nil(recorded.files[assert(strategy:realpath(assets.sdk_digests))])

        local expected_digest_files = {
            browser_paths.liblua,
            browser_paths.lua_record,
            analysis_file,
            absent_file,
            paths.join(browser_paths.titan_bin, "titan-protobuf.mjs"),
        }
        local staged_lua_headers = assert(strategy:list(browser_paths.lua_source))
        table.sort(staged_lua_headers)
        assert.equal(27, #staged_lua_headers)
        for _, name in ipairs(staged_lua_headers) do
            expected_digest_files[#expected_digest_files + 1] = paths.join(browser_paths.lua_source, name)
        end
        for _, rel in ipairs({ "minicoro.h", "titan.h", "transfer.h", "titan/ffi.h", "titan/scope.h", "titan/browser.h" }) do
            expected_digest_files[#expected_digest_files + 1] = paths.join(browser_paths.include, rel)
        end
        for _, key in ipairs({
            "runtime", "factory", "loader", "runner", "runner_module", "node_worker", "page",
            "vfs", "sql", "storage_worker", "sqlite_service", "process", "threads",
            "build_profile", "lpeglabel", "provider",
        }) do
            expected_digest_files[#expected_digest_files + 1] = assets[key]
        end
        for _, relative in ipairs(host_files) do
            expected_digest_files[#expected_digest_files + 1] = paths.join(rocks_tree, relative)
        end
        local expected_real_set = {}
        for _, filepath in ipairs(expected_digest_files) do
            local real = assert(strategy:realpath(filepath))
            expected_real_set[real] = true
            local entry = assert(recorded.files[real], "missing digest entry for " .. filepath)
            assert.equal(sha256.hex_via(support._sha256_binary, assert(strategy:read_file(real))), entry.digest)
            local live_obs = assert(incremental.observation(digest_ctx, real, false))
            assert.equal(live_obs.size, entry.observation.size)
            assert.equal(live_obs.mtime_ns, entry.observation.mtime_ns)
            assert.equal(live_obs.ino, entry.observation.ino)
        end
        local recorded_count = 0
        for real_key in pairs(recorded.files) do
            assert.is_true(expected_real_set[real_key], "unexpected sdk-digests key: " .. real_key)
            recorded_count = recorded_count + 1
        end
        assert.equal(#expected_digest_files, recorded_count)
        -- 3. Link and execute the test image against the newly staged ROCKS_TREE SDK.
        local test_exe = paths.join(app_out, "stack_test.mjs")
        local build_test = run_with_env(strategy, {
            PATH = sdk_env.PATH,
            TITAN_NODE = info.node.path,
            PREFIX = info.prefix,
            ROCKS_TREE = rocks_tree,
            TITAN_ROOT = rocks_tree,
            TITAN_PROBE_CACHE_DISABLE = "1",
        }, {
            info.compiler, "--target", "browser", "-q",
            "--tree", app_dir, "--output", app_out, "--exe", test_exe,
            "--test", "main_app",
        })
        assert.is_true(build_test.ok, build_test.output)
        local run_test = run_with_env(strategy, sdk_env,
            browserlink.runner_argv(assets.runner, "--engine", "node", test_exe))
        assert.is_true(run_test.ok, run_test.output)
        contains(run_test.output, "[       OK ] main_app.test_browser_coroutine_stack")
        contains(run_test.output, "[  PASSED  ] 1 test.")

        -- 3b. Publish a browser library from a catch-bearing Titan module plus a setjmp C helper
        -- alongside non-setjmp counterparts: exnref SJLJ objects carry the same feature fingerprint.
        local sjlj_src = paths.join(root, "sjlj-src")
        local sjlj_out = paths.join(root, "sjlj-out")
        files.mkdir(paths.join(sjlj_src, "sjlj_pkg"))
        files.mkdir(sjlj_out)
        assert(strategy:write_file(paths.join(sjlj_src, "sjlj_helper.c"), [[
#include <setjmp.h>
int sjlj_c_helper(int x) {
    jmp_buf buf;
    if (setjmp(buf) == 0) {
        if (x < 0) longjmp(buf, 1);
        return x + 10;
    }
    return -1;
}
]]))
        assert(strategy:write_file(paths.join(sjlj_src, "plain_helper.c"), [[
int plain_c_helper(int x) {
    return x * 2;
}
]]))
        assert(strategy:write_file(paths.join(sjlj_src, "sjlj_pkg/catcher.titan"), [[
function safe_add(a: integer, b: integer): integer
    local sum = a + b
    do
        if sum < 0 then raise "negative" end
    catch
        return 0
    end
    return sum
end
]]))
        assert(strategy:write_file(paths.join(sjlj_src, "sjlj_pkg/plain.titan"), [[
function double_val(a: integer): integer
    return a * 2
end
]]))
        local c_objs_res = run_with_env(strategy, {
            PATH = sdk_env.PATH,
            TITAN_NODE = info.node.path,
            PREFIX = info.prefix,
            ROCKS_TREE = rocks_tree,
            TITAN_ROOT = rocks_tree,
            TITAN_PROBE_CACHE_DISABLE = "1",
        }, {
            info.compiler, "--target", "browser", "-q",
            "--output", sjlj_out, "-c", "--incremental", "--print-c-objects",
            "--c-source", paths.join(sjlj_src, "sjlj_helper.c"),
            "--c-source", paths.join(sjlj_src, "plain_helper.c"),
        })
        assert.is_true(c_objs_res.ok, c_objs_res.output)
        local sjlj_c_obj, plain_c_obj = c_objs_res.output:match("^([^\r\n]+)\r?\n([^\r\n]+)")
        assert.is_string(sjlj_c_obj)
        assert.is_string(plain_c_obj)

        local pub_lib_res = run_with_env(strategy, {
            PATH = sdk_env.PATH,
            TITAN_NODE = info.node.path,
            PREFIX = info.prefix,
            ROCKS_TREE = rocks_tree,
            TITAN_ROOT = rocks_tree,
            TITAN_PROBE_CACHE_DISABLE = "1",
        }, {
            info.compiler, "--target", "browser", "-q",
            "--tree", sjlj_src, "--output", sjlj_out, "--incremental",
            "--c-source", paths.join(sjlj_src, "sjlj_helper.c"),
            "--c-source", paths.join(sjlj_src, "plain_helper.c"),
            "sjlj_pkg.catcher", "sjlj_pkg.plain",
        })
        assert.is_true(pub_lib_res.ok, pub_lib_res.output)

        local catcher_obj = assert(staticmetadata.classify_object(
            assert(strategy:read_file(paths.join(sjlj_out, "sjlj_pkg/catcher.o"))), "catcher.o", expected_fp))
        local plain_mod_obj = assert(staticmetadata.classify_object(
            assert(strategy:read_file(paths.join(sjlj_out, "sjlj_pkg/plain.o"))), "plain.o", expected_fp))
        local sjlj_helper_obj = assert(staticmetadata.classify_object(
            assert(strategy:read_file(sjlj_c_obj)), "sjlj_helper.o", expected_fp))
        local plain_helper_obj = assert(staticmetadata.classify_object(
            assert(strategy:read_file(plain_c_obj)), "plain_helper.o", expected_fp))

        -- Clang marks an object that may use setjmp as unable to share
        -- memory: every object carries the record's exnref features exactly,
        -- plus at most that one negative marker, never atomics or shared memory.
        for _, object in ipairs({ catcher_obj, plain_mod_obj, sjlj_helper_obj, plain_helper_obj }) do
            local features = object.fingerprint.features
            assert(staticmetadata.fingerprint_matches(object.fingerprint, expected_fp))
            assert.equal(fixtures.features, (features:gsub(" %-shared%-mem$", "")))
        end

        local sjlj_archive_path = paths.join(sjlj_out, "sjlj_pkg.a")
        local scanned_untargeted = assert(staticmetadata.scan_archive(sjlj_archive_path))
        local scanned_targeted = assert(staticmetadata.scan_archive(sjlj_archive_path, {
            expected_abi = version.TITAN_ABI_VERSION,
            target = expected_fp,
        }))
        assert(driver.validate_browser_provider(scanned_targeted))
        assert.same({ "sjlj_pkg.catcher", "sjlj_pkg.plain" }, scanned_untargeted.key_order)
        assert.equal(4, #scanned_targeted.members)

    end)

    -- D14 and the image binding: a pure image ships no storage runtime; one
    -- importing titan.lua embeds the filesystem and publishes the worker; one
    -- importing titan.sqlite3's retirement adds the SQLite service, which the
    -- worker verifies by digest. Relinks retire only companions Titan wrote,
    -- and the final-link certificate records present and absent companions.
    it("publishes storage companions only for images that link them and retires only Titan's", function()
        local info, why = toolchain.require({ node = true, sdk = true })
        if not info then pending(why) return end
        local root = new_workspace("-browser-storage")
        local out = paths.join(root, "out")
        local image, wasm = paths.join(out, "app.mjs"), paths.join(out, "app.wasm")
        local worker, sqlite = browserlink.companion_names(wasm)
        local assets = browserlink.sdk_assets(driver.installed_paths(paths.dirname(paths.dirname(
            paths.dirname(info.sdk_root))), "browser"))
        local function write(name, text) assert(strategy:write_file(paths.join(root, name), text)) end
        write("pure.titan", 'local io = import "io"\n\nfunction main(args: {string}): integer\n' ..
            '  io.print("pure")\n  return 0\nend\n')
        write("withlua.titan", 'local io = import "io"\nlocal lua = import "lua"\n\n' ..
            'function main(args: {string}): integer\n  local state = lua.new()\n  state:close()\n' ..
            '  io.print("lua")\n  return 0\nend\n')
        write("sql_probe.h", "#ifndef SQL_PROBE_H\n#define SQL_PROBE_H\nvoid sql_probe(int run);\n#endif\n")
        write("sql_probe.c", '#include <stdint.h>\n#include "sql_probe.h"\n' ..
            '__attribute__((import_module("env"), import_name("titan_browser_sql_retire_sync")))\n' ..
            "void titan_browser_sql_retire_sync(int32_t state, int64_t conn_id);\n" ..
            "void sql_probe(int run) { if (run > 1000) titan_browser_sql_retire_sync(0, 0); }\n")
        write("withsql.titan", 'local io = import "io"\nforeign import "sql_probe.h"\n\n' ..
            'function main(args: {string}): integer\n  ffi.sql_probe(#args)\n  io.print("sql")\n  return 0\nend\n')
        local function link(module)
            local argv = { info.compiler, "--target", "browser", "-v", "--incremental", "--tree", root,
                "--output", out, "--exe", image }
            if module == "withsql" then
                argv[#argv + 1] = "--c-source"
                argv[#argv + 1] = paths.join(root, "sql_probe.c")
            end
            argv[#argv + 1] = module
            return strategy:run(argv, { stderr_to_stdout = true })
        end
        local function build(module)
            local result = link(module)
            assert.is_true(result.ok, result.output)
            return result.output:find("Titan link hit ", 1, true) ~= nil
        end
        local function run_image()
            return run_with_env(strategy, { TITAN_NODE = info.node.path },
                browserlink.runner_argv(assets.runner, "--engine", "node", image))
        end
        local function storage_imports()
            local inventory = assert(browserlink.image_inventory(assert(strategy:read_file(wasm))))
            return browserlink.storage(inventory.imports)
        end
        local function identity() return assert(assert(strategy:read_file(image)):match('identity: "(%x+)"')) end
        local worker_source = assert(strategy:read_file(assets.storage_worker))
        local service = assert(strategy:read_file(assets.sqlite_service))

        -- A pure image: 0 B of storage runtime.
        assert.is_false(build("pure"))
        assert.is_nil(storage_imports())
        assert.is_nil(strategy:lstat(worker))
        assert.is_nil(strategy:lstat(sqlite))
        local module = assert(strategy:read_file(image))
        for _, absent in ipairs({ "titanBrowserStorage", "titanBrowserSql", "titanBrowserProcess", "worker.mjs", "sqlite3.wasm" }) do
            assert.is_nil(module:find(absent, 1, true), absent)
        end
        local result = run_image()
        assert.is_true(result.ok, result.output)
        assert.equal("pure\n", result.output)
        assert.is_true(build("pure"))

        -- titan.lua links the filesystem: the worker, no SQLite service.
        assert.is_false(build("withlua"))
        assert.equal("vfs", storage_imports())
        assert.equal(browserlink.worker_module(worker_source, identity()), assert(strategy:read_file(worker)))
        assert.is_nil(strategy:lstat(sqlite))
        module = assert(strategy:read_file(image))
        contains(module, 'storage: titanBrowserStorage, worker: "app.worker.mjs",\n    process: titanBrowserProcess, moduleUrl: import.meta.url});')
        assert.is_nil(module:find("titanBrowserSql", 1, true))
        result = run_image()
        assert.is_true(result.ok, result.output)
        assert.equal("lua\n", result.output)
        -- A deleted companion is not up to date.
        assert.is_true(build("withlua"))
        assert(os.remove(worker))
        assert.is_false(build("withlua"))
        assert.equal(browserlink.worker_module(worker_source, identity()), assert(strategy:read_file(worker)))

        -- SQLite adds the service, named by its digest; the worker refuses other bytes.
        assert.is_false(build("withsql"))
        assert.equal("sql", storage_imports())
        assert.equal(service, assert(strategy:read_file(sqlite)))
        assert.equal(browserlink.worker_module(worker_source, identity()), assert(strategy:read_file(worker)))
        module = assert(strategy:read_file(image))
        assert.equal(require("titan-compiler.sha256").hex_via(require("titan")._sha256_binary, service),
            browserlink.embedded_sqlite_digest(module))
        contains(module, "\nfunction titanBrowserSql(storage)")
        result = run_image()
        assert.is_true(result.ok, result.output)
        assert.equal("sql\n", result.output)
        assert(strategy:write_file(sqlite, service:sub(1, -2) .. string.char((service:byte(-1) + 1) % 256)))
        result = run_image()
        assert.is_false(result.ok)
        contains(result.output, "digest")
        assert(strategy:write_file(sqlite, service))

        -- Dropping SQLite retires the service the predecessor named; dropping
        -- the filesystem retires the worker carrying Titan's sentinel.
        assert.is_false(build("withlua"))
        assert.is_nil(strategy:lstat(sqlite))
        assert.equal("file", strategy:lstat(worker).kind)
        assert.is_false(build("pure"))
        assert.is_nil(strategy:lstat(worker))
        assert.is_true(build("pure"))

        -- Files of those names that Titan did not write stay; a stale Titan
        -- worker beside a pure image is not up to date and retires.
        assert(strategy:write_file(worker, "// the user's worker\n"))
        assert(strategy:write_file(sqlite, "the user's bytes"))
        assert.is_false(build("pure"))
        assert.equal("// the user's worker\n", assert(strategy:read_file(worker)))
        assert.equal("the user's bytes", assert(strategy:read_file(sqlite)))
        assert(os.remove(sqlite))
        assert(strategy:write_file(worker, browserlink.worker_module(worker_source, identity())))
        assert.is_false(build("pure"))
        assert.is_nil(strategy:lstat(worker))
        assert.is_nil(strategy:lstat(sqlite))
        result = run_image()
        assert.is_true(result.ok, result.output)
        assert.equal("pure\n", result.output)

        -- A link that would replace a companion Titan did not write fails
        -- before touching any predecessor: the whole output set stays.
        local function outputs()
            local bytes = {}
            for _, name in ipairs({ image, wasm, wasm .. ".map", wasm .. ".trace.gz", worker, sqlite }) do
                bytes[name] = strategy:read_file(name) or false
            end
            return bytes
        end
        local function refused(module, filename)
            local before = outputs()
            local failed = link(module)
            assert.is_false(failed.ok, failed.output)
            contains(failed.output, "browser output '" .. filename .. "' exists but Titan did not write it; " ..
                "move it away or link the image under another name")
            assert.same(before, outputs())
        end
        assert(strategy:write_file(worker, "// the user's worker\n"))
        refused("withlua", worker)
        refused("withsql", worker)
        assert(os.remove(worker))
        assert.is_false(build("withlua"))
        assert(strategy:write_file(sqlite, "the user's bytes"))
        refused("withsql", sqlite)
        -- Not even bytes equal to the service this link publishes: only the
        -- predecessor module's digest proves that Titan wrote the file.
        assert(strategy:write_file(sqlite, service))
        refused("withsql", sqlite)
        assert(os.remove(sqlite))
        assert.is_false(build("withsql"))
        -- A later SQLite link replaces the service its predecessor names.
        write("withsql.titan", 'local io = import "io"\nforeign import "sql_probe.h"\n\n' ..
            'function main(args: {string}): integer\n  ffi.sql_probe(#args)\n  io.print("sql again")\n  return 0\nend\n')
        assert.is_false(build("withsql"))
        assert.equal(service, assert(strategy:read_file(sqlite)))
        result = run_image()
        assert.is_true(result.ok, result.output)
        assert.equal("sql again\n", result.output)
    end)

    it("gates browser thread runtime on post-wasm-opt imports with zero overhead for unlinked images", function()
        local info, why = toolchain.require({ node = true, sdk = true })
        if not info then pending(why) return end
        local checks = dofile(paths.join(repository, "scripts/browser_stdlib.lua"))
        local root = new_workspace("-browser-thread-gate")
        local out = paths.join(root, "out")
        local function write(name, text) assert(strategy:write_file(paths.join(root, name), text)) end
        write("minimal.titan", "function main(args: {string}): integer\n  return #args\nend\n")
        write("io_os.titan", 'local io = import "io"\nlocal os = import "os"\n\n' ..
            'function main(args: {string}): integer\n  local v? = os.getenv("TITAN_PROBE")\n' ..
            '  io.print(v or "ok", #args)\n  return 0\nend\n')
        write("transfer_app.titan", 'local io = import "io"\nlocal transfer = import "transfer"\n\n' ..
            'record Box\n  const n: integer\nend\n\n' ..
            'function main(args: {string}): integer\n' ..
            '  local out: Box = transfer.TransferValue.from_value(Box(#args)):to_value()\n' ..
            '  io.print(out.n)\n  return 0\nend\n')
        write("fs_app.titan", 'local fs = import "fs"\nlocal io = import "io"\n\n' ..
            'function main(args: {string}): integer\n  local f = fs.open("/tmp/t2_probe.txt", "w")\n' ..
            '  defer f:close()\n  f:write("ok")\n  io.print(#args)\n  return 0\nend\n')
        write("sqlite3_app.titan", 'local io = import "io"\nlocal sqlite3 = import "sqlite3"\n\n' ..
            'function main(args: {string}): integer\n  local db = sqlite3.connect(":memory:")\n' ..
            '  defer db:close()\n  io.print(db:get_autocommit(), #args)\n  return 0\nend\n')
        write("thread_probe.h", "#ifndef THREAD_PROBE_H\n#define THREAD_PROBE_H\nint thread_probe(int run);\n#endif\n")
        write("thread_probe.c", '#include <stdint.h>\n#include "thread_probe.h"\n' ..
            '__attribute__((import_module("env"), import_name("titan_browser_thread_channel_is_closed")))\n' ..
            "int32_t titan_browser_thread_channel_is_closed(uint32_t chan);\n" ..
            '__attribute__((import_module("env"), import_name("titan_browser_thread_status")))\n' ..
            "int32_t titan_browser_thread_status(uint32_t ctrl, uint32_t set_flags, uint32_t *sk, " ..
            "uint32_t *fl, int32_t *sseq, int32_t *rseq);\n" ..
            "int thread_probe(int run) {\n" ..
            "  if (run > 1000) {\n" ..
            "    uint32_t sk = 0, fl = 0; int32_t sseq = 0, rseq = 0;\n" ..
            "    return titan_browser_thread_channel_is_closed(0) + " ..
            "titan_browser_thread_status(0, 0, &sk, &fl, &sseq, &rseq);\n" ..
            "  }\n  return 0;\n}\n")
        write("withthread.titan", 'foreign import "thread_probe.h"\n\n' ..
            "function main(args: {string}): integer\n  return ffi.thread_probe(#args)\nend\n")

        local function build(module, exe_name, c_source)
            local exe = paths.join(out, exe_name .. ".mjs")
            local argv = { info.compiler, "--target", "browser", "-q", "--incremental", "--tree", root,
                "--output", out, "--exe", exe }
            if c_source then
                argv[#argv + 1] = "--c-source"
                argv[#argv + 1] = paths.join(root, c_source)
            end
            argv[#argv + 1] = module
            local result = strategy:run(argv, { stderr_to_stdout = true })
            assert.is_true(result.ok, result.output)
            return exe, paths.join(out, exe_name .. ".wasm")
        end

        for _, case in ipairs({
            { name = "minimal", classes = { "entry" } },
            { name = "io_os", classes = { "entry" } },
            { name = "transfer_app", classes = { "entry" } },
            { name = "fs_app", classes = { "entry", "vfs" } },
            { name = "sqlite3_app", classes = { "entry", "vfs", "sqlite3" } },
        }) do
            local mjs_path, wasm_path = build(case.name, case.name)
            local wasm_bytes = assert(strategy:read_file(wasm_path))
            local mjs_bytes = assert(strategy:read_file(mjs_path))
            local inventory = assert(browserlink.image_inventory(wasm_bytes))
            assert.is_false(browserlink.threads(inventory.imports), case.name)
            for _, exp in ipairs(inventory.exports) do
                assert.not_equal("titan_browser_initialize_thread", exp.name, case.name)
                assert.not_equal("titan_browser_thread_entry", exp.name, case.name)
            end
            for _, imp in ipairs(inventory.imports) do
                assert.is_nil(imp.name:match("^titan_browser_thread_"), case.name .. ":" .. imp.name)
            end
            assert.is_nil(mjs_bytes:find("titanBrowserThreads", 1, true), case.name)
            assert.is_nil(mjs_bytes:find("moduleUrl", 1, true), case.name)
            assert(checks.check_imports(wasm_bytes, wasm_path, case.classes))
        end

        -- Synthetic fixture importing env.titan_browser_thread_* activates
        -- browserlink.threads(imports), embeds titan-browser-thread.mjs, emits
        -- zero .worker.mjs companions, and requires the reviewed `thread` class.
        local thread_mjs, thread_wasm = build("withthread", "thread_gate", "thread_probe.c")
        local thread_wasm_bytes = assert(strategy:read_file(thread_wasm))
        local thread_mjs_bytes = assert(strategy:read_file(thread_mjs))
        local thread_inv = assert(browserlink.image_inventory(thread_wasm_bytes))
        assert.is_true(browserlink.threads(thread_inv.imports))
        contains(thread_mjs_bytes, "\nfunction titanBrowserThreads(owner, image)")
        contains(thread_mjs_bytes, "threads: titanBrowserThreads, moduleUrl: import.meta.url});\n}\n" ..
            "titanBrowserThreads.boot?.(create);\n")
        local thread_worker = browserlink.companion_names(thread_wasm)
        assert.is_nil(strategy:lstat(thread_worker))
        local checked = strategy:run({ info.node.path, "--check", thread_mjs }, { stderr_to_stdout = true })
        assert.is_true(checked.ok, checked.output)
        local ok_entry, err_entry = checks.check_imports(thread_wasm_bytes, thread_wasm, { "entry" })
        assert.is_nil(ok_entry)
        contains(err_entry, "unlisted browser import env.titan_browser_thread_channel_is_closed (i32)->(i32) (classes entry)")
        assert(checks.check_imports(thread_wasm_bytes, thread_wasm, { "entry", "thread" }))

        -- Relinking the same executable without thread imports drops the runtime.
        local relinked_mjs, relinked_wasm = build("minimal", "thread_gate")
        local relinked_inv = assert(browserlink.image_inventory(assert(strategy:read_file(relinked_wasm))))
        assert.is_false(browserlink.threads(relinked_inv.imports))
        assert.is_nil(assert(strategy:read_file(relinked_mjs)):find("titanBrowserThreads", 1, true))
    end)

    it("installs the native static compiler SDK without wasi-sdk or Binaryen and checks its coroutine stack", function()
        if platform.windows then
            pending("platform: this native link fixture uses the Unix static Lua, Titan, and libbacktrace archives")
            return
        end
        local info, why = toolchain.require({ node = true })
        if not info then pending(why) return end
        local root = new_workspace("-native-compiler-sdk")
        local native_tree = paths.join(root, "native-compiler-sdk")
        local browser_tools = { [paths.dirname(info.tools.cc[1])] = true,
            [paths.dirname(info.tools.optimizer.argv[1])] = true }
        local clean_path = {}
        for entry in (os.getenv("PATH") or ""):gmatch("[^:]+") do
            if not browser_tools[entry] and not entry:find("wasi-sdk", 1, true) and
                    not entry:find("binaryen", 1, true) then
                clean_path[#clean_path + 1] = entry
            end
        end
        local native_env = { PATH = table.concat(clean_path, ":"), WASI_SDK_PATH = "", BINARYEN_ROOT = "",
            WASM_OPT = "" }
        local native_res = run_with_env(strategy, native_env, {
            "make", "--no-print-directory", "install-compiler-sdk",
            "PREFIX=" .. info.prefix,
            "ROCKS_TREE=" .. native_tree,
            "TITAN_BUILD_PROFILE=validation",
        })
        assert.is_true(native_res.ok, native_res.output)
        assert.equal("file", strategy:stat(paths.join(native_tree, "bin/titanc")).kind)
        assert.equal("file", strategy:stat(paths.join(native_tree, "include/titan.h")).kind)

        local native_probe_c = paths.join(root, "native_stack_probe.c")
        local native_probe_exe = paths.join(root, "native_stack_probe")
        assert(strategy:write_file(native_probe_c, [[
#include "lua.h"
#include "titan.h"
#include "minicoro.h"
static void entry(mco_coro *co) { (void)co; }
int main(void) {
    if (TITAN_COROUTINE_STACK_SIZE != 2 * 1024 * 1024) return 2;
    mco_desc desc = mco_desc_init(entry, TITAN_COROUTINE_STACK_SIZE);
    if (desc.stack_size != 2 * 1024 * 1024) return 3;
    mco_coro *co = NULL;
    if (mco_create(&co, &desc) != MCO_SUCCESS || co == NULL) return 4;
    if (co->stack_size < 2 * 1024 * 1024) return 5;
    mco_destroy(co);
    return 0;
}
]]))
        local cc_res = run_with_env(strategy, native_env, {
            os.getenv("CC") or "cc", "--std=c99",
            "-I" .. paths.join(native_tree, "src/lua-5.5.1"),
            "-I" .. paths.join(native_tree, "include"),
            native_probe_c,
            paths.join(native_tree, "lib/titan/" .. version.TITAN_LIBRARY_VERSION .. "/libtitan.a"),
            paths.join(native_tree, "lib/liblua.a"),
            paths.join(native_tree, "lib/libbacktrace.a"),
            "-lm", "-o", native_probe_exe,
        })
        assert.is_true(cc_res.ok, cc_res.output)
        local probe_run = strategy:run({ native_probe_exe }, { stderr_to_stdout = true })
        assert.is_true(probe_run.ok, probe_run.output)
    end)
end)

-- D14: a browser unit that reaches the filesystem through os.cwd, os.chdir
-- or titan.lua calls the storage marker once from its module initialization,
-- so linking the unit links the filesystem runtime. Other titan.os members,
-- titan.os itself and the native target emit nothing. In-memory interfaces
-- of titan.os, titan.io and titan.lua stand in for the standard library, so
-- these cases need no installed provider, stdlib source or native header.
describe("browser storage link demand", function()
    local checker = require "titan-compiler.checker"
    local coder = require "titan-compiler.coder"
    local coder_internal = require("titan-compiler.coder.core").coder
    local types = require "titan-compiler.types"
    local MARKER = "(void)titan_browser_vfs_linked();"
    local STDLIB = {
        ["titan.os"] = "function cwd(): string\n  return \"/\"\nend\n\nfunction chdir(_path: string)\nend\n\n" ..
            "function homedir(): string\n  return \"/home\"\nend\n\nfunction tmpdir(): string\n  return \"/tmp\"\nend\n\n" ..
            "function getenv(_name: string): string?\n  return nil\nend\n",
        ["titan.io"] = "function print(_text: string)\nend\n",
        ["titan.lua"] = "record Lua\n  closed: boolean\nend\n\nfunction new(): Lua\n  return Lua.new(false)\nend\n",
    }

    local function generate(source, target)
        types.registry, driver.imported = {}, {}
        local modules, imported = { probe = source }, {}
        for name, stub in pairs(STDLIB) do modules[name] = stub end
        local context = driver.new_resolver_context({})
        local loader = driver.tableloader(modules, imported, {}, { context = context })
        local typ, errors = driver.with_loader(loader, function(active) return checker.checkimport("probe", active) end)
        assert.truthy(typ, errors)
        assert.equal(0, #errors, table.concat(errors, "\n"))
        -- Every module came from the table: no provider or stdlib source was read.
        for name, mod in pairs(imported) do
            assert.truthy(modules[name], name)
            assert.equal("./" .. name .. ".titan", mod.filename)
        end
        local ast = imported.probe.ast
        ast._ffi_header_output = "/generated/probe.ffi.h"
        ast._foreign_header_output = "/generated/probe.titan.h"
        local generated = coder.generate("probe", ast, {}, driver.TITAN_ABI_VERSION, false,
            { target = target, c_parts = 1, source_output_stem = "/generated/probe" })
        assert(driver.close_resolver_context(context))
        local parts = {}
        for _, part in ipairs(generated.parts) do parts[#parts + 1] = part.code end
        return table.concat(parts, "\n")
    end
    local function markers(code)
        local count = select(2, code:gsub(MARKER:gsub("%p", "%%%0"), ""))
        if count > 0 then
            assert.truthy(code:find('TITAN_WASM_IMPORT("titan_browser_vfs_linked") int titan_browser_vfs_linked(void);',
                1, true), code)
        end
        return count
    end

    it("marks units that call or take os.cwd or os.chdir, or import titan.lua, once", function()
        for _, source in ipairs({
            'local os = import "os"\nfunction here(): string\n  return os.cwd()\nend\n',
            'local os = import "titan.os"\nfunction go(path: string)\n  os.chdir(path)\n  os.chdir(path)\nend\n',
            'local system = import "os"\nfunction getter(): function(): string\n  return system.cwd\nend\n',
            'local os = import "os"\nlocal mover: function(string) = os.chdir\nfunction go()\n  mover("/")\nend\n',
            'local os = import "os"\nfunction later(): string\n  if false then return os.cwd() end\n  return ""\nend\n',
            'local lua = import "lua"\nfunction fresh(): lua.Lua\n  return lua.new()\nend\n',
            'local _ = import "titan.lua"\n',
        }) do
            assert.equal(1, markers(generate(source, "browser")), source)
            assert.equal(0, markers(generate(source, nil)), source)
        end
    end)

    it("leaves other titan.os members, other names and titan.os itself unmarked", function()
        for _, source in ipairs({
            'local os = import "os"\nfunction home(): string\n  return os.homedir() .. os.tmpdir()\nend\n',
            'local os = import "os"\nfunction name(): string?\n  return os.getenv("HOME")\nend\n',
            'record Shell\n  cwd: string\nend\nfunction cwd(shell: Shell): string\n  return shell.cwd\nend\n',
            'local io = import "io"\nfunction say()\n  io.print("pure")\nend\n',
        }) do
            assert.equal(0, markers(generate(source, "browser")), source)
        end
        local tlcontext = {}
        coder_internal._note_browser_storage({ module = "titan.os", tlcontext = tlcontext }, "titan.os", "cwd")
        assert.is_nil(tlcontext.browser_storage)
        coder_internal._note_browser_storage({ module = "app", tlcontext = tlcontext }, "titan.os", "homedir")
        assert.is_nil(tlcontext.browser_storage)
        coder_internal._note_browser_storage({ module = "app", tlcontext = tlcontext }, "app.os", "cwd")
        assert.is_nil(tlcontext.browser_storage)
        coder_internal._note_browser_storage({ module = "app", tlcontext = tlcontext }, "titan.os", "chdir")
        assert.is_true(tlcontext.browser_storage)
    end)
end)
