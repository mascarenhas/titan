#ifndef TITAN_RUNS_FIXES_FFI_H
#define TITAN_RUNS_FIXES_FFI_H
#include <lua.h>
#include <lauxlib.h>
#include <lobject.h>
#include <lstate.h>

static int rf_outparam_finalized = 0;

static inline int rf_outparam_gc(lua_State *state) {
    (void)state;
    rf_outparam_finalized = 1;
    return 0;
}

static inline void rf_reset_outparam_finalized(void) {
    rf_outparam_finalized = 0;
}

static inline int rf_was_outparam_finalized(void) {
    return rf_outparam_finalized;
}

static inline void rf_write_gc_value(lua_State *state, void *out) {
    luaL_checkstack(state, 4, "rf_write_gc_value");
    lua_newuserdatauv(state, 0, 0);
    if (luaL_newmetatable(state, "titan_runs_fixes_outparam_anchor")) {
        lua_pushcfunction(state, rf_outparam_gc);
        lua_setfield(state, -2, "__gc");
    }
    lua_setmetatable(state, -2);
    setuvalue(state, (TValue *)out, uvalue(s2v(state->top.p - 1)));
    lua_pop(state, 1);
}

static inline void rf_write_and_raise(lua_State *state, void *out) {
    luaL_checkstack(state, 4, "rf_write_and_raise");
    lua_pushliteral(state, "rf-write-and-raise");
    rf_write_gc_value(state, out);
    lua_error(state);
}

static inline int rf_want_probe_cfunc(lua_State *L) {
    luaL_checkstack(L, 2, "rf_want_probe");
    lua_pushinteger(L, get_nresults(L->ci->callstatus));
    return 1;
}

static inline void rf_push_want_probe(lua_State *state, TValue *out) {
    luaL_checkstack(state, 2, "rf_push_want_probe");
    lua_pushcfunction(state, rf_want_probe_cfunc);
    setobj(state, out, s2v(state->top.p - 1));
    lua_pop(state, 1);
}

static inline void rf_collect(lua_State *state) {
    lua_gc(state, LUA_GCCOLLECT, 0);
}

static inline int rf_is_userdata(TValue value) {
    return ttisfulluserdata(&value);
}

static inline int rf_demand_probe_cfunc(lua_State *L) {
    int nresults = (int)lua_tointeger(L, 2);
    luaL_checkstack(L, nresults + 2, "demand probe");
    lua_pushvalue(L, 1);
    lua_call(L, 0, nresults);
    return 0;
}

static inline void rf_push_demand_probe(lua_State *state, TValue *out) {
    luaL_checkstack(state, 2, "rf_push_demand_probe");
    lua_pushcfunction(state, rf_demand_probe_cfunc);
    setobj(state, out, s2v(state->top.p - 1));
    lua_pop(state, 1);
}
#endif
