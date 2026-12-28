/*
** The C half of the Lua module `titan-compiler.dts`: the vendored LPegLabel as
** `titan_dts_lpeglabel`. scripts/dts_gen.mjs gives this copy registry names of
** its own, so that it can share a Lua state with titan.peg.
*/
#include "titan_lpeglabel.h"

#if defined(_WIN32)
__declspec(dllexport)
#else
__attribute__((visibility("default")))
#endif
int luaopen_titan_dts_lpeglabel(lua_State *L) {
  return titan_lpeglabel_open(L);
}
