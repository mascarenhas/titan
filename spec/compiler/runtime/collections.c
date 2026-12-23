/* Collection and Interface checks share a Lua state with the closure probe,
** but use an independent witness owner with no first-class functions. */
#include "lua.h"
#include "lauxlib.h"
#include "titan.h"
#include "abi3_values.h"

#define CHECK(expr) do { if (!(expr)) { \
  fprintf(stderr, "collections:%d: %s\n", __LINE__, #expr); abort(); \
} } while (0)

static int writer(lua_State *L) {
  CHECK(lua_type(L, lua_upvalueindex(1)) == LUA_TUSERDATA);
  lua_Integer value = luaL_checkinteger(L, 1);
  luaL_checkstack(L, 10000, "moving Array writer stack");
  lua_gc(L, LUA_GCCOLLECT);
  lua_pushinteger(L, value);
  return 1;
}
static int attempt_write(lua_State *L) {
  lua_pushvalue(L, 3);
  lua_seti(L, 1, lua_tointeger(L, 2));
  return 0;
}
static void deny_write(lua_State *L, Udata *proxy, int index, const char *text) {
  lua_pushcfunction(L, attempt_write);
  titan_pushmodule(L, proxy);
  lua_pushinteger(L, index);
  lua_pushstring(L, text);
  CHECK(lua_pcall(L, 3, 0, 0) == LUA_ERRRUN);
  lua_pop(L, 1);
}

static void arrays(lua_State *L, Udata *module) {
  int base = lua_gettop(L);
  Table *mutable_mt, *const_mt;
  titan_array_metatables(L, &mutable_mt, &const_mt);
  titan_pushmodule(L, module);
  lua_pushcclosure(L, writer, 1);
  lua_pushnil(L);
  Table *array = titan_array_new(L, mutable_mt, 1, s2v(L->top.p - 2), L->top.p - 1);
  Udata *proxy = titan_array_require_proxy(array);
  lua_settop(L, base);
  titan_pushmodule(L, proxy);
  lua_gc(L, LUA_GCCOLLECT);  /* the proxy alone roots the writer and backing */
  lua_pushliteral(L, "21");
  lua_seti(L, -2, 113);
  CHECK(titan_array_length(array) == 113 && array->asize > 113);
  CHECK(lua_geti(L, -1, 112) == LUA_TNIL);
  lua_pop(L, 1);
  CHECK(lua_geti(L, -1, 113) == LUA_TNUMBER && lua_tointeger(L, -1) == 21);
  lua_pop(L, 1);
  deny_write(L, proxy, 0, "22");
  deny_write(L, proxy, 113, "not an integer");
  lua_pushinteger(L, 8);
  lua_seti(L, -2, 2);
  lua_pushnil(L);
  Table *copy = titan_array_shallow_copy(L, array, mutable_mt, const_mt, L->top.p - 1);
  Udata *immutable = titan_array_try_proxy(copy, const_mt);
  CHECK(immutable && !titan_array_try_proxy(copy, mutable_mt));
  deny_write(L, immutable, 3, "4");
  lua_pushnil(L);
  lua_seti(L, base + 1, 113);
  CHECK(titan_array_length(array) == 2 && titan_array_length(copy) == 113);
  TValue value;
  CHECK(titan_array_get(copy, 113, &value) == LUA_VNUMINT && ivalue(&value) == 21);
  CHECK(titan_array_freeze(L, array, mutable_mt, const_mt) == array);
  CHECK(titan_array_try_backing(s2v(L->ci->func.p + base + 1), const_mt) == array);
  CHECK(ttisnil(&proxy->uv[1].uv));
  deny_write(L, proxy, 2, "42");

  /* Copying a metatable and UV0 does not turn another userdata into the
  ** unique proxy associated with a backing. Never index a short UV area. */
  for (int count = 0; count <= 2; count += 2) {
    lua_newuserdatauv(L, 0, count);
    if (count) {
      sethvalue2s(L, L->top.p, array); L->top.p++;
      lua_setiuservalue(L, -2, 1);
    }
    sethvalue2s(L, L->top.p, const_mt); L->top.p++;
    lua_setmetatable(L, -2);
    CHECK(!titan_array_try_backing_either(s2v(L->top.p - 1), mutable_mt, const_mt));
    lua_pop(L, 1);
  }
  lua_settop(L, base);
}

static int lookup_owned(lua_State *L) {
  const TitanOwnedBuiltin *b = titan_owned_find_builtin("unsigned char", 13);
  titan_owned_builtin_metatable(L, b, 0);
  return 0;
}
static void owned(lua_State *L) {
  const TitanOwnedBuiltin *b = titan_owned_find_builtin("unsigned char", 13);
  CHECK(b && !titan_owned_builtin_metatable(L, b, 0));
  Table *mt = titan_owned_builtin_metatable(L, b, 1);
  CHECK(mt && titan_owned_builtin_metatable(L, b, 0) == mt);
  CHECK(mt != titan_owned_builtin_metatable(L, titan_owned_find_builtin("char", 4), 1));
  const TitanCodecCProfile profile = {TITAN_CODEC_WIRE_UINT64, 0, 0, 8, 1};
  const uint8_t data[] = {10, 4, 0, 42, 255, 1};
  Udata *u = titan_codec_decode_owned_c_data(L, data, sizeof(data), mt, &profile, 1);
  lua_gc(L, LUA_GCCOLLECT);
  TValue object = lua_totvalue(L, -1);
  const uint8_t *bytes;
  size_t count, length;
  CHECK(titan_owned_udata_info(object, &bytes, &count, &length));
  CHECK(count == 3 && length == 3 && !memcmp(bytes, "\0\052\377", 3));
  const lua_Integer bad[] = {-1, 0, 4, INT64_C(4294967299)};
  for (size_t i = 0; i < sizeof(bad) / sizeof(*bad); ++i) {
    setivalue(&u->uv[0].uv, bad[i]);
    CHECK(!titan_owned_udata_info(object, &bytes, &count, &length));
  }
  setivalue(&u->uv[0].uv, 3);
  CHECK(lua_getmetatable(L, -1));
  CHECK(lua_rawgetp(L, -1, TITAN_MT_TYPE) == LUA_TSTRING);
  CHECK(!strcmp(lua_tostring(L, -1), b->surface));
  lua_pop(L, 1);
  lua_pushliteral(L, "signed char");
  lua_rawsetp(L, -2, TITAN_MT_TYPE);
  lua_pushcfunction(L, lookup_owned);
  CHECK(lua_pcall(L, 0, 0, 0) == LUA_ERRRUN);
  lua_pop(L, 1);
  lua_pushstring(L, b->surface);
  lua_rawsetp(L, -2, TITAN_MT_TYPE);
  lua_pop(L, 2);
}

/* A second applied witness shares the same erased metatable pair, but it
** may not splice a method from each of the two registered method tables. */
static lua_Integer live(Udata *object) { return ivalue(&object->uv[0].uv); }
static lua_Integer plus_one(Udata *object) { return live(object) + 1; }
static lua_Integer minus_one(Udata *object) { return live(object) - 1; }
static const TitanInterfaceMethod first[] = {
  titan_cast_func(TitanInterfaceMethod, live), titan_cast_func(TitanInterfaceMethod, plus_one),
};
static const TitanInterfaceMethod second[] = {
  titan_cast_func(TitanInterfaceMethod, minus_one), titan_cast_func(TitanInterfaceMethod, live),
};
static int calls;
static const TitanTransferModule empty = {"fixture.emitter", 0, NULL};
static const TitanRuntimeModule emitter_view = {.name = "fixture.emitter", .transfer = &empty};
static void *resolver(const char *symbol) {
  if (!strcmp(symbol, TITAN_TRANSFER_MANIFEST_SYMBOL)) return (void *)&empty;
  return NULL;
}

static void make(lua_State *L, Udata *emitter, Udata *object, TValue *out,
                 const TitanInterfaceMethod *entries) {
  ++calls;
  luaL_checkstack(L, 20000, "moving Interface stack");
  lua_gc(L, LUA_GCCOLLECT);
  void *payload = lua_newuserdatauv(L, sizeof(first), 3);
  memcpy(payload, entries, sizeof(first));
  lua_pushtvalue(L, emitter->uv[0].uv);
  lua_setmetatable(L, -2);
  titan_pushmodule(L, emitter);
  lua_setiuservalue(L, -2, 1);
  titan_pushmodule(L, object);
  lua_setiuservalue(L, -2, 2);
  lua_pushtvalue(L, object->uv[0].uv);
  lua_setiuservalue(L, -2, 3);
  setobj(L, out, s2v(L->top.p - 1));
  lua_pop(L, 1);
}
static void make_first(lua_State *L, Udata *emitter, Udata *object, TValue *out) {
  make(L, emitter, object, out, first);
}
static void make_second(lua_State *L, Udata *emitter, Udata *object, TValue *out) {
  make(L, emitter, object, out, second);
}

static Udata *register_pair(lua_State *L, Table *concrete, Table *target) {
  int fresh;
  Udata *emitter = titan_runtime_begin(L, &emitter_view, resolver, sizeof(TitanModuleData), 1, &fresh);
  CHECK(fresh);
  sethvalue2s(L, L->top.p, target); L->top.p++;
  lua_setiuservalue(L, -2, 1);
  titan_interface_witness(L, emitter, concrete, target, 1, 2, first, make_first);
  titan_interface_witness(L, emitter, concrete, target, 1, 2, second, make_second);
  return emitter;
}
static int bad_method(lua_State *L) {
  Udata *wrapper = uvalue(s2v(L->ci->func.p + 1));
  titan_interface_method(L, wrapper, wrapper->metatable, 1, 2, (int)lua_tointeger(L, 2));
  return 0;
}
static void reject_method(lua_State *L, Udata *wrapper, int ordinal) {
  lua_pushcfunction(L, bad_method);
  titan_pushmodule(L, wrapper);
  lua_pushinteger(L, ordinal);
  CHECK(lua_pcall(L, 2, 0, 0) == LUA_ERRRUN);
  lua_pop(L, 1);
}
static int register_wrong(lua_State *L) {
  Table *source = hvalue(s2v(L->ci->func.p + 1));
  Table *target = hvalue(s2v(L->ci->func.p + 2));
  TitanModuleData *data = lua_newuserdatauv(L, sizeof(*data), 0);
  data->symbols = NULL;
  titan_interface_witness(L, uvalue(s2v(L->top.p - 1)), source, target, 1, 2, first, make_first);
  return 0;
}

static void interfaces(lua_State *L, Udata *module, Udata *object) {
  int base = lua_gettop(L);
  TValue source = lua_totvalue(L, -1);
  lua_newtable(L);
  Table *target = hvalue(s2v(L->top.p - 1));
  lua_pushinteger(L, TITAN_INTERFACE);
  lua_rawsetp(L, -2, TITAN_BRAND);
  titan_pushmodule(L, module);
  lua_rawsetp(L, -2, TITAN_MT_MOD);
  lua_pushcfunction(L, register_wrong);
  sethvalue2s(L, L->top.p, object->metatable); L->top.p++;
  lua_pushvalue(L, base + 1);
  CHECK(lua_pcall(L, 2, 0, 0) == LUA_ERRRUN);
  CHECK(strstr(lua_tostring(L, -1), "invalid Titan Interface emitter"));
  lua_pop(L, 1);
  CHECK(!titan_interface_coerce(L, &source, target, 1, NULL));
  ptrdiff_t level = savestack(L, L->top.p);
  register_pair(L, object->metatable, target);
  CHECK(titan_interface_coerce(L, &source, target, 1, NULL));
  titan_unwind_close(L, level);
  CHECK(!titan_interface_coerce(L, &source, target, 1, NULL));
  Udata *emitter = register_pair(L, object->metatable, target);
  CHECK(titan_runtime_publish(L, &emitter_view, emitter) == emitter && emitter != module);
  CHECK(lua_gettop(L) == base + 1 && titan_interface_coerce(L, &source, target, 1, NULL));
  CHECK(calls == 0);
  TValue result;
  CHECK(titan_interface_coerce(L, &source, target, 0, &result));
  lua_pushtvalue(L, result);
  Udata *a = uvalue(&result);
  CHECK(calls == 1 && uvalue(&a->uv[0].uv) == emitter && uvalue(&a->uv[1].uv) == object);
  CHECK(titan_interface_coerce(L, &result, target, 0, &result));
  CHECK(uvalue(&result) == a && calls == 1);
  setivalue(&object->uv[0].uv, 19);
  CHECK(ivalue(&a->uv[2].uv) == 7);
  typedef lua_Integer (*Method)(Udata *);
  TitanInterfaceMethod selected = titan_interface_method(L, a, target, 1, 2, 0);
  CHECK(selected == first[0] && titan_cast_func(Method, selected)(object) == 19);
  make_second(L, emitter, object, &result);
  lua_pushtvalue(L, result);
  Udata *b = uvalue(&result);
  lua_gc(L, LUA_GCCOLLECT);
  CHECK(titan_interface_method(L, b, target, 1, 2, 0) == second[0]);
  reject_method(L, a, -1);
  reject_method(L, a, 2);
  TitanInterfaceMethod *slots = (TitanInterfaceMethod *)getudatamem(a);
  slots[1] = second[1];
  reject_method(L, a, 0);
  slots[1] = first[1];
  titan_pushmodule(L, module);
  lua_setiuservalue(L, base + 2, 1);
  reject_method(L, a, 0);
  lua_newuserdatauv(L, sizeof(first) - 1, 3);
  Udata *short_wrapper = uvalue(s2v(L->top.p - 1));
  sethvalue2s(L, L->top.p, target); L->top.p++;
  lua_setmetatable(L, -2);
  reject_method(L, short_wrapper, 0);
  lua_settop(L, base);
}

static void push_branded(lua_State *L, int brand) {
  lua_newtable(L);
  if (brand) {
    lua_pushinteger(L, brand);
    lua_rawsetp(L, -2, TITAN_BRAND);
  }
}

/* Push a userdata with `slots` user values: a branded metatable, a module and
** a subject, as far as they fit. */
static Udata *shaped(lua_State *L, int brand, int slots, Udata *module, const TValue *subject) {
  lua_newuserdatauv(L, 0, slots);
  Udata *object = uvalue(s2v(L->top.p - 1));
  push_branded(L, brand);
  lua_setmetatable(L, -2);
  if (slots > 0) {
    titan_pushmodule(L, module);
    lua_setiuservalue(L, -2, 1);
  }
  if (slots > 1) {
    lua_pushtvalue(L, *subject);
    lua_setiuservalue(L, -2, 2);
  }
  return object;
}

/* Reading a concrete type finds the object inside an Interface wrapper, but
** only inside a genuine one. */
static void wrapped(lua_State *L, Udata *module, Udata *object) {
  int base = lua_gettop(L);
  Table *concrete = object->metatable;
  TValue subject, inner;
  setuvalue(L, &subject, object);
  Udata *wrapper = shaped(L, TITAN_INTERFACE, 2, module, &subject);
  setuvalue(L, &inner, wrapper);
  CHECK(titan_wrapped_nominal(wrapper, concrete) == object);
  CHECK(titan_wrapped_nominal(shaped(L, TITAN_INTERFACE, 5, module, &subject), concrete) == object);

  /* The exact test and the static downcast do not look through a wrapper. */
  CHECK(titan_matches_nominal(&subject, concrete) && !titan_matches_nominal(&inner, concrete));
  CHECK(titan_interface_receiver(&inner, wrapper->metatable, concrete) == object);
  CHECK(!titan_interface_receiver(&inner, concrete, concrete));

  /* Another concrete type, and a wrapper inside a wrapper. */
  CHECK(!titan_wrapped_nominal(wrapper, wrapper->metatable));
  CHECK(!titan_wrapped_nominal(shaped(L, TITAN_INTERFACE, 2, module, &inner), concrete));

  /* The right shape without the brand, or with the brand of something else. */
  const int brands[] = {0, TITAN_ARRAY, TITAN_CONST_ARRAY, TITAN_RECORD, TITAN_UNION, TITAN_OWNED};
  for (size_t i = 0; i < sizeof(brands) / sizeof(*brands); ++i)
    CHECK(!titan_wrapped_nominal(shaped(L, brands[i], 2, module, &subject), concrete));
  Udata *text = shaped(L, 0, 2, module, &subject);
  CHECK(lua_getmetatable(L, -1));
  lua_pushfstring(L, "%d", TITAN_INTERFACE);
  lua_rawsetp(L, -2, TITAN_BRAND);
  lua_pop(L, 1);
  CHECK(!titan_wrapped_nominal(text, concrete));
  /* Only a raw brand counts, not one that a metatable supplies. */
  Udata *indirect = shaped(L, 0, 2, module, &subject);
  CHECK(lua_getmetatable(L, -1));
  lua_newtable(L);
  push_branded(L, TITAN_INTERFACE);
  lua_setfield(L, -2, "__index");
  lua_setmetatable(L, -2);
  lua_pop(L, 1);
  CHECK(!titan_wrapped_nominal(indirect, concrete));

  /* The brand without the shape: never index a short user value area. */
  for (int slots = 0; slots < 2; ++slots)
    CHECK(!titan_wrapped_nominal(shaped(L, TITAN_INTERFACE, slots, module, &subject), concrete));
  lua_newuserdatauv(L, 0, 2);
  CHECK(!titan_wrapped_nominal(uvalue(s2v(L->top.p - 1)), concrete)); /* no metatable */
  TValue odd;
  setnilvalue(&odd);
  CHECK(!titan_wrapped_nominal(shaped(L, TITAN_INTERFACE, 2, module, &odd), concrete));
  setpvalue(&odd, object);
  CHECK(!titan_wrapped_nominal(shaped(L, TITAN_INTERFACE, 2, module, &odd), concrete));
  sethvalue(L, &odd, concrete);
  CHECK(!titan_wrapped_nominal(shaped(L, TITAN_INTERFACE, 2, module, &odd), concrete));
  Udata *orphan = shaped(L, TITAN_INTERFACE, 2, module, &subject);
  lua_pushnil(L);
  lua_setiuservalue(L, -2, 1);
  CHECK(!titan_wrapped_nominal(orphan, concrete));
  lua_settop(L, base);
}

void check_collections(lua_State *L, Udata *module, Udata *object) {
  luaL_checkstack(L, 32, "checking collections");
  arrays(L, module);
  owned(L);
  interfaces(L, module, object);
  wrapped(L, module, object);
  puts("ABI 3 Array owners, owned buffers and Interface witnesses passed");
}
