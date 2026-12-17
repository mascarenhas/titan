-- Build only: the same staged gate is consumed by Node and all page engines.
-- Zero legacy titan-compiler/*.lua dependencies; uses installed ABI 3 titanc,
-- scripts/check_browser_gate.lua, and pure-Lua TTRC\1 table rewriting.
local lfs = require "lfs"
local repository = assert(lfs.currentdir())
local output = assert(arg[1], "usage: lua -E spec/browser/build-trace.lua OUTPUT")
assert(not arg[2], "build-trace.lua accepts exactly one output directory")
if not output:match("^/") and not output:match("^%a:[/\\]") then
  output = repository .. "/" .. output
end
local prefix = assert(os.getenv("TITAN_ROOT") or os.getenv("PREFIX"), "TITAN_ROOT or PREFIX is required")
local lua_bin = os.getenv("TITAN_LUA") or (prefix .. "/bin/lua")
local node_bin = os.getenv("TITAN_NODE") or "node"
local fixture = repository .. "/spec/fixtures/browser_trace"

local cases = {
  "test_direct_locations", "test_selected_contributor_locations",
  "test_mixed_merge_order", "test_lua_tail_call_marker", "test_method_entry",
  "test_bound_method_entry", "test_interface_entry", "test_bound_interface_entry",
  "test_static_entry", "test_callable_adjustment_entry", "test_lambda_entry",
  "test_immediate_literal_single_frame", "test_unmapped_adjacent_c_function",
  "test_bare_rethrow", "test_fresh_raise", "test_public_backtrace_and_pin",
  "test_caught_trace_clearing", "test_defer_failure", "test_independent_lua_states",
  "test_state_close", "test_merge_allocation_limit", "test_nested_capture",
  "test_locations_before_after_yield", "test_coroutine_propagation_append",
  "test_recursion_beyond_ten", "test_recursion_near_capacity",
  "test_recursion_capacity_truncation", "test_mixed_recursion_headroom",
  "test_mixed_recursion_overflow", "test_pcall_recursion_overflow",
  "test_task_trace_after_turn", "test_task_trace_after_timer",
  "test_task_trace_after_request", "test_task_trace_after_channel",
  "test_delivered_handler_trace", "test_task_error_raise_handoff",
  "test_task_rethrow_and_fresh_raise_across_await", "test_task_coroutine_append",
  "test_task_cleanup_trace_during_cancellation",
}
local special = { "test_host_capture_ready", "test_host_capture_failed", "test_host_lua_fallback_capacity",
  "test_degraded_map", "test_degraded_lua_capacity", "test_missing_symbols", "test_task_entry_targets" }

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

local function gunzip_file(gz_path)
  local out_path = gz_path .. ".raw.tmp"
  run_argv({node_bin, "-e",
    "const fs=require('node:fs'),z=require('node:zlib');" ..
    "fs.writeFileSync(process.argv[2],z.gunzipSync(fs.readFileSync(process.argv[1])))",
    gz_path, out_path})
  local bytes = read(out_path)
  os.remove(out_path)
  return bytes
end

-- Clear all function names from a valid TTRC\1 table while retaining source
-- basenames, ranges, segments, and declaring-source indices intact.
local function strip_ttrc_function_names(ttrc)
  assert(ttrc:sub(1, 8) == "TTRC\1\0\0\0", "invalid TTRC magic")
  local key = ttrc:sub(9, 72)
  local imports, count, segments, basenames, texts_size = string.unpack("<I4I4I4I4I4", ttrc, 73)
  local pos = 93
  local numbers_len = count * 8
  local numbers = ttrc:sub(pos, pos + numbers_len - 1); pos = pos + numbers_len
  local pcs_len = segments * 4
  local pcs = ttrc:sub(pos, pos + pcs_len - 1); pos = pos + pcs_len
  local lines_len = segments * 4
  local lines = ttrc:sub(pos, pos + lines_len - 1); pos = pos + lines_len
  local offsets_count = basenames + imports + count + 1
  local base_offsets = ttrc:sub(pos, pos + basenames * 4 - 1)
  local base_texts_len = string.unpack("<I4", ttrc, pos + basenames * 4)
  pos = pos + offsets_count * 4
  local sources_len = segments * 2
  local sources = ttrc:sub(pos, pos + sources_len - 1); pos = pos + sources_len
  local declared_len = count * 2
  local declared = ttrc:sub(pos, pos + declared_len - 1); pos = pos + declared_len
  local texts = ttrc:sub(pos, pos + texts_size - 1)
  assert(#texts == texts_size, "truncated TTRC texts")
  local fn_offsets = string.rep(string.pack("<I4", base_texts_len), imports + count + 1)
  return "TTRC\1\0\0\0" .. key ..
    string.pack("<I4I4I4I4I4", imports, count, segments, basenames, base_texts_len) ..
    numbers .. pcs .. lines .. base_offsets .. fn_offsets .. sources .. declared ..
    texts:sub(1, base_texts_len)
end

local function json(value)
  if type(value) == "string" then
    return '"' .. value:gsub('[%z\1-\31\\"]', function(c)
      return string.format('\\u%04x', c:byte())
    end) .. '"'
  elseif type(value) == "number" then return tostring(value)
  elseif type(value) == "boolean" then return value and "true" or "false"
  elseif type(value) == "table" then
    local rows = {}; for _, item in ipairs(value) do rows[#rows + 1] = json(item) end
    return "[" .. table.concat(rows, ",") .. "]"
  end
  error("unsupported manifest value")
end

local all = {}; for _, name in ipairs(cases) do all[#all + 1] = "trace_cases." .. name end
for _, name in ipairs(special) do all[#all + 1] = "trace_cases." .. name end
table.sort(all)
mkdir(output)
local profile = os.getenv("TITAN_BUILD_PROFILE") or "production"
assert(profile == "production" or profile == "validation",
  "TITAN_BUILD_PROFILE must be production or validation")

local root = output .. "/images"
mkdir(root)
for _, target in ipairs({{name="runtime", owner="trace_cases", testing=true},
                         {name="uncaught", owner="trace_uncaught"},
                         {name="async", owner="trace_async", bootstrap=true}}) do
  local image = root .. "/" .. target.name .. ".mjs"
  local argv = {prefix .. "/bin/titanc", "-q", "--incremental", "--target", "browser",
    "--tree", fixture, "-I", fixture, "--output", root .. "/objects/" .. target.name,
    "--exe", image, "--c-source", fixture .. "/trace_support.c"}
  if not target.bootstrap then argv[#argv + 1] = "--no-uv-bootstrap" end
  if target.testing then argv[#argv + 1] = "--test" end
  argv[#argv + 1] = target.owner
  run_argv(argv, {
    TITAN_ROOT = prefix,
    TITAN_TARGET = false,
    TITAN_PATH = false,
    TITAN_BROWSER_SDK = prefix .. "/lib/titan-browser/0.7",
    TITAN_PATH_0_7 = prefix .. "/lib/titan-browser/0.7",
    CCACHE_DISABLE = "1",
  })
  assert(lfs.attributes(image, "mode") == "file", "missing built image " .. image)
  run_argv({lua_bin, "-E", repository .. "/scripts/check_browser_gate.lua",
    "imports", "entry,fixture:trace", root .. "/" .. target.name .. ".wasm"})
  io.stdout:write("TRACE-IMAGE " .. image .. " nativeCases=" .. (target.testing and #all or 0) .. "\n")
end

local manifest = {profile=profile, imports="fixture-imports.mjs", cases={}, degradedCases={}}
write(output .. "/" .. manifest.imports,
  read(repository .. "/spec/fixtures/browser_runtime/fixture-imports.mjs"))
local function row(list, name, image, test_name, count, kind, status, stderr, program)
  local args = {}
  if type(test_name) == "string" then test_name = {test_name} end
  for _, item in ipairs(test_name or {}) do args[#args + 1] = "--filter=^trace_cases%." .. item .. "$" end
  list[#list + 1] = {name=name, image=image, args=args, program=program == true,
    kind=kind or "returned", status=status or 0, testCount=count, stderrContains=stderr or {}}
end
for _, name in ipairs(cases) do
  row(manifest.cases, name, "images/runtime.mjs", name, 1, nil, nil,
    name == "test_state_close" and {"Lua warning: error in coroutine cleanup (trace-defer)"} or {})
end
for _, host in ipairs({"limit_small", "limit_absent", "limit_accessor", "prepare_callback", "prepare_accessor"}) do
  row(manifest.cases, "host_" .. host, "images/runtime.mjs",
    host == "prepare_accessor" and "test_host_capture_failed" or "test_host_capture_ready", 1)
end
row(manifest.cases, "host_lua_fallback_capacity", "images/runtime.mjs", "test_host_lua_fallback_capacity", 1)
local uncaught = {"trace-uncaught-original", "TRACE uncaught cleanup=1"}
if profile == "validation" then
  table.insert(uncaught, 2, "trace_uncaught.uncaught_middle")
  table.insert(uncaught, 2, "trace_uncaught.uncaught_leaf")
end
row(manifest.cases, "uncaught", "images/uncaught.mjs", nil, 0, "failed", 1, uncaught, true)
local async_report = {"uncaught error in async Task: trace-async-original\nstack traceback:\n"}
if profile == "validation" then
  async_report[#async_report + 1] = "trace_async.async_middle"
  async_report[#async_report + 1] = "trace_async.async_leaf"
end
row(manifest.cases, "async_uncaught", "images/async.mjs", nil, 0, "failed", 1, async_report, true)
row(manifest.cases, "task_entries", "images/runtime.mjs", "test_task_entry_targets", 1)

local map = read(root .. "/runtime.wasm.map")
local gz_bytes = read(root .. "/runtime.wasm.trace.gz")
assert(gz_bytes:sub(1, 2) == "\31\139", "runtime image lacks its gzip trace table")
local trace = gunzip_file(root .. "/runtime.wasm.trace.gz")

for _, variant in ipairs({"missing", "malformed", "truncated", "wrong_image", "foreign_image",
    "missing_symbols"}) do
  local directory = root .. "/" .. variant
  mkdir(directory)
  for _, ext in ipairs({"mjs", "wasm"}) do write(directory .. "/runtime." .. ext, read(root .. "/runtime." .. ext)) end
  local changed
  if variant == "malformed" then
    changed = map
  elseif variant == "truncated" then changed = trace:sub(1, -2)
  elseif variant == "wrong_image" then
    changed = trace:sub(1, 8) .. (trace:sub(9, 9) == "0" and "1" or "0") .. trace:sub(10)
  elseif variant == "foreign_image" then
    changed = read(root .. "/async.wasm.trace.gz")
  elseif variant == "missing_symbols" then
    changed = strip_ttrc_function_names(trace)
  end
  local destination = directory .. "/runtime.wasm.trace.gz"
  if changed then write(destination, changed)
  elseif lfs.attributes(destination) then assert(os.remove(destination)) end
  if variant == "missing_symbols" then
    row(manifest.cases, "missing_symbols", "images/" .. variant .. "/runtime.mjs", "test_missing_symbols", 1)
  else row(manifest.degradedCases, variant, "images/" .. variant .. "/runtime.mjs",
    {"test_degraded_map", "test_degraded_lua_capacity"}, 2) end
end

local function rows(values)
  local encoded = {}
  for _, entry in ipairs(values) do
    encoded[#encoded + 1] = "{" .. table.concat({
      '"name":' .. json(entry.name), '"image":' .. json(entry.image), '"args":' .. json(entry.args),
      '"kind":' .. json(entry.kind), '"status":' .. entry.status,
      '"program":' .. json(entry.program),
      '"testCount":' .. entry.testCount, '"stderrContains":' .. json(entry.stderrContains)}, ",") .. "}"
  end
  return "[\n" .. table.concat(encoded, ",\n") .. "\n]"
end
write(output .. "/manifest.json", '{"profile":' .. json(manifest.profile) ..
  ',"imports":' .. json(manifest.imports) ..
  ',"cases":' .. rows(manifest.cases) .. ',"degradedCases":' .. rows(manifest.degradedCases) .. '}\n')
write(output .. "/trace.test.mjs", read(repository .. "/spec/browser/trace.test.mjs"))
io.stdout:write(string.format("TRACE-GATE %s cases=%d degradedCases=%d nativeCases=%d\n",
  output, #manifest.cases, #manifest.degradedCases, #all))
