/* An ordinary Lua C module, for the test that titan.lua.require finds one. */
#include "lua.h"
#include "lauxlib.h"

static int answer(lua_State *L) {
    lua_pushinteger(L, 42);
    return 1;
}

#if defined(_WIN32)
__declspec(dllexport)
#endif
int luaopen_titan_test_module(lua_State *L);

int luaopen_titan_test_module(lua_State *L) {
    lua_createtable(L, 0, 1);
    lua_pushcfunction(L, answer);
    lua_setfield(L, -2, "answer");
    return 1;
}
