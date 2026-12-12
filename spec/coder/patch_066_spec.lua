-- Phase 1 regression tests for Titan 0.6.6 (#477, #478, #479).
local h = require "spec.support.helpers"
local compiler_io = require "titan-compiler.io"
local driver = require "titan-compiler.driver"
local installed_prefix = require "spec.support.installed_prefix"
local temporary = require "spec.support.temporary"
local platform = require "titan-compiler.platform"
local lfs = require "lfs"

local REPOSITORY = assert(lfs.currentdir())

local function write_file(path, text)
    local file = assert(io.open(path, "wb"))
    assert(file:write(text))
    assert(file:close())
end

local function make_dir(path)
    local ok, err = lfs.mkdir(path)
    if not ok and lfs.attributes(path, "mode") ~= "directory" then
        error("cannot create directory " .. path .. ": " .. tostring(err))
    end
end

local function remove_tree(path)
    local mode = lfs.attributes(path, "mode")
    if mode == "directory" then
        for entry in lfs.dir(path) do
            if entry ~= "." and entry ~= ".." then
                remove_tree(path .. "/" .. entry)
            end
        end
        lfs.rmdir(path)
    elseif mode ~= nil then
        os.remove(path)
    end
end

local function titanc_argv()
    local prefix = installed_prefix.active()
    assert.truthy(prefix, "installed Titan prefix is required")
    if platform.windows then
        return { prefix .. "/bin/titanc.exe" }, prefix
    end
    return { prefix .. "/bin/lua", REPOSITORY .. "/titanc" }, prefix
end

local function run_cmd(argv, cwd, extra_env)
    local prefix = installed_prefix.active()
    local env = {
        TITAN_ROOT = prefix,
        TITAN_TARGET = "",
        PATH = prefix .. "/bin" .. (platform.windows and ";" or ":") .. (os.getenv("PATH") or ""),
        LUA_PATH = REPOSITORY .. "/?.lua;" .. REPOSITORY .. "/?/init.lua;" ..
            prefix .. "/share/lua/5.5/?.lua;" .. prefix .. "/share/lua/5.5/?/init.lua;;",
        LUA_CPATH = prefix .. "/lib/lua/5.5/?" .. (platform.windows and ".dll" or ".so") .. ";;",
    }
    if extra_env then
        for k, v in pairs(extra_env) do env[k] = v end
    end
    return compiler_io.new_sync():run(argv, {
        cwd = cwd,
        env = env,
        stderr_to_stdout = true,
    })
end

local function check_errors(code)
    h.reset()
    local ast, perr = h.parse(code, "test.titan")
    assert.truthy(ast, perr)
    local _, errs = require("titan-compiler.checker").check("test", ast, code, "test.titan")
    return errs
end

local function build_and_call(source, lua_code)
    local ok, err = h.build_so_chain({ { name = "test", src = source } })
    assert.truthy(ok, err)
    local rok, rerr = h.call("test", lua_code)
    assert.truthy(rok, rerr)
end

describe("Titan 0.6.6: #477 string.convertible and stdlib Error __tostring", function()
    after_each(function()
        h.reset()
        for _, suffix in ipairs({ ".c", ".o", ".so", ".a", ".titan.h", ".ffi.h" }) do
            os.remove("test" .. suffix)
        end
    end)

    it("formats all 9 standard-library Error records and protects cyclic/throwing nested errors", function()
        build_and_call([[
local async = import "async"
local json = import "json"
local sqlite3 = import "sqlite3"
local ssl = import "ssl"
local string = import "string"
local thread = import "thread"
local url = import "url"
local websocket = import "websocket"

local record BadTostring
  const tag: integer
end

function verify(): string
  const bad = BadTostring(1)
  string.convertible(bad, function(_: BadTostring): string
    raise "inner tostring boom"
  end)

  const _?, uerr? = url.parse("://bad")
  const s_url = string.tostring(uerr)
  if s_url ~= "URL parse error [scheme] at byte 1: expected an HTTP, HTTPS, WS or WSS scheme" then
    raise "url: " .. s_url
  end

  local s_json = ""
  do
    json.decode("{")
  catch
    s_json = string.tostring(error)
  end
  if string.find(s_json, "json.Error [", 1, true) == nil then
    raise "json: " .. s_json
  end

  const sq = sqlite3.Error { message = "busy", code = 5, extended_code = 261, operation = "step" }
  const s_sq = string.tostring(sq)
  if s_sq ~= "sqlite3.Error [step] (code 5, extended 261): busy" then
    raise "sqlite3: " .. s_sq
  end

  const se = ssl.Error { code = 7, name = "CERT", message = "bad cert", operation = "handshake" }
  const s_ssl = string.tostring(se)
  if s_ssl ~= "ssl.Error [handshake]: CERT (7): bad cert" then
    raise "ssl: " .. s_ssl
  end

  const we = websocket.Error("protocol", "read", "bad opcode", 1002)
  const s_we = string.tostring(we)
  if s_we ~= "websocket.Error [protocol/read] (close 1002): bad opcode" then
    raise "ws: " .. s_we
  end

  const wh = websocket.HandshakeError("rejected", 403, nil)
  const s_wh = string.tostring(wh)
  if s_wh ~= "websocket.HandshakeError (HTTP 403): rejected" then
    raise "wsh: " .. s_wh
  end

  const op = async.OperationError { code = -2, name = "ENOENT", message = "no file", operation = "open" }
  const s_op = string.tostring(op)
  if s_op ~= "open: ENOENT (-2): no file" then
    raise "op: " .. s_op
  end

  const ae = async.Error { error = op, traceback = "tb" }
  const s_ae = string.tostring(ae)
  if s_ae ~= "async.Error: open: ENOENT (-2): no file" then
    raise "ae: " .. s_ae
  end

  const ae_cyc = async.Error { error = nil, traceback = "" }
  ae_cyc.error = ae_cyc
  if string.tostring(ae_cyc) ~= "async.Error: <cyclic error>" then
    raise "ae_cyc: " .. string.tostring(ae_cyc)
  end

  const ae_bad = async.Error { error = bad, traceback = "" }
  if string.tostring(ae_bad) ~= "async.Error: <error while rendering Task failure>" then
    raise "ae_bad: " .. string.tostring(ae_bad)
  end

  const te = thread.Error { error = "worker failed", traceback = "tb" }
  if string.tostring(te) ~= "thread.Error: worker failed" then
    raise "te: " .. string.tostring(te)
  end

  const te_bad = thread.Error { error = bad, traceback = "" }
  if string.tostring(te_bad) ~= "thread.Error: <error while rendering thread failure>" then
    raise "te_bad: " .. string.tostring(te_bad)
  end

  return "ok"
end
]], [[
local m = require "test"
assert(m.verify() == "ok")
]])
    end)

    it("formats uncaught convertible and stdlib errors in standalone native executables without panicking on throwing __tostring", function()
        local root = temporary.name()
        os.remove(root)
        make_dir(root)
        local ok, err = pcall(function()
            local exe_suffix = platform.windows and ".exe" or ""
            write_file(root .. "/custom_err.titan", [[
local string = import "string"
local record AppError
  const code: string
  const msg: string
end
function main(args: {string}): integer
  const e = AppError("E_BOOM", "something broke")
  string.convertible(e, function(x: AppError): string
    return "AppError [" .. x.code .. "]: " .. x.msg
  end)
  if #args >= 1 and args[1] == "throw_tostring" then
    string.convertible(e, function(_: AppError): string
      raise "tostring exploded"
    end)
  end
  raise e
end
]])
            write_file(root .. "/url_err.titan", [[
local url = import "url"
function main(_: {string}): integer
  const _?, err? = url.parse("://bad")
  if err ~= nil then raise err end
  return 0
end
]])
            local base = titanc_argv()
            local argv1 = { table.unpack(base) }
            for _, a in ipairs({ "--tree", root, "--output", root .. "/out1", "--exe", root .. "/custom_err" .. exe_suffix, "custom_err" }) do
                argv1[#argv1 + 1] = a
            end
            local res = run_cmd(argv1, root)
            assert.is_true(res.ok, res.output)

            local r1 = run_cmd({ root .. "/custom_err" .. exe_suffix }, root)
            assert.is_false(r1.ok)
            assert.truthy(r1.output:find("AppError [E_BOOM]: something broke", 1, true), r1.output)
            assert.falsy(r1.output:find("error object is a userdata value", 1, true), r1.output)

            -- Throwing __tostring must not trigger an unprotected Lua PANIC.
            local r2 = run_cmd({ root .. "/custom_err" .. exe_suffix, "throw_tostring" }, root)
            assert.is_false(r2.ok)
            assert.truthy(r2.output:find("error while reporting failure", 1, true), r2.output)
            assert.falsy(r2.output:find("PANIC", 1, true), r2.output)

            local argv2 = { table.unpack(base) }
            for _, a in ipairs({ "--tree", root, "--output", root .. "/out2", "--exe", root .. "/url_err" .. exe_suffix, "url_err" }) do
                argv2[#argv2 + 1] = a
            end
            res = run_cmd(argv2, root)
            assert.is_true(res.ok, res.output)
            local r3 = run_cmd({ root .. "/url_err" .. exe_suffix }, root)
            assert.is_false(r3.ok)
            assert.truthy(r3.output:find("URL parse error [scheme] at byte 1:", 1, true), r3.output)
        end)
        remove_tree(root)
        assert.is_true(ok, err)
    end)
end)

describe("Titan 0.6.6: #478 repeatable _ discard parameters and {} in or fallbacks", function()
    after_each(function()
        h.reset()
        for _, suffix in ipairs({ ".c", ".o", ".so", ".a", ".titan.h", ".ffi.h" }) do
            os.remove("test" .. suffix)
            os.remove("prov" .. suffix)
            os.remove("cons" .. suffix)
        end
    end)

    it("supports repeatable _ parameters across functions, methods, lambdas, interfaces, foreign functions, closures, and imported providers", function()
        local prov_src = [[
foreign import "stdint.h"

record Box
  const base: integer
end

interface Handler
  function on(_: integer, _: string, x: integer): integer
end

function Box.make(_: integer, _: string, v: integer): Box
  return Box(v)
end

function Box:combine(_: integer, _: string, delta: integer): integer
  return self.base + delta
end

function Box:on(_: integer, _: string, x: integer): integer
  return self.base + x
end

function top(_: integer, _: string, x: integer): integer
  -- Last _ binds and can be mutated and captured by a nested closure.
  _ = _ .. "!"
  const capture = function(): integer
    return #_ + x
  end
  return capture()
end

function opt_discard(_: integer?, _: string?, x: integer): integer
  return x * 2
end

function gen_opt<|T|>(_: integer?, _: string?, x: T): T
  return x
end

foreign function c_add(_: int32_t, _: int32_t, z: int32_t): int32_t
  return z + 1
end

function run_all(): integer
  const b = Box.make(1, "a", 10)
  const h: Handler = b
  const lam: function (integer, string, integer): integer = function(_: integer, _: string, v: integer): integer
    return v + 3
  end
  const imm = (function(_: integer, _: string, v: integer): integer return v + 4 end)(1, "b", 5)
  return top(1, "hi", 10) + b:combine(1, "a", 2) + h:on(1, "a", 3) +
         lam(1, "a", 4) + imm + (c_add(1, 2, 5) as integer) +
         opt_discard { x = 7 } + gen_opt<|integer|> { x = 8 }
end
]]
        local cons_src = [[
foreign import "stdint.h"
local p = import "prov"

function check_import(): integer
  return p.top(1, "abc", 2) + p.opt_discard { x = 5 } + p.gen_opt<|integer|> { x = 6 } +
         (p.c_add(1, 2, 9) as integer)
end
]]
        local ok, err = h.build_so_chain({
            { name = "prov", src = prov_src },
            { name = "cons", src = cons_src },
        })
        assert.truthy(ok, err)
        local rok, rerr = h.call("prov", [[
local p = require "prov"
-- top(1,"hi",10)=13, combine=12, on=13, lam=7, imm=9, c_add=6, opt=14, gen=8 -> 82
assert(p.run_all() == 82, tostring(p.run_all()))
]])
        assert.truthy(rok, rerr)
        rok, rerr = h.call("cons", [[
local c = require "cons"
-- top(1,"abc",2)=6, opt=10, gen=6, c_add=10 -> 32
assert(c.check_import() == 32, tostring(c.check_import()))
]])
        assert.truthy(rok, rerr)
    end)

    it("excludes _ from named arguments while keeping required-slot checks and ordinary duplicate rejection", function()
        local errs = check_errors([[
function f(_: integer, _: string, x: integer): integer
  return x
end
function bad(): integer
  return f { _ = 1, x = 2 }
end
]])
        assert.truthy(#errs > 0)
        assert.matches("has no parameter named '_'; available parameters are x", errs[1], 1, true)

        errs = check_errors([[
function f(_: integer, _: string, x: integer): integer
  return x
end
function bad(): integer
  return f { x = 2 }
end
]])
        assert.truthy(#errs > 0)
        assert.matches("cannot be omitted", errs[1], 1, true)

        errs = check_errors([[
function g<|T|>(_: integer, x: T): T
  return x
end
function bad(): integer
  return g<|integer|> { _ = 1, x = 2 }
end
]])
        assert.truthy(#errs > 0)
        assert.matches("has no parameter named '_'; available parameters are x", errs[1], 1, true)

        errs = check_errors([[
function dup(a: integer, a: integer): integer
  return a
end
]])
        assert.truthy(#errs > 0)
        assert.matches("duplicate parameter 'a'", errs[1], 1, true)
    end)

    it("infers {} type from unwrapped LHS Array/Map Option in or expressions across constness and edge cases", function()
        build_and_call([[
function check_or(): integer
  local a: ({string})? = nil
  const r_mut = a or {}
  r_mut[1] = "ok"

  local b: (const {string})? = nil
  const r_const = b or {}

  local c: (const? {string})? = nil
  const r_maybe = c or {}
  const mut_src: {string} = { "x", "y" }
  local c2: (const? {string})? = mut_src
  const r_maybe2 = c2 or {}

  local d: ({string: integer})? = nil
  const r_map = d or {}
  r_map["k"] = 7

  local e1: ({integer})? = nil
  local e2: ({integer})? = nil
  const r_chain = e1 or e2 or {}
  r_chain[1] = 11

  const r_opt: ({string})? = a or {}
  local cond_hit = 0
  if a or {} then cond_hit = 1 end

  return #r_mut + #r_const + #r_maybe + #r_maybe2 + (r_map["k"] or 0) + r_chain[1] + (r_opt ~= nil and 1 or 0) + cond_hit
end
]], [[
local m = require "test"
-- 1 + 0 + 0 + 2 + 7 + 11 + 1 + 1 = 23
assert(m.check_or() == 23, tostring(m.check_or()))
]])

        -- (const? {string})? or {} yields const? {string}, not const {string}.
        local maybe_errs = check_errors([[
function bad_const(c: (const? {string})?): const {string}
  return c or {}
end
]])
        assert.truthy(#maybe_errs > 0)

        -- Incompatible outer sink must still fail rather than overriding LHS type.
        local errs = check_errors([[
function bad(a: ({string})?): {integer}
  return a or {}
end
]])
        assert.truthy(#errs > 0)

        -- Non-empty RHS array literal is still checked without borrowing LHS context on conflict.
        errs = check_errors([[
function bad_nonempty(a: ({string})?): {string}
  return a or {1}
end
]])
        assert.truthy(#errs > 0)
    end)
end)

describe("Titan 0.6.6: #479 repeatable -t/--tree and specific --exe diagnostics", function()
    it("accumulates repeated -t/--tree roots in order for builds and --lint", function()
        local root = temporary.name()
        os.remove(root)
        make_dir(root)
        make_dir(root .. "/a")
        make_dir(root .. "/b")
        make_dir(root .. "/c")
        local ok, err = pcall(function()
            write_file(root .. "/a/dep_a.titan", "function val_a(): integer return 10 end\n")
            write_file(root .. "/a/shadow.titan", "function who(): integer return 1 end\n")
            write_file(root .. "/b/shadow.titan", "function who(): integer return 2 end\n")
            write_file(root .. "/b/dep_b.titan", "function val_b(): integer return 20 end\n")
            write_file(root .. "/c/app.titan", [[
local a = import "dep_a"
local b = import "dep_b"
local s = import "shadow"
function main(_: {string}): integer
  return a.val_a() + b.val_b() + s.who()
end
]])
            local base = titanc_argv()
            local exe = root .. "/out/app" .. (platform.windows and ".exe" or "")
            -- Repeat -t and mix with semicolon list; first root (a) must shadow b.
            local build_argv = { table.unpack(base) }
            for _, a in ipairs({
                "-t", root .. "/a;" .. root .. "/b",
                "--tree", root .. "/c",
                "-o", root .. "/out",
                "--exe", exe,
                "app",
            }) do
                build_argv[#build_argv + 1] = a
            end
            local res = run_cmd(build_argv, root)
            assert.is_true(res.ok, res.output)
            local run_res = run_cmd({ exe }, root)
            assert.equal(31, run_res.status, run_res.output)

            -- Repeated --tree also works with --lint.
            local lint_argv = { table.unpack(base) }
            for _, a in ipairs({ "--lint", "-t", root .. "/a", "-t", root .. "/b", "-t", root .. "/c", "app" }) do
                lint_argv[#lint_argv + 1] = a
            end
            local lres = run_cmd(lint_argv, root)
            assert.is_true(lres.ok, lres.output)
        end)
        remove_tree(root)
        assert.is_true(ok, err)
    end)

    it("reports specific --exe mismatch reasons on both fresh AST and cached object metadata", function()
        local root = temporary.name()
        os.remove(root)
        make_dir(root)
        local ok, err = pcall(function()
            write_file(root .. "/bad_sig.titan", "function main(): integer return 0 end\n")
            write_file(root .. "/opt_sig.titan", "function main(args: {string}?): integer return 0 end\n")
            write_file(root .. "/var_main.titan", "const main: integer = 1\n")
            write_file(root .. "/local_main.titan", "local function main(args: {string}): integer return #args end\n")
            write_file(root .. "/method_only.titan", "record R x: integer end\nfunction R:main() end\n")
            write_file(root .. "/no_main.titan", "function helper(): integer return 1 end\n")
            write_file(root .. "/good_main.titan", "function main(_: {string}): integer return 0 end\n")
            local base = titanc_argv()
            local exe = root .. "/out/app" .. (platform.windows and ".exe" or "")

            -- Fresh wrong signature.
            local argv = { table.unpack(base) }
            for _, a in ipairs({ "-t", root, "-o", root .. "/o1", "--exe", exe, "bad_sig" }) do
                argv[#argv + 1] = a
            end
            local r = run_cmd(argv, root)
            assert.is_false(r.ok)
            assert.truthy(r.output:find("defines 'main' with signature '(): integer', expected '({string}): integer'", 1, true), r.output)

            -- Fresh optional parameter signature (`Ast.TypeOption.basetype`).
            local opt_argv = { table.unpack(base) }
            for _, a in ipairs({ "-t", root, "-o", root .. "/o_opt", "--exe", exe, "opt_sig" }) do
                opt_argv[#opt_argv + 1] = a
            end
            local ropt = run_cmd(opt_argv, root)
            assert.is_false(ropt.ok)
            assert.truthy(ropt.output:find("defines 'main' with signature '({string}?): integer', expected '({string}): integer'", 1, true), ropt.output)

            -- Local `main` with exact signature is not exported and must be rejected.
            local loc_argv = { table.unpack(base) }
            for _, a in ipairs({ "-t", root, "-o", root .. "/o_loc", "--exe", exe, "local_main" }) do
                loc_argv[#loc_argv + 1] = a
            end
            local rloc = run_cmd(loc_argv, root)
            assert.is_false(rloc.ok)
            assert.truthy(rloc.output:find("defines 'main' as a local function with signature '({string}): integer'", 1, true), rloc.output)

            -- Method-only `R:main` must not masquerade as a module-level `main`.
            local meth_argv = { table.unpack(base) }
            for _, a in ipairs({ "-t", root, "-o", root .. "/o_meth", "--exe", exe, "method_only" }) do
                meth_argv[#meth_argv + 1] = a
            end
            local rmeth = run_cmd(meth_argv, root)
            assert.is_false(rmeth.ok)
            assert.truthy(rmeth.output:find("module 'method_only' does not define 'main'", 1, true), rmeth.output)

            -- Cached incremental objects (no AST nodes on second run): function mismatch and variable `const main`.
            local c_argv = { table.unpack(base) }
            for _, a in ipairs({ "-t", root, "-o", root .. "/o2", "-c", "--incremental", "bad_sig" }) do
                c_argv[#c_argv + 1] = a
            end
            local cr = run_cmd(c_argv, root)
            assert.is_true(cr.ok, cr.output)

            local r2_argv = { table.unpack(base) }
            for _, a in ipairs({ "-t", root, "-o", root .. "/o2", "--incremental", "--exe", exe, "bad_sig" }) do
                r2_argv[#r2_argv + 1] = a
            end
            local r2 = run_cmd(r2_argv, root)
            assert.is_false(r2.ok)
            assert.truthy(r2.output:find("defines 'main' with signature '(): integer', expected '({string}): integer'", 1, true), r2.output)

            local cv_argv = { table.unpack(base) }
            for _, a in ipairs({ "-t", root, "-o", root .. "/o2v", "-c", "--incremental", "var_main" }) do
                cv_argv[#cv_argv + 1] = a
            end
            local cvr = run_cmd(cv_argv, root)
            assert.is_true(cvr.ok, cvr.output)

            local rv_argv = { table.unpack(base) }
            for _, a in ipairs({ "-t", root, "-o", root .. "/o2v", "--incremental", "--exe", exe, "var_main" }) do
                rv_argv[#rv_argv + 1] = a
            end
            local rv = run_cmd(rv_argv, root)
            assert.is_false(rv.ok)
            assert.truthy(rv.output:find("defines 'main' as a variable of type 'integer'", 1, true), rv.output)

            -- Multi-root with exactly one valid main succeeds with --exe.
            local m_argv = { table.unpack(base) }
            for _, a in ipairs({ "-t", root, "-o", root .. "/o3", "--exe", exe, "no_main", "good_main" }) do
                m_argv[#m_argv + 1] = a
            end
            local mr = run_cmd(m_argv, root)
            assert.is_true(mr.ok, mr.output)
        end)
        remove_tree(root)
        assert.is_true(ok, err)
    end)
end)
