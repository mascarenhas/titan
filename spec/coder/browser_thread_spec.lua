local assert = require "luassert"
local lfs = require "lfs"
local process = require "titan-compiler.process"
local toolchain = require "spec.support.browser_toolchain"
local checks = dofile("scripts/browser_stdlib.lua")
local repository = assert(lfs.currentdir())
local output = repository .. "/out/browser-thread"

local function execute(argv, env, log)
    local result = process.capture(argv, { cwd = repository, env = env })
    local file = assert(io.open(output .. "/" .. log .. ".log", "wb"))
    assert(file:write(result.output or result.diagnostic or ""))
    assert(file:close())
    assert.is_true(result.ok, result.output or result.diagnostic)
    return result.output
end

describe("browser titan.thread runtime and stdlib", function()
    it("verifies COOP/COEP thread suite, import gating, F1/F2 abandonment, and WaitHub under Node and Chromium",
        function()
            local info, why = toolchain.require({ node = true, chrome = true, sdk = true })
            if not info then pending(why or "browser toolchain unavailable") return end
            local env = {
                TITAN_ROOT = info.prefix,
                TITAN_NODE = info.node.path,
                TITAN_CHROME = info.chrome.path,
                TITAN_THREAD_OUTPUT = output,
                TITAN_REQUIRE_BROWSER_TOOLCHAIN = "1",
            }
            local build = process.capture({ info.lua, "-E", "spec/browser/build-thread.lua", output },
                { cwd = repository, env = env })
            assert.is_true(build.ok, build.output or build.diagnostic)

            -- Unlinked control image MUST have zero thread imports; thread images stay within reviewed classes.
            toolchain.check_imports(output .. "/images/control.mjs", { "entry" })
            toolchain.check_imports(output .. "/images/thread_tests.mjs", { "entry", "vfs", "sqlite3", "process", "thread" })
            toolchain.check_imports(output .. "/images/scenarios.mjs", { "entry", "vfs", "sqlite3", "thread" })
            toolchain.check_imports(output .. "/images/malloc_fault.mjs", { "entry", "thread" })
            -- Run thread.tests via titan-browser-run (with --cross-origin-isolated) and verify full inventory evidence.
            for _, engine in ipairs({ "node", "chromium" }) do
                local argv = toolchain.runner(info, "--engine", engine, "--cross-origin-isolated",
                    "--timeout", "300000", "--grace", "2000", "--root", output .. "/images",
                    output .. "/images/thread_tests.mjs")
                local log = execute(argv, env, "thread-tests-" .. engine)
                assert.truthy(log:find("[==========]", 1, true), log)
                assert.is_nil(log:find("[  FAILED  ]", 1, true), log)
                assert(checks.require_evidence(checks.status_inventory, log, { ["thread.tests"] = true }))
            end

            -- Run full Node + Chromium cross-engine scenarios (unisolated fail-fast, F1/F2, WaitHub, CSP, importsModule).
            execute({ info.node.path, "--test", "spec/browser/thread.test.mjs" }, env, "thread-scenarios")
        end)
end)
