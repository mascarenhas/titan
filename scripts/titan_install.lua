-- Starts titan-installer, which does the work, for the hooks of the Titan rocks
-- and for titan-install and titan-uninstall. LuaRocks can wrap a Lua script on
-- every platform. This one uses nothing but Lua, because on Windows the program
-- and its DLLs may be what it has to remove.
local windows = package.config:sub(1, 1) == "\\"
local suffix = windows and ".exe" or ""

local function exists(path)
    local file = io.open(path, "rb")
    if file then file:close() end
    return file ~= nil
end

local function quote(value)
    assert(not value:find("%z"), "command argument contains NUL")
    if windows then
        -- CMD expands percent signs even inside quotes.
        assert(not value:find('["%%\r\n]'), "Windows command path contains an unsupported quote or percent")
        return '"' .. value .. '"'
    end
    return "'" .. value:gsub("'", "'\"'\"'") .. "'"
end

local function execute(line)
    local _, reason, code = os.execute(line)
    return reason == "signal" and 128 + code or code
end

local function start(program, arguments)
    local words = { quote(windows and program:gsub("/", "\\") or program) }
    for _, argument in ipairs(arguments) do words[#words + 1] = quote(argument) end
    local line = table.concat(words, " ")
    -- The program finds the Titan library beside it, whatever the caller uses.
    if windows then line = 'set "TITAN_PATH_0_7=!\\..\\lib\\titan\\0.7"&& ' .. line end
    return execute(line)
end

local function copy(source, destination)
    local input <close> = assert(io.open(source, "rb"))
    local output <close> = assert(io.open(destination, "wb"))
    while true do
        local bytes, problem = input:read(65536)
        if not bytes then assert(not problem, problem) break end
        assert(output:write(bytes))
    end
    assert(output:flush())
end

-- Windows cannot delete a running program or its DLLs. Run a copy instead, and
-- delete that when it ends, whether it succeeds or not.
local function start_copy(sdk, arguments)
    local function native(path) return quote((path:gsub("/", "\\"))) end
    local temporary = assert(os.getenv("TEMP") or os.getenv("TMP"), "TEMP is not set")
    -- mkdir fails if the directory exists, so what is deleted below is ours.
    local root, attempt = nil, 0
    repeat
        attempt = attempt + 1
        assert(attempt <= 100, "cannot create a directory in " .. temporary)
        root = temporary .. "/titan-uninstall-" .. attempt
    until execute("mkdir " .. native(root) .. " 2>nul") == 0
    local guard <close> = setmetatable({}, { __close = function() execute("rmdir /s /q " .. native(root)) end })
    assert(execute("mkdir " .. native(root .. "/bin") .. " " .. native(root .. "/lib/titan/0.7")) == 0,
        "cannot create directories in " .. root)
    copy(sdk .. "/bin/titan-installer.exe", root .. "/bin/titan-installer.exe")
    copy(sdk .. "/lib/titan/0.7/titan.dll", root .. "/lib/titan/0.7/titan.dll")
    local names <close> = assert(io.popen("dir /b " .. native(sdk .. "/bin/*.dll")))
    for dll in names:lines() do copy(sdk .. "/bin/" .. dll, root .. "/bin/" .. dll) end
    assert(names:close(), "cannot list the DLLs of " .. sdk)
    return start(root .. "/bin/titan-installer.exe", arguments)
end

-- `package` is the private directory of a Titan rock. The browser rock has no
-- program of its own, but it needs a native Titan: in its own tree, or in Lua's.
local function run(command, package, ...)
    local sdk = package .. "/titan-sdk"
    if command == "publish" then
        local tree, lua_dir = ...
        for _, candidate in ipairs({ sdk, tree, lua_dir }) do
            if exists(candidate .. "/bin/titan-installer" .. suffix) then sdk = candidate break end
        end
    end
    local arguments = { command, package, ... }
    if windows and command == "uninstall" then return start_copy(sdk, arguments) end
    return start(sdk .. "/bin/titan-installer" .. suffix, arguments)
end

-- The hooks run this file. The two commands load it.
if arg and arg[0]:match("titan_install%.lua$") then os.exit(run(table.unpack(arg)), true) end
return run
