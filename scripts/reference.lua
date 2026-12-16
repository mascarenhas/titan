-- Run one self-contained fixture against the private 0.6.7 SDK. Example:
--   "$TITAN_S0_PREFIX/bin/lua" -E scripts/reference.lua [--browser] [--run]
--       [--compare OTHER_SDK_PREFIX] FILE
-- Without --run, compile only. Emit one JSON observation including compiler
-- rejections and process exits; --compare fails on a difference. Only pass
-- trusted fixtures to --run. This isolates build state, not arbitrary code.
local json = dofile((arg[0]:match("^(.*[/\\])") or "") .. "json_codec.lua")
local prefix = assert(os.getenv("TITAN_S0_PREFIX"), "set TITAN_S0_PREFIX to the 0.6.7-1 SDK")
local windows = package.config:sub(1, 1) == "\\"
local ext = windows and ".exe" or ""
package.path = prefix .. "/share/lua/5.5/?.lua;" .. prefix .. "/share/lua/5.5/?/init.lua"
package.cpath = prefix .. "/lib/lua/5.5/?." .. (windows and "dll" or "so")
local uv = require "luv"
prefix = assert(uv.fs_realpath(prefix))
local parser = require "titan-compiler.parser"
local version = require "titan-compiler.version"
assert(version.TITAN_VERSION == "0.6.7" and version.TITAN_ABI_VERSION == "2", "wrong reference compiler")

local browser, run, other, input
local i = 1
while i <= #arg do
    local option = arg[i]
    if option == "--browser" then browser = true
    elseif option == "--run" then run = true
    elseif option == "--compare" then
        i = i + 1
        assert(arg[i], "missing comparison SDK prefix")
        other = assert(uv.fs_realpath(arg[i]))
    else
        assert(not input and not option:match("^%-"), "expected one source file: " .. option)
        input = option
    end
    i = i + 1
end
assert(input, "usage: reference.lua [--browser] [--run] [--compare PREFIX] FILE")
for _, name in ipairs(browser and { "titan", "titan-browser" } or { "titan" }) do
    assert(uv.fs_stat(prefix .. "/lib/luarocks/rocks-5.5/" .. name .. "/0.6.7-1/rock_manifest"),
        "reference SDK requires " .. name .. " 0.6.7-1")
end

local function read(path)
    local f <close> = assert(io.open(path, "rb"))
    return assert(f:read("a"))
end

local bytes = read(input)
local function syntax()
    local tree, err = parser.parse("fixture.titan", bytes)
    if not tree then
        assert(err)
        return { label = err.label, line = err.loc.line, column = err.loc.col, message = parser.error_to_string(err) }
    end
    local declarations = json.array()
    for index, decl in ipairs(tree) do
        declarations[index] = { tag = decl._tag, name = decl.name or decl.localname or decl.decl and decl.decl.name,
            class = decl.class, headername = decl.headername, line = decl.loc.line, column = decl.loc.col }
    end
    return { declarations = declarations }
end

local function remove_tree(path)
    if assert(uv.fs_lstat(path)).type ~= "directory" then return assert(uv.fs_unlink(path)) end
    local scan = assert(uv.fs_scandir(path))
    for name in uv.fs_scandir_next, scan do remove_tree(path .. "/" .. name) end
    assert(uv.fs_rmdir(path))
end

local function browser_runner(sdk)
    local root = sdk .. "/lib/titan-browser"
    local scan = assert(uv.fs_scandir(root))
    local runner
    for series in uv.fs_scandir_next, scan do
        local path = root .. "/" .. series .. "/titan-browser-run" .. (windows and ".mjs" or "")
        if uv.fs_stat(path) then
            assert(not runner, "use an isolated SDK with one browser series")
            runner = path
        end
    end
    return assert(runner, "missing browser runner: " .. sdk)
end

local function observe(sdk)
    local root = assert(uv.fs_realpath(os.getenv("WORKER_RUN_DIR") or uv.os_tmpdir()))
    assert(root ~= sdk and root:sub(1, #sdk + 1) ~= sdk .. package.config:sub(1, 1),
        "scratch directory must be outside the SDK")
    local work = assert(uv.fs_mkdtemp(root .. "/reference-XXXXXX"))
    local cleanup <close> = setmetatable({}, { __close = function() remove_tree(work) end })
    assert(uv.fs_mkdir(work .. "/cache", 448))
    assert(uv.fs_mkdir(work .. "/probes", 448))
    do
        local f <close> = assert(io.open(work .. "/fixture.titan", "wb"))
        assert(f:write(bytes))
    end
    local env = uv.os_environ()
    for k in pairs(env) do
        if k:match("^LUA_") or k:match("^TITAN_") and k ~= "TITAN_NODE" then env[k] = nil end
    end
    env.MAKEFLAGS, env.ROCKS_TREE = nil, nil
    env.TITAN_ROOT, env.TITANC = sdk, sdk .. "/bin/titanc" .. ext
    env.PATH = sdk .. "/bin" .. (windows and ";" or ":") .. (env.PATH or env.Path or "")
    if windows then env.Path = nil end
    env.XDG_CACHE_HOME, env.TITAN_PROBE_CACHE_DIR = work .. "/cache", work .. "/probes"
    env.TMPDIR, env.TEMP, env.TMP = work, work, work
    env.LC_ALL = "C"
    local environment = {}
    for k, v in pairs(env) do environment[#environment + 1] = k .. "=" .. v end
    local function stream(name)
        local data = read(work .. "/" .. name)
        for _, entry in ipairs { { work, "<work>" }, { sdk, "<sdk>" } } do
            data = data:gsub(entry[1]:gsub("(%W)", "%%%1"), entry[2])
        end
        if utf8.len(data) then return data end
        return { hex = data:gsub(".", function(c) return ("%02x"):format(c:byte()) end) }
    end
    local function invoke(command, args)
        local stdout = assert(uv.fs_open(work .. "/stdout", "w", 384))
        local stderr = assert(uv.fs_open(work .. "/stderr", "w", 384))
        local status, signal, child, err
        child, err = uv.spawn(command, { args = args, cwd = work, env = environment,
            stdio = { nil, stdout, stderr } }, function(code, sig)
                status, signal = code, sig
                child:close()
            end)
        uv.fs_close(stdout)
        uv.fs_close(stderr)
        assert(child, err)
        uv.run()
        return { status = status, signal = signal, stdout = stream("stdout"), stderr = stream("stderr") }
    end
    local executable = browser and "out/main.mjs" or "out/main" .. ext
    local args = { "-q", "-t", ".", "-o", "out" }
    if browser then args[#args + 1] = "--target=browser" end
    args[#args + 1] = run and "--exe=" .. executable or "-c"
    args[#args + 1] = "fixture"
    local result = { compile = invoke(env.TITANC, args) }
    if run and result.compile.status == 0 and result.compile.signal == 0 then
        if browser and windows then
            result.run = invoke(env.TITAN_NODE or "node", { browser_runner(sdk), executable })
        elseif browser then
            result.run = invoke(browser_runner(sdk), { executable })
        else
            result.run = invoke(work .. "/" .. executable, {})
        end
    end
    return result
end

local report = { reference = "0.6.7-1", target = browser and "browser" or "native", syntax = syntax(),
    observed = observe(prefix) }
if other then
    report.candidate = observe(other)
    report.equal = json.encode(report.observed) == json.encode(report.candidate)
end
print(json.encode(report))
if report.equal == false then os.exit(1) end
