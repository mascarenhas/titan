local assert = require "luassert"
local lfs = require "lfs"
local compiler_io = require "titan-compiler.io"
local coder = require "titan-compiler.coder"
local driver = require "titan-compiler.driver"
local objectmetadata = require "titan-compiler.objectmetadata"
local platform = require "titan-compiler.platform"
local h = require "spec.support.helpers"
local temporary = require "spec.support.temporary"
local installed_prefix = require "spec.support.installed_prefix"

local function exists(path)
    return lfs.attributes(path, "mode") ~= nil
end

local function mkdir(path)
    if exists(path) then return end
    local parent = path:match("^(.*)/[^/]+$")
    if parent and parent ~= "" then mkdir(parent) end
    assert(lfs.mkdir(path))
end

local function write_file(path, contents)
    mkdir(path:match("^(.*)/[^/]+$") or ".")
    local file = assert(io.open(path, "wb"))
    assert(file:write(contents))
    assert(file:close())
end

local function read_file(path)
    local file = assert(io.open(path, "rb"))
    local contents = assert(file:read("*a"))
    assert(file:close())
    return contents
end

local function remove_tree(path)
    local mode = lfs.symlinkattributes(path, "mode")
    if mode == "directory" then
        for name in lfs.dir(path) do
            if name ~= "." and name ~= ".." then
                remove_tree(path .. "/" .. name)
            end
        end
        assert(lfs.rmdir(path))
    elseif mode then
        assert(os.remove(path))
    end
end

local REPOSITORY = assert(lfs.currentdir())
if platform.windows then REPOSITORY = assert(platform.path.normalize(REPOSITORY)) end
local SHARED_SUFFIX = platform.windows and ".dll" or ".so"

local function symbol_set(entries)
    local set = {}
    for _, entry in ipairs(entries or {}) do
        set[entry.symbol] = true
    end
    return set
end

local function trace_entries_defined_vs_registered(code)
    local defined, registered = {}, {}
    for symbol in code:gmatch("int%s+([%w_\\]+)%s*%(lua_State%s*%*L%)%s*{") do
        if symbol:find("titanentry", 1, true) then
            defined[symbol] = true
        end
    end
    local entries_block = code:match("TITAN_ENTRIES_KEY.-LUA_REGISTRYINDEX%);%s*}(.-)lua_pop%(L,%s*1%);")
    if entries_block then
        for symbol in entries_block:gmatch("lua_pushcfunction%(L,%s*([%w_\\]+)%)") do
            registered[symbol] = true
        end
    end
    return defined, registered
end

local function clean_test_artifacts()
    for _, suffix in ipairs({ ".c", ".o", ".so", ".dll", ".def", ".dll.def",
                             ".a", ".ffi.h", ".titan.h", ".priv.h" }) do
        remove_tree("test" .. suffix)
    end
    remove_tree("test.so.dSYM")
end

describe("P2-1 wrapper compaction and sealed locals", function()
    after_each(clean_test_artifacts)
    it("omits unused local wrappers, keeps demanded ones, updates external_symbols, and regenerates idempotently", function()
        local source = [[
            local function unused_helper(x: integer): integer
                return x + 1
            end

            local function used_as_value(x: integer): integer
                return x * 2
            end

            local function lambda_captured_value(x: integer): integer
                return x * 3
            end

            local record Hidden
                v: integer
            end

            local function Hidden.unused_ctor(n: integer): Hidden
                return Hidden.new(n)
            end

            local function Hidden.aliased_ctor(n: integer): Hidden
                return Hidden.new(n)
            end

            local function Hidden:unused_m(d: integer): integer
                return self.v + d
            end

            local function Hidden:bound_m(d: integer): integer
                return self.v + d
            end

            local type HiddenAlias = Hidden

            local union LocalChoice
                Empty()
                Val(integer)
            end

            function entry(n: integer): integer
                local direct = unused_helper(n)
                local h = Hidden.unused_ctor(direct)
                local m = h:unused_m(1)
                local f: function(integer): integer = used_as_value
                local ctor: function(integer): Hidden = HiddenAlias.aliased_ctor
                local bm: function(integer): integer = h:bound_m
                local u = LocalChoice.Empty()
                local maker = function(k: integer): integer
                    local g: function(integer): integer = lambda_captured_value
                    return g(k)
                end
                local c = ctor(m)
                local uv = 0
                case u
                when Empty() then uv = 1
                when Val(x) then uv = x
                end
                return f(c.v) + bm(2) + maker(3) + uv
            end
        ]]

        -- Fresh baselines for open and sealed modes.
        local ok_o, err_o, ast_fresh_open = h.run_checker(source)
        assert.is_true(ok_o, err_o)
        local fresh_open = coder.generate("test", ast_fresh_open, {}, driver.TITAN_ABI_VERSION, true, {
            target = "browser",
            seal_locals = false,
        })
        local ok_s, err_s, ast_fresh_sealed = h.run_checker(source)
        assert.is_true(ok_s, err_s)
        local fresh_sealed = coder.generate("test", ast_fresh_sealed, {}, driver.TITAN_ABI_VERSION, true, {
            target = "browser",
            seal_locals = true,
        })

        -- Repeated open -> sealed -> open generation on the SAME lambda-containing
        -- AST must match fresh open/sealed output byte-for-byte (including
        -- lambda registration, nested local demand, and Decl slot allocation).
        local ok_r, err_r, ast_reuse = h.run_checker(source)
        assert.is_true(ok_r, err_r)
        local open1 = coder.generate("test", ast_reuse, {}, driver.TITAN_ABI_VERSION, true, {
            target = "browser",
            seal_locals = false,
        })
        local sealed = coder.generate("test", ast_reuse, {}, driver.TITAN_ABI_VERSION, true, {
            target = "browser",
            seal_locals = true,
        })
        local open2 = coder.generate("test", ast_reuse, {}, driver.TITAN_ABI_VERSION, true, {
            target = "browser",
            seal_locals = false,
        })
        assert.equal(fresh_open.parts[1].code, open1.parts[1].code)
        assert.equal(fresh_sealed.parts[1].code, sealed.parts[1].code)
        assert.equal(fresh_open.parts[1].code, open2.parts[1].code)
        assert.same(fresh_open.external_symbols, open1.external_symbols)
        assert.same(fresh_sealed.external_symbols, sealed.external_symbols)
        assert.same(fresh_open.external_symbols, open2.external_symbols)

        local c = sealed.parts[1].code

        -- Unreferenced local callables keep native functions but drop wrappers.
        assert.truthy(c:find("unused_helper_titan(", 1, true))
        assert.is_nil(c:find("unused_helper_titanentry_lua", 1, true))
        assert.is_nil(c:find("unused_helper_titanentry_strict", 1, true))

        assert.is_nil(c:find("unused_ctor_titanentry_luastatic", 1, true))
        assert.is_nil(c:find("unused_ctor_titanentry_strictstatic", 1, true))
        assert.is_nil(c:find("Hidden_\\u2131_new_titanentry_luastatic", 1, true))
        assert.is_nil(c:find("LocalChoice_\\u2131_Empty_titanentry_luastatic", 1, true))
        assert.is_nil(c:find("LocalChoice_\\u2131_Val_titanentry_luastatic", 1, true))

        assert.is_nil(c:find("unused_m_titanentry_luamethod", 1, true))
        assert.is_nil(c:find("unused_m_boundmethod", 1, true))
        assert.is_nil(c:find("unused_m_titanentry_boundlua", 1, true))
        assert.is_nil(c:find("unused_m_titanentry_boundstrict", 1, true))

        -- Demanded local callables (direct value, via lambda, via type alias, bound method) keep wrappers.
        assert.truthy(c:find("used_as_value_titanentry_lua", 1, true))
        assert.truthy(c:find("used_as_value_titanentry_strict", 1, true))
        assert.truthy(c:find("lambda_captured_value_titanentry_lua", 1, true))
        assert.truthy(c:find("lambda_captured_value_titanentry_strict", 1, true))
        assert.truthy(c:find("aliased_ctor_titanentry_luastatic", 1, true))
        assert.truthy(c:find("aliased_ctor_titanentry_strictstatic", 1, true))
        assert.truthy(c:find("bound_m_titanentry_luamethod", 1, true))
        assert.truthy(c:find("bound_m_boundmethod", 1, true))
        assert.truthy(c:find("bound_m_titanentry_boundlua", 1, true))
        assert.truthy(c:find("bound_m_titanentry_boundstrict", 1, true))

        -- Browser trace entry registration stays exact (defined == registered) on both modes.
        local defined, registered = trace_entries_defined_vs_registered(c)
        assert.same(defined, registered)
        local open_def, open_reg = trace_entries_defined_vs_registered(open2.parts[1].code)
        assert.same(open_def, open_reg)

        -- Sealed external_symbols drops all three unemitted local bound symbols
        -- (`_boundmethod`, `_titanentry_boundlua`, `_titanentry_boundstrict`) and
        -- retains all three demanded ones.
        local open_syms = symbol_set(open1.external_symbols)
        local sealed_syms = symbol_set(sealed.external_symbols)
        local function has_suffix(syms, needle)
            for sym in pairs(syms) do
                if sym:find(needle, 1, true) then return true end
            end
            return false
        end
        for _, suffix in ipairs({
            "unused_m_boundmethod",
            "unused_m_titanentry_boundlua",
            "unused_m_titanentry_boundstrict",
        }) do
            assert.is_true(has_suffix(open_syms, suffix), "open should include " .. suffix)
            assert.is_false(has_suffix(sealed_syms, suffix), "sealed should omit " .. suffix)
        end
        for _, suffix in ipairs({
            "bound_m_boundmethod",
            "bound_m_titanentry_boundlua",
            "bound_m_titanentry_boundstrict",
        }) do
            assert.is_true(has_suffix(open_syms, suffix), "open should include " .. suffix)
            assert.is_true(has_suffix(sealed_syms, suffix), "sealed should retain " .. suffix)
        end
        -- Part A runtime helpers are emitted and zero-arg wrapper omits padding.
        assert.truthy(c:find("titan_lua_entry_carrier(", 1, true))
        assert.truthy(c:find("titan_strict_entry_carrier(", 1, true))
        assert.truthy(c:find("titan_transfer_project_empty(", 1, true))
        assert.truthy(c:find("titan_transfer_restore_empty(", 1, true))
    end)

    it("evaluates StatForIn 5th-expression local callback under sealed closed-program build and handles incremental seal transitions", function()
        local work = temporary.name("_seal_locals")
        mkdir(work)
        local outdir = work .. "/out"
        local exe = work .. "/app" .. (platform.windows and ".exe" or "")
        local prefix = installed_prefix.active()
        local lua_exe = prefix .. "/bin/lua" .. (platform.windows and ".exe" or "")

        local function run_cmd(argv, cwd)
            local result = compiler_io.new_sync():run(argv, {
                cwd = cwd or work,
                env = {
                    TITAN_ROOT = prefix,
                    TITAN_RUNTIME_PREBUILT = "1",
                    TITAN_PROBE_CACHE_DISABLE = "1",
                    TITAN_PATH_0_6 = work .. ";" .. prefix .. "/lib/titan/0.6;;",
                    TITAN_EXTRA_CFLAGS = "-O0 -fno-lto",
                    TITAN_EXTRA_LDFLAGS = "-fno-lto",
                    PATH = prefix .. "/bin" .. (platform.windows and ";" or ":") .. (os.getenv("PATH") or ""),
                },
            })
            local output = (result.output or result.diagnostic or ""):gsub("\r\n", "\n")
            return result.started and result.ok, output
        end

        local function titanc_cmd(...)
            local argv = {
                lua_exe, "-E", "-e",
                string.format("package.path = %q .. package.path; package.cpath = %q .. package.cpath",
                    REPOSITORY .. "/?.lua;" .. REPOSITORY .. "/?/init.lua;",
                    REPOSITORY .. "/titan-runtime/bootstrap/?" .. SHARED_SUFFIX .. ";"),
                REPOSITORY .. "/titanc", "--tree", work,
            }
            for _, arg in ipairs({ ... }) do argv[#argv + 1] = arg end
            return run_cmd(argv)
        end

        local ok_all, err_all = pcall(function()
            write_file(work .. "/dep.titan", [[
                local function secret(x: integer): integer
                    return x + 100
                end

                local record Hidden
                    v: integer
                end

                local function Hidden:bump(d: integer): integer
                    self.v = self.v + d
                    return self.v
                end

                function pub(x: integer): integer
                    local h = Hidden.new(secret(x))
                    return h:bump(5)
                end
            ]])

            write_file(work .. "/main.titan", [[
                local dep = import "dep"

                local type IntFn = function(integer): integer
                local saved: {IntFn} = {}

                local function register_cb(f: IntFn): integer
                    saved[1] = f
                    return 0
                end

                local function fifth_helper(x: integer): integer
                    return x * 10
                end

                local function empty_iter(_state: value, _ctrl: value): (integer?, integer?)
                    return nil, nil
                end

                local function zero_arg(): integer
                    return 7
                end

                function main(args: {string}): integer
                    for k, v in empty_iter, nil, nil, nil, register_cb(fifth_helper) do
                        return k + v
                    end
                    if #saved ~= 1 then return 1 end
                    local cb = saved[1]
                    local r = cb(4) + dep.pub(1) + zero_arg()
                    -- Expect 40 + 106 + 7 = 153
                    if r ~= 153 then return 2 end
                    return 0
                end
            ]])

            -- 1. Non-incremental closed program build: both dep and main are sealed,
            -- and the StatForIn 5th-expression local callback still executes.
            local ok, out = titanc_cmd("-o", outdir, "--exe", exe, "main")
            assert.is_true(ok, out)
            local run_ok, run_out = run_cmd({ exe })
            assert.is_true(run_ok, run_out)

            local dep_meta = assert(objectmetadata.read(read_file(outdir .. "/dep.o"), outdir .. "/dep.o"))
            assert.is_true(dep_meta.object_metadata.certificate.codegen.seal_locals)
            local dep_syms = symbol_set(dep_meta.object_metadata.external_symbols)
            for sym in pairs(dep_syms) do
                assert.is_nil(sym:find("bump_boundmethod", 1, true), "sealed dep.o should omit unused local bound symbol: " .. sym)
                assert.is_nil(sym:find("bump_titanentry_boundlua", 1, true), "sealed dep.o should omit unused local bound symbol: " .. sym)
                assert.is_nil(sym:find("bump_titanentry_boundstrict", 1, true), "sealed dep.o should omit unused local bound symbol: " .. sym)
            end

            -- 2. Subsequent --incremental build detects sealed objects from the
            -- non-incremental build, misses on codegen-options seal_locals, and
            -- writes shareable open objects.
            local ok2, out2 = titanc_cmd("-v", "--incremental", "-o", outdir, "--exe", exe, "main")
            assert.is_true(ok2, out2)
            assert.truthy(out2:find("Titan object miss dep: codegen-options seal_locals", 1, true), out2)
            assert.truthy(out2:find("Titan object miss main: codegen-options seal_locals", 1, true), out2)
            local dep_meta2 = assert(objectmetadata.read(read_file(outdir .. "/dep.o"), outdir .. "/dep.o"))
            assert.is_false(dep_meta2.object_metadata.certificate.codegen.seal_locals)

            -- 3. Repeated --incremental build hits both objects.
            local ok3, out3 = titanc_cmd("-v", "--incremental", "-o", outdir, "--exe", exe, "main")
            assert.is_true(ok3, out3)
            assert.truthy(out3:find("Titan object hit dep:", 1, true), out3)
            assert.truthy(out3:find("Titan object hit main:", 1, true), out3)

            -- 4. Switching main to white-box `import "dep.titan"` under --incremental
            -- reuses open dep.o as a hit and reaches dep's local callables.
            write_file(work .. "/main.titan", [[
                local dep = import "dep.titan"

                function main(args: {string}): integer
                    local f: function(integer): integer = dep.secret
                    local ctor: function(integer): dep.Hidden = dep.Hidden.new
                    local h = ctor(f(2))
                    local bm: function(integer): integer = h:bump
                    if bm(8) ~= 110 then return 3 end
                    return 0
                end
            ]])
            local ok4, out4 = titanc_cmd("-v", "--incremental", "-o", outdir, "--exe", exe, "main")
            assert.is_true(ok4, out4)
            assert.truthy(out4:find("Titan object hit dep:", 1, true), out4)
            local run_ok4, run_out4 = run_cmd({ exe })
            assert.is_true(run_ok4, run_out4)

            -- 5. Non-incremental closed program with `import "dep.titan"` keeps dep
            -- unsealed (`seal_locals = false`) while sealing main (`seal_locals = true`).
            local ok5, out5 = titanc_cmd("-o", outdir, "--exe", exe, "main")
            assert.is_true(ok5, out5)
            local dep_meta5 = assert(objectmetadata.read(read_file(outdir .. "/dep.o"), outdir .. "/dep.o"))
            local main_meta5 = assert(objectmetadata.read(read_file(outdir .. "/main.o"), outdir .. "/main.o"))
            assert.is_false(dep_meta5.object_metadata.certificate.codegen.seal_locals)
            assert.is_true(main_meta5.object_metadata.certificate.codegen.seal_locals)
            local run_ok5, run_out5 = run_cmd({ exe })
            assert.is_true(run_ok5, run_out5)
        end)
        remove_tree(work)
        assert.is_true(ok_all, err_all)
    end)

    it("enforces strict and adapter carrier validation before tag load, padding, and nominal diagnostics", function()
        local source = [[
            record Empty
            end

            record Alpha
                x: integer
            end

            record Beta
                y: integer
            end

            function make_empty(): Empty
                return Empty.new()
            end

            function make_alpha(): Alpha
                return Alpha.new(1)
            end

            function make_beta(): Beta
                return Beta.new(2)
            end

            function expect_alpha(v: value): Alpha
                return v as Alpha
            end

            function zero_fn(): integer
                return 19
            end

            function two_opt(a: integer?, b: integer?): integer
                return (a or 10) + (b or 20)
            end

            function make_source_lambda(offset: integer): function(integer): integer
                return function(x: integer): integer
                    return x + offset
                end
            end

            function make_other_lambda(): function(string): string
                return function(s: string): string
                    return s
                end
            end

            function make_adapted_lambda(offset: integer): function(value): value
                local f: function(integer): integer = function(x: integer): integer
                    return x + offset
                end
                local a: function(value): value = f
                return a
            end
        ]]

        h.run_coder(source, [[
            -- 0-arg and under-supplied Lua calls (arg padding helper).
            assert(test.zero_fn() == 19)
            assert(test.zero_fn("surplus", 123) == 19)
            assert(test.two_opt() == 30)
            assert(test.two_opt(5) == 25)
            assert(test.two_opt(5, 6) == 11)

            -- Nominal mismatch diagnostics via titan_found_type_name.
            local ok, err = pcall(test.expect_alpha, test.make_beta())
            assert(not ok and err:find("expected test.Alpha but found test.Beta", 1, true), err)
            ok, err = pcall(test.expect_alpha, 42)
            assert(not ok and err:find("expected test.Alpha but found number", 1, true), err)
            local f = assert(io.tmpfile())
            ok, err = pcall(test.expect_alpha, f)
            f:close()
            assert(not ok and err:find("expected test.Alpha but found userdata", 1, true), err)
            local bare_ud = test.make_empty()
            debug.setmetatable(bare_ud, nil)
            ok, err = pcall(test.expect_alpha, bare_ud)
            assert(not ok and err:find("expected test.Alpha but found userdata", 1, true), err)

            -- Strict entry carrier checks: malformed carrier, wrong closure,
            -- undersized module userdata (Empty has len == 0 < sizeof(native_data)),
            -- and mistagged function type tag.
            local src = test.make_source_lambda(3)
            local other = test.make_other_lambda()
            local _, strict = debug.getupvalue(src, 6)
            assert(type(strict) == "function")
            assert(strict(src, 7) == 10)

            ok, err = pcall(strict)
            assert(not ok and err:find("invalid Titan strict-call carrier", 1, true), err)
            ok, err = pcall(strict, 123)
            assert(not ok and err:find("invalid Titan strict-call carrier", 1, true), err)
            ok, err = pcall(strict, other)
            assert(not ok and err:find("invalid Titan strict-call closure", 1, true), err)

            local undersized = test.make_source_lambda(4)
            debug.setupvalue(undersized, 1, test.make_empty())
            ok, err = pcall(strict, undersized, 7)
            assert(not ok and err:find("mistagged Titan strict-call closure", 1, true), err)

            local mistagged = test.make_source_lambda(5)
            local _, other_tag = debug.getupvalue(other, 2)
            debug.setupvalue(mistagged, 2, other_tag)
            ok, err = pcall(strict, mistagged, 7)
            assert(not ok and err:find("mistagged Titan strict-call closure", 1, true), err)

            -- Strict adapter relay checks: malformed carrier, wrong wrapper,
            -- undersized module userdata, and mistagged target tag.
            local adapted = test.make_adapted_lambda(8)
            local _, relay = debug.getupvalue(adapted, 7)
            assert(type(relay) == "function")
            assert(relay(adapted, 9) == 17)

            ok, err = pcall(relay)
            assert(not ok and err:find("invalid callable strict-relay carrier", 1, true), err)
            ok, err = pcall(relay, "bad")
            assert(not ok and err:find("invalid callable strict-relay carrier", 1, true), err)
            ok, err = pcall(relay, src)
            assert(not ok and err:find("invalid callable strict-relay wrapper", 1, true), err)

            local bad_mod_adapter = test.make_adapted_lambda(9)
            debug.setupvalue(bad_mod_adapter, 1, test.make_empty())
            ok, err = pcall(relay, bad_mod_adapter, 1)
            assert(not ok and err:find("invalid callable strict-relay wrapper", 1, true), err)

            local bad_tag_adapter = test.make_adapted_lambda(10)
            debug.setupvalue(bad_tag_adapter, 2, other_tag)
            ok, err = pcall(relay, bad_tag_adapter, 1)
            assert(not ok and err:find("invalid callable strict-relay wrapper", 1, true), err)
        ]])
    end)
end)
