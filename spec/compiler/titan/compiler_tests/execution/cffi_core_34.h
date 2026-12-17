#include <lauxlib.h>
#include <lstate.h>
#include <lobject.h>
typedef struct lua_State lua_State;
typedef struct TValue TValue;

static int ffi_outparam_finalized = 0;

static int ffi_outparam_gc(lua_State *L) {
    (void)L;
    ffi_outparam_finalized = 1;
    return 0;
}

static void ffi_reset_outparam_finalized(void) {
    ffi_outparam_finalized = 0;
}

static int ffi_was_outparam_finalized(void) {
    return ffi_outparam_finalized;
}

static void ffi_write_gc_value(lua_State *L, void *out) {
    lua_newuserdatauv(L, 0, 0);
    if(luaL_newmetatable(L, "titan_ffi_outparam_anchor")) {
        lua_pushcfunction(L, ffi_outparam_gc);
        lua_setfield(L, -2, "__gc");
    }
    lua_setmetatable(L, -2);
    setuvalue(L, (TValue *)out, uvalue(s2v(L->top.p - 1)));
    lua_pop(L, 1);
}

static void ffi_collect(lua_State *L) {
    lua_gc(L, 2, 0);
}

static int ffi_is_userdata(TValue value) {
    return ttisfulluserdata(&value);
}
