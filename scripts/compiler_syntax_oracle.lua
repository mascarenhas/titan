-- Written declarations only. The 0.6.7 parser also returns generated statics;
-- these are checked products rather than source occurrences in the new parser.
local prefix = assert(os.getenv("TITAN_S0_PREFIX"), "set TITAN_S0_PREFIX to the 0.6.7-1 SDK")
package.path = prefix .. "/share/lua/5.5/?.lua;" .. prefix .. "/share/lua/5.5/?/init.lua"
package.cpath = prefix .. "/lib/lua/5.5/?." .. (package.config:sub(1, 1) == "\\" and "dll" or "so")
local parser = require "titan-compiler.parser"
local version = require "titan-compiler.version"
assert(version.TITAN_VERSION == "0.6.7" and version.TITAN_ABI_VERSION == "2", "wrong reference compiler")

for path in io.lines() do
    local f <close> = assert(io.open(path, "rb"))
    local tree, err = parser.parse(path, assert(f:read("a")))
    if not tree then error(parser.error_to_string(err)) end
    print(path)
    for _, decl in ipairs(tree) do
        if not decl._record_constructor and not decl._union_constructor then
            local kind = decl._module_initializer and "Init" or assert(decl._tag:match("^Ast%.TopLevel(.+)$"))
            local id = decl.decl or decl
            local name = id.name or decl.localname or "-"
            if decl.class then name = decl.class .. "." .. name end
            local at = id._name_loc or decl.loc
            local members = decl.members or decl.variants or decl.fields or decl.params
            print(decl.loc.line, decl.loc.col, kind, name, at.line, at.col,
                  members and #members or 0, decl.typeparams and #decl.typeparams or 0)
        end
    end
end
