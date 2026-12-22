/* Independently compiled against the public ABI 3 runtime. This client does
 * not share the command encoder, LLVM declarations or the compiler runtime. */
#if defined(TITAN_TARGET_BROWSER) && !defined(_POSIX_C_SOURCE)
#define _POSIX_C_SOURCE 200809L
#endif
#include "titan.h"
#include "codec_roundtrip.h"
#include <lualib.h>
#ifdef TITAN_TARGET_BROWSER
#include <errno.h>
#include <time.h>
extern int luaopen_titan(lua_State *L);
extern lua_State *titan_browser_owner_thread(void);
#endif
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

static int name_is(const TitanReflectionModule *arena, uint32_t id, const char *name) {
    return id < arena->string_count && arena->strings[id].len == strlen(name) &&
           !memcmp(arena->strings[id].data, name, strlen(name));
}

static int construct_call(lua_State *L) {
    const TitanReflectView *view = lua_touserdata(L, 1);
    lua_Integer tag = lua_tointeger(L, 2);
    TValue args = lua_totvalue(L, 3), out;
    titan_reflect_construct(L, view, tag, &args, &out);
    lua_pushtvalue(L, out);
    return 1;
}

static int try_construct(lua_State *L, const TitanReflectView *view, lua_Integer tag,
                         const TValue *args, const char *expected_error) {
    lua_pushcfunction(L, construct_call);
    lua_pushconstlightuserdata(L, view);
    lua_pushinteger(L, tag);
    lua_pushtvalue(L, *args);
    int status = lua_pcall(L, 3, 1, 0);
    int ok = status != LUA_OK && lua_isstring(L, -1) &&
             strstr(lua_tostring(L, -1), expected_error) != NULL;
    lua_pop(L, 1);
    return ok;
}

static int reflected(lua_State *L) {
    const TitanReflectionModule *arena = fixture_symbols(TITAN_REFLECTION_SYMBOL);
    CHECK(arena && arena->transfer == fixture_runtime()->transfer);
    const TitanCodecModule *codecs = fixture_symbols(TITAN_CODECS_SYMBOL);
    CHECK(codecs && codecs->arena == arena && codecs->count == arena->nominal_count);
    CHECK(arena->callable_count == arena->transfer->entry_count && arena->binder_count > 0);
    TitanReflectView view;
    CHECK(!titan_reflect_named(L, "fixture.NoSuch", 14, &view));
    CHECK(titan_reflect_named(L, "fixture.Crate", 13, &view));
    CHECK(view.arena == arena && view.module == fixture_init(L));
    const TitanReflectNominal *crate = arena->nominals + view.index;
    CHECK(crate->brand == TITAN_RECORD && crate->fields.count == 1 && crate->binder < arena->binder_count);
    const TitanReflectBinder *binder = &arena->binders[crate->binder];
    CHECK(binder->parameters.count == 1 && binder->kind == TITAN_BIND_NOMINAL);
    const TitanReflectType *item = &arena->types[arena->fields[crate->fields.first].type_id];
    CHECK(item->kind == TITAN_TYPE_PARAMETER && item->detail == binder->parameters.first &&
          item->erased < arena->type_count && arena->types[item->erased].kind == TITAN_TYPE_VALUE);
    TValue member;
    titan_reflect_member(L, &view, TITAN_REFLECT_METHOD, 1, &member);
    CHECK(ttisCclosure(&member));
    TitanReflectView method;
    CHECK(titan_reflect_callable(L, clCvalue(&member), &method) && method.arena == arena);
    CHECK(name_is(arena, arena->callables[method.index].name, "get"));
    CHECK(titan_reflect_named(L, "fixture.Secret", 14, &view));
    CHECK(!codecs->entries[view.index]);
    const TitanReflectNominal *secret = &arena->nominals[view.index];
    CHECK(secret->declared_count == 3 && secret->fields.count == 2 && !secret->construct);
    CHECK(arena->fields[secret->fields.first].logical_index == 1);
    CHECK(titan_reflect_named(L, "fixture.View", 12, &view));
    const TitanReflectNominal *iface = &arena->nominals[view.index];
    CHECK(iface->brand == TITAN_INTERFACE && iface->fields.count == 2 && iface->methods.count == 2);
    CHECK(name_is(arena, arena->callables[arena->refs[iface->methods.first]].name, "read"));
    CHECK(titan_reflect_named(L, "fixture.ZLocal", 14, &view));
    const TitanReflectNominal *local = &arena->nominals[view.index];
    CHECK(!local->flags && local->declared_count == 2 && local->fields.count == 1 && !local->construct);
    CHECK(arena->fields[local->fields.first].logical_index == 1);
    CHECK(titan_reflect_named(L, "fixture.ZVisible", 16, &view));
    CHECK(!codecs->entries[view.index]);
    local = &arena->nominals[view.index];
    CHECK(!local->flags && local->declared_count == 1 && local->fields.count == 1 && local->construct);
    CHECK(titan_reflect_named(L, "fixture.ZCase", 13, &view));
    local = &arena->nominals[view.index];
    CHECK(!local->flags && local->declared_count == 2 && local->variants.count == 1);
    CHECK(name_is(arena, arena->variants[local->variants.first].name, "visible"));
    CHECK(titan_reflect_named(L, "fixture.Token", 13, &view));
    CHECK(!codecs->entries[view.index]);
    const TitanReflectNominal *choice = &arena->nominals[view.index];
    CHECK(choice->brand == TITAN_UNION && choice->variants.count == 3 && choice->declared_count == 5);
    CHECK(name_is(arena, arena->variants[choice->variants.first].name, "lit"));
    CHECK(luaL_dostring(L, "local f=require('fixture'); return f.Token.make(40), f.one_value(17), f.hidden('abc',11)") == LUA_OK);
    TValue hidden = lua_totvalue(L, -3), args = lua_totvalue(L, -2), secret_value = lua_totvalue(L, -1), out;
    lua_Integer tag, count;
    titan_reflect_union(L, uvalue(&hidden), &tag, &count);
    CHECK(tag == 3 && count == 1);
    titan_reflect_field(L, uvalue(&hidden), 1, &out, 0);
    CHECK(ttisinteger(&out) && ivalue(&out) == 40);
    titan_reflect_project(L, uvalue(&secret_value), 1, &out);
    CHECK(ttisstring(&out) && tsslen(tsvalue(&out)) == 3 && !memcmp(getstr(tsvalue(&out)), "abc", 3));
    titan_reflect_construct(L, &view, 0, &args, &out);
    lua_pushtvalue(L, out);
    titan_reflect_union(L, uvalue(&out), &tag, &count);
    CHECK(tag == 0 && count == 1);
    TValue n;
    titan_reflect_project(L, uvalue(&out), 1, &n);
    CHECK(ttisinteger(&n) && ivalue(&n) == 17);
    /* Zero-field union/record arity and non-Array checks, plus trailing optional nil. */
    CHECK(luaL_dostring(L, "local f=require('fixture'); return f.zero_values(), f.three_values(), 17") == LUA_OK);
    TValue empty_args = lua_totvalue(L, -3), three_args = lua_totvalue(L, -2), scalar = lua_totvalue(L, -1);
    titan_reflect_construct(L, &view, 2, &empty_args, &out);
    lua_pushtvalue(L, out);
    titan_reflect_union(L, uvalue(&out), &tag, &count);
    CHECK(tag == 2 && count == 0);
    lua_pop(L, 1);
    CHECK(try_construct(L, &view, 2, &args, "reflected construction has too many values"));
    CHECK(try_construct(L, &view, 2, &scalar, "reflected construction requires an Array projection"));
    TitanReflectView empty_rec, maybe_rec;
    CHECK(titan_reflect_named(L, "fixture.ZEmpty", 14, &empty_rec));
    titan_reflect_construct(L, &empty_rec, 0, &empty_args, &out);
    CHECK(try_construct(L, &empty_rec, 0, &args, "reflected construction has too many values"));
    CHECK(try_construct(L, &empty_rec, 0, &scalar, "reflected construction requires an Array projection"));
    CHECK(titan_reflect_named(L, "fixture.Maybe", 13, &maybe_rec));
    titan_reflect_construct(L, &maybe_rec, 0, &args, &out);
    lua_pushtvalue(L, out);
    titan_reflect_project(L, uvalue(&out), 1, &n);
    CHECK(ttisinteger(&n) && ivalue(&n) == 17);
    titan_reflect_project(L, uvalue(&out), 2, &n);
    CHECK(ttisnil(&n));
    lua_pop(L, 1);
    CHECK(try_construct(L, &maybe_rec, 0, &three_args, "reflected construction has too many values"));
    lua_pop(L, 7);
    return 0;
}

static int consume(lua_State *L) {
    const TitanRuntimeModule *view = fixture_runtime();
    CHECK(!strcmp(view->name, "fixture") && view->abi_key.len == 32);
    const TitanRuntimeMember *adjust_member = NULL;
    CHECK(view->schema_count > 6 && !strcmp(view->schemas[6].name, "fixture.TailBox"));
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
    CHECK(reflected(L) == 0);
    /* Call through the verified native signature with a nonzero start.
     * Taking the Lua entry would instead invoke the original declaration. */
    CHECK(luaL_dostring(L, "return require('fixture').adapter_slice()") == LUA_OK);
    TValue callback = lua_totvalue(L, -1), inputs[4], first;
    CHECK(ttisCclosure(&callback));
    CClosure *adapter = clCvalue(&callback);
    const TitanTransferEntry *token = titan_transfer_entry(L, adapter);
    CHECK(token && !token->coercive && token->native);
    typedef lua_Integer (*Slice)(lua_State *, Udata *, CClosure *, TValue *, TitanVargValue *, int);
    Slice slice = titan_cast_func(Slice, token->native);
    for (int i = 0; i < 4; ++i) setivalue(&inputs[i], i + 1);
    setivalue(&first, 5);
    TitanVargValue descriptor = {4, inputs};
    CHECK(slice(L, module, adapter, &first, &descriptor, 2) == 34);
    CHECK(slice(L, module, adapter, &first, &descriptor, 4) == 0);
    lua_pop(L, 1);
    lua_pushcfunction(L, roundtrip);
    lua_setglobal(L, "roundtrip");
    CHECK(adjust(L, module, NULL, -13) == -6 && adjust(L, module, NULL, 19) == 12);
    CHECK(adjust(L, module, NULL, 0) == -7);
    static const char script[] =
        "local f = require('fixture')\n"
        "assert(not f.probe_mut(42) and not f.probe_mut(f.Offset(1)) and not pcall(f.view_size,{}))\n"
        "assert(f.initial==13 and f.state()==15 and f.current==15 and f.message=='fresh')\n"
        "assert(f.is_int(2.0) and not f.is_int(2.5) and not f.is_int('2') and not f.is_int(0x1p63))\n"
        "assert(f.is_opt_int(42) and f.is_opt_int(nil) and not f.is_opt_int(false))\n"
        "assert(f.int_is_float(42) and f.is_float(42) and not f.is_float('42'))\n"
        "assert(f.is_bool(nil) and f.is_bool({}) and f.as_bool({}) and not f.as_bool(nil))\n"
        "assert(f.as_bool_opt(nil)==nil and f.as_bool_opt(false)==false and f.as_bool_opt(0)==true)\n"
        "assert(f.as_int_opt(nil)==nil and math.type(f.as_int_opt(2.0))=='integer' and not pcall(f.as_int_opt,2.5))\n"
        "assert(math.type(f.as_float(42))=='float' and not pcall(f.typed_value,2.0))\n"
        "assert(f.opt_is_int(nil) and f.opt_is_int(2.0) and not f.opt_is_int(2.5))\n"
        "assert(f.pointer_tests() and f.fits_int(2147483647) and not f.fits_int(2147483648))\n"
        "assert(f.fits_real(1.25) and not f.fits_real(math.huge) and not f.fits_real(1e80))\n"
        "assert(f.from_c(7) and f.fits_c(-3.75) and not f.fits_c(1e80) and not f.fits_c(0/0))\n"
        "assert(f.plain_f2i(3.0)==3 and not pcall(f.plain_f2i,3.5) and not pcall(f.plain_f2i,math.huge))\n"
        "assert(f.flex_float(3.0)==3 and f.flex_c(7)==7 and not pcall(f.flex_float,0.5))\n"
        "do local a,b=f.flex_spread_float(f.floats(7,11)); assert(a==7 and b==11) end\n"
        "do local a,b=f.instantiate_tail(); assert(a==7 and b==11 and f.generic_tail()==29) end\n"
        "local function full() collectgarbage('collect') end\n"
        "local x,y,z=f.many(1,3,5); assert(x==2 and y==3 and z==5)\n"
        "local a,b,c=f.take3(7,13);assert(a==7 and b==13 and c==nil and not pcall(f.take3))\n"
        "assert(f.last_arg(3,6,13)==13 and not pcall(f.last_arg) and f.head()==nil and f.head('ok')=='ok')\n"
        "local a,b,c=f.finite();assert(a==13 and b==22 and c==33)\n"
        "local a,b,c,d=f.more(11,13,15);assert(a==8 and b==11 and c==13.0 and d==15.0 and math.type(c)=='float')\n"
        "assert(f.select_from(f.make(1),1,3)==4 and f.select_from(f.make(1),3,1)==1)\n"
        "assert(not pcall(f.select_from,f.make(1),math.mininteger,math.maxinteger))\n"
        "local s={};local m=setmetatable({},{__index=function(_,k) s[#s+1]=k;full();return tostring(k) end})\n"
        "local r=f.append_words(m);assert(table.concat(s,',')=='1,2,3' and r[1]=='first' and r[4]=='3')\n"
        "local out=f.append_raw(3,nil,'ok');full();assert(#out==3 and out[1]==3 and out[2]==nil and out[3]=='ok')\n"
        "local a,b=f.tail_passthrough('abc','def');assert(a=='abc' and b=='def')\n"
        "local a,b=f.inline_tail('abc','def');assert(a=='abc' and b=='def')\n"
        "local function relay(a,b) return a+b,b+2 end\n"
        "local a,b=f.relay_tail(relay,3,4);assert(a==7 and b==6)\n"
        "assert(f.finite_tail(relay)==7 and f.finite_tail(function() return 7,'bad' end)==7)\n"
        "assert(f.discard_tail('wrong')==1 and not pcall(f.guard_tail,'wrong'))\n"
        "local a,b=f.call_typed();assert(a==7 and b==11 and f.projected_tail()==35)\n"
        "local g=f.typed_tail();local _,strict=debug.getupvalue(g,6);assert(g('coercive')=='coercive')\n"
        "local a,b=strict(g,7,9);assert(a==7 and b==9 and not pcall(strict,g,'bad'))\n"
        "local max={}; for i=1,201 do max[i]=i end\n"
        "assert(f.tally(table.unpack(max,1,200))==200 and not pcall(f.tally,table.unpack(max)))\n"
        "local step,peek=f.siblings(5,4);assert(peek()==5 and step()==9);full();assert(step()==13 and peek()==13)\n"
        "assert(f.nested_lambda(99)(14)()==21 and f.inline_cleanup(10)==15)\n"
        "local funcs=f.by_iteration();full();assert(funcs[3]()==3 and funcs[1]()==1 and funcs[2]()==2)\n"
        "local keep=f.generic_capture('hi'); full(); assert(keep()=='hi')\n"
        "assert(f.shift_node()==134 and f.shift_opt_int()==134)\n"
        "assert(f.swap_opt(1)==7501 and f.swap_opt(2)==3829 and f.gap_cursor()==37 and f.nested_shift()==76)\n"
        "local text=f.text_state('s'); for i=1,32 do assert(#text('a')==i+1); full() end\n"
        "local bad=f.counter(7); debug.setupvalue(bad,5,f.Offset(1)); assert(not pcall(bad,1))\n"
        "assert(f.read_borrow(string.rep('B',16000),full)==66 and f.hidden_view(5,full)==38)\n"
        "assert(f.terminated('stop\\0here')=='stop')\n"
        "local bytes=f.owned_buffer(3); full(); assert(f.byte_count(bytes)==3 and f.contents(bytes)=='A\\0B')\n"
        "assert(f.borrow_tests('borrow',bytes))\n"
        "assert(f.slice(bytes,2)=='A\\0' and f.checked_index(bytes,2)==66)\n"
        "assert(f.contents(f.owned_buffer(0))=='' and not pcall(f.owned_buffer,-1))\n"
        "assert(f.null_bytes(0) and not f.null_bytes(-1) and not f.null_bytes(1))\n"
        "assert(f.null_slice(0)=='' and not pcall(f.null_slice,1) and not pcall(f.null_slice,-1))\n"
        "local ok,why=pcall(f.read_null); assert(not ok and why:find('cannot index a NULL C pointer',1,true))\n"
        "assert(f.fixed_index(1)==45 and f.fixed_index(3)==4 and not pcall(f.fixed_index,-1))\n"
        "assert(not pcall(f.fixed_index,4) and not pcall(f.checked_index,bytes,3))\n"
        "local n=0;local function rhs() n=n+1;full();return 99 end\n"
        "assert(not pcall(f.checked_store,bytes,-1,rhs) and n==1 and f.contents(bytes)=='A\\0B')\n"
        "f.checked_store(bytes,1,rhs); assert(n==2 and f.contents(bytes)=='AcB')\n"
        "assert(not pcall(f.contents,f.Offset(1)))\n"
        "local min,max=math.mininteger,math.maxinteger\n"
        "assert(f.count_numeric(1,10,2)==5 and f.count_numeric(1,10,-1)==0)\n"
        "assert(f.count_numeric(max-2,max,1)==3 and f.count_numeric(min+2,min,-1)==3)\n"
        "assert(f.count_numeric(0,min,min)==2 and f.count_numeric(min,max,1)==8)\n"
        "assert(f.float_loop(1.5,0.5,-0.5)==3 and not pcall(f.float_loop,0,1,0))\n"
        "assert(not pcall(f.count_numeric,1,2,0))\n"
        "assert(f.spin(10)==4); local stopped=f.Cell('x',4); assert(f.pending(stopped)==7 and stopped.text=='x!!!')\n"
        "local function same(...) local a=table.pack(...); assert(a.n%2==0); for i=1,a.n//2 do assert(a[i]==a[i+a.n//2],i) end end\n"
        "for _,p in ipairs{{-17,4},{17,-4},{min,-1},{max,min}} do local x,y=p[1],p[2];same(x//y,x%y,f.divide(x,y)) end\n"
        "assert(not pcall(f.divide,8,0))\n"
        "for _,n in ipairs{0,18,-2,65,min} do local x=125; same(x<<n,x>>n,(x&n)|(x~n),~x,f.bits(x,n)) end\n"
        "for _,x in ipairs{1,0x20000000000001,min,max} do for _,y in ipairs{0/0,math.huge,5.0,0x1p53,-0x1p63} do\n"
        "same(x==y,x~=y,x<y,x<=y,x>y,x>=y,f.mixed(x,y)) end end\n"
        "same(18.0,-3.5,1.0,-4.0,49.0,9.0,f.numeric(-7,2))\n"
        "same(false,true,false,f.cmp('a\\\\0a','a\\\\0b'))\n"
        "local hits=0;local mt={__eq=function()hits=hits+1;collectgarbage('collect');return true end,__len=function()return 17 end}\n"
        "local m1,m2=setmetatable({},mt),setmetatable({},mt);assert(f.map_equal(m1,m2) and hits==1)\n"
        "assert(not f.dynamic_equal(m1,m2) and hits==1 and f.border(m1)==17)\n"
        "mt.__len=function() return 17.0 end;assert(not pcall(f.border,m1))\n"
        "local xs=f.make(5);assert(#xs==3 and xs[1]==5 and xs[3]==7 and f.read(xs,2)==6 and f.read(xs,-1)==0)\n"
        "do local c,wire=roundtrip(f.Cell('ok',-7)); full()\n"
        "assert(c.text=='ok' and c.count==-7 and wire==string.char(10,2,111,107,16,13))\n"
        "local u,b=roundtrip(f.Other.lit(21)); assert(u and b==string.char(10,2,8,42))\n"
        "local m,opt=roundtrip(f.Maybe(nil,'p')); assert(m.n==nil and m.s=='p' and opt==string.char(18,1,112))\n"
        "local v,dyn=roundtrip(f.Crate(42)); assert(v:get()==42 and dyn==string.char(10,2,16,84))\n"
        "local p=roundtrip(f.ZWire(c,xs,true)); full(); assert(p.inner.count==-7 and p.items[2]==6 and p.ok)\n"
        "p.items[2]=2.0; assert(p.items[2]==2 and not pcall(function()p.items[2]='x'end))\n"
        "assert(roundtrip(f.Token.lit(42))==nil and roundtrip(f.hidden('x',1))==nil) end\n"
        "assert(f.probe_mut(xs) and f.mut_is_const(xs))\n"
        "xs[1]=71.0;assert(f.read(xs,1)==71 and not pcall(function()xs[1]='71'end) and xs[1]==71)\n"
        "assert(f.write(xs,30,48)==30 and xs[30]==48 and f.write(xs,30,nil)==3 and f.write(xs,0x7fffffff,nil)==3)\n"
        "assert(not pcall(f.write,xs,0,5) and #xs==3 and f.array_as_value(xs)==xs)\n"
        "local ys=f.frozen(xs);assert(f.view_size(ys)==3 and not f.is_mutable(ys) and f.is_const(ys) and f.is_mutable(xs))\n"
        "xs[2]=99;assert(ys[2]==6 and not pcall(function()ys[1]=7 end) and not pcall(f.write,ys,1,6))\n"
        "local outer=f.nested(xs);collectgarbage('collect');assert(outer[1]==xs);outer[1]=f.make(23);assert(outer[1][1]==23)\n"
        "f.contaminate(xs);assert(not pcall(f.read,xs,1))\n"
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
        "assert(f.discarded_projection()==43 and not pcall(f.required_projection))\n"
        "assert(f.is_callback(nil) and f.is_callback({}) and f.is_callback('sentinel'))\n"
        "assert(f.take_callback(nil)==nil and f.pass_callback(42)==42 and f.take_callback('s')=='s')\n"
        "do local obj=setmetatable({}, {__call=function(self,n) return n+7 end})\n"
        "assert(f.pass_callback(obj)==obj and f.call_action(f.take_callback(obj),35)==42)\n"
        "assert(not pcall(f.call_action,f.take_callback(42),7)) end\n"
        "local _,strict=debug.getupvalue(action,6); assert(strict(action,10)==32)\n"
        "local wrong = f.exported(1); debug.setupvalue(wrong,5,f.Token.empty())\n"
        "assert(not pcall(wrong,3))\n"
        "assert(f.constrained(54)==54)\n"
        "do local r=f.Row('receiver',21); assert(f.bound_field(r)==r and f.generic_arity()==42) end\n"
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
        "assert(f.take_optional('bad')=='bad' and f.closure_result(function()return callback end)==10)\n"
        "assert(f.relay_fixed(37)==37 and f.relay_fixed()==nil and f.relay_fixed(false,99)==false)\n"
        "assert(f.scalar_fill() and f.scalar_fill(nil) and not pcall(f.scalar_fill,12))\n"
        "do local r=table.pack(f.relay_split('b','c','d',nil,'f'))\n"
        "assert(r.n==6 and r[1]=='c' and r[2]=='b' and r[3]=='a' and r[4]=='d' and r[5]==nil and r[6]=='f')\n"
        "r=table.pack(f.relay_split('b'));assert(r.n==3 and r[1]==nil and r[2]=='b' and r[3]=='a') end\n"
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
        "assert(not pcall(function() f.Token='bad' end) and not pcall(function() lit.score=false end))\n"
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
        "assert(f.constrained_box_sum() == 106 and f.recursive_constraint_sum() == 42)\n"
        "assert(f.defer_repeat_until() == 11)\n"
        "do local ltb, mtb = f.trace_method_and_lambda()\n"
#ifndef TITAN_TARGET_BROWSER
        "assert(ltb:find('in anonymous function at fixture.titan:', 1, true), ltb)\n"
        "assert(mtb:find('in fixture.ZRecMarker:fail_trace', 1, true), mtb)\n"
#endif
        "assert(type(ltb) == 'string' and type(mtb) == 'string') end\n"
        "do local ctb, itb = f.trace_adapters()\n"
#ifndef TITAN_TARGET_BROWSER
        "assert(ctb:find('[callable adapter ', 1, true) and ctb:find('at fixture.titan:', 1, true), ctb)\n"
        "assert(itb:find('in fixture.ZAdapterIface:adapt [adapter for fixture.ZAdapterBox:adapt]', 1, true), itb)\n"
#endif
        "assert(type(ctb) == 'string' and type(itb) == 'string') end\n"
        "do local saved = f.ZRecMarker.new\n"
        "f.ZRecMarker.new = function(v) return saved(v + 5) end\n"
        "assert(f.ZRecMarker(10).value == 15)\n"
        "f.ZRecMarker.new = saved\n"
        "assert(f.ZRecMarker(10).value == 10) end\n"
        "assert(not pcall(f.var_direct, 1, 'x', 3.5) and f.var_erased(1, 'x', 3.5) == 3)\n"
        "assert(not pcall(f.var_erased_sliced, 1, 'x', 3) and f.var_erased_sliced(1, 2, 3) == 3)\n"
        "assert(not pcall(f.var_erased_lower, 1, 'x', 3) and f.var_erased_lower(1, 2, 3) == 2)\n"
        "assert(not pcall(f.var_erased_upper, 1, 'x', 3) and f.var_erased_upper(1, 2, 3) == 2)\n"
        "do local weak = setmetatable({}, {__mode='v'})\n"
        "assert(f.open_suffix_gc_probe(function(k) local t = {k}; weak[k] = t; return t end,\n"
        "    function() collectgarbage('collect'); collectgarbage('collect')\n"
        "    return weak.middle == nil and weak.last == nil end)) end\n"
        "do local g1, g2 = f.gen_open_ints(); assert(g1 == 41 and g2 == 41)\n"
        "assert(f.gen_via_args(true) == 42)\n"
        "local gok, gerr = pcall(f.gen_via_args, false)\n"
        "assert(not gok and gerr:find('expected { integer } but found nil', 1, true), gerr)\n"
        "local grows = f.gen_via_ctor(); assert(#grows == 2 and grows[1][1] == 20 and grows[2][1] == 22)\n"
        "gok, gerr = pcall(f.gen_from_value_array, nil)\n"
        "assert(not gok and gerr:find('expected { integer } but found nil', 1, true), gerr)\n"
        "gok, gerr = pcall(f.gen_from_value_array, 'bad')\n"
        "assert(not gok and gerr:find('found string', 1, true), gerr)\n"
        "gok, gerr = pcall(f.gen_from_value_array, {'wrong'})\n"
        "assert(not gok and gerr:find('expected array', 1, true), gerr)\n"
        "assert(f.gen_from_value_array(f.gen_polluted()) == 1 and f.gen_raw_flow('bad') == 1) "
        "assert(f.gen_raw_int(nil) == 1 and f.gen_raw_int('bad') == 1 and f.gen_opt_int(false) == 1 and f.gen_opt_int(true) == 1 and f.gen_try_many() == 82)\n"
        "assert(f.gen_finite_pair('x') == 12 and f.gen_finite_flex('x') == 12 and f.gen_finite_dots('x') == 11)\n"
        "assert(f.gen_finite_box('x') == 11 and f.gen_finite_mix('x') == 22 and f.gen_finite_mixed('x') == 22 and f.gen_finite_empty() == 12)\n"
        "assert(not pcall(f.gen_finite_cast, 'x') and not pcall(f.gen_finite_exact, 'x')) end\n"
        "do assert(f.i58_void_literals() == 3)\n"
        "local bad_tail = function() return 41, 'discarded' end\n"
        "local one = f.i58_defer_surplus(bad_tail); assert(one == 41)\n"
        "local ok_s, err_s = pcall(function() return f.i58_defer_surplus(bad_tail) end)\n"
        "assert(not ok_s and err_s:find('expected integer', 1, true), err_s)\n"
        "assert(f.i58_finite_short(function() return 8, 9, 10 end) == 89)\n"
        "assert(f.i58_finite_short(function() return 7 end) == 7)\n"
        "assert(f.i58_finite_short(function() return 7, nil end) == 7)\n"
        "assert(f.i58_finite_short(function() return nil, 9 end) == 109)\n"
        "assert(f.i58_finite_short(function() end) == -1)\n"
        "local v1, v2 = f.i58_finite_values(f.i58_bad_surplus); assert(v1 == 1 and v2 == 2)\n"
        "local s1, s2, s3 = f.i58_opt_slice(7); assert(s1 == 7 and s2 == nil and s3 == nil)\n"
        "local n1, n2, n3, n4 = f.i58_opt_neg(9); assert(n1 == nil and n2 == nil and n3 == 9 and n4 == nil)\n"
        "local ok_r, err_r = pcall(f.i58_req_slice, 7); assert(not ok_r and err_r:find('integer', 1, true), err_r)\n"
        "local ok_st, err_st = pcall(f.i58_strict_slice, 7); assert(not ok_st and err_st:find('out of range', 1, true), err_st)\n"
        "assert(math.type(f.i58_opt_decl_q(7)) == 'float' and f.i58_opt_decl_q(7) == 7.5 and f.i58_opt_decl_q() == -1.0)\n"
        "local ok_a, err_a = pcall(f.i58_impossible_array); assert(not ok_a and err_a:find('array spread is too large', 1, true), err_a)\n"
        "local ok_m, err_m = pcall(f.i58_impossible_map, {1}); assert(not ok_m and err_m:find('positional map spread is too large', 1, true), err_m)\n"
        "assert(f.i58_required_adapter(true) == 7)\n"
        "local ok_p, err_p = pcall(f.i58_required_adapter, false); assert(not ok_p and err_p:find('adapter [callable adapter ', 1, true) and err_p:find('expected result 1', 1, true), err_p)\n"
        "assert(f.i58_strict_add(8.0) == 18)\n"
        "local ok_t, err_t = pcall(f.i58_call_wide, f.i58_strict_add, 8.0); assert(not ok_t and err_t:find('expected integer tag', 1, true), err_t)\n"
        "f.maybe_slot = nil; assert(f.maybe_slot == nil); f.maybe_slot = 9.0; assert(f.maybe_slot == 9)\n"
        "assert(not pcall(function() f.maybe_slot = 'bad' end) and f.maybe_slot == 9)\n"
        "do local tb = f.bound_trace_run(); assert(type(tb) == 'string')\n"
#ifndef TITAN_TARGET_BROWSER
        "local n = 0; for _ in tb:gmatch('fixture%.ZBoundTrace:fail') do n = n + 1 end\n"
        "assert(n == 1, tb)\n"
#endif
        "end\n"
        "do local ok_u1, err_u1 = pcall(f.accept_unguardable, f.empty_int_array())\n"
        "assert(not ok_u1 and err_u1:find('type error, dynamic coercion to { foreign *void } is unavailable', 1, true), err_u1)\n"
        "local ok_u2, err_u2 = pcall(f.passthrough_unguardable, function() return f.empty_int_array() end)\n"
        "assert(not ok_u2 and err_u2:find('type error, dynamic coercion to function (): (...: { foreign *void }) is unavailable', 1, true), err_u2) end end\n"
        "do local weak = setmetatable({}, {__mode='v'})\n"
        "assert(f.loop_defer_gc_probe(function(k) local t = {k}; weak[k] = t; return t end,\n"
        "    function() collectgarbage('collect'); collectgarbage('collect') end,\n"
        "    function() return weak.a == nil and weak.b == nil end)) end\n"
        "do local weak = setmetatable({}, {__mode='v'})\n"
        "assert(f.nested_defer_gc_probe(function(k) local t = {k}; weak[k] = t; return t end,\n"
        "    function() collectgarbage('collect'); collectgarbage('collect') end,\n"
        "    function() return weak.a == nil and weak.b == nil and weak.x == nil and weak.y == nil end)) end\n"
        "do local weak = setmetatable({}, {__mode='v'})\n"
        "local kept = f.immediate_gc_probe(function(c) weak.temp = c end,\n"
        "    function() collectgarbage('collect'); collectgarbage('collect'); assert(weak.temp == nil) end)\n"
        "assert(kept.text == 'kept' and kept.count == 2) end\n"
        "do local weak = setmetatable({}, {__mode='v'})\n"
        "local kept = f.replaced_local_gc(function(c) weak.first = c end,\n"
        "    function() collectgarbage('collect'); collectgarbage('collect'); assert(weak.first == nil) end)\n"
        "assert(kept.text == 'second' and kept.count == 2) end\n"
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
    lua_getfield(L, LUA_REGISTRYINDEX, TITAN_NAMES_KEY);
    CHECK(lua_istable(L, -1));
    int saw_method = 0, saw_lambda = 0, saw_call_adapter = 0, saw_iface_adapter = 0, saw_bound_fail = 0;
    lua_pushnil(L);
    while (lua_next(L, -2) != 0) {
        const char *val = lua_tostring(L, -1);
        if (val && strcmp(val, "fixture.ZRecMarker:fail_trace") == 0) saw_method = 1;
        if (val && strncmp(val, "anonymous function at fixture.titan:", 36) == 0) saw_lambda = 1;
        if (val && strncmp(val, "[callable adapter ", 18) == 0 && strstr(val, "at fixture.titan:")) saw_call_adapter = 1;
        if (val && strcmp(val, "fixture.ZAdapterIface:adapt [adapter for fixture.ZAdapterBox:adapt]") == 0) saw_iface_adapter = 1;
        if (val && strcmp(val, "fixture.ZBoundTrace:fail") == 0) saw_bound_fail++;
        lua_pop(L, 1);
    }
    lua_pop(L, 1);
    CHECK(saw_method && saw_lambda && saw_call_adapter && saw_iface_adapter && saw_bound_fail == 1);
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

static int restore_counter(lua_State *L) {
    const TitanTransferEntry *entry = lua_touserdata(L, 1);
    entry->restore(L, fixture_init(L), -1);
    return 1;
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
    const TitanTransferEntry *bound = NULL, *adapted = NULL, *counter = NULL;
    if (!status) {
        bound = project(a, "return require('fixture').exported(3)", 0);
        adapted = project(a, "return require('fixture').as_int()", 1);
        CHECK(bound && adapted && bound != adapted);
        lua_settop(a, 0);
        CHECK(luaL_dostring(a, "local c=require('fixture').counter(13); assert(c(2)==15); return c") == LUA_OK);
        TValue value = lua_totvalue(a, -1);
        CHECK(ttisCclosure(&value));
        CClosure *fn = clCvalue(&value);
        counter = titan_transfer_entry(a, fn);
        CHECK(counter->capture_count == 1);
        counter->project(a, fn);
        CHECK(lua_gettop(a) == 2 && lua_isinteger(a, -1) && lua_tointeger(a, -1) == 15);
    }
    lua_close(a);
    if (!status) status = restore(b, bound, "return require('fixture').Offset(70)", 76);
    if (!status) status = restore(b, adapted, "return require('fixture').identity", 5);
    if (!status) {
        lua_settop(b, 0);
        lua_pushcfunction(b, restore_counter);
        lua_pushconstlightuserdata(b, counter);
        lua_pushliteral(b, "bad_seed");
        CHECK(lua_pcall(b, 2, 1, 0) != LUA_OK);
        CHECK(strstr(lua_tostring(b, -1), "expected integer") != NULL);
        status = restore(b, counter, "return 15", 20);
        if (!status) status = restore(b, counter, "return 15.0", 20);
    }
    lua_close(b);
#ifdef TITAN_TARGET_BROWSER
    if (!status) {
        /* Host calendar wrappers (localtime_r / localtime / mktime). */
        time_t epoch = (time_t)1700000000;
        struct tm local_tm;
        memset(&local_tm, 0, sizeof(local_tm));
        CHECK(localtime_r(&epoch, &local_tm) == &local_tm);
        CHECK(local_tm.__tm_zone != NULL &&
              (local_tm.__tm_zone[0] == '+' || local_tm.__tm_zone[0] == '-'));
        struct tm *shared_tm = localtime(&epoch);
        CHECK(shared_tm != NULL && shared_tm->tm_year == local_tm.tm_year &&
              shared_tm->tm_mon == local_tm.tm_mon && shared_tm->tm_mday == local_tm.tm_mday);
        struct tm round_tm = local_tm;
        CHECK(mktime(&round_tm) == epoch);
        time_t overflow = (time_t)9000000000000000LL;
        errno = 0;
        CHECK(localtime_r(&overflow, &local_tm) == NULL && errno == EOVERFLOW);
        /* Owner state preloads "titan" from ltitanlib.o in titan-runtime.a. */
        lua_State *owner = titan_browser_owner_thread();
        CHECK(owner != NULL);
        int top = lua_gettop(owner);
        CHECK(luaL_dostring(owner, "local t = require('titan'); assert(type(t.backtrace) == 'function')") == LUA_OK);
        lua_settop(owner, top);
        /* C-created child state inherits browser linked module catalog. */
        lua_State *child = luaL_newstate();
        CHECK(child != NULL);
        luaL_openlibs(child);
        titan_install_searcher(child);
        luaL_requiref(child, "titan", luaopen_titan, 0);
        lua_pop(child, 1);
        TitanModuleProvider prov = titan_module_provider(child, "fixture", "");
        CHECK(prov.symbols == fixture_symbols);
        lua_close(child);
    }
#endif
    if (!status) check_protection();
    return status;
}

#ifndef TITAN_TARGET_BROWSER
int main(void) { return check(); }
#endif
