-- Build the browser chapter's complete application exactly as its section
-- documents, plus the documented http-dev-server, for the hosted deployment
-- test (spec/fixtures/browser_delivery/hosted.mjs) and the Node run
-- (dod.test.mjs). Run it with wasi-sdk 34 and Binaryen 133 active and the
-- installation's PREFIX; the build uses the profile that the installation's
-- browser SDK recorded, whatever TITAN_BUILD_PROFILE the caller's environment
-- holds.
-- With --built, the clean-checkout job's doc_check run has already run the
-- whole chapter in OUTPUT, and this only checks and stages what it built.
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

local function dirname(p)
  return to_slash(p):match("^(.*)/[^/]+$") or "."
end

local function q(s)
  return "'" .. tostring(s):gsub("'", "'\\''") .. "'"
end

local function mkdir(directory)
  directory = to_slash(directory)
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
local built = arg[1] == "--built"
local output = assert(arg[built and 2 or 1], "usage: lua -E spec/browser/build-delivery.lua [--built] OUTPUT")
assert(not arg[built and 3 or 2], "build-delivery.lua accepts exactly one output directory")
if not is_absolute(output) then output = join(repository, output) end
output = to_slash(output)
local prefix = to_slash(assert(os.getenv("TITAN_ROOT") or os.getenv("PREFIX"), "TITAN_ROOT or PREFIX is required"))
local lua_bin = os.getenv("TITAN_LUA") or join(prefix, "bin/lua" .. executable_suffix)
local doc_check = dofile(join(repository, "scripts/doc_check.lua"))

local function check_imports(wasm_path, classes)
  run_argv({ lua_bin, "-E", join(repository, "scripts/check_browser_gate.lua"),
    "imports", table.concat(classes, ","), wasm_path })
end

local function json_string(text)
  return '"' .. text:gsub('[%c"\\]', function(character)
    return string.format("\\u%04x", character:byte())
  end) .. '"'
end

local profile = read(join(prefix, "lib/titan-browser/0.7/build-profile")):match("^(%a+)%s*$")
assert(profile == "production" or profile == "validation", "the SDK records no build profile")

-- The section's commands, verbatim, in the reader's shell: the installation
-- on PATH, PREFIX naming it, its profile, and no Titan overrides.
local chapter = "doc/language/browser-target.md"
local section = assert(doc_check.section(read(join(repository, chapter)), "A complete application"))
local plan = assert(doc_check.plan({ { name = chapter, text = section } },
  { workspace = output, source = repository }))
assert(plan.expectations.app and plan.expectations["app-errors"], chapter .. " lacks the application's expected output")
if built then
  -- The chapter's first page built the server and its own image beside the
  -- application.
  assert(lfs.attributes(join(output, "http-dev-server" .. executable_suffix), "mode") == "file",
    "no http-dev-server in " .. output)
  check_imports(join(output, "out/hello.wasm"), { "entry" })
else
  mkdir(output)
  local environment = {
    PATH = join(prefix, "bin") .. (is_windows and ";" or ":") .. assert(os.getenv("PATH")),
    PREFIX = prefix, TITAN_BUILD_PROFILE = profile,
    TITAN_ROOT = false, TITAN_TARGET = false, TITAN_PATH_0_6 = false, TITAN_PATH_0_7 = false, TITAN_PATH = false,
  }
  if is_windows then
    local command = join(output, "build-delivery.sh")
    write(command, plan.script)
    run_argv({ "sh.exe", command }, environment)
  else
    assert(doc_check.run(plan, environment))
  end

  -- The documented server, built natively from the manual's source.
  run_argv({ join(prefix, "bin/titanc" .. executable_suffix), "-q", "--incremental",
    "--tree", join(repository, "doc/language"), "--output", join(output, "native"),
    "--exe", join(output, "http-dev-server" .. executable_suffix), "http-dev-server" }, {
      TITAN_ROOT = prefix, TITAN_BUILD_PROFILE = profile, TITAN_TARGET = false,
      TITAN_PATH = false, TITAN_PATH_0_6 = false, TITAN_PATH_0_7 = false,
    })
end
-- The application imports titan.lua, so it links the filesystem and process runtimes.
check_imports(join(output, "browser-app/out/app.wasm"), { "entry", "vfs", "process" })

-- The Node run's module and the expectations it shares with the hosted test
-- sit at the root that titan-browser-run serves.
for _, name in ipairs({ "dod.test.mjs", "expectations.mjs" }) do
  write(join(output, name), read(join(repository, "spec/fixtures/browser_delivery", name)))
end
write(join(output, "delivery.json"), "{" .. table.concat({
  '"profile":' .. json_string(profile),
  '"site":' .. json_string("browser-app/site"),
  '"output":' .. json_string(plan.expectations.app),
  '"errors":' .. json_string(plan.expectations["app-errors"]),
}, ",") .. "}\n")
io.stdout:write("BROWSER-DELIVERY " .. output .. " profile=" .. profile .. "\n")
