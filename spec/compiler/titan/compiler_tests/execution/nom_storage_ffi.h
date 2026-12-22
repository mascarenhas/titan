#ifndef TITAN_TEST_NOM_STORAGE_FFI_H
#define TITAN_TEST_NOM_STORAGE_FFI_H

#include "lua.h"
#include "titan/ffi.h"
#include <stddef.h>
#include <stdint.h>

typedef struct ns_private_native {
  long double precise;
  int tag;
} ns_private_native;

typedef struct ns_embedded_point { int x; int y; } ns_embedded_point;
typedef int ns_embedded_row[3];
static ns_embedded_row ns_embedded_source = {10, 20, 30};

typedef struct ns_const_point { int x; int y; } ns_const_point;
typedef const ns_const_point ns_const_point_view;
typedef const int ns_const_row[3];
typedef struct ns_const_member { const int value; } ns_const_member;
typedef struct ns_nested_const_member { ns_const_member inner; } ns_nested_const_member;
static ns_const_point_view ns_qualified_point = {11, 13};
static ns_const_row ns_qualified_row = {17, 19, 23};
static ns_nested_const_member ns_qualified_nested = {{29}};

typedef const int ns_const_integer;
typedef const double ns_const_double;
static ns_const_integer ns_qualified_integer = 7;
static ns_const_double ns_qualified_double = 2.5;

typedef int ns_replacement_row[3];
static ns_replacement_row ns_replacement_source = {10, 20, 30};

typedef struct ns_embedded_packet { int tag; long double values[]; } ns_embedded_packet;
static int ns_packet_aligned(ns_embedded_packet *p) {
  return (uintptr_t)p % _Alignof(ns_embedded_packet) == 0;
}
static int ns_fill_packet(ns_embedded_packet *p) {
  p->values[0] = 11;
  p->values[1] = 12;
  return p->tag + (int)p->values[0] + (int)p->values[1];
}

typedef struct ns_padded_packet {
  double header;
  char tag;
  char bytes[];
} ns_padded_packet;
static int ns_packet_extent(ns_padded_packet *packet, int count, char *after) {
  size_t extent = offsetof(ns_padded_packet, bytes) + (size_t)count;
  if (extent < sizeof(ns_padded_packet)) extent = sizeof(ns_padded_packet);
  if ((uintptr_t)after - (uintptr_t)packet != extent
      || (uintptr_t)packet % _Alignof(ns_padded_packet) != 0
      || packet->header != 0 || packet->tag != 0) return 0;
  for (int i = 0; i < count; i++) {
    if (packet->bytes[i] != 0) return 0;
    packet->bytes[i] = (char)(i + 1);
  }
  return 1;
}
static lua_Integer ns_half_limit(void) {
  size_t limit = sizeof(size_t) < sizeof(lua_Integer) ? (size_t)-1 : (size_t)LUA_MAXINTEGER;
  return (lua_Integer)(limit / 2);
}

/* Portable uservalue inspection without depending on Lua debug library. */
static int ns_get_uv(lua_State *L, const TValue *obj, int idx, TValue *out) {
  if (!lua_checkstack(L, 2)) luaL_error(L, "ns_get_uv stack overflow");
  int top = lua_gettop(L);
  lua_pushtvalue(L, *obj);
  int t = lua_getiuservalue(L, -1, idx);
  if (t != LUA_TNONE) {
    *out = lua_totvalue(L, -1);
  }
  lua_settop(L, top);
  return t != LUA_TNONE;
}

/* Count fresh userdata allocations in one isolated operation (mirrors nominal_allocation_probe.h). */
static lua_Alloc ns_probe_alloc_orig;
static void *ns_probe_data;
static size_t ns_probe_count;
static size_t ns_probe_bytes;

static void *ns_probe_alloc(void *ud, void *ptr, size_t oldsize, size_t newsize) {
  (void)ud;
  if (ptr == NULL && oldsize == LUA_TUSERDATA) {
    ns_probe_count++;
    ns_probe_bytes += newsize;
  }
  return ns_probe_alloc_orig(ns_probe_data, ptr, oldsize, newsize);
}
static void ns_probe_begin(lua_State *L) {
  ns_probe_alloc_orig = lua_getallocf(L, &ns_probe_data);
  ns_probe_count = 0;
  ns_probe_bytes = 0;
  lua_setallocf(L, ns_probe_alloc, NULL);
}
static size_t ns_probe_end(lua_State *L) {
  lua_setallocf(L, ns_probe_alloc_orig, ns_probe_data);
  return ns_probe_count;
}
static size_t ns_probe_size(void) { return ns_probe_bytes; }

#endif
