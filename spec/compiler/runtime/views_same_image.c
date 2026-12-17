/* DSO consumer fixture for ABI 3 same-image provider resolution tests.
** Compiled both with views_provider.o (combined.so) and without it
** (external_only.so and DT_NEEDED linked_sibling.so). */
#include "lua.h"
#include "lauxlib.h"
#include "titan.h"
#include "abi3_values.h"

#define SPAN(s) {sizeof(s) - 1, s}
#define MODULE "fixture.views"

typedef lua_Integer (*Increment)(lua_State *, Udata *, CClosure *, lua_Integer);

static const TitanRuntimeRequirement inc_req[] = {
  {"increment", SPAN("fn\0n:i64"), TITAN_RUNTIME_FUNCTION, 0, NULL},
};

/* Static import descriptor inside this DSO's mapped image. */
static const TitanRuntimeImport static_edge = {
  MODULE, "", "fixture_views_abi", "fixture_views_runtime",
  SPAN("0123456789abcdef\0fedcba987654321"), NULL, 1, inc_req,
};

#define LONG_SEG "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
#define LONG_ABI LONG_SEG "_" LONG_SEG "_" LONG_SEG "_" LONG_SEG "_abi"

static const TitanRuntimeImport long_edge = {
  "long.absent.mod", "", LONG_ABI, "long_absent_runtime",
  SPAN("0123456789abcdef\0fedcba987654321"), NULL, 0, NULL,
};

int same_image_ordinary(lua_State *L) {
  const TitanRuntimeMember *bound = NULL;
  Udata *state = titan_runtime_import(L, &static_edge, &bound);
  const TitanModuleData *data = (const TitanModuleData *)getudatamem(state);
  lua_pushinteger(L, titan_cast_func(Increment, bound->native)(L, state, NULL, 7));
  lua_pushlightuserdata(L, titan_cast_func(void *, data->symbols));
  return 2;
}

int same_image_long_name(lua_State *L) {
  titan_runtime_import(L, &long_edge, NULL);
  return 0;
}

static const TitanLinkedModule dso_catalog_entries[1] = {
  {"unrelated.entry", NULL, NULL},
};

const TitanLinkedModule *same_image_dso_catalog(void) {
  return dso_catalog_entries;
}

#ifdef WITH_CO_LINKED_PROVIDER
extern const TitanRuntimeModule *fixture_views_runtime(void);
extern void *fixture_views_symbols(const char *);

int same_image_source(lua_State *L) {
  const TitanRuntimeMember *bound = NULL;
  Udata *state = titan_source_import(L, &static_edge, fixture_views_runtime(), &bound);
  const TitanModuleData *data = (const TitanModuleData *)getudatamem(state);
  lua_pushinteger(L, titan_cast_func(Increment, bound->native)(L, state, NULL, 7));
  lua_pushlightuserdata(L, titan_cast_func(void *, data->symbols));
  return 2;
}

void *same_image_own_symbols(void) {
  return titan_cast_func(void *, fixture_views_symbols);
}
#endif
