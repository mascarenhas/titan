/* An independent ABI 3 producer. Only the file accessors may retain this
** compiler-only payload; the archive and the shared image use the same object. */
#include "lua.h"
#include "lauxlib.h"
#include "titan.h"

#define SPAN(s) {sizeof(s) - 1, s}
#define COUNT(a) (sizeof(a) / sizeof((a)[0]))
#define MODULE "fixture.views"
#define NO_SLOT TITAN_RUNTIME_NO_SLOT

#if defined(__ELF__)
#pragma GCC visibility push(protected)
#endif

__attribute__((section(".titan.meta"), aligned(1)))
const char fixture_views_metadata[] = "fixture.views\0TTMD-COMPILER-ONLY-5cc39d74d981";

int fixture_views_types(lua_State *L) {
  lua_pushlstring(L, fixture_views_metadata, sizeof(fixture_views_metadata) - 1);
  return 1;
}

int fixture_views_layouts(lua_State *L) {
  lua_pushlstring(L, "Row\0traced,integer", sizeof("Row\0traced,integer") - 1);
  return 1;
}

int fixture_views_abi(lua_State *L) {
  lua_pushliteral(L, TITAN_ABI_VERSION);
  return 1;
}

const char *fixture_views_abi_value(void) { return TITAN_ABI_VERSION; }

/* Row has one traced field and one field in the native payload. The other
** schema has the same public shape, but a private declaration between them. */
static void project(lua_State *L, Udata *row, lua_Integer ordinal, TValue *result) {
  if (ordinal == 1) {
    setobj(L, result, &row->uv[0].uv);
  } else if (ordinal == 2) {
    lua_Integer rank;
    memcpy(&rank, getudatamem(row), sizeof(rank));
    setivalue(result, rank);
  } else luaL_error(L, "invalid Row field");
}

static void label(lua_State *L, Udata *module, Udata *row, TValue *value, int write) {
  (void)module;
  if (write) luaL_error(L, "constant label");
  project(L, row, 1, value);
}

static void rank(lua_State *L, Udata *module, Udata *row, TValue *value, int write) {
  (void)module;
  if (write) {
    if (!ttisinteger(value)) luaL_error(L, "expected integer rank");
    lua_Integer n = ivalue(value);
    memcpy(getudatamem(row), &n, sizeof(n));
  } else project(L, row, 2, value);
}

static void construct(lua_State *L, Udata *module, lua_Integer tag, TValue *fields,
                      TValue *result) {
  Table *values = titan_reflect_projection_input(L, fields, 2);
  TValue name, number;
  if (tag != 0 || tagisempty(titan_array_get(values, 1, &name)) || !ttisstring(&name) ||
      tagisempty(titan_array_get(values, 2, &number)) || !ttisinteger(&number))
    luaL_error(L, "invalid Row projection");
  luaL_checkstack(L, 1, "constructing Row");
  ptrdiff_t base = savestack(L, L->top.p);
  lua_pushnil(L);
  Udata *row = titan_new_nominal_udata(L, sizeof(lua_Integer), 1,
      hvalue(&module->uv[0].uv), base, 0, -1);
  setobj(L, &row->uv[0].uv, &name);
  rank(L, module, row, &number, 1);
  setuvalue(L, result, row);
}

static const TitanRuntimeType text = { .kind = TITAN_TYPE_STRING };
static const TitanRuntimeType integer = { .kind = TITAN_TYPE_INTEGER };
static const TitanRuntimeBinder binders[] = { {"T", &text} };
static const TitanRuntimeType parameter = { .kind = TITAN_TYPE_PARAMETER, .binder = binders };
static const TitanRuntimeField fields[] = {
  {"label", &text, 0, TITAN_RUNTIME_CONST, label}, {"rank", &integer, 1, 0, rank},
};
static const TitanRuntimeField generic_fields[] = {
  {"label", &parameter, 0, TITAN_RUNTIME_CONST, label}, {"rank", &integer, 2, 0, rank},
};
static const TitanRuntimeSchema schemas[] = {
  {MODULE ".Row", 0, NULL, 2, COUNT(fields), fields, project, construct, NULL},
  {MODULE ".Tagged", 1, binders, 3, COUNT(generic_fields), generic_fields, project, NULL, NULL},
};

static const TitanStringConst function_key = SPAN("\1\0i64\0i64");

static lua_Integer increment(lua_State *L, Udata *module, CClosure *fn, lua_Integer n) {
  (void)L; (void)fn;
  return n + ivalue(&module->uv[3].uv);
}

static int coercive(lua_State *L) {
  CClosure *fn = clCvalue(s2v(L->ci->func.p));
  lua_pushinteger(L, increment(L, uvalue(&fn->upvalue[0]), fn, luaL_checkinteger(L, 1)));
  return 1;
}

static int strict(lua_State *L) {
  if (!lua_isinteger(L, 1)) return luaL_error(L, "expected integer");
  return coercive(L);
}

static void captures(lua_State *L, CClosure *fn) {
  titan_transfer_project_empty(L, fn, coercive);
}

static void restore(lua_State *L, Udata *module, int first) {
  (void)first;
  titan_transfer_restore_empty(L, module, coercive, &function_key,
      titan_cast_func(void *, increment), strict);
}

static int raw(int n) { return 2 * n; }

/* A private codec callback is a real empty-capture definition, not a
** callable supplied by whoever happens to be testing this provider. */
static const char handoff_bytes[] = {
  'T', 'A', 'K', 1, 'F', 1,0,0,0, 1,0,0,0, 'v', 0,0,0,0, 4,0,0,0,
  1,0,0,0, 1,0,0,0, 1,0,0,0, 1,0,0,0, 0,0,0,0, 1,0,0,0, 1,0,0,0, 0,0,0,0
};
static const TitanStringConst handoff_key = {sizeof(handoff_bytes), handoff_bytes};

static void handoff(lua_State *L, Udata *module, CClosure *fn, const TValue *handle,
                    const TValue *item, const TValue *context, const TValue *kept,
                    TValue *result) {
  if (module != uvalue(&fn->upvalue[0]) || !ttislightuserdata(handle))
    luaL_error(L, "unexpected handoff caller");
  luaL_checkstack(L, 4096, "moving stack during codec handoff");
  if (!ttisnil(kept) || !ttisinteger(item) || !ttisinteger(context))
    luaL_error(L, "invalid handoff arguments");
  setivalue(result, ivalue(item) + ivalue(context));
}

static int internal_only(lua_State *L) {
  return luaL_error(L, "codec handoff requires its native entry");
}

static void handoff_project(lua_State *L, CClosure *fn) {
  titan_transfer_project_empty(L, fn, internal_only);
}

static void handoff_restore(lua_State *L, Udata *module, int first) {
  (void)first;
  titan_transfer_restore_empty(L, module, internal_only, &handoff_key,
                               titan_cast_func(void *, handoff), internal_only);
}

static const TitanTransferEntry entries[] = {
  {titan_cast_func(void *, increment), strict, 0, captures, restore, coercive, &function_key},
  {titan_cast_func(void *, handoff), internal_only, 0, handoff_project, handoff_restore,
   internal_only, &handoff_key},
};
static const TitanTransferModule manifest = {MODULE, COUNT(entries), entries};
static const TitanRuntimeMember members[] = {
  {"Row", SPAN("label\0rank"), TITAN_RUNTIME_RECORD, TITAN_RUNTIME_LITERAL,
   NO_SLOT, NULL, &schemas[0], NULL},
  {"Tagged", SPAN("generic\0T"), TITAN_RUNTIME_RECORD, 0, NO_SLOT, NULL, &schemas[1], NULL},
  {"increment", SPAN("fn\0n:i64"), TITAN_RUNTIME_FUNCTION, 0,
   4, titan_cast_func(void *, increment), NULL, &function_key},
  {"raw", SPAN("c\0int"), TITAN_RUNTIME_RAW, 0, NO_SLOT, titan_cast_func(void *, raw), NULL, NULL},
  {"seed", SPAN("i64"), TITAN_RUNTIME_VARIABLE, TITAN_RUNTIME_CONST, 3, NULL, NULL, NULL},
  {"variant", SPAN("Some\0item:i64"), TITAN_RUNTIME_UNION, 0, 1, NULL, NULL, NULL},
  {"variant", SPAN("count\0\2"), TITAN_RUNTIME_CLOSED_COUNT, 0, NO_SLOT, NULL, NULL, NULL},
  {"writer", SPAN("text\0write"), TITAN_RUNTIME_INTERFACE, 0, NO_SLOT, NULL, NULL, NULL},
};

void *fixture_views_symbols(const char *symbol);
static const TitanRuntimeModule view;

Udata *fixture_views_init(lua_State *L) {
  int fresh;
  Udata *module = titan_runtime_begin(L, &view, fixture_views_symbols,
                                     sizeof(TitanModuleData), 5, &fresh);
  if (!fresh) return module;
  luaL_checkstack(L, 5, "initializing fixture.views");
  lua_newtable(L);
  lua_pushvalue(L, -2);
  lua_rawsetp(L, -2, TITAN_MT_MOD);
  lua_pushinteger(L, TITAN_RECORD);
  lua_rawsetp(L, -2, TITAN_BRAND);
  lua_pushconstlightuserdata(L, &schemas[0]);
  lua_rawsetp(L, -2, TITAN_MT_TYPE);
  lua_setiuservalue(L, -2, 1);
  lua_newtable(L);
  lua_pushinteger(L, 17);
  lua_setfield(L, -2, "tag");
  lua_setiuservalue(L, -2, 2);
  lua_pushinteger(L, 35);
  lua_setiuservalue(L, -2, 4);
  restore(L, module, 0);
  lua_setiuservalue(L, -2, 5);
  return titan_runtime_publish(L, &view, module);
}

static const TitanRuntimeModule view = {
  MODULE, SPAN("0123456789abcdef\0fedcba987654321"), fixture_views_init,
  COUNT(members), members, COUNT(schemas), schemas, &manifest,
};

const TitanRuntimeModule *fixture_views_runtime(void) { return &view; }

int luaopen_fixture_views(lua_State *L) {
  return titan_runtime_open(L, &view, luaopen_fixture_views);
}

void *fixture_views_symbols(const char *symbol) {
  if (!strcmp(symbol, TITAN_TRANSFER_MANIFEST_SYMBOL)) return (void *)&manifest;
  if (!strcmp(symbol, "fixture_views_runtime")) return titan_cast_func(void *, fixture_views_runtime);
  if (!strcmp(symbol, "fixture_views_abi")) return titan_cast_func(void *, fixture_views_abi);
  if (!strcmp(symbol, "fixture_views_abi_value")) return titan_cast_func(void *, fixture_views_abi_value);
  if (!strcmp(symbol, "fixture_views_init")) return titan_cast_func(void *, fixture_views_init);
  if (!strcmp(symbol, "luaopen_fixture_views")) return titan_cast_func(void *, luaopen_fixture_views);
  if (!strcmp(symbol, "fixture_views_increment")) return titan_cast_func(void *, increment);
  if (!strcmp(symbol, "fixture_views_raw")) return titan_cast_func(void *, raw);
  return NULL;
}
