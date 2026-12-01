local h = require "spec.support.helpers"
local temporary = require "spec.support.temporary"

describe("generated nominal codecs", function()
    after_each(function()
        for _, suffix in ipairs({ ".c", ".o", ".so", ".a" }) do
            os.remove("test" .. suffix)
        end
    end)

    it("publishes codecs for public hook-free nominals with encodable fields", function()
        local c = h.compile_and_read_c([[
            record Point
                x: integer
                ratio: float
                flag: boolean?
                label: string?
            end
            union Shape
                dot(Point)
                none()
            end
            record Chain
                name: string
                next: Chain?
            end
            record Dynamic
                item: value
            end
            record Mapped
                index: {string: integer}
            end
            record Listed
                items: {integer}
            end
            record UsesListed
                inner: Listed
            end
            local record Hidden
                x: integer
            end
            record Private
                x: integer
                local y: integer
            end
            record Hooked
                x: integer
            end
            function Hooked:to_transfer_payload(): string
                return ""
            end
            function Hooked.from_transfer_payload(payload: string): Hooked
                return Hooked(#payload)
            end
        ]])
        local _, tables = c:gsub("TITAN_MODULE_PRIVATE const TitanTransferCodec ", "")
        assert.equal(1, tables)
        for _, name in ipairs({ "test.Point", "test.Chain", "test.Listed",
                                "test.UsesListed", "test.Dynamic" }) do
            assert.truthy(c:find('{ "' .. name .. '", 0,', 1, true), name)
        end
        assert.truthy(c:find('{ "test.Shape", 1,', 1, true))
        for _, name in ipairs({ "test.Mapped", "test.Hidden", "test.Private",
                                "test.Hooked" }) do
            assert.is_nil(c:find('{ "' .. name .. '", 0,', 1, true), name)
        end
        local _, bindings = c:gsub("lua_rawsetp%(L, %-2, TITAN_MT_CODEC%);", "")
        assert.equal(6, bindings)
        -- `value` fields dispatch on the run-time tag.
        assert.truthy(c:find("titan_codec_put_value(L, _st", 1, true))
        assert.truthy(c:find("titan_codec_get_value(L, _st", 1, true))
        -- Nested nominals dispatch at run time; Arrays use the reflective field
        -- codec through the fixed handoff entry, never a decline.
        assert.truthy(c:find("titan_codec_put_nominal(L, _st", 1, true))
        assert.truthy(c:find("titan_codec_get_nominal(L, _st", 1, true))
        assert.truthy(c:find("TITAN_CODEC_ENCODE_FIELD", 1, true))
        assert.truthy(c:find("titan_codec_decode_field(L, _st", 1, true))
        assert.is_nil(c:find("luaL_error(L, \"protobuf", 1, true))
    end)

    it("emits no codec table or binding without eligible nominals", function()
        local c = h.compile_and_read_c([[
            function answer(): integer
                return 42
            end
        ]])
        assert.is_nil(c:find("TITAN_MODULE_PRIVATE const TitanTransferCodec ", 1, true))
        assert.is_nil(c:find("TITAN_MT_CODEC", 1, true))
    end)

    -- Eligibility is per nominal: a nested nominal without a codec is handed to
    -- the reflective field codec at run time, so recursive groups never depend
    -- on declaration order.
    -- Codec table entries only; nested-field dispatch arguments also name
    -- nominals that have no codec of their own.
    local function has_codec(c, name)
        return c:find('{ "' .. name .. '", 0,', 1, true) ~= nil
            or c:find('{ "' .. name .. '", 1,', 1, true) ~= nil
    end

    local function check_recursive_group(source, ineligible, eligible)
        local c = h.compile_and_read_c(source)
        for _, name in ipairs(ineligible) do
            assert.is_false(has_codec(c, name), name)
        end
        for _, name in ipairs(eligible) do
            assert.is_true(has_codec(c, name), name)
        end
    end

    it("resolves a recursive record group independently of declaration order", function()
        local tree = [[
            record Tree
                root: Leaf
                tags: {string}
                index: {string: integer}
            end
        ]]
        local leaf = [[
            record Leaf
                owner: Tree?
            end
        ]]
        local plain = [[
            record Plain
                next: Plain?
                label: string
            end
        ]]
        check_recursive_group(tree .. leaf .. plain,
            { "test.Tree" }, { "test.Leaf", "test.Plain" })
        check_recursive_group(leaf .. tree .. plain,
            { "test.Tree" }, { "test.Leaf", "test.Plain" })
    end)

    it("resolves a recursive union group independently of declaration order", function()
        local expr = [[
            union Expr
                lit(Literal)
                list({Expr})
            end
        ]]
        local literal = [[
            record Literal
                parent: Expr?
                text: string
                callback: (function (): ())?
            end
        ]]
        check_recursive_group(expr .. literal,
            { "test.Literal" }, { "test.Expr" })
        check_recursive_group(literal .. expr,
            { "test.Literal" }, { "test.Expr" })
    end)

    -- A frame holds at most 64 directory entries: record fields, or one
    -- union selector plus the largest variant's parts.
    it("bounds record fields and selected union parts by the decoder budget", function()
        local function fields(count, prefix)
            local lines = {}
            for index = 1, count do
                lines[index] = prefix .. index .. ": integer"
            end
            return table.concat(lines, "\n")
        end
        local function parts(count)
            local list = {}
            for index = 1, count do list[index] = "p" .. index .. ": integer" end
            return table.concat(list, ", ")
        end
        local c = h.compile_and_read_c(
            "record Fits\n" .. fields(64, "f") .. "\nend\n"
            .. "record Wider\n" .. fields(65, "f") .. "\nend\n"
            .. "union FitsUnion\n  only(" .. parts(63) .. ")\nend\n"
            .. "union WiderUnion\n  only(" .. parts(64) .. ")\nend\n")
        assert.is_true(has_codec(c, "test.Fits"))
        assert.is_true(has_codec(c, "test.FitsUnion"))
        assert.is_false(has_codec(c, "test.Wider"))
        assert.is_false(has_codec(c, "test.WiderUnion"))
    end)

    it("keeps wide unions generated with one selector and a shared parts directory", function()
        local variants = {}
        for index = 1, 65 do
            variants[index] = "v" .. index .. "(integer)"
        end
        local c = h.compile_and_read_c(
            "union WideUnion\n" .. table.concat(variants, "\n") .. "\nend\n")
        assert.is_true(has_codec(c, "test.WideUnion"))
        assert.truthy(c:find("TitanCodecField _variant;", 1, true))
        assert.truthy(c:find("TitanCodecField _parts[1];", 1, true))
        assert.truthy(c:find("L, _data, _length, 65, &_variant);", 1, true))
        assert.is_nil(c:find("TitanCodecField _variants[", 1, true))
        local _, directories = c:gsub("TitanCodecField _parts%[", "")
        assert.equal(1, directories)
    end)

    it("polls after publishing decoded strings in records, unions and values", function()
        local c = h.compile_and_read_c([[
            record Text
                required: string
                optional: string?
            end
            union Choice
                text(string)
                empty()
            end
        ]])
        local _, polls = c:gsub(
            "TString %*_text = titan_codec_get_string%b()%s*;%s*"
            .. "setsvalue%b()%s*;%s*luaC_barrierback%b()%s*;%s*luaC_checkGC%(L%);",
            "")
        assert.equal(3, polls)
        local file = assert(io.open("titan-runtime/transfer.h"))
        local header = file:read("a")
        file:close()
        assert.truthy(header:match(
            "TString %*text = titan_codec_get_string%b()%s*;%s*"
            .. "setsvalue2s%b()%s*;%s*L%-%>top%.p%+%+;%s*luaC_checkGC%(L%);"))
    end)

    -- transfer.h calls codec_handoff's native entry directly after checking
    -- the closure's function-type tag. Both spellings there must be exactly
    -- the compiler's for `function (value, value, value, value): (value)`.
    it("pins the handoff entry to the compiler's function type and native signature", function()
        local types = require "titan-compiler.types"
        require "titan-compiler.coder"
        local core = require "titan-compiler.coder.core"
        local file = assert(io.open("titan-runtime/transfer.h"))
        local header = file:read("a")
        file:close()
        local value = types.Value()
        local ftype = types.Function({ value, value, value, value }, { value }, false,
            nil, nil)
        local tag = header:match('#define TITAN_CODEC_HANDOFF_TYPE%s*\\%s*"([^"]*)"')
        assert.equal(types.serialize_semantic(ftype), tag)
        local typedef = header:match("typedef (TValue %(%*TitanCodecHandoffEntry%)%b())")
        local function squeeze(text) return (text:gsub("%s+", "")) end
        assert.equal(squeeze(core.function_sig("TitanCodecHandoffEntry", ftype, true)),
            squeeze(assert(typedef)))
    end)

    it("emits fast paths for scalar arrays, owned primitive arrays, and fixed primitive C arrays", function()
        local header = temporary.name(".h")
        local f = assert(io.open(header, "w"))
        assert(f:write("#include <stdint.h>\ntypedef int32_t fast_i32_4[4];\n"))
        assert(f:close())
        local ok, err = pcall(function()
            local c = h.compile_and_read_c([[
                foreign import "]] .. header .. [["
                record FastBatch
                    nums: {integer}
                    maybe_nums: const? {float}
                    raw: owned int64_t[]
                    fixed: foreign fast_i32_4
                end
            ]])
            assert.is_true(has_codec(c, "test.FastBatch"))
            assert.truthy(c:find("titan_codec_try_put_packed_array_field", 1, true))
            assert.truthy(c:find("titan_codec_try_get_packed_array", 1, true))
            assert.truthy(c:find("titan_codec_put_owned_c_field", 1, true))
            assert.truthy(c:find("titan_codec_decode_owned_c_data", 1, true))
            assert.truthy(c:find("titan_codec_put_c_array_field", 1, true))
            assert.truthy(c:find("titan_codec_try_get_packed_c_array", 1, true))
            assert.truthy(c:find("_fast_done_1", 1, true))
            assert.truthy(c:find("TITAN_MT_PAYLOAD", 1, true))
            assert.truthy(c:find("TITAN_MT_MOD", 1, true))
        end)
        os.remove(header)
        assert.truthy(ok, err)
    end)

    it("emits TITAN_MT_PAYLOAD only for counted owned primitive arrays, never owned *void", function()
        local c = h.compile_and_read_c([[
            record OnlyOpaque
                p: owned *int
            end
            function touch(): owned *int
                return foreign int.new()
            end
        ]])
        assert.is_nil(c:find("TITAN_MT_PAYLOAD", 1, true))
        assert.truthy(c:find("TITAN_MT_MOD", 1, true))
    end)

    it("preserves fast-path decoded arrays and owned arrays across GC during later field hooks", function()
        local header = temporary.name(".h")
        local f = assert(io.open(header, "w"))
        assert(f:write("#include <stdint.h>\ntypedef int32_t gc_i32_4[4];\n"))
        assert(f:close())
        local run_ok, run_err = pcall(function()
            h.compile_and_read_c([[
                foreign import "lua.h"
                foreign import "]] .. header .. [["

                record GcHook
                    local const tag: string
                end

                function GcHook.new(tag: string): GcHook
                    return { tag = tag }
                end

                function GcHook:to_transfer_payload(): string
                    ffi.lua_gc(L, ffi.LUA_GCCOLLECT)
                    return self.tag
                end

                function GcHook.from_transfer_payload(payload: string): GcHook
                    -- Force full GC while earlier fast-path decoded fields
                    -- (_fast_arr, _fast_owned) and _scratch slots are live!
                    local junk: {string} = {}
                    for i = 1, 200 do junk[i] = payload .. ":" .. i end
                    ffi.lua_gc(L, ffi.LUA_GCCOLLECT)
                    ffi.lua_gc(L, ffi.LUA_GCCOLLECT)
                    return GcHook(payload)
                end

                record MixedGcStress
                    const ints: {integer}
                    const raw: owned int64_t[]
                    const fixed: foreign gc_i32_4
                    const hook: GcHook
                    const tail: {float}
                end

                function make_stress(): MixedGcStress
                    const ints: {integer} = {}
                    for i = 1, 256 do ints[i] = i * 3 - 500 end
                    const raw: owned int64_t[] = foreign int64_t.new_array(256)
                    for i = 0, 255 do raw[i] = (i as integer) * 100000 - 1234567 end
                    local fixed = foreign int32_t.new_array(4)
                    fixed[0] = -11; fixed[1] = 22; fixed[2] = -33; fixed[3] = 44
                    const tail: {float} = {1.5, -0.0, 42.25}
                    return MixedGcStress(ints, raw, fixed, GcHook("gc-live"), tail)
                end

                function check_stress(dec: MixedGcStress): boolean
                    if #dec.ints ~= 256 or dec.ints[1] ~= -497 or dec.ints[256] ~= 268 then
                        return false
                    end
                    if #dec.raw ~= 256 or (dec.raw[0] as integer) ~= -1234567
                        or (dec.raw[255] as integer) ~= 24265433 then
                        return false
                    end
                    if (dec.fixed[0] as integer) ~= -11 or (dec.fixed[3] as integer) ~= 44 then
                        return false
                    end
                    if #dec.tail ~= 3 or (1.0 / dec.tail[2]) >= 0.0 or dec.tail[3] ~= 42.25 then
                        return false
                    end
                    return true
                end
            ]])
            local ok, err = h.call("test", [[
                local protobuf = require "titan.protobuf"
                local reflect = require "titan.reflect"
                local orig = test.make_stress()
                local target = reflect.Type.is_named(reflect.NamedType("test.MixedGcStress"))
                for _ = 1, 8 do
                    local wire = protobuf.serialize(orig)
                    collectgarbage("collect")
                    local dec = protobuf.deserialize(wire, target)
                    collectgarbage("collect")
                    assert(test.check_stress(dec) == true)
                end
            ]])
            assert.truthy(ok, err)
        end)
        os.remove(header)
        assert.truthy(run_ok, run_err)
    end)

    it("reuses nominal_codec fast paths safely when a hole falls back to reflective store", function()
        h.compile_and_read_c([[
            foreign import "stdint.h"

            record FastThenHole
                const fast_ints: {integer}
                const holed_ints: {integer}
                const fast_owned: owned int64_t[]
            end

            function make_mixed(): FastThenHole
                const holed: {integer} = {10}
                holed[4] = 40
                const raw: owned int64_t[] = foreign int64_t.new_array(3)
                raw[0] = 7; raw[1] = -8; raw[2] = 9
                return FastThenHole({1, 2, 3}, holed, raw)
            end

            function check_mixed(dec: FastThenHole): boolean
                return #dec.fast_ints == 3 and dec.fast_ints[3] == 3
                    and #dec.holed_ints == 4 and dec.holed_ints[1] == 10
                    and dec.holed_ints[2] == nil and dec.holed_ints[4] == 40
                    and #dec.fast_owned == 3 and (dec.fast_owned[1] as integer) == -8
            end
        ]])
        local ok, err = h.call("test", [[
            local protobuf = require "titan.protobuf"
            local reflect = require "titan.reflect"
            local orig = test.make_mixed()
            local target = reflect.Type.is_named(reflect.NamedType("test.FastThenHole"))
            local wire = protobuf.serialize(orig)
            collectgarbage("collect")
            local dec = protobuf.deserialize(wire, target)
            collectgarbage("collect")
            assert(test.check_mixed(dec) == true)
        ]])
        assert.truthy(ok, err)
    end)
end)
