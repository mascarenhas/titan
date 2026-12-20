#!/usr/bin/env lua
-- Standalone zero-Busted harness for the browser chapter's opening page,
-- documented http-dev-server, locateFile, Vite bundling, and missing-trace
-- refusal (migrating spec/coder/browser_docs_spec.lua:64).
local lfs = require "lfs"
local uv = require "luv"

local repository = (assert(lfs.currentdir())):gsub("\\", "/")
local common = dofile(repository .. "/spec/browser/build-common.lua")
local doc_check = dofile(repository .. "/scripts/doc_check.lua")

local function fail(msg)
  io.stderr:write("browser-docs: ", tostring(msg), "\n")
  os.exit(1)
end

if common.is_windows then
  print("SKIP: browser documentation check requires POSIX doc_check.run shell workflow")
  os.exit(0)
end

for _, name in ipairs({ "TITAN_VITE_ROOT", "TITAN_PLAYWRIGHT_ROOT" }) do
  local value = os.getenv(name)
  if not value or value == "" then
    local reason = "browser documentation check requires " .. name
    if os.getenv("TITAN_REQUIRE_BROWSER_DEPLOYMENT") == "1" then
      fail(reason)
    end
    print("SKIP: " .. reason)
    os.exit(0)
  end
end

local prefix = common.to_slash(assert(os.getenv("TITAN_ROOT") or os.getenv("PREFIX"),
  "TITAN_ROOT or PREFIX is required"))
local lua_bin = os.getenv("TITAN_LUA") or common.join(prefix, "bin/lua" .. common.executable_suffix)
local node_bin = os.getenv("TITAN_NODE") or "node"
local node_dir = ""
if node_bin:find("/", 1, true) then
  node_dir = common.dirname(node_bin)
else
  local ok_which, which_out = common.run_argv({ "sh", "-c", "command -v node" }, nil, { capture = true })
  if ok_which then
    node_bin = which_out:match("^%s*(.-)%s*$")
    node_dir = common.dirname(node_bin)
  end
end
if node_bin == "" or node_dir == "" then fail("node executable not found on PATH") end

local vite_root = os.getenv("TITAN_VITE_ROOT")
local playwright_root = os.getenv("TITAN_PLAYWRIGHT_ROOT")
local titan_chrome = os.getenv("TITAN_CHROME")

local tmp_base = os.getenv("TMPDIR") or "/tmp"
local workspace = common.join(tmp_base,
  string.format("titan-browser-docs-%d-%d", os.time(), math.random(100000, 999999)))
common.mkdir(workspace)

local function run_check()
  local chapter = "doc/language/browser-target.md"
  local opening = assert(doc_check.section(common.read(common.join(repository, chapter)),
    "A first web page"))
  local plan = assert(doc_check.plan({ { name = chapter, text = opening } },
    { workspace = workspace, source = repository, vite_root = vite_root }))
  assert(plan.expectations.page, chapter .. " lacks expected page output")

  -- The reader's shell: installation on PATH, Node available for Vite, and no Titan overrides.
  assert(doc_check.run(plan, {
    PATH = common.join(prefix, "bin") .. ":" .. node_dir .. ":" .. (os.getenv("PATH") or ""),
    TITAN_ROOT = false,
    TITAN_TARGET = false,
    TITAN_TARGET_PACK = false,
    TITAN_BROWSER_SDK = false,
    TITAN_PATH = false,
    TITAN_PATH_0_6 = false,
    TITAN_PATH_0_7 = false,
    TITAN_EXTRA_CPPFLAGS = false,
    TITAN_EXTRA_CFLAGS = false,
    TITAN_EXTRA_LDFLAGS = false,
  }))

  common.run_argv({ lua_bin, "-E", common.join(repository, "scripts/check_browser_gate.lua"),
    "imports", "entry", common.join(workspace, "out/hello.wasm") })

  local expected = common.join(workspace, "expected-page.txt")
  common.write(expected, plan.expectations.page)

  local env = {
    TITAN_VITE_ROOT = vite_root,
    TITAN_PLAYWRIGHT_ROOT = playwright_root,
  }
  if titan_chrome and titan_chrome ~= "" then env.TITAN_CHROME = titan_chrome end

  local ok, output, code, sig = common.run_argv({
    node_bin,
    common.join(repository, "spec/fixtures/browser_docs/docs.mjs"),
    workspace,
    expected,
  }, env, { capture = true })
  io.stdout:write("BROWSER-DOCS ", output)
  if output:sub(-1) ~= "\n" then io.stdout:write("\n") end
  io.stdout:flush()
  if not ok then
    error(string.format("docs.mjs failed (code=%s, signal=%s): %s",
      tostring(code), tostring(sig), output), 0)
  end
  for _, needle in ipairs({
    '"verdict":"PASS"',
    '"nodeDefault":true',
    '"missingTrace":"failed"',
    '"pages":3',
    '"vite":"8.3.6"',
  }) do
    if not output:find(needle, 1, true) then
      error("docs.mjs output missing " .. needle .. ": " .. output, 0)
    end
  end
end

local case_id = "cli.browser_docs.test_first_web_page_vite_and_chromium"
print("[==========] Running Titan tests.")
print("[ RUN      ] " .. case_id)
local started = uv.hrtime()
local ok, err = pcall(run_check)
local elapsed_ms = (uv.hrtime() - started) / 1e6
common.rm_rf(workspace)
if not ok then
  print(string.format("[  FAILED  ] %s (%.2f ms)", case_id, elapsed_ms))
  print(string.format("[==========] 1 test ran. (%.2f ms total)", elapsed_ms))
  print("[  FAILED  ] 1 test.")
  fail(err)
end
print(string.format("[       OK ] %s (%.2f ms)", case_id, elapsed_ms))
print(string.format("[==========] 1 test ran. (%.2f ms total)", elapsed_ms))
print("[  PASSED  ] 1 test.")
print("BROWSER-DOCS-CHECK PASS")
