-- State scopes: `in <scope> do ... end` publishes the running Lua state, and
-- `in <token> do ... catch ... [else ...] end` inside a foreign function runs
-- ordinary Titan code on a pooled callback thread of that state, or refuses.
local h = require "spec.support.helpers"
local compiler_io = require "titan-compiler.io"
local driver = require "titan-compiler.driver"
local ffiheaders = require "titan-compiler.ffiheaders"
local installed_prefix = require "spec.support.installed_prefix"
local temporary = require "spec.support.temporary"
local lfs = require "lfs"

local REPOSITORY = assert(lfs.currentdir())

local function cleanup()
    for _, suffix in ipairs({ ".c", ".o", ".so", ".a", ".titan.h", ".ffi.h" }) do
        os.remove("test" .. suffix)
    end
end

local function read(path)
    local file = assert(io.open(path, "rb"))
    local text = assert(file:read("a"))
    assert(file:close())
    return text
end

local function write(path, text)
    local file = assert(io.open(path, "wb"))
    assert(file:write(text))
    assert(file:close())
end

local function run(argv)
    local result = compiler_io.new_sync():run(argv, { stderr_to_stdout = true })
    assert.is_true(result.started and result.ok,
        table.concat(argv, " ") .. "\n" .. (result.output or result.diagnostic or ""))
    return result.output or ""
end

-- Build `source` as module `test` (stdlib imports allowed) and run `lua`.
local function build_and_call(source, lua)
    local ok, err = h.build_so_chain({ { name = "test", src = source } })
    assert.truthy(ok, err)
    local rok, rerr = h.call("test", lua)
    assert.truthy(rok, rerr)
end

local function check_errors(code)
    h.reset()
    local ast, perr = h.parse(code, "test.titan")
    assert.truthy(ast, perr)
    local _, errs = require("titan-compiler.checker").check("test", ast, code,
        "test.titan")
    return table.concat(errs, "\n")
end

-- Adoption under forced stack growth of both the publishing state and the
-- callback threads, a full collection inside the adopted block, a nested
-- publication made on a callback thread, and a nested adoption of the still
-- live outer token from inside the inner adoption.
local NESTED = [[
local gc = import "gc"

local function grow(n: integer): integer
  if n == 0 then
    gc.collect()
    return 0
  end
  local a, b, c, d = n, n * 2, n * 3, n * 4
  return grow(n - 1) + 1 + (a + b + c + d) - 10 * n
end

local foreign function adopt_value(tok: titan_scope_token, n: int): int
  local result: int = -1
  in tok do
    result = (grow(n as integer) + 1000) as foreign int
  catch
    result = -2
  else
    result = -3
  end
  return result
end

local foreign function adopt_nested(inner: titan_scope_token,
                                    outer: titan_scope_token): int
  local result: int = -1
  in inner do
    result = adopt_value(outer, 50)
  catch
    result = -2
  else
    result = -3
  end
  return result
end

local function publish_inside(outer: foreign titan_scope_token): integer
  local inner = foreign titan_scope.new()
  in inner do
    return adopt_nested(inner.token, outer) as integer
  end
  return -10
end

local foreign function adopt_entry(tok: titan_scope_token): int
  local result: int = -1
  in tok do
    result = publish_inside(tok) as foreign int
  catch
    result = -2
  else
    result = -3
  end
  return result
end

local stale = foreign titan_scope.new()

function run(): integer
  local outer = foreign titan_scope.new()
  local first: integer = 0
  local nested: integer = 0
  in outer do
    first = grow(400)
    first = adopt_value(outer.token, 300) as integer
    nested = adopt_entry(outer.token) as integer
  end
  in stale do
    first = first + 0
  end
  local refused = adopt_value(stale.token, 1) as integer
  return first * 1000000 + nested * 100 + refused + 3
end
]]

describe("state scopes", function()
    after_each(cleanup)

    it("installs titan/scope.h with the exact text Titan's C parser reads", function()
        local root = installed_prefix.active()
        assert.equal(ffiheaders.SCOPE_HEADER,
            read(root .. "/include/titan/scope.h"))
        assert.equal(ffiheaders.SCOPE_HEADER,
            read(REPOSITORY .. "/titan-runtime/titan/scope.h"))
    end)

    it("adopts under stack growth and collection, nested and re-entrant", function()
        build_and_call(NESTED, [[
            for _ = 1, 3 do
              local got = test.run()
              assert(got == 1300 * 1000000 + 1050 * 100, tostring(got))
            end
        ]])
    end)

    for _, optimization in ipairs({ "-O0", "-O2" }) do
        it("keeps C captures and the outcome determinate across a fault at "
            .. optimization, function()
            h.with_extra_cflags({ optimization }, function()
                h.run_coder([[
                    local function fail_now()
                      raise "fault inside the block"
                    end

                    local foreign function guarded(tok: titan_scope_token): int
                      local committed: int = 0
                      local delivered: int = 0
                      in tok do
                        committed = 1
                        fail_now()
                        delivered = 1
                      catch
                        delivered = delivered + 2
                        raise
                      else
                        return committed * 10 + delivered
                      end
                      return -1
                    end

                    local foreign function completes(tok: titan_scope_token): int
                      local steps: int = 1
                      in tok do
                        steps = steps * 10 + 2
                      catch
                        steps = -2
                      end
                      return steps * 10 + 3
                    end

                    local foreign function returns(tok: titan_scope_token): int
                      in tok do
                        return 7
                      catch
                        return -2
                      else
                        return -3
                      end
                      return -1
                    end

                    function run(): integer
                      local s = foreign titan_scope.new()
                      local total: integer = 0
                      in s do
                        total = guarded(s.token) as integer * 10000
                          + completes(s.token) as integer * 10
                          + returns(s.token) as integer
                      end
                      return total
                    end
                ]], [[
                    for _ = 1, 20 do
                      local got = test.run()
                      assert(got == 12 * 10000 + 123 * 10 + 7, tostring(got))
                    end
                ]])
            end)
        end)
    end

    it("retracts on every exit of a publishing block", function()
        h.run_coder([[
            local foreign function probe(tok: titan_scope_token): int
              in tok do
                return 1
              catch
                return -2
              else
                return 0
              end
              return -1
            end

            local s = foreign titan_scope.new()

            local function by_return(): integer
              in s do
                return probe(s.token) as integer
              end
              return -1
            end

            local function by_raise(): integer
              do
                in s do
                  raise "leave"
                end
              catch
              end
              return probe(s.token) as integer
            end

            local function by_break(): integer
              local live: integer = 0
              while true do
                in s do
                  live = probe(s.token) as integer
                  break
                end
              end
              return live * 10 + probe(s.token) as integer
            end

            function run(): integer
              return by_return() * 1000 + by_raise() * 100 + by_break()
            end
        ]], [[
            assert(test.run() == 1010, tostring(test.run()))
        ]])
    end)

    it("refuses a yield that would suspend a publishing coroutine", function()
        build_and_call([[
            local coroutine = import "coroutine"

            function run(): string
              local tag = "scope-tag"
              local co = coroutine.create(function (arg: value): value
                local s = foreign titan_scope.new()
                local message = "no error"
                in s do
                  do
                    coroutine.yield(1, tag)
                  catch
                    message = error as string
                  end
                end
                local inner = coroutine.create(function (x: value): value
                  return coroutine.yield(x, "inner-tag")
                end, "inner-tag")
                in s do
                  inner:resume(2, nil)
                end
                return message
              end, tag)
              return co:resume(nil, nil) as string
            end
        ]], [[
            local got = test.run()
            assert(got:match("would suspend a stack inside a state scope"), got)
        ]])
    end)

    it("passes the runtime fixtures for allocation, hooks and threads", function()
        local root = installed_prefix.active()
        local exe = temporary.name("")
        local argv = {}
        for word in driver.CC:gmatch("%S+") do argv[#argv + 1] = word end
        for _, word in ipairs({ "-std=c99", "-g", "-O0",
                "-I" .. root .. "/include", "-I" .. root .. "/src/lua-5.5.1",
                REPOSITORY .. "/spec/fixtures/state_scopes/runtime_harness.c",
                root .. "/lib/titan/0.6/libtitan.a", root .. "/lib/liblua.a",
                root .. "/lib/libbacktrace.a", "-lm", "-ldl", "-lpthread",
                "-o", exe }) do
            argv[#argv + 1] = word
        end
        run(argv)
        local out = run({ exe })
        os.remove(exe)
        for _, name in ipairs({ "first-callback", "extendci-refusal",
                "close-hook", "popped-entry", "foreign-thread",
                "reentrant-domain-open", "nested-same-token", "null-scope",
                "self-close", "hook-isolation" }) do
            assert.match("ok " .. name .. "\n", out, 1, true)
        end
    end)

    describe("checking", function()
        it("rejects a closure that captures a C local of the foreign function", function()
            assert.match("a closure cannot capture 'n'", check_errors([[
                local foreign function f(tok: titan_scope_token, n: int): int
                  in tok do
                    local g = function (): integer
                      return n as integer
                    end
                  catch
                  end
                  return 0
                end
            ]]), 1, true)
        end)

        it("rejects a non-token operand of an adopting block", function()
            assert.match("needs a 'titan_scope_token'", check_errors([[
                local foreign function f(n: int): int
                  in n do
                  catch
                  end
                  return 0
                end
            ]]), 1, true)
        end)

        it("rejects a non-scope operand of a publishing block", function()
            assert.match("needs a mutable 'titan_scope' local or record field", check_errors([[
                function g(): integer
                  in 3 do
                  end
                  return 0
                end
            ]]), 1, true)
        end)

        it("rejects raw pointer, const pointer, and temporary operands of a publishing block", function()
            assert.match("needs a mutable 'titan_scope' local or record field", check_errors([[
                local function g(p: foreign *titan_scope): integer
                  in p do
                  end
                  return 0
                end
            ]]), 1, true)
            assert.match("needs a mutable 'titan_scope' local or record field", check_errors([[
                local function g(p: foreign const *titan_scope): integer
                  in p do
                  end
                  return 0
                end
            ]]), 1, true)
            assert.match("needs a mutable 'titan_scope' local or record field", check_errors([[
                function g(): integer
                  in foreign titan_scope.new() do
                  end
                  return 0
                end
            ]]), 1, true)
        end)
    end)
end)

-- A state that loaded a titan.coroutine older than 0.6.5 cannot keep a
-- publishing stack from being suspended, so publishing refuses there.
describe("state scopes with a pinned 0.6.4 titan.coroutine", function()
    local root = os.getenv("TITAN_PINNED_064_ROOT")
    local tree = installed_prefix.active()
    local skip = root == nil or root == ""
    if skip and os.getenv("TITAN_REQUIRE_PINNED_SDK") == "1" then
        error("TITAN_REQUIRE_PINNED_SDK=1 but TITAN_PINNED_064_ROOT is not set", 0)
    end
    local test = skip and pending or it
    test("refuses to publish or adopt when the old coroutine module loads in either order", function()
        local directory = temporary.name("")
        assert(lfs.mkdir(directory))
        write(directory .. "/scope_mixed.titan", [[
            local foreign function probe(tok: titan_scope_token): int
              in tok do
                return 1
              catch
                return -2
              else
                return 0
              end
              return -1
            end

            function publish(): integer
              local s = foreign titan_scope.new()
              in s do
                return probe(s.token) as integer
              end
              return 0
            end

            function publish_then_load(load_old: function (): ()): integer
              local s = foreign titan_scope.new()
              in s do
                local before = probe(s.token) as integer
                load_old()
                local after = probe(s.token) as integer
                return before * 10 + after
              end
              return -1
            end
        ]])
        local env = { "env", "-u", "ROCKS_TREE", "-u", "TITANC", "-u", "TITAN_PATH",
            "-u", "TITAN_EXTRA_CPPFLAGS", "-u", "TITAN_TARGET", "-u", "LUA_PATH",
            "-u", "LUA_CPATH", "-u", "LUA_PATH_5_5", "-u", "LUA_CPATH_5_5" }
        local function with_env(extra, words)
            local argv = {}
            for _, word in ipairs(env) do argv[#argv + 1] = word end
            for _, word in ipairs(extra) do argv[#argv + 1] = word end
            for _, word in ipairs(words) do argv[#argv + 1] = word end
            return argv
        end
        run(with_env({ "TITAN_ROOT=" .. tree, "TITAN_PATH_0_6=;;" }, {
            tree .. "/bin/lua", "-E", "-e",
            string.format("package.path=%q..package.path",
                REPOSITORY .. "/?.lua;" .. REPOSITORY .. "/?/init.lua;"),
            REPOSITORY .. "/titanc", "-q", "--tree", directory, "-o", directory,
            "scope_mixed" }))
        local script = directory .. "/run.lua"
        write(script, [[
            require "titan"
            local which = ...
            local m = require "scope_mixed"
            if which == "old-before" then
                require "titan.coroutine"
                print(pcall(m.publish))
            elseif which == "old-during" then
                print(pcall(m.publish_then_load, function()
                    require "titan.coroutine"
                end))
            else
                require "titan.coroutine"
                print(pcall(m.publish))
            end
        ]])
        -- Order 1: old 0.6.4 titan.coroutine loaded before publish -> publish raises.
        local old_before = run(with_env({ "TITAN_ROOT=" .. root,
                "TITAN_PATH_0_6=" .. directory .. ";;" },
            { root .. "/bin/lua", script, "old-before" }))
        assert.match("false", old_before, 1, true)
        assert.match("need titan.coroutine 0.6.5 or newer", old_before, 1, true)
        -- Order 2: publish first, load old 0.6.4 titan.coroutine mid-publication -> adopt refuses.
        local old_during = run(with_env({ "TITAN_ROOT=" .. root,
                "TITAN_PATH_0_6=" .. directory .. ";;" },
            { root .. "/bin/lua", script, "old-during" }))
        assert.match("true\t10", old_during, 1, true)
        -- Modern 0.6.5 titan.coroutine -> both publish and adopt succeed.
        local new = run(with_env({ "TITAN_ROOT=" .. tree,
                "TITAN_PATH_0_6=" .. directory .. ";;" },
            { tree .. "/bin/lua", script, "new" }))
        assert.match("true\t1", new, 1, true)
        os.execute("rm -rf '" .. directory .. "'")
    end)
end)
