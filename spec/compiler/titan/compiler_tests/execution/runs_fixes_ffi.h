#ifndef TITAN_RUNS_FIXES_FFI_H
#define TITAN_RUNS_FIXES_FFI_H
#include <lua.h>
#include <lauxlib.h>
#include <lobject.h>
#include <lgc.h>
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

/* A generational step collects a new unreachable object at once, so owing one
** makes the next allocation that can collect do it on every Lua build. */
static inline void rf_generational(lua_State *state, int on) {
    lua_gc(state, on ? LUA_GCGEN : LUA_GCINC);
}

static inline void rf_owe_collection(lua_State *state) {
    global_State *g = G(state);
    g->GCtotalbytes = gettotalbytes(g);
    g->GCdebt = 0;
}

static inline int rf_collector_enabled(lua_State *state) {
    return gcrunning(G(state)) && !G(state)->gcstopem;
}

static inline void rf_write_owing(lua_State *state, void *out) {
    rf_write_gc_value(state, out);
    rf_owe_collection(state);
}

static inline void rf_raise_owing(lua_State *state, void *out, int nil_error) {
    luaL_checkstack(state, 4, "rf_raise_owing");
    if (nil_error) lua_pushnil(state);
    else lua_pushliteral(state, "rf-raise-owing");
    rf_write_owing(state, out);
    lua_error(state);
}

/* While it refuses, every allocation fails, so Lua collects and tries again. */
static lua_Alloc rf_allocator;
static void *rf_allocator_data;

static void *rf_refuse(void *data, void *block, size_t old_size, size_t size) {
    if (size > (block ? old_size : 0)) return NULL;
    return rf_allocator(data, block, old_size, size);
}

static inline void rf_accept_allocations(lua_State *state) {
    if (!rf_allocator) return;
    lua_setallocf(state, rf_allocator, rf_allocator_data);
    rf_allocator = NULL;
}

static inline void rf_raise_refusing(lua_State *state, void *out) {
    /* Room for the error handler, whose call would otherwise fail to grow the
    ** stack before it allocates anything that can collect. */
    luaL_checkstack(state, 2 * LUA_MINSTACK, "rf_raise_refusing");
    lua_pushliteral(state, "rf-raise-refusing");
    rf_write_gc_value(state, out);
    rf_allocator = lua_getallocf(state, &rf_allocator_data);
    lua_setallocf(state, rf_refuse, rf_allocator_data);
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
