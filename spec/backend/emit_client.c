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

static int fallback(lua_State *L) {
    lua_Integer nth = lua_tointeger(L, lua_upvalueindex(1));
    lua_pushinteger(L, nth + 1);
    lua_replace(L, lua_upvalueindex(1));
    luaL_checkstack(L, 12000, "moving Map fallback stack");
    lua_gc(L, LUA_GCCOLLECT);
    lua_pushinteger(L, 60 + nth);
    return 1;
}

static int consume(lua_State *L) {
    const TitanRuntimeModule *view = fixture_runtime();
    CHECK(!strcmp(view->name, "fixture") && view->abi_key.len == 32);
    const TitanRuntimeMember *adjust_member = NULL;
    CHECK(view->schema_count == 3);
    CHECK(!strcmp(view->schemas[0].name, "fixture.Cell"));
    CHECK(!strcmp(view->schemas[1].name, "fixture.Maybe"));
    CHECK(!strcmp(view->schemas[2].name, "fixture.Secret"));
    CHECK(view->schemas[0].field_count == 2 && view->schemas[0].construct);
    CHECK(view->schemas[0].fields[0].type->kind == TITAN_TYPE_STRING);
    CHECK(view->schemas[0].fields[1].type->kind == TITAN_TYPE_INTEGER);
    CHECK(view->schemas[1].fields[0].type->kind == TITAN_TYPE_OPTION);
    CHECK(view->schemas[2].field_count == 2 && view->schemas[2].declared_field_count == 3);
    CHECK(view->schemas[2].fields[0].logical_index == 1 && !view->schemas[2].construct);
    for (size_t i = 0; i < view->member_count; i++) {
        const TitanRuntimeMember *member = view->members + i;
        if (!strcmp(member->name, "adjust")) adjust_member = member;
        if (!strcmp(member->name, "Cell")) CHECK(member->schema == view->schemas);
        if (!strcmp(member->name, "Secret")) CHECK(member->schema == view->schemas + 2);
    }
    CHECK(adjust_member && adjust_member->callable_key && adjust_member->callable_key->len > 4);
    CHECK(adjust_member->slot < view->member_count && adjust_member->kind == TITAN_RUNTIME_FUNCTION);
    CHECK(adjust_member->key.len > 4 && !memcmp(adjust_member->key.data, "TAK\1", 4));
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
    Adjust adjust = titan_cast_func(Adjust, adjust_member->native);
    lua_pushinteger(L, 0);
    lua_pushcclosure(L, fallback, 1);
    lua_setglobal(L, "fallback");
    CHECK(adjust(L, module, NULL, -13) == -6 && adjust(L, module, NULL, 19) == 12);
    CHECK(adjust(L, module, NULL, 0) == -7);
    static const char script[] =
        "local f = require('fixture')\n"
        "assert(f == require('fixture'))\n"
        "local maybe = f.Maybe(nil, nil); assert(maybe.n == nil and maybe.s == nil)\n"
        "maybe.n, maybe.s = 1234, 'kept'; collectgarbage('collect'); assert(maybe.n == 1234 and maybe.s == 'kept')\n"
        "maybe.n, maybe.s = nil, nil; assert(maybe.n == nil and maybe.s == nil)\n"
        "local cell = f.Cell('a', 5)\n"
        "assert(cell.text == 'a' and cell.count == 5)\n"
        "assert(f.append(cell, 4) == 7 and cell.count == 9 and f.label(cell) == 'a:4:3.0')\n"
        "local s = f.Secret; assert(s.new == nil)\n"
        "local private = f.hidden('visible', 27); assert(private.text == 'visible' and private.count == 27)\n"
        "assert(not pcall(function() return private.token end))\n"
        "assert(not pcall(f.label, private) and not pcall(f.append, {}, 4))\n"
        "assert(not pcall(function() cell.count = 'bad' end) and cell.count == 9)\n"
        "cell.text = 'reset'; cell.count = -2; collectgarbage('collect')\n"
        "for i=1,60 do local x = string.rep('x',200)..i; cell.text = x; collectgarbage('step'); assert(f.label(cell) == x) end\n"
        "assert(f.count('a\\0b') == 9)\n"
        "assert(f.caught(2)==5 and f.caught(4)==5 and f.caught(7)==8)\n"
        "local alive = f.Cell('',7); local n, label = f.ordered(alive)\n"
        "assert(n==8 and label=='pair:8' and alive.text=='innerouter' and alive.count==8)\n"
        "local accepted, why = pcall(f.replacing,alive); assert(not accepted and why=='replacement')\n"
        "assert(alive.text=='innerouterafter' and f.early(alive,false)==19 and f.early(alive,true)==23)\n"
        "assert(alive.text=='innerouterafterdonedone')\n"
        "alive.text=''; f.resumed(alive); assert(alive.text=='bodycleanupafter')\n"
        "assert(f.observe_trace('original')=='previous.trace')\n"
        "assert(f.rescue(alive)=='pinned.trace' and alive.text=='bodycleanupafterleft')\n"
        "alive.text=''; collectgarbage('collect'); assert(f.ordered(alive)==9)\n"
        "assert(f.protected_load({},'missing') == -1 and f.protected_load({y=31},'y') == 31)\n"
        "local m = setmetatable({raw=23, bad='23'}, {__index=fallback})\n"
        "assert(f.lookup(m,'raw') == 23 and f.lookup(m,'absent') == 60 and f.lookup(m,'again') == 61)\n"
        "local ok1, err1 = pcall(f.lookup, m, 'bad'); assert(not ok1 and err1:find('expected integer',1,true), err1)\n"
        "assert(f.protected_load(m,'shrink') == 62)\n"
        "assert(f.protected_load({bad='31'},'bad') == -1)\n"
        "assert(not pcall(f.lookup, {}, 'absent'))\n"
        "assert(f.update(m,'raw',72) == 72 and m.raw == 72)\n"
        "assert(f.literal('key',92) == 92 and f.literal('other',92) == 77)\n"
        "local written = {}; setmetatable(m,{__index=written,__newindex=written})\n"
        "assert(f.update(m,'x',38) == 38 and written.x == 38 and rawget(m,'x') == nil)\n"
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
    lua_getfield(L, -1, "Cell");
    lua_getfield(L, -1, "new");
    lua_pushliteral(L, "kept");
    lua_pushinteger(L, 12);
    CHECK(lua_pcall(L, 2, 1, 0) == LUA_OK);
    TValue boxed = lua_totvalue(L, -1), out;
    CHECK(ttisfulluserdata(&boxed));
    view->schemas[0].project(L, uvalue(&boxed), 2, &out);
    CHECK(ttisinteger(&out) && ivalue(&out) == 12);
    setivalue(&out, 42);
    view->schemas[0].fields[1].access(L, module, uvalue(&boxed), &out, 1);
    lua_getfield(L, -1, "count");
    CHECK(lua_tointeger(L, -1) == 42);
    lua_settop(L, 1);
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

extern void check_protection(void);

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
    if (!status) check_protection();
    return status;
}

#ifndef TITAN_TARGET_BROWSER
int main(void) { return check(); }
#endif
