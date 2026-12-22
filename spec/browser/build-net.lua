-- Build native peers and the browser HTTP/WebSocket behavior images.
-- Zero legacy titan-compiler/*.lua dependencies; uses installed ABI 3 titanc
-- and scripts/check_browser_gate.lua.
local lfs = require "lfs"
local is_win = package.config:sub(1, 1) == "\\"
local suffix = is_win and ".exe" or ""
local repository = assert(lfs.currentdir())
local output = assert(arg[1], "usage: lua -E spec/browser/build-net.lua OUTPUT")
assert(not arg[2], "build-net.lua accepts exactly one output directory")
if not output:match("^/") and not output:match("^%a:[/\\]") then
    output = repository .. "/" .. output
end
local prefix = assert(os.getenv("TITAN_ROOT") or os.getenv("PREFIX"), "TITAN_ROOT or PREFIX is required")
local lua_bin = os.getenv("TITAN_LUA") or (prefix .. "/bin/lua" .. suffix)
local fixture = repository .. "/spec/fixtures/browser_net"
local images = output .. "/images"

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

local function copy(name, directory)
    local input = assert(io.open((directory or fixture) .. "/" .. name, "rb"))
    local bytes = assert(input:read("a")); assert(input:close())
    local file = assert(io.open(images .. "/" .. name, "wb"))
    assert(file:write(bytes)); assert(file:close())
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

local function compile(arguments, browser)
    local argv = {prefix .. "/bin/titanc" .. suffix, "-q", "--incremental"}
    for _, argument in ipairs(arguments) do argv[#argv + 1] = argument end
    local env = {
        TITAN_ROOT = prefix,
        TITAN_TARGET = false,
        TITAN_PATH = false,
    }
    if browser then
        env.TITAN_BROWSER_SDK = prefix .. "/lib/titan-browser/0.7"
        env.TITAN_PATH_0_7 = prefix .. "/lib/titan-browser/0.7"
    else
        env.TITAN_PATH_0_7 = prefix .. "/lib/titan/0.7"
    end
    run_argv(argv, env)
end

mkdir(output)
mkdir(images)
compile({"--tree", fixture, "--output", output .. "/native",
    "--exe", output .. "/native/server" .. suffix, "server"}, false)
compile({"--target", "browser", "--no-uv-bootstrap", "--test", "--tree", repository .. "/spec/stdlib/titan",
    "--output", output .. "/objects/http", "--exe", images .. "/http.mjs", "http.browser_tests"}, true)
compile({"--target", "browser", "--no-uv-bootstrap", "--test", "--tree", repository .. "/spec/stdlib/titan",
    "--output", output .. "/objects/websocket", "--exe", images .. "/websocket.mjs",
    "websocket.browser_tests"}, true)
copy("net.test.mjs")
copy("same-origin.mjs")
copy("websocket.test.mjs")
copy("fixture-imports.mjs", repository .. "/spec/fixtures/browser_runtime")
run_argv({lua_bin, "-E", repository .. "/scripts/check_browser_gate.lua",
    "imports", "entry,vfs,process", images .. "/http.wasm"})
run_argv({lua_bin, "-E", repository .. "/scripts/check_browser_gate.lua",
    "imports", "entry,fixture:net", images .. "/websocket.wasm"})
io.stdout:write("BROWSER-NET " .. output .. " profile=" .. (os.getenv("TITAN_BUILD_PROFILE") or "production") .. "\n")
