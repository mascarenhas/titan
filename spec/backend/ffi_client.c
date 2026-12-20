#include "titan.h"
#include "codec_roundtrip.h"
#include "abi3_values.h"
#include <lualib.h>
#include <stdarg.h>
#include <string.h>
#include "ffi_values.h"

static lua_State *active;
extern int luaopen_byte_reader(lua_State *L);
extern void *byte_reader_symbols(const char *name);
extern int luaopen_ffi_fixture(lua_State *L);
extern void *ffi_fixture_symbols(const char *name);
extern Udata *ffi_fixture_init(lua_State *L);

/* The private resolver is the capability. A stale prototype or a different
 * image's address must not modify an already published native binding. */
static int bind_entry(lua_State *L) {
    const char *entry = "titan_raw_6666695f66697874757265_6964656e74697479";
    const char *key = "titan_raw_6666695f66697874757265_6964656e74697479_key";
    const TitanStringConst wrong = {4, "bad!"};
    const TitanStringConst *expected = lua_toboolean(L, 1) ? ffi_fixture_symbols(key) : &wrong;
    void **cell = lua_touserdata(L, 2);
    titan_bind_raw_checked(L, ffi_fixture_init(L), entry, key, expected, cell);
    return 0;
}

static int text_is(const TitanReflectionModule *arena, uint32_t id, const char *expected) {
    return id < arena->string_count && arena->strings[id].len == strlen(expected) &&
           !memcmp(arena->strings[id].data, expected, strlen(expected));
}

static int scoped_array(lua_State *L) {
    /* Module-local `foreign type FixtureSample = Sample` keeps `<module>.ffi` origin,
     * while header-declared `Sample` gets a deterministic shared `c-header-<sha256>` origin. */
    static const char mod_key[] = "Titan owned C owned ffi_fixture.ffi.FixtureSample[] metatable";
    Table *mt = titan_registry_lookup_owned_mt(L, mod_key, sizeof(mod_key) - 1);
    TitanReflectView view;
    if (!mt || !titan_reflect_owned(L, mt, &view) || view.builtin || !view.arena)
        return luaL_error(L, "missing scoped owned FixtureSample[]");
    const TitanReflectionModule *arena = view.arena;
    const TitanReflectOwned *owned = &arena->owned[view.index];
    const TitanReflectType *array = &arena->types[owned->type_id];
    if (!text_is(arena, owned->surface, mod_key) || owned->element_size != sizeof(Sample) ||
        array->kind != TITAN_TYPE_OWNED_ARRAY || array->arguments.count != 1)
        return luaL_error(L, "wrong owned FixtureSample[] profile");
    const TitanReflectType *element = &arena->types[arena->refs[array->arguments.first]];
    if (element->kind != TITAN_TYPE_C_TYPEDEF || element->arguments.count != 1)
        return luaL_error(L, "lost FixtureSample typedef");
    const TitanReflectForeign *alias = &arena->foreign_types[element->detail];
    if (!text_is(arena, alias->origin, "ffi_fixture.ffi") || !text_is(arena, alias->alias, "FixtureSample"))
        return luaL_error(L, "wrong FixtureSample typedef origin");
    const TitanReflectType *base = &arena->types[arena->refs[element->arguments.first]];
    if (base->kind != TITAN_TYPE_C_TYPEDEF) return luaL_error(L, "lost underlying Sample typedef");
    const TitanReflectForeign *header = &arena->foreign_types[base->detail];
    if (header->origin >= arena->string_count || arena->strings[header->origin].len != 73 ||
        memcmp(arena->strings[header->origin].data, "c-header-", 9) != 0 ||
        !text_is(arena, header->alias, "Sample"))
        return luaL_error(L, "wrong header Sample typedef origin");
    char header_key[160];
    int n = snprintf(header_key, sizeof(header_key), "Titan owned C owned %.*s.Sample[] metatable",
                     (int)arena->strings[header->origin].len, arena->strings[header->origin].data);
    if (n <= 0 || (size_t)n >= sizeof(header_key)) return luaL_error(L, "Sample key overflow");
    Table *header_mt = titan_registry_lookup_owned_mt(L, header_key, (size_t)n);
    if (!header_mt || header_mt == mt) return luaL_error(L, "missing distinct shared header Sample[]");
    return 0;
}

static int project_native(lua_State *L) {
    TValue source = lua_totvalue(L, 1), value, fields;
    TitanReflectView view;
    if (!ttisfulluserdata(&source) || !titan_reflect_metatable(L, uvalue(&source)->metatable, &view))
        return luaL_error(L, "missing reflected Projection");
    if (lua_gettop(L) >= 2) {
        fields = lua_totvalue(L, 2);
        titan_reflect_construct(L, &view, 0, &fields, &value);
        lua_pushtvalue(L, value);
        return 1;
    }
    Table *args = titan_reflect_projection_array(L, 4);
    for (int i = 1; i <= 4; ++i) {
        titan_reflect_project(L, uvalue(&source), i, &value);
        lua_pushtvalue(L, value);
        titan_reflect_projection_put(L, args, i);
    }
    fields = lua_totvalue(L, -1);
    lua_gc(L, LUA_GCCOLLECT);
    titan_reflect_construct(L, &view, 0, &fields, &value);
    lua_pushtvalue(L, value);
    return 2;
}

static int try_bind(lua_State *L, int matching, void **cell) {
    lua_pushcfunction(L, bind_entry);
    lua_pushboolean(L, matching);
    lua_pushlightuserdata(L, cell);
    int status = lua_pcall(L, 2, 0, 0);
    if (status != LUA_OK) lua_pop(L, 1);
    return status;
}

Pair combine(Pair p, Small n, _Bool plus) {
    p.x += plus ? n : -n;
    p.d *= 2;
    return p;
}

Pair callback(Pair p, Small n, _Bool plus) {
    return (Pair){p.d * 3, p.x + (plus ? n : -n)};
}

Packed change(Packed value, int *a, int *b) {
    *a = value.count + 1;
    *b += 2;
    return (Packed){value.tag + 1, *a};
}

Large rotate(Large before) {
    before.p.x += 9;
    return before;
}

int promoted(int marker, ...) {
    va_list list;
    va_start(list, marker);
    int small = va_arg(list, int);
    double real = va_arg(list, double);
    Packed packed = va_arg(list, Packed);
    va_end(list);
    return marker == 123 && small == -11 && real == 2.5 && packed.tag == 9 && packed.count == 52;
}

void write_then_jump(int *first, int *second) {
    *first = 64;
    *second += first == second ? 3 : 0;
    luaL_checkstack(active, 16000, "moving before a nonlocal C return");
    lua_gc(active, LUA_GCCOLLECT);
    luaL_error(active, "jump after aliased output");
}

int check(void) {
    lua_State *L = luaL_newstate();
    if (!L) return 1;
    active = L;
    luaL_openlibs(L);
    titan_module_preload(L, "ffi_fixture", 11, luaopen_ffi_fixture, ffi_fixture_symbols);
    titan_module_preload(L, "byte_reader", 11, luaopen_byte_reader, byte_reader_symbols);
    void *cell = NULL;
    if (try_bind(L, 0, &cell) == LUA_OK || cell) return 81;
    if (try_bind(L, 1, &cell) != LUA_OK || !cell || try_bind(L, 1, &cell) != LUA_OK) return 82;
    typedef int (*IdentityFn)(int);
    if (titan_cast_func(IdentityFn, titan_raw_address(&cell))(42) != 42) return 83;
    void *other = titan_cast_func(void *, luaopen_ffi_fixture);
    void *previous = other;
    if (try_bind(L, 1, &other) == LUA_OK || other != previous) return 84;
    lua_pushcfunction(L, roundtrip);
    lua_setglobal(L, "roundtrip");
    lua_pushcfunction(L, scoped_array);
    lua_setglobal(L, "scoped_array");
    lua_pushcfunction(L, project_native);
    lua_setglobal(L, "project_native");
    int status = luaL_dostring(L,
        "local m = require('ffi_fixture')\n"
        "do local br = require('byte_reader')\n"
        "assert(br.accept(m.raw_bytes()) == 93 and br.accept_alias(m.alias_bytes()) == 93)\n"
        "assert(not pcall(br.accept, m.alias_bytes()) and not pcall(br.accept_alias, m.raw_bytes())) end\n"
        "assert(m.publish(40)==41 and m.old_token()==-1)\n"
        "assert(m.publish(2)==33 and m.publish(4)==55 and m.old_token()==-1)\n"
        "assert(m.heap_publish(6)==7 and m.old_token()==-1)\n"
        "assert(m.pp_access()==1424 and m.constant_address(71)==71)\n"
        "assert(m.c_integer(-9,4)==-7 and m.c_integer(0,4)==0)\n"
        "assert(m.pointer_roundtrip(19)==38 and m.pointer_roundtrip(-7)==-14)\n"
        "assert(m.missing_pointer(nil) and not pcall(m.missing_pointer,{}))\n"
        "do local ok1,e1=pcall(m.bare_ptr_entry,nil); assert(not ok1 and e1:find('type error, dynamic coercion to foreign *void is unavailable',1,true),e1)\n"
        "local ok2,e2=pcall(m.bare_ptr_cb(),nil); assert(not ok2 and e2:find('type error, dynamic coercion to foreign *void is unavailable',1,true),e2)\n"
        "local ok3,e3=pcall(m.strict_call_ptr,m.bare_ptr_cb()); assert(not ok3 and e3:find('type error, strict observation of foreign *void is unavailable',1,true),e3) end\n"
        "do local calls=0; local function step() calls=calls+1;collectgarbage('collect');return 'ok' end\n"
        "assert(not pcall(m.fused,-1,step) and not pcall(m.fused,math.maxinteger,step) and calls==0)\n"
        "assert(m.fused(1,step)==42 and calls==1)\n"
        "assert(not pcall(m.tail_part,-1,step) and calls==1 and m.tail_part(3,step)==42 and calls==2) end\n"
        "do local p,q=project_native(m.projected()); collectgarbage('collect')\n"
        "assert(p[1][1][2]==23 and p[1][2]==39 and p[2][1]==6 and p[2][2]==-5 and p[3]==-1 and tonumber(p[4])==1.25)\n"
        "local r=project_native(q); assert(r[1][1][2]==23 and r[1][2]==39 and r[2][2]==-5 and r[3]==-1 and r[4]==p[4])\n"
        "local ok, why = pcall(project_native, m.projected(), m.bad_nested_projection())\n"
        "assert(not ok and why:find('reflected construction has too many values', 1, true), why) end\n"
        "assert(m.shift_c_opt() == 134 and m.shift_c_pair() == 134 and m.inline_gap() == 37)\n"
        "do local w=m.wide_make(); assert(m.wide_exact(w))\n"
        "assert(not pcall(function() return w.item end) and not pcall(function() w.item='bad' end))\n"
        "assert(m.wide_exact(w)); w.item=nil; assert(w.item==nil); w.item=42; assert(w.item==42) end\n"
        "assert(m.wide_pick(0,42)==0 and m.wide_pick(nil,42)==42 and m.wide_pick(nil,nil)==nil)\n"
        "assert(m.wide_fits(nil) and m.wide_fits(42) and m.wide_identity(42.0)==42)\n"
        "assert(m.boxed_byte(255.0) and not m.boxed_byte(256) and not m.boxed_byte(-1) and not m.boxed_byte('5'))\n"
        "assert(m.boxed_single(5) and not m.boxed_single(math.huge) and not m.boxed_single('3'))\n"
        "assert(m.boxed_pointer(nil) and not m.boxed_pointer(false) and not m.boxed_pointer({}))\n"
        "assert(m.wide_from(nil)==nil and m.wide_from(42)==42 and not pcall(m.wide_from,-1))\n"
        "assert(not pcall(m.wide_force,nil) and not pcall(m.wide_identity,-1))\n"
        "assert(m.wide_tail() and m.wide_protect())\n"
        "assert(m.wide_same(nil,nil) and not m.wide_same(nil,0) and m.wide_same(45,45) and not m.wide_same(45,46))\n"
        "assert(m.wide_real(nil,nil) and m.wide_real(0.5,0.5) and not m.wide_real(nil,0.5))\n"
        "assert(not m.optional_bool(nil) and not m.optional_bool(false) and m.optional_bool(true))\n"
        "assert(not pcall(m.wide_view,true)); local vw=m.wide_view(false);assert(vw.item==45 and m.read_wide(vw)==45)\n"
        "do local x,y,z=m.wide_echo(nil,0,72);assert(x==nil and y==0 and z==72) end\n"
        "assert(m.callback(48) == 48 and m.character(13) == 31)\n"
        "assert(m.packed(52) == 61 and m.packed_output() == 830)\n"
        "assert(m.aggregate() == 35 and m.nested() == 3151)\n"
        "assert(m.indirect() == 10 and m.promoted() == 1)\n"
        "assert(m.alias() == 116 and m.aliased_raise() == 67)\n"
        "local n=0; local function rhs() n=n+1; collectgarbage('collect'); return 15 end\n"
        "assert(not pcall(m.nested_buffers,2,rhs) and n==0)\n"
        "assert(m.nested_buffers(1,rhs)==47 and n==1)\n"
        "assert(m.heap_buffers(2,rhs)==65 and n==2 and m.heap_alias_buffers(2)==21)\n"
        "scoped_array()\n"
        "assert(m.optional_ptr_roundtrip()==41)\n"
        "assert(m.borrowed_case_all()==333)\n"
        "assert(m.tvalue_option_test(42) and m.tvalue_option_test(nil))\n"
        "do local pt, lt = m.foreign_trace_names()\n"
#ifndef TITAN_TARGET_BROWSER
        "assert(pt:find('in ffi_fixture.public_raw_trace', 1, true) and not pt:find('titan_impl_', 1, true), pt)\n"
        "assert(lt:find('in ffi_fixture.private_raw_trace', 1, true) and not lt:find('titan_impl_', 1, true), lt)\n"
#endif
        "assert(type(pt) == 'string' and type(lt) == 'string') end\n"
        "do local f=m.capture_ullong_opt(); assert(f()==true and f()==false) end\n"
        "do local ok1,e1=pcall(m.capture_copy_ullong); assert(not ok1 and e1:find('outside its Titan carrier range',1,true),e1)\n"
        "local ok2,e2=pcall(m.capture_copy_opt_ullong); assert(not ok2 and e2:find('outside its Titan carrier range',1,true),e2) end\n"
        "do local g1=m.mk_copy_int(); assert(g1()==5); debug.setupvalue(g1,5,'x')\n"
        "local ok1,e1=pcall(g1); assert(not ok1 and e1:find('expected integer',1,true),e1)\n"
        "local g2=m.mk_cell_int(); assert(g2()==6); debug.setupvalue(g2,5,7)\n"
        "local ok2,e2=pcall(g2); assert(not ok2 and e2:find('invalid Titan raw capture cell',1,true),e2) end\n"
        "do local r=m.make_ptr_rec()\n"
        "local ok1,e1=pcall(function() r.p=nil end); assert(not ok1 and e1:find('type error, dynamic coercion to foreign *int is unavailable',1,true),e1)\n"
        "local ok2,e2=pcall(function() r.o=nil end); assert(not ok2 and e2:find('type error, dynamic coercion to (foreign *int)? is unavailable',1,true),e2) end\n"
        "do local p,bytes=roundtrip(m.packet()); collectgarbage('collect')\n"
        "assert(m.packet_value(p)==104 and bytes==string.char(10,5,26,3,3,0,26,18,4,10,2,0,93)) end\n"
        "assert(m.buffer_call('A',function() collectgarbage('collect');return 'xB' end)==151)\n"
        "assert(m.bits() == 51 and m.narrow(-128) == -128 and m.narrow(127) == 127)\n"
        "for _,call in ipairs{function() m.narrow(128) end, function() m.narrow(-129) end,\n"
        "    function() m.narrow_real(math.huge) end, function() m.narrow_real(1e80) end, m.high} do\n"
        "  local ok, why = pcall(call); assert(not ok and why:find('outside the range',1,true),why) end\n"
        "assert(m.narrow_real(2.5) == 2.5)\n"
        "assert(m.checked(-4.75) == -4 and m.raw_float(7.5) == 7 and m.wrap(255) == -1)\n"
        "assert(m.checked_float(1.5) == 1.5 and not pcall(m.checked_float, math.huge))\n"
        "assert(not pcall(m.checked,1e50) and not pcall(m.checked, 0/0))\n"
        "assert(m.single_round(0x4000004000000001) == 0x4000008000000000)\n"
        "local ok,why = pcall(m.missing); assert(not ok and why:find('cannot call a NULL C function pointer',1,true),why)\n"
        "assert(m.callback(13) == 13)\n"
        "assert(m.rvalue_macro_index(1) == 16 and m.rvalue_macro_index(3) == 18 and m.rvalue_macro_const_ref() == 6)\n"
        "assert(not pcall(m.rvalue_macro_index, 4) and not pcall(m.rvalue_macro_index, -1))\n"
        "assert(m.tvalue_out_anchor_named() == 1); collectgarbage('collect'); collectgarbage('collect'); assert(m.tvalue_out_finalized_count() == 1)\n"
        "assert(m.tvalue_out_anchor_cast() == 1); collectgarbage('collect'); collectgarbage('collect'); assert(m.tvalue_out_finalized_count() == 1)\n"
        "assert(m.tvalue_out_anchor_catch() == 42); collectgarbage('collect'); collectgarbage('collect'); assert(m.tvalue_out_finalized_count() == 1)\n"
        "assert(m.auto_fam_ok() == 46 and m.owned_fam_ok(4) == 47 and m.call_raw_auto_fam() == 42)\n"
        "assert(not pcall(m.auto_fam_oob, 2) and not pcall(m.auto_fam_oob, -1))\n"
        "assert(not pcall(m.owned_fam_oob, 3, 3) and not pcall(m.owned_fam_oob, 3, -1))\n"
        "assert(m.anon_objects_ok() == 165)\n"
        "assert(m.callable_is_void_ptr(function() end) and not m.callable_is_void_ptr(42))\n"
        "do local br = require('byte_reader')\n"
        "assert(br.accept_shared_ptr(m.shared_ptr_make()) == 51 and br.accept_shared_arr(m.shared_arr_make()) == 53) end\n"
        "for _, name in ipairs({'c_bool_strict', 'c_bool_dynamic', 'c_bool_param'}) do\n"
        "  local fn = m[name]\n"
        "  assert(fn(true) == 10 and fn(false) == 20 and fn(1) == 10 and fn(0) == 20, name)\n"
        "  for _, bad in ipairs({2, -1}) do local ok,e=pcall(fn,bad); assert(not ok and e:find('type error, expected representable C-integer but found number',1,true), name..': '..tostring(e)) end\n"
        "  local oks,es=pcall(fn,'x'); assert(not oks and es:find('expected representable C-integer but found string',1,true), name)\n"
        "  local okn,en=pcall(fn,nil); assert(not okn and en:find('expected representable C-integer but found nil',1,true), name)\n"
        "end\n"
        "assert(not pcall(m.c_bool_strict, 1.0) and m.c_bool_dynamic(1.0) == 10 and m.c_bool_param(0.0) == 20)\n"
        "assert(m.c_bool_is(true) and m.c_bool_is(false) and m.c_bool_is(1) and m.c_bool_is(0))\n"
        "assert(not m.c_bool_is(2) and not m.c_bool_is('x') and not m.c_bool_is(nil))\n"
        "assert(m.c_bool_lua_call(function() return true end) == 10 and m.c_bool_lua_call(function() return 1 end) == 10)\n"
        "do local ok,e=pcall(m.c_bool_lua_call, function() return 2 end); assert(not ok and e:find('expected representable C-integer but found number',1,true), e) end\n"
        "m.c_bool_global = true; assert(m.c_bool_read_global() == 10 and m.c_bool_global == 1)\n"
        "m.c_bool_global = 0; assert(m.c_bool_read_global() == 20 and m.c_bool_global == 0)\n"
        "do local ok,e=pcall(function() m.c_bool_global = 2 end); assert(not ok and e:find('expected representable C-integer but found number',1,true), e) end\n"
        "assert(m.u128_ops_ok())\n"
        "do local ok,e=pcall(m.u128_float_overflow); assert(not ok and e:find('numeric value is outside the range of foreign float',1,true), e) end\n"
        "do local items = m.c_bool_make_array()\n"
        "  assert(items[1] == 1 and items[2] == 0)\n"
        "  items[3] = true; items[4] = false; items[5] = 1; items[6] = 0\n"
        "  assert(items[3] == 1 and items[4] == 0 and items[5] == 1 and items[6] == 0)\n"
        "  assert(not pcall(function() items[7] = 2 end) and not pcall(function() items[7] = 'x' end))\n"
        "  assert(m.c_bool_read_array(items, 3) == 'true' and m.c_bool_read_array(items, 4) == 'false' and m.c_bool_read_array(items, 7) == 'absent')\n"
        "  for _, entries in ipairs({ m.c_bool_make_map(), m.c_bool_literal_map() }) do\n"
        "    assert(entries.yes == 1 and entries.no == 0)\n"
        "    assert(m.c_bool_read_map(entries, 'yes') == 'true' and m.c_bool_read_map(entries, 'no') == 'false' and m.c_bool_read_map(entries, 'none') == 'absent')\n"
        "    entries.yes = false; entries.no = true\n"
        "    assert(entries.yes == false and entries.no == true)\n"
        "    assert(m.c_bool_read_map(entries, 'yes') == 'false' and m.c_bool_read_map(entries, 'no') == 'true')\n"
        "    entries.bad = 2; assert(not pcall(m.c_bool_read_map, entries, 'bad'))\n"
        "  end\n"
        "  assert(m.c_bool_view_value(true) == 1 and m.c_bool_view_value(false) == 0)\n"
        "  local erased = m.c_bool_erased_array(); assert(erased[1] == true and erased[2] == false)\n"
        "end\n"
        "assert(m.indirect_aggregate_ok() == 250)\n"
        "assert(m.read_bool_opt_global() == 'nil' and m.c_bool_opt_global == nil)\n"
        "m.set_bool_opt_global(false); assert(m.c_bool_opt_global == 0 and m.read_bool_opt_global() == 'no')\n"
        "m.set_bool_opt_global(true); assert(m.c_bool_opt_global == 1 and m.read_bool_opt_global() == 'yes')\n"
        "m.set_bool_opt_global(nil); assert(m.c_bool_opt_global == nil and m.read_bool_opt_global() == 'nil')\n"
        "m.c_bool_opt_global = false; assert(m.c_bool_opt_global == 0 and m.read_bool_opt_global() == 'no')\n"
        "m.c_bool_opt_global = true; assert(m.c_bool_opt_global == 1 and m.read_bool_opt_global() == 'yes')\n"
        "m.c_bool_opt_global = nil; assert(m.c_bool_opt_global == nil and m.read_bool_opt_global() == 'nil')\n"
        "assert(m.priv_bool_opt_roundtrip() == 'no,yes,nil')\n"
        "assert(m.read_int_opt_global() == -1)\n"
        "m.set_int_opt_global(41); assert(m.c_int_opt_global == 41 and m.read_int_opt_global() == 41)\n"
        "m.c_int_opt_global = 52; assert(m.read_int_opt_global() == 52)\n"
        "m.c_int_opt_global = nil; assert(m.read_int_opt_global() == -1)\n"
        "m.set_float_globals(1.25, 2.5)\n"
        "do local a,b,c,d = m.read_float_globals(); assert(a==1.25 and b==1.25 and c==1.25 and d==2.5) end\n"
        "m.c_float_global = 3.5; m.c_double_global = 4.5; m.c_ldbl_global = 5.5; m.c_double_opt_global = nil\n"
        "do local a,b,c,d = m.read_float_globals(); assert(a==3.5 and b==4.5 and c==5.5 and d==-1.0) end\n");
    if (status != LUA_OK) {
        fprintf(stderr, "foreign client: %s\n", lua_tostring(L, -1));
    } else {
        lua_getfield(L, LUA_REGISTRYINDEX, TITAN_NAMES_KEY);
        if (!lua_istable(L, -1)) {
            status = 11;
        } else {
            int saw_pub_raw = 0, saw_priv_raw = 0;
            lua_pushnil(L);
            while (lua_next(L, -2) != 0) {
                const char *val = lua_tostring(L, -1);
                if (val && strcmp(val, "ffi_fixture.public_raw_trace") == 0) saw_pub_raw = 1;
                if (val && strcmp(val, "ffi_fixture.private_raw_trace") == 0) saw_priv_raw = 1;
                lua_pop(L, 1);
            }
            if (!saw_pub_raw || !saw_priv_raw) status = 12;
        }
        lua_pop(L, 1);
    }
    lua_close(L);
    active = NULL;
    return status;
}

#ifndef TITAN_TARGET_BROWSER
int main(void) { return check(); }
#endif
