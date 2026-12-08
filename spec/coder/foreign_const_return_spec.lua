-- A return whose C result cannot be assigned after its declaration (a struct
-- with a const member) through pending cleanup: the value is bound where the
-- return evaluates it, and each cleanup runs once, innermost first, outside
-- its own protected boundary. A cleanup that raises replaces the return and
-- the outer cleanups still run exactly once.
local h = require "spec.support.helpers"
local temporary = require "spec.support.temporary"

local HEADER = [[
#ifndef CPAIR_H
#define CPAIR_H
typedef struct cpair { const int a; int b; } cpair;
static inline cpair cpair_make(int a, int b) { cpair p = { a, b }; return p; }
static inline int cpair_value(cpair p) { return p.a * 10 + p.b; }
#endif
]]

local function with_header(body)
    local path = temporary.name(".h")
    local file = assert(io.open(path, "wb"))
    assert(file:write(HEADER))
    assert(file:close())
    local ok, err = xpcall(body, debug.traceback, path)
    os.remove(path)
    if not ok then error(err, 0) end
end

local function cleanup()
    for _, suffix in ipairs({ ".c", ".o", ".so", ".a", ".titan.h", ".ffi.h" }) do
        os.remove("test" .. suffix)
    end
end

local SOURCE = [[
foreign import "%s"

local trace = ""

local function note(s: string)
  trace = trace .. s
end

local function plain(): foreign cpair
  defer note("o")
  do
    defer note("i")
    return ffi.cpair_make(4, 2)
  end
end

local function inner_raises(): foreign cpair
  defer note("o")
  do
    defer raise "inner cleanup"
    note("b")
    return ffi.cpair_make(4, 2)
  end
end

local function outer_raises(): foreign cpair
  defer raise "outer cleanup"
  do
    defer note("i")
    return ffi.cpair_make(4, 2)
  end
end

local function in_loop(): foreign cpair
  local n: integer = 0
  while true do
    defer note("l")
    n = n + 1
    if n == 3 then
      return ffi.cpair_make(n as foreign int, 1)
    end
  end
end

local function caught(): foreign cpair
  do
    defer note("d")
    raise "body"
  catch
    defer note("c")
    return ffi.cpair_make(7, 7)
  end
end

function run(which: string): string
  trace = ""
  local value: integer = -1
  do
    if which == "plain" then
      value = ffi.cpair_value(plain()) as integer
    elseif which == "inner" then
      value = ffi.cpair_value(inner_raises()) as integer
    elseif which == "outer" then
      value = ffi.cpair_value(outer_raises()) as integer
    elseif which == "loop" then
      value = ffi.cpair_value(in_loop()) as integer
    else
      value = ffi.cpair_value(caught()) as integer
    end
  catch
    return trace .. "|" .. (error as string)
  end
  return trace .. "|" .. value
end
]]

-- An adopting statement's bodies return the unassignable result: the helper
-- returns it by value and the foreign function binds it by initialization.
local ADOPTED = [[
foreign import "%s"

local trace = ""

local function note(s: string)
  trace = trace .. s
end

local foreign function from_do(tok: titan_scope_token): cpair
  in tok do
    return ffi.cpair_make(1, 2)
  catch
    return ffi.cpair_make(9, 9)
  else
    return ffi.cpair_make(8, 8)
  end
end

local foreign function from_catch(tok: titan_scope_token): cpair
  in tok do
    raise "body"
  catch
    return ffi.cpair_make(3, 4)
  else
    return ffi.cpair_make(8, 8)
  end
end

local foreign function across_defer(tok: titan_scope_token): cpair
  in tok do
    defer note("d")
    note("b")
    return ffi.cpair_make(5, 6)
  catch
    return ffi.cpair_make(9, 9)
  else
    return ffi.cpair_make(8, 8)
  end
end

local stale = foreign titan_scope.new()

function run(): string
  trace = ""
  local scope = foreign titan_scope.new()
  local a: integer, b: integer, c: integer = 0, 0, 0
  in scope do
    a = ffi.cpair_value(from_do(scope.token)) as integer
    b = ffi.cpair_value(from_catch(scope.token)) as integer
    c = ffi.cpair_value(across_defer(scope.token)) as integer
  end
  in stale do end
  local refused = ffi.cpair_value(from_do(stale.token)) as integer
  return trace .. "|" .. a .. "," .. b .. "," .. c .. "," .. refused
end
]]

-- Immediate lambdas, first-class function values (codevaluecall), and plural
-- fixed results (out-parameters) returning unassignable C aggregates.
local CALLABLES_AND_PLURAL = [[
foreign import "%s"

local trace = ""

local function note(s: string)
  trace = trace .. s
end

local function single_pair(a: integer): foreign cpair
  defer note("s")
  return ffi.cpair_make(a as foreign int, 5)
end

local function plural_pairs(a: integer, b: integer): (integer, foreign cpair, foreign cpair)
  defer note("p")
  return a + b, ffi.cpair_make(a as foreign int, 1), ffi.cpair_make(b as foreign int, 2)
end

local function plural_direct(a: integer): (foreign cpair, foreign cpair)
  return ffi.cpair_make(a as foreign int, 3), ffi.cpair_make((a + 1) as foreign int, 4)
end

function run(): string
  trace = ""
  -- 1. Immediate lambda returning an unassignable C struct (declines inlining).
  const imm = (function (k: integer): foreign cpair
    defer note("i")
    return ffi.cpair_make(k as foreign int, 9)
  end)(2)
  -- 2. First-class function value call (codevaluecall).
  const fn: function (integer): foreign cpair = single_pair
  const vc = fn(3)
  -- 3. Plural fixed results with and without defer, static and via value call.
  const sum, p1, p2 = plural_pairs(4, 6)
  const d1, d2 = plural_direct(7)
  const pfn: function (integer, integer): (integer, foreign cpair, foreign cpair) = plural_pairs
  const sum2, vp1, vp2 = pfn(1, 2)
  -- 4. Adjusted callable adapter carrying non-first const-member structs (C12).
  const adj: function (integer, integer): (value, foreign cpair, foreign cpair) = plural_pairs
  const sum3, ap1, ap2 = adj(3, 5)
  return trace .. "|" ..
    (ffi.cpair_value(imm) as integer) .. "," ..
    (ffi.cpair_value(vc) as integer) .. "," ..
    sum .. "," .. (ffi.cpair_value(p1) as integer) .. "," .. (ffi.cpair_value(p2) as integer) .. "," ..
    (ffi.cpair_value(d1) as integer) .. "," .. (ffi.cpair_value(d2) as integer) .. "," ..
    sum2 .. "," .. (ffi.cpair_value(vp1) as integer) .. "," .. (ffi.cpair_value(vp2) as integer) .. "," ..
    (sum3 as integer) .. "," .. (ffi.cpair_value(ap1) as integer) .. "," .. (ffi.cpair_value(ap2) as integer)
end
]]

describe("unassignable C results through pending cleanup", function()
    after_each(cleanup)

    for _, optimization in ipairs({ "-O0", "-O2" }) do
        it("binds the value and runs each cleanup once at " .. optimization, function()
            with_header(function(header)
                h.with_extra_cflags({ optimization }, function()
                    h.run_coder(SOURCE:format(header), [[
                        local cases = {
                          plain = "io|42",
                          inner = "bo|inner cleanup",
                          outer = "i|outer cleanup",
                          loop = "lll|31",
                          caught = "dc|77",
                        }
                        for which, expected in pairs(cases) do
                          local got = test.run(which)
                          local want_trace, want = expected:match("^([^|]*)|(.*)$")
                          local trace, rest = got:match("^([^|]*)|(.*)$")
                          assert(trace == want_trace and rest:find(want, 1, true),
                            which .. ": " .. got)
                        end
                    ]])
                end)
            end)
        end)

        it("returns an unassignable result from adopted bodies at " .. optimization, function()
            with_header(function(header)
                h.with_extra_cflags({ optimization }, function()
                    h.run_coder(ADOPTED:format(header), [[
                        local got = test.run()
                        assert(got == "bd|12,34,56,88", got)
                    ]])
                end)
            end)
        end)

        it("supports immediate lambdas, value calls, and plural unassignable results at " .. optimization, function()
            with_header(function(header)
                h.with_extra_cflags({ optimization }, function()
                    h.run_coder(CALLABLES_AND_PLURAL:format(header), [[
                        local got = test.run()
                        assert(got == "isppp|29,35,10,41,62,73,84,3,11,22,8,31,52", got)
                    ]])
                end)
            end)
        end)
    end
end)
