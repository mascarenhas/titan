local assert = require "luassert"
local browserlink = require "titan-compiler.browserlink"
local files = require "spec.fixtures.target_selection.support"
local toolchain = require "spec.support.browser_toolchain"
local checks = dofile("scripts/browser_stdlib.lua")
local repository = toolchain.repository
local source = repository .. "/spec/fixtures/browser_scheduler"
local stdlib_tree = repository .. "/spec/stdlib/titan"
local fixture

-- The mini driver drives titan.browser's drive interface without async; the
-- async browser backend's own scheduler cases build on the same loader.
local function build(info)
    local output = fixture.output .. "/mini-driver"
    files.mkdir(output)
    local init = string.format("package.path=%q..package.path; ",
        fixture.frontend .. "/?.lua;" .. fixture.frontend .. "/?/init.lua;") ..
        fixture.collector:init_code() ..
        ";require('titan-compiler.driver').browser_link_options={purpose='program'};"
    local result = fixture:run({ info.lua, "-E", "-e", init, fixture.frontend .. "/titanc",
        "-q", "--target", "browser", "--incremental", "--no-uv-bootstrap",
        "--tree", source, "--output", output, "--exe", output .. "/mini-driver.mjs",
        "--c-source", source .. "/mini_driver.c", "mini_driver" },
        { TITAN_EXTRA_CFLAGS = "", TITAN_EXTRA_LDFLAGS = "", TITAN_PATH_0_6 = "" })
    fixture.collector:collect()
    assert.is_true(result.ok, result.output)
    toolchain.check_imports(output .. "/mini-driver.mjs", { "entry", "fixture:scheduler" })
    return output, "out/mini-driver/mini-driver.mjs"
end

-- Builds out/<name>/<name>.mjs with the frontend under coverage.
local function build_image(info, purpose, name, arguments)
    local output = fixture.output .. "/" .. name
    files.mkdir(output)
    local init = string.format("package.path=%q..package.path; ",
        fixture.frontend .. "/?.lua;" .. fixture.frontend .. "/?/init.lua;") ..
        fixture.collector:init_code() .. string.format(
            ";require('titan-compiler.driver').browser_link_options={purpose=%q};", purpose)
    local argv = { info.lua, "-E", "-e", init, fixture.frontend .. "/titanc",
        "-q", "--target", "browser", "--incremental", "--output", output, "--exe", output .. "/" .. name .. ".mjs" }
    for _, argument in ipairs(arguments) do argv[#argv + 1] = argument end
    local result = fixture:run(argv, { TITAN_EXTRA_CFLAGS = "", TITAN_EXTRA_LDFLAGS = "", TITAN_PATH_0_6 = "" })
    fixture.collector:collect()
    assert.is_true(result.ok, result.output)
    local classes = name == "scheduler" and { "entry", "fixture:scheduler", "vfs", "process" } or
        name == "os-streams" and { "entry", "vfs", "process" } or
        name == "os-process-cli" and { "entry", "process" } or { "entry" }
    toolchain.check_imports(output .. "/" .. name .. ".mjs", classes)
    return "out/" .. name .. "/" .. name .. ".mjs"
end

-- The async scheduler owner (spec/stdlib/titan/async/browser_tests) is a
-- browser-only test owner of the stdlib tree; its child states come from
-- scheduler_child.c.
local function build_scheduler(info)
    return build_image(info, "test", "scheduler", { "--no-uv-bootstrap", "--test",
        "--tree", stdlib_tree, "--c-source", source .. "/scheduler_child.c", "async.browser_tests" })
end

-- bootstrap.titan keeps the async bootstrap: its main runs as a Task.
local function build_bootstrap(info)
    return build_image(info, "program", "bootstrap", { "--tree", source, "bootstrap" })
end

-- Copies the harnesses and the fixtures' host imports beneath the root.
local function copy_sources(names)
    for _, name in ipairs(names) do
        files.copy(source .. "/" .. name, fixture.source .. "/" .. name)
    end
    files.copy(repository .. "/spec/fixtures/browser_runtime/fixture-imports.mjs",
        fixture.source .. "/fixture-imports.mjs")
end

local function execute(info, engine, argv, zone)
    local command = toolchain.runner(info, "--engine", engine,
        "--timeout", "120000", "--grace", "1500", "--root", fixture.root,
        "--imports", fixture.source .. "/fixture-imports.mjs")
    for _, item in ipairs(argv) do command[#command + 1] = item end
    return fixture:run(command, { TITAN_NODE = info.node.path, TITAN_CHROME = info.chrome.path,
        TITAN_EXTRA_CFLAGS = "", TITAN_EXTRA_LDFLAGS = "", TZ = zone })
end

describe("browser drive interface", function()
    after_each(function()
        if fixture then fixture:close(); fixture = nil end
    end)

    it("relinquishes, delivers, admits, disposes and exits a mini driver", function()
        local info, why = toolchain.require({ node = true, chrome = true, sdk = true })
        if not info then pending(why) return end
        fixture = files.new()
        copy_sources({ "support.mjs", "mini-driver.mjs", "mini-driver-abort.mjs", "admission.mjs" })
        local output, image = build(info)
        local inventory = assert(browserlink.image_inventory(files.read(output .. "/mini-driver.wasm")))
        local suspending = false
        for _, import in ipairs(inventory.imports) do
            if import.name == "titan_browser_relinquish" then suspending = true end
        end
        assert.is_true(suspending, "the bridge image does not import the driver's relinquish")
        for _, engine in ipairs({ "node", "chromium" }) do
            local result = execute(info, engine, { "--js-test", fixture.source .. "/mini-driver.mjs", "--", image })
            io.stdout:write(string.format("\nMINI-DRIVER engine=%s node=%s chrome=%s\n%s\n",
                engine, info.node.version, info.chrome.version, result.output))
            io.stdout:flush()
            assert.is_true(result.ok, result.output)
            assert.truthy(result.output:find('"verdict":"PASS"', 1, true), result.output)
            assert.truthy(result.output:find('"lastPinCloseWake":{"resumed":0,"idle":1}', 1, true),
                result.output)
            assert.truthy(result.output:find('"disposal":{"parked":[2],"cleanup":[2,2],' ..
                '"orphaned":[2,1],"shutdown":[2,2]}', 1, true), result.output)
            -- Design 4.2's admission matrix, including the synchronous C
            -- callback rows; the suite asserts every row's outcome.
            local admitted = execute(info, engine, { "--js-test", fixture.source .. "/admission.mjs", "--", image })
            io.stdout:write(string.format("\nADMISSION engine=%s\n%s\n", engine, admitted.output))
            io.stdout:flush()
            assert.is_true(admitted.ok, admitted.output)
            assert.truthy(admitted.output:find('"verdict":"PASS"', 1, true), admitted.output)
            assert.truthy(admitted.output:find('"callbacks":{"drive: from a parked wait":"ran",', 1, true),
                admitted.output)
            -- Binaryen 133's checked C-stack overflow is a plain unreachable trap.
            local aborted = execute(info, engine, { "--js-test", fixture.source .. "/mini-driver-abort.mjs",
                "--", image })
            assert.equal(71, aborted.status, aborted.output)
            assert.truthy(aborted.output:find("mini-driver-abort-complete", 1, true), aborted.output)
            assert.truthy(aborted.output:find("unreachable", 1, true), aborted.output)
            -- The runner reports an exited program with status & 255.
            for _, case in ipairs({ { "exit", 3 }, { "return", 7 }, { "exit-fail", 1 } }) do
                local ran = execute(info, engine, { fixture.root .. "/" .. image, "--", case[1] })
                assert.equal(case[2], ran.status, ran.output)
            end
        end
    end)

    it("runs the async scheduler gate, disposal, exit and ownership", function()
        local info, why = toolchain.require({ node = true, chrome = true, sdk = true })
        if not info then pending(why) return end
        fixture = files.new()
        copy_sources({ "support.mjs", "scheduler.mjs", "streams.mjs", "runner-kinds.mjs" })
        local image = build_scheduler(info)
        local kinds = build_image(info, "program", "stream-kinds",
            { "--tree", source, "stream_kinds" })
        for _, engine in ipairs({ "node", "chromium" }) do
            local result = execute(info, engine, { "--js-test", fixture.source .. "/scheduler.mjs", "--", image })
            io.stdout:write(string.format("\nSCHEDULER engine=%s node=%s chrome=%s\n%s\n",
                engine, info.node.version, info.chrome.version, result.output))
            io.stdout:flush()
            assert.is_true(result.ok, result.output)
            assert(checks.require_evidence(checks.status_inventory, result.output,
                { ["async.browser_tests"] = true }))
            local gate_cases = 0
            for name in pairs(checks.passed_cases(result.output)) do
                if name:match("^async%.browser_tests%.") then gate_cases = gate_cases + 1 end
            end
            assert.equal(22, gate_cases, result.output)
            assert.truthy(result.output:find('"verdict":"PASS"', 1, true), result.output)
            assert.truthy(result.output:find('"gate":22', 1, true), result.output)
            assert.truthy(result.output:find('"crowd":2000', 1, true), result.output)
            local streams = execute(info, engine, { "--js-test", fixture.source .. "/streams.mjs", "--", image })
            io.stdout:write(string.format("\nSTREAMS engine=%s\n%s\n", engine, streams.output))
            io.stdout:flush()
            assert.is_true(streams.ok, streams.output)
            assert.truthy(streams.output:find('STREAMS {"verdict":"PASS"', 1, true), streams.output)
            for _, count in ipairs({ '"endHooks":5', '"disposal":3', '"stdin":8', '"declarations":22' }) do
                assert.truthy(streams.output:find(count, 1, true), streams.output)
            end
            if engine == "chromium" then
                local undeclared = execute(info, engine, { fixture.root .. "/" .. kinds, "--",
                    "stdin", "stdout", "stderr" })
                assert.is_true(undeclared.ok, undeclared.output)
                for _, name in ipairs({ "stdin", "stdout", "stderr" }) do
                    assert.truthy(undeclared.output:find(name .. "=unknown", 1, true), undeclared.output)
                end
            end
        end
        local descriptors = fixture:run({ info.node.path, fixture.source .. "/runner-kinds.mjs",
            info.sdk_root .. "/titan-browser-run.mjs", fixture.root, fixture.root .. "/" .. kinds },
            { TITAN_NODE = info.node.path, TITAN_EXTRA_CFLAGS = "", TITAN_EXTRA_LDFLAGS = "" })
        io.stdout:write(string.format("\nRUNNER-KINDS\n%s\n", descriptors.output))
        io.stdout:flush()
        assert.is_true(descriptors.ok, descriptors.output)
        assert.truthy(descriptors.output:find('RUNNER-KINDS {"verdict":"PASS","cases":3}', 1, true),
            descriptors.output)
    end)

    it("checks embedding OS streams", function()
        local info, why = toolchain.require({ node = true, chrome = true, sdk = true })
        if not info then pending(why) return end
        fixture = files.new()
        copy_sources({ "support.mjs", "os-streams.mjs", "os-process-bin.mjs", "os-process-custom-worker.mjs" })
        files.mkdir(fixture.root .. "/spec/browser")
        files.mkdir(fixture.root .. "/spec/fixtures/browser_scheduler")
        files.copy(repository .. "/spec/browser/os-process.test.mjs",
            fixture.root .. "/spec/browser/os-process.test.mjs")
        for _, name in ipairs({ "support.mjs", "os-process-bin.mjs", "os-process-custom-worker.mjs" }) do
            files.copy(source .. "/" .. name, fixture.root .. "/spec/fixtures/browser_scheduler/" .. name)
        end
        local image = build_image(info, "program", "os-streams",
            { "--tree", stdlib_tree, "os.browser_tests" })
        for _, engine in ipairs({ "node", "chromium" }) do
            -- A half-hour offset without daylight saving time: %z and %Z
            -- must render the host's offset, never UTC.
            local result = execute(info, engine,
                { "--js-test", fixture.source .. "/os-streams.mjs", "--", image }, "Asia/Kolkata")
            io.stdout:write(string.format("\nOS-STREAMS engine=%s\n%s\n", engine, result.output))
            io.stdout:flush()
            assert.is_true(result.ok, result.output)
            assert(checks.require_evidence(checks.status_inventory, result.output,
                { ["os.browser_tests"] = true }))
            assert.truthy(result.output:find('OS-STREAMS {"verdict":"PASS","cases":82,"dialogs":0',
                1, true), result.output)
            assert.truthy(result.output:find('"calendar-zone-titan-and-stock"', 1, true), result.output)
            local proc_result = execute(info, engine,
                { "--js-test", fixture.root .. "/spec/browser/os-process.test.mjs", "--", image })
            io.stdout:write(string.format("\nOS-PROCESS engine=%s\n%s\n", engine, proc_result.output))
            io.stdout:flush()
            assert.is_true(proc_result.ok, proc_result.output)
            assert.truthy(proc_result.output:find('OS-PROCESS {"verdict":"PASS"', 1, true), proc_result.output)
        end
        -- Exercise real titan-browser-run --processes CLI on a spawn-only image
        -- (verifying zero VFS linking, missing-in-root semantics, and --root containment).
        files.write(fixture.source .. "/cli_proc.titan", [[
local io = import "io"
local os = import "os"
local strings = import "string"

function main(args: {string}): integer
  const name = args[1] or "echo"
  const p = os.spawn(name, {"echo"})
  const pin? = p.stdin
  const pout? = p.stdout
  const perr? = p.stderr
  if pin == nil or pout == nil or perr == nil then raise "missing streams" end
  defer pin:close()
  defer pout:close()
  defer perr:close()
  if name == "echo" then pin:write("cli-manifest-ok") end
  pin:close()
  const w = strings.writer()
  defer w:close()
  for chunk in pout:read do w:write(chunk) end
  const st = p:wait()
  io.print(w:drain() .. ":" .. st.code)
  return st.code
end
]])
        local cli_image = build_image(info, "program", "os-process-cli",
            { "--tree", fixture.source, "cli_proc" })
        files.write(fixture.source .. "/manifest.mjs",
            'export default { echo: "./os-process-bin.mjs", missing: "./does-not-exist.mjs" };\n')
        files.write(fixture.source .. "/escape-manifest.mjs",
            'export default { escape: "/etc/hosts" };\n')
        files.write(fixture.source .. "/rel-escape-manifest.mjs",
            'export default { escape: "../../escape.mjs" };\n')
        local bad_manifests = { "escape-manifest.mjs", "rel-escape-manifest.mjs" }
        if package.config:sub(1, 1) == "/" then
            os.execute(string.format("ln -s /etc %q && ln -s /etc/titan-nonexistent %q",
                fixture.source .. "/link-dir", fixture.source .. "/link-dangling"))
            files.write(fixture.source .. "/symlink-dir-escape.mjs",
                'export default { escape: "./link-dir/missing.mjs" };\n')
            files.write(fixture.source .. "/symlink-dangling-escape.mjs",
                'export default { escape: "./link-dangling" };\n')
            bad_manifests[#bad_manifests + 1] = "symlink-dir-escape.mjs"
            bad_manifests[#bad_manifests + 1] = "symlink-dangling-escape.mjs"
        end
        for _, engine in ipairs({ "node", "chromium" }) do
            local ok_run = fixture:run(toolchain.runner(info, "--engine", engine,
                "--timeout", "60000", "--root", fixture.root,
                "--processes", fixture.source .. "/manifest.mjs",
                fixture.root .. "/" .. cli_image, "--", "echo"),
                { TITAN_NODE = info.node.path, TITAN_CHROME = info.chrome.path })
            assert.is_true(ok_run.ok, ok_run.output)
            assert.truthy(ok_run.output:find("cli-manifest-ok:0", 1, true), ok_run.output)
            local miss_run = fixture:run(toolchain.runner(info, "--engine", engine,
                "--timeout", "60000", "--root", fixture.root,
                "--processes", fixture.source .. "/manifest.mjs",
                fixture.root .. "/" .. cli_image, "--", "missing"),
                { TITAN_NODE = info.node.path, TITAN_CHROME = info.chrome.path })
            assert.equal(1, miss_run.status, miss_run.output)
            assert.truthy(miss_run.output:find(":1", 1, true), miss_run.output)
            local checks_for_engine = engine == "node" and bad_manifests or
                { "escape-manifest.mjs", "rel-escape-manifest.mjs" }
            for _, bad in ipairs(checks_for_engine) do
                local bad_run = fixture:run(toolchain.runner(info, "--engine", engine,
                    "--timeout", "30000", "--root", fixture.root,
                    "--processes", fixture.source .. "/" .. bad,
                    fixture.root .. "/" .. cli_image),
                    { TITAN_NODE = info.node.path, TITAN_CHROME = info.chrome.path })
                assert.is_false(bad_run.ok, bad .. " unexpectedly succeeded")
                assert.truthy(bad_run.output:find("process path escapes --root", 1, true), bad_run.output)
            end
        end
    end)

    it("drives main as the async bootstrap Task", function()
        local info, why = toolchain.require({ node = true, chrome = true, sdk = true })
        if not info then pending(why) return end
        fixture = files.new()
        copy_sources({ "support.mjs", "bootstrap.mjs" })
        local image = build_bootstrap(info)
        for _, engine in ipairs({ "node", "chromium" }) do
            local result = execute(info, engine, { "--js-test", fixture.source .. "/bootstrap.mjs", "--", image })
            assert.is_true(result.ok, result.output)
            assert.truthy(result.output:find('BOOTSTRAP {"verdict":"PASS"}', 1, true), result.output)
            -- The runner exits with the status of every run() result.
            for _, case in ipairs({ { "return", 3 }, { "fail", 1 }, { "cancel", 1 }, { "exit", 7 },
                    { "fail-exit", 7 } }) do
                local ran = execute(info, engine, { fixture.root .. "/" .. image, "--", case[1] })
                assert.equal(case[2], ran.status, ran.output)
            end
        end
    end)
end)
