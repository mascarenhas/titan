-- Standalone pure-Lua test harness for Titan 0.7.0's decoupled titan-dts-gen
-- and titan-compiler/dts/*.lua suites (zero Busted, zero legacy Lua compiler).
local lfs = require "lfs"

local M = {}

local function deep_eq(a, b)
  if type(a) ~= type(b) then return false end
  if type(a) ~= "table" then return a == b end
  for k, v in pairs(a) do if not deep_eq(v, b[k]) then return false end end
  for k in pairs(b) do if a[k] == nil then return false end end
  return true
end

local function fmt_val(v)
  if type(v) == "string" then return string.format("%q", v) end
  return tostring(v)
end

local assert_api = {}
function assert_api.equal(expected, actual, msg)
  if expected ~= actual then
    error((msg and (tostring(msg) .. ": ") or "") ..
      "expected " .. fmt_val(expected) .. ", got " .. fmt_val(actual), 2)
  end
end
function assert_api.is_true(v, msg)
  if v ~= true then error(msg or ("expected true, got " .. fmt_val(v)), 2) end
end
function assert_api.is_false(v, msg)
  if v ~= false then error(msg or ("expected false, got " .. fmt_val(v)), 2) end
end
function assert_api.is_nil(v, msg)
  if v ~= nil then error(msg or ("expected nil, got " .. fmt_val(v)), 2) end
end
function assert_api.is_not_nil(v, msg)
  if v == nil then error(msg or "expected non-nil", 2) end
end
function assert_api.is_table(v, msg)
  if type(v) ~= "table" then error(msg or ("expected table, got " .. type(v)), 2) end
end
function assert_api.is_string(v, msg)
  if type(v) ~= "string" then error(msg or ("expected string, got " .. type(v)), 2) end
end
function assert_api.is_number(v, msg)
  if type(v) ~= "number" then error(msg or ("expected number, got " .. type(v)), 2) end
end
function assert_api.is_function(v, msg)
  if type(v) ~= "function" then error(msg or ("expected function, got " .. type(v)), 2) end
end
function assert_api.truthy(v, msg)
  if not v then error(msg or ("expected truthy, got " .. fmt_val(v)), 2) end
end
function assert_api.falsy(v, msg)
  if v then error(msg or ("expected falsy, got " .. fmt_val(v)), 2) end
end
function assert_api.same(expected, actual, msg)
  if not deep_eq(expected, actual) then
    error(msg or ("tables differ:\nexpected: " .. fmt_val(expected) .. "\nactual: " .. fmt_val(actual)), 2)
  end
end
function assert_api.matches(pattern, str, init, plain)
  local msg
  if type(init) == "string" then msg = init; init = 1 end
  if type(str) ~= "string" or not str:find(pattern, init or 1, plain) then
    error((msg and (msg .. ": ") or "") .. "pattern " .. fmt_val(pattern) .. " did not match:\n" .. tostring(str), 2)
  end
end
function assert_api.not_matches(pattern, str, init, plain)
  local msg
  if type(init) == "string" then msg = init; init = 1 end
  if type(str) == "string" and str:find(pattern, init or 1, plain) then
    error((msg and (msg .. ": ") or "") .. "pattern " .. fmt_val(pattern) .. " unexpectedly matched:\n" .. tostring(str), 2)
  end
end
function assert_api.has_error(fn, expected)
  local ok, err = pcall(fn)
  if ok then error("expected error, but succeeded", 2) end
  if expected ~= nil and not tostring(err):find(expected, 1, true) then
    error("expected error containing " .. fmt_val(expected) .. ", got: " .. tostring(err), 2)
  end
end
assert_api.are = { equal = assert_api.equal, same = assert_api.same }
assert_api.are_not = {
  equal = function(a, b, msg)
    if a == b then error(msg or ("expected values to differ: " .. fmt_val(a)), 2) end
  end,
}
assert_api.is = {
  ["true"] = assert_api.is_true,
  ["false"] = assert_api.is_false,
  ["nil"] = assert_api.is_nil,
  truthy = assert_api.truthy,
  falsy = assert_api.falsy,
}
setmetatable(assert_api, {
  __call = function(_, v, msg)
    if not v then error(msg or "assertion failed", 2) end
    return v
  end,
})
M.assert = assert_api

local function shell_quote(s)
  return "'" .. tostring(s):gsub("'", "'\\''") .. "'"
end

function M.capture(argv, opts)
  opts = opts or {}
  local parts = {}
  if opts.cwd then
    parts[#parts + 1] = "cd " .. shell_quote(opts.cwd) .. " &&"
  end
  if opts.env then
    parts[#parts + 1] = "/usr/bin/env"
    for k, v in pairs(opts.env) do
      if v == false then
        parts[#parts + 1] = "-u"
        parts[#parts + 1] = shell_quote(k)
      end
    end
    for k, v in pairs(opts.env) do
      if v ~= false and v ~= nil then
        parts[#parts + 1] = shell_quote(k .. "=" .. tostring(v))
      end
    end
  end
  for i = 1, #argv do
    parts[#parts + 1] = shell_quote(argv[i])
  end
  local cmd = table.concat(parts, " ") .. " 2>&1"
  local pipe, perr = io.popen(cmd, "r")
  if not pipe then
    return { ok = false, status = -1, output = "", diagnostic = tostring(perr) }
  end
  local out = pipe:read("a") or ""
  local ok, why, code = pipe:close()
  local status = 0
  if not ok then
    if why == "signal" then status = 128 + (code or 0)
    else status = code or 1 end
  end
  return { ok = (status == 0), status = status, output = out:gsub("\r\n", "\n") }
end

function M.mkdir(dir)
  if lfs.attributes(dir, "mode") == "directory" then return true end
  local parent = dir:match("^(.*)/[^/]+$")
  if parent and parent ~= "" and parent ~= dir then M.mkdir(parent) end
  local ok, err = lfs.mkdir(dir)
  if not ok and lfs.attributes(dir, "mode") ~= "directory" then
    error("mkdir failed for " .. dir .. ": " .. tostring(err))
  end
  return true
end

function M.remove(target)
  local mode = lfs.symlinkattributes(target, "mode")
  if not mode then return end
  if mode == "directory" then
    for name in lfs.dir(target) do
      if name ~= "." and name ~= ".." then M.remove(target .. "/" .. name) end
    end
    assert(lfs.rmdir(target))
  else
    assert(os.remove(target))
  end
end

function M.write(filename, content)
  local parent = filename:match("^(.*)/[^/]+$")
  if parent and parent ~= "" then M.mkdir(parent) end
  local f = assert(io.open(filename, "wb"))
  assert(f:write(content))
  assert(f:close())
end

function M.read(filename)
  local f = assert(io.open(filename, "rb"))
  local text = assert(f:read("a"))
  f:close()
  return text
end

local tmp_seq = 0
function M.temp_dir(base)
  tmp_seq = tmp_seq + 1
  local root = (base or os.getenv("TMPDIR") or "/tmp") .. "/dts-suite-" .. tostring(tmp_seq)
  M.remove(root)
  M.mkdir(root)
  return root
end

function M.run_suite(load_fn, filter)
  local groups = {}
  local stack = {}
  local function cur_group() return stack[#stack] end
  local env_funcs = {}

  function env_funcs.describe(name, body)
    local g = { name = name, tests = {}, after_each = {} }
    groups[#groups + 1] = g
    stack[#stack + 1] = g
    body()
    stack[#stack] = nil
  end
  function env_funcs.after_each(fn)
    local g = cur_group()
    if g then g.after_each[#g.after_each + 1] = fn end
  end
  function env_funcs.it(name, fn)
    local g = cur_group()
    g.tests[#g.tests + 1] = { name = name, full = g.name .. " :: " .. name, fn = fn }
  end
  function env_funcs.pending(reason)
    error("UNEXPECTED_PENDING: " .. tostring(reason))
  end

  load_fn(env_funcs)

  local ran = 0
  for _, g in ipairs(groups) do
    for _, tc in ipairs(g.tests) do
      if not filter or filter == "" or tc.full:find(filter, 1, true) then
        ran = ran + 1
        local ok, err = pcall(tc.fn)
        local cleanup_err
        for i = #g.after_each, 1, -1 do
          local cok, cerr = pcall(g.after_each[i])
          if not cok and cleanup_err == nil then cleanup_err = cerr end
        end
        if not ok then
          local msg = tostring(err)
          if cleanup_err ~= nil then msg = msg .. "\nafter_each failed: " .. tostring(cleanup_err) end
          io.stderr:write("FAIL [" .. tc.full .. "]:\n" .. msg .. "\n")
          os.exit(1)
        end
        if cleanup_err ~= nil then
          io.stderr:write("FAIL [" .. tc.full .. "] (after_each):\n" .. tostring(cleanup_err) .. "\n")
          os.exit(1)
        end
        io.stdout:write("PASS [" .. tc.full .. "]\n")
      end
    end
  end
  if ran == 0 then
    io.stderr:write("NO_TESTS_MATCHED: " .. tostring(filter) .. "\n")
    os.exit(1)
  end
  io.stdout:write("SUITE_OK ran=" .. ran .. "\n")
end

return M
