/* Independent ABI 3 client: elect the provider through require, then compare
** its physical managed slot with the closure a genuine Lua caller sees. */
#include "titan.h"
#include <limits.h>
#include <lualib.h>
#include <stdio.h>
#include <string.h>

static int check(lua_State *L) {
    typedef const TitanRuntimeModule *(*Query)(void);
    luaL_openlibs(L);
    titan_install_searcher(L);
    lua_getglobal(L, "require");
    lua_pushliteral(L, "orbit.calc");
    lua_call(L, 1, 1);
    TitanModuleProvider owner = titan_module_provider(L, "orbit.calc", NULL);
    Query query = titan_cast_func(Query, titan_module_symbol(L, owner, "orbit_calc_runtime"));
    const TitanRuntimeModule *module = query();
    for (size_t i = 0; i < module->member_count; ++i) {
        const TitanRuntimeMember *entry = &module->members[i];
        if (entry->kind != TITAN_RUNTIME_FUNCTION || strcmp(entry->name, "adjust")) continue;
        if (entry->slot >= USHRT_MAX || lua_getiuservalue(L, 1, (int)entry->slot + 1) != LUA_TFUNCTION)
            return luaL_error(L, "missing managed callable slot");
        lua_getfield(L, 1, "adjust");
        if (!lua_rawequal(L, -1, -2)) return luaL_error(L, "slot and Lua entry disagree");
        lua_pushinteger(L, 20);
        lua_call(L, 1, 1);
        printf("%u %lld\n", (unsigned)entry->slot, (long long)luaL_checkinteger(L, -1));
        return 0;
    }
    return luaL_error(L, "missing adjust member");
}

int main(void) {
    lua_State *L = luaL_newstate();
    if (!L) return 1;
    lua_pushcfunction(L, check);
    int status = lua_pcall(L, 0, 0, 0);
    if (status != LUA_OK) fprintf(stderr, "%s\n", lua_tostring(L, -1));
    lua_close(L);
    return status != LUA_OK;
}
