/* No direct references to provider symbols. The ABI 3 searcher must elect
 * the common-prefix DSO, initialize each module in L and expose Lua entries. */
#include "titan.h"
#include <lualib.h>
#include <stdio.h>

static int consume(lua_State *L) {
    luaL_openlibs(L);
    titan_install_searcher(L);
    const char *script =
        "local calc = require 'pkg.calc'\n"
        "assert(package.loaded['pkg.other'] == nil)\n"
        "assert(require('pkg.calc') == calc and calc.adjust(20) == 27)\n"
        "assert(calc.adjust(2.0) == 9 and not pcall(calc.adjust, '2'))\n"
        "local sibling = require 'pkg.other'\n"
        "assert(sibling.minus(20) == 13 and sibling ~= calc)\n"
        "collectgarbage('collect')\n"
        "assert(calc.adjust(0) == 7)\n"
        "return calc";
    if (luaL_dostring(L, script) == LUA_OK) return 1;
    fprintf(stderr, "Lua provider client: %s\n", lua_tostring(L, -1));
    return 0;
}

int main(void) {
    lua_State *one = luaL_newstate(), *two = luaL_newstate();
    int ok = one && two && consume(one) && consume(two) &&
             lua_topointer(one, -1) != lua_topointer(two, -1);
    if (two) lua_close(two);
    if (one) lua_close(one);
    return ok ? 0 : 1;
}
