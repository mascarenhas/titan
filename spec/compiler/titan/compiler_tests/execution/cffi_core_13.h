#include <lua.h>
typedef struct lua_State lua_State;
typedef struct ffi_state { int count; } ffi_state;
static int ffi_increment(ffi_state *state) {
    return ++state->count;
}
static void ffi_collect(lua_State *L) {
    lua_gc(L, LUA_GCCOLLECT, 0);
}
