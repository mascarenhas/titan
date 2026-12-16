-- Build the browser thread test images with the installed `titanc --target browser`.
--
--   lua -E spec/browser/build-thread.lua OUTPUT
--
-- Produces OUTPUT/images/{thread_tests,scenarios,control,custom_app}.mjs
-- alongside their .wasm, .wasm.trace.gz, and any companion storage files.

local io = require "io"
local os = require "os"
local lfs = require "lfs"
local paths = require "titan-compiler.path"
local process = require "titan-compiler.process"

local output = arg[1]
if not output or output == "" then
    io.stderr:write("usage: lua -E spec/browser/build-thread.lua OUTPUT\n")
    os.exit(2)
end

local repository = assert(lfs.currentdir())
output = paths.normalize(output:match("^/") and output or paths.join(repository, output))

local function ensure_dir(dir)
    if lfs.attributes(dir, "mode") == "directory" then return end
    local parent = dir:match("^(.*)/[^/]+$")
    if parent and parent ~= "" and parent ~= dir then ensure_dir(parent) end
    assert(lfs.mkdir(dir))
end

local images_dir = paths.join(output, "images")
local obj_root = paths.join(output, "objects")
ensure_dir(images_dir)
ensure_dir(obj_root)

local prefix = os.getenv("TITAN_ROOT") or os.getenv("PREFIX")
assert(prefix and prefix ~= "", "TITAN_ROOT or PREFIX must name the installed Titan tree")
local titanc = paths.join(prefix, "bin", "titanc")
local sdk = paths.join(prefix, "lib", "titan-browser", "0.6")
local fixture_dir = paths.join(repository, "spec", "fixtures", "browser_thread")
local stdlib_tests = paths.join(repository, "spec", "stdlib", "titan")
local jobs = os.getenv("TITAN_JOBS") or "4"

local function compile(name, extra_args)
    local argv = {
        titanc, "-q", "--target", "browser", "--incremental",
        "-o", paths.join(obj_root, name),
        "--exe", paths.join(images_dir, name .. ".mjs"),
        "-j" .. jobs,
    }
    for _, item in ipairs(extra_args) do argv[#argv + 1] = item end
    local env = {
        TITAN_ROOT = prefix,
        TITAN_PATH_0_6 = sdk,
        TITAN_TARGET = "",
        TITAN_EXTRA_CPPFLAGS = "",
        TITAN_EXTRA_CFLAGS = "",
        TITAN_EXTRA_LDFLAGS = "",
        TITAN_PROBE_CACHE_DISABLE = "1",
    }
    local result = process.capture(argv, { cwd = repository, env = env })
    if not result.ok then
        io.stderr:write("build-thread failed for " .. name .. ":\n" ..
            (result.output or result.diagnostic or "unknown error") .. "\n")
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
    "--c-source", paths.join(fixture_dir, "malloc_fault.c"),
    "--ldflag=-Wl,--wrap=malloc",
    "malloc_fault",
})

io.stdout:write("build-thread: built 6 images under " .. images_dir .. "\n")
