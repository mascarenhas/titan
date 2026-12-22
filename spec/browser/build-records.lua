-- Build the browser records programs (spec/fixtures/browser_records) for
-- collect.mjs with the installation's titanc, under the profile its browser
-- SDK recorded, whatever TITAN_BUILD_PROFILE the caller's environment holds.
-- Run it with the browser toolchain selected and the installation's PREFIX.
-- Zero legacy titan-compiler/*.lua dependencies; uses installed ABI 3 titanc
-- and scripts/check_browser_gate.lua.
local lfs = require "lfs"

local script_source = debug.getinfo(1, "S").source
if script_source:sub(1, 1) == "@" then script_source = script_source:sub(2) end
local script_dir = script_source:gsub("\\", "/"):match("^(.*)/[^/]+$") or "."
local common = dofile(script_dir .. "/build-common.lua")

local repository = common.to_slash(assert(lfs.currentdir()))
local output = assert(arg[1], "usage: lua -E spec/browser/build-records.lua OUTPUT")
assert(not arg[2], "build-records.lua accepts exactly one output directory")
if not common.is_absolute(output) then output = common.join(repository, output) end
output = common.to_slash(output)
local prefix = common.to_slash(assert(os.getenv("TITAN_ROOT") or os.getenv("PREFIX"), "TITAN_ROOT or PREFIX is required"))
local lua_bin = os.getenv("TITAN_LUA") or common.join(prefix, "bin/lua" .. common.executable_suffix)
local browser_sdk = common.join(prefix, "lib/titan-browser/0.7")
local profile = common.read(common.join(browser_sdk, "build-profile")):match("^(%a+)%s*$")
assert(profile == "production" or profile == "validation", "the SDK records no build profile")

-- One program per build: each has its own main. The records program counts
-- its C allocations through wrappers around the allocator.
for _, program in ipairs({ "records", "stack" }) do
  local argv = { common.join(prefix, "bin/titanc" .. common.executable_suffix), "-q", "--target", "browser",
    "--tree", common.join(repository, "spec/fixtures/browser_records"), "--output", output }
  if program == "records" then
    argv[#argv + 1] = "--c-source"
    argv[#argv + 1] = common.join(repository, "spec/fixtures/browser_records/records_heap.c")
    argv[#argv + 1] = "--ldflag=-Wl,--wrap=malloc,--wrap=calloc,--wrap=realloc,--wrap=free"
  end
  argv[#argv + 1] = program
  common.run_argv(argv, {
    TITAN_ROOT = prefix, TITAN_BUILD_PROFILE = profile, TITAN_TARGET = false,
    TITAN_TARGET_PACK = false, TITAN_PATH = false, TITAN_PATH_0_6 = false,
    TITAN_BROWSER_SDK = browser_sdk, TITAN_PATH_0_7 = browser_sdk,
  })
  common.run_argv({ lua_bin, "-E", common.join(repository, "scripts/check_browser_gate.lua"),
    "imports", "entry", common.join(output, program .. ".wasm") })
end
io.stdout:write("BROWSER-RECORDS-BUILD " .. output .. " profile=" .. profile .. "\n")
