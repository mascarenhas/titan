-- Test-only bridge from a pinned 0.6.7 archive to the declaration inputs of
-- compiler_tests.self_check. No owner implementation, raw ABI record, native
-- library, or 0.6.7 loader is exposed to the compiler under test.
local s0 = assert(os.getenv("TITAN_S0_PREFIX"), "set TITAN_S0_PREFIX")
package.path = s0 .. "/share/lua/5.5/?.lua;" .. s0 .. "/share/lua/5.5/?/init.lua"
package.cpath = s0 .. "/lib/lua/5.5/?." .. (package.config:sub(1, 1) == "\\" and "dll" or "so")
local driver = require "titan-compiler.driver"
local version = require "titan-compiler.version"
local metadata = require "titan-compiler.staticmetadata"
local selection = require "titan-compiler.source_selection"
local util = require "titan-compiler.util"
local sha256 = require "titan-compiler.sha256"
assert(version.TITAN_VERSION == "0.6.7" and version.TITAN_ABI_VERSION == "2", "wrong reference toolchain")
local target, archive, output = assert(arg[1]), assert(arg[2]), assert(arg[3])
local stdlib = arg[4] == "--stdlib"
local fixtures = arg[4] == "--lint-fixtures"
local out <close> = assert(io.open(output, "wb"))
local function text(s) assert(out:write(string.pack("<s4", s))) end
local function number(n) assert(out:write(string.pack("<I4", n))) end
local function flag(b) number(b and 1 or 0) end
local function ordered(map)
    local names = {}
    for name in pairs(map) do names[#names + 1] = name end
    table.sort(names, util.bytewise_less)
    return names
end
local function list(items, emit)
    number(items and #items or 0)
    for _, item in ipairs(items or {}) do emit(item) end
end

-- Resolve target members of each physical source family. Only the test
-- corpus layout is admitted: a flat module or one folder with its own main.
local priorities = {}
for i, label in ipairs(selection.target_labels(target)) do priorities[label] = i end
local selected = {}
for relative in io.lines() do
    local dir, base = relative:match("^(.-)([^/]+)$")
    local leaf, label, err = selection.classify(base)
    assert(leaf, err or relative)
    local rank = not label and math.huge or priorities[label]
    local key = dir .. leaf
    if rank and (not selected[key] or rank < selected[key].rank) then
        selected[key] = { rank = rank, relative = relative }
    end
end
local sources = {}
for _, key in ipairs(ordered(selected)) do
    local dir, leaf = key:match("^(.-)([^/]+)%.titan$")
    local owner = dir == "" and leaf or assert(dir:match("^([^/]+)/$"), "unexpected nested source: " .. dir)
    local module = (stdlib and "titan." or fixtures and "" or "titan-compiler.") .. owner
    local row = sources[module] or { contributors = {} }
    sources[module] = row
    if dir == "" or owner == leaf then
        assert(not row.main, "duplicate module main: " .. module)
        row.main = selected[key].relative
    else
        row.contributors[#row.contributors + 1] = selected[key].relative
    end
end

local scanned = assert(metadata.scan_archive(archive))
local format = assert(({ linux = "elf", browser = "wasm" })[target], "unknown SDK selection")
assert(#scanned.members > 0, "empty SDK archive")
for _, member in ipairs(scanned.members) do
    assert(member.fingerprint.format == format, "SDK target mismatch: " .. member.origin)
end
local function write_selection(names)
    list(names, function(module)
        local row = assert(sources[module], "missing source module: " .. module)
        text(module); text(assert(row.main, "missing folder main: " .. module)); list(row.contributors, text)
    end)
end
if stdlib then
    -- Unlike the compiler-source gate, use no compiled declaration at all.
    -- The independent provider inventory only identifies the selected roots.
    for name, row in pairs(sources) do
        assert(not row.main or scanned.entries[name], "unselected module main: " .. name)
    end
    write_selection(scanned.key_order)
    return
end
local protobuf = assert(scanned.entries["titan.protobuf"], "missing metered protobuf provider")
assert(sha256.hex(protobuf.types) == "db000cc362b1fa6af46307729b2a7c34b9e1d569d6a0a82ca2b1983cac64c9e6",
       "incorrect metered protobuf declaration snapshot")
local modules, owners, scopes = {}, {}, {}
local function scope_key(s)
    return table.concat({ s.modname, s.role, s.owner_fqtn or "", s.callable_name or "" }, "\0")
end
local function remember(decl)
    if decl.scope then scopes[scope_key(decl.scope)] = #decl.typeparams end
    if decl._tag == "Type.Record" or decl._tag == "Type.Union" or decl._tag == "Type.Interface" then
        owners[decl.name] = decl
        for _, method in pairs(decl.methods) do remember(method) end
        for _, fn in pairs(decl.functions or {}) do remember(fn) end
    end
end
for _, name in ipairs(scanned.key_order) do
    local entry = scanned.entries[name]
    assert(entry.abi == version.TITAN_ABI_VERSION, "wrong provider ABI for " .. name)
    local md = assert(driver.decode_module_interface(entry.types, name, archive))
    modules[name] = md
    for _, member in ipairs(md.members) do remember(member.type) end
    for _, ty in pairs(md.type_members) do remember(ty) end
end
local function owner(fqtn)
    local decl = assert(owners[fqtn], "unresolved owner: " .. fqtn)
    local module, name = fqtn:match("^(.+)%.([^.]+)$")
    text(module); text(name); text(decl._tag)
end
local function binder(scope)
    text(scope.modname); text(scope.role); text(scope.callable_name or "")
    flag(scope.owner_fqtn)
    if scope.owner_fqtn then owner(scope.owner_fqtn) end
    number(assert(scopes[scope_key(scope)]))
end
local function ctype(t)
    text(t._tag)
    if t._tag == "Type.CVoid" then return end
    if t._tag == "Type.CInteger" then
        text(t.spelling); number(t.rank); number(t.bits); flag(t.signed)
    elseif t._tag == "Type.CFloat" then text(t.spelling)
    elseif t._tag == "Type.CPointer" then
        local quals = {}
        for _, q in ipairs(t.quals or {}) do quals[q] = true end
        flag(quals.const); flag(quals.volatile); ctype(t.pointee)
    elseif t._tag == "Type.CFunction" then
        assert(not t.abi, "non-default SDK calling convention")
        list(t.params, ctype); ctype(t.ret); flag(t.vararg)
    elseif t._tag == "Type.CStruct" then
        assert(not t.complete and t.tagname == "lua_State", "nonportable public C tag")
        text(t.tagname)
    else error("unhandled C descriptor: " .. t._tag) end
end
local type_node
local function optional(t)
    flag(t)
    if t then type_node(t) end
end
local function signature(t)
    list(t.params, type_node); optional(t.varargtype)
    list(t.rettypes, type_node); optional(t.flexrettype)
end
local scalars = { ["Type.Nil"] = true, ["Type.Boolean"] = true, ["Type.String"] = true,
    ["Type.Float"] = true, ["Type.Integer"] = true, ["Type.Value"] = true }
type_node = function(t)
    local tag = t._tag
    if tag == "Type.COwned" then text(tag); flag(t.count); ctype(t.pointee); return end
    if tag:match("^Type%.C") then text("C"); ctype(t); return end
    text(tag)
    if scalars[tag] then return end
    if tag == "Type.Nominal" then owner(t.fqtn); list(t.args, type_node)
    elseif tag == "Type.Parameter" then binder(t.scope); number(t.index - 1); text(t.diagnostic_name)
    elseif tag == "Type.Array" then text(t.isconst.tag); type_node(t.elem)
    elseif tag == "Type.Map" then type_node(t.keys); type_node(t.values)
    elseif tag == "Type.Option" then type_node(t.base)
    elseif tag == "Type.Function" then signature(t)
    else error("unhandled public type " .. tag) end
end
local function scheme(t)
    flag(t.scope)
    if t.scope then
        binder(t.scope)
        list(t.typeparams, function(param) text(param.name); optional(param.constraint) end)
    end
end
local function callable(t, labels)
    scheme(t)
    local sig = t.signature or t
    local names = labels or t.paramnames or {}
    assert(#names == #sig.params, "missing SDK parameter labels for " .. (t.name or "function"))
    list(names, text); signature(sig)
end
local function field(f)
    text(f.name); type_node(f.type); flag(f.isconst); number(f.index)
end
local function nominal(t)
    owner(t.name); scheme(t)
    local own = {}
    if t._tag == "Type.Union" then
        number(t.nvariants)
        list(t.variants, function(v)
            text(v.name); number(v.index)
            list(v.parts, function(p) text(p.name); type_node(p.type); number(p.index - 1) end)
            callable(assert(t.functions[v.name])); own[v.name] = true
        end)
    else
        list(t.fields, field)
        if t._tag == "Type.Interface" then
            list(t.methods, function(m) text(m.name); callable(m) end)
            return
        end
        local ctor = t.functions.new
        flag(ctor and not t.custom_constructor and t.nfields == #t.fields)
        flag(ctor)
        if ctor then callable(ctor); own.new = true end
    end
    local members = {}
    for name, fn in pairs(t.functions) do if not own[name] then members[name] = fn end end
    for name, method in pairs(t.methods) do members[name] = method end
    list(ordered(members), function(key)
        local m = members[key]
        text(key); flag(m._tag == "Type.Method"); callable(m)
    end)
end

text("Titan public declarations"); text(version.TITAN_VERSION); text(version.TITAN_ABI_VERSION); text(target)
list(ordered(modules), function(name)
    local md = modules[name]
    text(name); text(sha256.binary(scanned.entries[name].types))
    list(md.members, function(member)
        text(member.name)
        local t = member.type
        if member._tag == "Type.ModuleVariable" then text("variable"); flag(member.isconst); type_node(t)
        elseif t._tag == "Type.Record" or t._tag == "Type.Union" then text("nominal"); nominal(t)
        elseif t._tag == "Type.CFunction" then text("raw"); ctype(t)
        else text("func"); callable(t, member.paramnames) end
    end)
    list(ordered(md.type_members), function(key)
        text(key)
        local item = md.type_members[key]
        if item._tag == "Type.Interface" then text("nominal"); nominal(item)
        else text("alias"); type_node(item) end
    end)
end)
write_selection(ordered(sources))
