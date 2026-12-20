-- Shared pure-Lua path, file, and direct-argv (luv uv.spawn) helpers for
-- ABI 3 browser build/check scripts (zero legacy titan-compiler/*.lua deps).
local lfs = require "lfs"
local uv = require "luv"

local M = {}

M.is_windows = package.config:sub(1, 1) == "\\"
M.executable_suffix = M.is_windows and ".exe" or ""

function M.to_slash(p)
  return (p:gsub("\\", "/"))
end

function M.is_absolute(p)
  return p:match("^/") or p:match("^%a:[/\\]")
end

function M.join(...)
  local parts = { ... }
  local out = ""
  for i = 1, #parts do
    local seg = M.to_slash(parts[i])
    if out == "" then
      out = seg:gsub("/+$", "")
    else
      seg = seg:gsub("^/+", "")
      if seg ~= "" then out = out .. "/" .. seg end
    end
  end
  return out
end

function M.dirname(p)
  return M.to_slash(p):match("^(.*)/[^/]+$") or "."
end

function M.mkdir(directory)
  directory = M.to_slash(directory)
  if lfs.attributes(directory, "mode") == "directory" then return end
  local parent = M.dirname(directory)
  if parent ~= directory and parent ~= "." and parent ~= "" then M.mkdir(parent) end
  assert(lfs.mkdir(directory))
end

function M.rm_rf(target)
  target = M.to_slash(target)
  local mode = lfs.symlinkattributes(target, "mode")
  if not mode then return end
  if mode == "directory" then
    for entry in lfs.dir(target) do
      if entry ~= "." and entry ~= ".." then
        M.rm_rf(M.join(target, entry))
      end
    end
    lfs.rmdir(target)
  else
    os.remove(target)
  end
end

function M.read(file)
  local handle = assert(io.open(file, "rb"))
  local bytes = assert(handle:read("a"))
  assert(handle:close())
  return bytes
end

function M.write(file, bytes)
  M.mkdir(M.dirname(file))
  local handle = assert(io.open(file, "wb"))
  assert(handle:write(bytes))
  assert(handle:close())
end

function M.script_dir(level)
  local info = debug.getinfo((level or 1) + 1, "S")
  local src = info and info.source or ""
  if src:sub(1, 1) == "@" then src = src:sub(2) end
  return M.dirname(src)
end

function M.merge_env(extra_env)
  local env = uv.os_environ()
  local upper_map = {}
  if M.is_windows then
    for k in pairs(env) do upper_map[k:upper()] = k end
  end
  if extra_env then
    for k, v in pairs(extra_env) do
      if M.is_windows then
        local prev = upper_map[k:upper()]
        if prev then env[prev] = nil end
        upper_map[k:upper()] = k
      end
      if v == false then env[k] = nil else env[k] = tostring(v) end
    end
  end
  local env_list = {}
  for k, v in pairs(env) do env_list[#env_list + 1] = k .. "=" .. v end
  return env_list
end

-- Spawn argv directly without a shell (safe on POSIX and Windows CLANG64).
-- With opts.capture = true, returns ok, combined_output, code, signal instead
-- of throwing on non-zero exit.
function M.run_argv(argv, extra_env, opts)
  opts = opts or {}
  local args = {}
  for i = 2, #argv do args[#args + 1] = argv[i] end
  local spawn_opts = {
    args = args,
    env = M.merge_env(extra_env),
    cwd = opts.cwd,
  }
  local out_pipe, err_pipe
  local chunks = {}
  if opts.capture then
    out_pipe = assert(uv.new_pipe(false))
    err_pipe = assert(uv.new_pipe(false))
    spawn_opts.stdio = { 0, out_pipe, err_pipe }
  else
    spawn_opts.stdio = { 0, 1, 2 }
  end
  local exit_code, exit_sig = -1, 0
  local handle, pid_or_err
  handle, pid_or_err = uv.spawn(argv[1], spawn_opts, function(code, sig)
    exit_code, exit_sig = code, sig
    if handle then handle:close() end
  end)
  if not handle then
    if out_pipe then out_pipe:close() end
    if err_pipe then err_pipe:close() end
    local msg = "failed to spawn " .. tostring(argv[1]) .. ": " .. tostring(pid_or_err)
    if opts.capture then return false, msg, -1, 0 end
    error(msg, 0)
  end
  if opts.capture then
    local function read_pipe(pipe)
      pipe:read_start(function(err, data)
        if err then
          chunks[#chunks + 1] = "\n[pipe error: " .. tostring(err) .. "]\n"
          pipe:close()
        elseif data then
          chunks[#chunks + 1] = data
        else
          pipe:close()
        end
      end)
    end
    read_pipe(out_pipe)
    read_pipe(err_pipe)
  end
  uv.run()
  local ok = exit_code == 0 and exit_sig == 0
  if opts.capture then
    return ok, table.concat(chunks), exit_code, exit_sig
  end
  if not ok then
    error(string.format("command failed (code=%s, signal=%s): %s",
      tostring(exit_code), tostring(exit_sig), table.concat(argv, " ")), 0)
  end
  return true
end

return M
