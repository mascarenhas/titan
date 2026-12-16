-- Run under the private S0 Lua with the path to a built tools/titanc_start.c.
-- The temporary SDK has neither a compiler provider nor target tools.
local sdk = assert(os.getenv("TITAN_S0_PREFIX"), "set TITAN_S0_PREFIX")
local win = package.config:sub(1, 1) == "\\"
local ext = win and ".exe" or ""
package.cpath = sdk .. "/lib/lua/5.5/?." .. (win and "dll" or "so")
local uv = require "luv"
local launcher = assert(arg[1], "usage: check_compiler_launcher.lua LAUNCHER")
local parent = assert(uv.fs_realpath(os.getenv("WORKER_RUN_DIR") or uv.os_tmpdir()))
local work = assert(uv.fs_mkdtemp(parent .. "/titanc-launch-XXXXXX"))
local function remove(directory)
    local scanner = assert(uv.fs_scandir(directory))
    for name, kind in uv.fs_scandir_next, scanner do
        local path = directory .. "/" .. name
        if kind == "directory" then remove(path) else assert(uv.fs_unlink(path)) end
    end
    assert(uv.fs_rmdir(directory))
end
local cleanup <close> = setmetatable({}, { __close = function() remove(work) end })
local root = work .. "/relocated sdk"
local bin = root .. "/bin"
local start = bin .. "/titanc" .. ext
assert(uv.fs_mkdir(root, 448))
assert(uv.fs_mkdir(bin, 448))
assert(uv.fs_copyfile(launcher, start))
if win then assert(uv.fs_copyfile(sdk .. "/bin/lua55.dll", bin .. "/lua55.dll")) end
local function read(file)
    local stream <close> = assert(io.open(file, "rb"))
    return assert(stream:read("a"))
end
local function run(command, args, configured, expected)
    local env = { "TITANC=" .. command, "TITAN_JOBS=invalid", "TITAN_TARGET=invalid", "PATH=" .. work }
    if configured ~= nil then env[#env + 1] = "TITAN_ROOT=" .. configured end
    if win then env[#env + 1] = "SystemRoot=" .. assert(os.getenv("SystemRoot")) end
    local out = assert(uv.fs_open(work .. "/out", "w", 384))
    local err = assert(uv.fs_open(work .. "/err", "w", 384))
    local status, signal, child, message
    child, message = uv.spawn(command, { args = args, env = env, cwd = work, stdio = { nil, out, err } },
        function(code, sig) status, signal = code, sig; child:close() end)
    uv.fs_close(out)
    uv.fs_close(err)
    assert(child, message)
    uv.run()
    assert(signal == 0 and status == expected, read(work .. "/err"))
    assert(read(work .. "/err") == "", "unexpected launcher diagnostics")
    return (read(work .. "/out"):gsub("\r\n", "\n"))
end
local function query(executable, configured, expected)
    local result = run(executable, { "--print-root" }, configured, 0)
    if win then result, expected = result:gsub("\\", "/"), expected:gsub("\\", "/") end
    assert(result == expected .. "\n", ("root: %q, expected %q"):format(result, expected))
end
query(start, nil, root)
query(start, "", root)
query(start, "relocated sdk/bin/..", root)
query(start, "absent/../other sdk", work .. "/other sdk")
if not win then
    assert(uv.fs_symlink(start, work .. "/indirect"))
    query(work .. "/indirect", nil, root)
    assert(uv.fs_symlink(bin, work .. "/alias"))
    query(start, "alias/..", root)
end
-- The existing Lua executable is a real consumer of argv, stdio and exit
-- status. The override changes SDK selection, never the sibling program.
assert(uv.fs_copyfile(sdk .. "/bin/lua" .. ext, bin .. "/titanc-driver" .. ext))
local program = [[io.write(arg[-2], "\n", arg[1], "|", arg[2], "|", arg[3], "\n"); os.exit(37)]]
local script = work .. "/arguments.lua"
do local file <close> = assert(io.open(script, "wb")); assert(file:write(program)) end
local command = win and start or work .. "/indirect"
local forwarded = run(command, { "-E", "arguments.lua", "--print-root", "", 'a b"c' }, "elsewhere", 37)
assert(forwarded == command .. '\n--print-root||a b"c\n', forwarded)
print("PASS: relocated root without providers, configured roots, argument boundaries and exit status")
