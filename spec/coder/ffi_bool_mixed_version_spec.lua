-- `foreign bool` values shared between modules built by the pinned 0.6.4
-- compiler and by this tree, both ways. TITAN_ABI_VERSION stays "2", so the
-- two may share one process: a typed carrier (record field, Array element,
-- Map value, typed result, generic container) stays the integer 0/1 that
-- 0.6.4 reads without a tag check, while a scalar erasure (`value`) is a Lua
-- boolean only when this tree produced it.
--
-- TITAN_PINNED_064_ROOT names a read-only installed 0.6.4 SDK. Without it the
-- spec is pending, unless TITAN_REQUIRE_PINNED_SDK=1 makes that an error.
local compiler_io = require "titan-compiler.io"
local lfs = require "lfs"
local installed_prefix = require "spec.support.installed_prefix"
local temporary = require "spec.support.temporary"

local REPOSITORY = assert(lfs.currentdir())
local TREE_ROOT = installed_prefix.active()

local PROVIDER = [[
record Flags
  on: foreign bool
end

function flags(n: integer): Flags
  local raw: foreign bool = n
  return Flags(raw)
end

function read_flags(f: Flags): integer
  return f.on as integer
end

function array(): {foreign bool}
  local one: foreign bool = 1
  local zero: foreign bool = 0
  return { one, zero }
end

function read_array(items: {foreign bool}, index: integer): integer
  local item? = items[index]
  if item == nil then return -1 end
  return item as integer
end

function read_map(entries: {string: foreign bool}, key: string): integer
  local item? = entries[key]
  if item == nil then return -1 end
  return item as integer
end

function typed(n: integer): foreign bool
  local raw: foreign bool = n
  return raw
end

function erased(n: integer): value
  local raw: foreign bool = n
  return raw
end

function unbox(v: value): integer
  local raw: foreign bool = v
  return raw as integer
end

function id<|T|>(item: T): T
  return item
end

function first<|T|>(items: {T}): T
  return items[1]
end
]]

local CONSUMER = [[
local p = import "mvb_provider"

function field(n: integer): integer
  return p.flags(n).on as integer
end

function provider_reads_field(n: integer): integer
  local raw: foreign bool = n
  return p.read_flags(p.Flags(raw))
end

function array(): {foreign bool}
  local one: foreign bool = 1
  local zero: foreign bool = 0
  return { zero, one }
end

function provider_array(index: integer): integer
  local items = p.array()
  local item? = items[index]
  if item == nil then return -1 end
  return item as integer
end

function provider_reads_array(index: integer): integer
  return p.read_array(array(), index)
end

function typed(n: integer): integer
  return p.typed(n) as integer
end

function erased(n: integer): value
  return p.erased(n)
end

function erased_projected(n: integer): integer
  local raw: foreign bool = p.erased(n)
  return raw as integer
end

function provider_unboxes(v: value): integer
  return p.unbox(v)
end

function generic(n: integer): integer
  local raw: foreign bool = n
  local back: foreign bool = p.id(raw)
  return back as integer
end

function generic_view(index: integer): integer
  local items = array()
  local item: foreign bool = p.first(items)
  if index == 2 then item = p.first(p.array()) end
  return item as integer
end
]]

local function write(filename, text)
    local file = assert(io.open(filename, "wb"))
    assert(file:write(text))
    assert(file:close())
end

local function run(argv)
    local result = compiler_io.new_sync():run(argv, { stderr_to_stdout = true })
    assert.is_true(result.started and result.ok,
        table.concat(argv, " ") .. "\n" .. (result.output or result.diagnostic or ""))
    return result.output or ""
end

local function remove_tree(path)
    local mode = lfs.symlinkattributes(path, "mode")
    if mode == "directory" then
        for name in lfs.dir(path) do
            if name ~= "." and name ~= ".." then remove_tree(path .. "/" .. name) end
        end
        assert(lfs.rmdir(path))
    elseif mode then
        assert(os.remove(path))
    end
end

local function clean_environment(root, search)
    return { "env", "-u", "ROCKS_TREE", "-u", "TITANC", "-u", "TITAN_PATH",
        "-u", "TITAN_EXTRA_CPPFLAGS", "-u", "TITAN_TARGET", "-u", "LUA_PATH",
        "-u", "LUA_CPATH", "-u", "LUA_PATH_5_5", "-u", "LUA_CPATH_5_5",
        "TITAN_ROOT=" .. root, "TITAN_PATH_0_6=" .. (search or ";;") }
end

-- Build `modname` from `source` in `directory`, with either compiler, as a
-- shared provider only: its source and static archive are removed so a
-- consumer can see nothing but the binary interface.
local function build(compiler, directory, modname, source, search)
    assert(lfs.mkdir(directory))
    write(directory .. "/" .. modname .. ".titan", source)
    local argv
    if compiler.pinned then
        argv = clean_environment(compiler.root, search)
        argv[#argv + 1] = compiler.root .. "/bin/titanc"
    else
        argv = clean_environment(TREE_ROOT, search)
        for _, word in ipairs({ TREE_ROOT .. "/bin/lua", "-E", "-e",
                string.format("package.path=%q..package.path",
                    REPOSITORY .. "/?.lua;" .. REPOSITORY .. "/?/init.lua;"),
                REPOSITORY .. "/titanc" }) do
            argv[#argv + 1] = word
        end
    end
    for _, word in ipairs({ "-q", "--tree", directory, "-o", directory, modname }) do
        argv[#argv + 1] = word
    end
    run(argv)
    assert(os.remove(directory .. "/" .. modname .. ".titan"))
    os.remove(directory .. "/" .. modname .. ".a")
    assert(lfs.attributes(directory .. "/" .. modname .. ".so"),
        modname .. " produced no shared provider")
end

-- Run a Lua script against both providers and return its single output line.
local function lua(search, script)
    local filename = temporary.name(".lua")
    write(filename, "require 'titan'\n" ..
        "local provider = require 'mvb_provider'\n" ..
        "local consumer = require 'mvb_consumer'\n" .. script .. "\nprint('ok')\n")
    local argv = clean_environment(TREE_ROOT, search)
    argv[#argv + 1] = TREE_ROOT .. "/bin/lua"
    argv[#argv + 1] = filename
    local result = compiler_io.new_sync():run(argv, { stderr_to_stdout = true })
    os.remove(filename)
    assert.is_true(result.started and result.ok and (result.output or ""):match("ok\n$") ~= nil,
        result.output or result.diagnostic)
end

local function pinned_sdk()
    local root = os.getenv("TITAN_PINNED_064_ROOT")
    if root == nil or root == "" then
        if os.getenv("TITAN_REQUIRE_PINNED_SDK") == "1" then
            error("TITAN_REQUIRE_PINNED_SDK=1 but TITAN_PINNED_064_ROOT is not set", 0)
        end
        return nil, "TITAN_PINNED_064_ROOT is not set"
    end
    if not lfs.attributes(root .. "/bin/titanc") then
        error("TITAN_PINNED_064_ROOT has no bin/titanc: " .. root, 0)
    end
    return { pinned = true, root = root }
end

describe("foreign bool across the 0.6.4 / 0.6.5 version line", function()
    local workspace

    after_each(function()
        if workspace then remove_tree(workspace) end
        workspace = nil
    end)

    -- `provider` and `consumer` each name a compiler.
    local function fixture(provider, consumer)
        workspace = temporary.name("-mvb")
        assert(lfs.mkdir(workspace))
        local provider_dir = workspace .. "/provider"
        local consumer_dir = workspace .. "/consumer"
        build(provider, provider_dir, "mvb_provider", PROVIDER)
        build(consumer, consumer_dir, "mvb_consumer", CONSUMER, provider_dir .. ";;")
        return provider_dir .. ";" .. consumer_dir .. ";;"
    end

    -- Both directions agree on every typed carrier.
    local CARRIERS = [[
        assert(consumer.field(1) == 1 and consumer.field(0) == 0)
        assert(consumer.provider_reads_field(1) == 1)
        assert(consumer.provider_reads_field(0) == 0)
        assert(consumer.provider_array(1) == 1 and consumer.provider_array(2) == 0)
        assert(consumer.provider_reads_array(1) == 0)
        assert(consumer.provider_reads_array(2) == 1)
        assert(consumer.provider_reads_array(3) == -1)
        assert(consumer.typed(1) == 1 and consumer.typed(0) == 0)
        assert(consumer.generic(1) == 1 and consumer.generic(0) == 0)
        assert(consumer.generic_view(1) == 0 and consumer.generic_view(2) == 1)
        -- Lua reads both sides' Arrays as their stored 0/1 slots.
        local mine, theirs = consumer.array(), provider.array()
        assert(mine[1] == 0 and mine[2] == 1)
        assert(theirs[1] == 1 and theirs[2] == 0)
        local count = 0
        for _, item in ipairs(theirs) do count = count + item end
        assert(count == 1)
        -- An integer write is accepted by either side's Array writer.
        mine[3] = 1; theirs[3] = 0
        assert(mine[3] == 1 and theirs[3] == 0)
        assert(not pcall(function() mine[4] = 2 end))
        assert(not pcall(function() theirs[4] = 2 end))
        -- The provider's strict Map read accepts the 0/1 carrier.
        assert(consumer.provider_unboxes(1) == 1)
        assert(provider.read_map({ yes = 1, no = 0 }, "yes") == 1)
        assert(provider.read_map({ yes = 1, no = 0 }, "no") == 0)
        assert(provider.read_map({}, "none") == -1)
    ]]

    it("lets a tree consumer use a 0.6.4 provider", function()
        local pinned, why = pinned_sdk()
        if not pinned then pending(why) return end
        local search = fixture(pinned, { pinned = false })
        lua(search, CARRIERS .. [[
            -- 0.6.4 boxes an erased C bool as an integer. The tree accepts
            -- it wherever a value becomes a C bool. (Such a raw `value` 0 is
            -- truthy: the old producer's bug, fixed by rebuilding it.)
            assert(provider.typed(1) == 1 and provider.typed(0) == 0)
            assert(consumer.erased(1) == 1 and consumer.erased(0) == 0)
            assert(consumer.erased_projected(1) == 1)
            assert(consumer.erased_projected(0) == 0)
            -- The 0.6.4 provider's strict reads accept only its integers: a
            -- Lua boolean is a checked type error there, never misread.
            local ok, message = pcall(consumer.provider_unboxes, true)
            assert(not ok and message:match("expected representable C%-integer but found boolean"), message)
            -- A Lua boolean written into a Map stays a Lua boolean: nothing
            -- rewrites it, and the 0.6.4 typed read rejects it.
            local entries = { flag = true }
            ok, message = pcall(provider.read_map, entries, "flag")
            assert(not ok and message:match("found boolean"), message)
            assert(entries.flag == true)
            -- The Array writer is the constructing module's.
            local theirs, mine = provider.array(), consumer.array()
            ok = pcall(function() theirs[1] = true end)
            assert(not ok, "the 0.6.4 Array writer accepted a boolean")
            mine[1] = true
            mine[2] = false
            assert(mine[1] == 1 and mine[2] == 0)
            assert(provider.read_array(mine, 1) == 1)
        ]])
    end)

    it("lets a 0.6.4 consumer use a tree provider", function()
        local pinned, why = pinned_sdk()
        if not pinned then pending(why) return end
        local search = fixture({ pinned = false }, pinned)
        lua(search, CARRIERS .. [[
            -- The tree erases a C bool to a Lua boolean.
            assert(provider.typed(1) == true and provider.typed(0) == false)
            assert(consumer.erased(1) == true and consumer.erased(0) == false)
            -- A 0.6.4 consumer that unboxes it raises its ordinary checked
            -- error; there is no unchecked read on this path.
            local ok, message = pcall(consumer.erased_projected, 1)
            assert(not ok and message:match("expected representable C%-integer but found boolean"), message)
            -- The tree provider's strict reads accept a boolean or 0/1.
            assert(consumer.provider_unboxes(true) == 1)
            assert(consumer.provider_unboxes(false) == 0)
            local entries = { flag = true, other = false }
            assert(provider.read_map(entries, "flag") == 1)
            assert(provider.read_map(entries, "other") == 0)
            -- ...and the Lua write stays as written in the Map.
            assert(entries.flag == true and entries.other == false)
            -- The tree's Array writer stores a boolean as 0/1, which the
            -- 0.6.4 consumer reads without a tag check.
            local theirs, mine = provider.array(), consumer.array()
            theirs[1] = false
            theirs[3] = true
            assert(theirs[1] == 0 and theirs[3] == 1)
            ok = pcall(function() mine[1] = true end)
            assert(not ok, "the 0.6.4 Array writer accepted a boolean")
        ]])
    end)
end)
