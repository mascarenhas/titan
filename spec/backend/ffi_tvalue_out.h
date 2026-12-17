#ifndef TITAN_FFI_TVALUE_OUT_H
#define TITAN_FFI_TVALUE_OUT_H
#include <lua.h>
#include <lauxlib.h>
#include <lobject.h>
#include <lstate.h>

static int tvalue_out_finalized = 0;

static inline int tvalue_out_gc_cb(lua_State *L) {
    (void)L;
    tvalue_out_finalized += 1;
    return 0;
}

static inline void reset_tvalue_out_finalized(void) {
    tvalue_out_finalized = 0;
}

static inline int get_tvalue_out_finalized(void) {
    return tvalue_out_finalized;
}

static inline void write_tvalue_out(lua_State *state, void *out) {
    luaL_checkstack(state, 4, "write_tvalue_out");
    lua_newuserdatauv(state, 0, 0);
    if (luaL_newmetatable(state, "titan_ffi_tvalue_out_anchor")) {
        lua_pushcfunction(state, tvalue_out_gc_cb);
        lua_setfield(state, -2, "__gc");
    }
    lua_setmetatable(state, -2);
    setuvalue(state, (TValue *)out, uvalue(s2v(state->top.p - 1)));
    lua_pop(state, 1);
}

static inline void write_tvalue_out_and_raise(lua_State *state, void *out) {
    luaL_checkstack(state, 4, "write_tvalue_out_and_raise");
    lua_pushliteral(state, "tvalue-out-raise");
    write_tvalue_out(state, out);
    lua_error(state);
}

static inline void collect_now(lua_State *state) {
    lua_gc(state, LUA_GCCOLLECT, 0);
}

static inline int is_tvalue_udata(TValue value) {
    return ttisfulluserdata(&value);
}
#endif
