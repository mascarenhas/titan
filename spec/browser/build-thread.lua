-- Build the browser thread test images with the installed ABI 3 `titanc --target browser`.
--
--   lua -E spec/browser/build-thread.lua OUTPUT
--
-- Produces OUTPUT/images/{thread_tests,scenarios,control,custom_app,csp_app,malloc_fault}.mjs
-- alongside their .wasm, .wasm.trace.gz, and companion worker files.

local io = require "io"
local os = require "os"
local lfs = require "lfs"

local output = arg[1]
if not output or output == "" then
    io.stderr:write("usage: lua -E spec/browser/build-thread.lua OUTPUT\n")
    os.exit(2)
end

local repository = assert(lfs.currentdir())
if not output:match("^/") and not output:match("^%a:[/\\]") then
    output = repository .. "/" .. output
end

local function q(s)
    return "'" .. tostring(s):gsub("'", "'\\''") .. "'"
end

local function ensure_dir(dir)
    if lfs.attributes(dir, "mode") == "directory" then return end
    local parent = dir:match("^(.*)[/\\][^/\\]+$")
    if parent and parent ~= "" and parent ~= dir then ensure_dir(parent) end
    assert(lfs.mkdir(dir))
end

local images_dir = output .. "/images"
local obj_root = output .. "/objects"
ensure_dir(images_dir)
ensure_dir(obj_root)

local prefix = os.getenv("TITAN_ROOT") or os.getenv("PREFIX")
assert(prefix and prefix ~= "", "TITAN_ROOT or PREFIX must name the installed Titan tree")
local titanc = prefix .. "/bin/titanc"
local sdk = prefix .. "/lib/titan-browser/0.7"
local fixture_dir = repository .. "/spec/fixtures/browser_thread"
local stdlib_tests = repository .. "/spec/stdlib/titan"
local jobs = os.getenv("TITAN_JOBS") or "4"

local function compile(name, extra_args)
    local argv = {
        titanc, "-q", "--target", "browser", "--incremental",
        "-o", obj_root .. "/" .. name,
        "--exe", images_dir .. "/" .. name .. ".mjs",
        "-j" .. jobs,
    }
    for _, item in ipairs(extra_args) do argv[#argv + 1] = item end
    local cmd = { "unset TITAN_TARGET TITAN_PATH;", "TITAN_ROOT=" .. q(prefix),
        "TITAN_BROWSER_SDK=" .. q(sdk), "TITAN_PATH_0_7=" .. q(sdk) }
    for _, a in ipairs(argv) do cmd[#cmd + 1] = q(a) end
    local ok, _, code = os.execute(table.concat(cmd, " "))
    if not ok then
        io.stderr:write("build-thread failed for " .. name .. " (exit " .. tostring(code) .. ")\n")
        os.exit(1)
    end
end

compile("thread_tests", { "--test", "--no-uv-bootstrap", "--tree", stdlib_tests, "thread.tests" })
compile("scenarios", { "--tree", fixture_dir, "scenarios" })
compile("control", { "--tree", fixture_dir, "control" })
compile("custom_app", { "--tree", fixture_dir, "-I", fixture_dir, "custom_app" })
compile("csp_app", { "--tree", fixture_dir, "csp_app" })
compile("malloc_fault", {
    "--tree", fixture_dir,
    "-I", fixture_dir,
    "--c-source", fixture_dir .. "/malloc_fault.c",
    "--ldflag=-Wl,--wrap=malloc",
    "malloc_fault",
})

io.stdout:write("build-thread: built 6 images under " .. images_dir .. "\n")
