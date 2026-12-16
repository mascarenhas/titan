local assert = require "luassert"
local trace = require "titan-compiler.browsertrace"
local metadata = require "titan-compiler.staticmetadata"
local browserlink = require "titan-compiler.browserlink"
local compiler_io = require "titan-compiler.io"
local paths = require "titan-compiler.path"
local fixtures = require "spec.support.browser_fixtures"
local files = require "spec.fixtures.target_selection.support"
local temporary = require "spec.support.temporary"
local ID = string.rep("a", 64)
local HEADER = "\0asm\1\0\0\0"
local MAP = '{"version":3,"sources":["selected.browser.titan"],"names":["run"],"mappings":"AAAAA,E","x_other":{"keep":[null,true,false,1.25e+2]}}\n'
local function leb(value)
    local out = {}
    repeat
        local digit = value & 127; value = value >> 7
        out[#out + 1] = string.char(digit | (value > 0 and 128 or 0))
    until value == 0
    return table.concat(out)
end
local function text(value) return leb(#value) .. value end
local function section(id, value) return string.char(id) .. leb(#value) .. value end
local FUNCTIONS = section(3, "\2\0\0")
local CODE = section(10, "\2\2\0\11\3\0\1\11")
local function names(payload) return section(0, text("name") .. section(1, payload)) end
local function image(extra)
    return HEADER .. FUNCTIONS .. CODE .. (extra or "")
end
local alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"
local function vlq(value)
    value = value < 0 and -value * 2 + 1 or value * 2
    local out = {}
    repeat
        local digit = value & 31
        value = value >> 5
        if value > 0 then digit = digit | 32 end
        out[#out + 1] = alphabet:sub(digit + 1, digit + 1)
    until value == 0
    return table.concat(out)
end
local function rejected(wasm, map, fragment, id)
    local result, err = trace.rewrite(wasm, map, id or ID, "fixture.wasm.map")
    assert.is_nil(result)
    assert.is_string(err)
    assert.truthy(err:find(fragment, 1, true), err)
end

for _, backend in ipairs({ { label = "native C", enabled = true }, { label = "pure Lua", enabled = false } }) do
describe("browser final trace map (" .. backend.label .. ")", function()
    local previous_native
    before_each(function() previous_native = trace._set_native(backend.enabled) end)
    after_each(function() trace._set_native(previous_native) end)
    it("preserves the complete standard map and optional extensions while adding final body bounds", function()
        local wasm = image(names("\2\0" .. text("module_ℳ_run_titan") .. "\1" .. text('quoted"name')))
        local result = assert(trace.rewrite(wasm, MAP, ID))
        assert.equal(MAP:sub(1, -3), result:sub(1, #MAP - 2))
        local start = #HEADER + #FUNCTIONS + 4
        assert.truthy(result:find('"x_titan_image":"' .. ID .. '"', 1, true))
        assert.truthy(result:find('"x_titan_function_imports":0', 1, true))
        assert.truthy(result:find('"x_titan_function_ranges":[[' .. start .. ',' .. start + 2 .. '],[' .. start + 3 .. ',' .. start + 6 .. ']]', 1, true))
        assert.truthy(result:find('"x_titan_function_names":["module_ℳ_run_titan","quoted\\u0022name"]', 1, true))
        rejected(wasm, result, "already contains x_titan_image")
    end)

    it("counts only function imports, indexes names imports-first and records import signatures", function()
        local types = section(1, "\2\96\0\0\96\2\127\126\1\124")
        local imports = section(2, "\6" .. text("env") .. text("left") .. "\0\1" ..
            text("env") .. text("memory") .. "\2\1\1\2" ..
            text("env") .. text("table") .. "\1\112\0\1" ..
            text("env") .. text("global") .. "\3\127\0" ..
            text("env") .. text("tag") .. "\4\0\0" ..
            text("env") .. text("right") .. "\0\0")
        local wasm = HEADER .. types .. imports .. FUNCTIONS .. CODE .. names("\2\1" .. text("imported") .. "\3" .. text("defined"))
        local parsed = assert(metadata.browser_trace_image(wasm))
        assert.equal(2, parsed.function_imports)
        assert.equal(4, parsed.function_count)
        assert.equal(6, #parsed.imports)
        local signatures = {}
        for index, import in ipairs(parsed.imports) do signatures[index] = import.signature or false end
        assert.same({ "(i32,i64)->(f64)", false, false, false, "()->()", "()->()" }, signatures)
        assert.equal("imported", parsed.function_names[2])
        assert.equal("defined", parsed.function_names[4])
        local result = assert(trace.rewrite(wasm, MAP, ID))
        assert.truthy(result:find('"x_titan_function_names":[null,"imported",null,"defined"]', 1, true))
    end)

    it("accepts bounded padded LEBs and skips optional sections and name subsections", function()
        local padded = HEADER .. "\3\135\128\128\128\0\130\128\128\128\0\0\0" .. CODE ..
            section(0, text("optional") .. "opaque") ..
            section(0, text("name") .. section(9, "opaque") .. section(1, "\0"))
        assert(trace.rewrite(padded, MAP, ID))
        assert(trace.rewrite(HEADER, '{"version":3,"sources":[],"names":[],"mappings":""}', ID))
    end)

    it("reads exports through the same bounded final-image walk", function()
        local wasm = HEADER .. section(1, "\1\96\7\127\126\125\124\123\112\111\0") ..
            section(2, "\1" .. text("env") .. text("input") .. "\0\0") ..
            section(7, "\1" .. text("exported") .. "\0\0")
        local parsed = assert(metadata.browser_trace_image(wasm))
        assert.same({ { module = "env", name = "input", kind = 0,
            signature = "(i32,i64,f32,f64,v128,funcref,externref)->()" } }, parsed.imports)
        assert.same({ { name = "exported", kind = 0, index = 0,
            signature = "(i32,i64,f32,f64,v128,funcref,externref)->()" } }, parsed.exports)
        -- A local function's export names its own type.
        local exported = assert(metadata.browser_trace_image(HEADER .. section(1, "\2\96\0\0\96\1\127\1\127") ..
            section(3, "\1\1") .. section(7, "\2" .. text("run") .. "\0\0" .. text("memory") .. "\2\0") ..
            section(10, "\1\4\0\32\0\11")))
        assert.same({ { name = "run", kind = 0, index = 0, signature = "(i32)->(i32)" },
            { name = "memory", kind = 2, index = 0 } }, exported.exports)
    end)

    local bad_wasm = {
        { "header", "other", "Wasm header" },
        { "version", "\0asm\2\0\0\0", "header" },
        { "section body", HEADER .. "\3\5\0", "outside the input" },
        { "LEB truncation", HEADER .. "\3\128", "truncated Wasm u32" },
        { "LEB overflow", HEADER .. "\3\255\255\255\255\16", "overflows" },
        { "LEB too long", HEADER .. "\3\128\128\128\128\128\0", "exceeds 5 bytes" },
        { "duplicate section", image() .. CODE, "duplicate" },
        { "section ordering", HEADER .. CODE .. FUNCTIONS, "out-of-order" },
        { "unknown section", HEADER .. section(14, ""), "unsupported" },
        { "code count mismatch", HEADER .. FUNCTIONS, "counts disagree" },
        { "function count mismatch", HEADER .. section(3, "\1\0") .. CODE, "counts disagree" },
        { "empty body", HEADER .. section(3, "\1\0") .. section(10, "\1\0"), "body range" },
        { "body overrun", HEADER .. section(3, "\1\0") .. section(10, "\1\5\0"), "body range" },
        { "section count", HEADER .. section(3, "\127"), "section count" },
        { "trailing function bytes", HEADER .. section(3, "\0\0"), "trailing" },
        { "duplicate names", image(names("\0") .. names("\0")), "duplicate Wasm name" },
        { "duplicate name subsection", image(section(0, text("name") .. section(1, "\0") .. section(1, "\0"))), "duplicate Wasm function name subsection" },
        { "name index", image(names("\1\2" .. text("outside"))), "out of range" },
        { "duplicate name index", image(names("\2\0" .. text("first") .. "\0" .. text("second"))), "duplicate Wasm function name index" },
        { "name UTF8", image(names("\1\0" .. text("\255"))), "UTF-8" },
        { "name overrun", image(names("\1\0\127x")), "outside its section" },
        { "name count", image(names("\127")), "name count" },
        { "name trailing bytes", image(names("\0\0")), "trailing Wasm function name" },
        { "subsection overrun", image(section(0, text("name") .. "\1\127")), "subsection is outside" },
        { "import kind", HEADER .. section(2, "\1" .. text("env") .. text("x") .. "\9"), "import kind" },
        { "missing import kind", HEADER .. section(2, "\1" .. text("env") .. text("x")), "truncated Wasm import kind" },
        { "missing import type", HEADER .. section(2, "\1" .. text("env") .. text("x") .. "\1"), "truncated Wasm import type" },
        { "memory limits", HEADER .. section(2, "\1" .. text("env") .. text("x") .. "\2\4\1"), "limits" },
        { "global mutability", HEADER .. section(2, "\1" .. text("env") .. text("x") .. "\3\127\2"), "mutability" },
        { "type form", HEADER .. section(1, "\1\94\0\0"), "unsupported final Wasm type form" },
        { "value type", HEADER .. section(1, "\1\96\1\99\0"), "unsupported final Wasm value type 0x63" },
        { "type length", HEADER .. section(1, "\1\96\9"), "invalid final Wasm type length" },
        { "import type index", HEADER .. section(1, "\1\96\0\0") ..
            section(2, "\1" .. text("env") .. text("x") .. "\0\1"), "type index is out of range" },
        { "missing tag attribute", HEADER .. section(2, "\1" .. text("env") .. text("x") .. "\4"), "truncated Wasm import type" },
        { "tag type index", HEADER .. section(1, "\1\96\0\0") ..
            section(2, "\1" .. text("env") .. text("t") .. "\4\0\1"), "type index is out of range" },
        { "export kind", HEADER .. section(7, "\1" .. text("x") .. "\9\0"), "export kind" },
        { "missing export kind", HEADER .. section(7, "\1" .. text("x")), "export kind" },
        { "duplicate export", HEADER .. section(7, "\2" .. text("x") .. "\0\0" .. text("x") .. "\0\0"), "duplicate Wasm export" },
    }
    for _, case in ipairs(bad_wasm) do
        it("rejects malformed final Wasm: " .. case[1], function() rejected(case[2], MAP, case[3]) end)
    end

    local bad_map = {
        { "empty", "", "invalid JSON value" }, { "root", "[]", "JSON object" },
        { "trailing bytes", MAP .. "x", "trailing" },
        { "duplicate key", '{"version":3,"version":3}', "duplicate source-map key" },
        { "unquoted key", '{version:3}', "object key" },
        { "colon", '{"version" 3}', "JSON ':'" },
        { "separator", '{"version":3 "sources":[]}', "separator" },
        { "trailing comma", '{"version":3,}', "object key" },
        { "string", '{"version":"unterminated}', "unterminated" },
        { "escape", '{"version":"\\x"}', "escape" },
        { "Unicode digits", '{"version":"\\u00xx"}', "Unicode" },
        { "high surrogate", '{"version":"\\ud800"}', "surrogate" },
        { "low surrogate", '{"version":"\\udfff"}', "surrogate" },
        { "UTF8", '{"version":"\255"}', "UTF-8" },
        { "leading zero", '{"version":03}', "number" },
        { "fraction", '{"version":3.}', "number" },
        { "exponent", '{"version":3e+}', "number" },
        { "infinity", '{"version":3e999}', "number" },
        { "version", MAP:gsub('"version":3', '"version":2'), "version must be 3" },
        { "indexed", MAP:gsub('"version":3', '"version":3,"sections":[]'), "indexed" },
        { "sources object", MAP:gsub('%["selected.browser.titan"%]', '{}'), "sources must be an array" },
        { "names entry", MAP:gsub('%["run"%]', '[null]'), "names entry" },
        { "mappings type", MAP:gsub('"mappings":"[^"]*"', '"mappings":null'), "mappings must be a string" },
        { "file type", MAP:gsub('"version":3', '"version":3,"file":false'), "file" },
        { "content count", MAP:gsub('"version":3', '"version":3,"sourcesContent":[null,null]'), "sourcesContent" },
        { "content entry", MAP:gsub('"version":3', '"version":3,"sourcesContent":[3]'), "sourcesContent entry" },
        { "nesting", '{"extra":' .. string.rep('[', 257) .. '0' .. string.rep(']', 257) .. '}', "nesting" },
    }
    for _, case in ipairs(bad_map) do
        it("rejects malformed standard maps: " .. case[1], function() rejected(image(), case[2], case[3]) end)
    end
    for _, case in ipairs({
        { "character", "!", "VLQ" }, { "incomplete VLQ", "g", "VLQ" },
        { "VLQ overflow", "///////", "overflows" }, { "VLQ length", "gggggggg", "too long" },
        { "negative generated", "D", "nonmonotonic" }, { "generated overflow", "+/////H,+/////H", "overflowing generated" },
        { "two fields", "AA", "arity" }, { "three fields", "AAA", "arity" },
        { "six fields", "AAAAAA", "arity" }, { "source index", "ACAA", "source index" },
        { "negative source", "ADAA", "source index" }, { "negative line", "AADA", "location" },
        { "negative column", "AAAD", "location" }, { "name index", "AAAAC", "name index" },
        { "trailing comma", "AAAA,", "empty" }, { "empty segment", "AAAA,,AAAA", "empty" },
        { "empty before line", "AAAA,;", "empty" },
        { "second generated line", "AAAA;AAAA", "generated source-map line" },
        { "leading empty generated line", ";AAAA", "generated source-map line" },
    }) do
        it("rejects malformed mappings: " .. case[1], function()
            rejected(image(), MAP:gsub('"mappings":"[^"]*"', '"mappings":"' .. case[2] .. '"'), case[3])
        end)
    end
    it("accepts empty trailing generated lines", function()
        assert(trace.rewrite(image(), MAP:gsub('"mappings":"[^"]*"', '"mappings":"AAAA;;"'), ID))
    end)
    it("accepts JSON escapes, paired surrogates and null or string source contents", function()
        for _, content in ipairs({ '', 'null', '"source\\ntext"' }) do
            local map = '{"version":3,"sources":["\\ud835\\udc00\\/\\\\\\b\\f\\n\\r\\t\\\""],"names":[],"mappings":"AAAA,EAAA","sourcesContent":[' .. content .. ']}'
            assert(trace.rewrite(image(), map, ID))
        end
        rejected(image(), MAP, "identity", "UPPER")
    end)
end)
end

for _, backend in ipairs({ { label = "native C", enabled = true }, { label = "pure Lua", enabled = false } }) do
describe("browser trace table (" .. backend.label .. ")", function()
    local previous_native
    before_each(function() previous_native = trace._set_native(backend.enabled) end)
    after_each(function() trace._set_native(previous_native) end)
    -- Decodes the raw table in `<stem>.wasm.trace.gz` independently of the runtime reader.
    local function decode(bytes)
        assert.equal("TTRC", bytes:sub(1, 4))
        assert.equal(1, (string.unpack("<I4", bytes, 5)))
        local identity = bytes:sub(9, 72)
        local imports, count, rows, bases, text, pos = string.unpack("<I4I4I4I4I4", bytes, 73)
        local function array(format, length)
            local values = {}
            for index = 1, length do values[index], pos = string.unpack("<" .. format, bytes, pos) end
            return values
        end
        local gaps, lengths = array("I4", count), array("I4", count)
        local pc_deltas, line_deltas = array("I4", rows), array("I4", rows)
        local offsets = array("I4", bases + imports + count + 1)
        local sources, first = array("i2", rows), array("i2", count)
        assert.equal(#bytes, pos + text - 1)
        local function string_at(index) return bytes:sub(pos + offsets[index], pos + offsets[index + 1] - 1) end
        local result = { identity = identity, imports = imports, bodies = {}, rows = {}, bases = {}, names = {} }
        for index = 1, bases do result.bases[index] = string_at(index) end
        for index = 1, imports + count do result.names[index] = string_at(bases + index) end
        local finish = 0
        for index = 1, count do
            local start = finish + gaps[index]
            finish = start + lengths[index]
            result.bodies[index] = { start, finish, first[index] >= 0 and result.bases[first[index] + 1] or "?" }
        end
        local pc, line = 0, 0
        for index = 1, rows do
            pc, line = pc + pc_deltas[index], (line + line_deltas[index]) & 0xffffffff
            result.rows[index] = { pc, sources[index] >= 0 and result.bases[sources[index] + 1] or false, line }
        end
        return result
    end
    -- The runtime's lookup for a PC in a body: the last row at or before it,
    -- inside the body, locates it; otherwise the body's declaring file.
    local function locate(table_, pc)
        for _, body in ipairs(table_.bodies) do
            if pc >= body[1] and pc < body[2] then
                local found
                for _, row in ipairs(table_.rows) do
                    if row[1] <= pc then found = row else break end
                end
                if found and found[1] >= body[1] and found[2] then return found[2], found[3] end
                return body[3], 0
            end
        end
    end
    -- The same answer straight from the segments: the last segment at an
    -- offset replaces the others there, a body declares the first `.titan`
    -- source that remains, and the last remaining segment at or before the
    -- PC inside the body locates it when its source is `.titan`.
    local function oracle(segments, sources, ranges, pc)
        local function titan(index) return index and sources[index + 1]:match("%.titan$") and
            sources[index + 1]:match("[^/\\]*$") end
        for _, range in ipairs(ranges) do
            if pc >= range[1] and pc < range[2] then
                local declared, found = "?", nil
                for index, segment in ipairs(segments) do
                    local final = not segments[index + 1] or segments[index + 1][1] ~= segment[1]
                    if final and segment[1] >= range[1] and segment[1] < range[2] and titan(segment[2]) and
                            declared == "?" then
                        declared = titan(segment[2])
                    end
                    if segment[1] <= pc then found = segment end
                end
                if found and found[1] >= range[1] and titan(found[2]) then return titan(found[2]), found[3] + 1 end
                return declared, 0
            end
        end
    end
    local function extended(sources, segments, ranges, names, imports, id)
        local mappings, previous = {}, { 0, 0, 0 }
        for index, segment in ipairs(segments) do
            local text = vlq(segment[1] - previous[1])
            if segment[2] then
                text = text .. vlq(segment[2] - previous[2]) .. vlq(segment[3] - previous[3]) .. "A"
                previous[2], previous[3] = segment[2], segment[3]
            end
            previous[1] = segment[1]
            mappings[index] = text
        end
        local quoted, encoded = {}, {}
        for index, source in ipairs(sources) do quoted[index] = string.format("%q", source) end
        for index, range in ipairs(ranges) do encoded[index] = "[" .. range[1] .. "," .. range[2] .. "]" end
        local listed = {}
        for index = 1, (imports or 0) + #ranges do
            listed[index] = names and names[index] and string.format("%q", names[index]) or "null"
        end
        return '{"version":3,"sources":[' .. table.concat(quoted, ",") .. '],"names":[],"mappings":"' ..
            table.concat(mappings, ",") .. '","x_titan_image":"' .. (id or ID) ..
            '","x_titan_function_imports":' .. (imports or 0) ..
            ',"x_titan_function_ranges":[' .. table.concat(encoded, ",") ..
            '],"x_titan_function_names":[' .. table.concat(listed, ",") .. ']}'
    end

    it("locates C inlined into a body as a gap and Titan code inlined from another file as its own", function()
        -- Body 1: C inlined before the first statement, the body's own line,
        -- then inlined C again. Body 2: its own line, then Titan code inlined
        -- from another file. Body 3: C only. Body 4: wholly unmapped.
        local sources = { "path/coroutine.titan", "runtime/minicoro.c", "C:\\path\\other.titan" }
        local segments = { { 100, 1, 65 }, { 105, 0, 43 }, { 110, 1, 65 }, { 120, 0, 9 }, { 125, 2, 4 },
            { 140, 1, 0 }, { 150, nil } }
        local ranges = { { 100, 120 }, { 120, 130 }, { 140, 150 }, { 150, 160 } }
        local result = decode(assert(trace.trace_table(extended(sources, segments, ranges,
            { "import", "trampoline_titan", "caller_titan", nil, "unnamed_c" }, 1))))
        assert.same({ "coroutine.titan", "other.titan" }, result.bases)
        assert.same({ { 100, 120, "coroutine.titan" }, { 120, 130, "coroutine.titan" }, { 140, 150, "?" },
            { 150, 160, "?" } }, result.bodies)
        assert.same({ "import", "trampoline_titan", "caller_titan", "", "unnamed_c" }, result.names)
        -- The leading C needs no row: each body starts in a gap. A gap repeats
        -- the previous line, so its line delta is zero.
        assert.same({ { 105, "coroutine.titan", 44 }, { 110, false, 44 }, { 120, "coroutine.titan", 10 },
            { 125, "other.titan", 5 } }, result.rows)
        for pc = 95, 165 do
            assert.same({ oracle(segments, sources, ranges, pc) }, { locate(result, pc) }, "pc " .. pc)
        end
    end)

    it("coalesces repeated locations, keeps the last of several segments at one offset and drops segments outside bodies", function()
        local sources = { "a/one.titan", "b/one.titan", "helper.c" }
        local segments = { { 4, 0, 1 }, { 10, 0, 2 }, { 12, 0, 2 }, { 12, 1, 2 }, { 14, nil }, { 14, 0, 2 },
            { 16, 0, 3 }, { 16, 2, 7 }, { 18, 0, 3 }, { 30, 0, 9 }, { 31, 0, 9 } }
        local ranges = { { 10, 20 }, { 25, 30 }, { 30, 40 } }
        local result = decode(assert(trace.trace_table(extended(sources, segments, ranges))))
        -- One basename for both directories; the segment at 4 lies before
        -- every body; 12 and 14 end where they started; 16's C wins.
        assert.same({ "one.titan" }, result.bases)
        assert.same({ { 10, "one.titan", 3 }, { 16, false, 3 }, { 18, "one.titan", 4 }, { 30, "one.titan", 10 } },
            result.rows)
        for pc = 0, 42 do
            assert.same({ oracle(segments, sources, ranges, pc) }, { locate(result, pc) }, "pc " .. pc)
        end
    end)

    it("names only what replaces a segment at a body's start", function()
        -- Body 1 starts with a `.titan` segment that another file replaces;
        -- body 2 with one that C replaces, so it starts in its usual gap.
        local sources = { "stale.titan", "actual.titan", "inlined.c", "own.titan" }
        local segments = { { 100, 0, 98 }, { 100, 1, 0 }, { 104, 1, 1 }, { 110, 0, 5 }, { 110, 2, 7 },
            { 114, 3, 2 } }
        local ranges = { { 100, 110 }, { 110, 120 } }
        local result = decode(assert(trace.trace_table(extended(sources, segments, ranges))))
        assert.same({ "actual.titan", "own.titan" }, result.bases)
        assert.same({ { 100, 110, "actual.titan" }, { 110, 120, "own.titan" } }, result.bodies)
        assert.same({ { 100, "actual.titan", 1 }, { 104, "actual.titan", 2 }, { 114, "own.titan", 3 } },
            result.rows)
        for pc = 98, 122 do
            assert.same({ oracle(segments, sources, ranges, pc) }, { locate(result, pc) }, "pc " .. pc)
        end
    end)

    it("answers every offset of a generated map exactly as its segments do", function()
        local seed = 12345
        local function random(limit)
            seed = (seed * 1103515245 + 12345) % 2147483648
            return seed % limit
        end
        local sources = { "src/a.titan", "lib/b.titan", "src/c.c", "lua/lvm.c", "other/a.titan" }
        local segments, ranges, pc, start = {}, {}, 0, 3
        for _ = 1, 600 do
            pc = pc + random(3)
            local source = random(6)
            segments[#segments + 1] = source == 5 and { pc } or { pc, source, random(4) }
        end
        while start < pc do
            local length = 1 + random(40)
            ranges[#ranges + 1] = { start, start + length }
            start = start + length + random(3)
        end
        local result = decode(assert(trace.trace_table(extended(sources, segments, ranges))))
        assert.truthy(#result.rows < #segments)
        for at = 0, pc + 2 do
            assert.same({ oracle(segments, sources, ranges, at) }, { locate(result, at) }, "pc " .. at)
        end
    end)

    it("binds the table to the image and derives the same table from the final map", function()
        local wasm = image(names("\2\0" .. text("module_ℳ_run_titan") .. "\1" .. text('quoted"name')))
        local map, table_bytes = trace.rewrite(wasm, MAP, ID)
        local result = decode(table_bytes)
        local start = #HEADER + #FUNCTIONS + 4
        assert.equal(ID, result.identity)
        assert.same({ { start, start + 2, "?" }, { start + 3, start + 6, "?" } }, result.bodies)
        assert.same({ "module_ℳ_run_titan", 'quoted"name' }, result.names)
        assert.equal(table_bytes, trace.trace_table(map))
        local layout = 92 + 4 * (2 * 2 + 0 + 0 + 2 + 1) + 2 * (0 + 2) + #'module_ℳ_run_titanquoted"name'
        assert.equal(layout, #table_bytes)
    end)

    it("preserves exact packed chunks across multi-chunk boundaries and large VLQ deltas", function()
        -- > 2 * 4096 rows exercises packed() index-reset array reuse across flushes,
        -- and wide line/pc jumps cross the 1-byte and VLQ_CACHE (+/-2048) edges.
        local sources = { "alpha.titan", "beta.titan" }
        local segments, expected = {}, {}
        local pc, line = 10, 0
        local line_steps = { 1, -1, 15, -15, 16, -16, 2048, -2048, 2049, -2049, 5000, -5000 }
        for index = 1, 8200 do
            local delta_line = line_steps[((index - 1) % #line_steps) + 1]
            local next_line = line + delta_line
            if next_line < 0 then next_line = 3000 + (index % 17) end
            line = next_line
            pc = pc + (index == 4096 and 4097 or index == 8192 and 65537 or 2)
            local src = (index % 2 == 0) and 0 or 1
            segments[index] = { pc, src, line }
            expected[index] = { pc, sources[src + 1], line + 1 }
        end
        local ranges = { { 10, pc + 10 } }
        local result = decode(assert(trace.trace_table(extended(sources, segments, ranges))))
        assert.equal(8200, #result.rows)
        for _, probe in ipairs({ 1, 2, 4095, 4096, 4097, 8191, 8192, 8193, 8200 }) do
            assert.same(expected[probe], result.rows[probe], "row " .. probe)
            assert.same({ expected[probe][2], expected[probe][3] }, { locate(result, expected[probe][1]) },
                "pc " .. expected[probe][1])
        end
    end)

    it("rejects a final map whose extensions cannot describe an image", function()
        local sources, segments, ranges = { "one.titan" }, { { 10, 0, 1 } }, { { 10, 20 } }
        local valid = extended(sources, segments, ranges)
        for _, case in ipairs({
            { valid:gsub('"x_titan_image":"a+"', '"x_titan_image":"A"'), "invalid x_titan_image" },
            { valid:gsub('"x_titan_function_imports":0', '"x_titan_function_imports":-1'), "invalid x_titan_function_imports" },
            { valid:gsub('"x_titan_function_imports":0', '"x_titan_function_imports":1.5'), "invalid x_titan_function_imports" },
            { valid:gsub('%[%[10,20%]%]', '[[20,10]]'), "invalid x_titan_function_ranges entry" },
            { valid:gsub('%[%[10,20%]%]', '[[10,20],[15,30]]'), "invalid x_titan_function_ranges entry" },
            { valid:gsub('"x_titan_function_names":%[null%]', '"x_titan_function_names":[1]'), "invalid x_titan_function_names entry" },
            { valid:gsub('"x_titan_function_names":%[null%]', '"x_titan_function_names":[]'), "trace names do not match the image's functions" },
            { valid:gsub(',"x_titan_function_ranges":%[%[10,20%]%]', ""), "invalid x_titan_function_ranges" },
            { valid:gsub('"mappings":"[^"]*"', '"mappings":"AA"'), "arity" },
        }) do
            local result, err = trace.trace_table(case[1])
            assert.is_nil(result)
            assert.truthy(err:find(case[2], 1, true), err)
        end
        -- Only sources a body uses count toward the limit.
        local many, used = {}, {}
        for index = 1, 32768 do many[index], used[index] = "s" .. index .. ".titan", { index, index - 1, 0 } end
        assert(trace.trace_table(extended(many, {}, {})))
        local result, err = trace.trace_table(extended(many, used, { { 1, 32769 } }))
        assert.is_nil(result)
        assert.equal("too many Titan source names for the trace table", err)
    end)

    it("ends a DWARF row at its sequence end and line 0 inside a body, and restarts at the same offset", function()
        local L = fixtures.line
        local program = L.set_address(2) .. L.advance_line(4) .. L.copy ..
            L.advance_pc(2) .. L.advance_line(1) .. L.copy ..
            L.advance_pc(1) .. L.advance_line(-6) .. L.copy ..
            L.advance_pc(1) .. L.end_sequence ..
            L.set_address(6) .. L.advance_line(9) .. L.copy ..
            L.advance_pc(2) .. L.end_sequence
        local wasm = HEADER .. section(3, "\1\0") .. section(10, "\1\8\0" .. string.rep("\1", 6) .. "\11") ..
            fixtures.custom_section(".debug_line", fixtures.line_unit({}, { { "inside.titan", 0 } }, program))
        local stripped, map = assert(trace.dwarf_map(wasm, "inside.wasm.map", "inside.wasm"))
        local code = #HEADER + 6
        assert.truthy(map:find('"mappings":"' .. table.concat({ vlq(code + 2) .. "AIA", vlq(2) .. "ACA",
            vlq(1), vlq(1), "AAIA", vlq(2) }, ",") .. '"', 1, true), map)
        local _, table_bytes = assert(trace.rewrite(stripped, map, ID, "inside.wasm.map"))
        local result = decode(table_bytes)
        for pc, expected in pairs({ [2] = 5, [3] = 5, [4] = 6, [5] = 0, [6] = 10, [7] = 10, [8] = 0, [9] = 0 }) do
            assert.same({ "inside.titan", expected }, { locate(result, code + pc) }, "pc " .. pc)
        end
    end)

    it("keeps a body's own DWARF sequence over a --wrap copy and drops what it cannot attribute", function()
        -- Four bodies of four bytes at .debug_line addresses [2,6), [7,11),
        -- [12,16) and [17,21).
        local L = fixtures.line
        local backwards = L.set_address(19) .. L.advance_line(49) .. L.copy ..
            L.set_address(17) .. L.advance_line(1) .. L.copy .. L.advance_pc(4) .. L.end_sequence
        local own_first = L.set_address(2) .. L.advance_line(1) .. L.copy ..
            L.advance_pc(2) .. L.advance_line(1) .. L.copy .. L.advance_pc(2) .. L.end_sequence
        -- wasm-ld points the wrapped definition's sequence at the wrapper.
        local wrapped = L.set_address(7) .. L.set_file(2) .. L.advance_line(19) .. L.copy ..
            L.advance_pc(2) .. L.end_sequence
        local wrapper = L.set_address(7) .. L.advance_line(9) .. L.copy ..
            L.advance_pc(2) .. L.advance_line(1) .. L.copy .. L.advance_pc(2) .. L.end_sequence
        local twin_a = L.set_address(12) .. L.advance_line(29) .. L.copy .. L.advance_pc(4) .. L.end_sequence
        local twin_b = L.set_address(12) .. L.advance_line(39) .. L.copy .. L.advance_pc(4) .. L.end_sequence
        local body = "\4\0\1\1\11"
        local wasm = HEADER .. section(3, "\4\0\0\0\0") .. section(10, "\4" .. string.rep(body, 4)) ..
            fixtures.custom_section(".debug_line", fixtures.line_unit({},
                { { "own.titan", 0 }, { "wrapped.titan", 0 } },
                backwards .. twin_b .. wrapped .. own_first .. wrapper .. twin_a))
        local stripped, map = assert(trace.dwarf_map(wasm, "wrap.wasm.map", "wrap.wasm"))
        assert.falsy(map:find("wrapped.titan", 1, true), map)
        local _, table_bytes = assert(trace.rewrite(stripped, map, ID, "wrap.wasm.map"))
        local result = decode(table_bytes)
        local code = #HEADER + 9
        for pc, expected in pairs({ [2] = 2, [3] = 2, [4] = 3, [5] = 3, [7] = 10, [8] = 10, [9] = 11, [10] = 11 }) do
            assert.same({ "own.titan", expected }, { locate(result, code + pc) }, "pc " .. pc)
        end
        -- Two owners of one body, and a sequence that goes backwards: unmapped.
        for _, pc in ipairs({ 12, 15, 17, 20 }) do
            assert.same({ "?", 0 }, { locate(result, code + pc) }, "pc " .. pc)
        end
    end)
end)
end

describe("browser image byte limits", function()
    local BODY, IMAGE = 7654321, 1073741824
    local function module(sizes, labels, imports, padded)
        local functions, code, label_entries = {}, {}, {}
        for index, size in ipairs(sizes) do
            functions[index] = "\0"
            local length = leb(size)
            if padded then
                length = length:sub(1, -2) .. string.char(length:byte(-1) | 128) .. "\0"
            end
            -- One declared i32 local: all four vector/expression-boundary
            -- bytes count, but the preceding length LEB does not.
            code[index] = length .. "\1\1\127" .. string.rep("\1", size - 4) .. "\11"
        end
        for _, label in ipairs(labels or {}) do
            label_entries[#label_entries + 1] = leb(label[1]) .. text(label[2])
        end
        return HEADER .. section(1, "\1\96\0\0") .. (imports or "") ..
            section(3, leb(#sizes) .. table.concat(functions)) ..
            section(10, leb(#sizes) .. table.concat(code)) ..
            names(leb(#label_entries) .. table.concat(label_entries))
    end
    it("accepts image byte equality and rejects above it without allocating an image", function()
        assert(browserlink.check_image_size(IMAGE - 1))
        assert(browserlink.check_image_size(IMAGE))
        local accepted, err = browserlink.check_image_size(IMAGE + 1)
        assert.is_nil(accepted)
        assert.equal("browser image is 1073741825 bytes, exceeds maximum of 1073741824 bytes", err)
    end)
    for _, size in ipairs({ BODY - 1, BODY }) do
        it("accepts a body of " .. size .. " bytes including its local vector", function()
            local inventory = assert(browserlink.image_inventory(module({ size }, nil, nil, true)))
            assert.same({ imports = {}, exports = {} }, inventory)
        end)
    end
    it("rejects the first oversize body with imports-first indexing and a quoted name", function()
        local imports = section(2, "\6" .. text("env") .. text("left") .. "\0\0" ..
            text("env") .. text("memory") .. "\2\1\1\2" ..
            text("env") .. text("table") .. "\1\112\0\1" ..
            text("env") .. text("global") .. "\3\127\0" ..
            text("env") .. text("tag") .. "\4\0\0" ..
            text("env") .. text("right") .. "\0\0")
        local wasm = module({ BODY + 1, BODY + 2 },
            { { 1, "wrong-import" }, { 2, 'z-first"body' }, { 3, "a-second-body" } }, imports)
        local accepted, err, range = browserlink.image_inventory(wasm)
        assert.is_nil(accepted)
        assert.equal(string.format("browser image function %q (Wasm index 2) body is 7654322 bytes, exceeds maximum of 7654321 bytes",
            'z-first"body'), err)
        assert.equal(BODY + 1, range[2] - range[1])
    end)
    for _, labels in ipairs({ {}, { { 0, "" } } }) do
        it("identifies an oversize unnamed body by its Wasm index", function()
            local accepted, err = browserlink.image_inventory(module({ BODY + 1 }, labels))
            assert.is_nil(accepted)
            assert.equal("browser image function at Wasm index 0 body is 7654322 bytes, exceeds maximum of 7654321 bytes", err)
        end)
    end
    it("preserves bounded-parser failures", function()
        local accepted, err, range = browserlink.image_inventory("not Wasm")
        assert.is_nil(accepted)
        assert.matches("invalid final Wasm header", err, 1, true)
        assert.is_nil(range)
    end)
end)

for _, backend in ipairs({ { label = "native C", enabled = true }, { label = "pure Lua", enabled = false } }) do
describe("browser rejected-body source attribution (" .. backend.label .. ")", function()
    local previous_native
    before_each(function() previous_native = trace._set_native(backend.enabled) end)
    after_each(function() trace._set_native(previous_native) end)
    local function map(mappings, extra)
        return '{"version":3,"sources":["previous.c","actual.browser.titan"],"names":[],"mappings":"' ..
            mappings .. '"' .. (extra or "") .. '}'
    end
    it("uses the first mapped instruction inside the body, never a preceding function", function()
        local mappings = vlq(9) .. "AAA," .. vlq(2) .. vlq(1) .. vlq(41) .. vlq(6)
        assert.equal('"actual.browser.titan":42:7',
            assert(trace.function_source(map(mappings), { 10, 20 })))
        assert.equal('"actual.browser.titan":42:7 (sourceRoot \"https://example.test/src/\")',
            assert(trace.function_source(map(mappings, ',"sourceRoot":"https://example.test/src/"'), { 10, 20 })))
    end)
    it("handles unmapped same-offset replacements and the half-open end boundary", function()
        local mappings = vlq(10) .. "AAA,A," .. vlq(2) .. vlq(1) .. vlq(4) .. vlq(2)
        assert.equal('"actual.browser.titan":5:3',
            assert(trace.function_source(map(mappings), { 10, 20 })))
        local location, err = trace.function_source(map(vlq(20) .. "AAA"), { 10, 20 })
        assert.is_nil(location)
        assert.equal("no mapped source within function body", err)
    end)
    it("reports unavailable attribution for wholly unmapped, missing and empty source metadata", function()
        for _, mappings in ipairs({ "", "AAAA", vlq(10) }) do
            local location, err = trace.function_source(map(mappings), { 10, 20 })
            assert.is_nil(location)
            assert.equal("no mapped source within function body", err)
        end
        local location, err = trace.function_source(nil, { 10, 20 })
        assert.is_nil(location)
        assert.equal("source map is not a byte string", err)
        location, err = trace.function_source('{"version":3,"sources":[""],"names":[],"mappings":"UAAA"}', { 10, 20 })
        assert.is_nil(location)
        assert.equal("mapped source filename is empty", err)
    end)
    it("validates the complete map before trusting a mapped location", function()
        local location, err = trace.function_source(map(vlq(10) .. "AAA,!"), { 10, 20 })
        assert.is_nil(location)
        assert.equal("invalid source-map VLQ", err)
        location, err = trace.function_source(map("AAAA", ',"sourceRoot":7'), { 0, 20 })
        assert.is_nil(location)
        assert.equal("invalid source-map sourceRoot", err)
    end)
end)
end

describe("browser content-derived image identity", function()
    it("changes for entry, target, toolchain bytes, flags, file contents, paths and order but not timestamps", function()
        local root = temporary.name(); assert(os.remove(root)); files.mkdir(root)
        local cleanup <close> = setmetatable({}, { __close = function() files.remove(root) end })
        local left, right = root .. "/left.o", root .. "/right.o"
        files.write(left, "left"); files.write(right, "right")
        local clang, wasm_ld, wasm_opt = root .. "/clang", root .. "/wasm-ld", root .. "/wasm-opt"
        files.write(clang, "clang bytes"); files.write(wasm_ld, "wasm-ld bytes"); files.write(wasm_opt, "wasm-opt bytes")
        local function with_tools(target)
            target.tools.cc[1], target.tools.ld[1], target.tools.optimizer.argv[1] = clang, wasm_ld, wasm_opt
            return target
        end
        local descriptor = with_tools(fixtures.descriptor())
        local function identity(contents, compile, link, groups, target)
            return trace.identity({ io = compiler_io.new_sync(), target_descriptor = target or descriptor },
                contents or "entry", compile or { "-O1" }, link or { "-g2" }, groups or { { left, right } })
        end
        local original = identity()
        assert.matches("^[0-9a-f]+$", original); assert.equal(64, #original)
        assert.equal(original, identity())
        assert(require("lfs").touch(left, 100, 100))
        assert.equal(original, identity())
        assert.not_equal(original, identity("entry changed"))
        assert.not_equal(original, identity(nil, { "-O2" }))
        assert.not_equal(original, identity(nil, nil, { "-Wl,--wrap=malloc" }))
        assert.not_equal(original, identity(nil, nil, nil, { { right, left } }))
        files.write(left, "changed")
        assert.not_equal(original, identity())
        files.write(left, "left")
        local other = with_tools(fixtures.descriptor()); other.identity = "other"
        assert.not_equal(original, identity(nil, nil, nil, nil, other))
        other = with_tools(fixtures.descriptor()); other.tools.version_output = "other toolchain"
        assert.not_equal(original, identity(nil, nil, nil, nil, other))
        -- The same tool paths and banners with other bytes are another image.
        for _, tool in ipairs({ clang, wasm_ld, wasm_opt }) do
            local bytes = files.read(tool)
            files.write(tool, bytes .. " replaced in place")
            assert.not_equal(original, identity(), tool)
            files.write(tool, bytes)
            assert.equal(original, identity(), tool)
        end
        local copy = root .. "/copy.o"; files.write(copy, "left")
        assert.not_equal(original, identity(nil, nil, nil, { { copy, right } }))
        assert.truthy(trace.declaration(original):find('"' .. original .. '"', 1, true))
        assert.truthy(trace.declaration(original):find('TITAN_WASM_EXPORT("titan_browser_trace_identity")', 1, true))
        assert.has_error(function() identity(nil, nil, nil, { { root .. "/missing.o" } }) end)
    end)
    it("resolves user static library flags through the existing certificate resolver", function()
        local root = temporary.name(); assert(os.remove(root)); files.mkdir(root)
        local cleanup <close> = setmetatable({}, { __close = function() files.remove(root) end })
        local library = root .. "/libnamed.a"
        files.write(library, "!<arch>\n")
        local context = { io = compiler_io.new_sync(), target_descriptor = fixtures.descriptor() }
        local tools = context.target_descriptor.tools
        local certificate = require "titan-compiler.linkcertificate"
        local resolved = assert(certificate.browser_trace_libraries(context, tools,
            { "-Wl,--wrap=malloc", "-L", root, "-l", "named", "-Wl,-L," .. root .. ",-lnamed" }))
        for index, filename in ipairs(resolved) do resolved[index] = paths.to_slash(filename) end
        assert.same({ paths.to_slash(library), paths.to_slash(library) }, resolved)
        assert.same({}, assert(certificate.browser_trace_libraries(context, nil, { "-g2" })))
        local argv
        function context.io:run(command)
            argv = command
            return { started = true, ok = true, output = "libabsent.a\n" }
        end
        local missing, why = certificate.browser_trace_libraries(context, tools, { "-labsent" })
        assert.is_nil(missing)
        assert.equal("cannot resolve native library: absent", why)
        local envelope = require("titan-compiler.browsertarget").compiler_argv(tools)
        assert.same(envelope, { table.unpack(argv, 1, #envelope) })
        missing, why = certificate.browser_trace_libraries(context, tools, { "-l" })
        assert.is_nil(missing)
        assert.equal("incomplete native library option", why)
    end)
end)

for _, backend in ipairs({ { label = "native C", enabled = true }, { label = "pure Lua", enabled = false } }) do
describe("browser DWARF line map (" .. backend.label .. ")", function()
    local previous_native
    before_each(function() previous_native = trace._set_native(backend.enabled) end)
    after_each(function() trace._set_native(previous_native) end)
    local L, custom = fixtures.line, fixtures.custom_section
    local DIRECTORIES = { "app" }
    local FILES = { { "demo.titan", 1 }, { "/abs/x.c", 1 }, { "plain.c", 0 }, { "C:\\w\\y.titan", 1 } }
    local function with_lines(payload) return image(custom(".debug_line", payload)) end
    local function unit(program, options) return fixtures.line_unit(DIRECTORIES, FILES, program, options) end

    it("maps live rows to final offsets and cuts every debug section byte for byte", function()
        local define = "def.titan\0\1\0\0"
        local function_one = L.set_address(2) .. L.advance_line(9) .. L.copy ..
            string.char(13 + (1 - -5) + 14) .. L.set_file(4) .. L.copy .. L.advance_pc(1) .. L.end_sequence
        local function_two = L.set_address(5) .. L.set_file(2) .. L.set_column(3) .. L.advance_line(4) ..
            L.copy .. "\9\1\0" .. L.set_file(3) .. "\6\7\10\12\1" .. L.copy .. L.advance_line(-5) .. L.copy ..
            "\0\2\4\9" .. "\0" .. leb(#define + 1) .. "\3" .. define .. L.set_file(5) .. L.advance_line(7) ..
            L.copy .. L.advance_pc(2) .. L.end_sequence
        local tombstoned = L.set_address(0xffff0000) .. "\8" .. L.copy .. L.end_sequence
        local dead = L.set_address(0) .. L.copy .. L.end_sequence
        local named = names("\1\0" .. text("run"))
        local wasm = HEADER .. FUNCTIONS .. custom(".debug_info", "info") .. CODE .. named ..
            custom("sourceMappingURL", text("old.map")) ..
            custom(".debug_line", unit(tombstoned .. function_two .. L.end_sequence) .. unit(function_one .. dead))
        local stripped, map = assert(trace.dwarf_map(wasm, "t.wasm.map", "t.wasm"))
        assert.equal(HEADER .. FUNCTIONS .. CODE .. named .. custom("sourceMappingURL", text("t.wasm.map")), stripped)
        local code = #HEADER + #FUNCTIONS + 2
        local mappings = table.concat({
            vlq(code + 2) .. vlq(0) .. vlq(9) .. vlq(0), vlq(1) .. vlq(0) .. vlq(1) .. vlq(0),
            vlq(0) .. vlq(1) .. vlq(0) .. vlq(0), vlq(1), vlq(1) .. vlq(1) .. vlq(-6) .. vlq(2),
            vlq(1) .. vlq(1) .. vlq(0) .. vlq(0), vlq(0), vlq(0) .. vlq(1) .. vlq(2) .. vlq(0), vlq(2) }, ",")
        assert.equal('{"version":3,"sources":["app/demo.titan","C:\\u005cw\\u005cy.titan","/abs/x.c",' ..
            '"plain.c","app/def.titan"],"names":[],"mappings":"' .. mappings .. '"}', map)
        assert.equal('"/abs/x.c":5:3', assert(trace.function_source(map, { code + 5, code + 8 })))
        local final, table_bytes = assert(trace.rewrite(stripped, map, ID, "t.wasm.map"))
        assert.truthy(final:find('"x_titan_function_ranges":[[' .. code + 2 .. ',' .. code + 4 .. '],[' ..
            code + 5 .. ',' .. code + 8 .. ']]', 1, true))
        assert.equal("TTRC", table_bytes:sub(1, 4))
    end)

    it("names the origin of every malformed image and line table", function()
        local hand_header = string.pack("<BBBbBB", 1, 1, 1, -5, 14, 13) .. "\0\1\1\1\1\0\0\0\1\0\0\1" .. "app"
        local unterminated = string.pack("<I2I4", 4, #hand_header) .. hand_header .. "\0\0\0"
        local files = { { "a.c", 0 } }
        for _, case in ipairs({
            { nil, "invalid Wasm header" },
            { HEADER .. "\10\5\0", "truncated Wasm section" },
            { HEADER .. "\10\128", "truncated LEB128 value" },
            { HEADER .. "\10" .. string.rep("\128", 10) .. "\0", "LEB128 value is too long" },
            { HEADER .. section(0, "\5ab"), "truncated Wasm custom section name" },
            { image(custom(".debug_line", "") .. custom(".debug_line", "")), "duplicate .debug_line section" },
            { HEADER .. custom(".debug_line", ""), "Wasm image has no code section" },
            { HEADER .. section(10, "\1\9\0") .. custom(".debug_line", ""), "truncated Wasm function body" },
            { HEADER .. "\0" .. string.rep("\128", 5) .. "\0", "LEB128 value is too long" },
            { HEADER .. "\0\128\128\128\128\16", "Wasm u32 LEB128 overflows" },
            { HEADER .. "\0" .. string.rep("\255", 9) .. "\1", "LEB128 value is too long" },
            { HEADER .. section(0, string.rep("\128", 5) .. "\0"), "LEB128 value is too long" },
            { HEADER .. section(0, "\128\128\128\128\16"), "Wasm u32 LEB128 overflows" },
            { HEADER .. section(10, "\10\0") .. custom(".debug_line", ""), "invalid Wasm function body count" },
            { HEADER .. section(10, "\1\128\128\128\128\16") .. custom(".debug_line", ""), "Wasm u32 LEB128 overflows" },
            { image(), "Wasm image has no .debug_line section" },
            { with_lines("\1\0"), "truncated .debug_line value" },
            { with_lines("\255\255\255\255"), "64-bit DWARF .debug_line is unsupported" },
            { with_lines(string.pack("<I4", 100) .. "\4\0"), "truncated .debug_line unit" },
            { with_lines(unit("", { version = 5 })), "expected DWARF v4 .debug_line, found version 5" },
            { with_lines(string.pack("<I4I2I4", 6, 4, 50)), "truncated .debug_line header" },
            { with_lines(unit("", { max_ops = 2 })), "unsupported .debug_line header" },
            { with_lines(string.pack("<I4", #unterminated) .. unterminated), "unterminated .debug_line string" },
            { with_lines(fixtures.line_unit({}, { { "a.c", 3 } }, "")), "invalid .debug_line directory index" },
            { with_lines(fixtures.line_unit({}, files, L.set_address(2) .. L.set_file(9) .. L.copy)),
                "a .debug_line row names an undefined file" },
            { with_lines(fixtures.line_unit({}, files, "\0\9\2\0")), "truncated .debug_line extended opcode" },
            { with_lines(fixtures.line_unit({}, files, "\0\0")), "truncated .debug_line extended opcode" },
            { with_lines(fixtures.line_unit({}, files, "\0\11\2" .. string.rep("\0", 10))),
                "invalid .debug_line address size" },
            { with_lines(fixtures.line_unit({}, files, L.set_address(2) .. L.copy)), "unterminated .debug_line sequence" },
            { with_lines(fixtures.line_unit({}, files, "\9\1")), "truncated .debug_line value" },
            { with_lines(fixtures.line_unit({}, files, "\2")), "truncated LEB128 value" },
            { with_lines(fixtures.line_unit({}, files, "\0" .. string.rep("\128", 5) .. "\0")),
                "LEB128 value is too long" },
        }) do
            local stripped, err = trace.dwarf_map(case[1], "t.wasm.map", "t.wasm")
            assert.is_nil(stripped)
            assert.equal("t.wasm: " .. case[2], err)
        end
        local stripped, err = trace.dwarf_map(image(), "t.wasm.map")
        assert.is_nil(stripped)
        assert.equal("browser trace: Wasm image has no .debug_line section", err)
    end)

    it("checks that pre-mapped images carry no remaining .debug_* custom sections", function()
        local stripped = image(names("\1\0" .. text("run")) .. custom("sourceMappingURL", text("t.wasm.map")))
        assert.is_true(trace.check_stripped(stripped, "t.wasm"))
        for _, name in ipairs({ ".debug_line", ".debug_info", ".debug_abbrev" }) do
            local ok, err = trace.check_stripped(image(custom(name, "data")), "t.wasm")
            assert.is_nil(ok)
            assert.equal("t.wasm: unstripped DWARF section in pre-mapped image: " .. name, err)
        end
        for _, case in ipairs({
            { nil, "invalid Wasm header" },
            { HEADER .. "\10\5\0", "truncated Wasm section" },
            { HEADER .. "\10\128", "truncated LEB128 value" },
            { HEADER .. "\0" .. string.rep("\128", 5) .. "\0", "LEB128 value is too long" },
            { HEADER .. "\0\128\128\128\128\16", "Wasm u32 LEB128 overflows" },
            { HEADER .. "\0" .. string.rep("\255", 9) .. "\1", "LEB128 value is too long" },
            { HEADER .. section(0, "\5ab"), "truncated Wasm custom section name" },
            { HEADER .. section(0, string.rep("\128", 5) .. "\0"), "LEB128 value is too long" },
            { HEADER .. section(0, "\128\128\128\128\16"), "Wasm u32 LEB128 overflows" },
        }) do
            local ok, err = trace.check_stripped(case[1], "t.wasm")
            assert.is_nil(ok)
            assert.equal("t.wasm: " .. case[2], err)
        end
    end)

    it("matches reference VLQ and LEB128 encoding across 1-byte and cache boundaries", function()
        local L = fixtures.line
        -- Exercise signed/unsigned 1-byte and multi-byte LEB128 boundaries and
        -- VLQ_CACHE edges (-2049..-2048, -16..-15, 0, 15..16, 2048..2049, 100000).
        local deltas = { 0, 1, 15, 16, 63, 64, 127, 128, 2048, 2049, -1, -15, -16, -64, -65, -2048, -2049, 100000 }
        local body_size = #deltas * 4 + 4
        local program = L.set_address(2)
        local cur_addr, cur_line = 2, 1
        local expected_rows = {}
        for _, d in ipairs(deltas) do
            local step = d
            if cur_line + step <= 0 then step = 5000 - cur_line end
            cur_line = cur_line + step
            program = program .. L.advance_line(step) .. L.copy .. L.advance_pc(4)
            expected_rows[#expected_rows + 1] = { cur_addr, cur_line }
            cur_addr = cur_addr + 4
        end
        program = program .. L.end_sequence
        local body = "\0" .. string.rep("\1", body_size - 2) .. "\11"
        local code_sec = section(10, "\1" .. leb(#body) .. body)
        local wasm = HEADER .. section(3, "\1\0") .. code_sec ..
            custom(".debug_line", fixtures.line_unit({}, { { "edge.titan", 0 } }, program))
        local stripped, map = assert(trace.dwarf_map(wasm, "edge.wasm.map", "edge.wasm"))
        local code_offset = #HEADER + #section(3, "\1\0") + (#code_sec - (#body + 1 + #leb(#body)))
        local segs, prev_g, prev_l = {}, 0, 0
        for _, row in ipairs(expected_rows) do
            local g = code_offset + row[1]
            local l = row[2] - 1
            segs[#segs + 1] = vlq(g - prev_g) .. vlq(0) .. vlq(l - prev_l) .. vlq(0)
            prev_g, prev_l = g, l
        end
        segs[#segs + 1] = vlq(code_offset + cur_addr - prev_g)
        assert.equal('{"version":3,"sources":["edge.titan"],"names":[],"mappings":"' ..
            table.concat(segs, ",") .. '"}', map)
        local _, table_bytes = assert(trace.rewrite(stripped, map, ID, "edge.wasm.map"))
        assert.equal("TTRC", table_bytes:sub(1, 4))
    end)
end)
end

describe("native C browsertrace parity and hardening", function()
    local L, custom = fixtures.line, fixtures.custom_section
    local cdriver = require "c-parser.cdriver"
    local lfs = require "lfs"
    local platform = require "titan-compiler.platform"
    local installed_prefix = require "spec.support.installed_prefix"
    local support = require "titan"

    local function with_native(enabled, fn)
        local previous = trace._set_native(enabled)
        local ok, a, b, c = pcall(fn)
        trace._set_native(previous)
        if not ok then error(a, 0) end
        return a, b, c
    end

    local function assert_same_pair(fn)
        local ca, cb = with_native(true, fn)
        local la, lb = with_native(false, fn)
        assert.equal(la, ca)
        assert.equal(lb, cb)
        return ca, cb
    end

    local function remove_tree(dir)
        local mode = lfs.symlinkattributes(dir, "mode")
        if mode == "directory" then
            for entry in lfs.dir(dir) do
                if entry ~= "." and entry ~= ".." then
                    remove_tree(dir .. "/" .. entry)
                end
            end
            assert.truthy(lfs.rmdir(dir))
        elseif mode then
            assert.truthy(os.remove(dir))
        end
    end

    it("exposes native C browsertrace helpers in the host compiler support module", function()
        assert.is_true(trace._native_available())
        assert.is_function(support._browsertrace_dwarf_map)
        assert.is_function(support._browsertrace_build_trace)
        assert.is_function(support._browsertrace_scan_json_string)
    end)

    it("matches pure Lua byte-for-byte on empty, quoted, large-URL, multi-directory, and edge-VLQ maps (P3-D1)", function()
        -- 1. Empty map (0 sources, 0 mappings)
        local empty_wasm = image(custom(".debug_line", fixtures.line_unit({}, {}, "")))
        local empty_img, empty_map = assert_same_pair(function()
            return trace.dwarf_map(empty_wasm, "empty.wasm.map", "empty.wasm")
        end)
        assert.equal('{"version":3,"sources":[],"names":[],"mappings":""}', empty_map)
        local empty_final, empty_tbl = assert_same_pair(function()
            return trace.rewrite(empty_img, empty_map, ID, "empty.wasm.map")
        end)
        assert_same_pair(function() return trace.trace_table(empty_final) end)
        assert.equal("TTRC", empty_tbl:sub(1, 4))

        -- 2. JSON string quoting for control bytes (< 0x20), backslash, quote, UTF-8,
        --    plus large map_name (> 20 KiB) and existing sourceMappingURL replacement.
        local tricky_dir = 'dir"a\\b'
        local tricky_file = "ctrl\1\10\31\"\\.titan"
        local utf8_file = "café_🚀.titan"
        local prog = L.set_address(2) .. L.advance_line(4) .. L.copy ..
            L.advance_pc(1) .. L.set_file(2) .. L.advance_line(2) .. L.copy ..
            L.advance_pc(1) .. L.end_sequence ..
            L.set_address(5) .. L.set_file(3) .. L.advance_line(7) .. L.copy ..
            L.advance_pc(3) .. L.end_sequence
        local quoted_wasm = HEADER .. FUNCTIONS .. CODE ..
            names("\2\0" .. text("f_one") .. "\1" .. text("f_two")) ..
            custom("sourceMappingURL", text("stale.map")) ..
            custom(".debug_line", fixtures.line_unit({ tricky_dir }, {
                { tricky_file, 1 },
                { utf8_file, 0 },
                { "C:\\sub\\dup.titan", 0 },
            }, prog))
        local big_url = string.rep("u", 20480) .. ".wasm.map"
        local q_img, q_map = assert_same_pair(function()
            return trace.dwarf_map(quoted_wasm, big_url, "quoted.wasm")
        end)
        assert.truthy(q_map:find("\\u0001\\u000a\\u001f\\u0022\\u005c.titan", 1, true), q_map)
        assert.truthy(q_map:find("café_🚀.titan", 1, true), q_map)
        local q_final, q_tbl = assert_same_pair(function()
            return trace.rewrite(q_img, q_map, ID, "quoted.wasm.map")
        end)
        local q_tbl2 = assert_same_pair(function() return trace.trace_table(q_final) end)
        assert.equal(q_tbl, q_tbl2)

        -- 3. Edge VLQ / LEB128 deltas and interleaved non-.titan / duplicate-basename .titan files.
        local deltas = { 0, 1, 15, 16, 63, 64, 127, 128, 2048, 2049, -1, -15, -16, -64, -65, -2048, -2049, 100000 }
        local body_size = #deltas * 4 + 4
        local eprog = L.set_address(2)
        local cur_line = 1
        for i, d in ipairs(deltas) do
            local step = d
            if cur_line + step <= 0 then step = 5000 - cur_line end
            cur_line = cur_line + step
            eprog = eprog .. L.set_file(((i - 1) % 3) + 1) .. L.advance_line(step) .. L.copy .. L.advance_pc(4)
        end
        eprog = eprog .. L.end_sequence
        local body = "\0" .. string.rep("\1", body_size - 2) .. "\11"
        local edge_wasm = HEADER .. section(3, "\1\0") .. section(10, "\1" .. leb(#body) .. body) ..
            names("\1\0" .. text("edge_fn")) ..
            custom(".debug_line", fixtures.line_unit({}, {
                { "a/shared.titan", 0 },
                { "runtime/helper.c", 0 },
                { "b\\shared.titan", 0 },
            }, eprog))
        local e_img, e_map = assert_same_pair(function()
            return trace.dwarf_map(edge_wasm, "edge.wasm.map", "edge.wasm")
        end)
        local e_final, e_tbl = assert_same_pair(function()
            return trace.rewrite(e_img, e_map, ID, "edge.wasm.map")
        end)
        local e_tbl2 = assert_same_pair(function() return trace.trace_table(e_final) end)
        assert.equal(e_tbl, e_tbl2)
    end)

    it("breaks equal-span zero-length sequence ties deterministically and rejects undefined files in discarded sequences (P3-D3)", function()
        -- Four distinct zero-span live sequences at the exact same address (2..2):
        -- order must be deterministic A, B, C, D in both C and Lua.
        local seqs = L.set_address(2) .. L.set_file(1) .. L.advance_line(1) .. L.copy .. L.end_sequence ..
            L.set_address(2) .. L.set_file(2) .. L.advance_line(2) .. L.copy .. L.end_sequence ..
            L.set_address(2) .. L.set_file(3) .. L.advance_line(3) .. L.copy .. L.end_sequence ..
            L.set_address(2) .. L.set_file(4) .. L.advance_line(4) .. L.copy .. L.end_sequence
        local tie_wasm = image(custom(".debug_line", fixtures.line_unit({}, {
            { "a.titan", 0 }, { "b.titan", 0 }, { "c.titan", 0 }, { "d.titan", 0 },
        }, seqs)))
        local _, tie_map = assert_same_pair(function()
            return trace.dwarf_map(tie_wasm, "tie.wasm.map", "tie.wasm")
        end)
        assert.truthy(tie_map:find('"sources":["a.titan","b.titan","c.titan","d.titan"]', 1, true), tie_map)

        -- Overlapping sequences: unique owner survives while duplicate owners drop.
        local overlap = L.set_address(2) .. L.set_file(1) .. L.copy .. L.advance_pc(2) .. L.end_sequence ..
            L.set_address(2) .. L.set_file(2) .. L.copy .. L.advance_pc(1) .. L.end_sequence ..
            L.set_address(5) .. L.set_file(3) .. L.copy .. L.advance_pc(3) .. L.end_sequence ..
            L.set_address(5) .. L.set_file(4) .. L.copy .. L.advance_pc(3) .. L.end_sequence
        local overlap_wasm = image(custom(".debug_line", fixtures.line_unit({}, {
            { "owner.titan", 0 }, { "partial.titan", 0 }, { "dup1.titan", 0 }, { "dup2.titan", 0 },
        }, overlap)))
        local _, overlap_map = assert_same_pair(function()
            return trace.dwarf_map(overlap_wasm, "ov.wasm.map", "ov.wasm")
        end)
        assert.truthy(overlap_map:find('"sources":["owner.titan"]', 1, true), overlap_map)

        -- Undefined file inside a tombstoned (dead) sequence AND inside a backwards sequence
        -- must still be rejected by both C and Lua.
        local dead_undef = image(custom(".debug_line", fixtures.line_unit({}, { { "ok.titan", 0 } },
            L.set_address(0xffff0000) .. L.set_file(9) .. L.copy .. L.end_sequence)))
        local d_res, d_err = assert_same_pair(function()
            return trace.dwarf_map(dead_undef, "dead.wasm.map", "dead.wasm")
        end)
        assert.is_nil(d_res)
        assert.equal("dead.wasm: a .debug_line row names an undefined file", d_err)

        local back_undef = image(custom(".debug_line", fixtures.line_unit({}, { { "ok.titan", 0 } },
            L.set_address(4) .. L.copy .. L.set_address(2) .. L.set_file(9) .. L.copy .. L.end_sequence)))
        local b_res, b_err = assert_same_pair(function()
            return trace.dwarf_map(back_undef, "back.wasm.map", "back.wasm")
        end)
        assert.is_nil(b_res)
        assert.equal("back.wasm: a .debug_line row names an undefined file", b_err)
    end)

    it("matches pure Lua error precedence and messages across mixed-invalid inputs (P3-D5)", function()
        local valid_wasm = image(custom(".debug_line",
            fixtures.line_unit({}, { { "a.titan", 0 } }, L.set_address(2) .. L.copy .. L.end_sequence)))

        -- 1. Invalid Wasm header wins over non-string map_name in both C and Lua.
        local bad_urls_1 = table.pack(nil, 42, {})
        local checked_1 = 0
        for i = 1, bad_urls_1.n do
            checked_1 = checked_1 + 1
            local bad_url = bad_urls_1[i]
            local res, err = assert_same_pair(function()
                return trace.dwarf_map("not-wasm", bad_url, "bad.wasm")
            end)
            assert.is_nil(res)
            assert.equal("bad.wasm: invalid Wasm header", err)
        end
        assert.equal(3, checked_1)

        -- 2. Valid Wasm + valid .debug_line + non-string map_name -> identical late URL error.
        local bad_urls_2 = table.pack(nil, 42, false, {})
        local checked_2 = 0
        for i = 1, bad_urls_2.n do
            checked_2 = checked_2 + 1
            local bad_url = bad_urls_2[i]
            local res, err = assert_same_pair(function()
                return trace.dwarf_map(valid_wasm, bad_url, "late.wasm")
            end)
            assert.is_nil(res)
            assert.equal("late.wasm: invalid source-map URL", err)
        end
        assert.equal(4, checked_2)
        local def_res, def_err = assert_same_pair(function()
            return trace.dwarf_map(valid_wasm, nil)
        end)
        assert.is_nil(def_res)
        assert.equal("browser trace: invalid source-map URL", def_err)

        -- 3. DW_LNE_set_address size == 1 (0 address bytes) rejected identically.
        local addr1_wasm = image(custom(".debug_line",
            fixtures.line_unit({}, { { "a.titan", 0 } }, "\0\1\2" .. L.end_sequence)))
        local a1_res, a1_err = assert_same_pair(function()
            return trace.dwarf_map(addr1_wasm, "a1.wasm.map", "a1.wasm")
        end)
        assert.is_nil(a1_res)
        assert.equal("a1.wasm: invalid .debug_line address size", a1_err)

        -- 4. Mixed-invalid trace_table: bad VLQ mappings + mismatched fn_count must report
        --    the unprefixed VLQ error first (not function-count mismatch) in both C and Lua.
        local mixed_bad_map = '{"version":3,"sources":["a.titan"],"names":[],"mappings":"!",' ..
            '"x_titan_image":"' .. ID .. '","x_titan_function_imports":0,' ..
            '"x_titan_function_ranges":[[10,12]],"x_titan_function_names":["a","b","extra"]}'
        local m_res, m_err = assert_same_pair(function()
            return trace.trace_table(mixed_bad_map)
        end)
        assert.is_nil(m_res)
        assert.equal("invalid source-map VLQ", m_err)

        -- 5. Representative malformed dwarf_map & trace_table parity matrix.
        local files_one = { { "a.c", 0 } }
        for _, bad in ipairs({
            HEADER .. "\10\128",
            HEADER .. "\10" .. string.rep("\128", 5) .. "\0",
            HEADER .. "\0\128\128\128\128\16",
            image(custom(".debug_line", "") .. custom(".debug_line", "")),
            HEADER .. custom(".debug_line", ""),
            image(),
            image(custom(".debug_line", "\255\255\255\255")),
            image(custom(".debug_line", fixtures.line_unit({}, files_one, "", { version = 5 }))),
            image(custom(".debug_line", fixtures.line_unit({}, files_one, "", { max_ops = 2 }))),
            image(custom(".debug_line", fixtures.line_unit({}, { { "a.c", 3 } }, ""))),
            image(custom(".debug_line", fixtures.line_unit({}, files_one, L.set_address(2) .. L.copy))),
            image(custom(".debug_line", fixtures.line_unit({}, files_one, "\0\0"))),
        }) do
            local r, e = assert_same_pair(function()
                return trace.dwarf_map(bad, "m.wasm.map", "m.wasm")
            end)
            assert.is_nil(r)
            assert.truthy(e:find("^m%.wasm: "), e)
        end

        local base_ext = '"x_titan_image":"' .. ID .. '","x_titan_function_imports":0,' ..
            '"x_titan_function_ranges":[[10,12]],"x_titan_function_names":["f"]'
        for _, bad_mappings in ipairs({
            ",",
            "A,",
            "A;A",
            "AAAA,D",
            "AA",
            "AAAAA,AAA",
            "ACAA",
            "AADA",
            "AAAAB",
            "////////",
            "g////////",
        }) do
            local doc = '{"version":3,"sources":["a.titan"],"names":[],"mappings":"' ..
                bad_mappings .. '",' .. base_ext .. '}'
            local r, e = assert_same_pair(function() return trace.trace_table(doc) end)
            assert.is_nil(r)
            assert.is_string(e)
        end
    end)

    it("returns a single-origin (nil, err) pair when a native backend helper raises (P3-C2)", function()
        local saved_support = package.loaded["titan"]
        local saved_bt = package.loaded["titan-compiler.browsertrace"]
        finally(function()
            package.loaded["titan"] = saved_support
            package.loaded["titan-compiler.browsertrace"] = saved_bt
        end)

        package.loaded["titan"] = {
            _browsertrace_dwarf_map = function() error("forced native dwarf failure", 0) end,
            _browsertrace_build_trace = function() error("forced native trace failure", 0) end,
            _browsertrace_scan_json_string = support._browsertrace_scan_json_string,
        }
        package.loaded["titan-compiler.browsertrace"] = nil
        local fresh = require "titan-compiler.browsertrace"
        assert.is_true(fresh._native_available())

        local valid_wasm = image(custom(".debug_line",
            fixtures.line_unit({}, { { "a.titan", 0 } }, L.set_address(2) .. L.copy .. L.end_sequence)))
        local img, err = fresh.dwarf_map(valid_wasm, "t.wasm.map", "oom.wasm")
        assert.is_nil(img)
        assert.equal("oom.wasm: forced native dwarf failure", err)

        local img2, err2 = fresh.dwarf_map(valid_wasm, "t.wasm.map")
        assert.is_nil(img2)
        assert.equal("browser trace: forced native dwarf failure", err2)

        local rw, rw_err = fresh.rewrite(image(), MAP, ID, "oom.wasm.map")
        assert.is_nil(rw)
        assert.equal("oom.wasm.map: forced native trace failure", rw_err)

        local ext_map = '{"version":3,"sources":["a.titan"],"names":[],"mappings":"UAAA",' ..
            '"x_titan_image":"' .. ID .. '","x_titan_function_imports":0,' ..
            '"x_titan_function_ranges":[[10,12]],"x_titan_function_names":["f"]}'
        local tbl, tbl_err = fresh.trace_table(ext_map)
        assert.is_nil(tbl)
        assert.equal("forced native trace failure", tbl_err)
    end)

    it("handles wide 64-bit positions and non-coerced arguments safely in direct helpers (P3-D4, P3-D5)", function()
        local sample = 'hello"world'
        for _, case in ipairs({
            { -5, 6, true },
            { 0, 6, true },
            { 1, 6, true },
            { 6, 6, true },
            { 7, #sample + 1, false },
            { #sample, #sample + 1, false },
            { #sample + 1, #sample + 1, false },
            { 0x100000001, #sample + 1, false },
            { 0x100000002, #sample + 1, false },
            { math.maxinteger, #sample + 1, false },
            { math.mininteger, 6, true },
        }) do
            local stop, ascii_close = support._browsertrace_scan_json_string(sample, case[1])
            assert.equal(case[2], stop, "pos=" .. tostring(case[1]))
            assert.equal(case[3], ascii_close, "pos=" .. tostring(case[1]))
        end
        -- Stops on non-ASCII, backslash, and control characters with ascii_close = false.
        local s1, c1 = support._browsertrace_scan_json_string('ab\\n"', 1)
        assert.equal(3, s1); assert.is_false(c1)
        local s2, c2 = support._browsertrace_scan_json_string('ab\nc"', 1)
        assert.equal(3, s2); assert.is_false(c2)
        local s3, c3 = support._browsertrace_scan_json_string('abé"', 1)
        assert.equal(3, s3); assert.is_false(c3)
        -- Rejects coerced non-string / non-integer arguments.
        assert.has_error(function() support._browsertrace_scan_json_string(123, 1) end)
        assert.has_error(function() support._browsertrace_scan_json_string("a", "1") end)
        assert.has_error(function() support._browsertrace_scan_json_string("a", 1.5) end)
        assert.has_error(function()
            support._browsertrace_build_trace(123, {}, 0, {}, ID, 0, {}, 0)
        end)
        assert.has_error(function()
            support._browsertrace_build_trace("", {}, "0", {}, ID, 0, {}, 0)
        end)
    end)

    it("snapshots mutable tables deterministically at luaL_buffinitsize, catches dwarf_map OOM as a pair, and frees all buffers (P3-C1, P3-C2, P3-C3)", function()
        local root = assert(temporary.name("_bt_p3_d2"))
        os.remove(root)
        assert.truthy(lfs.mkdir(root))
        finally(function() remove_tree(root) end)

        local prefix = installed_prefix.active()
        local source_path = root .. "/bt_reentry_oom.c"
        local exe_path = root .. "/bt_reentry_oom" .. (platform.windows and ".exe" or "")
        local harness = [=[
#include <assert.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "lua.h"
#include "lauxlib.h"
#include "lualib.h"

typedef struct {
  lua_Alloc delegate;
  void *delegate_ud;
  int fail_large;
  size_t fail_threshold;
  int oom_fired;
} TestAlloc;

static void *test_alloc(void *ud, void *ptr, size_t osize, size_t nsize) {
  TestAlloc *a = (TestAlloc *)ud;
  if (a->fail_large && ptr == NULL && nsize >= a->fail_threshold) {
    a->oom_fired++;
    return NULL;
  }
  return a->delegate(a->delegate_ud, ptr, osize, nsize);
}

typedef struct {
  int armed;
  int hook_calls;
  int fired;
  int sources_ref;
  int fn_names_ref;
} MutatorState;

static MutatorState g_mut;

static int gc_mutator(lua_State *L) {
  if (!g_mut.armed) return 0;
  g_mut.fired++;
  lua_rawgeti(L, LUA_REGISTRYINDEX, g_mut.sources_ref);
  lua_pushliteral(L, "MUTATED_SOURCE_LONGER_THAN_SNAPSHOT.titan");
  lua_rawseti(L, -2, 1);
  lua_pop(L, 1);
  lua_rawgeti(L, LUA_REGISTRYINDEX, g_mut.fn_names_ref);
  lua_pushliteral(L, "MUTATED_FN_NAME_THAT_WOULD_CORRUPT_AND_OVERFLOW_IF_REREAD");
  lua_rawseti(L, -2, 1);
  lua_pushnil(L);
  lua_rawseti(L, -2, 2);
  lua_pop(L, 1);
  return 0;
}

/* Test-only shim at the exact return-from-luaL_buffinitsize boundary: runs a
** full GC synchronously after the output buffer is allocated and strictly
** BEFORE bt_writer writes any bytes into it. If titan_browsertrace_build_trace
** reread sources[] or fn_names[] while writing, this deterministically fails. */
static char *test_buffinitsize_hook(lua_State *L, luaL_Buffer *B, size_t sz) {
  char *out = luaL_buffinitsize(L, B, sz);
  if (g_mut.armed) {
    g_mut.hook_calls++;
    assert(g_mut.fired == 0);
    lua_gc(L, LUA_GCCOLLECT);
    assert(g_mut.fired > 0);
  }
  return out;
}

#define luaL_buffinitsize(L, B, sz) test_buffinitsize_hook((L), (B), (sz))
#include "titan_browsertrace.h"
#undef luaL_buffinitsize

static void push_build_args(lua_State *L, size_t fn_len,
                            int *out_sources_ref, int *out_fn_ref) {
  char *big = (char *)malloc(fn_len);
  assert(big != NULL);
  memset(big, 'x', fn_len);
  memcpy(big, "fn_alpha_", 9);

  /* 1: mappings (body 1 at pc=10 -> src 0 line 0 col 0; body 2 at pc=20 -> src 1 line 1 col 0) */
  lua_pushliteral(L, "UAAA,UCCA");
  /* 2: sources */
  lua_createtable(L, 2, 0);
  lua_pushliteral(L, "dir/alpha.titan");
  lua_rawseti(L, -2, 1);
  lua_pushliteral(L, "dir/beta.titan");
  lua_rawseti(L, -2, 2);
  if (out_sources_ref) {
    lua_pushvalue(L, -1);
    *out_sources_ref = luaL_ref(L, LUA_REGISTRYINDEX);
  }
  /* 3: num_names */
  lua_pushinteger(L, 0);
  /* 4: ranges */
  lua_createtable(L, 2, 0);
  lua_createtable(L, 2, 0);
  lua_pushinteger(L, 10); lua_rawseti(L, -2, 1);
  lua_pushinteger(L, 20); lua_rawseti(L, -2, 2);
  lua_rawseti(L, -2, 1);
  lua_createtable(L, 2, 0);
  lua_pushinteger(L, 20); lua_rawseti(L, -2, 1);
  lua_pushinteger(L, 30); lua_rawseti(L, -2, 2);
  lua_rawseti(L, -2, 2);
  /* 5: identity (64 hex chars) */
  lua_pushliteral(L, "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
  /* 6: imports */
  lua_pushinteger(L, 0);
  /* 7: fn_names */
  lua_createtable(L, 2, 0);
  lua_pushlstring(L, big, fn_len);
  lua_rawseti(L, -2, 1);
  memcpy(big, "fn_beta__", 9);
  lua_pushlstring(L, big, fn_len);
  lua_rawseti(L, -2, 2);
  if (out_fn_ref) {
    lua_pushvalue(L, -1);
    *out_fn_ref = luaL_ref(L, LUA_REGISTRYINDEX);
  }
  /* 8: fn_count */
  lua_pushinteger(L, 2);
  free(big);
}

static void test_gc_reentry_snapshot(void) {
  TestAlloc ta;
  lua_State *L = luaL_newstate();
  size_t expected_len = 0, got_len = 0;
  const char *expected_ptr, *got_ptr;
  char *expected_copy;

  assert(L != NULL);
  luaL_openlibs(L);
  memset(&ta, 0, sizeof(ta));
  ta.delegate = lua_getallocf(L, &ta.delegate_ud);
  lua_setallocf(L, test_alloc, &ta);

  lua_newtable(L);
  titan_browsertrace_register(L);
  lua_setglobal(L, "titan");

  /* 1. Compute reference clean TTRC. */
  lua_getglobal(L, "titan");
  lua_getfield(L, -1, "_browsertrace_build_trace");
  push_build_args(L, 131072u, NULL, NULL);
  assert(lua_pcall(L, 8, 2, 0) == LUA_OK);
  if (lua_isnil(L, -2)) {
    fprintf(stderr, "unexpected build_trace error: %s\n", lua_tostring(L, -1));
    abort();
  }
  lua_pop(L, 1);
  expected_ptr = lua_tolstring(L, -1, &expected_len);
  assert(expected_ptr != NULL && expected_len > 262144u);
  expected_copy = (char *)malloc(expected_len);
  assert(expected_copy != NULL);
  memcpy(expected_copy, expected_ptr, expected_len);
  lua_pop(L, 2);

  /* 2. Arm finalizers that mutate sources[] and fn_names[] synchronously at the
  **    exact return-from-luaL_buffinitsize boundary before bt_writer writes. */
  lua_gc(L, LUA_GCCOLLECT);
  lua_gc(L, LUA_GCSTOP);

  memset(&g_mut, 0, sizeof(g_mut));
  g_mut.sources_ref = LUA_NOREF;
  g_mut.fn_names_ref = LUA_NOREF;

  lua_getglobal(L, "titan");
  lua_getfield(L, -1, "_browsertrace_build_trace");
  push_build_args(L, 131072u, &g_mut.sources_ref, &g_mut.fn_names_ref);

  /* Allocate dead table with __gc = gc_mutator while GC is stopped so it runs
  ** ONLY inside test_buffinitsize_hook's synchronous lua_gc(L, LUA_GCCOLLECT). */
  lua_createtable(L, 0, 1);
  lua_pushcfunction(L, gc_mutator);
  lua_setfield(L, -2, "__gc");
  lua_newtable(L);
  lua_pushvalue(L, -2);
  lua_setmetatable(L, -2);
  lua_pop(L, 2);

  g_mut.armed = 1;
  assert(lua_pcall(L, 8, 1, 0) == LUA_OK);
  g_mut.armed = 0;

  /* Proof that the hook ran exactly once, fired gc_mutator before bt_writer
  ** wrote any output bytes, mutated the live Lua tables, and still produced
  ** the exact immutable snapshot bytes. */
  assert(g_mut.hook_calls == 1);
  assert(g_mut.fired == 1);

  got_ptr = lua_tolstring(L, -1, &got_len);
  assert(got_len == expected_len);
  assert(memcmp(got_ptr, expected_copy, expected_len) == 0);

  lua_rawgeti(L, LUA_REGISTRYINDEX, g_mut.sources_ref);
  lua_rawgeti(L, -1, 1);
  assert(strcmp(lua_tostring(L, -1),
                "MUTATED_SOURCE_LONGER_THAN_SNAPSHOT.titan") == 0);
  lua_pop(L, 2);

  lua_rawgeti(L, LUA_REGISTRYINDEX, g_mut.fn_names_ref);
  lua_rawgeti(L, -1, 1);
  assert(strcmp(lua_tostring(L, -1),
                "MUTATED_FN_NAME_THAT_WOULD_CORRUPT_AND_OVERFLOW_IF_REREAD") == 0);
  lua_pop(L, 1);
  lua_rawgeti(L, -1, 2);
  assert(lua_isnil(L, -1));
  lua_pop(L, 2);

  luaL_unref(L, LUA_REGISTRYINDEX, g_mut.sources_ref);
  luaL_unref(L, LUA_REGISTRYINDEX, g_mut.fn_names_ref);
  free(expected_copy);
  lua_setallocf(L, ta.delegate, ta.delegate_ud);
  lua_close(L);
}
static void test_oom_guard_cleanup(const char *bt_lua_path) {
  /* Minimal valid Wasm with code section (1 body of 3 bytes) + .debug_line section. */
  static const unsigned char WASM[] = {
    0x00,'a','s','m', 1,0,0,0,
    /* type/function section id=3 len=2 count=1 type=0 */
    3, 2, 1, 0,
    /* code section id=10 len=5 count=1 body_len=3 (0 locals, nop, end) */
    10, 5, 1, 3, 0, 1, 11,
    /* custom .debug_line section (empty payload) */
    0, 12, 11, '.','d','e','b','u','g','_','l','i','n','e'
  };
  TestAlloc ta;
  lua_State *L = luaL_newstate();
  char *big_url;
  int status;

  assert(L != NULL);
  luaL_openlibs(L);
  memset(&ta, 0, sizeof(ta));
  ta.delegate = lua_getallocf(L, &ta.delegate_ud);
  lua_setallocf(L, test_alloc, &ta);

  lua_newtable(L);
  titan_browsertrace_register(L);
  lua_setglobal(L, "titan");

  /* 1. OOM inside _browsertrace_build_trace luaL_buffinitsize. */
  lua_getglobal(L, "titan");
  lua_getfield(L, -1, "_browsertrace_build_trace");
  push_build_args(L, 16384u, NULL, NULL);
  ta.fail_large = 1;
  ta.fail_threshold = 8192u;
  ta.oom_fired = 0;
  status = lua_pcall(L, 8, 1, 0);
  ta.fail_large = 0;
  assert(status == LUA_ERRMEM);
  assert(ta.oom_fired > 0);
  lua_pop(L, 2);
  lua_gc(L, LUA_GCCOLLECT);

  /* 2. OOM inside _browsertrace_dwarf_map luaL_buffinitsize. */
  big_url = (char *)malloc(16384u);
  assert(big_url != NULL);
  memset(big_url, 'm', 16384u);
  lua_getglobal(L, "titan");
  lua_getfield(L, -1, "_browsertrace_dwarf_map");
  lua_pushlstring(L, (const char *)WASM, sizeof(WASM));
  lua_pushlstring(L, big_url, 16384u);
  free(big_url);
  ta.fail_large = 1;
  ta.fail_threshold = 8192u;
  ta.oom_fired = 0;
  status = lua_pcall(L, 2, 2, 0);
  ta.fail_large = 0;
  assert(status == LUA_ERRMEM);
  assert(ta.oom_fired > 0);
  lua_pop(L, 2);
  lua_gc(L, LUA_GCCOLLECT);

  /* 3. Public browsertrace.dwarf_map() catches real C LUA_ERRMEM and returns
  **    a recoverable (nil, "oom.wasm: not enough memory") pair with one origin. */
  luaL_getsubtable(L, LUA_REGISTRYINDEX, LUA_LOADED_TABLE);
  lua_getglobal(L, "titan");
  lua_setfield(L, -2, "titan");
  lua_newtable(L);
  lua_setfield(L, -2, "titan-compiler.staticmetadata");
  lua_newtable(L);
  lua_setfield(L, -2, "titan-compiler.incremental");
  lua_pop(L, 1);

  assert(luaL_dofile(L, bt_lua_path) == LUA_OK);
  assert(lua_istable(L, -1));
  lua_getfield(L, -1, "_native_available");
  assert(lua_pcall(L, 0, 1, 0) == LUA_OK && lua_toboolean(L, -1));
  lua_pop(L, 1);

  big_url = (char *)malloc(16384u);
  assert(big_url != NULL);
  memset(big_url, 'q', 16384u);
  lua_getfield(L, -1, "dwarf_map");
  lua_pushlstring(L, (const char *)WASM, sizeof(WASM));
  lua_pushlstring(L, big_url, 16384u);
  lua_pushliteral(L, "oom.wasm");
  free(big_url);
  ta.fail_large = 1;
  ta.fail_threshold = 8192u;
  ta.oom_fired = 0;
  status = lua_pcall(L, 3, 2, 0);
  ta.fail_large = 0;
  assert(status == LUA_OK);
  assert(ta.oom_fired > 0);
  assert(lua_isnil(L, -2));
  assert(lua_type(L, -1) == LUA_TSTRING);
  assert(strcmp(lua_tostring(L, -1), "oom.wasm: not enough memory") == 0);
  lua_pop(L, 2);
  lua_gc(L, LUA_GCCOLLECT);

  /* 4. Subsequent clean call succeeds after OOM recovery. */
  lua_getfield(L, -1, "dwarf_map");
  lua_pushlstring(L, (const char *)WASM, sizeof(WASM));
  lua_pushliteral(L, "ok.wasm.map");
  lua_pushliteral(L, "ok.wasm");
  assert(lua_pcall(L, 3, 2, 0) == LUA_OK);
  assert(lua_type(L, -2) == LUA_TSTRING);
  assert(lua_type(L, -1) == LUA_TSTRING);
  lua_pop(L, 3);

  lua_setallocf(L, ta.delegate, ta.delegate_ud);
  lua_close(L);
}

int main(int argc, char **argv) {
  assert(argc == 2);
  test_gc_reentry_snapshot();
  test_oom_guard_cleanup(argv[1]);
  puts("browsertrace reentry and oom ok");
  return 0;
}
]=]
        local fh = assert(io.open(source_path, "wb"))
        assert.truthy(fh:write(harness))
        assert.truthy(fh:close())

        local argv = assert(cdriver.split_shell_words(os.getenv("CC") or "cc"))
        for _, word in ipairs({
            "-std=c99", "-O2", "-fstrict-aliasing", "-Wstrict-aliasing=2",
            "-fno-lto", "-g", "-Wall", "-Wextra", "-Werror",
            "-Ititan-runtime", "-I" .. prefix .. "/include",
        }) do
            argv[#argv + 1] = word
        end
        local extra_cflags = os.getenv("TITAN_TEST_EXTRA_CFLAGS")
        if extra_cflags and extra_cflags ~= "" then
            for _, w in ipairs(assert(cdriver.split_shell_words(extra_cflags))) do
                argv[#argv + 1] = w
            end
        end
        if platform.windows then
            argv[#argv + 1] = "-DLUA_BUILD_AS_DLL"
        end
        argv[#argv + 1] = source_path
        argv[#argv + 1] = prefix .. (platform.windows and "/lib/liblua55.a" or "/lib/liblua.a")
        argv[#argv + 1] = "-o"
        argv[#argv + 1] = exe_path
        local extra_ldflags = os.getenv("TITAN_TEST_EXTRA_LDFLAGS")
        if extra_ldflags and extra_ldflags ~= "" then
            for _, w in ipairs(assert(cdriver.split_shell_words(extra_ldflags))) do
                argv[#argv + 1] = w
            end
        end
        if not platform.windows then
            argv[#argv + 1] = "-lm"
            local uname = compiler_io.new_sync():run({ "uname", "-s" })
            if not (uname.ok and uname.output and uname.output:match("^Darwin")) then
                argv[#argv + 1] = "-ldl"
            end
        end

        local build_res = compiler_io.new_sync():run(argv)
        assert.is_true(build_res.ok, build_res.output or build_res.diagnostic)
        local run_res = compiler_io.new_sync():run({ exe_path, "titan-compiler/browsertrace.lua" })
        assert.is_true(run_res.ok, run_res.output or run_res.diagnostic)
        assert.truthy((run_res.output or ""):find("browsertrace reentry and oom ok", 1, true),
            run_res.output)
    end)
end)
