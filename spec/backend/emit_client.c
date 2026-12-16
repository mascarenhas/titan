/* Independently compiled against the public ABI 3 runtime. This client does
 * not share the command encoder, LLVM declarations or the compiler runtime. */
#include "titan.h"
#include <lualib.h>
#include <limits.h>
#include <stdio.h>
#include <string.h>

extern int luaopen_fixture(lua_State *L);
extern void *fixture_symbols(const char *name);
extern Udata *fixture_init(lua_State *L);
extern const TitanRuntimeModule *fixture_runtime(void);
extern int fixture_abi(lua_State *L);
extern const char *fixture_abi_value(void);
extern int fixture_types(lua_State *L);
extern int fixture_layouts(lua_State *L);

#define CHECK(test) do { if (!(test)) { fprintf(stderr, "entry assertion failed at %d: %s\n", __LINE__, #test); return __LINE__; } } while (0)

static int consume(lua_State *L) {
    const TitanRuntimeModule *view = fixture_runtime();
    CHECK(!strcmp(view->name, "fixture") && view->abi_key.len == 32);
    CHECK(view->member_count >= 4 && !strcmp(view->members[0].name, "adjust"));
    CHECK(view->members[0].callable_key && view->members[0].callable_key->len > 4);
    CHECK(view->members[0].slot < view->member_count && view->members[0].kind == TITAN_RUNTIME_FUNCTION);
    CHECK(view->members[0].key.len > 4 && !memcmp(view->members[0].key.data, "TAK\1", 4));
    CHECK(view->transfer && !strcmp(view->transfer->name, "fixture"));
    CHECK(fixture_symbols(TITAN_TRANSFER_MANIFEST_SYMBOL) == view->transfer);
    CHECK(fixture_symbols("fixture_runtime") == titan_cast_func(void *, fixture_runtime));
    CHECK(fixture_symbols("fixture_types") == NULL && fixture_symbols("fixture_layouts") == NULL);
    CHECK(fixture_symbols("not_a_runtime_symbol") == NULL);
    CHECK(!strcmp(fixture_abi_value(), "3"));
    CHECK(fixture_abi(L) == 1 && !strcmp(lua_tostring(L, -1), "3"));
    CHECK(fixture_types(L) == 1 && fixture_layouts(L) == 1);
    size_t length;
    const char *wire = lua_tolstring(L, -1, &length);
    CHECK(wire && length > 48 && !memcmp(wire, "TTMD\1", 5) && lua_rawequal(L, -1, -2));
    lua_settop(L, 0);
    titan_module_preload(L, "fixture", 7, luaopen_fixture, fixture_symbols);
    Udata *module = fixture_init(L);
    CHECK(module && fixture_init(L) == module && lua_gettop(L) == 0);
    CHECK(((TitanModuleData *)getudatamem(module))->symbols == fixture_symbols);
    typedef lua_Integer (*Adjust)(lua_State *, Udata *, CClosure *, lua_Integer);
    Adjust adjust = titan_cast_func(Adjust, view->members[0].native);
    CHECK(adjust(L, module, NULL, -13) == -6 && adjust(L, module, NULL, 19) == 12);
    CHECK(adjust(L, module, NULL, 0) == -7);
    static const char script[] =
        "local f = require('fixture')\n"
        "assert(f == require('fixture'))\n"
        "local a = f.adjust\n"
        "assert(a(-22) == -15 and a(12.0, false) == 5 and a(7) == 0)\n"
        "assert(f.negative(-1) == true and f.negative(0) == false)\n"
        "assert(math.type(f.real(4)) == 'float' and f.real(-11) == -11.0)\n"
        "local ok, err = pcall(a, '12')\n"
        "assert(not ok and err:find('fixture.titan:', 1, true) and err:find('expected integer but found string', 1, true), err)\n"
        "ok, err = pcall(a, 1.25)\n"
        "assert(not ok and err:find('has no integer representation', 1, true), err)\n"
        "ok, err = pcall(a)\n"
        "assert(not ok and err:find('expected integer but found nil', 1, true), err)\n"
        "collectgarbage('collect')\n"
        "assert(a(14) == 7)\n";
    if (luaL_dostring(L, script) != LUA_OK) {
        fprintf(stderr, "Lua check: %s\n", lua_tostring(L, -1));
        return 99;
    }
    lua_getglobal(L, "require");
    lua_pushliteral(L, "fixture");
    lua_call(L, 1, 1);
    lua_getfield(L, -1, "adjust");
    CHECK(lua_getupvalue(L, 2, 5) && lua_iscfunction(L, -1));
    lua_pushvalue(L, 2);
    lua_pushinteger(L, 5);
    CHECK(lua_pcall(L, 2, 1, 0) == LUA_OK && lua_tointeger(L, -1) == -2);
    lua_settop(L, 2);
    CHECK(lua_getupvalue(L, 2, 5));
    lua_pushvalue(L, 2);
    lua_pushnumber(L, 5.0);
    CHECK(lua_pcall(L, 2, 1, 0) != LUA_OK);
    CHECK(strstr(lua_tostring(L, -1), "expected integer") != NULL);
    return 0;
}

int check(void) {
    lua_State *a = luaL_newstate(), *b = luaL_newstate();
    CHECK(a && b);
    luaL_openlibs(a);
    luaL_openlibs(b);
    int status = consume(a);
    if (!status) status = consume(b);
    if (!status) CHECK(fixture_init(a) != fixture_init(b));
    lua_close(b);
    lua_close(a);
    return status;
}

#ifndef TITAN_TARGET_BROWSER
int main(void) { return check(); }
#endif
