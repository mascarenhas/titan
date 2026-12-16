local assert = require "luassert"
local browserlink = require "titan-compiler.browserlink"
local compiler_io = require "titan-compiler.io"
local files = require "spec.fixtures.target_selection.support"
local fixtures = require "spec.support.browser_fixtures"
local lfs = require "lfs"
local paths = require "titan-compiler.path"
local platform = require "titan-compiler.platform"
local temporary = require "spec.support.temporary"
local toolchain = require "spec.support.browser_toolchain"
local repository = toolchain.repository
local workspace, prefix, effective_root

-- Deliberately callable, structurally valid corruption. The executing probe,
-- not missing symbols or malformed metadata, must reject these providers.
local HOOK = [[
local driver = require "titan-compiler.driver"
local metadata = require "titan-compiler.staticmetadata"
local util = require "titan-compiler.util"
local original = driver.link_provider_pair
function driver.link_provider_pair(request)
    local mode = os.getenv("TITAN_PROTOCOL_CORRUPTION")
    if mode and mode ~= "" then
        local filename = request.generated_objects[1].filename
        local parsed = assert(metadata.classify_object(assert(util.get_file_contents(filename, "rb")),
            filename, request.target))
        local entry = assert(parsed.metadata)
        local symbol = driver.mangle_module_name(entry.module)
        local source = '#include "titan.h"\n' ..
            '__attribute__((used, aligned(1), section(".titan.meta")))\n' ..
            'static const unsigned char fixture_metadata[] = ' .. assert(metadata.c_initializer(entry.payload)) .. ';\n'
        for _, field in ipairs({ "abi", "types", "layouts" }) do
            local value = entry[field]
            if mode == field .. "-bytes" then value = value .. "corrupt" end
            source = source .. 'static const unsigned char fixture_' .. field .. '[] = ' ..
                assert(metadata.c_initializer(value)) .. ';\nint ' .. symbol .. '_' .. field .. '(lua_State *L) { '
            if mode == field .. "-shape" then
                source = source .. 'lua_pushinteger(L, 9); return 1; }\n'
            else
                source = source .. 'lua_pushlstring(L, (const char *)fixture_' .. field .. ', ' .. #value .. '); return 1; }\n'
            end
        end
        source = source .. 'void *' .. symbol .. '_init(lua_State *L) { (void)L; return NULL; }\n' ..
            'int luaopen_' .. symbol .. '(lua_State *L) { (void)L; return 0; }\n'
        local cfile = filename .. '.protocol-fixture.c'
        assert(util.set_file_contents(cfile, source))
        local argv = assert(driver.generated_compile_prefix(request.context))
        for _, argument in ipairs({ "-c", cfile, "-o", filename }) do argv[#argv + 1] = argument end
        local result = request.context.io:run(argv, { stderr_to_stdout = true })
        assert(result.ok, result.output or result.diagnostic)
    end
    return original(request)
end
local probe = driver.run_standalone_archive_probe
function driver.run_standalone_archive_probe(...)
    local file = assert(io.open(assert(os.getenv("TITAN_PROTOCOL_LOG")), "ab"))
    assert(file:write("execute\n")); assert(file:close())
    return probe(...)
end
local image = driver.compile_browser_image
function driver.compile_browser_image(contents, entrypoint, executable, objects, archives, extra, verbose, options)
    if options.profile and options.profile.purpose == "protocol" then
        local file = assert(io.open(assert(os.getenv("TITAN_PROTOCOL_IMAGES")), "ab"))
        assert(file:write(entrypoint, "\n", executable, "\n")); assert(file:close())
    end
    return image(contents, entrypoint, executable, objects, archives, extra, verbose, options)
end
local publish = driver.publish_provider_bundle
function driver.publish_provider_bundle(dso, archive, destination, options)
    local mode = os.getenv("TITAN_PROTOCOL_PUBLICATION_FAULT")
    if mode and mode ~= "" then
        local before = options.before_commit
        if mode ~= "rename" then
            options.before_commit = function()
                if before then
                    local ok, why = before()
                    if not ok then return nil, why end
                end
                if mode == "before-commit" then return nil, "injected browser pre-commit failure" end
                assert(mode == "late-companion")
                local file = assert(io.open((destination:gsub("[.]a$", ".so")), "wb"))
                assert(file:write("preserve late companion")); assert(file:close())
                return true
            end
        end
        local io_module = require "titan-compiler.io"
        local original = io_module.new_sync
        local restore <close> = setmetatable({}, { __close = function() io_module.new_sync = original end })
        if mode == "rename" then
            function io_module.new_sync(...)
                local strategy = original(...)
                local rename = strategy.rename
                function strategy:rename(from, to)
                    if from == archive and to == destination then return nil, "injected browser archive rename failure" end
                    return rename(self, from, to)
                end
                return strategy
            end
        end
        return publish(dso, archive, destination, options)
    end
    return publish(dso, archive, destination, options)
end
local oversized = os.getenv("TITAN_PROTOCOL_OVERSIZED")
if oversized and oversized ~= "" then
    -- Replace only wasm-opt's staged output: the optimizer reads the clang
    -- link's `<stem>.wasm.linked` and writes `<stem>.wasm`, through whichever
    -- process transport the driver selects.
    local cdriver = require "c-parser.cdriver"
    local process = require "titan-compiler.process"
    local function substitute(command)
        local argv = type(command) == "string" and cdriver.split_shell_words(command) or command
        if type(argv) == "table" and (argv[1] == "/bin/sh" or argv[1] == "sh") and argv[2] == "-c" then
            argv = cdriver.split_shell_words(argv[3])
        end
        local count = type(argv) == "table" and #argv or 0
        if count >= 4 and argv[1]:match("wasm%-opt[^/\\]*$") and argv[count - 1] == "-o" and
                argv[count - 2]:match("[.]wasm[.]linked$") and argv[count]:match("[.]wasm$") then
            assert(util.set_file_contents(argv[count], assert(util.get_file_contents(oversized, "rb")), "wb"))
        end
    end
    for _, transport in ipairs({ { os, "execute" }, { process, "run" }, { process, "capture" } }) do
        local owner, field = transport[1], transport[2]
        local original = owner[field]
        owner[field] = function(command, ...)
            local results = table.pack(original(command, ...))
            local ok = results[1]
            if type(ok) == "table" then ok = ok.ok end
            if ok then substitute(command) end
            return table.unpack(results, 1, results.n)
        end
    end
    local io_module = require "titan-compiler.io"
    local new_sync = io_module.new_sync
    function io_module.new_sync(...)
        local strategy = new_sync(...)
        local run = strategy.run
        function strategy:run(argv, options)
            local runner = argv[1] == "sh.exe" and 2 or 1
            if argv[runner] and argv[runner]:match("titan%-browser%-run$") and argv[runner + 1] == "--engine" then
                error("oversize protocol image reached the runner")
            end
            return run(self, argv, options)
        end
        return strategy
    end
end
]]

local function prepare(info)
    workspace = temporary.name(); assert(os.remove(workspace)); files.mkdir(workspace)
    prefix = workspace .. "/prefix"; effective_root = prefix
    files.mkdir(prefix .. "/lib")
    toolchain.stage_lua(info, prefix)
    local source = browserlink.sdk_assets(fixtures.paths(info.prefix))
    local destination = browserlink.sdk_assets(fixtures.paths(prefix))
    for _, key in ipairs({ "runtime", "factory", "loader", "runner", "runner_module", "node_worker",
            "page", "vfs", "sql", "storage_worker", "sqlite_service", "process", "threads", "build_profile" }) do
        files.copy(source[key], destination[key])
    end
    -- The source launcher is executable; binary copying alone does not retain it.
    if not platform.windows then assert(compiler_io.new_sync():run({ "chmod", "+x", destination.runner }).ok) end
    toolchain.stage_runner(info, prefix)
    files.write(workspace .. "/hook.lua", HOOK)
    files.write(workspace .. "/src/pkg/left.titan", "function answer(): integer return 42 end\n")
    files.write(workspace .. "/src/pkg/right.titan", "function twice(n: integer): integer return n * 2 end\n")
end

local function cli(info, mode, ...)
    local setup = string.format("package.path=%q..package.path; dofile(%q);",
        repository .. "/?.lua;" .. repository .. "/?/init.lua;", workspace .. "/hook.lua")
    local argv = { "env", "TITAN_ROOT=" .. effective_root, "TITAN_TARGET=",
        "TITAN_PATH_0_6=" .. (info.titan_path or workspace .. "/providers"),
        "TITAN_EXTRA_CPPFLAGS=", "TITAN_EXTRA_CFLAGS=", "TITAN_EXTRA_LDFLAGS=",
        "TITAN_NODE=" .. (info.node_override or info.node.path),
        "TITAN_PROTOCOL_PUBLICATION_FAULT=" .. (info.publication_fault or ""),
        "TITAN_PROTOCOL_CORRUPTION=" .. (mode or ""), "TITAN_PROTOCOL_LOG=" .. workspace .. "/executions",
        "TITAN_PROTOCOL_IMAGES=" .. workspace .. "/probe-images",
        "TITAN_PROTOCOL_OVERSIZED=" .. (info.oversized or ""),
        info.lua, "-E", "-e", setup, repository .. "/titanc", info.verbose and "-v" or "-q",
        "--target", "browser",
        "--tree", workspace .. "/src", "--output", workspace .. "/out" }
    for _, argument in ipairs({ ... }) do argv[#argv + 1] = argument end
    return compiler_io.new_sync():run(argv, { stderr_to_stdout = true })
end

local function no_staged_images(directory)
    if directory == workspace .. "/out" and lfs.attributes(workspace .. "/probe-images", "mode") == "file" then
        for filename in files.read(workspace .. "/probe-images"):gmatch("[^\n]+") do
            assert.is_nil(lfs.symlinkattributes(filename), filename)
            assert.is_nil(lfs.symlinkattributes((filename:gsub("[.]c$", ".o"))), filename)
            assert.is_nil(lfs.symlinkattributes((filename:gsub("[.]mjs$", ".wasm"))), filename)
            assert.is_nil(lfs.symlinkattributes((filename:gsub("[.]mjs$", ".wasm.linked"))), filename)
            assert.is_nil(lfs.symlinkattributes((filename:gsub("[.]mjs$", ".wasm.map"))), filename)
            assert.is_nil(lfs.symlinkattributes((filename:gsub("[.]mjs$", ".wasm.trace.gz"))), filename)
        end
    end
    if lfs.symlinkattributes(directory, "mode") ~= "directory" then return end
    for entry in lfs.dir(directory) do
        if entry ~= "." and entry ~= ".." then
            assert.is_nil(entry:find(".stage.tmp.", 1, true), entry)
            assert.is_nil(entry:match("[.]mjs$"), entry)
            assert.is_nil(entry:match("[.]wasm$"), entry)
            assert.is_nil(entry:match("[.]wasm[.]linked$"), entry)
            assert.is_nil(entry:match("[.]wasm[.]map$"), entry)
            assert.is_nil(entry:match("[.]wasm[.]trace[.]gz$"), entry)
            no_staged_images(directory .. "/" .. entry)
        end
    end
end

describe("browser executing provider protocol", function()
    after_each(function()
        if workspace then files.remove(workspace); workspace = nil end
    end)

    for _, case in ipairs({ { "abi-shape", 21 }, { "abi-bytes", 22 }, { "types-shape", 23 },
            { "types-bytes", 24 }, { "layouts-shape", 25 }, { "layouts-bytes", 26 } }) do
        it("executes and rejects " .. case[1] .. " without publishing an archive", function()
            local info, why = toolchain.require({ node = true, sdk = true }); if not info then pending(why) return end
            prepare(info)
            local result = cli(info, case[1], "pkg.left")
            assert.is_false(result.ok, result.output)
            assert.truthy(result.output:find("selected static provider failed executable-context protocol validation " ..
                "(browser runner exit " .. case[2] .. ")", 1, true), result.output)
            assert.is_nil(lfs.attributes(workspace .. "/out/pkg/left.a"))
            assert.equal("execute\n", files.read(workspace .. "/executions"))
            no_staged_images(workspace .. "/out")
        end)
    end

    it("diagnoses missing Node before cold publication and before warm archive reuse", function()
        local info, why = toolchain.require({ node = true, sdk = true }); if not info then pending(why) return end
        prepare(info)
        local missing = workspace .. "/missing Node"
        local unavailable = { prefix = info.prefix, lua = info.lua, node = info.node, node_override = missing }
        local expected = "browser provider validation requires Node 26 or newer: node not executable at " ..
            string.format("%q", missing) .. "; set TITAN_NODE to a Node 26 or newer executable"
        local result = cli(unavailable, nil, "--incremental", "pkg.left")
        assert.is_false(result.ok)
        assert.truthy(result.output:find(expected, 1, true), result.output)
        local archive = workspace .. "/out/pkg/left.a"
        assert.is_nil(lfs.attributes(archive))
        no_staged_images(workspace .. "/out")
        result = cli(info, nil, "--incremental", "pkg.left")
        assert.is_true(result.ok, result.output)
        local predecessor = files.read(archive)
        result = cli(unavailable, nil, "--incremental", "pkg.left")
        assert.is_false(result.ok)
        assert.truthy(result.output:find(expected, 1, true), result.output)
        assert.equal(predecessor, files.read(archive))
        no_staged_images(workspace .. "/out")
    end)

    for _, mode in ipairs({ "before-commit", "rename", "late-companion" }) do
        it("preserves a predecessor after executing validation on " .. mode .. " publication failure", function()
            local info, why = toolchain.require({ node = true, sdk = true }); if not info then pending(why) return end
            prepare(info)
            local result = cli(info, nil, "--incremental", "pkg.left")
            assert.is_true(result.ok, result.output)
            local archive = workspace .. "/out/pkg/left.a"
            local predecessor = files.read(archive)
            files.write(workspace .. "/src/pkg/left.titan", "function answer(): integer return 43 end\n")
            local fault = { prefix = info.prefix, lua = info.lua, node = info.node, publication_fault = mode }
            result = cli(fault, nil, "--incremental", "pkg.left")
            assert.is_false(result.ok)
            local companion = paths.join(assert(compiler_io.new_sync():realpath(workspace)), "out/pkg/left.so")
            local expected = mode == "before-commit" and "injected browser pre-commit failure" or
                mode == "rename" and "injected browser archive rename failure" or
                string.format("has native companion %q", companion)
            assert.truthy(result.output:find(expected, 1, true), result.output)
            assert.equal(predecessor, files.read(archive))
            assert.equal("execute\nexecute\n", files.read(workspace .. "/executions"))
            if mode == "late-companion" then
                assert.equal("preserve late companion", files.read(companion))
            end
            no_staged_images(workspace .. "/out")
        end)
    end

    it("preserves a predecessor and removes staged images when callable protocol bytes change", function()
        local info, why = toolchain.require({ node = true, sdk = true }); if not info then pending(why) return end
        prepare(info)
        local result = cli(info, nil, "--incremental", "pkg.left")
        assert.is_true(result.ok, result.output)
        local filename = workspace .. "/out/pkg/left.a"
        local predecessor = files.read(filename)
        files.write(workspace .. "/src/pkg/left.titan", "function answer(): integer return 43 end\n")
        result = cli(info, "types-bytes", "--incremental", "pkg.left")
        assert.is_false(result.ok, result.output)
        assert.truthy(result.output:find("browser runner exit 24", 1, true), result.output)
        assert.equal(predecessor, files.read(filename))
        no_staged_images(workspace .. "/out")
    end)

    it("rejects a source-attributed oversize protocol body before execution or provider publication", function()
        local info, why = toolchain.require({ node = true, sdk = true }); if not info then pending(why) return end
        prepare(info)
        local first = cli(info, nil, "--incremental", "pkg.left")
        assert.is_true(first.ok, first.output)
        local archive = workspace .. "/out/pkg/left.a"
        local predecessor = files.read(archive)
        files.write(workspace .. "/src/pkg/left.titan", "function answer(): integer return 43 end\n")
        local filename = workspace .. "/candidate.wasm"
        files.write(filename, fixtures.oversized_body("native_guard_case", "native_input.c"))
        local rejected = cli({ prefix = info.prefix, lua = info.lua, node = info.node, oversized = filename },
            nil, "--incremental", "pkg.left")
        assert.is_false(rejected.ok, rejected.output)
        assert.matches("selected static provider failed executable-context protocol linking", rejected.output, 1, true)
        assert.matches('function "native_guard_case" (Wasm index 0)', rejected.output, 1, true)
        assert.matches('first mapped source "native_input.c":42:7', rejected.output, 1, true)
        assert.is_nil(rejected.output:find("oversize protocol image reached the runner", 1, true))
        assert.equal(predecessor, files.read(archive))
        no_staged_images(workspace .. "/out")
        local recovered = cli(info, nil, "--incremental", "pkg.left")
        assert.is_true(recovered.ok, recovered.output)
        no_staged_images(workspace .. "/out")
    end)

    it("executes again before identical-archive reuse when the required factory changes", function()
        local info, why = toolchain.require({ node = true, sdk = true }); if not info then pending(why) return end
        prepare(info)
        local result = cli(info, nil, "--incremental", "pkg.left")
        assert.is_true(result.ok, result.output)
        local filename = workspace .. "/out/pkg/left.a"
        local predecessor = files.read(filename)
        local factory = browserlink.sdk_assets(fixtures.paths(prefix)).factory
        -- The factory's default export must stay last, so the mutation leads.
        files.write(factory, "// Required-input identity mutation.\n" .. files.read(factory))
        result = cli(info, nil, "--incremental", "pkg.left")
        assert.is_true(result.ok, result.output)
        assert.equal(predecessor, files.read(filename))
        assert.equal("execute\nexecute\n", files.read(workspace .. "/executions"))
        no_staged_images(workspace .. "/out")
    end)

    it("runs a program against an installed library archive whose source is deleted on both engines", function()
        local info, why = toolchain.require({ node = true, chrome = true, sdk = true }); if not info then pending(why) return end
        prepare(info)
        local result = cli(info, nil, "pkg.left", "pkg.right")
        assert.is_true(result.ok, result.output)
        -- Install the library into its own prefix, in the SDK's directory
        -- layout, then delete the producer's source and output.
        local library = workspace .. "/libprefix/lib/titan-browser/0.6"
        files.copy(workspace .. "/out/pkg.a", library .. "/pkg.a")
        files.remove(workspace .. "/src/pkg")
        files.remove(workspace .. "/out")
        assert.is_nil(lfs.attributes(workspace .. "/src/pkg"))
        files.write(workspace .. "/src/consumer.titan", [[
foreign import "stdio.h"
local left = import "pkg.left"
local right = import "pkg.right"

function main(args: {string}): integer
    local line = "answer " .. left.answer() .. ", twice " .. right.twice(21) .. "\n"
    ffi.fwrite(line, 1, #line, ffi.stdout)
    return 0
end
]])
        effective_root = info.prefix
        local consumer = { prefix = info.prefix, lua = info.lua, node = info.node, titan_path = library, verbose = true }
        result = cli(consumer, nil, "consumer")
        assert.is_true(result.ok, result.output)
        -- The link takes pkg.* from the installed archive and compiles no
        -- source for them.
        local output = require("titan-compiler.path").to_slash(result.output)
        assert.truthy(output:find(library .. "/pkg.a", 1, true), result.output)
        assert.is_nil(output:find("pkg/left", 1, true), result.output)
        assert.is_nil(output:find("pkg/right", 1, true), result.output)
        toolchain.check_imports(workspace .. "/out/consumer.mjs", { "entry" })
        for _, engine in ipairs({ "node", "chromium" }) do
            local argv = toolchain.runner(info, "--engine", engine, "--grace", "0")
            if engine == "chromium" then argv[#argv + 1] = "--chrome"; argv[#argv + 1] = info.chrome.path end
            argv[#argv + 1] = workspace .. "/out/consumer.mjs"
            result = compiler_io.new_sync():run(argv, { stderr_to_stdout = false })
            assert.is_true(result.ok, engine)
            assert.equal("answer 42, twice 42\n", result.output, engine)
        end
    end)
end)
