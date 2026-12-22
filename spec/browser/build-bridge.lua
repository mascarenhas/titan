-- Build only: the real bridge suite is shared by Node and all page engines.
-- Zero legacy titan-compiler/*.lua dependencies; uses installed ABI 3 titanc
-- and scripts/check_browser_gate.lua.
local lfs = require "lfs"

local repository = assert(lfs.currentdir())
local output = assert(arg[1], "usage: lua -E spec/browser/build-bridge.lua OUTPUT")
assert(not arg[2], "build-bridge.lua accepts exactly one output directory")
if not output:match("^/") and not output:match("^%a:[/\\]") then
  output = repository .. "/" .. output
end
local prefix = assert(os.getenv("TITAN_ROOT") or os.getenv("PREFIX"), "TITAN_ROOT or PREFIX is required")
local lua_bin = os.getenv("TITAN_LUA") or (prefix .. "/bin/lua")
local fixture = repository .. "/spec/fixtures/browser_bridge"
local durable = repository .. "/spec/fixtures/browser_durable"
local profile = os.getenv("TITAN_BUILD_PROFILE") or "production"
assert(profile == "production" or profile == "validation",
  "TITAN_BUILD_PROFILE must be production or validation")

local function q(s)
  return "'" .. tostring(s):gsub("'", "'\\''") .. "'"
end

local function dirname(p)
  return p:match("^(.*)[/\\][^/\\]+$") or "."
end

local function mkdir(directory)
  if lfs.attributes(directory, "mode") == "directory" then return end
  local parent = dirname(directory)
  if parent ~= directory and parent ~= "." and parent ~= "" then mkdir(parent) end
  assert(lfs.mkdir(directory))
end

local function read(file)
  local handle = assert(io.open(file, "rb"))
  local bytes = assert(handle:read("a"))
  assert(handle:close())
  return bytes
end

local function write(file, bytes)
  mkdir(dirname(file))
  local handle = assert(io.open(file, "wb"))
  assert(handle:write(bytes))
  assert(handle:close())
end

local function run_argv(argv, extra_env)
  local env_prefix = {}
  local unsets = {}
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

local root = output .. "/images"
mkdir(root)
local built = 0
for _, target in ipairs({
  {name="bridge", owner="browser.tests", testing=true,
    tree=repository .. "/spec/stdlib/titan",
    include=repository .. "/spec/fixtures/browser_runtime",
    source=fixture .. "/independent_states.c", wrap=true, imports={"entry", "fixture:controls"}},
  {name="initializer-failure", owner="initializer_failure", tree=fixture, imports={"entry"}},
  {name="public-states", owner="browser.public_state_tests", testing=true,
    tree=repository .. "/spec/stdlib/titan",
    include=repository .. "/spec/fixtures/browser_runtime",
    source=fixture .. "/independent_states.c", wrap=true, imports={"entry", "fixture:controls", "vfs", "process"}},
  {name="counter", owner="counter", tree=fixture, imports={"entry", "fixture:click"}},
  {name="responsive", owner="responsive", tree=fixture, imports={"entry"}},
  {name="primitives", owner="browser.primitives_tests", testing=true,
    tree=repository .. "/spec/stdlib/titan",
    include=repository .. "/spec/fixtures/browser_runtime",
    source=fixture .. "/independent_states.c", wrap=true, imports={"entry", "fixture:controls"}},
  {name="dom-events", owner="dom_events", tree=fixture, imports={"entry"}},
  {name="durable", owner="durable", tree=durable, bootstrap=true, imports={"entry", "vfs", "sqlite3", "process"}},
  {name="stock-novfs", owner="stock_novfs", tree=durable, bootstrap=true, imports={"entry"}},
  {name="lifecycle", owner="lifecycle", tree=durable, imports={"entry", "vfs"}},
  {name="lifecycle-coroutine", owner="lifecycle_coroutine", tree=durable, imports={"entry"}},
  {name="os-process", owner="os.browser_tests", tree=repository .. "/spec/stdlib/titan",
    imports={"entry", "vfs", "process"}},
}) do
  local image = root .. "/" .. target.name .. ".mjs"
  local argv = {prefix .. "/bin/titanc", "-q", "--incremental", "--target", "browser",
    "--tree", target.tree, "--output", root .. "/objects/" .. target.name, "--exe", image}
  if target.include then
    argv[#argv + 1] = "-I"
    argv[#argv + 1] = target.include
  end
  if not target.bootstrap then argv[#argv + 1] = "--no-uv-bootstrap" end
  if target.source then
    argv[#argv + 1] = "--c-source"
    argv[#argv + 1] = target.source
  end
  if target.wrap then
    argv[#argv + 1] = "--ldflag=-Wl,--wrap=titan_browser_host_identity_live," ..
      "--wrap=titan_browser_host_state_closed,--wrap=malloc"
  end
  if target.testing then argv[#argv + 1] = "--test" end
  argv[#argv + 1] = target.owner
  run_argv(argv, {
    TITAN_ROOT = prefix,
    TITAN_TARGET = false,
    TITAN_PATH = false,
    TITAN_BROWSER_SDK = prefix .. "/lib/titan-browser/0.7",
    TITAN_PATH_0_7 = prefix .. "/lib/titan-browser/0.7",
  })
  for _, suffix in ipairs({".mjs", ".wasm", ".wasm.map", ".wasm.trace.gz"}) do
    local artifact = root .. "/" .. target.name .. suffix
    assert(lfs.attributes(artifact, "mode") == "file", "missing built image asset " .. artifact)
  end
  run_argv({lua_bin, "-E", repository .. "/scripts/check_browser_gate.lua",
    "imports", table.concat(target.imports, ","), root .. "/" .. target.name .. ".wasm"})
  io.stdout:write(string.format("BRIDGE-IMAGE profile=%s owner=%s image=%s imports=%s\n",
    profile, target.owner, image, table.concat(target.imports, ",")))
  built = built + 1
end

for _, name in ipairs({"bindings.mjs", "integration.mjs", "unhandled.mjs", "unhandled-result.mjs",
    "poison-retirement.mjs", "counter.mjs", "responsive.mjs", "primitives.mjs", "dom_events.mjs"}) do
  write(output .. "/" .. name, read(fixture .. "/" .. name))
end
write(output .. "/spec/browser/os-process.test.mjs",
  read(repository .. "/spec/browser/os-process.test.mjs"))
for _, name in ipairs({"support.mjs", "os-process-bin.mjs", "os-process-custom-worker.mjs"}) do
  write(output .. "/spec/fixtures/browser_scheduler/" .. name,
    read(repository .. "/spec/fixtures/browser_scheduler/" .. name))
end
write(output .. "/fixture-imports.mjs",
  read(repository .. "/spec/fixtures/browser_runtime/fixture-imports.mjs"))
io.stdout:write(string.format("BRIDGE-GATE %s profile=%s images=%d\n", output, profile, built))
