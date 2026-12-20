-- Build the browser records programs (spec/fixtures/browser_records) for
-- collect.mjs with the installation's titanc, under the profile its browser
-- SDK recorded, whatever TITAN_BUILD_PROFILE the caller's environment holds.
-- Run it with the browser toolchain selected and the installation's PREFIX.
-- Zero legacy titan-compiler/*.lua dependencies; uses installed ABI 3 titanc
-- and scripts/check_browser_gate.lua.
local lfs = require "lfs"

local is_windows = package.config:sub(1, 1) == "\\"
local executable_suffix = is_windows and ".exe" or ""

local function to_slash(p)
  return (p:gsub("\\", "/"))
end

local function is_absolute(p)
  return p:match("^/") or p:match("^%a:[/\\]")
end

local function join(...)
  local parts = { ... }
  local out = ""
  for i = 1, #parts do
    local seg = to_slash(parts[i])
    if out == "" then
      out = seg:gsub("/+$", "")
    else
      seg = seg:gsub("^/+", "")
      if seg ~= "" then out = out .. "/" .. seg end
    end
  end
  return out
end

local function q(s)
  return "'" .. tostring(s):gsub("'", "'\\''") .. "'"
end

local function run_argv(argv, extra_env)
  local env_prefix, unsets = {}, {}
  if extra_env then
    for k, v in pairs(extra_env) do
      if v == false then unsets[#unsets + 1] = k
      else env_prefix[#env_prefix + 1] = k .. "=" .. q(v) end
    end
  end
  local cmd_parts = {}
  for _, a in ipairs(argv) do cmd_parts[#cmd_parts + 1] = q(a) end
  local prefix_str = ""
  if #unsets > 0 then prefix_str = "unset " .. table.concat(unsets, " ") .. "; " end
  if #env_prefix > 0 then prefix_str = prefix_str .. table.concat(env_prefix, " ") .. " " end
  local ok, _, code = os.execute(prefix_str .. table.concat(cmd_parts, " "))
  if not ok then
    error("command failed (" .. tostring(code) .. "): " .. table.concat(cmd_parts, " "), 0)
  end
end

local repository = to_slash(assert(lfs.currentdir()))
local output = assert(arg[1], "usage: lua -E spec/browser/build-records.lua OUTPUT")
assert(not arg[2], "build-records.lua accepts exactly one output directory")
if not is_absolute(output) then output = join(repository, output) end
output = to_slash(output)
local prefix = to_slash(assert(os.getenv("TITAN_ROOT") or os.getenv("PREFIX"), "TITAN_ROOT or PREFIX is required"))
local lua_bin = os.getenv("TITAN_LUA") or join(prefix, "bin/lua" .. executable_suffix)
local browser_sdk = join(prefix, "lib/titan-browser/0.7")
local record = assert(io.open(join(browser_sdk, "build-profile"), "rb"))
local profile = assert(record:read("a")):match("^(%a+)%s*$")
record:close()
assert(profile == "production" or profile == "validation", "the SDK records no build profile")

-- One program per build: each has its own main. The records program counts
-- its C allocations through wrappers around the allocator.
for _, program in ipairs({ "records", "stack" }) do
  local argv = { join(prefix, "bin/titanc" .. executable_suffix), "-q", "--target", "browser",
    "--tree", join(repository, "spec/fixtures/browser_records"), "--output", output }
  if program == "records" then
    argv[#argv + 1] = "--c-source"
    argv[#argv + 1] = join(repository, "spec/fixtures/browser_records/records_heap.c")
    argv[#argv + 1] = "--ldflag=-Wl,--wrap=malloc,--wrap=calloc,--wrap=realloc,--wrap=free"
  end
  argv[#argv + 1] = program
  run_argv(argv, {
    TITAN_ROOT = prefix, TITAN_BUILD_PROFILE = profile, TITAN_TARGET = false,
    TITAN_PATH = false, TITAN_PATH_0_6 = false,
    TITAN_BROWSER_SDK = browser_sdk, TITAN_PATH_0_7 = browser_sdk,
  })
  run_argv({ lua_bin, "-E", join(repository, "scripts/check_browser_gate.lua"),
    "imports", "entry", join(output, program .. ".wasm") })
end
io.stdout:write("BROWSER-RECORDS-BUILD " .. output .. " profile=" .. profile .. "\n")
