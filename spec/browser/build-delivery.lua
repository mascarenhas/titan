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

local script_source = debug.getinfo(1, "S").source
if script_source:sub(1, 1) == "@" then script_source = script_source:sub(2) end
local script_dir = script_source:gsub("\\", "/"):match("^(.*)/[^/]+$") or "."
local common = dofile(script_dir .. "/build-common.lua")

local repository = common.to_slash(assert(lfs.currentdir()))
local built = arg[1] == "--built"
local output = assert(arg[built and 2 or 1], "usage: lua -E spec/browser/build-delivery.lua [--built] OUTPUT")
assert(not arg[built and 3 or 2], "build-delivery.lua accepts exactly one output directory")
if not common.is_absolute(output) then output = common.join(repository, output) end
output = common.to_slash(output)
local prefix = common.to_slash(assert(os.getenv("TITAN_ROOT") or os.getenv("PREFIX"), "TITAN_ROOT or PREFIX is required"))
local lua_bin = os.getenv("TITAN_LUA") or common.join(prefix, "bin/lua" .. common.executable_suffix)
local doc_check = dofile(common.join(repository, "scripts/doc_check.lua"))

local function check_imports(wasm_path, classes)
  common.run_argv({ lua_bin, "-E", common.join(repository, "scripts/check_browser_gate.lua"),
    "imports", table.concat(classes, ","), wasm_path })
end

local function json_string(text)
  return '"' .. text:gsub('[%c"\\]', function(character)
    return string.format("\\u%04x", character:byte())
  end) .. '"'
end

local profile = common.read(common.join(prefix, "lib/titan-browser/0.7/build-profile")):match("^(%a+)%s*$")
assert(profile == "production" or profile == "validation", "the SDK records no build profile")

-- The section's commands, verbatim, in the reader's shell: the installation
-- on PATH, PREFIX naming it, its profile, and no Titan overrides.
local chapter = "doc/language/browser-target.md"
local section = assert(doc_check.section(common.read(common.join(repository, chapter)), "A complete application"))
local plan = assert(doc_check.plan({ { name = chapter, text = section } },
  { workspace = output, source = repository }))
assert(plan.expectations.app and plan.expectations["app-errors"], chapter .. " lacks the application's expected output")
if built then
  -- The chapter's first page built the server and its own image beside the
  -- application.
  assert(lfs.attributes(common.join(output, "http-dev-server" .. common.executable_suffix), "mode") == "file",
    "no http-dev-server in " .. output)
  check_imports(common.join(output, "out/hello.wasm"), { "entry" })
else
  common.mkdir(output)
  local environment = {
    PATH = common.join(prefix, "bin") .. (common.is_windows and ";" or ":") .. assert(os.getenv("PATH")),
    PREFIX = prefix, TITAN_BUILD_PROFILE = profile,
    TITAN_ROOT = false, TITAN_TARGET = false, TITAN_TARGET_PACK = false, TITAN_BROWSER_SDK = false,
    TITAN_PATH_0_6 = false, TITAN_PATH_0_7 = false, TITAN_PATH = false,
  }
  if common.is_windows then
    local command = common.join(output, "build-delivery.sh")
    common.write(command, plan.script)
    common.run_argv({ "sh.exe", command }, environment)
  else
    assert(doc_check.run(plan, environment))
  end

  -- The documented server, built natively from the manual's source.
  common.run_argv({ common.join(prefix, "bin/titanc" .. common.executable_suffix), "-q", "--incremental",
    "--tree", common.join(repository, "doc/language"), "--output", common.join(output, "native"),
    "--exe", common.join(output, "http-dev-server" .. common.executable_suffix), "http-dev-server" }, {
      TITAN_ROOT = prefix, TITAN_BUILD_PROFILE = profile, TITAN_TARGET = false,
      TITAN_TARGET_PACK = false, TITAN_BROWSER_SDK = false, TITAN_PATH = false,
      TITAN_PATH_0_6 = false, TITAN_PATH_0_7 = false,
    })
end
-- The application imports titan.lua, so it links the filesystem and process runtimes.
check_imports(common.join(output, "browser-app/out/app.wasm"), { "entry", "vfs", "process" })

-- The Node run's module and the expectations it shares with the hosted test
-- sit at the root that titan-browser-run serves.
for _, name in ipairs({ "dod.test.mjs", "expectations.mjs" }) do
  common.write(common.join(output, name), common.read(common.join(repository, "spec/fixtures/browser_delivery", name)))
end
common.write(common.join(output, "delivery.json"), "{" .. table.concat({
  '"profile":' .. json_string(profile),
  '"site":' .. json_string("browser-app/site"),
  '"output":' .. json_string(plan.expectations.app),
  '"errors":' .. json_string(plan.expectations["app-errors"]),
}, ",") .. "}\n")
io.stdout:write("BROWSER-DELIVERY " .. output .. " profile=" .. profile .. "\n")
