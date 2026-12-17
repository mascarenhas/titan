#include <lobject.h>
typedef struct lua_State lua_State;
typedef struct Udata Udata;
static int ffi_has_state(lua_State *state) { return state != 0; }
static int ffi_has_module(Udata *module) { return module != 0; }
