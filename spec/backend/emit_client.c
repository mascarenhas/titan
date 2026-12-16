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
    CHECK(view->schema_count == 12);
    CHECK(!strcmp(view->schemas[0].name, "fixture.Cell"));
    CHECK(!strcmp(view->schemas[1].name, "fixture.Crate"));
    CHECK(!strcmp(view->schemas[2].name, "fixture.Maybe"));
    CHECK(!strcmp(view->schemas[3].name, "fixture.Offset"));
    CHECK(!strcmp(view->schemas[4].name, "fixture.Row"));
    CHECK(!strcmp(view->schemas[5].name, "fixture.Secret"));
    CHECK(view->schemas[0].field_count == 2 && view->schemas[0].construct);
    CHECK(view->schemas[0].fields[0].type->kind == TITAN_TYPE_STRING);
    CHECK(view->schemas[0].fields[1].type->kind == TITAN_TYPE_INTEGER);
    CHECK(view->schemas[2].fields[0].type->kind == TITAN_TYPE_OPTION);
    CHECK(view->schemas[3].field_count == 0 && !view->schemas[3].construct);
    CHECK(view->schemas[5].field_count == 2 && view->schemas[5].declared_field_count == 3);
    CHECK(view->schemas[5].fields[0].logical_index == 1 && !view->schemas[5].construct);
    for (size_t i = 0; i < view->member_count; i++) {
        const TitanRuntimeMember *member = view->members + i;
        if (!strcmp(member->name, "adjust")) adjust_member = member;
        if (!strcmp(member->name, "Cell")) CHECK(member->schema == view->schemas);
        if (!strcmp(member->name, "Secret")) CHECK(member->schema == view->schemas + 5);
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
        "assert(f.initial==13 and f.state()==15 and f.current==15 and f.message=='fresh')\n"
        "f.current=42.0; assert(f.state()==42); f.set_current(19); assert(f.current==19)\n"
        "assert(not pcall(function() f.current='13' end) and f.state()==19)\n"
        "assert(not pcall(function() f.initial=88 end) and f.initial==13)\n"
        "f.message=string.rep('rooted',6000);collectgarbage('collect');assert(#f.message==36000)\n"
        "assert(f == require('fixture'))\n"
        "local lit, label, empty = f.Token.lit(21), f.Token.label('abcd',33), f.Token.empty()\n"
        "assert(lit:score(7)==28 and label:score(2)==39 and empty:score(13)==13)\n"
        "assert(f.Token.hidden==nil and f.Token.marker==nil and f.Token.make(80):score(1)==80)\n"
        "assert(f.reorder(3,'abcd')==7 and f.measure(10)==16)\n"
        "assert(f.captured(20)==26)\n"
        "assert(f.generic_int(53)==53 and f.generic_text('generic')=='generic')\n"
        "local box = f.Crate(5); assert(box:get()==5 and f.generic_guard(box)==5)\n"
        "box.item = 'polluted'; assert(box:get()=='polluted' and f.generic_guard(box)==97)\n"
        "assert(f.generic_item(f.MaybeValue.some(8))==8 and f.generic_item(f.MaybeValue.none())==0)\n"
        "assert(not pcall(f.generic_item, f.MaybeValue.some('bad')))\n"
        "local action = f.exported(21); collectgarbage('collect')\n"
        "assert(action(5)==27 and f.call_action(action,7)==29)\n"
        "assert(f.call_action(function(x) return x+1 end,4)==5)\n"
        "assert(f.call_action(function(x) collectgarbage('collect'); return x+1.0 end,4)==5)\n"
        "assert(not pcall(f.call_action, function() return '5' end,4))\n"
        "assert(not pcall(f.call_action, {}, 4))\n"
        "local _,strict=debug.getupvalue(action,6); assert(strict(action,10)==32)\n"
        "local wrong = f.exported(1); debug.setupvalue(wrong,5,f.Token.empty())\n"
        "assert(not pcall(wrong,3))\n"
        "assert(f.constrained(54)==54)\n"
        "local route=f.routing(f.Row('routing',75)); assert(f.route(route,195)==195 and route:route('text', 2)=='text')\n"
        "local b,h=f.WitnessBox,f.WitnessHolder;local leaf=f.WitnessLeaf(33)\n"
        "local outer1,outer2=f.from_erased(b(leaf)), f.to_erased(h(leaf));collectgarbage('collect')\n"
        "assert(outer1.x:get()==33 and outer2.x:get()==33 and not pcall(f.from_erased,b(7)))\n"
        "for _,item in ipairs{f.numeric_box(b(7)),f.numeric_both(b(7)),f.numeric_to(f.WitnessInt(7)),\n"
        "    f.optional_box(b(7)),f.option_to(f.WitnessInt(7)),f.option_both(f.WitnessMaybe(7))} do\n"
        "    assert(item.x==7 and math.type(item.x)=='float') end\n"
        "assert(f.optional_box(b(nil)).x==nil and f.option_both(f.WitnessMaybe(nil)).x==nil)\n"
        "local checked=f.checked_result(f.WitnessDynamic(41));assert(checked:get()==41 and f.bind_read(checked)==41)\n"
        "local bad=f.checked_result(f.WitnessDynamic('wrong'));assert(not pcall(function()return bad:get()end))\n"
        "assert(f.bind_box(b(42))==42 and not pcall(f.bind_box,b('bad')))\n"
        "local callback=function(i)return i+7 end;assert(f.take_optional(callback)(2)==9 and f.take_optional(nil)==nil)\n"
        "assert(not pcall(f.take_optional,'bad') and f.closure_result(function()return callback end)==10)\n"
        "assert(f.optional_result(function()return 5.0 end)==5 and f.optional_bool(function()return nil end)==nil)\n"
        "local fa=f.field_relay(b(f.typed_value));local ma=f.method_relay(h(leaf));collectgarbage('collect')\n"
        "assert(fa.x(9)==9 and ma:make()(15)==15)\n"
        "local maybe=f.Row('opt',31); local o1,o2=f.accept_optional(maybe),f.view_optional(maybe)\n"
        "collectgarbage('collect');assert(o1.n==31.0 and o2:exact()=='opt')\n"
        "assert(f.accept_optional(nil)==nil and f.view_optional(nil)==nil and not pcall(f.accept_optional,leaf))\n"
        "local row=f.Row('hello',19); local w=f.view(row); collectgarbage('collect')\n"
        "assert(not pcall(function() return f.View end) and not pcall(function() return f.Read end))\n"
        "assert(w.n==19.0 and math.type(w.n)=='float' and w.label=='hello')\n"
        "assert(f.Counter==71 and f.matches(w) and f.cast_back(w)==row and not f.wrong_owner(w))\n"
        "assert(not f.matches(nil) and not f.wrong_owner(nil) and not pcall(f.cast_back,nil))\n"
        "assert(f.apply_identity(11)==11 and f.apply_loose(9)==9)\n"
        "assert(f.call_action(f.identity,9)==9)\n"
        "local relay = f.as_int(); assert(relay(7)==7 and relay('unchanged')=='unchanged')\n"
        "local _,trail = debug.getupvalue(relay,6); assert(trail(relay,12)==12)\n"
        "assert(not pcall(trail,relay,'wrong'))\n"
        "assert(w:read(6)==6 and w:exact()=='hello' and f.call_view(w)==3 and f.call_view(row)==3)\n"
        "assert(f.bound_view(w)==17 and f.read_view(w)==19.0 and f.is_view(row) and f.is_view(w))\n"
        "assert(not f.is_view(lit) and not pcall(f.call_view,lit) and not pcall(function() w.n=7.0 end))\n"
        "f.ignore(function(n) assert(n==7) end); assert(f.first(function(n) return n+3, {} end)==10)\n"
        "local notes=f.Cell('',0); assert(f.keep(notes,'item')=='item' and notes.text=='erased')\n"
        "assert(f.Offset(3):add(9)==13 and f.Offset.new(10):add(1)==12 and f.Offset.fixed():add(0)==42)\n"
        "assert(not pcall(function() f.Token.lit='bad' end) and not pcall(function() lit.score=false end))\n"
        "assert(not pcall(function() return label.text end) and not pcall(function() return f.Offset(1).delta end))\n"
        "assert(not pcall(lit.score, f.Other.lit(21), 7) and not pcall(f.Offset(1).add, lit, 1))\n"
        "collectgarbage('collect'); assert(label:score(11)==48)\n"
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

static const TitanTransferEntry *project(lua_State *L, const char *expression, int adapted) {
    lua_settop(L, 0);
    if (luaL_dostring(L, expression) != LUA_OK) return NULL;
    TValue value = lua_totvalue(L, -1);
    if (!ttisCclosure(&value)) return NULL;
    CClosure *fn = clCvalue(&value);
    const TitanTransferEntry *entry = titan_transfer_entry(L, fn);
    if (entry->capture_count != 1 || (entry->coercive == NULL) != adapted ||
        !entry->callable_key || !entry->native || !entry->strict) return NULL;
    entry->project(L, fn);
    if (lua_gettop(L) != 2) return NULL;
    int expected = adapted ? LUA_TFUNCTION : LUA_TUSERDATA;
    return lua_type(L, -1) == expected ? entry : NULL;
}

static int restore(lua_State *L, const TitanTransferEntry *token, const char *capture, int wanted) {
    lua_settop(L, 0);
    Udata *module = fixture_init(L);
    const TitanTransferEntry *entry = titan_transfer_resolve(L, module, token);
    CHECK(entry == token && luaL_dostring(L, capture) == LUA_OK);
    entry->restore(L, module, 1);
    CHECK(lua_gettop(L) == 2);
    lua_pushinteger(L, 5);
    CHECK(lua_pcall(L, 1, 1, 0) == LUA_OK && lua_tointeger(L, -1) == wanted);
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
    const TitanTransferEntry *bound = NULL, *adapted = NULL;
    if (!status) {
        bound = project(a, "return require('fixture').exported(3)", 0);
        adapted = project(a, "return require('fixture').as_int()", 1);
        CHECK(bound && adapted && bound != adapted);
    }
    lua_close(a);
    if (!status) status = restore(b, bound, "return require('fixture').Offset(70)", 76);
    if (!status) status = restore(b, adapted, "return require('fixture').identity", 5);
    lua_close(b);
    if (!status) check_protection();
    return status;
}

#ifndef TITAN_TARGET_BROWSER
int main(void) { return check(); }
#endif
