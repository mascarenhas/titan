require "titan-compiler.coder.core"
local h = require "spec.support.helpers"
local compiler_io = require "titan-compiler.io"
local driver = require "titan-compiler.driver"
local platform = require "titan-compiler.platform"
local lfs = require "lfs"
local temporary = require "spec.support.temporary"
local ffiheaders = require "titan-compiler.ffiheaders"
local types = require "titan-compiler.types"
local fixtures = require "spec.fixtures.target_selection.support"
local toolchain = require "spec.support.browser_toolchain"
local _, close_contexts, resolver_options =
    require("spec.support.resolver_contexts")(driver)

local HEADER = lfs.currentdir():gsub("\\", "/") .. "/spec/fixtures/ffi_065/macro_shadowed.h"
local IMPORT = 'foreign import "' .. HEADER .. '"\n'

local function read_file(path)
    local file = assert(io.open(path, "rb"))
    local contents = assert(file:read("*a"))
    assert(file:close())
    return contents
end

-- Compiles authored C that includes one generated header before anything
-- else, then uses it.
local function assert_compiles_alone(header, use)
    local caller = temporary.name(".c")
    local file = assert(io.open(caller, "wb"))
    assert(file:write('#include "' .. lfs.currentdir():gsub("\\", "/") .. "/" .. header:gsub("\\", "/") .. '"\n'
        .. use .. "\n"))
    assert(file:close())
    local argv = {}
    for word in driver.CC:gmatch("%S+") do argv[#argv + 1] = word end
    for _, word in ipairs({ "-fsyntax-only",
            "-Werror=implicit-function-declaration",
            "-Werror=incompatible-pointer-types", caller }) do
        argv[#argv + 1] = word
    end
    local result = compiler_io.new_sync():run(argv)
    os.remove(caller)
    assert.is_true(result.ok, result.output)
end

local MODULES = { "test", "shadowed_provider", "shadowed_consumer" }

local function cleanup()
    for _, name in ipairs(MODULES) do
        for _, suffix in ipairs({ ".c", ".o", ".so", ".dll", ".a", ".titan.h", ".ffi.h" }) do
            os.remove(name .. suffix)
        end
        os.execute("rm -rf " .. name .. ".so.dSYM")
    end
end

describe("C type names shadowed by function-like macros", function()
    after_each(cleanup)

    it("calls a function value that returns the shadowed typedef", function()
        h.run_coder(IMPORT .. [[
            local function make(width: integer, height: integer): foreign cui_box
                return ffi.cui_box_make(width, height)
            end

            function area(): integer
                local maker = make
                local box = maker(3, 4)
                return box.width * box.height
            end
        ]], [[
            assert(test.area() == 12)
        ]])
        local csrc = read_file("test.c")
        assert.truthy(csrc:find("typedef __typeof__(cui_box) (*_vc_fp_t_1)(lua_State *L",
            1, true), csrc:match("[^\n]*_vc_fp_t_1[^\n]*"))
    end)

    it("declares a pointer to an array of the shadowed typedef", function()
        h.run_coder(IMPORT .. [[
            function last(): integer
                local grid = ffi.cui_box_grid_make()
                local rows = grid.rows
                return rows[0][1].width * rows[0][1].height
            end
        ]], [[
            assert(test.last() == 12)
        ]])
        assert.truthy(read_file("test.c"):find("__typeof__(cui_box) (*", 1, true))
    end)

    it("declares and reparses a foreign callback alias over the shadowed typedef",
    function()
        h.run_coder(IMPORT .. [[
            foreign type BoxCallback = function (int, int): cui_box
            foreign type StatCallback = function (int): shadow_stat

            local foreign function call(maker: BoxCallback, width: int, height: int): int
                local box: cui_box = maker(width, height)
                return box.width * box.height
            end

            local foreign function call_inline(
                maker: function (int, int): cui_box, width: int, height: int): int
                local box: cui_box = maker(width, height)
                return box.width + box.height
            end

            foreign function pick(doubled: int): function (int, int): cui_box
                return ffi.cui_box_pick(doubled)
            end

            foreign function make(width: int, height: int): cui_box
                return ffi.cui_box_make(width, height)
            end

            function run(): integer
                local plain: foreign BoxCallback = ffi.cui_box_pick(0)
                local doubled: foreign BoxCallback = pick(1)
                local applied = ffi.cui_box_apply(doubled, 1, 2)
                local status: foreign StatCallback = ffi.shadow_stat_make
                local made = make(5, 6)
                return call(plain, 3, 4) + call_inline(doubled, 3, 4)
                    + applied.width * applied.height + status(7).size
                    + ffi.cui_box_area(2, 5) + ffi.shadow_stat_size(9)
                    + made.width * made.height
            end
        ]], [[
            assert(test.run() == 12 + 14 + 8 + 7 + 10 + 9 + 30, test.run())
        ]])
        local header = read_file("test.ffi.h")
        assert.truthy(header:find(
            "typedef __typeof__(cui_box) (*BoxCallback)(int, int);", 1, true), header)
        assert.truthy(header:find(
            "typedef __typeof__(struct shadow_stat) (*StatCallback)(int);", 1, true), header)
        local generated = read_file("test.titan.h")
        assert.truthy(generated:find("__typeof__(cui_box) (*", 1, true), generated)
        assert_compiles_alone("test.titan.h", [[
            int authored_caller(void) {
                cui_box box = cui_box_pick(1)(2, 3);
                return box.width;
            }
        ]])
        assert_compiles_alone("test.ffi.h", [[
            int authored_alias(BoxCallback callback) {
                cui_box box = callback(1, 2);
                return cui_box(.width = box.width);
            }
        ]])
    end)

    it("shares the aliases with a source importer through its generated header",
    function()
        local modules = {
            shadowed_provider = IMPORT .. [[
                foreign type BoxCallback = function (int, int): cui_box
                foreign type StatCallback = function (int): shadow_stat

                function choose(doubled: boolean): foreign BoxCallback
                    if doubled then return ffi.cui_box_pick(1) end
                    return ffi.cui_box_pick(0)
                end
            ]],
            shadowed_consumer = [[
                local provider = import "shadowed_provider.titan"

                local foreign function call(maker: BoxCallback): int
                    local box: cui_box = maker(3, 4)
                    return box.width * box.height
                end

                function run(): integer
                    local status: foreign StatCallback = ffi.shadow_stat_make
                    return call(provider.choose(true)) + call(provider.choose(false))
                        + status(5).size + ffi.cui_box_area(1, 1)
                end
            ]],
        }
        local ok, err = h.generate_modules(modules, "shadowed_consumer")
        assert.truthy(ok, err)
        ok, err = h.call("shadowed_consumer", [[
            assert(shadowed_consumer.run() == 48 + 12 + 5 + 1)
        ]])
        assert.truthy(ok, err)
    end)

    it("probes C operators whose operands return the shadowed typedef", function()
        h.run_coder(IMPORT .. [[
            function same(doubled: boolean): boolean
                local left: foreign function (int, int): cui_box = ffi.cui_box_pick(0)
                local right: foreign function (int, int): cui_box = ffi.cui_box_pick(1)
                if doubled then left = right end
                return left == right
            end
        ]], [[
            assert(test.same(true) == true)
            assert(test.same(false) == false)
        ]])
    end)
end)

describe("restored declaration plans over shadowed C type names", function()
    local loaders, previous_imported, previous_registry
    before_each(function()
        loaders = {}
        previous_imported, previous_registry = driver.imported, types.registry
        driver.imported, types.registry = {}, {}
    end)
    after_each(function()
        for _, loader in ipairs(loaders) do assert(driver.close_loader(loader)) end
        driver.imported, types.registry = previous_imported, previous_registry
        close_contexts()
    end)

    local function load_module(name, source, retained)
        local filename = "/tmp/titan-shadowed-plan-" .. name .. ".titan"
        local loader = driver.defaultloader({}, resolver_options({
            analysis_only = true, source_roots = { [name] = true },
            source_overrides = { [name] = {
                kind = "generated", main = filename, files = { filename },
                contents = { [filename] = source },
            } },
            cached_source_entries = retained,
        }))
        loaders[#loaders + 1] = loader
        local ok, result, errors = loader(name)
        assert.is_true(ok, result)
        assert.equal(0, #errors, table.concat(errors, "\n"))
        return driver.imported[name]
    end

    it("reparses a restored alias plan for a source importer without the provider AST",
    function()
        local provider = load_module("shadowed_plan", IMPORT .. [[
            foreign type BoxCallback = function (int, int): cui_box
            foreign type StatCallback = function (int): shadow_stat
        ]])
        local restored = assert(driver.decode_project_entry(
            assert(driver.encode_project_entry(provider))))
        assert.is_nil(restored.ast)
        local plan = restored.ffi_header_descriptor
        assert.same({
            "typedef __typeof__(cui_box) (*BoxCallback)(int, int);",
            "typedef __typeof__(struct shadow_stat) (*StatCallback)(int);",
        }, plan.typedef_declarations)
        assert.truthy(ffiheaders.validate_plan(plan))
        driver.imported, types.registry = {}, {}
        local consumer = load_module("shadowed_plan_consumer", [[
            local provider = import "shadowed_plan.titan"
            local foreign function call(maker: BoxCallback, status: StatCallback): int
                local box: cui_box = maker(3, 4)
                return box.width * box.height + status(2).size
            end
        ]], { shadowed_plan = restored })
        local dependency = consumer.ast._ffi_header.dependencies[1]
        assert.same(plan.typedef_declarations, dependency.typedef_declarations)
        assert.equal(plan.digest, dependency.digest)
        local members = consumer.ast._ffi_namespace._type.type_members
        assert.equal("Type.CTypedef", members.BoxCallback._tag)
        assert.equal("Type.CTypedef", members.StatCallback._tag)
    end)
end)

describe("shadowed C type names through titanc", function()
    local fixture
    after_each(function()
        local owned = fixture
        fixture = nil
        if owned then owned:close() end
    end)

    local function write_sources(scale)
        fixtures.write(fixture.source .. "/shadowed/provider.titan", IMPORT .. [[
            foreign type BoxCallback = function (int, int): cui_box

            function choose(doubled: boolean): foreign BoxCallback
                if doubled then return ffi.cui_box_pick(1) end
                return ffi.cui_box_pick(0)
            end

            local function make(width: integer, height: integer): foreign cui_box
                return ffi.cui_box_make(width, height)
            end

            function area(width: integer, height: integer): integer
                local maker = make
                local box = maker(width, height)
                return box.width * box.height
            end
        ]])
        fixtures.write(fixture.source .. "/shadowed/main.titan", [[
            local provider = import "shadowed.provider.titan"

            local foreign function call(maker: BoxCallback, scale: int): int
                local box: cui_box = maker(scale, 2)
                return box.width * box.height
            end

            function main(_args: {string}): integer
                local total: integer = call(provider.choose(true), ]] .. scale .. [[)
                    + call(provider.choose(false), ]] .. scale .. [[)
                    + provider.area(1, 2) + ffi.cui_box_area(1, 1)
                return total
            end
        ]])
    end

    local function exit_status(result)
        return result.status
    end

    it("builds split native parts and reuses the provider's declaration plan", function()
        fixture = fixtures.new()
        write_sources(1)
        local program = fixture.root .. "/shadowed_app" .. (platform.windows and ".exe" or "")
        local arguments = { "--incremental", "--c-parts", "4", "--no-uv-bootstrap", "-v",
            "--exe", program, "shadowed.main" }
        local built = fixture:compiled(arguments)
        assert.matches("Titan object miss shadowed.provider", built, 1, true)
        -- 1*2*4 + 1*2 + 2 + 1
        local ran = fixture:run({ program })
        assert.equal(13, exit_status(ran), ran.output)

        -- Only the importer changes: its module C environment is rebuilt
        -- from the provider's stored declaration plan.
        write_sources(3)
        local rebuilt = fixture:compiled(arguments)
        assert.matches("Titan object miss shadowed.main", rebuilt, 1, true)
        assert.matches("1 compiled, 1 up to date", rebuilt, 1, true)
        -- 3*2*4 + 3*2 + 2 + 1
        local ran2 = fixture:run({ program })
        assert.equal(33, exit_status(ran2), ran2.output)
    end)

    it("builds and runs the same modules for the browser target", function()
        local info, why = toolchain.require({ node = true, sdk = true })
        if not info then pending(why) return end
        fixture = fixtures.new()
        write_sources(1)
        fixture:compiled({ "--target", "browser", "--incremental", "--c-parts", "4",
            "--no-uv-bootstrap", "-v", "shadowed.main" },
            { TITAN_EXTRA_CFLAGS = "", TITAN_EXTRA_LDFLAGS = "" })
        local ran = fixture:run(toolchain.runner(info, "--engine", "node", "--grace", "0",
            fixture.output .. "/shadowed/main.mjs"))
        assert.equal(13, exit_status(ran), ran.output)
    end)
end)
