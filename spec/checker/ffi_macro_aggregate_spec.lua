local cdriver = require "c-parser.cdriver"
local cpp = require "c-parser.cpp"
local driver = require "titan-compiler.driver"
local foreigncache = require "titan-compiler.foreigncache"
local h = require "spec.support.helpers"
local lfs = require "lfs"
local temporary = require "spec.support.temporary"
local types = require "titan-compiler.types"

-- F-B: a pointer-free compound-literal object macro is a read-only C rvalue
-- `ffi.NAME`; any other one is explained where it is used.

local FIXTURE = lfs.currentdir():gsub("\\", "/") .. "/spec/fixtures/ffi_065/macro_aggregates.h"
local HEADER = 'foreign import "' .. FIXTURE .. '"\n'

local function check(body)
    return h.run_checker(HEADER .. body)
end

local function accepts(body)
    local ok, err = check(body)
    assert.truthy(ok, err)
end

local function rejects(body, message)
    local ok, err = check(body)
    assert.falsy(ok, "expected a diagnostic: " .. message)
    assert.truthy(err:find(message, 1, true), err)
end

local READS = [[
    local function sink_by_value(s: foreign agg_size): integer
        return s.kind as integer
    end

    function reads(): integer
        local w = ffi.AGG_PLAIN
        w.kind = 2
        local color: foreign agg_color = ffi.AGG_RED
        local kind = ffi.AGG_DESIGNATED.kind
        local held = ffi.AGG_HOLDER.values[1]
        local fraction = ffi.AGG_UNION.fraction
        return w.kind as integer + color.r as integer + kind as integer
            + held as integer + sink_by_value(ffi.AGG_PARENTHESIZED)
    end
]]

local ASSIGNMENTS = {
    { "function f() ffi.AGG_RED.r = 3 end", "cannot assign to C macro constant 'AGG_RED'" },
    { "function f() ffi.AGG_HOLDER.values[1] = 3 end",
        "cannot assign to C macro constant 'AGG_HOLDER'" },
    { "function f(c: foreign agg_color) ffi.AGG_RED = c end",
        "cannot assign to C macro constant 'AGG_RED'" },
}

describe("compound-literal macro values", function()
    it("reads, copies and passes a macro value", function()
        accepts(READS)
    end)

    it("rejects every write to a macro value", function()
        for _, case in ipairs(ASSIGNMENTS) do
            rejects(case[1], case[2])
        end
    end)

    it("keeps the storage of a macro value from escaping", function()
        local ok, err = h.run_checker('foreign import "' .. FIXTURE .. '"\n' .. [[
            local foreign function by_const(s: const *agg_size): int
                return s[0].kind
            end
            local foreign function by_mutable(s: *agg_size): int
                return s[0].kind
            end
            function f(): integer
                return by_const(ffi.AGG_PLAIN) as integer
            end
        ]])
        assert.truthy(ok, err)
        rejects([[
            local foreign function by_mutable(s: *agg_size): int
                return s[0].kind
            end
            function f(): integer
                return by_mutable(ffi.AGG_PLAIN) as integer
            end
        ]], "C macro constant 'AGG_PLAIN' is a temporary; bind it to a local to pass it as a mutable 'foreign *agg_size'")
        rejects([[
            function f()
                local p: foreign const *int = ffi.AGG_HOLDER.values
            end
        ]], "'ffi.AGG_HOLDER.values' points into a temporary (C macro constant 'AGG_HOLDER')")
        rejects([[
            function f()
                local p: foreign const *agg_size = ffi.AGG_PLAIN
            end
        ]], "points into a temporary (C macro constant 'AGG_PLAIN')")
    end)

    it("has no Titan value form", function()
        rejects("local held = ffi.AGG_PLAIN", "")
        rejects([[
            function f(): value
                local copy = function(): foreign agg_size return ffi.AGG_PLAIN end
                return copy
            end
        ]], "")
    end)

    it("explains a compound-literal macro that Titan does not import", function()
        for name, reason in pairs({
            AGG_CALL = "calls a function",
            AGG_ADDRESS = "takes an address",
            AGG_STRING = "contains a string",
            AGG_SIZEOF_VARIABLE = "takes the size of a type whose size is not constant",
            AGG_SCALAR = "scalar compound literal",
            AGG_ARRAY = "array compound literal",
            AGG_INCOMPLETE = "incomplete type",
            AGG_FLEXIBLE = "flexible array member",
            AGG_POINTER = "contains a pointer",
        }) do
            rejects("function f() local x = ffi." .. name .. " end",
                "C macro '" .. name .. "' is a compound literal that Titan does not import: "
                    .. reason)
        end
        rejects("function f() local x = ffi.AGG_MEMBER end",
            "member 'AGG_MEMBER' not found inside module")
    end)

    describe("on every cache state", function()
        local directory, payloads, contexts, loaders
        local adapter = {
            get = function(kind, key) return payloads[kind .. "\0" .. key] end,
            put = function(kind, key, payload)
                payloads[kind .. "\0" .. key] = payload
                return true
            end,
        }
        local saved_imported, saved_registry

        before_each(function()
            directory = temporary.name()
            assert(os.remove(directory))
            assert(lfs.mkdir(directory))
            payloads, contexts, loaders = {}, {}, {}
            saved_imported, saved_registry = driver.imported, types.registry
        end)

        after_each(function()
            for _, loader in ipairs(loaders) do driver.close_loader(loader) end
            for _, context in ipairs(contexts) do driver.close_resolver_context(context) end
            driver.imported, types.registry = saved_imported, saved_registry
            cdriver.clear_process_cache()
            for name in lfs.dir(directory) do
                if name ~= "." and name ~= ".." then os.remove(directory .. "/" .. name) end
            end
            lfs.rmdir(directory)
        end)

        -- Checks `source` as module `cached` (beside a source-imported
        -- `provider`) through the shared cache and returns its errors.
        local function cached_check(source, provider_source)
            driver.imported, types.registry = {}, {}
            cdriver.clear_process_cache()
            cpp.clear_probe_cache()
            local filename = directory .. "/cached.titan"
            local context = driver.new_resolver_context({ cache_adapter = adapter })
            contexts[#contexts + 1] = context
            local overrides = { cached = {
                kind = "generated", main = filename, files = { filename },
                contents = { [filename] = source },
            } }
            if provider_source then
                local provider = directory .. "/provider.titan"
                overrides.provider = {
                    kind = "generated", main = provider, files = { provider },
                    contents = { [provider] = provider_source },
                }
            end
            local loader = driver.defaultloader({}, {
                context = context,
                source_roots = { cached = true, provider = provider_source ~= nil },
                source_overrides = overrides,
            })
            loaders[#loaders + 1] = loader
            local ok, result, errors = loader("cached")
            assert.is_true(ok, result)
            return errors, driver.compiler_cache_stats({ context = context })
        end

        local WRITE = "function write() ffi.AGG_RED.r = 3 end\n"
        local CALL = "function call() local x = ffi.AGG_CALL end\n"

        local function assert_state(source, provider, label)
            local errors, stats = cached_check(source .. READS, provider)
            assert.equal(0, #errors, label .. ": " .. table.concat(errors, "\n"))
            errors = cached_check(source .. WRITE, provider)
            assert.equal(1, #errors, label)
            assert.truthy(errors[1]:find("cannot assign to C macro constant 'AGG_RED'", 1, true),
                label .. ": " .. errors[1])
            errors = cached_check(source .. CALL, provider)
            assert.equal(1, #errors, label)
            assert.truthy(errors[1]:find("C macro 'AGG_CALL' is a compound literal that "
                .. "Titan does not import: calls a function", 1, true), label .. ": " .. errors[1])
            return stats
        end

        it("keeps the value category cold, from both caches and through a source import", function()
            local stats = assert_state(HEADER, nil, "cold")
            assert.is_true(stats.conversion.stores > 0)
            stats = assert_state(HEADER .. "-- converted\n", nil, "warm converted")
            assert.is_true(stats.conversion.hits > 0)
            local prefix = foreigncache.KIND .. "\0"
            for key in pairs(payloads) do
                if key:sub(1, #prefix) == prefix then payloads[key] = nil end
            end
            stats = assert_state(HEADER .. "-- raw\n", nil, "warm raw")
            assert.is_true(stats.headers.hits > 0)
            assert_state('local provider = import "provider.titan"\n', HEADER
                .. "function kind(): integer return ffi.AGG_GROW end\n", "source import")
        end)
    end)
end)
