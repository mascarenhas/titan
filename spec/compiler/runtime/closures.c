/* Independent ABI 3 producer and two real Lua states. No compiler code, Lua
** descriptor interpreter, transfer of live GC pointers, or generated header. */
#include "lua.h"
#include "lauxlib.h"
#include "titan.h"

#define CHECK(expr) do { if (!(expr)) { \
  fprintf(stderr, "closures:%d: %s\n", __LINE__, #expr); abort(); \
} } while (0)
#define SPAN(bytes) {sizeof(bytes) - 1, bytes}
#define NATIVE(fn) titan_cast_func(void *, fn)
#define NAME "fixture.closures"
#define MT 0
#define CTX 1
#define KEY "TAK\1F\0i64\0i64"

static const TitanStringConst key = SPAN(KEY);
static const TitanStringConst caller_key = SPAN(KEY);
static const TitanStringConst adapted = SPAN("TAK\1F\0i64\0number");
static const TitanStringConst wrong = SPAN("TAK\1F\0f64\0i64");
static const TitanRuntimeModule view;
static void *symbols(const char *name);
static int checks;

void check_collections(lua_State *L, Udata *module, Udata *object);

typedef struct Heap { int fail, denied; } Heap;
static void *allocator(void *ud, void *bytes, size_t old, size_t size) {
  Heap *heap = ud;
  if (!size) { free(bytes); return NULL; }
  if (heap->fail && (!bytes || size > old)) { ++heap->denied; return NULL; }
  if (bytes && size <= old) return bytes;
  void *result = malloc(size);
  if (result && bytes) { memcpy(result, bytes, old); free(bytes); }
  return result;
}
static Heap *heap(lua_State *L) {
  void *ud;
  lua_getallocf(L, &ud);
  return (Heap *)ud;
}

static void expect(lua_State *L, lua_CFunction check, int nargs, const char *reason) {
  int top = lua_gettop(L) - nargs;
  lua_pushcfunction(L, check);
  lua_insert(L, top + 1);
  int status = lua_pcall(L, nargs, 0, 0);
  if (status != LUA_ERRRUN || !strstr(lua_tostring(L, -1), reason)) {
    fprintf(stderr, "expected %s; got %s\n", reason, status ? lua_tostring(L, -1) : "success");
    abort();
  }
  lua_pop(L, 1);
  CHECK(lua_gettop(L) == top);
  ++checks;
}

typedef lua_Integer (*Call)(lua_State *, Udata *, CClosure *, lua_Integer);

static lua_Integer plain(lua_State *L, Udata *mod, CClosure *fn, lua_Integer x) {
  return ivalue(&mod->uv[CTX].uv) + x;
}
static lua_Integer bound(lua_State *L, Udata *mod, CClosure *fn, lua_Integer x) {
  Udata *self = uvalue(&fn->upvalue[4]);
  CHECK(self->metatable == hvalue(&mod->uv[MT].uv));
  return ivalue(&self->uv[0].uv) + x;
}
static lua_Integer step(lua_State *L, Udata *mod, CClosure *fn, lua_Integer delta) {
  Udata *box = uvalue(&fn->upvalue[4]);
  CHECK(ttisstring(&fn->upvalue[5]) && tsslen(tsvalue(&fn->upvalue[5])) == 7);
  lua_Integer value = ivalue(&box->uv[0].uv) + delta;
  setivalue(&box->uv[0].uv, value);
  return value;
}
static lua_Integer dispatch(lua_State *L, CClosure *fn, lua_Integer n) {
  Call enter = titan_cast_func(Call, pvalue(&fn->upvalue[2]));
  return enter(L, uvalue(&fn->upvalue[0]), fn, n);
}
static lua_Number adjust(lua_State *L, Udata *mod, CClosure *fn, lua_Integer n) {
  CClosure *original = titan_checked_callable(L, &fn->upvalue[fn->nupvalues - 2], &caller_key);
  return (lua_Number)dispatch(L, original, n);
}

static int coercive(lua_State *L) {
  CClosure *fn = clCvalue(s2v(L->ci->func.p));
  void *native = pvalue(&fn->upvalue[2]);
  fn = titan_lua_entry_unwrap(L, fn, native == NATIVE(adjust) ? NATIVE(bound) : native);
  lua_pushinteger(L, dispatch(L, fn, luaL_checkinteger(L, 1)));
  return 1;
}
static int strict(lua_State *L) {
  CClosure *fn = titan_strict_entry_carrier(L, coercive, strict, sizeof(TitanModuleData));
  if (!lua_isinteger(L, 2)) return luaL_error(L, "strict integer");
  lua_pushinteger(L, dispatch(L, fn, lua_tointeger(L, 2)));
  return 1;
}
static int relay(lua_State *L) {
  CClosure *fn = titan_strict_adapter_carrier(L, NATIVE(adjust), relay, sizeof(TitanModuleData));
  lua_pushnumber(L, adjust(L, uvalue(&fn->upvalue[0]), fn, luaL_checkinteger(L, 2)));
  return 1;
}

static void project_plain(lua_State *L, CClosure *fn) { titan_transfer_project_empty(L, fn, coercive); }
static void restore_plain(lua_State *L, Udata *mod, int base) {
  titan_transfer_restore_empty(L, mod, coercive, &key, NATIVE(plain), strict);
}
static void project_bound(lua_State *L, CClosure *fn) {
  titan_transfer_project_bound(L, fn, coercive, &key, NATIVE(bound), strict, MT, symbols);
}
static void restore_bound(lua_State *L, Udata *mod, int base) {
  titan_transfer_restore_bound(L, mod, base, coercive, &key, NATIVE(bound), strict, MT, symbols);
}
static void restore_adjust(lua_State *L, Udata *mod, int base) {
  titan_transfer_restore_adapter(L, mod, base, &caller_key, &adapted, NATIVE(adjust), relay);
}

/* A captured binding has an independent cell on each reconstruction. Two
** sibling closures inside the same activation deliberately share one cell. */
static void capture(lua_State *L, Udata *mod, Udata *box, int label) {
  label = lua_absindex(L, label);
  titan_pushmodule(L, mod);
  lua_pushconstlightuserdata(L, &key);
  lua_pushlightuserdata(L, NATIVE(step));
  lua_pushlightuserdata(L, TITAN_BRAND);
  titan_pushmodule(L, box);
  lua_pushvalue(L, label);
  lua_pushcfunction(L, strict);
  lua_pushcclosure(L, coercive, 7);
}
static void project_step(lua_State *L, CClosure *fn) {
  CHECK(titan_transfer_entry(L, fn)->native == NATIVE(step));
  Udata *box = uvalue(&fn->upvalue[4]);
  lua_pushtvalue(L, box->uv[0].uv);
  lua_pushtvalue(L, fn->upvalue[5]);
}
static void restore_step(lua_State *L, Udata *mod, int base) {
  base = lua_absindex(L, base);
  CHECK(lua_isinteger(L, base) && lua_type(L, base + 1) == LUA_TSTRING);
  lua_newuserdatauv(L, 0, 1);
  Udata *box = uvalue(s2v(L->top.p - 1));
  lua_pushvalue(L, base);
  lua_setiuservalue(L, -2, 1);
  luaL_checkstack(L, 4096, "restoring cells");
  lua_gc(L, LUA_GCCOLLECT);
  capture(L, mod, box, base + 1);
  lua_remove(L, -2);
}

static const TitanTransferEntry entries[] = {
  {NATIVE(plain), strict, 0, project_plain, restore_plain, coercive, &key},
  {NATIVE(bound), strict, 1, project_bound, restore_bound, coercive, &key},
  {NATIVE(step), strict, 2, project_step, restore_step, coercive, &key},
  {NATIVE(adjust), relay, 1, titan_transfer_project_adapter, restore_adjust, NULL, &adapted},
};
static const TitanTransferModule manifest = {NAME, sizeof(entries) / sizeof(*entries), entries};
static void *symbols(const char *name) {
  if (!strcmp(name, TITAN_TRANSFER_MANIFEST_SYMBOL)) return (void *)&manifest;
  return NULL;
}
static void *foreign_symbols(const char *name) { return NULL; }

static Udata *begin(lua_State *L) {
  int fresh = 0;
  Udata *module = titan_runtime_begin(L, &view, symbols, sizeof(TitanModuleData), 2, &fresh);
  CHECK(fresh && uvalue(s2v(L->top.p - 1)) == module);
  lua_newtable(L);
  lua_pushinteger(L, TITAN_RECORD);
  lua_rawsetp(L, -2, TITAN_BRAND);
  titan_pushmodule(L, module);
  lua_rawsetp(L, -2, TITAN_MT_MOD);
  lua_setiuservalue(L, -2, MT + 1);
  lua_pushinteger(L, 35);
  lua_setiuservalue(L, -2, CTX + 1);
  return module;
}
static Udata *initialize(lua_State *L) {
  Udata *module = begin(L);
  return titan_runtime_publish(L, &view, module);
}
static const TitanRuntimeModule view = {
  NAME, SPAN("0123456789abcdef0123456789abcdef"), initialize, 0, NULL, 0, NULL, &manifest,
};

static Udata *receiver(lua_State *L, Udata *mod, lua_Integer n) {
  lua_newuserdatauv(L, 0, 1);
  Udata *object = uvalue(s2v(L->top.p - 1));
  lua_pushtvalue(L, mod->uv[MT].uv);
  lua_setmetatable(L, -2);
  lua_pushinteger(L, n);
  lua_setiuservalue(L, -2, 1);
  return object;
}

static int validate(lua_State *L) {
  titan_checked_callable(L, s2v(L->ci->func.p + 1), &caller_key);
  return 0;
}
static int invoke(lua_State *L) {
  lua_pushinteger(L, 1);
  lua_call(L, 1, 1);
  return 1;
}
static int projection(lua_State *L) {
  project_bound(L, clCvalue(s2v(L->ci->func.p + 1)));
  return 0;
}
static int handoff(lua_State *L) {
  titan_codec_handoff_valid(L, lua_totvalue(L, 1));
  return 0;
}
static int manifest_owner(lua_State *L) {
  titan_transfer_manifest(L, uvalue(s2v(L->ci->func.p + 1)));
  return 0;
}
static int token(lua_State *L) {
  titan_transfer_resolve(L, uvalue(s2v(L->ci->func.p + 1)), lua_touserdata(L, 2));
  return 0;
}
static int restore(lua_State *L) {
  Udata *mod = uvalue(s2v(L->ci->func.p + 1));
  int slot = (int)lua_tointeger(L, 2);
  titan_transfer_restore_bound(L, mod, 3, coercive, &key, NATIVE(bound), strict,
                               slot, slot == -2 ? foreign_symbols : symbols);
  return 0;
}
static int restore_wrong(lua_State *L) {
  Udata *mod = uvalue(s2v(L->ci->func.p + 1));
  const void *key_or_copy = lua_toboolean(L, 2) ? &key : &caller_key;
  void *native = lua_toboolean(L, 2) ? NATIVE(bound) : NATIVE(plain);
  titan_transfer_restore_empty(L, mod, coercive, key_or_copy, native, strict);
  return 0;
}
static int adjust_wrong(lua_State *L) {
  Udata *mod = uvalue(s2v(L->ci->func.p + 1));
  titan_transfer_restore_adapter(L, mod, 2, &wrong, &adapted, NATIVE(adjust), relay);
  return 0;
}
static void reject_field(lua_State *L, int slot, lua_CFunction probe, const char *why) {
  /* Values at -2 and -1 are an otherwise legitimate closure and a bad UV.
  ** Use real Lua upvalue writes (with barriers) and restore the rooted UV. */
  int closure = lua_absindex(L, -2);
  CHECK(lua_getupvalue(L, closure, slot + 1));
  lua_insert(L, -2);
  CHECK(lua_setupvalue(L, closure, slot + 1));
  lua_pushvalue(L, closure);
  expect(L, probe, 1, why);
  CHECK(lua_setupvalue(L, closure, slot + 1));
}

static void reject_forgery(lua_State *L, Udata *mod) {
  receiver(L, mod, 10);
  restore_bound(L, mod, -1);
  CClosure *fn = clCvalue(s2v(L->top.p - 1));
  for (int captured = 0; captured < 2; ++captured) {
    titan_pushmodule(L, mod);
    lua_pushboolean(L, captured);
    expect(L, restore_wrong, 2, "invalid Titan empty closure");
  }
  CHECK(!titan_callable_matches(L, fn, &wrong));
  CHECK(titan_callable_matches(L, fn, &caller_key));
  lua_pushlightuserdata(L, (void *)(uintptr_t)1);
  reject_field(L, 1, validate, "manifest entry");
  lua_pushconstlightuserdata(L, &caller_key);
  reject_field(L, 1, validate, "manifest entry");
  lua_pushlightuserdata(L, (void *)(uintptr_t)1);
  reject_field(L, 1, strict, "manifest entry");
  lua_pushlightuserdata(L, (void *)(uintptr_t)1);
  reject_field(L, 1, invoke, "manifest entry");
  lua_pushlightuserdata(L, (void *)(uintptr_t)1);
  reject_field(L, 1, handoff, "manifest entry");
  lua_pushinteger(L, 42);
  reject_field(L, 0, validate, "invalid Titan closure module");
  lua_pushinteger(L, 42);
  reject_field(L, 2, validate, "invalid Titan closure native entry");
  lua_pushinteger(L, 42);
  reject_field(L, 5, validate, "invalid Titan closure strict entry");
  lua_pushlightuserdata(L, (void *)(uintptr_t)1);
  reject_field(L, 2, validate, "absent from its module manifest");
  lua_pushlightuserdata(L, NATIVE(plain));
  reject_field(L, 2, validate, "capture shape");
  lua_pushnil(L);
  reject_field(L, 3, validate, "header");
  lua_pushcfunction(L, relay);
  reject_field(L, 5, validate, "manifest entry");
  lua_newuserdatauv(L, 0, 0);
  reject_field(L, 4, projection, "bound receiver");
  TitanModuleData *fake = lua_newuserdatauv(L, sizeof(*fake), 2);
  fake->symbols = symbols;
  lua_pushvalue(L, -1);
  expect(L, manifest_owner, 1, "noncanonical");
  reject_field(L, 0, validate, "noncanonical");
  ((TitanModuleData *)getudatamem(mod))->symbols = foreign_symbols;
  lua_pushvalue(L, -1);
  expect(L, validate, 1, "wrong Titan callable resolver");
  ((TitanModuleData *)getudatamem(mod))->symbols = symbols;
  titan_pushmodule(L, mod);
  lua_pushvalue(L, -2);
  expect(L, adjust_wrong, 2, "wrong Titan callable signature");
  for (int slot = -2; slot <= 2; ++slot) {
    titan_pushmodule(L, mod);
    lua_pushinteger(L, slot);
    if (slot == 0) lua_newuserdatauv(L, 0, 0);
    else lua_pushvalue(L, -4);
    expect(L, restore, 3, "bound receiver");
  }
  titan_pushmodule(L, mod);
  lua_pushinteger(L, MT);
  expect(L, restore, 2, "missing captures");
  TitanTransferEntry copied = entries[1];
  const void *bad[] = {&copied, (const void *)(uintptr_t)1};
  for (int i = 0; i < 2; ++i) {
    titan_pushmodule(L, mod);
    lua_pushconstlightuserdata(L, bad[i]);
    expect(L, token, 2, "different provider");
  }
  CHECK(titan_transfer_entry(L, fn) == &entries[1]);
  lua_pop(L, 2);
}

static const TitanTransferModule *invalid_manifest;
static void *bad_roster(const char *name) {
  return !strcmp(name, TITAN_TRANSFER_MANIFEST_SYMBOL) ? (void *)invalid_manifest : NULL;
}
static int install_bad(lua_State *L) {
  int fresh;
  TitanRuntimeModule candidate = view;
  candidate.transfer = invalid_manifest;
  titan_runtime_begin(L, &candidate, bad_roster, sizeof(TitanModuleData), 1, &fresh);
  return 0;
}
static void reject_roster(lua_State *L) {
  TitanTransferEntry rows[] = {entries[0], entries[0]};
  TitanTransferModule duplicate = {NAME, 2, rows};
  invalid_manifest = &duplicate;
  expect(L, install_bad, 0, "duplicate Titan callable");
  rows[1] = entries[1];
  rows[1].callable_key = NULL;
  expect(L, install_bad, 0, "invalid or duplicate");
  rows[1] = entries[3];
  rows[1].capture_count = 0;
  expect(L, install_bad, 0, "invalid or duplicate");
  invalid_manifest = NULL;
}

static int replace_error(lua_State *L) { return luaL_error(L, "replacement"); }
static void leak(lua_State *L, Udata *module) {
  receiver(L, module, 30);
  restore_bound(L, module, -1);
  luaL_checkstack(L, 16000, "moving provisional owner stack");
  const TValue *boxed = s2v(L->top.p - 1);
  CHECK(dispatch(L, titan_checked_callable(L, boxed, &caller_key), 12) == 42);
  lua_setfield(L, LUA_REGISTRYINDEX, "escaped");
  lua_pop(L, 1);
  lua_newtable(L);
  lua_newtable(L);
  lua_pushliteral(L, "v");
  lua_setfield(L, -2, "__mode");
  lua_setmetatable(L, -2);
  titan_pushmodule(L, module);
  lua_rawseti(L, -2, 1);
  lua_setfield(L, LUA_REGISTRYINDEX, "provisional");
}
static int fail_init(lua_State *L) {
  int mode = (int)lua_tointeger(L, 1);
  leak(L, begin(L));
  if (mode == 1) {
    lua_newtable(L);
    lua_newtable(L);
    lua_pushcfunction(L, replace_error);
    lua_setfield(L, -2, "__close");
    lua_setmetatable(L, -2);
    lua_toclose(L, -1);
  }
  if (mode == 2) {
    heap(L)->fail = 1;
    lua_newuserdatauv(L, 8192, 0);
    abort();
  }
  if (mode == 3) {
    lua_pushliteral(L, "initializer failed");
    heap(L)->fail = 1;
    return lua_error(L);
  }
  return luaL_error(L, "initializer failed");
}
static void invalidated(lua_State *L) {
  CHECK(lua_getfield(L, LUA_REGISTRYINDEX, "escaped") == LUA_TFUNCTION);
  expect(L, validate, 1, "noncanonical");
  lua_getfield(L, LUA_REGISTRYINDEX, "escaped");
  expect(L, invoke, 1, "noncanonical");
  lua_pushnil(L);
  lua_setfield(L, LUA_REGISTRYINDEX, "escaped");
  lua_gc(L, LUA_GCCOLLECT);
  lua_getfield(L, LUA_REGISTRYINDEX, "provisional");
  CHECK(lua_rawgeti(L, -1, 1) == LUA_TNIL);
  lua_pop(L, 2);
  CHECK(lua_gettop(L) == 0);
}
static Udata *activation(lua_State *L) {
  for (int mode = 0; mode <= 3; ++mode) {
    int before = heap(L)->denied;
    lua_pushcfunction(L, fail_init);
    lua_pushinteger(L, mode);
    int status = lua_pcall(L, 1, 0, 0);
    heap(L)->fail = 0;
    if (mode == 3) CHECK(heap(L)->denied == before);
    if (mode == 2) CHECK(status == LUA_ERRMEM && heap(L)->denied >= 2);
    else CHECK(status == LUA_ERRRUN &&
               strstr(lua_tostring(L, -1), mode == 1 ? "replacement" : "initializer failed"));
    lua_pop(L, 1);
    invalidated(L);
  }
  ptrdiff_t top = savestack(L, L->top.p);
  leak(L, begin(L));
  titan_unwind_close(L, top);
  invalidated(L);
  Udata *loser = begin(L);
  leak(L, loser);
  Udata *winner = initialize(L);
  CHECK(winner != loser && titan_runtime_publish(L, &view, loser) == winner);
  invalidated(L);
  return winner;
}

static void snapshot(lua_State *L, lua_State *T, Udata *owner, Udata *destination) {
  luaL_checkstack(L, 32, "snapshot");
  luaL_checkstack(T, 32, "snapshot");
  restore_plain(L, owner, 0);
  CClosure *plain_fn = clCvalue(s2v(L->top.p - 1));
  int top = lua_gettop(L);
  const TitanTransferEntry *entry = titan_transfer_entry(L, plain_fn);
  CHECK(titan_transfer_manifest(L, owner)->entries == entries);
  CHECK(titan_transfer_manifest(T, destination)->entries == entries);
  entry->project(L, plain_fn);
  CHECK(lua_gettop(L) == top && entry->capture_count == 0);
  titan_transfer_resolve(T, destination, entry)->restore(T, destination, 0);
  lua_pushinteger(T, 7);
  lua_call(T, 1, 1);
  CHECK(lua_tointeger(T, -1) == 42);
  lua_pop(T, 1);
  lua_pop(L, 1);

  lua_pushinteger(L, 8);
  lua_pushlstring(L, "abc\0xyz", 7);
  restore_step(L, owner, 1);
  CClosure *a = clCvalue(s2v(L->top.p - 1));
  capture(L, owner, uvalue(&a->upvalue[4]), 2);
  CClosure *b = clCvalue(s2v(L->top.p - 1));
  CHECK(dispatch(L, a, 2) == 10 && dispatch(L, b, 3) == 13);
  entry = titan_transfer_entry(L, a);
  entry->project(L, a);
  CHECK(dispatch(L, b, 7) == 20 && lua_tointeger(L, -2) == 13);
  size_t length;
  const char *text = lua_tolstring(L, -1, &length);
  lua_pushinteger(T, lua_tointeger(L, -2));
  lua_pushlstring(T, text, length);
  const TitanTransferEntry *target = titan_transfer_resolve(T, destination, entry);
  target->restore(T, destination, 1);
  target->restore(T, destination, 1);
  CClosure *c = clCvalue(s2v(T->top.p - 2)), *d = clCvalue(s2v(T->top.p - 1));
  CHECK(uvalue(&c->upvalue[4]) != uvalue(&d->upvalue[4]));
  CHECK(dispatch(T, c, 1) == 14 && dispatch(T, d, 20) == 33);
  CHECK(dispatch(L, a, 1) == 21);
  lua_settop(T, 0);
  lua_settop(L, 0);

  Udata *object = receiver(L, owner, 30);
  restore_bound(L, owner, 1);
  restore_adjust(L, owner, -1);
  CClosure *adjusted = clCvalue(s2v(L->top.p - 1));
  const TitanTransferEntry *outer = titan_transfer_entry(L, adjusted);
  outer->project(L, adjusted);
  CClosure *inner = clCvalue(s2v(L->top.p - 1));
  entry = titan_transfer_entry(L, inner);
  entry->project(L, inner);
  CHECK(lua_gettop(L) == 5 && uvalue(s2v(L->top.p - 1)) == object);
  Udata *other = receiver(T, destination, ivalue(&object->uv[0].uv));
  setivalue(&object->uv[0].uv, 90);
  CHECK(dispatch(L, inner, 1) == 91);
  titan_transfer_resolve(T, destination, entry)->restore(T, destination, 1);
  titan_transfer_resolve(T, destination, outer)->restore(T, destination, -1);
  CHECK(uvalue(&clCvalue(s2v(T->top.p - 1))->upvalue[4]) == other);
  lua_settop(L, 0);
  lua_gc(L, LUA_GCCOLLECT);
}
static void after_close(lua_State *T, Udata *module) {
  lua_gc(T, LUA_GCCOLLECT);
  const TValue *boxed = s2v(T->top.p - 1);
  int denied = heap(T)->denied;
  heap(T)->fail = 1;
  CClosure *fn = titan_checked_callable(T, boxed, &adapted);
  CHECK(!titan_callable_matches(T, fn, &key));
  CHECK(adjust(T, module, fn, 12) == 42 && heap(T)->denied == denied);
  heap(T)->fail = 0;
  lua_pushcfunction(T, relay);
  lua_pushvalue(T, -2);
  lua_pushinteger(T, 12);
  lua_call(T, 2, 1);
  CHECK(lua_isnumber(T, -1) && lua_tonumber(T, -1) == 42);
  lua_pop(T, 1);
  lua_pushstring(T, "12");
  lua_call(T, 1, 1);
  CHECK(lua_tointeger(T, -1) == 42);
  lua_settop(T, 0);
}

static int run(void) {
  Heap first = {0}, second = {0};
  lua_State *L = lua_newstate(allocator, &first, 42);
  lua_State *T = lua_newstate(allocator, &second, 43);
  CHECK(L && T && LUA_VERSION_RELEASE_NUM == 50501);
  reject_roster(L);
  Udata *owner = activation(L), *destination = initialize(T);
  reject_forgery(L, owner);
  check_collections(L, owner, receiver(L, owner, 7));
  lua_settop(L, 0);
  snapshot(L, T, owner, destination);
  lua_close(L);
  after_close(T, destination);
  lua_close(T);
  printf("ABI 3 closure snapshots, activation rollback and %d rejected claims passed\n", checks);
  fflush(stdout);
  return 0;
}

#ifdef TITAN_TARGET_BROWSER
__attribute__((export_name("titan_browser_trace_identity")))
const char *titan_browser_trace_identity(void) {
  return "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
}
__attribute__((export_name("titan_browser_entry")))
int titan_browser_entry(uint64_t operation) { return operation == 1 ? run() : 1; }
#else
int main(void) { return run(); }
#endif
