/* An ABI 3 consumer with no generated headers or compiler-side dependencies. */
#include "lua.h"
#include "lauxlib.h"
#include "titan.h"

#define CHECK(condition) do { if (!(condition)) { \
  fprintf(stderr, "views:%d: %s\n", __LINE__, #condition); abort(); \
} } while (0)
#define SPAN(s) {sizeof(s) - 1, s}
#define COUNT(a) (sizeof(a) / sizeof((a)[0]))
#define MODULE "fixture.views"
#define WRONG_SOURCE "source import '" MODULE "' found canonical module state from a different physical provider"

extern void *fixture_views_symbols(const char *);
extern const TitanRuntimeModule *fixture_views_runtime(void);
extern int luaopen_fixture_views(lua_State *);

typedef lua_Integer (*Increment)(lua_State *, Udata *, CClosure *, lua_Integer);
typedef int (*Raw)(int);
static void *raw_cell;
static const TitanRuntimeRequirement needs[] = {
  {"raw", SPAN("c\0int"), TITAN_RUNTIME_RAW, 0, &raw_cell},
  {"seed", SPAN("i64"), TITAN_RUNTIME_VARIABLE, TITAN_RUNTIME_CONST, NULL},
  {"increment", SPAN("fn\0n:i64"), TITAN_RUNTIME_FUNCTION, 0, NULL},
  {"Row", SPAN("label\0rank"), TITAN_RUNTIME_RECORD, TITAN_RUNTIME_LITERAL, NULL},
};
static const TitanRuntimeImport edge = {
  MODULE, "", "fixture_views_abi", "fixture_views_runtime",
  SPAN("0123456789abcdef\0fedcba987654321"), NULL, COUNT(needs), needs,
};
static const TitanLinkedModule linked[] = {{MODULE, fixture_views_symbols, NULL}};
static const TitanLinkedModules catalog = {linked, linked + COUNT(linked)};

static void install(lua_State *L) {
  lua_pushconstlightuserdata(L, &catalog);
  lua_setfield(L, LUA_REGISTRYINDEX, TITAN_LINKED_MODULES_KEY);
}

static void uninitialized(lua_State *L) {
  CHECK(!titan_path_push_canonical_module(L, MODULE, sizeof(MODULE) - 1));
  CHECK(!titan_path_push_canonical_module(L, "titan.protobuf", sizeof("titan.protobuf") - 1));
  CHECK(lua_gettop(L) == 0);
}

typedef struct Request {
  const TitanRuntimeImport *edge;
  const TitanRuntimeMember *bindings[COUNT(needs)];
} Request;

static int attempt(lua_State *L) {
  Request *request = lua_touserdata(L, 1);
  titan_runtime_import(L, request->edge, request->bindings);
  return 0;
}

static void reject(lua_State *L, const TitanRuntimeImport *request, const char *why) {
  Request call = {request, {NULL}};
  int top = lua_gettop(L);
  lua_pushcfunction(L, attempt);
  lua_pushlightuserdata(L, &call);
  int status = lua_pcall(L, 1, 0, 0);
  if (status != LUA_ERRRUN || !strstr(lua_tostring(L, -1), why)) {
    fprintf(stderr, "expected '%s', got %d: %s\n", why, status,
            status == LUA_OK ? "accepted" : lua_tostring(L, -1));
    abort();
  }
  lua_pop(L, 1);
  CHECK(lua_gettop(L) == top);
  for (size_t i = 0; i < COUNT(needs); i++) CHECK(call.bindings[i] == NULL);
}

/* This preloaded view advertises a different slot. During init the linked
** implementation wins the race; only its canonical state may supply slots. */
static TitanRuntimeModule earlier;
static unsigned queries;
static const TitanRuntimeModule *earlier_query(void) { queries++; return &earlier; }
static int bad_marker(lua_State *L) {
  lua_pushlstring(L, "3\0stale", sizeof("3\0stale") - 1);
  return 1;
}
static void *candidate(const char *symbol) {
  if (!strcmp(symbol, TITAN_TRANSFER_MANIFEST_SYMBOL)) return (void *)earlier.transfer;
  if (!strcmp(symbol, "fixture_views_runtime")) return titan_cast_func(void *, earlier_query);
  return fixture_views_symbols(symbol);
}
static void *bad_abi(const char *symbol) {
  if (!strcmp(symbol, "fixture_views_abi")) return titan_cast_func(void *, bad_marker);
  return candidate(symbol);
}

static Udata *lose_election(lua_State *L) {
  int fresh;
  Udata *unpublished = titan_runtime_begin(L, &earlier, candidate, sizeof(TitanModuleData), 5, &fresh);
  CHECK(fresh);
  Udata *winner = fixture_views_runtime()->init(L);
  CHECK(unpublished != winner);
  return titan_runtime_publish(L, &earlier, unpublished);
}

static Udata *publish_candidate(lua_State *L) {
  int fresh;
  Udata *state = titan_runtime_begin(L, &earlier, candidate, sizeof(TitanModuleData), 5, &fresh);
  CHECK(fresh);
  return titan_runtime_publish(L, &earlier, state);
}

static Udata *failed_init(lua_State *L) {
  int fresh;
  titan_runtime_begin(L, &earlier, candidate, sizeof(TitanModuleData), 5, &fresh);
  CHECK(fresh);
  luaL_error(L, "rejected initializer");
  return NULL;
}

static void verify_imports(lua_State *L) {
  const TitanRuntimeModule *view = fixture_views_runtime();
  const TitanRuntimeMember *bound[COUNT(needs)];
  TitanRuntimeMember shifted[8];
  CHECK(view->member_count == COUNT(shifted));
  memcpy(shifted, view->members, sizeof(shifted));
  earlier = *view;
  earlier.members = shifted;
  static const TitanTransferModule empty = {MODULE, 0, NULL};
  earlier.transfer = &empty;
  install(L);
  lua_pushcfunction(L, luaopen_fixture_views);
  lua_pushliteral(L, "fixture-views");
  lua_pushliteral(L, "fixture.so");
  CHECK(lua_pcall(L, 2, 1, 0) == LUA_ERRRUN);
  CHECK(strstr(lua_tostring(L, -1), "module name mismatch"));
  lua_pop(L, 1);
  uninitialized(L);
  titan_module_preload(L, MODULE, sizeof(MODULE) - 1, luaopen_fixture_views, bad_abi);
  reject(L, &edge, "ABI mismatch");
  CHECK(queries == 0);
  titan_module_preload(L, MODULE, sizeof(MODULE) - 1, luaopen_fixture_views, candidate);
  TitanRuntimeImport other = edge;
  other.direct = view;
  reject(L, &other, WRONG_SOURCE);
  other = edge;
  other.abi_key = (TitanStringConst)SPAN("0123456789abcdef\0fedcba987654320");
  reject(L, &other, "incompatible runtime descriptor");
  shifted[4] = shifted[3];
  reject(L, &edge, "duplicate member");
  shifted[4] = view->members[4];
  shifted[4].slot = 1;
  shifted[2].slot = 2;
  shifted[0].flags = 0;
  reject(L, &edge, "incompatible member 'Row'");
  CHECK(raw_cell == NULL);
  uninitialized(L);
  shifted[0].flags = TITAN_RUNTIME_LITERAL;
  earlier.transfer = NULL;
  reject(L, &edge, "incompatible runtime descriptor");
  earlier.transfer = &empty;
  /* Invalid slot assignments must not leak type-only rows through a module
  ** metatable or leave behind a partially installed canonical provider. */
  earlier.init = publish_candidate;
  for (size_t i = 5; i < COUNT(shifted); ++i) {
    shifted[i].slot = i == 5 ? 5 : 1;
    reject(L, &edge, "invalid slot");
    uninitialized(L);
    shifted[i] = view->members[i];
  }
  earlier.init = failed_init;
  reject(L, &edge, "rejected initializer");
  uninitialized(L);
  earlier.init = lose_election;
  /* A private nominal-only edge has no callable requirements. Its exact
  ** owner must still match both before and after a nested initializer. */
  lua_State *alternate = luaL_newstate();
  CHECK(alternate);
  install(alternate);
  titan_module_preload(alternate, MODULE, sizeof(MODULE) - 1, luaopen_fixture_views, candidate);
  TitanRuntimeImport shape_only = edge;
  shape_only.requirements = NULL;
  shape_only.requirement_count = 0;
  shape_only.direct = &earlier;
  reject(alternate, &shape_only, WRONG_SOURCE);
  CHECK(titan_path_push_canonical_module(alternate, MODULE, sizeof(MODULE) - 1));
  Udata *winner = uvalue(s2v(alternate->top.p - 1));
  lua_pop(alternate, 1);
  shape_only.direct = view;
  CHECK(titan_runtime_import(alternate, &shape_only, NULL) == winner);
  lua_close(alternate);
  Udata *state = titan_runtime_import(L, &edge, bound);
  CHECK(lua_gettop(L) == 0 && bound[1]->slot == 3 && bound[2]->slot == 4);
  CHECK(titan_module_preload_symbols(L, MODULE, sizeof(MODULE) - 1,
        luaopen_fixture_views) == fixture_views_symbols);
  CHECK(ivalue(&state->uv[bound[1]->slot].uv) == 35);
  CHECK(titan_cast_func(Increment, bound[2]->native)(L, state, NULL, 7) == 42);
  CHECK(titan_cast_func(Raw, raw_cell)(21) == 42);
  CHECK(bound[3]->schema == titan_runtime_schema(view, MODULE ".Row"));
  CHECK(titan_runtime_schema(view, MODULE ".Private") == NULL);
  CHECK(fixture_views_symbols("fixture_views_types") == NULL);
  CHECK(fixture_views_symbols("fixture_views_layouts") == NULL);
  CHECK(!titan_path_push_canonical_module(L, "titan.protobuf", sizeof("titan.protobuf") - 1));

  /* The cache never grants a different consumer unchecked access. */
  TitanRuntimeRequirement changed[COUNT(needs)];
  memcpy(changed, needs, sizeof(needs));
  other = edge;
  other.requirements = changed;
  changed[2].key = (TitanStringConst)SPAN("fn\0n:f64");
  reject(L, &other, "incompatible member 'increment'");
  changed[2].key = (TitanStringConst)SPAN("fn");
  reject(L, &other, "incompatible member 'increment'");
  changed[2] = needs[2];
  changed[1].flags = 0;
  reject(L, &other, "incompatible member 'seed'");
  changed[1] = needs[1];
  changed[3].flags = 0;
  other.direct = view;
  CHECK(titan_runtime_import(L, &other, bound) == state);
  CHECK(lua_gettop(L) == 0);
  earlier.members = view->members;
}

static void exercise_shapes(lua_State *L, Udata *state) {
  TitanRuntimeRequirement shapes[] = {
    {"variant", SPAN("Some\0item:i64"), TITAN_RUNTIME_UNION, 0, NULL},
    {"writer", SPAN("text\0write"), TITAN_RUNTIME_INTERFACE, 0, NULL},
    {"variant", SPAN("count\0\1"), TITAN_RUNTIME_CLOSED_COUNT, 0, NULL},
  };
  const TitanRuntimeMember *bound[COUNT(shapes)];
  TitanRuntimeImport request = edge;
  request.requirements = shapes;
  request.requirement_count = 2;  /* No exhaustiveness dependence. */
  CHECK(titan_runtime_import(L, &request, bound) == state);
  CHECK(bound[0]->slot == 1 && bound[1]->slot == TITAN_RUNTIME_NO_SLOT);
  request.requirement_count = 3;
  reject(L, &request, "incompatible member 'variant'");
  shapes[2].key = (TitanStringConst)SPAN("count\0\2");
  CHECK(titan_runtime_import(L, &request, bound) == state);
  CHECK(bound[2]->slot == TITAN_RUNTIME_NO_SLOT);
  request.requirement_count = 2;
  shapes[1].key = (TitanStringConst)SPAN("write\0text");
  reject(L, &request, "incompatible member 'writer'");
  shapes[1].key = (TitanStringConst)SPAN("text\0write");
  shapes[0].key = (TitanStringConst)SPAN("Some\0item:i64\0More");
  reject(L, &request, "incompatible member 'variant'");
}

static void exercise_record(lua_State *L, Udata *state) {
  const TitanRuntimeModule *view = fixture_views_runtime();
  const TitanRuntimeSchema *generic = titan_runtime_schema(view, MODULE ".Tagged");
  CHECK(generic && generic->field_count == 2 && generic->declared_field_count == 3);
  CHECK(generic->fields[1].logical_index == 2 && generic->construct == NULL);
  CHECK(generic->binder_count == 1 && generic->fields[0].type->binder == generic->binders);
  CHECK(generic->binders[0].constraint->kind == TITAN_TYPE_STRING);
  const TitanRuntimeSchema *schema = titan_runtime_schema(view, MODULE ".Row");
  Table *fields = titan_reflect_projection_array(L, 2);
  lua_pushlstring(L, "sample\0label", 12);
  titan_reflect_projection_put(L, fields, 1);
  lua_pushinteger(L, 19);
  titan_reflect_projection_put(L, fields, 2);
  TValue input = lua_totvalue(L, -1), output, value;
  schema->construct(L, state, 0, &input, &output);
  lua_remove(L, -2);  /* Only the Row retains the label from now on. */
  lua_gc(L, LUA_GCCOLLECT);
  Udata *row = uvalue(&output);
  CHECK(titan_codec_module(row->metatable) == state);
  CHECK(!strcmp(titan_codec_nominal_module(L, output), MODULE));
  schema->project(L, row, 1, &value);
  CHECK(ttisstring(&value) && tsslen(tsvalue(&value)) == 12);
  CHECK(!memcmp(getstr(tsvalue(&value)), "sample\0label", 12));
  schema->fields[1].access(L, state, row, &value, 0);
  CHECK(ttisinteger(&value) && ivalue(&value) == 19);
  setivalue(&value, 42);
  schema->fields[1].access(L, state, row, &value, 1);
  schema->project(L, row, 2, &value);
  CHECK(ivalue(&value) == 42);
  lua_pop(L, 1);
}

static void transfer(lua_State *L, Udata *state, lua_State *T) {
  const TitanModuleData *data = (const TitanModuleData *)getudatamem(state);
  const TitanTransferModule *manifest = data->symbols(TITAN_TRANSFER_MANIFEST_SYMBOL);
  CHECK(manifest && manifest->entry_count == 2);
  const TitanTransferEntry *entry = manifest->entries;
  CClosure *closure = clCvalue(&state->uv[4].uv);
  CHECK(entry->strict == fvalue(&closure->upvalue[4]) && entry->native == pvalue(&closure->upvalue[2]));
  CHECK(pvalue(&closure->upvalue[3]) == TITAN_BRAND);
  const TitanStringConst expected = SPAN("\1\0i64\0i64");
  const TitanStringConst wrong = SPAN("\1\0f64\0i64");
  const TitanStringConst *tag = pvalue(&closure->upvalue[1]);
  CHECK(titan_runtime_key_equal(tag, &expected) && !titan_runtime_key_equal(tag, &wrong));
  entry->project(L, closure);
  CHECK(lua_gettop(L) == 0 && entry->capture_count == 0);
  install(T);
  const TitanRuntimeMember *bindings[COUNT(needs)];
  Udata *destination = titan_runtime_import(T, &edge, bindings);
  CHECK(destination != state && bindings[2]->native == entry->native);
  entry->restore(T, destination, 0);
  CClosure *copy = clCvalue(s2v(T->top.p - 1));
  CHECK(copy != closure && uvalue(&copy->upvalue[0]) == destination);
  CHECK(&expected != tag);
  CHECK(titan_checked_callable(T, s2v(T->top.p - 1), &expected) == copy);
  CHECK(titan_transfer_resolve(T, destination, entry) == titan_transfer_entry(T, copy));
  lua_pushinteger(T, 7);
  lua_call(T, 1, 1);
  CHECK(lua_tointeger(T, -1) == 42);
  lua_pop(T, 1);
}

static void exercise_handoff(lua_State *L, Udata *module) {
  const TitanTransferEntry *entry = &fixture_views_runtime()->transfer->entries[1];
  TitanCodecHandoff request = {.keep = -1};
  TitanCodecState state = {0};
  entry->restore(L, module, 0);
  CHECK(titan_transfer_entry(L, clCvalue(s2v(L->top.p - 1))) == entry);
  state.handoff = lua_totvalue(L, -1);
  CHECK(titan_codec_handoff_valid(L, state.handoff));
  CHECK(!titan_codec_handoff_valid(L, module->uv[4].uv));
  setivalue(&state.context, 35);
  lua_pushinteger(L, 7);
  TValue result = titan_codec_call(L, &state, &request, s2v(L->top.p - 1));
  CHECK(ttisinteger(&result) && ivalue(&result) == 42);
  lua_pop(L, 2);
}

static int fallback(lua_State *L) {
  CHECK(lua_type(L, 1) == LUA_TTABLE && lua_tointeger(L, 2) == 27);
  luaL_checkstack(L, 16384, "growing during __index");
  lua_gc(L, LUA_GCCOLLECT);
  lua_pushliteral(L, "moved");
  return 1;
}

static void table_lookup(lua_State *L) {
  lua_newtable(L);
  Table *table = hvalue(s2v(L->top.p - 1));
  lua_pushinteger(L, 42);
  lua_rawseti(L, -2, 1);
  lua_pushnumber(L, 1.0);
  ptrdiff_t slot = savestack(L, L->top.p - 1);
  titan_map_lookup(L, table, slot);
  CHECK(lua_isinteger(L, -1) && lua_tointeger(L, -1) == 42);
  lua_pop(L, 1);
  lua_pushinteger(L, 27);
  titan_map_lookup(L, table, slot);
  CHECK(lua_isnil(L, -1));
  lua_pop(L, 1);
  lua_newtable(L);
  lua_pushcfunction(L, fallback);
  lua_setfield(L, -2, "__index");
  lua_setmetatable(L, -2);
  lua_pushinteger(L, 27);
  titan_map_lookup(L, table, slot);
  luaE_setdebt(G(L), 0);
  titan_gc_poll(L);
  CHECK(ttisstring(s2v(restorestack(L, slot))) && !strcmp(lua_tostring(L, -1), "moved"));
  CHECK(G(L)->GCdebt > 0);
  lua_pop(L, 2);
}

static void lua_client(lua_State *L, const char *loader) {
  lua_pushcfunction(L, luaopen_fixture_views);
  lua_pushliteral(L, "alias");
  lua_pushstring(L, loader);
  lua_call(L, 2, 1);
  lua_setglobal(L, "m");
  CHECK(luaL_dostring(L, "return m.variant.tag") == LUA_OK && lua_tointeger(L, -1) == 17);
  lua_pop(L, 1);
  CHECK(luaL_loadstring(L, "return m.writer") == LUA_OK);
  CHECK(lua_pcall(L, 0, 0, 0) == LUA_ERRRUN);
  CHECK(strstr(lua_tostring(L, -1), "does not exist"));
  lua_pop(L, 1);
  CHECK(luaL_dostring(L, "return m.increment(7), m.seed") == LUA_OK);
  CHECK(lua_tointeger(L, -2) == 42 && lua_tointeger(L, -1) == 35);
  lua_pop(L, 2);
  CHECK(luaL_loadstring(L, "m.seed = 77") == LUA_OK);
  CHECK(lua_pcall(L, 0, 0, 0) == LUA_ERRRUN);
  CHECK(strstr(lua_tostring(L, -1), "cannot assign"));
  lua_pop(L, 1);
  CHECK(luaL_loadstring(L, "return m.raw") == LUA_OK);
  CHECK(lua_pcall(L, 0, 0, 0) == LUA_ERRRUN);
  CHECK(strstr(lua_tostring(L, -1), "does not exist"));
  lua_pop(L, 1);
}

#ifndef __wasm__
#include "lualib.h"
#if !defined(_WIN32)
#include <dlfcn.h>
#endif
extern int luaopen_titan(lua_State *);

static int package_client(lua_State *L) {
  const TitanRuntimeMember *bound;
  TitanRuntimeImport file = edge;
  file.requirements = &needs[2];
  file.requirement_count = 1;
  int top = lua_gettop(L);
  Udata *state = titan_runtime_import(L, &file, &bound);
  CHECK(lua_gettop(L) == top);
  lua_pushinteger(L, titan_cast_func(Increment, bound->native)(L, state, NULL, 7));
  return 1;
}

static void package_provider(const char *directory) {
  lua_State *L = luaL_newstate();
  luaL_openlibs(L);
  lua_pushstring(L, directory);
  lua_setfield(L, LUA_REGISTRYINDEX, TITAN_PATH_KEY);
  reject(L, &edge, "not supplied by the application");
  luaL_getsubtable(L, LUA_REGISTRYINDEX, LUA_PRELOAD_TABLE);
  lua_pushcfunction(L, luaopen_titan);
  lua_setfield(L, -2, "titan");
  lua_pushcfunction(L, package_client);
  lua_setfield(L, -2, "titan-compiler.client");
  lua_pop(L, 1);
  CHECK(luaL_dostring(L, "package.path = ''; package.cpath = ''; require 'titan'") == LUA_OK);

  static const TitanLinkedModules empty = {linked, linked};
  lua_pushconstlightuserdata(L, &empty);
  lua_setfield(L, LUA_REGISTRYINDEX, TITAN_LINKED_MODULES_KEY);
  reject(L, &edge, "not supplied by the application");
  lua_pushnil(L);
  lua_setfield(L, LUA_REGISTRYINDEX, TITAN_LINKED_MODULES_KEY);
  TitanRuntimeImport bad = edge;
  bad.file = "absent.so";
  reject(L, &bad, "cannot load module 'absent.so'");
  bad.file = "";
  bad.abi_key = (TitanStringConst)SPAN("0123456789abcdef\0fedcba987654320");
  reject(L, &bad, "incompatible runtime descriptor");
  uninitialized(L);
  CHECK(luaL_dostring(L,
      "assert(require('titan-compiler.client') == 42); "
      "assert(package.loaded['fixture.views'] == nil); "
      "assert(require('fixture.views').increment(7) == 42)") == LUA_OK);
  lua_close(L);
}

static void file_provider(const char *directory) {
  lua_State *L = luaL_newstate();
  lua_pushstring(L, directory);
  lua_setfield(L, LUA_REGISTRYINDEX, TITAN_PATH_KEY);
  TitanRuntimeImport file = edge;
  file.file = "fixture.so";
  file.direct = fixture_views_runtime();
  reject(L, &file, WRONG_SOURCE);
  uninitialized(L);
  file.direct = NULL;
  void *original = raw_cell;
  reject(L, &file, "different native binding");
  CHECK(raw_cell == original);
  const TitanRuntimeMember *bound[COUNT(needs)];
  file.requirements++;
  file.requirement_count--;
  Udata *module = titan_runtime_import(L, &file, bound);
  CHECK(titan_cast_func(Increment, bound[1]->native)(L, module, NULL, 7) == 42);
  /* Dynamically loaded providers must register their own native preload so
  ** independent Lua states can inherit them without launcher preloads. */
  const TitanModuleData *data = (const TitanModuleData *)getudatamem(module);
  CHECK(lua_getfield(L, LUA_REGISTRYINDEX, LUA_PRELOAD_TABLE) == LUA_TTABLE);
  CHECK(lua_getfield(L, -1, MODULE) == LUA_TFUNCTION);
  lua_CFunction dso_opener = lua_tocfunction(L, -1);
  CHECK(dso_opener != NULL && dso_opener != luaopen_fixture_views);
  TitanModuleSymbols dso_symbols =
      titan_module_preload_symbols(L, MODULE, sizeof(MODULE) - 1, dso_opener);
  CHECK(dso_symbols != NULL && dso_symbols == data->symbols &&
        dso_symbols != fixture_views_symbols);
  lua_pop(L, 2);
  lua_State *child = luaL_newstate();
  CHECK(child != NULL);
  titan_module_preload(child, MODULE, sizeof(MODULE) - 1, dso_opener, dso_symbols);
  lua_pushcfunction(child, dso_opener);
  lua_pushliteral(child, MODULE);
  lua_pushliteral(child, ":preload:");
  CHECK(lua_pcall(child, 2, 1, 0) == LUA_OK);
  CHECK(lua_getfield(child, -1, "increment") == LUA_TFUNCTION);
  lua_pushinteger(child, 7);
  CHECK(lua_pcall(child, 1, 1, 0) == LUA_OK && lua_tointeger(child, -1) == 42);
  lua_close(child);
  lua_close(L);
}

#if !defined(_WIN32)
static void *must_dlsym(void *handle, const char *name) {
  void *sym = dlsym(handle, name);
  CHECK(sym != NULL);
  return sym;
}

static void same_image_provider(const char *directory) {
  char pathbuf[4096];
  void *(*own_syms_fn)(void);
  lua_CFunction comb_ord, comb_src, comb_long, ext_ord, sib_ord, ext_opener;
  void *comb_h, *ext_h, *sib_h, *fix_h, *comb_syms, *fix_syms;

  CHECK(snprintf(pathbuf, sizeof(pathbuf), "%s/combined.so", directory) < (int)sizeof(pathbuf));
  comb_h = dlopen(pathbuf, RTLD_NOW | RTLD_LOCAL);
  CHECK(comb_h != NULL);
  comb_ord = titan_cast_func(lua_CFunction, must_dlsym(comb_h, "same_image_ordinary"));
  comb_src = titan_cast_func(lua_CFunction, must_dlsym(comb_h, "same_image_source"));
  comb_long = titan_cast_func(lua_CFunction, must_dlsym(comb_h, "same_image_long_name"));
  own_syms_fn = titan_cast_func(void *(*)(void), must_dlsym(comb_h, "same_image_own_symbols"));
  comb_syms = own_syms_fn();
  CHECK(comb_syms != NULL);

  /* 1. Co-linked ordinary import works WITHOUT TITAN_SEARCHER_KEY and ignores fake disk fixture/views.so */
  {
    lua_State *L = luaL_newstate();
    CHECK(snprintf(pathbuf, sizeof(pathbuf), "%s/fake-path", directory) < (int)sizeof(pathbuf));
    lua_pushstring(L, pathbuf);
    lua_setfield(L, LUA_REGISTRYINDEX, TITAN_PATH_KEY);
    lua_pushcfunction(L, comb_ord);
    CHECK(lua_pcall(L, 0, 2, 0) == LUA_OK);
    CHECK(lua_tointeger(L, -2) == 42 && lua_touserdata(L, -1) == comb_syms);
    lua_pop(L, 2);
    CHECK(lua_gettop(L) == 0);
    /* Under a launcher catalog (including abi3_entry.c's heap-userdata wrapper
    ** pointing at static launcher entries):
    ** - Main-executable callers (&edge), NULL caller_addr, and unidentifiable
    **   heap {NULL, NULL} catalogs remain strictly closed even with searcher.
    ** - Distinct dynamic plugin DSOs resolve their own co-linked modules. */
    {
      lua_State *C = luaL_newstate();
      luaL_openlibs(C);
      titan_install_searcher(C);
      TitanLinkedModules *heap_cat = lua_newuserdatauv(C, sizeof(*heap_cat), 0);
      heap_cat->begin = linked;
      heap_cat->end = linked;
      lua_setfield(C, LUA_REGISTRYINDEX, "test.heap.catalog.keep");
      lua_pushlightuserdata(C, heap_cat);
      lua_setfield(C, LUA_REGISTRYINDEX, TITAN_LINKED_MODULES_KEY);
      CHECK(snprintf(pathbuf, sizeof(pathbuf), "%s/real-path", directory) < (int)sizeof(pathbuf));
      lua_pushstring(C, pathbuf);
      lua_setfield(C, LUA_REGISTRYINDEX, TITAN_PATH_KEY);
      /* Main executable static edge stays strictly closed despite searcher + real-path. */
      reject(C, &edge, "not supplied by the application");
      /* Stack-copied edge (non-mapped caller_addr) also stays strictly closed. */
      TitanRuntimeImport stack_edge = edge;
      reject(C, &stack_edge, "not supplied by the application");
      /* Distinct co-linked plugin DSO succeeds under launcher catalog. */
      lua_pushcfunction(C, comb_ord);
      CHECK(lua_pcall(C, 0, 2, 0) == LUA_OK);
      CHECK(lua_tointeger(C, -2) == 42 && lua_touserdata(C, -1) == comb_syms);
      lua_pop(C, 2);
      CHECK(lua_gettop(C) == 0);
      lua_close(C);
    }
    /* Long >256B abi_symbol exercises luaL_Buffer path and keeps Lua stack balanced. */
    lua_pushcfunction(L, comb_long);
    CHECK(lua_pcall(L, 0, 0, 0) == LUA_ERRRUN);
    CHECK(strstr(lua_tostring(L, -1), "not supplied by the application") != NULL);
    lua_pop(L, 1);
    CHECK(lua_gettop(L) == 0);
    lua_close(L);
  }

  /* 2. Co-linked titan_source_import succeeds cleanly without disk provider or searcher (L2263/L2312). */
  {
    lua_State *L = luaL_newstate();
    lua_pushcfunction(L, comb_src);
    CHECK(lua_pcall(L, 0, 2, 0) == LUA_OK);
    CHECK(lua_tointeger(L, -2) == 42 && lua_touserdata(L, -1) == comb_syms);
    lua_pop(L, 2);
    CHECK(lua_gettop(L) == 0);
    lua_close(L);
  }

  /* Open fixture.so with RTLD_GLOBAL to test canonical-first, preload, cross-provider refusal, and sibling rejection. */
  CHECK(snprintf(pathbuf, sizeof(pathbuf), "%s/fixture.so", directory) < (int)sizeof(pathbuf));
  fix_h = dlopen(pathbuf, RTLD_NOW | RTLD_GLOBAL);
  CHECK(fix_h != NULL);
  ext_opener = titan_cast_func(lua_CFunction, must_dlsym(fix_h, "luaopen_fixture_views"));
  fix_syms = must_dlsym(fix_h, "fixture_views_symbols");
  CHECK(fix_syms != comb_syms);

  /* 3. ABI 3 ordinary imports bind canonical-first safely; source_import still refuses foreign canonical provider. */
  {
    lua_State *L = luaL_newstate();
    lua_pushcfunction(L, ext_opener);
    lua_pushliteral(L, MODULE);
    lua_pushliteral(L, ":preload:");
    CHECK(lua_pcall(L, 2, 1, 0) == LUA_OK);
    lua_pop(L, 1);
    lua_pushcfunction(L, comb_ord);
    CHECK(lua_pcall(L, 0, 2, 0) == LUA_OK);
    CHECK(lua_tointeger(L, -2) == 42 && lua_touserdata(L, -1) == fix_syms);
    lua_pop(L, 2);
    lua_pushcfunction(L, comb_src);
    CHECK(lua_pcall(L, 0, 2, 0) == LUA_ERRRUN);
    CHECK(strstr(lua_tostring(L, -1), WRONG_SOURCE) != NULL);
    lua_close(L);
  }

  /* 4. Preload beats co-linked same-image lookup. */
  {
    lua_State *L = luaL_newstate();
    titan_module_preload(L, MODULE, sizeof(MODULE) - 1, ext_opener,
        titan_cast_func(TitanModuleSymbols, fix_syms));
    lua_pushcfunction(L, comb_ord);
    CHECK(lua_pcall(L, 0, 2, 0) == LUA_OK);
    CHECK(lua_tointeger(L, -2) == 42 && lua_touserdata(L, -1) == fix_syms);
    lua_close(L);
  }

  /* 5. RTLD_GLOBAL sibling DSO (external_only.so) MUST NOT satisfy same-image lookup,
  **    AND under a launcher catalog:
  **    - refuses without TITAN_SEARCHER_KEY,
  **    - refuses when catalog is static/stack/heap {NULL, NULL} (B2),
  **    - refuses main-executable caller AND same-DSO caller even when catalog entries
  **      live in a DSO (B1), while distinct plugin DSO resolves,
  **    - resolves real-path/fixture/views.so when TITAN_SEARCHER_KEY is active (L343),
  **    - reports searcher miss on empty-path. */
  CHECK(snprintf(pathbuf, sizeof(pathbuf), "%s/external_only.so", directory) < (int)sizeof(pathbuf));
  ext_h = dlopen(pathbuf, RTLD_NOW | RTLD_LOCAL);
  CHECK(ext_h != NULL);
  ext_ord = titan_cast_func(lua_CFunction, must_dlsym(ext_h, "same_image_ordinary"));
  const TitanLinkedModule *(*ext_dso_cat)(void) =
      titan_cast_func(const TitanLinkedModule *(*)(void), must_dlsym(ext_h, "same_image_dso_catalog"));
  {
    lua_State *L = luaL_newstate();
    lua_pushcfunction(L, ext_ord);
    CHECK(lua_pcall(L, 0, 2, 0) == LUA_ERRRUN);
    CHECK(strstr(lua_tostring(L, -1), "not supplied by the application") != NULL);
    lua_close(L);
  }
  {
    /* Distinct plugin DSO under launcher catalog WITHOUT searcher refuses. */
    lua_State *L = luaL_newstate();
    TitanLinkedModules *heap_cat = lua_newuserdatauv(L, sizeof(*heap_cat), 0);
    heap_cat->begin = linked;
    heap_cat->end = linked;
    lua_setfield(L, LUA_REGISTRYINDEX, "test.heap.catalog.keep");
    lua_pushlightuserdata(L, heap_cat);
    lua_setfield(L, LUA_REGISTRYINDEX, TITAN_LINKED_MODULES_KEY);
    CHECK(snprintf(pathbuf, sizeof(pathbuf), "%s/real-path", directory) < (int)sizeof(pathbuf));
    lua_pushstring(L, pathbuf);
    lua_setfield(L, LUA_REGISTRYINDEX, TITAN_PATH_KEY);
    lua_pushcfunction(L, ext_ord);
    CHECK(lua_pcall(L, 0, 2, 0) == LUA_ERRRUN);
    CHECK(strstr(lua_tostring(L, -1), "not supplied by the application") != NULL);
    lua_pop(L, 1);
    /* Heap AND static {NULL, NULL} catalogs stay fail-closed identically even WITH searcher (B2). */
    luaL_openlibs(L);
    titan_install_searcher(L);
    heap_cat->begin = NULL;
    heap_cat->end = NULL;
    lua_pushcfunction(L, ext_ord);
    CHECK(lua_pcall(L, 0, 2, 0) == LUA_ERRRUN);
    CHECK(strstr(lua_tostring(L, -1), "not supplied by the application") != NULL);
    lua_pop(L, 1);
    static const TitanLinkedModules static_blank = {NULL, NULL};
    lua_pushconstlightuserdata(L, &static_blank);
    lua_setfield(L, LUA_REGISTRYINDEX, TITAN_LINKED_MODULES_KEY);
    lua_pushcfunction(L, ext_ord);
    CHECK(lua_pcall(L, 0, 2, 0) == LUA_ERRRUN);
    CHECK(strstr(lua_tostring(L, -1), "not supplied by the application") != NULL);
    lua_pop(L, 1);
    /* DSO-owned immutable catalog entries (B1) in a clean state: main executable
    ** AND same DSO stay closed even with searcher + real-path, while a distinct
    ** plugin DSO resolves cleanly! */
    {
      lua_State *D = luaL_newstate();
      luaL_openlibs(D);
      titan_install_searcher(D);
      CHECK(snprintf(pathbuf, sizeof(pathbuf), "%s/real-path", directory) < (int)sizeof(pathbuf));
      lua_pushstring(D, pathbuf);
      lua_setfield(D, LUA_REGISTRYINDEX, TITAN_PATH_KEY);
      const TitanLinkedModule *dso_entries = ext_dso_cat();
      TitanLinkedModules dso_cat = {dso_entries, dso_entries + 1};
      lua_pushlightuserdata(D, &dso_cat);
      lua_setfield(D, LUA_REGISTRYINDEX, TITAN_LINKED_MODULES_KEY);
      reject(D, &edge, "not supplied by the application");
      lua_pushcfunction(D, ext_ord);
      CHECK(lua_pcall(D, 0, 2, 0) == LUA_ERRRUN);
      CHECK(strstr(lua_tostring(D, -1), "not supplied by the application") != NULL);
      lua_pop(D, 1);
      lua_pushcfunction(D, comb_ord);
      CHECK(lua_pcall(D, 0, 2, 0) == LUA_OK);
      CHECK(lua_tointeger(D, -2) == 42 && lua_touserdata(D, -1) == comb_syms);
      lua_pop(D, 2);
      CHECK(lua_gettop(D) == 0);
      lua_close(D);
    }
    lua_pushlightuserdata(L, heap_cat);
    lua_setfield(L, LUA_REGISTRYINDEX, TITAN_LINKED_MODULES_KEY);
    /* Valid launcher catalog + TITAN_SEARCHER_KEY + empty-path reports searcher miss. */
    heap_cat->begin = linked;
    heap_cat->end = linked;
    CHECK(snprintf(pathbuf, sizeof(pathbuf), "%s/empty-path", directory) < (int)sizeof(pathbuf));
    lua_pushstring(L, pathbuf);
    lua_setfield(L, LUA_REGISTRYINDEX, TITAN_PATH_KEY);
    lua_pushcfunction(L, ext_ord);
    CHECK(lua_pcall(L, 0, 2, 0) == LUA_ERRRUN);
    CHECK(strstr(lua_tostring(L, -1), "cannot load Titan module 'fixture.views':") != NULL);
    lua_pop(L, 1);
    /* Valid launcher catalog + TITAN_SEARCHER_KEY + real-path resolves fixture/views.so (L343). */
    CHECK(snprintf(pathbuf, sizeof(pathbuf), "%s/real-path", directory) < (int)sizeof(pathbuf));
    lua_pushstring(L, pathbuf);
    lua_setfield(L, LUA_REGISTRYINDEX, TITAN_PATH_KEY);
    lua_pushcfunction(L, ext_ord);
    CHECK(lua_pcall(L, 0, 2, 0) == LUA_OK);
    CHECK(lua_tointeger(L, -2) == 42 && lua_touserdata(L, -1) != NULL &&
          lua_touserdata(L, -1) != comb_syms && lua_touserdata(L, -1) != fix_syms &&
          lua_touserdata(L, -1) != titan_cast_func(void *, fixture_views_symbols));
    lua_pop(L, 2);
    CHECK(lua_gettop(L) == 0);
    lua_close(L);
  }

  /* 6. DT_NEEDED sibling DSO (linked_sibling.so -> fixture.so) MUST be rejected by dli_fbase check. */
  CHECK(snprintf(pathbuf, sizeof(pathbuf), "%s/linked_sibling.so", directory) < (int)sizeof(pathbuf));
  sib_h = dlopen(pathbuf, RTLD_NOW | RTLD_LOCAL);
  CHECK(sib_h != NULL);
  sib_ord = titan_cast_func(lua_CFunction, must_dlsym(sib_h, "same_image_ordinary"));
  {
    lua_State *L = luaL_newstate();
    lua_pushcfunction(L, sib_ord);
    CHECK(lua_pcall(L, 0, 2, 0) == LUA_ERRRUN);
    CHECK(strstr(lua_tostring(L, -1), "not supplied by the application") != NULL);
    lua_close(L);
  }

  dlclose(sib_h);
  dlclose(ext_h);
  dlclose(fix_h);
  dlclose(comb_h);
}
#endif
#endif

static int run(void) {
  lua_State *L = luaL_newstate(), *T = luaL_newstate();
  CHECK(L && T && LUA_VERSION_RELEASE_NUM == 50501);
  verify_imports(L);
  Udata *state = fixture_views_runtime()->init(L);
  exercise_shapes(L, state);
  exercise_record(L, state);
  transfer(L, state, T);
  exercise_handoff(L, state);
  table_lookup(L);
  lua_client(L, ":preload:");
  CHECK(lua_gettop(L) == 0 && lua_gettop(T) == 0);
  lua_close(T);
  lua_close(L);
  puts("ABI 3: election, slots, reflection, transfer, Map, GC, Lua client passed");
  fflush(stdout);
  return 0;
}

#ifdef __wasm__
__attribute__((export_name("titan_browser_trace_identity")))
const char *identity(void) {
  return "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
}
__attribute__((export_name("titan_browser_entry")))
int entry(uint64_t id) { CHECK(id == 1); return run(); }
#else
int main(int argc, char **argv) {
  CHECK(argc == 2);
  run();
  file_provider(argv[1]);
  package_provider(argv[1]);
#if !defined(_WIN32)
  same_image_provider(argv[1]);
  puts("ABI 3: same-image DSO ordinary, source_import, canonical, and sibling isolation passed");
#endif
  puts("ABI 3: nested Lua provider imports, closed catalog and explicit paths passed");
  puts("ABI 3: distinct DSO owner cannot redirect an image-local raw binding");
  return 0;
}
#endif
