#ifndef TITAN_FLEX_FFI_RUNTIME_H
#define TITAN_FLEX_FFI_RUNTIME_H

#include <lua.h>
#include <lauxlib.h>
#include <lobject.h>
#include <lstate.h>

static int flex_small_zero(lua_State *L) {
  (void)L;
  return 0;
}

static int flex_small_three(lua_State *L) {
  lua_pushinteger(L, 7);
  lua_pushinteger(L, 8);
  lua_pushinteger(L, 9);
  return 3;
}

static int flex_return_nil(lua_State *L) {
  lua_pushnil(L);
  return 1;
}

static int flex_return_201(lua_State *L) {
  luaL_checkstack(L, 201, "flex_return_201");
  for (int i = 1; i <= 201; i++) lua_pushinteger(L, i);
  return 201;
}

static int flex_request_results(lua_State *L) {
  int nresults = (int)lua_tointeger(L, 2);
  luaL_checktype(L, 1, LUA_TFUNCTION);
  lua_settop(L, 1);
  lua_call(L, 0, nresults);
  if (nresults == 200) {
    int ok = lua_gettop(L) == 200
      && lua_tointeger(L, 1) == 1
      && lua_tointeger(L, 200) == 1;
    lua_pushboolean(L, ok);
    return 1;
  }
  return lua_gettop(L);
}

static TValue flex_make_cfunc(lua_State *L, int which) {
  lua_CFunction fn = flex_small_zero;
  if (which == 1) fn = flex_small_three;
  else if (which == 2) fn = flex_return_nil;
  else if (which == 3) fn = flex_return_201;
  else if (which == 4) fn = flex_request_results;
  lua_pushcfunction(L, fn);
  TValue out = *s2v(L->top.p - 1);
  lua_pop(L, 1);
  return out;
}

static int flex_order_state = 0;
static int flex_order_reset(void) { flex_order_state = 0; return 0; }
static int flex_order_bump(void) { return ++flex_order_state; }
static int flex_order_read(void) { return flex_order_state; }

#endif
